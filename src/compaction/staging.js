/**
 * Private, bounded-lifetime cache for intermediate hierarchical summary notes.
 *
 * The cache is keyed by everything that determines the staged notes: the
 * session, exact replayed messages, summary instruction/route/budgets and the
 * staging algorithm version. A retry may reuse completed batches when the
 * source is unchanged. A final successful checkpoint removes the cache after
 * commit; expired caches are pruned. Nothing here commits a surface replacement.
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  journalDirectory,
  memoryDeletedError,
  readJournalTombstone,
} from '../memory/store.js'
import { readStateDocument, writeStateDocument } from '../runtime/state-store.js'

// Bump whenever structured clipping, identity-field rendering or staged prompt
// serialization changes. The algorithm tag also participates in the key so an
// older cache can never be reused merely because the batch count still fits.
const VERSION = 3
const ALGORITHM = 'structured-identity-headtail-v1'
const LEGACY_VERSION = 1
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const MAX_NOTES = 10_000
const MAX_NOTE_CHARS = 200_000

function stagingDirectory(config) {
  return path.join(journalDirectory(config), '..', 'staging')
}

export function stagingKey(input) {
  const hash = createHash('sha256')
  hash.update(`curator-stage-v${VERSION}\u0000${ALGORITHM}\u0000`)
  hash.update(String(input.sessionId ?? '') + '\u0000')
  hash.update(JSON.stringify(input.target ?? null) + '\u0000')
  hash.update(JSON.stringify(input.messages ?? null) + '\u0000')
  hash.update(JSON.stringify(input.tools ?? null) + '\u0000')
  hash.update(String(input.instruction ?? '') + '\u0000')
  hash.update(JSON.stringify(input.budgets ?? null))
  return hash.digest('hex')
}

function cachePath(config, sessionId, key) {
  const sessionHash = createHash('sha256').update(String(sessionId ?? 'session')).digest('hex').slice(0, 32)
  return path.join(stagingDirectory(config), `${sessionHash}-${key.slice(0, 32)}.json`)
}

function pruneCache(config) {
  const directory = stagingDirectory(config)
  let names
  try {
    names = readdirSync(directory)
  } catch {
    return
  }
  const now = Date.now()
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const file = path.join(directory, name)
    try {
      if (now - statSync(file).mtimeMs > MAX_AGE_MS) rmSync(file, { force: true })
    } catch {
      // Expiry is best-effort; a stage is never authority for committed data.
    }
  }
}

function migrateLegacy(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
    || parsed.version !== LEGACY_VERSION || !Array.isArray(parsed.notes)) {
    throw new Error('unsupported legacy staging cache')
  }
  return { fromVersion: LEGACY_VERSION, payload: { ...parsed, version: VERSION } }
}

export function loadStagingNotes(config, sessionId, key) {
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    return { notes: [], consumed: 0 }
  }
  const file = cachePath(config, sessionId, key)
  let result
  try {
    result = readStateDocument(file, { kind: 'staging-notes', migrate: migrateLegacy })
  } catch {
    // Staged notes are an optimisation and are recomputed from the current
    // input. A newer/corrupt file is not deleted here; save will refuse newer
    // and backs up corrupt bytes before a replacement.
    return { notes: [], consumed: 0 }
  }
  if (result.status === 'missing') return { notes: [], consumed: 0 }
  const parsed = result.payload
  if (parsed?.version !== VERSION || parsed.key !== key || !Array.isArray(parsed.notes)) {
    return { notes: [], consumed: 0 }
  }
  if (parsed.notes.length > MAX_NOTES || !Number.isSafeInteger(parsed.consumed) || parsed.consumed < 0
    || parsed.consumed > parsed.notes.length) {
    return { notes: [], consumed: 0 }
  }
  if (parsed.notes.some(note => typeof note !== 'string' || note.length > MAX_NOTE_CHARS)) {
    return { notes: [], consumed: 0 }
  }
  // `sources` is optional so caches written before note provenance was added
  // still load. Unknown provenance stays null and the caller decides how
  // conservatively to attribute it.
  let sources = null
  if (parsed.sources !== undefined) {
    if (!Array.isArray(parsed.sources) || parsed.sources.length !== parsed.notes.length) {
      return { notes: [], consumed: 0 }
    }
    if (parsed.sources.some(entry => !Array.isArray(entry) || !entry.every(Number.isSafeInteger))) {
      return { notes: [], consumed: 0 }
    }
    sources = parsed.sources.map(entry => [...entry])
  }
  return { notes: parsed.notes, consumed: parsed.consumed, sources }
}

export function saveStagingNotes(config, sessionId, key, notes, consumed, sources = undefined) {
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; staged notes cannot be recreated')
  }
  if (!Array.isArray(notes) || notes.length === 0 || notes.length > MAX_NOTES) return
  if (notes.some(note => typeof note !== 'string' || note.length > MAX_NOTE_CHARS)) return
  if (!Number.isSafeInteger(consumed) || consumed < 0 || consumed > notes.length) return
  let noteSources
  if (sources !== undefined) {
    if (!Array.isArray(sources) || sources.length !== notes.length) return
    if (sources.some(entry => !Array.isArray(entry) || !entry.every(Number.isSafeInteger))) return
    noteSources = sources.map(entry => [...entry])
  }
  const file = cachePath(config, sessionId, key)
  try {
    if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
      throw memoryDeletedError('context-curator: that session was forgotten; staged notes cannot be recreated')
    }
    writeStateDocument(file, {
      version: VERSION,
      key,
      updatedAt: new Date().toISOString(),
      notes,
      consumed,
      ...(noteSources === undefined ? {} : { sources: noteSources }),
    }, { kind: 'staging-notes', backupExisting: true })
    pruneCache(config)
  } catch (error) {
    if (error?.code === 'MEMORY_DELETED') throw error
    if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
      throw memoryDeletedError('context-curator: that session was forgotten; staged notes cannot be recreated')
    }
    // Stage persistence is an optimisation; a refused/corrupt write never
    // commits a summary. The next attempt recomputes from the source.
  }
}

export function clearStagingNotes(config, sessionId, key) {
  try {
    const file = cachePath(config, sessionId, key)
    if (existsSync(file)) rmSync(file, { force: true })
  } catch {
    // An expired or unremovable cache cannot alter the committed checkpoint.
  }
}
