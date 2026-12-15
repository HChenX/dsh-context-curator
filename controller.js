/**
 * Composition-independent curator behavior.
 *
 * The controller is installed over an existing compaction backend. It owns
 * policy, evidence, memory and focus, but delegates every durable transaction
 * to the original backend methods. The Host runtime is the only composition
 * entry point.
 */

import { SessionSeq } from '@deepseek-ai/dsh-session'
import { toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { POLL_TOOLS, READ_ONLY_TOOLS, applyModelPolicy } from './config.js'
import { resolvePolicy, selectRange } from './policy.js'
import { applyClear, currentTurnOf, locked } from './clear-apply.js'
import { registerFocus } from './focus.js'
import { escapeCheckpointTags } from './evidence.js'
import { collectPtcFacts, renderPtcEvidence } from './ptc.js'
import { summarizeCurator } from './summarize.js'

/** Keep model-produced text from closing the durable checkpoint framing. */
export function neutralizeSummary(result) {
  if (result === null || result === undefined || !Array.isArray(result.summary)) return result
  return {
    ...result,
    summary: result.summary.map(block => (
      block?.type === 'text' ? { ...block, text: escapeCheckpointTags(block.text) } : block
    )),
  }
}

/** Extract the routed provider/model from the latest durable request header. */
function routedTarget(session) {
  const config = session.requestHeader()?.config
  if (config === undefined || typeof config.provider !== 'string' || config.provider.length === 0
    || typeof config.model !== 'string' || config.model.length === 0) return null
  return { provider: config.provider, model: config.model }
}

export class CuratorController {
  /**
   * @param engine - existing compaction service instance.
   * @param baseline - resolved curator configuration for this controller.
   * @param original - original compactIfNeeded/compactRegion/summarize functions.
   * @param options.ownerId - runtime instance identity.
   * @param options.focus - whether to register the focus contribution.
   */
  constructor(engine, baseline, original, options = {}) {
    this.engine = engine
    this.ctx = engine.ctx
    this.baseline = typeof baseline === 'function' ? baseline : () => baseline
    this.original = original
    this.ownerId = options.ownerId
    this.active = true
    this.agents = new WeakSet()
    this.modelInfo = new Map()
    this.summarizeSpans = new Map()
    this.summarySizes = new WeakMap()
    this.failureBackoff = new WeakMap()
    this.policyWarning = undefined
    this.focusDisposer = () => {}
    if (options.focus !== false) {
      this.focusDisposer = registerFocus(
        this.ctx,
        () => this.effective(),
        agent => this.isEligible(agent),
      )
    }
  }

  /** Add one Agent created after this controller became active. */
  admit(agent) {
    if (agent !== null && typeof agent === 'object') this.agents.add(agent)
  }

  /** Whether this controller currently owns the Agent's compaction path. */
  isEligible(agent) {
    if (!this.active || agent === null || typeof agent !== 'object') return false
    if (!this.agents.has(agent)) return false
    // The live setting lets an attached runtime fall back without unloading the
    // plugin.
    return this.effective().autoAttach !== false
  }

  /** Stop participating; wrappers remain stable and delegate to the original. */
  deactivate() {
    if (!this.active) return
    this.active = false
    try {
      this.focusDisposer?.()
    } catch {
      // Focus cleanup is best-effort.
    }
  }

  /** Preset configuration with the live settings row merged over it. */
  effective() {
    return this.baseline()
  }

  log(message) {
    try {
      this.ctx.logger?.info?.(`[context-curator] ${message}`)
    } catch {
      // Logging is best-effort.
    }
  }

  decision(event, fields = {}) {
    try {
      this.ctx.logger?.info?.(`[context-curator] ${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}`)
    } catch {
      // Diagnostics must never block a turn.
    }
  }

  warnPolicy(error) {
    const message = error instanceof Error ? error.message : String(error)
    if (this.policyWarning === message) return
    this.policyWarning = message
    this.log(`pressure policy unavailable: ${message}`)
  }

  async modelInfoFor(target, signal) {
    const key = `${target.provider}\u0000${target.model}`
    if (this.modelInfo.has(key)) return this.modelInfo.get(key)
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    this.modelInfo.set(key, info)
    return info
  }

  routedTarget(session) {
    return routedTarget(session)
  }

  systemHeadSeq(session) {
    const head = session.surface.nodes[0]
    if (head === undefined) return null
    return session.eventAt(head)?.type === 'system/message' ? head : null
  }

  protectedIndex(session, config = this.effective()) {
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

  async compactIfNeeded(agent, trigger, signal) {
    if (!this.isEligible(agent)) {
      return this.original.compactIfNeeded.call(this.engine, agent, trigger, signal)
    }
    if (trigger !== 'pressure') {
      return this.original.compactIfNeeded.call(this.engine, agent, trigger, signal)
    }
    const backoff = this.failureBackoff.get(agent.session)
    if (backoff !== undefined && Date.now() < backoff.until) return null
    try {
      const result = await this.curatePressure(agent, signal)
      if (result !== null) this.failureBackoff.delete(agent.session)
      return result
    } catch (error) {
      const failures = (backoff?.failures ?? 0) + 1
      const delayMs = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(5, failures - 1))
      this.failureBackoff.set(agent.session, { failures, until: Date.now() + delayMs })
      this.decision('pressure-failed', {
        trigger,
        failures,
        retryAfterMs: delayMs,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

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
    if (measurement.totalTokens < policy.clearAt) return null

    if (locked(session)) {
      this.log('skipped: another compaction transaction holds the lock')
      return null
    }

    const before = measurement.totalTokens
    if (config.clear.enabled && config.clear.maxReplacementsPerPass > 0) {
      const cleared = applyClear(this.ctx, session, config, {
        duplicateTools: READ_ONLY_TOOLS,
        pollTools: POLL_TOOLS,
      })
      if (cleared.applied > 0) {
        measurement = this.ctx.tokenMeter.measure(session, header)
        this.decision('clear', {
          breaksPrefix: true,
          provider: targetOf(agent)?.provider,
          model: targetOf(agent)?.model,
          before,
          after: measurement.totalTokens,
          applied: cleared.applied,
          estimatedTokens: cleared.estimatedTokens,
        })
        this.log(
          `cleared ${cleared.applied} tool result(s) (~${cleared.estimatedTokens} tokens); `
          + `pressure ${before} -> ${measurement.totalTokens}`,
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
      const roundStarted = Date.now()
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
          targetTokens: policy.target,
          summaryTokenEstimate: this.summarySizeFor(session),
        })
      } catch (error) {
        this.warnPolicy(error)
        return last
      }
      if (range === null) {
        this.log(`pressure ${measurement.totalTokens} but no useful compaction range`)
        return last
      }
      last = await this.engine.compactRegion(surface[range.startIdx], surface[range.endIdx], agent, signal)
      measurement = this.ctx.tokenMeter.measure(session, header)
      const summaryEvent = session.eventAt?.(last.summarySeq)
      this.decision('checkpoint', {
        breaksPrefix: true,
        provider: targetOf(agent)?.provider,
        model: targetOf(agent)?.model,
        round,
        before,
        after: measurement.totalTokens,
        target: policy.target,
        targetMet: measurement.totalTokens <= policy.target,
        predictedAfter: range.predictedAfterTokens,
        shadowedNodes: last.shadowedSeqs.length,
        shadowedTokens: last.shadowedTokenCount,
        summaryTokensEstimate: this.summarySizeFor(session),
        usage: summaryEvent?.data?.usage,
        durationMs: Date.now() - roundStarted,
      })
      this.log(
        `checkpoint shadowed ${last.shadowedSeqs.length} node(s) (~${last.shadowedTokenCount} tokens); `
        + `pressure ${before} -> ${measurement.totalTokens} `
        + `(target ${policy.target}, targetMet ${measurement.totalTokens <= policy.target})`,
      )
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

  async compactRegion(start, end, agent, signal) {
    if (!this.isEligible(agent)) {
      return this.original.compactRegion.call(this.engine, start, end, agent, signal)
    }
    const session = agent?.session
    if (session === undefined) {
      return this.original.compactRegion.call(this.engine, start, end, agent, signal)
    }
    const hadPrevious = this.summarizeSpans.has(session)
    const previous = this.summarizeSpans.get(session)
    this.summarizeSpans.set(session, { start: Number(start), end: Number(end) })
    try {
      return await this.original.compactRegion.call(this.engine, start, end, agent, signal)
    } finally {
      if (hadPrevious) this.summarizeSpans.set(session, previous)
      else this.summarizeSpans.delete(session)
    }
  }

  summarySizeFor(session) {
    return this.summarySizes.get(session)?.tokens ?? 0
  }

  noteSummarySize(session, result) {
    if (!session || !Array.isArray(result?.summary)) return
    try {
      const tokens = this.ctx.tokenMeter.estimateMessage({
        role: 'user',
        content: result.summary,
      }) + 80
      const previous = this.summarySizes.get(session)
      this.summarySizes.set(session, {
        tokens: previous === undefined ? tokens : Math.round((previous.tokens * 3 + tokens) / 4),
      })
    } catch {
      // Sizing is an optimization; the shrink guard remains authoritative.
    }
  }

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

  async summarize(input, agent, signal) {
    if (!this.isEligible(agent)) {
      return this.original.summarize.call(this.engine, input, agent, signal)
    }
    const config = this.effective()
    const ptcEvidence = this.ptcEvidenceFor(agent, config)
    const result = neutralizeSummary(await summarizeCurator(
      this.ctx, config, { ...input, ptcEvidence }, agent, signal,
    ))
    this.noteSummarySize(agent?.session, result)
    return result
  }
}

/** Current routed route for diagnostic fields; missing header yields undefined. */
function targetOf(agent) {
  try {
    return routedTarget(agent.session) ?? undefined
  } catch {
    return undefined
  }
}
