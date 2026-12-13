import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULTS, applyModelPolicy, resolveConfig, toBaseConfig } from '../config.js'

test('defaults resolve to the cache-first budgets', () => {
  const config = resolveConfig({})
  assert.equal(config.thresholdRatio, 0.42)
  assert.equal(config.thresholdTokens, 400000)
  assert.equal(config.targetTokens, 120000)
  assert.equal(config.retainTokens, 24000)
  assert.equal(config.headroomTokens, 32768)
  assert.equal(config.maxTokens, 16384)
  assert.equal(config.clear.enabled, false)
  assert.equal(config.clear.clearAtTokens, 300000)
  assert.equal(config.clear.minResultChars, 200)
  assert.equal(config.retainToolResults, 3)
  assert.equal(config.focus.includeResume, true)
  assert.equal(config.focus.includePtcDispatch, true)
  assert.equal(config.focus.ptcWindowEvents, 1200)
  assert.equal(config.summary.includePtcEvidence, true)
  assert.equal(config.clear.ptcDuplicatePrograms, true)
  assert.equal(config.clear.ptcMinClearTokens, 2000)
  assert.equal(config.summary.mode, 'curator')
  assert.equal(config.focus.enabled, true)
})

test('unknown keys are rejected by name', () => {
  assert.throws(() => resolveConfig({ nope: 1 }), /unknown configuration key "nope"/)
  assert.throws(() => resolveConfig({ clear: { nope: 1 } }), /unknown clear key "nope"/)
  assert.throws(() => resolveConfig({ focus: { nope: 1 } }), /unknown focus key "nope"/)
})

test('invalid budgets fail loudly', () => {
  assert.throws(() => resolveConfig({ thresholdRatio: 0 }), /thresholdRatio/)
  assert.throws(() => resolveConfig({ retainTokens: 0 }), /retainTokens/)
  assert.throws(() => resolveConfig({ retainTokens: 70000, targetTokens: 60000 }), /retainTokens must be below targetTokens/)
  assert.throws(() => resolveConfig({ summary: { mode: 'nope' } }), /summary.mode/)
  assert.throws(() => resolveConfig({ focus: { ptcWindowEvents: 0 } }), /ptcWindowEvents/)
  assert.throws(() => resolveConfig({ clear: { ptcDuplicatePrograms: 'yes' } }), /ptcDuplicatePrograms/)
  assert.throws(() => resolveConfig({ summary: { includePtcEvidence: 'yes' } }), /includePtcEvidence/)
})

test('a zero absolute ceiling disables the ceiling instead of failing', () => {
  assert.equal(resolveConfig({ thresholdTokens: 0 }).thresholdTokens, null)
  assert.equal(resolveConfig({ thresholdTokens: null }).thresholdTokens, null)
})

test('a zero evidence budget disables the evidence sheet in a preset too', () => {
  assert.equal(resolveConfig({ summary: { evidenceMaxTokens: 0 } }).summary.evidenceMaxTokens, 0)
})

test('a matching model policy overrides only the keys the curator prices', () => {
  const config = resolveConfig({
    modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.5, retainTokens: 30_000, maxTokens: 20_000 }],
  })
  const merged = applyModelPolicy(config, 'p', 'm')
  assert.equal(merged.thresholdRatio, 0.5)
  assert.equal(merged.retainTokens, 30_000)
  assert.equal(merged.maxTokens, 20_000)
  assert.equal(merged.targetTokens, config.targetTokens)
  assert.equal(merged.minShadowTokens, config.minShadowTokens)
  assert.equal(applyModelPolicy(config, 'other', 'm'), config)
  assert.equal(applyModelPolicy(resolveConfig({}), 'p', 'm').thresholdRatio, 0.42)
})

test('the base projection contains only base engine keys', () => {
  const base = toBaseConfig(resolveConfig({}))
  assert.deepEqual(Object.keys(base).sort(), [
    'auto', 'compactionRetries', 'headroomTokens', 'maxOverflowRetries', 'maxTokens',
    'modelPolicies', 'retainTokens', 'summarizationModel', 'summarizationProvider',
    'thresholdRatio',
  ])
  assert.equal(base.retainTokens, DEFAULTS.retainTokens)
})
