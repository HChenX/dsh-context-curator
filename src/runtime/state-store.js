/**
 * Versioned, integrity-checked durable documents for private curator state.
 *
 * A document is one atomic file: an envelope with format/kind/schemaVersion, a
 * canonical checksum and the payload. Legacy raw payload files are migrated
 * forward only after their original bytes are durably backed up. Corrupt,
 * unsupported and newer documents raise typed errors; they are never silently
 * treated as an empty store. Callers decide whether a cache may be rebuilt,
 * and must not overwrite a newer document.
 *
 * Every option that publishes or migrates a document holds a per-file
 * cross-process bakery lock built from uniquely named contender records (no
 * shared lock path is ever renamed away from a stale observation). The lock
 * record is re-verified immediately before the atomic rename, the bytes we
 * decided against are compare-and-swap checked, and the readback must equal
 * the exact envelope this call wrote, so a concurrent writer (or a silent
 * truncation) can neither be overwritten nor mistaken for success.
 */

import { createHash, randomUUID } from 'node:crypto'
import * as nodeFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const STATE_FORMAT = 'dsh-context-curator/state'
export const STATE_SCHEMA_VERSION = 2

/**
 * Lock waits sleep with `Atomics.wait`, which blocks this process's thread (and
 * therefore the host event loop) for the whole wait. A contended bakery lock
 * normally resolves within a couple of rename windows, so the deadline stays in
 * the low seconds: a genuinely stuck contender bounds the freeze instead of
 * hanging the host for 15s.
 */
const DEFAULT_LOCK_TIMEOUT_MS = 10_000
/**
 * Absolute cap for one acquisition while other writers keep making provable
 * progress (their records change or disappear). A busy fleet of real writers
 * releases one ticket after another, so each wait must be attributed to
 * observed progress rather than to a fixed short budget: four cooperating
 * processes under load can legitimately need more than fifteen seconds to
 * drain a queue. A contender that makes no progress at all still fails after
 * `DEFAULT_LOCK_TIMEOUT_MS`, so a genuinely wedged holder is bounded, and the
 * absolute cap below only exists to keep a pathological loop finite.
 */
const DEFAULT_LOCK_MAX_WAIT_MS = 60_000
/**
 * An unparsable contender record can never be proven dead, so it would block
 * this document forever. After this grace period (and at least
 * `INVALID_LOCK_MIN_ROUNDS` observations of identical bytes) the exact record is
 * isolated under a `.invalid-*.bak` name, which is the self-healing channel.
 */
const DEFAULT_INVALID_LOCK_GRACE_MS = 1_000
const INVALID_LOCK_MIN_ROUNDS = 3
/**
 * A contender record older than this cannot belong to a holding writer: the
 * gate is held for milliseconds and every waiter gives up after a minute. It
 * exists to break the one deadlock the PID check cannot see at all — a record
 * published by another machine, whose PID namespace is not this host's, so no
 * local liveness probe can ever answer for it. A same-machine record is only
 * reclaimed by explicit proof of death, never by age: a live PID may belong to
 * a reused process, but stealing a genuinely live writer is worse than leaving
 * one operator-visible blocked document.
 */
const DEFAULT_LOCK_STALE_MS = 30 * 60_000
/**
 * Evidence files (`<document>.stale-*.bak`, `.invalid-*.bak`, `.corrupt-*.bak`)
 * accumulate forever next to a long-lived state document. The newest few are
 * enough to audit the latest incidents, so older ones are pruned (best effort,
 * never fatal).
 */
const DEFAULT_BACKUP_KEEP = 5
/**
 * Transient sharing/scanning errors from antivirus or the search indexer. A
 * short retry distinguishes them from a genuinely unreadable document.
 */
const TRANSIENT_READ_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])
const READ_RETRY_ATTEMPTS = 3

export class StateStoreError extends Error {
  constructor(code, reason, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'StateStoreError'
    this.code = code
    this.reason = reason
    this.file = options.file
    if (options.quarantine !== undefined) this.quarantine = options.quarantine
  }
}

const DEFAULT_IO = Object.freeze({
  existsSync: nodeFs.existsSync,
  readFileSync: nodeFs.readFileSync,
  writeFileSync: nodeFs.writeFileSync,
  openSync: nodeFs.openSync,
  fsyncSync: nodeFs.fsyncSync,
  closeSync: nodeFs.closeSync,
  renameSync: nodeFs.renameSync,
  rmSync: nodeFs.rmSync,
  mkdirSync: nodeFs.mkdirSync,
  readdirSync: nodeFs.readdirSync,
  lstatSync: nodeFs.lstatSync,
  statSync: nodeFs.statSync,
})

function ioOf(overrides) {
  return overrides === undefined ? DEFAULT_IO : { ...DEFAULT_IO, ...overrides }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function jsonPropertyValue(value, key) {
  // Match JSON.stringify: call toJSON once with the property name (the root
  // value uses the empty key), before deciding whether the value is omitted.
  if (value !== null && (typeof value === 'object' || typeof value === 'bigint')) {
    const toJSON = value.toJSON
    if (typeof toJSON === 'function') return toJSON.call(value, key)
  }
  return value
}

function encodeCanonical(value, seen) {
  const omitted = value === undefined || typeof value === 'function' || typeof value === 'symbol'
  if (omitted) return 'null'
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string' || type === 'boolean') return JSON.stringify(value)
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (type === 'bigint') return `{"$bigint":${JSON.stringify(String(value))}}`
  if (seen.has(value)) throw new TypeError('canonicalJson: circular value')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const items = []
      for (let index = 0; index < value.length; index += 1) {
        items.push(canonicalJson(value[index], seen, String(index)))
      }
      return `[${items.join(',')}]`
    }
    // Object properties whose effective value (after toJSON) is
    // undefined/function/symbol disappear, exactly as JSON.stringify omits
    // them. Integrity is computed over the bytes a fresh JSON.parse observes.
    const entries = []
    for (const childKey of Object.keys(value)) {
      const child = jsonPropertyValue(value[childKey], childKey)
      const childType = typeof child
      if (child === undefined || childType === 'function' || childType === 'symbol') continue
      entries.push([childKey, child])
    }
    entries.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    return `{${entries.map(([childKey, child]) => `${JSON.stringify(childKey)}:${encodeCanonical(child, seen)}`).join(',')}}`
  } finally {
    seen.delete(value)
  }
}

/**
 * Deterministic JSON representation with sorted object keys. Mirrors the
 * JSON.stringify value pipeline (including Date/custom toJSON, array holes and
 * omitted properties), so the checksum always describes what a fresh
 * JSON.parse of the written file will observe.
 */
export function canonicalJson(value, seen = new WeakSet(), key = '') {
  return encodeCanonical(jsonPropertyValue(value, key), seen)
}

export function stateChecksum(kind, schemaVersion, payload) {
  return createHash('sha256')
    .update(`${STATE_FORMAT}\u0000${kind}\u0000${schemaVersion}\u0000${canonicalJson(payload)}`)
    .digest('hex')
}

/** Normalize a payload to the exact value JSON round-trips, or reject it. */
function normalizeJsonPayload(payload) {
  let text
  try {
    text = JSON.stringify(payload)
  } catch (error) {
    throw new StateStoreError(
      'STATE_WRITE_FAILED',
      'invalid-payload',
      `context-curator: state payload is not JSON-serializable: ${errorMessage(error)}`,
      { cause: error },
    )
  }
  if (text === undefined) {
    throw new StateStoreError(
      'STATE_WRITE_FAILED',
      'invalid-payload',
      'context-curator: state payload is not JSON-serializable',
    )
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new StateStoreError(
      'STATE_WRITE_FAILED',
      'invalid-payload',
      `context-curator: state payload cannot round-trip through JSON: ${errorMessage(error)}`,
      { cause: error },
    )
  }
}

const ENVELOPE_HEADER_KEYS = new Set(['format', 'kind', 'schemaVersion', 'createdAt', 'payload', 'integrity'])

export function makeStateEnvelope(kind, payload, extra = {}) {
  // Dates, custom toJSON objects, NaN, undefined properties and the like are
  // normalized to what the file will contain, so the checksum and the stored
  // payload always agree after JSON.stringify.
  const normalized = normalizeJsonPayload(payload)
  // The final document exists before any checksum is computed. Metadata used to
  // be spread into the envelope first while the checksum still used the formal
  // `kind`/`schemaVersion` arguments, so metadata that overrode a header key
  // published a document that failed its own integrity check on the next read
  // (and was then isolated as corrupt). Header keys are now owned exclusively
  // by this function and can never be overridden.
  const document = {
    format: STATE_FORMAT,
    kind,
    schemaVersion: STATE_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    payload: normalized,
  }
  if (extra !== undefined && extra !== null) {
    if (!isRecord(extra)) {
      throw new StateStoreError(
        'STATE_WRITE_FAILED',
        'invalid-meta',
        'context-curator: state envelope metadata must be a plain object',
      )
    }
    const reserved = Object.keys(extra).filter(key => ENVELOPE_HEADER_KEYS.has(key))
    if (reserved.length > 0) {
      throw new StateStoreError(
        'STATE_WRITE_FAILED',
        'reserved-meta-key',
        `context-curator: state envelope metadata cannot override the header keys ${reserved.join(', ')}`,
      )
    }
    for (const key of Object.keys(extra)) {
      const value = extra[key]
      const type = typeof value
      if (value === undefined || type === 'function' || type === 'symbol') continue
      document[key] = value
    }
  }
  document.integrity = stateChecksum(document.kind, document.schemaVersion, document.payload)
  return document
}

/**
 * Read exact text with a short retry for transient sharing/scanning errors.
 * Antivirus and the search indexer briefly hold state files open on Windows;
 * that is not a corrupt or missing document.
 */
function readTextWithRetry(file, io) {
  let lastError
  for (let attempt = 0; attempt < READ_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return io.readFileSync(file, 'utf8')
    } catch (error) {
      lastError = error
      if (!TRANSIENT_READ_CODES.has(error?.code) || attempt === READ_RETRY_ATTEMPTS - 1) break
      pause(8 * 2 ** attempt)
    }
  }
  throw lastError
}

function fsyncDirectory(directory, io) {
  try {
    const descriptor = io.openSync(directory, 'r')
    try { io.fsyncSync(descriptor) } finally { io.closeSync(descriptor) }
  } catch (error) {
    // Windows has no directory fsync. Other failures must not be reported as
    // a durable rename.
    if (!['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP', 'EACCES'].includes(error?.code)) throw error
  }
}

function ensureDirectory(file, io) {
  io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
}

/** Atomically write exact text, fsyncing the file before rename. */
export function writeDurableText(file, text, options = {}) {
  const io = ioOf(options.io)
  const beforeRename = typeof options.beforeRename === 'function' ? options.beforeRename : undefined
  ensureDirectory(file, io)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    io.writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    const descriptor = io.openSync(temporary, 'r+')
    try { io.fsyncSync(descriptor) } finally { io.closeSync(descriptor) }
    let lastError
    for (let attempt = 0; attempt < 9; attempt += 1) {
      try {
        // Fencing point: never publish once another writer owns the lock.
        if (beforeRename !== undefined) beforeRename()
        io.renameSync(temporary, file)
        lastError = undefined
        break
      } catch (error) {
        if (error instanceof StateStoreError) throw error
        lastError = error
        const retryable = process.platform === 'win32'
          && ['EACCES', 'EBUSY', 'EPERM'].includes(error?.code)
        if (!retryable || attempt === 8) throw error
        pause(20 * 2 ** Math.min(3, attempt))
      }
    }
    if (lastError !== undefined) throw lastError
    fsyncDirectory(path.dirname(file), io)
  } catch (error) {
    if (error instanceof StateStoreError) throw error
    throw new StateStoreError(
      'STATE_WRITE_FAILED',
      'write-failed',
      `context-curator: cannot durably write ${path.basename(file)}: ${errorMessage(error)}`,
      { file, cause: error },
    )
  } finally {
    try { if (io.existsSync(temporary)) io.rmSync(temporary, { force: true }) } catch { /* temp is not authority */ }
  }
}

// ---------------------------------------------------------------------------
// Cross-process per-file lock
// ---------------------------------------------------------------------------

const LOCK_TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

let cachedHostname

/** Cheap, non-spawning host marker: enough to tell "another machine" from "here". */
function localHostname() {
  if (cachedHostname === undefined) {
    try {
      cachedHostname = os.hostname()
    } catch {
      cachedHostname = ''
    }
  }
  return cachedHostname
}

/**
 * Tri-state liveness for a contender PID: true when the process exists, false
 * when it provably does not, null when the probe could not answer. Only an
 * explicit `false` immediately reclaims a same-machine record; `true` and
 * `null` are never reclaimed by age (an uninspectable or live probe must not
 * turn a possibly live writer into a dead one). The single exception is a
 * record published by *another* host, where no local probe is evidence at all
 * and age is the only channel (see `DEFAULT_LOCK_STALE_MS`).
 */
function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'EPERM') return true
    if (error?.code === 'ESRCH') return false
    return null
  }
}

function lockContenderPrefix(file) {
  return `${path.basename(file)}.lock.`
}

/** Every live or dead contender is a uniquely named file; there is no shared lock slot to rename. */
function listLockContenders(file, io) {
  let names
  try {
    names = io.readdirSync(path.dirname(file))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const prefix = lockContenderPrefix(file)
  const items = []
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    const token = name.slice(prefix.length)
    if (!LOCK_TOKEN_RE.test(token)) continue
    items.push({ path: path.join(path.dirname(file), name), token })
  }
  return items
}

function readLockRecord(filePath, io, expectedToken) {
  let raw
  try {
    raw = io.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'invalid', reason: 'unreadable', code: error?.code, raw: undefined }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { kind: 'invalid', reason: 'unparsable', raw }
  }
  if (!isRecord(parsed) || parsed.token !== expectedToken
    || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return { kind: 'invalid', reason: 'malformed', raw }
  if (parsed.released === true) return { kind: 'released', record: parsed }
  if (Number.isSafeInteger(parsed.ticket) && parsed.ticket >= 0) return { kind: 'ready', record: parsed }
  return { kind: 'choosing', record: parsed }
}

/**
 * Publish a complete record at a unique name with write+rename. Other
 * processes therefore never observe a half-written contender, and no process
 * other than its unique owner ever renames or replaces this path.
 */
function publishLockRecord(ownerPath, record, io) {
  const temporary = `${ownerPath}.tmp-${randomUUID()}`
  try {
    io.writeFileSync(temporary, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    let lastError
    for (let attempt = 0; attempt < 9; attempt += 1) {
      try {
        io.renameSync(temporary, ownerPath)
        lastError = undefined
        break
      } catch (error) {
        if (error instanceof StateStoreError) throw error
        lastError = error
        // The ticket update replaces this owner's own complete record. On
        // Windows a concurrent contender reading that record can briefly
        // surface EPERM/EACCES/EBUSY for the rename; retry only those
        // transient sharing errors and retain the old complete record until
        // the atomic replacement succeeds.
        const retryable = process.platform === 'win32'
          && ['EACCES', 'EBUSY', 'EPERM'].includes(error?.code)
        if (!retryable || attempt === 8) throw error
        pause(5 * 2 ** Math.min(3, attempt))
      }
    }
    if (lastError !== undefined) throw lastError
  } catch (error) {
    try { io.rmSync(temporary, { force: true }) } catch { /* temp is not authority */ }
    throw error
  }
}

function removeDeadContender(item, io, hooks, record) {
  // Safe GC: this random token path can never be republished by a live owner,
  // so removing exactly this dead contender cannot steal a newer lock.
  hooks?.beforeDeadContenderRemoved?.({ path: item.path, token: item.token, record })
  try { io.rmSync(item.path, { force: true }) } catch { /* dead record may be removed later */ }
}

/**
 * Retain only the newest `keep` evidence files for one document and one kind.
 * Best effort: retention must never turn a successful quarantine into a
 * failure, and an unknown filesystem shape is simply left alone.
 */
function pruneBackups(file, kind, io, keep = DEFAULT_BACKUP_KEEP) {
  try {
    const directory = path.dirname(file)
    const prefix = `${path.basename(file)}.`
    const marker = `.${kind}-`
    const names = io.readdirSync(directory).filter(name => (
      name.startsWith(prefix) && name.includes(marker) && name.endsWith('.bak')
    ))
    if (names.length <= keep) return
    const entries = names.map(name => {
      let mtimeMs = 0
      try { mtimeMs = io.statSync(path.join(directory, name))?.mtimeMs ?? 0 } catch { /* unknown age sorts first */ }
      return { name, mtimeMs }
    })
    entries.sort((left, right) => (
      left.mtimeMs === right.mtimeMs ? (left.name < right.name ? -1 : 1) : left.mtimeMs - right.mtimeMs
    ))
    for (const entry of entries.slice(0, entries.length - keep)) {
      try { io.rmSync(path.join(directory, entry.name), { force: true }) } catch { /* retention is best effort */ }
    }
  } catch {
    // Retention is never authority: a failed prune leaves evidence in place.
  }
}

/**
 * Isolate a contender record that outlived every possible legitimate hold. This
 * is the recovery channel for a record this host cannot inspect (published by
 * another machine), which no liveness probe can ever reclaim and which would
 * otherwise make this document permanently unwritable; moving the record aside
 * heals it. The displaced owner fails closed at its next `assertLockHeld`.
 */
function quarantineStaleLockRecord(item, io, hooks, record, ageMs, file) {
  const target = `${item.path}.stale-${Date.now()}-${randomUUID().slice(0, 8)}.bak`
  hooks?.beforeStaleContenderQuarantined?.({ path: item.path, token: item.token, target, record, ageMs })
  try {
    io.renameSync(item.path, target)
  } catch (error) {
    if (error?.code === 'ENOENT') return true
    return false
  }
  if (file !== undefined) pruneBackups(file, 'stale', io)
  hooks?.afterStaleContenderQuarantined?.({ path: item.path, token: item.token, target, ageMs })
  return true
}

/** Stable identity of an unparsable record: its exact bytes, or the read error. */
function invalidRecordSignature(entry) {
  return entry.raw !== undefined ? `raw:${entry.raw}` : `code:${entry.code ?? 'unknown'}`
}

/**
 * Isolate exactly one unparsable contender record under a unique name so a
 * wedged gate can heal. Compare-and-swap: the bytes (or the read failure)
 * observed for the whole grace period are re-observed immediately before the
 * rename, so a record another owner is rewriting right now is never moved. A
 * live owner whose record was isolated fails closed at its next
 * `assertLockHeld`, which is preferable to a state file that is permanently
 * unwritable. Returns true when this path no longer blocks the caller.
 */
function quarantineInvalidLockRecord(item, io, hooks, expectedSignature, entry, file) {
  let current
  let rereadFailed = false
  let rereadError
  try {
    current = io.readFileSync(item.path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return true
    rereadFailed = true
    rereadError = error
  }
  if (rereadFailed) {
    // Compare with the failure observed by *this* re-read, not by the original
    // one: a record that now fails differently is being touched by its owner
    // and must be left alone for another grace period.
    if (expectedSignature !== `code:${rereadError?.code ?? 'unknown'}`) return false
  } else if (`raw:${current}` !== expectedSignature) {
    return false
  }
  const target = `${item.path}.invalid-${Date.now()}-${randomUUID().slice(0, 8)}.bak`
  hooks?.beforeInvalidContenderQuarantined?.({ path: item.path, token: item.token, target, record: entry.record, raw: current })
  try {
    io.renameSync(item.path, target)
  } catch (error) {
    if (error?.code === 'ENOENT') return true
    return false
  }
  if (file !== undefined) pruneBackups(file, 'invalid', io)
  hooks?.afterInvalidContenderQuarantined?.({ path: item.path, token: item.token, target })
  return true
}

/**
 * Synchronous Lamport-bakery gate for one state file. Each writer publishes a
 * uniquely named contender (`<file>.lock.<uuid>`), takes a ticket above every
 * visible ready ticket and enters only when no live contender holds a smaller
 * (ticket, token) pair or is still choosing. Releasing removes only the
 * caller's own unique record. Dead contenders are ignored and garbage-collected
 * by their unique token path, never by moving a shared lock path: a live lock
 * published after a dead observation has a different path and is untouched.
 *
 * `limits.timeoutMs`, `limits.invalidGraceMs` and `limits.invalidMinRounds`
 * exist so tests can drive the bounded wait and the unreadable-record recovery
 * quickly; production callers use the defaults.
 */
function acquireFileLock(file, io, hooks = {}, limits = {}) {
  const timeoutMs = Number.isSafeInteger(limits.timeoutMs) && limits.timeoutMs > 0
    ? limits.timeoutMs
    : DEFAULT_LOCK_TIMEOUT_MS
  const invalidGraceMs = Number.isSafeInteger(limits.invalidGraceMs) && limits.invalidGraceMs >= 0
    ? limits.invalidGraceMs
    : DEFAULT_INVALID_LOCK_GRACE_MS
  const invalidMinRounds = Number.isSafeInteger(limits.invalidMinRounds) && limits.invalidMinRounds > 0
    ? limits.invalidMinRounds
    : INVALID_LOCK_MIN_ROUNDS
  const maxWaitMs = Number.isSafeInteger(limits.maxWaitMs) && limits.maxWaitMs > 0
    ? Math.max(limits.maxWaitMs, timeoutMs)
    : Math.max(DEFAULT_LOCK_MAX_WAIT_MS, timeoutMs)
  const staleMs = Number.isSafeInteger(limits.staleMs) && limits.staleMs >= 0
    ? limits.staleMs
    : DEFAULT_LOCK_STALE_MS
  const quarantineRetryMs = 50
  try {
    ensureDirectory(file, io)
  } catch (error) {
    throw errorFor(file, 'STATE_WRITE_FAILED', 'lock-failed', `cannot prepare the state directory: ${errorMessage(error)}`, error)
  }
  const token = randomUUID()
  const ownerPath = `${file}.lock.${token}`
  const baseRecord = {
    pid: process.pid,
    hostname: localHostname(),
    token,
    createdAt: new Date().toISOString(),
  }
  const deadlineStart = Date.now()
  // token -> stable observation of an unparsable record that blocks this write.
  const invalidTracking = new Map()
  // token -> stable observation of a record that outlived any legitimate hold.
  const staleTracking = new Map()
  // The wait is bounded by a stall clock: it restarts only while other writers
  // demonstrably change state, and the absolute cap above still bounds it.
  let lastProgressAt = deadlineStart
  let previousContenderSignature = ''
  let published = false
  let ticket
  try {
    hooks?.beforeContenderPublished?.({ file, path: ownerPath, token })
    publishLockRecord(ownerPath, baseRecord, io)
    published = true
    hooks?.afterContenderPublished?.({ file, path: ownerPath, token })
    hooks?.beforeTicketComputation?.({ file, path: ownerPath, token })
    let maximum = 0
    for (const item of listLockContenders(file, io)) {
      if (item.path === ownerPath) continue
      const entry = readLockRecord(item.path, io, item.token)
      if (entry.kind === 'ready' && entry.record.ticket > maximum) maximum = entry.record.ticket
    }
    ticket = maximum + 1
    publishLockRecord(ownerPath, { ...baseRecord, ticket }, io)
    hooks?.afterTicketPublished?.({ file, path: ownerPath, token, ticket })
    let waits = 0
    for (;;) {
      hooks?.beforeContentionCheck?.({ file, path: ownerPath, token, ticket, waits })
      let blocked = false
      const blockers = []
      const observedInvalid = new Set()
      const observedTokens = new Set()
      const observed = []
      for (const item of listLockContenders(file, io)) {
        if (item.path === ownerPath) continue
        const entry = readLockRecord(item.path, io, item.token)
        if (entry.kind === 'missing') continue
        observed.push(`${item.token}:${entry.kind}:${entry.record?.ticket ?? ''}`)
        observedTokens.add(item.token)
        if (entry.kind === 'released') {
          try { io.rmSync(item.path, { force: true }) } catch { /* released marker may be removed later */ }
          continue
        }
        if (entry.kind === 'invalid') {
          // An uninspectable record cannot be proven dead, so it is never
          // stolen and never treated as free. It also must not block this
          // document forever: identical unreadable bytes for the grace period
          // are isolated under a unique `.invalid-*.bak` name with a CAS
          // re-read, which is the self-healing channel for a wedged gate.
          const now = Date.now()
          const signature = invalidRecordSignature(entry)
          const prior = invalidTracking.get(item.token)
          const state = prior !== undefined && prior.path === item.path && prior.signature === signature
            ? prior
            : { path: item.path, signature, since: now, rounds: 0, lastAttemptAt: 0 }
          state.rounds += 1
          invalidTracking.set(item.token, state)
          observedInvalid.add(item.token)
          const graceElapsed = state.rounds >= invalidMinRounds && now - state.since >= invalidGraceMs
          if (graceElapsed && now - state.lastAttemptAt >= quarantineRetryMs) {
            state.lastAttemptAt = now
            if (quarantineInvalidLockRecord(item, io, hooks, state.signature, entry, file)) {
              invalidTracking.delete(item.token)
              observedInvalid.delete(item.token)
              continue
            }
          }
          blocked = true
          continue
        }
        const foreignHost = typeof entry.record.hostname === 'string' && entry.record.hostname.length > 0
          && entry.record.hostname !== localHostname()
        // A foreign host's PID namespace is not ours: probing it here would be
        // meaningless evidence either way, so a foreign record's liveness is
        // unknown by definition and only age can heal it (below).
        const alive = foreignHost ? null : processIsAlive(entry.record.pid)
        if (alive === false) {
          removeDeadContender(item, io, hooks, entry.record)
          continue
        }
        const createdAt = Date.parse(entry.record.createdAt)
        const checkedAt = Date.now()
        // Age-based isolation is the only channel for a record whose owner
        // cannot be inspected: a foreign host (this process can never probe its
        // PIDs) whose owner crashed or whose PID was reused. A same-machine
        // record is never isolated by age while the liveness probe reports it
        // alive or cannot answer (`null`): only explicit proof of death may
        // reclaim a lock record, which is what the doc comments promise.
        const reclaimableByAge = foreignHost
        if (reclaimableByAge && Number.isFinite(createdAt) && staleMs > 0 && checkedAt - createdAt >= staleMs) {
          const prior = staleTracking.get(item.token)
          const state = prior !== undefined && prior.path === item.path
            ? prior
            : { path: item.path, rounds: 0, lastAttemptAt: 0 }
          state.rounds += 1
          staleTracking.set(item.token, state)
          if (state.rounds >= invalidMinRounds && checkedAt - state.lastAttemptAt >= quarantineRetryMs) {
            state.lastAttemptAt = checkedAt
            if (quarantineStaleLockRecord(item, io, hooks, entry.record, checkedAt - createdAt, file)) {
              staleTracking.delete(item.token)
              observedTokens.delete(item.token)
              continue
            }
          }
        }
        if (foreignHost) {
          // Kept visible as a blocker: an operator must be able to tell a
          // foreign peer from a local wedged record.
          blocked = true
          blockers.push(`${item.path} (another host: ${entry.record.hostname})`)
          continue
        }
        // `null` means the liveness probe could not answer; such a record is
        // treated exactly like a live blocker, never reclaimed.
        if (entry.kind === 'choosing') {
          blocked = true
          blockers.push(`${item.path}${alive === null ? ' (liveness unknown)' : ''}`)
          continue
        }
        if (entry.record.ticket < ticket
          || (entry.record.ticket === ticket && entry.record.token < token)) {
          blocked = true
          blockers.push(`${item.path}${alive === null ? ' (liveness unknown)' : ''}`)
        }
      }
      for (const tracked of [...invalidTracking.keys()]) {
        if (!observedInvalid.has(tracked)) invalidTracking.delete(tracked)
      }
      for (const tracked of [...staleTracking.keys()]) {
        if (!observedTokens.has(tracked)) staleTracking.delete(tracked)
      }
      const contenderSignature = observed.sort().join('|')
      if (contenderSignature !== previousContenderSignature) {
        previousContenderSignature = contenderSignature
        lastProgressAt = Date.now()
      }
      // The unique record is ours alone; if it vanished or changed, someone
      // corrupted the gate and we must not enter.
      const own = readLockRecord(ownerPath, io, token)
      if (own.kind !== 'ready' || own.record.pid !== process.pid || own.record.ticket !== ticket) {
        throw errorFor(file, 'STATE_BUSY', 'lock-lost', 'state write lock record was lost before entering the critical section')
      }
      if (!blocked) return { target: file, path: ownerPath, token, ticket }
      const now = Date.now()
      if (now - lastProgressAt >= timeoutMs || now - deadlineStart >= maxWaitMs) {
        const unreadable = [...invalidTracking.values()][0]
        if (unreadable !== undefined) {
          // Fail with the exact record and an action instead of a bare timeout:
          // the state file stays writable as soon as that one file is cleared.
          throw errorFor(
            file,
            'STATE_BUSY',
            'lock-record-unreadable',
            `state is blocked by an unreadable lock record at ${unreadable.path}; delete or move that file aside, then retry`,
          )
        }
        throw errorFor(
          file,
          'STATE_BUSY',
          'lock-timeout',
          `timed out after ${now - deadlineStart}ms without progress waiting for another writer to release the state lock`
            + (blockers.length === 0 ? '' : `; blocked by ${blockers.join(', ')}`),
        )
      }
      hooks?.beforeLockWait?.({ file, path: ownerPath, token, ticket, waits })
      pause(2 + Math.floor(Math.random() * 6))
      waits += 1
    }
  } catch (error) {
    if (published) releaseOwnLockRecord(ownerPath, io, { token, ticket })
    if (error instanceof StateStoreError) throw error
    throw errorFor(file, 'STATE_WRITE_FAILED', 'lock-failed', `cannot acquire the state write lock: ${errorMessage(error)}`, error)
  }
}

function releaseOwnLockRecord(ownerPath, io, handle) {
  // Publish a released marker first so a waiter never keeps treating this
  // unique record as a live blocker while Windows finishes closing readers.
  const released = {
    pid: process.pid,
    token: handle.token,
    ticket: Number.isSafeInteger(handle.ticket) ? handle.ticket : 0,
    released: true,
  }
  try {
    publishLockRecord(ownerPath, released, io)
  } catch {
    try {
      io.writeFileSync(ownerPath, `${JSON.stringify(released)}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch { /* fall through to deletion retries */ }
  }
  // Only this call's own unique path is ever removed. Short retries avoid
  // blocking a process while another writer is reading the tiny record.
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      io.rmSync(ownerPath, { force: true })
      return
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt === 24) return
      pause(1 + (attempt % 3))
    }
  }
}

function releaseFileLock(handle, io) {
  if (handle === undefined || handle === null) return
  releaseOwnLockRecord(handle.path, io, handle)
}

function lockOwnedBy(handle, io) {
  if (handle === undefined || handle === null) return false
  const entry = readLockRecord(handle.path, io, handle.token)
  return entry.kind === 'ready'
    && entry.record.pid === process.pid
    && entry.record.token === handle.token
    && entry.record.ticket === handle.ticket
}

function assertLockHeld(handle, io) {
  if (handle === undefined || handle === null) return
  if (!lockOwnedBy(handle, io)) {
    throw errorFor(
      handle.target,
      'STATE_BUSY',
      'lock-lost',
      'state write lock was lost before publishing; refusing to overwrite a possibly newer document',
    )
  }
}

function readCurrentText(file, io) {
  try {
    return readTextWithRetry(file, io)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    // A transient sharing error that survived the retries is a typed read
    // failure, so callers that branch on StateStoreError still see a conflict
    // or corruption decision instead of an unrecognized raw fs error.
    throw errorFor(file, 'STATE_READ_FAILED', 'read-failed', `cannot re-read the state document: ${errorMessage(error)}`, error)
  }
}

/**
 * Compare-and-swap check under the lock: the bytes we planned the write
 * against must still be the live bytes. A non-cooperating writer that
 * replaced the document after our decision is never overwritten.
 */
function assertExistingUnchanged(file, expectedText, io) {
  const current = readCurrentText(file, io)
  if (current !== expectedText) {
    throw errorFor(
      file,
      'STATE_CONFLICT',
      'concurrent-modification',
      'state document changed while preparing the write; refusing to overwrite newer content',
    )
  }
}

// ---------------------------------------------------------------------------
// Envelope validation
// ---------------------------------------------------------------------------

function backupBytes(file, text, suffix, io) {
  const backup = `${file}.${suffix}-${Date.now()}-${randomUUID().slice(0, 8)}.bak`
  writeDurableText(backup, text, { io })
  pruneBackups(file, suffix, io)
  return backup
}

function errorFor(file, code, reason, message, cause) {
  return new StateStoreError(code, reason, `context-curator: ${message} at ${path.basename(file)}`, { file, cause })
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function hasEnvelopeHeader(parsed) {
  return isRecord(parsed)
    && (hasOwn(parsed, 'format') || hasOwn(parsed, 'kind') || hasOwn(parsed, 'schemaVersion'))
}

function verifyEnvelope(parsed, kind, file) {
  if (!isRecord(parsed)) {
    throw errorFor(file, 'STATE_CORRUPT', 'not-envelope', 'state document is not an object')
  }
  if (parsed.format !== STATE_FORMAT) {
    throw errorFor(file, 'STATE_UNSUPPORTED', 'unknown-format', 'state document has an unknown format')
  }
  // Version is checked before kind: a newer or older schema is a schema
  // compatibility fact, not a corrupt kind, and must never be downgraded.
  if (!Number.isSafeInteger(parsed.schemaVersion) || parsed.schemaVersion < 1) {
    throw errorFor(file, 'STATE_CORRUPT', 'invalid-version', 'state document has an invalid schemaVersion')
  }
  if (parsed.schemaVersion > STATE_SCHEMA_VERSION) {
    throw errorFor(
      file,
      'STATE_NEWER',
      'newer-schema',
      `state document schemaVersion ${parsed.schemaVersion} is newer than supported ${STATE_SCHEMA_VERSION}; refusing to downgrade or overwrite`,
    )
  }
  if (parsed.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw errorFor(file, 'STATE_UNSUPPORTED', 'unsupported-old-envelope', `state document schemaVersion ${parsed.schemaVersion} has no forward migration`)
  }
  if (parsed.kind !== kind) {
    throw errorFor(file, 'STATE_CORRUPT', 'kind-mismatch', `state document kind does not match ${kind}`)
  }
  const expected = stateChecksum(kind, parsed.schemaVersion, parsed.payload)
  if (typeof parsed.integrity !== 'string' || parsed.integrity !== expected) {
    throw errorFor(file, 'STATE_CORRUPT', 'integrity-mismatch', 'state document failed its integrity check')
  }
  return parsed
}

function parseExisting(file, kind, io) {
  let text
  try {
    text = readTextWithRetry(file, io)
  } catch (error) {
    // A non-directory ancestor means the document path cannot exist on POSIX
    // (ENOTDIR); Windows reports the same situation as ENOENT. Normalize both
    // for read-only callers. Writers still fail closed when preparing the
    // path, so an unavailable state directory is never mistaken for writable.
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { missing: true, io }
    throw errorFor(file, 'STATE_READ_FAILED', 'read-failed', `cannot read the state document: ${errorMessage(error)}`, error)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw errorFor(file, 'STATE_CORRUPT', 'invalid-json', 'state document is not valid JSON', error)
  }
  // Anything carrying an envelope marker is an envelope, even when its format
  // is unknown or it is a future/foreign schema. Only a plain object without
  // any marker can be a legacy raw payload. Non-object JSON is corrupt, never
  // legacy.
  if (isRecord(parsed) && !hasEnvelopeHeader(parsed)) return { text, legacy: parsed }
  return { text, parsed: verifyEnvelope(parsed, kind, file) }
}

function samePublishedDocument(parsed, envelope, writtenText) {
  try {
    if (parsed?.integrity !== envelope.integrity) return false
    const expected = JSON.parse(writtenText)
    return canonicalJson(parsed) === canonicalJson(expected)
  } catch {
    return false
  }
}

/**
 * After a failed readback, isolate a corrupt file this call just published.
 * A valid but different envelope is somebody else's state: report the conflict
 * and leave it untouched.
 */
function quarantineFailedReadback(file, kind, io) {
  let current
  try { current = io.readFileSync(file, 'utf8') } catch { return undefined }
  let shouldQuarantine = false
  try {
    const parsed = JSON.parse(current)
    try {
      verifyEnvelope(parsed, kind, file)
      shouldQuarantine = false
    } catch (error) {
      shouldQuarantine = error instanceof StateStoreError && error.code === 'STATE_CORRUPT'
    }
  } catch {
    shouldQuarantine = true
  }
  if (!shouldQuarantine) return undefined
  const target = `${file}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}.bak`
  try {
    io.renameSync(file, target)
    return target
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Read / migrate / write
// ---------------------------------------------------------------------------

/**
 * Test-only bounds for one lock acquisition. Production callers leave every
 * field undefined and get the defaults.
 */
function lockLimitsOf(options = {}) {
  return {
    timeoutMs: options.lockTimeoutMs,
    maxWaitMs: options.lockMaxWaitMs,
    invalidGraceMs: options.invalidLockGraceMs,
    invalidMinRounds: options.invalidLockMinRounds,
    staleMs: options.lockStaleMs,
  }
}

/**
 * Read a state document. Returns status 'missing' for ENOENT or ENOTDIR. A legacy raw
 * payload is passed to `migrate`; after a durable byte backup it is rewritten
 * as the current envelope. Migration holds the per-file write lock and
 * re-reads the live file inside it, so a document another process already
 * migrated or replaced is never downgraded. Any failure during migration
 * leaves/restores the original bytes and raises MIGRATION_FAILED.
 */
export function readStateDocument(file, options) {
  const { kind, migrate } = options
  const io = ioOf(options.io)
  let initial = parseExisting(file, kind, io)
  if (initial.missing) {
    // A cooperative writer replaces the document with an atomic rename, which
    // on Windows can briefly hide the destination while it is being replaced.
    // Re-check under the gate before concluding that state really is absent;
    // otherwise a concurrent first migration could be misreported as missing.
    let probeLock
    try {
      try {
        probeLock = acquireFileLock(file, io, options.lockHooks, lockLimitsOf(options))
      } catch (error) {
        // The path cannot name a document (an ancestor is a file/absent, or
        // the directory is not writable so no probe lock can be created). A
        // missing read still means missing; only writes report an unavailable
        // state directory, so read-only consumers and memory degradation work.
        if (error instanceof StateStoreError && error.code === 'STATE_WRITE_FAILED'
          && ['ENOENT', 'ENOTDIR', 'EEXIST', 'EACCES', 'EPERM'].includes(error.cause?.code)) {
          return { status: 'missing', payload: undefined, file }
        }
        throw error
      }
      initial = parseExisting(file, kind, io)
    } finally {
      releaseFileLock(probeLock, io)
    }
    if (initial.missing) return { status: 'missing', payload: undefined, file }
  }
  if (initial.parsed !== undefined) {
    return { status: 'ok', payload: initial.parsed.payload, document: initial.parsed, file }
  }
  if (typeof migrate !== 'function') {
    throw errorFor(file, 'STATE_UNSUPPORTED', 'no-migration', 'state document is legacy and has no declared migration')
  }
  let lock
  try {
    lock = acquireFileLock(file, io, options.lockHooks, lockLimitsOf(options))
    // Re-read under the lock: another process may have migrated, written a
    // newer envelope or removed the document after our lock-free peek.
    const current = parseExisting(file, kind, io)
    if (current.missing) return { status: 'missing', payload: undefined, file }
    if (current.parsed !== undefined) {
      return { status: 'ok', payload: current.parsed.payload, document: current.parsed, file }
    }
    let migrated
    try {
      migrated = migrate(current.legacy)
      if (migrated === null || typeof migrated !== 'object' || !('payload' in migrated)) {
        throw new Error('migration did not return { payload, fromVersion }')
      }
    } catch (error) {
      if (error instanceof StateStoreError) throw error
      throw errorFor(file, 'STATE_CORRUPT', 'migration-invalid', 'legacy state document cannot be migrated', error)
    }
    let backup
    let envelope
    let writtenText
    try {
      backup = backupBytes(file, current.text, `v${String(migrated.fromVersion ?? 'legacy')}`, io)
      envelope = makeStateEnvelope(kind, migrated.payload, {
        migratedFrom: migrated.fromVersion ?? 1,
        migrationBackup: path.basename(backup),
        migratedAt: new Date().toISOString(),
      })
      writtenText = `${JSON.stringify(envelope)}\n`
    } catch (error) {
      if (error instanceof StateStoreError && error.code === 'STATE_WRITE_FAILED') throw error
      if (error instanceof StateStoreError) throw error
      throw errorFor(file, 'STATE_WRITE_FAILED', 'migration-write-failed', `forward migration failed: ${errorMessage(error)}`, error)
    }
    try {
      writeDurableText(file, writtenText, {
        io,
        beforeRename: () => {
          assertLockHeld(lock, io)
          assertExistingUnchanged(file, current.text, io)
        },
      })
      const check = parseExisting(file, kind, io)
      if (check.missing || check.parsed === undefined || !samePublishedDocument(check.parsed, envelope, writtenText)) {
        throw errorFor(file, 'STATE_WRITE_FAILED', 'readback-failed', 'migrated state did not read back as the exact published envelope')
      }
    } catch (error) {
      // Put the exact original bytes back only when the current content is
      // ours or corrupt. A valid foreign/newer envelope is never clobbered.
      let currentText
      try { currentText = io.readFileSync(file, 'utf8') } catch { currentText = undefined }
      if (currentText !== undefined && currentText !== current.text) {
        let safeToRestore = currentText === writtenText
        if (!safeToRestore) {
          try {
            const parsedCurrent = JSON.parse(currentText)
            try {
              verifyEnvelope(parsedCurrent, kind, file)
              safeToRestore = false
            } catch (verifyError) {
              safeToRestore = verifyError instanceof StateStoreError && verifyError.code === 'STATE_CORRUPT'
            }
          } catch {
            safeToRestore = true
          }
        }
        if (safeToRestore) {
          try {
            writeDurableText(file, current.text, { io, beforeRename: () => assertLockHeld(lock, io) })
          } catch { /* operator can restore the backup */ }
        }
      }
      throw error
    }
    return { status: 'migrated', payload: envelope.payload, document: envelope, backup, file }
  } catch (error) {
    if (error instanceof StateStoreError && error.code === 'STATE_WRITE_FAILED') {
      throw errorFor(file, 'STATE_MIGRATION_FAILED', 'migration-write-failed', 'forward migration failed and the original state was preserved', error)
    }
    if (error instanceof StateStoreError) throw error
    throw errorFor(file, 'STATE_MIGRATION_FAILED', 'migration-write-failed', 'forward migration failed and the original state was preserved', error)
  } finally {
    releaseFileLock(lock, io)
  }
}

/**
 * Atomically publish a new envelope under the per-file write lock. Never
 * overwrites a newer, unknown-format, older-envelope or other-kind document.
 * Corrupt or legacy bytes are backed up and rebuilt only when the caller
 * explicitly passes `backupExisting: true` (cache rebuilds); by default they
 * are refused. A failed readback of this call's own corrupt write is isolated
 * to a `.corrupt-*.bak` file; a valid newer foreign envelope is left alone.
 */
export function writeStateDocument(file, payload, options) {
  const { kind } = options
  const io = ioOf(options.io)
  let envelope
  try {
    envelope = makeStateEnvelope(kind, payload, options.meta)
  } catch (error) {
    if (error instanceof StateStoreError) throw error
    throw errorFor(file, 'STATE_WRITE_FAILED', 'invalid-payload', `state payload cannot be written as JSON: ${errorMessage(error)}`, error)
  }
  const writtenText = `${JSON.stringify(envelope)}\n`
  const lock = acquireFileLock(file, io, options.lockHooks, lockLimitsOf(options))
  let backup
  try {
    let existing
    let observedText
    try {
      existing = parseExisting(file, kind, io)
      if (!existing.missing) observedText = existing.text
    } catch (error) {
      if (!(error instanceof StateStoreError)) throw error
      const protectedReasons = new Set(['newer-schema', 'unknown-format', 'kind-mismatch', 'unsupported-old-envelope'])
      if (protectedReasons.has(error.reason)) throw error
      if (error.code !== 'STATE_CORRUPT' || options.backupExisting !== true) throw error
      // Never synthesize an empty backup when the existing bytes cannot be
      // read: refuse the overwrite instead.
      let raw
      try {
        raw = io.readFileSync(file, 'utf8')
      } catch (readError) {
        throw errorFor(file, 'STATE_WRITE_FAILED', 'backup-read-failed', 'cannot read the existing state document for backup; refusing to overwrite', readError)
      }
      observedText = raw
      backup = backupBytes(file, raw, 'corrupt', io)
    }
    if (existing !== undefined && !existing.missing) {
      if (existing.legacy !== undefined) {
        if (options.backupExisting !== true) {
          throw errorFor(file, 'STATE_UNSUPPORTED', 'legacy-existing', 'legacy state document must be migrated before overwrite')
        }
        backup = backupBytes(file, existing.text, 'legacy', io)
      }
      // existing.parsed is a verified current-version same-kind envelope:
      // a normal atomic replacement of our own document.
    }
    // A caller-owned invariant about the *current* document (for example a
    // payload version that lives inside the payload rather than the envelope)
    // must be checked here: only now is the reading taken under the write lock
    // that this publication holds, so no other writer can slip in between the
    // check and the rename.
    if (typeof options.assertReplaceable === 'function') {
      options.assertReplaceable({
        file,
        existing: existing !== undefined && !existing.missing ? existing.parsed : undefined,
        text: observedText,
      })
    }
    writeDurableText(file, writtenText, {
      io,
      beforeRename: () => {
        assertLockHeld(lock, io)
        assertExistingUnchanged(file, observedText, io)
      },
    })
    try {
      const verified = parseExisting(file, kind, io)
      if (verified.missing || verified.parsed === undefined || !samePublishedDocument(verified.parsed, envelope, writtenText)) {
        throw errorFor(file, 'STATE_WRITE_FAILED', 'readback-failed', 'written state did not read back as the exact published envelope')
      }
    } catch (caught) {
      const quarantine = quarantineFailedReadback(file, kind, io)
      const error = caught instanceof StateStoreError && caught.code === 'STATE_WRITE_FAILED'
        ? caught
        : errorFor(file, 'STATE_WRITE_FAILED', 'readback-failed', `written state failed readback verification: ${errorMessage(caught)}`, caught)
      if (quarantine !== undefined) error.quarantine = quarantine
      throw error
    }
    return { document: envelope, backup, file }
  } finally {
    releaseFileLock(lock, io)
  }
}

/**
 * Existence probe for the same document paths. It goes through the injectable
 * `io` like every other filesystem access, so a caller (or a test) that
 * supplies its own io controls this answer too.
 */
export function stateFileExists(file, options = {}) {
  const io = ioOf(options.io)
  return io.existsSync(file)
}
