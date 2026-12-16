/**
 * The curator's complete compaction provider.
 *
 * Unlike a strategy layered over another backend, this service owns the
 * automatic triggers, manual entry point, range decisions, summarization,
 * durable transaction, and failure result. It never imports or calls a
 * different compaction provider.
 */

import { CompactionEngine, ManualCompactionError, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { Service } from '@deepseek-ai/cordis'
import { resolveConfig, applyModelPolicy } from './config.js'
import { mergeSettings, Config } from './settings.js'
import { resolvePolicy, selectRange } from './policy.js'
import { planClearInputs } from './clear-apply.js'
import { READ_ONLY_TOOLS, POLL_TOOLS } from './config.js'
import { registerFocus } from './focus.js'
import { neutralizeSummary, summarizeCurator } from './summarize.js'
import { refreshJournal, workingSet } from './journal.js'
import { registerRecallTool } from './recall-tool.js'
import { acquireSessionLease } from './lease.js'
import { SessionSerializer, compactRangeDurable, lockIsLive } from './coordinator.js'

const MAX_PRESSURE_ROUNDS = 6
const MAX_OVERFLOW_RETRIES = 3

function routeOf(target) {
  if (target === undefined || target === null) return null
  const config = target.config ?? target
  if (typeof config?.provider !== 'string' || config.provider.length === 0
    || typeof config?.model !== 'string' || config.model.length === 0) return null
  return { provider: config.provider, model: config.model }
}

function switchedHeader(previous, selection) {
  const before = routeOf(previous?.config)
  if (previous === undefined || before === null) return undefined
  if (before.provider === selection.provider && before.model === selection.model) return undefined
  const config = { ...previous.config, ...selection }
  if (selection.reasoningEffort === undefined) delete config.reasoningEffort
  if (previous.adapterDefaults?.maxTokens === true) delete config.maxTokens
  const header = { ...previous, config }
  delete header.adapterDefaults
  return header
}

function errorCode(error, code) {
  return error !== null && typeof error === 'object' && error.code === code
}

function systemHeadSeq(session) {
  const head = session.surface.nodes[0]
  return head !== undefined && session.eventAt(head)?.type === 'system/message' ? head : null
}

function protectedIndex(session) {
  const surface = session.surface.nodes
  for (let index = surface.length - 1; index >= 0; index -= 1) {
    const event = session.eventAt(surface[index])
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') return index
  }
  return null
}

export class CuratorEngine extends CompactionEngine {
  static Config = Config

  constructor(ctx, config = {}) {
    super(ctx)
    this.initialConfig = config
    this.defaults = resolveConfig({})
    this.serializer = new SessionSerializer(session => acquireSessionLease(this.effective(), session))
    this.modelInfo = new Map()
    this.failureBackoff = new WeakMap()
    this.overflowRetries = new WeakMap()
    this.overflowAgents = new WeakMap()
    this.summaryBudgets = new WeakMap()
    this.agentRoutes = new WeakMap()
    this.focusDisposer = () => {}
    this.recallDisposer = () => {}
    this.started = false
  }

  /** The Host settings service is authoritative when the bundle is installed. */
  effective() {
    try {
      const runtime = this.ctx.get?.('curatorRuntime')
      if (runtime !== undefined && runtime !== null && typeof runtime.currentConfig === 'function') {
        return runtime.currentConfig()
      }
    } catch {
      // A directly composed engine uses its row configuration.
    }
    return mergeSettings(this.defaults, this.initialConfig ?? {})
  }

  async [Service.init]() {
    if (this.started) return
    this.started = true
    try {
      this.focusDisposer = registerFocus(this.ctx, () => this.effective(), () => true)
    } catch {
      // Focus is an optional projection; compaction remains complete without it.
    }
    try {
      this.recallDisposer = registerRecallTool(this.ctx, () => this.effective())
    } catch (error) {
      this.log('recall-tool-unavailable', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    const { ctx } = this
    ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
      if (signal.aborted) return next()
      const switched = switchedHeader(agent.session.requestHeader(), modelSelection)
      if (switched !== undefined) {
        try {
          await this.serializer.run(agent.session, () => this.pressure(agent, switched, signal, true))
        } catch (error) {
          signal.throwIfAborted()
          throw new LlmError(
            `Cannot switch to ${modelSelection.provider}/${modelSelection.model}: context curation failed: `
              + `${error instanceof Error ? error.message : String(error)}. Retry or select a model with a larger context window.`,
            'MODEL_SWITCH_COMPACTION_FAILED',
            { cause: error },
          )
        }
      } else {
        // A failure here must stop the step instead of sending a request that
        // the curator knows it could not make fit. There is no fallback call.
        await this.compactIfNeeded(agent, 'pressure', signal)
      }
      return next()
    })
    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      if (failure?.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= MAX_OVERFLOW_RETRIES) return next()
      const generation = agent.session.surface.replaceGeneration
      try {
        await this.overflow(agent, signal)
      } catch (error) {
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        this.log('overflow-failed', {
          error: error instanceof Error ? error.message : String(error),
        })
        return next()
      }
      if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return next()
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'assistant/message') {
        const agent = this.overflowAgents.get(session)
        if (agent !== undefined) this.overflowRetries.delete(agent)
      }
    })
  }

  log(event, fields = {}) {
    try {
      this.ctx.logger?.info?.(
        `[context-curator] ${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}`,
      )
    } catch {
      // Diagnostics never alter a transaction.
    }
  }

  infoFor(target, signal) {
    const key = `${target.provider}\u0000${target.model}`
    if (this.modelInfo.has(key)) return this.modelInfo.get(key)
    return this.ctx.llm.resolveModelInfo(target.provider, target.model, signal).then(info => {
      this.modelInfo.set(key, info)
      return info
    })
  }

  async summarizeRegion(input, agent, signal) {
    const config = this.effective()
    let enriched = input
    if (config.memory.enabled) {
      let maxTokens = 1024
      try {
        const header = agent.session.requestHeader()
        const target = routeOf(header) ?? routeOf(agent.options)
        if (target !== null) {
          const info = await this.infoFor(target, signal)
          maxTokens = resolvePolicy(applyModelPolicy(config, target.provider, target.model), info, header).memoryTokens
        }
      } catch {
        // A conservative resident allowance still keeps the journal durable.
      }
      const journal = refreshJournal(this.ctx, config, agent)
      const fit = workingSet(this.ctx, journal, maxTokens)
      if (fit.omitted > 0) {
        this.log('memory-archived', { included: fit.included, omitted: fit.omitted, active: fit.active })
      }
      enriched = { ...input, memoryBlock: fit.block }
    }
    const result = neutralizeSummary(await summarizeCurator(
      this.ctx, config, enriched, agent, signal, this.summaryBudgets.get(agent.session),
    ))
    return result
  }

  /**
   * Run one or more checkpoints until the request is below the safe ceiling.
   * The model-backed trigger can bypass the normal pressure threshold, but it
   * still must produce a smaller, stable replacement.
   */
  async pressure(agent, header, signal, requireBelowThreshold, force = false) {
    const session = agent.session
    if (header === undefined) return null
    const target = routeOf(header)
    if (target === null) return null
    const config = applyModelPolicy(this.effective(), target.provider, target.model)
    const info = await this.infoFor(target, signal)
    const policy = resolvePolicy(config, info, header)
    this.summaryBudgets.set(session, policy)
    let measurement = this.ctx.tokenMeter.measure(session, header)
    if (!force && measurement.totalTokens < policy.hard) return null
    if (lockIsLive(session)) {
      throw new ManualCompactionError('busy', 'context curation is already active for this session')
    }

    let last = null
    for (let round = 0; round < MAX_PRESSURE_ROUNDS; round += 1) {
      if (force && round > 0) break
      const before = measurement.totalTokens
      let range
      try {
        range = selectRange({
          nodes: measurement.nodes,
          surface: session.surface.nodes,
          systemHeadSeq: systemHeadSeq(session),
          isBalancedBefore: seq => toolPairingBalancedBefore(session, seq),
          retainTokens: force ? 0 : policy.retain,
          isToolResult: seq => session.eventAt(seq)?.type === 'tool/result',
          minShadowTokens: force ? 1 : policy.minShadowTokens,
          protectedIndex: protectedIndex(session),
          targetTokens: force ? 0 : policy.target,
          summaryTokenEstimate: 0,
        })
      } catch (error) {
        this.log('pressure-failed', { error: error instanceof Error ? error.message : String(error) })
        throw error
      }
      if (range === null) {
        if (last === null) {
          const error = new Error('no safe balanced range can reduce the current context')
          error.code = 'NO_BALANCED_RANGE'
          throw error
        }
        break
      }
      last = await compactRangeDurable({
        ctx: this.ctx,
        session,
        agent,
        start: session.surface.nodes[range.startIdx],
        end: session.surface.nodes[range.endIdx],
        summarize: (input, owner, abort) => this.summarizeRegion(input, owner, abort),
        signal,
        header,
        extras: config.clear.enabled
          ? current => {
            const shadowed = new Set(session.surface.nodes.slice(range.startIdx, range.endIdx + 1))
            const plan = planClearInputs(this.ctx, current, policy, {
              duplicateTools: READ_ONLY_TOOLS,
              pollTools: POLL_TOOLS,
              excludeSeqs: shadowed,
            })
            return plan.inputs
          }
          : undefined,
      })
      measurement = this.ctx.tokenMeter.measure(session, header)
      this.log('checkpoint', {
        before,
        after: measurement.totalTokens,
        hard: policy.hard,
        target: policy.target,
        shadowed: last.shadowedSeqs.length,
        round,
        cleared: config.clear.enabled,
      })
      if (measurement.totalTokens <= policy.target) break
      if (measurement.totalTokens < policy.hard) break
      if (measurement.totalTokens >= before) {
        const error = new Error('checkpoint did not reduce measured context pressure')
        error.code = 'NO_PROGRESS'
        throw error
      }
    }
    const final = this.ctx.tokenMeter.measure(session, header)
    if (final.totalTokens >= policy.hard) {
      const error = new Error(
        `context is still at ${final.totalTokens} tokens, above the safe limit ${policy.hard}; `
        + 'the remaining content could not be reduced safely',
      )
      error.code = 'CURATION_NOT_CONVERGED'
      throw error
    }
    return last
  }

  async compactIfNeeded(agent, trigger, signal) {
    const session = agent?.session
    if (session === undefined) return null
    if (trigger !== 'pressure' && trigger !== 'context-overflow') {
      throw new Error(`context-curator: unsupported compaction trigger ${String(trigger)}`)
    }
    return this.serializer.run(session, async () => {
      if (trigger === 'context-overflow') return this.pressure(agent, session.requestHeader(), signal, false, true)
      const backoff = this.failureBackoff.get(session)
      if (backoff !== undefined && Date.now() < backoff.until) {
        const error = new Error(
          `context curation is waiting until ${new Date(backoff.until).toISOString()} after `
          + `${backoff.failures} failure(s): ${backoff.message}`,
        )
        error.code = 'CURATION_BACKOFF'
        throw error
      }
      try {
        const result = await this.pressure(agent, session.requestHeader(), signal, false)
        this.failureBackoff.delete(session)
        return result
      } catch (error) {
        const failures = (backoff?.failures ?? 0) + 1
        const delay = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(5, failures - 1))
        this.failureBackoff.set(session, {
          failures,
          until: Date.now() + delay,
          route: session.requestHeader()?.config?.model,
          message: error instanceof Error ? error.message : String(error),
        })
        this.log('pressure-failed', {
          failures,
          retryAfterMs: delay,
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    })
  }

  async overflow(agent, signal) {
    return this.serializer.run(agent.session, () => this.pressure(
      agent, agent.session.requestHeader(), signal, false, true,
    ))
  }

  async compactRegion(start, end, agent, signal) {
    return this.serializer.run(agent.session, () => compactRangeDurable({
      ctx: this.ctx,
      session: agent.session,
      agent,
      start,
      end,
      summarize: (input, owner, abort) => this.summarizeRegion(input, owner, abort),
      signal,
      header: agent.session.requestHeader(),
    }))
  }

  async compactNow(agent, signal, sourceCommandId) {
    signal.throwIfAborted()
    try {
      return await agent.runMaintenance(async agentSignal => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          return await this.serializer.run(agent.session, async () => {
            const header = agent.session.requestHeader()
            const target = routeOf(header) ?? routeOf(agent.options)
            if (target === null) return null
            const info = await this.infoFor(target, operationSignal)
            const policy = resolvePolicy(applyModelPolicy(this.effective(), target.provider, target.model), info, header)
            const measurement = this.ctx.tokenMeter.measure(agent.session, header)
            const range = selectRange({
              nodes: measurement.nodes,
              surface: agent.session.surface.nodes,
              systemHeadSeq: systemHeadSeq(agent.session),
              isBalancedBefore: seq => toolPairingBalancedBefore(agent.session, seq),
              retainTokens: 0,
              isToolResult: seq => agent.session.eventAt(seq)?.type === 'tool/result',
              minShadowTokens: 1,
              protectedIndex: protectedIndex(agent.session),
              targetTokens: 0,
              summaryTokenEstimate: 0,
            })
            if (range === null) return null
            return compactRangeDurable({
              ctx: this.ctx,
              session: agent.session,
              agent,
              start: agent.session.surface.nodes[range.startIdx],
              end: agent.session.surface.nodes[range.endIdx],
              summarize: (input, owner, abort) => this.summarizeRegion(input, owner, abort),
              signal: operationSignal,
              header,
              owner: null,
              sourceCommandId,
              flush: async () => {
                if (typeof this.ctx.sessions?.flush === 'function') await this.ctx.sessions.flush(agent.session)
              },
            })
          })
        } catch (error) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError('cancelled', 'manual compaction was cancelled', { cause: error })
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error) {
      if (signal.aborted || error instanceof ManualCompactionError) throw error
      throw new ManualCompactionError('busy', 'manual compaction requires an idle agent with no queued waking work', { cause: error })
    }
  }

  async cleanup() {
    this.focusDisposer?.()
    this.recallDisposer?.()
  }
}

export default CuratorEngine
