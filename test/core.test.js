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

test('defaults use factor budgets and keep only the live switches', () => {
  const config = resolveConfig({})
  assert.equal(config.triggerPercent, 60)
  assert.equal(config.targetPercent, 25)
  assert.equal(config.retainPercent, 5)
  assert.equal(config.minShadowPercent, 10)
  assert.deepEqual(config.memory, { enabled: true })
  assert.equal(config.autoAttach, true)
  assert.equal(config.testMode, false)
  assert.deepEqual(config.excludePresets, [])
})

test('test mode overlays factors and leaves other settings effective', () => {
  const base = resolveConfig({})
  const merged = mergeSettings(base, {
    testMode: true,
    triggerPercent: 80,
    targetPercent: 40,
    retainPercent: 10,
    minShadowPercent: 20,
    memoryEnabled: false,
  }, [])
  assert.equal(merged.testMode, true)
  assert.equal(merged.triggerPercent, 15)
  assert.equal(merged.targetPercent, 8)
  assert.equal(merged.retainPercent, 5)
  assert.equal(merged.minShadowPercent, 4)
  assert.equal(merged.memory.enabled, false, 'other settings remain effective')
})

test('runtime attach settings validate and remain live-overridable', () => {
  assert.throws(() => resolveConfig({ excludePresets: [''] }), /excludePresets/)
  const base = resolveConfig({ excludePresets: ['minimal'] })
  const merged = mergeSettings(base, { autoAttach: false }, [])
  assert.equal(merged.autoAttach, false)
  assert.deepEqual(merged.excludePresets, ['minimal'])
})

test('settings merge validates integers, pair settings and memory', () => {
  const base = resolveConfig({})
  const warnings = []
  const merged = mergeSettings(base, {
    triggerPercent: 60.9,
    summarizationProvider: 'only-provider',
    summarizationModel: '',
    memoryEnabled: false,
  }, warnings)
  assert.equal(merged.triggerPercent, 61)
  assert.equal(merged.summarizationProvider, '')
  assert.equal(merged.summarizationModel, '')
  assert.equal(merged.memory.enabled, false)
  assert.ok(warnings.some(line => line.includes('set together')))
})

test('old fixed-token settings are rejected and the form lists only factor fields', () => {
  assert.throws(() => resolveConfig({ thresholdTokens: 300_000 }), /unknown config key/)
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const listed = [...source.matchAll(/field\('section\./g)]
  assert.equal(listed.length, 12)
  assert.match(source, /'triggerPercent'/)
  assert.doesNotMatch(source, /'thresholdTokens'|'retainToolResults'|'summaryMode'/)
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
  assert.equal(policy.hard, 63_129)
  assert.equal(policy.target, 26_304)
  assert.equal(policy.retain, 5_260)
  assert.ok(policy.clearAt < policy.hard)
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
    assert.equal(policy.hard, Math.floor(available * 0.60))
    assert.equal(policy.target, Math.floor(available * 0.25))
    assert.equal(policy.retain, Math.floor(available * 0.05))
    assert.equal(policy.minShadowTokens, Math.floor(available * 0.10))
  }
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
