/**
 * Local filesystem writer lease for the curator's private journal.
 *
 * All acquisitions, releases, and stale-owner recovery pass through one gate
 * directory. That removes the old check-then-rename race where two contenders
 * could both decide an owner was dead and one could quarantine the other's
 * newly created live lease. This is a coordination device, not the authority
 * for session-log commits; those require the host's single-writer guarantee.
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { journalDirectory } from '../memory/journal.js'

const GATE_WAIT_MS = 15_000
const ORPHAN_GRACE_MS = 5_000
const GATE_ORPHAN_GRACE_MS = 30_000

function hashSession(session) {
  return createHash('sha256').update(String(session.id ?? session.sessionId ?? 'session')).digest('hex').slice(0, 32)
}

function leasePath(config, session) {
  return path.join(journalDirectory(config), '..', 'leases', hashSession(session))
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function readOwner(directory) {
  try {
    return JSON.parse(readFileSync(path.join(directory, 'owner.json'), 'utf8'))
  } catch {
    return null
  }
}

function ownProcess() {
  return {
    pid: process.pid,
    hostname: os.hostname(),
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  }
}

function ownerIsAlive(owner) {
  if (owner === null || typeof owner !== 'object') return false
  if (typeof owner.hostname === 'string' && owner.hostname !== os.hostname()) {
    // A local PID probe says nothing about a process on another host. Treat it
    // as live rather than corrupting its lease; an operator must resolve it.
    return true
  }
  return alive(owner.pid)
}

function oldEnough(directory, milliseconds) {
  try {
    return Date.now() - statSync(directory).mtimeMs > milliseconds
  } catch {
    return true
  }
}

function isStale(directory) {
  const owner = readOwner(directory)
  if (owner !== null) return !ownerIsAlive(owner)
  return oldEnough(directory, ORPHAN_GRACE_MS)
}

function sleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

function busyError(message) {
  const error = new Error(message)
  error.code = 'COMPACTION_BUSY'
  return error
}

/**
 * Serialise every lease mutation behind one mkdir gate. A crashed gate holder
 * is recovered only when it is provably dead (or, without owner metadata, old
 * enough that no acquisition still in progress could have created it).
 */
async function withGate(directory, task) {
  const gate = `${directory}.gate`
  mkdirSync(path.dirname(gate), { recursive: true })
  const token = randomUUID()
  const started = Date.now()
  for (;;) {
    try {
      mkdirSync(gate)
      writeFileSync(path.join(gate, 'owner.json'), JSON.stringify({ token, ...ownProcess() }), { mode: 0o600 })
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const owner = readOwner(gate)
      const stale = owner === null
        ? oldEnough(gate, GATE_ORPHAN_GRACE_MS)
        : !ownerIsAlive(owner)
      if (stale) {
        const quarantine = `${gate}.stale-${token}`
        try {
          renameSync(gate, quarantine)
          rmSync(quarantine, { recursive: true, force: true })
        } catch {
          // Another waiter recovered it; retry the atomic mkdir.
        }
        continue
      }
      if (Date.now() - started >= GATE_WAIT_MS) {
        throw busyError('context-curator: timed out waiting for the local lease gate')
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
      // A leftover gate is recovered by liveness or age on the next operation.
    }
  }
}

/**
 * Acquire a per-session local lease. Acquisition and release are asynchronous
 * because contenders may briefly wait for the recovery gate.
 */
export async function acquireSessionLease(config, session) {
  const directory = leasePath(config, session)
  return withGate(directory, () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        mkdirSync(directory)
        const token = randomUUID()
        writeFileSync(path.join(directory, 'owner.json'), JSON.stringify({ token, ...ownProcess() }), { mode: 0o600 })
        let released = false
        return {
          directory,
          async release() {
            if (released) return
            await withGate(directory, () => {
              if (readOwner(directory)?.token !== token) {
                released = true
                return
              }
              // Report a failed release instead of claiming success while the
              // live-owner marker is still on disk. The caller may safely
              // retry; recovery still never steals a live owner merely by age.
              rmSync(directory, { recursive: true, force: true })
              released = true
            })
          },
        }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        if (!isStale(directory)) {
          throw busyError('context-curator: another live curator writer owns this session')
        }
        const quarantine = `${directory}.stale-${randomUUID()}`
        try {
          renameSync(directory, quarantine)
          rmSync(quarantine, { recursive: true, force: true })
        } catch {
          // Another contender recovered it while we held the gate; re-check.
          if (existsSync(directory)) continue
        }
      }
    }
    throw busyError('context-curator: could not acquire the session writer lease')
  })
}
