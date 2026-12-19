import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import * as nodeFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  STATE_FORMAT,
  StateStoreError,
  canonicalJson,
  makeStateEnvelope,
  readStateDocument,
  stateChecksum,
  writeStateDocument,
} from '../src/runtime/state-store.js'
import {
  DEFAULTS,
  STATIC_FEASIBILITY_HORIZON,
  STATIC_REFERENCE_CONTEXT_WINDOW,
  checkpointBudgetTokens,
  contextWindowFeasibility,
  mergeSettings,
  resolveConfig,
} from '../src/runtime/config.js'
import Config from '../src/runtime/settings.js'
import { resolvePolicy } from '../src/compaction/policy.js'
import {
  BASIC_ENGINE,
  CURATOR_ENGINE,
  IMAGE_ENGINE,
  PRUNER_ENGINE,
  bindLoadedPresetsDetailed,
  bindPresetConfig,
  disarmPresetConfig,
  fingerprint,
  planPresetConfig,
  probeRootOwnership,
  restoreLoadedPresets,
} from '../src/runtime/mode-binding.js'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.dirname(testDir)

function tempRoot(label) {
  return mkdtempSync(path.join(os.tmpdir(), `curator-audit-${label}-`))
}

function backupNames(directory) {
  return readdirSync(directory).filter(name => name.endsWith('.bak'))
}

function lockArtifacts(directory) {
  return readdirSync(directory).filter(name => name.includes('.lock.') || name.endsWith('.lock')
    || name.includes('.tmp-') || name.endsWith('.tmp'))
}

function writeContender(file, options = {}) {
  const token = options.token ?? randomUUID()
  const pid = options.pid ?? process.pid
  mkdirSync(path.dirname(file), { recursive: true })
  const target = `${file}.lock.${token}`
  const record = {
    pid,
    token,
    ...(options.ticket === undefined ? {} : { ticket: options.ticket }),
    createdAt: new Date().toISOString(),
  }
  writeFileSync(target, `${JSON.stringify(record)}\n`, 'utf8')
  return { path: target, token, record }
}

function writeRaw(file, text) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf8')
}

// ---------------------------------------------------------------------------
// B01: already-owned / basic-disabled preset branches
// ---------------------------------------------------------------------------

function presetConfig(id) {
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

function compactionRows(config) {
  return config.plugins.find(row => row.id === 'compaction').config
}

function presetEntry(entryId, presetId = entryId.replace(/^preset-/, ''), config = presetConfig(presetId)) {
  return { options: { id: entryId, name: '@deepseek-ai/dsh-agent-preset', config } }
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

test('B01 already-owned preset publishes computed native disables and converges', async () => {
  const original = presetConfig('curator-preset')
  // Replace the basic provider with Curator while pruner/image-offload remain active.
  original.plugins[1].config[0] = { id: 'curator-compaction', name: CURATOR_ENGINE }
  const before = structuredClone(original)
  const plan = planPresetConfig(original)
  assert.equal(plan.state, 'already-owned')
  assert.equal(plan.changed, true, 'computed disables must not be dropped')
  const rows = compactionRows(plan.config)
  assert.equal(rows.find(row => row.id === 'tool-result-pruner').disabled, true)
  assert.equal(rows.find(row => row.id === 'image-offload').disabled, true)
  assert.equal(rows[0].name, CURATOR_ENGINE)
  assert.deepEqual(original, before, 'planning never mutates its input')
  assert.equal(planPresetConfig(plan.config).changed, false, 'repeated planning converges')
  assert.equal(planPresetConfig(plan.config).state, 'already-owned')

  const entry = presetEntry('preset-curator', 'curator-preset', original)
  const loader = fakeLoader([entry])
  const first = await bindLoadedPresetsDetailed(loader)
  assert.equal(loader.updates.length, 1)
  assert.equal(first.coverage[0].state, 'external-curator')
  assert.equal(compactionRows(entry.options.config).find(row => row.id === 'tool-result-pruner').disabled, true)
  assert.equal(compactionRows(entry.options.config).find(row => row.id === 'image-offload').disabled, true)
  assert.ok(first.bindings.has('preset-curator'))
  const second = await bindLoadedPresetsDetailed(loader)
  assert.equal(loader.updates.length, 1, 'second binding does not rewrite the converged declaration')
  assert.equal(second.coverage[0].state, 'external-curator')
  assert.equal(second.bindings.size, 0)
  const restored = await restoreLoadedPresets(loader, first.bindings)
  assert.deepEqual(restored.restored, ['preset-curator'])
  assert.equal(entry.options.config, original)
})

test('B01 basic-disabled preset disarms native mutators, is not claimed as Curator, and converges', async () => {
  const original = presetConfig('disabled-preset')
  original.plugins[1].config[0].disabled = true
  const before = structuredClone(original)
  const plan = planPresetConfig(original)
  assert.equal(plan.state, 'inactive')
  assert.equal(plan.reason, 'native-backend-disabled')
  assert.equal(plan.changed, true)
  const rows = compactionRows(plan.config)
  assert.equal(rows.find(row => row.id === 'compaction-basic').disabled, true, 'disabled provider stays disabled')
  assert.equal(rows.find(row => row.id === 'tool-result-pruner').disabled, true)
  assert.equal(rows.find(row => row.id === 'image-offload').disabled, true)
  assert.equal(rows.some(row => row.name === CURATOR_ENGINE), false, 'no Curator engine is installed')
  assert.deepEqual(original, before)
  assert.equal(planPresetConfig(plan.config).changed, false)
  assert.equal(planPresetConfig(plan.config).state, 'inactive')

  const entry = presetEntry('preset-disabled', 'disabled-preset', original)
  const loader = fakeLoader([entry])
  const first = await bindLoadedPresetsDetailed(loader)
  assert.equal(loader.updates.length, 1)
  assert.equal(first.coverage[0].state, 'inactive')
  assert.equal(first.coverage[0].reason, 'native-backend-disabled')
  assert.equal(first.bindings.size, 1, 'the written inactive declaration stays tracked for teardown')
  const inactiveBinding = first.bindings.get('preset-disabled')
  assert.equal(inactiveBinding.disarmOnly, true)
  assert.equal(inactiveBinding.original, original)
  assert.equal(inactiveBinding.originalDigest, fingerprint(original))
  assert.equal(inactiveBinding.appliedDigest, fingerprint(entry.options.config))
  assert.equal(inactiveBinding.entryId, 'preset-disabled')
  assert.equal(inactiveBinding.presetId, 'disabled-preset')
  assert.deepEqual(first.disarmedOnly, ['preset-disabled'])
  assert.equal(first.applied, 1)
  assert.equal(compactionRows(entry.options.config).some(row => row.name === CURATOR_ENGINE), false,
    'inactive is never reported as a Curator takeover')
  assert.equal(compactionRows(entry.options.config).find(row => row.id === 'image-offload').disabled, true)
  const second = await bindLoadedPresetsDetailed(loader)
  assert.equal(loader.updates.length, 1, 'repeated binding converges without another write')
  assert.equal(second.coverage[0].state, 'inactive')
  assert.equal(second.bindings.size, 0, 'without a baseline there is no new ownership to register')
  // With the owned baseline supplied, the already-disarmed plan hands the
  // saved handle back so a calling runtime round/teardown cannot lose it.
  const third = await bindLoadedPresetsDetailed(loader, () => {}, { baselines: first.bindings })
  assert.equal(loader.updates.length, 1)
  assert.equal(third.coverage[0].state, 'inactive')
  assert.equal(third.bindings.size, 1)
  assert.equal(third.bindings.get('preset-disabled').disarmOnly, true)
  assert.equal(third.bindings.get('preset-disabled').original, original)
  assert.equal(third.bindings.get('preset-disabled').appliedDigest, fingerprint(entry.options.config))
  const restored = await restoreLoadedPresets(loader, first.bindings)
  assert.deepEqual(restored.restored, ['preset-disabled'])
  assert.equal(entry.options.config, original)
  assert.equal(compactionRows(entry.options.config).find(row => row.id === 'tool-result-pruner').disabled, undefined)
  assert.equal(compactionRows(entry.options.config).find(row => row.id === 'image-offload').disabled, undefined)
  assert.equal(compactionRows(entry.options.config).find(row => row.id === 'compaction-basic').disabled, true,
    'the original disabled provider stays disabled after teardown')
  // The old shape would have returned inactive/changed:false and left native mutators active.
  const legacyBind = bindPresetConfig(original)
  assert.equal(legacyBind.changed, true)
  assert.equal(legacyBind.state, 'inactive')
})

// ---------------------------------------------------------------------------
// B02 / B05: envelope classification and explicit backup rebuilds
// ---------------------------------------------------------------------------

function rawEnvelope(kind, payload, schemaVersion = 2) {
  return `${JSON.stringify(makeStateEnvelope(kind, payload), null, 0)}\n`
}

test('B02 any envelope marker routes to verifyEnvelope; unknown format/kind/old envelopes are protected from backup rebuilds', () => {
  const kind = 'test-doc'
  const cases = []

  // Unknown format with a matching-looking kind/version.
  const unknownFormat = makeStateEnvelope(kind, { n: 1 })
  unknownFormat.format = '@foreign/state'
  cases.push(['unknown-format', `${JSON.stringify(unknownFormat)}\n`, 'STATE_UNSUPPORTED', 'unknown-format'])

  // Valid current envelope for another kind.
  cases.push(['kind-mismatch', rawEnvelope('other-doc', { n: 2 }), 'STATE_CORRUPT', 'kind-mismatch'])

  // A newer schema wins over the kind check.
  const newerOtherKind = makeStateEnvelope('other-doc', { n: 3 })
  newerOtherKind.schemaVersion = 99
  cases.push(['newer-than-kind', `${JSON.stringify(newerOtherKind)}\n`, 'STATE_NEWER', 'newer-schema'])

  // An older envelope with a foreign kind is an unsupported envelope, not legacy.
  const olderOtherKind = makeStateEnvelope('other-doc', { n: 4 })
  olderOtherKind.schemaVersion = 1
  cases.push(['old-envelope-before-kind', `${JSON.stringify(olderOtherKind)}\n`, 'STATE_UNSUPPORTED', 'unsupported-old-envelope'])

  // Only schemaVersion is present: still an envelope, never legacy.
  cases.push(['version-marker-only', `${JSON.stringify({ version: 2, schemaVersion: 2, entries: [] })}\n`, 'STATE_UNSUPPORTED', 'unknown-format'])
  cases.push(['kind-marker-only', `${JSON.stringify({ kind: 'test-doc', entries: [] })}\n`, 'STATE_UNSUPPORTED', 'unknown-format'])
  cases.push(['format-marker-only', `${JSON.stringify({ format: '@foreign/state', payload: {} })}\n`, 'STATE_UNSUPPORTED', 'unknown-format'])

  for (const [label, raw, code, reason] of cases) {
    const root = tempRoot(`b02-${label}`)
    const file = path.join(root, 'doc.json')
    writeRaw(file, raw)
    assert.throws(() => readStateDocument(file, { kind }), error => (
      error instanceof StateStoreError && error.code === code && error.reason === reason
    ), `${label}: read must raise ${code}/${reason}`)
    assert.throws(() => writeStateDocument(file, { n: 0 }, { kind }), error => (
      error.code === code && error.reason === reason
    ), `${label}: default write must raise ${code}/${reason}`)
    assert.throws(() => writeStateDocument(file, { n: 0 }, { kind, backupExisting: true }), error => (
      error.code === code && error.reason === reason
    ), `${label}: backupExisting must not unlock ${code}/${reason}`)
    assert.equal(readFileSync(file, 'utf8'), raw, `${label}: bytes untouched`)
    assert.deepEqual(backupNames(root), [], `${label}: no backup created`)
  }
})

test('B05 writeStateDocument refuses corrupt/legacy by default and only backs up on explicit backupExisting:true', () => {
  const kind = 'test-doc'
  const scenarios = [
    ['corrupt-json', '{"format":"broken"', 'STATE_CORRUPT', 'invalid-json', 'corrupt'],
    ['corrupt-integrity', `${JSON.stringify({ ...makeStateEnvelope(kind, { n: 1 }), payload: { n: 999 } })}\n`, 'STATE_CORRUPT', 'integrity-mismatch', 'corrupt'],
    ['legacy', `${JSON.stringify({ version: 1, entries: [{ n: 1 }] })}\n`, 'STATE_UNSUPPORTED', 'legacy-existing', 'legacy'],
  ]
  for (const [label, raw, code, reason, suffix] of scenarios) {
    const refusedRoot = tempRoot(`b05-refuse-${label}`)
    const refused = path.join(refusedRoot, 'doc.json')
    writeRaw(refused, raw)
    assert.throws(() => writeStateDocument(refused, { n: 2 }, { kind }), error => (
      error instanceof StateStoreError && error.code === code && error.reason === reason
    ), `${label}: default write refuses`)
    assert.equal(readFileSync(refused, 'utf8'), raw, `${label}: refused bytes unchanged`)
    assert.deepEqual(backupNames(refusedRoot), [], `${label}: refusal writes no backup`)

    const rebuildRoot = tempRoot(`b05-rebuild-${label}`)
    const rebuild = path.join(rebuildRoot, 'doc.json')
    writeRaw(rebuild, raw)
    const result = writeStateDocument(rebuild, { n: 2 }, { kind, backupExisting: true })
    assert.ok(result.backup, `${label}: explicit rebuild returns its backup`)
    assert.equal(path.basename(result.backup).includes(`.${suffix}-`), true)
    assert.equal(readFileSync(result.backup, 'utf8'), raw, `${label}: backup holds the exact original bytes`)
    assert.deepEqual(lockArtifacts(rebuildRoot), [], `${label}: lock released`)
    // A current valid envelope can be replaced normally without a backup.
    const normal = writeStateDocument(rebuild, { n: 3 }, { kind })
    assert.equal(normal.backup, undefined)
  }
})

test('B05 a failed read of the existing corrupt bytes refuses the overwrite instead of writing an empty backup', () => {
  const root = tempRoot('b05-read-fail')
  const file = path.join(root, 'doc.json')
  const raw = '{"format":"broken"'
  writeRaw(file, raw)
  let targetReads = 0
  const io = {
    readFileSync(target, ...rest) {
      if (path.resolve(String(target)) === path.resolve(file)) {
        targetReads += 1
        if (targetReads >= 2) {
          const error = new Error('injected EIO reading existing bytes')
          error.code = 'EIO'
          throw error
        }
      }
      return nodeFs.readFileSync(target, ...rest)
    },
  }
  assert.throws(() => writeStateDocument(file, { n: 2 }, { kind: 'test-doc', io, backupExisting: true }), error => (
    error instanceof StateStoreError && error.code === 'STATE_WRITE_FAILED' && error.reason === 'backup-read-failed'
  ))
  assert.ok(targetReads >= 2, 'the backup read was attempted')
  assert.equal(readFileSync(file, 'utf8'), raw)
  assert.deepEqual(backupNames(root), [], 'no empty .bak was written')
  assert.deepEqual(lockArtifacts(root), [])
})

// ---------------------------------------------------------------------------
// B09: JSON round-trip normalization, readback checks and isolation
// ---------------------------------------------------------------------------

test('B09 canonicalJson mirrors JSON.stringify toJSON/Date so checksums describe the persisted bytes', () => {
  const iso = '2026-01-02T03:04:05.000Z'
  const when = new Date(iso)
  assert.equal(canonicalJson(when), canonicalJson(iso))
  assert.equal(canonicalJson({ when }), canonicalJson({ when: iso }))
  const custom = {
    when,
    nested: { toJSON(key) { return `key:${key}` } },
    omitted: { toJSON() { return undefined } },
    list: [new Date(iso), undefined, Number.NaN],
  }
  const expected = {
    when: iso,
    nested: 'key:nested',
    list: [iso, null, null],
  }
  assert.equal(canonicalJson(custom), canonicalJson(expected))
  // Key-dependent toJSON matches JSON.stringify's property-name argument.
  assert.equal(JSON.stringify(custom), JSON.stringify(JSON.parse(JSON.stringify(custom))))

  const root = tempRoot('b09-natural')
  const file = path.join(root, 'doc.json')
  const payload = custom
  const written = writeStateDocument(file, payload, { kind: 'test-doc' })
  assert.equal(payload.when instanceof Date, true, 'normalization never mutates the caller payload')
  const onDisk = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(onDisk.payload, expected)
  assert.equal(onDisk.integrity, stateChecksum('test-doc', 2, expected))
  assert.equal(written.document.integrity, onDisk.integrity)
  const read = readStateDocument(file, { kind: 'test-doc' })
  assert.equal(read.status, 'ok')
  assert.deepEqual(read.payload, expected)
  assert.deepEqual(readStateDocument(file, { kind: 'test-doc' }).payload, expected, 'second read stays valid')
  assert.deepEqual(backupNames(root), [])
})

test('B09 unserializable payloads are rejected before anything is written', () => {
  const root = tempRoot('b09-reject')
  const file = path.join(root, 'doc.json')
  const circular = { a: 1 }
  circular.self = circular
  for (const [label, payload] of [
    ['bigint', { value: 10n }],
    ['circular', circular],
    ['root-undefined', undefined],
    ['root-function', () => 1],
  ]) {
    assert.throws(() => writeStateDocument(file, payload, { kind: 'test-doc' }), error => (
      error instanceof StateStoreError && error.code === 'STATE_WRITE_FAILED' && error.reason === 'invalid-payload'
    ), label)
    assert.equal(existsSync(file), false, `${label}: nothing was published`)
  }
  assert.deepEqual(lockArtifacts(root), [])
})

test('B09 a corrupt readback is quarantined and reported as a write failure', () => {
  const root = tempRoot('b09-readback-corrupt')
  const file = path.join(root, 'doc.json')
  const corruptText = '{"format":"dsh-context-curator/state","kind":"test-doc","schemaVersion":'
  let injected = false
  const io = {
    renameSync(source, destination) {
      nodeFs.renameSync(source, destination)
      if (!injected && path.resolve(String(destination)) === path.resolve(file) && String(source).endsWith('.tmp')) {
        injected = true
        nodeFs.writeFileSync(file, corruptText, 'utf8')
      }
    },
  }
  let failure
  assert.throws(() => writeStateDocument(file, { n: 1 }, { kind: 'test-doc', io }), error => {
    failure = error
    return error instanceof StateStoreError && error.code === 'STATE_WRITE_FAILED' && error.reason === 'readback-failed'
  })
  assert.equal(injected, true)
  assert.equal(typeof failure.quarantine, 'string')
  assert.equal(existsSync(file), false, 'the corrupt write is isolated out of the authority path')
  assert.equal(readFileSync(failure.quarantine, 'utf8'), corruptText)
  const quarantined = readdirSync(root).filter(name => name.includes('.corrupt-') && name.endsWith('.bak'))
  assert.equal(quarantined.length, 1)
  assert.equal(readStateDocument(file, { kind: 'test-doc' }).status, 'missing')
  assert.deepEqual(lockArtifacts(root), [])
})

test('B09 readback compares the envelope this write published, not merely any valid file', () => {
  const root = tempRoot('b09-readback-foreign')
  const file = path.join(root, 'doc.json')
  const foreignText = `${JSON.stringify(makeStateEnvelope('test-doc', { foreign: true }))}\n`
  let injected = false
  const io = {
    renameSync(source, destination) {
      nodeFs.renameSync(source, destination)
      if (!injected && path.resolve(String(destination)) === path.resolve(file) && String(source).endsWith('.tmp')) {
        injected = true
        nodeFs.writeFileSync(file, foreignText, 'utf8')
      }
    },
  }
  assert.throws(() => writeStateDocument(file, { mine: true }, { kind: 'test-doc', io }), error => (
    error instanceof StateStoreError && error.code === 'STATE_WRITE_FAILED' && error.reason === 'readback-failed'
  ))
  assert.equal(injected, true)
  assert.equal(readFileSync(file, 'utf8'), foreignText, 'a valid foreign/newer envelope is never quarantined or overwritten')
  assert.deepEqual(readdirSync(root).filter(name => name.includes('.corrupt-')), [])
  assert.deepEqual(readStateDocument(file, { kind: 'test-doc' }).payload, { foreign: true })
})

test('B09 an ENOTDIR ancestor is missing for read-only callers while writes still fail closed', () => {
  const root = tempRoot('b09-enotdir')
  const ancestor = path.join(root, 'state-file')
  const file = path.join(ancestor, 'sessions', 'session.tombstone')
  writeFileSync(ancestor, 'not a directory')
  const io = {
    readFileSync(target, ...args) {
      if (path.resolve(String(target)) === path.resolve(file)) {
        const error = new Error('not a directory')
        error.code = 'ENOTDIR'
        throw error
      }
      return nodeFs.readFileSync(target, ...args)
    },
  }
  assert.equal(readStateDocument(file, { kind: 'test-doc', io }).status, 'missing',
    'POSIX ENOTDIR must not bypass the emergency read-only degradation path')
  assert.throws(
    () => writeStateDocument(file, { n: 1 }, { kind: 'test-doc', io }),
    error => error instanceof StateStoreError && error.code === 'STATE_WRITE_FAILED'
      && error.reason === 'lock-failed' && ['ENOTDIR', 'ENOENT'].includes(error.cause?.code),
    'the same unavailable path must never accept a write',
  )
})

// ---------------------------------------------------------------------------
// B03 / B04 / B07: shared budget feasibility and policy validation
// ---------------------------------------------------------------------------

test('B03 shared budget helper matches resolvePolicy token-for-token across windows and memory modes', () => {
  const configs = [
    resolveConfig({}),
    resolveConfig({ memory: { enabled: false } }),
    resolveConfig({ triggerPercent: 40, targetPercent: 10, retainPercent: 5, minShadowPercent: 8, memory: { enabled: false } }),
    resolveConfig({ triggerPercent: 60, targetPercent: 25, retainPercent: 5, minShadowPercent: 10, memory: { enabled: false } }),
  ]
  for (const config of configs) {
    for (const window of [32768, 128000, 1_048_576]) {
      for (const reserved of [0, 2048]) {
        const feasibility = contextWindowFeasibility(config, window, { reservedTokens: reserved })
        let policy
        try {
          policy = resolvePolicy(config, { context: { contextWindow: window }, defaultMaxTokens: reserved }, { config: { maxTokens: reserved } })
        } catch (error) {
          assert.equal(feasibility.feasible, false, `${window}/${reserved}: helper must agree the runtime rejects`)
          assert.match(feasibility.issues[0].message, /budget|shares|exceed|exceeds|below|leaves no working/)
          continue
        }
        assert.equal(feasibility.feasible, true, `${window}/${reserved}: helper must agree the runtime accepts`)
        const budget = checkpointBudgetTokens(policy.target, config.memory.enabled === true)
        assert.equal(budget.summaryTokens, policy.summaryTokens)
        assert.equal(budget.memoryTokens, policy.memoryTokens)
        assert.equal(budget.checkpointOverheadTokens, policy.checkpointOverheadTokens)
        assert.equal(budget.checkpointReserveTokens, policy.checkpointReserveTokens)
        assert.equal(feasibility.trigger, policy.trigger)
        assert.equal(feasibility.target, policy.target)
        assert.equal(feasibility.retain, policy.retain)
        assert.equal(feasibility.minShadowTokens, policy.minShadowTokens)
        assert.equal(feasibility.admission, policy.admission)
      }
    }
  }
})

test('B03 static validation keeps token floors for impossible budgets but still accepts configurations legal on large windows', () => {
  // Legal on the official large window but infeasible on a 32768 window: it
  // must remain saveable (compatibility), with runtime explaining the actual route.
  const borderline = { triggerPercent: 20, targetPercent: 10, retainPercent: 8, minShadowPercent: 5 }
  const largeOnly = resolveConfig(borderline)
  assert.ok(Config(borderline), 'Host Config must still accept a large-window-only configuration')
  const atReference = contextWindowFeasibility(largeOnly, STATIC_REFERENCE_CONTEXT_WINDOW, { reservedTokens: 0 })
  assert.equal(atReference.feasible, false)
  assert.equal(atReference.issues[0].code, 'checkpoint-budget')
  const atHorizon = contextWindowFeasibility(largeOnly, STATIC_FEASIBILITY_HORIZON, { reservedTokens: 0 })
  assert.equal(atHorizon.feasible, true)
  assert.throws(() => resolvePolicy(largeOnly, { context: { contextWindow: 32768 }, defaultMaxTokens: 0 }, { config: { maxTokens: 0 } }),
    /retain budget .* exceeds target/)
  const largePolicy = resolvePolicy(largeOnly, { context: { contextWindow: 1_048_576 }, defaultMaxTokens: 0 }, { config: { maxTokens: 0 } })
  assert.equal(largePolicy.target, Math.floor(1_048_576 * 10 / 100))

  // A combination infeasible at both the common and large windows is truly
  // doomed and stays refused by both static and runtime validation.
  const doomed = { triggerPercent: 11, targetPercent: 10, retainPercent: 9, minShadowPercent: 1 }
  assert.throws(() => resolveConfig(doomed), /retainPercent plus the checkpoint budget must fit within targetPercent/)
  assert.throws(() => Config(doomed), /retainPercent plus the checkpoint budget must fit within targetPercent/)

  // Turning memory off removes the 384-token floor and makes the same factors feasible at 32768.
  const noMemory = resolveConfig({ ...borderline, memory: { enabled: false } })
  assert.equal(contextWindowFeasibility(noMemory, STATIC_REFERENCE_CONTEXT_WINDOW, { reservedTokens: 0 }).feasible, true)
  resolvePolicy(noMemory, { context: { contextWindow: 32768 }, defaultMaxTokens: 0 }, { config: { maxTokens: 0 } })
  // But the same factors are still infeasible on a 4096-token window at runtime.
  const smallMemoryOff = contextWindowFeasibility(noMemory, 4096, { reservedTokens: 0 })
  assert.equal(smallMemoryOff.feasible, false)
  assert.throws(() => resolvePolicy(noMemory, { context: { contextWindow: 4096 }, defaultMaxTokens: 0 }, { config: { maxTokens: 0 } }), /retain budget .* exceeds target/)

  // A trigger that cannot fit the 5% safety margin is impossible on every window without output reservation.
  assert.throws(() => resolveConfig({ triggerPercent: 100, targetPercent: 20, retainPercent: 5, minShadowPercent: 10 }),
    /triggerPercent must fit inside the admission budget/)

  // Defaults work on 32768 and 128000; on 4096 the memory floor fails explicitly at runtime, not silently.
  const defaults = resolveConfig({})
  for (const window of [32768, 128000]) {
    const policy = resolvePolicy(defaults, { context: { contextWindow: window }, defaultMaxTokens: 0 }, { config: { maxTokens: 0 } })
    assert.ok(policy.retain + policy.checkpointReserveTokens <= policy.target)
  }
  const tiny = contextWindowFeasibility(defaults, 4096, { reservedTokens: 0 })
  assert.equal(tiny.feasible, false)
  assert.equal(tiny.issues[0].code, 'checkpoint-budget')
  assert.throws(() => resolvePolicy(defaults, { context: { contextWindow: 4096 }, defaultMaxTokens: 0 }, { config: { maxTokens: 0 } }),
    /retain budget .* exceeds target/)
})

test('B04 switching memoryEnabled revalidates retained model policies; B07 non-array policies are rejected', () => {
  const factors = { triggerPercent: 11, targetPercent: 10, retainPercent: 9, minShadowPercent: 1 }
  const base = resolveConfig({ memory: { enabled: false }, modelPolicies: [{ provider: 'p', model: 'm', ...factors }] })
  assert.equal(base.modelPolicies.length, 1)
  assert.throws(() => mergeSettings(base, { memoryEnabled: true }), /model policy retainPercent plus the checkpoint budget/)
  // Explicitly replacing the policies clears the stale combination.
  const cleared = mergeSettings(base, { memoryEnabled: true, modelPolicies: [] })
  assert.equal(cleared.memory.enabled, true)
  assert.deepEqual(cleared.modelPolicies, [])
  // A policy that fits with memory stays valid when toggled.
  const legal = resolveConfig({ memory: { enabled: false }, modelPolicies: [{ provider: 'p', model: 'm', triggerPercent: 50, targetPercent: 20, retainPercent: 5, minShadowPercent: 8 }] })
  assert.equal(mergeSettings(legal, { memoryEnabled: true }).modelPolicies.length, 1)

  for (const bad of [null, {}, 'x', 42]) {
    assert.throws(() => resolveConfig({ modelPolicies: bad }), /modelPolicies must be an array/, `resolveConfig ${String(bad)}`)
    assert.throws(() => mergeSettings(base, { modelPolicies: bad }), /modelPolicies must be an array/, `mergeSettings ${String(bad)}`)
  }
  assert.throws(() => Config({ modelPolicies: null }), /array|invalid/i)
  assert.throws(() => Config({ modelPolicies: { provider: 'p', model: 'm' } }), /array|invalid/i)
  assert.equal('issues' in Config['~standard'].validate({ modelPolicies: null }), true)
  assert.deepEqual(DEFAULTS.modelPolicies, [])
})

// ---------------------------------------------------------------------------
// B06: failClosed reflects the real residual native state
// ---------------------------------------------------------------------------

test('B06 a pre-write conflict with active native compaction is reported as not fail-closed', async () => {
  const first = presetEntry('preset-first')
  const second = presetEntry('preset-second')
  let conflictConfig
  const loader = fakeLoader([first, second], {
    async update(entry, options) {
      if (entry.options.id === 'preset-first') {
        entry.options.config = options.config
        // Third party replaces the next declaration with a different active-native preset.
        conflictConfig = presetConfig('second')
        conflictConfig.plugins[0].name = '@third-party/persona'
        second.options.config = conflictConfig
        return
      }
      entry.options.config = options.config
    },
  })
  const events = []
  let failure
  await assert.rejects(() => bindLoadedPresetsDetailed(loader, (event, fields) => events.push([event, fields])), error => {
    failure = error
    return error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED' && error.reason === 'declaration-changed-during-takeover'
  })
  // First owned preset was fully rolled back/disarmed; second still has active native rows.
  assert.equal(disarmPresetConfig(first.options.config).changed, false)
  assert.equal(disarmPresetConfig(second.options.config).changed, true)
  assert.equal(failure.details.failClosed, false, 'active native compaction remains in the conflicting preset')
  assert.equal(failure.details.residualInspection, true)
  assert.equal(failure.details.residualNative.some(item => item.entry === 'preset-second'
    && item.native.includes(BASIC_ENGINE) && item.native.includes(PRUNER_ENGINE) && item.native.includes(IMAGE_ENGINE)), true)
  assert.equal(failure.residualNative.length, 1)
  assert.match(failure.message, /native compaction is still active in preset-second/)
  const failedEvent = events.find(([event]) => event === 'mode-bind-failed')
  assert.equal(failedEvent[1].disarmed, false)
})

test('B06 a pre-write conflict whose declaration already has native disabled is genuinely fail-closed', async () => {
  const entry = presetEntry('preset-first')
  const original = entry.options.config
  const planned = bindPresetConfig(original).config
  const loader = fakeLoader([entry])
  let snapshots = 0
  let failure
  await assert.rejects(() => bindLoadedPresetsDetailed(loader, () => {}, {
    snapshot() {
      if (snapshots === 0) entry.options.config = planned
      snapshots += 1
    },
  }), error => {
    failure = error
    return error.code === 'CURATOR_TAKEOVER_UPDATE_FAILED' && error.reason === 'declaration-changed-during-takeover'
  })
  assert.equal(loader.updates.length, 0)
  assert.equal(failure.details.failClosed, true, 'the actual declaration has no active native backend')
  assert.deepEqual(failure.details.residualNative, [])
  assert.equal(failure.details.residualInspection, true)
  assert.equal(failure.leftovers.size, 0)
})

test('B06 failClosed is true when rollback is incomplete only because the live declaration is already disarmed', async () => {
  const first = presetEntry('preset-first')
  const second = presetEntry('preset-second')
  const originalFirst = first.options.config
  const originalSecond = second.options.config
  const disarmedFirst = disarmPresetConfig(originalFirst).config
  const disarmedSecond = disarmPresetConfig(originalSecond).config
  const loader = fakeLoader([first, second], {
    async update(entry, options) {
      if (entry.options.id === 'preset-first') {
        entry.options.config = options.config
        return
      }
      // A third party disarms both declarations and the second update then fails.
      first.options.config = disarmedFirst
      second.options.config = disarmedSecond
      throw new Error('injected apply failure after external disarm')
    },
  })
  let failure
  await assert.rejects(() => bindLoadedPresetsDetailed(loader), error => {
    failure = error
    return error.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
  })
  assert.deepEqual(failure.details.rollback.skipped, ['preset-first'])
  assert.equal(failure.details.failClosed, true, 'no active native backend actually remains')
  assert.deepEqual(failure.details.residualNative, [])
  assert.equal(failure.details.residualInspection, true)
  assert.equal(disarmPresetConfig(first.options.config).changed, false)
  assert.equal(disarmPresetConfig(second.options.config).changed, false)
})

// ---------------------------------------------------------------------------
// B08 / B10 / B11: root ownership probe and disarm traversal
// ---------------------------------------------------------------------------

test('B08 probeRootOwnership counts only ACTIVE Curator fibers while staying compatible with fiber-less doubles', () => {
  const activeRow = {
    options: { id: 'curator-compaction', name: CURATOR_ENGINE, disabled: false },
    fiber: { state: 2 },
    disabled: false,
  }
  const command = {
    options: { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact', disabled: false },
    fiber: { state: 2 },
    disabled: false,
  }
  // A plain structural test double without any fiber property still counts.
  const plainDouble = {
    store: { 'curator-compaction': { options: { id: 'curator-compaction', name: CURATOR_ENGINE } } },
  }
  assert.equal(probeRootOwnership(plainDouble).ok, true)

  const withoutFiber = {
    store: {
      'curator-compaction': { options: { id: 'curator-compaction', name: CURATOR_ENGINE }, fiber: undefined },
      'command-compact': command,
    },
  }
  let result = probeRootOwnership(withoutFiber)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'curator-root-missing', 'an explicit missing fiber is not an active engine')
  assert.equal(result.curatorEngines, 0)

  const nullFiber = {
    store: { 'curator-compaction': { options: { id: 'curator-compaction', name: CURATOR_ENGINE }, fiber: null } },
  }
  assert.equal(probeRootOwnership(nullFiber).reason, 'curator-root-missing')

  const nonActive = {
    store: {
      'curator-compaction': { ...activeRow, fiber: { state: 1 } },
      'curator-compaction-2': { ...activeRow, options: { ...activeRow.options, id: 'curator-compaction-2' }, fiber: { state: 3 } },
    },
  }
  result = probeRootOwnership(nonActive)
  assert.equal(result.reason, 'curator-root-missing')
  assert.equal(result.curatorEngines, 0)

  const oneActive = {
    store: {
      'curator-compaction': activeRow,
      'curator-compaction-stale': { ...activeRow, options: { ...activeRow.options, id: 'curator-compaction-stale' }, fiber: { state: 3 } },
      'curator-compaction-importing': { ...activeRow, options: { ...activeRow.options, id: 'curator-compaction-importing' }, fiber: { state: 1 } },
      'curator-compaction-nofiber': { options: { id: 'curator-compaction-nofiber', name: CURATOR_ENGINE }, fiber: undefined },
      'command-compact': command,
    },
  }
  result = probeRootOwnership(oneActive)
  assert.equal(result.ok, true)
  assert.equal(result.curatorEngines, 1)
})

test('B10 disarmPresetConfig descends only into group:true rows and leaves normal plugin config data alone', () => {
  const nestedData = [
    { id: 'tool-result-pruner', name: PRUNER_ENGINE, config: { keep: true } },
    { id: 'image-offload', name: IMAGE_ENGINE, disabled: false },
  ]
  const original = {
    id: 'data-preset',
    plugins: [
      { id: 'notes', name: '@third-party/notes', config: nestedData },
      { id: 'settings-blob', name: '@third-party/settings', config: [{ name: BASIC_ENGINE, disabled: false }] },
    ],
  }
  const snapshot = structuredClone(original)
  const result = disarmPresetConfig(original)
  assert.equal(result.changed, false)
  assert.equal(result.config, original)
  assert.deepEqual(original, snapshot)

  // Real preset shape: the cordis group is still traversed and disarmed.
  const real = presetConfig('real')
  const disarmed = disarmPresetConfig(real)
  assert.equal(disarmed.changed, true)
  assert.deepEqual(disarmed.native, [BASIC_ENGINE, IMAGE_ENGINE, PRUNER_ENGINE].sort())
  const rows = compactionRows(disarmed.config)
  for (const row of rows.filter(item => [BASIC_ENGINE, PRUNER_ENGINE, IMAGE_ENGINE].includes(item.name))) {
    assert.equal(row.disabled, true, `${row.name} in the group is disabled`)
  }
  assert.equal(rows.find(row => row.name === '@deepseek-ai/dsh-command-compact').disabled, undefined)
  assert.equal(disarmed.config.plugins[0], real.plugins[0])
  assert.equal(disarmPresetConfig(disarmed.config).changed, false)
})

test('B11 unknown compaction providers are detected by provided service or broadened naming without flagging normal plugins', () => {
  const activeCurator = {
    options: { id: 'curator-compaction', name: CURATOR_ENGINE },
    fiber: { state: 2, provisions: new Set([{ name: 'compaction' }]) },
  }
  const allowedCommand = {
    options: { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
    fiber: { state: 2, provisions: new Set([{ name: 'commandRegistry' }]) },
  }
  const normalPlugins = [
    { options: { id: 'persona', name: '@deepseek-ai/dsh-persona' }, fiber: { state: 2, provisions: new Set([{ name: 'persona' }]) } },
    { options: { id: 'telemetry', name: '@third-party/acme-telemetry' }, fiber: { state: 2, provisions: new Set([{ name: 'telemetry' }]) } },
    { options: { id: 'curator-runtime', name: '@hchenx/dsh-context-curator' }, fiber: { state: 2, provisions: new Set([{ name: 'curatorRuntime' }]) } },
  ]
  const base = { store: {}, entries() { return Object.values(this.store) } }
  Object.assign(base.store, {
    'curator-compaction': activeCurator,
    'command-compact': allowedCommand,
    ...Object.fromEntries(normalPlugins.map(entry => [entry.options.id, entry])),
  })
  assert.equal(probeRootOwnership(base).ok, true, 'normal unrelated plugins must not be misclassified')
  assert.deepEqual(probeRootOwnership(base).unknownActive, [])

  // A provider whose package name does not mention "compaction" is caught by the service it provides.
  const disguised = {
    ...base,
    store: {
      ...base.store,
      shrinker: {
        options: { id: 'shrinker', name: '@third-party/context-squeezer' },
        fiber: { state: 2, provisions: new Set([{ name: 'compaction' }]) },
      },
    },
  }
  let result = probeRootOwnership(disguised)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'unknown-root-compaction')
  assert.deepEqual(result.unknownActive, ['@third-party/context-squeezer'])

  // A pruner-service provider under an unrelated name is also caught.
  const prunerService = {
    ...base,
    store: {
      ...base.store,
      otherPruner: {
        options: { id: 'other-pruner', name: '@third-party/cleanup' },
        fiber: { state: 2, provisions: new Set([{ name: 'toolResultPruner' }]) },
      },
    },
  }
  result = probeRootOwnership(prunerService)
  assert.equal(result.reason, 'unknown-root-compaction')
  assert.deepEqual(result.unknownActive, ['@third-party/cleanup'])

  // Name fallback for fiber-less rows: broader than /compaction/, still bounded.
  for (const name of ['@third-party/acme-compactor', '@third-party/context-shrinker', '@acme/auto-summarizer', '@acme/llm-pruner']) {
    const named = {
      ...base,
      store: { ...base.store, extra: { options: { id: 'extra', name }, fiber: { state: 2 } } },
    }
    result = probeRootOwnership(named)
    assert.equal(result.ok, false, name)
    assert.equal(result.reason, 'unknown-root-compaction', name)
    assert.deepEqual(result.unknownActive, [name])
  }
  // Known native names still report as native, not unknown.
  const native = {
    ...base,
    store: {
      ...base.store,
      'compaction-basic': { options: { id: 'compaction-basic', name: BASIC_ENGINE }, fiber: { state: 2, provisions: new Set([{ name: 'compaction' }]) } },
    },
  }
  result = probeRootOwnership(native)
  assert.equal(result.reason, 'native-root-active')
  assert.deepEqual(result.unknownActive, [])
})

// ---------------------------------------------------------------------------
// B12: cross-process lock, concurrent migration and write serialization
// ---------------------------------------------------------------------------

function runChild(script, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], {
      cwd: repoRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

const stateStoreUrl = pathToFileURL(path.join(repoRoot, 'src', 'runtime', 'state-store.js')).href

test('B12 concurrent processes writing the same document never corrupt or tear it', async () => {
  const root = tempRoot('b12-writers')
  const file = path.join(root, 'doc.json')
  const script = [
    `import { writeStateDocument } from ${JSON.stringify(stateStoreUrl)}`,
    'const [file, worker, count] = process.argv.slice(1)',
    'for (let seq = 0; seq < Number(count); seq += 1) {',
    '  writeStateDocument(file, { worker: Number(worker), seq, text: "x".repeat(1500) }, { kind: "test-doc" })',
    '}',
    'process.stdout.write("done")',
  ].join('\n')
  const workers = 4
  const rounds = 15
  const results = await Promise.all(Array.from({ length: workers }, (_, worker) => (
    runChild(script, [file, String(worker), String(rounds)])
  )))
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr || result.stdout)
    assert.equal(result.stdout, 'done')
  }
  const read = readStateDocument(file, { kind: 'test-doc' })
  assert.equal(read.status, 'ok')
  assert.equal(read.payload.text.length, 1500)
  assert.equal(read.payload.worker >= 0 && read.payload.worker < workers, true)
  assert.equal(read.payload.seq >= 0 && read.payload.seq < rounds, true)
  const names = readdirSync(root)
  assert.deepEqual(names.filter(name => name.includes('.lock.') || name.includes('.tmp-')), [], 'no lock or temp files remain')
  assert.deepEqual(names.filter(name => name.endsWith('.bak')), [], 'no backups were created for valid replacements')
})

test('B12 a transient Windows sharing error updating our own lock ticket is retried',
  { skip: process.platform !== 'win32' }, () => {
    const root = tempRoot('b12-lock-rename-retry')
    const file = path.join(root, 'doc.json')
    let injected = false
    const io = {
      renameSync(source, destination) {
        if (!injected && String(destination).includes('.lock.') && existsSync(destination)) {
          injected = true
          const error = new Error('simulated transient sharing violation')
          error.code = 'EPERM'
          throw error
        }
        return nodeFs.renameSync(source, destination)
      },
    }
    const written = writeStateDocument(file, { n: 1 }, { kind: 'test-doc', io })
    assert.equal(injected, true, 'the existing ticket record was replaced')
    assert.equal(written.document.payload.n, 1)
    assert.deepEqual(readStateDocument(file, { kind: 'test-doc' }).payload, { n: 1 })
    assert.deepEqual(lockArtifacts(root), [], 'retrying leaves neither a temporary nor a lock record behind')
  })

test('B12 concurrent first migrations serialize, back up once, and never downgrade the published envelope', async () => {
  const root = tempRoot('b12-migrate')
  const file = path.join(root, 'doc.json')
  const legacy = `${JSON.stringify({ version: 1, items: ['a', 'b', 'c'] })}\n`
  writeRaw(file, legacy)
  const script = [
    `import { readStateDocument } from ${JSON.stringify(stateStoreUrl)}`,
    'const [file] = process.argv.slice(1)',
    'const result = readStateDocument(file, { kind: "test-doc", migrate: parsed => ({ fromVersion: 1, payload: { version: 2, items: parsed.items } }) })',
    'process.stdout.write(JSON.stringify({ status: result.status, payload: result.payload }))',
  ].join('\n')
  const results = await Promise.all(Array.from({ length: 6 }, () => runChild(script, [file])))
  const statuses = []
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr || result.stdout)
    const output = JSON.parse(result.stdout)
    assert.deepEqual(output.payload, { version: 2, items: ['a', 'b', 'c'] })
    statuses.push(output.status)
  }
  assert.equal(statuses.filter(status => status === 'migrated').length, 1, 'exactly one process performs the migration')
  assert.equal(statuses.filter(status => status === 'ok').length, 5)
  const envelope = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(envelope.format, STATE_FORMAT)
  assert.equal(envelope.kind, 'test-doc')
  assert.equal(envelope.schemaVersion, 2)
  assert.equal(envelope.migratedFrom, 1)
  assert.equal(envelope.integrity, stateChecksum('test-doc', 2, { version: 2, items: ['a', 'b', 'c'] }))
  const names = readdirSync(root)
  assert.equal(names.filter(name => name.includes('.v1-') && name.endsWith('.bak')).length, 1, 'one byte-for-byte backup')
  assert.deepEqual(names.filter(name => name.includes('.lock.') || name.includes('.tmp-')), [])
})

test('B12 a non-cooperating replacement between decision and publish is never overwritten', () => {
  const root = tempRoot('b12-cas')
  const file = path.join(root, 'doc.json')
  const initial = writeStateDocument(file, { generation: 1 }, { kind: 'test-doc' })
  const newerText = `${JSON.stringify(makeStateEnvelope('test-doc', { generation: 2 }))}\n`
  let injected = false
  const io = {
    fsyncSync(descriptor) {
      nodeFs.fsyncSync(descriptor)
      if (!injected) {
        injected = true
        // Simulate an external, non-locking writer publishing newer state
        // after this call read the document but before it renames its file.
        nodeFs.writeFileSync(file, newerText, 'utf8')
      }
    },
  }
  assert.throws(() => writeStateDocument(file, { generation: 3 }, { kind: 'test-doc', io }), error => (
    error instanceof StateStoreError && error.code === 'STATE_CONFLICT' && error.reason === 'concurrent-modification'
  ))
  assert.equal(injected, true)
  assert.equal(readFileSync(file, 'utf8'), newerText, 'the newer external state is preserved byte-for-byte')
  assert.deepEqual(readStateDocument(file, { kind: 'test-doc' }).payload, { generation: 2 })
  assert.equal(initial.document.payload.generation, 1)
  assert.deepEqual(lockArtifacts(root), [])
})

test('N1 dead contender records are reclaimed by unique token without touching a live contender', () => {
  const root = tempRoot('n1-dead-contenders')
  const file = path.join(root, 'doc.json')
  const deadPid = 2_000_000_000
  const deadReady = writeContender(file, { pid: deadPid, ticket: 5 })
  const deadChoosing = writeContender(file, { pid: deadPid })
  const live = writeContender(file, { pid: process.pid, ticket: 0 })
  let waitsSeen = 0
  const start = Date.now()
  const written = writeStateDocument(file, { n: 1 }, {
    kind: 'test-doc',
    lockHooks: {
      beforeLockWait({ waits }) {
        waitsSeen = waits
        // Release the live blocker only after the writer has waited on it.
        if (waits === 2) rmSync(live.path, { force: true })
      },
    },
  })
  assert.equal(written.document.payload.n, 1)
  assert.ok(waitsSeen >= 2, 'the live lower-ticket contender blocked entry until released')
  assert.equal(existsSync(deadReady.path), false, 'the dead ready contender is reclaimed by its unique path')
  assert.equal(existsSync(deadChoosing.path), false, 'the dead choosing contender is reclaimed too')
  assert.equal(existsSync(live.path), false)
  assert.deepEqual(lockArtifacts(root), [])
  assert.ok(Date.now() - start < 5000, 'dead records do not cause a stall or leak')
})

test('N1 deterministic interleaving: a live contender published after a dead judgment is never moved or deleted and preempts by ticket', () => {
  const root = tempRoot('n1-interleaving')
  const file = path.join(root, 'doc.json')
  const deadPid = 2_000_000_000
  const dead = writeContender(file, { pid: deadPid, ticket: 5 })
  let contender = null
  let fresh = null
  const events = []
  const hooks = {
    beforeTicketComputation() {
      // A legitimate lower-ticket contender already exists before we choose.
      contender = writeContender(file, { pid: process.pid, ticket: 0 })
      events.push('lower-ticket-published')
    },
    beforeDeadContenderRemoved({ path: removedPath, token }) {
      if (removedPath === dead.path) {
        assert.equal(token, dead.token)
        assert.equal(existsSync(contender.path), true, 'the live contender was not touched by dead cleanup')
        // The exact bug scenario: at the moment the old protocol judged the
        // lock dead, another live writer publishes a new lock (unique path).
        fresh = writeContender(file, { pid: process.pid, ticket: 0 })
        events.push('new-live-published-after-dead-judgment')
      }
    },
    beforeLockWait({ waits }) {
      if (waits === 0) {
        assert.equal(existsSync(dead.path), false, 'only the dead unique path was reclaimed')
        assert.equal(existsSync(contender.path), true, 'the pre-existing live contender is still present')
        assert.equal(existsSync(fresh.path), true, 'the newly published live lock is still present')
        events.push('both-live-contenders-observed')
      }
      if (waits === 2) rmSync(contender.path, { force: true })
      if (waits === 5) rmSync(fresh.path, { force: true })
    },
  }
  const written = writeStateDocument(file, { n: 1 }, { kind: 'test-doc', lockHooks: hooks })
  assert.equal(written.document.payload.n, 1)
  assert.deepEqual(events, [
    'lower-ticket-published',
    'new-live-published-after-dead-judgment',
    'both-live-contenders-observed',
  ])
  // Both new live locks outlived the dead-record cleanup and had to be
  // released by their own owner hooks before our writer could enter.
  assert.equal(existsSync(dead.path), false)
  assert.equal(existsSync(fresh.path), false)
  assert.deepEqual(lockArtifacts(root), [])
})

test('N1 equal-ticket contenders are ordered by token; a later smaller token preempts without moving our record', () => {
  const root = tempRoot('n1-tiebreak')
  const file = path.join(root, 'doc.json')
  let rival = null
  const events = []
  const hooks = {
    afterTicketPublished({ path: ownPath, token, ticket }) {
      // Same ticket, lexicographically smaller token: it must win the tie.
      rival = writeContender(file, { pid: process.pid, token: '00000000-0000-4000-8000-000000000001', ticket })
      events.push({ ownPath, ticket, rivalPath: rival.path })
    },
    beforeLockWait({ waits }) {
      if (waits === 0) {
        assert.equal(existsSync(rival.path), true, 'the smaller-token rival is never displaced')
        assert.equal(existsSync(events[0].ownPath), true, 'our own unique record remains in place')
      }
      if (waits === 2) rmSync(rival.path, { force: true })
    },
  }
  writeStateDocument(file, { n: 1 }, { kind: 'test-doc', lockHooks: hooks })
  assert.equal(events.length, 1)
  assert.equal(events[0].ticket >= 1, true)
  assert.deepEqual(readStateDocument(file, { kind: 'test-doc' }).payload, { n: 1 })
  assert.deepEqual(lockArtifacts(root), [])
})
