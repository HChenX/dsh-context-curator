import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { resolveConfig } from '../src/runtime/config.js'
import { collectPtcFacts, renderPtcEvidence } from '../src/compaction/ptc.js'
import {
  compactRangeDurable,
  committedForCommand,
  frameCheckpoint,
  inspectLogTransaction,
  recoverCompactionState,
  recoverSavedTransaction,
} from '../src/compaction/coordinator.js'
import {
  beginTransaction,
  isValidTransactionId,
  listTransactions,
  readTransaction,
  transactionDirectory,
  transactionFile,
  updateTransaction,
} from '../src/compaction/transaction-store.js'
import { writeStateDocument } from '../src/runtime/state-store.js'
import { RealisticFakeSession, assistantEvent, toolResultEvent } from './realistic-session.js'

const summaryResult = {
  summary: [{ type: 'text', text: 'audit regression summary' }],
  rawOutput: [{ type: 'text', text: 'audit regression summary' }],
  llmStreamCall: true,
  provider: 'p',
  model: 'm',
  maxTokens: 100,
  meta: { promptVersion: 'curator-summary-v2', usedHierarchy: false },
}

function tempConfig(prefix) {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix))
  return { root, config: resolveConfig({ stateDir: root, memory: { enabled: false } }) }
}

function tokenMeter() {
  return {
    measure(current) {
      const nodes = current.surface.nodes.map(seq => ({ seq, tokens: 50, heuristicTokens: 50 }))
      return { totalTokens: nodes.reduce((sum, node) => sum + node.tokens, 0), nodes }
    },
    estimateMessage() { return 5 },
  }
}

function appendSystem(session) {
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: { role: 'system', content: [{ type: 'text', text: 'system' }] },
  }, { surfaceOp: 'append' })
}

function appendUser(session, text) {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

/** Automatic-turn session with plain user messages. */
function messageSession(id, count = 5) {
  const session = new RealisticFakeSession(id)
  session.append('turn/start', { turn: 1 })
  appendSystem(session)
  for (let index = 0; index < count; index += 1) {
    appendUser(session, `message ${index} ${'detail '.repeat(30)}`)
  }
  return session
}

/** Manual compaction runs outside a turn. */
function manualSession(id) {
  const session = new RealisticFakeSession(id)
  appendSystem(session)
  for (let index = 0; index < 4; index += 1) {
    appendUser(session, `manual ${index} ${'detail '.repeat(30)}`)
  }
  return session
}

async function commitManual(id, sourceCommandId) {
  const { config } = tempConfig('curator-audit-manual-')
  const session = manualSession(id)
  const result = await compactRangeDurable({
    ctx: { tokenMeter: tokenMeter() },
    session,
    agent: { session },
    start: session.surface.nodes[1],
    end: session.surface.nodes[3],
    summarize: async () => summaryResult,
    signal: new AbortController().signal,
    owner: null,
    sourceCommandId,
    flush: async () => true,
    flushStart: async () => {},
    transactionConfig: config,
  })
  return { config, session, result }
}

async function commitAutomatic(id) {
  const { config } = tempConfig('curator-audit-commit-')
  const session = messageSession(id)
  const ctx = { tokenMeter: tokenMeter() }
  const result = await compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start: session.surface.nodes[1],
    end: session.surface.nodes[3],
    summarize: async () => summaryResult,
    signal: new AbortController().signal,
    flush: async () => true,
    flushStart: async () => {},
    transactionConfig: config,
  })
  return { config, session, ctx, result }
}

const isStart = event => event.type === 'compaction/start'
const isSummary = event => event.type === 'compaction/summary'
const isEnd = event => event.type === 'compaction/end'
const isReplacement = event => (
  event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint'
)

function renumber(session) {
  session.events.forEach((event, index) => { event.seq = index })
}

function findMarker(session, predicate) {
  const index = session.events.findIndex(predicate)
  assert.notEqual(index, -1, 'expected compaction marker is missing')
  return index
}

function swapMarkers(session, left, right) {
  const leftIndex = findMarker(session, left)
  const rightIndex = findMarker(session, right)
  const [event] = session.events.splice(leftIndex, 1)
  session.events.splice(rightIndex, 0, event)
  renumber(session)
}

// ---------------------------------------------------------------------------
// A06: PTC errors and unsettled dispatches are facts independent of arg shape
// ---------------------------------------------------------------------------

test('A06: PTC errors and unsettled calls survive null or non-object arguments', () => {
  const events = [
    { seq: 0, type: 'tool/ptc-dispatch-start', data: { subCallId: 'c:ptc:1', parentCallId: 'c', rootCallId: 'c', name: 'read', arguments: null } },
    { seq: 1, type: 'tool/ptc-dispatch', data: { subCallId: 'c:ptc:1', parentCallId: 'c', rootCallId: 'c', name: 'read', isError: true, content: [{ type: 'text', text: 'ENOENT: no such file or directory' }] } },
    { seq: 2, type: 'tool/ptc-dispatch-start', data: { subCallId: 'c:ptc:2', parentCallId: 'c', rootCallId: 'c', name: 'bash', arguments: [] } },
    { seq: 3, type: 'tool/ptc-dispatch', data: { subCallId: 'c:ptc:2', parentCallId: 'c', rootCallId: 'c', name: 'bash', isError: false, content: [{ type: 'text', text: 'ok' }] } },
    { seq: 4, type: 'tool/ptc-dispatch-start', data: { subCallId: 'c:ptc:3', parentCallId: 'c', rootCallId: 'c', name: 'write', arguments: null } },
    { seq: 5, type: 'tool/ptc-dispatch-start', data: { subCallId: 'c:ptc:4', parentCallId: 'c', rootCallId: 'c', name: 'edit', arguments: 'not-an-object' } },
    { seq: 6, type: 'tool/ptc-dispatch', data: { subCallId: 'c:ptc:4', parentCallId: 'c', rootCallId: 'c', name: 'edit', isError: false, content: [{ type: 'text', text: 'applied' }] } },
  ]
  const session = { seq: events.length, eventAt: seq => events[Number(seq)] }
  const facts = collectPtcFacts(session)
  assert.equal(facts.calls.length, 4)
  assert.deepEqual(facts.errors.map(error => [error.name, error.seq]), [['read', 0], ['write', 4]])
  assert.match(facts.errors[0].text, /ENOENT/)
  assert.equal(facts.errors[1].text, '(dispatch did not settle)')
  assert.equal(facts.files.length + facts.fileLedger.length + facts.commands.length, 0)
  const rendered = renderPtcEvidence(facts)
  assert.match(rendered, /ENOENT/)
  assert.match(rendered, /dispatch did not settle/)
})

// ---------------------------------------------------------------------------
// C01: PTC evidence comes from selected calls, not from a min..max seq scan
// ---------------------------------------------------------------------------

function buildPtcSelectionSession() {
  const session = new RealisticFakeSession('audit-ptc-selection')
  session.append('turn/start', { turn: 1 }) // 0
  appendSystem(session) // 1
  appendUser(session, 'old one') // 2
  session.append('assistant/message', assistantEvent(1, [
    { type: 'text', text: 'old call' },
    { type: 'tool-call', id: 'call-old', name: 'run_code', arguments: '{}' },
  ]), { surfaceOp: 'append' }) // 3
  session.append('tool/result', toolResultEvent(1, 'call-old', 'old tool output'), { surfaceOp: 'append' }) // 4
  appendUser(session, 'old two') // 5
  appendUser(session, 'selected intro one') // 6
  appendUser(session, 'selected intro two') // 7
  session.append('assistant/message', assistantEvent(2, [
    { type: 'text', text: 'selected run_code' },
    { type: 'tool-call', id: 'call-selected', name: 'run_code', arguments: '{}' },
  ]), { surfaceOp: 'append' }) // 8
  session.append('tool/call', { callId: 'call-selected', name: 'run_code', arguments: '{}' }) // 9
  session.append('tool/ptc-dispatch-start', {
    rootCallId: 'call-selected', parentCallId: 'call-selected', subCallId: 'call-selected:ptc:1',
    name: 'bash', arguments: { command: 'echo SELECTED_OK' },
  }) // 10
  session.append('tool/ptc-dispatch', {
    rootCallId: 'call-selected', parentCallId: 'call-selected', subCallId: 'call-selected:ptc:1',
    name: 'bash', arguments: { command: 'echo SELECTED_OK' }, isError: false,
    content: [{ type: 'text', text: 'SELECTED_OK' }],
  }) // 11
  session.append('tool/ptc-dispatch-start', {
    rootCallId: 'call-selected', parentCallId: 'call-selected', subCallId: 'call-selected:ptc:2',
    name: 'read', arguments: { file_path: 'src/selected.js' },
  }) // 12
  session.append('tool/ptc-dispatch', {
    rootCallId: 'call-selected', parentCallId: 'call-selected', subCallId: 'call-selected:ptc:2',
    name: 'read', arguments: { file_path: 'src/selected.js' }, isError: true,
    content: [{ type: 'text', text: 'SELECTED_READ_FAILED' }],
  }) // 13
  session.append('tool/ptc-dispatch-start', {
    rootCallId: 'call-selected', parentCallId: 'call-selected', subCallId: 'call-selected:ptc:3',
    name: 'edit', arguments: { file_path: 'src/selected-edit.js' },
  }) // 14
  session.append('tool/ptc-dispatch', {
    rootCallId: 'call-selected', parentCallId: 'call-selected', subCallId: 'call-selected:ptc:3',
    name: 'edit', arguments: { file_path: 'src/selected-edit.js' }, isError: false,
    content: [{ type: 'text', text: 'SELECTED_EDIT_OK' }],
  }) // 15
  session.append('tool/result', toolResultEvent(2, 'call-selected', 'selected run_code done'), { surfaceOp: 'append' }) // 16
  session.append('assistant/message', assistantEvent(3, [
    { type: 'text', text: 'retained run_code' },
    { type: 'tool-call', id: 'call-retained', name: 'run_code', arguments: '{}' },
  ]), { surfaceOp: 'append' }) // 17
  session.append('tool/call', { callId: 'call-retained', name: 'run_code', arguments: '{}' }) // 18
  session.append('tool/ptc-dispatch-start', {
    rootCallId: 'call-retained', parentCallId: 'call-retained', subCallId: 'call-retained:ptc:1',
    name: 'bash', arguments: { command: 'echo RETAINED_CMD_LEAK' },
  }) // 19
  session.append('tool/ptc-dispatch', {
    rootCallId: 'call-retained', parentCallId: 'call-retained', subCallId: 'call-retained:ptc:1',
    name: 'bash', arguments: { command: 'echo RETAINED_CMD_LEAK' }, isError: false,
    content: [{ type: 'text', text: 'RETAINED_CMD_OUTPUT' }],
  }) // 20
  session.append('tool/ptc-dispatch-start', {
    rootCallId: 'call-retained', parentCallId: 'call-retained', subCallId: 'call-retained:ptc:2',
    name: 'read', arguments: { file_path: 'retained/secret.txt' },
  }) // 21
  session.append('tool/ptc-dispatch', {
    rootCallId: 'call-retained', parentCallId: 'call-retained', subCallId: 'call-retained:ptc:2',
    name: 'read', arguments: { file_path: 'retained/secret.txt' }, isError: true,
    content: [{ type: 'text', text: 'RETAINED_ERROR_LEAK' }],
  }) // 22
  session.append('tool/result', toolResultEvent(3, 'call-retained', 'retained run_code done'), { surfaceOp: 'append' }) // 23
  appendUser(session, 'retained tail') // 24
  const checkpoint = session.append('user/message', createUserMessage({
    content: frameCheckpoint([{ type: 'text', text: 'historical checkpoint' }]),
    source: compactCheckpointSource('historical-checkpoint', undefined),
  }), {
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 5 },
    sourceEventSeqs: [2, 3, 4, 5],
  }) // 25
  return { session, checkpoint }
}

test('C01: compact input carries PTC evidence for selected calls only when surface seqs are non-monotonic', async () => {
  const { config } = tempConfig('curator-audit-c01-')
  const { session, checkpoint } = buildPtcSelectionSession()
  // The historical checkpoint (seq 25) positionally precedes older retained
  // nodes. The selected slice is [25, 6, 7, 8, 16]: numerically non-contiguous,
  // and the retained call's dispatch events (19..22) fall inside min..max.
  const selected = session.surface.nodes.slice(
    session.surface.nodes.indexOf(checkpoint.seq),
    session.surface.nodes.indexOf(16) + 1,
  )
  assert.deepEqual(selected, [25, 6, 7, 8, 16])
  let captured
  const result = await compactRangeDurable({
    ctx: { tokenMeter: tokenMeter() },
    session,
    agent: { session },
    start: checkpoint.seq,
    end: 16,
    summarize: async input => {
      captured = input
      return summaryResult
    },
    signal: new AbortController().signal,
    flush: async () => true,
    flushStart: async () => {},
    transactionConfig: config,
  })
  assert.deepEqual(result.shadowedSeqs, selected)
  assert.ok(captured.ptcEvidence.length > 0)
  assert.match(captured.ptcEvidence, /echo SELECTED_OK/)
  assert.match(captured.ptcEvidence, /SELECTED_OK/)
  assert.match(captured.ptcEvidence, /SELECTED_READ_FAILED/)
  assert.match(captured.ptcEvidence, /src\/selected-edit\.js/)
  assert.doesNotMatch(captured.ptcEvidence, /RETAINED_CMD_LEAK/)
  assert.doesNotMatch(captured.ptcEvidence, /RETAINED_ERROR_LEAK/)
  assert.doesNotMatch(captured.ptcEvidence, /retained\/secret\.txt/)
})

test('C01: collectPtcFacts filters paired facts by call ids, dispatch seqs or predicate', () => {
  const events = [
    { seq: 0, type: 'tool/ptc-dispatch-start', data: { subCallId: 'call-a:ptc:1', parentCallId: 'call-a', rootCallId: 'call-a', name: 'read', arguments: { file_path: 'src/a.js' } } },
    { seq: 1, type: 'tool/ptc-dispatch', data: { subCallId: 'call-a:ptc:1', parentCallId: 'call-a', rootCallId: 'call-a', name: 'read', arguments: { file_path: 'src/a.js' }, isError: true, content: [{ type: 'text', text: 'A_FAILED' }] } },
    { seq: 2, type: 'tool/ptc-dispatch-start', data: { subCallId: 'call-b:ptc:1', parentCallId: 'call-b', rootCallId: 'call-b', name: 'bash', arguments: { command: 'echo B_ONLY' } } },
    { seq: 3, type: 'tool/ptc-dispatch', data: { subCallId: 'call-b:ptc:1', parentCallId: 'call-b', rootCallId: 'call-b', name: 'bash', arguments: { command: 'echo B_ONLY' }, isError: false, content: [{ type: 'text', text: 'B_ONLY' }] } },
    { seq: 4, type: 'tool/ptc-dispatch-start', data: { subCallId: 'call-c:ptc:1', parentCallId: 'call-c', rootCallId: 'call-c', name: 'write', arguments: { file_path: 'src/c.js' } } },
  ]
  const session = { seq: events.length, eventAt: seq => events[Number(seq)] }
  const all = collectPtcFacts(session)
  assert.deepEqual(all.calls.map(call => call.subCallId), ['call-a:ptc:1', 'call-b:ptc:1', 'call-c:ptc:1'])
  assert.equal(all.calls.length, 3)
  const onlyB = collectPtcFacts(session, { callIds: ['call-b'] })
  assert.deepEqual(onlyB.calls.map(call => call.subCallId), ['call-b:ptc:1'])
  assert.deepEqual(onlyB.commands, ['echo B_ONLY'])
  assert.equal(onlyB.errors.length, 0)
  // A seq filter matches the settle seq and keeps the paired start's arguments.
  const bySettleSeq = collectPtcFacts(session, { seqs: [1] })
  assert.deepEqual(bySettleSeq.calls.map(call => call.subCallId), ['call-a:ptc:1'])
  assert.deepEqual(bySettleSeq.calls[0].args, { file_path: 'src/a.js' })
  assert.equal(bySettleSeq.calls[0].settled, true)
  assert.equal(bySettleSeq.calls[0].isError, true)
  assert.equal(bySettleSeq.calls[0].settleSeq, 1)
  // A predicate sees the fully paired facts (including isError/settled).
  const errors = collectPtcFacts(session, { predicate: call => call.isError === true })
  assert.deepEqual(errors.calls.map(call => call.subCallId), ['call-a:ptc:1'])
  const unsettled = collectPtcFacts(session, { predicate: call => call.settled === false })
  assert.deepEqual(unsettled.calls.map(call => call.subCallId), ['call-c:ptc:1'])
  assert.match(renderPtcEvidence(unsettled), /dispatch did not settle/)
})

// ---------------------------------------------------------------------------
// C02: explicit transition whitelist; terminal evidence is preserved
// ---------------------------------------------------------------------------

test('C02: only explicit state transitions are allowed and rejected updates keep the terminal witness', () => {
  const { config } = tempConfig('curator-audit-c02-')
  const sessionId = 'audit-c02-session'
  const txnId = 'txn-audit-c02'
  beginTransaction(config, { txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {} })
  updateTransaction(config, sessionId, txnId, { state: 'summary_started' })
  updateTransaction(config, sessionId, txnId, { state: 'summary_ready' })
  for (const target of ['intent', 'summary_started', 'uncertain', 'failed', 'mystery-future-state']) {
    assert.throws(
      () => updateTransaction(config, sessionId, txnId, { state: target }),
      error => error.code === 'CURATION_RECOVERY_REQUIRED',
      `summary_ready must not move to ${target} without explicit unpublished rollback`,
    )
    assert.equal(readTransaction(config, sessionId, txnId).state, 'summary_ready')
  }
  updateTransaction(config, sessionId, txnId, { state: 'committing' })
  const committed = updateTransaction(config, sessionId, txnId, { state: 'committed' })
  assert.equal(committed.state, 'committed')
  const indexDir = path.join(transactionDirectory(config, sessionId), 'terminal-index')
  assert.equal(readdirSync(indexDir).length, 1)
  const committedBytes = readFileSync(transactionFile(config, sessionId, txnId), 'utf8')
  for (const target of ['summary_ready', 'committing', 'summary_started', 'intent', 'uncertain', 'failed', 'mystery-future-state', 'toString', '__proto__']) {
    assert.throws(
      () => updateTransaction(config, sessionId, txnId, { state: target }),
      error => error.code === 'CURATION_RECOVERY_REQUIRED',
      `committed must not move to ${target}`,
    )
    assert.equal(readTransaction(config, sessionId, txnId).state, 'committed')
    assert.equal(readdirSync(indexDir).length, 1, 'the terminal index survives every rejected transition')
    assert.equal(readFileSync(transactionFile(config, sessionId, txnId), 'utf8'), committedBytes)
  }
  // Same-state metadata updates remain idempotent and keep a refreshed witness.
  const annotated = updateTransaction(config, sessionId, txnId, { committedAt: '2026-01-01T00:00:00.000Z' })
  assert.equal(annotated.state, 'committed')
  assert.equal(readTransaction(config, sessionId, txnId).committedAt, '2026-01-01T00:00:00.000Z')
  assert.equal(readdirSync(indexDir).length, 1)

  // Unknown target states are rejected before writing even from a fresh intent.
  const pendingId = 'txn-audit-c02-pending'
  beginTransaction(config, { txnId: pendingId, sessionId, kind: 'automatic', turn: 1, preconditions: {} })
  const intentBytes = readFileSync(transactionFile(config, sessionId, pendingId), 'utf8')
  assert.throws(
    () => updateTransaction(config, sessionId, pendingId, { state: 'mystery-future-state' }),
    error => error.code === 'CURATION_RECOVERY_REQUIRED',
  )
  assert.equal(readTransaction(config, sessionId, pendingId).state, 'intent')
  assert.equal(readFileSync(transactionFile(config, sessionId, pendingId), 'utf8'), intentBytes)

  // summary_ready -> failed exists only through the explicit unpublished rollback.
  const rollbackId = 'txn-audit-c02-rollback'
  beginTransaction(config, { txnId: rollbackId, sessionId, kind: 'automatic', turn: 1, preconditions: {} })
  updateTransaction(config, sessionId, rollbackId, { state: 'summary_ready' })
  assert.throws(
    () => updateTransaction(config, sessionId, rollbackId, { state: 'failed' }),
    error => error.code === 'CURATION_RECOVERY_REQUIRED',
  )
  const rolledBack = updateTransaction(config, sessionId, rollbackId, { state: 'failed' }, { allowUnpublishedRollback: true })
  assert.equal(rolledBack.state, 'failed')

  // A failed transaction still has the one explicit reopen path.
  const reopened = updateTransaction(config, sessionId, rollbackId, { state: 'summary_ready' })
  assert.equal(reopened.state, 'summary_ready')
})

test('C02: unknown stored states fail closed on read, list and update', () => {
  const { config } = tempConfig('curator-audit-c02-unknown-')
  const sessionId = 'audit-c02-unknown-session'
  const txnId = 'txn-audit-c02-unknown'
  beginTransaction(config, { txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {} })
  updateTransaction(config, sessionId, txnId, { state: 'summary_ready' })
  const file = transactionFile(config, sessionId, txnId)
  const document = JSON.parse(readFileSync(file, 'utf8'))
  writeStateDocument(file, { ...document.payload, state: 'mystery-future-state' }, {
    kind: 'compaction-transaction',
  })
  assert.throws(() => readTransaction(config, sessionId, txnId),
    error => error.code === 'STATE_CORRUPT' && error.reason === 'invalid-transaction-state')
  assert.throws(() => updateTransaction(config, sessionId, txnId, { state: 'committed' }),
    error => error.code === 'STATE_CORRUPT')
  assert.throws(() => listTransactions(config, sessionId),
    error => error.code === 'CURATION_RECOVERY_REQUIRED')
})

// ---------------------------------------------------------------------------
// C03: transaction ids, paths and payload identity are strictly validated
// ---------------------------------------------------------------------------

test('C03: invalid transaction ids never resolve to files, and begin is create-only', () => {
  const { root, config } = tempConfig('curator-audit-c03-ids-')
  const sessionId = 'audit-c03-session'
  const badIds = [
    '../escape', '..\\escape', 'a/b', 'a\\b', '..', '.', '', 'a..b', '.hidden', 'trail.',
    'bad name', 'bad\u0000name', 'CON', 'nul', 'COM1', 'x'.repeat(129),
    // Windows device names stay reserved when an extension or extra dots
    // follow the stem.
    'con.foo', 'nul.txt', 'com1.log', 'CON.x.y', 'lpt9.backup', 'aux.any', 'prn.1', 'nul.tar.gz',
  ]
  for (const bad of badIds) {
    assert.equal(isValidTransactionId(bad), false, `${JSON.stringify(bad)} must be invalid`)
    assert.throws(() => transactionFile(config, sessionId, bad),
      error => error.code === 'STATE_CORRUPT' && error.reason === 'invalid-transaction-id')
    assert.throws(() => beginTransaction(config, {
      txnId: bad, sessionId, kind: 'automatic', turn: 1, preconditions: {},
    }), error => error.code === 'STATE_CORRUPT' && error.reason === 'invalid-transaction-id')
    assert.throws(() => readTransaction(config, sessionId, bad),
      error => error.code === 'STATE_CORRUPT' && error.reason === 'invalid-transaction-id')
    assert.throws(() => updateTransaction(config, sessionId, bad, { state: 'failed' }),
      error => error.code === 'STATE_CORRUPT' && error.reason === 'invalid-transaction-id')
  }
  assert.equal(readdirSync(root).includes('escape.json'), false)
  assert.equal(readdirSync(root).includes('transactions'), false, 'no rejected id creates transaction state')

  for (const good of [
    'txn-safe-id', 'txn.with.dots-2', '123e4567-e89b-12d3-a456-426614174000',
    // Dotted names whose stem is not a Windows device name stay valid.
    'console.log', 'company.con', 'txn.con', 'com10.log', 'con-artist.log',
  ]) {
    assert.equal(isValidTransactionId(good), true, `${good} must be valid`)
  }
  const txnId = 'txn-audit-c03-created'
  assert.equal(transactionFile(config, sessionId, txnId), path.resolve(transactionDirectory(config, sessionId), `${txnId}.json`))
  beginTransaction(config, { txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {} })
  updateTransaction(config, sessionId, txnId, { state: 'failed' })
  const file = transactionFile(config, sessionId, txnId)
  const original = readFileSync(file, 'utf8')
  const indexDir = path.join(transactionDirectory(config, sessionId), 'terminal-index')
  assert.equal(readdirSync(indexDir).length, 1)
  assert.throws(() => beginTransaction(config, {
    txnId, sessionId, kind: 'manual', turn: 99, preconditions: { replaced: true },
  }), error => error.code === 'CURATION_TRANSACTION_EXISTS')
  assert.equal(readFileSync(file, 'utf8'), original, 'an existing transaction must never be overwritten')
  assert.equal(readTransaction(config, sessionId, txnId).state, 'failed')
  assert.equal(readTransaction(config, sessionId, txnId).turn, 1)
  assert.equal(readdirSync(indexDir).length, 1, 'a rejected begin must preserve the terminal witness')
})

test('C03: reserved fields cannot be overridden by begin or update', () => {
  const { config } = tempConfig('curator-audit-c03-fields-')
  const sessionId = 'audit-c03-fields-session'
  const txnId = 'txn-audit-c03-fields'
  beginTransaction(config, {
    txnId,
    sessionId,
    version: 9,
    state: 'committed',
    revision: 77,
    createdAt: '1999-01-01T00:00:00.000Z',
    updatedAt: '1999-01-01T00:00:00.000Z',
    kind: 'automatic',
    turn: 1,
    preconditions: {},
  })
  const created = readTransaction(config, sessionId, txnId)
  assert.equal(created.version, 2)
  assert.equal(created.state, 'intent')
  assert.equal(created.revision, 0)
  assert.notEqual(created.createdAt, '1999-01-01T00:00:00.000Z')

  for (const [field, value] of [
    ['version', 3], ['txnId', 'other-id'], ['sessionId', 'other-session'],
    ['revision', 99], ['createdAt', '1999-01-01T00:00:00.000Z'], ['updatedAt', '1999-01-01T00:00:00.000Z'],
  ]) {
    assert.throws(
      () => updateTransaction(config, sessionId, txnId, { [field]: value, state: 'summary_started' }),
      error => error.code === 'CURATION_RECOVERY_REQUIRED',
      `updating immutable field ${field} must be rejected`,
    )
    const current = readTransaction(config, sessionId, txnId)
    assert.equal(current.state, 'intent', `rejected ${field} patch must not move state`)
    assert.equal(current.revision, 0)
    assert.equal(current.txnId, txnId)
    assert.equal(current.sessionId, sessionId)
    assert.equal(current.version, 2)
  }
  // Same value for an immutable field is still a forbidden patch.
  assert.throws(
    () => updateTransaction(config, sessionId, txnId, { txnId }),
    error => error.code === 'CURATION_RECOVERY_REQUIRED',
  )
})

test('C03: payload identity, version and state are cross-checked against the directory and file name', () => {
  const { config } = tempConfig('curator-audit-c03-identity-')
  const sessionA = 'audit-c03-session-a'
  const sessionB = 'audit-c03-session-b'
  const txnId = 'txn-audit-c03-source'
  beginTransaction(config, { txnId, sessionId: sessionA, kind: 'automatic', turn: 1, preconditions: {} })
  const sourceBytes = readFileSync(transactionFile(config, sessionA, txnId), 'utf8')

  // Same valid envelope, different file name: payload.txnId must match the name.
  mkdirSync(transactionDirectory(config, sessionA), { recursive: true })
  const renamed = transactionFile(config, sessionA, 'txn-audit-c03-renamed')
  writeFileSync(renamed, sourceBytes, 'utf8')
  assert.throws(() => readTransaction(config, sessionA, 'txn-audit-c03-renamed'),
    error => error.code === 'STATE_CORRUPT' && error.reason === 'transaction-id-mismatch')
  assert.throws(() => listTransactions(config, sessionA), error => error.code === 'CURATION_RECOVERY_REQUIRED')

  // Same valid envelope and file name, different session directory.
  mkdirSync(transactionDirectory(config, sessionB), { recursive: true })
  writeFileSync(transactionFile(config, sessionB, txnId), sourceBytes, 'utf8')
  assert.throws(() => readTransaction(config, sessionB, txnId),
    error => error.code === 'STATE_CORRUPT' && error.reason === 'transaction-session-mismatch')
  assert.throws(() => listTransactions(config, sessionB), error => error.code === 'CURATION_RECOVERY_REQUIRED')

  // A v2 envelope carrying a different payload version is rejected.
  const versionId = 'txn-audit-c03-version'
  writeStateDocument(transactionFile(config, sessionB, versionId), {
    version: 3, txnId: versionId, sessionId: sessionB, state: 'intent', revision: 0,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }, { kind: 'compaction-transaction' })
  assert.throws(() => readTransaction(config, sessionB, versionId),
    error => error.code === 'STATE_CORRUPT' && error.reason === 'invalid-transaction')

  // A structurally valid record with a mismatched required field is corrupt.
  const stateId = 'txn-audit-c03-state'
  writeStateDocument(transactionFile(config, sessionB, stateId), {
    version: 2, txnId: stateId, sessionId: sessionB, state: 'mystery-future-state', revision: 0,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }, { kind: 'compaction-transaction' })
  assert.throws(() => readTransaction(config, sessionB, stateId),
    error => error.code === 'STATE_CORRUPT' && error.reason === 'invalid-transaction-state')
})

// ---------------------------------------------------------------------------
// C04: committed sidecar fast path validates the whole checkpoint log
// ---------------------------------------------------------------------------

test('C04: a valid committed sidecar is still a read-only already-committed no-op', async () => {
  const { config, session, ctx, result } = await commitAutomatic('c04-valid')
  const txn = readTransaction(config, session.id, result.compactionId)
  assert.equal(txn.state, 'committed')
  const beforeEvents = session.events.length
  let flushCalls = 0
  const again = await recoverSavedTransaction({
    ctx, session, txn,
    flush: async () => { flushCalls += 1; return true },
    config,
  })
  assert.equal(again.status, 'already-committed')
  assert.equal(again.compactionId, result.compactionId)
  assert.equal(flushCalls, 0)
  assert.equal(session.events.length, beforeEvents)
})

const committedLogTampers = [
  ['replacement is not adjacent to its summary', session => {
    const replacementIndex = findMarker(session, isReplacement)
    session.events.splice(replacementIndex, 0, {
      seq: 0, time: Date.now(), type: 'request/context',
      data: { provider: 'p', model: 'm', contextWindow: 4096 },
    })
    renumber(session)
  }],
  ['start and summary are out of order', session => {
    swapMarkers(session, isStart, isSummary)
  }],
  ['end lifecycle contradicts the start marker', session => {
    session.events.find(isEnd).data.turn = 2
  }],
  ['replacement content was altered', session => {
    session.events.find(isReplacement).data.content = [{ type: 'text', text: 'forged checkpoint' }]
  }],
  ['summary provenance was forged', session => {
    session.events.find(isSummary).data.provenance = { sourceDigest: '0'.repeat(64) }
  }],
  ['summary range no longer has both endpoints', session => {
    const summary = session.events.find(isSummary).data
    summary.shadowedSeqs = summary.shadowedSeqs.slice(0, -1)
  }],
  ['summary content was altered', session => {
    session.events.find(isSummary).data.summary = [{ type: 'text', text: 'forged summary content' }]
  }],
  ['the end marker is missing', session => {
    session.events.splice(findMarker(session, isEnd), 1)
    renumber(session)
  }],
  ['the summary marker is missing', session => {
    session.events.splice(findMarker(session, isSummary), 1)
    renumber(session)
  }],
]

for (const [name, tamper] of committedLogTampers) {
  test(`C04: committed sidecar fast path rejects a log where ${name}`, async () => {
    const label = name.replace(/[^a-z0-9]+/gi, '-').slice(0, 40)
    const { config, session, ctx, result } = await commitAutomatic(`c04-${label}`)
    const txn = readTransaction(config, session.id, result.compactionId)
    assert.equal(txn.state, 'committed')
    tamper(session)
    const beforeEvents = session.events.length
    const beforeBytes = readFileSync(transactionFile(config, session.id, result.compactionId), 'utf8')
    let flushCalls = 0
    await assert.rejects(() => recoverSavedTransaction({
      ctx, session, txn,
      flush: async () => { flushCalls += 1; return true },
      config,
    }), error => error.code === 'CURATION_RECOVERY_REQUIRED')
    assert.equal(flushCalls, 0, 'a rejected fast path must not flush')
    assert.equal(session.events.length, beforeEvents, 'a rejected fast path must not append')
    assert.equal(readFileSync(transactionFile(config, session.id, result.compactionId), 'utf8'), beforeBytes,
      'a rejected fast path must not rewrite the sidecar')
  })
}

for (const [name, mutate] of [
  ['shadowed digest is stale', txn => ({ ...txn, preconditions: { ...txn.preconditions, shadowedDigest: '0'.repeat(64) } })],
  ['preconditions name a different endpoint', txn => ({ ...txn, preconditions: { ...txn.preconditions, end: txn.preconditions.end - 1 } })],
  ['preconditions are missing', txn => ({ ...txn, preconditions: undefined })],
  ['preconditions shadowed seqs are not an array', txn => ({ ...txn, preconditions: { ...txn.preconditions, shadowedSeqs: 'not-an-array' } })],
]) {
  test(`C04: committed sidecar fast path rejects when ${name}`, async () => {
    const { config, session, ctx, result } = await commitAutomatic(`c04-sidecar-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 32)}`)
    const txn = readTransaction(config, session.id, result.compactionId)
    const beforeEvents = session.events.length
    let flushCalls = 0
    await assert.rejects(() => recoverSavedTransaction({
      ctx, session, txn: mutate(txn),
      flush: async () => { flushCalls += 1; return true },
      config,
    }), error => error.code === 'CURATION_RECOVERY_REQUIRED')
    assert.equal(flushCalls, 0)
    assert.equal(session.events.length, beforeEvents)
  })
}

// ---------------------------------------------------------------------------
// C05: legacy committed helpers reuse strict lifecycle/provenance validation
// ---------------------------------------------------------------------------

test('C05: committedForCommand returns the validated manual result and still returns null for unknown commands', async () => {
  const { session, result } = await commitManual('c05-command-ok', 'audit-command-ok')
  assert.equal(result.sourceCommandId, 'audit-command-ok')
  assert.deepEqual(committedForCommand(session, 'audit-command-ok'), result)
  assert.equal(committedForCommand(session, 'audit-command-never-ran'), null)
  assert.equal(committedForCommand(session, ''), null)
})

for (const [name, tamper] of [
  ['summary and replacement are out of order', session => {
    swapMarkers(session, isSummary, isReplacement)
  }],
  ['start and end lifecycle disagree', session => {
    session.events.find(isEnd).data.turn = 7
  }],
  ['replacement content was altered', session => {
    session.events.find(isReplacement).data.content = [{ type: 'text', text: 'forged checkpoint' }]
  }],
  ['summary provenance was forged', session => {
    session.events.find(isSummary).data.provenance = { sourceDigest: '0'.repeat(64) }
  }],
  ['the replacement is missing', session => {
    session.events.splice(findMarker(session, isReplacement), 1)
    renumber(session)
  }],
  ['a duplicate summary exists', session => {
    const index = findMarker(session, isSummary)
    session.events.splice(index, 0, structuredClone(session.events[index]))
    renumber(session)
  }],
]) {
  test(`C05: committedForCommand rejects a manual log where ${name} instead of reporting success`, async () => {
    const sourceCommandId = 'audit-command-tampered'
    const { session } = await commitManual(`c05-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 36)}`, sourceCommandId)
    tamper(session)
    assert.throws(
      () => committedForCommand(session, sourceCommandId),
      error => error.code === 'CURATION_RECOVERY_REQUIRED',
    )
  })
}

test('C05: committedForCommand rejects two successful checkpoints claiming one manual command', async () => {
  const sourceCommandId = 'audit-command-duplicate'
  const { session, result } = await commitManual('c05-duplicate', sourceCommandId)
  // A second successful end with a different compaction id claims the same command.
  session.append('compaction/end', { compactionId: 'another-compaction', sourceCommandId, turn: null })
  assert.throws(
    () => committedForCommand(session, sourceCommandId),
    error => error.code === 'CURATION_RECOVERY_REQUIRED',
  )
  assert.notEqual(result.compactionId, 'another-compaction')
})

test('C05: recoverCompactionState still completes a fully valid landed replacement', async () => {
  const { session, result } = await commitAutomatic('c05-recover-valid')
  assert.equal(session.events.at(-1).type, 'compaction/end')
  session.events.pop()
  renumber(session)
  assert.equal(inspectLogTransaction(session, result.compactionId).end, undefined)
  const recovered = recoverCompactionState(session)
  assert.equal(recovered.compactionId, result.compactionId)
  assert.equal(recovered.committed, true)
  const log = inspectLogTransaction(session, result.compactionId)
  assert.equal(log.committed, true)
  assert.equal(log.end.data.error, undefined)
})

for (const [name, tamper] of [
  ['the replacement content was altered', session => {
    session.events.find(isReplacement).data.content = [{ type: 'text', text: 'forged checkpoint' }]
  }],
  ['summary and replacement are out of order', session => {
    const replacementSeqBefore = session.events.find(isReplacement).seq
    swapMarkers(session, isSummary, isReplacement)
    const replacementSeqAfter = session.events.find(isReplacement).seq
    // The test edits the log array directly; keep the cached surface in sync
    // with the renumbered replacement node.
    session.surface.nodes = session.surface.nodes.map(seq => (
      seq === replacementSeqBefore ? replacementSeqAfter : seq
    ))
    // Keep the DSH surface metadata valid for the following append so this
    // test proves the coordinator's order check rejects the log rather than
    // the test session's append validation rejecting it first.
    const replacement = session.events.find(isReplacement)
    replacement.sourceEventSeqs = replacement.sourceEventSeqs.filter(seq => seq < replacement.seq)
  }],
  ['summary provenance was removed', session => {
    delete session.events.find(isSummary).data.provenance
  }],
  ['the summary range is malformed', session => {
    session.events.find(isSummary).data.shadowedSeqs = [6, 2]
  }],
]) {
  test(`C05: recoverCompactionState closes as failed when ${name}`, async () => {
    const { session, result } = await commitAutomatic(`c05-recover-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 32)}`)
    session.events.pop()
    renumber(session)
    tamper(session)
    const surfaceBefore = [...session.surface.nodes]
    const recovered = recoverCompactionState(session)
    assert.equal(recovered.compactionId, result.compactionId)
    assert.equal(recovered.committed, false)
    const end = session.events.at(-1)
    assert.equal(end.type, 'compaction/end')
    assert.equal(typeof end.data.error, 'string')
    assert.equal(inspectLogTransaction(session, result.compactionId).committed, false)
    assert.deepEqual(session.surface.nodes, surfaceBefore, 'a rejected recovery must not change the surface')
  })
}
