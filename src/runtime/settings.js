/** Live settings schema for the single curator runtime row. */

import z from '@deepseek-ai/schemastery'
import { DEFAULTS, mergeSettings } from './config.js'

export { mergeSettings }

const baseConfig = z.object({
  triggerPercent: z.number().step(1).min(1).max(100).default(DEFAULTS.triggerPercent)
    .description('Quality-first trigger: start a checkpoint when measured context reaches this percentage of the context window.').volatile(),
  targetPercent: z.number().step(1).min(1).max(100).default(DEFAULTS.targetPercent)
    .description('Budget target for measured context after a checkpoint, as a percentage of the context window, including system, tool and checkpoint overhead. An indivisible message can leave it slightly above target.').volatile(),
  retainPercent: z.number().step(1).min(1).max(100).default(DEFAULTS.retainPercent)
    .description('Minimum recent work kept verbatim, as a percentage of the context window.').volatile(),
  minShadowPercent: z.number().step(1).min(1).max(100).default(DEFAULTS.minShadowPercent)
    .description('Smallest span worth rewriting, as a percentage of the context window; prevents frequent small rewrites and must fit between target and trigger.').volatile(),
  clearEnabled: z.boolean().default(DEFAULTS.clear.enabled)
    .description('Clear stale or duplicate tool results before checkpointing.').volatile(),
  memoryEnabled: z.boolean().default(DEFAULTS.memory.enabled)
    .description('Carry a deterministic memory ledger across checkpoints.').volatile(),
  focusEnabled: z.boolean().default(DEFAULTS.focus.enabled)
    .description('Add a short focus card to the context.').volatile(),
  summaryLanguage: z.union(['auto', 'zh', 'en']).default(DEFAULTS.summary.language)
    .description('Language of generated summaries. Defaults to English for consistent output; Chinese and auto-detection are explicit opt-ins.').volatile(),
  stateDir: z.string().default(DEFAULTS.stateDir)
    .description('Optional explicit Curator private state directory.').volatile(),
  modelPolicies: z.array(z.any()).default(DEFAULTS.modelPolicies).volatile(),
})

function plainParsed(parsed) {
  const plain = {}
  for (const [key, value] of Object.entries(parsed ?? {})) {
    plain[key] = value !== null && typeof value === 'object' && typeof value.get === 'function'
      ? value.get()
      : value
  }
  return plain
}

/**
 * What each flat field must be when it is explicitly present. Schemastery
 * treats an explicit null as "missing" and substitutes the default for every
 * field, while resolveConfig/mergeSettings reject the same input outright
 * (`triggerPercent must be an integer in 1..100, got null`, ...). The raw
 * candidate is therefore checked before parsing so a wrong value is never
 * silently replaced by a default. An unset (`undefined`) field is not
 * configured and still falls back to its default.
 *
 * `stateDir` is the one exception: `resolveConfig` reads it as
 * `raw.stateDir ?? default`, so an explicit null already means "unset, use the
 * default directory" on the runtime side. Rejecting null here would make the
 * settings entry point stricter than the runtime it configures, so null is
 * accepted and parsed into the same default.
 */
const RAW_NULL_PROBLEMS = Object.freeze({
  triggerPercent: 'must be an integer in 1..100, got null',
  targetPercent: 'must be an integer in 1..100, got null',
  retainPercent: 'must be an integer in 1..100, got null',
  minShadowPercent: 'must be an integer in 1..100, got null',
  clearEnabled: 'must be a boolean',
  memoryEnabled: 'must be a boolean',
  focusEnabled: 'must be a boolean',
  summaryLanguage: 'must be auto, zh or en',
})

/** Raw-candidate guard shared by Config() and Config['~standard'].validate(). */
function rawCandidateProblem(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (Object.prototype.hasOwnProperty.call(value, 'modelPolicies')
    && value.modelPolicies !== undefined && !Array.isArray(value.modelPolicies)) {
    // A non-array (including null) is never "no policies"; [] is the explicit
    // empty value.
    return 'context-curator: modelPolicies must be an array'
  }
  for (const [key, expected] of Object.entries(RAW_NULL_PROBLEMS)) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue
    if (value[key] !== null) continue
    return `context-curator: ${key} ${expected}`
  }
  return undefined
}

function validateCrossFields(parsed) {
  // Throws a descriptive Error on invalid relations, pairing or policies.
  mergeSettings(DEFAULTS, plainParsed(parsed))
  return parsed
}

const standardSchema = (() => {
  const standard = baseConfig['~standard']
  return {
    version: standard.version,
    vendor: standard.vendor,
    validate(value) {
      const rawProblem = rawCandidateProblem(value)
      if (rawProblem !== undefined) {
        return { issues: [{ path: [], message: rawProblem }] }
      }
      const result = standard.validate(value)
      if ('issues' in result) return result
      try {
        validateCrossFields(result.value)
        return result
      } catch (error) {
        return {
          issues: [{
            path: [],
            message: error instanceof Error ? error.message : String(error),
          }],
        }
      }
    },
  }
})()

/**
 * Host configEditor/settings validate with this schema before persisting. A
 * plain object schema only checks fields one at a time, which would allow an
 * invalid budget relationship to be written and make every later compaction
 * fail. The proxy keeps the exact
 * object metadata/volatile paths for Loader and config forms, while every full
 * candidate is also checked against the same cross-field invariants the
 * runtime uses on read. Cordis calls Config["~standard"].validate(...), not
 * Config(...), so both entry points enforce the same invariants.
 */
export const Config = new Proxy(baseConfig, {
  get(target, property, receiver) {
    if (property === '~standard') return standardSchema
    return Reflect.get(target, property, receiver)
  },
  apply(target, thisArg, args) {
    const rawProblem = rawCandidateProblem(args[0])
    if (rawProblem !== undefined) throw new Error(rawProblem)
    const parsed = Reflect.apply(target, thisArg, args)
    return validateCrossFields(parsed)
  },
})

export default Config
