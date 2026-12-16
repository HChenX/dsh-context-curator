import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { applyModelPolicy, resolveConfig } from '../config.js'
import { resolvePolicy, selectRange } from '../policy.js'
import { mergeSettings } from '../settings.js'

test('model policies apply the supported curator overrides for an exact route', () => {
  const config = resolveConfig({
    modelPolicies: [{
      provider: 'p',
      model: 'm',
      triggerPercent: 50,
      targetPercent: 20,
      retainPercent: 5,
      minShadowPercent: 8,
      summarizationProvider: 'summary-p',
      summarizationModel: 'summary-m',
    }],
  })
  const applied = applyModelPolicy(config, 'p', 'm')
  assert.equal(applied.triggerPercent, 50)
  assert.equal(applied.targetPercent, 20)
  assert.equal(applied.summarizationProvider, 'summary-p')
  assert.equal(applyModelPolicy(config, 'p', 'other'), config)
})

test('model policies reject duplicates and incomplete summary pairs', () => {
  assert.throws(() => resolveConfig({
    modelPolicies: [
      { provider: 'p', model: 'm' },
      { provider: 'p', model: 'm' },
    ],
  }), /duplicate model policy/)
  assert.throws(() => resolveConfig({
    modelPolicies: [{ provider: 'p', model: 'm', summarizationProvider: 's' }],
  }), /must be set together/)
})

test('defaults keep factor budgets and contain no delegation switch', () => {
  const config = resolveConfig({})
  assert.equal(config.triggerPercent, 53)
  assert.equal(config.targetPercent, 21)
  assert.equal(config.retainPercent, 4)
  assert.equal(config.minShadowPercent, 11)
  assert.deepEqual(config.memory, { enabled: true, maxActiveDirectives: 64, maxArchived: 2_000 })
  assert.throws(() => resolveConfig({ memory: { maxArchived: -1 } }), /memory\.maxArchived/)
  assert.equal('autoAttach' in config, false)
  assert.equal('testMode' in config, false)
  assert.equal('excludePresets' in config, false)
})

test('settings update only explicit policies and never enable a fallback mode', () => {
  const base = resolveConfig({})
  const merged = mergeSettings(base, {
    triggerPercent: 80,
    targetPercent: 40,
    retainPercent: 10,
    minShadowPercent: 20,
    memoryEnabled: false,
  }, [])
  assert.equal(merged.triggerPercent, 80)
  assert.equal(merged.targetPercent, 40)
  assert.equal(merged.retainPercent, 10)
  assert.equal(merged.minShadowPercent, 20)
  assert.equal(merged.memory.enabled, false, 'other settings remain effective')
})

test('removed routing switches are rejected instead of silently ignored', () => {
  for (const key of ['autoAttach', 'testMode', 'excludePresets']) {
    assert.throws(() => resolveConfig({ [key]: true }), /unknown config key/)
  }
})

test('settings merge validates integers, pair settings and memory', () => {
  const base = resolveConfig({})
  const merged = mergeSettings(base, {
    triggerPercent: 60.9,
    summarizationProvider: 'provider',
    summarizationModel: 'model',
    memoryEnabled: false,
  })
  assert.equal(merged.triggerPercent, 61)
  assert.equal(merged.summarizationProvider, 'provider')
  assert.equal(merged.summarizationModel, 'model')
  assert.equal(merged.memory.enabled, false)
  assert.throws(() => mergeSettings(base, {
    summarizationProvider: 'only-provider',
    summarizationModel: '',
  }), /set together/)
  assert.throws(() => mergeSettings(base, {
    triggerPercent: 50,
    targetPercent: 50,
    retainPercent: 10,
    minShadowPercent: 10,
  }), /targetPercent must be below triggerPercent/)
})

test('old fixed-token settings are rejected and the form has no delegation switches', () => {
  assert.throws(() => resolveConfig({ thresholdTokens: 300_000 }), /unknown config key/)
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const listed = [...source.matchAll(/field\('section\./g)]
  assert.equal(listed.length, 10)
  assert.match(source, /'triggerPercent'/)
  assert.doesNotMatch(source, /'thresholdTokens'|'retainToolResults'|'summaryMode'/)
  assert.doesNotMatch(source, /'autoAttach'|'testMode'/)
})

function nodes(count, tokens = 10_000) {
  return Array.from({ length: count }, (_, index) => ({ seq: index + 1, tokens }))
}

const rangeBase = {
  surface: nodes(10).map(node => node.seq),
  systemHeadSeq: null,
  isBalancedBefore: () => true,
  isToolResult: () => false,
  retainTokens: 10_000,
  minShadowTokens: 20_000,
  protectedIndex: null,
}

test('target changes the selected span instead of always cutting to the retention tail', () => {
  const range = selectRange({
    ...rangeBase,
    nodes: nodes(10),
    targetTokens: 60_000,
    summaryTokenEstimate: 5_000,
  })
  assert.equal(range.shadowedTokens, 40_000)
  assert.equal(range.predictedAfterTokens, 65_000)

  const deep = selectRange({ ...rangeBase, nodes: nodes(10) })
  assert.equal(deep.shadowedTokens, 90_000)
})

test('target-shaped shallow cut falls back to a useful cut, and system head stays protected', () => {
  const shallow = selectRange({
    ...rangeBase,
    nodes: nodes(10),
    targetTokens: 95_000,
    summaryTokenEstimate: 0,
  })
  assert.equal(shallow.shadowedTokens, 90_000)

  const withHead = selectRange({
    ...rangeBase,
    nodes: nodes(10),
    surface: nodes(10).map(node => node.seq),
    systemHeadSeq: 1,
    targetTokens: 60_000,
  })
  assert.equal(withHead.startIdx, 1)
  assert.ok(withHead.endIdx >= 1)
})

test('resolvePolicy keeps target inside the usable budget on small windows', () => {
  const config = resolveConfig({})
  const policy = resolvePolicy(config, { context: { contextWindow: 128_000 }, defaultMaxTokens: 16_384 }, {
    config: { maxTokens: 16_384 },
  })
  assert.equal(policy.available, 105_216)
  assert.equal(policy.trigger, 55_764)
  assert.equal(policy.admission, 105_216)
  assert.equal(policy.target, 22_095)
  assert.equal(policy.retain, 4_208)
  assert.ok(policy.clearAt < policy.trigger)
  assert.ok(policy.summaryTokens < policy.target)
})

test('the same factors scale with the model working budget', () => {
  const config = resolveConfig({})
  for (const window of [128_000, 256_000, 1_000_000, 2_000_000]) {
    const policy = resolvePolicy(config, { context: { contextWindow: window }, defaultMaxTokens: 16_384 }, {
      config: { maxTokens: 16_384 },
    })
    const available = window - 16_384 - Math.floor(window * 0.05)
    assert.equal(policy.available, available)
    assert.equal(policy.trigger, Math.floor(available * 0.53))
    assert.equal(policy.target, Math.floor(available * 0.21))
    assert.equal(policy.retain, Math.floor(available * 0.04))
    assert.equal(policy.minShadowTokens, Math.floor(available * 0.11))
  }
})

test('defaults are calibrated for a 1M window with a 384k output reservation', () => {
  const policy = resolvePolicy(resolveConfig({}), {
    context: { contextWindow: 1_000_000 },
    defaultMaxTokens: 384_000,
  }, { config: { maxTokens: 384_000 } })
  assert.equal(policy.available, 566_000)
  assert.equal(policy.trigger, 299_980)
  assert.equal(policy.target, 118_860)
  assert.equal(policy.retain, 22_640)
  assert.equal(policy.minShadowTokens, 62_260)
  assert.equal(policy.clearAt, 224_985)
})

test('tool results use the retention budget instead of a fixed count', () => {
  const allTools = () => true
  const large = selectRange({
    ...rangeBase,
    nodes: nodes(10, 9_000),
    isToolResult: allTools,
    retainTokens: 10_000,
    targetTokens: undefined,
  })
  assert.equal(large.shadowedTokens, 72_000, 'the two 9k results reach the tail but a fixed third is not added')

  const small = selectRange({
    ...rangeBase,
    nodes: nodes(10, 4_000),
    isToolResult: allTools,
    retainTokens: 10_000,
    targetTokens: undefined,
  })
  assert.equal(small.shadowedTokens, 28_000, 'three 4k results reach the tail; the next result is not added')
})
