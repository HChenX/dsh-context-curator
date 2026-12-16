/**
 * Private, bounded-lifetime cache for intermediate hierarchical summary notes.
 *
 * The cache is keyed by everything that determines the staged notes: the
 * session, exact replayed messages, summary instruction/route and budgets.
 * A retry or process restart may therefore reuse completed batches when the
 * source is unchanged. A final successful summary removes the cache; abandoned
 * caches expire. Nothing here commits a surface replacement.
 */

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { journalDirectory } from '../memory/journal.js'

const VERSION = 1
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const MAX_NOTES = 10_000
const MAX_NOTE_CHARS = 200_000

function stagingDirectory(config) {
  return path.join(journalDirectory(config), '..', 'staging')
}

export function stagingKey(input) {
  const hash = createHash('sha256')
  hash.update(`curator-stage-v${VERSION}\u0000`)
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

export function loadStagingNotes(config, sessionId, key) {
  const file = cachePath(config, sessionId, key)
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed?.version !== VERSION || parsed.key !== key || !Array.isArray(parsed.notes)) {
      return { notes: [], consumed: 0 }
    }
    if (parsed.notes.length > MAX_NOTES || !Number.isSafeInteger(parsed.consumed) || parsed.consumed < 0) {
      return { notes: [], consumed: 0 }
    }
    if (parsed.notes.some(note => typeof note !== 'string' || note.length > MAX_NOTE_CHARS)) {
      return { notes: [], consumed: 0 }
    }
    return { notes: parsed.notes, consumed: parsed.consumed }
  } catch {
    return { notes: [], consumed: 0 }
  }
}

export function saveStagingNotes(config, sessionId, key, notes, consumed) {
  if (!Array.isArray(notes) || notes.length === 0 || notes.length > MAX_NOTES) return
  if (notes.some(note => typeof note !== 'string' || note.length > MAX_NOTE_CHARS)) return
  const directory = stagingDirectory(config)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = cachePath(config, sessionId, key)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify({
      version: VERSION,
      key,
      updatedAt: new Date().toISOString(),
      notes,
      consumed,
    })}\n`, { encoding: 'utf8', mode: 0o600 })
    const descriptor = openSync(temporary, 'r+')
    try {
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    renameSync(temporary, file)
    pruneCache(config)
  } catch {
    // Stage persistence is an optimisation. The next attempt can recompute it.
  } finally {
    try {
      if (existsSync(temporary)) rmSync(temporary, { force: true })
    } catch {
      // A stale temporary file is never read as notes.
    }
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
