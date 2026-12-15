import test from 'node:test'
import assert from 'node:assert/strict'
import { applyModelPolicy, resolveConfig, toBaseConfig } from '../config.js'
import { resolvePolicy, selectRange } from '../policy.js'
import { mergeSettings } from '../settings.js'

test('model policies keep curator keys while projecting only base-supported keys', () => {
  const config = resolveConfig({
    modelPolicies: [{
      provider: 'p',
      model: 'm',
      thresholdTokens: 100_000,
      headroomTokens: 4_000,
      retainTokens: 8_000,
      maxTokens: 8_000,
      summarizationProvider: 'summary-p',
      summarizationModel: 'summary-m',
      maxOverflowRetries: 2,
    }],
  })
  const base = toBaseConfig(config)
  assert.deepEqual(base.modelPolicies, [{
    provider: 'p',
    model: 'm',
    headroomTokens: 4_000,
    retainTokens: 8_000,
    maxTokens: 8_000,
    summarizationProvider: 'summary-p',
    summarizationModel: 'summary-m',
    maxOverflowRetries: 2,
  }])
  assert.equal(applyModelPolicy(config, 'p', 'm').thresholdTokens, 100_000)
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

test('defaults use one checkpoint per pressure check and include memory controls', () => {
  const config = resolveConfig({})
  assert.equal(config.maxRounds, 1)
  assert.deepEqual(config.memory, { enabled: true, maxTokens: 8000, requireCoverage: true })
})

test('settings merge validates integers, pair settings and memory', () => {
  const base = resolveConfig({})
  const warnings = []
  const merged = mergeSettings(base, {
    thresholdTokens: 300_000.9,
    summarizationProvider: 'only-provider',
    summarizationModel: '',
    memoryEnabled: false,
    memoryMaxTokens: 2345.8,
  }, warnings)
  assert.equal(merged.thresholdTokens, 300_000)
  assert.equal(merged.summarizationProvider, '')
  assert.equal(merged.summarizationModel, '')
  assert.equal(merged.memory.enabled, false)
  assert.equal(merged.memory.maxTokens, 2345)
  assert.ok(warnings.some(line => line.includes('set together')))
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
  retainToolResults: 0,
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
  assert.equal(policy.hard, 78_848)
  assert.ok(policy.target <= Math.floor(policy.hard / 2))
  assert.ok(policy.retain < policy.target)
})
