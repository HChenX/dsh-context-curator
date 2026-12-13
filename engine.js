/**
 * Tiered context curation engine.
 *
 * Extends the shipped `BasicCompactionEngine` so the durable compaction
 * transaction (lock, summarization, shrink validation, replacement) stays
 * exactly as battle-tested. This subclass only decides *when* to write and
 * *what* the summary must contain:
 *
 *   1. below `clearAt`      — do nothing;
 *   2. above `clearAt`      — deterministic clearing of stale tool results,
 *                             when `clear.enabled` turns the pass on;
 *   3. above `hard`         — one or more evidence-backed checkpoints.
 */

import { SessionSeq } from '@deepseek-ai/dsh-session'
import { toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import z from '@deepseek-ai/schemastery'
import { POLL_TOOLS, READ_ONLY_TOOLS, applyModelPolicy, resolveConfig, toBaseConfig } from './config.js'
import { resolvePolicy, selectRange } from './policy.js'
import { applyClear, currentTurnOf, locked } from './clear-apply.js'
import { registerFocus } from './focus.js'
import { buildEvidence, escapeCheckpointTags } from './evidence.js'
import { collectPtcFacts, renderPtcEvidence } from './ptc.js'
import { mergeEvidence, summarizeCurator } from './summarize.js'
import { mergeSettings, readSettings } from './settings.js'

/**
 * Keep a model-produced summary from closing the durable checkpoint framing.
 * The framing tags are structural; a model that quotes untrusted text could
 * otherwise forge an early close.
 * @param result - a summarizer result.
 * @returns the result with text blocks neutralized.
 */
export function neutralizeSummary(result) {
  if (result === null || result === undefined || !Array.isArray(result.summary)) return result
  return {
    ...result,
    summary: result.summary.map(block => (
      block?.type === 'text' ? { ...block, text: escapeCheckpointTags(block.text) } : block
    )),
  }
}

/**
 * Curator compaction provider (`ctx.compaction`).
 */
export class CuratorEngine extends BasicCompactionEngine {
  static inject = [...BasicCompactionEngine.inject, 'systemPrompt']

  /**
   * Keep a curator-owned Config schema instead of inheriting the base one.
   * The base schema is permissive today, but its field set does not describe
   * the curator keys; a future strict base schema could drop them before
   * `resolveConfig` sees them. This object schema validates the row as an
   * object while `resolveConfig` owns every field-level rule.
   */
  static Config = z.object({})

  /**
   * @param ctx - plugin context with every injected service.
   * @param config - raw Loader row configuration.
   */
  constructor(ctx, config = {}) {
    const resolved = resolveConfig(config)
    super(ctx, toBaseConfig(resolved))
    this.curator = resolved
    this.policyWarning = undefined
    this.settingsWarningKey = ''
    // Model capacity and the PTC evidence span are per target/session state.
    // The engine is mounted once per preset, so instance fields must not carry
    // state across sessions or concurrent compactions.
    this.modelInfo = new Map()
    this.summarizeSpans = new Map()
    // Always register the card; its own text provider returns '' while
    // `focus.enabled` is false, so the settings toggle works in both directions
    // without a restart.
    try {
      registerFocus(ctx, () => this.effective())
    } catch (error) {
      this.log(`focus card unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Preset configuration with the live settings row merged over it. */
  effective() {
    if (this.curator.inheritSettings === false) return this.curator
    const settings = readSettings(this.ctx)
    if (settings === undefined) return this.curator
    const warnings = []
    const merged = mergeSettings(this.curator, settings, warnings)
    this.reportSettingsWarnings(warnings)
    return merged
  }

  /**
   * Surface a sanitized settings combination once per distinct set, so a
   * value the engine had to clamp is visible in the log without repeating on
   * every pressure check or focus render.
   */
  reportSettingsWarnings(warnings) {
    const key = warnings.join('\n')
    if (key === this.settingsWarningKey) return
    this.settingsWarningKey = key
    for (const warning of warnings) this.log(`settings guardrail: ${warning}`)
  }

  /** Emit one diagnostic line without letting logging fail the turn. */
  log(message) {
    try {
      this.ctx.logger?.info?.(`[context-curator] ${message}`)
    } catch {
      // Logging is best-effort.
    }
  }

  /**
   * Report an unusable pressure configuration once per distinct message.
   *
   * The step listener would otherwise log the same misconfiguration on every
   * step of every turn, because a plain `Error` is not the base engine's
   * rate-limited `TargetPressureConfigError`.
   */
  warnPolicy(error) {
    const message = error instanceof Error ? error.message : String(error)
    if (this.policyWarning === message) return
    this.policyWarning = message
    this.log(`pressure policy unavailable: ${message}`)
  }

  /** Cache the adapter capacity for one exact routed target. */
  async modelInfoFor(target, signal) {
    const key = `${target.provider}\u0000${target.model}`
    if (this.modelInfo.has(key)) return this.modelInfo.get(key)
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    this.modelInfo.set(key, info)
    return info
  }

  /** Exact provider/model durably routed for the latest request. */
  routedTarget(session) {
    const config = session.requestHeader()?.config
    if (config === undefined || typeof config.provider !== 'string' || config.provider.length === 0
      || typeof config.model !== 'string' || config.model.length === 0) return null
    return { provider: config.provider, model: config.model }
  }

  /** Seq of the surface-node-0 system message, or null. */
  systemHeadSeq(session) {
    const head = session.surface.nodes[0]
    if (head === undefined) return null
    return session.eventAt(head)?.type === 'system/message' ? head : null
  }

  /** First surface index the range end must stay below, or null. */
  protectedIndex(session, config = this.curator) {
    const surface = session.surface.nodes
    let index = null
    if (config.protectLastUserMessage) {
      for (let cursor = surface.length - 1; cursor >= 0; cursor -= 1) {
        const event = session.eventAt(surface[cursor])
        if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
          index = cursor
          break
        }
      }
    }
    if (config.keepCurrentTurn) {
      const turn = currentTurnOf(session)
      const turnIndex = turn === null ? null : this.currentTurnStartIndex(session, surface, turn)
      if (turnIndex !== null) index = index === null ? turnIndex : Math.min(index, turnIndex)
    }
    return index
  }

  /** Index where the contiguous current-turn suffix of the surface starts. */
  currentTurnStartIndex(session, surface, turn) {
    let turnStart = null
    for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
      const event = session.eventAt(SessionSeq(seq))
      if (event?.type === 'turn/start' && event.data.turn === turn) {
        turnStart = Number(event.seq)
        break
      }
    }
    if (turnStart === null) return null
    for (let cursor = surface.length - 1; cursor >= 0; cursor -= 1) {
      const event = session.eventAt(surface[cursor])
      const belongs = event?.data?.turn === turn
        || (event?.type === 'user/message' && Number(surface[cursor]) > turnStart)
      if (!belongs) return cursor + 1
    }
    return 0
  }

  /**
   * Consider automatic compaction for one trigger.
   * Pressure uses the curator policy; overflow keeps the base recovery path.
   */
  async compactIfNeeded(agent, trigger, signal) {
    if (trigger !== 'pressure') return super.compactIfNeeded(agent, trigger, signal)
    return this.curatePressure(agent, signal)
  }

  /** One pressure decision: measure, clear, then checkpoint when still hot. */
  async curatePressure(agent, signal) {
    const session = agent.session
    const header = session.requestHeader()
    if (header === undefined) return null
    const target = this.routedTarget(session)
    if (target === null) return null
    const config = applyModelPolicy(this.effective(), target.provider, target.model)

    const modelKey = `${target.provider}\u0000${target.model}`
    const cachedInfo = this.modelInfo.has(modelKey) ? this.modelInfo.get(modelKey) : undefined
    let measurement = this.ctx.tokenMeter.measure(session, header)

    // A model-info call is only needed once per exact target. When it is not
    // cached, stop early if another transaction owns the session; otherwise
    // resolve the capacity and re-measure after the await.
    if (cachedInfo === undefined) {
      if (locked(session)) {
        this.log('skipped: another compaction transaction holds the lock')
        return null
      }
      const info = await this.modelInfoFor(target, signal)
      const after = this.routedTarget(session)
      if (after === null || after.provider !== target.provider || after.model !== target.model) return null
      measurement = this.ctx.tokenMeter.measure(session, header)
      if (locked(session)) {
        this.log('skipped: another compaction transaction holds the lock')
        return null
      }
      return this.curateWithPolicy(agent, config, info, header, measurement, signal)
    }

    return this.curateWithPolicy(agent, config, cachedInfo, header, measurement, signal)
  }

  /** Apply one pressure decision with an already resolved model capacity. */
  async curateWithPolicy(agent, config, info, header, measurement, signal) {
    const session = agent.session
    let policy
    try {
      policy = resolvePolicy(config, info, header)
    } catch (error) {
      this.warnPolicy(error)
      return null
    }
    this.policyWarning = undefined
    // The configured action point is already clamped below the hard trigger.
    // Comparing against it here avoids a full-log lock scan on ordinary steps.
    if (measurement.totalTokens < policy.clearAt) return null

    if (locked(session)) {
      this.log('skipped: another compaction transaction holds the lock')
      return null
    }

    const before = measurement.totalTokens
    if (config.clear.enabled && config.clear.maxReplacementsPerPass > 0) {
      let prunedResults = 0
      try {
        const pruned = this.ctx.get('toolResultPruner')?.pruneSession(session)
        prunedResults = Array.isArray(pruned?.pruned) ? pruned.pruned.length : 0
      } catch (error) {
        this.log(`tool-result pruner failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      const cleared = applyClear(this.ctx, session, config, {
        duplicateTools: READ_ONLY_TOOLS,
        pollTools: POLL_TOOLS,
      })
      // The pruner may have shortened results even when the clearing plan was
      // not worth applying, so remeasure whenever either pass wrote something.
      if (cleared.applied > 0 || prunedResults > 0) {
        measurement = this.ctx.tokenMeter.measure(session, header)
        this.log(
          `cleared ${cleared.applied} tool result(s), pruned ${prunedResults} long result(s) `
          + `(~${cleared.estimatedTokens} tokens); pressure ${before} -> ${measurement.totalTokens}`,
        )
      }
    }

    if (measurement.totalTokens < policy.hard) {
      if (before !== measurement.totalTokens) {
        this.log(`pressure ${measurement.totalTokens} below hard threshold ${policy.hard}; summary skipped`)
      }
      return null
    }

    let last = null
    for (let round = 0; round < config.maxRounds; round += 1) {
      const surface = session.surface.nodes
      let range
      try {
        range = selectRange({
          nodes: measurement.nodes,
          surface,
          systemHeadSeq: this.systemHeadSeq(session),
          isBalancedBefore: (seq) => {
            try {
              return toolPairingBalancedBefore(session, seq)
            } catch {
              return false
            }
          },
          retainTokens: policy.retain,
          retainToolResults: config.retainToolResults,
          isToolResult: (seq) => session.eventAt(seq)?.type === 'tool/result',
          minShadowTokens: policy.minShadowTokens,
          protectedIndex: this.protectedIndex(session, config),
        })
      } catch (error) {
        // The surface moved between measurement and selection; the next step
        // measures again instead of pricing a stale range.
        this.warnPolicy(error)
        return last
      }
      if (range === null) {
        this.log(`pressure ${measurement.totalTokens} but no useful compaction range`)
        return last
      }
      last = await this.compactRegion(surface[range.startIdx], surface[range.endIdx], agent, signal)
      measurement = this.ctx.tokenMeter.measure(session, header)
      this.log(
        `checkpoint shadowed ${last.shadowedSeqs.length} node(s) (~${last.shadowedTokenCount} tokens); `
        + `pressure ${before} -> ${measurement.totalTokens} (target ${policy.target})`,
      )
      // `targetTokens` is the desired post-checkpoint working set, but once
      // pressure is back under the trigger another checkpoint would only cost
      // another summary call and prefix-cache invalidation.
      if (measurement.totalTokens <= policy.target || measurement.totalTokens < policy.hard) return last
    }
    if (last !== null) {
      this.log(
        `pressure ${measurement.totalTokens} still above target ${policy.target} `
        + `after ${config.maxRounds} checkpoint(s); leaving the rest to the next step`,
      )
    }
    return last
  }

  /**
   * Track the exact shadowed seq range for the duration of one checkpoint so
   * the summarizer can add log-only PTC dispatch facts from the same span.
   * The base method owns the transaction; this wrapper only brackets it.
   */
  async compactRegion(start, end, agent, signal) {
    const session = agent?.session
    if (session === undefined) return super.compactRegion(start, end, agent, signal)
    const hadPrevious = this.summarizeSpans.has(session)
    const previous = this.summarizeSpans.get(session)
    this.summarizeSpans.set(session, { start: Number(start), end: Number(end) })
    try {
      return await super.compactRegion(start, end, agent, signal)
    } finally {
      if (hadPrevious) this.summarizeSpans.set(session, previous)
      else this.summarizeSpans.delete(session)
    }
  }

  /** PTC evidence for the checkpoint span, or an empty string. */
  ptcEvidenceFor(agent, config) {
    if (config.summary.includePtcEvidence === false) return ''
    const span = agent?.session === undefined ? undefined : this.summarizeSpans.get(agent.session)
    if (span === undefined || !agent?.session) return ''
    try {
      const facts = collectPtcFacts(agent.session, {
        startSeq: span.start,
        endSeq: span.end,
        maxFiles: 20,
      })
      return renderPtcEvidence(facts)
    } catch {
      return ''
    }
  }

  /**
   * Override the sole summarization hook: evidence-backed curator prompt,
   * deterministic augmentation, or the shipped summary.
   */
  async summarize(input, agent, signal) {
    const config = this.effective()
    const mode = config.summary.mode
    if (mode === 'basic') return neutralizeSummary(await super.summarize(input, agent, signal))
    const ptcEvidence = this.ptcEvidenceFor(agent, config)
    if (mode === 'augment') {
      const base = neutralizeSummary(await super.summarize(input, agent, signal))
      const evidence = buildEvidence(input.messages, {
        maxTokens: config.summary.evidenceMaxTokens,
        includeFileLedger: config.summary.includeFileLedger,
      })
      const merged = mergeEvidence(evidence, ptcEvidence, config.summary.evidenceMaxTokens)
      if (merged.length === 0) return base
      // Keep the base call's usage/maxTokens/rawOutput metadata: it is the
      // cost and replay record for the auxiliary request.
      return {
        ...base,
        summary: [{ type: 'text', text: merged }, ...base.summary],
      }
    }
    return neutralizeSummary(await summarizeCurator(this.ctx, config, { ...input, ptcEvidence }, agent, signal))
  }
}

export default CuratorEngine
