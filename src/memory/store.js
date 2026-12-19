/**
 * Durable memory state independent of the booted DSH runtime.
 *
 * Paths, schema envelopes, tombstones, migrations, fact mutations and the
 * per-session writer lease live here so offline operator commands can run in
 * plain Node without loading @deepseek-ai/dsh-session or the summarizer.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyFactOperation } from './facts.js'
import { isSessionLeaseHeld, withCuratorLease } from '../runtime/lease.js'
import {
  StateStoreError,
  readStateDocument,
  writeStateDocument,
} from '../runtime/state-store.js'

const JOURNAL_VERSION = 2
const memoryLeaseContext = new AsyncLocalStorage()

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

function leaseRoot(config) {
  if (typeof config?.stateDir === 'string' && config.stateDir.length > 0) return path.resolve(config.stateDir)
  return path.resolve(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'context-curator')
}

function memoryLeaseKey(config, sessionId) {
  const root = leaseRoot(config)
  return `${process.platform === 'win32' ? root.toLowerCase() : root}\u0000${String(sessionId)}`
}

function assertLeaseMatches(config, sessionId, lease) {
  const invalid = message => Object.assign(new Error(`context-curator: ${message}`), { code: 'INVALID_LEASE' })
  if (lease === null || typeof lease !== 'object' || typeof lease.directory !== 'string'
    || typeof lease.release !== 'function') {
    throw invalid('invalid session lease supplied by caller')
  }
  const expected = path.join(
    leaseRoot(config),
    'leases',
    createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32),
  )
  const supplied = path.resolve(lease.directory)
  const same = process.platform === 'win32'
    ? supplied.toLowerCase() === expected.toLowerCase()
    : supplied === expected
  if (!same) throw invalid('supplied lease does not belong to the requested session and state directory')
  return lease
}

/** True only while the real on-disk owner record still matches this handle. */
function leaseStillHeld(config, sessionId, lease) {
  try {
    return isSessionLeaseHeld(config, sessionId, lease) === true
  } catch {
    return false
  }
}

/** Validate both the claimed directory and the actual live lease ownership. */
function assertLeaseHeld(config, sessionId, lease) {
  const checked = assertLeaseMatches(config, sessionId, lease)
  if (!leaseStillHeld(config, sessionId, checked)) {
    throw Object.assign(
      new Error('context-curator: supplied session lease is stale or no longer held for the requested session'),
      { code: 'INVALID_LEASE' },
    )
  }
  return checked
}

/**
 * Run `task` while holding the per-session writer lease, reentrantly.
 *
 * Every memory-admin read/write/mutation/deletion enters through this helper,
 * so none of them can run beside a concurrent deletion or writer. Nested calls
 * made inside `task` reuse the lease from the async context instead of trying
 * to acquire it twice (which would deadlock/return MEMORY_IN_USE), but only
 * while that context entry is active and its handle still owns the real
 * on-disk lease. Once the outer call finishes the entry is deactivated, so a
 * detached async descendant cannot reuse a released lease after another owner
 * acquires it; it must compete for the lease like any other caller. A caller
 * that already holds a lease may instead pass it as `options.lease`; its
 * directory and live ownership are verified and it remains owned (and
 * released) by the caller. There is no public path that skips the lease.
 */
export async function withMemoryLease(config, sessionId, task, options = {}) {
  const id = String(sessionId)
  const key = memoryLeaseKey(config, id)
  const parent = memoryLeaseContext.getStore()
  if (options.lease !== undefined) {
    const lease = assertLeaseHeld(config, id, options.lease)
    const store = new Map(parent ?? [])
    const entry = { lease, active: true }
    store.set(key, entry)
    try {
      return await memoryLeaseContext.run(store, () => task(lease))
    } finally {
      entry.active = false
    }
  }
  const inherited = parent?.get(key)
  if (inherited !== undefined && inherited.active === true
    && leaseStillHeld(config, id, inherited.lease)) {
    return task(inherited.lease)
  }
  return withCuratorLease(config, id, async lease => {
    const store = new Map(parent ?? [])
    const entry = { lease, active: true }
    store.set(key, entry)
    try {
      return await memoryLeaseContext.run(store, () => task(lease))
    } finally {
      entry.active = false
    }
  }, options)
}

function digest(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 20)
}

function sessionMismatchError(file, what) {
  return new StateStoreError(
    'STATE_CORRUPT',
    'session-mismatch',
    `context-curator: ${what} at ${path.basename(file)} belongs to a different session`,
    { file },
  )
}

function invalidSessionIdError(file, what) {
  return new StateStoreError(
    'STATE_CORRUPT',
    'invalid-session-id',
    `context-curator: ${what} at ${path.basename(file)} has an invalid sessionId`,
    { file },
  )
}

function validateJournalPayload(parsed, file, expectedSessionId = undefined) {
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
  // payload.sessionId is part of the document identity: a journal written for
  // another session must never be read, shown, exported or overwritten as if
  // it belonged to the requested one. A missing field stays readable for
  // compatibility with older v2 payloads and is backfilled on the next write.
  if (parsed.sessionId !== undefined) {
    if (typeof parsed.sessionId !== 'string' || parsed.sessionId.trim().length === 0) {
      throw invalidSessionIdError(file, 'memory journal')
    }
    if (expectedSessionId !== undefined && parsed.sessionId !== String(expectedSessionId)) {
      throw sessionMismatchError(file, 'memory journal')
    }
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
export function migrateJournalV1(parsed, sessionId, options = {}) {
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
  if (parsed.sessionId !== undefined) {
    if (typeof parsed.sessionId !== 'string' || parsed.sessionId.trim().length === 0) {
      throw new Error('legacy journal has an invalid sessionId')
    }
    if (options.expectedSessionId !== undefined && parsed.sessionId !== String(options.expectedSessionId)) {
      throw new StateStoreError(
        'STATE_CORRUPT',
        'session-mismatch',
        `context-curator: legacy memory journal${options.file ? ` at ${path.basename(options.file)}` : ''} belongs to a different session`,
        options.file === undefined ? {} : { file: options.file },
      )
    }
  }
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
export function migrateTombstoneV1(parsed, sessionId = 'session', options = {}) {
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
  if (parsed.sessionId !== undefined && options.expectedSessionId !== undefined
    && parsed.sessionId !== String(options.expectedSessionId)) {
    throw new StateStoreError(
      'STATE_CORRUPT',
      'session-mismatch',
      `context-curator: legacy memory tombstone${options.file ? ` at ${path.basename(options.file)}` : ''} belongs to a different session`,
      options.file === undefined ? {} : { file: options.file },
    )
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
 * Peek a state file for a raw legacy payload (a plain object without any
 * envelope marker). Undefined means "not a legacy payload" (or unreadable /
 * unparsable): the shared reader then reports the real condition itself.
 */
function peekLegacyRawPayload(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed
  if (parsed.format !== undefined || parsed.kind !== undefined || parsed.schemaVersion !== undefined) {
    return undefined
  }
  return parsed
}

/**
 * Read and validate one journal document through the shared migration path.
 * The returned status distinguishes a missing file from an already canonical
 * or freshly migrated envelope. With `adoptFallbackSession: false` an anonymous
 * legacy payload is returned as an unmodified read-only preview (status
 * `legacy`) instead of being rewritten under the caller-supplied id.
 */
export function readJournalFile(file, sessionId = 'session', options = {}) {
  const expectedSessionId = options.allowMismatchedSession === true ? undefined : String(sessionId)
  // A caller that only knows a filename digest (the operator listing) must not
  // adopt that digest as the owner of an anonymous legacy payload: migration
  // would write it into payload.sessionId and every later read by the real
  // session id would fail as a permanent session-mismatch. Such a caller gets
  // a read-only preview of the unchanged bytes instead; a legacy payload that
  // names its own session id is still migrated normally, which is safe.
  if (options.adoptFallbackSession === false) {
    const legacy = peekLegacyRawPayload(file)
    const anonymous = legacy !== undefined
      && !(legacy !== null && typeof legacy === 'object'
        && typeof legacy.sessionId === 'string' && legacy.sessionId.trim().length > 0)
    if (anonymous) {
      let preview
      try {
        preview = migrateJournalV1(legacy, String(sessionId), { expectedSessionId, file })
      } catch (error) {
        if (error instanceof StateStoreError) throw error
        throw new StateStoreError(
          'STATE_CORRUPT',
          'migration-invalid',
          `context-curator: legacy memory journal at ${path.basename(file)} cannot be read`,
          { file, cause: error },
        )
      }
      const payload = validateJournalPayload(preview.payload, file, expectedSessionId)
      return {
        status: 'legacy',
        payload,
        file,
        sessionIdKnown: false,
      }
    }
  }
  const result = readStateDocument(file, {
    kind: 'memory-journal',
    migrate: parsed => migrateJournalV1(parsed, String(sessionId), { expectedSessionId, file }),
  })
  if (result.status === 'missing') return result
  const parsed = validateJournalPayload(result.payload, file, expectedSessionId)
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
export function readTombstoneDocument(file, sessionId = 'session', options = {}) {
  const expectedSessionId = options.allowMismatchedSession === true ? undefined : String(sessionId)
  const result = readStateDocument(file, {
    kind: 'memory-tombstone',
    migrate: parsed => migrateTombstoneV1(parsed, sessionId, { expectedSessionId, file }),
  })
  if (result.status === 'missing') return result
  const payload = result.payload
  if (payload === null || typeof payload !== 'object'
    || typeof payload.deletedAt !== 'string' || payload.deletedAt.trim().length === 0) {
    throw new StateStoreError('STATE_CORRUPT', 'invalid-tombstone', 'context-curator: memory deletion marker is malformed', { file })
  }
  if (payload.sessionId !== undefined) {
    if (typeof payload.sessionId !== 'string' || payload.sessionId.trim().length === 0) {
      throw invalidSessionIdError(file, 'memory deletion marker')
    }
    if (expectedSessionId !== undefined && payload.sessionId !== String(expectedSessionId)) {
      throw sessionMismatchError(file, 'memory deletion marker')
    }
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
  const sessionId = String(session.id ?? session.sessionId ?? 'session')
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
  if (payload.sessionId === undefined) payload.sessionId = sessionId
  if (!Number.isSafeInteger(payload.generation) || payload.generation < 0) payload.generation = 0
  // A v2 payload may legally omit an entry revision (older writers did), and a
  // historical arithmetic bug could have produced a non-integer before this
  // write. Normalize the payload this writer is about to persist so one such
  // entry can never make the whole journal fail its own post-write validation.
  //
  // Scope, stated honestly: this is a write-side last resort for a caller-built
  // payload. It cannot repair bytes already on disk. `readJournalFile` validates
  // every stored entry's revision (`validateJournalPayload`) and rejects a
  // non-integer with STATE_CORRUPT/invalid-journal-entries, so a file that
  // already contains such a value never reaches this code. Recovering a file in
  // that state requires an operator repair (or an explicit migration), not a
  // write.
  if (Array.isArray(payload.entries)) {
    for (const item of payload.entries) {
      if (item !== null && typeof item === 'object' && !Number.isSafeInteger(item.revision)) {
        item.revision = 1
      }
    }
  }
  validateJournalPayload(payload, file, sessionId)
  writeStateDocument(file, payload, { kind: 'memory-journal' })
}

/** Explicit operator mutation: pin, unpin, supersede, forget, candidate or promote. */
export async function mutateJournal(config, session, operation, options = {}) {
  const sessionId = String(session.id ?? session.sessionId ?? 'session')
  return withMemoryLease(config, sessionId, async () => {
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
    // An operation that reports no durable change (for example re-observing an
    // identical model candidate) must not rewrite the journal. The returned
    // journal is the unchanged snapshot, so callers never see audit records
    // that were not persisted.
    if (result.changed === false) {
      return { journal: before, record: result.record }
    }
    writeJournal(config, session, result.journal)
    return { journal: result.journal, record: result.record }
  }, {
    purpose: 'fact-mutation',
    waitMs: options.waitMs ?? 0,
    lease: options.lease,
  })
}
