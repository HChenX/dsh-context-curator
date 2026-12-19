/** Durable, bounded focus projection checkpoints (cache, never authority). */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StateStoreError, readStateDocument, writeStateDocument } from '../runtime/state-store.js'
import { memoryDeletedError, readJournalTombstone } from '../memory/store.js'

function focusDirectory(config) {
  const root = typeof config?.stateDir === 'string' && config.stateDir.length > 0
    ? config.stateDir
    : path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'context-curator')
  return path.join(root, 'focus')
}

function focusFile(config, session) {
  const id = String(session.id ?? session.sessionId ?? 'session')
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 20)
  return path.join(focusDirectory(config), `${digest}.json`)
}

/** Hard bounds every captured projection snapshot obeys. */
export const FOCUS_SNAPSHOT_LIMITS = Object.freeze({
  recentActions: 24,
  pending: 256,
  interrupted: 64,
  todos: 50,
  files: 6,
})

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validTodoItems(value) {
  return Array.isArray(value) && value.length <= FOCUS_SNAPSHOT_LIMITS.todos
    && value.every(todo => plainObject(todo)
      && typeof todo.content === 'string' && typeof todo.status === 'string')
}

function validAction(value) {
  if (!plainObject(value)) return false
  if (value.source !== 'direct' && value.source !== 'ptc') return false
  if (!Number.isSafeInteger(value.seq) || value.seq < 0) return false
  if (typeof value.callId !== 'string' || value.callId.length === 0) return false
  if (typeof value.name !== 'string' || typeof value.target !== 'string') return false
  if (!['pending', 'ok', 'error', 'interrupted'].includes(value.status)) return false
  if (value.filePath !== null && typeof value.filePath !== 'string') return false
  if (value.todoPlan !== null && !validTodoItems(value.todoPlan)) return false
  return true
}

function validActionList(value, limit, requiredStatus = null) {
  return Array.isArray(value) && value.length <= limit
    && value.every(action => validAction(action)
      && (requiredStatus === null || action.status === requiredStatus))
}

/**
 * Structural validation shared by restoreFocusSnapshot and legacy migration.
 *
 * Never mutates the candidate. `strict` (restore) also requires every field a
 * captured snapshot carries; migration still accepts older raw v1 snapshots
 * that predate optional collections, but rejects any malformed value.
 */
export function isValidFocusSnapshot(value, options = {}) {
  const strict = options.strict === true
  if (!plainObject(value) || value.version !== 1) return false
  if (!Number.isSafeInteger(value.cursor) || value.cursor < 0) return false
  if (typeof value.tailDigest !== 'string' || value.tailDigest.length === 0) return false
  if (strict && (!Array.isArray(value.recentActions) || !Array.isArray(value.pending)
    || !Array.isArray(value.files))) return false
  if (value.recentActions !== undefined
    && !validActionList(value.recentActions, FOCUS_SNAPSHOT_LIMITS.recentActions)) return false
  if (value.pending !== undefined) {
    if (!Array.isArray(value.pending) || value.pending.length > FOCUS_SNAPSHOT_LIMITS.pending) return false
    const seen = new Set()
    for (const entry of value.pending) {
      if (!plainObject(entry) || typeof entry.key !== 'string' || !validAction(entry.action)) return false
      if (entry.action.status !== 'pending') return false
      if (entry.key !== `${entry.action.source}:${entry.action.callId}`) return false
      if (seen.has(entry.key)) return false
      seen.add(entry.key)
    }
  }
  if (value.interruptedActions !== undefined
    && !validActionList(value.interruptedActions, FOCUS_SNAPSHOT_LIMITS.interrupted, 'interrupted')) return false
  if (value.files !== undefined) {
    if (!Array.isArray(value.files) || value.files.length > FOCUS_SNAPSHOT_LIMITS.files) return false
    if (!value.files.every(file => plainObject(file)
      && typeof file.path === 'string' && typeof file.op === 'string')) return false
  }
  if (value.todos !== undefined && value.todos !== null && !validTodoItems(value.todos)) return false
  if (value.lastInstruction !== undefined && value.lastInstruction !== null
    && typeof value.lastInstruction !== 'string') return false
  return true
}

function migrateFocusV1(parsed) {
  if (!isValidFocusSnapshot(parsed)) {
    throw new StateStoreError(
      'STATE_CORRUPT',
      'invalid-focus-snapshot',
      'context-curator: legacy focus snapshot is malformed',
    )
  }
  return { fromVersion: 1, payload: parsed }
}

/**
 * Payload version gate. A focus snapshot carries its own projection version
 * inside the integrity-checked envelope, so state-store's schemaVersion check
 * cannot see it. Only version 1 is understood: a newer payload is a document
 * this build must not downgrade (STATE_NEWER), and a version-1 payload that
 * fails structural validation is corrupt (STATE_CORRUPT). Neither may be
 * reported as an ordinary cache miss.
 */
function unsupportedFocusPayloadError(payload, file) {
  if (!plainObject(payload)) return null
  const version = payload.version
  if (!Number.isSafeInteger(version) || version < 1) return null
  if (version === 1) return null
  const newer = version > 1
  return new StateStoreError(
    newer ? 'STATE_NEWER' : 'STATE_UNSUPPORTED',
    newer ? 'newer-focus-payload' : 'unsupported-focus-payload',
    `context-curator: focus snapshot payload version ${version} is `
      + `${newer ? `newer than supported 1` : 'not supported'}; refusing to downgrade or overwrite it`,
    { file },
  )
}

/**
 * Read a focus snapshot. Missing returns null. A corrupt, unsupported or newer
 * document raises a StateStoreError so a cache caller falls back to committed
 * log replay instead of overwriting state this build does not understand.
 */
export function readFocusSnapshot(config, session) {
  if (readJournalTombstone(config, session) !== null) return null
  const file = focusFile(config, session)
  const result = readStateDocument(file, { kind: 'focus-snapshot', migrate: migrateFocusV1 })
  if (result.status === 'missing') return null
  const payload = result.payload
  const unsupported = unsupportedFocusPayloadError(payload, file)
  if (unsupported !== null) throw unsupported
  if (!isValidFocusSnapshot(payload)) {
    throw new StateStoreError(
      'STATE_CORRUPT',
      'invalid-focus-snapshot',
      'context-curator: focus snapshot payload is malformed',
      { file },
    )
  }
  return payload
}

/**
 * Refuse to replace a payload this build cannot interpret. Corrupt, legacy and
 * unsupported-envelope documents are not re-checked here: `writeStateDocument`
 * already backs up and rebuilds corrupt bytes and fails closed on envelopes it
 * protects.
 */
function assertFocusPayloadReplaceable(file) {
  if (!existsSync(file)) return
  let payload
  try {
    const existing = readStateDocument(file, { kind: 'focus-snapshot' })
    if (existing.status === 'missing') return
    payload = existing.payload
  } catch {
    // Legacy bytes (no declared migration here) and corrupt documents are a
    // cache rebuild the writer itself decides on; never block it here.
    return
  }
  const unsupported = unsupportedFocusPayloadError(payload, file)
  if (unsupported !== null) throw unsupported
}

export function writeFocusSnapshot(config, session, snapshot) {
  if (snapshot === null || snapshot === undefined) return false
  if (readJournalTombstone(config, session) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; focus state cannot be recreated')
  }
  const file = focusFile(config, session)
  assertFocusPayloadReplaceable(file)
  writeStateDocument(file, snapshot, { kind: 'focus-snapshot', backupExisting: true })
  return true
}

export function deleteFocusSnapshot(config, sessionId) {
  const digest = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 20)
  const directory = focusDirectory(config)
  if (!existsSync(directory)) return false
  let removed = false
  for (const name of readdirSync(directory)) {
    if (!name.startsWith(`${digest}.`)) continue
    rmSync(path.join(directory, name), { recursive: true, force: true })
    removed = true
  }
  return removed
}
