import test from 'node:test'
import assert from 'node:assert/strict'
import Config, { mergeSettings } from '../src/runtime/settings.js'
import { DEFAULTS, applyModelPolicy, resolveConfig } from '../src/runtime/config.js'
import { CuratorEngine } from '../src/compaction/engine.js'
import { resolveConfig as resolveHostConfig } from '@deepseek-ai/cordis'

test('the Host Config schema rejects illegal cross-field settings before they can persist', () => {
  assert.equal(Config.type, 'object')
  assert.equal(Config['~standard'].vendor, 'schemastery')
  assert.ok(Object.keys(Config.dict).includes('triggerPercent'))
  assert.throws(() => Config({ triggerPercent: 20, targetPercent: 24 }), /targetPercent must be below triggerPercent/)
  assert.throws(() => Config({ targetPercent: 5, retainPercent: 6 }), /retainPercent must be below targetPercent/)
  assert.throws(() => Config({ triggerPercent: 53, targetPercent: 50, retainPercent: 6, minShadowPercent: 8 }),
    /minShadowPercent must not exceed triggerPercent - targetPercent/)
  assert.throws(() => Config({ triggerPercent: 60, targetPercent: 10, retainPercent: 9, minShadowPercent: 5 }),
    /retainPercent plus the checkpoint budget must fit within targetPercent/)
  assert.throws(() => Config({ summarizationProvider: 'p' }), /unknown/i)
  assert.throws(() => Config({ summarizationModel: 'm' }), /unknown/i)
  assert.throws(() => Config({ modelPolicies: [null] }), /must be an object/)
  assert.throws(() => Config({ modelPolicies: [{
    provider: 'p', model: 'm', triggerPercent: 60,
  }] }), /must set all four/)
  assert.throws(() => Config({ modelPolicies: [{
    provider: 'p', model: 'm', summarizationProvider: 'sp',
  }] }), /unknown/i)
  const valid = Config({ triggerPercent: 60, memoryEnabled: false })
  assert.equal(valid.triggerPercent.get(), 60)
  assert.deepEqual(Config.simplify(valid), {
    triggerPercent: 60,
    memoryEnabled: false,
  })
  assert.throws(() => mergeSettings(DEFAULTS, { summarizationProvider: 'only-one' }), /unknown config key/)
})

test('model policy snapshots are frozen as a whole, not just their nested values', () => {
  const config = resolveConfig({
    modelPolicies: [{
      provider: 'p', model: 'm', triggerPercent: 60, targetPercent: 20, retainPercent: 5,
      minShadowPercent: 8,
    }],
  })
  const effective = applyModelPolicy(config, 'p', 'm')
  assert.equal(Object.isFrozen(effective), true)
  assert.equal(effective.targetPercent, 20)
})

test('a root engine defers to the preset-scoped compaction owner for preset Agents', () => {
  const owner = {
    serializer: Symbol('curator-owner'),
    ctx: {
      get(name) {
        if (name !== 'agentPresets') return undefined
        return {
          composedPreset(agentCtx) { return agentCtx.preset },
          serviceFor(agent) { return agent.owner },
        }
      },
    },
  }
  const foreign = { ctx: { preset: 'standard' }, owner: { serializer: Symbol('native') } }
  const local = { ctx: { preset: 'standard' }, owner }
  const rootAgent = { ctx: {}, owner: undefined }
  assert.equal(CuratorEngine.prototype.ownsAgent.call(owner, foreign), false)
  assert.equal(CuratorEngine.prototype.ownsAgent.call(owner, local), true)
  assert.equal(CuratorEngine.prototype.ownsAgent.call(owner, rootAgent), true)
  const failing = {
    serializer: owner.serializer,
    ctx: { get: () => ({
      composedPreset() { return 'standard' },
      serviceFor() { throw new Error('registry unavailable') },
    }) },
  }
  assert.equal(CuratorEngine.prototype.ownsAgent.call(failing, foreign), false)
  assert.equal(CuratorEngine.prototype.ownsAgent.call({ ctx: { get: () => undefined } }, foreign), true)
})

test('the Host standard-schema validation entry rejects illegal settings directly, without the browser', () => {
  const standard = Config['~standard']
  assert.equal(standard.vendor, 'schemastery')
  for (const invalid of [
    { triggerPercent: 20, targetPercent: 24 },
    { targetPercent: 5, retainPercent: 6 },
    { triggerPercent: 53, targetPercent: 50, retainPercent: 6, minShadowPercent: 8 },
    { triggerPercent: 60, targetPercent: 10, retainPercent: 9, minShadowPercent: 5 },
    { summarizationProvider: 'only-one' },
    { summarizationModel: 'only-one' },
    { modelPolicies: [null] },
    { modelPolicies: [{ provider: 'p', model: 'm', triggerPercent: 60 }] },
    { modelPolicies: [{
      provider: 'p', model: 'm', summarizationProvider: 'sp', summarizationModel: 'sm',
    }] },
  ]) {
    const result = standard.validate(invalid)
    assert.equal('issues' in result, true, `${JSON.stringify(invalid)} must return validation issues`)
    assert.throws(() => resolveHostConfig({ Config }, invalid), /invalid|below|exceed|fit|unknown|object|four/i)
    assert.throws(() => Config(invalid), /below|exceed|fit|unknown|object|four/i)
  }
})

test('Host validation accepts partial legal updates and explicit resets without materialising every default field', () => {
  const standard = Config['~standard']
  const triggerOnly = standard.validate({ triggerPercent: 60 })
  assert.equal('issues' in triggerOnly, false)
  assert.equal(triggerOnly.value.triggerPercent.get(), 60)
  assert.equal(Config.simplify(triggerOnly.value).triggerPercent, 60)
  const partial = standard.validate({ retainPercent: 5 })
  assert.equal('issues' in partial, false)
  assert.equal(partial.value.retainPercent.get(), 5)
  const empty = standard.validate({})
  assert.equal('issues' in empty, false)
  const validPolicy = standard.validate({
    modelPolicies: [{
      provider: 'p', model: 'm', triggerPercent: 60, targetPercent: 20, retainPercent: 5,
      minShadowPercent: 8,
    }],
  })
  assert.equal('issues' in validPolicy, false)
  // resolveConfig on the parsed Host value must remain usable for a later compaction.
  const runtime = resolveConfig(Config.simplify(validPolicy.value))
  assert.equal(runtime.modelPolicies.length, 1)
})

test('Host settings reject mistyped, nested-only and unknown fields instead of silently ignoring them', () => {
  const standard = Config['~standard']
  for (const invalid of [
    { triggerPercent: 53.5 },
    { triggerPercent: '60' },
    { stateDir: 5 },
    { memoryEnabled: 'false' },
    { summaryLanguage: 'fr' },
    { summarizationProvider: 'sp' },
    { summarizationModel: 'sm' },
    { memory: { enabled: false } },
    { bogusKey: true },
  ]) {
    assert.equal('issues' in standard.validate(invalid), true, JSON.stringify(invalid))
  }
  const accepted = standard.validate({ stateDir: 'relative-state', summaryLanguage: 'zh' })
  assert.equal('issues' in accepted, false)
  assert.equal(accepted.value.stateDir.get(), 'relative-state')
  assert.equal(accepted.value.summaryLanguage.get(), 'zh')
})

test('an explicit null is rejected for every flat setting except stateDir, where it means "unset"', () => {
  const cases = [
    ['triggerPercent', /triggerPercent must be an integer in 1\.\.100, got null/],
    ['targetPercent', /targetPercent must be an integer in 1\.\.100, got null/],
    ['retainPercent', /retainPercent must be an integer in 1\.\.100, got null/],
    ['minShadowPercent', /minShadowPercent must be an integer in 1\.\.100, got null/],
    ['clearEnabled', /clearEnabled must be a boolean/],
    ['memoryEnabled', /memoryEnabled must be a boolean/],
    ['focusEnabled', /focusEnabled must be a boolean/],
    ['summaryLanguage', /summaryLanguage must be auto, zh or en/],
    ['modelPolicies', /modelPolicies must be an array/],
  ]
  for (const [key, pattern] of cases) {
    assert.throws(() => Config({ [key]: null }), pattern, `${key}: Config() must reject an explicit null`)
    const result = Config['~standard'].validate({ [key]: null })
    assert.equal('issues' in result, true, `${key}: host validation must report an issue instead of defaulting`)
    assert.match(result.issues[0].message, pattern)
    // resolveConfig/mergeSettings reject the same input; the schema guard must
    // never be more permissive than the runtime validator.
    assert.throws(() => mergeSettings(DEFAULTS, { [key]: null }), /must be|must not/i,
      `${key}: mergeSettings agrees that null is invalid`)
  }
  // Only an explicit null is an error: an unset field still uses its default.
  const empty = Config['~standard'].validate({})
  assert.equal('issues' in empty, false)
  assert.equal(Config.simplify(Config({ triggerPercent: undefined }))?.triggerPercent, undefined)
  assert.equal(Config({}).triggerPercent.get(), DEFAULTS.triggerPercent)
  assert.equal(Config({ triggerPercent: undefined }).triggerPercent.get(), DEFAULTS.triggerPercent)
  // stateDir used to be in the list above, which made the Host settings stricter
  // than the runtime they configure: `resolveConfig` has always read it as
  // `raw.stateDir ?? default`, so `{ stateDir: null }` already meant "use the
  // default directory". Rejecting it in the schema (and in mergeSettings) turned
  // that harmless null into a hard settings error while the runtime accepted it.
  // Null now means "unset" for this one field, and every entry point agrees; a
  // wrong type is still rejected everywhere.
  const nullStateDir = Config['~standard'].validate({ stateDir: null })
  assert.equal('issues' in nullStateDir, false, 'stateDir: null is "unset", not an error')
  assert.equal(Config({ stateDir: null }).stateDir.get(), DEFAULTS.stateDir)
  assert.equal(resolveConfig({ stateDir: null }).stateDir, DEFAULTS.stateDir)
  assert.equal(resolveConfig({}).stateDir, DEFAULTS.stateDir)
  assert.throws(() => Config({ stateDir: 5 }), /\$\.stateDir expected string/,
    'a wrong type is still rejected')
  assert.equal('issues' in Config['~standard'].validate({ stateDir: 5 }), true)
  // mergeSettings has no null notion of its own; the runtime normalizes null
  // before calling it (covered by runtime.test.js).
  assert.throws(() => mergeSettings(DEFAULTS, { stateDir: null }), /stateDir must be a string/)
})
