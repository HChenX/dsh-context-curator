/**
 * Durable compaction transaction intents.
 *
 * One integrity-checked document records the intent, frozen preconditions, the
 * exact summary result, and landing coordinates. It is a sidecar for
 * reconciliation; the session log remains the authority for conversation
 * history. A transaction id is the compactionId written into the log markers,
 * so recovery can match the sidecar to the append-only log without guessing.
 */

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  STATE_FORMAT,
  STATE_SCHEMA_VERSION,
  StateStoreError,
  readStateDocument,
  stateChecksum,
  writeStateDocument,
} from '../runtime/state-store.js'
import { memoryDeletedError, readJournalTombstone } from '../memory/store.js'

function stateRoot(config) {
  if (typeof config?.stateDir === 'string' && config.stateDir.length > 0) return config.stateDir
  return path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'context-curator')
}

const TERMINAL_STATES = new Set(['committed', 'failed'])
const KNOWN_STATES = new Set([
  'intent', 'summary_started', 'summary_ready', 'committing', 'committed', 'failed', 'uncertain',
])
// Explicit forward-only transition table. Same-state updates are allowed for
// idempotent metadata writes. `summary_ready`/`committing` -> `failed` is
// allowed only through the coordinator's explicit unpublished-rollback option;
// `failed` -> `summary_ready` is the explicit reopen path used after a failure
// whose log proved nothing was published. Every other backward or unknown
// transition is rejected before any terminal witness is touched.
//
// `summary_started` -> `committed` and `failed` -> `committed` are deliberately
// absent: a stored view that never recorded the published summary, or that
// recorded it as failed, may only be promoted by the explicit reconcile-forward
// option below, with the landing coordinates of the complete
// start/summary/replacement/end log that proves the publication.
//
// `intent` -> `committed` stays in the table for direct callers (tests and
// migration tooling that construct a terminal record without a log). A
// production recovery path must not use it: it must pass `reconcileFromLog`
// with validated landing coordinates so the promotion is tied to the appended
// evidence.
const ALLOWED_STATE_TRANSITIONS = Object.freeze({
  intent: new Set(['intent', 'summary_started', 'summary_ready', 'committing', 'committed', 'failed', 'uncertain']),
  summary_started: new Set(['summary_started', 'summary_ready', 'failed', 'uncertain']),
  summary_ready: new Set(['summary_ready', 'committing', 'committed']),
  committing: new Set(['committing', 'committed']),
  committed: new Set(['committed']),
  failed: new Set(['failed', 'summary_ready']),
  uncertain: new Set(['uncertain']),
})
const UNPUBLISHED_ROLLBACK_STATES = new Set(['summary_ready', 'committing'])
// Stored views whose sidecar never recorded the published summary: either the
// write that would have recorded it was lost (`intent`/`summary_started`), or
// the record already claimed a failure (`failed`). A complete log can still
// prove that the checkpoint landed; promoting them to `committed` requires the
// explicit reconcile-forward option plus the landing coordinates, so an error
// path can never silently publish one of them.
const RECONCILE_FORWARD_STATES = new Set(['intent', 'summary_started', 'failed'])
// Identity, schema and bookkeeping fields are owned by the store. A patch may
// never rewrite them, even to the value they already hold.
const IMMUTABLE_PATCH_FIELDS = Object.freeze([
  'version', 'txnId', 'sessionId', 'revision', 'createdAt', 'updatedAt',
])
// Transaction ids are the log compactionId and are used as a file name. Only a
// conservative single-segment slug or UUID is accepted: no separators, no
// `..`, no leading/trailing dots and no Windows device names.
const TRANSACTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const TERMINAL_INDEX_KIND = 'compaction-transaction-terminal'
export const DEFAULT_TERMINAL_KEEP = 64
export const DEFAULT_TERMINAL_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

export function isValidTransactionId(txnId) {
  if (typeof txnId !== 'string'
    || txnId.length === 0
    || txnId.length > 128
    || !TRANSACTION_ID_PATTERN.test(txnId)
    || txnId.includes('..')) return false
  // Windows reserves device names even when an extension or trailing
  // spaces/dots follow them: `con.foo`, `nul.txt`, `com1.log` and `CON.x.y`
  // are all the same device as `CON`. Check the stem before the first dot.
  const stem = txnId.split('.', 1)[0].replace(/[ .]+$/u, '')
  return !WINDOWS_RESERVED_NAME.test(stem)
}

function invalidTransactionId(txnId) {
  return new StateStoreError(
    'STATE_CORRUPT',
    'invalid-transaction-id',
    `context-curator: invalid transaction id ${JSON.stringify(txnId)}`,
  )
}

function assertTransactionId(txnId) {
  if (!isValidTransactionId(txnId)) throw invalidTransactionId(txnId)
  return txnId
}

export function transactionDirectory(config, sessionId) {
  const hash = createHash('sha256').update(String(sessionId ?? 'session')).digest('hex').slice(0, 24)
  return path.join(stateRoot(config), 'transactions', hash)
}

export function transactionFile(config, sessionId, txnId) {
  assertTransactionId(txnId)
  const directory = path.resolve(transactionDirectory(config, sessionId))
  const file = path.resolve(directory, `${txnId}.json`)
  // Defense in depth: after the character-set check the resolved file must
  // still be a direct child of this session's transaction directory.
  if (path.dirname(file) !== directory || path.basename(file) !== `${txnId}.json`) {
    throw invalidTransactionId(txnId)
  }
  return file
}

function terminalIndexFile(config, sessionId, txnId) {
  const hash = createHash('sha256').update(String(txnId)).digest('hex').slice(0, 32)
  return path.join(transactionDirectory(config, sessionId), 'terminal-index', `${hash}.json`)
}

function terminalRecordIntegrity(record) {
  return stateChecksum('compaction-transaction', STATE_SCHEMA_VERSION, record)
}

function terminalIndexMatches(index, record) {
  return index !== null
    && index.txnId === record.txnId
    && String(index.sessionId) === String(record.sessionId)
    && index.state === record.state
    && index.revision === record.revision
    && index.updatedAt === record.updatedAt
    && index.recordIntegrity === terminalRecordIntegrity(record)
}

function writeTerminalIndex(config, sessionId, record) {
  // The attachment binds the exact terminal record revision/content. A later
  // reopen or state change therefore cannot reuse this index as evidence.
  writeStateDocument(terminalIndexFile(config, sessionId, record.txnId), {
    txnId: record.txnId,
    sessionId: record.sessionId,
    state: record.state,
    revision: record.revision,
    updatedAt: record.updatedAt,
    recordIntegrity: terminalRecordIntegrity(record),
  }, { kind: TERMINAL_INDEX_KIND, backupExisting: true })
}

function removeTerminalIndex(config, sessionId, txnId) {
  const file = terminalIndexFile(config, sessionId, txnId)
  if (existsSync(file)) rmSync(file, { force: true })
}

function quarantineDirectory(config, sessionId) {
  return path.join(transactionDirectory(config, sessionId), 'quarantine')
}

function migrateLegacy(parsed) {
  // No pre-0.8 transaction files exist. Reject a raw file rather than guessing
  // it is an old intent that could be replayed with wrong preconditions.
  if (parsed && parsed.version === 3) {
    throw new StateStoreError('STATE_NEWER', 'newer-schema', 'transaction schema is newer than supported')
  }
  throw new Error('unsupported legacy transaction document')
}

function corruptTransaction(file, reason, detail = 'invalid transaction document') {
  return new StateStoreError(
    'STATE_CORRUPT',
    reason,
    `context-curator: ${detail} ${path.basename(file)}`,
    { file },
  )
}

function validate(payload, file, expected = {}) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)
    || payload.version !== 2
    || typeof payload.txnId !== 'string' || typeof payload.sessionId !== 'string'
    || typeof payload.state !== 'string') {
    throw corruptTransaction(file, 'invalid-transaction')
  }
  const nameTxnId = expected.txnId ?? path.basename(file, '.json')
  if (!isValidTransactionId(nameTxnId) || payload.txnId !== nameTxnId) {
    throw corruptTransaction(file, 'transaction-id-mismatch', 'transaction id does not match its file name:')
  }
  if (expected.sessionId !== undefined && String(payload.sessionId) !== String(expected.sessionId)) {
    throw corruptTransaction(file, 'transaction-session-mismatch', 'transaction session does not match its directory:')
  }
  if (!KNOWN_STATES.has(payload.state)) {
    throw corruptTransaction(
      file,
      'invalid-transaction-state',
      `transaction has unknown state ${JSON.stringify(payload.state)}:`,
    )
  }
  if (!Number.isSafeInteger(payload.revision) || payload.revision < 0
    || typeof payload.createdAt !== 'string' || typeof payload.updatedAt !== 'string') {
    throw corruptTransaction(file, 'invalid-transaction-revision')
  }
  return payload
}

function recoveryConflict(message) {
  const error = new Error(`context-curator: ${message}`)
  error.code = 'CURATION_RECOVERY_REQUIRED'
  return error
}

/**
 * Reconcile-forward evidence: the published lifecycle coordinates of the
 * complete start/summary/replacement/end log plus the explicit
 * `reconciledFromLog` marker. Without them the promotion is refused, so a
 * summary_started sidecar cannot be turned into a commit by a stray call.
 */
function assertReconcileLanding(patch, txnId) {
  const landing = patch.landing
  const invalid = landing === null || typeof landing !== 'object' || Array.isArray(landing)
    || patch.reconciledFromLog !== true
    || !Number.isSafeInteger(landing.startSeq)
    || !Number.isSafeInteger(landing.summarySeq)
    || !Number.isSafeInteger(landing.endSeq)
    || !(landing.startSeq < landing.summarySeq && landing.summarySeq < landing.endSeq)
    || !Array.isArray(landing.shadowedSeqs)
    || landing.shadowedSeqs.length === 0
    || landing.shadowedSeqs.some(seq => !Number.isSafeInteger(seq))
  if (invalid) {
    throw recoveryConflict(
      `refusing to reconcile transaction ${txnId} from the log without validated landing coordinates`,
    )
  }
}

export function beginTransaction(config, record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new StateStoreError(
      'STATE_CORRUPT', 'invalid-transaction', 'context-curator: transaction record must be an object',
    )
  }
  if (readJournalTombstone(config, { id: String(record.sessionId ?? 'session') }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; transactions cannot be created')
  }
  const txnId = assertTransactionId(record.txnId)
  const sessionId = record.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new StateStoreError(
      'STATE_CORRUPT', 'invalid-transaction-session', 'context-curator: transaction sessionId must be a non-empty string',
    )
  }
  const now = new Date().toISOString()
  // Reserved fields are written after the caller payload so a record can never
  // pin its own schema version, state, revision or identity.
  const payload = {
    ...record,
    version: 2,
    txnId,
    sessionId,
    state: 'intent',
    revision: 0,
    createdAt: now,
    updatedAt: now,
  }
  const file = transactionFile(config, sessionId, txnId)
  if (existsSync(file)) {
    // Never overwrite an existing transaction: it may be a live intent or a
    // terminal record whose terminal index is evidence. `begin` is create-only.
    const error = new Error(`context-curator: transaction ${txnId} already exists`)
    error.code = 'CURATION_TRANSACTION_EXISTS'
    throw error
  }
  // A new id cannot have a terminal witness. Any orphan index under this id
  // belongs to deleted bytes and must not be able to quarantine a future
  // corrupt pending revision of the new record.
  removeTerminalIndex(config, sessionId, txnId)
  writeStateDocument(file, payload, { kind: 'compaction-transaction' })
  return payload
}

export function readTransaction(config, sessionId, txnId) {
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; transactions are not readable')
  }
  const file = transactionFile(config, sessionId, txnId)
  const result = readStateDocument(file, { kind: 'compaction-transaction', migrate: migrateLegacy })
  if (result.status === 'missing') return null
  return validate(result.payload, file, { sessionId, txnId })
}

export function updateTransaction(config, sessionId, txnId, patch, options = {}) {
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; transactions cannot be written')
  }
  assertTransactionId(txnId)
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new StateStoreError(
      'STATE_CORRUPT', 'invalid-transaction-patch', 'context-curator: transaction patch must be an object',
    )
  }
  for (const field of IMMUTABLE_PATCH_FIELDS) {
    if (Object.hasOwn(patch, field)) {
      throw recoveryConflict(`refusing to modify immutable field ${field} of transaction ${txnId}`)
    }
  }
  const current = readTransaction(config, sessionId, txnId)
  if (current === null) {
    throw recoveryConflict('transaction intent is missing')
  }
  // State is a strict, explicit transition table. A published summary or a
  // terminal record is never downgraded by an error path; only the explicit
  // unpublished-rollback recovery may dismiss summary_ready/committing after
  // the log proves no summary or replacement marker ever landed.
  const requestedState = patch.state === undefined ? current.state : patch.state
  if (typeof requestedState !== 'string' || !KNOWN_STATES.has(requestedState)) {
    throw recoveryConflict(
      `refusing unknown transaction state ${JSON.stringify(requestedState)} for transaction ${txnId}`,
    )
  }
  const unpublishedRollback = options.allowUnpublishedRollback === true
    && UNPUBLISHED_ROLLBACK_STATES.has(current.state)
    && requestedState === 'failed'
  // Reconcile-forward: a complete append-only log proves that this transaction
  // published its checkpoint even though the sidecar write that recorded the
  // summary was lost. Only the explicit option with validated landing
  // coordinates may promote such a stored view; it is forward-only and never
  // touches a terminal record.
  const reconcileForward = options.reconcileFromLog === true
    && requestedState === 'committed'
    && RECONCILE_FORWARD_STATES.has(current.state)
  if (reconcileForward) assertReconcileLanding(patch, txnId)
  const allowed = ALLOWED_STATE_TRANSITIONS[current.state]
  if (allowed === undefined) {
    throw recoveryConflict(`transaction ${txnId} has unknown stored state ${JSON.stringify(current.state)}`)
  }
  if (!allowed.has(requestedState) && !unpublishedRollback && !reconcileForward) {
    throw recoveryConflict(
      `refusing to downgrade transaction ${txnId} from ${current.state} to ${requestedState}`,
    )
  }
  const next = {
    ...current,
    ...patch,
    version: current.version,
    txnId: current.txnId,
    sessionId: current.sessionId,
    state: requestedState,
    revision: (Number.isSafeInteger(current.revision) ? current.revision : 0) + 1,
    updatedAt: new Date().toISOString(),
  }
  const nextIsTerminal = TERMINAL_STATES.has(next.state)
  // Moving from a terminal state to a pending one invalidates the old witness
  // before the pending bytes are published (the existing reopen path). A
  // same-state terminal metadata update keeps the old witness in place until
  // the new record and refreshed witness are both durable, so a failed write
  // cannot orphan terminal evidence.
  if (TERMINAL_STATES.has(current.state) && !nextIsTerminal) {
    removeTerminalIndex(config, sessionId, txnId)
  }
  writeStateDocument(transactionFile(config, sessionId, txnId), next, { kind: 'compaction-transaction' })
  if (nextIsTerminal) {
    // The index is a separate, integrity-checked terminal witness. It is
    // written only after the terminal record itself was durably published, so
    // an index entry can never turn an uncommitted/pending record terminal.
    // Failure to publish this auxiliary witness must never turn an already
    // committed transaction into a reported commit failure; a later scan
    // validates the terminal record and backfills the index.
    try {
      writeTerminalIndex(config, sessionId, next)
    } catch (error) {
      Object.defineProperty(next, 'terminalIndexWarning', {
        value: error instanceof Error ? error.message : String(error),
        enumerable: false,
        configurable: true,
      })
    }
  }
  return next
}

function recoveryError(error) {
  const wrapped = new Error(`context-curator: transaction store needs operator review: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  wrapped.code = error?.code === 'STATE_NEWER' ? 'CURATION_STATE_NEWER' : 'CURATION_RECOVERY_REQUIRED'
  return wrapped
}

function readTerminalIndex(config, sessionId, txnId) {
  const file = terminalIndexFile(config, sessionId, txnId)
  let result
  try {
    result = readStateDocument(file, { kind: TERMINAL_INDEX_KIND })
  } catch {
    // A corrupt/newer witness cannot prove anything; the transaction record
    // stays subject to the normal fail-closed classification.
    return null
  }
  if (result.status === 'missing') return null
  const payload = result.payload
  if (payload === null || typeof payload !== 'object'
    || typeof payload.txnId !== 'string' || payload.txnId !== txnId
    || String(payload.sessionId ?? '') !== String(sessionId)
    || !TERMINAL_STATES.has(payload.state)
    || !Number.isSafeInteger(payload.revision)
    || typeof payload.updatedAt !== 'string'
    || typeof payload.recordIntegrity !== 'string') return null
  return payload
}

/**
 * A newer/older envelope can only be trusted as terminal evidence when its
 * complete checksum verifies over the payload and the payload names this
 * session/transaction with a terminal state. Current-schema documents are
 * validated by the normal reader instead.
 */
function verifiedTerminalEnvelope(parsed, sessionId, txnId) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (parsed.format !== STATE_FORMAT || parsed.kind !== 'compaction-transaction') return null
  if (!Number.isSafeInteger(parsed.schemaVersion) || parsed.schemaVersion < 1) return null
  if (parsed.schemaVersion === STATE_SCHEMA_VERSION) return null
  const payload = parsed.payload
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null
  if (typeof parsed.integrity !== 'string') return null
  let expected
  try {
    expected = stateChecksum('compaction-transaction', parsed.schemaVersion, payload)
  } catch {
    return null
  }
  if (expected !== parsed.integrity) return null
  if (typeof payload.txnId !== 'string' || payload.txnId !== txnId) return null
  if (String(payload.sessionId ?? '') !== String(sessionId)) return null
  if (!TERMINAL_STATES.has(payload.state)) return null
  return { state: payload.state, schemaVersion: parsed.schemaVersion, source: 'checksum' }
}

/**
 * Prove that a record which failed normal integrity/validation is a historical
 * terminal record. Raw JSON `state` alone is never sufficient.
 */
function terminalEvidence(config, file, name, sessionId) {
  const txnId = name.slice(0, -'.json'.length)
  let text
  let parsed
  try {
    text = readFileSync(file, 'utf8')
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const index = readTerminalIndex(config, sessionId, txnId)
  if (index !== null) {
    // If the current bytes still look like a transaction payload, require the
    // index to match that payload. A reopened/replaced pending record therefore
    // invalidates an older terminal witness even if its envelope is corrupt.
    let stale = false
    const payload = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed.payload
      : undefined
    if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      && payload.version === 2 && payload.txnId === txnId
      && String(payload.sessionId ?? '') === String(sessionId)
      && typeof payload.state === 'string' && Number.isSafeInteger(payload.revision)) {
      let integrity
      try {
        integrity = terminalRecordIntegrity(payload)
      } catch {
        integrity = undefined
      }
      if (integrity !== index.recordIntegrity
        || payload.state !== index.state
        || payload.revision !== index.revision
        || payload.updatedAt !== index.updatedAt) stale = true
    }
    if (!stale) return { state: index.state, source: 'index' }
  }
  if (text === undefined || parsed === undefined) return null
  return verifiedTerminalEnvelope(parsed, sessionId, txnId)
}

function quarantineFile(config, sessionId, file, warning) {
  const directory = quarantineDirectory(config, sessionId)
  let destination = path.join(directory, path.basename(file))
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (existsSync(destination)) {
      destination = path.join(directory, `${path.basename(file)}.${Date.now()}`)
    }
    renameSync(file, destination)
    try {
      removeTerminalIndex(config, sessionId, path.basename(file, '.json'))
    } catch (error) {
      warning.indexCleanupFailed = error instanceof Error ? error.message : String(error)
      warning.message = `${warning.message}; terminal index cleanup failed: ${warning.indexCleanupFailed}`
    }
    warning.quarantinedTo = destination
    warning.message = `${warning.message}; evidence quarantined at ${path.basename(destination)}`
  } catch (error) {
    warning.code = 'CURATION_TERMINAL_QUARANTINE_FAILED'
    warning.message = `${warning.message}; quarantine failed: ${error instanceof Error ? error.message : String(error)}`
  }
  return warning
}

function terminalWarning(file, evidence) {
  if (evidence.source === 'index' || evidence.schemaVersion === undefined) {
    return {
      file,
      code: 'CURATION_TERMINAL_QUARANTINED',
      state: evidence.state,
      message: `context-curator: corrupt transaction record ${path.basename(file)} is proven terminal `
        + `(${evidence.state}) by its integrity-checked terminal index; quarantining it for operator review`,
    }
  }
  return {
    file,
    code: evidence.schemaVersion > STATE_SCHEMA_VERSION
      ? 'CURATION_TERMINAL_NEWER_SCHEMA'
      : 'CURATION_TERMINAL_OLD_SCHEMA',
    state: evidence.state,
    schemaVersion: evidence.schemaVersion,
    message: `context-curator: transaction record ${path.basename(file)} uses schemaVersion `
      + `${evidence.schemaVersion} and is integrity-verified terminal (${evidence.state}); leaving it in place for operator review`,
  }
}

function classifyUnreadableRecord(config, sessionId, file, name, error) {
  if (error instanceof StateStoreError
    && ['STATE_CORRUPT', 'STATE_NEWER', 'STATE_UNSUPPORTED'].includes(error.code)) {
    const evidence = terminalEvidence(config, file, name, sessionId)
    if (evidence !== null) return { evidence, warning: terminalWarning(file, evidence) }
  }
  return { error }
}

/**
 * Read every integrity-checked transaction record for one session. Only ENOENT
 * means there is no transaction directory. Any unreadable/corrupt/newer record
 * fails closed: raw JSON fields are never trusted to classify terminal state.
 */
export function listTransactions(config, sessionId) {
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; transactions are not readable')
  }
  const directory = transactionDirectory(config, sessionId)
  let names
  try {
    names = readdirSync(directory).filter(name => name.endsWith('.json'))
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const missing = []
      missing.warnings = []
      return missing
    }
    throw recoveryError(error)
  }
  const records = []
  const warnings = []
  for (const name of names) {
    const file = path.join(directory, name)
    try {
      const result = readStateDocument(file, { kind: 'compaction-transaction', migrate: migrateLegacy })
      if (result.status === 'missing') continue
      const record = validate(result.payload, file, { sessionId })
      if (TERMINAL_STATES.has(record.state)) {
        const existing = readTerminalIndex(config, sessionId, record.txnId)
        if (!terminalIndexMatches(existing, record)) {
          try {
            writeTerminalIndex(config, sessionId, record)
          } catch (error) {
            warnings.push({
              file: terminalIndexFile(config, sessionId, record.txnId),
              code: 'CURATION_TERMINAL_INDEX_UNAVAILABLE',
              message: `context-curator: cannot backfill terminal index: ${error instanceof Error ? error.message : String(error)}`,
            })
          }
        }
      } else {
        try {
          removeTerminalIndex(config, sessionId, record.txnId)
        } catch (error) {
          throw recoveryError(error)
        }
      }
      records.push(record)
    } catch (error) {
      const classified = classifyUnreadableRecord(config, sessionId, file, name, error)
      if (classified.evidence === undefined) {
        // A corrupt/unreadable record without verifiable terminal evidence may
        // hide a pending summary or commit; never skip it.
        throw recoveryError(classified.error)
      }
      const warning = classified.warning
      if (warning.code === 'CURATION_TERMINAL_QUARANTINED') {
        quarantineFile(config, sessionId, file, warning)
      }
      warnings.push(warning)
    }
  }
  records.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
  records.warnings = warnings
  return records
}

/** Only non-terminal records block or participate in recovery. */
export function listPendingTransactions(config, sessionId) {
  const all = listTransactions(config, sessionId)
  const pending = all.filter(record => !TERMINAL_STATES.has(record.state))
  pending.warnings = all.warnings
  return pending
}

function terminalTime(record) {
  for (const key of ['updatedAt', 'committedAt', 'failedAt', 'createdAt']) {
    const value = Date.parse(record[key])
    if (Number.isFinite(value)) return value
  }
  return undefined
}

function pruneWarning(file, error, code) {
  return {
    file,
    code,
    message: `context-curator: transaction retention needs operator review: ${error instanceof Error ? error.message : String(error)}`,
  }
}

/**
 * Delete only valid terminal transaction documents that are both older than
 * the grace window and beyond the retained recent terminal count. Corrupt or
 * newer documents are never touched; pending records are never touched.
 * Directory read errors other than ENOENT are explicit failures. Per-record
 * read/remove failures are returned as warnings on the removed array so the
 * caller can surface them in health instead of treating cleanup as complete.
 */
export function pruneTerminalTransactions(config, sessionId, options = {}) {
  const now = options.now ?? Date.now()
  const keep = Number.isSafeInteger(options.keep) && options.keep >= 0
    ? options.keep
    : DEFAULT_TERMINAL_KEEP
  const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
    ? options.maxAgeMs
    : DEFAULT_TERMINAL_MAX_AGE_MS
  const directory = transactionDirectory(config, sessionId)
  let names
  try {
    names = readdirSync(directory).filter(name => name.endsWith('.json'))
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const missing = []
      missing.warnings = []
      return missing
    }
    throw recoveryError(error)
  }
  const oldTerminal = []
  const warnings = []
  for (const name of names) {
    const file = path.join(directory, name)
    try {
      const result = readStateDocument(file, { kind: 'compaction-transaction', migrate: migrateLegacy })
      if (result.status === 'missing') continue
      const record = validate(result.payload, file, { sessionId })
      if (!TERMINAL_STATES.has(record.state)) continue
      const existing = readTerminalIndex(config, sessionId, record.txnId)
      if (!terminalIndexMatches(existing, record)) {
        try {
          writeTerminalIndex(config, sessionId, record)
        } catch (error) {
          warnings.push({
            file: terminalIndexFile(config, sessionId, record.txnId),
            code: 'CURATION_TERMINAL_INDEX_UNAVAILABLE',
            message: `context-curator: cannot backfill terminal index: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
      const time = terminalTime(record)
      if (time === undefined || now - time <= maxAgeMs) continue
      oldTerminal.push({ record, file, time })
    } catch (error) {
      const classified = classifyUnreadableRecord(config, sessionId, file, name, error)
      if (classified.evidence !== undefined) {
        const warning = classified.warning
        if (warning.code === 'CURATION_TERMINAL_QUARANTINED') {
          quarantineFile(config, sessionId, file, warning)
        }
        warnings.push(warning)
      } else {
        // Corrupt, legacy and newer documents stay in place as evidence and
        // are explicitly reported; they are never interpreted as absent cleanup.
        warnings.push(pruneWarning(file, error,
          error?.code === 'STATE_NEWER' ? 'CURATION_STATE_NEWER' : 'CURATION_TERMINAL_UNREADABLE'))
      }
    }
  }
  oldTerminal.sort((a, b) => b.time - a.time || String(b.record.txnId).localeCompare(String(a.record.txnId)))
  const removed = []
  for (const entry of oldTerminal.slice(keep)) {
    try {
      rmSync(entry.file, { force: true })
      try {
        removeTerminalIndex(config, sessionId, entry.record.txnId)
      } catch (error) {
        warnings.push(pruneWarning(
          terminalIndexFile(config, sessionId, entry.record.txnId),
          error,
          'CURATION_TERMINAL_PRUNE_FAILED',
        ))
      }
      removed.push(entry.record.txnId)
    } catch (error) {
      warnings.push(pruneWarning(entry.file, error, 'CURATION_TERMINAL_PRUNE_FAILED'))
    }
  }
  removed.warnings = warnings
  return removed
}

/** Remove all sidecar evidence for a forgotten session. Caller holds its lease. */
export function deleteSessionTransactions(config, sessionId) {
  const directory = transactionDirectory(config, sessionId)
  const existed = existsSync(directory)
  if (existed) rmSync(directory, { recursive: true, force: true })
  return { directory, deleted: existed }
}
