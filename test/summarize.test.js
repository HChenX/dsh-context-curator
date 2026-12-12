import test from 'node:test'
import assert from 'node:assert/strict'
import { renderInstruction, resolveSummaryTarget } from '../summarize.js'

test('an explicit pair wins over the routed request', () => {
  const target = resolveSummaryTarget(
    { summarizationProvider: 'configured', summarizationModel: 'configured-model' },
    { provider: 'routed', model: 'routed-model' },
    { provider: 'agent', model: 'agent-model' },
  )
  assert.deepEqual(target, { provider: 'configured', model: 'configured-model' })
})

test('provider and model always come from the same source', () => {
  // Only a provider configured: the whole routed pair wins instead of mixing.
  assert.deepEqual(
    resolveSummaryTarget(
      { summarizationProvider: 'configured', summarizationModel: '' },
      { provider: 'routed', model: 'routed-model' },
      { provider: 'agent', model: 'agent-model' },
    ),
    { provider: 'routed', model: 'routed-model' },
  )
  assert.deepEqual(
    resolveSummaryTarget(
      { summarizationProvider: '', summarizationModel: '' },
      undefined,
      { provider: 'agent', model: 'agent-model' },
    ),
    { provider: 'agent', model: 'agent-model' },
  )
})

test('no route at all fails with an actionable message', () => {
  assert.throws(
    () => resolveSummaryTarget({ summarizationProvider: '', summarizationModel: '' }, undefined, {}),
    /no provider\/model available/,
  )
})

test('the instruction names the language and a prior checkpoint', () => {
  const text = renderInstruction({ evidence: '', language: 'zh', hasPrior: true })
  assert.match(text, /Simplified Chinese/)
  assert.match(text, /PRIOR <compacted-summary>/)
  assert.match(text, /## Critical Context/)
  assert.match(text, /## Next Step/)
})