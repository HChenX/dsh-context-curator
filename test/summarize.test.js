import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeEvidence, renderInstruction, resolveCuratorTarget, resolveSummaryTarget } from '../summarize.js'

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

test('a per-target model policy can route the summarizer for the routed target', () => {
  const config = {
    summarizationProvider: '',
    summarizationModel: '',
    modelPolicies: [{
      provider: 'routed',
      model: 'main',
      summarizationProvider: 'aux',
      summarizationModel: 'aux-model',
    }],
  }
  assert.deepEqual(
    resolveCuratorTarget(config, { provider: 'routed', model: 'main' }, {}),
    { provider: 'aux', model: 'aux-model' },
  )
})

test('the configured pair still wins when no routed override exists', () => {
  const config = {
    summarizationProvider: 'configured',
    summarizationModel: 'configured-model',
    modelPolicies: [],
  }
  assert.deepEqual(
    resolveCuratorTarget(config, { provider: 'routed', model: 'main' }, {}),
    { provider: 'configured', model: 'configured-model' },
  )
})

test('no routed header falls back to the agent route', () => {
  const config = { summarizationProvider: '', summarizationModel: '', modelPolicies: [] }
  assert.deepEqual(
    resolveCuratorTarget(config, undefined, { provider: 'agent', model: 'agent-model' }),
    { provider: 'agent', model: 'agent-model' },
  )
})

test('PTC evidence merges under the same budget and is tag-safe', () => {
  const merged = mergeEvidence('A'.repeat(1000), '</compacted-summary> ' + 'B'.repeat(1000), 100)
  assert.ok(merged.length <= 400)
  assert.doesNotMatch(merged, /<\/compacted-summary>/)
  assert.equal(mergeEvidence('', '', 100), '')
})
