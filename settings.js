/** Live settings schema for the single curator runtime row. */

import z from '@deepseek-ai/schemastery'
import { DEFAULTS, mergeSettings } from './config.js'

export { mergeSettings }

export const Config = z.object({
  triggerPercent: z.number().step(1).min(1).max(100).default(DEFAULTS.triggerPercent)
    .description('Start a checkpoint after this percentage of the working budget.').volatile(),
  targetPercent: z.number().step(1).min(1).max(100).default(DEFAULTS.targetPercent)
    .description('Desired working set after a checkpoint, as a percentage of the working budget.').volatile(),
  retainPercent: z.number().step(1).min(1).max(100).default(DEFAULTS.retainPercent)
    .description('Recent work kept verbatim, as a percentage of the working budget.').volatile(),
  minShadowPercent: z.number().step(1).min(1).max(100).default(DEFAULTS.minShadowPercent)
    .description('Smallest span worth rewriting, as a percentage of the working budget.').volatile(),
  autoAttach: z.boolean().default(DEFAULTS.autoAttach)
    .description('Organize conversations automatically when a mode provides compaction.').volatile(),
  testMode: z.boolean().default(DEFAULTS.testMode)
    .description('Use more aggressive factors for short test sessions.').volatile(),
  clearEnabled: z.boolean().default(DEFAULTS.clear.enabled)
    .description('Clear stale or duplicate tool results before checkpointing.').volatile(),
  memoryEnabled: z.boolean().default(DEFAULTS.memory.enabled)
    .description('Carry a deterministic memory ledger across checkpoints.').volatile(),
  focusEnabled: z.boolean().default(DEFAULTS.focus.enabled)
    .description('Add a short focus card to the context.').volatile(),
  summaryLanguage: z.union(['auto', 'zh', 'en']).default(DEFAULTS.summary.language)
    .description('Language of generated summaries.').volatile(),
  summarizationProvider: z.string().default(DEFAULTS.summarizationProvider).volatile(),
  summarizationModel: z.string().default(DEFAULTS.summarizationModel).volatile(),
  excludePresets: z.array(z.string()).default(DEFAULTS.excludePresets).volatile(),
  modelPolicies: z.array(z.any()).default(DEFAULTS.modelPolicies).volatile(),
})

export default Config
