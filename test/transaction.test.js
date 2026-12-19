import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage as derive } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { resolveConfig } from '../src/runtime/config.js'
import {
  compactRangeDurable,
  inspectLogTransaction,
  recoverSavedTransaction,
} from '../src/compaction/coordinator.js'
import {
  beginTransaction,
  readTransaction,
  updateTransaction,
} from '../src/compaction/transaction-store.js'
import { CuratorEngine } from '../src/compaction/engine.js'
import { imageOffloadProjection } from '../src/compaction/image-recovery.js'

class FakeSession {
  constructor() {
    this.id = 'transaction-sidecar-session'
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

function setup(session = new FakeSession()) {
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
      measure(current) {
        return {
          totalTokens: current.surface.nodes.reduce((sum, seq) => sum + (tokens.get(seq) ?? 5), 0),
          nodes: current.surface.nodes.map(seq => ({ seq, tokens: tokens.get(seq) ?? 5, heuristicTokens: tokens.get(seq) ?? 5 })),
        }
      },
      estimateMessage() { return 5 },
    },
  }
  return { session, ctx }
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

function engineFor(config) {
  const engine = Object.create(CuratorEngine.prototype)
  engine.initialConfig = config
  engine.defaults = resolveConfig({})
  engine.modelInfo = new Map()
  engine.log = () => {}
  engine.unsettledCommits = new WeakSet()
  engine.sessionHealth = new Map()
  engine.ctx = {
    get() { return undefined },
    tokenMeter: {
      measure(session) {
        return { nodes: session.surface.nodes.map(seq => ({ seq, tokens: 100, heuristicTokens: 100 })), totalTokens: 1000 }
      },
      estimateMessage() { return 5 },
    },
    sessions: { async flush() {} },
  }
  return engine
}

test('a normal transaction records intent, summary_ready and commit with start flush before summarization', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-txn-normal-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const order = []
  const result = await compactRangeDurable({
    ctx, session, agent: { session }, start, end,
    summarize: async () => summaryResult,
    signal: new AbortController().signal,
    flushStart: async () => { order.push('flush-start') },
    flush: async () => { order.push('flush-commit') },
    transactionConfig: config,
  })
  assert.deepEqual(order, ['flush-start', 'flush-commit'])
  const txn = readTransaction(config, session.id, result.compactionId)
  assert.equal(txn.state, 'committed')
  assert.deepEqual(txn.landing, {
    startSeq: result.startSeq, summarySeq: result.summarySeq, endSeq: result.endSeq,
    shadowedSeqs: result.shadowedSeqs,
  })
  assert.match(txn.preconditions.shadowedDigest, /^[0-9a-f]{64}$/)
})

test('a persisted summary_ready record commits after a crash without re-summarizing or duplicating replacement', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-txn-recover-ready-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const txnId = 'txn-saved-summary'
  const preconditions = {
    sessionSeq: session.seq,
    start,
    end,
    shadowedSeqs: [start, end],
    shadowedDigest: digestSpan(session, [start, end]),
  }
  beginTransaction(config, {
    txnId, sessionId: session.id, kind: 'automatic', turn: 1, preconditions,
  })
  session.append('compaction/start', { compactionId: txnId, turn: 1 })
  const nodes = ctx.tokenMeter.measure(session).nodes.filter(node => node.seq === start || node.seq === end)
  preconditions.shadowedRouteTokenCount = nodes.reduce((sum, node) => sum + node.tokens, 0)
  preconditions.shadowedTokenCount = nodes.reduce((sum, node) => sum + node.heuristicTokens, 0)
  updateTransaction(config, session.id, txnId, { state: 'summary_started', preconditions })
  updateTransaction(config, session.id, txnId, { state: 'summary_ready', summaryResult })
  const surfaceBefore = [...session.surface.nodes]
  const eventsBefore = session.seq
  const recovered = await recoverSavedTransaction({
    ctx, session, txn: readTransaction(config, session.id, txnId),
    flush: async () => {}, config,
  })
  assert.equal(recovered.status, 'recovered-committed')
  assert.equal(session.seq, eventsBefore + 3, 'only summary, replacement and end were appended')
  assert.notDeepEqual(session.surface.nodes, surfaceBefore)
  assert.equal(session.surface.nodes.filter(seq => session.eventAt(seq).data?.source?.compactionId === txnId).length, 1)
  const summaryEvent = session.eventAt(recovered.summarySeq)
  assert.equal(summaryEvent.type, 'compaction/summary')
  assert.equal(summaryEvent.data.summary[0].text, 'condensed from sidecar')
  assert.equal(readTransaction(config, session.id, txnId).state, 'committed')
  // A second reconciliation is a no-op and does not replace the span again.
  const again = await recoverSavedTransaction({
    ctx, session, txn: readTransaction(config, session.id, txnId),
    flush: async () => {}, config,
  })
  assert.equal(again.status, 'already-committed')
  assert.equal(session.seq, eventsBefore + 3)
})

test('a summary_started transaction without a persisted result closes as retryable failed', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-txn-uncertain-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session } = setup()
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const txnId = 'txn-uncertain'
  beginTransaction(config, {
    txnId, sessionId: session.id, kind: 'automatic', turn: 1,
    preconditions: {
      sessionSeq: session.seq, start, end, shadowedSeqs: [start, end],
      shadowedDigest: digestSpan(session, [start, end]),
    },
  })
  session.append('compaction/start', { compactionId: txnId, turn: 1 })
  updateTransaction(config, session.id, txnId, { state: 'summary_started' })
  const engine = engineFor(config)
  await engine.prepareSession(session, config)
  assert.equal(session.eventAt(session.seq - 1).type, 'compaction/end')
  assert.match(session.eventAt(session.seq - 1).data.error, /did not persist a validated result/)
  assert.equal(readTransaction(config, session.id, txnId).state, 'failed')
  assert.equal(typeof readTransaction(config, session.id, txnId).closeFlushedAt, 'string')
  await engine.prepareSession(session, config)
})

test('an intent recovered before summarization closes cleanly and is not retried', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-txn-intent-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session } = setup()
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const txnId = 'txn-intent-only'
  beginTransaction(config, {
    txnId, sessionId: session.id, kind: 'automatic', turn: 1,
    preconditions: {
      sessionSeq: session.seq, start, end, shadowedSeqs: [start, end],
      shadowedDigest: digestSpan(session, [start, end]),
    },
  })
  session.append('compaction/start', { compactionId: txnId, turn: 1 })
  const engine = engineFor(config)
  await engine.prepareSession(session, config)
  const log = inspectLogTransaction(session, txnId)
  assert.equal(log.end.data.error !== undefined, true)
  assert.equal(readTransaction(config, session.id, txnId).state, 'failed')
  await engine.prepareSession(session, config)
})

test('a flush failure after batch append leaves committing state that reconciles from the log', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-txn-flush-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, ctx } = setup()
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  await assert.rejects(() => compactRangeDurable({
    ctx, session, agent: { session }, start, end,
    summarize: async () => summaryResult,
    signal: new AbortController().signal,
    flushStart: async () => {},
    flush: async () => { const error = new Error('host did not confirm flush'); error.code = 'CURATION_PERSISTENCE_UNCERTAIN'; throw error },
    transactionConfig: config,
  }), error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN')
  const [pending] = (await import('../src/compaction/transaction-store.js')).listPendingTransactions(config, session.id)
  assert.equal(pending.state, 'committing')
  assert.equal(typeof pending.landing.summarySeq, 'number')
  const summaryCount = session.events.filter(event => event.type === 'compaction/summary').length
  const engine = engineFor(config)
  await engine.prepareSession(session, config)
  assert.equal(session.events.filter(event => event.type === 'compaction/summary').length, summaryCount)
  const committed = readTransaction(config, session.id, pending.txnId)
  assert.equal(committed.state, 'committed')
  assert.equal(committed.reconciledFromLog, true)
})

test('an image-offload event between start and commit cannot corrupt sourceEventSeqs', async () => {
  const { session, ctx } = setup()
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const result = await compactRangeDurable({
    ctx, session, agent: { session }, start, end,
    summarize: async () => {
      session.append('image/offload', {
        targets: [{ seq: session.surface.nodes[1], imageIndexes: [0] }],
      })
      return summaryResult
    },
    signal: new AbortController().signal,
  })
  assert.ok(result.summarySeq > result.startSeq + 1)
  const replacement = session.eventAt(result.summarySeq + 1)
  assert.equal(session.eventAt(result.summarySeq).type, 'compaction/summary')
  assert.equal(replacement.sourceEventSeqs.includes(result.summarySeq), true)
  assert.equal(session.eventAt(result.summarySeq).seq, result.summarySeq)
})
