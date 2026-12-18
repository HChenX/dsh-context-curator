import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../src/runtime/config.js'
import {
  beginTransaction,
  deleteSessionTransactions,
  listPendingTransactions,
  listTransactions,
  pruneTerminalTransactions,
  readTransaction,
  transactionDirectory,
  transactionFile,
  updateTransaction,
} from '../src/compaction/transaction-store.js'
import {
  STATE_FORMAT,
  stateChecksum,
} from '../src/runtime/state-store.js'

function rootConfig(prefix) {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix))
  return resolveConfig({ stateDir: root, memory: { enabled: false } })
}

function terminalIndexDirectory(config, sessionId) {
  return path.join(transactionDirectory(config, sessionId), 'terminal-index')
}

function terminalIndexNames(config, sessionId) {
  try {
    return readdirSync(terminalIndexDirectory(config, sessionId))
      .filter(name => name.endsWith('.json'))
  } catch {
    return []
  }
}

test('a previously committed terminal record that is later corrupted is quarantined with auditable evidence and does not block new transactions', () => {
  const config = rootConfig('curator-terminal-corrupt-')
  const sessionId = 'corrupt-terminal-session'
  const txnId = 'txn-successful-old-terminal'
  beginTransaction(config, {
    txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {},
  })
  updateTransaction(config, sessionId, txnId, { state: 'committed' })
  const file = transactionFile(config, sessionId, txnId)
  const corruptBytes = '{"not-valid-envelope":true,"payload":{"state":"committed"}}\n'
  writeFileSync(file, corruptBytes, 'utf8')

  const records = listTransactions(config, sessionId)
  assert.equal(records.length, 0)
  assert.equal(records.warnings.length, 1)
  const warning = records.warnings[0]
  assert.equal(warning.code, 'CURATION_TERMINAL_QUARANTINED')
  assert.equal(warning.state, 'committed')
  assert.match(warning.message, /integrity-checked terminal index/)
  assert.equal(warning.indexCleanupFailed, undefined)
  assert.doesNotMatch(warning.message, /cleanup failed/)
  assert.equal(existsSync(file), false, 'the corrupt active-namespace record is moved out')
  assert.equal(existsSync(warning.quarantinedTo), true)
  assert.equal(readFileSync(warning.quarantinedTo, 'utf8'), corruptBytes,
    'quarantine preserves the exact corrupt evidence bytes')
  assert.equal(path.dirname(warning.quarantinedTo), path.join(transactionDirectory(config, sessionId), 'quarantine'))
  assert.deepEqual(terminalIndexNames(config, sessionId), [],
    'quarantine removes the terminal index that proved the record terminal')
  const pendingAfterQuarantine = listPendingTransactions(config, sessionId)
  assert.equal(pendingAfterQuarantine.length, 0)
  assert.deepEqual(pendingAfterQuarantine.warnings, [],
    'already-isolated evidence is no longer in the active transaction namespace')

  // A fresh transaction is allowed after the terminal evidence is isolated.
  const nextId = 'txn-after-quarantine'
  beginTransaction(config, {
    txnId: nextId, sessionId, kind: 'automatic', turn: 2, preconditions: {},
  })
  updateTransaction(config, sessionId, nextId, { state: 'summary_started' })
  assert.equal(readTransaction(config, sessionId, nextId).state, 'summary_started')
  assert.equal(listPendingTransactions(config, sessionId).length, 1)

  // Retention also sees the evidence and preserves the quarantine.
  const removed = pruneTerminalTransactions(config, sessionId)
  assert.equal(removed.warnings.some(item => item.message.includes('txn-successful-old-terminal')), false,
    'already-quarantined evidence is not re-scanned as an active transaction')
  assert.equal(existsSync(warning.quarantinedTo), true)
})

test('an integrity-verified newer-schema terminal record stays in place, is audited and does not block new transactions', () => {
  const config = rootConfig('curator-terminal-newer-')
  const sessionId = 'newer-terminal-session'
  const directory = transactionDirectory(config, sessionId)
  mkdirSync(directory, { recursive: true })
  const txnId = 'txn-newer-terminal'
  const payload = {
    version: 2,
    txnId,
    sessionId,
    state: 'committed',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const schemaVersion = 999
  const file = transactionFile(config, sessionId, txnId)
  const text = `${JSON.stringify({
    format: STATE_FORMAT,
    kind: 'compaction-transaction',
    schemaVersion,
    payload,
    integrity: stateChecksum('compaction-transaction', schemaVersion, payload),
  })}\n`
  writeFileSync(file, text, 'utf8')

  const records = listTransactions(config, sessionId)
  assert.equal(records.length, 0)
  const warning = records.warnings.find(item => item.code === 'CURATION_TERMINAL_NEWER_SCHEMA')
  assert.ok(warning)
  assert.equal(warning.schemaVersion, schemaVersion)
  assert.equal(warning.state, 'committed')
  assert.match(warning.message, /leaving it in place/)
  assert.equal(readFileSync(file, 'utf8'), text, 'newer-schema evidence is preserved in the directory')
  assert.deepEqual(readdirSync(directory).filter(name => name.endsWith('.json')), [`${txnId}.json`])
  assert.equal(existsSync(path.join(directory, 'quarantine')), false)

  beginTransaction(config, {
    txnId: 'txn-after-newer', sessionId, kind: 'automatic', turn: 1, preconditions: {},
  })
  assert.equal(listPendingTransactions(config, sessionId).length, 1)

  const pruned = pruneTerminalTransactions(config, sessionId)
  assert.ok(pruned.warnings.some(item => item.code === 'CURATION_TERMINAL_NEWER_SCHEMA'))
  assert.equal(existsSync(file), true, 'retention does not delete newer-schema evidence')
})

test('a corrupted pending record still fails closed and blocks recovery instead of being quarantined', () => {
  const config = rootConfig('curator-terminal-pending-')
  const sessionId = 'pending-corrupt-session'
  const txnId = 'txn-pending-corrupt'
  beginTransaction(config, {
    txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {},
  })
  updateTransaction(config, sessionId, txnId, { state: 'summary_ready' })
  const file = transactionFile(config, sessionId, txnId)
  const bytes = readFileSync(file, 'utf8')
  const damaged = bytes.replace(/"integrity":"[a-f0-9]+"/, `"integrity":"${'0'.repeat(64)}"`)
  assert.notEqual(damaged, bytes)
  writeFileSync(file, damaged, 'utf8')

  assert.throws(() => listTransactions(config, sessionId),
    error => error?.code === 'CURATION_RECOVERY_REQUIRED')
  assert.throws(() => listPendingTransactions(config, sessionId),
    error => error?.code === 'CURATION_RECOVERY_REQUIRED')
  const pruned = pruneTerminalTransactions(config, sessionId)
  assert.ok(pruned.warnings.some(item => item.code === 'CURATION_TERMINAL_UNREADABLE'))
  assert.equal(existsSync(file), true, 'unproven pending corruption remains fail-closed in place')
  assert.equal(readFileSync(file, 'utf8'), damaged)
  assert.equal(existsSync(path.join(transactionDirectory(config, sessionId), 'quarantine')), false)
})

test('terminal pruning and session deletion remove every matching terminal index', () => {
  const config = rootConfig('curator-terminal-index-lifecycle-')
  const sessionId = 'terminal-index-prune-session'
  const txnId = 'txn-terminal-index-prune'
  beginTransaction(config, {
    txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {},
  })
  updateTransaction(config, sessionId, txnId, { state: 'committed' })
  assert.equal(terminalIndexNames(config, sessionId).length, 1)
  const removed = pruneTerminalTransactions(config, sessionId, {
    keep: 0,
    maxAgeMs: 0,
    now: Date.now() + 1_000,
  })
  assert.ok(removed.includes(txnId))
  assert.equal(existsSync(transactionFile(config, sessionId, txnId)), false)
  assert.equal(terminalIndexNames(config, sessionId).length, 0)

  const deletedSession = 'terminal-index-delete-session'
  beginTransaction(config, {
    txnId: 'txn-terminal-index-delete',
    sessionId: deletedSession,
    kind: 'automatic',
    turn: 1,
    preconditions: {},
  })
  updateTransaction(config, deletedSession, 'txn-terminal-index-delete', { state: 'failed' })
  assert.equal(terminalIndexNames(config, deletedSession).length, 1)
  const deleted = deleteSessionTransactions(config, deletedSession)
  assert.equal(deleted.deleted, true)
  assert.equal(existsSync(transactionDirectory(config, deletedSession)), false)
  assert.equal(existsSync(terminalIndexDirectory(config, deletedSession)), false)
})

test('a terminal index write failure does not fail the commit and a later scan backfills it', () => {
  const config = rootConfig('curator-terminal-index-failure-')
  const sessionId = 'terminal-index-failure-session'
  const txnId = 'txn-terminal-index-failure'
  beginTransaction(config, {
    txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {},
  })
  updateTransaction(config, sessionId, txnId, { state: 'summary_ready' })
  const indexDirectory = terminalIndexDirectory(config, sessionId)
  writeFileSync(indexDirectory, 'block terminal-index directory creation', 'utf8')
  const committed = updateTransaction(config, sessionId, txnId, { state: 'committed' })
  assert.equal(committed.state, 'committed')
  assert.equal(typeof committed.terminalIndexWarning, 'string')
  assert.equal(readTransaction(config, sessionId, txnId).state, 'committed')
  const scanned = listTransactions(config, sessionId)
  assert.equal(scanned.length, 1)
  assert.equal(scanned[0].state, 'committed')
  assert.ok(scanned.warnings.some(item => item.code === 'CURATION_TERMINAL_INDEX_UNAVAILABLE'))
  rmSync(indexDirectory, { force: true })
  const healed = listTransactions(config, sessionId)
  assert.equal(healed.length, 1)
  assert.equal(healed.warnings.some(item => item.code === 'CURATION_TERMINAL_INDEX_UNAVAILABLE'), false)
  assert.equal(terminalIndexNames(config, sessionId).length, 1)
})

test('a valid legacy terminal record without an index is backfilled on scan', () => {
  const config = rootConfig('curator-terminal-index-backfill-')
  const sessionId = 'terminal-index-backfill-session'
  const txnId = 'txn-terminal-index-backfill'
  beginTransaction(config, {
    txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {},
  })
  updateTransaction(config, sessionId, txnId, { state: 'committed' })
  const indexDirectory = terminalIndexDirectory(config, sessionId)
  const [name] = terminalIndexNames(config, sessionId)
  rmSync(path.join(indexDirectory, name), { force: true })
  assert.equal(terminalIndexNames(config, sessionId).length, 0)
  const records = listTransactions(config, sessionId)
  assert.equal(records.length, 1)
  assert.equal(records[0].state, 'committed')
  assert.equal(terminalIndexNames(config, sessionId).length, 1)
  const envelope = JSON.parse(readFileSync(
    path.join(indexDirectory, terminalIndexNames(config, sessionId)[0]),
    'utf8',
  ))
  assert.equal(envelope.payload.txnId, txnId)
  assert.equal(envelope.payload.state, 'committed')
  assert.equal(typeof envelope.payload.revision, 'number')
  assert.equal(typeof envelope.payload.updatedAt, 'string')
  assert.equal(typeof envelope.payload.recordIntegrity, 'string')
})

test('reopening a failed transaction invalidates its old index so corrupted pending bytes remain fail-closed', () => {
  const config = rootConfig('curator-terminal-index-reopen-')
  const sessionId = 'terminal-index-reopen-session'
  const txnId = 'txn-terminal-index-reopen'
  beginTransaction(config, {
    txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {},
  })
  updateTransaction(config, sessionId, txnId, { state: 'failed' })
  assert.equal(terminalIndexNames(config, sessionId).length, 1)
  const reopened = updateTransaction(config, sessionId, txnId, { state: 'summary_ready' })
  assert.equal(reopened.state, 'summary_ready')
  assert.equal(terminalIndexNames(config, sessionId).length, 0,
    'the old terminal index is removed before the pending revision is written')
  const file = transactionFile(config, sessionId, txnId)
  const bytes = readFileSync(file, 'utf8')
  const damaged = bytes.replace(/"integrity":"[a-f0-9]+"/, `"integrity":"${'0'.repeat(64)}"`)
  assert.notEqual(damaged, bytes)
  writeFileSync(file, damaged, 'utf8')
  assert.throws(() => listTransactions(config, sessionId),
    error => error?.code === 'CURATION_RECOVERY_REQUIRED')
  assert.equal(existsSync(path.join(transactionDirectory(config, sessionId), 'quarantine')), false)
})

test('a stale old index left by a manual rewrite cannot prove new pending content terminal', () => {
  const config = rootConfig('curator-terminal-index-stale-')
  const sessionId = 'terminal-index-stale-session'
  const txnId = 'txn-terminal-index-stale'
  beginTransaction(config, {
    txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {},
  })
  updateTransaction(config, sessionId, txnId, { state: 'failed' })
  const file = transactionFile(config, sessionId, txnId)
  const envelope = JSON.parse(readFileSync(file, 'utf8'))
  envelope.payload = {
    ...envelope.payload,
    state: 'summary_ready',
    revision: envelope.payload.revision + 1,
    updatedAt: new Date().toISOString(),
  }
  envelope.integrity = stateChecksum(
    'compaction-transaction',
    envelope.schemaVersion,
    envelope.payload,
  )
  writeFileSync(file, `${JSON.stringify(envelope)}\n`, 'utf8')
  assert.equal(terminalIndexNames(config, sessionId).length, 1,
    'the manual rewrite deliberately leaves the old index in place')
  envelope.integrity = '0'.repeat(64)
  writeFileSync(file, `${JSON.stringify(envelope)}\n`, 'utf8')
  assert.throws(() => listTransactions(config, sessionId),
    error => error?.code === 'CURATION_RECOVERY_REQUIRED')
  assert.equal(existsSync(path.join(transactionDirectory(config, sessionId), 'quarantine')), false)
})
