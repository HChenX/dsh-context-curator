/** Defaults, validation, factor normalization and per-route overrides. */

import { checkpointBudgetTokens, DERIVED, SAFETY_RATIO } from '../compaction/policy.js'

export { checkpointBudgetTokens } from '../compaction/policy.js'

/**
 * The smallest context window the static settings validation models. Token
 * floors (summary 128, memory 384) and the fixed checkpoint overhead do not
 * scale with percentages, so percent-only arithmetic accepts budgets that can
 * never fit a real window. Settings are global while the window belongs to the
 * routed model, so static validation rejects a combination only when it fails
 * the concrete budget at BOTH this common small window and a large official
 * window horizon. A configuration that is legal only for large windows stays
 * saveable; the exact per-route/window check remains authoritative at runtime.
 */
export const STATIC_REFERENCE_CONTEXT_WINDOW = 32768
export const STATIC_FEASIBILITY_HORIZON = 4_194_304

export const READ_ONLY_TOOLS = Object.freeze(['read', 'grep', 'glob'])
// Only tools whose successful result is a replaceable snapshot of the target.
// job_output is incremental stream data and schedule_list is filter/paged, so
// an older result can contain information the newest one does not.
export const POLL_TOOLS = Object.freeze(['job_list', 'schedule_view'])

export const DEFAULTS = Object.freeze({
  triggerPercent: 20,
  targetPercent: 12,
  retainPercent: 4,
  minShadowPercent: 8,
  stateDir: '',
  modelPolicies: [],
  clear: Object.freeze({ enabled: false }),
  summary: Object.freeze({ language: 'en' }),
  memory: Object.freeze({ enabled: true, maxArchived: 2000 }),
  focus: Object.freeze({ enabled: true }),
})

const FACTORS = ['triggerPercent', 'targetPercent', 'retainPercent', 'minShadowPercent']
const LANGUAGES = new Set(['auto', 'zh', 'en'])
const TOP_KEYS = new Set([
  ...FACTORS, 'stateDir', 'modelPolicies',
  'clear', 'summary', 'memory', 'focus',
])

function intInRange(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`context-curator: ${name} must be an integer in ${min}..${max}, got ${String(value)}`)
  }
  return value
}

function boolean(value, name) {
  if (typeof value !== 'boolean') throw new Error(`context-curator: ${name} must be a boolean`)
  return value
}

/**
 * Concrete token budgets and feasibility for one context window. The arithmetic
 * is the same contract resolvePolicy() enforces at runtime (including the
 * safety/output admission envelope and every token floor); settings validation
 * uses it for the reference window so a saved configuration cannot be one that
 * only fits on paper.
 */
export function contextWindowFeasibility(config, contextWindow, options = {}) {
  const reserved = options.reservedTokens ?? options.reserved ?? 0
  const memoryEnabled = config.memory?.enabled === true
  const result = {
    feasible: false,
    contextWindow,
    reserved,
    safety: 0,
    admission: 0,
    trigger: 0,
    target: 0,
    retain: 0,
    minShadowTokens: 0,
    summaryTokens: 0,
    memoryTokens: 0,
    checkpointOverheadTokens: 0,
    checkpointReserveTokens: 0,
    issues: [],
  }
  const issue = (code, message) => { result.issues.push({ code, message }) }
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
    issue('invalid-window', 'the routed model declares no positive integer contextWindow')
    return result
  }
  if (!Number.isSafeInteger(reserved) || reserved < 0) {
    issue('invalid-reservation', 'the routed output reservation must be a non-negative integer')
    return result
  }
  const safety = Math.floor(contextWindow * SAFETY_RATIO)
  const admission = contextWindow - reserved - safety
  const pct = value => Math.floor(contextWindow * value / 100)
  const trigger = pct(config.triggerPercent)
  const target = pct(config.targetPercent)
  const retain = pct(config.retainPercent)
  const minShadowTokens = pct(config.minShadowPercent)
  // Never clamp: negative or non-finite percentages are invalid configuration.
  const percentagesValid = [config.triggerPercent, config.targetPercent, config.retainPercent, config.minShadowPercent]
    .every(value => Number.isFinite(value) && value > 0)
  Object.assign(result, {
    safety,
    admission,
    trigger,
    target,
    retain,
    minShadowTokens,
  })
  if (!percentagesValid) {
    issue('invalid-percent', 'factor percentages must be positive numbers')
    return result
  }
  if (admission <= 0) {
    issue('admission-exhausted',
      `a ${contextWindow}-token window minus ${reserved} reserved output and ${safety} safety margin leaves no working budget`)
  } else if (trigger <= target || target <= retain) {
    issue('factor-order', 'factor shares do not produce valid token budgets for this model')
  } else if (trigger > admission) {
    issue('trigger-admission',
      `triggerPercent ${config.triggerPercent}% of ${contextWindow} is ${trigger} tokens, `
      + `above the ${admission}-token admission budget after ${reserved} reserved output and ${safety} safety margin; `
      + 'lower triggerPercent or the request output reservation')
  }
  if (result.issues.length === 0 && minShadowTokens > trigger - target) {
    issue('min-shadow',
      `minShadowPercent ${config.minShadowPercent}% (${minShadowTokens} tokens) exceeds `
      + `the trigger-to-target gap (${trigger - target} tokens) for this model`)
  }
  const budget = checkpointBudgetTokens(target, memoryEnabled)
  Object.assign(result, budget)
  if (result.issues.length === 0 && retain + budget.checkpointReserveTokens > target) {
    issue('checkpoint-budget',
      `retain budget ${retain} plus checkpoint budget ${budget.checkpointReserveTokens} `
      + `exceeds target ${target}; raise targetPercent or lower retainPercent`)
  }
  result.feasible = result.issues.length === 0
  return result
}

/** Throw the first concrete runtime-style problem for a config/window pair. */
export function assertContextWindowFeasible(config, contextWindow, options = {}) {
  const feasibility = contextWindowFeasibility(config, contextWindow, options)
  if (!feasibility.feasible) {
    throw new Error(`context-curator: ${feasibility.issues[0]?.message ?? 'context budget is infeasible'}`)
  }
  return feasibility
}

export function factorProblem(config) {
  if (config.targetPercent >= config.triggerPercent) {
    return 'targetPercent must be below triggerPercent'
  }
  if (config.retainPercent >= config.targetPercent) {
    return 'retainPercent must be below targetPercent'
  }
  if (config.minShadowPercent > config.triggerPercent - config.targetPercent) {
    return 'minShadowPercent must not exceed triggerPercent - targetPercent'
  }
  // Percent-only arithmetic ignores the token floors and framing overhead.
  // Validate the same concrete budget the runtime derives. A combination is
  // statically impossible only when it cannot fit either the common 32768
  // reference window or a large official-window horizon; configurations that
  // are legal only for large windows must remain backwards compatible. The
  // exact model window is still checked at runtime by resolvePolicy().
  const atReference = contextWindowFeasibility(config, STATIC_REFERENCE_CONTEXT_WINDOW, { reservedTokens: 0 })
  if (atReference.feasible) return undefined
  const atHorizon = contextWindowFeasibility(config, STATIC_FEASIBILITY_HORIZON, { reservedTokens: 0 })
  if (atHorizon.feasible) return undefined
  const codes = new Set([...atReference.issues, ...atHorizon.issues].map(item => item.code))
  if (codes.has('checkpoint-budget')) {
    return 'retainPercent plus the checkpoint budget must fit within targetPercent'
  }
  if (codes.has('min-shadow')) {
    return 'minShadowPercent must not exceed triggerPercent - targetPercent'
  }
  if (codes.has('trigger-admission') || codes.has('admission-exhausted')) {
    return 'triggerPercent must fit inside the admission budget after the safety margin'
  }
  return atHorizon.issues[0]?.message ?? atReference.issues[0]?.message ?? 'factor shares do not produce valid token budgets'
}

function resolveTarget(table, memoryEnabled = true) {
  for (const key of ['triggerPercent', 'targetPercent', 'retainPercent', 'minShadowPercent']) {
    if (table[key] !== undefined) intInRange(table[key], 1, 100, `modelPolicies[].${key}`)
  }
  if (!FACTORS.some(key => table[key] !== undefined)) return { ...table }
  for (const key of FACTORS) {
    if (table[key] === undefined) {
      throw new Error(`context-curator: a model policy that changes factors must set all four (${FACTORS.join(', ')})`)
    }
  }
  const problem = factorProblem({ ...table, memory: { enabled: memoryEnabled } })
  if (problem !== undefined) throw new Error(`context-curator: model policy ${problem}`)
  return { ...table }
}

function validatePolicies(raw, memoryEnabled = true) {
  if (!Array.isArray(raw)) throw new Error('context-curator: modelPolicies must be an array')
  const seen = new Set()
  return raw.map((policy, index) => {
    const name = `modelPolicies[${index}]`
    if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
      throw new Error(`context-curator: ${name} must be an object`)
    }
    const allowed = new Set(['provider', 'model', ...FACTORS])
    for (const key of Object.keys(policy)) {
      if (!allowed.has(key)) throw new Error(`context-curator: unknown ${name} key ${JSON.stringify(key)}`)
    }
    if (typeof policy.provider !== 'string' || policy.provider.length === 0
      || typeof policy.model !== 'string' || policy.model.length === 0) {
      throw new Error(`context-curator: ${name} must name both provider and model`)
    }
    const route = `${policy.provider}\u0000${policy.model}`
    if (seen.has(route)) throw new Error(`context-curator: duplicate model policy ${policy.provider}/${policy.model}`)
    seen.add(route)
    return resolveTarget({ ...policy }, memoryEnabled)
  })
}

function validateConfig(config) {
  for (const key of FACTORS) intInRange(config[key], 1, 100, key)
  if (!LANGUAGES.has(config.summary.language)) {
    throw new Error('context-curator: summary.language must be auto, zh or en')
  }
  if (typeof config.stateDir !== 'string') throw new Error('context-curator: stateDir must be a string')
  const problem = factorProblem(config)
  if (problem !== undefined) throw new Error(`context-curator: ${problem}`)
  config.modelPolicies = validatePolicies(config.modelPolicies, config.memory.enabled !== false)
  return config
}

/** Resolve defaults or an internal nested config object. */
export function resolveConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('context-curator: config must be an object')
  }
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) throw new Error(`context-curator: unknown config key ${JSON.stringify(key)}`)
  }
  const config = structuredClone(DEFAULTS)
  for (const key of FACTORS) if (raw[key] !== undefined) config[key] = raw[key]
  config.stateDir = raw.stateDir ?? config.stateDir
  // null/objects/strings are configuration errors, not "no policies".
  if (raw.modelPolicies !== undefined) {
    if (!Array.isArray(raw.modelPolicies)) {
      throw new Error('context-curator: modelPolicies must be an array')
    }
    config.modelPolicies = raw.modelPolicies
  }
  if (raw.clear !== undefined) {
    if (raw.clear === null || typeof raw.clear !== 'object' || Array.isArray(raw.clear)) {
      throw new Error('context-curator: clear must be an object')
    }
    for (const key of Object.keys(raw.clear)) if (key !== 'enabled') throw new Error(`context-curator: unknown clear key ${JSON.stringify(key)}`)
    if (raw.clear.enabled !== undefined) config.clear.enabled = raw.clear.enabled
  }
  if (raw.summary !== undefined) {
    if (raw.summary === null || typeof raw.summary !== 'object' || Array.isArray(raw.summary)) {
      throw new Error('context-curator: summary must be an object')
    }
    for (const key of Object.keys(raw.summary)) if (key !== 'language') throw new Error(`context-curator: unknown summary key ${JSON.stringify(key)}`)
    if (raw.summary.language !== undefined) config.summary.language = raw.summary.language
  }
  if (raw.memory !== undefined) {
    if (raw.memory === null || typeof raw.memory !== 'object' || Array.isArray(raw.memory)) {
      throw new Error('context-curator: memory must be an object')
    }
    for (const key of Object.keys(raw.memory)) {
      if (!['enabled', 'maxArchived'].includes(key)) {
        throw new Error(`context-curator: unknown memory key ${JSON.stringify(key)}`)
      }
    }
    if (raw.memory.enabled !== undefined) config.memory.enabled = raw.memory.enabled
    if (raw.memory.maxArchived !== undefined) {
      config.memory.maxArchived = intInRange(raw.memory.maxArchived, 0, 100_000, 'memory.maxArchived')
    }
  }
  if (raw.focus !== undefined) {
    if (raw.focus === null || typeof raw.focus !== 'object' || Array.isArray(raw.focus)) {
      throw new Error('context-curator: focus must be an object')
    }
    for (const key of Object.keys(raw.focus)) if (key !== 'enabled') throw new Error(`context-curator: unknown focus key ${JSON.stringify(key)}`)
    if (raw.focus.enabled !== undefined) config.focus.enabled = raw.focus.enabled
  }
  validateConfig(config)
  config.clear.enabled = boolean(config.clear.enabled, 'clear.enabled')
  config.memory.enabled = boolean(config.memory.enabled, 'memory.enabled')
  config.focus.enabled = boolean(config.focus.enabled, 'focus.enabled')
  return deepFreeze(config)
}

/**
 * Merge the live flat settings row over defaults. Invalid combinations are
 * rejected instead of displaying one value while using another. Validation is
 * all-or-nothing so a failed settings write cannot leave a half-valid budget.
 */
export function mergeSettings(base, settings) {
  if (settings === null || settings === undefined) return base
  if (typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('context-curator: config must be an object')
  }
  const config = structuredClone(base)
  const flatKeys = new Set([
    ...FACTORS, 'clearEnabled', 'memoryEnabled', 'focusEnabled', 'summaryLanguage',
    'stateDir', 'modelPolicies',
  ])
  for (const key of Object.keys(settings)) {
    if (!flatKeys.has(key)) throw new Error(`context-curator: unknown config key ${JSON.stringify(key)}`)
  }
  const int = (key, fallback) => settings[key] === undefined
    ? fallback
    : intInRange(settings[key], 1, 100, key)
  config.triggerPercent = int('triggerPercent', base.triggerPercent)
  config.targetPercent = int('targetPercent', base.targetPercent)
  config.retainPercent = int('retainPercent', base.retainPercent)
  config.minShadowPercent = int('minShadowPercent', base.minShadowPercent)
  for (const key of ['clearEnabled', 'memoryEnabled', 'focusEnabled']) {
    if (settings[key] !== undefined) {
      const value = boolean(settings[key], key)
      if (key === 'clearEnabled') config.clear.enabled = value
      else if (key === 'memoryEnabled') config.memory.enabled = value
      else config.focus.enabled = value
    }
  }
  const problem = factorProblem(config)
  if (problem !== undefined) {
    throw new Error(`context-curator: ${problem}`)
  }

  if (settings.stateDir !== undefined && typeof settings.stateDir !== 'string') {
    throw new Error('context-curator: stateDir must be a string')
  }
  if (settings.stateDir !== undefined) config.stateDir = settings.stateDir
  if (settings.summaryLanguage !== undefined) {
    if (!LANGUAGES.has(settings.summaryLanguage)) {
      throw new Error('context-curator: summary.language must be auto, zh or en')
    }
    config.summary.language = settings.summaryLanguage
  }
  if (settings.modelPolicies !== undefined && !Array.isArray(settings.modelPolicies)) {
    throw new Error('context-curator: modelPolicies must be an array')
  }
  // Revalidate retained policies even when only memoryEnabled changed: turning
  // memory on adds its reserve, and a policy that was legal without memory must
  // not silently become one that fails every later compaction.
  config.modelPolicies = validatePolicies(
    settings.modelPolicies !== undefined ? settings.modelPolicies : config.modelPolicies,
    config.memory.enabled !== false,
  )
  return deepFreeze(config)
}

/** Apply one exact provider/model override for factor fields. */
export function applyModelPolicy(config, provider, model) {
  const policies = config?.modelPolicies
  if (!Array.isArray(policies) || policies.length === 0) return config
  const match = policies.find(policy => policy.provider === provider && policy.model === model)
  if (match === undefined) return config
  return deepFreeze({ ...config, ...match })
}

/** Freeze a configuration tree in place. */
export function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}
