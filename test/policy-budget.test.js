import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CHECKPOINT_OVERHEAD_TOKENS,
  checkpointBudgetTokens,
  selectRange,
} from '../src/compaction/policy.js'

test('checkpoint overhead reserves the target-derived share capped at the declared worst case', () => {
  assert.equal(CHECKPOINT_OVERHEAD_TOKENS, 256)
  assert.equal(checkpointBudgetTokens(5_000, false).checkpointOverheadTokens, 100)
  assert.equal(checkpointBudgetTokens(12_800, false).checkpointOverheadTokens, 256)
  assert.equal(checkpointBudgetTokens(1_048_576, false).checkpointOverheadTokens, 256)
  const reserve = checkpointBudgetTokens(5_000, true)
  assert.equal(
    reserve.checkpointReserveTokens,
    reserve.summaryTokens + reserve.memoryTokens + reserve.checkpointOverheadTokens,
  )
})

test('the retained tail always keeps at least the newest node', () => {
  const nodes = Array.from({ length: 3 }, (_, index) => ({ seq: index + 1, tokens: 10_000 }))
  const range = selectRange({
    nodes,
    surface: nodes.map(node => node.seq),
    systemHeadSeq: null,
    isBalancedBefore: () => true,
    isToolResult: () => false,
    retainTokens: 5_000,
    minShadowTokens: 20_000,
    protectedIndex: null,
  })
  assert.equal(range.startIdx, 0)
  assert.equal(range.endIdx, nodes.length - 2, 'the newest node is never shadowed')
  assert.equal(range.shadowedTokens, 20_000)
})
