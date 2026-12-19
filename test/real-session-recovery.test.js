import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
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
  readTransaction,
  updateTransaction,
} from '../src/compaction/transaction-store.js'
import { CuratorEngine } from '../src/compaction/engine.js'
import { createRealSession, createRealTokenMeter } from './real-session.js'

const summaryResult = {
  summary: [{ type: 'text', text: 'condensed real mixed history' }],
  rawOutput: [{ type: 'text', text: 'condensed real mixed history' }],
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

/**
 * Real installed Session with user, assistant, tool/result and developer
 * surface nodes plus a historical checkpoint that positionally replaced a
 * user/assistant pair. A retained tail stays outside the selected span.
 */
function buildRealMixedHistory(id) {
  const session = createRealSession(id)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('request/header', {
    header: { config: { provider: 'p', model: 'm' } },
    reason: 'initial',
  })
  const system = session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage('system prompt'),
  }, { surfaceOp: 'append' })
  const oldUser = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'user before historical checkpoint' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const oldAssistant = session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'assistant before historical checkpoint' }],
      source: { provider: 'p', model: 'm' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  const priorCheckpoint = session.append('user/message', createUserMessage({
    content: frameCheckpoint([{ type: 'text', text: 'historical checkpoint' }]),
    source: compactCheckpointSource('historical-checkpoint', undefined),
  }), {
    surfaceOp: { op: 'replace', startSeq: oldUser.seq, endSeq: oldAssistant.seq },
    sourceEventSeqs: [oldUser.seq, oldAssistant.seq],
  })
  session.append('step/start', { turn: 1, step: 2 })
  const developer = session.append('developer/message', {
    turn: 1,
    step: 2,
    message: createDeveloperMessage({
      content: [{ type: 'text', text: 'developer notice' }],
      source: { kind: 'developer' },
    }),
  }, { surfaceOp: 'append' })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'latest user request' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const callId = 'call-real-mixed-01'
  const assistant = session.append('assistant/message', {
    turn: 1,
    step: 2,
    message: createAssistantMessage({
      content: [
        { type: 'text', text: 'calling read' },
        { type: 'tool-call', id: callId, name: 'read', arguments: '{"file_path":"src/mixed.js"}' },
      ],
      source: { provider: 'p', model: 'm' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  const result = session.append('tool/result', {
    turn: 1,
    step: 2,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'tool output' }],
      isError: false,
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 2 })
  const tail = session.append('user/message', createUserMessage({
    content: [
      { type: 'text', text: 'retained tail with image' },
      {
        type: 'image',
        attachment: {
          attachmentId: 'att-tail-1',
          mediaType: 'image/png',
          name: 'tail.png',
          bytes: 10,
          width: 1,
          height: 1,
        },
      },
    ],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const selected = session.surface.nodes.slice(session.surface.nodes.indexOf(priorCheckpoint.seq))
  selected.splice(selected.indexOf(tail.seq), 1)
  return {
    session, system, priorCheckpoint, developer, user, assistant, result, tail, selected,
  }
}

function pendingRealTransaction(session, meter, config, txnId, selected) {
  const preconditions = {
    sessionSeq: session.seq,
    start: selected[0],
    end: selected.at(-1),
    shadowedSeqs: [...selected],
    shadowedDigest: digestSpan(session, selected),
  }
  const measurement = meter.measure(session, session.requestHeader())
  const nodes = measurement.nodes.filter(node => selected.includes(node.seq))
  preconditions.shadowedRouteTokenCount = nodes.reduce((sum, node) => sum + node.tokens, 0)
  preconditions.shadowedTokenCount = nodes.reduce((sum, node) => sum + node.heuristicTokens, 0)
  assert.deepEqual(nodes.map(node => node.seq), selected)
  beginTransaction(config, {
    txnId,
    sessionId: session.id,
    kind: 'automatic',
    turn: 1,
    preconditions,
  })
  const startEvent = session.append('compaction/start', { compactionId: txnId, turn: 1 })
  updateTransaction(config, session.id, txnId, {
    state: 'summary_ready',
    summaryResult,
    preconditions,
  })
  return { preconditions, startEvent, measurement }
}

function commitInputs(session, txnId, preconditions, startEvent) {
  const lifecycle = { compactionId: txnId, turn: 1 }
  const summarySeq = session.seq
  const replacement = createUserMessage({
    content: frameCheckpoint(summaryResult.summary),
    source: compactCheckpointSource(txnId, undefined),
  })
  const summaryData = {
    compactionId: txnId,
    summary: summaryResult.summary,
    rawOutput: summaryResult.rawOutput,
    llmStreamCall: true,
    shadowedRange: { start: preconditions.start, end: preconditions.end },
    shadowedSeqs: [...preconditions.shadowedSeqs],
    shadowedTokenCount: preconditions.shadowedTokenCount,
    provenance: summaryProvenance(session, preconditions.shadowedSeqs),
    provider: summaryResult.provider,
    model: summaryResult.model,
    maxTokens: summaryResult.maxTokens,
    summaryMeta: summaryResult.meta,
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

function appendPrefix(session, inputs, count) {
  for (let index = 0; index < count; index += 1) {
    const [type, data, options] = inputs[index]
    session.append(type, data, options)
  }
}

for (const [label, prefix, expectedCounts] of [
  ['missing summary', 0, { summary: 1, replacement: 1, end: 1 }],
  ['missing replacement', 1, { summary: 1, replacement: 1, end: 1 }],
  ['only missing end', 2, { summary: 1, replacement: 1, end: 1 }],
]) {
  test(`real DSH Session recovery rebuilds mixed surface and prices the selection consistently: ${label}`, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'curator-real-session-recovery-'))
    const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
    const { session, system, tail, selected } = buildRealMixedHistory(`real-recover-${prefix}`)
    assert.ok(session.eventAt(session.surface.nodes[0]).type === 'system/message')
    assert.ok(selected.some(seq => session.eventAt(seq).type === 'user/message'))
    assert.ok(selected.some(seq => session.eventAt(seq).type === 'developer/message'))
    assert.ok(selected.some(seq => session.eventAt(seq).type === 'assistant/message'))
    assert.ok(selected.some(seq => session.eventAt(seq).type === 'tool/result'))
    assert.ok(selected.some(seq => session.eventAt(seq).surfaceOp?.op === 'replace'))
    const meter = createRealTokenMeter()
    const txnId = `txn-real-${prefix}`
    const { preconditions, startEvent, measurement } = pendingRealTransaction(
      session, meter, config, txnId, selected,
    )
    const expectedNodes = measurement.nodes.filter(node => selected.includes(node.seq))
    const expectedRouteTokens = expectedNodes.reduce((sum, node) => sum + node.tokens, 0)
    const expectedHeuristicTokens = expectedNodes.reduce((sum, node) => sum + node.heuristicTokens, 0)
    const inputs = commitInputs(session, txnId, preconditions, startEvent)
    appendPrefix(session, inputs, prefix)
    const before = session.seq
    let flushCalls = 0
    const recovered = await recoverSavedTransaction({
      ctx: { tokenMeter: meter },
      session,
      txn: readTransaction(config, session.id, txnId),
      flush: async () => { flushCalls += 1; return true },
      config,
      header: session.requestHeader(),
    })
    assert.equal(recovered.status, 'recovered-committed')
    assert.equal(flushCalls, 1)
    assert.equal(session.seq, before + (3 - prefix))
    assert.deepEqual(recovered.shadowedSeqs, [...selected])
    assert.deepEqual(recovered.shadowedRange, {
      start: preconditions.start, end: preconditions.end,
    })
    const log = inspectLogTransaction(session, txnId)
    assert.equal(log.committed, true)
    assert.equal(log.summary.data.summary[0].text, 'condensed real mixed history')
    assert.equal(
      session.snapshotEvents().filter(event => event.type === 'compaction/summary'
        && event.data?.compactionId === txnId).length,
      expectedCounts.summary,
    )
    // The replacement sits exactly where the historical span was and the
    // retained tail stays after it in the real surface order.
    assert.deepEqual(session.surface.nodes, [system.seq, log.replacement.seq, tail.seq])
    assert.equal(session.eventAt(log.replacement.seq).data.content
      .some(block => typeof block.text === 'string' && block.text.includes('condensed real mixed history')), true)
    assert.equal(session.deriveMessages().at(-2).id, log.replacement.data.id)
    const sidecar = readTransaction(config, session.id, txnId)
    assert.equal(sidecar.state, 'committed')
    if (prefix < 2) {
      assert.equal(sidecar.currentShadowedRouteTokenCount, expectedRouteTokens)
      assert.equal(sidecar.currentShadowedTokenCount, expectedHeuristicTokens)
    } else {
      // Closing an already-landed replacement must not reprice the prefix.
      assert.equal(sidecar.currentShadowedRouteTokenCount, undefined)
      assert.equal(sidecar.currentShadowedTokenCount, undefined)
    }
    assert.equal(sidecar.landing.startSeq, startEvent.seq)
    assert.equal(sidecar.landing.summarySeq, log.summary.seq)
    assert.equal(sidecar.landing.endSeq, log.end.seq)
    assert.deepEqual(sidecar.landing.shadowedSeqs, [...selected])
  })
}

test('only-missing-end recovery closes after replacement landed across turns, model switch and image repricing', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-real-session-end-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, tail, selected } = buildRealMixedHistory('real-only-end')
  const meter = createRealTokenMeter()
  const txnId = 'txn-real-only-end'
  const { preconditions, startEvent } = pendingRealTransaction(session, meter, config, txnId, selected)
  const inputs = commitInputs(session, txnId, preconditions, startEvent)
  appendPrefix(session, inputs, 2)
  const replacement = session.surface.nodes.find(seq => (
    session.eventAt(seq).data?.source?.kind === 'compact-checkpoint'
    && session.eventAt(seq).data?.source?.compactionId === txnId
  ))
  assert.notEqual(replacement, undefined)
  // Close the turn, switch the routed model and offload the retained tail
  // image after the replacement already landed.
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append('request/header', {
    header: {
      config: { provider: 'other-provider', model: 'expensive-model' },
    },
    reason: 'change',
  })
  session.append('image/offload', { targets: [{ seq: tail.seq, imageIndexes: [0] }] })
  // If recovery re-entered the shrink guard or repriced the prefix, these
  // real TokenMeter operations would fail the transaction.
  meter.measure = () => { throw new Error('only-end recovery must not reprice the prefix') }
  meter.estimateMessage = () => { throw new Error('only-end recovery must not rerun the shrink guard') }
  let flushCalls = 0
  const recovered = await recoverSavedTransaction({
    ctx: { tokenMeter: meter },
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: async () => { flushCalls += 1; return true },
    config,
    header: session.requestHeader(),
  })
  assert.equal(recovered.status, 'recovered-committed')
  assert.equal(flushCalls, 1)
  const log = inspectLogTransaction(session, txnId)
  assert.equal(log.committed, true)
  assert.equal(log.end.data.turn, 1)
  assert.equal(log.summary.data.model, 'm')
  assert.equal(readTransaction(config, session.id, txnId).state, 'committed')
  assert.equal(session.surface.nodes.includes(replacement), true)
})

for (const [label, badSummary] of [
  ['deleted', undefined],
  ['damaged', 'not-a-summary-object'],
  ['incompatible', { summary: [{ type: 'image', text: 42 }], futureShape: true }],
]) {
  test(`a fully committed real-session log reconciles with a ${label} summaryResult and permits a new compaction`, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), `curator-real-complete-${label}-`))
    const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
    const { session, selected } = buildRealMixedHistory(`real-complete-${label}`)
    const meter = createRealTokenMeter()
    const txnId = `txn-real-complete-${label}`
    const { preconditions, startEvent } = pendingRealTransaction(
      session, meter, config, txnId, selected,
    )
    for (const [type, data, options] of commitInputs(session, txnId, preconditions, startEvent)) {
      session.append(type, data, options)
    }
    const committedEvent = inspectLogTransaction(session, txnId)
    assert.equal(committedEvent.committed, true)
    updateTransaction(config, session.id, txnId, {
      state: 'committing',
      summaryResult: badSummary,
    })
    const pending = readTransaction(config, session.id, txnId)
    assert.equal(pending.state, 'committing')
    // The full log is authoritative: deleted, damaged and future-shaped private
    // summary copies must not prevent reconciliation or replaying it.
    let flushCalls = 0
    const recovered = await recoverSavedTransaction({
      ctx: { tokenMeter: meter },
      session,
      txn: pending,
      flush: async () => { flushCalls += 1; return true },
      config,
      header: session.requestHeader(),
    })
    assert.equal(recovered.status, 'recovered-committed')
    assert.equal(flushCalls, 1)
    assert.equal(recovered.summary[0].text, 'condensed real mixed history')
    const committed = readTransaction(config, session.id, txnId)
    assert.equal(committed.state, 'committed')
    assert.equal(committed.reconciledFromLog, true)

    for (let index = 0; index < 3; index += 1) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `follow up ${index} ${'detail '.repeat(100)}` }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
    const surface = session.surface.nodes
    const next = await compactRangeDurable({
      ctx: { tokenMeter: meter },
      session,
      agent: { session },
      start: surface[1],
      end: surface.at(-1),
      summarize: async () => ({
        summary: [{ type: 'text', text: 'second real checkpoint' }],
        rawOutput: [{ type: 'text', text: 'second real checkpoint' }],
        llmStreamCall: true,
        provider: 'p',
        model: 'm',
        maxTokens: 100,
        meta: { promptVersion: 'curator-summary-v2', usedHierarchy: false },
      }),
      signal: new AbortController().signal,
      flush: async () => true,
      transactionConfig: config,
    })
    assert.notEqual(next.compactionId, txnId)
    assert.equal(readTransaction(config, session.id, next.compactionId).state, 'committed')
    assert.equal(inspectLogTransaction(session, next.compactionId).committed, true)
  })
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
    tokenMeter: createRealTokenMeter(),
    sessions: { flush },
  }
  return engine
}

test('a stale automatic real-session summary prefix is downgraded and the session compacts again', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-real-residual-'))
  const config = resolveConfig({ stateDir: root, memory: { enabled: false } })
  const { session, tail, selected } = buildRealMixedHistory('real-residual-downgrade')
  const meter = createRealTokenMeter()
  const txnId = 'txn-real-residual'
  const { preconditions, startEvent } = pendingRealTransaction(session, meter, config, txnId, selected)
  // The batch failed after its summary landed and before its replacement.
  appendPrefix(session, commitInputs(session, txnId, preconditions, startEvent), 1)
  updateTransaction(config, session.id, txnId, { state: 'committing' })
  // DSH closes the interrupted turn when it reopens the crashed log.
  session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  session.append('turn/start', { turn: 2 })
  const surfaceBefore = [...session.surface.nodes]
  let flushCalls = 0
  const recovered = await recoverSavedTransaction({
    ctx: { tokenMeter: meter },
    session,
    txn: readTransaction(config, session.id, txnId),
    flush: async () => { flushCalls += 1; return true },
    config,
    header: session.requestHeader(),
  })
  assert.equal(recovered.status, 'recovered-failed')
  assert.equal(recovered.reason, 'automatic-turn-ended-before-commit')
  assert.equal(flushCalls, 1)
  const failed = readTransaction(config, session.id, txnId)
  assert.equal(failed.state, 'failed')
  assert.equal(failed.residualSummary.kind, 'uncommitted')
  const log = inspectLogTransaction(session, txnId)
  assert.equal(log.replacement, undefined, 'the real surface was never replaced')
  assert.match(log.end.data.error, /downgraded a stale automatic checkpoint/)
  assert.deepEqual(session.surface.nodes, surfaceBefore)
  assert.equal(session.surface.nodes.includes(tail.seq), true)

  // Neither recovery nor the next checkpoint may wedge on the residual summary.
  const engine = engineFor(config)
  await engine.prepareSession(session, config)
  for (let index = 0; index < 3; index += 1) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `follow up ${index} ${'detail '.repeat(100)}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  const surface = session.surface.nodes
  const next = await compactRangeDurable({
    ctx: { tokenMeter: meter },
    session,
    agent: { session },
    start: surface[1],
    end: surface.at(-1),
    summarize: async () => ({
      summary: [{ type: 'text', text: 'second real checkpoint' }],
      rawOutput: [{ type: 'text', text: 'second real checkpoint' }],
      llmStreamCall: true,
      provider: 'p',
      model: 'm',
      maxTokens: 100,
      meta: { promptVersion: 'curator-summary-v2', usedHierarchy: false },
    }),
    signal: new AbortController().signal,
    flush: async () => true,
    transactionConfig: config,
  })
  assert.notEqual(next.compactionId, txnId)
  assert.equal(readTransaction(config, session.id, next.compactionId).state, 'committed')
  assert.equal(inspectLogTransaction(session, next.compactionId).committed, true)
})
