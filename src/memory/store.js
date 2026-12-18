/**
 * Durable memory state independent of the booted DSH runtime.
 *
 * Paths, schema envelopes, tombstones, migrations, fact mutations and the
 * per-session writer lease live here so offline operator commands can run in
 * plain Node without loading @deepseek-ai/dsh-session or the summarizer.
 */

import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { applyFactOperation } from './facts.js'
import { withCuratorLease } from '../runtime/lease.js'
import {
  StateStoreError,
  readStateDocument,
  writeStateDocument,
} from '../runtime/state-store.js'

const JOURNAL_VERSION = 2

export function memoryDeletedError(message = 'context-curator: that session was forgotten; its private state cannot be written') {
  const error = new Error(message)
  error.code = 'MEMORY_DELETED'
  return error
}

export function journalDirectory(config) {
  if (typeof config?.stateDir === 'string' && config.stateDir.length > 0) {
    return path.join(config.stateDir, 'sessions')
  }
  return path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'context-curator', 'sessions')
}

function journalPath(config, session) {
  const id = String(session.id ?? session.sessionId ?? 'session')
  return path.join(journalDirectory(config), `${digest(id)}.json`)
}

export function journalTombstone(config, session) {
  const id = String(session.id ?? session.sessionId ?? 'session')
  return path.join(journalDirectory(config), `${digest(id)}.tombstone`)
}

export function journalFile(config, session) {
  return journalPath(config, session)
}

export function emptyJournal(sessionId) {
  return {
    version: JOURNAL_VERSION,
    sessionId,
    updatedAt: new Date().toISOString(),
    cursor: 0,
    generation: 0,
    pendingCalls: {},
    entries: [],
    audit: [],
    legacyMigrated: false,
  }
}

function digest(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 20)
}

function validateJournalPayload(parsed, file) {
  const valid = parsed?.version === JOURNAL_VERSION
    && Array.isArray(parsed.entries) && parsed.entries.every(item => (
      item !== null && typeof item === 'object'
      && typeof item.id === 'string' && typeof item.kind === 'string'
      && typeof item.text === 'string'
      && ['active', 'archived', 'candidate', 'superseded', 'deleted'].includes(item.status)
      && (item.revision === undefined || Number.isSafeInteger(item.revision))
    ))
    && (parsed.audit === undefined || Array.isArray(parsed.audit))
  if (!valid) {
    throw new StateStoreError(
      'STATE_CORRUPT',
      'invalid-journal-entries',
      `context-curator: invalid memory journal entries at ${path.basename(file)}`,
      { file },
    )
  }
  return parsed
}

function normalizeEntryV1(item) {
  const user = item.kind === 'directive' || item.kind === 'goal'
  return {
    ...item,
    authority: item.authority ?? (user ? 'user' : 'observed'),
    origin: item.origin ?? (user ? 'user' : 'tool'),
    pinned: item.pinned ?? false,
    protected: item.protected ?? item.kind !== 'file',
    revision: Number.isSafeInteger(item.revision) ? item.revision : 1,
  }
}

/** Single shared v1 -> v2 journal migration used by runtime and offline CLI. */
export function migrateJournalV1(parsed, sessionId) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('journal legacy payload is not an object')
  }
  if (Number.isSafeInteger(parsed.version) && parsed.version > JOURNAL_VERSION) {
    throw new StateStoreError(
      'STATE_NEWER',
      'newer-schema',
      `context-curator: memory journal version ${parsed.version} is newer than supported ${JOURNAL_VERSION}`,
    )
  }
  if (parsed.version !== 1) throw new Error(`unsupported legacy journal version ${String(parsed.version)}`)
  if (!Array.isArray(parsed.entries) || !parsed.entries.every(item => (
    item !== null && typeof item === 'object'
    && typeof item.id === 'string' && typeof item.kind === 'string'
    && typeof item.text === 'string'
    && (item.status === 'active' || item.status === 'archived')
  ))) throw new Error('legacy journal entries are malformed')
  return {
    fromVersion: 1,
    payload: {
      version: JOURNAL_VERSION,
      sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : sessionId,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      cursor: Number.isSafeInteger(parsed.cursor) && parsed.cursor >= 0 ? parsed.cursor : 0,
      generation: Number.isSafeInteger(parsed.generation) && parsed.generation >= 0 ? parsed.generation : 0,
      pendingCalls: parsed.pendingCalls !== null && typeof parsed.pendingCalls === 'object' && !Array.isArray(parsed.pendingCalls)
        ? parsed.pendingCalls
        : {},
      entries: parsed.entries.map(normalizeEntryV1),
      retention: parsed.retention !== null && typeof parsed.retention === 'object' ? parsed.retention : {},
      ...(parsed.recovered === undefined ? {} : { recovered: parsed.recovered }),
      audit: Array.isArray(parsed.audit) ? parsed.audit : [],
      legacyMigrated: true,
    },
  }
}

/** Single shared v1 tombstone migration used by runtime and offline CLI. */
export function migrateTombstoneV1(parsed, sessionId = 'session') {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('legacy tombstone is not an object')
  }
  if (Number.isSafeInteger(parsed.version) && parsed.version > 2) {
    throw new StateStoreError(
      'STATE_NEWER',
      'newer-schema',
      `context-curator: memory tombstone version ${parsed.version} is newer than supported 2`,
    )
  }
  if (parsed.version !== undefined && parsed.version !== 1) {
    throw new Error(`unsupported legacy tombstone version ${String(parsed.version)}`)
  }
  if (typeof parsed.deletedAt !== 'string' || parsed.deletedAt.trim().length === 0) {
    throw new Error('legacy tombstone has no non-empty deletedAt')
  }
  if (parsed.sessionId !== undefined
    && (typeof parsed.sessionId !== 'string' || parsed.sessionId.trim().length === 0)) {
    throw new Error('legacy tombstone has an invalid sessionId')
  }
  return {
    fromVersion: 1,
    payload: {
      version: 2,
      sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : String(sessionId),
      deletedAt: parsed.deletedAt,
    },
  }
}

/**
 * Read and validate one journal document through the shared migration path.
 * The returned status distinguishes a missing file from an already canonical
 * or freshly migrated envelope.
 */
export function readJournalFile(file, sessionId = 'session') {
  const result = readStateDocument(file, {
    kind: 'memory-journal',
    migrate: parsed => migrateJournalV1(parsed, String(sessionId)),
  })
  if (result.status === 'missing') return result
  const parsed = validateJournalPayload(result.payload, file)
  if (result.status === 'migrated') {
    Object.defineProperty(parsed, 'migrated', {
      configurable: true,
      enumerable: false,
      value: { fromVersion: 1, backup: result.backup },
    })
  }
  return { ...result, payload: parsed }
}

export function readJournalDocument(config, session) {
  const sessionId = String(session.id ?? session.sessionId ?? 'session')
  return readJournalFile(journalPath(config, session), sessionId)
}

/** Read and validate a tombstone file through the shared migration path. */
export function readTombstoneDocument(file, sessionId = 'session') {
  const result = readStateDocument(file, {
    kind: 'memory-tombstone',
    migrate: parsed => migrateTombstoneV1(parsed, sessionId),
  })
  if (result.status === 'missing') return result
  const payload = result.payload
  if (payload === null || typeof payload !== 'object'
    || typeof payload.deletedAt !== 'string' || payload.deletedAt.trim().length === 0) {
    throw new StateStoreError('STATE_CORRUPT', 'invalid-tombstone', 'context-curator: memory deletion marker is malformed', { file })
  }
  return { ...result, payload }
}

/** Typed tombstone reader shared with every private-state path. */
export function readJournalTombstone(config, session) {
  const result = readTombstoneDocument(
    journalTombstone(config, session),
    String(session.id ?? session.sessionId ?? 'session'),
  )
  if (result.status === 'missing') return null
  return result.payload
}

export function writeJournalTombstone(config, session) {
  const file = journalTombstone(config, session)
  const payload = {
    version: 2,
    sessionId: String(session.id ?? session.sessionId ?? 'session'),
    deletedAt: new Date().toISOString(),
  }
  return writeStateDocument(file, payload, { kind: 'memory-tombstone' })
}

export function readJournal(config, session) {
  const sessionId = session.id ?? session.sessionId ?? 'session'
  if (readJournalTombstone(config, session) !== null) {
    return { ...emptyJournal(sessionId), tombstoned: true, legacyMigrated: true }
  }
  const result = readJournalDocument(config, session)
  if (result.status === 'missing') return emptyJournal(sessionId)
  return result.payload
}

export function writeJournal(config, session, journal) {
  const file = journalPath(config, session)
  if (readJournalTombstone(config, session) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; its memory cannot be written')
  }
  let payload = journal
  // Keep schema 2 in the envelope payload and do not persist transient
  // migration diagnostics returned by readJournal.
  if (payload !== null && typeof payload === 'object' && 'migrated' in payload) {
    const { migrated: _migrated, ...clean } = payload
    payload = clean
  }
  payload.version = JOURNAL_VERSION
  if (!Number.isSafeInteger(payload.generation) || payload.generation < 0) payload.generation = 0
  validateJournalPayload(payload, file)
  writeStateDocument(file, payload, { kind: 'memory-journal' })
}

/** Explicit operator mutation: pin, unpin, supersede, forget, candidate or promote. */
export async function mutateJournal(config, session, operation, options = {}) {
  const sessionId = String(session.id ?? session.sessionId ?? 'session')
  return withCuratorLease(config, sessionId, async () => {
    if (readJournalTombstone(config, session) !== null) {
      throw memoryDeletedError('context-curator: that session was forgotten; its memory cannot be mutated')
    }
    // Re-read under the same lease as the runtime writer and deletion. Any
    // snapshot read before acquiring ownership is never used for a write.
    const before = readJournal(config, session)
    if (options.expectedGeneration !== undefined
      && before.generation !== options.expectedGeneration) {
      const error = new Error(
        `context-curator: memory journal generation changed (expected ${String(options.expectedGeneration)}, found ${String(before.generation)})`,
      )
      error.code = 'MEMORY_CONFLICT'
      throw error
    }
    const result = applyFactOperation(before, operation, options)
    if (readJournalTombstone(config, session) !== null) {
      throw memoryDeletedError('context-curator: that session was forgotten; its memory cannot be mutated')
    }
    writeJournal(config, session, result.journal)
    return { journal: result.journal, record: result.record }
  }, {
    purpose: 'fact-mutation',
    waitMs: options.waitMs ?? 0,
  })
}
