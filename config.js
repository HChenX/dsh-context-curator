/**
 * Configuration defaults, validation, and the projection of the public config
 * onto the fields `@deepseek-ai/dsh-compaction-basic` understands.
 *
 * This module is dependency-free on purpose: unit tests import it directly,
 * and the base engine never sees the curator-only keys.
 */

/** Tool names whose repeated calls can be collapsed without losing state. */
export const READ_ONLY_TOOLS = Object.freeze(['read', 'grep', 'glob'])

/** Tool names whose later output supersedes every earlier output. */
export const POLL_TOOLS = Object.freeze(['job_output', 'job_list', 'schedule_list', 'schedule_view'])

/** Absolute defaults; the preset may override any of them. */
export const DEFAULTS = Object.freeze({
  thresholdTokens: 300_000,
  targetTokens: 120_000,
  retainTokens: 24_000,
  // Keep the last N tool results whole, even when the token tail is smaller.
  retainToolResults: 3,
  headroomTokens: 32_768,
  // A checkpoint must reclaim a real share of the trigger. Below this, the
  // summary call costs about as much as the tokens it frees (measured on a
  // shallow 41k reclaim), so the range is left for the next, deeper cut.
  minShadowTokens: 60_000,
  // One pressure check performs at most one checkpoint by default. A second
  // one in the same step would invalidate the prefix again before the provider
  // has had a chance to reuse the first replacement.
  maxRounds: 1,
  keepCurrentTurn: false,
  protectLastUserMessage: true,
  maxTokens: 16_384,
  // Read the profile-level `curator-settings` row on top of this config.
  inheritSettings: true,
  compactionRetries: 1,
  maxOverflowRetries: 1,
  auto: true,
  summarizationProvider: '',
  summarizationModel: '',
  modelPolicies: [],
  clear: Object.freeze({
    // Off by default: every rewrite invalidates the provider's prefix cache,
    // and a 5-pass prune cycle measured 99% -> 70% cache hits. Enable it only
    // when junk growth matters more than cache stability.
    enabled: false,
    clearAtTokens: 220_000,
    minClearTokens: 40_000,
    minResultChars: 200,
    maxReplacementsPerPass: 40,
    staleRead: true,
    duplicateCalls: true,
    stalePolls: true,
    // PTC exposes only run_code; its inner read/grep results are log-only and
    // never enter context. The only repeatable, safely clearable output is an
    // older read-only run_code result with an identical program.
    ptcDuplicatePrograms: true,
    ptcMinClearTokens: 2000,
    excludeTools: Object.freeze(['read_image']),
  }),
  summary: Object.freeze({
    mode: 'curator',
    language: 'auto',
    includeFileLedger: true,
    includePtcEvidence: true,
    evidenceMaxTokens: 2000,
  }),
  memory: Object.freeze({
    enabled: true,
    maxTokens: 8000,
    requireCoverage: true,
  }),
  focus: Object.freeze({
    enabled: true,
    // After PLUGIN_CLIS (220) so the card lands at the very tail.
    order: 230,
    maxChars: 1600,
    includeGoal: true,
    includeTodos: true,
    includeRecentFiles: true,
    includeLastInstruction: true,
    includeResume: true,
    includePtcDispatch: true,
    ptcWindowEvents: 1200,
  }),
})

const TOP_LEVEL_KEYS = new Set([
  'thresholdTokens', 'targetTokens', 'retainTokens', 'retainToolResults', 'headroomTokens',
  'inheritSettings',
  'minShadowTokens', 'maxRounds', 'keepCurrentTurn', 'protectLastUserMessage',
  'maxTokens', 'compactionRetries', 'maxOverflowRetries', 'auto',
  'summarizationProvider', 'summarizationModel', 'modelPolicies',
  'clear', 'summary', 'memory', 'focus',
])

const CLEAR_KEYS = new Set([
  'enabled', 'clearAtTokens', 'minClearTokens', 'minResultChars', 'maxReplacementsPerPass',
  'staleRead', 'duplicateCalls', 'stalePolls', 'ptcDuplicatePrograms', 'ptcMinClearTokens', 'excludeTools',
])

const SUMMARY_KEYS = new Set(['mode', 'language', 'includeFileLedger', 'includePtcEvidence', 'evidenceMaxTokens'])
const MEMORY_KEYS = new Set(['enabled', 'maxTokens', 'requireCoverage'])

const FOCUS_KEYS = new Set([
  'enabled', 'order', 'maxChars', 'includeGoal', 'includeTodos',
  'includeRecentFiles', 'includeLastInstruction', 'includeResume', 'includePtcDispatch', 'ptcWindowEvents',
])

const SUMMARY_MODES = new Set(['curator', 'augment', 'basic'])
const LANGUAGES = new Set(['auto', 'en', 'zh'])
const MODEL_POLICY_INPUT_KEYS = new Set([
  'provider', 'model', 'thresholdTokens', 'headroomTokens', 'retainTokens', 'maxTokens',
  'summarizationProvider', 'summarizationModel', 'compactionRetries', 'maxOverflowRetries',
])

/** Reject a key that no configuration layer consumes. */
function rejectUnknown(source, allowed, name) {
  for (const key of Object.keys(source)) {
    if (!allowed.has(key)) throw new Error(`context-curator: unknown ${name} key ${JSON.stringify(key)}`)
  }
}

/** Accept a positive safe integer, or throw with the exact field name. */
function positiveInt(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`context-curator: ${name} must be a positive safe integer, got ${String(value)}`)
  }
  return value
}

/** Accept a non-negative safe integer, or throw with the exact field name. */
function nonNegativeInt(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`context-curator: ${name} must be a non-negative safe integer, got ${String(value)}`)
  }
  return value
}

/** Accept a boolean, or throw with the exact field name. */
function boolean(value, name) {
  if (typeof value !== 'boolean') throw new Error(`context-curator: ${name} must be a boolean`)
  return value
}

/** Merge one nested section over its defaults, rejecting unknown keys. */
function section(raw, defaults, allowed, name) {
  if (raw === undefined) return { ...defaults }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`context-curator: ${name} must be an object`)
  }
  rejectUnknown(raw, allowed, name)
  return { ...defaults, ...raw }
}

/** Validate the exact-target override table and detach every entry. */
function modelPolicies(raw) {
  if (!Array.isArray(raw)) {
    throw new Error('context-curator: modelPolicies must be an array')
  }
  const seen = new Set()
  return raw.map((policy, index) => {
    const name = `modelPolicies[${index}]`
    if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
      throw new Error(`context-curator: ${name} must be an object`)
    }
    rejectUnknown(policy, MODEL_POLICY_INPUT_KEYS, name)
    if (typeof policy.provider !== 'string' || policy.provider.length === 0
      || typeof policy.model !== 'string' || policy.model.length === 0) {
      throw new Error(`context-curator: ${name} must name both provider and model`)
    }
    const key = `${policy.provider}\u0000${policy.model}`
    if (seen.has(key)) throw new Error(`context-curator: duplicate model policy ${policy.provider}/${policy.model}`)
    seen.add(key)
    const entry = { ...policy }
    if (entry.thresholdTokens !== undefined) {
      if (entry.thresholdTokens === null || entry.thresholdTokens === 0) entry.thresholdTokens = null
      else positiveInt(entry.thresholdTokens, `${name}.thresholdTokens`)
    }
    if (entry.headroomTokens !== undefined) nonNegativeInt(entry.headroomTokens, `${name}.headroomTokens`)
    if (entry.retainTokens !== undefined) nonNegativeInt(entry.retainTokens, `${name}.retainTokens`)
    if (entry.maxTokens !== undefined) positiveInt(entry.maxTokens, `${name}.maxTokens`)
    if (entry.compactionRetries !== undefined) nonNegativeInt(entry.compactionRetries, `${name}.compactionRetries`)
    if (entry.maxOverflowRetries !== undefined) nonNegativeInt(entry.maxOverflowRetries, `${name}.maxOverflowRetries`)
    const provider = entry.summarizationProvider
    const model = entry.summarizationModel
    if ((provider === undefined) !== (model === undefined)) {
      throw new Error(`context-curator: ${name} summarizationProvider and summarizationModel must be set together`)
    }
    if (provider !== undefined) {
      if (typeof provider !== 'string' || typeof model !== 'string'
        || (provider.length === 0) !== (model.length === 0)) {
        throw new Error(`context-curator: ${name} summarizationProvider and summarizationModel must be an empty or non-empty pair`)
      }
    }
    return entry
  })
}

/**
 * Validate one raw row configuration and merge it over the defaults.
 * @param raw - untrusted Loader row configuration.
 * @returns a detached, frozen configuration with every default applied.
 */
export function resolveConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('context-curator: configuration must be an object')
  }
  rejectUnknown(raw, TOP_LEVEL_KEYS, 'configuration')

  const clear = section(raw.clear, DEFAULTS.clear, CLEAR_KEYS, 'clear')
  const summary = section(raw.summary, DEFAULTS.summary, SUMMARY_KEYS, 'summary')
  const memory = section(raw.memory, DEFAULTS.memory, MEMORY_KEYS, 'memory')
  const focus = section(raw.focus, DEFAULTS.focus, FOCUS_KEYS, 'focus')

  const get = (key) => (raw[key] === undefined ? DEFAULTS[key] : raw[key])

  const thresholdTokens = get('thresholdTokens')
  // 0 and null both mean "no absolute ceiling": the usable pressure budget
  // (window minus the output reservation and the headroom) is the only limit.
  if (thresholdTokens !== null && thresholdTokens !== undefined && thresholdTokens !== 0) {
    positiveInt(thresholdTokens, 'thresholdTokens')
  }

  const retainTokens = positiveInt(get('retainTokens'), 'retainTokens')
  const retainToolResults = nonNegativeInt(get('retainToolResults'), 'retainToolResults')
  const targetTokens = positiveInt(get('targetTokens'), 'targetTokens')
  const headroomTokens = nonNegativeInt(get('headroomTokens'), 'headroomTokens')
  const minShadowTokens = nonNegativeInt(get('minShadowTokens'), 'minShadowTokens')
  const maxRounds = positiveInt(get('maxRounds'), 'maxRounds')
  const maxTokens = positiveInt(get('maxTokens'), 'maxTokens')
  const inheritSettings = boolean(get('inheritSettings'), 'inheritSettings')
  const compactionRetries = nonNegativeInt(get('compactionRetries'), 'compactionRetries')
  const maxOverflowRetries = nonNegativeInt(get('maxOverflowRetries'), 'maxOverflowRetries')

  const clearEnabled = boolean(clear.enabled, 'clear.enabled')
  const clearAtTokens = positiveInt(clear.clearAtTokens, 'clear.clearAtTokens')
  const minClearTokens = nonNegativeInt(clear.minClearTokens, 'clear.minClearTokens')
  const minResultChars = positiveInt(clear.minResultChars, 'clear.minResultChars')
  const maxReplacementsPerPass = nonNegativeInt(clear.maxReplacementsPerPass, 'clear.maxReplacementsPerPass')
  for (const key of ['staleRead', 'duplicateCalls', 'stalePolls']) boolean(clear[key], `clear.${key}`)
  const ptcDuplicatePrograms = boolean(clear.ptcDuplicatePrograms, 'clear.ptcDuplicatePrograms')
  const ptcMinClearTokens = nonNegativeInt(clear.ptcMinClearTokens, 'clear.ptcMinClearTokens')
  if (!Array.isArray(clear.excludeTools) || clear.excludeTools.some(tool => typeof tool !== 'string')) {
    throw new Error('context-curator: clear.excludeTools must be an array of tool names')
  }
  if (!SUMMARY_MODES.has(summary.mode)) {
    throw new Error(`context-curator: summary.mode must be one of ${[...SUMMARY_MODES].join(', ')}`)
  }
  if (!LANGUAGES.has(summary.language)) {
    throw new Error(`context-curator: summary.language must be one of ${[...LANGUAGES].join(', ')}`)
  }
  boolean(summary.includeFileLedger, 'summary.includeFileLedger')
  const includePtcEvidence = boolean(summary.includePtcEvidence, 'summary.includePtcEvidence')
  const evidenceMaxTokens = nonNegativeInt(summary.evidenceMaxTokens, 'summary.evidenceMaxTokens')
  const memoryEnabled = boolean(memory.enabled, 'memory.enabled')
  const memoryMaxTokens = positiveInt(memory.maxTokens, 'memory.maxTokens')
  const memoryRequireCoverage = boolean(memory.requireCoverage, 'memory.requireCoverage')
  const summarizationProvider = get('summarizationProvider')
  const summarizationModel = get('summarizationModel')
  if (typeof summarizationProvider !== 'string' || typeof summarizationModel !== 'string') {
    throw new Error('context-curator: summarizationProvider and summarizationModel must be strings')
  }
  if ((summarizationProvider.length === 0) !== (summarizationModel.length === 0)) {
    throw new Error('context-curator: summarizationProvider and summarizationModel must be set together')
  }

  const focusEnabled = boolean(focus.enabled, 'focus.enabled')
  const focusOrder = nonNegativeInt(focus.order, 'focus.order')
  const focusMaxChars = positiveInt(focus.maxChars, 'focus.maxChars')
  const includeResume = boolean(focus.includeResume, 'focus.includeResume')
  const includePtcDispatch = boolean(focus.includePtcDispatch, 'focus.includePtcDispatch')
  const ptcWindowEvents = positiveInt(focus.ptcWindowEvents, 'focus.ptcWindowEvents')
  for (const key of ['includeGoal', 'includeTodos', 'includeRecentFiles', 'includeLastInstruction']) {
    boolean(focus[key], `focus.${key}`)
  }

  const resolved = {
    thresholdTokens: thresholdTokens === null || thresholdTokens === undefined || thresholdTokens === 0
      ? null
      : thresholdTokens,
    targetTokens,
    retainTokens,
    retainToolResults,
    headroomTokens,
    minShadowTokens,
    maxRounds,
    keepCurrentTurn: boolean(get('keepCurrentTurn'), 'keepCurrentTurn'),
    protectLastUserMessage: boolean(get('protectLastUserMessage'), 'protectLastUserMessage'),
    maxTokens,
    inheritSettings,
    compactionRetries,
    maxOverflowRetries,
    auto: boolean(get('auto'), 'auto'),
    summarizationProvider,
    summarizationModel,
    modelPolicies: modelPolicies(get('modelPolicies')),
    clear: {
      ...clear,
      excludeTools: [...clear.excludeTools],
      enabled: clearEnabled,
      clearAtTokens,
      minClearTokens,
      minResultChars,
      maxReplacementsPerPass,
      ptcDuplicatePrograms,
      ptcMinClearTokens,
    },
    summary: {
      mode: summary.mode,
      language: summary.language,
      includeFileLedger: summary.includeFileLedger,
      includePtcEvidence,
      evidenceMaxTokens,
    },
    memory: {
      enabled: memoryEnabled,
      maxTokens: memoryMaxTokens,
      requireCoverage: memoryRequireCoverage,
    },
    focus: {
      enabled: focusEnabled,
      order: focusOrder,
      maxChars: focusMaxChars,
      includeGoal: focus.includeGoal,
      includeTodos: focus.includeTodos,
      includeRecentFiles: focus.includeRecentFiles,
      includeLastInstruction: focus.includeLastInstruction,
      includeResume,
      includePtcDispatch,
      ptcWindowEvents,
    },
  }
  if (resolved.thresholdTokens !== null && resolved.retainTokens >= resolved.thresholdTokens) {
    throw new Error('context-curator: retainTokens must be below thresholdTokens')
  }
  if (resolved.retainTokens >= resolved.targetTokens) {
    throw new Error('context-curator: retainTokens must be below targetTokens')
  }
  return deepFreeze(resolved)
}

/** Per-target override keys the curator policy itself understands. */
const MODEL_OVERRIDE_KEYS = Object.freeze([
  'thresholdTokens', 'headroomTokens', 'retainTokens', 'maxTokens',
  'summarizationProvider', 'summarizationModel',
])

/** Per-target keys consumed only by the shipped base engine. */
const BASE_ONLY_OVERRIDE_KEYS = Object.freeze(['compactionRetries', 'maxOverflowRetries'])

/** Curator and base keys accepted by the shipped per-target validation. */
const BASE_PROJECTED_POLICY_KEYS = Object.freeze([
  'provider', 'model', 'headroomTokens', 'retainTokens', 'maxTokens',
  'summarizationProvider', 'summarizationModel', ...BASE_ONLY_OVERRIDE_KEYS,
])

/**
 * Merge one exact provider/model override over the resolved configuration.
 *
 * `modelPolicies` is the shipped backend's per-route table; the curator reads
 * the same subset it can price for its own pressure decisions. Keys the curator
 * does not support per target (`targetTokens`, `minShadowTokens`, the `clear`
 * and `focus` sections) stay global so a malformed override cannot fail a turn.
 * The base engine keeps the full table for its model-switch and overflow paths.
 *
 * @param config - resolved curator configuration.
 * @param provider - routed provider id.
 * @param model - routed model id.
 * @returns the base config, or a shallow override merged for that target.
 */
export function applyModelPolicy(config, provider, model) {
  const policies = config?.modelPolicies
  if (!Array.isArray(policies) || policies.length === 0) return config
  const match = policies.find(policy => (
    policy !== null && typeof policy === 'object'
    && policy.provider === provider && policy.model === model
  ))
  if (match === undefined) return config
  const merged = { ...config }
  for (const key of MODEL_OVERRIDE_KEYS) {
    if (match[key] !== undefined) merged[key] = match[key]
  }
  for (const key of BASE_ONLY_OVERRIDE_KEYS) {
    if (match[key] !== undefined) merged[key] = match[key]
  }
  return merged
}

/** Freeze a plain configuration tree in place. */
export function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

/**
 * Project the resolved configuration onto the base engine's accepted keys.
 * The base validates unknown keys and rejects retainRatio together with
 * retainTokens, so only the absolute retention form is passed. No
 * `thresholdRatio` is passed either: the curator's trigger is the absolute
 * `thresholdTokens`, and the base's own model-switch recovery keeps the
 * shipped default rather than a second policy number.
 * @param config - resolved curator configuration.
 * @returns the exact `BasicCompactionConfig` subset.
 */
export function toBaseConfig(config) {
  return {
    headroomTokens: config.headroomTokens,
    retainTokens: config.retainTokens,
    maxTokens: config.maxTokens,
    compactionRetries: config.compactionRetries,
    maxOverflowRetries: config.maxOverflowRetries,
    auto: config.auto,
    summarizationProvider: config.summarizationProvider,
    summarizationModel: config.summarizationModel,
    modelPolicies: config.modelPolicies.map(policy => {
      const projected = {}
      for (const key of BASE_PROJECTED_POLICY_KEYS) {
        if (policy[key] !== undefined) projected[key] = policy[key]
      }
      return projected
    }),
  }
}
