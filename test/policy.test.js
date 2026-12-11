import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../config.js'
import { clearIsWorthIt, resolvePolicy, selectRange } from '../policy.js'

const WINDOW = 1_048_576
const OUTPUT = 256_000

function policy(overrides = {}) {
  return resolvePolicy(resolveConfig(overrides), {
    context: { contextWindow: WINDOW },
    defaultMaxTokens: OUTPUT,
  }, { config: { provider: 'deepseek-account', model: 'deepseek-flash' } })
}

test('hard trigger is the smaller of the ratio cap and the absolute ceiling', () => {
  const resolved = policy()
  assert.equal(resolved.hard, 400_000)
  assert.equal(resolved.clearAt, 300_000)
  assert.equal(resolved.target, 120_000)
  assert.equal(resolved.retain, 24_000)
})

test('a null absolute ceiling falls back to the window ratio', () => {
  const resolved = policy({ thresholdTokens: null })
  assert.equal(resolved.hard, Math.floor(WINDOW * 0.42))
})

test('the target never exceeds half the trigger on small windows', () => {
  const resolved = resolvePolicy(resolveConfig({ targetTokens: 120_000 }), {
    context: { contextWindow: 120_000 },
    defaultMaxTokens: 16_000,
  }, { config: { provider: 'x', model: 'y' } })
  assert.equal(resolved.hard, Math.floor(Math.min(120_000 * 0.42, 120_000 - 16_000 - 32_768)))
  assert.ok(resolved.target <= Math.floor(resolved.hard / 2))
})

test('retention at or above the trigger is rejected', () => {
  assert.throws(() => policy({ thresholdTokens: null, retainTokens: 450_000, targetTokens: 460_000 }), /retainTokens/)
})

function surfaceOf(count, tokensEach = 10_000) {
  const nodes = []
  const surface = []
  for (let index = 0; index < count; index += 1) {
    nodes.push({ seq: index, tokens: tokensEach })
    surface.push(index)
  }
  return { nodes, surface }
}

test('range keeps the priced tail and never starts at the system head', () => {
  const { nodes, surface } = surfaceOf(20)
  const range = selectRange({
    nodes,
    surface,
    systemHeadSeq: 0,
    isBalancedBefore: () => true,
    retainTokens: 40_000,
    minShadowTokens: 10_000,
    protectedIndex: null,
  })
  assert.deepEqual(range, { startIdx: 1, endIdx: 15, shadowedTokens: 150_000 })
})

test('the protected last user message clamps the end', () => {
  const { nodes, surface } = surfaceOf(20)
  const range = selectRange({
    nodes,
    surface,
    systemHeadSeq: 0,
    isBalancedBefore: () => true,
    retainTokens: 10_000,
    minShadowTokens: 10_000,
    protectedIndex: 12,
  })
  assert.equal(range.endIdx, 11)
})

test('a protection that would erase the span is ignored', () => {
  const { nodes, surface } = surfaceOf(20)
  const range = selectRange({
    nodes,
    surface,
    systemHeadSeq: 0,
    isBalancedBefore: () => true,
    retainTokens: 40_000,
    minShadowTokens: 10_000,
    protectedIndex: 1,
  })
  assert.deepEqual(range, { startIdx: 1, endIdx: 15, shadowedTokens: 150_000 })
})

test('keeps the last K tool results whole', () => {
  const { nodes, surface } = surfaceOf(20)
  const range = selectRange({
    nodes,
    surface,
    systemHeadSeq: 0,
    isBalancedBefore: () => true,
    retainTokens: 10_000,
    retainToolResults: 2,
    isToolResult: (seq) => seq === 14 || seq === 16,
    minShadowTokens: 10_000,
    protectedIndex: null,
  })
  assert.equal(range.endIdx, 13)
})

test('a tool result kept whole still pairs with its call', () => {
  const { nodes, surface } = surfaceOf(20)
  const range = selectRange({
    nodes,
    surface,
    systemHeadSeq: 0,
    isBalancedBefore: (seq) => seq !== 14,
    retainTokens: 10_000,
    retainToolResults: 1,
    isToolResult: (seq) => seq === 14,
    minShadowTokens: 10_000,
    protectedIndex: null,
  })
  assert.equal(range.endIdx, 12)
})

test('an unbalanced boundary moves the cut earlier', () => {
  const { nodes, surface } = surfaceOf(20)
  const range = selectRange({
    nodes,
    surface,
    systemHeadSeq: 0,
    isBalancedBefore: (seq) => seq !== 17,
    retainTokens: 30_000,
    minShadowTokens: 10_000,
    protectedIndex: null,
  })
  assert.equal(range.endIdx, 15)
})

test('a span below the minimum shadow size is skipped', () => {
  const { nodes, surface } = surfaceOf(5)
  const range = selectRange({
    nodes,
    surface,
    systemHeadSeq: 0,
    isBalancedBefore: () => true,
    retainTokens: 10_000,
    minShadowTokens: 100_000,
    protectedIndex: null,
  })
  assert.equal(range, null)
})

test('clearing must clear the minimum saving', () => {
  assert.equal(clearIsWorthIt(9_000, 8_000), true)
  assert.equal(clearIsWorthIt(7_999, 8_000), false)
})
