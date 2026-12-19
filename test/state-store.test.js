import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import * as nodeFs from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import {
  STATE_FORMAT,
  StateStoreError,
  makeStateEnvelope,
  readStateDocument,
  stateChecksum,
  stateFileExists,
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

// ---------------------------------------------------------------------------
// Envelope metadata can never invalidate the document it is written into
// ---------------------------------------------------------------------------

test('envelope metadata can never override header keys or desynchronize the checksum', () => {
  const envelope = makeStateEnvelope('test-doc', { n: 1 }, { note: 'ok' })
  assert.equal(envelope.kind, 'test-doc')
  assert.equal(envelope.note, 'ok')
  assert.equal(envelope.integrity, stateChecksum(envelope.kind, envelope.schemaVersion, envelope.payload),
    'integrity is computed from the final document')
  for (const key of ['format', 'kind', 'schemaVersion', 'createdAt', 'payload', 'integrity']) {
    assert.throws(() => makeStateEnvelope('test-doc', { n: 1 }, { [key]: 'forged' }), error => (
      error instanceof StateStoreError && error.code === 'STATE_WRITE_FAILED' && error.reason === 'reserved-meta-key'
    ), `${key} is header-owned`)
  }
  assert.throws(() => makeStateEnvelope('test-doc', { n: 1 }, 'meta'), error => (
    error instanceof StateStoreError && error.reason === 'invalid-meta'
  ))

  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-envelope-meta-'))
  const file = path.join(root, 'doc.json')
  writeStateDocument(file, { n: 1 }, { kind: 'test-doc', meta: { note: 'ok' } })
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(stored.note, 'ok', 'extra metadata is still published')
  assert.deepEqual(readStateDocument(file, { kind: 'test-doc' }).payload, { n: 1 },
    'the published document passes its own integrity check')
  assert.deepEqual(readdirSync(root).filter(name => name.includes('.corrupt-')), [],
    'a document with metadata is never isolated as corrupt')
})

test('a caller invariant checked under the write lock refuses a replacement without writing', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-envelope-guard-'))
  const file = path.join(root, 'doc.json')
  writeStateDocument(file, { version: 2, value: 'newer' }, { kind: 'test-doc' })
  const before = readFileSync(file, 'utf8')
  // A payload-owned invariant (like the focus projection version) is only
  // atomic when it is re-checked against the bytes this publication is about to
  // replace, which is exactly what the lock-protected hook provides.
  assert.throws(() => writeStateDocument(file, { version: 1, value: 'older' }, {
    kind: 'test-doc',
    assertReplaceable({ existing }) {
      assert.equal(existing?.payload?.version, 2, 'the hook sees the document it would replace')
      throw new Error('refusing to downgrade the payload version')
    },
  }), /refusing to downgrade the payload version/)
  assert.equal(readFileSync(file, 'utf8'), before, 'the refused write published nothing')
  assert.deepEqual(readdirSync(root).filter(name => name.includes('.lock')), [],
    'the refused write released its lock')
})

// ---------------------------------------------------------------------------
// Bounded lock waits and self-healing unreadable lock records
// ---------------------------------------------------------------------------

function lockArtifacts(root) {
  return readdirSync(root).filter(name => name.includes('.lock.') || name.endsWith('.lock')
    || name.includes('.tmp-') || name.endsWith('.tmp'))
}

function writeLiveContender(file, ticket = 0) {
  mkdirSync(path.dirname(file), { recursive: true })
  const token = randomUUID()
  const contender = `${file}.lock.${token}`
  writeFileSync(contender, `${JSON.stringify({ pid: process.pid, token, ticket, createdAt: new Date().toISOString() })}\n`, 'utf8')
  return { path: contender, token }
}

/**
 * A PID whose owner this host has observed exiting, so the liveness probe has a
 * provably dead answer (`ESRCH`) instead of a platform-dependent guess.
 */
async function exitedPid() {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  const pid = child.pid
  await new Promise(resolve => child.once('exit', resolve))
  return pid
}

test('a contended lock wait is bounded in the low seconds instead of freezing for 15s', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-lock-bounded-'))
  const file = path.join(root, 'doc.json')
  const live = writeLiveContender(file, 0)
  const started = Date.now()
  assert.throws(() => writeStateDocument(file, { n: 1 }, { kind: 'test-doc', lockTimeoutMs: 120 }), error => (
    error instanceof StateStoreError && error.code === 'STATE_BUSY' && error.reason === 'lock-timeout'
    // The timeout names the exact record that is blocking: an operator who only
    // learns "some document is locked" cannot clear it.
    && error.message.includes(live.path)
  ))
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 100, `the wait honored the deadline (${elapsed}ms)`)
  assert.ok(elapsed < 2_000, `the wait stayed bounded (${elapsed}ms)`)
  assert.equal(existsSync(live.path), true, 'a live lower-ticket contender is never stolen')
})

test('reading a missing document is bounded by the same lock deadline', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-lock-missing-read-'))
  const file = path.join(root, 'doc.json')
  const live = writeLiveContender(file, 0)
  const started = Date.now()
  assert.throws(() => readStateDocument(file, { kind: 'test-doc', lockTimeoutMs: 100 }), error => (
    error instanceof StateStoreError && error.code === 'STATE_BUSY'
  ))
  const elapsed = Date.now() - started
  assert.ok(elapsed < 2_000, `a missing read never froze for 15s (${elapsed}ms)`)
  assert.equal(existsSync(live.path), true)
})

test('a lock record from another host is never reclaimed by this one', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-lock-foreign-host-'))
  const file = path.join(root, 'doc.json')
  const token = randomUUID()
  const foreign = `${file}.lock.${token}`
  writeFileSync(foreign, `${JSON.stringify({
    pid: process.pid,
    hostname: 'another-machine',
    token,
    ticket: 999,
    createdAt: new Date().toISOString(),
  })}\n`, 'utf8')
  assert.throws(() => writeStateDocument(file, { n: 1 }, { kind: 'test-doc', lockTimeoutMs: 120 }), error => (
    error instanceof StateStoreError && error.code === 'STATE_BUSY'
    && error.message.includes('another host')
  ))
  assert.equal(existsSync(foreign), true, 'a foreign record is evidence from an unknowable peer, not garbage')
})

test('a same-host lock record whose owner is still alive is never isolated by age', () => {
  // Replacement for the earlier "a lock record older than any legitimate hold is
  // isolated so the document heals" case. That case wrote a record with
  // `pid: process.pid` and `hostname: os.hostname()` — the strongest possible
  // "the owner is alive" answer — and expected the record to be quarantined by
  // age anyway. That was the opposite of the documented contract (`processIsAlive`
  // and `DEFAULT_LOCK_STALE_MS`): on this machine a PID probe is real evidence,
  // so only an explicit `ESRCH` may reclaim a record; `true` and `null` may not,
  // because stealing a possibly live writer's record is exactly the double-write
  // the whole ticket/CAS gate exists to prevent. Age is the recovery channel only
  // for a record this host cannot inspect at all (another host) — covered below.
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-lock-live-stale-'))
  const file = path.join(root, 'doc.json')
  const token = randomUUID()
  const stale = `${file}.lock.${token}`
  writeFileSync(stale, `${JSON.stringify({
    pid: process.pid,
    hostname: os.hostname(),
    token,
    ticket: 0,
    createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
  })}\n`, 'utf8')
  const quarantined = []
  const started = Date.now()
  assert.throws(() => writeStateDocument(file, { n: 1 }, {
    kind: 'test-doc',
    lockTimeoutMs: 300,
    lockStaleMs: 1_000,
    lockHooks: { afterStaleContenderQuarantined: event => quarantined.push(event) },
  }), error => (
    error instanceof StateStoreError && error.code === 'STATE_BUSY'
      && error.reason === 'lock-timeout'
      // The blocking record is named, so an operator can clear a wedged gate.
      && error.message.includes(stale)
  ))
  assert.ok(Date.now() - started < 2_000, 'the wait stayed bounded')
  assert.deepEqual(quarantined, [], 'a live same-host owner is never aged out')
  assert.equal(existsSync(stale), true, 'the live record is kept, not moved aside')
})

test('a same-host lock record whose owner provably died is reclaimed immediately', async () => {
  const pid = await exitedPid()
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-lock-dead-owner-'))
  const file = path.join(root, 'doc.json')
  const token = randomUUID()
  const dead = `${file}.lock.${token}`
  writeFileSync(dead, `${JSON.stringify({
    pid,
    hostname: os.hostname(),
    token,
    ticket: 0,
    createdAt: new Date().toISOString(),
  })}\n`, 'utf8')
  const removed = []
  writeStateDocument(file, { n: 1 }, {
    kind: 'test-doc',
    lockTimeoutMs: 2_000,
    lockHooks: { beforeDeadContenderRemoved: event => removed.push(event) },
  })
  assert.equal(removed.length, 1, 'an explicitly dead owner is reclaimed without waiting for age')
  assert.equal(removed[0].path, dead)
  assert.equal(existsSync(dead), false)
  assert.deepEqual(readStateDocument(file, { kind: 'test-doc' }).payload, { n: 1 })
})

test('a foreign host record older than any legitimate hold is isolated by age so the document heals', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-lock-foreign-stale-'))
  const file = path.join(root, 'doc.json')
  const token = randomUUID()
  const foreign = `${file}.lock.${token}`
  writeFileSync(foreign, `${JSON.stringify({
    pid: process.pid,
    hostname: 'another-machine',
    token,
    ticket: 0,
    createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
  })}\n`, 'utf8')
  const quarantined = []
  writeStateDocument(file, { n: 1 }, {
    kind: 'test-doc',
    lockTimeoutMs: 5_000,
    lockStaleMs: 1_000,
    lockHooks: { afterStaleContenderQuarantined: event => quarantined.push(event) },
  })
  assert.equal(quarantined.length, 1, 'the foreign record was isolated exactly once')
  assert.equal(quarantined[0].path, foreign)
  assert.equal(existsSync(foreign), false)
  assert.deepEqual(readStateDocument(file, { kind: 'test-doc' }).payload, { n: 1 })
  assert.equal(readdirSync(root).filter(name => name.includes('.stale-')).length, 1,
    'the isolated record is kept as evidence')
})

test('quarantine evidence is retained per document and kind, newest five only', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-lock-evidence-keep-'))
  const file = path.join(root, 'doc.json')
  const old = (name, minutesAgo) => {
    const target = path.join(root, name)
    writeFileSync(target, 'older evidence', 'utf8')
    const when = new Date(Date.now() - minutesAgo * 60_000)
    utimesSync(target, when, when)
  }
  for (let index = 0; index < 7; index += 1) {
    old(`doc.json.lock.evidence${index}.stale-${1_000 + index}-deadbeef.bak`, 60 - index)
  }
  // A different document and a different evidence kind must never be pruned by
  // this document's retention policy.
  old('other.json.lock.other.stale-1-deadbeef.bak', 90)
  old('doc.json.lock.evidence.invalid-1-deadbeef.bak', 90)
  const token = randomUUID()
  writeFileSync(`${file}.lock.${token}`, `${JSON.stringify({
    pid: process.pid,
    hostname: 'another-machine',
    token,
    ticket: 0,
    createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
  })}\n`, 'utf8')
  writeStateDocument(file, { n: 1 }, { kind: 'test-doc', lockTimeoutMs: 5_000, lockStaleMs: 1_000 })
  const stale = readdirSync(root).filter(name => name.startsWith('doc.json.') && name.includes('.stale-'))
  assert.equal(stale.length, 5, 'only the newest five stale evidence files for this document remain')
  assert.equal(stale.some(name => /evidence0\.stale/.test(name)), false, 'the oldest evidence is dropped first')
  assert.equal(readdirSync(root).includes('other.json.lock.other.stale-1-deadbeef.bak'), true,
    'another document keeps its evidence')
  assert.equal(readdirSync(root).includes('doc.json.lock.evidence.invalid-1-deadbeef.bak'), true,
    'another evidence kind keeps its evidence')
})

test('an unparsable lock record is isolated by CAS rename so the document heals', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-lock-invalid-heal-'))
  const file = path.join(root, 'doc.json')
  const token = randomUUID()
  const unreadable = `${file}.lock.${token}`
  writeFileSync(unreadable, 'not a json lock record', 'utf8')
  const quarantined = []
  const written = writeStateDocument(file, { n: 1 }, {
    kind: 'test-doc',
    lockTimeoutMs: 1_500,
    invalidLockGraceMs: 30,
    invalidLockMinRounds: 2,
    lockHooks: {
      beforeInvalidContenderQuarantined(event) { quarantined.push(event) },
    },
  })
  assert.equal(written.document.payload.n, 1, 'the write heals instead of waiting forever')
  assert.equal(existsSync(unreadable), false, 'the exact unreadable record path is gone')
  assert.equal(quarantined.length, 1)
  assert.equal(quarantined[0].path, unreadable)
  assert.match(quarantined[0].target, /\.invalid-\d+-[0-9a-f]{8}\.bak$/)
  assert.equal(readFileSync(quarantined[0].target, 'utf8'), 'not a json lock record',
    'the unreadable bytes are preserved as evidence')
  const leftovers = lockArtifacts(root).filter(name => !name.endsWith('.bak'))
  assert.deepEqual(leftovers, [], 'no live lock or temporary file is left behind')
  assert.deepEqual(readStateDocument(file, { kind: 'test-doc' }).payload, { n: 1 })
})

test('an unreadable lock record that cannot be isolated fails with its exact path and an action', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-lock-invalid-stuck-'))
  const file = path.join(root, 'doc.json')
  const token = randomUUID()
  const unreadable = `${file}.lock.${token}`
  writeFileSync(unreadable, '{', 'utf8')
  const io = {
    renameSync(source, destination) {
      if (String(destination).includes('.invalid-')) {
        const error = new Error('simulated sharing violation')
        error.code = 'EPERM'
        throw error
      }
      return nodeFs.renameSync(source, destination)
    },
  }
  const started = Date.now()
  assert.throws(() => writeStateDocument(file, { n: 1 }, {
    kind: 'test-doc',
    io,
    lockTimeoutMs: 250,
    invalidLockGraceMs: 20,
    invalidLockMinRounds: 2,
  }), error => (
    error instanceof StateStoreError
      && error.code === 'STATE_BUSY'
      && error.reason === 'lock-record-unreadable'
      && error.message.includes(unreadable)
      && /delete or move that file aside/.test(error.message)
  ))
  assert.ok(Date.now() - started < 2_000, 'the failure is bounded')
  assert.equal(existsSync(unreadable), true, 'the unreadable record is never deleted behind the operator')
})

// ---------------------------------------------------------------------------
// Transient read errors and injectable existence probes
// ---------------------------------------------------------------------------

test('transient sharing errors on read are retried; persistent ones become typed read failures', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-read-retry-'))
  const file = path.join(root, 'doc.json')
  writeStateDocument(file, { n: 7 }, { kind: 'test-doc' })

  let calls = 0
  const flaky = {
    readFileSync(target, ...rest) {
      if (path.resolve(String(target)) === path.resolve(file) && calls < 2) {
        calls += 1
        const error = new Error('simulated antivirus hold')
        error.code = 'EBUSY'
        throw error
      }
      return nodeFs.readFileSync(target, ...rest)
    },
  }
  assert.deepEqual(readStateDocument(file, { kind: 'test-doc', io: flaky }).payload, { n: 7 })
  assert.equal(calls, 2, 'the transient error was retried, not reported')

  const denied = {
    readFileSync(target, ...rest) {
      if (path.resolve(String(target)) === path.resolve(file)) {
        const error = new Error('simulated permanent denial')
        error.code = 'EACCES'
        throw error
      }
      return nodeFs.readFileSync(target, ...rest)
    },
  }
  assert.throws(() => readStateDocument(file, { kind: 'test-doc', io: denied }), error => (
    error instanceof StateStoreError
      && error.code === 'STATE_READ_FAILED'
      && error.reason === 'read-failed'
      && error.cause?.code === 'EACCES'
  ))
})

test('stateFileExists answers through the injectable io', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-exists-io-'))
  const file = path.join(root, 'doc.json')
  writeStateDocument(file, { n: 1 }, { kind: 'test-doc' })
  assert.equal(stateFileExists(file), true)
  assert.equal(stateFileExists(file, { io: { existsSync() { return false } } }), false)
  assert.equal(stateFileExists(path.join(root, 'absent.json')), false)
})
