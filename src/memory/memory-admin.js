/** Operator-facing inspection, export and deletion of curator private state. */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deleteFocusSnapshot } from '../focus/focus-store.js'

// Kept dependency-free from the DSH runtime so an operator can run this
// utility with plain Node outside a booted Harness process.
function journalDirectory(config) {
  if (typeof config?.stateDir === 'string' && config.stateDir.length > 0) {
    return path.join(config.stateDir, 'sessions')
  }
  return path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'context-curator', 'sessions')
}

export function journalFile(config, session) {
  const id = String(session.id ?? session.sessionId ?? 'session')
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 20)
  return path.join(journalDirectory(config), `${digest}.json`)
}

function stateRoot(config) {
  return path.dirname(journalDirectory(config))
}

function writeDurable(file, text) {
  mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 })
    const descriptor = openSync(temporary, 'r+')
    try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
    renameSync(temporary, file)
    try {
      const directory = openSync(path.dirname(file), 'r')
      try { fsyncSync(directory) } finally { closeSync(directory) }
    } catch (error) {
      if (!['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP', 'EACCES'].includes(error?.code)) throw error
    }
  } finally {
    if (existsSync(temporary)) rmSync(temporary, { force: true })
  }
}

function sessionHash(sessionId) {
  return createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32)
}

export function listStoredSessions(config) {
  const directory = journalDirectory(config)
  let names
  try {
    names = readdirSync(directory).filter(name => name.endsWith('.json'))
  } catch {
    return []
  }
  const sessions = []
  for (const name of names) {
    try {
      const parsed = JSON.parse(readFileSync(path.join(directory, name), 'utf8'))
      if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) continue
      sessions.push({
        sessionId: String(parsed.sessionId ?? ''),
        file: path.join(directory, name),
        updatedAt: parsed.updatedAt,
        active: parsed.entries.filter(item => item.status === 'active').length,
        archived: parsed.entries.filter(item => item.status === 'archived').length,
        forgotten: Number(parsed.retention?.forgotten ?? 0),
      })
    } catch {
      sessions.push({ sessionId: null, file: path.join(directory, name), corrupt: true })
    }
  }
  return sessions
}

export function exportSessionMemory(config, sessionId, destination) {
  const source = journalFile(config, { id: sessionId })
  if (!existsSync(source)) {
    const error = new Error('context-curator: no journal exists for that session')
    error.code = 'MEMORY_NOT_FOUND'
    throw error
  }
  const parsed = JSON.parse(readFileSync(source, 'utf8'))
  if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) {
    throw new Error('context-curator: refusing to export an unsupported or malformed journal')
  }
  const target = path.resolve(destination)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  return { source, destination: target, entries: parsed.entries.length }
}

/**
 * Delete one closed session's journal and resumable summary stages. A local
 * lease blocks deletion: an active writer may not lose its private state.
 * Stale leases are intentionally not removed here; resolve ownership first.
 */
export function deleteSessionMemory(config, sessionId) {
  const lease = path.join(stateRoot(config), 'leases', sessionHash(sessionId))
  if (existsSync(lease)) {
    const error = new Error('context-curator: a local writer lease still exists; stop the session and recover or remove the stale lease first')
    error.code = 'MEMORY_IN_USE'
    throw error
  }
  const file = journalFile(config, { id: sessionId })
  const tombstone = file.replace(/\.json$/, '.tombstone')
  // Write the durable deletion intent before removing the snapshot. A refresh
  // that already raced with this deletion must not make the facts visible
  // again; readers consult the tombstone before every journal read.
  writeDurable(tombstone, `${JSON.stringify({ sessionId, deletedAt: new Date().toISOString() })}\n`)
  let journalDeleted = false
  if (existsSync(file)) {
    rmSync(file, { force: true })
    journalDeleted = true
  }
  const staging = path.join(stateRoot(config), 'staging')
  let stagesDeleted = 0
  try {
    for (const name of readdirSync(staging)) {
      if (!name.startsWith(`${sessionHash(sessionId)}-`)) continue
      rmSync(path.join(staging, name), { force: true })
      stagesDeleted += 1
    }
  } catch {
    // No staging directory means there is nothing to remove.
  }
  deleteFocusSnapshot(config, sessionId)
  return { journalDeleted, stagesDeleted }
}
