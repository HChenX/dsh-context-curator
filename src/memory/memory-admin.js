/** Operator-facing inspection, export and deletion of curator private state. */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { deleteFocusSnapshot } from '../focus/focus-store.js'
import { deleteOmissionRecords } from '../compaction/omissions.js'
import { deleteSessionTransactions } from '../compaction/transaction-store.js'
import { withCuratorLease } from '../runtime/lease.js'
import {
  journalDirectory,
  journalFile,
  journalTombstone,
  mutateJournal,
  readJournalDocument,
  readJournalFile,
  readTombstoneDocument,
} from './store.js'
import {
  STATE_FORMAT,
  StateStoreError,
  writeDurableText,
  writeStateDocument,
} from '../runtime/state-store.js'

// Kept free of DSH runtime imports so an operator can run this utility with
// plain Node outside a booted Harness process.
export { journalFile }

function stateRoot(config) {
  return path.dirname(journalDirectory(config))
}

function sessionHash(sessionId) {
  return createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32)
}

function readTombstone(file, sessionId = undefined) {
  const result = readTombstoneDocument(file, sessionId ?? file)
  if (result.status === 'missing') return null
  return result.payload
}

function sessionIdFromFile(file, fallback) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof parsed?.sessionId === 'string') return parsed.sessionId
    if (typeof parsed?.payload?.sessionId === 'string') return parsed.payload.sessionId
  } catch {
    // The callers report malformed journals through the normal reader.
  }
  return fallback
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
    const file = path.join(directory, name)
    const tombstoneFile = file.replace(/\.json$/, '.tombstone')
    try {
      if (existsSync(tombstoneFile)
        && readTombstone(tombstoneFile, sessionIdFromFile(file, name.slice(0, -'.json'.length))) !== null) {
        continue
      }
      const result = readJournalFile(file, name.slice(0, -'.json'.length))
      if (result.status === 'missing') continue
      const parsed = result.payload
      if (parsed?.version !== 2 || !Array.isArray(parsed.entries)) {
        sessions.push({ sessionId: null, file, corrupt: true, errorCode: 'STATE_CORRUPT' })
        continue
      }
      sessions.push({
        sessionId: String(parsed.sessionId ?? ''),
        file,
        updatedAt: parsed.updatedAt,
        active: parsed.entries.filter(item => item.status === 'active').length,
        archived: parsed.entries.filter(item => item.status === 'archived').length,
        forgotten: Number(parsed.retention?.forgotten ?? 0),
        schemaVersion: result.document?.schemaVersion ?? 2,
      })
    } catch (error) {
      if (error instanceof StateStoreError) {
        sessions.push({
          sessionId: null,
          file,
          corrupt: error.code === 'STATE_CORRUPT',
          unsupported: error.code === 'STATE_NEWER' || error.code === 'STATE_UNSUPPORTED',
          newer: error.code === 'STATE_NEWER',
          errorCode: error.code,
        })
      } else {
        sessions.push({ sessionId: null, file, corrupt: true, errorCode: 'STATE_CORRUPT' })
      }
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
  const tombstone = source.replace(/\.json$/, '.tombstone')
  if (existsSync(tombstone) && readTombstone(tombstone, String(sessionId)) !== null) {
    const error = new Error('context-curator: that session was forgotten; its memory is not exportable')
    error.code = 'MEMORY_DELETED'
    throw error
  }
  const result = readJournalDocument(config, { id: sessionId })
  if (result.status === 'missing') {
    const error = new Error('context-curator: no journal exists for that session')
    error.code = 'MEMORY_NOT_FOUND'
    throw error
  }
  const parsed = result.payload
  if (parsed?.version !== 2 || !Array.isArray(parsed.entries)) {
    throw new StateStoreError('STATE_CORRUPT', 'invalid-journal', 'context-curator: refusing to export a malformed journal')
  }
  const target = path.resolve(destination)
  const exported = {
    format: STATE_FORMAT,
    kind: 'memory-journal-export',
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    payload: parsed,
  }
  writeDurableText(target, `${JSON.stringify(exported, null, 2)}\n`)
  return { source, destination: target, entries: parsed.entries.length }
}

function readMutableJournal(config, sessionId) {
  const file = journalFile(config, { id: sessionId })
  const tombstone = file.replace(/\.json$/, '.tombstone')
  if (existsSync(tombstone) && readTombstone(tombstone, String(sessionId)) !== null) {
    const error = new Error('context-curator: that session was forgotten; its memory cannot be mutated')
    error.code = 'MEMORY_DELETED'
    throw error
  }
  if (!existsSync(file)) {
    const error = new Error('context-curator: no journal exists for that session')
    error.code = 'MEMORY_NOT_FOUND'
    throw error
  }
  const result = readJournalDocument(config, { id: sessionId })
  const payload = result.payload
  if (payload?.version !== 2 || !Array.isArray(payload.entries)) {
    throw new StateStoreError('STATE_CORRUPT', 'invalid-journal', 'context-curator: memory journal is malformed')
  }
  return { file, payload, document: result.document }
}

/** Read one session through the shared migration path for `memory.mjs show`. */
export function showSessionMemory(config, sessionId) {
  const { document, payload } = readMutableJournal(config, sessionId)
  return document ?? {
    format: STATE_FORMAT,
    kind: 'memory-journal',
    schemaVersion: 2,
    payload,
  }
}

/** Apply an explicit fact operation under the shared per-session writer lease. */
export async function mutateSessionMemory(config, sessionId, operation, options = {}) {
  const result = await mutateJournal(config, { id: String(sessionId) }, operation, options)
  return { record: result.record, audit: result.journal.audit.length }
}

export function auditSessionMemory(config, sessionId) {
  const { payload } = readMutableJournal(config, sessionId)
  return {
    audit: Array.isArray(payload.audit) ? payload.audit : [],
    dropped: Number(payload.auditDropped ?? 0),
  }
}

/**
 * Delete one session's complete private state, reentrantly. The shared writer
 * lease excludes live mutations; an in-flight short writer is waited for so
 * deletion wins the race. The tombstone is published before any cleanup, so a
 * crash midway leaves the session forgotten and a later delete resumes it.
 */
export async function deleteSessionMemory(config, sessionId, options = {}) {
  const id = String(sessionId)
  const result = await withCuratorLease(config, id, async (lease) => {
    const file = journalFile(config, { id })
    const tombstone = journalTombstone(config, { id })
    // Durable deletion intent is an integrity-checked envelope. If an existing
    // marker is corrupt or newer, refuse rather than overwrite its evidence.
    const existing = existsSync(tombstone) ? readTombstone(tombstone, id) : null
    if (existing === null) {
      writeStateDocument(tombstone, {
        version: 2,
        sessionId: id,
        deletedAt: new Date().toISOString(),
      }, { kind: 'memory-tombstone' })
    }
    const journalDeleted = existsSync(file)
    const digest = createHash('sha256').update(id).digest('hex').slice(0, 20)
    const tombstoneName = path.basename(tombstone)
    const journalDir = path.dirname(file)
    let names = []
    try { names = readdirSync(journalDir) } catch { /* no journal directory */ }
    for (const name of names) {
      if (name === tombstoneName) continue
      if (!name.startsWith(`${digest}.`)) continue
      rmSync(path.join(journalDir, name), { recursive: true, force: true })
    }
    const staging = path.join(stateRoot(config), 'staging')
    let stagesDeleted = 0
    try {
      for (const name of readdirSync(staging)) {
        if (!name.startsWith(`${sessionHash(id)}-`)) continue
        rmSync(path.join(staging, name), { recursive: true, force: true })
        stagesDeleted += 1
      }
    } catch {
      // No staging directory means there is nothing to remove.
    }
    deleteFocusSnapshot(config, id)
    const omissionsDeleted = deleteOmissionRecords(config, id)
    deleteSessionTransactions(config, id)
    // Coordination history is part of this forgotten session's private state.
    // Remove it while the lease is still held, before another writer can exist.
    try { rmSync(`${lease.directory}.epoch`, { force: true }) } catch { /* audit leftover */ }
    return { journalDeleted, stagesDeleted, omissionsDeleted }
  }, { purpose: 'delete', waitMs: options.waitMs ?? 1_000 })
  return result
}
