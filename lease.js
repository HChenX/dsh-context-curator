/** Filesystem lease for one curator writer per session across independent processes. */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { journalDirectory } from './journal.js'

function leasePath(config, session) {
  const id = String(session.id ?? session.sessionId ?? 'session')
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 32)
  return path.join(journalDirectory(config), '..', 'leases', digest)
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

function isStale(directory) {
  const owner = readOwner(directory)
  if (owner !== null) return !alive(owner.pid)
  try {
    // A process can crash between mkdir and owner.json creation. Give that
    // short window to finish, then treat the ownerless directory as stale.
    return Date.now() - statSync(directory).mtimeMs > 5_000
  } catch {
    return true
  }
}

/**
 * Acquire a per-session directory lease. mkdir is the atomic winner boundary.
 * A live owner is never evicted merely because a summary is taking a long
 * time; dead owners are removed through a unique quarantine name.
 */
export function acquireSessionLease(config, session) {
  const directory = leasePath(config, session)
  mkdirSync(path.dirname(directory), { recursive: true })
  const token = randomUUID()
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      mkdirSync(directory)
      writeFileSync(path.join(directory, 'owner.json'), JSON.stringify({
        token,
        pid: process.pid,
        createdAt: new Date().toISOString(),
      }))
      let released = false
      return {
        directory,
        release() {
          if (released) return
          released = true
          try {
            if (readOwner(directory)?.token !== token) return
            rmSync(directory, { recursive: true, force: true })
          } catch {
            // A stale-owner janitor may already have quarantined the directory.
          }
        },
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (!isStale(directory)) {
        const busy = new Error('context-curator: another live curator writer owns this session')
        busy.code = 'COMPACTION_BUSY'
        throw busy
      }
      const quarantine = `${directory}.stale-${token}-${attempt}`
      try {
        renameSync(directory, quarantine)
        rmSync(quarantine, { recursive: true, force: true })
      } catch {
        // Another contender recovered the stale owner first; retry mkdir.
        if (existsSync(directory)) continue
      }
    }
  }
  const error = new Error('context-curator: could not acquire the session writer lease')
  error.code = 'COMPACTION_BUSY'
  throw error
}
