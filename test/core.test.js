import test from 'node:test'
import assert from 'node:assert/strict'
import { applyModelPolicy, resolveConfig } from '../src/runtime/config.js'
import { resolvePolicy, selectRange } from '../src/compaction/policy.js'
import { mergeSettings } from '../src/runtime/settings.js'

test('model policies apply the supported curator overrides for an exact route', () => {
  const config = resolveConfig({
    modelPolicies: [{
      provider: 'p',
      model: 'm',
      triggerPercent: 50,
      targetPercent: 20,
      retainPercent: 5,
      minShadowPercent: 8,
    }],
  })
  const applied = applyModelPolicy(config, 'p', 'm')
  assert.equal(applied.triggerPercent, 50)
  assert.equal(applied.targetPercent, 20)
  assert.equal(applyModelPolicy(config, 'p', 'other'), config)
})

test('model policies reject duplicates and removed summary-route fields', () => {
  assert.throws(() => resolveConfig({
    modelPolicies: [
      { provider: 'p', model: 'm' },
      { provider: 'p', model: 'm' },
    ],
  }), /duplicate model policy/)
  assert.throws(() => resolveConfig({
    modelPolicies: [{ provider: 'p', model: 'm', summarizationProvider: 's', summarizationModel: 't' }],
  }), /unknown modelPolicies\[0\] key/)
})

test('quality-first defaults keep factor budgets and memory limits', () => {
  const config = resolveConfig({})
  assert.equal(config.triggerPercent, 20)
  assert.equal(config.targetPercent, 12)
  assert.equal(config.retainPercent, 4)
  assert.equal(config.minShadowPercent, 8)
  assert.deepEqual(config.memory, { enabled: true, maxArchived: 2_000 })
  assert.throws(() => resolveConfig({ memory: { maxArchived: -1 } }), /memory\.maxArchived/)
  assert.throws(() => resolveConfig({ memory: { maxActiveDirectives: 4 } }), /unknown memory key/)
  assert.throws(() => resolveConfig({ clear: [] }), /clear must be an object/)
  assert.throws(() => resolveConfig({ clear: { enabled: false }, notAKey: true }), /unknown config key/)
})

test('settings update applies explicit policies and preserves other values', () => {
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

test('memory setting participates in checkpoint-budget validation', () => {
  const factors = {
    triggerPercent: 11,
    targetPercent: 10,
    retainPercent: 9,
    minShadowPercent: 1,
  }
  assert.throws(() => resolveConfig(factors), /retainPercent plus the checkpoint budget/)
  const valid = resolveConfig({ ...factors, memory: { enabled: false } })
  assert.equal(valid.memory.enabled, false)
  const policy = resolvePolicy(valid, { context: { contextWindow: 128_000 }, defaultMaxTokens: 0 }, {
    config: { maxTokens: 0 },
  })
  assert.ok(policy.retain + policy.checkpointReserveTokens <= policy.target)
  const merged = mergeSettings(resolveConfig({}), { ...factors, memoryEnabled: false })
  assert.equal(merged.memory.enabled, false)
  assert.equal(merged.targetPercent, 10)
})

test('settings merge validates integers, pair settings and memory', () => {
  const base = resolveConfig({})
  const merged = mergeSettings(base, {
    triggerPercent: 60,
    memoryEnabled: false,
  })
  assert.equal(merged.triggerPercent, 60)
  assert.equal(merged.memory.enabled, false)
  assert.throws(() => mergeSettings(base, {
    summarizationProvider: 'only-provider',
    summarizationModel: '',
  }), /unknown config key/)
  assert.throws(() => mergeSettings(base, {
    triggerPercent: 50,
    targetPercent: 50,
    retainPercent: 10,
    minShadowPercent: 10,
  }), /targetPercent must be below triggerPercent/)
  assert.throws(() => mergeSettings(base, {
    triggerPercent: 53, targetPercent: 50, retainPercent: 6, minShadowPercent: 8,
  }), /minShadowPercent must not exceed triggerPercent - targetPercent/)
  assert.throws(() => mergeSettings(base, {
    triggerPercent: 60, targetPercent: 10, retainPercent: 9, minShadowPercent: 5,
  }), /retainPercent plus the checkpoint budget must fit within targetPercent/)
  assert.throws(() => mergeSettings(base, { triggerPercent: 60.9 }), /integer/)
  assert.throws(() => mergeSettings(base, { triggerPercent: '60' }), /integer/)
  assert.throws(() => mergeSettings(base, { memoryEnabled: 'false' }), /boolean/)
  assert.throws(() => mergeSettings(base, { stateDir: 5 }), /stateDir must be a string/)
  assert.throws(() => mergeSettings(base, { summaryLanguage: 'fr' }), /summary\.language/)
  assert.throws(() => mergeSettings(base, { memory: { enabled: false } }), /unknown config key/)
  assert.throws(() => mergeSettings(base, { bogusKey: true }), /unknown config key/)
})

test('old fixed-token settings are rejected as unknown keys', () => {
  assert.throws(() => resolveConfig({ thresholdTokens: 300_000 }), /unknown config key/)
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
  assert.equal(policy.trigger, 25_600)
  assert.equal(policy.admission, 105_216)
  assert.equal(policy.target, 15_360)
  assert.equal(policy.retain, 5_120)
  assert.ok(policy.summaryTokens < policy.target)
})

test('the same factors scale with the full model context window', () => {
  const config = resolveConfig({})
  for (const window of [128_000, 256_000, 1_048_576, 2_000_000]) {
    const policy = resolvePolicy(config, { context: { contextWindow: window }, defaultMaxTokens: 16_384 }, {
      config: { maxTokens: 16_384 },
    })
    const available = window - 16_384 - Math.floor(window * 0.05)
    assert.equal(policy.available, available)
    assert.equal(policy.trigger, Math.floor(window * 0.20))
    assert.equal(policy.target, Math.floor(window * 0.12))
    assert.equal(policy.retain, Math.floor(window * 0.04))
    assert.equal(policy.minShadowTokens, Math.floor(window * 0.08))
  }
})

test('quality-first target still leaves room for a protected system head', () => {
  const config = resolveConfig({})
  const systemTokens = 7_000
  for (const window of [128_000, 1_048_576]) {
    const policy = resolvePolicy(config, { context: { contextWindow: window }, defaultMaxTokens: 16_384 }, {
      config: { maxTokens: 16_384 },
    })
    assert.ok(systemTokens + policy.retain + policy.checkpointReserveTokens <= policy.target,
      `the default target must fit the system head at ${window} tokens`)
  }
})

test('defaults are calibrated for the official 1,048,576 window with the 384K maximum output', () => {
  const policy = resolvePolicy(resolveConfig({}), {
    context: { contextWindow: 1_048_576 },
    defaultMaxTokens: 393_216,
  }, { config: { maxTokens: 393_216 } })
  assert.equal(policy.available, 602_932)
  assert.equal(policy.trigger, 209_715, 'trigger is 20% of the full window, not of the post-reservation budget')
  assert.equal(policy.target, 125_829)
  assert.equal(policy.retain, 41_943)
  assert.equal(policy.minShadowTokens, 83_886)
  assert.equal(policy.summaryTokens, 10_066)
  assert.equal(policy.memoryTokens, 3_774)
  assert.equal(policy.checkpointOverheadTokens, 256)
  assert.equal(policy.checkpointReserveTokens, 14_096)
  assert.ok(policy.trigger <= policy.admission)
  assert.ok(policy.retain + policy.checkpointReserveTokens <= policy.target)
  assert.ok(policy.minShadowTokens <= policy.trigger - policy.target)
  assert.equal(policy.trigger - policy.target, policy.minShadowTokens)
})

test('trigger above the post-reservation admission budget fails explicitly', () => {
  assert.throws(() => resolvePolicy(resolveConfig({ triggerPercent: 90 }), {
    context: { contextWindow: 1_048_576 },
    defaultMaxTokens: 393_216,
  }, { config: { maxTokens: 393_216 } }), /above the .* admission budget/)
})

test('post-checkpoint target includes system head and checkpoint reserve', () => {
  const range = selectRange({
    ...rangeBase,
    nodes: nodes(20),
    surface: nodes(20).map(node => node.seq),
    systemHeadSeq: 1,
    targetTokens: 120_000,
    summaryTokenEstimate: 10_000,
  })
  assert.equal(range.shadowedTokens, 90_000)
  assert.equal(range.predictedAfterTokens, 120_000)
})

test('target also accounts for tool-schema and other non-surface overhead', () => {
  const range = selectRange({
    ...rangeBase,
    nodes: nodes(20),
    surface: nodes(20).map(node => node.seq),
    targetTokens: 120_000,
    summaryTokenEstimate: 10_000,
    overheadTokens: 20_000,
  })
  assert.equal(range.shadowedTokens, 110_000)
  assert.equal(range.predictedAfterTokens, 100_000)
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
