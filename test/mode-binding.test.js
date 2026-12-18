import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BASIC_ENGINE,
  CURATOR_ENGINE,
  IMAGE_ENGINE,
  PRUNER_ENGINE,
  TakeoverError,
  bindLoadedPresets,
  bindLoadedPresetsDetailed,
  bindPresetConfig,
  disarmLoadedPresets,
  disarmPresetConfig,
  fingerprint,
  planLoadedPresets,
  planPresetConfig,
  probeRootOwnership,
  restoreLoadedPresets,
} from '../src/runtime/mode-binding.js'

function config(id) {
  return {
    id,
    name: id,
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona' },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'compaction-basic', name: BASIC_ENGINE, config: { thresholdRatio: 0.8 } },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          { id: 'tool-result-pruner', name: PRUNER_ENGINE },
          { id: 'image-offload', name: IMAGE_ENGINE },
        ],
      },
    ],
  }
}

function presetEntry(entryId, presetId = entryId.replace(/^preset-/, '')) {
  return {
    options: { id: entryId, name: '@deepseek-ai/dsh-agent-preset', config: config(presetId) },
  }
}

function group(config) {
  return config.plugins.find(row => row.id === 'compaction')
}

function assertDisarmed(config, label = '') {
  const rows = group(config).config
  for (const row of rows.filter(item => [BASIC_ENGINE, PRUNER_ENGINE, IMAGE_ENGINE].includes(item.name))) {
    assert.equal(row.disabled, true, `${label}: ${row.name} must be disabled`)
  }
  assert.equal(rows.some(row => row.name === CURATOR_ENGINE), false, `${label}: no curator engine may remain`)
  assert.equal(disarmPresetConfig(config).changed, false, `${label}: declaration is already fail-closed`)
}

function fakeLoader(entries, hooks = {}) {
  const store = Object.fromEntries(entries.map(entry => [entry.options.id, entry]))
  const updates = []
  return {
    store,
    updates,
    entries: () => Object.values(store),
    async await() { return hooks.await?.() },
    async update(id, options) {
      updates.push([id, options])
      const entry = store[id]
      if (!entry) throw new Error(`unknown entry ${id}`)
      if (hooks.update) return hooks.update(entry, options, updates.length)
      entry.options.config = options.config
    },
  }
}

test('binding edits the existing preset provider and independent mutators without changing unrelated rows', () => {
  const original = config('standard')
  const result = bindPresetConfig(original)
  assert.equal(result.changed, true)
  assert.equal(result.config.id, 'standard')
  assert.equal(result.config.plugins[0], original.plugins[0])
  const group = result.config.plugins[1].config
  assert.equal(group.find(row => row.id === 'compaction-basic'), undefined)
  assert.equal(group.find(row => row.id === 'curator-compaction').name, CURATOR_ENGINE)
  assert.equal(group.find(row => row.id === 'tool-result-pruner').disabled, true)
  assert.equal(group.find(row => row.id === 'image-offload').disabled, true)
  assert.equal(original.plugins[1].config[0].name, BASIC_ENGINE)
  assert.equal(bindPresetConfig(result.config).changed, false)
  assert.equal(bindPresetConfig(result.config).state, 'already-owned')
})

test('loaded presets are updated in place and can be restored by identity', async () => {
  const entry = presetEntry('preset-standard')
  const original = entry.options.config
  const loader = fakeLoader([entry])
  const events = []
  const originals = await bindLoadedPresets(loader, (event, fields) => events.push([event, fields]))
  assert.equal(events[0][0], 'mode-bound')
  assert.equal(entry.options.config.plugins[1].config[0].name, CURATOR_ENGINE)
  const restored = await restoreLoadedPresets(loader, originals, (event, fields) => events.push([event, fields]))
  assert.deepEqual(restored.restored, ['preset-standard'])
  assert.equal(entry.options.config, original)
  assert.equal(events.at(-1)[0], 'mode-restored')
})

test('restore does not overwrite a declaration changed by someone else', async () => {
  const original = config('standard')
  const applied = bindPresetConfig(original).config
  const replacement = config('standard')
  const entry = { options: { id: 'preset-standard', config: replacement } }
  const loader = fakeLoader([entry], { update() { throw new Error('must not update') } })
  const result = await restoreLoadedPresets(loader, new Map([['preset-standard', {
    original,
    originalDigest: fingerprint(original),
    applied,
    appliedDigest: fingerprint(applied),
  }]]))
  assert.deepEqual(result.skipped, ['preset-standard'])
  assert.equal(entry.options.config, replacement)
  assert.equal(loader.updates.length, 0)
})

test('in-place third-party edits invalidate ownership and are never overwritten', async () => {
  const entry = presetEntry('preset-standard')
  const original = entry.options.config
  const applied = bindPresetConfig(original).config
  const saved = new Map([['preset-standard', {
    original,
    originalDigest: fingerprint(original),
    applied,
    appliedDigest: fingerprint(applied),
  }]])
  applied.plugins[1].config.push({ id: 'third-party', name: '@third-party/compaction' })
  const loader = fakeLoader([entry])
  entry.options.config = applied
  const result = await restoreLoadedPresets(loader, saved)
  assert.deepEqual(result.skipped, ['preset-standard'])
  assert.equal(loader.updates.length, 0)
  // A changed original reference must not be restored as if it were the
  // declaration that was replaced.
  const freshApplied = bindPresetConfig(original).config
  entry.options.config = freshApplied
  original.name = 'mutated-inactive-original'
  const second = await restoreLoadedPresets(loader, new Map([['preset-standard', {
    original,
    originalDigest: fingerprint(config('standard')),
    applied: freshApplied,
    appliedDigest: fingerprint(freshApplied),
  }]]))
  assert.deepEqual(second.failed, ['preset-standard'])
  assert.equal(loader.updates.length, 0)
})

test('unsupported preset shapes fail closed without touching any declaration', () => {
  const base = config('standard')
  const variants = [
    ['missing-compaction-group', { ...base, plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona' }] }],
    ['unsupported-compaction-group', { ...base, plugins: [{ ...base.plugins[1], isolate: {} }] }],
    ['conditional-compaction-provider', {
      ...base,
      plugins: [base.plugins[0], {
        ...base.plugins[1],
        config: [{ id: 'compaction-basic', name: BASIC_ENGINE, disabled: { __jsExpr: 'true' } }],
      }],
    }],
    ['provider-outside-compaction-group', {
      ...base,
      plugins: [...base.plugins, { id: 'extra-basic', name: BASIC_ENGINE }],
    }],
    ['unexpected-compaction-row', {
      ...base,
      plugins: [base.plugins[0], {
        ...base.plugins[1],
        config: [...base.plugins[1].config, { id: 'other', name: '@third-party/compaction' }],
      }],
    }],
    ['multiple-compaction-groups', {
      ...base,
      plugins: [...base.plugins, { ...base.plugins[1] }],
    }],
  ]
  for (const [reason, invalid] of variants) {
    assert.throws(() => planPresetConfig(invalid), error => (
      error instanceof TakeoverError && error.code === 'CURATOR_TAKEOVER_INCOMPATIBLE' && error.reason === reason
    ), reason)
    const entry = { options: { id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset', config: invalid } }
    const before = entry.options.config
    const loader = fakeLoader([entry])
    assert.equal(entry.options.config, before)
    assert.equal(loader.updates.length, 0)
  }
})

test('preflight rejects one bad preset before applying any edits to the others', async () => {
  const good = presetEntry('preset-good')
  const bad = presetEntry('preset-bad')
  bad.options.config.plugins[1].config.push({ id: 'third-party', name: '@third-party/compaction' })
  const beforeBad = bad.options.config
  const loader = fakeLoader([good, bad])
  await assert.rejects(() => bindLoadedPresetsDetailed(loader), error => (
    error.code === 'CURATOR_TAKEOVER_INCOMPATIBLE' && error.reason === 'unexpected-compaction-row'
  ))
  assert.equal(loader.updates.length, 0)
  assert.equal(good.options.config.plugins[1].config[0].name, BASIC_ENGINE)
  assert.equal(bad.options.config, beforeBad)
})

test('a third-party edit to a later preset after preflight aborts, disarms owned presets and preserves the edit', async () => {
  const first = presetEntry('preset-first')
  const second = presetEntry('preset-second')
  const originalFirst = first.options.config
  const originalSecond = second.options.config
  let editedSecond
  const loader = fakeLoader([first, second], {
    async update(entry, options) {
      if (entry.options.id === 'preset-first') {
        entry.options.config = options.config
        // Third party changes the next declaration between preflight and its
        // turn to be updated.
        editedSecond = config('second')
        editedSecond.plugins[0].name = '@third-party/persona'
        second.options.config = editedSecond
        return
      }
      entry.options.config = options.config
    },
  })
  let failure
  await assert.rejects(() => bindLoadedPresetsDetailed(loader), error => {
    failure = error
    return error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED'
      && error.reason === 'declaration-changed-during-takeover'
      && error.leftovers instanceof Map && error.leftovers.size === 0
  })
  assert.deepEqual(first.options.config, disarmPresetConfig(originalFirst).config,
    'the earlier owned preset is disarmed, never restored to its active native original')
  assertDisarmed(first.options.config, 'first')
  assert.ok(failure.bindings instanceof Map && failure.bindings.has('preset-first'))
  assert.equal(failure.bindings.get('preset-first').original, originalFirst)
  assert.equal(failure.bindings.get('preset-first').appliedDigest, fingerprint(first.options.config))
  assert.equal(second.options.config, editedSecond, 'the concurrent third-party edit is preserved')
  assert.notEqual(second.options.config, originalSecond)
  assert.equal(second.options.config.plugins[0].name, '@third-party/persona')
  assert.equal(loader.updates.some(([id]) => id === 'preset-second'), false)
  const restored = await restoreLoadedPresets(loader, failure.bindings)
  assert.deepEqual(restored.restored, ['preset-first'])
  assert.equal(first.options.config, originalFirst, 'teardown restores the active native original')
})

test('an update failure disarms every affected preset and keeps restorable ownership', async () => {
  const first = presetEntry('preset-first')
  const second = presetEntry('preset-second')
  const originalFirst = first.options.config
  const originalSecond = second.options.config
  let failed = false
  const loader = fakeLoader([first, second], {
    async update(entry, options) {
      if (entry.options.id === 'preset-second' && !failed) {
        failed = true
        // Simulate a host update that mutated options before throwing.
        entry.options.config = options.config
        throw new Error('injected second update failure')
      }
      entry.options.config = options.config
    },
  })
  const events = []
  let failure
  await assert.rejects(() => bindLoadedPresetsDetailed(loader, (event, fields) => events.push([event, fields])),
    error => {
      failure = error
      return error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED'
        && error.reason === 'apply-failed-disarmed'
        && error.leftovers instanceof Map && error.leftovers.size === 0
    })
  assert.deepEqual(first.options.config, disarmPresetConfig(originalFirst).config)
  assert.deepEqual(second.options.config, disarmPresetConfig(originalSecond).config)
  assertDisarmed(first.options.config, 'first')
  assertDisarmed(second.options.config, 'second')
  assert.ok(failure.bindings instanceof Map && failure.bindings.size === 2)
  assert.equal(failure.bindings.get('preset-first').original, originalFirst)
  assert.equal(failure.bindings.get('preset-second').original, originalSecond)
  assert.equal(failure.bindings.get('preset-second').appliedDigest, fingerprint(second.options.config))
  assert.ok(events.some(([event]) => event === 'mode-disarmed'))
  assert.ok(events.some(([event]) => event === 'mode-bind-failed'))
  const restored = await restoreLoadedPresets(loader, failure.bindings)
  assert.deepEqual(restored.restored.sort(), ['preset-first', 'preset-second'])
  assert.equal(first.options.config, originalFirst)
  assert.equal(second.options.config, originalSecond)
})

test('fail-closed disarm is pure, tolerant of unknown shapes and disables every native backend', () => {
  const original = config('custom')
  original.plugins.push({
    id: 'extra-native',
    name: PRUNER_ENGINE,
    disabled: { __jsExpr: 'process.platform === "never"' },
  })
  const before = structuredClone(original)
  const result = disarmPresetConfig(original)
  assert.equal(result.changed, true)
  assert.deepEqual(result.native, [BASIC_ENGINE, IMAGE_ENGINE, PRUNER_ENGINE].sort())
  assert.deepEqual(original, before, 'the input declaration is never mutated')
  const groupAfter = group(result.config).config
  for (const row of groupAfter.filter(item => [BASIC_ENGINE, PRUNER_ENGINE, IMAGE_ENGINE].includes(item.name))) {
    assert.equal(row.disabled, true)
  }
  assert.equal(result.config.plugins.at(-1).disabled, true, 'a conditional native row is treated as active')
  assert.equal(result.config.plugins[0], original.plugins[0], 'unrelated rows are shared untouched')
  assert.equal(groupAfter.find(row => row.name === '@deepseek-ai/dsh-command-compact').disabled, undefined)
  assert.equal(disarmPresetConfig(result.config).changed, false)
  assert.equal(disarmPresetConfig({}).changed, false)
  assert.equal(disarmPresetConfig(null).changed, false)
})

test('disarming loaded presets registers restorable ownership, is idempotent and skips external conflicts', async () => {
  const good = presetEntry('preset-good')
  const bad = presetEntry('preset-bad')
  bad.options.config.plugins[1].config.push({ id: 'third-party', name: '@third-party/compaction' })
  const external = presetEntry('preset-external')
  const originals = new Map([
    ['preset-good', good.options.config],
    ['preset-bad', bad.options.config],
    ['preset-external', external.options.config],
  ])
  const loader = fakeLoader([good, bad, external])
  const result = await disarmLoadedPresets(loader, () => {}, {
    skip: new Set(['preset-external']),
    bindings: new Map(),
  })
  assert.deepEqual(result.disarmed.sort(), ['preset-bad', 'preset-good'])
  assert.deepEqual(result.skipped, ['preset-external'])
  assert.equal(result.failed.length, 0)
  assert.equal(loader.updates.some(([id]) => id === 'preset-external'), false)
  assert.equal(external.options.config, originals.get('preset-external'))
  assertDisarmed(good.options.config, 'good')
  assertDisarmed(bad.options.config, 'bad')
  assert.equal(bad.options.config.plugins[1].config.at(-1).name, '@third-party/compaction')
  assert.equal(bad.options.config.plugins[1].config.at(-1).disabled, undefined)
  for (const [id, saved] of result.bindings) {
    assert.equal(saved.original, originals.get(id))
    assert.equal(saved.appliedDigest, fingerprint(loader.store[id].options.config))
  }
  const before = loader.updates.length
  const again = await disarmLoadedPresets(loader, () => {}, {
    skip: new Set(['preset-external']),
    bindings: result.bindings,
  })
  assert.equal(again.disarmed.length, 0)
  assert.equal(loader.updates.length, before, 'an already fail-closed declaration is not rewritten')
  const restored = await restoreLoadedPresets(loader, result.bindings)
  assert.deepEqual(restored.restored.sort(), ['preset-bad', 'preset-good'])
  for (const [id, original] of originals) assert.equal(loader.store[id].options.config, original)
})

test('planning from an owned baseline uses the pre-takeover original while the live declaration is fail-closed', async () => {
  const entry = presetEntry('preset-standard')
  const original = entry.options.config
  const originalDigest = fingerprint(original)
  const disarmed = disarmPresetConfig(original).config
  entry.options.config = disarmed
  const loader = fakeLoader([entry])
  const baseline = new Map([['preset-standard', {
    original,
    originalDigest,
    applied: disarmed,
    appliedDigest: fingerprint(disarmed),
  }]])
  const livePlan = planLoadedPresets(loader)
  assert.equal(livePlan[0].changed, false, 'without a baseline a fail-closed declaration looks inactive')
  const plans = planLoadedPresets(loader, baseline)
  assert.equal(plans[0].original, original)
  assert.equal(plans[0].originalDigest, originalDigest)
  assert.equal(plans[0].liveDigest, fingerprint(disarmed))
  assert.equal(plans[0].changed, true)
  assert.equal(plans[0].appliedDigest, fingerprint(bindPresetConfig(original).config))
  const result = await bindLoadedPresetsDetailed(loader, () => {}, { baselines: baseline })
  assert.equal(result.applied, 1)
  assert.equal(entry.options.config.plugins[1].config[0].name, CURATOR_ENGINE)
  assert.equal(result.bindings.get('preset-standard').original, original)
  assert.equal(result.bindings.get('preset-standard').appliedDigest, fingerprint(entry.options.config))
  assert.equal(loader.updates.some(([, options]) => options.config === original), false,
    'the retry never writes the active native original back')
  const restored = await restoreLoadedPresets(loader, result.bindings)
  assert.deepEqual(restored.restored, ['preset-standard'])
  assert.equal(entry.options.config, original)
})

test('rollback reports a leftover instead of claiming the takeover was undone', async () => {
  const first = presetEntry('preset-first')
  const second = presetEntry('preset-second')
  const loader = fakeLoader([first, second], {
    async update(entry, options, count) {
      if (entry.options.id === 'preset-second') {
        entry.options.config = options.config
        throw new Error('injected apply failure')
      }
      if (count > 2) throw new Error('injected rollback failure')
      entry.options.config = options.config
    },
  })
  await assert.rejects(() => bindLoadedPresetsDetailed(loader), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
      && error.leftovers instanceof Map && error.leftovers.has('preset-first')
      && error.details.rollback.failed.includes('preset-first')
  ))
  assert.equal(first.options.config.plugins[1].config[0].name, CURATOR_ENGINE)
})

test('a third-party declaration equal to planned appliedDigest is not captured or rolled back', async () => {
  const entry = presetEntry('preset-first')
  const original = entry.options.config
  const planned = bindPresetConfig(original).config
  const loader = fakeLoader([entry])
  let snapshots = 0
  await assert.rejects(() => bindLoadedPresetsDetailed(loader, () => {}, {
    snapshot() {
      if (snapshots === 0) entry.options.config = planned
      snapshots += 1
    },
  }), error => error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED'
    && error.reason === 'declaration-changed-during-takeover'
    && error.leftovers instanceof Map && error.leftovers.size === 0)
  assert.equal(loader.updates.length, 0, 'the third-party declaration was never updated by this call')
  assert.equal(entry.options.config, planned, 'a third-party declaration is not rolled back to original')
  assert.notEqual(entry.options.config, original)
})

test('rollback exposes skipped ownership as incomplete instead of claiming full rollback', async () => {
  const first = presetEntry('preset-first')
  const second = presetEntry('preset-second')
  let thirdParty
  const loader = fakeLoader([first, second], {
    async update(entry, options) {
      if (entry.options.id === 'preset-first') {
        entry.options.config = options.config
        return
      }
      thirdParty = config('first')
      thirdParty.plugins[0].name = '@third-party/persona'
      first.options.config = thirdParty
      throw new Error('injected later update failure')
    },
  })
  await assert.rejects(() => bindLoadedPresetsDetailed(loader), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
      && error.reason === 'rollback-incomplete'
      && error.leftovers instanceof Map && error.leftovers.has('preset-first')
      && error.details.rollback.skipped.includes('preset-first')
      && /incomplete/i.test(error.message)
  ))
  assert.equal(first.options.config, thirdParty, 'the third-party content is preserved')
})

test('repeated binding is idempotent and does not write already-owned presets', async () => {
  const entry = presetEntry('preset-standard')
  const loader = fakeLoader([entry])
  const first = await bindLoadedPresetsDetailed(loader)
  assert.equal(first.applied, 1)
  assert.equal(loader.updates.length, 1)
  const applied = entry.options.config
  const second = await bindLoadedPresets(loader)
  assert.equal(second.size, 0)
  assert.equal(loader.updates.length, 1)
  assert.equal(entry.options.config, applied)
})

test('vanilla DSH loader objects with the wrong capability set are rejected', async () => {
  for (const loader of [undefined, {}, { await() {}, store: {}, update: 'nope' }]) {
    await assert.rejects(() => bindLoadedPresetsDetailed(loader), error => (
      error.code === 'CURATOR_TAKEOVER_UNSUPPORTED' && error.reason === 'unsupported-loader'
    ))
  }
})

test('root ownership probe requires one active Curator row and rejects native or unknown providers', () => {
  const row = (id, name, disabled = false) => ({
    options: { id, name, disabled },
    fiber: { state: disabled ? 1 : 2 },
    disabled,
  })
  const good = {
    store: {
      'curator-compaction': row('curator-compaction', CURATOR_ENGINE),
      'compaction-basic': row('compaction-basic', BASIC_ENGINE, true),
      'command-compact': row('command-compact', '@deepseek-ai/dsh-command-compact'),
    },
    entries() { return Object.values(this.store) },
  }
  assert.equal(probeRootOwnership(good).ok, true)

  const nativeActive = {
    store: { ...good.store, 'compaction-basic': row('compaction-basic', BASIC_ENGINE) },
    entries() { return Object.values(this.store) },
  }
  const nativeResult = probeRootOwnership(nativeActive)
  assert.equal(nativeResult.ok, false)
  assert.equal(nativeResult.reason, 'native-root-active')

  const unknown = {
    store: { ...good.store, other: row('other', '@third-party/compaction') },
    entries() { return Object.values(this.store) },
  }
  assert.equal(probeRootOwnership(unknown).reason, 'unknown-root-compaction')

  const missing = { store: { 'command-compact': good.store['command-compact'] } }
  assert.equal(probeRootOwnership(missing).reason, 'curator-root-missing')

  const failedCurator = {
    store: { 'curator-compaction': { ...row('curator-compaction', CURATOR_ENGINE), fiber: { state: 3 } } },
  }
  assert.equal(probeRootOwnership(failedCurator).ok, false)
})
