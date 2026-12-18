/**
 * Versioned, integrity-checked durable documents for private curator state.
 *
 * A document is one atomic file: an envelope with format/kind/schemaVersion, a
 * canonical checksum and the payload. Legacy raw payload files are migrated
 * forward only after their original bytes are durably backed up. Corrupt,
 * unsupported and newer documents raise typed errors; they are never silently
 * treated as an empty store. Callers decide whether a cache may be rebuilt,
 * and must not overwrite a newer document.
 */

import { createHash, randomUUID } from 'node:crypto'
import * as nodeFs from 'node:fs'
import path from 'node:path'

export const STATE_FORMAT = 'dsh-context-curator/state'
export const STATE_SCHEMA_VERSION = 2

export class StateStoreError extends Error {
  constructor(code, reason, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'StateStoreError'
    this.code = code
    this.reason = reason
    this.file = options.file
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
})

function ioOf(overrides) {
  return overrides === undefined ? DEFAULT_IO : { ...DEFAULT_IO, ...overrides }
}

/** Deterministic JSON representation with sorted object keys. */
export function canonicalJson(value, seen = new WeakSet()) {
  const omitted = value === undefined || typeof value === 'function' || typeof value === 'symbol'
  if (omitted) return 'null'
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string' || type === 'boolean') return JSON.stringify(value)
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (type === 'undefined') return 'null'
  if (type === 'bigint') return `{"$bigint":${JSON.stringify(String(value))}}`
  if (type === 'function' || type === 'symbol') return JSON.stringify(String(value))
  if (seen.has(value)) throw new TypeError('canonicalJson: circular value')
  seen.add(value)
  try {
    if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, seen)).join(',')}]`
    // Match JSON.stringify: object properties with undefined/function/symbol
    // values disappear, whereas array slots become null. Integrity is computed
    // over the bytes a fresh JSON.parse would observe.
    const keys = Object.keys(value)
      .filter(key => {
        const type = typeof value[key]
        return value[key] !== undefined && type !== 'function' && type !== 'symbol'
      })
      .sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key], seen)}`).join(',')}}`
  } finally {
    seen.delete(value)
  }
}

export function stateChecksum(kind, schemaVersion, payload) {
  return createHash('sha256')
    .update(`${STATE_FORMAT}\u0000${kind}\u0000${schemaVersion}\u0000${canonicalJson(payload)}`)
    .digest('hex')
}

export function makeStateEnvelope(kind, payload, extra = {}) {
  const document = {
    format: STATE_FORMAT,
    kind,
    schemaVersion: STATE_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    ...extra,
    payload,
  }
  document.integrity = stateChecksum(kind, document.schemaVersion, payload)
  return document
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
  ensureDirectory(file, io)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    io.writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    const descriptor = io.openSync(temporary, 'r+')
    try { io.fsyncSync(descriptor) } finally { io.closeSync(descriptor) }
    let lastError
    for (let attempt = 0; attempt < 9; attempt += 1) {
      try {
        io.renameSync(temporary, file)
        lastError = undefined
        break
      } catch (error) {
        lastError = error
        const retryable = process.platform === 'win32'
          && ['EACCES', 'EBUSY', 'EPERM'].includes(error?.code)
        if (!retryable || attempt === 8) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * 2 ** Math.min(3, attempt))
      }
    }
    if (lastError !== undefined) throw lastError
    fsyncDirectory(path.dirname(file), io)
  } catch (error) {
    if (error instanceof StateStoreError) throw error
    throw new StateStoreError(
      'STATE_WRITE_FAILED',
      'write-failed',
      `context-curator: cannot durably write ${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`,
      { file, cause: error },
    )
  } finally {
    try { if (io.existsSync(temporary)) io.rmSync(temporary, { force: true }) } catch { /* temp is not authority */ }
  }
}

function backupBytes(file, text, suffix, io) {
  const backup = `${file}.${suffix}-${Date.now()}-${randomUUID().slice(0, 8)}.bak`
  writeDurableText(backup, text, { io })
  return backup
}

function errorFor(file, code, reason, message, cause) {
  return new StateStoreError(code, reason, `context-curator: ${message} at ${path.basename(file)}`, { file, cause })
}

function verifyEnvelope(parsed, kind, file) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw errorFor(file, 'STATE_CORRUPT', 'not-envelope', 'state document is not an object')
  }
  if (parsed.format !== STATE_FORMAT) {
    throw errorFor(file, 'STATE_UNSUPPORTED', 'unknown-format', 'state document has an unknown format')
  }
  if (parsed.kind !== kind) {
    throw errorFor(file, 'STATE_CORRUPT', 'kind-mismatch', `state document kind does not match ${kind}`)
  }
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
  const expected = stateChecksum(kind, parsed.schemaVersion, parsed.payload)
  if (typeof parsed.integrity !== 'string' || parsed.integrity !== expected) {
    throw errorFor(file, 'STATE_CORRUPT', 'integrity-mismatch', 'state document failed its integrity check')
  }
  return parsed
}

function parseExisting(file, kind, io) {
  let text
  try {
    text = io.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true, io }
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw errorFor(file, 'STATE_CORRUPT', 'invalid-json', 'state document is not valid JSON', error)
  }
  if (parsed?.format === STATE_FORMAT) return { text, parsed: verifyEnvelope(parsed, kind, file) }
  return { text, legacy: parsed }
}

/**
 * Read a state document. Returns status 'missing' for ENOENT. A legacy raw
 * payload is passed to `migrate`; after a durable byte backup it is rewritten
 * as the current envelope. Any failure during migration leaves/restores the
 * original bytes and raises MIGRATION_FAILED.
 */
export function readStateDocument(file, options) {
  const { kind, migrate } = options
  const io = ioOf(options.io)
  const existing = parseExisting(file, kind, io)
  if (existing.missing) return { status: 'missing', payload: undefined, file }
  if (existing.parsed !== undefined) {
    return { status: 'ok', payload: existing.parsed.payload, document: existing.parsed, file }
  }
  if (typeof migrate !== 'function') {
    throw errorFor(file, 'STATE_UNSUPPORTED', 'no-migration', 'state document is legacy and has no declared migration')
  }
  let migrated
  try {
    migrated = migrate(existing.legacy)
    if (migrated === null || typeof migrated !== 'object' || !('payload' in migrated)) {
      throw new Error('migration did not return { payload, fromVersion }')
    }
  } catch (error) {
    if (error instanceof StateStoreError) throw error
    throw errorFor(file, 'STATE_CORRUPT', 'migration-invalid', 'legacy state document cannot be migrated', error)
  }
  let backup
  try {
    backup = backupBytes(file, existing.text, `v${String(migrated.fromVersion ?? 'legacy')}`, io)
    const envelope = makeStateEnvelope(kind, migrated.payload, {
      migratedFrom: migrated.fromVersion ?? 1,
      migrationBackup: path.basename(backup),
      migratedAt: new Date().toISOString(),
    })
    try {
      writeDurableText(file, `${JSON.stringify(envelope)}\n`, { io })
      const check = JSON.parse(io.readFileSync(file, 'utf8'))
      verifyEnvelope(check, kind, file)
    } catch (error) {
      // Put the exact original bytes back if readback or rename verification
      // failed after replacement. A crash before this point leaves the backup
      // and either the old or fully checksummed new file.
      try { writeDurableText(file, existing.text, { io }) } catch { /* operator can restore the backup */ }
      throw error
    }
    return { status: 'migrated', payload: migrated.payload, document: envelope, backup, file }
  } catch (error) {
    if (error instanceof StateStoreError && error.code === 'STATE_WRITE_FAILED') {
      throw errorFor(file, 'STATE_MIGRATION_FAILED', 'migration-write-failed', 'forward migration failed and the original state was preserved', error)
    }
    if (error instanceof StateStoreError) throw error
    throw errorFor(file, 'STATE_MIGRATION_FAILED', 'migration-write-failed', 'forward migration failed and the original state was preserved', error)
  }
}

/**
 * Atomically publish a new envelope. Never overwrites a newer schema. Corrupt
 * or legacy bytes are backed up first when `backupExisting` is true (cache
 * rebuilds); otherwise corrupt files are refused.
 */
export function writeStateDocument(file, payload, options) {
  const { kind } = options
  const io = ioOf(options.io)
  let backup
  if (io.existsSync(file)) {
    try {
      const existing = parseExisting(file, kind, io)
      if (existing.parsed !== undefined) {
        if (existing.parsed.schemaVersion > STATE_SCHEMA_VERSION) {
          throw errorFor(file, 'STATE_NEWER', 'newer-schema', 'refusing to overwrite a newer state document')
        }
      } else if (existing.legacy !== undefined) {
        if (options.backupExisting === false) {
          throw errorFor(file, 'STATE_UNSUPPORTED', 'legacy-existing', 'legacy state document must be migrated before overwrite')
        }
        backup = backupBytes(file, existing.text, 'legacy', io)
      }
    } catch (error) {
      if (error instanceof StateStoreError && error.code === 'STATE_NEWER') throw error
      if (error instanceof StateStoreError && error.reason === 'integrity-mismatch') {
        if (options.backupExisting === false) throw error
        let corruptText
        try { corruptText = io.readFileSync(file, 'utf8') } catch { corruptText = '' }
        backup = backupBytes(file, corruptText, 'corrupt', io)
      } else if (options.backupExisting === true) {
        let corruptText
        try { corruptText = io.readFileSync(file, 'utf8') } catch { corruptText = '' }
        backup = backupBytes(file, corruptText, error?.code === 'STATE_CORRUPT' ? 'corrupt' : 'unreadable', io)
      } else {
        throw error
      }
    }
  }
  const envelope = makeStateEnvelope(kind, payload, options.meta)
  writeDurableText(file, `${JSON.stringify(envelope)}\n`, { io })
  // Readback catches a silently truncated or replaced file before returning a
  // success to the caller.
  const verified = parseExisting(file, kind, io)
  if (verified.parsed === undefined) {
    throw errorFor(file, 'STATE_WRITE_FAILED', 'readback-failed', 'written state was not readable as its envelope')
  }
  return { document: envelope, backup, file }
}

export function stateFileExists(file) {
  return nodeFs.existsSync(file)
}
