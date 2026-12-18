/**
 * Local filesystem writer lease for the curator's private state.
 *
 * The lease is a coordination device, not the authority for session-log
 * commits; those still require the host's single-writer guarantee. Ownership
 * is proven with host identity + PID + process-start identity. Missing or
 * unverifiable identity, another host, and unreadable legacy records are
 * treated as live/unknown and never stolen; an operator must resolve them.
 * Timestamps are audit fields only and are never used to break a lock.
 */

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeDurableText } from './state-store.js'
import {
  buildLeaseOwner,
  leaseEnvironment,
  ownerState,
} from './lease-owner.js'

const GATE_WAIT_MS = 15_000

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
 * Publish a complete owner directory atomically: write and sync owner.json in
 * a private sibling, then rename the directory into place. A crash can leave
 * only a dot-initialisation temp directory with no authority, never a visible
 * lease directory without a complete owner record.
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

function recoverDead(directory, state, env) {
  if (state !== 'dead') return false
  const quarantine = `${directory}.stale-${randomUUID()}`
  try {
    renameSync(directory, quarantine)
    rmSync(quarantine, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

async function withGate(directory, task, env, options = {}) {
  const gate = `${directory}.gate`
  mkdirSync(path.dirname(gate), { recursive: true, mode: 0o700 })
  const token = randomUUID()
  const started = Date.now()
  for (;;) {
    try {
      publishOwnerDirectory(gate, buildLeaseOwner(token, env, { purpose: 'gate' }))
      break
    } catch (error) {
      if (!contention(error, gate)) throw error
      const owner = readOwner(gate)
      const state = ownerState(owner, env)
      if (state === 'dead') {
        recoverDead(gate, state, env)
        continue
      }
      if (Date.now() - started >= (options.gateWaitMs ?? GATE_WAIT_MS)) {
        throw busyError(operatorMessage(gate, state === 'unknown' ? 'unknown' : 'live'), {
          reason: state === 'unknown' ? 'lease-identity-unknown' : 'gate-busy',
          path: gate,
        })
      }
      await sleep(20 + Math.floor(Math.random() * 30))
    }
  }
  try {
    return await task()
  } finally {
    try {
      if (readOwner(gate)?.token === token) rmSync(gate, { recursive: true, force: true })
    } catch {
      // A leftover gate remains fail-closed for the next owner.
    }
  }
}

function nextEpoch(directory) {
  const file = `${directory}.epoch`
  let previous = 0
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (Number.isSafeInteger(parsed) && parsed >= 0) previous = parsed
  } catch {
    try {
      const value = Number(readFileSync(file, 'utf8').trim())
      if (Number.isSafeInteger(value) && value >= 0) previous = value
    } catch {
      previous = 0
    }
  }
  const next = previous + 1
  writeDurableText(file, `${JSON.stringify(next)}\n`)
  return next
}

/**
 * Acquire a per-session local lease. Tests may pass explicit identity/probe
 * overrides as the third argument; production callers pass none.
 */
export async function acquireSessionLease(config, session, options = {}) {
  const env = leaseEnvironment(options)
  const directory = leasePath(config, session)
  return withGate(directory, () => {
    const token = randomUUID()
    const epoch = nextEpoch(directory)
    const publish = () => publishOwnerDirectory(directory, buildLeaseOwner(token, env, {
      epoch,
      purpose: options.purpose ?? 'writer',
    }))
    try {
      publish()
    } catch (error) {
      if (!contention(error, directory)) throw error
      const state = ownerState(readOwner(directory), env)
      if (state !== 'dead') {
        throw busyError(operatorMessage(directory, state), {
          reason: state === 'unknown' ? 'lease-identity-unknown' : 'lease-busy',
          path: directory,
        })
      }
      if (!recoverDead(directory, state, env)) {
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
    return {
      directory,
      token,
      epoch,
      async release() {
        if (released) return
        await withGate(directory, () => {
          if (readOwner(directory)?.token !== token) {
            released = true
            return
          }
          rmSync(directory, { recursive: true, force: true })
          released = true
        }, env)
      },
    }
  }, env, options)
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
