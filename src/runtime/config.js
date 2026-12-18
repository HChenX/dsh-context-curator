/** Defaults, validation, factor normalization and per-route overrides. */

export const READ_ONLY_TOOLS = Object.freeze(['read', 'grep', 'glob'])
// Only tools whose successful result is a replaceable snapshot of the target.
// job_output is incremental stream data and schedule_list is filter/paged, so
// an older result can contain information the newest one does not.
export const POLL_TOOLS = Object.freeze(['job_list', 'schedule_view'])

export const DEFAULTS = Object.freeze({
  triggerPercent: 53,
  targetPercent: 21,
  retainPercent: 4,
  minShadowPercent: 11,
  summarizationProvider: '',
  summarizationModel: '',
  stateDir: '',
  modelPolicies: [],
  clear: Object.freeze({ enabled: false }),
  summary: Object.freeze({ language: 'auto' }),
  memory: Object.freeze({ enabled: true, maxArchived: 2000 }),
  focus: Object.freeze({ enabled: true }),
})

const FACTORS = ['triggerPercent', 'targetPercent', 'retainPercent', 'minShadowPercent']
const LANGUAGES = new Set(['auto', 'zh', 'en'])
const TOP_KEYS = new Set([
  ...FACTORS, 'summarizationProvider', 'summarizationModel', 'stateDir', 'modelPolicies',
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

function factorProblem(config) {
  if (config.targetPercent >= config.triggerPercent) {
    return 'targetPercent must be below triggerPercent'
  }
  if (config.retainPercent >= config.targetPercent) {
    return 'retainPercent must be below targetPercent'
  }
  if (config.minShadowPercent > config.targetPercent) {
    return 'minShadowPercent must not exceed targetPercent'
  }
  return undefined
}

function resolveTarget(table) {
  for (const key of ['triggerPercent', 'targetPercent', 'retainPercent', 'minShadowPercent']) {
    if (table[key] !== undefined) intInRange(table[key], 1, 100, `modelPolicies[].${key}`)
  }
  if (!FACTORS.some(key => table[key] !== undefined)) return { ...table }
  for (const key of FACTORS) {
    if (table[key] === undefined) {
      throw new Error(`context-curator: a model policy that changes factors must set all four (${FACTORS.join(', ')})`)
    }
  }
  const problem = factorProblem(table)
  if (problem !== undefined) throw new Error(`context-curator: model policy ${problem}`)
  return { ...table }
}

function validatePolicies(raw) {
  if (!Array.isArray(raw)) throw new Error('context-curator: modelPolicies must be an array')
  const seen = new Set()
  return raw.map((policy, index) => {
    const name = `modelPolicies[${index}]`
    if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
      throw new Error(`context-curator: ${name} must be an object`)
    }
    const allowed = new Set([
      'provider', 'model', ...FACTORS, 'summarizationProvider', 'summarizationModel',
    ])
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
    const provider = policy.summarizationProvider
    const model = policy.summarizationModel
    if ((provider === undefined) !== (model === undefined)) {
      throw new Error(`context-curator: ${name} summarizationProvider and summarizationModel must be set together`)
    }
    if (provider !== undefined && (typeof provider !== 'string' || typeof model !== 'string'
      || (provider.length === 0) !== (model.length === 0))) {
      throw new Error(`context-curator: ${name} summary route must be an empty or non-empty pair`)
    }
    return resolveTarget({ ...policy })
  })
}

function validateConfig(config) {
  for (const key of FACTORS) intInRange(config[key], 1, 100, key)
  if (!LANGUAGES.has(config.summary.language)) {
    throw new Error('context-curator: summary.language must be auto, zh or en')
  }
  if (typeof config.summarizationProvider !== 'string' || typeof config.summarizationModel !== 'string') {
    throw new Error('context-curator: summary provider/model must be strings')
  }
  if ((config.summarizationProvider.length === 0) !== (config.summarizationModel.length === 0)) {
    throw new Error('context-curator: summarizationProvider and summarizationModel must be set together')
  }
  if (typeof config.stateDir !== 'string') throw new Error('context-curator: stateDir must be a string')
  const problem = factorProblem(config)
  if (problem !== undefined) throw new Error(`context-curator: ${problem}`)
  config.modelPolicies = validatePolicies(config.modelPolicies)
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
  config.summarizationProvider = raw.summarizationProvider ?? config.summarizationProvider
  config.summarizationModel = raw.summarizationModel ?? config.summarizationModel
  config.stateDir = raw.stateDir ?? config.stateDir
  config.modelPolicies = raw.modelPolicies ?? []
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
    'summarizationProvider', 'summarizationModel', 'stateDir', 'modelPolicies',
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
  const problem = factorProblem(config)
  if (problem !== undefined) {
    throw new Error(`context-curator: ${problem}`)
  }

  for (const key of ['summarizationProvider', 'summarizationModel']) {
    if (settings[key] !== undefined && typeof settings[key] !== 'string') {
      throw new Error(`context-curator: ${key} must be a string`)
    }
  }
  const provider = settings.summarizationProvider === undefined
    ? base.summarizationProvider
    : settings.summarizationProvider.trim()
  const model = settings.summarizationModel === undefined
    ? base.summarizationModel
    : settings.summarizationModel.trim()
  if ((provider.length === 0) !== (model.length === 0)) {
    throw new Error('context-curator: summarizationProvider and summarizationModel must be set together')
  }
  config.summarizationProvider = provider
  config.summarizationModel = model
  if (settings.stateDir !== undefined && typeof settings.stateDir !== 'string') {
    throw new Error('context-curator: stateDir must be a string')
  }
  if (settings.stateDir !== undefined) config.stateDir = settings.stateDir
  for (const key of ['clearEnabled', 'memoryEnabled', 'focusEnabled']) {
    if (settings[key] !== undefined) {
      const value = boolean(settings[key], key)
      if (key === 'clearEnabled') config.clear.enabled = value
      else if (key === 'memoryEnabled') config.memory.enabled = value
      else config.focus.enabled = value
    }
  }
  if (settings.summaryLanguage !== undefined) {
    if (!LANGUAGES.has(settings.summaryLanguage)) {
      throw new Error('context-curator: summary.language must be auto, zh or en')
    }
    config.summary.language = settings.summaryLanguage
  }
  if (Array.isArray(settings.modelPolicies)) config.modelPolicies = validatePolicies(settings.modelPolicies)
  return deepFreeze(config)
}

/** Apply one exact provider/model override for factor and summary-route fields. */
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
