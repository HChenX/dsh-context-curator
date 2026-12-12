/**
 * Settings row for the context curator.
 *
 * The row is declared at profile level by `cordis.patch.yml` as
 * `curator-settings`. The official Plugins page renders its configuration form
 * from `Config`; every field is `.volatile()`, so a saved change updates the
 * running service in place without restarting DSH. The engine reads
 * `curatorSettings.snapshot()` on every pressure check and on every focus-card
 * render, so the menu is live.
 */

import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

const SUMMARY_MODES = new Set(['curator', 'augment', 'basic'])
const LANGUAGES = new Set(['auto', 'zh', 'en'])

/** Live settings provider (`ctx.curatorSettings`). */
export class CuratorSettings extends Service {
  static Config = z.object({
    thresholdRatio: z.number().default(0.42)
      .description('Fraction of the model window that triggers compaction (0.1–0.95).').volatile(),
    thresholdTokens: z.number().default(400000)
      .description('Absolute trigger ceiling in tokens; 0 disables the ceiling.').volatile(),
    targetTokens: z.number().default(120000)
      .description('Working set to compact down to, in tokens.').volatile(),
    retainTokens: z.number().default(24000)
      .description('Recent tail kept verbatim, in tokens.').volatile(),
    retainToolResults: z.number().default(3)
      .description('Last N tool results kept whole regardless of the token tail.').volatile(),
    headroomTokens: z.number().default(32768)
      .description('Completion reserve subtracted before compaction.').volatile(),
    maxTokens: z.number().default(16384)
      .description('Summary output cap in tokens.').volatile(),
    clearEnabled: z.boolean().default(false)
      .description('Deterministically clear stale tool results before checkpointing.').volatile(),
    clearAtTokens: z.number().default(300000)
      .description('Pressure at which clearing starts, when enabled.').volatile(),
    minClearTokens: z.number().default(40000)
      .description('Smallest stale result worth clearing, in tokens.').volatile(),
    minResultChars: z.number().default(200)
      .description('Shortest tool result clearing may tombstone, in characters.').volatile(),
    summaryMode: z.string().default('curator')
      .description('curator | augment | basic').volatile(),
    summaryLanguage: z.string().default('auto')
      .description('auto | zh | en').volatile(),
    evidenceMaxTokens: z.number().default(1500)
      .description('Budget for the evidence sheet in the summary prompt.').volatile(),
    focusEnabled: z.boolean().default(true)
      .description('Append the tail focus card.').volatile(),
    focusMaxChars: z.number().default(1600)
      .description('Character budget for the focus card.').volatile(),
    includeGoal: z.boolean().default(true)
      .description('Show the current goal in the focus card.').volatile(),
    includeTodos: z.boolean().default(true)
      .description('Show open todos in the focus card.').volatile(),
    includeRecentFiles: z.boolean().default(true)
      .description('Show recently touched files in the focus card.').volatile(),
    includeLastInstruction: z.boolean().default(true)
      .description('Show the latest user instruction in the focus card.').volatile(),
    includeResume: z.boolean().default(true)
      .description('Show the one-shot resume card after a checkpoint.').volatile(),
    protectLastUserMessage: z.boolean().default(true)
      .description('Keep the latest user message out of a replaced span when possible.').volatile(),
    keepCurrentTurn: z.boolean().default(false)
      .description('Never compact the current turn.').volatile(),
  })

  constructor(ctx, config) {
    super(ctx, 'curatorSettings')
    this.config = config
  }

  /** Current values, as plain numbers and booleans. */
  snapshot() {
    const config = this.config
    return {
      thresholdRatio: config.thresholdRatio.get(),
      thresholdTokens: config.thresholdTokens.get(),
      targetTokens: config.targetTokens.get(),
      retainTokens: config.retainTokens.get(),
      retainToolResults: config.retainToolResults.get(),
      headroomTokens: config.headroomTokens.get(),
      maxTokens: config.maxTokens.get(),
      clearEnabled: config.clearEnabled.get(),
      clearAtTokens: config.clearAtTokens.get(),
      minClearTokens: config.minClearTokens.get(),
      minResultChars: config.minResultChars.get(),
      summaryMode: config.summaryMode.get(),
      summaryLanguage: config.summaryLanguage.get(),
      evidenceMaxTokens: config.evidenceMaxTokens.get(),
      focusEnabled: config.focusEnabled.get(),
      focusMaxChars: config.focusMaxChars.get(),
      includeGoal: config.includeGoal.get(),
      includeTodos: config.includeTodos.get(),
      includeRecentFiles: config.includeRecentFiles.get(),
      includeLastInstruction: config.includeLastInstruction.get(),
      includeResume: config.includeResume.get(),
      protectLastUserMessage: config.protectLastUserMessage.get(),
      keepCurrentTurn: config.keepCurrentTurn.get(),
    }
  }
}

export default CuratorSettings

/** Clamp a number into a range, falling back when the value is not a number. */
function numberOr(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

/** Integer variant of `numberOr`. */
function integerOr(value, fallback, min, max) {
  return Math.floor(numberOr(value, fallback, min, max))
}

/** Boolean fallback. */
function booleanOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * Merge a live settings snapshot over a resolved preset configuration.
 * Missing or malformed values keep the preset value.
 * @param base - resolved preset config.
 * @param settings - `CuratorSettings.snapshot()`, or undefined.
 * @returns the effective config.
 */
export function mergeSettings(base, settings) {
  if (settings === null || settings === undefined) return base
  const summaryMode = SUMMARY_MODES.has(settings.summaryMode) ? settings.summaryMode : base.summary.mode
  const language = LANGUAGES.has(settings.summaryLanguage) ? settings.summaryLanguage : base.summary.language
  return {
    ...base,
    thresholdRatio: numberOr(settings.thresholdRatio, base.thresholdRatio, 0.1, 0.95),
    thresholdTokens: integerOr(settings.thresholdTokens, base.thresholdTokens ?? 0, 0, 10_000_000) || null,
    targetTokens: integerOr(settings.targetTokens, base.targetTokens, 1000, 10_000_000),
    retainTokens: integerOr(settings.retainTokens, base.retainTokens, 1000, 10_000_000),
    retainToolResults: integerOr(settings.retainToolResults, base.retainToolResults, 0, 50),
    headroomTokens: integerOr(settings.headroomTokens, base.headroomTokens, 0, 10_000_000),
    maxTokens: integerOr(settings.maxTokens, base.maxTokens, 1024, 100_000),
    clear: {
      ...base.clear,
      enabled: booleanOr(settings.clearEnabled, base.clear.enabled),
      clearAtTokens: integerOr(settings.clearAtTokens, base.clear.clearAtTokens, 0, 10_000_000),
      minClearTokens: integerOr(settings.minClearTokens, base.clear.minClearTokens, 0, 10_000_000),
      minResultChars: integerOr(settings.minResultChars, base.clear.minResultChars, 0, 10_000_000),
    },
    summary: {
      ...base.summary,
      mode: summaryMode,
      language,
      evidenceMaxTokens: integerOr(settings.evidenceMaxTokens, base.summary.evidenceMaxTokens, 0, 100_000),
    },
    focus: {
      ...base.focus,
      enabled: booleanOr(settings.focusEnabled, base.focus.enabled),
      maxChars: integerOr(settings.focusMaxChars, base.focus.maxChars, 200, 20_000),
      includeGoal: booleanOr(settings.includeGoal, base.focus.includeGoal),
      includeTodos: booleanOr(settings.includeTodos, base.focus.includeTodos),
      includeRecentFiles: booleanOr(settings.includeRecentFiles, base.focus.includeRecentFiles),
      includeLastInstruction: booleanOr(settings.includeLastInstruction, base.focus.includeLastInstruction),
      includeResume: booleanOr(settings.includeResume, base.focus.includeResume),
    },
    protectLastUserMessage: booleanOr(settings.protectLastUserMessage, base.protectLastUserMessage),
    keepCurrentTurn: booleanOr(settings.keepCurrentTurn, base.keepCurrentTurn),
  }
}

/**
 * Read the live settings service, if it is mounted.
 * @param ctx - plugin context.
 * @returns a snapshot, or undefined.
 */
export function readSettings(ctx) {
  try {
    const service = ctx.get?.('curatorSettings')
    if (service === undefined || service === null || typeof service.snapshot !== 'function') return undefined
    return service.snapshot()
  } catch {
    return undefined
  }
}
