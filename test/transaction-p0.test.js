import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync as readFsFileSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage as derive } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { resolveConfig } from '../src/runtime/config.js'
import {
  compactRangeDurable,
  frameCheckpoint,
  inspectLogTransaction,
  recoverSavedTransaction,
  summaryProvenance,
} from '../src/compaction/coordinator.js'
import {
  beginTransaction,
  listPendingTransactions,
  listTransactions,
  pruneTerminalTransactions,
  readTransaction,
  transactionFile,
  updateTransaction,
} from '../src/compaction/transaction-store.js'
import {
  loadStagingNotes,
  saveStagingNotes,
  stagingKey,
} from '../src/compaction/staging.js'
import { CuratorEngine } from '../src/compaction/engine.js'
import { writeStateDocument, readStateDocument } from '../src/runtime/state-store.js'
import { imageOffloadProjection } from '../src/compaction/image-recovery.js'

class FakeSession {
  constructor() {
    this.id = 'p0-transaction-session'
    this.events = []
    this.surface = { nodes: [], replaceGeneration: 0 }
    this.header = { config: { provider: 'p', model: 'm' }, tools: [] }
  }
  get seq() { return this.events.length }
  eventAt(seq) { return this.events[Number(seq)] }
  requestHeader() { return this.header }
  deriveEventMessage(event) { return derive(event) }
  toolHistory() { return [] }
  append(typeOrBatch, data, options) {
    const inputs = Array.isArray(typeOrBatch) ? typeOrBatch : [[typeOrBatch, data, options]]
    const committed = []
    for (const [type, payload, opts] of inputs) {
      const seq = this.events.length
      const event = { seq, time: Date.now(), type, data: structuredClone(payload) }
      if (opts !== undefined) {
        event.surfaceOp = opts.surfaceOp
        event.sourceEventSeqs = opts.sourceEventSeqs
      }
      const next = [...this.events, event]
      const folded = foldSurface(next, [imageOffloadProjection])
      this.events = next
      this.surface = {
        nodes: [...folded.nodes],
        replaceGeneration: folded.replacements.length,
        contentGeneration: folded.replacements.length,
      }
      committed.push(event)
    }
    return Array.isArray(typeOrBatch) ? committed : committed[0]
  }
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

function setup() {
  const session = new FakeSession()
  session.append('turn/start', { turn: 1 })
  session.append('system/message', {
    turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'system' }] },
  }, { surfaceOp: 'append' })
  for (const [index, text] of ['one-important-instruction', 'two', 'three', 'four'].entries()) {
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text },
        ...(index === 0
          ? [{
            type: 'image',
            attachment: {
              attachmentId: 'img-offload-1', mediaType: 'image/png', name: 'image.png', bytes: 10, width: 1, height: 1,
            },
          }]
          : []),
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  const tokens = new Map()
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    const content = event.data.content ?? event.data.message?.content ?? []
    const text = content.map(block => block.text ?? '').join('')
    tokens.set(seq, event.type === 'system/message' ? 1 : text.length * 10)
  }
  const ctx = {
    tokenMeter: {
      measure(current, header) {
        return {
          totalTokens: current.surface.nodes.reduce((sum, seq) => sum + (tokens.get(seq) ?? 5), 0),
          nodes: current.surface.nodes.map(seq => ({
            seq, tokens: tokens.get(seq) ?? 5, heuristicTokens: tokens.get(seq) ?? 5,
          })),
        }
      },
      estimateMessage(message) {
        return 5
      },
    },
  }
  return { session, ctx, tokens }
}

const summaryResult = {
  summary: [{ type: 'text', text: 'condensed from sidecar' }],
  rawOutput: [{ type: 'text', text: 'condensed from sidecar' }],
  llmStreamCall: true,
  provider: 'p',
  model: 'm',
  maxTokens: 100,
  meta: { promptVersion: 'curator-summary-v2', usedHierarchy: false },
}

function pendingTransaction(session, ctx, config, txnId, result = summaryResult) {
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const selectedNodes = ctx.tokenMeter.measure(session).nodes
    .filter(node => node.seq === start || node.seq === end)
  const preconditions = {
    sessionSeq: session.seq,
    start,
    end,
    shadowedSeqs: [start, end],
    shadowedDigest: digestSpan(session, [start, end]),
    shadowedRouteTokenCount: selectedNodes.reduce((sum, node) => sum + node.tokens, 0),
    shadowedTokenCount: selectedNodes.reduce((sum, node) => sum + node.heuristicTokens, 0),
  }
  beginTransaction(config, {
    txnId, sessionId: session.id, kind: 'automatic', turn: 1, preconditions,
  })
  session.append('compaction/start', { compactionId: txnId, turn: 1 })
  updateTransaction(config, session.id, txnId, { state: 'summary_started', preconditions })
  updateTransaction(config, session.id, txnId, { state: 'summary_ready', summaryResult: result })
  return { start, end, preconditions, result }
}

function commitInputs(session, txnId, preconditions, result = summaryResult, options = {}) {
  const { sourceCommandId, turn = 1 } = options
  const startEvent = inspectLogTransaction(session, txnId).start
  const lifecycle = {
    compactionId: txnId,
    ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
    turn,
  }
  const summarySeq = session.seq
  const replacement = createUserMessage({
    content: frameCheckpoint(result.summary),
    source: compactCheckpointSource(txnId, sourceCommandId),
  })
  const summaryData = {
    compactionId: txnId,
    ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
    summary: result.summary,
    ...(result.llmStreamCall === true
      ? { rawOutput: result.rawOutput, llmStreamCall: true }
      : result.rawOutput === undefined ? {} : { rawOutput: result.rawOutput }),
    shadowedRange: { start: preconditions.start, end: preconditions.end },
    shadowedSeqs: [...preconditions.shadowedSeqs],
    shadowedTokenCount: preconditions.shadowedTokenCount,
    provenance: summaryProvenance(session, preconditions.shadowedSeqs),
    provider: result.provider,
    model: result.model,
    ...(result.maxTokens === undefined ? {} : { maxTokens: result.maxTokens }),
    ...(result.usage === undefined ? {} : { usage: result.usage }),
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

/**
 * A crash that lost the `summary_ready` sidecar write while the append batch
 * landed its first event: the sidecar stops at `state`, the log holds
 * start+summary and the replacement never landed.
 */
function residualSummaryPrefix(config, {
  txnId, state = 'summary_started', kind = 'automatic', turn = 1, sourceCommandId = undefined,
}) {
  const { session, ctx } = setup()
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const selectedNodes = ctx.tokenMeter.measure(session).nodes
    .filter(node => node.seq === start || node.seq === end)
  const preconditions = {
    sessionSeq: session.seq,
    start,
    end,
    shadowedSeqs: [start, end],
    shadowedDigest: digestSpan(session, [start, end]),
    shadowedRouteTokenCount: selectedNodes.reduce((sum, node) => sum + node.tokens, 0),
    shadowedTokenCount: selectedNodes.reduce((sum, node) => sum + node.heuristicTokens, 0),
  }
  const logTurn = kind === 'manual' ? null : turn
  beginTransaction(config, {
    txnId,
    sessionId: session.id,
    kind,
    turn: logTurn,
    preconditions,
    ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
  })
  session.append('compaction/start', {
    compactionId: txnId,
    turn: logTurn,
    ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
  })
  if (state !== 'intent') {
    updateTransaction(config, session.id, txnId, { state: 'summary_started', preconditions })
    if (state === 'summary_ready' || state === 'committing') {
      updateTransaction(config, session.id, txnId, {
        state: 'summary_ready',
        summaryResult,
      })
      if (state === 'committing') {
        updateTransaction(config, session.id, txnId, { state: 'committing', preconditions })
      }
    }
  }
  const inputs = commitInputs(session, txnId, preconditions, summaryResult, { sourceCommandId, turn: logTurn })
  appendCommitPrefix(session, inputs, 1)
  return { session, ctx, preconditions, start, end, inputs }
}

/**
 * The whole commit batch landed (summary, replacement and closing marker) while
 * the sidecar write that should have recorded it was lost: the log holds a
 * complete, ordered start/summary/replacement/end lifecycle.
 */
function completePublishedCheckpoint(config, options) {
  const { session, ctx, preconditions, start, end, inputs } = residualSummaryPrefix(config, options)
  session.append(inputs[1][0], inputs[1][1], inputs[1][2])
  session.append(inputs[2][0], inputs[2][1], inputs[2][2])
  return { session, ctx, preconditions, start, end, inputs }
}

function appendCommitPrefix(session, inputs, count) {
  for (let index = 0; index < count; index += 1) {
    const [type, data, options] = inputs[index]
    session.append(type, data, options)
  }
}

function countingFlush(behavior = async () => true) {
  let calls = 0
  const flush = async () => {
    calls += 1
    return behavior(calls)
  }
  return { flush, calls: () => calls }
}

function storeWithUpdateFailure(shouldFail) {
  return {
    begin: (...args) => beginTransaction(...args),
    update: (...args) => {
      const patch = args[3]
      shouldFail?.(patch)
      return updateTransaction(...args)
    },
  }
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
    tokenMeter: {
      measure(session) {
        return {
          nodes: session.surface.nodes.map(seq => ({
            seq, tokens: 100, heuristicTokens: 100,
          })),
          totalTokens: session.surface.nodes.length * 100,
        }
      },
      estimateMessage() { return 5 },
    },
    sessions: { flush },
  }
  return engine
}

function counts(session, txnId) {
  return {
    summary: session.events.filter(event => event.type === 'compaction/summary'
      && event.data?.compactionId === txnId).length,
    replacement: session.events.filter(event => event.type === 'user/message'
      && event.data?.source?.kind === 'compact-checkpoint'
      && event.data?.source?.compactionId === txnId).length,
    end: session.events.filter(event => event.type === 'compaction/end'
      && event.data?.compactionId === txnId).length,
  }
}

for (const prefix of [0, 1, 2, 3]) {
  test(`recovery is event-idempotent for commit prefix ${prefix}, repeat calls and crash during recovery`, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), `curator-p0-prefix-${prefix}-`))
    const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
    const { session, ctx } = setup()
    const txnId = `txn-prefix-${prefix}`
    const pending = pendingTransaction(session, ctx, config, txnId)
    const inputs = commitInputs(session, txnId, pending.preconditions)
    appendCommitPrefix(session, inputs, prefix)
    const before = session.seq

    // First recovery appends only the missing suffix but the host does not
    // confirm the flush. Nothing may be marked committed and a retry must not
    // append a second summary or replacement.
    const unsuccessfulFlush = countingFlush(async () => false)
    await assert.rejects(() => recoverSavedTransaction({
      ctx,
      session,
      txn: readTransaction(config, session.id, txnId),
      flush: unsuccessfulFlush.flush,
      config,
    }), error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN')
    assert.equal(unsuccessfulFlush.calls(), 1)
    assert.equal(session.seq, before + (3 - prefix), 'only the missing suffix was appended')
    assert.notEqual(readTransaction(config, session.id, txnId).state, 'committed')
    assert.deepEqual(counts(session, txnId), { summary: 1, replacement: 1, end: 1 })

    // Retrying after the failed flush reconciles the already-present suffix.
    const successfulFlush = countingFlush()
    const recovered = await recoverSavedTransaction({
      ctx,
      session,
      txn: readTransaction(config, session.id, txnId),
      flush: successfulFlush.flush,
      config,
    })
    assert.equal(recovered.status, 'recovered-committed')
    assert.equal(session.seq, before + (3 - prefix))
    assert.equal(successfulFlush.calls(), 1)
    assert.equal(readTransaction(config, session.id, txnId).state, 'committed')
    assert.deepEqual(counts(session, txnId), { summary: 1, replacement: 1, end: 1 })

    // Repeated calls after a committed sidecar are read-only no-ops.
    const repeatFlush = countingFlush()
    const again = await recoverSavedTransaction({
      ctx,
      session,
      txn: readTransaction(config, session.id, txnId),
      flush: repeatFlush.flush,
      config,
    })
    assert.equal(again.status, 'already-committed')
    assert.equal(repeatFlush.calls(), 0)
    assert.equal(session.seq, before + (3 - prefix))
    assert.deepEqual(counts(session, txnId), { summary: 1, replacement: 1, end: 1 })
  })
}

test('recovery rejects contradictory, duplicate and unknown transaction evidence without writing', async () => {
  for (const kind of ['summary-content', 'replacement-content', 'duplicate-summary', 'duplicate-replacement', 'unknown-state']) {
    const root = mkdtempSync(path.join(os.tmpdir(), `curator-p0-contradiction-${kind}-`))
    const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
    const { session, ctx } = setup()
    const txnId = `txn-${kind}`
    const pending = pendingTransaction(session, ctx, config, txnId)
    const inputs = commitInputs(session, txnId, pending.preconditions)
    appendCommitPrefix(session, inputs, 1)
    if (kind === 'summary-content') {
      session.events.at(-1).data.summary[0].text = 'tampered summary'
    } else if (kind === 'replacement-content') {
      const replacement = structuredClone(inputs[1])
      replacement[1].content.at(-2).text = 'tampered checkpoint'
      session.append(replacement[0], replacement[1], replacement[2])
    } else if (kind === 'duplicate-summary') {
      session.events.push({
        seq: session.seq,
        time: Date.now(),
        type: 'compaction/summary',
        data: structuredClone(inputs[0][1]),
      })
    } else if (kind === 'duplicate-replacement') {
      session.append(inputs[1][0], inputs[1][1], inputs[1][2])
      session.events.push({
        seq: session.seq,
        time: Date.now(),
        type: 'user/message',
        data: structuredClone(inputs[1][1]),
        surfaceOp: structuredClone(inputs[1][2].surfaceOp),
        sourceEventSeqs: [...inputs[1][2].sourceEventSeqs],
      })
    } else {
      // updateTransaction now rejects unknown target states. Write the unknown
      // state directly into an otherwise valid envelope to prove that readers
      // and recovery still fail closed on unknown evidence on disk.
      const file = transactionFile(config, session.id, txnId)
      const document = readStateDocument(file, { kind: 'compaction-transaction' }).document
      writeStateDocument(file, { ...document.payload, state: 'mystery-future-state' }, {
        kind: 'compaction-transaction',
      })
    }
    const before = session.events.map(event => structuredClone(event))
    const flush = countingFlush()
    await assert.rejects(async () => recoverSavedTransaction({
      ctx,
      session,
      txn: readTransaction(config, session.id, txnId),
      flush: flush.flush,
      config,
    }), error => (
      kind === 'unknown-state'
        ? ['CURATION_RECOVERY_REQUIRED', 'STATE_CORRUPT'].includes(error.code)
        : error.code === 'CURATION_RECOVERY_REQUIRED'
    ))
    assert.deepEqual(session.events, before)
    assert.equal(flush.calls(), 0)
    if (kind === 'unknown-state') {
      assert.throws(
        () => readTransaction(config, session.id, txnId),
        error => error.code === 'STATE_CORRUPT',
      )
    } else {
      assert.notEqual(readTransaction(config, session.id, txnId).state, 'committed')
    }
  }
})

test('failure closure is flushed before the sidecar is marked failed and failed transactions stay retryable', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-failure-order-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const order = []
  const store = {
    begin: (...args) => beginTransaction(...args),
    update: (...args) => {
      order.push(`sidecar:${args[3].state}`)
      return updateTransaction(...args)
    },
  }
  let failFlush = true
  const flush = async () => {
    order.push('flush')
    if (failFlush) return false
    return true
  }
  await assert.rejects(() => compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start: session.surface.nodes[1],
    end: session.surface.nodes[2],
    summarize: async () => { throw new Error('provider unavailable') },
    signal: new AbortController().signal,
    flush,
    flushStart: async () => {},
    transactionConfig: config,
    transactionStore: store,
  }), error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN')
  assert.deepEqual(order.slice(-1), ['flush'], 'the unconfirmed close stops before a failed sidecar is recorded')
  assert.equal(order.includes('sidecar:failed'), false)
  const [txn] = (await import('../src/compaction/transaction-store.js'))
    .listPendingTransactions(config, session.id)
  assert.equal(txn.state, 'summary_started')
  assert.equal(inspectLogTransaction(session, txn.txnId).end.data.error !== undefined, true)

  // The host still has not confirmed the close. A subsequent writer confirms
  // it and only then records the terminal failed state.
  failFlush = false
  const engine = engineFor(config, flush)
  await engine.prepareSession(session, config)
  const failed = readTransaction(config, session.id, txn.txnId)
  assert.equal(failed.state, 'failed')
  assert.equal(typeof failed.closeFlushedAt, 'string')
  assert.equal(listPendingTransactions(config, session.id).length, 0)

  // A fresh compact attempt is allowed after the retryable failure.
  const next = await compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start: session.surface.nodes[1],
    end: session.surface.nodes[2],
    summarize: async () => ({ ...summaryResult, summary: [{ type: 'text', text: 'ok' }] }),
    signal: new AbortController().signal,
    flush: async () => true,
    flushStart: async () => {},
    transactionConfig: config,
  })
  assert.equal(readTransaction(config, session.id, next.compactionId).state, 'committed')
})

test('a terminal failed sidecar with an unclosed log start is closed and flushed before retry', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-failed-open-start-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const txnId = 'txn-failed-open'
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  beginTransaction(config, {
    txnId,
    sessionId: session.id,
    kind: 'automatic',
    turn: 1,
    preconditions: {
      sessionSeq: session.seq,
      start,
      end,
      shadowedSeqs: [start, end],
      shadowedDigest: digestSpan(session, [start, end]),
    },
  })
  session.append('compaction/start', { compactionId: txnId, turn: 1 })
  // Simulate the old buggy ordering: the sidecar says failed while the log
  // still has an unclosed opening marker.
  updateTransaction(config, session.id, txnId, {
    state: 'failed',
    error: 'old unconfirmed failure',
  })
  let flushCalls = 0
  const engine = engineFor(config, async () => {
    flushCalls += 1
    return true
  })
  await engine.prepareSession(session, config)
  const log = inspectLogTransaction(session, txnId)
  assert.equal(log.end.data.error !== undefined, true)
  assert.equal(flushCalls, 1)
  assert.equal(readTransaction(config, session.id, txnId).state, 'failed')
  assert.equal(typeof readTransaction(config, session.id, txnId).recoveryClosedAt, 'string')
  assert.equal(listPendingTransactions(config, session.id).length, 0)
})

test('empty, invalid, cancelled and non-shrinking summaries become retryable failed, never uncertain', async () => {
  const cases = [
    ['empty', async () => ({ ...summaryResult, summary: [] })],
    ['invalid-block', async () => ({ ...summaryResult, summary: [{ type: 'text', text: 42 }] })],
    ['validation-error', async () => { throw new Error('schema validation failed') }],
    ['cancelled', async () => {
      const error = new Error('cancelled by caller')
      error.name = 'AbortError'
      throw error
    }],
    ['too-large', async () => ({
      ...summaryResult,
      summary: [{ type: 'text', text: 'x'.repeat(10000) }],
    })],
  ]
  for (const [name, summarize] of cases) {
    const root = mkdtempSync(path.join(os.tmpdir(), `curator-p0-invalid-${name}-`))
    const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
    const { session, ctx } = setup()
    if (name === 'too-large') ctx.tokenMeter.estimateMessage = () => 100_000
    let flushCalls = 0
    await assert.rejects(() => compactRangeDurable({
      ctx,
      session,
      agent: { session },
      start: session.surface.nodes[1],
      end: session.surface.nodes[2],
      summarize,
      signal: new AbortController().signal,
      flush: async () => { flushCalls += 1; return true },
      flushStart: async () => {},
      transactionConfig: config,
    }))
    const [txn] = listTransactions(config, session.id)
    assert.equal(txn.state, 'failed', `${name} must be a retryable failed transaction`)
    assert.equal(inspectLogTransaction(session, txn.txnId).end.data.error !== undefined, true)
    assert.equal(typeof txn.closeFlushedAt, 'string')
    const engine = engineFor(config, async () => true)
    await engine.prepareSession(session, config)
    const failed = readTransaction(config, session.id, txn.txnId)
    assert.equal(failed.state, 'failed', name)
    assert.notEqual(failed.state, 'uncertain', name)
    assert.equal(listPendingTransactions(config, session.id).length, 0, name)
    assert.equal(flushCalls >= 1, true, name)
  }
})

test('a validated summary whose sidecar write failed before publishing closes as retryable failed', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-valid-uncertain-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const store = storeWithUpdateFailure((patch) => {
    if (patch.state === 'summary_ready') throw new Error('injected summary_ready write failure')
  })
  await assert.rejects(() => compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start: session.surface.nodes[1],
    end: session.surface.nodes[2],
    summarize: async () => summaryResult,
    signal: new AbortController().signal,
    flush: async () => true,
    flushStart: async () => {},
    transactionConfig: config,
    transactionStore: store,
  }), /summary_ready write failure/)
  const [txn] = listTransactions(config, session.id)
  assert.equal(txn.state, 'failed')
  assert.equal(typeof txn.closeFlushedAt, 'string')
  assert.equal(listPendingTransactions(config, session.id).length, 0)
  const log = inspectLogTransaction(session, txn.txnId)
  assert.ok(log.end?.data?.error, 'the stale start is closed with the original diagnostic')
  const engine = engineFor(config)
  await engine.prepareSession(session, config)
  assert.equal(readTransaction(config, session.id, txn.txnId).state, 'failed')
})

test('a genuinely uncertain transaction still fails closed for operator review', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-genuinely-uncertain-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session } = setup()
  const txnId = 'txn-genuinely-uncertain'
  beginTransaction(config, {
    txnId, sessionId: session.id, kind: 'automatic', turn: 1, preconditions: {},
  })
  session.append('compaction/start', { compactionId: txnId, turn: 1 })
  updateTransaction(config, session.id, txnId, { state: 'summary_started' })
  updateTransaction(config, session.id, txnId, { state: 'uncertain' })
  const engine = engineFor(config)
  await assert.rejects(() => engine.prepareSession(session, config),
    error => error.code === 'CURATION_RECOVERY_REQUIRED')
})

test('append followed by sidecar failure still flushes and only marks committed after confirmation', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-sidecar-after-append-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  let failLanding = true
  const store = storeWithUpdateFailure((patch) => {
    if (failLanding && patch.state === 'committing' && patch.landing !== undefined) {
      failLanding = false
      throw new Error('injected sidecar write after append')
    }
  })
  let flushCalls = 0
  const flush = async () => {
    flushCalls += 1
    return true
  }
  await assert.rejects(() => compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start: session.surface.nodes[1],
    end: session.surface.nodes[2],
    summarize: async () => summaryResult,
    signal: new AbortController().signal,
    flush,
    flushStart: async () => {},
    transactionConfig: config,
    transactionStore: store,
  }), /injected sidecar write after append/)
  assert.equal(flushCalls, 1, 'append must still be followed by a host flush when sidecar writing fails')
  const [txn] = listTransactions(config, session.id)
  assert.equal(txn.state, 'committing', 'the sidecar must remain recoverable until reconciliation succeeds')
  assert.equal(inspectLogTransaction(session, txn.txnId).committed, true)
  const before = session.seq
  const engine = engineFor(config, async () => { flushCalls += 1; return true })
  await engine.prepareSession(session, config)
  assert.equal(session.seq, before, 'recovery must not append anything to an already complete log')
  assert.equal(flushCalls, 2)
  assert.equal(readTransaction(config, session.id, txn.txnId).state, 'committed')
})

for (const [name, flushFactory] of [
  ['false', () => async () => false],
  ['throws', () => async () => { throw new Error('flush exploded') }],
  ['timeout', () => () => new Promise(() => {})],
]) {
  test(`host flush ${name} after append leaves committing recoverable state until a later confirmed flush`, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), `curator-p0-flush-${name}-`))
    const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
    const { session, ctx } = setup()
    const flush = flushFactory()
    await assert.rejects(() => compactRangeDurable({
      ctx,
      session,
      agent: { session },
      start: session.surface.nodes[1],
      end: session.surface.nodes[2],
      summarize: async () => summaryResult,
      signal: new AbortController().signal,
      flush,
      flushStart: async () => {},
      transactionConfig: config,
      flushTimeoutMs: 25,
    }), error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN')
    const [txn] = listTransactions(config, session.id)
    assert.equal(txn.state, 'committing')
    assert.equal(inspectLogTransaction(session, txn.txnId).committed, true)
    const engine = engineFor(config, flush)
    await assert.rejects(() => engine.prepareSession(session, config),
      error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN')
    assert.equal(readTransaction(config, session.id, txn.txnId).state, 'committing')
    const before = session.seq
    const confirming = engineFor(config, async () => true)
    await confirming.prepareSession(session, config)
    assert.equal(session.seq, before)
    assert.equal(readTransaction(config, session.id, txn.txnId).state, 'committed')
  })
}

test('a sidecar write failure during recovery keeps the transaction pending and retries without duplication', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-sidecar-during-recovery-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const txnId = 'txn-recovery-sidecar-failure'
  const pending = pendingTransaction(session, ctx, config, txnId)
  const inputs = commitInputs(session, txnId, pending.preconditions)
  appendCommitPrefix(session, inputs, 1)
  let failedOnce = false
  const store = storeWithUpdateFailure((patch) => {
    if (patch.state === 'committed' && !failedOnce) {
      failedOnce = true
      throw new Error('injected recovery sidecar failure')
    }
  })
  let flushCalls = 0
  await assert.rejects(() => recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: async () => { flushCalls += 1; return true },
    config,
    transactionStore: store,
  }), /injected recovery sidecar failure/)
  assert.equal(flushCalls, 1)
  assert.equal(readTransaction(config, session.id, txnId).state, 'summary_ready')
  assert.deepEqual(counts(session, txnId), { summary: 1, replacement: 1, end: 1 })
  const before = session.seq
  await recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: async () => { flushCalls += 1; return true },
    config,
  })
  assert.equal(session.seq, before)
  assert.equal(flushCalls, 2)
  assert.equal(readTransaction(config, session.id, txnId).state, 'committed')
  assert.deepEqual(counts(session, txnId), { summary: 1, replacement: 1, end: 1 })
})

test('an automatic summary_ready from a crash-closed turn is downgraded to retryable failed', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-turn-mismatch-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const txnId = 'txn-turn-mismatch'
  pendingTransaction(session, ctx, config, txnId)
  // What DSH's interruptedTurnClosers appends when reopening a crashed log.
  session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  session.append('turn/start', { turn: 2 })
  const before = session.seq
  const flush = countingFlush()
  const recovered = await recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: flush.flush,
    config,
  })
  assert.equal(recovered.status, 'recovered-failed')
  assert.equal(recovered.reason, 'automatic-turn-ended-before-commit')
  assert.equal(session.seq, before + 1, 'only an error close marker is appended')
  assert.equal(flush.calls(), 1)
  const txn = readTransaction(config, session.id, txnId)
  assert.equal(txn.state, 'failed')
  assert.equal(typeof txn.closeFlushedAt, 'string')
  const log = inspectLogTransaction(session, txnId)
  assert.equal(log.summary, undefined)
  assert.equal(log.replacement, undefined)
  assert.ok(log.end?.data?.error)
  const engine = engineFor(config)
  await engine.prepareSession(session, config)
})

test('a failed flush while downgrading a stale automatic summary resumes without a duplicate close', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-turn-downgrade-retry-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const txnId = 'txn-turn-downgrade-retry'
  pendingTransaction(session, ctx, config, txnId)
  session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  const failedFlush = countingFlush(async () => false)
  await assert.rejects(() => recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: failedFlush.flush,
    config,
  }), error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN')
  assert.equal(readTransaction(config, session.id, txnId).state, 'summary_ready')
  assert.equal(counts(session, txnId).end, 1)
  const retryFlush = countingFlush()
  const recovered = await recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: retryFlush.flush,
    config,
  })
  assert.equal(recovered.status, 'recovered-failed')
  assert.equal(retryFlush.calls(), 1)
  assert.equal(counts(session, txnId).end, 1, 'the already-appended close marker is not duplicated')
  assert.equal(readTransaction(config, session.id, txnId).state, 'failed')
})

test('recovery remeasures the selected span with the current header and rejects a no-longer-shrinking image offload', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-reprice-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx, tokens } = setup()
  const txnId = 'txn-reprice'
  const pending = pendingTransaction(session, ctx, config, txnId)
  const inputs = commitInputs(session, txnId, pending.preconditions)
  // The offload precedes the durable summary, keeping summary as the last log
  // event so recovery may still append its adjacent replacement.
  session.append('image/offload', {
    targets: [{ seq: pending.start, imageIndexes: [0] }],
  })
  appendCommitPrefix(session, inputs, 1) // summary persisted, no replacement yet
  // Current pricing drops the shadowed message below the framed checkpoint.
  tokens.set(pending.start, 1)
  tokens.set(pending.end, 1)
  ctx.tokenMeter.estimateMessage = () => 10
  let seenHeader
  const originalMeasure = ctx.tokenMeter.measure
  ctx.tokenMeter.measure = (current, header) => {
    seenHeader = header
    return originalMeasure(current, header)
  }
  const before = session.seq
  const flush = countingFlush()
  await assert.rejects(() => recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: flush.flush,
    config,
    header: session.requestHeader(),
  }), error => error.code === 'CURATION_RECOVERY_REQUIRED' && /shrink/.test(error.message))
  assert.equal(session.seq, before)
  assert.equal(flush.calls(), 0)
  assert.deepEqual(seenHeader, session.requestHeader())
  assert.equal(inspectLogTransaction(session, txnId).replacement, undefined)
  assert.equal(readTransaction(config, session.id, txnId).state, 'summary_ready')
})

test('recovery clearing staged notes after a confirmed commit', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-staging-cleanup-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const key = stagingKey({
    sessionId: session.id,
    target: { provider: 'p', model: 'm' },
    messages: [],
    tools: [],
    instruction: 'test',
    budgets: {},
  })
  const result = { ...summaryResult, meta: { stageKey: key } }
  const txnId = 'txn-staging-cleanup'
  pendingTransaction(session, ctx, config, txnId, result)
  saveStagingNotes(config, session.id, key, ['staged note'], 1)
  assert.equal(loadStagingNotes(config, session.id, key).notes.length, 1)
  await recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: async () => true,
    config,
  })
  assert.equal(loadStagingNotes(config, session.id, key).notes.length, 0)
})

test('a non-finite route token total cannot bypass the checkpoint shrink guard', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-nonfinite-shrink-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session } = setup()
  const end = session.surface.nodes[2]
  const ctx = {
    tokenMeter: {
      measure() {
        return {
          totalTokens: Infinity,
          nodes: session.surface.nodes.map(seq => ({
            seq, tokens: seq === end ? Infinity : 1, heuristicTokens: 1,
          })),
        }
      },
      estimateMessage() {
        return 5
      },
    },
  }
  await assert.rejects(() => compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start: session.surface.nodes[1],
    end,
    summarize: async () => ({ ...summaryResult, summary: [{ type: 'text', text: 'ok' }] }),
    signal: new AbortController().signal,
    flush: async () => true,
    flushStart: async () => {},
    transactionConfig: config,
  }), /summary is not smaller than the shadowed content/)
  const [txn] = listTransactions(config, session.id)
  assert.equal(txn.state, 'failed', 'an unmeasurable shadowed total must fail closed, not commit')
})

test('a failed terminal sidecar write keeps the original compaction error', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-failed-write-nested-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const store = {
    begin: (...args) => beginTransaction(...args),
    update: (...args) => {
      if (args[3].state === 'failed') throw new Error('sidecar directory is read-only')
      return updateTransaction(...args)
    },
  }
  const summaryError = new Error('provider unavailable')
  let thrown
  try {
    await compactRangeDurable({
      ctx,
      session,
      agent: { session },
      start: session.surface.nodes[1],
      end: session.surface.nodes[2],
      summarize: async () => { throw summaryError },
      signal: new AbortController().signal,
      flush: async () => true,
      flushStart: async () => {},
      transactionConfig: config,
      transactionStore: store,
    })
  } catch (error) {
    thrown = error
  }
  assert.equal(thrown, summaryError, 'the secondary store failure must not replace the original error')
  assert.equal(thrown.transactionStoreWarnings.length, 1)
  assert.match(thrown.transactionStoreWarnings[0].message, /failed transaction state could not be recorded/)
  // The close marker landed, so the record stays summary_started for recovery
  // instead of being silently downgraded or lost.
  const [txn] = listPendingTransactions(config, session.id)
  assert.equal(txn.state, 'summary_started')
  assert.equal(inspectLogTransaction(session, txn.txnId).end.data.error !== undefined, true)
})

test('an unreadable compaction log keeps the original failure and writes no terminal state', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-unreadable-log-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  let unreadable = false
  const eventAt = session.eventAt.bind(session)
  session.eventAt = seq => {
    if (unreadable) throw new Error('log unreadable')
    return eventAt(seq)
  }
  const summaryError = new Error('provider unavailable')
  let thrown
  try {
    await compactRangeDurable({
      ctx,
      session,
      agent: { session },
      start: session.surface.nodes[1],
      end: session.surface.nodes[2],
      summarize: async () => {
        unreadable = true
        throw summaryError
      },
      signal: new AbortController().signal,
      flush: async () => true,
      flushStart: async () => {},
      transactionConfig: config,
    })
  } catch (error) {
    thrown = error
  }
  unreadable = false
  assert.equal(thrown, summaryError, 'an unreadable log must not replace the original error')
  assert.equal(thrown.transactionStoreWarnings.length, 1)
  assert.match(thrown.transactionStoreWarnings[0].message, /could not be inspected/)
  // Without proof of the log shape, appending a close marker or publishing a
  // terminal sidecar could contradict a landed batch; recovery must reconcile.
  const [txn] = listPendingTransactions(config, session.id)
  assert.equal(txn.state, 'summary_started')
  assert.equal(inspectLogTransaction(session, txn.txnId).end, undefined)
})

test('terminal retention prunes only old valid terminal records and isolates corrupt or newer evidence with warnings', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-retention-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const sessionId = 'session-retention'
  const now = Date.parse('2026-12-17T12:00:00.000Z')
  const old = new Date(now - 45 * 24 * 60 * 60 * 1000).toISOString()
  const newer = new Date(now - 60 * 1000).toISOString()
  for (let index = 0; index < 10; index += 1) {
    const id = `old-${index}`
    beginTransaction(config, {
      txnId: id,
      sessionId,
      kind: 'automatic',
      turn: 1,
      preconditions: {},
      createdAt: old,
      updatedAt: old,
    })
    updateTransaction(config, sessionId, id, { state: 'committed' })
    // Preserve the old timestamp for deterministic retention.
    const raw = readStateDocument(transactionFile(config, sessionId, id), {
      kind: 'compaction-transaction',
    })
    writeStateDocument(transactionFile(config, sessionId, id), {
      ...raw.payload,
      updatedAt: old,
      committedAt: old,
    }, { kind: 'compaction-transaction' })
  }
  const recentId = 'recent-valid'
  beginTransaction(config, {
    txnId: recentId, sessionId, kind: 'automatic', turn: 1, preconditions: {},
  })
  updateTransaction(config, sessionId, recentId, { state: 'failed' })

  const corruptFile = transactionFile(config, sessionId, 'corrupt-terminal')
  writeStateDocument(corruptFile, {
    version: 2, txnId: 'corrupt-terminal', sessionId, state: 'committed', createdAt: old, updatedAt: old,
  }, { kind: 'compaction-transaction' })
  const corruptBytes = `corrupt:${Date.now()}`
  // Corrupt a terminal record's checksum in place; it must be reported and preserved.
  const corruptDocument = readStateDocument(corruptFile, { kind: 'compaction-transaction' }).document
  corruptDocument.integrity = '0'.repeat(64)
  // writeStateDocument cannot write arbitrary invalid bytes, so use the fs API directly.
  writeFileSync(corruptFile, `${JSON.stringify(corruptDocument)}\n`, 'utf8')
  const corruptBefore = readFsFileSync(corruptFile, 'utf8')

  const newerFile = transactionFile(config, sessionId, 'newer-terminal')
  const newerPayload = {
    version: 2, txnId: 'newer-terminal', sessionId, state: 'failed', createdAt: old, updatedAt: old,
  }
  writeFileSync(newerFile, `${JSON.stringify({
    format: 'dsh-context-curator/state',
    kind: 'compaction-transaction',
    schemaVersion: 999,
    createdAt: old,
    payload: newerPayload,
    integrity: 'future',
  })}\n`, 'utf8')
  const newerBefore = readFsFileSync(newerFile, 'utf8')

  const removed = pruneTerminalTransactions(config, sessionId, {
    now,
    keep: 3,
    maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  })
  assert.equal(removed.length, 7)
  assert.equal(existsSync(transactionFile(config, sessionId, 'old-0')), false)
  assert.equal(existsSync(transactionFile(config, sessionId, 'old-6')), false)
  assert.equal(existsSync(transactionFile(config, sessionId, 'old-7')), true)
  assert.equal(existsSync(transactionFile(config, sessionId, 'old-8')), true)
  assert.equal(existsSync(transactionFile(config, sessionId, 'old-9')), true)
  assert.equal(existsSync(transactionFile(config, sessionId, recentId)), true)
  assert.equal(readFsFileSync(corruptFile, 'utf8'), corruptBefore, 'corrupt evidence is preserved')
  assert.equal(readFsFileSync(newerFile, 'utf8'), newerBefore, 'newer evidence is preserved')
  assert.ok(removed.warnings.some(warning => warning.message.includes('corrupt-terminal')))
  assert.ok(removed.warnings.some(warning => warning.message.includes('newer-terminal')))
  // Neither corrupt nor newer raw JSON may be classified as terminal and
  // skipped; reading the transaction set fails closed for operator review.
  assert.throws(() => listTransactions(config, sessionId),
    error => error?.code === 'CURATION_RECOVERY_REQUIRED' || error?.code === 'CURATION_STATE_NEWER')
})

test('a stale automatic summary prefix is downgraded to a retryable failure and the session compacts again', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-residual-summary-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const txnId = 'txn-residual-summary'
  const pending = pendingTransaction(session, ctx, config, txnId)
  const inputs = commitInputs(session, txnId, pending.preconditions)
  // A crash can leave the legal prefix "summary landed, replacement missing".
  appendCommitPrefix(session, inputs, 1)
  updateTransaction(config, session.id, txnId, { state: 'committing' })
  // DSH closes an interrupted turn when it reopens the crashed log.
  session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  session.append('turn/start', { turn: 2 })
  const before = session.seq
  const flush = countingFlush()
  const recovered = await recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: flush.flush,
    config,
  })
  assert.equal(recovered.status, 'recovered-failed')
  assert.equal(recovered.reason, 'automatic-turn-ended-before-commit')
  assert.equal(session.seq, before + 1, 'only an error close marker is appended')
  assert.equal(flush.calls(), 1)
  const txn = readTransaction(config, session.id, txnId)
  assert.equal(txn.state, 'failed')
  assert.equal(typeof txn.closeFlushedAt, 'string')
  assert.equal(txn.residualSummary.kind, 'uncommitted')
  const log = inspectLogTransaction(session, txnId)
  assert.equal(log.summary.data.summary[0].text, 'condensed from sidecar')
  assert.equal(log.replacement, undefined, 'the surface was never replaced')
  assert.match(log.end.data.error, /downgraded a stale automatic checkpoint/)
  assert.deepEqual(counts(session, txnId), { summary: 1, replacement: 0, end: 1 })

  // The residual summary is log-only evidence; it must not wedge recovery or
  // the next automatic checkpoint on the same session.
  const engine = engineFor(config)
  await engine.prepareSession(session, config)
  const next = await compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start: session.surface.nodes[1],
    end: session.surface.nodes[2],
    summarize: async () => summaryResult,
    signal: new AbortController().signal,
    flush: async () => true,
    flushStart: async () => {},
    transactionConfig: config,
  })
  assert.notEqual(next.compactionId, txnId)
  assert.equal(readTransaction(config, session.id, next.compactionId).state, 'committed')
  assert.equal(inspectLogTransaction(session, next.compactionId).committed, true)
})

test('a stale automatic summary prefix contradicting its sidecar is never downgraded silently', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-residual-summary-mismatch-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const txnId = 'txn-residual-summary-mismatch'
  const pending = pendingTransaction(session, ctx, config, txnId)
  const inputs = commitInputs(session, txnId, pending.preconditions)
  appendCommitPrefix(session, inputs, 1)
  updateTransaction(config, session.id, txnId, { state: 'committing' })
  session.events.at(-1).data.summary[0].text = 'forged residual summary'
  session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  session.append('turn/start', { turn: 2 })
  const before = session.seq
  const flush = countingFlush()
  await assert.rejects(() => recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: flush.flush,
    config,
  }), error => error.code === 'CURATION_RECOVERY_REQUIRED'
    && /residual summary event contradicts/.test(error.message))
  assert.equal(session.seq, before, 'contradictory evidence is never closed or replaced')
  assert.equal(flush.calls(), 0)
  const untouched = readTransaction(config, session.id, txnId)
  assert.equal(untouched.state, 'committing')
  assert.equal(untouched.residualSummary, undefined)
})

test('a secondary close-marker flush failure keeps the original compaction error as its cause', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-secondary-flush-cause-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const summaryError = new Error('provider unavailable while summarizing')
  let thrown
  try {
    await compactRangeDurable({
      ctx,
      session,
      agent: { session },
      start: session.surface.nodes[1],
      end: session.surface.nodes[2],
      summarize: async () => { throw summaryError },
      signal: new AbortController().signal,
      flush: async () => false,
      flushStart: async () => {},
      transactionConfig: config,
    })
  } catch (error) {
    thrown = error
  }
  assert.notEqual(thrown, summaryError)
  assert.equal(thrown.code, 'CURATION_PERSISTENCE_UNCERTAIN')
  assert.equal(thrown.cause, summaryError, 'the original failure stays in the cause chain')
  assert.match(thrown.message, /provider unavailable while summarizing/)
  assert.match(thrown.message, /did not confirm/)
  const [txn] = listPendingTransactions(config, session.id)
  assert.equal(txn.state, 'summary_started', 'the unconfirmed close is still a recovery decision')
})

test('a secondary flush failure after a landed batch keeps the sidecar write error as its cause', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-p0-secondary-flush-landed-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const sidecarError = new Error('sidecar directory vanished after the batch landed')
  const store = {
    begin: (...args) => beginTransaction(...args),
    update: (...args) => {
      const patch = args[3]
      if (patch.state === 'committing' && patch.landing !== undefined) throw sidecarError
      return updateTransaction(...args)
    },
  }
  let thrown
  try {
    await compactRangeDurable({
      ctx,
      session,
      agent: { session },
      start: session.surface.nodes[1],
      end: session.surface.nodes[2],
      summarize: async () => summaryResult,
      signal: new AbortController().signal,
      flush: async () => false,
      flushStart: async () => {},
      transactionConfig: config,
      transactionStore: store,
    })
  } catch (error) {
    thrown = error
  }
  assert.notEqual(thrown, sidecarError)
  assert.equal(thrown.code, 'CURATION_PERSISTENCE_UNCERTAIN')
  assert.equal(thrown.cause, sidecarError, 'the batch/append failure stays in the cause chain')
  assert.match(thrown.message, /sidecar directory vanished after the batch landed/)
  assert.match(thrown.message, /did not confirm/)
  const [pending] = listPendingTransactions(config, session.id)
  assert.equal(pending.state, 'committing', 'the landed batch still awaits a confirmed flush')
})

for (const state of ['intent', 'summary_started']) {
  test(`a residual summary beside a ${state} sidecar is downgraded instead of failing every turn`, async () => {
    const config = resolveConfig({
      stateDir: mkdtempSync(path.join(os.tmpdir(), `curator-residual-${state}-`)),
      memory: { enabled: false },
    })
    const txnId = `txn-residual-${state}`
    const { session, ctx, start, end } = residualSummaryPrefix(config, { txnId, state })
    // DSH closes the crashed lifecycle when it reopens the log.
    session.append('session/end-seed', {})
    const surfaceBefore = [...session.surface.nodes]
    const engine = engineFor(config)
    await engine.prepareSession(session, config)
    const txn = readTransaction(config, session.id, txnId)
    assert.equal(txn.state, 'failed', 'the wedged prefix becomes a terminal, retryable failure')
    assert.equal(txn.reason, 'automatic-turn-ended-before-commit')
    assert.equal(txn.residualSummary.kind, 'uncommitted')
    assert.equal(typeof txn.closeFlushedAt, 'string')
    const log = inspectLogTransaction(session, txnId)
    assert.equal(log.replacement, undefined, 'nothing was published as a checkpoint')
    assert.match(log.end.data.error, /downgraded a stale automatic checkpoint before surface replacement/)
    assert.deepEqual(session.surface.nodes, surfaceBefore, 'the surface was never touched')
    assert.equal(listPendingTransactions(config, session.id).length, 0,
      'no pending transaction is left behind')
    // The next turn must not fail again: recovery is idempotent.
    await engine.prepareSession(session, config)
    assert.equal(readTransaction(config, session.id, txnId).state, 'failed')
    // The same range may be compacted for real now that the prefix is closed.
    const result = await compactRangeDurable({
      ctx,
      session,
      agent: { session },
      start,
      end,
      summarize: async () => summaryResult,
      signal: new AbortController().signal,
      flush: async () => true,
      flushStart: async () => {},
      transactionConfig: config,
    })
    assert.equal(typeof result.summarySeq, 'number', 'a new checkpoint commits normally')
    // A terminal record past its retention window is prunable evidence.
    const pruned = pruneTerminalTransactions(config, session.id, {
      now: Date.now() + 31 * 24 * 60 * 60 * 1000,
      keep: 0,
    })
    assert.equal(pruned.includes(txnId), true, 'the downgraded transaction can be pruned')
  })
}

test('a residual manual checkpoint from a previous lifecycle is downgraded with its own reason', async () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-residual-manual-')),
    memory: { enabled: false },
  })
  const txnId = 'txn-manual-rollover'
  const sourceCommandId = 'manual-command-rollover'
  const { session, ctx } = residualSummaryPrefix(config, {
    txnId,
    state: 'committing',
    kind: 'manual',
    sourceCommandId,
  })
  const surfaceBefore = [...session.surface.nodes]
  session.append('session/end-seed', {})
  const engine = engineFor(config)
  await engine.prepareSession(session, config)
  const txn = readTransaction(config, session.id, txnId)
  assert.equal(txn.state, 'failed')
  assert.equal(txn.reason, 'manual-checkpoint-rollover-before-commit',
    'the manual downgrade records its own explicit reason')
  assert.equal(txn.residualSummary.kind, 'uncommitted')
  const log = inspectLogTransaction(session, txnId)
  assert.equal(log.replacement, undefined)
  assert.match(log.end.data.error,
    /downgraded a manual checkpoint from a previous session lifecycle before surface replacement/)
  assert.deepEqual(session.surface.nodes, surfaceBefore)
  assert.equal(listPendingTransactions(config, session.id).length, 0)
  // Repeating the pre-step must stay a no-op rather than failing forever.
  await engine.prepareSession(session, config)
  assert.equal(readTransaction(config, session.id, txnId).state, 'failed')
  const pruned = pruneTerminalTransactions(config, session.id, {
    now: Date.now() + 31 * 24 * 60 * 60 * 1000,
    keep: 0,
  })
  assert.equal(pruned.includes(txnId), true)
})

test('a residual summary that contradicts the frozen range is never downgraded', async () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-residual-forged-')),
    memory: { enabled: false },
  })
  const txnId = 'txn-residual-forged'
  const { session, ctx } = residualSummaryPrefix(config, { txnId, state: 'summary_started' })
  // Only the recomputable fields can be validated without the private summary
  // result, so a tampered provenance must still fail closed.
  const summaryEvent = session.events.at(-1)
  summaryEvent.data.provenance = {
    ...summaryEvent.data.provenance,
    sourceDigest: '0'.repeat(64),
  }
  session.append('session/end-seed', {})
  const before = session.seq
  let flushCalls = 0
  await assert.rejects(recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: async () => { flushCalls += 1; return true },
    config,
  }), error => error.code === 'CURATION_RECOVERY_REQUIRED'
    && /residual summary provenance does not match/.test(error.message))
  assert.equal(session.seq, before, 'no marker is appended for contradictory evidence')
  assert.equal(flushCalls, 0)
  assert.equal(readTransaction(config, session.id, txnId).state, 'summary_started')
})

test('a residual summary still inside its own lifecycle stays fail-closed', async () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-residual-live-')),
    memory: { enabled: false },
  })
  const txnId = 'txn-residual-live'
  const { session, ctx } = residualSummaryPrefix(config, { txnId, state: 'summary_started' })
  const before = session.seq
  await assert.rejects(recoverSavedTransaction({
    ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: async () => true,
    config,
  }), error => error.code === 'CURATION_RECOVERY_REQUIRED'
    && /summary_started" is not recoverable automatically/.test(error.message))
  assert.equal(session.seq, before, 'a live lifecycle is never downgraded')
  assert.equal(readTransaction(config, session.id, txnId).state, 'summary_started')
})

test('a secondary flush failure wraps the host error instead of rewriting it', async () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-secondary-flush-')),
    memory: { enabled: false },
  })
  const { session, ctx } = setup()
  const sidecarError = new Error('sidecar directory vanished after the batch landed')
  // A frozen host error proves the curator never mutates host-owned objects.
  const hostError = Object.freeze(Object.assign(
    new Error('host storage rejected the flush'),
    { code: 'EIO' },
  ))
  const store = {
    begin: (...args) => beginTransaction(...args),
    update: (...args) => {
      const patch = args[3]
      if (patch.state === 'committing' && patch.landing !== undefined) throw sidecarError
      return updateTransaction(...args)
    },
  }
  let thrown
  try {
    await compactRangeDurable({
      ctx,
      session,
      agent: { session },
      start: session.surface.nodes[1],
      end: session.surface.nodes[2],
      summarize: async () => summaryResult,
      signal: new AbortController().signal,
      flush: async () => { throw hostError },
      flushStart: async () => {},
      transactionConfig: config,
      transactionStore: store,
    })
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown instanceof Error)
  assert.notEqual(thrown, hostError, 'the host error is never the thrown error object')
  assert.notEqual(thrown, sidecarError)
  assert.equal(thrown.code, 'CURATION_PERSISTENCE_UNCERTAIN')
  assert.equal(thrown.hostCode, 'EIO', 'the raw host code stays visible as host evidence')
  assert.equal(thrown.cause, sidecarError, 'the original failure stays in the cause chain')
  assert.equal(thrown.flushFailure, hostError, 'the untouched flush error stays addressable')
  assert.match(thrown.message, /sidecar directory vanished after the batch landed/)
  assert.match(thrown.message, /host storage rejected the flush/)
  assert.equal(Object.hasOwn(hostError, 'cause'), false, 'the host error gained no cause property')
  assert.equal(hostError.message, 'host storage rejected the flush', 'the host message is untouched')
})

for (const state of ['intent', 'summary_started', 'summary_ready']) {
  test(`a complete published checkpoint beside a ${state} sidecar is reconciled forward, not fatal`, async () => {
    const config = resolveConfig({
      stateDir: mkdtempSync(path.join(os.tmpdir(), `curator-forward-${state}-`)),
      memory: { enabled: false },
    })
    const txnId = `txn-forward-${state}`
    const { session } = completePublishedCheckpoint(config, { txnId, state })
    // The log was reopened by a later session lifecycle: every later pre-step
    // used to fail here forever.
    session.append('session/end-seed', {})
    const surfaceBefore = [...session.surface.nodes]
    const engine = engineFor(config)
    const seqBefore = session.seq
    await engine.prepareSession(session, config)
    const txn = readTransaction(config, session.id, txnId)
    assert.equal(txn.state, 'committed', 'the log authority proves the checkpoint landed')
    assert.equal(txn.reconciledFromLog, true)
    assert.equal(txn.landing.startSeq,
      inspectLogTransaction(session, txnId).start.seq, 'the landing names the published start marker')
    assert.equal(txn.landing.startSeq < txn.landing.summarySeq, true)
    assert.equal(txn.landing.summarySeq < txn.landing.endSeq, true)
    assert.equal(inspectLogTransaction(session, txnId).committed, true)
    assert.equal(session.seq, seqBefore, 'reconcile-forward appends nothing')
    assert.deepEqual(session.surface.nodes, surfaceBefore, 'the published surface is untouched')
    // Idempotent: a repeated pre-step neither appends nor rewrites the sidecar.
    await engine.prepareSession(session, config)
    assert.equal(session.seq, seqBefore)
    assert.equal(readTransaction(config, session.id, txnId).state, 'committed')
    assert.equal(readTransaction(config, session.id, txnId).revision,
      txn.revision, 'no sidecar revision is written twice')
    assert.equal(listPendingTransactions(config, session.id).length, 0)
    const pruned = pruneTerminalTransactions(config, session.id, {
      now: Date.now() + 31 * 24 * 60 * 60 * 1000,
      keep: 0,
    })
    assert.equal(pruned.includes(txnId), true, 'the reconciled transaction is prunable')
  })
}

test('a complete published manual checkpoint behind a summary_started sidecar is reconciled forward', async () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-forward-manual-')),
    memory: { enabled: false },
  })
  const txnId = 'txn-forward-manual'
  const sourceCommandId = 'manual-command-forward'
  const { session } = completePublishedCheckpoint(config, {
    txnId,
    state: 'summary_started',
    kind: 'manual',
    sourceCommandId,
  })
  session.append('session/end-seed', {})
  const engine = engineFor(config)
  await engine.prepareSession(session, config)
  const txn = readTransaction(config, session.id, txnId)
  assert.equal(txn.state, 'committed')
  assert.equal(txn.reconciledFromLog, true)
  assert.equal(txn.landing.endSeq, session.seq - 2, 'the close marker is the second-to-last event')
})

test('a replacement attributed to another compaction id is never reconciled forward', async () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-forward-foreign-')),
    memory: { enabled: false },
  })
  const txnId = 'txn-forward-foreign'
  const { session } = completePublishedCheckpoint(config, { txnId, state: 'summary_started' })
  const replacement = session.events.find(event => event.type === 'user/message'
    && event.data?.source?.kind === 'compact-checkpoint')
  replacement.data.source.compactionId = 'some-other-compaction'
  session.append('session/end-seed', {})
  const seqBefore = session.seq
  const engine = engineFor(config)
  let flushCalls = 0
  engine.ctx.sessions = { async flush() { flushCalls += 1; return true } }
  await assert.rejects(() => engine.prepareSession(session, config),
    error => error.code === 'CURATION_RECOVERY_REQUIRED'
      && /is not recoverable automatically|successful compaction end exists without its replacement event/
        .test(error.message))
  assert.equal(session.seq, seqBefore, 'contradictory evidence is never published')
  assert.equal(flushCalls, 0)
  assert.equal(readTransaction(config, session.id, txnId).state, 'summary_started')
})

test('an out-of-order checkpoint log is never reconciled forward', async () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-forward-order-')),
    memory: { enabled: false },
  })
  const txnId = 'txn-forward-order'
  const { session, inputs } = completePublishedCheckpoint(config, { txnId, state: 'intent' })
  // Move the closing marker before the replacement: all four markers exist but
  // the lifecycle is not ordered as the commit writes it.
  session.events.splice(session.events.length - 2, 2, session.events.at(-1), session.events.at(-2))
  session.events.forEach((event, index) => { event.seq = index })
  session.append('session/end-seed', {})
  const seqBefore = session.seq
  const engine = engineFor(config)
  let flushCalls = 0
  engine.ctx.sessions = { async flush() { flushCalls += 1; return true } }
  await assert.rejects(() => recoverSavedTransaction({
    ctx: engine.ctx,
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: async () => { flushCalls += 1; return true },
    config,
  }), error => error.code === 'CURATION_RECOVERY_REQUIRED'
    && /out of order or contradictory|not adjacent/.test(error.message))
  assert.equal(session.seq, seqBefore)
  assert.equal(flushCalls, 0)
  assert.equal(readTransaction(config, session.id, txnId).state, 'intent')
  assert.equal(inputs.length, 3)
})

test('a published checkpoint without its closing marker stays fail-closed', async () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-forward-noend-')),
    memory: { enabled: false },
  })
  const txnId = 'txn-forward-noend'
  const { session, inputs } = residualSummaryPrefix(config, { txnId, state: 'summary_started' })
  // The replacement landed but the closing marker never did.
  session.append(inputs[1][0], inputs[1][1], inputs[1][2])
  session.append('session/end-seed', {})
  const seqBefore = session.seq
  const engine = engineFor(config)
  await assert.rejects(() => engine.prepareSession(session, config),
    error => error.code === 'CURATION_RECOVERY_REQUIRED'
      && /is not recoverable automatically/.test(error.message))
  assert.equal(session.seq, seqBefore, 'the missing close marker is never fabricated')
  assert.equal(readTransaction(config, session.id, txnId).state, 'summary_started')
})

test('reconcile-forward refuses to promote a view without landing coordinates', () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-forward-store-')),
    memory: { enabled: false },
  })
  const sessionId = 'forward-store-session'
  const txnId = 'txn-forward-store'
  beginTransaction(config, { txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {} })
  updateTransaction(config, sessionId, txnId, { state: 'summary_started' })
  for (const landing of [
    undefined,
    { startSeq: 5, summarySeq: 4, endSeq: 6, shadowedSeqs: [1, 2] },
    { startSeq: 4, summarySeq: 5, endSeq: 6, shadowedSeqs: [] },
    { startSeq: 4, summarySeq: 5, endSeq: 6, shadowedSeqs: ['1'] },
  ]) {
    assert.throws(() => updateTransaction(config, sessionId, txnId, {
      state: 'committed',
      landing,
      reconciledFromLog: true,
    }, { reconcileFromLog: true }), error => error.code === 'CURATION_RECOVERY_REQUIRED')
    assert.equal(readTransaction(config, sessionId, txnId).state, 'summary_started')
  }
  // Without the explicit option the stored view still cannot jump forward.
  assert.throws(() => updateTransaction(config, sessionId, txnId, {
    state: 'committed',
    landing: { startSeq: 4, summarySeq: 5, endSeq: 6, shadowedSeqs: [1, 2] },
    reconciledFromLog: true,
  }), error => error.code === 'CURATION_RECOVERY_REQUIRED')
  const promoted = updateTransaction(config, sessionId, txnId, {
    state: 'committed',
    landing: { startSeq: 4, summarySeq: 5, endSeq: 6, shadowedSeqs: [1, 2] },
    reconciledFromLog: true,
  }, { reconcileFromLog: true })
  assert.equal(promoted.state, 'committed')
})

test('a failed sidecar beside a complete published log is reconciled forward and loses its residual trace', async () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-forward-failed-')),
    memory: { enabled: false },
  })
  const txnId = 'txn-forward-failed'
  const { session } = completePublishedCheckpoint(config, { txnId, state: 'summary_started' })
  const published = inspectLogTransaction(session, txnId)
  // The sidecar recorded a failure after the whole batch had already landed,
  // including a downgrade trace that claims the summary was never published.
  updateTransaction(config, session.id, txnId, {
    state: 'failed',
    reason: 'commit-flush-unconfirmed',
    error: 'curator could not confirm the batch flush',
    failedAt: new Date().toISOString(),
    residualSummary: { kind: 'uncommitted', summarySeq: Number(published.summary.seq) },
  })
  assert.equal(readTransaction(config, session.id, txnId).state, 'failed')
  session.append('session/end-seed', {})
  const surfaceBefore = [...session.surface.nodes]
  const engine = engineFor(config)
  const seqBefore = session.seq
  const revisionBefore = readTransaction(config, session.id, txnId).revision
  await engine.prepareSession(session, config)
  const txn = readTransaction(config, session.id, txnId)
  assert.equal(txn.state, 'committed', 'the published log overturns the unconfirmed failure')
  assert.equal(txn.reconciledFromLog, true)
  assert.equal(txn.reconciledFromState, 'failed')
  assert.equal(txn.landing.summarySeq, Number(published.summary.seq))
  assert.equal(txn.residualSummary, undefined, 'the degradation trace is cleared')
  assert.equal(txn.reason, 'commit-flush-unconfirmed', 'the earlier decision stays auditable')
  assert.equal(session.seq, seqBefore, 'reconcile-forward appends nothing')
  assert.deepEqual(session.surface.nodes, surfaceBefore)
  // Idempotent and terminal: a repeated pre-step writes nothing new.
  await engine.prepareSession(session, config)
  assert.equal(session.seq, seqBefore)
  assert.equal(readTransaction(config, session.id, txnId).revision, revisionBefore + 1)
  assert.equal(readTransaction(config, session.id, txnId).residualSummary, undefined)
  const pruned = pruneTerminalTransactions(config, session.id, {
    now: Date.now() + 31 * 24 * 60 * 60 * 1000,
    keep: 0,
  })
  assert.equal(pruned.includes(txnId), true, 'the reconciled transaction is prunable')
})

test('a failed sidecar beside an incomplete log still needs an operator', async () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-forward-failed-short-')),
    memory: { enabled: false },
  })
  const txnId = 'txn-forward-failed-short'
  const { session } = completePublishedCheckpoint(config, { txnId, state: 'summary_started' })
  // The closing marker never landed, so the log is not a complete publication.
  session.events.pop()
  updateTransaction(config, session.id, txnId, {
    state: 'failed',
    reason: 'commit-flush-unconfirmed',
  })
  session.append('session/end-seed', {})
  const seqBefore = session.seq
  const engine = engineFor(config)
  await assert.rejects(() => engine.prepareSession(session, config),
    error => error.code === 'CURATION_RECOVERY_REQUIRED'
      && /contradicting its failed sidecar/.test(error.message))
  assert.equal(session.seq, seqBefore, 'an incomplete log is never closed or published')
  assert.equal(readTransaction(config, session.id, txnId).state, 'failed')
})

test('reconcile-forward also gates a failed record behind the landing evidence', () => {
  const config = resolveConfig({
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-forward-failed-store-')),
    memory: { enabled: false },
  })
  const sessionId = 'forward-failed-store-session'
  const txnId = 'txn-forward-failed-store'
  beginTransaction(config, { txnId, sessionId, kind: 'automatic', turn: 1, preconditions: {} })
  updateTransaction(config, sessionId, txnId, { state: 'summary_started' })
  updateTransaction(config, sessionId, txnId, { state: 'failed' })
  const landing = { startSeq: 4, summarySeq: 5, endSeq: 6, shadowedSeqs: [1, 2] }
  // No explicit option: a terminal record never jumps forward by accident.
  assert.throws(() => updateTransaction(config, sessionId, txnId, {
    state: 'committed', landing, reconciledFromLog: true,
  }), error => error.code === 'CURATION_RECOVERY_REQUIRED')
  // Explicit option but no landing evidence is refused too.
  assert.throws(() => updateTransaction(config, sessionId, txnId, {
    state: 'committed',
  }, { reconcileFromLog: true }), error => error.code === 'CURATION_RECOVERY_REQUIRED')
  assert.equal(readTransaction(config, sessionId, txnId).state, 'failed')
  const promoted = updateTransaction(config, sessionId, txnId, {
    state: 'committed', landing, reconciledFromLog: true,
  }, { reconcileFromLog: true })
  assert.equal(promoted.state, 'committed')
  assert.equal(promoted.landing.summarySeq, 5)
})
