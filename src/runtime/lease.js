/**
 * Local filesystem writer lease for the curator's private state.
 *
 * The lease is a coordination device, not the authority for session-log
 * commits; those still require the host's single-writer guarantee. Ownership
 * is proven with host identity + PID + process-start identity. Missing or
 * unverifiable identity, another host, and unreadable legacy records are
 * treated as live/unknown and never stolen; an operator must resolve them.
 * Timestamps are audit fields only and are never used to break a lock.
 *
 * Mutual exclusion uses a ticket (Lamport bakery style) gate built from
 * uniquely named contender records. A contender publishes its own record,
 * takes a ticket above every existing one, and enters only when no live
 * contender holds a smaller (ticket, token) pair. Releasing removes only the
 * caller's own unique record, so there is no "check a stale path then delete
 * it" step at all. Dead contenders are ignored (their unique records may be
 * garbage-collected because nobody can publish at that token again).
 *
 * Destructive recovery of an owner directory (lease, release, or a legacy
 * `.gate` left by 1.0.0) never deletes by path from a stale observation:
 * the directory is atomically moved to a private quarantine name, its owner
 * record is re-read, and only an exact token/epoch/identity match with the
 * owner that was proven dead may be deleted. A mismatch is restored and
 * reported as contention.
 *
 * Releasing is cleanup, never the caller's result: a release failure is
 * retried a bounded number of times and can never replace (or mask) the value
 * or error produced by the task it guards. When a release still fails the
 * exact owner generation is recorded in an `.abandon` marker. That marker is
 * only ever honoured for the exact record it names, so a later acquisition can
 * finish the interrupted release instead of finding our own live PID forever
 * "busy" — while a live lease that was never relinquished is still never
 * stolen.
 */

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeDurableText } from './state-store.js'
import {
  buildLeaseOwner,
  leaseEnvironment,
  ownerState,
} from './lease-owner.js'

const GATE_WAIT_MS = 15_000
const RELEASE_RETRY_ATTEMPTS = 2
const RELEASE_RETRY_GATE_WAIT_MS = 1_000
const RELEASE_RETRY_DELAY_MS = 25
/**
 * A live holder refreshes `heartbeatAt` this often. A record whose published
 * identity cannot be compared (`unknown`, e.g. a legacy record or a probe that
 * failed) is only reclaimed once its last heartbeat is older than
 * `DEFAULT_LEASE_STALE_MS`; a record proven `alive` is never reclaimed by age.
 */
const HEARTBEAT_INTERVAL_MS = 15_000
const DEFAULT_LEASE_STALE_MS = 90_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function hashSession(session) {
  return createHash('sha256')
    .update(String(session.id ?? session.sessionId ?? 'session'))
    .digest('hex')
    .slice(0, 32)
}

function curatorRoot(config) {
  if (typeof config?.stateDir === 'string' && config.stateDir.length > 0) return config.stateDir
  return path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'context-curator')
}

function leasePath(config, session) {
  return path.join(curatorRoot(config), 'leases', hashSession(session))
}

function readOwner(directory) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(directory, 'owner.json'), 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function writeOwner(directory, owner) {
  const file = path.join(directory, 'owner.json')
  writeFileSync(file, `${JSON.stringify(owner)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'w' })
  const descriptor = openSync(file, 'r+')
  try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
}

/**
 * Replace `heartbeatAt` atomically so a concurrent reader never observes a
 * half-written owner record (a truncated read would be treated as an
 * uninspectable owner and fail closed). Only the exact published generation is
 * refreshed; a record that was released or replaced is left alone.
 */
function refreshOwnerHeartbeat(directory, owner) {
  const current = readOwner(directory)
  if (!sameOwnerRecord(current, owner)) return false
  const next = { ...current, heartbeatAt: new Date().toISOString() }
  const file = path.join(directory, 'owner.json')
  const temporary = path.join(directory, `owner.${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, `${JSON.stringify(next)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    let lastError
    for (let attempt = 0; attempt < 9; attempt += 1) {
      try {
        renameSync(temporary, file)
        lastError = undefined
        break
      } catch (error) {
        lastError = error
        // Windows can briefly refuse the replacement while a reader holds the
        // file open for scanning; only those transient sharing errors retry.
        if (process.platform !== 'win32' || !['EACCES', 'EBUSY', 'EPERM'].includes(error?.code) || attempt === 8) {
          throw error
        }
        pause(5 * 2 ** Math.min(3, attempt))
      }
    }
    if (lastError !== undefined) throw lastError
    return true
  } finally {
    try { rmSync(temporary, { force: true }) } catch { /* temp is not authority */ }
  }
}

/**
 * Keep one published owner record fresh. The timer is unref'd so a lease never
 * pins the host event loop, and every release/teardown stops it. A holder that
 * is paused (suspension, debugger, host stall) simply stops refreshing: after
 * the stale window its record becomes reclaimable, which is exactly the
 * suspended-owner isolation the age rule exists for.
 */
function startHeartbeat(directory, owner, options = {}) {
  const interval = Number.isFinite(options.heartbeatIntervalMs) && options.heartbeatIntervalMs > 0
    ? options.heartbeatIntervalMs
    : HEARTBEAT_INTERVAL_MS
  let stopped = false
  const timer = setInterval(() => {
    if (stopped) return
    try {
      if (!refreshOwnerHeartbeat(directory, owner)) {
        // Reclaimed or replaced: this generation no longer holds the record.
        clearInterval(timer)
        stopped = true
      }
    } catch {
      // A failed refresh is retried on the next tick; a holder that keeps
      // failing will age out like a crashed one.
    }
  }, interval)
  timer.unref?.()
  return {
    stop() {
      stopped = true
      clearInterval(timer)
    },
    get stopped() { return stopped },
  }
}

/**
 * Age of a published owner record from its own freshness fields, falling back
 * to the owner file's mtime. `null` means the age cannot be established, and
 * such a record is never reclaimed.
 */
function ownerRecordAgeMs(owner, directory) {
  for (const value of [owner?.heartbeatAt, owner?.publishedAt, owner?.startedAt]) {
    if (typeof value !== 'string' || value.length === 0) continue
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return Math.max(0, Date.now() - parsed)
  }
  try {
    const stats = statSync(path.join(directory, 'owner.json'))
    if (Number.isFinite(stats?.mtimeMs)) return Math.max(0, Date.now() - stats.mtimeMs)
  } catch {
    // No readable owner file; the caller treats the record as uninspectable.
  }
  return null
}

function leaseStaleMs(options = {}) {
  return Number.isFinite(options.leaseStaleMs) && options.leaseStaleMs >= 0
    ? options.leaseStaleMs
    : DEFAULT_LEASE_STALE_MS
}

/**
 * A published record whose identity cannot be compared is reclaimable only
 * when it is old enough that no heartbeat could belong to a live holder. A
 * record proven `alive` (or `dead`) is never decided here: `dead` already has
 * its own recovery path and `alive` must never be stolen by age.
 */
function staleUnknownOwner(owner, directory, env, options = {}) {
  const state = ownerState(owner, env)
  if (state !== 'unknown') return { state, stale: false, ageMs: null }
  const ageMs = ownerRecordAgeMs(owner, directory)
  const limit = leaseStaleMs(options)
  if (ageMs === null || !(limit > 0) || ageMs < limit) return { state, stale: false, ageMs }
  return { state, stale: true, ageMs }
}

/**
 * Publish the explicit stale-reclaim event. A reclaim of an owner that could
 * not be proven dead is an operator-visible fact, not a silent cleanup.
 */
function reportStaleReclaim(pathname, ageMs, options = {}) {
  const fields = {
    event: 'lease-stale-reclaim',
    path: pathname,
    ageMs,
    staleAfterMs: leaseStaleMs(options),
    at: new Date().toISOString(),
  }
  try {
    if (typeof options?.hooks?.onStaleReclaim === 'function') {
      options.hooks.onStaleReclaim(fields)
      return
    }
    if (typeof options?.logger?.warn === 'function') {
      options.logger.warn(`[context-curator] ${JSON.stringify({ level: 'warn', ...fields })}`)
      return
    }
    process.emitWarning(
      `context-curator: reclaimed a stale session lease at ${pathname} after ${ageMs}ms without a heartbeat`,
      { code: 'CURATOR_LEASE_STALE_RECLAIM' },
    )
  } catch {
    // Diagnostics never change whether the reclaim happened.
  }
}

function pause(milliseconds) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
  } catch {
    // A retry pause is advisory only.
  }
}

/** True when two records describe the exact same published owner generation. */
function sameOwnerRecord(left, right) {
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
  return left.token === right.token
    && left.epoch === right.epoch
    && left.hostId === right.hostId
    && left.hostname === right.hostname
    && left.pid === right.pid
    && left.procStart === right.procStart
    && (left.purpose ?? null) === (right.purpose ?? null)
}

function abandonMarkerPath(directory) {
  return `${directory}.abandon`
}

/**
 * Record that this process gave up on one exact owner generation. The record
 * is written only after a release failed and is honoured only when the
 * directory still holds that exact generation, so it can never be used to take
 * over a lease that its publisher did not relinquish.
 */
function writeAbandonMarker(directory, owner) {
  const file = abandonMarkerPath(directory)
  writeFileSync(file, `${JSON.stringify({ version: 1, at: new Date().toISOString(), owner })}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
}

function readAbandonMarker(directory) {
  let raw
  try {
    raw = readFileSync(abandonMarkerPath(directory), 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(raw)
    const owner = parsed?.owner
    return owner !== null && typeof owner === 'object' && !Array.isArray(owner) ? owner : null
  } catch {
    return null
  }
}

/**
 * True when the directory still holds exactly the generation that was marked
 * abandoned. A replacement owner, a fresh epoch or another process never
 * matches and is therefore never reclaimed through this path.
 */
function abandonMatches(directory, observed) {
  if (observed === null || typeof observed !== 'object') return false
  return sameOwnerRecord(readAbandonMarker(directory), observed)
}

function clearAbandonMarker(directory) {
  try { rmSync(abandonMarkerPath(directory), { force: true }) } catch { /* a stale marker is ignored */ }
}

/**
 * Publish a complete owner directory atomically at a never-used name: write
 * and sync owner.json in a private sibling, then rename the complete directory
 * into place. Only used for unique, never-reused contender names.
 */
function publishOwnerDirectory(directory, owner) {
  mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 })
  const staging = `${directory}.init-${randomUUID()}`
  mkdirSync(staging, { mode: 0o700 })
  try {
    writeOwner(staging, owner)
    renameSync(staging, directory)
  } catch (error) {
    try { rmSync(staging, { recursive: true, force: true }) } catch { /* init temp is not authority */ }
    throw error
  }
}

/**
 * Publish the lease owner directory with an exclusive claim. On POSIX,
 * renameSync(staging, existingEmptyDirectory) silently replaces the empty
 * directory, which would bypass the fail-closed rule for an uninspectable
 * owner. mkdirSync is the atomic no-replace reservation on every platform;
 * only after it succeeds is the complete, synced owner.json moved in.
 */
function publishLeaseDirectory(directory, owner) {
  mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 })
  const staging = `${directory}.init-${randomUUID()}`
  mkdirSync(staging, { mode: 0o700 })
  let claimed = false
  let published = false
  try {
    writeOwner(staging, owner)
    mkdirSync(directory, { mode: 0o700 })
    claimed = true
    renameSync(path.join(staging, 'owner.json'), path.join(directory, 'owner.json'))
    published = true
  } finally {
    try { rmSync(staging, { recursive: true, force: true }) } catch { /* init temp is not authority */ }
    if (claimed && !published) {
      // We created this directory exclusively in this call and it never got
      // an owner.json, so removing our own empty claim cannot erase an owner.
      try { rmSync(directory, { recursive: true, force: true }) } catch { /* empty claim leftover fails closed */ }
    }
  }
}

function sleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

function busyError(message, extra = {}) {
  const error = new Error(message)
  error.code = 'COMPACTION_BUSY'
  error.reason = extra.reason ?? 'busy'
  if (extra.path !== undefined) error.path = extra.path
  return error
}

function operatorMessage(pathname, state) {
  return state === 'unknown'
    ? `context-curator: cannot prove the owner at ${pathname} is dead (another host, missing/legacy identity, or unavailable process-start evidence). Refusing to steal it; stop the owning process and remove this lease manually after confirming it is inactive.`
    : `context-curator: lease at ${pathname} is owned by another live curator writer`
}

function contention(error, pathname) {
  if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') return true
  return ['EPERM', 'EACCES'].includes(error?.code) && existsSync(pathname)
}

/**
 * Atomically isolate `directory`, re-read the isolated owner and delete it
 * only when it is still exactly the owner record observed as dead. A live
 * owner that replaced it in between is restored, never deleted.
 */
async function removeObservedOwner(directory, observed, hooks, kind) {
  if (observed === null || typeof observed !== 'object') return { removed: false, contended: true }
  await hooks?.beforeQuarantine?.({ kind, directory, observed })
  const quarantine = `${directory}.stale-${randomUUID()}`
  try {
    renameSync(directory, quarantine)
  } catch (error) {
    if (error?.code === 'ENOENT') return { removed: false, missing: true }
    return { removed: false, contended: true, error }
  }
  const quarantined = readOwner(quarantine)
  if (sameOwnerRecord(observed, quarantined)) {
    try {
      rmSync(quarantine, { recursive: true, force: true })
      return { removed: true }
    } catch (error) {
      return { removed: false, contended: true, error, quarantine }
    }
  }
  // The isolated directory is not the dead owner we judged. Put it back at
  // the canonical name so its live holder keeps its lock; if that name was
  // already reoccupied, leave the quarantine as evidence and report contention.
  let restored = false
  try {
    if (!existsSync(directory)) {
      renameSync(quarantine, directory)
      restored = true
    }
  } catch {
    restored = false
  }
  return { removed: false, contended: true, restored, quarantine }
}

function contenderPath(directory, token) {
  return `${directory}.gate.${token}`
}

function legacyGatePath(directory) {
  return `${directory}.gate`
}

function readTicket(gateDirectory) {
  let raw
  try {
    raw = readFileSync(path.join(gateDirectory, 'ticket.json'), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'choosing' }
    return { state: 'invalid' }
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object'
      && Number.isSafeInteger(parsed.ticket) && parsed.ticket >= 0
      && typeof parsed.token === 'string') {
      return { state: 'ready', ticket: parsed.ticket, token: parsed.token }
    }
  } catch {
    // Fall through to invalid.
  }
  return { state: 'invalid' }
}

function writeTicket(gateDirectory, ticket, token) {
  const file = path.join(gateDirectory, 'ticket.json')
  const temporary = path.join(gateDirectory, `ticket.${randomUUID()}.tmp`)
  writeFileSync(temporary, `${JSON.stringify({ ticket, token })}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  try {
    const descriptor = openSync(temporary, 'r+')
    try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
    renameSync(temporary, file)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch { /* temp is not authority */ }
    throw error
  }
}

/**
 * List every contender record for this session's gate: uniquely named
 * `.gate.<uuid>` directories from this protocol, plus a legacy `.gate`
 * directory published by 1.0.0 (treated as a live blocker until verified dead).
 */
function listContenders(directory, ownToken) {
  const parent = path.dirname(directory)
  const base = path.basename(directory)
  const prefix = `${base}.gate.`
  let names
  try { names = readdirSync(parent) } catch { names = [] }
  const items = []
  for (const name of names) {
    if (name === `${base}.gate`) {
      items.push({ kind: 'legacy', path: path.join(parent, name), token: null })
      continue
    }
    if (!name.startsWith(prefix)) continue
    const token = name.slice(prefix.length)
    if (!UUID_RE.test(token)) continue
    if (token === ownToken) continue
    items.push({ kind: 'contender', path: path.join(parent, name), token })
  }
  return items
}

/**
 * Acquire the session gate and run `task`. The gate never deletes or moves a
 * gate record whose owner may still be live; dead contenders are skipped and
 * garbage-collected by their unique token name only.
 */
async function withGate(directory, task, env, options = {}) {
  const parent = path.dirname(directory)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const hooks = options.hooks
  const token = randomUUID()
  const ownPath = contenderPath(directory, token)
  const gateOwner = buildLeaseOwner(token, env, { purpose: 'gate' })
  publishOwnerDirectory(ownPath, gateOwner)
  // A contender can hold the gate for the whole guarded task, so it heartbeats
  // too: age-based reclaim of an `unknown` record must never hit a live waiter.
  const heartbeat = startHeartbeat(ownPath, gateOwner, options)
  try {
    await hooks?.afterContenderPublished?.({ gate: `${directory}.gate`, token, directory: ownPath })
    // Choosing a ticket: take one above every ticket currently published. A
    // concurrent chooser that does not see ours yet either takes the same
    // number (resolved by the token tie-break) or sees ours and waits.
    let maximum = 0
    for (const item of listContenders(directory, token)) {
      if (item.kind !== 'contender') continue
      const ticket = readTicket(item.path)
      if (ticket.state === 'ready' && ticket.token === item.token && ticket.ticket > maximum) {
        maximum = ticket.ticket
      }
    }
    const ownTicket = maximum + 1
    writeTicket(ownPath, ownTicket, token)
    await hooks?.afterTicketPublished?.({ gate: `${directory}.gate`, token, ticket: ownTicket })

    const started = Date.now()
    const waitMs = options.gateWaitMs ?? GATE_WAIT_MS
    for (;;) {
      let blocked = false
      let unknown = false
      for (const item of listContenders(directory, token)) {
        if (item.kind === 'legacy') {
          const owner = readOwner(item.path)
          const judged = staleUnknownOwner(owner, item.path, env, options)
          if (judged.state === 'dead' || judged.stale) {
            if (judged.stale) reportStaleReclaim(item.path, judged.ageMs, options)
            const recovery = await removeObservedOwner(item.path, owner, hooks, 'legacy-gate')
            if (recovery.removed || recovery.missing) continue
            // Contended recovery: a live replacement was restored (or the
            // name is occupied); re-scan and keep treating it as a blocker.
            await sleep(5)
            blocked = true
            continue
          }
          blocked = true
          if (judged.state === 'unknown') unknown = true
          continue
        }
        const owner = readOwner(item.path)
        if (owner === null || owner.token !== item.token) {
          // An uninspectable or half-published contender cannot be proven
          // dead; fail closed and let the wait deadline surface it as unknown.
          blocked = true
          unknown = true
          continue
        }
        const judged = staleUnknownOwner(owner, item.path, env, options)
        if (judged.stale) {
          reportStaleReclaim(item.path, judged.ageMs, options)
          const recovery = await removeObservedOwner(item.path, owner, hooks, 'stale-contender')
          if (recovery.removed || recovery.missing) continue
          blocked = true
          continue
        }
        if (judged.state === 'dead') {
          // Safe GC: this exact unique token can never be published again by
          // a live owner, so removing the dead record cannot steal a lock.
          try { rmSync(item.path, { recursive: true, force: true }) } catch { /* dead record may be removed later */ }
          continue
        }
        if (judged.state === 'unknown') unknown = true
        const ticket = readTicket(item.path)
        if (ticket.state !== 'ready' || ticket.token !== item.token) {
          // The contender is still choosing (or its ticket is unreadable).
          blocked = true
          continue
        }
        if (ticket.ticket < ownTicket || (ticket.ticket === ownTicket && item.token < token)) {
          blocked = true
        }
      }
      if (!blocked) break
      if (Date.now() - started >= waitMs) {
        throw busyError(operatorMessage(`${directory}.gate`, unknown ? 'unknown' : 'live'), {
          reason: unknown ? 'lease-identity-unknown' : 'gate-busy',
          path: `${directory}.gate`,
        })
      }
      await sleep(10 + Math.floor(Math.random() * 20))
    }
    return await task()
  } finally {
    heartbeat.stop()
    // Only the caller's own unique record is removed. This is never a stale
    // path: no other contender can publish at this random token.
    try { rmSync(ownPath, { recursive: true, force: true }) } catch { /* dead record is ignored by the next scan */ }
  }
}

function readEpoch(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { present: false, value: null }
    return { present: true, value: null }
  }
  for (const candidate of [raw, raw.trim()]) {
    try {
      const parsed = JSON.parse(candidate)
      if (Number.isSafeInteger(parsed) && parsed >= 0) return { present: true, value: parsed }
    } catch {
      // Try the other representation.
    }
  }
  const numeric = Number(raw.trim())
  if (Number.isSafeInteger(numeric) && numeric >= 0) return { present: true, value: numeric }
  return { present: true, value: null }
}

/**
 * Epoch fencing value: strictly greater than every durable counter value AND
 * any epoch visible in an existing owner record (even a legacy/dead one whose
 * epoch file is missing or behind). A missing file starts at 1; an unreadable
 * or corrupt file must never restart at 1 (which could reissue an old epoch),
 * so it jumps to the wall clock instead.
 */
function nextEpoch(directory) {
  const file = `${directory}.epoch`
  const current = readEpoch(file)
  const existing = readOwner(directory)
  const ownerEpoch = existing !== null && Number.isSafeInteger(existing.epoch) && existing.epoch >= 0
    ? existing.epoch
    : null
  const known = [current.present && current.value !== null ? current.value : null, ownerEpoch]
    .filter(value => value !== null)
  let next
  if (current.present && current.value === null) {
    next = Math.max(Date.now(), 1, ...known.map(value => value + 1))
  } else {
    const previous = known.length > 0 ? Math.max(...known) : 0
    next = previous + 1
  }
  writeDurableText(file, `${JSON.stringify(next)}\n`)
  return next
}

/**
 * Acquire a per-session local lease. Tests may pass explicit identity/probe
 * overrides and lifecycle hooks as the third argument; production callers
 * pass none.
 */
export async function acquireSessionLease(config, session, options = {}) {
  const env = leaseEnvironment(options)
  const directory = leasePath(config, session)
  const hooks = options.hooks
  return withGate(directory, async () => {
    const token = randomUUID()
    const epoch = nextEpoch(directory)
    const purpose = options.purpose ?? 'writer'
    const owner = buildLeaseOwner(token, env, { epoch, purpose })
    const publish = () => {
      publishLeaseDirectory(directory, owner)
      // Read-after-publish verification: never hand out a lease whose visible
      // owner record is not this exact token/epoch generation.
      if (!sameOwnerRecord(readOwner(directory), owner)) {
        throw busyError('context-curator: lease publication was replaced during acquisition; retry', {
          reason: 'lease-publish-contended',
          path: directory,
        })
      }
    }
    try {
      publish()
    } catch (error) {
      if (!contention(error, directory)) throw error
      const observed = readOwner(directory)
      const judged = staleUnknownOwner(observed, directory, env, options)
      const state = judged.state
      // A release that failed after its task finished leaves this process's own
      // (still live) identity on disk. The abandon marker proves that exact
      // generation was relinquished, so recovery may finish the interrupted
      // release, while a lease whose holder never gave it up is never touched.
      const abandoned = state !== 'dead' && abandonMatches(directory, observed)
      // A record whose identity cannot be compared is reclaimable once no
      // heartbeat refreshed it for the whole stale window: that is a crashed or
      // suspended holder, not a live one. `state === 'alive'` is never reclaimed
      // by age.
      if (judged.stale) reportStaleReclaim(directory, judged.ageMs, options)
      if (state !== 'dead' && !abandoned && !judged.stale) {
        throw busyError(operatorMessage(directory, state), {
          reason: state === 'unknown' ? 'lease-identity-unknown' : 'lease-busy',
          path: directory,
        })
      }
      const recovery = await removeObservedOwner(
        directory,
        observed,
        hooks,
        abandoned ? 'lease-abandoned' : judged.stale ? 'lease-stale-reclaim' : 'lease-recovery',
      )
      if (!recovery.removed && !recovery.missing) {
        throw busyError('context-curator: dead lease changed while recovering; retry', {
          reason: 'lease-recovery-contended',
          path: directory,
        })
      }
      try {
        publish()
      } catch (publishError) {
        if (contention(publishError, directory)) {
          throw busyError('context-curator: dead lease changed while recovering; retry', {
            reason: 'lease-recovery-contended',
            path: directory,
          })
        }
        throw publishError
      }
    }
    // This generation is now the visible owner; any earlier abandoned record
    // is obsolete and must not be able to reclaim a future generation.
    clearAbandonMarker(directory)
    // A live holder must keep its record fresh: an `unknown` owner with a fresh
    // heartbeat is never stolen by another process (and a live peer reading
    // this record keeps seeing it as young). Cleared by every release path.
    const heartbeat = startHeartbeat(directory, owner, options)
    let released = false
    let releaseFailure = null
    let relinquished = false
    let abandonMarker = null
    const handle = {
      directory,
      token,
      epoch,
      owner,
      hostId: env.identity.hostId,
      get released() { return released },
      /**
       * The failure of the last release() attempt, when the lease could not be
       * removed. The handle stays released === false so release() can be
       * retried; the exact owner generation is also marked abandoned on disk so
       * the next acquisition can finish the cleanup.
       */
      get releaseFailure() { return releaseFailure },
      /**
       * True once a release attempt failed. From that moment this handle no
       * longer fences anything: the exact owner generation was marked abandoned
       * on disk so another process may finish the cleanup, which means this
       * process must stop treating the session as its own. `isHeld()` and
       * `isSessionLeaseHeld` both fail closed on it so a stale handle can never
       * authorise a write that races the process that took the lease over.
       */
      get relinquished() { return relinquished },
      /**
       * true when a failed release recorded its exact owner generation in the
       * `.abandon` marker, false when that marker could not be written (the
       * next acquisition may therefore need manual recovery), null before any
       * release attempt failed.
       */
      get abandonMarker() { return abandonMarker },
      /** Synchronous check that this handle still owns the session's lease file. */
      isHeld() {
        return isSessionLeaseHeld(config, session, handle)
      },
      async release(overrides = {}) {
        if (released) return
        try {
          await withGate(directory, async () => {
            const observed = readOwner(directory)
            if (!sameOwnerRecord(observed, owner)) {
              // The lease was already released or replaced by another owner;
              // never delete a different owner's live lease. Only a marker that
              // names our own (now gone) generation is ours to remove.
              released = true
              if (abandonMatches(directory, owner)) clearAbandonMarker(directory)
              releaseFailure = null
              abandonMarker = null
              return
            }
            await hooks?.afterReleaseObserved?.({ directory, observed, token, epoch })
            const removal = await removeObservedOwner(directory, observed, hooks, 'release')
            if (removal.removed || removal.missing) {
              released = true
              releaseFailure = null
              abandonMarker = null
              clearAbandonMarker(directory)
              return
            }
            throw busyError('context-curator: lease changed while releasing; refusing to delete the new owner', {
              reason: 'lease-release-contended',
              path: directory,
            })
          }, env, { ...options, ...overrides })
        } catch (error) {
          heartbeat.stop()
          releaseFailure = error
          // Freeze the handle before publishing the marker: the marker invites
          // the next acquisition to reclaim a generation we are giving up, so
          // this handle must not be usable as proof of ownership afterwards.
          relinquished = true
          // Record the relinquished generation so the next acquisition can
          // finish this release instead of waiting for this process to exit.
          // A marker that cannot be written must not be reported as if it had
          // been: without it the next acquisition cannot reclaim this
          // generation automatically, which the caller has to know.
          let markerError = null
          try {
            writeAbandonMarker(directory, owner)
            abandonMarker = true
          } catch (failure) {
            abandonMarker = false
            markerError = failure
          }
          if (markerError !== null) {
            try {
              error.abandonMarker = false
              error.abandonMarkerError = markerError instanceof Error ? markerError.message : String(markerError)
              error.manualRecoveryRequired = true
            } catch {
              // A frozen/primitive error still surfaces through the handle.
            }
          }
          throw error
        } finally {
          if (released) heartbeat.stop()
        }
      },
    }
    return handle
  }, env, options)
}

/**
 * Synchronously verify that `lease` still owns the on-disk lease for the
 * session derived from `config`. This is a read-only fencing check for code
 * that inherited a lease explicitly or through async-local context: the lease
 * must not be released, its directory must be the canonical path for this
 * config/session, and the visible owner.json must match its token, epoch and
 * hostId. A released, replaced, deleted or forged handle returns false.
 */
export function isSessionLeaseHeld(config, sessionId, lease) {
  if (lease === null || typeof lease !== 'object') return false
  if (lease.released === true) return false
  if (lease.relinquished === true) return false
  const session = sessionId !== null && typeof sessionId === 'object'
    ? sessionId
    : { id: String(sessionId) }
  const directory = leasePath(config, session)
  if (typeof lease.directory !== 'string') return false
  const expectedPath = path.resolve(directory)
  const suppliedPath = path.resolve(lease.directory)
  const sameDirectory = process.platform === 'win32'
    ? suppliedPath.toLowerCase() === expectedPath.toLowerCase()
    : suppliedPath === expectedPath
  if (!sameDirectory) return false
  if (typeof lease.token !== 'string' || lease.token.length === 0) return false
  if (!Number.isSafeInteger(lease.epoch) || lease.epoch < 0) return false
  const leaseHostId = typeof lease.hostId === 'string' && lease.hostId.length > 0
    ? lease.hostId
    : (typeof lease.owner?.hostId === 'string' && lease.owner.hostId.length > 0 ? lease.owner.hostId : null)
  if (leaseHostId === null) return false
  const owner = readOwner(directory)
  if (owner === null) return false
  if (owner.token !== lease.token || owner.epoch !== lease.epoch) return false
  if (typeof owner.hostId !== 'string' || owner.hostId.length === 0 || owner.hostId !== leaseHostId) return false
  return true
}

/**
 * Hold the exact same per-session filesystem lease as the runtime writer and
 * deletion. Set waitMs when a caller (deletion) should give an in-flight
 * writer a chance to finish; fact mutations use the default fail-fast policy.
 * A held lease is reported as MEMORY_IN_USE rather than silently ignored.
 *
 * Releasing is cleanup: it is retried a bounded number of times inside
 * `finally`, and its failure never replaces the task's return value, never
 * masks the task's own error, and never leaves this process silently holding
 * the session forever (the exact owner generation is marked abandoned so the
 * next acquisition can finish the release).
 *
 * An exhausted release is reported through `options.onReleaseError(error,
 * lease)` when supplied, else through `options.logger.warn`, else as a Node
 * process warning.
 */
function releaseFailureMessage(lease, error) {
  const reason = error?.reason ?? error?.code ?? 'unknown'
  // The message must describe what actually happened: when the abandon marker
  // could not be written, no later acquisition can finish this release, so the
  // operator has to act instead of being told a reclaim is automatic.
  if (lease?.abandonMarker === false) {
    return `context-curator: could not release the session lease at ${lease.directory} (${reason}); `
      + 'the owner generation could NOT be marked abandoned (abandonMarker: false), so no later '
      + 'acquisition can reclaim it automatically. Retry release(), or remove the lease manually '
      + 'after confirming it is inactive.'
  }
  return `context-curator: could not release the session lease at ${lease.directory} (${reason}); `
    + 'its owner generation was marked abandoned (abandonMarker: true) so the next acquisition can reclaim it. '
    + 'Retry release() before relying on this session, or remove the lease manually after '
    + 'confirming it is inactive.'
}

function reportReleaseFailure(lease, error, options) {
  const line = releaseFailureMessage(lease, error)
  try {
    if (typeof options?.onReleaseError === 'function') {
      options.onReleaseError(error, lease)
      return
    }
    if (typeof options?.logger?.warn === 'function') {
      options.logger.warn(line)
      return
    }
    process.emitWarning(line, { code: 'CURATOR_LEASE_RELEASE_FAILED' })
  } catch {
    // Reporting a cleanup failure must never change the task's outcome.
  }
}

/**
 * Release the lease for a completed task: one bounded retry, no throws. The
 * last failure (or null) is returned so the caller can attach it to whatever
 * the task produced.
 */
async function releaseAfterTask(lease, options) {
  let failure = null
  for (let attempt = 0; attempt < RELEASE_RETRY_ATTEMPTS; attempt += 1) {
    try {
      await lease.release(attempt === 0 ? {} : { gateWaitMs: RELEASE_RETRY_GATE_WAIT_MS })
      return null
    } catch (error) {
      failure = error
      if (lease.released === true) return null
      if (attempt === RELEASE_RETRY_ATTEMPTS - 1) break
      await sleep(RELEASE_RETRY_DELAY_MS)
    }
  }
  reportReleaseFailure(lease, failure, options)
  return failure
}

function attachReleaseFailure(error, failure) {
  if (failure === null || error === null || (typeof error !== 'object' && typeof error !== 'function')) return
  try {
    error.leaseReleaseError = failure
  } catch {
    // A frozen/primitive error keeps its original identity; the failure is
    // still reported through the log and the on-disk abandon marker.
  }
}

export async function withCuratorLease(config, sessionId, task, options = {}) {
  const session = { id: String(sessionId) }
  const waitMs = Number.isFinite(options.waitMs) ? Math.max(0, options.waitMs) : 0
  const deadline = Date.now() + waitMs
  let lease
  for (;;) {
    try {
      lease = await acquireSessionLease(config, session, options)
      break
    } catch (error) {
      if (error?.code !== 'COMPACTION_BUSY') throw error
      if (Date.now() < deadline) {
        await sleep(20)
        continue
      }
      const busy = new Error('context-curator: memory is in use by another curator writer')
      busy.code = 'MEMORY_IN_USE'
      busy.cause = error
      throw busy
    }
  }
  let result
  try {
    result = await task(lease)
  } catch (error) {
    // The task's own error is authoritative; a cleanup failure is attached as
    // extra information and never replaces it.
    attachReleaseFailure(error, await releaseAfterTask(lease, options))
    throw error
  }
  // The task succeeded. A release failure must not turn that into an error;
  // it is reported, kept retryable on the handle and marked abandoned on disk.
  await releaseAfterTask(lease, options)
  return result
}

export const __testing = {
  sameOwnerRecord,
  removeObservedOwner,
  contenderPath,
  legacyGatePath,
  hashSession,
  abandonMarkerPath,
}
