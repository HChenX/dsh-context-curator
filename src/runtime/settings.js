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
 * Schemastery treats an explicit null for an array field as "missing" and
 * substitutes the default. For modelPolicies that would silently turn a wrong
 * value into [], so the raw candidate is checked before parsing.
 */
function rawModelPoliciesProblem(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (!Object.prototype.hasOwnProperty.call(value, 'modelPolicies')) return undefined
  if (value.modelPolicies === undefined) return undefined
  if (!Array.isArray(value.modelPolicies)) {
    return 'context-curator: modelPolicies must be an array'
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
      const policyProblem = rawModelPoliciesProblem(value)
      if (policyProblem !== undefined) {
        return { issues: [{ path: [], message: policyProblem }] }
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
    const policyProblem = rawModelPoliciesProblem(args[0])
    if (policyProblem !== undefined) throw new Error(policyProblem)
    const parsed = Reflect.apply(target, thisArg, args)
    return validateCrossFields(parsed)
  },
})

export default Config
