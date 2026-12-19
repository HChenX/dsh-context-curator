/**
 * Host-level settings, automatic ownership and content-free health.
 *
 * Installing and enabling the bundle disables the root native components and
 * inserts the Curator engine. Loaded agent presets are then bound by a
 * two-phase takeover: preflight every loaded declaration, apply each verified
 * edit, and audit the newly mounted revision. Teardown restores only the exact
 * declaration objects this runtime wrote; a later third-party edit is never
 * overwritten.
 */

import { Service } from '@deepseek-ai/cordis'
import { resolveConfig } from './config.js'
import { Config, mergeSettings } from './settings.js'
import { CuratorEngine } from '../compaction/engine.js'
import {
  PRUNER_ENGINE,
  BASIC_ENGINE,
  IMAGE_ENGINE,
  CURATOR_ENGINE,
  PRESET_ENGINE,
  TakeoverError,
  bindLoadedPresetsDetailed,
  disarmLoadedPresets,
  disarmPresetConfig,
  entryKey,
  findEntry,
  fingerprint,
  planPresetConfig,
  probeRootOwnership,
  restoreLoadedPresets,
} from './mode-binding.js'

const RETRY_DELAYS_MS = [1_500, 5_000, 15_000]
// Let initial import/apply tasks register their preset declarations before the
// first all-or-nothing reconciliation pass. Binding still awaits loader.await
// again inside the pass; this only avoids reacting to a half-settled startup.
const INITIAL_BIND_DELAY_MS = 50
const NATIVE_MODULES = new Set([BASIC_ENGINE, PRUNER_ENGINE, IMAGE_ENGINE])

/**
 * Host callbacks (`loader.await`, the in-flight takeover pass during teardown)
 * are cooperative: one that never settles would keep `_binding` true, leave
 * `bindPromise` pending forever and make the fiber unload unreleasable. Every
 * such await is bounded by this deadline, mirroring mode-binding's
 * withHostDeadline. A callback that settles after the deadline is detached so
 * its late rejection cannot surface as an unhandled rejection once the
 * operation already failed.
 */
const HOST_TIMEOUT_MS = 5_000

function hostTimeout(operation, timeoutMs) {
  return new TakeoverError(
    'CURATOR_TAKEOVER_UPDATE_FAILED',
    'host-timeout',
    `context-curator: the host did not settle ${operation} within ${timeoutMs}ms`,
    { operation, timeoutMs },
  )
}

async function withHostDeadline(run, options = {}) {
  const operation = typeof options.operation === 'string' ? options.operation : 'host operation'
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : HOST_TIMEOUT_MS
  let timer
  const task = Promise.resolve().then(run)
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(hostTimeout(operation, timeoutMs)), timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([task, deadline])
  } catch (error) {
    task.catch(() => undefined)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function errorMessage(error, fallback = 'unknown error') {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 600 ? `${text.slice(0, 600)}…` : text
}

function now() {
  return new Date().toISOString()
}

function moduleNames(composition) {
  if (!Array.isArray(composition?.modules)) return []
  return composition.modules
    .map(module => (typeof module === 'string' ? module : module?.moduleName))
    .filter(name => typeof name === 'string')
}

function compositionKey(composition) {
  return JSON.stringify([
    composition?.id ?? null,
    moduleNames(composition),
    Array.isArray(composition?.leakedServices) ? composition.leakedServices : [],
  ])
}

function addedCompositions(before, after) {
  const remaining = new Map()
  for (const key of before ?? []) remaining.set(key, (remaining.get(key) ?? 0) + 1)
  const added = []
  for (const item of after ?? []) {
    const key = compositionKey(item)
    const count = remaining.get(key) ?? 0
    if (count > 0) remaining.set(key, count - 1)
    else added.push(item)
  }
  return added
}

export class CuratorRuntime extends Service {
  static Config = Config
  static inject = ['loader']

  constructor(ctx, config = {}) {
    super(ctx, 'curatorRuntime')
    this.initialConfig = config
    this.defaults = resolveConfig({})
    this.warningKey = ''
    this.health = new Map()
    this.modeBindings = new Map()
    this.modeLoader = undefined
    this.rootEngineFiber = undefined
    this.rootEngineActive = false
    this.bindTimer = undefined
    this.bindPromise = undefined
    this.retryTimer = undefined
    this.reconcileTimer = undefined
    this.disposed = false
    // Set at the very start of teardown, before any await: an in-flight pass
    // consults it before every host write, so teardown can never be raced by a
    // declaration write that lands after the original was restored.
    this._disposing = false
    // Set when teardown has finished deciding its result. A pass that outlives
    // the bounded teardown wait must roll back on its own and record that here
    // instead of overwriting the teardown result.
    this._teardownDone = false
    // Ids with a host declaration update dispatched but not yet settled. An
    // update still in flight when teardown ends is a real, reportable risk.
    this._activeUpdates = new Set()
    // A late pass that rolled back after teardown finished; surfaced in health.
    this._latePass = null
    // Bounded host awaits; tests lower this instead of waiting 5s per timeout.
    this.hostTimeoutMs = HOST_TIMEOUT_MS
    // How long teardown waits for an in-flight pass before reporting it as
    // unfinished. Defaults to the same host deadline.
    this.teardownTimeoutMs = undefined
    this._binding = false
    this._restoring = false
    this._ownUpdateIds = new Map()
    this._ownUpdateDepth = 0
    this._presetBaselineDigests = new Map()
    // Rows whose construct-time `loader/entry-init` arrived before their
    // options did; resolved at the end of each pass instead of dirtying it.
    this._constructingRows = new Set()
    // Ids the running pass enumerated; construct-time rows outside this set are
    // the only ones a finished pass can have missed.
    this._passSeenIds = new Set()
    this.externalConflicts = new Map()
    this.modeDirty = false
    this.teardownResult = undefined
    this.modeState = {
      phase: 'waiting',
      complete: false,
      bound: [],
      boundModes: [],
      applied: [],
      coverage: [],
      root: null,
      legacyNativeRevisions: [],
      reason: null,
      error: null,
      errorCode: null,
      attempts: 0,
      consecutiveFailures: 0,
      retry: { attempts: 0, consecutiveFailures: 0, lastAt: null, lastResult: null, nextAt: null },
    }
    this.capabilities = {}
    this.ctx.effect(() => () => this.teardown(), 'context-curator.runtime')
  }

  async [Service.init]() {
    const loader = this.ctx.get?.('loader')
    this.modeLoader = loader
    this.capabilities = this.probeCapabilities()
    this.health.set('modes', this.modeState)
    // The loader is waiting for this init to settle; bind on the next turn.
    this.bindTimer = setTimeout(() => {
      this.bindTimer = undefined
      this.enqueueBind()
    }, INITIAL_BIND_DELAY_MS)
    this.bindTimer.unref?.()

    // A preset bundle installed or edited after startup is reconciled. Our own
    // edits set `_binding`; third-party edits are detected rather than
    // overwritten when the next ownership check runs.
    this.ctx.on?.('loader/partial-dispose', entry => {
      if (this.disposed) return
      if (entry?.options?.name !== PRESET_ENGINE) return
      this.noteLoaderEvent(entry)
    })
    this.ctx.on?.('loader/entry-init', entry => {
      if (this.disposed) return
      if (entry?.options?.name === PRESET_ENGINE) {
        this.noteLoaderEvent(entry)
        return
      }
      if (entry !== null && typeof entry === 'object') {
        // The host emits this from the Entry constructor, before `update()`
        // writes `entry.options` (lib/index.js:690 vs :749) and `init()` never
        // re-emits it, so the row cannot be identified here. Record it and
        // decide at the end of the pass instead: only a row that turns out to
        // be a preset declaration the pass did not handle makes the mode stale.
        // Dirtying the mode for every row constructed at startup would force a
        // second, identical takeover.
        this._constructingRows.add(entry)
        if (!this._binding && !this._restoring) this.scheduleReconcile()
        return
      }
      this.noteLoaderEvent(entry)
    })
  }

  /**
   * Resolve the rows whose `loader/entry-init` arrived before their options did.
   * Returns true when one of them is a preset declaration this runtime has not
   * already converged (a row created after startup, or one that appeared while
   * a pass was enumerating); rows that stayed optionless are dropped, because
   * they are plugin rows of other kinds.
   */
  resolveConstructingRows(options = {}) {
    const reschedule = options.reschedule !== false
    const pending = this._constructingRows
    this._constructingRows = new Set()
    if (pending.size === 0) return false
    const seenIds = this._passSeenIds ?? new Set()
    const unresolved = []
    let stale = false
    for (const entry of pending) {
      if (entry === null || typeof entry !== 'object') continue
      const name = entry.options?.name
      if (name === undefined) {
        unresolved.push(entry)
        continue
      }
      if (name !== PRESET_ENGINE) continue
      const id = entryKey(entry)
      if (typeof id !== 'string') continue
      // The pass enumerated this row already, or this runtime owns it: either
      // way the pass has decided about it, including a reported conflict.
      if (seenIds.has(id) || this.modeBindings.has(id)) continue
      const live = findEntry(this.modeLoader, id)
      if (live === undefined) continue
      // Only a declaration that still has active native compaction needs a new
      // pass. A sibling copy the host re-created from our own write already
      // carries the Curator engine and no active native backend.
      let needsWork = true
      try {
        needsWork = disarmPresetConfig(live.options?.config).changed
      } catch {
        // An uninspectable declaration is treated as needing work: the pass
        // reports it instead of leaving it silently unhandled.
        needsWork = true
      }
      if (!needsWork) continue
      stale = true
      break
    }
    if (reschedule && unresolved.length > 0 && !this.disposed) {
      // Exactly one deferred re-check covers rows whose options land after the
      // pass ends. The re-check itself never reschedules, so a row that never
      // gains options cannot keep reconciling forever.
      const timer = setTimeout(() => {
        if (this.disposed) return
        this._constructingRows = new Set(unresolved)
        if (this.resolveConstructingRows({ reschedule: false })) this.scheduleReconcile()
      }, 0)
      timer.unref?.()
    }
    return stale
  }

  noteLoaderEvent(entry) {
    if (this.disposed) return
    const id = entryKey(entry)
    const live = typeof id === 'string' ? findEntry(this.modeLoader, id) : undefined
    if (typeof id === 'string' && live !== undefined) {
      const currentDigest = fingerprint(live?.options?.config)
      // Only the entry this call updates, and only in its before/after
      // declaration states, belongs to our synchronous write window.
      if (this._ownUpdateIds.has(id)) {
        const allowed = this._ownUpdateIds.get(id)
        if (allowed === undefined || allowed.size === 0 || allowed.has(currentDigest)) return
      }
      // Re-applying an include-nested sibling as a side effect of our own
      // write leaves the exact declaration this instance already applied.
      // Any third-party content change has a different digest and stays
      // visible instead of being swallowed by a global preset scope.
      const saved = this.modeBindings.get(id)
      if (saved !== undefined && currentDigest === saved.appliedDigest) return
      const baseline = this._presetBaselineDigests.get(id)
      if (baseline !== undefined && baseline.has(currentDigest)
        && (this._ownUpdateDepth > 0 || this._binding || this._restoring)) return
      if (this._restoring && saved !== undefined && currentDigest === saved.originalDigest) return
    }
    if (this._restoring) {
      this.modeDirty = true
      return
    }
    if (this._binding) {
      this.modeDirty = true
      return
    }
    this.scheduleReconcile()
  }

  /**
   * Ids the loader exposes right now. A pass records them so a finished pass can
   * tell which construct-time rows it already enumerated from rows that appeared
   * while it was running.
   */
  loadedEntryIds() {
    const ids = new Set()
    const loader = this.modeLoader
    if (loader === undefined || loader === null) return ids
    try {
      const entries = typeof loader.entries === 'function'
        ? [...loader.entries()]
        : Object.values(loader.store ?? {})
      for (const entry of entries) {
        const id = entryKey(entry)
        if (typeof id === 'string') ids.add(id)
      }
    } catch {
      // An unenumerable loader records nothing as seen, so resolution stays
      // conservative instead of dropping a real declaration.
    }
    return ids
  }

  beginOwnUpdate(id, digests = []) {
    if (typeof id === 'string' && id.length > 0) {
      this._ownUpdateIds.set(id, new Set(
        Array.isArray(digests) ? digests.filter(digest => typeof digest === 'string') : [],
      ))
      this._activeUpdates.add(id)
    }
    this._ownUpdateDepth += 1
  }

  endOwnUpdate(id) {
    if (typeof id === 'string') {
      this._ownUpdateIds.delete(id)
      this._activeUpdates.delete(id)
    }
    this._ownUpdateDepth = Math.max(0, this._ownUpdateDepth - 1)
  }

  capturePresetDigests(loader = this.modeLoader, baselines = this.modeBindings) {
    const digests = new Map()
    if (loader === undefined || loader === null) return digests
    try {
      const entries = typeof loader.entries === 'function'
        ? [...loader.entries()]
        : Object.values(loader.store ?? {})
      for (const entry of entries) {
        if (entry?.options?.name !== PRESET_ENGINE) continue
        const id = entryKey(entry)
        if (typeof id !== 'string') continue
        const live = entry.options.config
        const liveDigest = fingerprint(live)
        const allowed = new Set([liveDigest])
        try {
          const disarmed = disarmPresetConfig(live)
          if (disarmed.changed) allowed.add(fingerprint(disarmed.config))
        } catch {
          // An uninspectable declaration only reduces event suppression.
        }
        let source = live
        const saved = baselines instanceof Map ? baselines.get(id) : undefined
        if (saved !== undefined && liveDigest === saved.appliedDigest
          && fingerprint(saved.original) === saved.originalDigest) {
          source = saved.original
          allowed.add(saved.originalDigest)
        }
        try {
          const plan = planPresetConfig(source)
          if (plan.changed) allowed.add(fingerprint(plan.config))
        } catch {
          // Incompatible declarations are reported by the subsequent bind.
        }
        digests.set(id, allowed)
      }
    } catch {
      // A transiently unreadable loader snapshot simply reduces event
      // suppression; the subsequent bind still performs its own preflight.
    }
    return digests
  }

  /**
   * Best-effort fail-closed pass over every enabled preset declaration. It
   * disables native compaction backends for declarations this runtime can
   * safely rewrite and records them as owned bindings whose `original` remains
   * restorable by teardown. External conflicts and declarations no longer
   * owned are skipped, never overwritten.
   */
  async ensureFailClosed(loader = this.modeLoader, options = {}) {
    const empty = { bindings: new Map(), disarmed: [], skipped: [], failed: [] }
    if (loader === undefined || loader === null || typeof loader.update !== 'function'
      || loader.store === null || typeof loader.store !== 'object') return empty
    const skip = new Set([...(options.skip ?? []), ...this.externalConflicts.keys()])
    const previousBaseline = this._presetBaselineDigests
    const previousRestoring = this._restoring
    this._presetBaselineDigests = this.capturePresetDigests(loader, this.modeBindings)
    this._restoring = true
    try {
      const result = await disarmLoadedPresets(loader, (event, fields) => this.report(event, fields), {
        bindings: this.modeBindings,
        skip,
        hostTimeoutMs: this.hostTimeoutMs,
        onUpdateStart: (id, digests) => this.beginOwnUpdate(id, digests),
        onUpdateEnd: id => this.endOwnUpdate(id),
      })
      if (result.bindings.size > 0) {
        this.modeBindings = new Map([...this.modeBindings, ...result.bindings])
      }
      if (result.disarmed.length > 0 || result.failed.length > 0) {
        this.report('fail-closed-disarm', {
          disarmed: result.disarmed,
          skipped: result.skipped,
          failed: result.failed,
        })
      }
      return result
    } finally {
      this._presetBaselineDigests = previousBaseline
      this._restoring = previousRestoring
    }
  }

  /** Content-free residual-native scan of loaded preset declarations and root rows. */
  nativeResiduals(loader = this.modeLoader, root = null) {
    const presets = []
    let inspected = loader !== undefined && loader !== null
    if (inspected) {
      try {
        const entries = typeof loader.entries === 'function'
          ? [...loader.entries()]
          : Object.values(loader.store ?? {})
        for (const entry of entries) {
          if (entry?.options?.name !== PRESET_ENGINE) continue
          let disabled
          try {
            disabled = entry.disabled !== undefined ? Boolean(entry.disabled) : entry.options?.disabled === true
          } catch {
            disabled = false
          }
          if (disabled) continue
          const live = entry.options?.config
          try {
            const disarmed = disarmPresetConfig(live)
            if (disarmed.changed && disarmed.native.length > 0) {
              presets.push({
                entry: entryKey(entry),
                preset: typeof live?.id === 'string' ? live.id : null,
                nativeModules: disarmed.native,
              })
            }
          } catch {
            inspected = false
          }
        }
      } catch {
        inspected = false
      }
    }
    return {
      inspected,
      presets,
      root: Array.isArray(root?.nativeActive) ? [...root.nativeActive] : [],
    }
  }

  failClosedState(loader = this.modeLoader, root = null) {
    const nativeResidual = this.nativeResiduals(loader, root)
    return {
      failClosed: nativeResidual.inspected && nativeResidual.presets.length === 0 && nativeResidual.root.length === 0,
      nativeResidual,
    }
  }

  /**
   * Re-read every remembered external conflict. A declaration restored to a
   * safely re-takeable original, or to the exact applied content this instance
   * can verify, clears the stale conflict and releases the retry path.
   */
  recheckExternalConflicts(loader = this.modeLoader) {
    if (loader === undefined || loader === null) return
    for (const [id, conflict] of [...this.externalConflicts]) {
      const live = findEntry(loader, id)
      if (live === undefined) continue
      const digest = fingerprint(live?.options?.config)
      const binding = conflict?.binding ?? null
      if (conflict?.digest === digest) continue
      if (binding !== null) {
        if (digest === binding.appliedDigest) {
          this.externalConflicts.delete(id)
          this.modeBindings.set(id, binding)
          continue
        }
        if (digest === binding.originalDigest) {
          this.externalConflicts.delete(id)
          this.modeBindings.delete(id)
          continue
        }
      } else if (conflict?.originalDigest === digest || conflict?.appliedDigest === digest) {
        this.externalConflicts.delete(id)
        continue
      }
      this.externalConflicts.set(id, { ...conflict, digest })
    }
  }

  probeCapabilities() {
    const loader = this.modeLoader
    const registry = this.ctx.get?.('agentPresets')
    const sessions = this.ctx.get?.('sessions')
    let version = null
    try {
      const runtime = this.ctx.get?.('runtime')
      if (runtime !== undefined && runtime !== null) {
        const value = runtime.version?.get?.() ?? runtime.version ?? runtime.getVersion?.(process.pid)
        if (typeof value === 'string' && value.length <= 64) version = value
      }
    } catch {
      // Version discovery is optional. Structural probes below are authoritative.
    }
    return {
      hostVersion: version,
      loader: {
        await: typeof loader?.await === 'function',
        update: typeof loader?.update === 'function',
        store: loader?.store !== null && typeof loader?.store === 'object',
        entries: typeof loader?.entries === 'function',
      },
      agentPresets: {
        present: registry !== undefined && registry !== null,
        revisionInventory: typeof registry?.inspectCompositions === 'function',
        diagnostics: typeof registry?.list === 'function',
      },
      sessionFlush: typeof sessions?.flush === 'function',
      configEditor: Boolean(this.ctx.get?.('configEditor')),
      exactWireTokens: false,
      hostFencing: false,
      ownershipWithoutPlugin: false,
      rootEngine: {
        supported: typeof this.ctx.plugin === 'function',
        mounted: this.rootEngineActive === true,
        mode: this.hasActivePresetDeclarations() ? 'preset' : 'root',
      },
    }
  }

  refreshCapabilities() {
    this.capabilities = { ...(this.capabilities ?? {}), ...this.probeCapabilities() }
  }

  currentConfig() {
    const live = {}
    for (const [key, value] of Object.entries(this.initialConfig ?? {})) {
      live[key] = value !== null && typeof value === 'object' && typeof value.get === 'function'
        ? value.get()
        : value
    }
    // `resolveConfig` treats an explicit null stateDir as "unset"
    // (`raw.stateDir ?? default`) while mergeSettings rejects null; normalize
    // here so every config entry point agrees on the same input.
    if (live.stateDir === null) delete live.stateDir
    return mergeSettings(this.defaults, live)
  }

  /** Engines publish their last observed state; this is diagnostic only. */
  publish(scope, state) {
    this.health.set(scope, state)
  }

  compositionSnapshot() {
    const registry = this.ctx.get?.('agentPresets')
    if (registry === undefined || registry === null || typeof registry.inspectCompositions !== 'function') return null
    try {
      const compositions = registry.inspectCompositions()
      return Array.isArray(compositions) ? compositions.map(composition => ({ id: composition.id, key: compositionKey(composition), modules: moduleNames(composition), leakedServices: Array.isArray(composition.leakedServices) ? [...composition.leakedServices] : [] })) : null
    } catch {
      return null
    }
  }

  async verifyPresetRevision(plan, before) {
    const registry = this.ctx.get?.('agentPresets')
    if (registry === undefined || registry === null || before === null) return
    if (typeof registry.list === 'function') {
      const rows = await registry.list()
      const row = Array.isArray(rows) ? rows.find(item => item?.id === plan.presetId) : undefined
      if (row === undefined) throw new Error(`agent preset ${plan.presetId} is no longer registered`)
      if (typeof row.broken === 'string' && row.broken.length > 0) {
        throw new Error(`agent preset ${plan.presetId} is broken after binding: ${row.broken}`)
      }
    }
    if (typeof registry.inspectCompositions !== 'function') return
    const after = this.compositionSnapshot()
    if (after === null) throw new Error('agent preset revision inventory is unavailable')
    const added = addedCompositions(before.map(item => item.key), after)
      .filter(item => item.id === plan.presetId)
    if (added.length !== 1) {
      throw new Error(`expected one new revision for ${plan.presetId}, observed ${added.length}`)
    }
    const revision = added[0]
    if (revision.leakedServices.length > 0) throw new Error(`preset ${plan.presetId} revision leaks services`)
    if (!Array.isArray(revision.modules) || !revision.modules.includes(CURATOR_ENGINE)) {
      throw new Error(`preset ${plan.presetId} revision is not composed with Curator`)
    }
    if (revision.modules.some(name => NATIVE_MODULES.has(name))) {
      throw new Error(`preset ${plan.presetId} revision still contains a native compaction component`)
    }
  }

  legacyNativeRevisions() {
    const compositions = this.compositionSnapshot()
    if (compositions === null) return { supported: false, items: [] }
    const items = []
    for (const composition of compositions) {
      const native = composition.modules.filter(name => NATIVE_MODULES.has(name))
      if (native.length === 0) continue
      items.push({
        preset: typeof composition.id === 'string' ? composition.id : 'unknown',
        nativeModules: [...new Set(native)].sort(),
      })
    }
    return { supported: true, items }
  }

  report(event, fields) {
    try {
      this.ctx.logger?.info?.(
        `[context-curator] ${JSON.stringify({ event, at: now(), ...fields })}`,
      )
    } catch {
      // Diagnostics never alter ownership.
    }
  }

  reportWarning(event, fields) {
    try {
      const line = `[context-curator] ${JSON.stringify({ level: 'warn', event, at: now(), ...fields })}`
      const logger = this.ctx.logger
      if (typeof logger?.warn === 'function') logger.warn(line)
      else if (typeof logger?.error === 'function') logger.error(line)
      else logger?.info?.(line)
    } catch {
      // Diagnostics never alter ownership.
    }
  }

  clearTimer(timer) {
    if (timer !== undefined) clearTimeout(timer)
  }

  scheduleReconcile() {
    if (this.disposed) return
    if (this._binding || this._restoring) {
      this.modeDirty = true
      return
    }
    if (this.retryTimer !== undefined) {
      this.modeDirty = true
      return
    }
    if (this.reconcileTimer !== undefined) return
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = undefined
      if (this.disposed) return
      if (this._binding || this._restoring || this.retryTimer !== undefined) {
        this.modeDirty = true
        return
      }
      this.modeDirty = false
      this.enqueueBind()
    }, 50)
    this.reconcileTimer.unref?.()
  }

  enqueueBind() {
    if (this.disposed) return Promise.resolve(undefined)
    // Background reconciliation is fire-and-forget: mark rejections handled so
    // Node does not report an unhandled rejection. bindModes() owns the single
    // in-flight promise identity, so this must not wrap or replace it.
    const run = this.bindModes()
    run.catch(() => undefined)
    return run
  }

  scheduleRetryIfAllowed(error) {
    if (this.disposed) return
    const code = error?.code
    const transient = code === 'CURATOR_TAKEOVER_UPDATE_FAILED'
      || code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
      || code === 'CURATOR_TAKEOVER_UNSUPPORTED'
    if (!transient) {
      this.modeState.retry = { ...this.modeState.retry, lastResult: 'not-scheduled', nextAt: null }
      return
    }
    if (this.retryTimer !== undefined) return
    const failures = Math.max(1, Number.isSafeInteger(this.modeState.consecutiveFailures)
      ? this.modeState.consecutiveFailures
      : 1)
    const index = failures - 1
    if (index >= RETRY_DELAYS_MS.length) {
      this.modeState.retry = { ...this.modeState.retry, lastResult: 'exhausted', nextAt: null }
      return
    }
    const delay = RETRY_DELAYS_MS[index]
    const nextAt = new Date(Date.now() + delay).toISOString()
    this.modeState.retry = {
      ...this.modeState.retry,
      attempts: index + 1,
      consecutiveFailures: failures,
      nextAt,
      lastResult: 'scheduled',
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.modeDirty = false
      this.enqueueBind()
    }, delay)
    this.retryTimer.unref?.()
  }

  liveBindingsLost() {
    const lost = []
    const loader = this.modeLoader
    for (const [id, saved] of this.modeBindings) {
      const current = findEntry(loader, id)?.options?.config
      if (fingerprint(current) !== saved.appliedDigest) lost.push(id)
    }
    return lost
  }

  hasActivePresetDeclarations() {
    const loader = this.modeLoader
    if (loader === undefined || loader === null) return false
    let entries
    try {
      entries = typeof loader.entries === 'function' ? [...loader.entries()] : Object.values(loader.store ?? {})
    } catch {
      // An uninspectable loader cannot prove the absence of presets.
      return true
    }
    for (const entry of entries) {
      if (entry?.options?.name !== PRESET_ENGINE) continue
      try {
        const disabled = entry.disabled !== undefined ? Boolean(entry.disabled) : entry.options.disabled === true
        if (!disabled) return true
      } catch {
        return true
      }
    }
    return false
  }

  /**
   * The root Loader may not have started every configured entry when this
   * runtime's own init settles. Wait briefly until each enabled entry has a
   * fiber/task and the current tasks settle, so the preflight hook and preset
   * enumeration see a complete initial composition rather than a partial one.
   */
  async waitForLoaderStartup(loader) {
    if (typeof loader.getTasks !== 'function') {
      await this.awaitHostLoader(loader)
      return
    }
    const deadline = Date.now() + 1_000
    let quiet = 0
    while (Date.now() < deadline) {
      let entries = []
      try {
        entries = typeof loader.entries === 'function' ? [...loader.entries()] : Object.values(loader.store ?? {})
      } catch {
        entries = []
      }
      let waiting = false
      for (const entry of entries) {
        if (entry?.options?.group === true) continue
        let disabled = false
        try {
          disabled = entry?.disabled !== undefined ? Boolean(entry.disabled) : entry?.options?.disabled === true
        } catch {
          disabled = false
        }
        if (disabled) continue
        if (entry?.fiber === undefined && (entry?._initTask !== undefined || typeof entry?.options?.name === 'string')) {
          waiting = true
          break
        }
      }
      await this.awaitHostLoader(loader)
      if (!waiting) {
        quiet += 1
        if (quiet >= 2) break
      } else {
        quiet = 0
      }
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    await this.awaitHostLoader(loader)
  }

  /**
   * Bounded await of the host loader. A cooperative host that never settles
   * must not pin `_binding` (or a teardown) forever; the timeout is surfaced
   * through the ordinary takeover-retry path, never swallowed.
   */
  async awaitHostLoader(loader = this.modeLoader) {
    if (loader === undefined || loader === null || typeof loader.await !== 'function') return
    await withHostDeadline(() => loader.await(), {
      operation: 'loader.await',
      timeoutMs: this.hostTimeoutMs,
    })
  }

  /**
   * Bounded release of a host fiber. A cordis disposer is cooperative too: one
   * that never settles would keep a residual handle (and, during teardown, the
   * whole unload) pinned forever. The timeout surfaces through the caller's
   * existing "release failed, keep the handle" path instead of being swallowed.
   */
  async disposeHostFiber(fiber, operation = 'fiber dispose') {
    if (fiber === undefined || fiber === null || typeof fiber.dispose !== 'function') return
    await withHostDeadline(() => fiber.dispose(), {
      operation,
      timeoutMs: this.hostTimeoutMs,
    })
  }

  /**
   * Profiles without agent presets use Curator at the root. Preset profiles
   * must not mount this root engine: its Agent hooks would be global and would
   * shadow every preset's own compaction owner.
   */
  async ensureRootEngine(hasPresets) {
    if (hasPresets) {
      if (this.rootEngineFiber !== undefined) {
        const fiber = this.rootEngineFiber
        try {
          await this.disposeHostFiber(fiber, 'root fiber dispose')
        } catch (error) {
          this.report('root-engine-dispose-failed', { error: errorMessage(error) })
          // A failed release leaves a live handle. Keep both the handle and
          // the active/degraded state so the caller cannot report success.
          throw new TakeoverError(
            'CURATOR_TAKEOVER_UPDATE_FAILED',
            'root-engine-dispose-failed',
            `context-curator: the root fallback engine could not be released: ${errorMessage(error)}`,
            { cause: errorMessage(error), disposeError: errorMessage(error), rootEngineResidual: true },
          )
        }
        if (this.rootEngineFiber === fiber) {
          this.rootEngineFiber = undefined
          this.rootEngineActive = false
          this.refreshCapabilities()
        }
      } else if (this.rootEngineActive) {
        throw new TakeoverError(
          'CURATOR_TAKEOVER_UPDATE_FAILED',
          'root-engine-dispose-failed',
          'context-curator: the root fallback engine is active without a releasable handle',
        )
      }
      return false
    }
    if (this.rootEngineFiber !== undefined) {
      if (this.rootEngineActive) return true
      // A failed activation may have left a residual handle whose disposal
      // also failed. Retry releasing that exact handle before mounting a new
      // engine; never forget it merely because activation never succeeded.
      const residual = this.rootEngineFiber
      try {
        // Bounded exactly like every other host dispose: a disposer that never
        // settles must fail this retry (and keep the handle) instead of pinning
        // the takeover pass forever.
        await this.disposeHostFiber(residual, 'residual root fiber dispose')
      } catch (error) {
        this.reportWarning('root-engine-dispose-failed', {
          error: errorMessage(error),
          residual: true,
        })
        throw new TakeoverError(
          'CURATOR_TAKEOVER_UPDATE_FAILED',
          'root-engine-dispose-failed',
          `context-curator: the residual root fallback engine handle could not be released: ${errorMessage(error)}`,
          { cause: errorMessage(error), disposeError: errorMessage(error), rootEngineResidual: true },
        )
      }
      if (this.rootEngineFiber === residual) {
        this.rootEngineFiber = undefined
        this.rootEngineActive = false
        this.refreshCapabilities()
      }
    }
    if (typeof this.ctx.plugin !== 'function') {
      throw new TakeoverError(
        'CURATOR_TAKEOVER_UNSUPPORTED',
        'root-plugin-mount-unavailable',
        'context-curator: this DSH host cannot mount the root fallback engine',
      )
    }
    const fiber = this.ctx.plugin(CuratorEngine, {})
    this.rootEngineFiber = fiber
    try {
      await withHostDeadline(() => fiber, {
        operation: 'root fiber activation',
        timeoutMs: this.hostTimeoutMs,
      })
      this.rootEngineActive = true
      this.refreshCapabilities()
    } catch (error) {
      this.rootEngineActive = false
      this.refreshCapabilities()
      let disposeError
      try {
        await this.disposeHostFiber(fiber, 'root fiber dispose')
      } catch (failure) {
        disposeError = failure
      }
      if (disposeError !== undefined) {
        // Keep the residual handle until a retry actually disposes it.
        this.rootEngineFiber = fiber
        const activationText = errorMessage(error)
        const disposeText = errorMessage(disposeError)
        this.reportWarning('root-engine-dispose-failed', {
          error: disposeText,
          activationError: activationText,
          residual: true,
        })
        throw new TakeoverError(
          'CURATOR_TAKEOVER_UPDATE_FAILED',
          'root-engine-activation-failed',
          `context-curator: the root engine did not activate (${activationText}) `
            + `and its residual handle could not be disposed (${disposeText})`,
          {
            cause: activationText,
            activationError: activationText,
            disposeError: disposeText,
            rootEngineResidual: true,
          },
        )
      }
      if (this.rootEngineFiber === fiber) {
        this.rootEngineFiber = undefined
        this.rootEngineActive = false
        this.refreshCapabilities()
      }
      throw new TakeoverError(
        'CURATOR_TAKEOVER_UPDATE_FAILED',
        'root-engine-activation-failed',
        `context-curator: the root engine did not activate: ${errorMessage(error)}`,
        { cause: errorMessage(error) },
      )
    }
    await this.awaitHostLoader(this.modeLoader)
    this.refreshCapabilities()
    return true
  }

  liveModesView() {
    if (!this._binding) this.recheckExternalConflicts(this.modeLoader)
    const view = structuredClone(this.modeState)
    view.complete = this.modeState.complete === true
    view.phase = this.modeState.phase
    view.retry = { ...this.modeState.retry }
    view.bound = [...(this.modeState.bound ?? [])]
    view.boundModes = [...(this.modeState.boundModes ?? [])]
    view.applied = [...this.modeBindings.keys()]
    view.legacyNativeRevisions = [...(view.legacyNativeRevisions ?? [])]
    // Probe capabilities after the current lifecycle state instead of exposing
    // the snapshot captured at the start of the previous binding attempt.
    view.capabilities = structuredClone(this.probeCapabilities())

    if (this.modeLoader !== undefined) {
      const hasPresets = this.hasActivePresetDeclarations()
      const root = probeRootOwnership(this.modeLoader, {
        expectRootEngine: !hasPresets,
        mountedRootEngine: this.rootEngineActive,
      })
      view.root = root
      if (!root.ok && view.phase !== 'waiting' && view.phase !== 'binding' && view.phase !== 'error') {
        view.complete = false
        view.phase = 'degraded'
        view.reason = root.reason
        view.errorCode = root.code
        view.error = root.message
      }
    }
    const closedState = this.failClosedState(this.modeLoader, view.root)
    Object.assign(view, closedState)
    // Completeness is a live fact, never a remembered one: any active native
    // compaction (or an uninspectable loader, which cannot prove fail-closed)
    // means this runtime is not complete, whatever the last pass recorded. The
    // stored state is downgraded in place so `snapshot().modes` and
    // `health.get('modes')` can never contradict each other.
    if (closedState.failClosed !== true) {
      view.complete = false
      if (view.phase === 'complete') {
        view.phase = 'degraded'
        view.reason = closedState.nativeResidual.inspected
          ? 'native-residual-active'
          : 'native-residual-uninspectable'
        view.errorCode = null
        view.error = null
      }
      if (this.modeState.complete === true) {
        this.modeState.complete = false
        if (this.modeState.phase === 'complete') {
          this.modeState.phase = 'degraded'
          this.modeState.reason = view.reason
          this.modeState.errorCode = null
          this.modeState.error = null
          this.modeState.failClosed = closedState.failClosed
          this.modeState.nativeResidual = closedState.nativeResidual
        }
      }
    }
    const hasPresets = this.modeLoader === undefined ? true : this.hasActivePresetDeclarations()
    const legacy = this.legacyNativeRevisions()
    view.legacyNativeRevisions = legacy.items
    if (hasPresets && legacy.supported && legacy.items.length > 0) {
      view.complete = false
      if (view.phase === 'complete') {
        view.phase = 'degraded'
        view.reason = 'retained-legacy-revisions'
      }
    }
    const lost = this.liveBindingsLost()
    for (const id of this.externalConflicts.keys()) {
      if (!lost.includes(id)) lost.push(id)
    }
    if (lost.length > 0) {
      view.lostBindings = lost
      view.complete = false
      // Preserve an explicit rollout/recovery error (including skipped
      // rollback ownership) instead of hiding it behind a generic degraded
      // view; the lost bindings remain visible alongside the real failure.
      if (view.phase !== 'error'
        && view.reason !== 'teardown-restore-incomplete'
        && view.reason !== 'teardown-restore-failed') {
        view.phase = 'degraded'
        view.reason = 'binding-modified-externally'
        view.errorCode = 'CURATOR_TAKEOVER_INCOMPATIBLE'
        view.error = 'one or more preset declarations were changed after takeover; they were not overwritten'
      }
    }
    return view
  }

  /** A detached, serialisable health view; diagnostics never expose content. */
  snapshot() {
    const view = structuredClone(Object.fromEntries(this.health))
    view.modes = this.liveModesView()
    return structuredClone(view)
  }

  /** Abort marker for a pass that must not write while this runtime is unloaded. */
  abortTakeover() {
    return new TakeoverError(
      'CURATOR_TAKEOVER_ABORTED',
      'runtime-disposed',
      'context-curator: takeover aborted because the runtime is being torn down',
      { aborted: true },
    )
  }

  /**
   * Await the in-flight pass with an explicit settled/pending outcome instead of
   * inspecting the error of a generic host deadline. "Still running" and
   * "failed on its own" must never be conflated: only the first one leaves
   * teardown with unfinished work, while a pass that failed on its own bounded
   * await has already rolled back and reported its failure.
   */
  async waitForBindPass(timeoutMs) {
    const pass = this.bindPromise
    if (pass === undefined) return { settled: true, pending: false }
    let timer
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve({ settled: false, pending: true }), timeoutMs)
    })
    timer.unref?.()
    try {
      return await Promise.race([
        Promise.resolve(pass).then(
          () => ({ settled: true, pending: false }),
          error => ({ settled: true, pending: false, error }),
        ),
        timeout,
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Roll back and publish a pass that finished after teardown returned. The
   * teardown verdict is already fixed, so the pass restores every declaration it
   * still owns (teardown may have restored some already; those are skipped, not
   * rewritten) and records the outcome instead of overwriting health.
   */
  async recordLatePass(takeover, rollback) {
    let lateRollback = rollback ?? null
    if (this.modeBindings.size > 0 && this.modeLoader !== undefined && this.modeLoader !== null) {
      try {
        const restored = await restoreLoadedPresets(
          this.modeLoader,
          this.modeBindings,
          (event, fields) => this.report(event, fields),
          {
            hostTimeoutMs: this.hostTimeoutMs,
            onUpdateStart: (id, digests) => this.beginOwnUpdate(id, digests),
            onUpdateEnd: id => this.endOwnUpdate(id),
          },
        )
        lateRollback = restored
        const settled = new Set([...(restored?.restored ?? []), ...(restored?.skipped ?? [])])
        if (settled.size > 0) {
          this.modeBindings = new Map([...this.modeBindings].filter(([id]) => !settled.has(id)))
        }
      } catch (error) {
        this.reportWarning('teardown-late-pass-rollback-failed', { error: errorMessage(error) })
      }
    }
    const unreleased = [...this.modeBindings.keys()]
    this._latePass = {
      at: now(),
      code: takeover.code,
      reason: takeover.reason,
      error: errorMessage(takeover),
      rollback: lateRollback,
      unreleased,
      activeUpdates: [...this._activeUpdates],
    }
    // Teardown already cleared health; this entry is the only remaining witness
    // of the late pass, and it never claims the teardown itself succeeded.
    this.health.set('latePass', this._latePass)
    this.reportWarning('teardown-late-pass', {
      code: takeover.code,
      reason: takeover.reason,
      error: errorMessage(takeover),
      unreleased,
    })
    return this._latePass
  }

  async bindModes() {
    if (this.disposed || this._disposing) return null
    // One bind pass at a time: a concurrent caller (retry, teardown, reconcile)
    // awaits the same in-flight promise, and only the pass that published it
    // clears the field in its own finally. The field therefore means exactly
    // "a bind pass is running" and never leaks a settled promise.
    if (this.bindPromise !== undefined) return this.bindPromise
    const run = this._bindModesOnce()
    this.bindPromise = run
    try {
      return await run
    } finally {
      if (this.bindPromise === run) this.bindPromise = undefined
    }
  }

  async _bindModesOnce() {
    const loader = this.modeLoader
    const previous = this.modeState
    const attempt = (previous.attempts ?? 0) + 1
    const previousConsecutiveFailures = Number.isSafeInteger(previous.consecutiveFailures)
      ? previous.consecutiveFailures
      : Number.isSafeInteger(previous.retry?.consecutiveFailures)
        ? previous.retry.consecutiveFailures
        : 0
    const lastAt = now()
    this.clearTimer(this.retryTimer)
    this.retryTimer = undefined
    this.clearTimer(this.reconcileTimer)
    this.reconcileTimer = undefined
    this._binding = true
    this.modeDirty = false
    this._ownUpdateIds.clear()
    this._ownUpdateDepth = 0
    this._passSeenIds = this.loadedEntryIds()
    this.refreshCapabilities()
    this.modeState = {
      ...previous,
      phase: 'binding',
      attempts: attempt,
      error: null,
      errorCode: null,
      reason: null,
      consecutiveFailures: previousConsecutiveFailures,
      retry: {
        attempts: Number.isSafeInteger(previous.retry?.attempts) ? previous.retry.attempts : 0,
        consecutiveFailures: previousConsecutiveFailures,
        lastAt: attempt > 1 ? lastAt : previous.retry?.lastAt ?? null,
        lastResult: attempt > 1 ? 'running' : previous.retry?.lastResult ?? null,
        nextAt: null,
      },
    }
    this.health.set('modes', this.modeState)
    let root = null
    let coverage = []
    let rollbackReport = null
    let hasPresets = true
    try {
      this.recheckExternalConflicts(loader)
      if (this.externalConflicts.size > 0) {
        throw new TakeoverError(
          'CURATOR_TAKEOVER_INCOMPATIBLE',
          'binding-modified-externally',
          `context-curator: preset declaration(s) changed externally during takeover: ${[...this.externalConflicts.keys()].join(', ')}`,
          { lost: [...this.externalConflicts.keys()] },
        )
      }
      // Preset declarations this runtime already owns are either Curator
      // owners or fail-closed disarmed declarations. A retry must not restore
      // the active-native original first: planning below uses the remembered
      // pre-takeover original for entries still at the fail-closed edit.
      if (this.modeBindings.size > 0) {
        const lost = this.liveBindingsLost()
        if (lost.length > 0) {
          for (const id of lost) {
            const saved = this.modeBindings.get(id)
            const live = findEntry(loader, id)
            const digest = live === undefined ? null : fingerprint(live?.options?.config)
            if (!this.externalConflicts.has(id)) {
              this.externalConflicts.set(id, { digest, binding: saved ?? null })
            }
          }
          throw new TakeoverError(
            'CURATOR_TAKEOVER_INCOMPATIBLE',
            'binding-modified-externally',
            `context-curator: preset declaration(s) changed after takeover: ${lost.join(', ')}`,
            { lost },
          )
        }
      }

      if (loader === undefined || loader === null || typeof loader.await !== 'function'
        || typeof loader.update !== 'function' || loader.store === null || typeof loader.store !== 'object') {
        throw new TakeoverError(
          'CURATOR_TAKEOVER_UNSUPPORTED',
          'unsupported-loader',
          'context-curator: the DSH loader does not expose the verified store/update/await contract',
        )
      }
      await this.waitForLoaderStartup(loader)
      // A teardown may have started while the loader was starting up: nothing
      // may be written after that point, so fail the pass before the first
      // declaration edit instead of racing the restore.
      if (this._disposing) throw this.abortTakeover()
      // Read-only extension point for host diagnostics/tests that need to
      // observe or pin the pre-takeover revisions before any declaration edit.
      // Handlers run inside the takeover attempt; a thrown handler fails the
      // attempt closed and leaves every declaration untouched.
      if (typeof this.ctx.waterfall === 'function') {
        await this.ctx.waterfall('curator/takeover-preflight', {
          loader,
          attempt,
          runtime: this,
        }, () => undefined)
      }
      // The active preset set can change during every await below (loader
      // startup, root engine mount/dispose, declaration verification). Never
      // keep a hasPresets sample across an await: reconcile the root engine to
      // the freshly read set, bind, then re-read and repeat until the state
      // observed after binding is the state the result is computed from.
      const MAX_RECONCILE_ROUNDS = 4
      let result = null
      let stable = false
      for (let round = 1; round <= MAX_RECONCILE_ROUNDS; round += 1) {
        if (this._disposing) throw this.abortTakeover()
        hasPresets = this.hasActivePresetDeclarations()
        await this.ensureRootEngine(hasPresets)
        this.refreshCapabilities()
        // The root lifecycle awaits the engine fiber and the loader; a preset
        // may have appeared or disappeared meanwhile. Reconcile before doing
        // any declaration edit or reporting a mode.
        if (this.hasActivePresetDeclarations() !== hasPresets) continue
        root = probeRootOwnership(loader, {
          expectRootEngine: !hasPresets,
          mountedRootEngine: this.rootEngineActive,
        })
        if (!root.ok) {
          throw new TakeoverError(root.code, root.reason, root.message, { root })
        }
        if (!hasPresets) {
          // Root-only profile: there is no preset declaration to plan or
          // update here. If one appears later, the re-read below starts a new
          // round that disposes the root engine before that preset is written.
          result = { bindings: new Map(), coverage: [], loaded: 0, applied: 0, alreadyOwned: 0, inactive: 0 }
          if (this.hasActivePresetDeclarations()) continue
          stable = true
          break
        }
        this._presetBaselineDigests = this.capturePresetDigests(loader)
        const roundResult = await bindLoadedPresetsDetailed(loader, (event, fields) => this.report(event, fields), {
          snapshot: () => this.compositionSnapshot(),
          verify: (plan, before) => this.verifyPresetRevision(plan, before),
          baselines: this.modeBindings,
          hostTimeoutMs: this.hostTimeoutMs,
          onUpdateStart: (id, digests) => this.beginOwnUpdate(id, digests),
          onUpdateEnd: id => this.endOwnUpdate(id),
          // Teardown may begin at any await inside this pass. The predicate is
          // consulted immediately before every host write, so a late pass can
          // only roll back, never extend the takeover.
          abort: () => this._disposing,
          // Publish ownership as soon as each write lands, so a teardown that
          // outlives this pass still knows exactly what to restore.
          onBinding: (id, saved) => this.modeBindings.set(id, saved),
        })
        result = roundResult
        // Remember what this round actually wrote before any later await, so
        // a failure in a following round still owns every successful edit.
        for (const [id, saved] of roundResult.bindings) this.modeBindings.set(id, saved)
        if (this.hasActivePresetDeclarations() !== hasPresets) continue
        // A preset that appeared while binding a preset profile is handled by
        // the next round; a root engine left behind by a lifecycle race is
        // corrected the same way.
        if ((this.rootEngineFiber !== undefined || this.rootEngineActive) !== !hasPresets) continue
        stable = true
        break
      }
      if (!stable) {
        // Do not leave the fallback engine mounted while presets exist even
        // when the active set keeps flapping beyond the bounded rounds.
        if (this.hasActivePresetDeclarations()
          && (this.rootEngineFiber !== undefined || this.rootEngineActive)) {
          await this.ensureRootEngine(true)
        }
        throw new TakeoverError(
          'CURATOR_TAKEOVER_UPDATE_FAILED',
          'preset-declarations-changed-during-takeover',
          'context-curator: the active preset declarations kept changing during takeover; retry reconciliation',
          { rounds: MAX_RECONCILE_ROUNDS },
        )
      }
      if (this._disposing) throw this.abortTakeover()
      const nextBindings = new Map(this.modeBindings)
      const conflicts = []
      for (const [id, saved] of nextBindings) {
        const live = findEntry(loader, id)
        const currentDigest = live === undefined ? null : fingerprint(live?.options?.config)
        if (live === undefined || currentDigest !== saved.appliedDigest) {
          this.externalConflicts.set(id, { digest: currentDigest, binding: saved })
          conflicts.push(id)
        }
      }
      this.modeBindings = nextBindings
      if (conflicts.length > 0) {
        throw new TakeoverError(
          'CURATOR_TAKEOVER_INCOMPATIBLE',
          'binding-modified-externally',
          `context-curator: preset declaration(s) changed during takeover and will not be overwritten: ${conflicts.join(', ')}`,
          { lost: conflicts },
        )
      }
      // Only an actual Curator provider may be reported as a Curator takeover.
      // Disarm-only bindings (the native provider was deliberately inactive
      // and only active native mutators were disabled) are still tracked in
      // modeBindings for teardown, but remain 'inactive' in coverage so they
      // never satisfy presetCoverageComplete or appear in boundModes.
      coverage = result.coverage.map(item => {
        const binding = nextBindings.get(item.entry)
        const disarmOnly = item.disarmOnly === true || binding?.disarmOnly === true
        if (item.state === 'inactive' || disarmOnly) {
          return { ...item, state: 'inactive', ...(disarmOnly ? { disarmOnly: true } : {}) }
        }
        if (binding !== undefined && item.state !== 'curator') {
          return { ...item, state: 'curator' }
        }
        return item
      })

      const rootAfter = probeRootOwnership(loader, {
        expectRootEngine: !hasPresets,
        mountedRootEngine: this.rootEngineActive,
      })
      root = rootAfter
      if (!rootAfter.ok) throw new TakeoverError(rootAfter.code, rootAfter.reason, rootAfter.message, { root: rootAfter })
      const legacy = this.legacyNativeRevisions()
      const activeWithoutCurator = coverage.filter(item => item.state === 'inactive')
      const presetCoverageComplete = hasPresets
        ? coverage.length > 0 && activeWithoutCurator.length === 0
        : true
      const rootComplete = hasPresets
        ? true
        : rootAfter.ok && this.rootEngineActive === true
      const legacyComplete = hasPresets
        ? legacy.supported && legacy.items.length === 0
        : true
      // R4: fail-closed state is part of completeness. A pass that leaves an
      // active native backend (or cannot inspect the declarations) must not be
      // reported as complete ownership, however well the coverage looks.
      const closed = this.failClosedState(loader, rootAfter)
      const complete = closed.failClosed === true && rootComplete && legacyComplete
        && activeWithoutCurator.length === 0 && presetCoverageComplete
      let phase = 'complete'
      let reason = null
      if (!complete) {
        phase = 'degraded'
        reason = closed.failClosed !== true
          ? (closed.nativeResidual.inspected ? 'native-residual-active' : 'native-residual-uninspectable')
          : !rootComplete
          ? 'root-engine-not-active'
          : hasPresets && legacy.items.length > 0
          ? 'retained-legacy-revisions'
          : hasPresets && !legacy.supported
            ? 'revision-inventory-unavailable'
            : 'preset-without-active-compaction'
      }
      const boundModes = coverage
        .filter(item => item.state === 'curator' || item.state === 'external-curator')
        .map(item => ({ entry: item.entry, preset: item.preset, state: item.state }))
      const priorRetry = this.modeState.retry
      this.modeState = {
        phase,
        complete,
        reason,
        error: null,
        errorCode: null,
        bound: boundModes.map(item => item.entry),
        boundModes,
        applied: [...this.modeBindings.keys()],
        coverage,
        root: rootAfter,
        rootMode: hasPresets ? 'preset' : 'root',
        rootEngineActive: this.rootEngineActive,
        legacyNativeRevisions: legacy.items,
        rollback: rollbackReport,
        ...closed,
        attempts: attempt,
        consecutiveFailures: 0,
        lastAttemptAt: lastAt,
        retry: {
          attempts: 0,
          consecutiveFailures: 0,
          lastAt: attempt > 1 ? lastAt : priorRetry?.lastAt ?? null,
          lastResult: attempt > 1 ? 'succeeded' : priorRetry?.lastResult ?? null,
          nextAt: null,
        },
      }
      this.health.set('modes', this.modeState)
      return result
    } catch (error) {
      this._restoring = false
      const takeover = error instanceof TakeoverError
        ? error
        : new TakeoverError(
          'CURATOR_TAKEOVER_UPDATE_FAILED',
          'unexpected-takeover-error',
          `context-curator: preset takeover failed: ${errorMessage(error)}`,
          { cause: errorMessage(error) },
        )
      // A pass that outlives teardown never rewrites the teardown verdict: it
      // rolls back what it still owns and records that fact separately.
      const latePass = this._teardownDone === true
      const ownedNow = error?.bindings instanceof Map ? error.bindings : null
      const leftovers = error?.leftovers instanceof Map ? error.leftovers : null
      // A partial takeover can report BOTH successfully disarmed bindings and
      // leftovers it could not roll back. Never drop one set because the other
      // is non-empty: keep every ownership handle this runtime wrote.
      if ((ownedNow?.size ?? 0) > 0 || (leftovers?.size ?? 0) > 0) {
        const merged = new Map(this.modeBindings)
        for (const [id, saved] of leftovers ?? []) merged.set(id, saved)
        for (const [id, saved] of ownedNow ?? []) merged.set(id, saved)
        this.modeBindings = merged
      }
      // A leftover handle whose live declaration is no longer the exact
      // applied content is an external modification. Mark it on the conflict
      // track so later reconciliation and teardown preserve third-party edits.
      if (leftovers !== null) {
        for (const [id, saved] of leftovers) {
          const live = findEntry(this.modeLoader, id)
          const digest = live === undefined ? null : fingerprint(live?.options?.config)
          if (live === undefined || saved === undefined || digest !== saved.appliedDigest) {
            if (!this.externalConflicts.has(id)) {
              this.externalConflicts.set(id, { digest, binding: saved ?? null })
            }
          }
        }
      }
      for (const id of takeover.externallyModified ?? takeover.details?.externallyModified ?? []) {
        const live = findEntry(this.modeLoader, id)
        if (live !== undefined) {
          const existing = this.externalConflicts.get(id)
          this.externalConflicts.set(id, {
            digest: fingerprint(live?.options?.config),
            binding: existing?.binding ?? this.modeBindings.get(id) ?? null,
            ...(existing?.originalDigest === undefined && takeover.details?.originalDigest === undefined
              ? {}
              : { originalDigest: existing?.originalDigest ?? takeover.details?.originalDigest }),
            ...(existing?.appliedDigest === undefined && takeover.details?.appliedDigest === undefined
              ? {}
              : { appliedDigest: existing?.appliedDigest ?? takeover.details?.appliedDigest }),
          })
        }
      }
      // Whatever failed, leave no active native compaction behind in any
      // declaration this runtime can safely rewrite. The original native
      // declaration stays remembered for teardown/uninstall only.
      let failClosedReport = null
      try {
        if (this._disposing) {
          // Teardown owns the restore. A fail-closed sweep here would write
          // declarations while (or after) teardown restores the originals.
        } else {
          const attempted = new Set([
            ...(error?.details?.rollback?.failed ?? []),
            ...(error?.details?.rollback?.skipped ?? []),
          ])
          failClosedReport = await this.ensureFailClosed(this.modeLoader, { skip: attempted })
        }
      } catch (failure) {
        this.reportWarning('fail-closed-disarm-failed', { error: errorMessage(failure) })
      }
      if (root === null) {
        try {
          const hasPresetsNow = this.hasActivePresetDeclarations()
          root = probeRootOwnership(this.modeLoader, {
            expectRootEngine: !hasPresetsNow,
            mountedRootEngine: this.rootEngineActive,
          })
        } catch {
          // Residual root ownership stays unknown; the live health view re-probes.
        }
      }
      const closed = this.failClosedState(this.modeLoader, root)
      const priorRetry = this.modeState.retry
      const transient = takeover.code === 'CURATOR_TAKEOVER_UPDATE_FAILED'
        || takeover.code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
        || takeover.code === 'CURATOR_TAKEOVER_UNSUPPORTED'
      const consecutiveFailures = transient ? previousConsecutiveFailures + 1 : 0
      const rollback = error?.details?.rollback ?? rollbackReport
      const rollbackIncomplete = rollback === null || rollback === undefined
        ? []
        : [...new Set([...(rollback.skipped ?? []), ...(rollback.failed ?? [])])]
      if (latePass) {
        await this.recordLatePass(takeover, rollback)
        throw takeover
      }
      this.modeState = {
        phase: 'error',
        complete: false,
        reason: takeover.reason,
        error: errorMessage(takeover),
        errorCode: takeover.code,
        bound: [],
        boundModes: [],
        applied: [...this.modeBindings.keys()],
        coverage: coverage.filter(item => this.modeBindings.has(item.entry)),
        root,
        legacyNativeRevisions: this.legacyNativeRevisions().items,
        rollback,
        rollbackIncomplete,
        ...closed,
        failClosedReport: failClosedReport === null ? null : {
          disarmed: failClosedReport.disarmed,
          skipped: failClosedReport.skipped,
          failed: failClosedReport.failed,
        },
        attempts: attempt,
        consecutiveFailures,
        lastAttemptAt: lastAt,
        retry: {
          attempts: Number.isSafeInteger(priorRetry?.attempts) ? priorRetry.attempts : 0,
          consecutiveFailures,
          lastAt: attempt > 1 ? lastAt : priorRetry?.lastAt ?? null,
          lastResult: 'failed',
          nextAt: null,
        },
        ...(takeover.details?.rootEngineResidual === true ? {
          rootEngineResidual: true,
          rootEngineActivationError: takeover.details.activationError ?? null,
          rootEngineDisposeError: takeover.details.disposeError ?? null,
        } : {}),
      }
      const conflict = takeover.reason === 'declaration-changed-during-takeover'
      if (conflict) {
        // A verification-window change is world-state dirtiness, not a
        // transient provider failure: re-read and reconcile promptly.
        this.modeDirty = true
        this.modeState = {
          ...this.modeState,
          retry: { ...this.modeState.retry, lastResult: 'reconcile-scheduled', nextAt: null },
        }
      } else {
        this.scheduleRetryIfAllowed(takeover)
      }
      this.health.set('modes', this.modeState)
      this.report('takeover-failed', {
        code: takeover.code,
        reason: takeover.reason,
        error: errorMessage(takeover),
        attempts: attempt,
        consecutiveFailures,
        rollbackIncomplete,
      })
      throw takeover
      } finally {
        this._binding = false
        this.refreshCapabilities()
        this._ownUpdateIds.clear()
        this._ownUpdateDepth = 0
        this._presetBaselineDigests.clear()
        if (!this.disposed && this.resolveConstructingRows()) this.modeDirty = true
        this._passSeenIds = new Set()
        if (!this.disposed && this.modeDirty && this.retryTimer === undefined) {
          this.scheduleReconcile()
      }
    }
  }

  /** Explicit bounded retry; automatic retries only cover transient failures. */
  async retryTakeover() {
    if (this.disposed) {
      return {
        ok: false,
        code: 'CURATOR_RUNTIME_DISPOSED',
        reason: 'runtime-disposed',
        error: 'context-curator: runtime is disposed; takeover cannot be retried',
        modes: this.snapshot().modes,
      }
    }
    this.clearTimer(this.retryTimer)
    this.retryTimer = undefined
    try {
      // bindModes() returns the raw in-flight promise (not the handled
      // background promise), so awaiting it observes the original failure.
      const result = await this.bindModes()
      if (this.disposed || result === null || result === undefined) {
        return {
          ok: false,
          code: 'CURATOR_RUNTIME_DISPOSED',
          reason: 'runtime-disposed',
          error: 'context-curator: runtime was disposed during takeover',
          modes: this.snapshot().modes,
        }
      }
      return { ok: true, modes: this.snapshot().modes }
    } catch (error) {
      return {
        ok: false,
        code: error?.code ?? null,
        reason: error?.reason ?? null,
        error: errorMessage(error),
        modes: this.snapshot().modes,
      }
    }
  }

  async teardown() {
    this.disposed = true
    // Set before the first await: an in-flight pass must not start another host
    // write from now on, and it must be able to tell that teardown owns the
    // restore of everything already written.
    this._disposing = true
    this.clearTimer(this.bindTimer)
    this.bindTimer = undefined
    this.clearTimer(this.retryTimer)
    this.retryTimer = undefined
    this.clearTimer(this.reconcileTimer)
    this.reconcileTimer = undefined
    // Distinguish a pass that is still running from one that failed on its own
    // bounded await: only the first leaves teardown with unfinished work.
    const waitOutcome = await this.waitForBindPass(this.teardownTimeoutMs ?? this.hostTimeoutMs)
    // From here on, a pass that settles later is late: it rolls back on its own
    // and records that, but never rewrites this teardown's verdict.
    this._teardownDone = true
    const pendingPass = waitOutcome.pending === true
    if (pendingPass) {
      this.reportWarning('teardown-bind-pending', {
        timeoutMs: this.hostTimeoutMs,
        activeUpdates: [...this._activeUpdates],
      })
    } else if (waitOutcome.error !== undefined) {
      // The pass failed and already rolled back or reported its leftovers; it is
      // not a teardown failure by itself.
      this.reportWarning('teardown-bind-failed', { error: errorMessage(waitOutcome.error) })
    }
    this._restoring = true
    this._presetBaselineDigests = this.capturePresetDigests(this.modeLoader)
    let rollback = null
    let unreleased = null
    let restoreError = null
    let rootDisposeError = null
    try {
      if (this.modeBindings.size > 0) {
        const ownedIds = [...this.modeBindings.keys()]
        try {
          rollback = await restoreLoadedPresets(
            this.modeLoader,
            this.modeBindings,
            (event, fields) => this.report(event, fields),
            {
              hostTimeoutMs: this.hostTimeoutMs,
              onUpdateStart: (id, digests) => this.beginOwnUpdate(id, digests),
              onUpdateEnd: id => this.endOwnUpdate(id),
            },
          )
          const restoredIds = new Set(Array.isArray(rollback?.restored) ? rollback.restored : [])
          const skipped = Array.isArray(rollback?.skipped) ? [...rollback.skipped] : []
          const failed = Array.isArray(rollback?.failed) ? [...rollback.failed] : []
          // Coverage check: every ownership record we asked to restore must
          // be accounted for as restored, skipped or failed. A loader/store
          // that cannot be inspected makes restoreLoadedPresets return empty
          // lists; those uncovered records are never a silent success.
          const accounted = new Set([...restoredIds, ...skipped, ...failed])
          const uncovered = ownedIds.filter(id => !accounted.has(id))
          if (restoredIds.size > 0) {
            this.modeBindings = new Map([...this.modeBindings].filter(([id]) => !restoredIds.has(id)))
          }
          // Skipped entries are still external content; retain the ownership
          // handle so teardown diagnostics and later recovery keep their evidence.
          unreleased = {
            skipped,
            failed,
            uncovered,
            entries: [...new Set([...failed, ...uncovered, ...skipped])],
          }
          this.report('teardown', {
            restored: [...restoredIds],
            skipped,
            failed,
            uncovered,
          })
          if (unreleased.entries.length > 0) {
            this.reportWarning('teardown-restore-incomplete', {
              unreleased: unreleased.entries,
              skipped,
              failed,
              uncovered,
            })
          }
        } catch (error) {
          // Enumeration/read/update threw outside restoreLoadedPresets'
          // per-entry handling. Fail the teardown structurally, keep every
          // ownership handle and still release the root engine below.
          restoreError = error
          rollback = { restored: [], skipped: [], failed: [], error: errorMessage(error) }
          unreleased = {
            skipped: [],
            failed: [],
            uncovered: ownedIds,
            entries: ownedIds,
            restoreError: errorMessage(error),
          }
          this.reportWarning('teardown-restore-exception', {
            error: errorMessage(error),
            unreleased: ownedIds,
          })
        }
      }
    } finally {
      // The root release and state cleanup run even when preset restore
      // throws; otherwise a residual root engine and _restoring=true leak.
      try {
        if (this.rootEngineFiber !== undefined) {
          const fiber = this.rootEngineFiber
          try {
            await this.disposeHostFiber(fiber, 'root fiber dispose')
            if (this.rootEngineFiber === fiber) {
              this.rootEngineFiber = undefined
              this.rootEngineActive = false
            }
          } catch (error) {
            rootDisposeError = error
            this.reportWarning('root-engine-dispose-failed', { error: errorMessage(error) })
          }
        }
      } finally {
        this._restoring = false
        this._ownUpdateIds.clear()
        this._ownUpdateDepth = 0
        this._presetBaselineDigests.clear()
        this._constructingRows.clear()
        this.refreshCapabilities()
      }
    }
    const activeUpdates = [...this._activeUpdates]
    // A pass that is still running, or a declaration update that was still in
    // flight when this teardown finished, can land after the restore. Reporting
    // ok:true there would claim a state this teardown never observed.
    const passUnfinished = pendingPass || activeUpdates.length > 0
    if (passUnfinished) {
      const prior = unreleased ?? { skipped: [], failed: [], uncovered: [], entries: [] }
      unreleased = {
        ...prior,
        entries: [...new Set([...(prior.entries ?? []), ...activeUpdates])],
        pendingPass,
        activeUpdates,
      }
    }
    const uncovered = unreleased?.uncovered ?? []
    const restoreFailed = restoreError !== null
      || (unreleased !== null && (unreleased.failed.length > 0 || uncovered.length > 0))
    const restoreIncomplete = unreleased !== null && unreleased.skipped.length > 0
    const rootFailed = rootDisposeError !== null
    if (restoreFailed || restoreIncomplete || rootFailed || passUnfinished) {
      const parts = []
      if (restoreError !== null) parts.push(`restore raised: ${errorMessage(restoreError)}`)
      if (unreleased !== null && (unreleased.failed.length > 0 || uncovered.length > 0)) {
        parts.push(`failed=[${unreleased.failed.join(', ')}] uncovered=[${uncovered.join(', ')}]`)
      }
      if (unreleased !== null && unreleased.skipped.length > 0) parts.push(`skipped=[${unreleased.skipped.join(', ')}]`)
      if (rootFailed) parts.push(`root-engine-dispose-failed: ${errorMessage(rootDisposeError)}`)
      if (passUnfinished) parts.push(`pass-pending=${pendingPass} active-updates=[${activeUpdates.join(', ')}]`)
      const ownedCount = unreleased?.entries?.length ?? 0
      const message = passUnfinished && !restoreFailed && !restoreIncomplete && !rootFailed
        ? `context-curator: teardown could not confirm the restored state: a takeover pass is `
          + (pendingPass ? 'still running' : 'still writing')
          + ` (active updates: ${activeUpdates.join(', ') || 'none'})`
        : restoreFailed || restoreIncomplete
        ? `context-curator: preset teardown left ${ownedCount} unreleased ownership record(s): ${parts.join('; ')}`
        : `context-curator: the root fallback engine could not be released: ${errorMessage(rootDisposeError)}`
      const code = passUnfinished && !restoreFailed && !restoreIncomplete && !rootFailed
        ? 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
        : restoreFailed
        ? 'CURATOR_TAKEOVER_ROLLBACK_FAILED'
        : restoreIncomplete
          ? 'CURATOR_TAKEOVER_ROLLBACK_INCOMPLETE'
          : 'CURATOR_TAKEOVER_UPDATE_FAILED'
      const reason = passUnfinished && !restoreFailed && !restoreIncomplete && !rootFailed
        ? 'teardown-pass-pending'
        : restoreFailed
        ? 'teardown-restore-failed'
        : restoreIncomplete
          ? 'teardown-restore-incomplete'
          : 'root-engine-dispose-failed'
      const phase = (restoreFailed || (passUnfinished && !restoreIncomplete && !rootFailed)) ? 'error' : 'degraded'
      this.modeState = {
        ...this.modeState,
        phase,
        complete: false,
        reason,
        error: message,
        errorCode: code,
        rollback,
        rollbackIncomplete: unreleased === null ? [] : [...unreleased.entries],
        ...(passUnfinished ? { pendingPass, activeUpdates } : {}),
        ...(rootFailed ? {
          rootEngineResidual: true,
          rootEngineDisposeError: errorMessage(rootDisposeError),
        } : {}),
      }
      this.health.set('modes', this.modeState)
      const aggregate = [
        ...(restoreError !== null ? [`restore: ${errorMessage(restoreError)}`] : []),
        ...(restoreFailed && restoreError === null
          ? [`restore: incomplete coverage ${[...(unreleased?.failed ?? []), ...uncovered].join(', ')}`]
          : []),
        ...(restoreIncomplete ? [`restore: skipped ${unreleased.skipped.join(', ')}`] : []),
        ...(rootFailed ? [`root: ${errorMessage(rootDisposeError)}`] : []),
        ...(passUnfinished
          ? [`pass: pending=${pendingPass} active-updates=[${activeUpdates.join(', ')}]`]
          : []),
      ]
      this.teardownResult = {
        ok: false,
        rollback,
        unreleased,
        ...(pendingPass ? { pendingPass: true } : {}),
        ...(activeUpdates.length > 0 ? { activeUpdates } : {}),
        ...(restoreError !== null ? { restoreError: errorMessage(restoreError) } : {}),
        ...(rootFailed ? {
          rootEngineError: errorMessage(rootDisposeError),
          rootEngineResidual: true,
        } : {}),
        errors: aggregate,
      }
      // Both failed/uncovered/skipped ownership and a residual root engine are
      // observable teardown failures, aggregated into one structured result.
      const error = new TakeoverError(code, reason, message, {
        rollback,
        unreleased,
        errors: aggregate,
      })
      if (restoreError !== null) error.cause = restoreError
      if (rootFailed) error.rootEngineError = rootDisposeError
      error.teardownResult = this.teardownResult
      throw error
    }
    this.teardownResult = {
      ok: true,
      rollback,
      unreleased,
    }
    this.health.clear()
    return this.teardownResult
  }
}

export default CuratorRuntime
