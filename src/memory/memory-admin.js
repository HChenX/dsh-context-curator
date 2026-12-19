/** Operator-facing inspection, export and deletion of curator private state. */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { deleteFocusSnapshot } from '../focus/focus-store.js'
import { deleteOmissionRecords } from '../compaction/omissions.js'
import { deleteSessionTransactions } from '../compaction/transaction-store.js'
import {
  journalDirectory,
  journalFile,
  journalTombstone,
  mutateJournal,
  readJournalDocument,
  readJournalFile,
  readTombstoneDocument,
  withMemoryLease,
} from './store.js'
import {
  STATE_FORMAT,
  StateStoreError,
  writeDurableText,
  writeStateDocument,
} from '../runtime/state-store.js'

// Kept free of DSH runtime imports so an operator can run this utility with
// plain Node outside a booted Harness process. withMemoryLease is re-exported
// for callers that need to hold one lease across several operator operations.
export { journalFile, withMemoryLease }

// Operator reads wait briefly for an in-flight writer/deletion so they can
// observe its durable outcome (deletion => MEMORY_DELETED) instead of failing
// on a momentary lease.
const OPERATOR_LEASE_WAIT_MS = 1_000

function stateRoot(config) {
  return path.dirname(journalDirectory(config))
}

function sessionHash(sessionId) {
  return createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32)
}

function deletedError(message) {
  const error = new Error(message)
  error.code = 'MEMORY_DELETED'
  return error
}

function notFoundError() {
  const error = new Error('context-curator: no journal exists for that session')
  error.code = 'MEMORY_NOT_FOUND'
  return error
}

/**
 * Resolve an operator-supplied session id for a private-state operation.
 *
 * `listStoredSessions` reports an ownerless or corrupt journal with
 * `sessionId: null`. Feeding that row straight back into `show`, `export`,
 * `delete` or a fact mutation used to `String(null)` it into the literal
 * session `"null"`: the command then wrote a tombstone and deleted private
 * state for a session that never existed, while the real journal stayed on
 * disk and the real session kept working. An unknown id therefore fails closed
 * before any lease, read or write. The bare strings `"null"`, `"undefined"`
 * and `"NaN"` are refused as well, because they are what a shell pipeline over
 * `list` output produces.
 */
export function requireSessionId(sessionId, action) {
  if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
    const placeholder = sessionId.trim()
    // The original string is kept verbatim (never trimmed) so addressing stays
    // byte-for-byte identical to the journal's own session id.
    if (placeholder !== 'null' && placeholder !== 'undefined' && placeholder !== 'NaN') return sessionId
  } else if (typeof sessionId === 'number' && Number.isSafeInteger(sessionId) && sessionId >= 0) {
    return String(sessionId)
  }
  const error = new Error(
    `context-curator: refusing to ${action}: the session id is unknown `
    + '(null, undefined or an empty/placeholder value). Use the exact sessionId reported by "list"; '
    + 'a row with sessionId null has no addressable owner.',
  )
  error.code = 'MEMORY_SESSION_UNKNOWN'
  throw error
}

/** Typed tombstone read for one explicitly requested session. */
function readTombstone(config, sessionId) {
  const file = journalTombstone(config, { id: sessionId })
  if (!existsSync(file)) return null
  return readTombstoneDocument(file, String(sessionId)).payload
}

function assertNotDeleted(config, sessionId, message) {
  if (readTombstone(config, sessionId) !== null) throw deletedError(message)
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
    const fallbackId = name.slice(0, -'.json'.length)
    try {
      // One parse per file: the shared document reader both validates the
      // document and exposes the embedded owner id, so listing must not
      // JSON.parse the same bytes a second time just to discover it.
      const result = readJournalFile(file, fallbackId, {
        allowMismatchedSession: true,
        // The filename is only a digest, never the real session id. Listing is
        // a read-only view: it must not migrate an anonymous legacy payload
        // under that digest, because the writeback would persist it as
        // payload.sessionId and make the real session a permanent
        // session-mismatch. A legacy payload that names its own id is still
        // migrated normally by the shared reader.
        adoptFallbackSession: false,
      })
      if (result.status === 'missing') continue
      const parsed = result.payload
      const embedded = typeof parsed?.sessionId === 'string' ? parsed.sessionId : null
      // An anonymous legacy payload has no owner the listing can name. It is
      // still readable, so report it with an unknown owner rather than
      // inventing the filename digest as a session id.
      const ownerKnown = result.status === 'legacy'
        ? result.sessionIdKnown === true
        : embedded !== null
      // The filename is the digest of the owning session id. A document that
      // names a different owner has been misplaced or copied here; never list
      // it as the session its filename would suggest.
      if (embedded !== null && embedded !== fallbackId
        && createHash('sha256').update(embedded).digest('hex').slice(0, 20) !== fallbackId) {
        sessions.push({ sessionId: null, file, corrupt: true, errorCode: 'STATE_CORRUPT' })
        continue
      }
      const effectiveId = embedded ?? fallbackId
      if (existsSync(tombstoneFile)) {
        // A marker that names another session is not deletion intent for this
        // file. Legacy markers without a sessionId still hide it.
        const marker = readTombstoneDocument(tombstoneFile, effectiveId, { allowMismatchedSession: true }).payload
        if (marker.sessionId === undefined || marker.sessionId === effectiveId) continue
      }
      if (parsed?.version !== 2 || !Array.isArray(parsed.entries)) {
        sessions.push({ sessionId: null, file, corrupt: true, errorCode: 'STATE_CORRUPT' })
        continue
      }
      sessions.push({
        sessionId: ownerKnown ? embedded : null,
        file,
        updatedAt: parsed.updatedAt,
        active: parsed.entries.filter(item => item.status === 'active').length,
        archived: parsed.entries.filter(item => item.status === 'archived').length,
        forgotten: Number(parsed.retention?.forgotten ?? 0),
        schemaVersion: result.document?.schemaVersion ?? 2,
        ...(ownerKnown ? {} : { ownerUnknown: true }),
      })
    } catch (error) {
      // Preserve the real failure code. Only an actual integrity/schema
      // violation is STATE_CORRUPT; an I/O or permission failure must not be
      // reported as damaged state.
      const code = typeof error?.code === 'string' && error.code.length > 0
        ? error.code
        : 'STATE_CORRUPT'
      sessions.push({
        sessionId: null,
        file,
        corrupt: code === 'STATE_CORRUPT',
        unsupported: code === 'STATE_NEWER' || code === 'STATE_UNSUPPORTED',
        newer: code === 'STATE_NEWER',
        errorCode: code,
      })
    }
  }
  return sessions
}

function exportConflict(message) {
  const error = new Error(`context-curator: refusing to export memory: ${message}`)
  error.code = 'MEMORY_EXPORT_CONFLICT'
  return error
}

function foldedPath(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/** Resolve symlinks/junctions for a path that may not exist yet. */
function canonicalPath(target) {
  const resolved = path.resolve(target)
  try {
    return realpathSync.native(resolved)
  } catch {
    let current = resolved
    const remainder = []
    for (;;) {
      const parent = path.dirname(current)
      if (parent === current) return resolved
      remainder.unshift(path.basename(current))
      current = parent
      try {
        return path.join(realpathSync.native(current), ...remainder)
      } catch {
        // Walk up until an existing ancestor can be canonicalised.
      }
    }
  }
}

function isInside(parent, child) {
  const relative = path.relative(foldedPath(parent), foldedPath(child))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/**
 * Validate an export destination without touching the filesystem. Exports may
 * never overwrite the source journal, a deletion marker, a directory or any
 * other file inside the curator's private state directory, including via a
 * symlink/junction or a differently-cased Windows path.
 */
function assertSafeExportDestination(config, sessionId, destination) {
  if (typeof destination !== 'string' || destination.trim().length === 0) {
    throw exportConflict('a destination file path is required')
  }
  if (/[\\/]$/.test(destination)) {
    throw exportConflict('the destination names a directory; choose a file path outside the curator state directory')
  }
  const resolved = path.resolve(destination)
  const sourceFile = journalFile(config, { id: sessionId })
  const stateDirectory = path.dirname(journalDirectory(config))
  const targetCanonical = canonicalPath(resolved)
  const sourceCanonical = canonicalPath(sourceFile)
  const tombstoneCanonical = canonicalPath(journalTombstone(config, { id: sessionId }))
  const rootCanonical = canonicalPath(stateDirectory)
  if (foldedPath(targetCanonical) === foldedPath(sourceCanonical)) {
    throw exportConflict('the destination is the session journal itself')
  }
  if (foldedPath(targetCanonical) === foldedPath(tombstoneCanonical)) {
    throw exportConflict('the destination is the session deletion marker')
  }
  // Private state lives in dedicated subdirectories of the curator state
  // root. Overwriting anything inside them (journal, backups, tombstones,
  // focus, staging, omissions, transactions, leases) is refused; unrelated
  // operator export files elsewhere (including directly in the state root,
  // as earlier releases allowed) remain valid destinations.
  for (const name of ['sessions', 'focus', 'staging', 'omissions', 'transactions', 'leases']) {
    const privateDirectory = canonicalPath(path.join(rootCanonical, name))
    if (isInside(privateDirectory, targetCanonical)) {
      throw exportConflict(`the destination is inside the curator private state directory (${name})`)
    }
  }
  if (existsSync(resolved)) {
    let stat
    try { stat = statSync(resolved) } catch { stat = null }
    if (stat === null) throw exportConflict('the destination cannot be inspected as a regular file')
    if (stat.isDirectory()) {
      throw exportConflict('the destination is a directory; choose a file path')
    }
    if (!stat.isFile()) throw exportConflict('the destination is not a regular file')
    if (existsSync(sourceFile)) {
      const sourceStat = statSync(sourceFile)
      if (stat.dev === sourceStat.dev && stat.ino === sourceStat.ino && stat.ino !== 0) {
        throw exportConflict('the destination is a hard link to the session journal')
      }
    }
  }
  return resolved
}

function assertExportablePayload(parsed) {
  if (parsed?.version !== 2 || !Array.isArray(parsed.entries)) {
    throw new StateStoreError('STATE_CORRUPT', 'invalid-journal', 'context-curator: refusing to export a malformed journal')
  }
}

export async function exportSessionMemory(config, sessionId, destination, options = {}) {
  const id = requireSessionId(sessionId, 'export memory')
  // Fail fast on an unsafe target before taking the session lease.
  assertSafeExportDestination(config, id, destination)
  return withMemoryLease(config, id, async () => {
    assertNotDeleted(config, id, 'context-curator: that session was forgotten; its memory is not exportable')
    const source = journalFile(config, { id })
    if (!existsSync(source)) throw notFoundError()
    const result = readJournalDocument(config, { id })
    if (result.status === 'missing') throw notFoundError()
    const parsed = result.payload
    assertExportablePayload(parsed)
    const exported = {
      format: STATE_FORMAT,
      kind: 'memory-journal-export',
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      payload: parsed,
    }
    // Re-verify deletion intent and destination identity immediately before
    // the only write. A deleted session is abandoned; nothing is written.
    assertNotDeleted(config, id, 'context-curator: that session was forgotten; its export was discarded')
    const target = assertSafeExportDestination(config, id, destination)
    writeDurableText(target, `${JSON.stringify(exported, null, 2)}\n`)
    return { source, destination: target, entries: parsed.entries.length }
  }, { purpose: 'memory-export', waitMs: options.waitMs ?? OPERATOR_LEASE_WAIT_MS, lease: options.lease })
}

function readMutableJournal(config, sessionId) {
  const file = journalFile(config, { id: sessionId })
  assertNotDeleted(config, sessionId, 'context-curator: that session was forgotten; its memory is not readable')
  if (!existsSync(file)) throw notFoundError()
  const result = readJournalDocument(config, { id: sessionId })
  if (result.status === 'missing') throw notFoundError()
  const payload = result.payload
  if (payload?.version !== 2 || !Array.isArray(payload.entries)) {
    throw new StateStoreError('STATE_CORRUPT', 'invalid-journal', 'context-curator: memory journal is malformed')
  }
  return { file, payload, document: result.document }
}

/** Read one session through the shared migration path under its writer lease. */
export async function showSessionMemory(config, sessionId, options = {}) {
  const id = requireSessionId(sessionId, 'show memory')
  return withMemoryLease(config, id, async () => {
    const { document, payload } = readMutableJournal(config, id)
    assertNotDeleted(config, id, 'context-curator: that session was forgotten; its memory is not readable')
    return document ?? {
      format: STATE_FORMAT,
      kind: 'memory-journal',
      schemaVersion: 2,
      payload,
    }
  }, { purpose: 'memory-show', waitMs: options.waitMs ?? OPERATOR_LEASE_WAIT_MS, lease: options.lease })
}

/** Apply an explicit fact operation under the shared per-session writer lease. */
export async function mutateSessionMemory(config, sessionId, operation, options = {}) {
  const id = requireSessionId(sessionId, 'mutate memory')
  const result = await mutateJournal(config, { id }, operation, options)
  return { record: result.record, audit: result.journal.audit.length }
}

export async function auditSessionMemory(config, sessionId, options = {}) {
  const id = requireSessionId(sessionId, 'audit memory')
  return withMemoryLease(config, id, async () => {
    const { payload } = readMutableJournal(config, id)
    assertNotDeleted(config, id, 'context-curator: that session was forgotten; its memory is not readable')
    return {
      audit: Array.isArray(payload.audit) ? payload.audit : [],
      dropped: Number(payload.auditDropped ?? 0),
    }
  }, { purpose: 'memory-audit', waitMs: options.waitMs ?? OPERATOR_LEASE_WAIT_MS, lease: options.lease })
}

/**
 * Delete one session's complete private state, reentrantly. The shared writer
 * lease excludes live mutations, exports and inspections; an in-flight short
 * writer is waited for so deletion wins the race. The tombstone is published
 * before any cleanup, so a crash midway leaves the session forgotten and a
 * later delete resumes it. Callers already holding the session lease may pass
 * it as options.lease or call this inside withMemoryLease.
 */
export async function deleteSessionMemory(config, sessionId, options = {}) {
  // Fail closed before any write: an unknown id must not be turned into the
  // literal "null" session, whose tombstone would hide a file that does not
  // exist while the real journal stays on disk.
  const id = requireSessionId(sessionId, 'delete memory')
  const result = await withMemoryLease(config, id, async (lease) => {
    const file = journalFile(config, { id })
    const tombstone = journalTombstone(config, { id })
    // Durable deletion intent is an integrity-checked envelope. If an existing
    // marker is corrupt or newer, refuse rather than overwrite its evidence.
    const existing = existsSync(tombstone) ? readTombstoneDocument(tombstone, id).payload : null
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
  }, { purpose: 'delete', waitMs: options.waitMs ?? 1_000, lease: options.lease })
  return result
}
