import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  STATE_FORMAT,
  makeStateEnvelope,
  readStateDocument,
  writeStateDocument,
} from '../src/runtime/state-store.js'
import { journalFile, readJournal, readJournalTombstone, writeJournalTombstone } from '../src/memory/journal.js'
import { readFocusSnapshot, writeFocusSnapshot } from '../src/focus/focus-store.js'

const session = { id: 'state-session' }

test('legacy raw journal v1 migrates to v2 with a byte-for-byte backup and canonical envelope', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-state-migrate-'))
  const file = journalFile({ stateDir }, session)
  mkdirSync(path.dirname(file), { recursive: true })
  const legacy = `${JSON.stringify({
    version: 1,
    sessionId: session.id,
    cursor: 1,
    pendingCalls: {},
    entries: [{
      id: 'U-0', kind: 'directive', text: 'Never delete the audit log.', status: 'active',
      revision: 1, protected: true, authority: 'user', sourceSeq: 0,
    }],
  })}\n`
  writeFileSync(file, legacy, 'utf8')
  const migrated = readJournal({ stateDir }, session)
  assert.equal(migrated.version, 2)
  assert.equal(migrated.entries[0].origin, 'user')
  assert.equal(migrated.entries[0].pinned, false)
  const envelope = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(envelope.format, STATE_FORMAT)
  assert.equal(envelope.kind, 'memory-journal')
  assert.equal(envelope.schemaVersion, 2)
  assert.match(envelope.integrity, /^[0-9a-f]{64}$/)
  const backups = readdirSync(path.dirname(file)).filter(name => name.includes('.v1-') && name.endsWith('.bak'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(path.join(path.dirname(file), backups[0]), 'utf8'), legacy)
  // A second read is a normal checksum-verified envelope read.
  assert.deepEqual(readJournal({ stateDir }, session).entries, migrated.entries)
})

test('newer schemas are never treated as empty or overwritten', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-state-newer-'))
  const file = journalFile({ stateDir }, session)
  mkdirSync(path.dirname(file), { recursive: true })
  const envelope = makeStateEnvelope('memory-journal', { version: 2, entries: [] })
  envelope.schemaVersion = 99
  const raw = `${JSON.stringify(envelope)}\n`
  writeFileSync(file, raw, 'utf8')
  assert.throws(() => readJournal({ stateDir }, session), error => error.code === 'STATE_NEWER' && error.reason === 'newer-schema')
  assert.throws(() => writeStateDocument(file, { version: 2, entries: [] }, { kind: 'memory-journal' }),
    error => error.code === 'STATE_NEWER')
  assert.equal(readFileSync(file, 'utf8'), raw)

  const rawFuture = '{"version":3,"entries":[]}\n'
  writeFileSync(file, rawFuture, 'utf8')
  assert.throws(() => readJournal({ stateDir }, session), error => error.code === 'STATE_NEWER')
  assert.equal(readFileSync(file, 'utf8'), rawFuture)
})

test('checksum tampering raises STATE_CORRUPT and leaves the document for inspection', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-state-tamper-'))
  writeStateDocument(journalFile({ stateDir }, session), {
    version: 2, sessionId: session.id, cursor: 0, pendingCalls: {}, entries: [], audit: [], legacyMigrated: true,
    updatedAt: new Date().toISOString(),
  }, { kind: 'memory-journal' })
  const file = journalFile({ stateDir }, session)
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  parsed.payload.entries.push({ id: 'fake', kind: 'directive', text: 'tampered', status: 'active' })
  const tampered = `${JSON.stringify(parsed)}\n`
  writeFileSync(file, tampered, 'utf8')
  assert.throws(() => readJournal({ stateDir }, session), error => (
    error.code === 'STATE_CORRUPT' && error.reason === 'integrity-mismatch'
  ))
  assert.equal(readFileSync(file, 'utf8'), tampered)
})

test('a failed migration write preserves the legacy bytes and reports MIGRATION_FAILED', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-state-migrate-fail-'))
  const file = path.join(root, 'doc.json')
  const original = '{"version":1,"entries":[]}\n'
  writeFileSync(file, original, 'utf8')
  const io = {
    writeFileSync() {
      const error = new Error('injected disk full')
      error.code = 'ENOSPC'
      throw error
    },
  }
  assert.throws(() => readStateDocument(file, {
    kind: 'test-doc',
    io,
    migrate(parsed) {
      return { fromVersion: 1, payload: { version: 2, entries: parsed.entries } }
    },
  }), error => error.code === 'STATE_MIGRATION_FAILED')
  assert.equal(readFileSync(file, 'utf8'), original)
})

test('focus cache migrates v1, refuses newer, and backs up corrupt bytes before rebuilding', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-focus-state-'))
  const snapshot = { version: 1, cursor: 1, tailDigest: 'abc', lastInstruction: 'x' }
  const fileRoot = path.join(stateDir, 'focus')
  mkdirSync(fileRoot, { recursive: true })
  // Discover the content-addressed path via the public writer, then replace it
  // with a raw legacy snapshot to exercise the migration branch.
  writeFocusSnapshot({ stateDir }, session, snapshot)
  const [name] = readdirSync(fileRoot).filter(entry => entry.endsWith('.json'))
  const file = path.join(fileRoot, name)
  const rawLegacy = `${JSON.stringify(snapshot)}\n`
  writeFileSync(file, rawLegacy, 'utf8')
  assert.deepEqual(readFocusSnapshot({ stateDir }, session), snapshot)
  assert.equal(readdirSync(fileRoot).filter(entry => entry.includes('.v1-') && entry.endsWith('.bak')).length, 1)

  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  parsed.schemaVersion = 99
  const newer = `${JSON.stringify(parsed)}\n`
  writeFileSync(file, newer, 'utf8')
  assert.throws(() => readFocusSnapshot({ stateDir }, session), error => error.code === 'STATE_NEWER')
  assert.throws(() => writeFocusSnapshot({ stateDir }, session, snapshot), error => error.code === 'STATE_NEWER')
  assert.equal(readFileSync(file, 'utf8'), newer)

  const corrupt = '{"format":"broken"'
  writeFileSync(file, corrupt, 'utf8')
  writeFocusSnapshot({ stateDir }, session, snapshot)
  assert.deepEqual(readFocusSnapshot({ stateDir }, session), snapshot)
  const backups = readdirSync(fileRoot).filter(entry => entry.includes('.corrupt-') && entry.endsWith('.bak'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(path.join(fileRoot, backups[0]), 'utf8'), corrupt)
})

test('tombstones are integrity-checked documents and a corrupt marker does not hide data', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-tombstone-'))
  writeJournalTombstone({ stateDir }, session)
  const tombstone = readJournalTombstone({ stateDir }, session)
  assert.equal(tombstone.sessionId, session.id)
  assert.equal(readJournal({ stateDir }, session).tombstoned, true)
  const file = journalFile({ stateDir }, session).replace(/\.json$/, '.tombstone')
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(parsed.kind, 'memory-tombstone')
  parsed.payload.deletedAt = 'forged'
  writeFileSync(file, `${JSON.stringify(parsed)}\n`, 'utf8')
  assert.throws(() => readJournal({ stateDir }, session), error => error.code === 'STATE_CORRUPT')
  assert.equal(existsSync(file), true)
})
