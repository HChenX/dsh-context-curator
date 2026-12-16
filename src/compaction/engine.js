/**
 * The curator's complete compaction provider.
 *
 * Unlike a strategy layered over another backend, this service owns the
 * automatic triggers, manual entry point, range decisions, summarization,
 * durable transaction, and failure result. It never imports or calls a
 * different compaction provider.
 */

import { CompactionEngine, ManualCompactionError, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { CONTEXT_WINDOW_EXCEEDED_CODE, IMAGE_OFFLOAD_REQUIRED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { Service } from '@deepseek-ai/cordis'
import { resolveConfig, applyModelPolicy } from '../runtime/config.js'
import { mergeSettings, Config } from '../runtime/settings.js'
import { resolvePolicy, selectRange } from './policy.js'
import { planClearInputs } from './clear-apply.js'
import { READ_ONLY_TOOLS, POLL_TOOLS } from '../runtime/config.js'
import { captureFocusSnapshot, registerFocus } from '../focus/focus.js'
import { writeFocusSnapshot } from '../focus/focus-store.js'
import { assertProfileOwnership } from '../runtime/provisioning.js'
import { neutralizeSummary, summarizeCurator } from './summarize.js'
import { refreshJournal, workingSet } from '../memory/journal.js'
import { registerRecallTool } from '../memory/recall-tool.js'
import { registerStatusTool } from '../runtime/status-tool.js'
import { acquireSessionLease } from '../runtime/lease.js'
import { reduceOversizedResults } from './recovery.js'
import { imageOffloadProjection, offloadOldestImages } from './image-recovery.js'
import {
  SessionSerializer,
  committedForCommand,
  compactRangeDurable,
  lockIsLive,
} from './coordinator.js'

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

function isOwnershipFailure(error) {
  return errorCode(error, 'CURATION_BUSY')
    || errorCode(error, 'CURATION_PERSISTENCE_UNCERTAIN')
    || errorCode(error, 'CURATION_PERSISTENCE_UNAVAILABLE')
}

function systemHeadSeq(session) {
  const head = session.surface.nodes[0]
  return head !== undefined && session.eventAt(head)?.type === 'system/message' ? head : null
}

function estimatePendingTokens(ctx, messages) {
  let total = 0
  for (const message of messages ?? []) {
    try {
      total += ctx.tokenMeter.estimateMessage(message)
    } catch {
      try {
        total += Math.ceil(JSON.stringify(message).length / 4)
      } catch {
        // An unmeasurable pending payload cannot be proven safe. Use an
        // explicit conservative sentinel rather than pretending it costs zero.
        total += 1_000_000
      }
    }
  }
  return total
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
    this.unsettledCommits = new WeakSet()
    this.sessionHealth = new Map()
    this.focusDisposer = () => {}
    this.recallDisposer = () => {}
    this.statusDisposer = () => {}
    this.imageProjectionDisposer = () => {}
    this.imageProjectionRegistered = false
    this.started = false
  }

  /** The Host settings service is authoritative when the bundle is installed. */
  effective() {
    const runtime = this.ctx.get?.('curatorRuntime')
    if (runtime !== undefined && runtime !== null && typeof runtime.currentConfig === 'function') {
      // Invalid live settings propagate as an explicit configuration error. A
      // quiet fallback to engine defaults would make the UI and behaviour lie.
      return runtime.currentConfig()
    }
    const raw = this.initialConfig ?? {}
    const nested = ['memory', 'focus', 'clear', 'summary', 'modelPolicies'].some(key => raw[key] !== undefined)
    if (!nested) return mergeSettings(this.defaults, raw)
    // A directly composed engine row may use the nested internal config form
    // (memory/focus objects) or the flat settings form. Resolve nested fields
    // first, then apply any flat overrides that accompany them.
    const structured = {}
    for (const key of [
      'triggerPercent', 'targetPercent', 'retainPercent', 'minShadowPercent',
      'summarizationProvider', 'summarizationModel', 'stateDir', 'modelPolicies',
      'clear', 'summary', 'memory', 'focus',
    ]) {
      if (raw[key] !== undefined) structured[key] = raw[key]
    }
    return mergeSettings(resolveConfig(structured), raw)
  }

  async [Service.init]() {
    if (this.started) return
    assertProfileOwnership()
    this.started = true
    const owner = typeof this.ctx.get === 'function'
      ? this.ctx.get('compaction')
      : this.ctx.compaction
    // Cordis may hand back a reactive wrapper around this same service, so
    // object identity is not a valid ownership test. The serializer is unique
    // for this engine instance; a different compaction implementation or a
    // second curator engine has a different (or absent) one.
    if (owner !== undefined && owner !== null && owner.serializer !== this.serializer) {
      const error = new Error('context-curator: another compaction owner is active in this context')
      error.code = 'CONTEXT_OWNER_CONFLICT'
      throw error
    }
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
    try {
      this.statusDisposer = registerStatusTool(
        this.ctx,
        session => this.sessionHealth.get(String(session.id ?? 'session')) ?? { phase: 'idle' },
      )
    } catch (error) {
      this.log('status-tool-unavailable', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    try {
      if (typeof this.ctx.sessions?.registerMessageProjection === 'function') {
        const dispose = this.ctx.sessions.registerMessageProjection(imageOffloadProjection)
        this.imageProjectionDisposer = typeof dispose === 'function' ? dispose : () => {}
        this.imageProjectionRegistered = true
      }
    } catch (error) {
      this.log('image-projection-unavailable', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    const { ctx } = this
    ctx.on('agent/pre-step', async ({ agent, messages, signal, modelSelection }, next) => {
      if (signal.aborted) return next()
      // Account for the messages already claimed by the agent loop before
      // calling downstream pre-step hooks. Those hooks may perform work that
      // must only happen after curation succeeds. Runtime context they append
      // later is outside this estimate and is covered by overflow recovery.
      const pendingTokens = estimatePendingTokens(ctx, messages)
      const switched = switchedHeader(agent.session.requestHeader(), modelSelection)
      if (switched !== undefined) {
        const backoff = this.failureBackoff.get(agent.session)
        if (backoff !== undefined && Date.now() < backoff.until) {
          // A destination that still fits is allowed to proceed without
          // paying for the same known-unsuccessful rewrite every turn. An
          // unsafe destination bypasses this shortcut and retries the repair.
          const safety = await this.withinAdmission(agent.session, switched, signal, pendingTokens).catch(() => null)
          if (safety?.safe === true) {
            this.publishHealth(agent.session, {
              phase: 'idle',
              provider: safety.target.provider,
              model: safety.target.model,
              totalTokens: safety.total,
              triggerAt: safety.policy.trigger,
              target: safety.policy.target,
              admission: safety.policy.admission,
            })
            this.log('pressure-deferred', {
              reason: 'switch-backoff-inside-safety-envelope',
              total: safety.total,
              trigger: safety.policy.trigger,
              admission: safety.policy.admission,
              provider: safety.target.provider,
              model: safety.target.model,
            })
            return next()
          }
        }
        try {
          await this.serializer.run(agent.session, () => this.pressure(agent, switched, signal, { pendingTokens }))
          this.failureBackoff.delete(agent.session)
        } catch (error) {
          signal.throwIfAborted()
          if (isOwnershipFailure(error)) throw error
          const safety = await this.withinAdmission(agent.session, switched, signal, pendingTokens).catch(() => null)
          if (safety?.safe === true) {
            this.noteFailure(agent.session, error)
            this.log('pressure-deferred', {
              reason: 'switch-attempt-failed-inside-safety-envelope',
              total: safety.total,
              trigger: safety.policy.trigger,
              admission: safety.policy.admission,
              error: error instanceof Error ? error.message : String(error),
              errorCode: error?.code,
              provider: safety.target.provider,
              model: safety.target.model,
            })
            return next()
          }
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
        await this.compactIfNeeded(agent, 'pressure', signal, { pendingTokens })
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
        if (isOwnershipFailure(error)) {
          this.log('overflow-recovery-blocked', {
            error: error instanceof Error ? error.message : String(error),
            errorCode: error?.code,
          })
          return next()
        }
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
    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      if (failure?.code !== IMAGE_OFFLOAD_REQUIRED_CODE || failure.offloadImages === undefined || signal.aborted) {
        return next()
      }
      if (!offloadOldestImages(agent.session, agent.session.surface.nodes, failure.offloadImages)) return next()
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

  publishHealth(session, patch) {
    try {
      const id = String(session.id ?? 'session')
      const previous = this.sessionHealth.get(id) ?? { owner: 'curator', phase: 'idle' }
      const next = {
        ...previous,
        ...patch,
        updatedAt: new Date().toISOString(),
      }
      this.sessionHealth.delete(id)
      this.sessionHealth.set(id, next)
      while (this.sessionHealth.size > 32) {
        this.sessionHealth.delete(this.sessionHealth.keys().next().value)
      }
      this.ctx.get?.('curatorRuntime')?.publish?.('sessions', Object.fromEntries(this.sessionHealth))
    } catch {
      // Diagnostics must never change a transaction.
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

  async withinAdmission(session, header, signal, pendingTokens = 0) {
    const target = routeOf(header)
    if (target === null) return null
    const info = await this.infoFor(target, signal)
    const policy = resolvePolicy(
      applyModelPolicy(this.effective(), target.provider, target.model),
      info,
      header,
    )
    const measurement = this.ctx.tokenMeter.measure(session, header)
    const total = measurement.totalTokens + Math.max(0, pendingTokens)
    return {
      safe: total <= policy.admission,
      total,
      policy,
      target,
    }
  }

  noteFailure(session, error) {
    const previous = this.failureBackoff.get(session)
    const failures = (previous?.failures ?? 0) + 1
    const retryAfterMs = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(5, failures - 1))
    this.failureBackoff.set(session, {
      failures,
      until: Date.now() + retryAfterMs,
      route: session.requestHeader()?.config?.model,
      message: error instanceof Error ? error.message : String(error),
    })
    return { failures, retryAfterMs }
  }

  async flushSession(session) {
    if (typeof this.ctx.sessions?.flush !== 'function') return
    const persisted = await this.ctx.sessions.flush(session)
    if (persisted === false) {
      const error = new Error('context-curator: the host did not confirm that the session was persisted')
      error.code = 'CURATION_PERSISTENCE_UNCERTAIN'
      throw error
    }
  }

  persistFocus(session, config) {
    if (config?.focus?.enabled !== true) return
    try {
      const snapshot = captureFocusSnapshot(session)
      if (snapshot !== null) writeFocusSnapshot(config, session, snapshot)
    } catch (error) {
      // The focus card remains derivable from the log. A cache write must not
      // turn a committed checkpoint into a reported transaction failure.
      this.log('focus-snapshot-failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  committedFlush(session) {
    return async () => {
      try {
        await this.flushSession(session)
        this.unsettledCommits.delete(session)
      } catch (error) {
        this.unsettledCommits.add(session)
        if (error !== null && typeof error === 'object' && error.code === undefined) {
          error.code = 'CURATION_PERSISTENCE_UNCERTAIN'
        }
        throw error
      }
    }
  }

  /**
   * Called under the session serializer. A previous commit whose durability
   * barrier failed is settled first. An orphaned marker is closed only after
   * this writer has established ownership.
   */
  async prepareSession(session) {
    if (this.unsettledCommits.has(session)) {
      await this.flushSession(session)
      this.unsettledCommits.delete(session)
    }
    if (lockIsLive(session)) {
      // A live bracket is evidence of another writer until the host grants
      // exclusive, fenced session ownership. Closing it from here could let
      // two summarizers replace the same surface, so recovery is fail-closed.
      const error = new Error('context-curator: another writer currently owns this session compaction lock')
      error.code = 'CURATION_BUSY'
      throw error
    }
  }

  async summarizeRegion(input, agent, signal, snapshot = undefined, allowMemoryFailure = false) {
    // A transaction snapshots settings once. Re-reading live settings midway
    // could switch memory off or change its store while the same checkpoint is
    // being summarized.
    const config = snapshot ?? this.effective()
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
      try {
        const journal = refreshJournal(this.ctx, config, agent)
        const fit = workingSet(this.ctx, journal, maxTokens)
        if (fit.mandatoryOverflow !== null) {
          // Keep this explicit in diagnostics, but never make one large durable
          // fact wedge every future checkpoint. workingSet includes a recall
          // pointer when the budget permits and otherwise reports the omission.
          this.log('memory-resident-pressure', {
            factId: fit.mandatoryOverflow,
            allowance: maxTokens,
            omitted: fit.omitted,
          })
        }
        if (fit.omitted > 0) {
          this.log('memory-omitted', {
            included: fit.included,
            omitted: fit.omitted,
            active: fit.active,
            omittedIds: fit.omittedIds,
          })
        }
        if (journal.retention?.lastExpired > 0) {
          this.log('memory-retention', {
            expiredNow: journal.retention.lastExpired,
            forgottenTotal: journal.retention.forgotten,
            maxArchived: journal.retention.maxArchived,
          })
        }
        enriched = { ...input, memoryBlock: fit.block }
      } catch (error) {
        // Beneath the hard admission envelope, a broken optional memory store
        // must not make emergency compaction impossible. Preserve the raw log,
        // proceed with an explicit warning in the checkpoint, and never claim
        // that memory was updated. In the proactive band, fail so the caller
        // can defer rather than hide standing instructions unnecessarily.
        if (!allowMemoryFailure) throw error
        this.log('memory-unavailable-during-recovery', {
          error: error instanceof Error ? error.message : String(error),
          errorCode: error?.code,
        })
        enriched = {
          ...input,
          memoryBlock: '<context-memory-unavailable>\n'
            + 'The durable memory store could not be read or updated during this emergency checkpoint. '
            + 'Do not assume omitted standing instructions are no longer in effect; recover memory state before relying on it.\n'
            + '</context-memory-unavailable>',
        }
      }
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
  async pressure(agent, header, signal, options = {}) {
    const { ignoreTrigger = false, recordBackoff = false, pendingTokens = 0 } = options
    const session = agent.session
    if (header === undefined) return null
    await this.prepareSession(session)
    const target = routeOf(header)
    if (target === null) return null
    const config = applyModelPolicy(this.effective(), target.provider, target.model)
    const info = await this.infoFor(target, signal)
    const policy = resolvePolicy(config, info, header)
    this.summaryBudgets.set(session, policy)
    const effective = () => {
      const raw = this.ctx.tokenMeter.measure(session, header)
      return pendingTokens > 0
        ? { ...raw, totalTokens: raw.totalTokens + pendingTokens }
        : raw
    }
    let measurement = effective()
    // Freeze urgency for this recovery. A later round becoming smaller does
    // not make an unavailable memory store safe to hide again in the same run.
    const memoryFailureAllowed = measurement.totalTokens > policy.admission
    if (!ignoreTrigger && measurement.totalTokens < policy.trigger) {
      this.publishHealth(session, {
        phase: 'idle',
        provider: target.provider,
        model: target.model,
        totalTokens: measurement.totalTokens,
        triggerAt: policy.trigger,
        target: policy.target,
        admission: policy.admission,
      })
      return null
    }
    if (lockIsLive(session)) {
      throw new ManualCompactionError('busy', 'context curation is already active for this session')
    }
    const backoff = this.failureBackoff.get(session)
    if (recordBackoff && backoff !== undefined && Date.now() < backoff.until) {
      const error = new Error(
        `context curation is waiting until ${new Date(backoff.until).toISOString()} after `
        + `${backoff.failures} failure(s): ${backoff.message}`,
      )
      error.code = 'CURATION_BACKOFF'
      throw error
    }

    let last = null
    this.publishHealth(session, {
      phase: 'compressing',
      trigger: ignoreTrigger ? 'recovery' : 'pressure',
      provider: target.provider,
      model: target.model,
      totalTokens: measurement.totalTokens,
      triggerAt: policy.trigger,
      target: policy.target,
      admission: policy.admission,
    })
    try {
      for (let round = 0; round < MAX_PRESSURE_ROUNDS; round += 1) {
        signal?.throwIfAborted()
        const before = measurement.totalTokens
        let range
        try {
          range = selectRange({
            nodes: measurement.nodes,
            surface: session.surface.nodes,
            systemHeadSeq: systemHeadSeq(session),
            isBalancedBefore: seq => toolPairingBalancedBefore(session, seq),
            // A critical repair may ignore the proactive trigger. It never
            // discards the normal recent-work protection or safety checks.
            retainTokens: policy.retain,
            isToolResult: seq => session.eventAt(seq)?.type === 'tool/result',
            minShadowTokens: policy.minShadowTokens,
            protectedIndex: protectedIndex(session),
            targetTokens: policy.target,
            summaryTokenEstimate: 0,
          })
        } catch (error) {
          this.log('pressure-failed', {
            error: error instanceof Error ? error.message : String(error),
            errorCode: error?.code,
            trigger: ignoreTrigger ? 'recovery' : 'pressure',
            provider: target.provider,
            model: target.model,
          })
          throw error
        }
        if (range === null) {
          if (last === null) {
            if (ignoreTrigger) {
              const reduction = reduceOversizedResults(this.ctx, session)
              if (reduction !== null) {
                await this.committedFlush(session)
                measurement = effective()
                this.log('emergency-reduction', {
                  transactionId: reduction.transactionId,
                  replaced: reduction.replaced,
                  savedTokens: reduction.savedTokens,
                  total: measurement.totalTokens,
                  admission: policy.admission,
                })
                if (measurement.totalTokens <= policy.admission) {
                  this.publishHealth(session, {
                    phase: 'idle',
                    totalTokens: measurement.totalTokens,
                    lastEmergencyReduction: reduction,
                  })
                  return { emergencyReduction: reduction }
                }
                continue
              }
            }
            if (measurement.totalTokens > policy.admission || ignoreTrigger) {
              const error = new Error('no safe balanced range can reduce the current context')
              error.code = 'NO_BALANCED_RANGE'
              throw error
            }
            // The request is still inside the hard safety envelope. Failing to
            // obtain the proactive target must not make a healthy request fail.
            this.log('pressure-deferred', {
              reason: 'no-balanced-range',
              total: measurement.totalTokens,
              trigger: policy.trigger,
              admission: policy.admission,
            })
            return null
          }
          break
        }
        const roundStartedAt = Date.now()
        last = await compactRangeDurable({
          ctx: this.ctx,
          session,
          agent,
          start: session.surface.nodes[range.startIdx],
          end: session.surface.nodes[range.endIdx],
          summarize: (input, owner, abort) => this.summarizeRegion(input, owner, abort, config, memoryFailureAllowed),
          signal,
          header,
          flush: this.committedFlush(session),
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
        this.persistFocus(session, config)
        measurement = effective()
        this.log('checkpoint', {
          trigger: ignoreTrigger ? 'recovery' : 'pressure',
          compactionId: last.compactionId,
          provider: target.provider,
          model: target.model,
          before,
          after: measurement.totalTokens,
          triggerAt: policy.trigger,
          target: policy.target,
          admission: policy.admission,
          durationMs: Date.now() - roundStartedAt,
          shadowed: last.shadowedSeqs.length,
          round,
          cleared: config.clear.enabled,
          targetMet: measurement.totalTokens <= policy.target,
        })
        this.publishHealth(session, {
          phase: 'idle',
          totalTokens: measurement.totalTokens,
          lastCheckpoint: {
            compactionId: last.compactionId,
            at: new Date().toISOString(),
            before,
            after: measurement.totalTokens,
            durationMs: Date.now() - roundStartedAt,
          },
          lastFailure: null,
        })
        if (measurement.totalTokens <= policy.target) break
        if (!ignoreTrigger && measurement.totalTokens < policy.trigger) break
        if (measurement.totalTokens >= before) {
          if (measurement.totalTokens > policy.admission) {
            const error = new Error('checkpoint did not reduce measured context pressure')
            error.code = 'NO_PROGRESS'
            throw error
          }
          this.log('pressure-deferred', {
            reason: 'no-progress-inside-safety-envelope',
            total: measurement.totalTokens,
            trigger: policy.trigger,
            admission: policy.admission,
          })
          break
        }
      }
      const final = effective()
      if (final.totalTokens > policy.admission) {
        const error = new Error(
          `context is still at ${final.totalTokens} tokens, above the admission limit ${policy.admission}; `
          + 'the remaining content could not be reduced safely',
        )
        error.code = 'CURATION_NOT_CONVERGED'
        throw error
      }
      if (recordBackoff) this.failureBackoff.delete(session)
      this.publishHealth(session, { phase: 'idle', totalTokens: final.totalTokens })
      return last
    } catch (error) {
      this.publishHealth(session, {
        phase: 'failed',
        lastFailure: {
          at: new Date().toISOString(),
          code: error?.code,
          message: error instanceof Error ? error.message : String(error),
        },
      })
      if (recordBackoff && signal?.aborted !== true) {
        const { failures, retryAfterMs } = this.noteFailure(session, error)
        this.log('pressure-failed', {
          failures,
          retryAfterMs,
          error: error instanceof Error ? error.message : String(error),
          errorCode: error?.code,
          provider: target.provider,
          model: target.model,
        })
      }
      throw error
    }
  }

  async compactIfNeeded(agent, trigger, signal, options = {}) {
    const session = agent?.session
    if (session === undefined) return null
    if (trigger !== 'pressure' && trigger !== 'context-overflow') {
      throw new Error(`context-curator: unsupported compaction trigger ${String(trigger)}`)
    }
    return this.serializer.run(session, async () => {
      if (trigger === 'context-overflow') {
        return this.pressure(agent, session.requestHeader(), signal, {
          ignoreTrigger: true,
          pendingTokens: options.pendingTokens ?? 0,
        })
      }
      try {
        return await this.pressure(agent, session.requestHeader(), signal, {
          recordBackoff: true,
          pendingTokens: options.pendingTokens ?? 0,
        })
      } catch (error) {
        if (signal?.aborted) throw error
        if (isOwnershipFailure(error)) throw error
        // A failed proactive rewrite is a degraded state, not proof that the
        // current request is unsafe. Admit it only after a fresh measurement
        // against the hard envelope; the failure and retry time remain visible.
        let safety = null
        try {
          safety = await this.withinAdmission(session, session.requestHeader(), signal, options.pendingTokens ?? 0)
        } catch {
          safety = null
        }
        if (safety?.safe === true) {
          this.log('pressure-deferred', {
            reason: 'attempt-failed-inside-safety-envelope',
            total: safety.total,
            trigger: safety.policy.trigger,
            admission: safety.policy.admission,
            error: error instanceof Error ? error.message : String(error),
            errorCode: error?.code,
            provider: safety.target.provider,
            model: safety.target.model,
          })
          return null
        }
        throw error
      }
    })
  }

  async overflow(agent, signal) {
    return this.serializer.run(agent.session, () => this.pressure(
      agent, agent.session.requestHeader(), signal, { ignoreTrigger: true },
    ))
  }

  async compactRegion(start, end, agent, signal) {
    return this.serializer.run(agent.session, async () => {
      await this.prepareSession(agent.session)
      const config = this.effective()
      const result = await compactRangeDurable({
        ctx: this.ctx,
        session: agent.session,
        agent,
        start,
        end,
        summarize: (input, owner, abort) => this.summarizeRegion(input, owner, abort, config),
        signal,
        header: agent.session.requestHeader(),
        flush: this.committedFlush(agent.session),
      })
      if (result !== null) this.persistFocus(agent.session, config)
      return result
    })
  }

  async compactNow(agent, signal, sourceCommandId) {
    signal.throwIfAborted()
    try {
      return await agent.runMaintenance(async agentSignal => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          return await this.serializer.run(agent.session, async () => {
            await this.prepareSession(agent.session)
            const committed = committedForCommand(agent.session, sourceCommandId)
            if (committed !== null) {
              this.log('manual-compaction-replayed', {
                compactionId: committed.compactionId,
                sourceCommandId,
              })
              return committed
            }
            const header = agent.session.requestHeader()
            const config = this.effective()
            const target = routeOf(header) ?? routeOf(agent.options)
            if (target === null) return null
            const info = await this.infoFor(target, operationSignal)
            const policy = resolvePolicy(applyModelPolicy(config, target.provider, target.model), info, header)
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
            const result = await compactRangeDurable({
              ctx: this.ctx,
              session: agent.session,
              agent,
              start: agent.session.surface.nodes[range.startIdx],
              end: agent.session.surface.nodes[range.endIdx],
              summarize: (input, owner, abort) => this.summarizeRegion(input, owner, abort, config),
              signal: operationSignal,
              header,
              owner: null,
              sourceCommandId,
              flush: this.committedFlush(agent.session),
            })
            if (result !== null) this.persistFocus(agent.session, config)
            return result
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
    this.statusDisposer?.()
    this.imageProjectionDisposer?.()
  }
}

export default CuratorEngine
