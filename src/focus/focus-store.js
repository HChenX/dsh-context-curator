/** Durable, bounded focus projection checkpoints (cache, never authority). */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readStateDocument, writeStateDocument } from '../runtime/state-store.js'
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

function migrateFocusV1(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
    || parsed.version !== 1) {
    throw new Error('unsupported legacy focus snapshot')
  }
  return { fromVersion: 1, payload: parsed }
}

/**
 * Read a focus snapshot. Missing returns null. A corrupt or newer document
 * raises a StateStoreError so callers do not overwrite it as if it were a miss.
 */
export function readFocusSnapshot(config, session) {
  if (readJournalTombstone(config, session) !== null) return null
  const file = focusFile(config, session)
  const result = readStateDocument(file, { kind: 'focus-snapshot', migrate: migrateFocusV1 })
  if (result.status === 'missing') return null
  const payload = result.payload
  if (payload === null || typeof payload !== 'object' || payload.version !== 1) return null
  return payload
}

export function writeFocusSnapshot(config, session, snapshot) {
  if (snapshot === null || snapshot === undefined) return false
  if (readJournalTombstone(config, session) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; focus state cannot be recreated')
  }
  const file = focusFile(config, session)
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
