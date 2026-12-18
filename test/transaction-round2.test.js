import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { resolveConfig } from '../src/runtime/config.js'
import {
  frameCheckpoint,
  inspectLogTransaction,
  recoverSavedTransaction,
  summaryProvenance,
  compactRangeDurable,
} from '../src/compaction/coordinator.js'
import {
  beginTransaction,
  listTransactions,
  pruneTerminalTransactions,
  readTransaction,
  transactionDirectory,
  updateTransaction,
} from '../src/compaction/transaction-store.js'
import { CuratorEngine } from '../src/compaction/engine.js'
import {
  RealisticFakeSession,
  assistantEvent,
  developerEvent,
  toolResultEvent,
} from './realistic-session.js'

const summaryResult = {
  summary: [{ type: 'text', text: 'condensed from mixed history' }],
  rawOutput: [{ type: 'text', text: 'condensed from mixed history' }],
  llmStreamCall: true,
  provider: 'p',
  model: 'm',
  maxTokens: 100,
  meta: { promptVersion: 'curator-summary-v2', usedHierarchy: false },
}

function digestSpan(session, seqs) {
  const hash = createHash('sha256')
  for (const seq of seqs) {
    const event = session.eventAt(seq)
    hash.update(`${seq}\u0000${event?.type ?? ''}\u0000`)
    hash.update(JSON.stringify(event?.data ?? null))
    hash.update('\u0000')
  }
  return hash.digest('hex')
}

function ctxFor(tokens = new Map()) {
  return {
    tokenMeter: {
      measure(current) {
        return {
          totalTokens: current.surface.nodes.reduce((sum, seq) => sum + (tokens.get(seq) ?? 100), 0),
          nodes: current.surface.nodes.map(seq => ({
            seq,
            tokens: tokens.get(seq) ?? 100,
            heuristicTokens: tokens.get(seq) ?? 100,
          })),
        }
      },
      estimateMessage() { return 5 },
    },
  }
}

function appendBase(session) {
  session.append('turn/start', { turn: 1 })
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'system',
      content: [{ type: 'text', text: 'system' }],
    },
  }, { surfaceOp: 'append' })
}

function buildMixedHistory(session) {
  appendBase(session)
  const user0 = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'user before historical checkpoint' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const assistant0 = session.append('assistant/message', assistantEvent(1, [
    { type: 'text', text: 'assistant before historical checkpoint' },
  ]), { surfaceOp: 'append' })
  const priorCheckpoint = session.append('user/message', createUserMessage({
    content: frameCheckpoint([{ type: 'text', text: 'historical checkpoint' }]),
    source: compactCheckpointSource('historical-checkpoint', undefined),
  }), {
    surfaceOp: { op: 'replace', startSeq: user0.seq, endSeq: assistant0.seq },
    sourceEventSeqs: [user0.seq, assistant0.seq],
  })
  const developer = session.append('developer/message', developerEvent(1, 'developer notice'), {
    surfaceOp: 'append',
  })
  const user1 = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'latest user request' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const callId = 'call-mixed-01'
  const assistant1 = session.append('assistant/message', assistantEvent(2, [
    { type: 'text', text: 'calling read' },
    { type: 'tool-call', id: callId, name: 'read', arguments: '{"file_path":"src/mixed.js"}' },
  ]), { surfaceOp: 'append' })
  const result1 = session.append('tool/result', toolResultEvent(2, callId, 'tool output'), {
    surfaceOp: 'append',
  })
  return { priorCheckpoint, developer, user1, assistant1, result1 }
}

function commitInputs(session, txnId, preconditions, result = summaryResult) {
  const startEvent = inspectLogTransaction(session, txnId).start
  const lifecycle = { compactionId: txnId, turn: 1 }
  const summarySeq = session.seq
  const replacement = createUserMessage({
    content: frameCheckpoint(result.summary),
    source: compactCheckpointSource(txnId, undefined),
  })
  const summaryData = {
    compactionId: txnId,
    summary: result.summary,
    ...(result.llmStreamCall === true
      ? { rawOutput: result.rawOutput, llmStreamCall: true }
      : {}),
    shadowedRange: { start: preconditions.start, end: preconditions.end },
    shadowedSeqs: [...preconditions.shadowedSeqs],
    shadowedTokenCount: preconditions.shadowedTokenCount,
    provenance: summaryProvenance(session, preconditions.shadowedSeqs),
    provider: result.provider,
    model: result.model,
    maxTokens: result.maxTokens,
    ...(result.meta === undefined ? {} : { summaryMeta: result.meta }),
  }
  return [
    ['compaction/summary', summaryData],
    ['user/message', replacement, {
      surfaceOp: { op: 'replace', startSeq: preconditions.start, endSeq: preconditions.end },
      sourceEventSeqs: [startEvent.seq, summarySeq, ...preconditions.shadowedSeqs],
    }],
    ['compaction/end', lifecycle],
  ]
}

function pendingMixed(config, session, ctx, txnId, selected) {
  const preconditions = {
    sessionSeq: session.seq,
    start: selected[0],
    end: selected.at(-1),
    shadowedSeqs: [...selected],
    shadowedDigest: digestSpan(session, selected),
  }
  const nodes = ctx.tokenMeter.measure(session).nodes.filter(node => selected.includes(node.seq))
  preconditions.shadowedRouteTokenCount = nodes.reduce((sum, node) => sum + node.tokens, 0)
  preconditions.shadowedTokenCount = nodes.reduce((sum, node) => sum + node.heuristicTokens, 0)
  beginTransaction(config, {
    txnId,
    sessionId: session.id,
    kind: 'automatic',
    turn: 1,
    preconditions,
  })
  session.append('compaction/start', { compactionId: txnId, turn: 1 })
  updateTransaction(config, session.id, txnId, {
    state: 'summary_ready',
    summaryResult,
    preconditions,
  })
  return preconditions
}

function engineFor(config, flush = async () => true) {
  const engine = Object.create(CuratorEngine.prototype)
  engine.initialConfig = config
  engine.defaults = resolveConfig({})
  engine.modelInfo = new Map()
  engine.log = () => {}
  engine.unsettledCommits = new WeakSet()
  engine.sessionHealth = new Map()
  engine.flushTimeoutMs = 25
  engine.ctx = {
    get() { return undefined },
    tokenMeter: ctxFor().tokenMeter,
    sessions: { flush },
  }
  return engine
}

test('recovery rebuilds real mixed surface events and historical checkpoint replacements before appending a replacement', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-r2-mixed-surface-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const session = new RealisticFakeSession('mixed-surface-session')
  buildMixedHistory(session)
  const ctx = ctxFor()
  const selected = [...session.surface.nodes.slice(1)]
  assert.ok(selected.some(seq => session.eventAt(seq).type === 'assistant/message'))
  assert.ok(selected.some(seq => session.eventAt(seq).type === 'tool/result'))
  assert.ok(selected.some(seq => session.eventAt(seq).type === 'developer/message'))
  assert.ok(selected.some(seq => session.eventAt(seq).surfaceOp?.op === 'replace'))
  const txnId = 'txn-mixed-surface'
  const preconditions = pendingMixed(config, session, ctx, txnId, selected)
  const inputs = commitInputs(session, txnId, preconditions)
  session.append(inputs[0][0], inputs[0][1], inputs[0][2])
  // Crash after the summary reached the log. Recovery must fold every real
  // surface event type, including the historical checkpoint replacement.
  const txn = readTransaction(config, session.id, txnId)
  assert.equal(txn.state, 'summary_ready')
  const recovered = await recoverSavedTransaction({
    ctx,
    session,
    txn,
    flush: async () => true,
    config,
  })
  assert.equal(recovered.status, 'recovered-committed')
  assert.equal(session.surface.nodes.includes(recovered.summarySeq + 1), true)
  assert.equal(inspectLogTransaction(session, txnId).committed, true)
})

for (const state of ['summary_ready', 'committing']) {
  test(`a fully committed log reconciles after turn changes and repricing while sidecar is ${state}`, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), `curator-r2-complete-${state}-`))
    const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
    const session = new RealisticFakeSession(`complete-${state}`)
    buildMixedHistory(session)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'recent retained message' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const selected = session.surface.nodes.slice(1, -1)
    const tokens = new Map(selected.map(seq => [seq, 100]))
    const ctx = ctxFor(tokens)
    const txnId = `txn-complete-${state}`
    const preconditions = pendingMixed(config, session, ctx, txnId, selected)
    const inputs = commitInputs(session, txnId, preconditions)
    session.append(inputs)
    updateTransaction(config, session.id, txnId, { state })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    // Pricing and route changed after the complete commit.
    for (const seq of selected) tokens.set(seq, 1)
    ctx.tokenMeter.estimateMessage = () => 100_000
    session.header = { config: { provider: 'other', model: 'expensive' }, tools: [] }
    let flushCalls = 0
    const recovered = await recoverSavedTransaction({
      ctx,
      session,
      txn: readTransaction(config, session.id, txnId),
      header: session.requestHeader(),
      flush: async () => { flushCalls += 1; return true },
      config,
    })
    assert.equal(recovered.status, 'recovered-committed')
    assert.equal(flushCalls, 1)
    assert.equal(readTransaction(config, session.id, txnId).state, 'committed')
    assert.equal(session.events.filter(event => event.type === 'compaction/summary').length, 1)
    assert.equal(session.surface.nodes.includes(recovered.summarySeq + 1), true)
  })
}

test('a summary_ready write that succeeded before throwing is not downgraded to uncertain and recovers later', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-r2-ready-throw-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const session = new RealisticFakeSession('ready-throw-session')
  appendBase(session)
  for (const text of ['first important detail', 'second important detail', 'third retained detail']) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  const ctx = ctxFor()
  const faultStore = {
    begin: (...args) => beginTransaction(...args),
    update: (...args) => {
      const patch = args[3]
      // Publish first, then throw: this is the real partial-failure shape of
      // a rename followed by directory fsync/readback failure.
      const next = updateTransaction(...args)
      if (patch.state === 'summary_ready') throw new Error('directory fsync failed after publish')
      return next
    },
  }
  await assert.rejects(() => compactRangeDurable({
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
    transactionStore: faultStore,
  }), /directory fsync failed after publish/)
  const [pending] = listTransactions(config, session.id)
  assert.equal(pending.state, 'summary_ready', 'the published summary_ready must survive the catch path')
  const engine = engineFor(config)
  await engine.prepareSession(session, config)
  assert.equal(readTransaction(config, session.id, pending.txnId).state, 'committed')
  assert.equal(inspectLogTransaction(session, pending.txnId).committed, true)
})

test('a committing sidecar after failed final sidecar write reconciles after later turn and repricing', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-r2-commit-write-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const session = new RealisticFakeSession('commit-sidecar-failure')
  appendBase(session)
  for (const text of ['first detail', 'second detail', 'third detail', 'fourth detail']) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  const tokens = new Map()
  const ctx = ctxFor(tokens)
  const faultStore = {
    begin: (...args) => beginTransaction(...args),
    update: (...args) => {
      if (args[3]?.state === 'committed' && args[3]?.landing !== undefined) {
        throw new Error('injected final committed sidecar write failure')
      }
      return updateTransaction(...args)
    },
  }
  await assert.rejects(() => compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start: session.surface.nodes[1],
    end: session.surface.nodes.at(-1),
    summarize: async () => summaryResult,
    signal: new AbortController().signal,
    flush: async () => true,
    flushStart: async () => {},
    transactionConfig: config,
    transactionStore: faultStore,
  }), /injected final committed sidecar write failure/)
  const [pending] = listTransactions(config, session.id)
  assert.equal(pending.state, 'committing')
  assert.equal(inspectLogTransaction(session, pending.txnId).committed, true)
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })
  for (const seq of session.surface.nodes) tokens.set(seq, 1)
  ctx.tokenMeter.estimateMessage = () => 100_000
  session.header = { config: { provider: 'expensive', model: 'changed' }, tools: [] }
  const engine = engineFor(config)
  await engine.prepareSession(session, config)
  assert.equal(readTransaction(config, session.id, pending.txnId).state, 'committed')
  assert.equal(readTransaction(config, session.id, pending.txnId).reconciledFromLog, true)
  assert.equal(session.events.filter(event => event.type === 'compaction/summary').length, 1)
  assert.equal(inspectLogTransaction(session, pending.txnId).replacement !== undefined, true)
})

test('recovery refuses to place a replacement after an intervening event and preserves manual review state', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-r2-adjacency-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const session = new RealisticFakeSession('adjacency-session')
  appendBase(session)
  for (const text of ['first important detail', 'second important detail']) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  const ctx = ctxFor()
  const selected = session.surface.nodes.slice(1)
  const txnId = 'txn-adjacency'
  const preconditions = pendingMixed(config, session, ctx, txnId, selected)
  const inputs = commitInputs(session, txnId, preconditions)
  session.append(inputs[0][0], inputs[0][1], inputs[0][2])
  session.append('request/context', {
    provider: 'p',
    model: 'm',
    contextWindow: 4096,
  })
  const before = session.events.length
  const flushCalls = []
  await assert.rejects(() => recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: async () => { flushCalls.push(1); return true },
    config,
  }), error => error.code === 'CURATION_RECOVERY_REQUIRED' && /interven|adjacent|manual|summary/i.test(error.message))
  assert.equal(session.events.length, before)
  assert.equal(flushCalls.length, 0)
  assert.equal(inspectLogTransaction(session, txnId).replacement, undefined)
  assert.notEqual(readTransaction(config, session.id, txnId).state, 'committed')
})

test('corrupt or newer sidecars are never skipped based on raw state fields', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-r2-terminal-raw-'))
  const config = resolveConfig({ stateDir: root })
  const sessionId = 'raw-terminal-session'
  const directory = transactionDirectory(config, sessionId)
  mkdirSync(directory, { recursive: true })
  const corrupt = path.join(directory, 'corrupt.json')
  writeFileSync(corrupt, JSON.stringify({
    format: 'dsh-context-curator/state',
    kind: 'compaction-transaction',
    schemaVersion: 2,
    payload: { version: 2, txnId: 'corrupt', sessionId, state: 'failed' },
    integrity: '0'.repeat(64),
  }))
  assert.throws(() => listTransactions(config, sessionId),
    error => error?.code === 'CURATION_RECOVERY_REQUIRED')
  writeFileSync(corrupt, JSON.stringify({
    format: 'dsh-context-curator/state',
    kind: 'compaction-transaction',
    schemaVersion: 999,
    payload: { version: 2, txnId: 'corrupt', sessionId, state: 'committed' },
    integrity: 'future',
  }))
  assert.throws(() => listTransactions(config, sessionId),
    error => error?.code === 'CURATION_STATE_NEWER' || error?.code === 'CURATION_RECOVERY_REQUIRED')
})

test('transaction directory read failures are not reported as an empty transaction set', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-r2-dir-errors-'))
  const config = resolveConfig({ stateDir: root })
  const sessionId = 'unreadable-transaction-dir'
  const directory = transactionDirectory(config, sessionId)
  const parent = path.dirname(directory)
  mkdirSync(parent, { recursive: true })
  writeFileSync(directory, 'not a directory')
  assert.throws(() => listTransactions(config, sessionId),
    error => error?.code === 'CURATION_RECOVERY_REQUIRED')
  assert.throws(() => pruneTerminalTransactions(config, sessionId),
    error => error?.code === 'CURATION_RECOVERY_REQUIRED')
})

test('transaction store refuses to downgrade a published summary_ready or terminal state', () => {
  for (const higher of ['summary_ready', 'committing', 'committed']) {
    const root = mkdtempSync(path.join(os.tmpdir(), `curator-r2-no-downgrade-${higher}-`))
    const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
    const sessionId = `no-downgrade-${higher}`
    const txnId = `txn-no-downgrade-${higher}`
    beginTransaction(config, {
      txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {},
    })
    updateTransaction(config, sessionId, txnId, { state: higher })
    for (const lower of ['uncertain', 'failed', 'summary_started']) {
      assert.throws(() => updateTransaction(config, sessionId, txnId, { state: lower }),
        error => error?.code === 'CURATION_RECOVERY_REQUIRED')
      assert.equal(readTransaction(config, sessionId, txnId).state, higher)
    }
  }
})
