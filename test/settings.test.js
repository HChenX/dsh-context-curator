import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { CuratorSettings, mergeSettings, readSettings } from '../settings.js'
import { resolveConfig } from '../config.js'

const base = resolveConfig({})

test('settings schema defaults match the config defaults', () => {
  const values = {
    thresholdRatio: base.thresholdRatio,
    thresholdTokens: base.thresholdTokens,
    targetTokens: base.targetTokens,
    retainTokens: base.retainTokens,
    retainToolResults: base.retainToolResults,
    headroomTokens: base.headroomTokens,
    maxTokens: base.maxTokens,
    minShadowTokens: base.minShadowTokens,
    clearEnabled: base.clear.enabled,
    clearAtTokens: base.clear.clearAtTokens,
    minClearTokens: base.clear.minClearTokens,
    ptcDuplicatePrograms: base.clear.ptcDuplicatePrograms,
    ptcMinClearTokens: base.clear.ptcMinClearTokens,
    minResultChars: base.clear.minResultChars,
    summaryMode: base.summary.mode,
    summaryLanguage: base.summary.language,
    evidenceMaxTokens: base.summary.evidenceMaxTokens,
    includeFileLedger: base.summary.includeFileLedger,
    includePtcEvidence: base.summary.includePtcEvidence,
    focusEnabled: base.focus.enabled,
    focusMaxChars: base.focus.maxChars,
    includeGoal: base.focus.includeGoal,
    includeTodos: base.focus.includeTodos,
    includeRecentFiles: base.focus.includeRecentFiles,
    includeLastInstruction: base.focus.includeLastInstruction,
    includeResume: base.focus.includeResume,
    includePtcDispatch: base.focus.includePtcDispatch,
    ptcWindowEvents: base.focus.ptcWindowEvents,
    protectLastUserMessage: base.protectLastUserMessage,
    keepCurrentTurn: base.keepCurrentTurn,
  }
  for (const [key, value] of Object.entries(values)) {
    assert.equal(CuratorSettings.Config.dict[key]?.meta?.default, value, `default drifted for ${key}`)
  }
})

test('snapshot exposes only explicit user overrides, not schema defaults', () => {
  const ctx = new Context()
  let user = { thresholdTokens: 200_000 }
  ctx.provide('settings', {
    describe: () => [{ ns: 'curator-settings', user }],
  })
  const service = new CuratorSettings(ctx, CuratorSettings.Config({}))
  assert.deepEqual(service.snapshot(), { thresholdTokens: 200_000 })

  user = { targetTokens: 60_000 }
  ctx.emit('settings/document-updated', 'curator-settings', 1)
  assert.deepEqual(service.snapshot(), { targetTokens: 60_000 })
})

test('no user overrides leaves the preset configuration untouched', () => {
  const ctx = new Context()
  ctx.provide('settings', {
    describe: () => [{ ns: 'curator-settings', user: {} }],
  })
  const service = new CuratorSettings(ctx, CuratorSettings.Config({}))
  assert.equal(service.snapshot(), undefined)
  assert.equal(mergeSettings(base, service.snapshot()), base)
})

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
  assert.equal(merged.targetTokens, 2000)
  assert.equal(merged.thresholdTokens, null)
})

test('retention is clamped below the requested target and an absolute trigger', () => {
  const merged = mergeSettings(base, { retainTokens: 200_000 })
  assert.equal(merged.retainTokens, 119_000)
  const lowCeiling = mergeSettings(base, { thresholdTokens: 80_000, targetTokens: 60_000, retainTokens: 100_000 })
  assert.equal(lowCeiling.retainTokens, 59_000, 'clamped below the target')
  const belowCeiling = mergeSettings(base, { thresholdTokens: 80_000, targetTokens: 60_000, retainTokens: 50_000 })
  assert.equal(belowCeiling.retainTokens, 50_000)
})

test('the newer knobs reach the effective config', () => {
  const merged = mergeSettings(base, { minShadowTokens: 12_000, includeFileLedger: false })
  assert.equal(merged.minShadowTokens, 12_000)
  assert.equal(merged.summary.includeFileLedger, false)
})

test('PTC tuning fields reach the effective config', () => {
  const merged = mergeSettings(base, {
    ptcDuplicatePrograms: false,
    ptcMinClearTokens: 500,
    includePtcEvidence: false,
    includePtcDispatch: false,
    ptcWindowEvents: 2400,
  })
  assert.equal(merged.clear.ptcDuplicatePrograms, false)
  assert.equal(merged.clear.ptcMinClearTokens, 500)
  assert.equal(merged.summary.includePtcEvidence, false)
  assert.equal(merged.focus.includePtcDispatch, false)
  assert.equal(merged.focus.ptcWindowEvents, 2400)
})

test('no settings means the preset config is used unchanged', () => {
  assert.equal(mergeSettings(base, undefined), base)
  assert.equal(readSettings({ get: () => undefined }), undefined)
  assert.equal(readSettings(undefined), undefined)
  assert.deepEqual(readSettings({ get: () => ({ snapshot: () => ({ thresholdRatio: 0.3 }) }) }), { thresholdRatio: 0.3 })
})

test('a pathologically low trigger is raised to a safe value and reported', () => {
  const warnings = []
  const merged = mergeSettings(base, {
    thresholdTokens: 2000,
    targetTokens: 120000,
    retainTokens: 24000,
  }, warnings)
  assert.equal(merged.thresholdTokens, 121_000)
  assert.ok(warnings.some(warning => /thresholdTokens 2000/.test(warning)))
  assert.ok(warnings.some(warning => /not above targetTokens 120000/.test(warning)))
  assert.ok(merged.retainTokens < merged.targetTokens)
})

test('a trigger at or below the target is raised above it', () => {
  const warnings = []
  const merged = mergeSettings(base, { thresholdTokens: 100_000, targetTokens: 120_000 }, warnings)
  assert.equal(merged.thresholdTokens, 121_000)
  assert.ok(warnings.some(warning => /not above targetTokens/.test(warning)))
})

test('a shadow minimum larger than the target is clamped and reported', () => {
  const warnings = []
  const merged = mergeSettings(base, { minShadowTokens: 500_000, targetTokens: 120_000 }, warnings)
  assert.equal(merged.minShadowTokens, 120_000)
  assert.ok(warnings.some(warning => /minShadowTokens 500000/.test(warning)))
})

test('suspicious headroom and retention counts are reported without silent loss', () => {
  const warnings = []
  const merged = mergeSettings(base, { headroomTokens: 1_000_000, retainToolResults: 50 }, warnings)
  assert.equal(merged.headroomTokens, 1_000_000)
  assert.equal(merged.retainToolResults, 50)
  assert.ok(warnings.some(warning => /headroomTokens 1000000/.test(warning)))
  assert.ok(warnings.some(warning => /retainToolResults 50/.test(warning)))
})

test('clearing combinations that invite cache thrash are reported', () => {
  const warnings = []
  mergeSettings(base, { clearEnabled: true, clearAtTokens: 0, minClearTokens: 0 }, warnings)
  assert.ok(warnings.some(warning => /clearAtTokens 0/.test(warning)))
  assert.ok(warnings.some(warning => /minClearTokens 0/.test(warning)))
})

test('default settings produce no guardrail warnings', () => {
  const warnings = []
  mergeSettings(base, {
    thresholdRatio: 0.42,
    thresholdTokens: 400_000,
    targetTokens: 120_000,
    retainTokens: 24_000,
    retainToolResults: 3,
    headroomTokens: 32_768,
    minShadowTokens: 40_000,
    clearEnabled: false,
    clearAtTokens: 300_000,
    minClearTokens: 40_000,
    minResultChars: 200,
  }, warnings)
  assert.deepEqual(warnings, [])
})
