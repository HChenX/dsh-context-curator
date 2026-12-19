/**
 * Durable recall records for source material omitted while building a
 * hierarchical summary. The conversation log remains authoritative; these
 * integrity-checked documents give a model-visible omission notice an exact,
 * bounded retrieval key without mixing raw text into the memory journal.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StateStoreError, readStateDocument, writeStateDocument } from '../runtime/state-store.js'
import { memoryDeletedError, readJournalTombstone } from '../memory/store.js'

const KIND = 'summary-omission'
const ID_PATTERN = /^o-[a-f0-9]{20}$/

// Recall records are retained for the lifetime of the session. There is
// deliberately no per-stage garbage collection: a committed checkpoint quotes
// the deterministic id of every record it references, and a retry or recovery
// of the same stage re-uses the same stageKey, so deleting "old" records for a
// stage could break a recall pointer that an already-committed checkpoint still
// shows to the model. Session deletion (`deleteOmissionRecords`) is the only
// bounded cleanup.

function rootDirectory(config) {
  const root = typeof config?.stateDir === 'string' && config.stateDir.length > 0
    ? config.stateDir
    : path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'context-curator')
  return path.join(root, 'omissions')
}

function sessionDirectory(config, sessionId) {
  const digest = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 20)
  return path.join(rootDirectory(config), digest)
}

export function omissionIdFor(record) {
  const digest = createHash('sha256')
    .update(String(record.sessionId ?? 'session'))
    .update('\u0000').update(String(record.stageKey ?? ''))
    .update('\u0000').update(String(record.kind ?? 'source-messages-clipped'))
    .update('\u0000').update(JSON.stringify(record.sourceSeqs ?? []))
    .update('\u0000').update(String(record.originalText ?? ''))
    .digest('hex')
    .slice(0, 20)
  return `o-${digest}`
}

export function omissionFile(config, sessionId, id) {
  if (!ID_PATTERN.test(String(id))) throw new Error('context-curator: invalid omission recall id')
  return path.join(sessionDirectory(config, sessionId), `${id}.json`)
}

/**
 * Persist one omission before the clipped transcript is sent to the model.
 * Rewriting the same deterministic id is idempotent across retries/restarts.
 */
export function saveOmission(config, sessionId, record) {
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; omissions cannot be recreated')
  }
  const id = omissionIdFor({ ...record, sessionId })
  const file = omissionFile(config, sessionId, id)
  const existing = readStateDocument(file, { kind: KIND })
  if (existing.status === 'ok') {
    if (existing.payload?.id !== id || String(existing.payload?.sessionId) !== String(sessionId)) {
      throw new Error('context-curator: omission recall record does not match its identity')
    }
    return { id }
  }
  if (existing.status !== 'missing') {
    // readStateDocument returns only missing/ok/migrated, and a legacy raw
    // record raises STATE_UNSUPPORTED because no omission migration is
    // declared. Keep a typed, fail-closed failure instead of a bare Error in
    // case another status is added: never overwrite a document this build
    // cannot interpret.
    throw new StateStoreError(
      'STATE_UNSUPPORTED',
      'unsupported-omission-document',
      'context-curator: omission recall record has an unsupported shape; refusing to overwrite it',
      { file },
    )
  }
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; omissions cannot be recreated')
  }
  writeStateDocument(file, {
    version: 1,
    id,
    sessionId: String(sessionId),
    kind: record.kind,
    stageKey: record.stageKey ?? null,
    sourceSeq: Number.isSafeInteger(record.sourceSeq) ? record.sourceSeq : null,
    sourceSeqs: Array.isArray(record.sourceSeqs) ? [...record.sourceSeqs] : [],
    target: record.target ?? null,
    reason: record.reason ?? 'summary-input-budget',
    originalText: String(record.originalText ?? ''),
    originalTokens: Number.isFinite(record.originalTokens) ? record.originalTokens : null,
    retainedTokens: Number.isFinite(record.retainedTokens) ? record.retainedTokens : null,
    createdAt: new Date().toISOString(),
  }, { kind: KIND })
  return { id }
}

export function readOmission(config, sessionId, id) {
  if (!ID_PATTERN.test(String(id))) return { status: 'invalid-id', id }
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    return { status: 'forgotten', id }
  }
  const file = omissionFile(config, sessionId, id)
  const result = readStateDocument(file, { kind: KIND })
  if (result.status === 'missing') return { status: 'missing', id }
  if (result.status !== 'ok') return { status: 'unsupported', id }
  const payload = result.payload
  if (payload?.id !== id || String(payload?.sessionId) !== String(sessionId)) {
    return { status: 'mismatch', id }
  }
  // Recheck after the read so a deletion that published its tombstone while
  // this call was reading cannot return original text afterwards.
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    return { status: 'forgotten', id }
  }
  return { status: 'ok', id, omission: payload }
}

/** Remove every recall record for a forgotten session. Idempotent. */
export function deleteOmissionRecords(config, sessionId) {
  const directory = sessionDirectory(config, sessionId)
  let deleted = 0
  if (existsSync(directory)) {
    for (const name of readdirSync(directory)) {
      if (!name.endsWith('.json')) continue
      rmSync(path.join(directory, name), { force: true })
      deleted += 1
    }
    rmSync(directory, { recursive: true, force: true })
  }
  return deleted
}
