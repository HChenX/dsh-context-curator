import test from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { CuratorRuntime } from '../src/runtime/runtime.js'
import {
  BASIC_ENGINE,
  CURATOR_ENGINE,
  IMAGE_ENGINE,
  PRUNER_ENGINE,
  disarmPresetConfig,
  fingerprint,
} from '../src/runtime/mode-binding.js'

function root() {
  const logs = []
  const ctx = new Context()
  ctx.provide('logger', { info() {}, warn(line) { logs.push(line) } })
  return { ctx, logs }
}

function presetConfig(id) {
  return {
    id,
    name: id,
    plugins: [{
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: 'compaction-basic', name: BASIC_ENGINE },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        { id: 'tool-result-pruner', name: PRUNER_ENGINE },
        { id: 'image-offload', name: IMAGE_ENGINE },
      ],
    }],
  }
}

function nativeRows(config) {
  const group = config.plugins.find(row => row.id === 'compaction')
  assert.ok(group, 'compaction group is present')
  return group.config.filter(row => [BASIC_ENGINE, PRUNER_ENGINE, IMAGE_ENGINE].includes(row.name))
}

function assertNoActiveNative(config, label = '') {
  const group = config.plugins.find(row => row.id === 'compaction')
  assert.equal(group.config.some(row => row.name === CURATOR_ENGINE), false, `${label}: no curator engine in fail-closed state`)
  for (const row of nativeRows(config)) {
    assert.equal(row.disabled, true, `${label}: native ${row.name} must be disabled`)
  }
  assert.equal(disarmPresetConfig(config).changed, false, `${label}: declaration is fail-closed`)
}

function rootEntry(id, name, extra = {}) {
  return {
    options: { id, name, disabled: false },
    fiber: { state: 2 },
    disabled: false,
    ...extra,
  }
}

function hostFixture({ presets = ['standard'], compositions = null, updateHook, registry = true } = {}) {
  const store = {
    'compaction-basic': { ...rootEntry('compaction-basic', BASIC_ENGINE), disabled: true, options: { id: 'compaction-basic', name: BASIC_ENGINE, disabled: true }, fiber: { state: 1 } },
  }
  for (const preset of presets) {
    const entry = {
      options: { id: `preset-${preset}`, name: '@deepseek-ai/dsh-agent-preset', config: presetConfig(preset) },
    }
    store[entry.options.id] = entry
  }
  let updates = 0
  const loader = {
    store,
    entries: () => Object.values(store),
    async await() {},
    async update(id, options) {
      updates += 1
      const entry = store[id]
        ?? Object.values(store).find(item => item.id === id || item.options?.id === id)
      if (updateHook) await updateHook({ entry, options, updates, loader })
      entry.options.config = options.config
      if (registry && compositions !== null
        && entry.options.name === '@deepseek-ai/dsh-agent-preset') {
        compositions.push({
          id: entry.options.config.id,
          modules: [{ moduleName: CURATOR_ENGINE, useHostBase: false }],
          leakedServices: [],
        })
      }
    },
  }
  if (registry) {
    const registryService = {
      async list() {
        return Object.values(loader.store)
          .filter(entry => entry.options.name === '@deepseek-ai/dsh-agent-preset')
          .map(entry => ({ id: entry.options.config.id }))
      },
      inspectCompositions() {
        return compositions ?? []
      },
    }
    // Attach through a getter used by a per-instance Context below.
    loader.registryService = registryService
  }
  return { loader, store, compositions: compositions ?? [], getUpdates: () => updates }
}

function runtimeWith(fixture, { registry = true } = {}) {
  const { ctx } = root()
  ctx.provide('loader', fixture.loader)
  if (registry && fixture.loader.registryService) ctx.provide('agentPresets', fixture.loader.registryService)
  const runtime = new CuratorRuntime(ctx, {})
  runtime.modeLoader = fixture.loader
  runtime.capabilities = runtime.probeCapabilities()
  return { runtime, ctx }
}

async function initializedRuntime(fixture, { registry = true } = {}) {
  const { ctx, logs } = root()
  if (ctx.logger !== undefined && typeof ctx.logger.warn === 'function') {
    ctx.logger.warn = (...args) => { logs.push(args.map(String).join(' ')) }
  }
  ctx.provide('loader', fixture.loader)
  if (registry && fixture.loader.registryService) ctx.provide('agentPresets', fixture.loader.registryService)
  const runtime = new CuratorRuntime(ctx, {})
  await runtime[Service.init]()
  runtime.clearTimer(runtime.bindTimer)
  runtime.bindTimer = undefined
  return { runtime, ctx, logs }
}

/** Bound one test-side await and keep the event loop alive for its deadline. */
function withTestDeadline(promise, label, milliseconds = 3_000) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${milliseconds}ms`)), milliseconds)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

test('the runtime reflects live settings and exposes a detached health view', async () => {
  const { ctx } = root()
  const runtime = new CuratorRuntime(ctx, {})
  runtime.health.set('scope', { owner: 'curator' })
  const view = runtime.snapshot()
  assert.deepEqual(view.scope, { owner: 'curator' })
  assert.equal(view.modes.phase, 'waiting')
  view.scope.owner = 'changed'
  assert.equal(runtime.health.get('scope').owner, 'curator')
  assert.equal(runtime.currentConfig().memory.enabled, true)
  const original = runtime.initialConfig
  runtime.initialConfig = { ...original, memoryEnabled: false }
  assert.equal(runtime.currentConfig().memory.enabled, false)
  // An explicit null stateDir means "unset" for resolveConfig; currentConfig
  // normalizes it before mergeSettings (which rejects null) so every entry point
  // agrees instead of one of them throwing.
  runtime.initialConfig = { ...original, stateDir: null }
  assert.equal(runtime.currentConfig().stateDir, runtime.defaults.stateDir)
  runtime.initialConfig = original
  await runtime.teardown()
  assert.equal(runtime.health.size, 0)
})

test('removed summary-route settings are rejected at runtime', () => {
  const { ctx } = root()
  const runtime = new CuratorRuntime(ctx, {
    summarizationProvider: 'provider-only',
    summarizationModel: '',
  })
  assert.throws(() => runtime.currentConfig(), /unknown config key/)
})

test('enabling the runtime automatically binds loaded presets without deadlocking init', async () => {
  const { ctx } = root()
  const fixture = hostFixture({ compositions: [], registry: false })
  const entry = fixture.store['preset-standard']
  const original = entry.options.config
  let releaseLoader
  const loaderReady = new Promise(resolve => { releaseLoader = resolve })
  const loader = {
    ...fixture.loader,
    await() { return loaderReady },
  }
  ctx.provide('loader', loader)
  const runtime = new CuratorRuntime(ctx, {})
  await Promise.race([
    runtime[Service.init](),
    new Promise((_, reject) => setTimeout(() => reject(new Error('service init deadlocked')), 300)),
  ])
  assert.equal(entry.options.config, original)
  releaseLoader()
  await new Promise(resolve => setTimeout(resolve, 80))
  if (runtime.bindPromise !== undefined) await runtime.bindPromise
  assert.equal(entry.options.config.plugins[0].config[0].name, CURATOR_ENGINE)
  const modes = runtime.health.get('modes')
  assert.deepEqual(modes.bound, ['preset-standard'])
  assert.equal(modes.complete, false)
  assert.equal(modes.reason, 'revision-inventory-unavailable')
  await runtime.teardown()
  assert.equal(entry.options.config, original)
})

test('a complete takeover verifies the new revision and reports all bound modes', async () => {
  const fixture = hostFixture({ compositions: [] })
  const { runtime } = runtimeWith(fixture)
  await runtime.bindModes()
  const modes = runtime.snapshot().modes
  assert.equal(modes.complete, true)
  assert.equal(modes.phase, 'complete')
  assert.equal(modes.applied.length, 1)
  assert.deepEqual(modes.boundModes, [{ entry: 'preset-standard', preset: 'standard', state: 'curator' }])
  assert.equal(modes.root.ok, true)
  assert.equal(modes.capabilities.loader.update, true)
  assert.equal(modes.capabilities.agentPresets.revisionInventory, true)
  assert.equal(modes.capabilities.exactWireTokens, false)
  assert.equal(modes.capabilities.hostFencing, false)
  // The health view contains metadata only, no preset plugin content.
  assert.equal(JSON.stringify(modes).includes('dsh-persona'), false)
  await runtime.teardown()
  assert.equal(runtime.modeBindings.size, 0)
})

test('an incompatible preset fails closed: all loaded presets are disarmed and teardown still restores native', async () => {
  const fixture = hostFixture({ presets: ['standard', 'custom'], compositions: [] })
  fixture.store['preset-custom'].options.config.plugins[0].config.push({
    id: 'third-party', name: '@third-party/compaction',
  })
  const originalStandard = fixture.store['preset-standard'].options.config
  const originalCustom = fixture.store['preset-custom'].options.config
  const { runtime } = runtimeWith(fixture)
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_INCOMPATIBLE' && error.reason === 'unexpected-compaction-row'
  ))
  const standard = fixture.store['preset-standard'].options.config
  const custom = fixture.store['preset-custom'].options.config
  assert.equal(fixture.getUpdates(), 2, 'only the two fail-closed disarms are written')
  assert.notEqual(standard, originalStandard)
  assert.notEqual(custom, originalCustom)
  assertNoActiveNative(standard, 'standard')
  assertNoActiveNative(custom, 'custom')
  assert.equal(custom.plugins[0].config.at(-1).name, '@third-party/compaction',
    'the incompatible third-party row is preserved')
  assert.equal(custom.plugins[0].config.at(-1).disabled, undefined)
  const modes = runtime.snapshot().modes
  assert.equal(modes.phase, 'error')
  assert.equal(modes.complete, false)
  assert.equal(modes.reason, 'unexpected-compaction-row')
  assert.deepEqual(modes.bound, [])
  assert.equal(modes.retry.lastResult, 'not-scheduled')
  assert.deepEqual([...modes.applied].sort(), ['preset-custom', 'preset-standard'])
  assert.equal(modes.failClosed, true)
  assert.deepEqual(modes.nativeResidual.presets, [])
  assert.deepEqual(modes.nativeResidual.root, [])
  assert.equal(runtime.modeBindings.get('preset-standard').original, originalStandard)
  assert.equal(runtime.modeBindings.get('preset-custom').original, originalCustom)
  await runtime.teardown()
  assert.equal(fixture.store['preset-standard'].options.config, originalStandard)
  assert.equal(fixture.store['preset-custom'].options.config, originalCustom)
})

test('an active root native provider or global Curator row fails and presets are disarmed without masking the root residual', async () => {
  for (const [label, mutate] of [
    ['native', fixture => { fixture.store['compaction-basic'].disabled = false }],
    ['global-curator', fixture => { fixture.store.extra = rootEntry('extra', CURATOR_ENGINE) }],
  ]) {
    const fixture = hostFixture({ compositions: [] })
    const entry = fixture.store['preset-standard']
    const original = entry.options.config
    mutate(fixture)
    const { runtime } = runtimeWith(fixture)
    await assert.rejects(() => runtime.bindModes(), error => error.code === 'CURATOR_TAKEOVER_INCOMPATIBLE')
    assert.equal(fixture.getUpdates(), 1, `${label}: only the fail-closed disarm is written`)
    assert.notEqual(entry.options.config, original)
    assertNoActiveNative(entry.options.config, label)
    const modes = runtime.snapshot().modes
    assert.equal(modes.root.ok, false)
    if (label === 'native') {
      assert.deepEqual(modes.nativeResidual.root, [BASIC_ENGINE])
      assert.equal(modes.failClosed, false, 'an active root native provider is residual, not fail-closed')
    } else {
      assert.deepEqual(modes.nativeResidual.root, [])
      assert.equal(modes.failClosed, true, 'the disarmed presets have no native left; the error is the root owner')
    }
    assert.equal(modes.phase, 'error')
    await runtime.teardown()
    assert.equal(entry.options.config, original, `${label}: teardown restores the native original`)
  }
})

test('retained native revisions are reported as degraded, never as complete ownership', async () => {
  const compositions = [{
    id: 'standard',
    modules: [{ moduleName: BASIC_ENGINE, useHostBase: false }],
    leakedServices: [],
  }]
  const fixture = hostFixture({ compositions })
  const { runtime } = runtimeWith(fixture)
  await runtime.bindModes()
  const modes = runtime.snapshot().modes
  assert.equal(modes.phase, 'degraded')
  assert.equal(modes.complete, false)
  assert.equal(modes.reason, 'retained-legacy-revisions')
  assert.deepEqual(modes.legacyNativeRevisions, [{ preset: 'standard', nativeModules: [BASIC_ENGINE] }])
  assert.deepEqual(modes.bound, ['preset-standard'])
  await runtime.teardown()
})

test('a revision that is broken or still contains native components is disarmed and never left native', async () => {
  for (const afterModule of [PRUNER_ENGINE, null]) {
    const fixture = hostFixture({ compositions: [] })
    const entry = fixture.store['preset-standard']
    const original = entry.options.config
    fixture.loader.update = async (id, options) => {
      entry.options.config = options.config
      if (afterModule !== null) {
        fixture.compositions.push({
          id: 'standard', modules: [{ moduleName: CURATOR_ENGINE }, { moduleName: afterModule }], leakedServices: [],
        })
      }
    }
    const { runtime } = runtimeWith(fixture)
    await assert.rejects(() => runtime.bindModes(), error => error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED')
    assert.notEqual(entry.options.config, original)
    assertNoActiveNative(entry.options.config, String(afterModule))
    assert.equal(runtime.modeBindings.size, 1)
    assert.equal(runtime.modeBindings.get('preset-standard').original, original)
    assert.equal(runtime.modeBindings.get('preset-standard').appliedDigest, fingerprint(entry.options.config))
    const modes = runtime.snapshot().modes
    assert.equal(modes.phase, 'error')
    assert.equal(modes.complete, false)
    assert.equal(modes.failClosed, true)
    assert.deepEqual(modes.nativeResidual.presets, [])
    await runtime.teardown()
    assert.equal(entry.options.config, original, 'teardown restores the active native original')
  }
})

test('a later third-party edit invalidates health and is never overwritten by teardown', async () => {
  const fixture = hostFixture({ compositions: [] })
  const entry = fixture.store['preset-standard']
  const { runtime } = runtimeWith(fixture)
  await runtime.bindModes()
  assert.equal(runtime.snapshot().modes.complete, true)
  const thirdParty = presetConfig('standard')
  entry.options.config = thirdParty
  const view = runtime.snapshot().modes
  assert.equal(view.phase, 'degraded')
  assert.equal(view.complete, false)
  assert.equal(view.reason, 'binding-modified-externally')
  assert.deepEqual(view.lostBindings, ['preset-standard'])
  assert.equal(view.failClosed, false, 'third-party content with active native is residual, not disarmed')
  assert.deepEqual(view.nativeResidual.presets, [{
    entry: 'preset-standard',
    preset: 'standard',
    nativeModules: [BASIC_ENGINE, IMAGE_ENGINE, PRUNER_ENGINE].sort(),
  }])
  await assert.rejects(() => runtime.teardown(), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_INCOMPLETE'
      && error.reason === 'teardown-restore-incomplete'
      && error.teardownResult?.ok === false
      && error.teardownResult.unreleased.skipped.includes('preset-standard')
  ))
  assert.equal(entry.options.config, thirdParty)
  const afterTeardown = runtime.snapshot().modes
  assert.equal(afterTeardown.phase, 'degraded')
  assert.equal(afterTeardown.reason, 'teardown-restore-incomplete')
  assert.equal(afterTeardown.errorCode, 'CURATOR_TAKEOVER_ROLLBACK_INCOMPLETE')
  assert.deepEqual(afterTeardown.rollbackIncomplete, ['preset-standard'])
})

test('a disarmed transient failure records attempts and an explicit retry succeeds', async () => {
  let failures = 1
  const written = []
  const fixture = hostFixture({
    compositions: [],
    updateHook: async ({ entry, options }) => {
      written.push(options.config)
      if (failures > 0 && entry.options.id === 'preset-standard') {
        failures -= 1
        throw new Error('injected transient failure')
      }
    },
  })
  const { runtime } = runtimeWith(fixture)
  await assert.rejects(() => runtime.bindModes(), error => error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED')
  const failed = runtime.snapshot().modes
  assert.equal(failed.phase, 'error')
  assert.equal(failed.failClosed, true, 'the failed attempt disarmed the native original')
  assert.equal(runtime.modeBindings.size, 1)
  assert.equal(failed.attempts, 1)
  assert.equal(failed.retry.lastResult, 'scheduled')
  assert.ok(failed.retry.nextAt)
  assert.equal(written.some(config => nativeRows(config).some(row => row.disabled !== true)), false,
    'no failure-path write ever contains an active native backend')
  const retried = await runtime.retryTakeover()
  assert.equal(retried.ok, true)
  assert.equal(retried.modes.complete, true)
  assert.equal(retried.modes.attempts, 2)
  assert.equal(retried.modes.retry.lastResult, 'succeeded')
  assert.equal(retried.modes.retry.nextAt, null)
  assert.equal(retried.modes.failClosed, true)
  assert.equal(written.some(config => nativeRows(config).some(row => row.disabled !== true)), false,
    'the retry takes over from the disarmed declaration without restoring the active native original')
  await runtime.teardown()
  assert.equal(fixture.store['preset-standard'].options.config.plugins[0].config[0].name, BASIC_ENGINE)
})

test('a preset loaded while binding is marked dirty and reconciled after the takeover settles', async () => {
  let ctxRef
  let emitted = false
  const fixture = hostFixture({
    compositions: [],
    updateHook: async ({ entry, loader }) => {
      if (entry.options.id !== 'preset-standard' || emitted) return
      emitted = true
      // Host-faithful shape: `loader/entry-init` is emitted from the Entry
      // constructor while `options` is still empty, and `entry.update(options,
      // true, true)` writes the name afterwards without re-emitting it.
      const late = { options: {} }
      loader.store['preset-late'] = late
      ctxRef.emit('loader/entry-init', late)
      late.options = {
        id: 'preset-late',
        name: '@deepseek-ai/dsh-agent-preset',
        config: presetConfig('late'),
      }
    },
  })
  const { runtime, ctx } = runtimeWith(fixture)
  ctxRef = ctx
  await runtime[Service.init]()
  runtime.clearTimer(runtime.bindTimer)
  runtime.bindTimer = undefined
  await runtime.bindModes()
  assert.equal(runtime.modeDirty, true, 'the loader event received while binding is not dropped')
  const deadline = Date.now() + 1500
  while (Date.now() < deadline) {
    const group = fixture.store['preset-late']?.options?.config?.plugins?.[0]?.config
    if (group?.find?.(row => row.id === 'curator-compaction')?.name === CURATOR_ENGINE) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const lateGroup = fixture.store['preset-late'].options.config.plugins[0].config
  assert.equal(lateGroup.find(row => row.id === 'curator-compaction').name, CURATOR_ENGINE)
  assert.equal(runtime.modeDirty, false)
  await runtime.teardown()
})

test('a preset row added after startup is reconciled from its construct-time entry-init and converges fail-closed', async () => {
  const fixture = hostFixture({ presets: [], compositions: [], registry: false })
  const { runtime, ctx } = await initializedRuntime(fixture, { registry: false })
  const fiber = Promise.resolve()
  fiber.dispose = async () => {}
  runtime.ctx.plugin = () => fiber
  await runtime.bindModes()
  assert.equal(runtime.snapshot().modes.complete, true, 'a root-only profile starts complete')
  // The host only identifies a row after construction, so the runtime cannot
  // filter this event by name. Dropping it would leave the new declaration's
  // native compaction active while health still reported complete (fail-open).
  const late = { options: {} }
  fixture.store['preset-late'] = late
  ctx.emit('loader/entry-init', late)
  assert.notEqual(runtime.reconcileTimer, undefined,
    'a construct-time entry-init still schedules a reconciliation')
  const lateConfig = presetConfig('late')
  lateConfig.plugins[0].config.push({ id: 'third-party-compaction', name: '@third-party/compaction' })
  late.options = {
    id: 'preset-late',
    name: '@deepseek-ai/dsh-agent-preset',
    config: lateConfig,
  }
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    const view = runtime.snapshot().modes
    if (view.phase === 'error' && view.failClosed === true) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const modes = runtime.snapshot().modes
  assert.equal(modes.complete, false, 'the late declaration is never reported complete')
  assert.equal(modes.phase, 'error')
  assert.equal(modes.failClosed, true, 'the late preset was disarmed instead of left active native')
  assert.deepEqual(modes.nativeResidual.presets, [])
  assertNoActiveNative(fixture.store['preset-late'].options.config, 'late')
  await runtime.teardown()
})

test('a construct-time row that never gains options is re-checked once and then dropped', async () => {
  const fixture = hostFixture({ presets: [], compositions: [], registry: false })
  const { runtime, ctx } = await initializedRuntime(fixture, { registry: false })
  const fiber = Promise.resolve()
  fiber.dispose = async () => {}
  runtime.ctx.plugin = () => fiber
  const original = globalThis.setTimeout
  const deferred = []
  globalThis.setTimeout = (fn, delay, ...rest) => {
    const handle = original(fn, delay, ...rest)
    if (!delay) deferred.push(fn)
    return handle
  }
  try {
    const stuck = { options: {} }
    fixture.store['preset-stuck'] = stuck
    ctx.emit('loader/entry-init', stuck)
    runtime.clearTimer(runtime.reconcileTimer)
    runtime.reconcileTimer = undefined
    await runtime.bindModes()
    assert.ok(deferred.length >= 1, 'the pass schedules the single deferred re-check')
    const afterPass = deferred.length
    await new Promise(resolve => original(resolve, 60))
    assert.equal(deferred.length, afterPass,
      'the re-check must not schedule another one, or a row without options would reconcile forever')
    assert.equal(runtime._constructingRows.size, 0, 'the unresolvable row is dropped')
    assert.equal(runtime.modeDirty, false, 'a row that cannot be identified never marks the mode stale')
    assert.equal(runtime.snapshot().modes.complete, true, 'the profile stays complete')
  } finally {
    globalThis.setTimeout = original
  }
  await runtime.teardown()
})

test('a host await that never settles fails the bind under the bounded deadline and can be retried', async () => {
  let hang = true
  const fixture = hostFixture({ compositions: [] })
  fixture.loader.await = () => (hang ? new Promise(() => {}) : Promise.resolve())
  const { runtime } = runtimeWith(fixture)
  runtime.hostTimeoutMs = 60
  let failure
  await assert.rejects(() => withTestDeadline(
    runtime.bindModes(),
    'bind with a hung loader.await',
  ), error => {
    failure = error
    return error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED' && error.reason === 'host-timeout'
  })
  assert.equal(failure.details.operation, 'loader.await')
  assert.equal(failure.details.timeoutMs, 60)
  assert.match(failure.message, /did not settle loader\.await within 60ms/)
  const failed = runtime.snapshot().modes
  assert.equal(failed.phase, 'error')
  assert.equal(failed.errorCode, 'CURATOR_TAKEOVER_UPDATE_FAILED')
  assert.equal(failed.retry.lastResult, 'scheduled',
    'the bounded timeout still uses the existing transient-retry path instead of being swallowed')
  assert.equal(runtime._binding, false, 'the hung host await does not pin the binding window')
  hang = false
  const retried = await withTestDeadline(runtime.retryTakeover(), 'retry after the hung await settled')
  assert.equal(retried.ok, true)
  assert.equal(retried.modes.complete, true)
  assert.equal(retried.modes.attempts, 2)
  await runtime.teardown()
  assert.equal(fixture.store['preset-standard'].options.config.plugins[0].config[0].name, BASIC_ENGINE)
})

test('teardown never reports success while a bind pass is still in flight', async () => {
  // This replaces the earlier "teardown returns ... while a bind is pinned"
  // case, which asserted `ok: true` + `bindTimeout: true`. That encoding was
  // wrong: the pinned pass resumed after teardown returned and could still write
  // declarations (its writes were not gated), while the teardown claimed a
  // successful unload. The pass is now gated before every host write and the
  // in-flight state is a structural teardown failure instead of a hidden flag.
  const fixture = hostFixture({ compositions: [] })
  let release
  const gate = new Promise(resolve => { release = resolve })
  fixture.loader.await = () => gate
  const { runtime, logs } = await initializedRuntime(fixture)
  runtime.hostTimeoutMs = 5_000
  runtime.teardownTimeoutMs = 30
  const settled = runtime.bindModes().then(() => 'fulfilled', error => error)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.notEqual(runtime.bindPromise, undefined, 'a bind pass is in flight')
  const started = Date.now()
  const failure = await withTestDeadline(
    runtime.teardown().then(() => null, error => error),
    'teardown with a pinned bind',
  )
  assert.ok(Date.now() - started < 2_000, 'teardown must not wait for a host that never settles')
  assert.ok(failure instanceof Error, 'a still-running pass is not a successful teardown')
  assert.equal(failure.code, 'CURATOR_TAKEOVER_ROLLBACK_FAILED')
  assert.equal(failure.reason, 'teardown-pass-pending')
  assert.equal(failure.teardownResult.ok, false)
  assert.equal(failure.teardownResult.pendingPass, true)
  assert.deepEqual(failure.teardownResult.unreleased.entries, [])
  assert.ok(logs.some(line => /teardown-bind-pending/.test(line)), 'the host logger sees the pending pass')
  // The pass resumes after teardown returned: it aborts before its first write
  // and records itself instead of overwriting the teardown verdict.
  release()
  const outcome = await withTestDeadline(settled, 'the pinned pass settles on its own')
  assert.equal(outcome instanceof Error, true)
  assert.equal(outcome.code, 'CURATOR_TAKEOVER_ABORTED')
  assert.equal(fixture.getUpdates(), 0, 'no declaration may be written after teardown began')
  const late = runtime.health.get('latePass')
  assert.ok(late, 'the late pass stays visible in health')
  assert.equal(late.reason, 'runtime-disposed')
  assert.deepEqual(late.unreleased, [])
  assert.equal(runtime.health.get('modes').reason, 'teardown-pass-pending')
})

test('a late pass aborts before its next write and rolls back what it already wrote', async () => {
  const gated = { entered: false, released: false }
  let release
  const gate = new Promise(resolve => { release = resolve })
  const fixture = hostFixture({
    presets: ['standard', 'custom'],
    compositions: [],
    updateHook: async ({ entry }) => {
      if (entry?.options?.id === 'preset-standard' && !gated.released) {
        gated.entered = true
        await gate
      }
    },
  })
  const originalStandard = fixture.store['preset-standard'].options.config
  const originalCustom = fixture.store['preset-custom'].options.config
  const { runtime } = await initializedRuntime(fixture)
  runtime.hostTimeoutMs = 5_000
  runtime.teardownTimeoutMs = 30
  const settled = runtime.bindModes().then(() => 'fulfilled', error => error)
  while (!gated.entered) await new Promise(resolve => setTimeout(resolve, 5))
  // The first declaration write is already dispatched (it cannot be recalled),
  // the loop has not reached its next write yet.
  assert.deepEqual([...runtime._activeUpdates], ['preset-standard'])
  const failure = await withTestDeadline(
    runtime.teardown().then(() => null, error => error),
    'teardown with a write in flight',
  )
  assert.ok(failure instanceof Error, 'an in-flight declaration write is not a successful teardown')
  assert.equal(failure.reason, 'teardown-pass-pending')
  assert.deepEqual(failure.teardownResult.activeUpdates, ['preset-standard'])
  gated.released = true
  release()
  const outcome = await withTestDeadline(settled, 'the gated pass settles')
  assert.equal(outcome instanceof Error, true)
  assert.equal(outcome.code, 'CURATOR_TAKEOVER_ABORTED',
    'the next declaration write is gated, not attempted')
  // The already-dispatched write is restored by the late pass, and the gated
  // declaration was never touched.
  const late = runtime.health.get('latePass')
  assert.ok(late, 'the late pass is visible in health')
  assert.deepEqual(late.rollback.restored, ['preset-standard'])
  assert.deepEqual(late.unreleased, [])
  assert.equal(fixture.store['preset-standard'].options.config, originalStandard)
  assert.equal(fixture.store['preset-custom'].options.config, originalCustom)
})

test('teardown distinguishes a pass that failed on its own from one that is still running', async () => {
  const fixture = hostFixture({ compositions: [] })
  fixture.loader.await = () => new Promise(() => {})
  const { runtime, logs } = await initializedRuntime(fixture)
  // The pass fails fast on its own bounded await; teardown would happily wait
  // much longer, so only a real in-flight pass can make it fail.
  runtime.hostTimeoutMs = 30
  runtime.teardownTimeoutMs = 5_000
  const settled = runtime.bindModes().then(() => 'fulfilled', error => error)
  await new Promise(resolve => setTimeout(resolve, 0))
  const result = await withTestDeadline(runtime.teardown(), 'teardown after a self-failing pass')
  assert.equal(result.ok, true, 'a pass that failed and rolled back on its own is not unfinished work')
  assert.equal(result.pendingPass, undefined)
  assert.ok(logs.some(line => /teardown-bind-failed/.test(line)), 'the self-failure is still reported')
  const outcome = await settled
  assert.equal(outcome instanceof Error, true)
  assert.equal(outcome.reason, 'host-timeout', 'the pass kept its own bounded error')
})

test('a residual root engine handle whose disposer never settles fails under the bounded deadline', async () => {
  const fixture = hostFixture({ presets: [], compositions: [], registry: false })
  const { runtime } = runtimeWith(fixture, { registry: false })
  runtime.hostTimeoutMs = 30
  const fiber = Promise.resolve()
  fiber.dispose = () => new Promise(() => {})
  // A failed activation leaves the handle behind while the engine is not active;
  // releasing it must be bounded like every other host dispose.
  runtime.rootEngineFiber = fiber
  runtime.rootEngineActive = false
  const started = Date.now()
  await assert.rejects(
    () => withTestDeadline(runtime.ensureRootEngine(false), 'residual root dispose'),
    error => error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED'
      && error.reason === 'root-engine-dispose-failed'
      && error.details.rootEngineResidual === true,
  )
  assert.ok(Date.now() - started < 2_000, 'the release is bounded instead of hanging forever')
  assert.equal(runtime.rootEngineFiber, fiber, 'the residual handle is retained for a later retry')
})

test('live health is never complete while a declaration still runs native compaction', async () => {
  const fixture = hostFixture({ compositions: [] })
  const { runtime } = runtimeWith(fixture)
  await runtime.bindModes()
  assert.equal(runtime.snapshot().modes.complete, true)
  // A preset declaration this runtime never took over appears with its native
  // backends active. No ownership map changes, so only a live residual probe can
  // notice that the profile is not complete any more.
  fixture.store['preset-third'] = {
    options: { id: 'preset-third', name: '@deepseek-ai/dsh-agent-preset', config: presetConfig('third') },
  }
  const view = runtime.snapshot().modes
  assert.deepEqual(view.nativeResidual.presets.map(item => item.entry), ['preset-third'])
  assert.equal(view.failClosed, false)
  assert.equal(view.complete, false, 'a live native residual can never be reported complete')
  assert.equal(view.phase, 'degraded')
  assert.equal(view.reason, 'native-residual-active')
  const stored = runtime.health.get('modes')
  assert.equal(stored.complete, false, 'the stored view agrees with the snapshot')
  assert.equal(stored.reason, 'native-residual-active')
  await runtime.teardown()
})

test('root fallback disposal failure keeps the handle and root degraded, never reports success', async () => {
  const fixture = hostFixture({ presets: [], compositions: [], registry: false })
  const { runtime } = runtimeWith(fixture, { registry: false })
  let disposeShouldFail = true
  const fiber = Promise.resolve()
  fiber.dispose = async () => {
    if (disposeShouldFail) throw new Error('injected root dispose failure')
  }
  runtime.ctx.plugin = () => fiber
  await runtime.ensureRootEngine(false)
  assert.equal(runtime.rootEngineActive, true)
  const late = {
    options: {
      id: 'preset-late',
      name: '@deepseek-ai/dsh-agent-preset',
      config: presetConfig('late'),
    },
  }
  fixture.store['preset-late'] = late
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED'
      && error.reason === 'root-engine-dispose-failed'
  ))
  assert.equal(runtime.rootEngineFiber, fiber, 'failed dispose must retain the root handle')
  assert.equal(runtime.rootEngineActive, true)
  const modes = runtime.snapshot().modes
  assert.equal(modes.phase, 'error')
  assert.equal(modes.reason, 'root-engine-dispose-failed')
  assert.equal(modes.complete, false)
  assert.equal(modes.root.ok, false)
  disposeShouldFail = false
  await runtime.teardown()
})

test('root-only profiles complete without requiring preset revision inventory', async () => {
  const fixture = hostFixture({ presets: [], compositions: [], registry: false })
  const { runtime } = runtimeWith(fixture, { registry: false })
  const fiber = Promise.resolve()
  fiber.dispose = async () => {}
  runtime.ctx.plugin = () => fiber
  await runtime.bindModes()
  const modes = runtime.snapshot().modes
  assert.equal(modes.phase, 'complete')
  assert.equal(modes.complete, true)
  assert.equal(modes.reason, null)
  assert.equal(modes.rootMode, 'root')
  assert.equal(modes.root.ok, true)
  assert.equal(modes.rootEngineActive, true)
  await runtime.teardown()
})

test('own loader events during persistent failure do not bypass the retry backoff', async () => {
  let ctxRef
  let alwaysFail = true
  const fixture = hostFixture({
    compositions: [],
    updateHook: async ({ entry, options }) => {
      entry.options.config = options.config
      ctxRef.emit('loader/partial-dispose', entry)
      ctxRef.emit('loader/entry-init', entry)
      if (alwaysFail && entry.options.id === 'preset-standard') {
        throw new Error('persistent transient preset failure')
      }
    },
  })
  const { runtime, ctx } = await initializedRuntime(fixture)
  ctxRef = ctx
  await assert.rejects(() => runtime.bindModes(),
    error => error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED'
      && error.reason === 'apply-failed-disarmed')
  const updatesAfterFailure = fixture.getUpdates()
  assert.equal(updatesAfterFailure, 2, 'one apply and one fail-closed disarm')
  const failed = runtime.snapshot().modes
  assert.equal(failed.attempts, 1)
  assert.equal(failed.consecutiveFailures, 1)
  assert.equal(failed.retry.attempts, 1)
  assert.equal(failed.retry.lastResult, 'scheduled')
  assert.ok(Date.parse(failed.retry.nextAt) - Date.now() > 1_000)
  assert.equal(runtime.modeDirty, false, 'own update events are not external dirtiness')
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(fixture.getUpdates(), updatesAfterFailure,
    'no automatic update may run inside the first backoff window')
  assert.notEqual(runtime.retryTimer, undefined)
  assert.equal(failed.failClosed, true)
  assertNoActiveNative(fixture.store['preset-standard'].options.config, 'persistent failure')
  assert.equal(runtime.modeBindings.get('preset-standard').originalDigest,
    fingerprint(runtime.modeBindings.get('preset-standard').original))
  alwaysFail = false
  const tornDown = await runtime.teardown()
  assert.equal(tornDown.ok, true, 'teardown still restores the remembered original declaration')
  assert.equal(fixture.store['preset-standard'].options.config.plugins[0].config[0].name, BASIC_ENGINE)
})

test('successful rebindings reset the consecutive failure budget', async () => {
  let ctxRef
  let failId = null
  let failedOnce = false
  const fixture = hostFixture({
    compositions: [],
    updateHook: async ({ entry, options }) => {
      entry.options.config = options.config
      ctxRef.emit('loader/partial-dispose', entry)
      ctxRef.emit('loader/entry-init', entry)
      if (entry.options.id === failId && !failedOnce) {
        failedOnce = true
        throw new Error('first future failure')
      }
    },
  })
  const { runtime, ctx } = await initializedRuntime(fixture)
  ctxRef = ctx
  await runtime.bindModes()
  assert.equal(runtime.snapshot().modes.consecutiveFailures, 0)
  for (const id of ['preset-second', 'preset-third']) {
    fixture.store[id] = {
      options: {
        id,
        name: '@deepseek-ai/dsh-agent-preset',
        config: presetConfig(id.replace(/^preset-/, '')),
      },
    }
    await runtime.bindModes()
    const modes = runtime.snapshot().modes
    assert.equal(modes.complete, true)
    assert.equal(modes.consecutiveFailures, 0)
  }
  assert.equal(runtime.snapshot().modes.attempts, 3)
  failId = 'preset-failure'
  fixture.store[failId] = {
    options: {
      id: failId,
      name: '@deepseek-ai/dsh-agent-preset',
      config: presetConfig('failure'),
    },
  }
  await assert.rejects(() => runtime.bindModes(),
    error => error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED')
  const failed = runtime.snapshot().modes
  assert.equal(failed.attempts, 4, 'lifecycle attempts keep counting')
  assert.equal(failed.consecutiveFailures, 1, 'a new failure streak starts at one')
  assert.equal(failed.retry.attempts, 1)
  assert.equal(failed.retry.lastResult, 'scheduled')
  assert.ok(Date.parse(failed.retry.nextAt) - Date.now() > 1_000,
    'the first failure after successful rebindings gets the full first delay')
  const updatesAfterFailure = fixture.getUpdates()
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(fixture.getUpdates(), updatesAfterFailure)
  failId = null
  await runtime.teardown()
})

test('runtime exposes skipped rollback ownership in the error and health', async () => {
  const thirdParty = presetConfig('first')
  thirdParty.plugins[0].name = '@third-party/persona'
  let failed = false
  const fixture = hostFixture({
    compositions: [],
    presets: ['first', 'second'],
    updateHook: async ({ entry, options }) => {
      entry.options.config = options.config
      if (entry.options.id !== 'preset-second' || failed) return
      failed = true
      fixture.store['preset-first'].options.config = thirdParty
      throw new Error('injected failure after first ownership changed externally')
    },
  })
  const { runtime } = await initializedRuntime(fixture)
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
      && error.reason === 'rollback-incomplete'
      && error.leftovers instanceof Map && error.leftovers.has('preset-first')
      && error.details.rollback.skipped.includes('preset-first')
  ))
  const modes = runtime.snapshot().modes
  assert.equal(modes.phase, 'error')
  assert.ok(modes.rollback.skipped.includes('preset-first'))
  assert.deepEqual(modes.rollbackIncomplete, ['preset-first'])
  assert.ok(modes.applied.includes('preset-first'))
  await assert.rejects(() => runtime.teardown(), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_INCOMPLETE'
      && error.reason === 'teardown-restore-incomplete'
      && error.teardownResult?.unreleased?.skipped?.includes('preset-first')
  ))
})

test('teardown restore failure is logged, retained in health and returned as an error', async () => {
  const fixture = hostFixture({ compositions: [] })
  const { runtime, logs } = await initializedRuntime(fixture)
  await runtime.bindModes()
  const entry = fixture.store['preset-standard']
  const applied = entry.options.config
  fixture.loader.update = async () => {
    throw new Error('injected teardown restore failure')
  }
  await assert.rejects(() => runtime.teardown(), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
      && error.reason === 'teardown-restore-failed'
      && error.details.rollback.failed.includes('preset-standard')
  ))
  const modes = runtime.snapshot().modes
  assert.equal(modes.phase, 'error')
  assert.equal(modes.reason, 'teardown-restore-failed')
  assert.deepEqual(modes.rollback.failed, ['preset-standard'])
  assert.ok(modes.rollbackIncomplete.includes('preset-standard'))
  assert.equal(runtime.modeBindings.has('preset-standard'), true)
  assert.equal(entry.options.config, applied)
  assert.equal(runtime.teardownResult.ok, false)
  assert.ok(logs.some(line => /teardown-restore-incomplete/.test(line)),
    'host logger receives an explicit unreleased-ownership warning')
})

test('loader events for the runtime own include-nested preset use the same entryKey and do not cause an extra reconcile', async () => {
  let ctxRef
  const fixture = hostFixture({
    compositions: [],
    updateHook: async ({ entry }) => {
      // Real include presets expose ids like include:preset-standard while
      // options.id is just preset-standard. Both beginOwnUpdate and
      // noteLoaderEvent must use the loader entryKey.
      ctxRef.emit('loader/partial-dispose', entry)
      ctxRef.emit('loader/entry-init', entry)
    },
  })
  fixture.store['preset-standard'].id = 'include:preset-standard'
  const { runtime, ctx } = await initializedRuntime(fixture)
  ctxRef = ctx
  await runtime.bindModes()
  assert.equal(runtime.snapshot().modes.attempts, 1)
  assert.equal(runtime.modeDirty, false)
  assert.equal(runtime.reconcileTimer, undefined)
  await new Promise(resolve => setTimeout(resolve, 130))
  assert.equal(runtime.snapshot().modes.attempts, 1,
    'own include-nested update events must not schedule a second reconcile')
  assert.equal(fixture.getUpdates(), 1)
  assert.equal(runtime.modeDirty, false)
  await runtime.teardown()
})

test('a third-party change to the same preset during verification is marked dirty, reconciled and never overwritten', async () => {
  let ctxRef
  const fixture = hostFixture({ compositions: [] })
  const entry = fixture.store['preset-standard']
  entry.id = 'include:preset-standard'
  const thirdParty = presetConfig('standard')
  thirdParty.plugins.push({ id: 'third-party-note', name: '@third-party/note' })
  let modified = false
  const originalList = fixture.loader.registryService.list
  fixture.loader.registryService.list = async () => {
    if (!modified) {
      modified = true
      // During verification (after our update landed, before verification
      // resolves), a third party rewrites the same preset declaration and the
      // loader emits its own update events.
      entry.options.config = thirdParty
      ctxRef.emit('loader/partial-dispose', entry)
      ctxRef.emit('loader/entry-init', entry)
    }
    return originalList()
  }
  const { runtime, ctx } = await initializedRuntime(fixture)
  ctxRef = ctx
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED'
      && error.reason === 'declaration-changed-during-takeover'
  ))
  assert.equal(entry.options.config, thirdParty,
    'the external change during verification is preserved')
  assert.equal(runtime.modeDirty, true, 'the third-party event is not swallowed by the own-update id set')
  const deadline = Date.now() + 1_000
  while (Date.now() < deadline && runtime.snapshot().modes.attempts < 2) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const modes = runtime.snapshot().modes
  assert.ok(modes.attempts >= 2, 'a subsequent automatic reconciliation runs after the dirty window')
  assert.equal(entry.options.config, thirdParty, 'reconciliation does not overwrite third-party content')
  assert.equal(fixture.getUpdates(), 1, 'the already-owned preset is not updated again')
  assert.equal(runtime.modeDirty, false)
  assert.equal(modes.phase, 'error')
  assert.equal(modes.reason, 'binding-modified-externally')
  assert.equal(modes.errorCode, 'CURATOR_TAKEOVER_INCOMPATIBLE')
  assert.ok(modes.lostBindings.includes('include:preset-standard'))
  await runtime.teardown()
})

test('initial root engine activation failure retains a failed-dispose handle in health and can release it on retry', async () => {
  const fixture = hostFixture({ presets: [], compositions: [], registry: false })
  const { runtime, ctx } = runtimeWith(fixture, { registry: false })
  let disposeShouldFail = true
  let disposeCalls = 0
  const failedFiber = Promise.reject(new Error('injected root activation failure'))
  failedFiber.catch(() => {})
  failedFiber.dispose = async () => {
    disposeCalls += 1
    if (disposeShouldFail) throw new Error('injected root dispose failure')
  }
  let pluginCalls = 0
  const secondFiber = Promise.resolve()
  secondFiber.dispose = async () => { disposeCalls += 1 }
  ctx.plugin = () => {
    pluginCalls += 1
    return pluginCalls === 1 ? failedFiber : secondFiber
  }
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED'
      && /injected root activation failure/.test(error.message)
      && /injected root dispose failure/.test(error.message)
      && error.details?.rootEngineResidual === true
  ))
  assert.equal(runtime.rootEngineFiber, failedFiber,
    'the residual handle is retained until dispose succeeds')
  assert.equal(runtime.rootEngineActive, false)
  const failed = runtime.snapshot().modes
  assert.equal(failed.phase, 'error')
  assert.equal(failed.complete, false)
  assert.equal(failed.rootEngineResidual, true)
  assert.match(failed.rootEngineActivationError, /injected root activation failure/)
  assert.match(failed.rootEngineDisposeError, /injected root dispose failure/)
  disposeShouldFail = false
  await runtime.bindModes()
  assert.equal(disposeCalls, 2, 'the retained handle was retried and released before mounting again')
  assert.equal(runtime.rootEngineFiber, secondFiber)
  assert.equal(runtime.rootEngineActive, true)
  assert.equal(runtime.snapshot().modes.complete, true)
  await runtime.teardown()
})

test('teardown with only skipped unreleased ownership rejects and leaves host-visible incomplete state', async () => {
  const fixture = hostFixture({ compositions: [] })
  const { runtime } = await initializedRuntime(fixture)
  await runtime.bindModes()
  const entry = fixture.store['preset-standard']
  const thirdParty = presetConfig('standard')
  thirdParty.plugins.push({ id: 'external-note', name: '@third-party/note' })
  entry.options.config = thirdParty
  await assert.rejects(() => runtime.teardown(), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_INCOMPLETE'
      && error.reason === 'teardown-restore-incomplete'
      && error.teardownResult?.unreleased?.failed?.length === 0
      && error.teardownResult.unreleased.skipped.includes('preset-standard')
  ))
  assert.equal(entry.options.config, thirdParty, 'third-party content remains untouched')
  const modes = runtime.snapshot().modes
  assert.equal(modes.phase, 'degraded')
  assert.equal(modes.reason, 'teardown-restore-incomplete')
  assert.equal(modes.complete, false)
  assert.equal(modes.errorCode, 'CURATOR_TAKEOVER_ROLLBACK_INCOMPLETE')
  assert.deepEqual(modes.rollbackIncomplete, ['preset-standard'])
})

test('an external sibling edit during another preset update reports a conflict and keeps both ownership handles', async () => {
  let ctxRef
  let firstEntry
  let triggered = false
  const thirdParty = presetConfig('first')
  thirdParty.plugins.push({ id: 'third-party-note', name: '@third-party/note' })
  const fixture = hostFixture({
    compositions: [],
    presets: ['first'],
    updateHook: async ({ entry }) => {
      if (entry.options.id !== 'preset-second' || triggered) return
      triggered = true
      firstEntry.options.config = thirdParty
      ctxRef.emit('loader/partial-dispose', firstEntry)
      ctxRef.emit('loader/entry-init', firstEntry)
    },
  })
  firstEntry = fixture.store['preset-first']
  firstEntry.id = 'include:preset-first'
  const { runtime, ctx } = await initializedRuntime(fixture)
  ctxRef = ctx
  await runtime.bindModes()
  assert.equal(runtime.snapshot().modes.complete, true)
  const secondOriginal = presetConfig('second')
  const secondEntry = {
    id: 'include:preset-second',
    options: {
      id: 'preset-second',
      name: '@deepseek-ai/dsh-agent-preset',
      config: secondOriginal,
    },
  }
  fixture.store['preset-second'] = secondEntry
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_INCOMPATIBLE'
      && error.reason === 'binding-modified-externally'
      && error.details?.lost?.includes('include:preset-first')
  ))
  const modes = runtime.snapshot().modes
  assert.equal(modes.complete, false)
  assert.equal(modes.phase, 'error')
  assert.equal(modes.reason, 'binding-modified-externally')
  assert.ok(modes.lostBindings.includes('include:preset-first'))
  assert.equal(runtime.modeBindings.has('include:preset-first'), true,
    'the existing P1 handle is not dropped from ownership/recovery state')
  assert.equal(runtime.modeBindings.has('include:preset-second'), true,
    'the successful P2 update is still tracked')
  assert.equal(firstEntry.options.config, thirdParty, 'third-party content is preserved')
  assert.equal(secondEntry.options.config.plugins[0].config[0].name, CURATOR_ENGINE)
  await assert.rejects(() => runtime.teardown(), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_INCOMPLETE'
      && error.teardownResult?.unreleased?.skipped?.includes('include:preset-first')
  ))
  assert.equal(firstEntry.options.config, thirdParty)
  assert.deepEqual(secondEntry.options.config, secondOriginal)
  assert.equal(runtime.modeBindings.has('include:preset-first'), true)
  assert.equal(runtime.modeBindings.has('include:preset-second'), false)
  const after = runtime.snapshot().modes
  assert.equal(after.phase, 'degraded')
  assert.equal(after.reason, 'teardown-restore-incomplete')
  assert.ok(after.rollbackIncomplete.includes('include:preset-first'))
})

test('an update that fails before applying still disarms the untouched native original and teardown restores it', async () => {
  let failFirst = true
  const fixture = hostFixture({
    compositions: [],
    updateHook: async ({ entry }) => {
      if (failFirst && entry.options.id === 'preset-standard') {
        failFirst = false
        throw new Error('injected failure before the host applied the declaration')
      }
    },
  })
  const entry = fixture.store['preset-standard']
  const original = entry.options.config
  const { runtime } = await initializedRuntime(fixture)
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED' && error.reason === 'apply-failed-disarmed'
  ))
  assert.equal(fixture.getUpdates(), 2, 'the untouched original is disarmed in place')
  assert.deepEqual(entry.options.config, disarmPresetConfig(original).config)
  assertNoActiveNative(entry.options.config, 'failed-before-apply')
  const modes = runtime.snapshot().modes
  assert.equal(modes.phase, 'error')
  assert.equal(modes.failClosed, true)
  assert.ok(modes.applied.includes('preset-standard'))
  assert.equal(runtime.modeBindings.size, 1)
  const saved = runtime.modeBindings.get('preset-standard')
  assert.equal(saved.original, original)
  assert.equal(saved.originalDigest, fingerprint(original))
  assert.equal(saved.appliedDigest, fingerprint(entry.options.config))
  await runtime.teardown()
  assert.equal(entry.options.config, original)
})

test('a disarm the host rejects leaves residual native visible and a later retry takes over from the original', async () => {
  let refuse = true
  const fixture = hostFixture({
    compositions: [],
    updateHook: async ({ entry }) => {
      if (refuse && entry.options.id === 'preset-standard') {
        throw new Error('host refused the declaration update')
      }
    },
  })
  const entry = fixture.store['preset-standard']
  const original = entry.options.config
  const { runtime } = await initializedRuntime(fixture)
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
      && error.reason === 'rollback-incomplete'
      && error.details.rollback.failed.includes('preset-standard')
  ))
  assert.equal(fixture.getUpdates(), 2, 'apply and disarm were attempted; neither was accepted by the host')
  assert.equal(entry.options.config, original, 'the host never changed the declaration')
  const failed = runtime.snapshot().modes
  assert.equal(failed.phase, 'error')
  assert.equal(failed.complete, false)
  assert.equal(failed.failClosed, false, 'native is still active, so the runtime must not claim fail-closed')
  assert.deepEqual(failed.rollbackIncomplete, ['preset-standard'])
  assert.equal(failed.nativeResidual.inspected, true)
  assert.equal(failed.nativeResidual.presets.length, 1)
  assert.equal(failed.nativeResidual.presets[0].entry, 'preset-standard')
  assert.deepEqual(failed.nativeResidual.presets[0].nativeModules, [BASIC_ENGINE, IMAGE_ENGINE, PRUNER_ENGINE].sort())
  assert.equal(runtime.modeBindings.size, 0, 'a rejected write never becomes owned')
  refuse = false
  const retried = await runtime.retryTakeover()
  assert.equal(retried.ok, true)
  assert.equal(retried.modes.complete, true)
  assert.equal(retried.modes.failClosed, true)
  assert.deepEqual(retried.modes.nativeResidual.presets, [])
  assert.equal(entry.options.config.plugins[0].config[0].name, CURATOR_ENGINE)
  assert.equal(runtime.modeBindings.get('preset-standard').original, original)
  await runtime.teardown()
  assert.equal(entry.options.config, original)
})

for (const restoreTo of ['original', 'applied']) {
  test(`an external conflict self-heals after restoring the ${restoreTo} declaration`, async () => {
    let ctxRef
    const fixture = hostFixture({ compositions: [], presets: ['standard'] })
    const entry = fixture.store['preset-standard']
    entry.id = 'include:preset-standard'
    const original = entry.options.config
    const { runtime, ctx } = await initializedRuntime(fixture)
    ctxRef = ctx
    await runtime.bindModes()
    const applied = entry.options.config
    const thirdParty = presetConfig('standard')
    thirdParty.plugins.push({ id: 'third-party-note', name: '@third-party/note' })
    entry.options.config = thirdParty
    ctxRef.emit('loader/partial-dispose', entry)
    ctxRef.emit('loader/entry-init', entry)
    runtime.clearTimer(runtime.reconcileTimer)
    runtime.reconcileTimer = undefined
    await assert.rejects(() => runtime.bindModes(), error => (
      error.code === 'CURATOR_TAKEOVER_INCOMPATIBLE'
        && error.reason === 'binding-modified-externally'
    ))
    assert.equal(runtime.externalConflicts.has('include:preset-standard'), true)
    entry.options.config = restoreTo === 'original' ? original : applied
    ctxRef.emit('loader/partial-dispose', entry)
    ctxRef.emit('loader/entry-init', entry)
    runtime.clearTimer(runtime.reconcileTimer)
    runtime.reconcileTimer = undefined
    runtime.snapshot()
    assert.equal(runtime.externalConflicts.size, 0,
      're-reading clears a conflict whose declaration returned to a safely verifiable state')
    const retried = await runtime.retryTakeover()
    assert.equal(retried.ok, true)
    assert.equal(retried.modes.complete, true)
    assert.equal(runtime.modeBindings.has('include:preset-standard'), true)
    assert.equal(entry.options.config.plugins[0].config[0].name, CURATOR_ENGINE)
    await runtime.teardown()
    assert.deepEqual(entry.options.config, original)
  })
}

test('R01: a preset appearing while the root fallback mounts releases the root before binding and reports the final preset state', async () => {
  const fixture = hostFixture({ presets: [], compositions: [] })
  const { runtime, ctx } = runtimeWith(fixture)
  let disposed = 0
  const fiber = Promise.resolve()
  fiber.dispose = async () => { disposed += 1 }
  ctx.plugin = () => fiber
  const baseAwait = fixture.loader.await.bind(fixture.loader)
  let armed = false
  let added = false
  fixture.loader.await = async () => {
    await baseAwait()
    if (armed && !added) {
      added = true
      // The preset is installed while the root fallback is being mounted,
      // after hasPresets was sampled as false.
      fixture.store['preset-late'] = {
        options: {
          id: 'preset-late',
          name: '@deepseek-ai/dsh-agent-preset',
          config: presetConfig('late'),
        },
      }
    }
  }
  const baseWait = runtime.waitForLoaderStartup.bind(runtime)
  runtime.waitForLoaderStartup = async (loader) => {
    const result = await baseWait(loader)
    armed = true
    return result
  }
  await runtime.bindModes()
  const modes = runtime.snapshot().modes
  assert.equal(modes.phase, 'complete')
  assert.equal(modes.complete, true)
  assert.equal(modes.rootMode, 'preset')
  assert.equal(runtime.rootEngineActive, false, 'the root fallback must not stay active beside a preset engine')
  assert.equal(runtime.rootEngineFiber, undefined)
  assert.equal(disposed, 1, 'the mounted root fallback is disposed before the preset is bound')
  assert.equal(fixture.store['preset-late'].options.config.plugins[0].config[0].name, CURATOR_ENGINE)
  assert.equal(modes.root.ok, true)
  assert.equal(modes.failClosed, true)
  assert.deepEqual(modes.capabilities.rootEngine, { supported: true, mounted: false, mode: 'preset' })
  assert.equal(runtime.capabilities.rootEngine.mounted, false)
  await runtime.teardown()
  assert.equal(fixture.store['preset-late'].options.config.plugins[0].config[0].name, BASIC_ENGINE)
})

test('R01: the last preset disappearing during binding is reconciled to a complete root fallback', async () => {
  const fixture = hostFixture({ presets: ['standard'], compositions: [] })
  const { runtime, ctx } = runtimeWith(fixture)
  const fiber = Promise.resolve()
  let disposed = 0
  fiber.dispose = async () => { disposed += 1 }
  ctx.plugin = () => fiber
  let armed = false
  const baseWait = runtime.waitForLoaderStartup.bind(runtime)
  runtime.waitForLoaderStartup = async (loader) => {
    const result = await baseWait(loader)
    armed = true
    return result
  }
  const baseAwait = fixture.loader.await.bind(fixture.loader)
  fixture.loader.await = async () => {
    await baseAwait()
    if (armed) fixture.store['preset-standard'].options.disabled = true
  }
  await runtime.bindModes()
  const modes = runtime.snapshot().modes
  assert.equal(modes.phase, 'complete')
  assert.equal(modes.complete, true)
  assert.equal(modes.reason, null)
  assert.equal(modes.rootMode, 'root')
  assert.equal(modes.rootEngineActive, true)
  assert.equal(runtime.rootEngineFiber, fiber)
  assert.equal(disposed, 0)
  assert.deepEqual(modes.capabilities.rootEngine, { supported: true, mounted: true, mode: 'root' })
  await runtime.teardown()
  assert.equal(disposed, 1)
})

test('R02: teardown fails closed when modeBindings are not covered by restore results', async () => {
  const fixture = hostFixture({ compositions: [] })
  const { runtime } = runtimeWith(fixture)
  await runtime.bindModes()
  assert.equal(runtime.modeBindings.size, 1)
  const entry = fixture.store['preset-standard']
  const applied = entry.options.config
  const reports = []
  const warn = runtime.ctx.logger.warn
  runtime.ctx.logger.warn = (...args) => {
    reports.push(args.map(String).join(' '))
    warn?.(...args)
  }
  // restoreLoadedPresets cannot inspect this loader and returns empty lists.
  fixture.loader.store = null
  await assert.rejects(() => runtime.teardown(), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
      && error.reason === 'teardown-restore-failed'
      && error.teardownResult?.ok === false
      && error.teardownResult.unreleased.uncovered.includes('preset-standard')
      && error.teardownResult.errors.length > 0
  ))
  assert.equal(runtime.modeBindings.has('preset-standard'), true, 'uncovered ownership is retained')
  assert.equal(entry.options.config, applied, 'the declaration was not falsely reported as restored')
  assert.equal(runtime.health.has('modes'), true, 'failed teardown keeps health')
  assert.equal(runtime.modeState.phase, 'error')
  assert.equal(runtime.modeState.reason, 'teardown-restore-failed')
  assert.deepEqual(runtime.modeState.rollbackIncomplete, ['preset-standard'])
  assert.equal(runtime._restoring, false)
  assert.equal(runtime.teardownResult.ok, false)
  assert.equal(reports.some(line => /teardown-restore-incomplete/.test(line)), true)
})

test('R03: a restore exception still releases the root engine, clears restoring state and returns a structured failure', async () => {
  const fixture = hostFixture({ compositions: [] })
  const { runtime } = runtimeWith(fixture)
  await runtime.bindModes()
  assert.equal(runtime.modeBindings.size, 1)
  const fiber = Promise.resolve()
  let disposeCalls = 0
  fiber.dispose = async () => { disposeCalls += 1 }
  // Residual root state, e.g. left by a failed activation/disposal retry.
  runtime.rootEngineFiber = fiber
  runtime.rootEngineActive = true
  // Enumeration throws outside restoreLoadedPresets' per-entry handling.
  fixture.loader.entries = () => { throw new Error('injected restore enumeration failure') }
  await assert.rejects(() => runtime.teardown(), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
      && error.reason === 'teardown-restore-failed'
      && /injected restore enumeration failure/.test(error.message)
      && error.teardownResult?.ok === false
      && error.teardownResult.unreleased.uncovered.includes('preset-standard')
      && error.teardownResult.errors.some(line => /injected restore enumeration failure/.test(line))
  ))
  assert.equal(disposeCalls, 1, 'the root engine is released even though restore threw')
  assert.equal(runtime.rootEngineFiber, undefined)
  assert.equal(runtime.rootEngineActive, false)
  assert.equal(runtime._restoring, false)
  assert.equal(runtime._presetBaselineDigests.size, 0)
  assert.equal(runtime._ownUpdateIds.size, 0)
  assert.equal(runtime.modeBindings.has('preset-standard'), true)
  assert.equal(runtime.health.has('modes'), true)
  assert.equal(runtime.modeState.phase, 'error')
  assert.equal(runtime.modeState.errorCode, 'CURATOR_TAKEOVER_ROLLBACK_FAILED')
  assert.deepEqual(runtime.modeState.rollbackIncomplete, ['preset-standard'])
  assert.equal(runtime.teardownResult.ok, false)
  assert.match(runtime.teardownResult.restoreError, /injected restore enumeration failure/)
})

test('R03: restore and root-dispose failures are aggregated while the residual root handle is retained', async () => {
  const fixture = hostFixture({ compositions: [] })
  const { runtime } = runtimeWith(fixture)
  await runtime.bindModes()
  const fiber = Promise.resolve()
  let disposeCalls = 0
  fiber.dispose = async () => {
    disposeCalls += 1
    throw new Error('injected root dispose failure')
  }
  runtime.rootEngineFiber = fiber
  runtime.rootEngineActive = true
  fixture.loader.entries = () => { throw new Error('injected restore enumeration failure') }
  await assert.rejects(() => runtime.teardown(), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
      && error.reason === 'teardown-restore-failed'
      && /injected restore enumeration failure/.test(error.message)
      && /injected root dispose failure/.test(error.message)
      && error.teardownResult?.rootEngineResidual === true
      && error.teardownResult.rootEngineError.includes('injected root dispose failure')
      && error.teardownResult.restoreError.includes('injected restore enumeration failure')
      && error.teardownResult.errors.length === 2
  ))
  assert.equal(disposeCalls, 1)
  assert.equal(runtime.rootEngineFiber, fiber, 'failed dispose keeps the residual handle')
  assert.equal(runtime.rootEngineActive, true)
  assert.equal(runtime._restoring, false)
  assert.equal(runtime.modeState.rootEngineResidual, true)
  assert.match(runtime.modeState.rootEngineDisposeError, /injected root dispose failure/)
  assert.equal(runtime.health.has('modes'), true)
})

test('R04: partial takeover keeps both owned and leftover handles and marks external leftover edits as conflicts', async () => {
  const thirdParty = presetConfig('first')
  thirdParty.plugins[0].name = '@third-party/persona'
  let failed = false
  const fixture = hostFixture({
    compositions: [],
    presets: ['first', 'second'],
    updateHook: async ({ entry, options }) => {
      entry.options.config = options.config
      if (entry.options.id !== 'preset-second' || failed) return
      failed = true
      fixture.store['preset-first'].options.config = thirdParty
      throw new Error('injected failure after first ownership changed externally')
    },
  })
  const { runtime } = runtimeWith(fixture)
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
      && error.reason === 'rollback-incomplete'
      && error.bindings instanceof Map && error.bindings.size > 0
      && error.leftovers instanceof Map && error.leftovers.size > 0
  ))
  assert.equal(runtime.modeBindings.has('preset-first'), true, 'the externally modified leftover handle is kept')
  assert.equal(runtime.modeBindings.has('preset-second'), true, 'the disarmed owned handle is kept')
  assert.equal(runtime.externalConflicts.has('preset-first'), true,
    'leftover external modification is marked on the conflict track immediately')
  assert.equal(fixture.store['preset-first'].options.config, thirdParty)
  // Retrying must report the conflict instead of overwriting third-party content.
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_INCOMPATIBLE' && error.reason === 'binding-modified-externally'
  ))
  assert.equal(fixture.store['preset-first'].options.config, thirdParty)
  const modes = runtime.snapshot().modes
  assert.equal(modes.complete, false)
  assert.ok(modes.lostBindings.includes('preset-first'))
  await assert.rejects(() => runtime.teardown(), error => (
    (error.code === 'CURATOR_TAKEOVER_ROLLBACK_INCOMPLETE' || error.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED')
      && error.teardownResult?.unreleased?.entries?.includes('preset-first')
  ))
  assert.equal(fixture.store['preset-first'].options.config, thirdParty,
    'teardown never overwrites the third-party leftover')
})

test('R05: a declaration replaced before its write is kept as third-party content by the fail-closed sweep', async () => {
  const thirdParty = presetConfig('second')
  thirdParty.plugins.push({ id: 'third-party-note', name: '@third-party/note' })
  const fixture = hostFixture({
    compositions: [],
    presets: ['first', 'second'],
    updateHook: async ({ entry }) => {
      if (entry.options.id !== 'preset-first') return
      // A third party replaces the next declaration after preflight but before
      // its write. The takeover must refuse to write it and the fail-closed
      // sweep must skip it instead of disarming third-party content.
      fixture.store['preset-second'].options.config = thirdParty
    },
  })
  const { runtime } = runtimeWith(fixture)
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED'
      && error.reason === 'declaration-changed-during-takeover'
  ))
  assert.equal(fixture.getUpdates(), 2,
    'one apply and one rollback disarm; the third-party declaration is never written')
  assert.equal(fixture.store['preset-second'].options.config, thirdParty,
    'the third-party declaration is preserved verbatim')
  assert.equal(runtime.externalConflicts.has('preset-second'), true,
    'the refused declaration is on the conflict track so later rounds skip it')
  const modes = runtime.snapshot().modes
  assert.equal(modes.phase, 'error')
  assert.equal(modes.failClosed, false, 'untouched third-party content still has active native compaction')
  assert.equal(modes.nativeResidual.presets.some(item => item.entry === 'preset-second'), true)
  assert.deepEqual(modes.failClosedReport.skipped, ['preset-second'])
  await assert.rejects(() => runtime.bindModes(), error => (
    error.code === 'CURATOR_TAKEOVER_INCOMPATIBLE' && error.reason === 'binding-modified-externally'
  ))
  assert.equal(fixture.getUpdates(), 2, 'a retry reports the conflict instead of overwriting')
  await runtime.teardown()
  assert.equal(fixture.store['preset-second'].options.config, thirdParty)
})

test('F6: retryTakeover observes the raw failure of an in-flight background bind', async () => {
  let releaseUpdate
  const updateGate = new Promise(resolve => { releaseUpdate = resolve })
  let enteredUpdate
  const updateEntered = new Promise(resolve => { enteredUpdate = resolve })
  let firstUpdate = true
  const fixture = hostFixture({
    compositions: [],
    updateHook: async () => {
      if (!firstUpdate) return
      firstUpdate = false
      enteredUpdate()
      await updateGate
      throw new Error('injected background bind failure')
    },
  })
  const { runtime } = runtimeWith(fixture)
  const background = runtime.enqueueBind()
  await updateEntered
  const retrying = runtime.retryTakeover()
  releaseUpdate()
  const result = await retrying
  assert.equal(result.ok, false, 'an in-flight background failure must not be reported as success')
  assert.equal(result.code, 'CURATOR_TAKEOVER_UPDATE_FAILED')
  assert.match(result.error, /injected background bind failure/)
  assert.equal(result.modes.phase, 'error')
  assert.equal(result.modes.complete, false)
  const outcome = await background.then(() => 'fulfilled', error => error)
  assert.equal(outcome instanceof Error, true, 'the background promise still rejects for its raw observers')
  await runtime.teardown()
  assert.equal(fixture.store['preset-standard'].options.config.plugins[0].config[0].name, BASIC_ENGINE)
})

test('F6: retryTakeover after dispose is an observable failure, not success', async () => {
  const fixture = hostFixture({ compositions: [] })
  const { runtime } = runtimeWith(fixture)
  await runtime.bindModes()
  assert.equal(runtime.snapshot().modes.complete, true)
  const tornDown = await runtime.teardown()
  assert.equal(tornDown.ok, true)
  const result = await runtime.retryTakeover()
  assert.equal(result.ok, false)
  assert.equal(result.code, 'CURATOR_RUNTIME_DISPOSED')
  assert.equal(result.reason, 'runtime-disposed')
  assert.match(result.error, /disposed/)
  assert.equal(fixture.store['preset-standard'].options.config.plugins[0].config[0].name, BASIC_ENGINE,
    'a disposed runtime performs no declaration update')
})

test('F7: capabilities.rootEngine reflects the current lifecycle after mount and release', async () => {
  const fixture = hostFixture({ presets: [], compositions: [], registry: false })
  const { runtime, ctx } = runtimeWith(fixture, { registry: false })
  assert.deepEqual(runtime.capabilities.rootEngine, { supported: true, mounted: false, mode: 'root' })
  const fiber = Promise.resolve()
  let disposed = 0
  fiber.dispose = async () => { disposed += 1 }
  ctx.plugin = () => fiber
  await runtime.bindModes()
  assert.deepEqual(runtime.capabilities.rootEngine, { supported: true, mounted: true, mode: 'root' },
    'stored capabilities are refreshed after the root engine mounts')
  assert.deepEqual(runtime.snapshot().modes.capabilities.rootEngine, { supported: true, mounted: true, mode: 'root' })
  assert.equal(runtime.snapshot().modes.rootEngineActive, true)
  await runtime.teardown()
  assert.equal(disposed, 1)
  assert.equal(runtime.capabilities.rootEngine.mounted, false,
    'stored capabilities are refreshed after the root engine is released')
  assert.equal(runtime.snapshot().modes.capabilities.rootEngine.mounted, false)
})

test('N2: a disarm-only inactive preset stays inactive, never reports Curator takeover, and is restored by teardown', async () => {
  const fixture = hostFixture({ compositions: [] })
  const original = presetConfig('standard')
  const originalGroup = original.plugins.find(row => row.id === 'compaction')
  originalGroup.config.find(row => row.name === BASIC_ENGINE).disabled = true
  fixture.store['preset-standard'].options.config = original
  const { runtime } = runtimeWith(fixture)
  const result = await runtime.bindModes()
  assert.equal(result.loaded, 1)
  assert.equal(result.applied, 1, 'the inactive declaration was edited only to disarm active native mutators')
  assert.equal(result.inactive, 1)
  assert.deepEqual(result.disarmedOnly, ['preset-standard'])
  const modes = runtime.snapshot().modes
  assert.equal(modes.complete, false, 'inactive preset must not be reported as complete Curator ownership')
  assert.equal(modes.phase, 'degraded')
  assert.equal(modes.reason, 'preset-without-active-compaction')
  assert.deepEqual(modes.bound, [])
  assert.deepEqual(modes.boundModes, [])
  assert.equal(modes.coverage.length, 1)
  assert.equal(modes.coverage[0].entry, 'preset-standard')
  assert.equal(modes.coverage[0].state, 'inactive')
  assert.equal(modes.coverage[0].disarmOnly, true)
  assert.equal(modes.failClosed, true)
  assert.ok(modes.applied.includes('preset-standard'), 'disarm-only binding is tracked for teardown')
  const live = fixture.store['preset-standard'].options.config
  const liveGroup = live.plugins.find(row => row.id === 'compaction')
  const liveBasic = liveGroup.config.find(row => row.name === BASIC_ENGINE)
  assert.equal(liveBasic.disabled, true, 'the deliberately disabled native provider stays disabled')
  assert.equal(liveBasic.name, BASIC_ENGINE, 'no Curator provider is injected into an inactive preset')
  assert.equal(liveGroup.config.some(row => row.name === CURATOR_ENGINE), false)
  assert.equal(liveGroup.config.find(row => row.name === PRUNER_ENGINE).disabled, true,
    'the active native pruner was disarmed')
  const binding = runtime.modeBindings.get('preset-standard')
  assert.equal(binding?.disarmOnly, true)
  assert.equal(fixture.getUpdates(), 1)
  const tornDown = await runtime.teardown()
  assert.equal(tornDown.ok, true)
  assert.equal(runtime.modeBindings.size, 0)
  const restored = fixture.store['preset-standard'].options.config
  assert.deepEqual(restored, original)
  const restoredGroup = restored.plugins.find(row => row.id === 'compaction')
  assert.equal(restoredGroup.config.find(row => row.name === BASIC_ENGINE).disabled, true)
  assert.equal(restoredGroup.config.find(row => row.name === PRUNER_ENGINE).disabled, undefined,
    'teardown restores the disarm-only edit')
})
