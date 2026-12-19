/**
 * Automatic context ownership for loaded agent presets.
 *
 * DSH has no multi-preset transaction. Takeover therefore uses a two-phase
 * protocol within the plugin's controllable boundary: validate the whole
 * loaded composition first (phase one), then update one declaration at a time
 * and verify each resulting revision (phase two). A failure never restores an
 * active-native original: declarations this module wrote (or an untouched
 * preflight original it was about to replace) are disarmed so native
 * compaction stays off while ownership remains recoverable. Only teardown
 * restores the original. A declaration that a third party replaced or mutated
 * is never overwritten. Host callbacks are awaited under a bounded deadline so
 * a stuck loader fiber can neither hang takeover forever nor hold ownership
 * indefinitely.
 *
 * The structural contract below is intentionally narrower than "any preset
 * shaped object". It is the shipped DSH 0.3.0-rc.2 preset shape. A mismatch is
 * an explicit compatibility error, not a reason to leave native compaction
 * running beside Curator.
 */

import { createHash } from 'node:crypto'

export const CURATOR_ENGINE = '@hchenx/dsh-context-curator/engine'
export const BASIC_ENGINE = '@deepseek-ai/dsh-compaction-basic'
export const PRUNER_ENGINE = '@deepseek-ai/dsh-compaction-tool-result-pruner'
export const IMAGE_ENGINE = '@deepseek-ai/dsh-compaction-image-offload'
export const COMMAND_ENGINE = '@deepseek-ai/dsh-command-compact'
export const PRESET_ENGINE = '@deepseek-ai/dsh-agent-preset'
export const NATIVE_BACKENDS = Object.freeze([BASIC_ENGINE, PRUNER_ENGINE, IMAGE_ENGINE])

const NATIVE_IDS = new Map([
  [BASIC_ENGINE, 'compaction-basic'],
  [PRUNER_ENGINE, 'tool-result-pruner'],
  [IMAGE_ENGINE, 'image-offload'],
])
const ROOT_ALLOWED_COMPACTION_NAMES = new Set([
  ...NATIVE_BACKENDS,
  CURATOR_ENGINE,
  COMMAND_ENGINE,
])

export class TakeoverError extends Error {
  constructor(code, reason, message, details = {}) {
    super(message)
    this.name = code === 'CURATOR_TAKEOVER_ROLLBACK_FAILED' ? 'TakeoverRollbackError' : 'TakeoverError'
    this.code = code
    this.reason = reason
    this.details = details
  }
}

function incompatible(reason, message, details = {}) {
  return new TakeoverError('CURATOR_TAKEOVER_INCOMPATIBLE', reason, message, details)
}

/** Host callbacks that can hang a takeover forever are bounded by this deadline. */
const HOST_TIMEOUT_MS = 5000

function hostTimeout(operation, timeoutMs) {
  return new TakeoverError(
    'CURATOR_TAKEOVER_UPDATE_FAILED',
    'host-timeout',
    `context-curator: the host did not settle ${operation} within ${timeoutMs}ms`,
    { operation, timeoutMs },
  )
}

/**
 * Await one host callback under a bounded deadline. DSH's loader and Include
 * tree are cooperative: a fiber that never settles would otherwise hang the
 * takeover forever and keep `_binding` occupied. A callback that settles after
 * the deadline is detached so its late rejection cannot surface as an unhandled
 * rejection once the operation has already failed.
 */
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

/** Fingerprint of a live declaration, or null when the loader cannot be read. */
function liveDigestOf(loader, id) {
  try {
    return fingerprint(findEntry(loader, id)?.options?.config)
  } catch {
    return null
  }
}

/** Stable, cycle-safe fingerprint used to detect in-place third-party edits. */
export function fingerprint(value) {
  const seen = new WeakSet()
  const encode = input => {
    if (input === null) return 'null'
    const type = typeof input
    if (type === 'string') return JSON.stringify(input)
    if (type === 'number' || type === 'boolean') return String(input)
    if (type === 'undefined') return 'undefined'
    if (type === 'bigint') return `bigint:${String(input)}`
    if (type === 'symbol') return `symbol:${String(input)}`
    if (type === 'function') return `function:${String(input)}`
    if (seen.has(input)) return 'circular'
    seen.add(input)
    try {
      if (Array.isArray(input)) return `[${input.map(encode).join(',')}]`
      const stringKeys = Object.keys(input).sort()
      const symbolKeys = Object.getOwnPropertySymbols(input)
        .filter(symbol => Object.prototype.propertyIsEnumerable.call(input, symbol))
        .map(symbol => `symbol:${String(symbol)}`)
        .sort()
      const keys = [...stringKeys, ...symbolKeys]
      return `{${keys.map(key => {
        let child
        if (typeof key === 'symbol') child = input[key]
        else {
          // Avoid invoking accessors that could have side effects.
          const descriptor = Object.getOwnPropertyDescriptor(input, key)
          child = descriptor !== undefined && 'value' in descriptor ? descriptor.value : '<accessor>'
        }
        return `${typeof key === 'symbol' ? String(key) : JSON.stringify(key)}:${encode(child)}`
      }).join(',')}}`
    } finally {
      seen.delete(input)
    }
  }
  return createHash('sha256').update(encode(value)).digest('hex')
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertRow(row, where) {
  if (!isRecord(row)) throw incompatible('malformed-preset-row', `${where} is not an object`)
  if (typeof row.name !== 'string' || row.name.length === 0) {
    throw incompatible('malformed-preset-row', `${where} has no plugin name`)
  }
  if (row.group === true) {
    if (row.name !== 'cordis:group' || !Array.isArray(row.config)) {
      throw incompatible('malformed-group', `${where} is not a supported cordis group`)
    }
    for (let index = 0; index < row.config.length; index += 1) {
      assertRow(row.config[index], `${where}.config[${index}]`)
    }
  } else if (row.group !== undefined && row.group !== false) {
    throw incompatible('malformed-preset-row', `${where} has an unsupported group marker`)
  }
}

function isCompactionGroup(row) {
  return isRecord(row) && row.group === true
    && (row.isolate?.compaction === true || (Array.isArray(row.config) && row.config.some(child => (
      child?.name === BASIC_ENGINE || child?.name === CURATOR_ENGINE
    ))))
}

function walkRows(rows, visit) {
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    visit(row)
    if (row?.group === true && Array.isArray(row.config)) {
      walkRows(row.config, visit)
    }
  }
}

function rowSet(rows, found = new Set()) {
  for (const row of rows) {
    if (!isRecord(row)) continue
    found.add(row)
    if (row.group === true && Array.isArray(row.config)) rowSet(row.config, found)
  }
  return found
}

function planCompactionGroup(group, topLevelIndex) {
  if (group.id !== 'compaction' || group.name !== 'cordis:group' || group.group !== true
    || Array.isArray(group.config) === false || group.isolate?.compaction !== true) {
    throw incompatible('unsupported-compaction-group', 'the compaction group does not match the verified DSH 0.3.0-rc.2 shape')
  }
  if (group.disabled === true) {
    return { state: 'inactive', changed: false, reason: 'compaction-group-disabled' }
  }
  if (group.disabled !== undefined) {
    throw incompatible('conditional-compaction-group', 'the compaction group enablement is conditional and cannot be verified')
  }

  let basicIndex = -1
  let curatorIndex = -1
  let basicDisabled = false
  let changed = false
  const nextChildren = group.config.slice()

  for (let index = 0; index < group.config.length; index += 1) {
    const row = group.config[index]
    if (row.group === true) {
      // A nested group inside the isolated compaction realm can provide a
      // second backend. The shipped host has none; refuse rather than guess.
      if (row.disabled !== true) {
        throw incompatible('unexpected-compaction-row', 'a group inside the compaction realm may provide another backend')
      }
      continue
    }
    if (row.name === BASIC_ENGINE) {
      if (row.id !== 'compaction-basic' || basicIndex !== -1) {
        throw incompatible('unexpected-compaction-provider', 'the basic provider has an unexpected id or appears twice')
      }
      basicIndex = index
      if (row.disabled === true) {
        basicDisabled = true
      } else if (row.disabled !== undefined) {
        throw incompatible('conditional-compaction-provider', 'the basic provider has conditional enablement')
      }
      continue
    }
    if (row.name === CURATOR_ENGINE) {
      if (row.id !== 'curator-compaction' || curatorIndex !== -1) {
        throw incompatible('unexpected-curator-provider', 'the curator provider has an unexpected id or appears twice')
      }
      curatorIndex = index
      if (row.disabled !== undefined) {
        throw incompatible('conditional-curator-provider', 'the curator provider has conditional enablement')
      }
      continue
    }
    // BASIC was consumed above, so only the remaining native mutators can
    // reach this check.
    if (row.name === PRUNER_ENGINE || row.name === IMAGE_ENGINE) {
      const expectedId = NATIVE_IDS.get(row.name)
      if (row.id !== expectedId) {
        throw incompatible('unexpected-native-mutator', `native mutator ${row.name} has an unexpected id`)
      }
      if (row.disabled === undefined || row.disabled === false) {
        nextChildren[index] = { ...row, disabled: true }
        changed = true
      } else if (row.disabled !== true) {
        throw incompatible('conditional-native-mutator', `native mutator ${row.name} has conditional enablement`)
      }
      continue
    }
    if (row.name === COMMAND_ENGINE && row.id === 'command-compact') continue
    if (row.disabled === true) continue
    throw incompatible('unexpected-compaction-row', `unexpected active plugin ${row.name} inside the isolated compaction realm`)
  }

  if (curatorIndex !== -1) {
    if (basicIndex !== -1) {
      throw incompatible('mixed-compaction-providers', 'a preset declares both the native provider and Curator')
    }
    // A preset that already names Curator can still carry active native
    // pruner/image-offload rows. Their disables were computed above and must
    // be published instead of being dropped (which would never converge).
    return changed
      ? { state: 'already-owned', changed: true, topLevelIndex, index: curatorIndex, nextChildren }
      : { state: 'already-owned', changed: false, topLevelIndex, index: curatorIndex }
  }
  if (basicIndex === -1) {
    throw incompatible('missing-compaction-provider', 'the compaction group has no recognised compaction provider')
  }
  if (basicDisabled) {
    // A deliberately disabled compaction realm has nothing to take over. Do
    // not silently resurrect or rewrite the disabled provider, but still
    // publish the disables computed for active native mutators so repeated
    // binding reaches a fixed point and no native pruner/image-offload remains.
    return changed
      ? { state: 'inactive', changed: true, reason: 'native-backend-disabled', topLevelIndex, index: basicIndex, nextChildren }
      : { state: 'inactive', changed: false, reason: 'native-backend-disabled' }
  }

  // Replace at the same position so command ordering in the group stays
  // stable. Native pruner config is preserved while disabled.
  nextChildren[basicIndex] = { id: 'curator-compaction', name: CURATOR_ENGINE }
  changed = true
  return { state: 'unmodified', changed, topLevelIndex, index: basicIndex, nextChildren }
}

/**
 * Pure plan for one preset declaration. `config` and its nested objects are
 * never mutated. Incompatible declarations throw instead of returning a
 * partial result.
 */
export function planPresetConfig(config) {
  if (!isRecord(config) || typeof config.id !== 'string' || config.id.length === 0
    || !Array.isArray(config.plugins)) {
    throw incompatible('malformed-preset-config', 'the agent preset declaration has no id/plugins array')
  }
  for (let index = 0; index < config.plugins.length; index += 1) {
    assertRow(config.plugins[index], `plugins[${index}]`)
  }

  let groupIndex = -1
  let group
  for (let index = 0; index < config.plugins.length; index += 1) {
    const row = config.plugins[index]
    if (!isCompactionGroup(row)) continue
    if (groupIndex !== -1) {
      throw incompatible('multiple-compaction-groups', 'a preset declares more than one compaction group')
    }
    groupIndex = index
    group = row
  }
  if (groupIndex === -1) {
    // A preset without a compaction group is a different composition. Claiming
    // it as managed would hide that it has no Curator provider.
    throw incompatible('missing-compaction-group', 'the preset has no recognised compaction group')
  }

  // Native or Curator providers outside the one recognised group would remain
  // active after the edit. Refuse the whole preset before touching anything.
  const insideGroup = rowSet(group.config)
  const nestedCandidates = []
  walkRows(config.plugins, row => {
    if (!isRecord(row) || row.group === true) return
    if (NATIVE_BACKENDS.includes(row.name) || row.name === CURATOR_ENGINE) {
      if (insideGroup.has(row)) return
      throw incompatible('provider-outside-compaction-group', `provider ${row.name} is outside the verified compaction group`)
    }
  })
  walkRows(config.plugins, row => {
    if (row === group || !isCompactionGroup(row)) return
    if (insideGroup.has(row)) nestedCandidates.push(row)
    else if (row.group === true) {
      // A second, mostly shaped compaction group elsewhere in the preset.
      throw incompatible('multiple-compaction-groups', 'a preset declares a second compaction-like group')
    }
  })
  if (nestedCandidates.length > 0) {
    throw incompatible('nested-compaction-group', 'a compaction group is nested inside another group')
  }

  const planned = planCompactionGroup(group, groupIndex)
  if (!planned.changed) {
    return {
      state: planned.state,
      changed: false,
      config,
      presetId: config.id,
      reason: planned.reason,
    }
  }
  const plugins = config.plugins.slice()
  plugins[groupIndex] = { ...group, config: planned.nextChildren }
  return {
    state: planned.state,
    changed: true,
    config: { ...config, plugins },
    presetId: config.id,
    ...(planned.reason === undefined ? {} : { reason: planned.reason }),
  }
}

/** Structurally share unrelated config while replacing preset compressors. */
export function bindPresetConfig(config) {
  const plan = planPresetConfig(config)
  return { config: plan.config, changed: plan.changed, state: plan.state }
}

/**
 * Fail-closed variant of a preset declaration: disable every native context
 * backend wherever it appears, without requiring the strict takeover shape and
 * without removing or rewriting any other row. This is deliberately tolerant:
 * after a failed takeover the runtime must be able to leave no active native
 * compaction behind even for a declaration it could not fully understand.
 */
export function disarmPresetConfig(config) {
  if (!isRecord(config) || !Array.isArray(config.plugins)) {
    return { config, changed: false, native: [] }
  }
  const native = new Set()
  const walk = rows => {
    let changed = false
    const next = rows.map(row => {
      if (!isRecord(row)) return row
      let result = row
      // Only a real cordis group carries child plugin rows. A normal plugin's
      // config array is its own data (tool lists, allowed paths, ...) and must
      // never be rewritten into plugin declarations.
      if (row.group === true && Array.isArray(row.config)) {
        const children = walk(row.config)
        if (children.changed) {
          result = { ...result, config: children.rows }
          changed = true
        }
      }
      if (NATIVE_BACKENDS.includes(result.name) && result.disabled !== true) {
        native.add(result.name)
        result = { ...result, disabled: true }
        changed = true
      }
      return result
    })
    return { rows: changed ? next : rows, changed }
  }
  const walked = walk(config.plugins)
  if (!walked.changed) return { config, changed: false, native: [] }
  return {
    config: { ...config, plugins: walked.rows },
    changed: true,
    native: [...native].sort(),
  }
}

function assertLoader(loader) {
  const problems = []
  if (loader === null || loader === undefined || (typeof loader !== 'object' && typeof loader !== 'function')) {
    problems.push('loader is missing')
  } else {
    if (typeof loader.await !== 'function') problems.push('loader.await is missing')
    if (typeof loader.update !== 'function') problems.push('loader.update is missing')
    if (!isRecord(loader.store)) problems.push('loader.store is missing')
  }
  if (problems.length > 0) {
    throw new TakeoverError(
      'CURATOR_TAKEOVER_UNSUPPORTED',
      'unsupported-loader',
      `context-curator: unsupported DSH loader (${problems.join(', ')})`,
      { problems },
    )
  }
}

function loaderEntries(loader) {
  if (typeof loader?.entries === 'function') return [...loader.entries()]
  return Object.values(loader?.store ?? {})
}

/**
 * Teardown abort gate. A runtime that is already being disposed must not start
 * another declaration write: the last such write could land after teardown
 * restored the original and leave a Curator-owned declaration in an unloaded
 * host. Every write site consults this immediately before dispatching, so at
 * most an already-dispatched host update can still settle; the caller's own
 * rollback path restores exactly that write.
 */
function assertNotAborted(options) {
  if (typeof options?.abort === 'function' && options.abort() === true) {
    throw new TakeoverError(
      'CURATOR_TAKEOVER_ABORTED',
      'runtime-disposed',
      'context-curator: takeover aborted because the runtime is being torn down',
      { aborted: true },
    )
  }
}

export function entryKey(entry) {
  try {
    if (typeof entry?.id === 'string' && entry.id.length > 0) return entry.id
  } catch {
    // A detached test double may not implement the Loader id getter.
  }
  return entry?.options?.id
}

export function findEntry(loader, id) {
  if (typeof loader?.resolve === 'function') {
    try {
      const entry = loader.resolve(id)
      if (entry !== undefined) return entry
    } catch {
      // The entry may live in a plain store-backed test double.
    }
  }
  return loaderEntries(loader).find(entry => entryKey(entry) === id)
}

/** Wait for the owning Include tree (when present) to apply the edit. */
async function settleEntry(loader, id, options = {}) {
  const settle = run => withHostDeadline(run, {
    operation: 'loader.await',
    timeoutMs: options.hostTimeoutMs,
  })
  if (typeof loader?.await === 'function') await settle(() => loader.await())
  const entry = findEntry(loader, id)
  const tree = entry?.parent?.tree
  if (tree !== undefined && typeof tree.flush === 'function') {
    await withHostDeadline(() => tree.flush(), {
      operation: 'tree.flush',
      timeoutMs: options.hostTimeoutMs,
    })
  }
  if (typeof loader?.await === 'function') await settle(() => loader.await())
  return findEntry(loader, id)
}

function presetEntries(loader) {
  const entries = []
  for (const entry of loaderEntries(loader)) {
    if (entry?.options?.name !== PRESET_ENGINE) continue
    if (!isRecord(entry.options) || typeof entry.options.id !== 'string'
      || !isRecord(entry.options.config)) {
      throw incompatible('malformed-preset-entry', `loader entry ${String(entry?.id ?? entry?.options?.id)} carries a malformed agent preset`)
    }
    let disabled
    try {
      disabled = entry.disabled !== undefined ? Boolean(entry.disabled) : entry.options.disabled === true
    } catch (error) {
      throw incompatible('conditional-preset-entry', `cannot evaluate enablement of preset entry ${entryKey(entry)}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (disabled) continue
    entries.push(entry)
  }
  return entries
}

/**
 * All-or-nothing preflight of every loaded preset declaration. `baselines`
 * carries declarations this runtime already owns; when the live declaration is
 * the fail-closed edit it wrote, planning uses the remembered pre-takeover
 * original so a retry never has to re-enable native compaction first.
 */
export function planLoadedPresets(loader, baselines = new Map()) {
  assertLoader(loader)
  const plans = []
  const seenPresetIds = new Set()
  for (const entry of presetEntries(loader)) {
    const entryId = entryKey(entry)
    const live = entry.options.config
    const liveDigest = fingerprint(live)
    const saved = baselines instanceof Map ? baselines.get(entryId) : undefined
    let alreadyCurator = false
    try {
      const livePlan = planPresetConfig(live)
      alreadyCurator = livePlan.changed === false && livePlan.state === 'already-owned'
    } catch {
      // Incompatible declarations are reported by the plan below.
    }
    let original = live
    if (saved !== undefined && !alreadyCurator && liveDigest === saved.appliedDigest
      && fingerprint(saved.original) === saved.originalDigest) {
      original = saved.original
    }
    let plan
    try {
      plan = planPresetConfig(original)
    } catch (error) {
      if (error instanceof TakeoverError) {
        error.details = { ...error.details, entry: entryId, preset: typeof live?.id === 'string' ? live.id : null }
      }
      throw error
    }
    if (seenPresetIds.has(plan.presetId)) {
      throw incompatible('duplicate-preset-id', `duplicate loaded preset id ${plan.presetId}`, { entry: entryId })
    }
    seenPresetIds.add(plan.presetId)
    plans.push({
      ...plan,
      entryId,
      original,
      originalDigest: plan.changed || original !== live ? fingerprint(original) : liveDigest,
      liveDigest,
      applied: plan.config,
      appliedDigest: fingerprint(plan.config),
    })
  }
  return plans
}

/**
 * Disarm every safely writable loaded preset declaration. This is the
 * fail-closed companion to planning: it never writes the original active-native
 * declaration back and never overwrites third-party content or a declaration
 * this runtime no longer owns. Successful writes are registered as owned
 * bindings whose `original` is still restorable by teardown. `uninspectable`
 * marks a loader that could not even be enumerated, which callers must treat as
 * "fail-closed not proven" rather than success.
 */
export async function disarmLoadedPresets(loader, report = () => {}, options = {}) {
  const result = { bindings: new Map(), disarmed: [], skipped: [], failed: [], uninspectable: false }
  if (loader === undefined || loader === null || typeof loader.update !== 'function'
    || !isRecord(loader.store)) {
    // A loader without the shape needed to enumerate is indistinguishable from
    // one that failed to enumerate: neither can prove fail-closed. Reporting it
    // keeps callers from reading the empty result as "nothing to disarm".
    result.uninspectable = true
    report('mode-disarm-failed', { reason: 'loader-unavailable' })
    return result
  }
  const existing = options.bindings instanceof Map ? options.bindings : new Map()
  const skip = options.skip instanceof Set ? options.skip : new Set(options.skip ?? [])
  let entries
  try {
    entries = loaderEntries(loader)
  } catch (error) {
    // Fail-closed cannot be proven when the loader cannot be enumerated. Report
    // it and mark the result uninspectable instead of returning a silently
    // empty (ostensibly clean) result that callers might read as success.
    result.uninspectable = true
    report('mode-disarm-failed', {
      reason: 'entries-unavailable',
      error: error instanceof Error ? error.message : String(error),
    })
    return result
  }
  for (const entry of entries) {
    if (entry?.options?.name !== PRESET_ENGINE) continue
    const id = entryKey(entry)
    if (typeof id !== 'string' || id.length === 0) continue
    let disabled
    try {
      disabled = entry.disabled !== undefined ? Boolean(entry.disabled) : entry.options?.disabled === true
    } catch {
      disabled = false
    }
    if (disabled) continue
    if (skip.has(id)) {
      result.skipped.push(id)
      report('mode-disarm-skipped', { entry: id, reason: 'declared-external-conflict' })
      continue
    }
    const live = entry.options?.config
    if (!isRecord(live)) continue
    const liveDigest = fingerprint(live)
    const saved = existing.get(id)
    if (saved !== undefined && liveDigest !== saved.appliedDigest) {
      result.skipped.push(id)
      report('mode-disarm-skipped', { entry: id, reason: 'declaration-not-own-exact-content' })
      continue
    }
    // Disarm only what is actually active in the live declaration. A Curator
    // owned declaration already has every native backend disabled and must not
    // be replaced by the disarmed form of its remembered original.
    const target = disarmPresetConfig(live)
    const targetDigest = fingerprint(target.config)
    if (!target.changed || liveDigest === targetDigest) continue
    if (saved !== undefined && fingerprint(saved.original) !== saved.originalDigest) {
      result.failed.push(id)
      report('mode-disarm-failed', { entry: id, reason: 'original-declaration-changed' })
      continue
    }
    const makeBinding = () => saved !== undefined ? saved : {
      original: live,
      originalDigest: liveDigest,
      entryId: id,
      presetId: typeof live?.id === 'string' ? live.id : null,
    }
    assertNotAborted(options)
    options.onUpdateStart?.(id, [liveDigest, targetDigest])
    try {
      await withHostDeadline(() => loader.update(id, { config: target.config }), {
        operation: 'loader.update',
        timeoutMs: options.hostTimeoutMs,
      })
      const applied = await settleEntry(loader, id, options)
      if (fingerprint(applied?.options?.config) !== targetDigest) {
        throw new Error('loader did not retain the fail-closed declaration content')
      }
      const binding = makeBinding()
      binding.applied = target.config
      binding.appliedDigest = targetDigest
      result.bindings.set(id, binding)
      // Publish ownership immediately: a teardown that begins while this pass
      // is still running must be able to restore this exact edit.
      options.onBinding?.(id, binding)
      result.disarmed.push(id)
      report('mode-disarmed', { entry: id })
    } catch (error) {
      // The loader may be unenumerable here; a null digest is never treated as
      // the expected content, so the entry stays an explicit failure.
      const after = liveDigestOf(loader, id)
      if (after !== null && after === targetDigest) {
        const binding = makeBinding()
        binding.applied = target.config
        binding.appliedDigest = targetDigest
        result.bindings.set(id, binding)
        options.onBinding?.(id, binding)
        result.disarmed.push(id)
        report('mode-disarmed', { entry: id })
      } else {
        result.failed.push(id)
        report('mode-disarm-failed', {
          entry: id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      options.onUpdateEnd?.(id)
    }
  }
  return result
}

async function rollbackApplied(loader, bindings, report = () => {}, options = {}) {
  const reportResult = { disarmed: [], skipped: [], failed: [] }
  const entries = [...bindings.entries()].reverse()
  for (const [id, saved] of entries) {
    const entry = findEntry(loader, id)
    const current = entry?.options?.config
    // DSH's Include tree may publish a deep-equal clone after applying an
    // update. Ownership is therefore the canonical declaration digest, not
    // raw reference identity; any third-party content change still mismatches.
    if (fingerprint(current) !== saved.appliedDigest) {
      reportResult.skipped.push(id)
      report('mode-disarm-skipped', { entry: id, reason: 'declaration-not-own-exact-content' })
      continue
    }
    if (fingerprint(saved.original) !== saved.originalDigest) {
      reportResult.failed.push(id)
      report('mode-disarm-failed', { entry: id, reason: 'original-declaration-changed' })
      continue
    }
    const target = disarmPresetConfig(saved.original)
    const targetDigest = fingerprint(target.config)
    if (targetDigest === saved.appliedDigest) {
      reportResult.disarmed.push(id)
      continue
    }
    options.onUpdateStart?.(id, [saved.appliedDigest, targetDigest])
    try {
      await withHostDeadline(() => loader.update(id, { config: target.config }), {
        operation: 'loader.update',
        timeoutMs: options.hostTimeoutMs,
      })
      const disarmedEntry = await settleEntry(loader, id, options)
      if (fingerprint(disarmedEntry?.options?.config) !== targetDigest) {
        throw new Error('loader did not install the fail-closed declaration content')
      }
      saved.applied = target.config
      saved.appliedDigest = targetDigest
      options.onBinding?.(id, saved)
      reportResult.disarmed.push(id)
      report('mode-disarmed', { entry: id })
    } catch (error) {
      const after = liveDigestOf(loader, id)
      if (after !== null && after === targetDigest) {
        // The host may have installed the declaration before reporting an
        // error. The postcondition is what matters; own that exact content.
        saved.applied = target.config
        saved.appliedDigest = targetDigest
        options.onBinding?.(id, saved)
        reportResult.disarmed.push(id)
        report('mode-disarmed', { entry: id })
      } else {
        reportResult.failed.push(id)
        report('mode-disarm-failed', {
          entry: id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      options.onUpdateEnd?.(id)
    }
  }
  return reportResult
}

/**
 * Content-free scan of every enabled preset declaration for native compaction
 * backends that would still run. Returns null when the loader cannot be
 * inspected, which callers must treat as "not verified fail-closed".
 */
function scanPresetNativeResiduals(loader) {
  let entries
  try {
    entries = loaderEntries(loader)
  } catch {
    return null
  }
  const residual = []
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
        residual.push({
          entry: entryKey(entry),
          preset: typeof live?.id === 'string' ? live.id : null,
          native: disarmed.native,
        })
      }
    } catch {
      return null
    }
  }
  return residual
}

/**
 * Bind every loaded preset, or none. `options.snapshot` and `options.verify`
 * let the runtime audit the host's newly mounted preset revisions.
 */
export async function bindLoadedPresetsDetailed(loader, report = () => {}, options = {}) {
  assertLoader(loader)
  await withHostDeadline(() => loader.await(), {
    operation: 'loader.await',
    timeoutMs: options.hostTimeoutMs,
  })
  const plans = planLoadedPresets(loader, options.baselines)
  const bindings = new Map()
  const coverage = []
  const disarmedOnly = []
  let appliedCount = 0

  for (const plan of plans) {
    if (!plan.changed) {
      coverage.push({
        entry: plan.entryId,
        preset: plan.presetId,
        state: plan.state === 'already-owned' ? 'external-curator' : 'inactive',
        reason: plan.reason,
      })
      continue
    }
    const appliedState = plan.state === 'already-owned'
      ? 'external-curator'
      : plan.state === 'inactive' ? 'inactive' : 'curator'
    // A remembered baseline can name an original whose already-disarmed edit
    // is the live content. There is nothing to write; report the true state.
    if (plan.appliedDigest === plan.liveDigest) {
      if (appliedState === 'inactive') {
        disarmedOnly.push(plan.entryId)
        // Hand the remembered ownership back to callers that supplied it:
        // runtime rounds replace/merge modeBindings from result.bindings, and
        // teardown must still be able to restore the original native mutators.
        const saved = options.baselines instanceof Map ? options.baselines.get(plan.entryId) : undefined
        if (saved !== undefined && saved.originalDigest === plan.originalDigest
          && saved.appliedDigest === plan.appliedDigest) {
          bindings.set(plan.entryId, { ...saved, disarmOnly: true })
        }
      }
      coverage.push({
        entry: plan.entryId,
        preset: plan.presetId,
        state: appliedState,
        ...(plan.reason === undefined ? {} : { reason: plan.reason }),
      })
      continue
    }
    // The snapshot hook runs inside the all-or-nothing region: earlier plans in
    // this pass may already be written, so a throwing hook must still converge
    // through the rollback path below instead of escaping with nothing reported.
    let before
    let updateAttempted = false
    try {
      before = options.snapshot === undefined ? undefined : options.snapshot(plan)
      const live = findEntry(loader, plan.entryId)?.options?.config
      if (fingerprint(live) !== plan.liveDigest) {
        const conflict = new Error(
          `preset declaration ${plan.entryId} changed after preflight and will not be overwritten`,
        )
        conflict.code = 'CURATOR_TAKEOVER_CONFLICT'
        throw conflict
      }
      assertNotAborted(options)
      updateAttempted = true
      options.onUpdateStart?.(plan.entryId, [plan.liveDigest, plan.appliedDigest])
      let ownUpdateActive = true
      try {
        await withHostDeadline(() => loader.update(plan.entryId, { config: plan.applied }), {
          operation: 'loader.update',
          timeoutMs: options.hostTimeoutMs,
        })
        const appliedEntry = await settleEntry(loader, plan.entryId, options)
        if (fingerprint(appliedEntry?.options?.config) !== plan.appliedDigest) {
          throw new Error('loader did not retain the applied declaration content')
        }
        // The synchronous update events are ours; stop ignoring this id before
        // verification awaits host work. Third-party loader events for the same
        // entry during that window must remain visible as dirtiness/conflict.
        options.onUpdateEnd?.(plan.entryId)
        ownUpdateActive = false
        if (options.verify !== undefined) {
          await withHostDeadline(() => options.verify(plan, before), {
            operation: 'options.verify',
            timeoutMs: options.hostTimeoutMs,
          })
        }
        const verifiedEntry = findEntry(loader, plan.entryId)
        if (fingerprint(verifiedEntry?.options?.config) !== plan.appliedDigest) {
          const conflict = new Error(
            `preset declaration ${plan.entryId} was modified during verification; refusing to overwrite the external change`,
          )
          conflict.code = 'CURATOR_TAKEOVER_CONFLICT'
          throw conflict
        }
      } finally {
        if (ownUpdateActive) options.onUpdateEnd?.(plan.entryId)
      }
    } catch (error) {
      // A failed takeover must leave no active native compaction behind. Only
      // declarations this call wrote, and still-exact preflight originals that
      // this call was about to write, are disarmed; third-party content is
      // never rewritten.
      // The loader may be unenumerable inside this catch; a null digest is
      // treated as an unverifiable declaration, never as owned content.
      const failedDigest = liveDigestOf(loader, plan.entryId)
      const conflict = error?.code === 'CURATOR_TAKEOVER_CONFLICT'
      if (updateAttempted && failedDigest === plan.appliedDigest) {
        bindings.set(plan.entryId, {
          original: plan.original,
          originalDigest: plan.originalDigest,
          applied: plan.applied,
          appliedDigest: plan.appliedDigest,
          entryId: plan.entryId,
          presetId: plan.presetId,
          ...(appliedState === 'inactive' ? { disarmOnly: true } : {}),
        })
        options.onBinding?.(plan.entryId, bindings.get(plan.entryId))
      }
      const disarmCandidates = new Map(bindings)
      if (updateAttempted && failedDigest === plan.originalDigest && !bindings.has(plan.entryId)) {
        disarmCandidates.set(plan.entryId, {
          original: plan.original,
          originalDigest: plan.originalDigest,
          applied: plan.original,
          appliedDigest: plan.originalDigest,
          entryId: plan.entryId,
          presetId: plan.presetId,
          ...(appliedState === 'inactive' ? { disarmOnly: true } : {}),
        })
      }
      // A declaration a third party replaced before this call wrote anything
      // is an external modification too: reporting it lets the caller's
      // fail-closed sweep skip it instead of rewriting third-party content.
      const externallyModified = (updateAttempted || conflict)
        && failedDigest !== plan.appliedDigest
        && failedDigest !== plan.originalDigest
        && failedDigest !== plan.liveDigest
        ? [plan.entryId]
        : []
      const rollback = await rollbackApplied(loader, disarmCandidates, report, options)
      const ownedNow = new Map(bindings)
      for (const id of rollback.disarmed) {
        const saved = disarmCandidates.get(id)
        if (saved !== undefined) ownedNow.set(id, saved)
      }
      const leftovers = new Map()
      for (const id of [...rollback.failed, ...rollback.skipped]) {
        // Only a declaration this call actually wrote is ownership. A preflight
        // original that was skipped or whose disarm failed still holds its
        // original content, so there is nothing for teardown to restore and no
        // ownership to hand back — claiming it would make the runtime believe it
        // owns a declaration it never wrote.
        const saved = bindings.get(id)
        if (saved !== undefined) leftovers.set(id, saved)
      }
      const cause = error instanceof Error ? error.message : String(error)
      const causeIsTimeout = error?.reason === 'host-timeout'
      const incompleteRollback = rollback.failed.length > 0 || rollback.skipped.length > 0
      // failClosed describes the actual resulting state of every loaded preset
      // declaration, not merely whether rollback reported success. A conflict
      // before any write can leave a third-party declaration with active native
      // compaction untouched, which is not fail-closed.
      const residualNative = scanPresetNativeResiduals(loader)
      const failClosed = residualNative !== null && residualNative.length === 0
      const residualNote = failClosed
        ? ''
        : residualNative === null
          ? '; fail-closed state could not be verified (declarations uninspectable)'
          : `; native compaction is still active in ${residualNative.map(item => `${item.entry}(${item.native.join('+')})`).join(', ')}`
      const wrapped = new TakeoverError(
        incompleteRollback ? 'CURATOR_TAKEOVER_ROLLBACK_FAILED' : 'CURATOR_TAKEOVER_UPDATE_FAILED',
        incompleteRollback
          ? 'rollback-incomplete'
          : conflict ? 'declaration-changed-during-takeover'
            : causeIsTimeout ? 'host-timeout'
              : 'apply-failed-disarmed',
        `context-curator: preset takeover failed for ${plan.entryId}: ${cause}`
          + (incompleteRollback
            ? `; fail-closed disarm incomplete (skipped: ${rollback.skipped.join(', ') || 'none'}; failed: ${rollback.failed.join(', ') || 'none'})`
            : '')
          + residualNote,
        {
          entry: plan.entryId,
          preset: plan.presetId,
          rollback: rollback,
          cause,
          originalDigest: plan.originalDigest,
          appliedDigest: plan.appliedDigest,
          failClosed,
          residualNative: residualNative ?? [],
          residualInspection: residualNative !== null,
          ...(causeIsTimeout ? {
            operation: error?.details?.operation ?? null,
            timeoutMs: error?.details?.timeoutMs ?? null,
          } : {}),
        },
      )
      wrapped.leftovers = leftovers
      wrapped.bindings = ownedNow
      wrapped.cause = error
      wrapped.residualNative = residualNative
      if (error?.details?.aborted === true) {
        // Keep the abort identity: this is an unload, not a provider failure.
        // The runtime must not schedule a retry or a fail-closed sweep for it,
        // and it decides on its own whether teardown still owns the restore.
        wrapped.code = 'CURATOR_TAKEOVER_ABORTED'
        wrapped.reason = 'runtime-disposed'
        wrapped.details = { ...wrapped.details, aborted: true }
      }
      if (externallyModified.length > 0) wrapped.externallyModified = externallyModified
      report('mode-bind-failed', {
        entry: plan.entryId,
        failClosed,
        error: cause,
      })
      throw wrapped
    }
    if (appliedState === 'inactive') {
      // The native provider is deliberately disabled and no Curator engine was
      // installed. Active native mutators were still rewritten, so the exact
      // original stays tracked as an owner binding that teardown can restore.
      // `disarmOnly` keeps this from being reported as a Curator takeover.
      disarmedOnly.push(plan.entryId)
      bindings.set(plan.entryId, {
        original: plan.original,
        originalDigest: plan.originalDigest,
        applied: plan.applied,
        appliedDigest: plan.appliedDigest,
        entryId: plan.entryId,
        presetId: plan.presetId,
        disarmOnly: true,
      })
      options.onBinding?.(plan.entryId, bindings.get(plan.entryId))
      appliedCount += 1
    } else {
      bindings.set(plan.entryId, {
        original: plan.original,
        originalDigest: plan.originalDigest,
        applied: plan.applied,
        appliedDigest: plan.appliedDigest,
        entryId: plan.entryId,
        presetId: plan.presetId,
      })
      options.onBinding?.(plan.entryId, bindings.get(plan.entryId))
      appliedCount += 1
    }
    coverage.push({
      entry: plan.entryId,
      preset: plan.presetId,
      state: appliedState,
      ...(plan.reason === undefined ? {} : { reason: plan.reason }),
    })
    report('mode-bound', { entry: plan.entryId, preset: plan.presetId })
  }

  return {
    bindings,
    coverage,
    disarmedOnly,
    loaded: plans.length,
    applied: appliedCount,
    alreadyOwned: coverage.filter(item => item.state === 'external-curator').length,
    inactive: coverage.filter(item => item.state === 'inactive').length,
  }
}

/** Update every loaded preset that still names a shipped context mutator. */
export async function bindLoadedPresets(loader, report = () => {}, options = {}) {
  return (await bindLoadedPresetsDetailed(loader, report, options)).bindings
}

const COMPACTION_SERVICE_NAMES = new Set(['compaction', 'toolResultPruner'])
const UNKNOWN_COMPACTION_TOKENS = new Set([
  'compaction', 'compactions', 'compactor', 'compactors',
  'compress', 'compresses', 'compressing', 'compression', 'compressions', 'compressor', 'compressors',
  'summarize', 'summarizes', 'summarise', 'summarises',
  'summarizer', 'summarizers', 'summariser', 'summarisers', 'summarization', 'summarisation',
  'pruner', 'pruners', 'pruning',
  'offload', 'offloads', 'offloader', 'offloaders', 'offloading',
  'shrinker', 'shrinkers', 'shrinking', 'truncator', 'truncators',
])

/** Service implementations registered by this loader row's fiber, if observable. */
function providedServiceNames(entry) {
  const names = new Set()
  try {
    const provisions = entry?.fiber?.provisions
    if (provisions !== null && provisions !== undefined && typeof provisions[Symbol.iterator] === 'function') {
      for (const implementation of provisions) {
        if (typeof implementation?.name === 'string') names.add(implementation.name)
      }
    }
  } catch {
    // Detached or partial loader doubles may not expose fiber internals.
  }
  return names
}

/**
 * Whether a Curator root row is actually running. A row without a fiber (failed
 * or unfinished import) or with a non-ACTIVE fiber is not an owner. Loader
 * doubles that have no `fiber` property at all predate fiber reporting and are
 * still treated as their declared enabled row implies.
 */
function curatorRowIsActive(entry) {
  if (entry === null || typeof entry !== 'object') return false
  let hasFiberSlot = false
  try { hasFiberSlot = 'fiber' in entry } catch { hasFiberSlot = false }
  if (!hasFiberSlot) return true
  let fiber
  try { fiber = entry.fiber } catch { return false }
  if (fiber === null || fiber === undefined) return false
  let state
  try { state = fiber.state } catch { return false }
  if (state === 2) return true
  if (typeof state === 'string') return state.toLowerCase() === 'active'
  if (state !== null && typeof state === 'object') {
    const name = state.name ?? state.label ?? state.key
    if (typeof name === 'string') return name.toLowerCase() === 'active'
  }
  return false
}

function looksLikeUnknownCompaction(name) {
  if (ROOT_ALLOWED_COMPACTION_NAMES.has(name)) return false
  if (/compaction/i.test(name)) return true
  const tokens = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  for (let index = 0; index < tokens.length; index += 1) {
    if (UNKNOWN_COMPACTION_TOKENS.has(tokens[index])) return true
    if (['context', 'window', 'prompt', 'session', 'history'].includes(tokens[index])
      && ['compact', 'compactor', 'compressor', 'compression', 'shrink', 'shrinker', 'shrinking', 'trimmer', 'truncator', 'offload', 'offloader', 'summarizer'].includes(tokens[index + 1])) {
      return true
    }
  }
  return false
}

/**
 * Root-level ownership probe. The bundle patch is expected to have disabled
 * every native root provider and inserted one active Curator engine. User
 * overrides or unknown compaction plugins are reported instead of assumed
 * harmless. Compaction providers are recognised by the context services they
 * actually provide, with a conservative name fallback for rows whose fiber is
 * not observable, so a differently named provider cannot slip through while
 * unrelated plugins stay unflagged.
 */
export function probeRootOwnership(loader, options = {}) {
  const expectRootEngine = options.expectRootEngine !== false
  const mountedRootEngine = options.mountedRootEngine === true
  const result = {
    ok: false,
    code: undefined,
    reason: undefined,
    curatorEngines: 0,
    nativeActive: [],
    unknownActive: [],
    scanned: 0,
    source: 'entries',
  }
  if (loader === null || loader === undefined || (typeof loader !== 'object' && typeof loader !== 'function')
    || loader.store === null || typeof loader.store !== 'object') {
    return {
      ...result,
      code: 'CURATOR_TAKEOVER_UNSUPPORTED',
      reason: 'unsupported-loader',
      message: 'context-curator: cannot inspect root ownership without loader.store',
    }
  }
  let entries
  if (typeof loader.entries === 'function') {
    try {
      entries = [...loader.entries()]
    } catch (error) {
      // Enumeration is the only step that can fail on a loader that is
      // otherwise shaped correctly; report it as unusable inspection instead of
      // letting a raw loader error escape as an unclassified takeover failure.
      return {
        ...result,
        code: 'CURATOR_TAKEOVER_UNSUPPORTED',
        reason: 'entries-unavailable',
        message: `context-curator: cannot enumerate loader entries: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  } else {
    entries = Object.values(loader.store)
    result.source = 'store'
  }
  for (const entry of entries) {
    const entryOptions = entry?.options
    if (!isRecord(entryOptions) || entryOptions.group === true) continue
    const name = entryOptions.name
    if (typeof name !== 'string' || name.length === 0) continue
    result.scanned += 1
    let disabled
    try {
      disabled = entry.disabled !== undefined ? Boolean(entry.disabled) : entryOptions.disabled === true
    } catch (error) {
      return {
        ...result,
        code: 'CURATOR_TAKEOVER_UNSUPPORTED',
        reason: 'conditional-root-row',
        message: `cannot evaluate enablement of root row ${entryOptions.id ?? name}: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (disabled) continue
    if (NATIVE_BACKENDS.includes(name)) {
      result.nativeActive.push(name)
      continue
    }
    if (name === CURATOR_ENGINE) {
      // A real loader also exposes the fiber. A row that failed activation is
      // not a working Curator owner, even if its declaration is enabled.
      if (curatorRowIsActive(entry)) result.curatorEngines += 1
      continue
    }
    if (ROOT_ALLOWED_COMPACTION_NAMES.has(name)) continue
    const services = providedServiceNames(entry)
    let providesCompaction = false
    for (const serviceName of services) {
      if (COMPACTION_SERVICE_NAMES.has(serviceName)) providesCompaction = true
    }
    let runtimeName
    try {
      runtimeName = typeof entry?.fiber?.runtime?.name === 'string' ? entry.fiber.runtime.name : undefined
    } catch {
      runtimeName = undefined
    }
    if (providesCompaction || looksLikeUnknownCompaction(name)
      || (runtimeName !== undefined && looksLikeUnknownCompaction(runtimeName))) {
      result.unknownActive.push(name)
    }
  }
  if (result.nativeActive.length > 0) {
    return {
      ...result,
      code: 'CURATOR_TAKEOVER_INCOMPATIBLE',
      reason: 'native-root-active',
      message: `root native context component(s) remain active: ${result.nativeActive.join(', ')}`,
    }
  }
  if (result.unknownActive.length > 0) {
    return {
      ...result,
      code: 'CURATOR_TAKEOVER_INCOMPATIBLE',
      reason: 'unknown-root-compaction',
      message: `unknown active compaction component(s) at the root: ${result.unknownActive.join(', ')}`,
    }
  }
  if (mountedRootEngine) result.curatorEngines += 1
  if (!expectRootEngine) {
    if (result.curatorEngines !== 0) {
      return {
        ...result,
        code: 'CURATOR_TAKEOVER_INCOMPATIBLE',
        reason: 'unexpected-root-curator',
        message: 'a root Curator engine is active beside agent presets and could register global hooks',
      }
    }
    result.ok = true
    return result
  }
  if (result.curatorEngines !== 1) {
    return {
      ...result,
      code: 'CURATOR_TAKEOVER_INCOMPATIBLE',
      reason: result.curatorEngines === 0 ? 'curator-root-missing' : 'multiple-root-curators',
      message: result.curatorEngines === 0
        ? 'the automatic Curator engine row is not active'
        : 'more than one Curator engine row is active at the root',
    }
  }
  result.ok = true
  return result
}

/** Restore only declarations whose config is still the exact edit we applied. */
export async function restoreLoadedPresets(loader, originals, report = () => {}, options = {}) {
  const result = { restored: [], skipped: [], failed: [] }
  if (originals === undefined || originals === null) return result
  // Nothing to restore is a clean no-op, not a loader failure: the loader check
  // below exists to report work this call cannot do.
  if (!(originals instanceof Map)) return result
  if (originals.size === 0) return result
  if (!isRecord(loader?.store) || typeof loader.update !== 'function') {
    // Restore cannot run without a usable loader. Report it so callers do not
    // read the empty result as "nothing to restore"; their ownership coverage
    // check still fails closed on the unreleased entries.
    report('mode-restore-failed', { reason: 'loader-unavailable' })
    return result
  }

  // Restore in reverse if an earlier restore makes the loader unstable.
  for (const [id, saved] of [...originals.entries()].reverse()) {
    const current = findEntry(loader, id)?.options?.config
    if (fingerprint(current) !== saved.appliedDigest) {
      result.skipped.push(id)
      report('mode-restore-skipped', { entry: id, reason: 'declaration-not-own-exact-content' })
      continue
    }
    if (fingerprint(saved.original) !== saved.originalDigest) {
      result.failed.push(id)
      report('mode-restore-failed', { entry: id, reason: 'original-declaration-changed' })
      continue
    }
    options.onUpdateStart?.(id, [saved.appliedDigest, saved.originalDigest])
    try {
      await withHostDeadline(() => loader.update(id, { config: saved.original }), {
        operation: 'loader.update',
        timeoutMs: options.hostTimeoutMs,
      })
      const restoredEntry = await settleEntry(loader, id, options)
      if (fingerprint(restoredEntry?.options?.config) !== saved.originalDigest) {
        throw new Error('loader did not install the restored declaration content')
      }
      result.restored.push(id)
      report('mode-restored', { entry: id })
    } catch (error) {
      result.failed.push(id)
      report('mode-restore-failed', {
        entry: id,
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      options.onUpdateEnd?.(id)
    }
  }
  return result
}
