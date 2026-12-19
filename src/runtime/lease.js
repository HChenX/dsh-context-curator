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
 */

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeDurableText } from './state-store.js'
import {
  buildLeaseOwner,
  leaseEnvironment,
  ownerState,
} from './lease-owner.js'

const GATE_WAIT_MS = 15_000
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
  publishOwnerDirectory(ownPath, buildLeaseOwner(token, env, { purpose: 'gate' }))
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
          const state = ownerState(owner, env)
          if (state === 'dead') {
            const recovery = await removeObservedOwner(item.path, owner, hooks, 'legacy-gate')
            if (recovery.removed || recovery.missing) continue
            // Contended recovery: a live replacement was restored (or the
            // name is occupied); re-scan and keep treating it as a blocker.
            await sleep(5)
            blocked = true
            continue
          }
          blocked = true
          if (state === 'unknown') unknown = true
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
        const state = ownerState(owner, env)
        if (state === 'dead') {
          // Safe GC: this exact unique token can never be published again by
          // a live owner, so removing the dead record cannot steal a lock.
          try { rmSync(item.path, { recursive: true, force: true }) } catch { /* dead record may be removed later */ }
          continue
        }
        if (state === 'unknown') unknown = true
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
      const state = ownerState(observed, env)
      if (state !== 'dead') {
        throw busyError(operatorMessage(directory, state), {
          reason: state === 'unknown' ? 'lease-identity-unknown' : 'lease-busy',
          path: directory,
        })
      }
      const recovery = await removeObservedOwner(directory, observed, hooks, 'lease-recovery')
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
    let released = false
    const handle = {
      directory,
      token,
      epoch,
      owner,
      hostId: env.identity.hostId,
      get released() { return released },
      /** Synchronous check that this handle still owns the session's lease file. */
      isHeld() {
        return isSessionLeaseHeld(config, session, handle)
      },
      async release() {
        if (released) return
        await withGate(directory, async () => {
          const observed = readOwner(directory)
          if (!sameOwnerRecord(observed, owner)) {
            // The lease was already released or replaced by another owner;
            // never delete a different owner's live lease.
            released = true
            return
          }
          await hooks?.afterReleaseObserved?.({ directory, observed, token, epoch })
          const removal = await removeObservedOwner(directory, observed, hooks, 'release')
          if (removal.removed || removal.missing) {
            released = true
            return
          }
          throw busyError('context-curator: lease changed while releasing; refusing to delete the new owner', {
            reason: 'lease-release-contended',
            path: directory,
          })
        }, env, options)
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
 */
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
  try {
    return await task(lease)
  } finally {
    await lease.release()
  }
}

export const __testing = {
  sameOwnerRecord,
  removeObservedOwner,
  contenderPath,
  legacyGatePath,
  hashSession,
}
