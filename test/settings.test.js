import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeSettings, readSettings } from '../settings.js'
import { resolveConfig } from '../config.js'

const base = resolveConfig({})

test('settings override the preset config', () => {
  const merged = mergeSettings(base, {
    thresholdTokens: 200000,
    retainToolResults: 5,
    clearEnabled: true,
    focusEnabled: false,
    summaryMode: 'basic',
    summaryLanguage: 'zh',
  })
  assert.equal(merged.thresholdTokens, 200000)
  assert.equal(merged.retainToolResults, 5)
  assert.equal(merged.clear.enabled, true)
  assert.equal(merged.focus.enabled, false)
  assert.equal(merged.summary.mode, 'basic')
  assert.equal(merged.summary.language, 'zh')
})

test('missing and malformed values keep the preset value', () => {
  const merged = mergeSettings(base, {
    thresholdRatio: 'nope',
    summaryMode: 'nope',
    clearEnabled: 'yes',
  })
  assert.equal(merged.thresholdRatio, 0.42)
  assert.equal(merged.summary.mode, 'curator')
  assert.equal(merged.clear.enabled, false)
})

test('numbers are clamped and a zero ceiling disables the absolute trigger', () => {
  const merged = mergeSettings(base, { thresholdRatio: 9, targetTokens: -5, thresholdTokens: 0 })
  assert.equal(merged.thresholdRatio, 0.95)
  assert.equal(merged.targetTokens, 1000)
  assert.equal(merged.thresholdTokens, null)
})

test('no settings means the preset config is used unchanged', () => {
  assert.equal(mergeSettings(base, undefined), base)
  assert.equal(readSettings({ get: () => undefined }), undefined)
  assert.equal(readSettings(undefined), undefined)
  assert.deepEqual(readSettings({ get: () => ({ snapshot: () => ({ thresholdRatio: 0.3 }) }) }), { thresholdRatio: 0.3 })
})
