import test from 'node:test'
import assert from 'node:assert/strict'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { committedForCommand, compactRangeDurable, lockIsLive, recoverCompactionState } from '../src/compaction/coordinator.js'

class FakeSession {
  constructor() {
    this.id = 'transaction-session'
    this.events = []
    this.surface = { nodes: [], replaceGeneration: 0 }
    this.header = { config: { provider: 'p', model: 'm' }, tools: [] }
  }

  get seq() { return this.events.length }
  eventAt(seq) { return this.events[Number(seq)] }
  requestHeader() { return this.header }
  deriveEventMessage(event) {
    if (event.type === 'user/message') return event.data
    return null
  }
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
      this.events.push(event)
      if (type === 'user/message' || type === 'system/message') {
        const op = opts?.surfaceOp ?? 'append'
        if (op === 'append') this.surface.nodes.push(seq)
        else {
          const start = this.surface.nodes.indexOf(op.startSeq)
          const end = this.surface.nodes.indexOf(op.endSeq)
          if (start === -1 || end === -1 || start > end) throw new Error('invalid surface replacement')
          this.surface.nodes.splice(start, end - start + 1, seq)
          this.surface.replaceGeneration += 1
        }
      }
      committed.push(event)
    }
    return Array.isArray(typeOrBatch) ? committed : committed[0]
  }
}

function setup() {
  const session = new FakeSession()
  session.append('turn/start', { turn: 1 })
  session.append('system/message', createUserMessage({ content: [{ type: 'text', text: 'system' }], source: { kind: 'system' } }), { surfaceOp: 'append' })
  for (const text of ['one-important-instruction', 'two', 'three', 'four']) {
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  }
  const tokens = new Map()
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    const text = event.data.content.map(block => block.text).join('')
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

const summary = {
  summary: [{ type: 'text', text: 'condensed' }],
  rawOutput: [{ type: 'text', text: 'condensed' }],
  llmStreamCall: true,
  provider: 'p',
  model: 'm',
  maxTokens: 100,
}

test('a durable checkpoint commits summary, replacement and close as one batch', async () => {
  const { session, ctx } = setup()
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const result = await compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start,
    end,
    summarize: async () => summary,
    signal: new AbortController().signal,
  })
  assert.equal(session.surface.nodes.length, 4, 'two nodes became one checkpoint')
  assert.equal(result.shadowedSeqs.length, 2)
  assert.equal(result.summarySeq, session.eventAt(result.summarySeq).seq)
  assert.equal(session.eventAt(result.summarySeq + 1).sourceEventSeqs.includes(result.summarySeq), true)
  assert.equal(session.eventAt(result.summarySeq).type, 'compaction/summary')
  assert.equal(session.eventAt(result.summarySeq + 1).updatedSurface, undefined)
  assert.equal(session.eventAt(result.summarySeq + 1).type, 'user/message')
  assert.equal(session.eventAt(result.summarySeq + 1).surfaceOp.op, 'replace')
  assert.equal(session.eventAt(result.endSeq).type, 'compaction/end')
  assert.equal(lockIsLive(session), false)
})

test('a summary failure closes the durable lock and leaves the surface and order intact', async () => {
  const { session, ctx } = setup()
  const before = [...session.surface.nodes]
  const start = before[1]
  const end = before[2]
  await assert.rejects(compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start,
    end,
    summarize: async () => { throw new Error('provider unavailable') },
    signal: new AbortController().signal,
  }), /provider unavailable/)
  assert.deepEqual(session.surface.nodes, before)
  assert.equal(lockIsLive(session), false)
  assert.equal(session.events.at(-1).type, 'compaction/end')
  assert.match(session.events.at(-1).data.error, /provider unavailable/)
  assert.equal(session.events.some(event => event.type === 'compaction/summary'), false)
})

test('cancellation before commit never changes the surface', async () => {
  const { session, ctx } = setup()
  const before = [...session.surface.nodes]
  const controller = new AbortController()
  await assert.rejects(compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start: before[1],
    end: before[2],
    summarize: async () => {
      controller.abort(new Error('cancelled'))
      return summary
    },
    signal: controller.signal,
  }), /cancelled|cancel/i)
  assert.deepEqual(session.surface.nodes, before)
  assert.equal(lockIsLive(session), false)
})

test('extra prune inputs share the checkpoint commit rather than landing before it', async () => {
  const { session, ctx } = setup()
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  let plannedAgainst = null
  const result = await compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start,
    end,
    summarize: async () => summary,
    extras(current) {
      plannedAgainst = [...current.surface.nodes]
      return [['compaction/prune', {
        shadowedRange: { start: 1, end: 1 },
        shadowedSeqs: [1],
        shadowedTokenCount: 1,
      }]]
    },
    signal: new AbortController().signal,
  })
  assert.equal(plannedAgainst.length, 5)
  assert.ok(plannedAgainst.includes(start) && plannedAgainst.includes(end))
  assert.equal(session.eventAt(result.endSeq - 1).type, 'compaction/prune')
  assert.equal(session.eventAt(result.endSeq).type, 'compaction/end')
  assert.equal(session.eventAt(result.endSeq).data.error, undefined)
  assert.equal(session.surface.nodes.length, 4)
})

test('an orphaned opening marker from a previous lifecycle does not deadlock the next writer', async () => {
  const { session, ctx } = setup()
  session.append('compaction/start', { compactionId: 'crashed', turn: 1 })
  assert.equal(lockIsLive(session), true)
  session.append('session/end-seed', {})
  assert.equal(lockIsLive(session), false)
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const result = await compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start,
    end,
    summarize: async () => summary,
    signal: new AbortController().signal,
  })
  assert.equal(session.eventAt(result.endSeq).type, 'compaction/end')
  assert.equal(session.surface.nodes.length, 4)
})

test('a persisted replacement without its close marker is recovered as one committed checkpoint', async () => {
  const { session, ctx } = setup()
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const result = await compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start,
    end,
    summarize: async () => summary,
    signal: new AbortController().signal,
  })
  const committedSurface = [...session.surface.nodes]
  session.events.pop() // Simulate persistence stopping before compaction/end.
  assert.equal(lockIsLive(session), true)
  const recovered = recoverCompactionState(session)
  assert.deepEqual(recovered, { compactionId: result.compactionId, committed: true })
  assert.equal(lockIsLive(session), false)
  assert.deepEqual(session.surface.nodes, committedSurface)
  assert.equal(session.events.at(-1).data.error, undefined)
})

test('an opening marker without a replacement is closed as failed without touching the surface', () => {
  const { session } = setup()
  const before = [...session.surface.nodes]
  session.append('compaction/start', { compactionId: 'interrupted', turn: 1 })
  session.append('compaction/summary', { compactionId: 'interrupted', summary: [{ type: 'text', text: 'partial' }] })
  assert.equal(lockIsLive(session), true)
  const recovered = recoverCompactionState(session)
  assert.deepEqual(recovered, { compactionId: 'interrupted', committed: false })
  assert.equal(lockIsLive(session), false)
  assert.deepEqual(session.surface.nodes, before)
  assert.match(session.events.at(-1).data.error, /before surface replacement/)
})

test('cancellation before acquiring a transaction writes no opening marker', async () => {
  const { session, ctx } = setup()
  const controller = new AbortController()
  controller.abort(new Error('cancelled before start'))
  const count = session.events.length
  await assert.rejects(compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start: session.surface.nodes[1],
    end: session.surface.nodes[2],
    summarize: async () => summary,
    signal: controller.signal,
  }), error => error.message === 'cancelled before start')
  assert.equal(session.events.length, count)
})

test('image offload repricing during summarization updates the checkpoint baseline', async () => {
  const { session, ctx } = setup()
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const originalMeasure = ctx.tokenMeter.measure.bind(ctx.tokenMeter)
  ctx.tokenMeter.measure = (current, header) => {
    const measurement = originalMeasure(current, header)
    if (session.events.some(event => event.type === 'image/offload')) {
      measurement.nodes = measurement.nodes.map(node => (
        node.seq === start ? { ...node, tokens: 100, heuristicTokens: 0 } : node
      ))
      measurement.totalTokens = measurement.nodes.reduce((sum, node) => sum + node.tokens, 0)
    }
    return measurement
  }
  const result = await compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start,
    end,
    summarize: async () => {
      session.append('image/offload', { targets: [{ seq: start, imageIndexes: [0] }] })
      return summary
    },
    signal: new AbortController().signal,
  })
  assert.ok(session.surface.nodes.includes(result.summarySeq + 1))
  assert.equal(session.events.some(event => event.type === 'image/offload'), true)
})

test('a retried manual command resolves to its committed checkpoint', async () => {
  const { session, ctx } = setup()
  const result = await compactRangeDurable({
    ctx,
    session,
    agent: { session },
    start: session.surface.nodes[1],
    end: session.surface.nodes[2],
    summarize: async () => summary,
    signal: new AbortController().signal,
    sourceCommandId: 'command-42',
  })
  assert.deepEqual(committedForCommand(session, 'command-42'), result)
  assert.equal(committedForCommand(session, 'another-command'), null)
})

test('a replacement checkpoint records the source digest and explicitly supersedes prior checkpoints', async () => {
  const { session, ctx } = setup()
  const first = await compactRangeDurable({
    ctx, session, agent: { session },
    start: session.surface.nodes[1], end: session.surface.nodes[2],
    summarize: async () => summary,
    signal: new AbortController().signal,
  })
  const firstSummary = session.eventAt(first.summarySeq)
  assert.equal(firstSummary.data.provenance.schemaVersion, 1)
  assert.match(firstSummary.data.provenance.sourceDigest, /^[0-9a-f]{64}$/)
  assert.deepEqual(firstSummary.data.provenance.supersedes, [])
  const secondInputStart = session.surface.nodes[1]
  const secondInputEnd = session.surface.nodes[2]
  assert.equal(session.eventAt(secondInputStart).data.source.compactionId, first.compactionId)
  const second = await compactRangeDurable({
    ctx, session, agent: { session }, start: secondInputStart, end: secondInputEnd,
    summarize: async () => ({ ...summary, summary: [{ type: 'text', text: 'replacement checkpoint' }] }),
    signal: new AbortController().signal,
  })
  const secondSummary = session.eventAt(second.summarySeq)
  assert.equal(secondSummary.data.provenance.supersedes.length, 1)
  assert.deepEqual(secondSummary.data.provenance.supersedes[0], {
    compactionId: first.compactionId,
    checkpointSeq: secondInputStart,
    summarySeq: first.summarySeq,
  })
  assert.deepEqual(second.provenance, secondSummary.data.provenance)
  assert.notEqual(secondSummary.data.provenance.sourceDigest, firstSummary.data.provenance.sourceDigest)
})
