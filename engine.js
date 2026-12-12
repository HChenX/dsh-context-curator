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
import { POLL_TOOLS, READ_ONLY_TOOLS, applyModelPolicy, resolveConfig, toBaseConfig } from './config.js'
import { resolvePolicy, selectRange } from './policy.js'
import { applyClear, currentTurnOf, locked } from './clear-apply.js'
import { registerFocus } from './focus.js'
import { buildEvidence } from './evidence.js'
import { summarizeCurator } from './summarize.js'
import { mergeSettings, readSettings } from './settings.js'

/**
 * Curator compaction provider (`ctx.compaction`).
 */
export class CuratorEngine extends BasicCompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'systemPrompt']

  /**
   * @param ctx - plugin context with every injected service.
   * @param config - raw Loader row configuration.
   */
  constructor(ctx, config = {}) {
    const resolved = resolveConfig(config)
    super(ctx, toBaseConfig(resolved))
    this.curator = resolved
    this.policyWarning = undefined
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
    return settings === undefined ? this.curator : mergeSettings(this.curator, settings)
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
    if (locked(session)) {
      this.log('skipped: another compaction transaction holds the lock')
      return null
    }
    const header = session.requestHeader()
    if (header === undefined) return null
    const target = this.routedTarget(session)
    if (target === null) return null

    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const config = applyModelPolicy(this.effective(), target.provider, target.model)
    let policy
    try {
      policy = resolvePolicy(config, info, header)
    } catch (error) {
      this.warnPolicy(error)
      return null
    }
    this.policyWarning = undefined
    let measurement = this.ctx.tokenMeter.measure(session, header)
    if (measurement.totalTokens < policy.clearAt) return null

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
      if (measurement.totalTokens <= policy.target) return last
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
   * Override the sole summarization hook: evidence-backed curator prompt,
   * deterministic augmentation, or the shipped summary.
   */
  async summarize(input, agent, signal) {
    const config = this.effective()
    const mode = config.summary.mode
    if (mode === 'basic') return super.summarize(input, agent, signal)
    if (mode === 'augment') {
      const base = await super.summarize(input, agent, signal)
      const evidence = buildEvidence(input.messages, {
        maxTokens: config.summary.evidenceMaxTokens,
        includeFileLedger: config.summary.includeFileLedger,
      })
      if (evidence.length === 0) return base
      return {
        summary: [{ type: 'text', text: evidence }, ...base.summary],
        provider: base.provider,
        model: base.model,
      }
    }
    return summarizeCurator(this.ctx, config, input, agent, signal)
  }
}

export default CuratorEngine
