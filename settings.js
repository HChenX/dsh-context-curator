/**
 * Live settings service for the context curator (`ctx.curatorSettings`).
 *
 * The profile-level row is declared by `cordis.patch.yml` as `curator-settings`
 * on the bare package name — the specifier whose Loader row carries the
 * package's browser half. The Host serves this row's `Config` as the
 * `curator-settings` settings namespace; `client.js` registers the Plugins-page
 * form that reads and writes it. Every field is `.volatile()`, so a saved change
 * updates the running service in place without restarting DSH. The engine reads
 * `curatorSettings.snapshot()` on every pressure check and on every focus-card
 * render, so the menu is live.
 *
 * The snapshot exposes only the profile's explicit user overrides, not the
 * schema defaults. The preset row remains the base configuration until the user
 * edits that field, so a preset's trigger/retention/clearing values are not
 * silently replaced by this schema's defaults.
 */

import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

const SUMMARY_MODES = new Set(['curator', 'augment', 'basic'])
const LANGUAGES = new Set(['auto', 'zh', 'en'])

/**
 * A trigger below this is almost never useful: each checkpoint costs one
 * summary call and one prefix-cache invalidation, so a very small trigger
 * produces a checkpoint storm. The value stays below the smallest realistic
 * window budget so small-window routes can still be configured.
 */
const MIN_TRIGGER_TOKENS = 10_000
/** Above this, a headroom value is likely a typo for a larger window. */
const SUSPICIOUS_HEADROOM_TOKENS = 131_072
/** A tail this large usually swallows the whole surface. */
const SUSPICIOUS_RETAINED_TOOL_RESULTS = 10

/** Live settings provider (`ctx.curatorSettings`). */
export class CuratorSettings extends Service {
  static Config = z.object({
    thresholdTokens: z.number().step(1).min(0).max(10_000_000).default(300000)
      .description('Trigger in tokens; 0 compacts only at the window budget.').volatile(),
    targetTokens: z.number().step(1).min(2000).max(10_000_000).default(120000)
      .description('Working set to compact down to, in tokens.').volatile(),
    retainTokens: z.number().step(1).min(1000).max(10_000_000).default(24000)
      .description('Recent tail kept verbatim, in tokens.').volatile(),
    retainToolResults: z.number().step(1).min(0).max(50).default(3)
      .description('Last N tool results kept whole regardless of the token tail.').volatile(),
    headroomTokens: z.number().step(1).min(0).max(10_000_000).default(32768)
      .description('Completion reserve subtracted before compaction.').volatile(),
    maxTokens: z.number().step(1).min(1024).max(100_000).default(16384)
      .description('Summary output cap in tokens.').volatile(),
    minShadowTokens: z.number().step(1).min(0).max(10_000_000).default(60000)
      .description('Smallest span worth rewriting, in tokens; scaled down on small windows.').volatile(),
    maxRounds: z.number().step(1).min(1).max(10).default(1)
      .description('Checkpoints one pressure check may run before leaving the rest to the next step.').volatile(),
    auto: z.boolean().default(true)
      .description('Run automatic pressure, model-switch, and overflow compaction.').volatile(),
    clearEnabled: z.boolean().default(false)
      .description('Deterministically clear stale tool results before checkpointing.').volatile(),
    clearAtTokens: z.number().step(1).min(0).max(10_000_000).default(220000)
      .description('Pressure at which clearing starts, when enabled.').volatile(),
    minClearTokens: z.number().step(1).min(0).max(10_000_000).default(40000)
      .description('Smallest estimated token saving worth a clearing pass.').volatile(),
    ptcDuplicatePrograms: z.boolean().default(true)
      .description('Clear older duplicate results of read-only PTC run_code programs.').volatile(),
    ptcMinClearTokens: z.number().step(1).min(0).max(10_000_000).default(2000)
      .description('Separate clearing saving floor for PTC duplicate programs.').volatile(),
    minResultChars: z.number().step(1).min(0).max(10_000_000).default(200)
      .description('Shortest tool result clearing may tombstone, in characters.').volatile(),
    maxReplacementsPerPass: z.number().step(1).min(0).max(200).default(40)
      .description('Most tool results one clearing pass may replace; 0 disables clearing.').volatile(),
    clearStaleRead: z.boolean().default(true)
      .description('Clear an older read whose file was read or edited again later.').volatile(),
    clearDuplicateCalls: z.boolean().default(true)
      .description('Clear older identical read-only calls such as grep and glob.').volatile(),
    clearStalePolls: z.boolean().default(true)
      .description('Clear outdated job, schedule, and background-output polls.').volatile(),
    summaryMode: z.union(['curator', 'augment', 'basic']).default('curator')
      .description('curator | augment | basic').volatile(),
    summaryLanguage: z.union(['auto', 'zh', 'en']).default('auto')
      .description('auto | zh | en').volatile(),
    summarizationProvider: z.string().default('')
      .description('Provider id for the checkpoint summary; empty uses the routed provider.').volatile(),
    summarizationModel: z.string().default('')
      .description('Model id for the checkpoint summary; empty uses the routed model.').volatile(),
    evidenceMaxTokens: z.number().step(1).min(0).max(100_000).default(2000)
      .description('Budget for the evidence sheet in the summary prompt.').volatile(),
    includeFileLedger: z.boolean().default(true)
      .description('Include the touched-file ledger in the evidence sheet.').volatile(),
    includePtcEvidence: z.boolean().default(true)
      .description('Include PTC dispatch facts in the evidence sheet.').volatile(),
    memoryEnabled: z.boolean().default(true)
      .description('Append and carry a deterministic checkpoint memory ledger.').volatile(),
    memoryMaxTokens: z.number().step(1).min(1000).max(100_000).default(8000)
      .description('Token budget for the durable memory ledger.').volatile(),
    memoryRequireCoverage: z.boolean().default(true)
      .description('Require the generated summary to cite every protected ledger item.').volatile(),
    focusEnabled: z.boolean().default(true)
      .description('Append the tail focus card.').volatile(),
    focusMaxChars: z.number().step(1).min(200).max(20_000).default(1600)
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
    includePtcDispatch: z.boolean().default(true)
      .description('Use PTC dispatch events for focus-card todos, files and actions.').volatile(),
    ptcWindowEvents: z.number().step(1).min(100).max(10_000).default(1200)
      .description('Recent event window scanned for PTC focus facts.').volatile(),
    protectLastUserMessage: z.boolean().default(true)
      .description('Keep the latest user message out of a replaced span when possible.').volatile(),
    keepCurrentTurn: z.boolean().default(false)
      .description('Never compact the current turn.').volatile(),
  })

  constructor(ctx) {
    super(ctx, 'curatorSettings')
    this.overridesLoaded = false
    this.overrides = undefined
    try {
      ctx.on('settings/document-updated', () => {
        this.overridesLoaded = false
        this.overrides = undefined
      })
    } catch {
      // A profile without the settings service still exposes the preset row.
    }
  }

  /**
   * Explicit user-layer values, or undefined when the user has not overridden
   * any field. Schema defaults intentionally do not appear here: they are
   * display defaults, not edits, and must not replace a preset's own values.
   * @returns a plain override object, or undefined.
   */
  snapshot() {
    if (this.overridesLoaded) return this.overrides
    let overrides
    let loaded = false
    try {
      const settings = this.ctx.get?.('settings')
      const entries = typeof settings?.describe === 'function' ? settings.describe() : undefined
      if (Array.isArray(entries)) {
        loaded = true
        const entry = entries.find(candidate => (
          candidate?.ns === 'curator-settings' || candidate?.ns === 'include:curator-settings'
        ))
        if (entry !== null && typeof entry?.user === 'object' && !Array.isArray(entry.user)) {
          overrides = { ...entry.user }
        }
      }
    } catch {
      // The settings service may not be active yet; retry on the next read.
    }
    if (loaded) {
      this.overridesLoaded = true
      this.overrides = overrides !== undefined && Object.keys(overrides).length > 0 ? overrides : undefined
    }
    return this.overrides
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
 * @param warnings - optional array receiving human-readable sanitization notes.
 * @returns the effective config.
 */
export function mergeSettings(base, settings, warnings = []) {
  if (settings === null || settings === undefined) return base
  const summaryMode = SUMMARY_MODES.has(settings.summaryMode) ? settings.summaryMode : base.summary.mode
  const language = LANGUAGES.has(settings.summaryLanguage) ? settings.summaryLanguage : base.summary.language
  let summaryProvider = typeof settings.summarizationProvider === 'string'
    ? settings.summarizationProvider.trim()
    : base.summarizationProvider
  let summaryModel = typeof settings.summarizationModel === 'string'
    ? settings.summarizationModel.trim()
    : base.summarizationModel
  if ((summaryProvider.length === 0) !== (summaryModel.length === 0)) {
    warnings.push(
      'summarizationProvider and summarizationModel must be set together; '
      + 'keeping the previous effective summary route',
    )
    summaryProvider = base.summarizationProvider
    summaryModel = base.summarizationModel
  }
  let thresholdTokens = integerOr(settings.thresholdTokens, base.thresholdTokens ?? 0, 0, 10_000_000) || null
  if (thresholdTokens !== null && thresholdTokens < MIN_TRIGGER_TOKENS) {
    warnings.push(
      `thresholdTokens ${thresholdTokens} is below the safe minimum ${MIN_TRIGGER_TOKENS}; `
      + `using ${MIN_TRIGGER_TOKENS} to avoid a checkpoint storm`,
    )
    thresholdTokens = MIN_TRIGGER_TOKENS
  }
  const targetTokens = integerOr(settings.targetTokens, base.targetTokens, 2000, 10_000_000)
  if (thresholdTokens !== null && thresholdTokens <= targetTokens) {
    const raised = Math.min(10_000_000, targetTokens + 1000)
    warnings.push(
      `thresholdTokens ${thresholdTokens} is not above targetTokens ${targetTokens}; `
      + `using ${raised} so a checkpoint can actually reduce pressure`,
    )
    thresholdTokens = raised
  }
  // Keep the retention below the requested target and below an absolute
  // trigger: the policy also scales for small windows, but a snapshot that
  // claims "retain 200k, target 120k" must not silently mean a 200k tail.
  const retentionCeiling = Math.max(1000, Math.min(
    targetTokens - 1000,
    thresholdTokens === null ? Number.POSITIVE_INFINITY : thresholdTokens - 1000,
  ))
  const retainTokens = Math.max(1000, Math.min(
    integerOr(settings.retainTokens, base.retainTokens, 1000, 10_000_000),
    retentionCeiling,
  ))
  const retainToolResults = integerOr(settings.retainToolResults, base.retainToolResults, 0, 50)
  if (retainToolResults > SUSPICIOUS_RETAINED_TOOL_RESULTS) {
    warnings.push(
      `retainToolResults ${retainToolResults} is unusually large; it can retain the whole surface `
      + 'and prevent any checkpoint',
    )
  }
  const headroomTokens = integerOr(settings.headroomTokens, base.headroomTokens, 0, 10_000_000)
  if (headroomTokens > SUSPICIOUS_HEADROOM_TOKENS) {
    warnings.push(
      `headroomTokens ${headroomTokens} is unusually large; on a smaller window it can consume the `
      + 'whole pressure budget and prevent compaction',
    )
  }
  let minShadowTokens = integerOr(settings.minShadowTokens, base.minShadowTokens, 0, 10_000_000)
  if (minShadowTokens > targetTokens) {
    warnings.push(
      `minShadowTokens ${minShadowTokens} exceeds targetTokens ${targetTokens}; `
      + `using ${targetTokens} so a checkpoint can still reach the target`,
    )
    minShadowTokens = targetTokens
  }
  const clearEnabled = booleanOr(settings.clearEnabled, base.clear.enabled)
  const clearAtTokens = integerOr(settings.clearAtTokens, base.clear.clearAtTokens, 0, 10_000_000)
  const minClearTokens = integerOr(settings.minClearTokens, base.clear.minClearTokens, 0, 10_000_000)
  const maxReplacementsPerPass = integerOr(
    settings.maxReplacementsPerPass, base.clear.maxReplacementsPerPass, 0, 200,
  )
  const ptcDuplicatePrograms = booleanOr(settings.ptcDuplicatePrograms, base.clear.ptcDuplicatePrograms)
  const ptcMinClearTokens = integerOr(settings.ptcMinClearTokens, base.clear.ptcMinClearTokens, 0, 10_000_000)
  if (clearEnabled && clearAtTokens <= targetTokens) {
    warnings.push(
      `clearAtTokens ${clearAtTokens} is at or below targetTokens ${targetTokens}; clearing will `
      + 'run immediately after most checkpoints',
    )
  }
  if (clearEnabled && minClearTokens === 0) {
    warnings.push('minClearTokens 0 allows a cache-invalidating clearing pass for any saving at all')
  }
  return {
    ...base,
    thresholdTokens,
    targetTokens,
    retainTokens,
    retainToolResults,
    headroomTokens,
    maxTokens: integerOr(settings.maxTokens, base.maxTokens, 1024, 100_000),
    minShadowTokens,
    maxRounds: integerOr(settings.maxRounds, base.maxRounds, 1, 10),
    auto: booleanOr(settings.auto, base.auto),
    summarizationProvider: summaryProvider,
    summarizationModel: summaryModel,
    clear: {
      ...base.clear,
      enabled: clearEnabled,
      clearAtTokens,
      minClearTokens,
      maxReplacementsPerPass,
      staleRead: booleanOr(settings.clearStaleRead, base.clear.staleRead),
      duplicateCalls: booleanOr(settings.clearDuplicateCalls, base.clear.duplicateCalls),
      stalePolls: booleanOr(settings.clearStalePolls, base.clear.stalePolls),
      ptcDuplicatePrograms,
      ptcMinClearTokens,
      minResultChars: integerOr(settings.minResultChars, base.clear.minResultChars, 0, 10_000_000),
    },
    summary: {
      ...base.summary,
      mode: summaryMode,
      language,
      evidenceMaxTokens: integerOr(settings.evidenceMaxTokens, base.summary.evidenceMaxTokens, 0, 100_000),
      includeFileLedger: booleanOr(settings.includeFileLedger, base.summary.includeFileLedger),
      includePtcEvidence: booleanOr(settings.includePtcEvidence, base.summary.includePtcEvidence),
    },
    memory: {
      ...base.memory,
      enabled: booleanOr(settings.memoryEnabled, base.memory.enabled),
      maxTokens: integerOr(settings.memoryMaxTokens, base.memory.maxTokens, 1000, 100_000),
      requireCoverage: booleanOr(settings.memoryRequireCoverage, base.memory.requireCoverage),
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
      includePtcDispatch: booleanOr(settings.includePtcDispatch, base.focus.includePtcDispatch),
      ptcWindowEvents: integerOr(settings.ptcWindowEvents, base.focus.ptcWindowEvents, 100, 10_000),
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
