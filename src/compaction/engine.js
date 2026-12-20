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
import { Service } from '@deepseek-ai/cordis'
import { resolveConfig, applyModelPolicy } from '../runtime/config.js'
import { mergeSettings, Config } from '../runtime/settings.js'
import { resolveAdmission, resolvePolicy, selectRange } from './policy.js'
import { planClearInputs } from './clear-apply.js'
import { READ_ONLY_TOOLS, POLL_TOOLS } from '../runtime/config.js'
import { captureFocusSnapshot, registerFocus } from '../focus/focus.js'
import { writeFocusSnapshot } from '../focus/focus-store.js'
import { summarizeCurator } from './summarize.js'
import { clearStagingNotes } from './staging.js'
import { readJournalTombstone, refreshJournal, workingSet } from '../memory/journal.js'
import { memoryDeletedError } from '../memory/store.js'
import { registerRecallTool } from '../memory/recall-tool.js'
import { registerStatusTool } from '../runtime/status-tool.js'
import { acquireSessionLease } from '../runtime/lease.js'
import { reduceOversizedResults } from './recovery.js'
import { imageOffloadProjection, offloadOldestImages } from './image-recovery.js'
import {
  SessionSerializer,
  committedForCommand,
  compactRangeDurable,
  confirmFlush,
  inspectEntryState,
  inspectLogTransaction,
  lockIsLive,
  recoverSavedTransaction,
} from './coordinator.js'
import { listTransactions, updateTransaction } from './transaction-store.js'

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

/**
 * A recorded failure backoff belongs to one destination route. Legacy records
 * carry the bare model string; current records carry { provider, model }. An
 * absent route cannot be compared and is treated as still applying.
 */
function routeMatchesRecorded(recorded, target) {
  if (recorded === undefined || recorded === null) return true
  if (target === null || target === undefined) return true
  if (typeof recorded === 'string') return recorded === target.model
  return recorded.provider === target.provider && recorded.model === target.model
}

/** The single diagnostic for a model switch whose required curation failed. */
function switchCompactionFailure(modelSelection, error) {
  return new LlmError(
    `Cannot switch to ${modelSelection.provider}/${modelSelection.model}: context curation failed: `
      + `${error instanceof Error ? error.message : String(error)}. Retry or select a model with a larger context window.`,
    'MODEL_SWITCH_COMPACTION_FAILED',
    { cause: error },
  )
}

function errorCode(error, code) {
  return error !== null && typeof error === 'object' && error.code === code
}

function isPersistenceFailure(error) {
  const code = error !== null && typeof error === 'object' ? error.code : undefined
  return typeof code === 'string' && code.startsWith('CURATION_PERSISTENCE_')
}

/**
 * Normalize any host flush rejection into the curator's persistence class.
 * A host error may already carry its own code (`ENOSPC`, `EIO`, a session
 * publication code, ...); that code and the original error are retained as
 * `hostCode`/`cause` evidence while the top-level code states what the
 * failure means for the curator: durability was not confirmed.
 */
function hostPersistenceFailure(error, context = 'host flush') {
  if (isPersistenceFailure(error)) return error
  const hostCode = error !== null && typeof error === 'object'
    && typeof error.code === 'string' && error.code.length > 0
    ? error.code
    : undefined
  const detail = error instanceof Error ? error.message : String(error)
  const failure = new Error(
    `context-curator: ${context} failed${hostCode === undefined ? '' : ` (${hostCode})`}: ${detail}`,
    { cause: error },
  )
  failure.code = 'CURATION_PERSISTENCE_UNCERTAIN'
  if (hostCode !== undefined) failure.hostCode = hostCode
  return failure
}

function isRecoveryFailure(error) {
  const code = error !== null && typeof error === 'object' ? error.code : undefined
  return code === 'CURATION_RECOVERY_REQUIRED'
    || (typeof code === 'string' && (
      code.startsWith('STATE_')
      || code.startsWith('CURATION_STATE_')
      || code.startsWith('CURATION_TERMINAL_')
    ))
}

function isFatalCompactionFailure(error) {
  return errorCode(error, 'CURATION_BUSY')
    || isPersistenceFailure(error)
    || isRecoveryFailure(error)
}

function isMemoryDeletedFailure(error) {
  return errorCode(error, 'MEMORY_DELETED')
}

/**
 * A cancelled turn is not a compaction failure. The signal is the primary
 * evidence; the coded/abort shapes cover hosts that surface cancellation as a
 * plain rejection after the signal object was replaced.
 *
 * A fatal durability/recovery code is never a cancellation, even when the
 * signal was aborted concurrently: publishing `idle` with no failure would
 * erase the only evidence that the log or the sidecar needs reconciliation.
 */
function isCancellation(error, signal) {
  if (error !== null && typeof error === 'object') {
    if (isPersistenceFailure(error) || isRecoveryFailure(error) || errorCode(error, 'CURATION_BUSY')) {
      return false
    }
  }
  if (signal?.aborted === true) return true
  if (error === null || typeof error !== 'object') return false
  if (error.name === 'AbortError') return true
  return error.code === 'ABORT_ERR' || error.code === 'CURATION_CANCELLED'
}

/** Unwrap top-level schemastery refs from a directly composed engine row. */
function unwrapConfigRefs(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw
  let unwrapped = false
  const plain = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
      plain[key] = value.get()
      unwrapped = true
    } else {
      plain[key] = value
    }
  }
  return unwrapped ? plain : raw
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
  // Declared explicitly so Cordis resolves the host services before this
  // provider activates. Without this, direct `ctx.*` reads throw inside hooks.
  static inject = ['llm', 'tokenMeter', 'sessions', 'tools']

  constructor(ctx, config = {}) {
    super(ctx)
    this.initialConfig = config
    this.defaults = resolveConfig({})
    // The serializer holds the session lease for the whole compaction task,
    // but acquires it directly and therefore bypasses withMemoryLease's
    // async-local context. Keep the live handle addressable so the memory
    // refresh inside summarizeRegion reuses the very same lock instead of
    // self-deadlocking on a second acquisition. The entry is removed by the
    // release that closes this task (success or failure), so the map only ever
    // tracks compactions whose lease is currently held.
    this.memoryLeases = new WeakMap()
    this.serializer = new SessionSerializer(async session => {
      const config = this.effective()
      if (readJournalTombstone(config, session) !== null) {
        throw memoryDeletedError('context-curator: that session was forgotten; compaction is permanently disabled for it')
      }
      const lease = await acquireSessionLease(config, session)
      return this.trackMemoryLease(session, lease)
    }, {
      onReleaseError: (session, error, lease) => this.reportLeaseReleaseFailure(session, error, lease),
    })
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
    const raw = unwrapConfigRefs(this.initialConfig ?? {})
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return mergeSettings(this.defaults, raw)
    const nestedKeys = ['clear', 'summary', 'memory', 'focus']
    if (!nestedKeys.some(key => Object.hasOwn(raw, key))) return mergeSettings(this.defaults, raw)
    // A directly composed engine row may mix the nested internal config form
    // with flat live fields. Resolve only the nested objects here; every other
    // key is validated and applied by the flat settings merger (including
    // unknown-key rejection), with flat overrides winning on conflicts.
    const nested = {}
    for (const key of nestedKeys) {
      if (raw[key] !== undefined) nested[key] = raw[key]
    }
    const flat = {}
    for (const [key, value] of Object.entries(raw)) {
      if (!nestedKeys.includes(key)) flat[key] = value
    }
    return mergeSettings(resolveConfig(nested), flat)
  }

  async [Service.init]() {
    if (this.started) return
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
        session => {
          const state = this.sessionHealth.get(String(session.id ?? 'session')) ?? { phase: 'idle' }
          const takeover = this.ctx.get?.('curatorRuntime')?.snapshot?.().modes
          return {
            ...state,
            memory: state.memory ?? { state: 'unknown' },
            focus: state.focus ?? { state: 'unknown' },
            persistenceUnknown: state.persistenceUnknown === true,
            takeover: takeover === undefined ? null : {
              phase: takeover.phase,
              complete: takeover.complete,
              reason: takeover.reason,
              rootMode: takeover.rootMode,
              boundModes: takeover.boundModes,
              legacyNativeRevisions: takeover.legacyNativeRevisions,
              failClosed: takeover.failClosed,
              nativeResidual: takeover.nativeResidual,
              failClosedReport: takeover.failClosedReport ?? null,
              retry: takeover.retry,
              capabilities: takeover.capabilities,
            },
          }
        },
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
      if (!this.ownsAgent(agent)) return next()
      if (signal.aborted) return next()
      if (readJournalTombstone(this.effective(), agent.session) !== null) {
        throw memoryDeletedError('context-curator: that session was forgotten; compaction is permanently disabled for it')
      }
      // Account for the messages already claimed by the agent loop before
      // calling downstream pre-step hooks. Those hooks may perform work that
      // must only happen after curation succeeds. Runtime context they append
      // later is outside this estimate and is covered by overflow recovery.
      const pendingTokens = estimatePendingTokens(ctx, messages)
      const switched = switchedHeader(agent.session.requestHeader(), modelSelection)
      if (switched !== undefined) {
        const backoff = this.failureBackoff.get(agent.session)
        // A backoff belongs to the destination route it was recorded for. A
        // different destination is a different repair and must not inherit it.
        const backoffApplies = backoff !== undefined && Date.now() < backoff.until
          && routeMatchesRecorded(backoff.route, routeOf(switched))
        if (backoffApplies) {
          // A destination that still fits is allowed to proceed without paying
          // for the same known-unsuccessful rewrite every turn.
          const probe = await this.admissionProbe(agent.session, switched, signal, pendingTokens)
          const safety = probe.safety
          if (probe.status === 'safe') {
            this.publishHealth(agent.session, {
              phase: 'idle',
              provider: safety.target.provider,
              model: safety.target.model,
              totalTokens: safety.total,
              triggerAt: safety.policy?.trigger ?? null,
              target: safety.policy?.target ?? null,
              admission: safety.admission,
            })
            this.log('pressure-deferred', {
              reason: 'switch-backoff-inside-safety-envelope',
              total: safety.total,
              trigger: safety.policy?.trigger ?? null,
              admission: safety.admission,
              provider: safety.target.provider,
              model: safety.target.model,
            })
            return next()
          }
          if (backoff.outsideAdmission === true && probe.status === 'unsafe') {
            // The same repair already failed while the destination was outside
            // this admission envelope. Repeating it would run the entire
            // summarization again for a result already known not to fit, so
            // fail fast inside the backoff window instead.
            const retryAt = new Date(backoff.until).toISOString()
            const waiting = new Error(
              `context curation failed ${backoff.failures} time(s) and the destination is still outside its `
              + `admission envelope (${safety.total} measured tokens vs ${safety.admission} admitted); `
              + `the next repair attempt is allowed after ${retryAt}`,
            )
            waiting.code = 'CURATION_BACKOFF'
            waiting.retryAt = retryAt
            this.log('pressure-deferred', {
              reason: 'switch-backoff-outside-safety-envelope',
              total: safety.total,
              trigger: safety.policy?.trigger ?? null,
              admission: safety.admission,
              retryAt,
              failures: backoff.failures,
              provider: modelSelection.provider,
              model: modelSelection.model,
            })
            signal.throwIfAborted()
            throw switchCompactionFailure(modelSelection, waiting)
          }
          // An unknown measurement is not evidence the destination is unsafe,
          // and a destination that measured inside the envelope has earned one
          // real repair attempt: fall through instead of failing fast.
        }
        try {
          await this.serializer.run(agent.session, () => this.pressure(agent, switched, signal, { pendingTokens }))
          this.failureBackoff.delete(agent.session)
        } catch (error) {
          signal.throwIfAborted()
          if (isFatalCompactionFailure(error) || isMemoryDeletedFailure(error)) throw error
          const probe = await this.admissionProbe(agent.session, switched, signal, pendingTokens)
          const safety = probe.safety
          if (probe.status === 'safe') {
            this.noteFailure(agent.session, error, { header: switched })
            this.log('pressure-deferred', {
              reason: 'switch-attempt-failed-inside-safety-envelope',
              total: safety.total,
              trigger: safety.policy?.trigger ?? null,
              admission: safety.admission,
              error: error instanceof Error ? error.message : String(error),
              errorCode: error?.code,
              provider: safety.target.provider,
              model: safety.target.model,
            })
            return next()
          }
          // Only a measurement that actually proved the destination unsafe may
          // arm the outside-admission fail-fast; an unmeasurable destination is
          // recorded as unknown, which never claims it does not fit.
          if (probe.status === 'unsafe') {
            // The destination is still unsafe, so this failure must arm the
            // backoff before it is reported. Otherwise every later turn would
            // repeat the identical full summarization unconditionally.
            this.noteFailure(agent.session, error, { header: switched, outsideAdmission: true })
          } else {
            this.noteFailure(agent.session, error, { header: switched, admissionUnknown: true })
            this.log('switch-admission-unknown', {
              reason: 'admission-measurement-failed',
              error: error instanceof Error ? error.message : String(error),
              errorCode: error?.code,
              measurementError: probe.error instanceof Error ? probe.error.message : null,
              provider: modelSelection.provider,
              model: modelSelection.model,
            })
          }
          throw switchCompactionFailure(modelSelection, error)
        }
      } else {
        // A failure here must stop the step instead of sending a request that
        // the curator knows it could not make fit. There is no fallback call.
        await this.compactIfNeeded(agent, 'pressure', signal, { pendingTokens })
      }
      return next()
    })
    // A turn that finished above the proactive trigger is compacted while its
    // turn is still open (after the last step/end, before turn/end). The user
    // is reading the finished answer while this runs, so the next message does
    // not have to wait for the summary at its first pre-step. This is optional
    // housekeeping: a failure here must never turn a completed turn into an
    // error; the normal pre-step path remains the authority on admission.
    ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
      if (!this.ownsAgent(agent)) return
      if (signal?.aborted) return
      try {
        await this.compactIfNeeded(agent, 'pressure', signal, {
          pendingTokens: 0,
          origin: 'turn-end',
        })
      } catch (error) {
        this.log('turn-end-compaction-deferred', {
          error: error instanceof Error ? error.message : String(error),
          errorCode: error?.code,
          aborted: signal?.aborted === true,
        })
      }
    })
    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      if (!this.ownsAgent(agent)) return next()
      if (failure?.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= MAX_OVERFLOW_RETRIES) return next()
      const generation = agent.session.surface.replaceGeneration
      try {
        await this.overflow(agent, signal)
      } catch (error) {
        if (isMemoryDeletedFailure(error)) throw error
        if (isFatalCompactionFailure(error)) {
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
      if (!this.ownsAgent(agent)) return next()
      if (failure?.code !== IMAGE_OFFLOAD_REQUIRED_CODE || failure.offloadImages === undefined || signal.aborted) {
        return next()
      }
      if (!offloadOldestImages(agent.session, agent.session.surface.nodes, failure.offloadImages)) return next()
      return { kind: 'retry' }
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (!this.ownsAgent(agent)) return
      if (status === 'idle') this.overflowRetries.delete(agent)
    })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'assistant/message') {
        const agent = this.overflowAgents.get(session)
        if (agent !== undefined && this.ownsAgent(agent)) this.overflowRetries.delete(agent)
      }
    })
  }

  /**
   * A root engine must not act on an Agent whose composition already owns
   * compaction in an isolated preset realm. The preset-scoped Curator engine
   * (or a retained native revision) is the owner there. When the registry
   * cannot prove ownership, fail closed instead of running a second backend.
   */
  ownsAgent(agent) {
    if (agent === undefined || agent === null) return false
    const registry = this.ctx.get?.('agentPresets')
    if (registry === undefined || registry === null
      || typeof registry.composedPreset !== 'function'
      || typeof registry.serviceFor !== 'function') return true
    let preset
    try {
      preset = registry.composedPreset(agent.ctx)
    } catch {
      return false
    }
    if (preset === undefined) return true
    try {
      const owner = registry.serviceFor(agent, 'compaction')
      return owner !== undefined && owner !== null && owner.serializer === this.serializer
    } catch {
      return false
    }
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
      // A patch value of `undefined` retires a field (for example a stale
      // retryAt/degradedReason after a successful recovery) instead of only
      // overwriting it with a value that still serializes as present.
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete next[key]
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

  reportTransactionWarnings(session, warnings) {
    if (!Array.isArray(warnings) || warnings.length === 0) return
    this.log('transaction-store-warning', { warnings })
    this.publishHealth(session, { transactionStoreWarnings: warnings })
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
    const hard = resolveAdmission(info, header)
    let policy = null
    let configError
    try {
      policy = resolvePolicy(applyModelPolicy(this.effective(), target.provider, target.model), info, header)
    } catch (error) {
      configError = error
    }
    const measurement = this.ctx.tokenMeter.measure(session, header)
    const total = measurement.totalTokens + Math.max(0, pendingTokens)
    return {
      safe: total <= hard.admission,
      total,
      policy,
      admission: hard.admission,
      configError,
      target,
    }
  }

  /**
   * Measure the destination against its hard admission envelope without
   * conflating "could not be measured" with "does not fit". An unknown probe
   * (a throwing meter or missing model info) is not evidence that the
   * destination is unsafe, so fail-fast decisions require `status === 'unsafe'`
   * while bookkeeping keeps the unknown outcome addressable.
   */
  async admissionProbe(session, header, signal, pendingTokens = 0) {
    try {
      const safety = await this.withinAdmission(session, header, signal, pendingTokens)
      if (safety === null || safety === undefined || typeof safety !== 'object') {
        return { status: 'unknown', safety: null, error: null }
      }
      return { status: safety.safe === true ? 'safe' : 'unsafe', safety, error: null }
    } catch (error) {
      return { status: 'unknown', safety: null, error }
    }
  }

  noteFailure(session, error, options = {}) {
    const previous = this.failureBackoff.get(session)
    const failures = (previous?.failures ?? 0) + 1
    const retryAfterMs = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(5, failures - 1))
    // Record the route the failing attempt actually used, so a later retry on a
    // different destination can tell the two repairs apart.
    const route = routeOf(options.header) ?? routeOf(session.requestHeader?.())
    this.failureBackoff.set(session, {
      failures,
      until: Date.now() + retryAfterMs,
      ...(route === null ? {} : { route }),
      message: error instanceof Error ? error.message : String(error),
      // A repair that already failed while its destination was outside the
      // admission envelope cannot become a different repair by being repeated.
      // Mark it so the model-switch path can fail fast inside the window
      // instead of paying for the identical full summarization every turn.
      ...(options.outsideAdmission === true ? { outsideAdmission: true } : {}),
      // A failure whose destination was never measured must not masquerade as
      // "known not to fit"; it is recorded as unknown instead.
      ...(options.admissionUnknown === true ? { admissionUnknown: true } : {}),
    })
    return { failures, retryAfterMs }
  }

  /**
   * Remember the lease the serializer holds for one Session identity so the
   * memory refresh inside the same compaction reuses that exact lock instead
   * of self-deadlocking on a second acquisition.
   *
   * The table is keyed by the Session object, never by its id string: two
   * distinct Session instances may share an id, and a string key would let the
   * second compaction overwrite (and hand out) the first one's live handle.
   */
  trackMemoryLease(session, lease) {
    const table = this.memoryLeases ?? (this.memoryLeases = new WeakMap())
    table.set(session, lease)
    if (typeof lease.release !== 'function') {
      // A handle without a release method cannot be wrapped; leaving it
      // untouched lets the serializer report the broken contract instead of
      // failing the acquisition with a TypeError.
      return lease
    }
    // Forward every release option (notably the retry's shortened gate wait):
    // dropping them would silently make a retried release pay the full default
    // gate timeout while the same session's serializer queue is blocked.
    const release = lease.release.bind(lease)
    lease.release = async (...args) => {
      if (table.get(session) === lease) table.delete(session)
      return release(...args)
    }
    return lease
  }

  /**
   * Report a lease release that still failed after its bounded retries. This is
   * cleanup evidence: the compaction it guarded already succeeded or failed on
   * its own terms, so the failure is published beside the outcome instead of
   * replacing it.
   */
  reportLeaseReleaseFailure(session, error, lease = undefined) {
    const message = error instanceof Error ? error.message : String(error)
    // A lease handle without a release method is a host contract gap: report it
    // as its own evidence instead of pretending cleanup succeeded.
    const unsupported = error?.code === 'CURATION_LEASE_RELEASE_UNSUPPORTED'
    this.log(unsupported ? 'lease-release-unsupported' : 'lease-release-failed', {
      ...(typeof error?.code === 'string' ? { code: error.code } : {}),
      ...(typeof error?.reason === 'string' ? { reason: error.reason } : {}),
      ...(typeof lease?.directory === 'string' ? { directory: lease.directory } : {}),
      message,
    })
    if (session === undefined || session === null) return
    const evidence = {
      at: new Date().toISOString(),
      ...(typeof error?.code === 'string' ? { code: error.code } : {}),
      ...(typeof error?.reason === 'string' ? { reason: error.reason } : {}),
      message,
    }
    this.publishHealth(session, {
      [unsupported ? 'leaseReleaseUnsupported' : 'leaseReleaseError']: evidence,
    })
  }

  async flushSession(session) {
    if (typeof this.ctx.sessions?.flush !== 'function') {
      const error = new Error('context-curator: the host did not provide a session flush confirmation')
      error.code = 'CURATION_PERSISTENCE_UNCERTAIN'
      throw error
    }
    try {
      await confirmFlush(() => this.ctx.sessions.flush(session))
    } catch (error) {
      // confirmFlush preserves a host error that already carries a code. Wrap
      // every non-persistence code here so direct flush callers and the
      // committedFlush barrier agree that durability is unconfirmed.
      throw hostPersistenceFailure(error, 'host flush')
    }
  }

  persistFocus(session, config) {
    if (config?.focus?.enabled !== true) {
      this.publishHealth(session, { focus: { state: 'disabled' } })
      return
    }
    if (readJournalTombstone(config, session) !== null) {
      this.publishHealth(session, { focus: { state: 'forgotten' } })
      return
    }
    try {
      const snapshot = captureFocusSnapshot(session)
      if (snapshot !== null) {
        writeFocusSnapshot(config, session, snapshot)
        this.publishHealth(session, { focus: { state: 'cached', cursor: snapshot.cursor } })
      } else {
        this.publishHealth(session, { focus: { state: 'empty' } })
      }
    } catch (error) {
      // The focus card remains derivable from the log. A cache write must not
      // turn a committed checkpoint into a reported transaction failure.
      this.log('focus-snapshot-failed', {
        error: error instanceof Error ? error.message : String(error),
      })
      this.publishHealth(session, {
        focus: { state: 'unavailable', errorCode: error?.code ?? 'FOCUS_CACHE_WRITE_FAILED' },
        degradedReason: 'focus-cache-unavailable',
      })
    }
  }

  committedFlush(session) {
    return async () => {
      try {
        await this.flushSession(session)
        this.unsettledCommits.delete(session)
        const current = this.sessionHealth?.get?.(String(session.id ?? 'session'))
        this.publishHealth(session, {
          persistenceUnknown: false,
          lastHostFlushAt: new Date().toISOString(),
          ...(current?.degradedReason === 'host-persistence-unconfirmed'
            ? { degradedReason: undefined }
            : {}),
        })
      } catch (error) {
        this.unsettledCommits.add(session)
        const failure = hostPersistenceFailure(error, 'host flush')
        const hostCode = failure.hostCode
          ?? (typeof failure.cause?.code === 'string' && failure.cause.code.length > 0
            ? failure.cause.code
            : undefined)
        this.publishHealth(session, {
          persistenceUnknown: true,
          degradedReason: 'host-persistence-unconfirmed',
          lastFailure: {
            at: new Date().toISOString(),
            code: failure.code,
            message: failure.message,
            ...(hostCode === undefined ? {} : { hostCode }),
          },
        })
        throw failure
      }
    }
  }

  /** Treat an unclassified session-prepare failure as requiring recovery, not deferral. */
  async prepareForCompaction(session) {
    try {
      await this.prepareSession(session)
    } catch (error) {
      if (error !== null && typeof error === 'object') {
        if (typeof error.code === 'string' && error.code.length > 0) throw error
      }
      const failure = new Error(
        `context-curator: session recovery failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
      failure.code = 'CURATION_RECOVERY_REQUIRED'
      throw failure
    }
  }

  /**
   * Called under the session serializer. A previous commit whose durability
   * barrier failed is settled first. An orphaned marker is closed only after
   * this writer has established ownership.
   */
  async prepareSession(session, config = this.effective()) {
    const sessionId = String(session.id ?? 'session')
    if (readJournalTombstone(config, { id: sessionId }) !== null) {
      // A tombstone is durable deletion intent. Never auto-commit a pending
      // summary for a forgotten session; close an open marker without a
      // successful replacement so later work cannot resurrect old state.
      const entry = inspectEntryState(session)
      if (entry.unmatchedStart !== undefined
        && (entry.latestSeed === undefined || entry.latestSeed < entry.unmatchedStart.seq)) {
        const start = entry.unmatchedStart
        session.append('compaction/end', {
          compactionId: start.data?.compactionId,
          ...(start.data?.sourceCommandId === undefined
            ? {}
            : { sourceCommandId: start.data.sourceCommandId }),
          turn: start.data?.turn ?? null,
          error: 'curator will not recover a checkpoint for a forgotten session',
        })
        await this.flushSession(session)
      }
      // A tombstone is terminal for compaction. Returning here used to let
      // pressure continue and recreate focus/staging/omission state.
      throw memoryDeletedError('context-curator: that session was forgotten; compaction is permanently disabled for it')
    }
    if (this.unsettledCommits.has(session)) {
      await this.flushSession(session)
      this.unsettledCommits.delete(session)
      const current = this.sessionHealth?.get?.(sessionId)
      this.publishHealth(session, {
        persistenceUnknown: false,
        ...(current?.degradedReason === 'host-persistence-unconfirmed'
          ? { degradedReason: undefined }
          : {}),
      })
    }
    const records = listTransactions(config, sessionId)
    if (records.warnings.length > 0) {
      this.reportTransactionWarnings(session, records.warnings)
    }
    const recoveryFailure = (message) => {
      const error = new Error(`context-curator: ${message}`)
      error.code = 'CURATION_RECOVERY_REQUIRED'
      return error
    }
    const assertNoCommittedLogEvents = (txn, log) => {
      if (log.duplicate) {
        throw recoveryFailure(
          `transaction ${txn.txnId} has duplicate compaction markers and needs operator review`,
        )
      }
      // A downgraded automatic checkpoint deliberately leaves its validated but
      // never-replaced summary in the append-only log; the sidecar records that
      // decision (`residualSummary`). Any other summary, or any replacement,
      // still contradicts a non-committed sidecar and fails closed.
      if (log.summary !== undefined) {
        const residual = txn.residualSummary
        const residualAccepted = residual !== null && typeof residual === 'object'
          && residual.kind === 'uncommitted'
          && Number.isSafeInteger(residual.summarySeq)
          && Number(log.summary.seq) === residual.summarySeq
          && log.replacement === undefined
          && log.end?.data?.error !== undefined
        if (!residualAccepted) {
          throw recoveryFailure(
            `transaction ${txn.txnId} has log summary/replacement events contradicting its ${txn.state} sidecar`,
          )
        }
      }
      if (log.replacement !== undefined) {
        throw recoveryFailure(
          `transaction ${txn.txnId} has log summary/replacement events contradicting its ${txn.state} sidecar`,
        )
      }
      if (log.end !== undefined && log.end.data?.error === undefined) {
        throw recoveryFailure(
          `transaction ${txn.txnId} has a successful end marker without a recoverable summary`,
        )
      }
    }
    for (const txn of records) {
      if (txn.state === 'committed') continue
      if (txn.state === 'failed') {
        const log = inspectLogTransaction(session, txn.txnId)
        // A crash can leave the sidecar failed while the whole commit batch
        // landed: the log authority then proves the checkpoint was published
        // and its surface replaced, so the record is reconciled forward
        // instead of costing the session its compaction capability forever.
        // Anything less than a complete lifecycle keeps the fail-closed path
        // below (a failed record is never re-downgraded or reopened).
        if (log.committed) {
          const recovered = await recoverSavedTransaction({
            ctx: this.ctx,
            session,
            txn,
            flush: this.committedFlush(session),
            config,
            header: session.requestHeader(),
          })
          this.reportTransactionWarnings(session, recovered.transactionStoreWarnings)
          continue
        }
        assertNoCommittedLogEvents(txn, log)
        if (log.start === undefined) continue
        if (log.end === undefined) {
          // A terminal failed sidecar with an open start is the old ordering
          // bug. Close and flush the log before treating the session as idle.
          session.append('compaction/end', {
            compactionId: txn.txnId,
            ...(txn.sourceCommandId === undefined ? {} : { sourceCommandId: txn.sourceCommandId }),
            turn: txn.turn ?? null,
            error: 'curator recovered a terminal failed transaction with an unclosed start',
          })
          await this.flushSession(session)
          updateTransaction(config, sessionId, txn.txnId, {
            closeFlushedAt: new Date().toISOString(),
            recoveryClosedAt: new Date().toISOString(),
          })
        } else if (typeof txn.closeFlushedAt !== 'string') {
          await this.flushSession(session)
          updateTransaction(config, sessionId, txn.txnId, {
            closeFlushedAt: new Date().toISOString(),
            recoveryClosedAt: new Date().toISOString(),
          })
        }
        continue
      }
      const log = inspectLogTransaction(session, txn.txnId)
      if (txn.state === 'intent') {
        // A crash that lost the sidecar writes can leave an intent transaction
        // beside markers that already landed. The shared recovery path decides
        // from the append-only log: a residual summary without its replacement
        // is validated and downgraded to a retryable failure, while a complete
        // start/summary/replacement/end lifecycle is reconciled forward to
        // committed. Without this the contradicting marker would fail every
        // later turn and the session would never compact again.
        if (log.summary !== undefined) {
          const recovered = await recoverSavedTransaction({
            ctx: this.ctx,
            session,
            txn,
            flush: this.committedFlush(session),
            config,
            header: session.requestHeader(),
          })
          this.reportTransactionWarnings(session, recovered.transactionStoreWarnings)
          continue
        }
        assertNoCommittedLogEvents(txn, log)
        // The model is invoked only after the state leaves 'intent', so this
        // transaction can be closed safely without re-summarizing.
        if (log.start !== undefined && log.end === undefined) {
          session.append('compaction/end', {
            compactionId: txn.txnId,
            ...(txn.sourceCommandId === undefined ? {} : { sourceCommandId: txn.sourceCommandId }),
            turn: txn.turn ?? null,
            error: 'curator recovered an intent closed before summarization',
          })
        }
        if (log.start !== undefined) {
          await this.flushSession(session)
        }
        updateTransaction(config, sessionId, txn.txnId, {
          state: 'failed',
          error: 'recovered before summarization',
          recoveredAt: new Date().toISOString(),
          failedAt: new Date().toISOString(),
          ...(log.start === undefined ? {} : { closeFlushedAt: new Date().toISOString() }),
        })
        continue
      }
      if (txn.state === 'summary_ready' || txn.state === 'committing') {
        // Commit the already-produced summary without another model call.
        // A complete start/summary/replacement/end log reconciles from the log
        // itself; recoverSavedTransaction requires the private summary result
        // only when a summary or replacement still has to be appended.
        const recovered = await recoverSavedTransaction({
          ctx: this.ctx,
          session,
          txn,
          flush: this.committedFlush(session),
          config,
          header: session.requestHeader(),
        })
        this.reportTransactionWarnings(session, recovered.transactionStoreWarnings)
        continue
      }
      if (txn.state === 'summary_started') {
        // The append batch landed events while the sidecar still said
        // `summary_started` (a crash that lost the `summary_ready` write). The
        // shared recovery path decides from the append-only log: a residual
        // summary without its replacement is closed for retry, a complete
        // lifecycle is reconciled forward to committed. The plain path below
        // cannot decide either case, because the summary would contradict the
        // sidecar forever.
        if (log.summary !== undefined) {
          const recovered = await recoverSavedTransaction({
            ctx: this.ctx,
            session,
            txn,
            flush: this.committedFlush(session),
            config,
            header: session.requestHeader(),
          })
          this.reportTransactionWarnings(session, recovered.transactionStoreWarnings)
          continue
        }
        // No validated result was persisted. This is a retryable failure, not
        // an uncertain commit; close and flush the opening marker first.
        assertNoCommittedLogEvents(txn, log)
        if (log.start !== undefined && log.end === undefined) {
          session.append('compaction/end', {
            compactionId: txn.txnId,
            ...(txn.sourceCommandId === undefined ? {} : { sourceCommandId: txn.sourceCommandId }),
            turn: txn.turn ?? null,
            error: 'curator recovered a summarization that did not persist a validated result',
          })
        }
        if (log.start !== undefined) await this.flushSession(session)
        updateTransaction(config, sessionId, txn.txnId, {
          state: 'failed',
          reason: txn.reason ?? 'summarization-started-without-persisted-result',
          error: 'recovered without a persisted summary result; a retry is allowed',
          failedAt: new Date().toISOString(),
          recoveryClosedAt: new Date().toISOString(),
          ...(log.start === undefined ? {} : { closeFlushedAt: new Date().toISOString() }),
        })
        continue
      }
      if (txn.state === 'uncertain') {
        const error = new Error(
          `context-curator: transaction ${txn.txnId} has a validated summary result that was not persisted. `
          + 'Inspect the transaction sidecar and resolve it explicitly before retrying.',
        )
        error.code = 'CURATION_RECOVERY_REQUIRED'
        throw error
      }
      throw recoveryFailure(
        `transaction ${txn.txnId} has unknown state ${JSON.stringify(txn.state)}`,
      )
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

  async summarizeRegion(input, agent, signal, snapshot = undefined, allowMemoryFailure = false,
    headerOverride = undefined, policy = undefined) {
    // A transaction snapshots settings once. Re-reading live settings midway
    // could switch memory off or change its store while the same checkpoint is
    // being summarized.
    const config = snapshot ?? this.effective()
    if (readJournalTombstone(config, agent.session) !== null) {
      throw memoryDeletedError('context-curator: that session was forgotten; summarization cannot create private state')
    }
    let enriched = input
    if (!config.memory.enabled) {
      this.publishHealth(agent.session, { memory: { state: 'disabled' } })
    } else {
      let maxTokens = Number.isFinite(policy?.memoryTokens) ? policy.memoryTokens : 1024
      if (!Number.isFinite(policy?.memoryTokens)) {
        try {
          const header = headerOverride ?? agent.session.requestHeader()
          const target = routeOf(header) ?? routeOf(agent.options)
          if (target !== null) {
            const info = await this.infoFor(target, signal)
            maxTokens = resolvePolicy(applyModelPolicy(config, target.provider, target.model), info, header).memoryTokens
          }
        } catch {
          // A conservative resident allowance still keeps the journal durable.
        }
      }
      try {
        // Instances built with Object.create(prototype) (tests and recovery
        // helpers) never run the constructor, so the lease table is created
        // lazily rather than assumed.
        const memoryLeases = this.memoryLeases ?? (this.memoryLeases = new WeakMap())
        const journal = await refreshJournal(this.ctx, config, agent, undefined, {
          lease: memoryLeases.get(agent.session),
        })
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
        this.publishHealth(agent.session, {
          memory: {
            state: 'available',
            updated: true,
            active: fit.active,
            included: fit.included,
            omitted: fit.omitted,
            tokens: fit.tokens,
            budget: maxTokens,
          },
        })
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
        this.publishHealth(agent.session, {
          memory: { state: 'unavailable', errorCode: error?.code ?? 'MEMORY_STORE_UNAVAILABLE' },
          degradedReason: 'memory-store-unavailable-during-recovery',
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
    return summarizeCurator(
      this.ctx, config, enriched, agent, signal, policy, headerOverride,
    )
  }

  /**
   * Run one or more checkpoints until the request is below the safe ceiling.
   * The model-backed trigger can bypass the normal pressure threshold, but it
   * still must produce a smaller, stable replacement.
   */
  async pressure(agent, header, signal, options = {}) {
    const { ignoreTrigger = false, recordBackoff = false, pendingTokens = 0, origin = undefined } = options
    const session = agent.session
    if (header === undefined) return null
    await this.prepareForCompaction(session)
    const target = routeOf(header)
    if (target === null) return null
    const config = applyModelPolicy(this.effective(), target.provider, target.model)
    const info = await this.infoFor(target, signal)
    // An unsatisfiable budget for this route throws here on purpose: a request
    // still inside the hard admission envelope is admitted (see the deferral in
    // compactIfNeeded), while one past it fails with this diagnostic instead of
    // silently never compacting.
    const policy = resolvePolicy(config, info, header)
    const effective = () => {
      const raw = this.ctx.tokenMeter.measure(session, header)
      const measurement = pendingTokens > 0
        ? { ...raw, totalTokens: raw.totalTokens + pendingTokens }
        : raw
      const surfaceTokens = (raw.nodes ?? []).reduce((sum, node) => sum + node.tokens, 0)
      return {
        ...measurement,
        overheadTokens: Math.max(0, raw.totalTokens - surfaceTokens) + Math.max(0, pendingTokens),
      }
    }
    let measurement = effective()
    // Freeze urgency for this recovery. A later round becoming smaller does
    // not make an unavailable memory store safe to hide again in the same run.
    const memoryFailureAllowed = ignoreTrigger || measurement.totalTokens > policy.admission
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
      if (routeMatchesRecorded(backoff.route, target)) {
        const error = new Error(
          `context curation is waiting until ${new Date(backoff.until).toISOString()} after `
          + `${backoff.failures} failure(s): ${backoff.message}`,
        )
        error.code = 'CURATION_BACKOFF'
        throw error
      }
      // The recorded failure belongs to a route the user already left (for
      // example a small-window model they switched away from). It stays visible
      // for diagnostics, but it must not block a repair for this destination.
      this.log('pressure-backoff-skipped', {
        reason: 'route-changed-since-failure',
        recordedRoute: backoff.route,
        provider: target.provider,
        model: target.model,
        failures: backoff.failures,
        retryAt: new Date(backoff.until).toISOString(),
      })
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
        const protectedSeq = protectedIndex(session) === null
          ? undefined
          : session.surface.nodes[protectedIndex(session)]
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
            summaryTokenEstimate: policy.checkpointReserveTokens,
            overheadTokens: measurement.overheadTokens,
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
          // A context above the hard admission envelope must not be sent as
          // is. When no balanced span remains, try emergency reduction on
          // every round, whether the pressure is proactive or a
          // provider-confirmed overflow, and also after a checkpoint already
          // committed in this run.
          const overAdmission = measurement.totalTokens > policy.admission
          if (overAdmission || ignoreTrigger) {
            const reduction = reduceOversizedResults(this.ctx, session, measurement.nodes)
            if (reduction !== null) {
              try {
                // committedFlush(session) returns the durability barrier
                // closure; it must be invoked and its failure must propagate.
                await this.committedFlush(session)()
              } catch (error) {
                this.log('emergency-reduction-failed', {
                  transactionId: reduction.transactionId,
                  replaced: reduction.replaced,
                  total: measurement.totalTokens,
                  admission: policy.admission,
                  error: error instanceof Error ? error.message : String(error),
                  errorCode: error?.code,
                })
                throw error
              }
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
                  lastFailure: null,
                  retryAt: undefined,
                  degradedReason: undefined,
                })
                return { emergencyReduction: reduction }
              }
              continue
            }
          }
          if (measurement.totalTokens > policy.admission || (ignoreTrigger && last === null)) {
            const error = new Error('no safe balanced range can reduce the current context')
            error.code = 'NO_BALANCED_RANGE'
            throw error
          }
          if (last === null) {
            // The request is still inside the hard safety envelope. Failing to
            // obtain the proactive target must not make a healthy request fail.
            this.publishHealth(session, {
              phase: 'idle',
              totalTokens: measurement.totalTokens,
              triggerAt: policy.trigger,
              target: policy.target,
              admission: policy.admission,
              degradedReason: 'no-balanced-range',
            })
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
          summarize: (input, owner, abort) => this.summarizeRegion(
            input, owner, abort, config, memoryFailureAllowed, header, policy,
          ),
          signal,
          header,
          flush: this.committedFlush(session),
          flushStart: () => this.flushSession(session),
          transactionConfig: config,
          // An interior checkpoint replaces an older middle span after the
          // latest real user message, so that message stays live outside the
          // checkpoint. Give the summarizer its text as read-only context;
          // the anchor is never part of the shadowed seqs or provenance.
          ...(range.kind === 'interior' && protectedSeq !== undefined
            ? { anchorSeqs: [protectedSeq] }
            : {}),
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
        this.reportTransactionWarnings(session, last?.transactionStoreWarnings)
        this.persistFocus(session, config)
        if (last?.summaryMeta?.stageKey !== undefined) {
          clearStagingNotes(config, session.id, last.summaryMeta.stageKey)
        }
        measurement = effective()
        this.log('checkpoint', {
          trigger: ignoreTrigger ? 'recovery' : 'pressure',
          origin: origin ?? (ignoreTrigger ? 'recovery' : 'pressure'),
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
            committedAt: new Date().toISOString(),
            persistence: 'confirmed',
            before,
            after: measurement.totalTokens,
            durationMs: Date.now() - roundStartedAt,
          },
          lastFailure: null,
          // A committed checkpoint is a successful recovery: stale backoff and
          // degradation left by earlier failures must not stay published
          // beside an idle/no-failure health entry.
          retryAt: undefined,
          degradedReason: undefined,
          // A release failure from an earlier run was diagnosed then; a new
          // committed checkpoint retires it instead of showing it forever.
          leaseReleaseError: undefined,
        })
        if (measurement.totalTokens <= policy.target) break
        if (measurement.totalTokens < policy.trigger) break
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
      let final = effective()
      if (final.totalTokens > policy.admission) {
        // The last round may have reduced content without reaching admission,
        // or ended after MAX_PRESSURE_ROUNDS. Only then spend the last resort
        // on oversized tool results; the raw events stay in the log.
        const reduction = reduceOversizedResults(this.ctx, session, final.nodes)
        if (reduction !== null) {
          try {
            await this.committedFlush(session)()
          } catch (error) {
            this.log('emergency-reduction-failed', {
              transactionId: reduction.transactionId,
              replaced: reduction.replaced,
              total: final.totalTokens,
              admission: policy.admission,
              error: error instanceof Error ? error.message : String(error),
              errorCode: error?.code,
            })
            throw error
          }
          final = effective()
          this.log('emergency-reduction', {
            transactionId: reduction.transactionId,
            replaced: reduction.replaced,
            savedTokens: reduction.savedTokens,
            total: final.totalTokens,
            admission: policy.admission,
          })
          if (final.totalTokens <= policy.admission) {
            this.publishHealth(session, {
              phase: 'idle',
              totalTokens: final.totalTokens,
              lastEmergencyReduction: reduction,
              lastFailure: null,
              retryAt: undefined,
              degradedReason: undefined,
            })
            return last ?? { emergencyReduction: reduction }
          }
        }
      }
      if (final.totalTokens > policy.admission) {
        const error = new Error(
          `context is still at ${final.totalTokens} tokens, above the admission limit ${policy.admission}; `
          + 'the remaining content could not be reduced safely',
        )
        error.code = 'CURATION_NOT_CONVERGED'
        throw error
      }
      if (recordBackoff) this.failureBackoff.delete(session)
      this.publishHealth(session, {
        phase: 'idle',
        totalTokens: final.totalTokens,
        lastFailure: null,
        retryAt: undefined,
        degradedReason: undefined,
      })
      return last
    } catch (error) {
      // A cancelled turn is not a compaction failure. Publishing `failed` here
      // would leave a durable failure badge and a misleading retry time even
      // though nothing was attempted to completion, so the next trigger may
      // simply run again.
      if (isCancellation(error, signal)) {
        this.publishHealth(session, { phase: 'idle', lastFailure: null })
        throw error
      }
      this.publishHealth(session, {
        phase: 'failed',
        lastFailure: {
          at: new Date().toISOString(),
          code: error?.code,
          message: error instanceof Error ? error.message : String(error),
          ...(typeof error?.hostCode === 'string' && error.hostCode.length > 0
            ? { hostCode: error.hostCode }
            : {}),
        },
      })
      if (recordBackoff && signal?.aborted !== true && !isMemoryDeletedFailure(error)) {
        const { failures, retryAfterMs } = this.noteFailure(session, error, { header })
        this.publishHealth(session, {
          retryAt: new Date(Date.now() + retryAfterMs).toISOString(),
        })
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
    if (readJournalTombstone(this.effective(), session) !== null) {
      throw memoryDeletedError('context-curator: that session was forgotten; compaction is permanently disabled for it')
    }
    try {
      return await this.serializer.run(session, async () => {
        if (trigger === 'context-overflow') {
          return this.pressure(agent, session.requestHeader(), signal, {
            ignoreTrigger: true,
            pendingTokens: options.pendingTokens ?? 0,
            ...(options.origin === undefined ? {} : { origin: options.origin }),
          })
        }
        return this.pressure(agent, session.requestHeader(), signal, {
          recordBackoff: true,
          pendingTokens: options.pendingTokens ?? 0,
          ...(options.origin === undefined ? {} : { origin: options.origin }),
        })
      })
    } catch (error) {
      // The serializer acquires the local lease before invoking the task, so a
      // COMPACTION_BUSY lease conflict also lands here. Automatic pre-step
      // curation must classify that exactly like any other transient rewrite
      // failure: defer only when the request is proven to fit admission.
      if (signal?.aborted) throw error
      if (isMemoryDeletedFailure(error)) throw error
      if (trigger !== 'pressure') throw error
      if (isFatalCompactionFailure(error)) throw error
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
          trigger: safety.policy?.trigger ?? null,
          admission: safety.admission,
          error: error instanceof Error ? error.message : String(error),
          errorCode: error?.code,
          provider: safety.target.provider,
          model: safety.target.model,
        })
        return null
      }
      throw error
    }
  }

  async overflow(agent, signal) {
    return this.serializer.run(agent.session, () => this.pressure(
      agent, agent.session.requestHeader(), signal, { ignoreTrigger: true },
    ))
  }

  async compactRegion(start, end, agent, signal) {
    return this.serializer.run(agent.session, async () => {
      await this.prepareForCompaction(agent.session)
      const config = this.effective()
      const header = agent.session.requestHeader()
      const target = routeOf(header) ?? routeOf(agent.options)
      let policy
      if (target !== null) {
        const info = await this.infoFor(target, signal)
        policy = resolvePolicy(applyModelPolicy(config, target.provider, target.model), info, header)
      }
      const result = await compactRangeDurable({
        ctx: this.ctx,
        session: agent.session,
        agent,
        start,
        end,
        summarize: (input, owner, abort) => this.summarizeRegion(
          input, owner, abort, config, false, header, policy,
        ),
        signal,
        header,
        flush: this.committedFlush(agent.session),
        flushStart: () => this.flushSession(agent.session),
        transactionConfig: config,
      })
      this.reportTransactionWarnings(agent.session, result?.transactionStoreWarnings)
      if (result !== null) {
        this.persistFocus(agent.session, config)
        if (result.summaryMeta?.stageKey !== undefined) {
          clearStagingNotes(config, agent.session.id, result.summaryMeta.stageKey)
        }
      }
      return result
    })
  }

  async compactNow(agent, signal, sourceCommandId) {
    signal.throwIfAborted()
    let maintenance
    try {
      maintenance = agent.runMaintenance(async agentSignal => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          return await this.serializer.run(agent.session, async () => {
            await this.prepareForCompaction(agent.session)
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
              summarize: (input, owner, abort) => this.summarizeRegion(
                input, owner, abort, config, false, header, policy,
              ),
              signal: operationSignal,
              header,
              owner: null,
              sourceCommandId,
              flush: this.committedFlush(agent.session),
              flushStart: () => this.flushSession(agent.session),
              transactionConfig: config,
            })
            this.reportTransactionWarnings(agent.session, result?.transactionStoreWarnings)
            if (result !== null) {
              this.persistFocus(agent.session, config)
              if (result.summaryMeta?.stageKey !== undefined) {
                clearStagingNotes(config, agent.session.id, result.summaryMeta.stageKey)
              }
            }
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
      // DSH runMaintenance throws synchronously when the agent is not idle.
      throw new ManualCompactionError('busy', 'manual compaction requires an idle agent with no queued waking work', { cause: error })
    }
    try {
      return await maintenance
    } catch (error) {
      if (signal.aborted || error instanceof ManualCompactionError || isMemoryDeletedFailure(error)) throw error
      if (errorCode(error, 'CURATION_BUSY') || errorCode(error, 'COMPACTION_BUSY')) {
        throw new ManualCompactionError('busy', 'context curation is already active for this session', { cause: error })
      }
      if (isPersistenceFailure(error)) {
        throw new ManualCompactionError('persistence', 'manual compaction could not confirm session persistence', { cause: error })
      }
      if (isRecoveryFailure(error)) {
        throw new ManualCompactionError('commit', 'manual compaction requires session recovery before retrying', { cause: error })
      }
      throw error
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
