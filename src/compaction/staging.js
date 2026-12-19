/**
 * Private, bounded-lifetime cache for intermediate hierarchical summary notes.
 *
 * The cache is keyed by everything that determines the staged notes: the
 * session, exact replayed messages, summary instruction/route/budgets, the
 * model context window and derived input/output allowances that decide the
 * batch boundaries, and the staging algorithm version. A retry may reuse
 * completed batches when all of those are unchanged. A final successful
 * checkpoint removes the cache after commit; expired caches are pruned.
 * Nothing here commits a surface replacement.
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
//
// Version 4 decouples `consumed` (how many source batches are folded into the
// cached notes) from `notes.length`: a successful reduction round merges many
// notes into fewer while still covering every consumed batch. Each covered
// batch also carries a digest so the loader can verify that the cached
// coverage still matches the batch boundaries of the current request.
const VERSION = 4
const ALGORITHM = 'structured-identity-headtail-v1'
const LEGACY_VERSION = 1
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const MAX_NOTES = 10_000
const MAX_NOTE_CHARS = 200_000
const MAX_CONSUMED = 1_000_000
const BASE_KEY_FIELDS = new Set(['sessionId', 'target', 'messages', 'tools', 'instruction', 'budgets'])

function stagingDirectory(config) {
  return path.join(journalDirectory(config), '..', 'staging')
}

function emptyStaging() {
  return { notes: [], consumed: 0 }
}

/**
 * Hash one JSON-representable part of the key. Values the encoder cannot
 * represent (a BigInt, a circular reference) throw instead of serializing;
 * they are reported to the caller as "no stable identity" (with the failing
 * field, so a silent staging downgrade stays diagnosable) rather than letting
 * a bare TypeError abort the whole checkpoint.
 */
function hashJson(hash, value, onFailure = undefined) {
  try {
    hash.update(JSON.stringify(value) + '\u0000')
    return true
  } catch {
    if (typeof onFailure === 'function') onFailure()
    return false
  }
}

/**
 * The staging cache key plus the reason it is unavailable.
 *
 * Returns `{ key, reason }`. `key` is null when the input cannot be
 * represented in the key at all, and `reason` names the first field that
 * failed. Callers must then treat the attempt as a cache miss (compute notes,
 * skip the staging cache) instead of failing the checkpoint, and should record
 * the reason so a silent performance downgrade can be diagnosed.
 */
export function stagingKeyDetail(input = {}) {
  const hash = createHash('sha256')
  let failedField = null
  const fail = field => {
    if (failedField === null) failedField = field
  }
  hash.update(`curator-stage-v${VERSION}\u0000${ALGORITHM}\u0000`)
  hash.update(String(input.sessionId ?? '') + '\u0000')
  if (!hashJson(hash, input.target ?? null, () => fail('target'))) return { key: null, reason: 'target' }
  if (!hashJson(hash, input.messages ?? null, () => fail('messages'))) return { key: null, reason: 'messages' }
  if (!hashJson(hash, input.tools ?? null, () => fail('tools'))) return { key: null, reason: 'tools' }
  hash.update(String(input.instruction ?? '') + '\u0000')
  if (!hashJson(hash, input.budgets ?? null, () => fail('budgets'))) return { key: null, reason: 'budgets' }
  // Every additional input participates as well. In particular the caller
  // passes the summary model's context window and the derived input/output
  // allowances that decide how messages are split into batches: a retry on a
  // route with a different window must never reuse coverage recorded under
  // the old batch boundaries.
  const extra = {}
  for (const key of Object.keys(input).sort()) {
    if (BASE_KEY_FIELDS.has(key) || input[key] === undefined) continue
    extra[key] = input[key]
  }
  if (!hashJson(hash, extra, () => fail('extra'))) return { key: null, reason: 'extra' }
  return { key: hash.digest('hex'), reason: null }
}

/**
 * The staging cache key, or null when the input cannot be represented in the
 * key at all. Callers must then treat the attempt as a cache miss (compute
 * notes, skip the staging cache) instead of failing the checkpoint.
 */
export function stagingKey(input = {}) {
  return stagingKeyDetail(input).key
}

/** Fingerprint one computed batch so cached coverage is pinned to its boundaries. */
export function stagingBatchDigest(messages) {
  return createHash('sha256').update(JSON.stringify(messages ?? null)).digest('hex')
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

function validSources(sources, noteCount) {
  if (!Array.isArray(sources) || sources.length !== noteCount) return null
  if (sources.some(entry => !Array.isArray(entry) || !entry.every(Number.isSafeInteger))) return null
  return sources.map(entry => [...entry])
}

function validDigests(digests) {
  return Array.isArray(digests)
    && digests.every(digest => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
}

export function loadStagingNotes(config, sessionId, key, options = {}) {
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    return emptyStaging()
  }
  const file = cachePath(config, sessionId, key)
  let result
  try {
    result = readStateDocument(file, { kind: 'staging-notes', migrate: migrateLegacy })
  } catch {
    // Staged notes are an optimisation and are recomputed from the current
    // input. A newer/corrupt file is not deleted here; save will refuse newer
    // and backs up corrupt bytes before a replacement.
    return emptyStaging()
  }
  if (result.status === 'missing') return emptyStaging()
  const parsed = result.payload
  if (parsed?.version !== VERSION || parsed.key !== key || !Array.isArray(parsed.notes)) {
    return emptyStaging()
  }
  if (parsed.notes.length === 0 || parsed.notes.length > MAX_NOTES) return emptyStaging()
  if (!Number.isSafeInteger(parsed.consumed) || parsed.consumed < 0 || parsed.consumed > MAX_CONSUMED) {
    return emptyStaging()
  }
  if (parsed.notes.some(note => typeof note !== 'string' || note.length > MAX_NOTE_CHARS)) {
    return emptyStaging()
  }
  // `sources` is optional so caches written before note provenance was added
  // still load. Unknown provenance stays null and the caller decides how
  // conservatively to attribute it.
  let sources = null
  if (parsed.sources !== undefined) {
    sources = validSources(parsed.sources, parsed.notes.length)
    if (sources === null) return emptyStaging()
  }
  let batchDigests
  if (parsed.batchDigests !== undefined) {
    if (!validDigests(parsed.batchDigests) || parsed.batchDigests.length !== parsed.consumed) {
      return emptyStaging()
    }
    batchDigests = [...parsed.batchDigests]
  }
  // When the caller supplies the current batch digests, the cached coverage
  // must match that exact prefix. A different window or budget layout produces
  // different batches and therefore a cache miss instead of silently reusing
  // consumed coverage under new boundaries.
  const expected = options?.batchDigests
  // Callers that depend on coverage continuity must demand the digests. Without
  // them the consumed boundary cannot be re-verified here, so a caller that
  // opts in gets a cache miss rather than unverified coverage.
  if (options?.requireBatchDigests === true && expected === undefined) return emptyStaging()
  if (expected !== undefined) {
    if (!validDigests(expected)) return emptyStaging()
    if (batchDigests === undefined) {
      if (parsed.consumed > 0) return emptyStaging()
      batchDigests = []
    }
    if (parsed.consumed > expected.length) return emptyStaging()
    for (let index = 0; index < parsed.consumed; index += 1) {
      if (batchDigests[index] !== expected[index]) return emptyStaging()
    }
  }
  return { notes: [...parsed.notes], consumed: parsed.consumed, sources }
}

export function saveStagingNotes(config, sessionId, key, notes, consumed, sources = undefined, batchDigests = undefined) {
  if (readJournalTombstone(config, { id: String(sessionId) }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; staged notes cannot be recreated')
  }
  if (!Array.isArray(notes) || notes.length === 0 || notes.length > MAX_NOTES) return
  if (notes.some(note => typeof note !== 'string' || note.length > MAX_NOTE_CHARS)) return
  if (!Number.isSafeInteger(consumed) || consumed < 0 || consumed > MAX_CONSUMED) return
  let noteSources
  if (sources !== undefined) {
    noteSources = validSources(sources, notes.length)
    if (noteSources === null) return
  }
  let digests
  if (batchDigests !== undefined) {
    if (!validDigests(batchDigests) || batchDigests.length < consumed) return
    digests = batchDigests.slice(0, consumed)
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
      ...(digests === undefined ? {} : { batchDigests: digests }),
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
