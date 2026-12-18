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
const TERMINAL_INDEX_KIND = 'compaction-transaction-terminal'
export const DEFAULT_TERMINAL_KEEP = 64
export const DEFAULT_TERMINAL_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

export function transactionDirectory(config, sessionId) {
  const hash = createHash('sha256').update(String(sessionId ?? 'session')).digest('hex').slice(0, 24)
  return path.join(stateRoot(config), 'transactions', hash)
}

export function transactionFile(config, sessionId, txnId) {
  return path.join(transactionDirectory(config, sessionId), `${txnId}.json`)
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

function validate(payload, file) {
  if (payload === null || typeof payload !== 'object' || payload.version !== 2
    || typeof payload.txnId !== 'string' || typeof payload.sessionId !== 'string'
    || typeof payload.state !== 'string') {
    throw new StateStoreError('STATE_CORRUPT', 'invalid-transaction', `context-curator: invalid transaction document ${path.basename(file)}`, { file })
  }
  return payload
}

export function beginTransaction(config, record) {
  if (readJournalTombstone(config, { id: String(record?.sessionId ?? 'session') }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; transactions cannot be created')
  }
  const payload = {
    version: 2,
    ...record,
    state: 'intent',
    revision: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  const file = transactionFile(config, payload.sessionId, payload.txnId)
  if (existsSync(file)) removeTerminalIndex(config, payload.sessionId, payload.txnId)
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
  return validate(result.payload, file)
}

export function updateTransaction(config, sessionId, txnId, patch, options = {}) {
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; transactions cannot be written')
  }
  const current = readTransaction(config, sessionId, txnId)
  if (current === null) {
    const error = new Error('context-curator: transaction intent is missing')
    error.code = 'CURATION_RECOVERY_REQUIRED'
    throw error
  }
  // A summary that was already durably published is higher state than any
  // failure diagnostic. Error paths must never downgrade it to uncertain or
  // failed after a partial write/fault injection.
  // A published summary may only be dismissed through the explicit recovery
  // path after the log proves no summary/replacement marker ever landed.
  const unpublishedRollback = options.allowUnpublishedRollback === true
    && ['summary_ready', 'committing'].includes(current.state)
    && patch.state === 'failed'
  if (['summary_ready', 'committing', 'committed'].includes(current.state)
    && ['intent', 'summary_started', 'uncertain', 'failed'].includes(patch.state)
    && !unpublishedRollback) {
    const error = new Error(
      `context-curator: refusing to downgrade transaction ${txnId} from ${current.state} to ${patch.state}`,
    )
    error.code = 'CURATION_RECOVERY_REQUIRED'
    throw error
  }
  const next = {
    ...current,
    ...patch,
    revision: (Number.isSafeInteger(current.revision) ? current.revision : 0) + 1,
    updatedAt: new Date().toISOString(),
  }
  const nextIsTerminal = TERMINAL_STATES.has(next.state)
  // Any update after a terminal record invalidates its old witness before the
  // new bytes are published. Reopening to a pending state must not leave an
  // old terminal index able to quarantine corrupt pending evidence.
  if (TERMINAL_STATES.has(current.state)) {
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
      const record = validate(result.payload, file)
      if (record.sessionId !== String(sessionId)) continue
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
      const record = validate(result.payload, file)
      if (record.sessionId !== String(sessionId) || !TERMINAL_STATES.has(record.state)) continue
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

export function hasTransactionStore(config) {
  return typeof config?.stateDir === 'string' ? config.stateDir.length > 0 : true
}

export function transactionDirectoryExists(config, sessionId) {
  return existsSync(transactionDirectory(config, sessionId))
}

/** Remove all sidecar evidence for a forgotten session. Caller holds its lease. */
export function deleteSessionTransactions(config, sessionId) {
  const directory = transactionDirectory(config, sessionId)
  const existed = existsSync(directory)
  if (existed) rmSync(directory, { recursive: true, force: true })
  return { directory, deleted: existed }
}
