import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { CuratorEngine } from '../src/compaction/engine.js'
import { selectRange } from '../src/compaction/policy.js'
import { planEmergencyReductions, reduceOversizedResults } from '../src/compaction/recovery.js'
import { SessionSerializer } from '../src/compaction/coordinator.js'
import { resolveConfig } from '../src/runtime/config.js'
import { RealisticFakeSession, assistantEvent, toolResultEvent } from './realistic-session.js'

const signal = new AbortController().signal

function busyError(reason = 'lease-busy') {
  const error = new Error('context-curator: lease is owned by another live curator writer')
  error.code = 'COMPACTION_BUSY'
  error.reason = reason
  return error
}

function estimateMessage(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  let chars = 0
  for (const block of content) {
    if (typeof block?.text === 'string') chars += block.text.length
    else if (block?.type === 'tool-call') chars += 10
  }
  return Math.ceil(chars / 4) + 5
}

/** A real-ish counting meter: route nodes are priced from the live message text. */
function textMeter(session) {
  const nodes = session.surface.nodes.map(seq => {
    const tokens = estimateMessage(session.deriveEventMessage(session.eventAt(seq)))
    return { seq, tokens, heuristicTokens: tokens }
  })
  return { nodes, totalTokens: nodes.reduce((sum, node) => sum + node.tokens, 0) }
}

function bareEngine(initialConfig = {}, { acquire = null, flush = null } = {}) {
  const engine = Object.create(CuratorEngine.prototype)
  engine.initialConfig = {
    triggerPercent: 60,
    targetPercent: 20,
    retainPercent: 5,
    minShadowPercent: 8,
    memory: { enabled: false },
    focus: { enabled: false },
    ...initialConfig,
  }
  engine.defaults = resolveConfig({})
  engine.modelInfo = new Map()
  engine.failureBackoff = new WeakMap()
  engine.overflowRetries = new WeakMap()
  engine.overflowAgents = new WeakMap()
  engine.summaryBudgets = new WeakMap()
  engine.agentRoutes = new WeakMap()
  engine.unsettledCommits = new WeakSet()
  engine.sessionHealth = new Map()
  engine.flushTimeoutMs = 250
  engine.serializer = new SessionSerializer(acquire)
  engine.ctx = {
    get() { return undefined },
    tokenMeter: {
      measure(current) {
        const renderable = typeof current?.deriveEventMessage === 'function'
          && Array.isArray(current.events)
          && current.events.some(event => event?.data?.message !== undefined)
        if (renderable) return textMeter(current)
        // Scalar-total sessions (the lightweight entry-point fakes) price the
        // whole surface at their declared total.
        const total = Number.isFinite(current?.totalTokens) ? current.totalTokens : 0
        const nodes = (current?.surface?.nodes ?? []).map((seq, index) => ({
          seq,
          tokens: index === 0 ? total : 0,
          heuristicTokens: index === 0 ? total : 0,
        }))
        return { totalTokens: total, nodes }
      },
      estimateMessage,
    },
    llm: {
      async resolveModelInfo() {
        return { context: { contextWindow: 4_000 }, defaultMaxTokens: 0 }
      },
      async *stream() {
        yield { type: 'text-delta', index: 0, text: 'condensed checkpoint' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    ...(flush === null ? {} : { sessions: { flush } }),
  }
  return engine
}

function pressureSession(id) {
  const session = new RealisticFakeSession(id)
  session.append('turn/start', { turn: 1 })
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: { role: 'system', content: [{ type: 'text', text: 'system head' }] },
  }, { surfaceOp: 'append' })
  return session
}

/** history + protected latest user instruction + huge newest tool result. */
function appendCheckpointThenOversizedToolResult(session) {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'old instruction '.repeat(48) }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', assistantEvent(1, [
    { type: 'text', text: 'old answer '.repeat(60) },
  ]), { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'latest instruction' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const callId = 'call-oversized-01'
  session.append('assistant/message', assistantEvent(2, [
    { type: 'tool-call', id: callId, name: 'read', arguments: '{}' },
  ]), { surfaceOp: 'append' })
  session.append('tool/result', toolResultEvent(2, callId, 'x'.repeat(24_000)), {
    surfaceOp: 'append',
  })
}

test('E01/E02/E04: a post-checkpoint emergency reduction really invokes committedFlush, and a coded host failure is not reported as success', async () => {
  const session = pressureSession('audit-emergency-flush-failure')
  appendCheckpointThenOversizedToolResult(session)
  const flushes = []
  const engine = bareEngine({ stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-audit-e01-')) }, {
    flush: async () => {
      flushes.push(session.id)
      if (flushes.length === 3) {
        const error = new Error('disk full while flushing the session')
        error.code = 'ENOSPC'
        throw error
      }
      return true
    },
  })
  await assert.rejects(
    () => engine.pressure({ session, options: {} }, session.requestHeader(), signal, { ignoreTrigger: true }),
    error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN'
      && error.hostCode === 'ENOSPC'
      && error.cause?.code === 'ENOSPC',
  )
  assert.equal(flushes.length, 3,
    'two checkpoint flushes followed by the emergency-reduction durability barrier')
  assert.equal(engine.unsettledCommits.has(session), true)
  const health = engine.sessionHealth.get(session.id)
  assert.equal(health.phase, 'failed')
  assert.equal(health.persistenceUnknown, true)
  assert.equal(health.degradedReason, 'host-persistence-unconfirmed')
  assert.equal(health.lastFailure.code, 'CURATION_PERSISTENCE_UNCERTAIN')
  assert.equal(health.lastFailure.hostCode, 'ENOSPC')
  assert.match(health.lastFailure.message, /ENOSPC/)
})

test('E01/E02/E06: emergency reduction still runs after a committed checkpoint and clears stale health on success', async () => {
  const session = pressureSession('audit-emergency-after-checkpoint')
  appendCheckpointThenOversizedToolResult(session)
  const flushes = []
  const engine = bareEngine({ stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-audit-e02-')) }, {
    flush: async () => { flushes.push(session.id); return true },
  })
  engine.sessionHealth.set(session.id, {
    owner: 'curator',
    phase: 'failed',
    lastFailure: { at: '2026-01-01T00:00:00.000Z', code: 'NO_PROGRESS', message: 'old failure' },
    retryAt: '2099-01-01T00:00:00.000Z',
    degradedReason: 'memory-store-unavailable-during-recovery',
  })
  const result = await engine.pressure(
    { session, options: {} }, session.requestHeader(), signal, { ignoreTrigger: true },
  )
  assert.ok(result !== null && result.emergencyReduction !== undefined,
    'the run converges through emergency reduction after the checkpoint')
  assert.equal(result.emergencyReduction.replaced.length, 1)
  assert.equal(result.emergencyReduction.replaced[0].seq, 6, 'only the original oversized result is reduced')
  assert.ok(result.emergencyReduction.savedTokens > 0)
  assert.equal(flushes.length, 3)
  const checkpoint = session.surface.nodes
    .map(seq => session.eventAt(seq))
    .find(event => event.type === 'user/message' && event.data.source?.kind === 'compact-checkpoint')
  assert.ok(checkpoint !== undefined, 'the first-round checkpoint was retained')
  const reduced = session.surface.nodes
    .map(seq => session.eventAt(seq))
    .find(event => event.type === 'tool/result')
  assert.match(reduced.data.message.content[0].text, /^\[context-curator: oversized tool result at log event 6 was reduced/)
  const health = engine.sessionHealth.get(session.id)
  assert.equal(health.phase, 'idle')
  assert.equal(health.lastFailure, null)
  assert.equal(Object.hasOwn(health, 'retryAt'), false)
  assert.equal(Object.hasOwn(health, 'degradedReason'), false)
  assert.equal(health.totalTokens <= 3_800, true)
})

test('E02: without any further balanced range an unrepairable post-checkpoint overflow still reports NO_BALANCED_RANGE', async () => {
  const session = pressureSession('audit-unrepairable-after-checkpoint')
  appendCheckpointThenOversizedToolResult(session)
  const engine = bareEngine({ stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-audit-e02b-')) }, {
    flush: async () => true,
  })
  // The only tool result is small (nothing for emergency reduction to shrink),
  // while a protected latest user message keeps the context above admission.
  const huge = session.events.find(event => event.type === 'tool/result')
  huge.data.message.content[0].text = 'tiny'
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'protected pressure '.repeat(1_000) }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  await assert.rejects(
    () => engine.pressure({ session, options: {} }, session.requestHeader(), signal, { ignoreTrigger: true }),
    error => error.code === 'NO_BALANCED_RANGE',
  )
})

test('E04: every host flush rejection becomes an unconfirmed persistence failure while keeping cause and host code', async () => {
  for (const hostCode of ['ENOSPC', 'EIO', 'SESSION_STORAGE_PUBLICATION']) {
    const session = { id: `audit-flush-${hostCode}`, totalTokens: 100 }
    const host = new Error(`host storage rejected the write: ${hostCode}`)
    host.code = hostCode
    const engine = bareEngine({}, { flush: async () => { throw host } })
    await assert.rejects(
      () => engine.flushSession(session),
      error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN'
        && error.hostCode === hostCode
        && error.cause === host
        && error.message.includes(hostCode),
    )
    await assert.rejects(
      () => engine.committedFlush(session)(),
      error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN'
        && error.hostCode === hostCode
        && error.cause === host,
    )
    assert.equal(engine.unsettledCommits.has(session), true)
    const health = engine.sessionHealth.get(session.id)
    assert.equal(health.persistenceUnknown, true)
    assert.equal(health.lastFailure.code, 'CURATION_PERSISTENCE_UNCERTAIN')
    assert.equal(health.lastFailure.hostCode, hostCode)
  }
})

test('E04: a host flush error that is already CURATION_PERSISTENCE_* keeps its original code and identity', async () => {
  const session = { id: 'audit-flush-persistence-code', totalTokens: 100 }
  const host = new Error('session store publication failed')
  host.code = 'CURATION_PERSISTENCE_UNAVAILABLE'
  const engine = bareEngine({}, { flush: async () => { throw host } })
  await assert.rejects(() => engine.flushSession(session), error => error === host)
  await assert.rejects(() => engine.committedFlush(session)(), error => error === host)
  assert.equal(engine.sessionHealth.get(session.id).lastFailure.code, 'CURATION_PERSISTENCE_UNAVAILABLE')
})

test('E04: automatic pre-step curation never defers an unconfirmed persistence barrier', async () => {
  const session = {
    id: 'audit-persistence-not-deferred',
    totalTokens: 600,
    events: [{ seq: 0, type: 'system/message', data: {} }],
    surface: { nodes: [0], replaceGeneration: 0 },
    eventAt(seq) { return this.events[Number(seq)] },
    requestHeader() { return { config: { provider: 'p', model: 'm', maxTokens: 0 }, tools: [] } },
  }
  const engine = bareEngine({}, {
    flush: async () => {
      const error = new Error('session storage write failed')
      error.code = 'EIO'
      throw error
    },
  })
  engine.pressure = async () => { await engine.committedFlush(session)() }
  await assert.rejects(
    () => engine.compactIfNeeded({ session }, 'pressure', signal),
    error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN' && error.hostCode === 'EIO',
  )
})

test('E05: a local lease COMPACTION_BUSY during serializer acquisition defers only inside admission', async () => {
  const session = {
    id: 'audit-busy-auto',
    totalTokens: 600,
    events: [{ seq: 0, type: 'system/message', data: {} }],
    surface: { nodes: [0], replaceGeneration: 0 },
    eventAt(seq) { return this.events[Number(seq)] },
    requestHeader() { return { config: { provider: 'p', model: 'm', maxTokens: 0 }, tools: [] } },
  }
  const engine = bareEngine({}, { acquire: async () => { throw busyError() } })
  assert.equal(await engine.compactIfNeeded({ session }, 'pressure', signal), null,
    'an admission-safe request proceeds without curation while the local lease is busy')
  session.totalTokens = 4_000
  await assert.rejects(
    () => engine.compactIfNeeded({ session }, 'pressure', signal),
    error => error.code === 'COMPACTION_BUSY' && error.reason === 'lease-busy',
  )
})

test('E05: the model-switch path treats COMPACTION_BUSY like any other deferrable rewrite failure', async () => {
  const ctx = new Context()
  ctx.provide('logger', { info() {}, warn() {} })
  ctx.provide('llm', {
    async resolveModelInfo() { return { context: { contextWindow: 1_000 }, defaultMaxTokens: 0 } },
  })
  ctx.provide('tokenMeter', {
    measure(session) {
      return {
        totalTokens: session.totalTokens,
        nodes: session.surface.nodes.map(seq => ({ seq, tokens: session.totalTokens, heuristicTokens: session.totalTokens })),
      }
    },
    estimateMessage() { return 10 },
  })
  ctx.provide('sessions', { async flush() {} })
  ctx.provide('systemPrompt', { context() { return () => {} } })
  ctx.provide('tools', { register() { return () => {} } })
  const engine = new CuratorEngine(ctx, {
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-audit-switch-busy-')),
    triggerPercent: 60,
    targetPercent: 20,
    retainPercent: 5,
    minShadowPercent: 8,
    memory: { enabled: false },
    focus: { enabled: false },
  })
  await engine[Service.init]()
  try {
    engine.serializer = new SessionSerializer(async () => { throw busyError() })
    const session = {
      id: 'audit-busy-switch',
      totalTokens: 600,
      events: [{ seq: 0, type: 'system/message', data: {} }],
      surface: { nodes: [0], replaceGeneration: 0 },
      eventAt(seq) { return this.events[Number(seq)] },
      requestHeader() { return { config: { provider: 'p', model: 'm', maxTokens: 0 }, tools: [] } },
      toolHistory() { return [] },
      deriveEventMessage() { return null },
    }
    const agent = { session, options: {} }
    let downstreamCalls = 0
    const decision = await ctx.waterfall('agent/pre-step', {
      agent,
      messages: [],
      signal,
      modelSelection: { provider: 'other', model: 'other' },
    }, () => {
      downstreamCalls += 1
      return Promise.resolve({ kind: 'enter', messages: [] })
    })
    assert.deepEqual(decision, { kind: 'enter', messages: [] })
    assert.equal(downstreamCalls, 1, 'a safe destination proceeds when the switching rewrite is lease-busy')

    session.totalTokens = 980
    await assert.rejects(ctx.waterfall('agent/pre-step', {
      agent,
      messages: [],
      signal,
      modelSelection: { provider: 'other', model: 'other' },
    }, () => {
      downstreamCalls += 1
      return Promise.resolve({ kind: 'enter', messages: [] })
    }), error => error.code === 'MODEL_SWITCH_COMPACTION_FAILED'
      && error.cause?.code === 'COMPACTION_BUSY')
    assert.equal(downstreamCalls, 1, 'an unsafe destination does not proceed after a lease-busy rewrite failure')
  } finally {
    await engine.cleanup()
  }
})

test('E05: manual compaction maps a lease COMPACTION_BUSY from serializer acquisition to ManualCompactionError(busy)', async () => {
  const engine = bareEngine({}, { acquire: async () => { throw busyError('lease-busy') } })
  const session = {
    id: 'audit-busy-manual',
    totalTokens: 600,
    events: [{ seq: 0, type: 'system/message', data: {} }],
    surface: { nodes: [0], replaceGeneration: 0 },
    eventAt(seq) { return this.events[Number(seq)] },
    requestHeader() { return { config: { provider: 'p', model: 'm', maxTokens: 0 }, tools: [] } },
  }
  const agent = {
    session,
    options: {},
    runMaintenance: async job => job(new AbortController().signal),
  }
  await assert.rejects(
    () => engine.compactNow(agent, new AbortController().signal),
    error => error instanceof ManualCompactionError
      && error.code === 'busy'
      && error.cause?.code === 'COMPACTION_BUSY'
      && error.cause?.reason === 'lease-busy',
  )
})

test('E06: a successful proactive checkpoint clears stale retryAt/degradedReason and lastFailure', async () => {
  const session = pressureSession('audit-clear-health')
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'old instruction '.repeat(750) }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', assistantEvent(1, [
    { type: 'text', text: 'old answer '.repeat(750) },
  ]), { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'latest instruction' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const flushes = []
  const engine = bareEngine({ stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-audit-e06-')) }, {
    flush: async () => { flushes.push(session.id); return true },
  })
  engine.sessionHealth.set(session.id, {
    owner: 'curator',
    phase: 'failed',
    lastFailure: { at: '2026-01-01T00:00:00.000Z', code: 'NO_PROGRESS', message: 'old failure' },
    retryAt: '2099-01-01T00:00:00.000Z',
    degradedReason: 'memory-store-unavailable-during-recovery',
  })
  const result = await engine.pressure({ session, options: {} }, session.requestHeader(), signal)
  assert.ok(result !== null && result.compactionId !== undefined)
  assert.equal(flushes.length, 2)
  const health = engine.sessionHealth.get(session.id)
  assert.equal(health.phase, 'idle')
  assert.equal(health.lastFailure, null)
  assert.equal(Object.hasOwn(health, 'retryAt'), false)
  assert.equal(Object.hasOwn(health, 'degradedReason'), false)
  assert.ok(health.lastCheckpoint !== undefined)
  assert.equal(health.lastCheckpoint.persistence, 'confirmed')
  assert.equal(engine.failureBackoff.has(session), false)
})

test('E06: a later confirmed unsettled flush clears persistenceUnknown and its stale degradation', async () => {
  const session = {
    id: 'audit-unsettled-cleared',
    totalTokens: 100,
    events: [{ seq: 0, type: 'system/message', data: {} }],
    surface: { nodes: [0], replaceGeneration: 0 },
    eventAt(seq) { return this.events[Number(seq)] },
    requestHeader() { return { config: { provider: 'p', model: 'm', maxTokens: 0 }, tools: [] } },
  }
  let fail = true
  const engine = bareEngine({ stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-audit-e06b-')) }, {
    flush: async () => {
      if (fail) {
        const error = new Error('host write failed')
        error.code = 'EIO'
        throw error
      }
      return true
    },
  })
  await assert.rejects(() => engine.committedFlush(session)(), error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN')
  assert.equal(engine.sessionHealth.get(session.id).persistenceUnknown, true)
  fail = false
  await engine.prepareSession(session)
  const health = engine.sessionHealth.get(session.id)
  assert.equal(health.persistenceUnknown, false)
  assert.equal(Object.hasOwn(health, 'degradedReason'), false)
})

function rangeNodes(tokens) {
  return tokens.map((value, index) => ({ seq: index + 1, tokens: value }))
}

function rangeInput(tokens, overrides = {}) {
  return {
    nodes: rangeNodes(tokens),
    surface: tokens.map((_, index) => index + 1),
    systemHeadSeq: null,
    isBalancedBefore: () => true,
    isToolResult: () => false,
    retainTokens: 1_000,
    minShadowTokens: 100,
    protectedIndex: null,
    ...overrides,
  }
}

test('E03: the latest real user message directly after the system head cannot be skipped or swallowed', () => {
  // surface[1] is the protected latest user instruction and firstIdx is also 1.
  const range = selectRange(rangeInput([9_000, 500, 5_000], {
    systemHeadSeq: 1,
    protectedIndex: 1,
    targetTokens: 60_000,
    summaryTokenEstimate: 1_000,
  }))
  assert.equal(range, null, 'protecting the newest user message leaves no summarizable span')
})

test('E03: a protected latest user message is never crossed when the prefix is below the minimum shadow span', () => {
  // surface[2] is the protected user message; only 10 tokens precede it.
  const range = selectRange(rangeInput([1_000, 10, 5_000, 5_000], {
    systemHeadSeq: 1,
    protectedIndex: 2,
    minShadowTokens: 100,
    targetTokens: 2_000,
    summaryTokenEstimate: 0,
  }))
  assert.equal(range, null, 'falling back to the retention boundary must not cross the protected message')
})

test('E03: with enough prefix the retained tail starts exactly at the protected latest user message', () => {
  const range = selectRange(rangeInput([1_000, 500, 500, 1_000, 5_000], {
    systemHeadSeq: 1,
    protectedIndex: 3,
    retainTokens: 1_000,
    minShadowTokens: 200,
    targetTokens: 2_500,
    summaryTokenEstimate: 0,
  }))
  assert.ok(range !== null)
  assert.equal(range.startIdx, 1)
  assert.equal(range.endIdx, 2, 'the protected latest user message at index 3 stays verbatim')
  assert.equal(range.shadowedTokens, 1_000)
})

test('E03: a small prefix falls back to an interior middle span after the protected message', () => {
  // The first real user message is protected at index 1 (35 tokens before it
  // is only the 35-token retained boundary). The 3_000 middle message after
  // it is too small for the target tail, so the retention boundary is used:
  // indices 2..4 total 46_000 tokens, while the newest 5_000 tokens stay.
  const range = selectRange(rangeInput([9_000, 35, 3_000, 40_000, 3_000, 2_000], {
    systemHeadSeq: 1,
    protectedIndex: 1,
    retainTokens: 2_000,
    minShadowTokens: 5_000,
    targetTokens: 20_000,
    summaryTokenEstimate: 1_000,
  }))
  assert.ok(range !== null)
  assert.equal(range.kind, 'interior')
  assert.equal(range.startIdx, 2, 'the protected latest user message at index 1 stays verbatim')
  assert.equal(range.endIdx, 4)
  assert.equal(range.shadowedTokens, 46_000)
  assert.equal(range.predictedAfterTokens, 12_035)
})

test('E03: an interior range prefers the target tail and keeps the newest work whole', () => {
  const range = selectRange(rangeInput([10_000, 30, 40_000, 30_000, 20_000], {
    systemHeadSeq: 1,
    protectedIndex: 1,
    retainTokens: 4_000,
    minShadowTokens: 5_000,
    targetTokens: 20_000,
    summaryTokenEstimate: 500,
  }))
  assert.ok(range !== null)
  assert.equal(range.kind, 'interior')
  assert.equal(range.startIdx, 2)
  assert.equal(range.endIdx, 3, 'the newest 20_000-token node stays outside the checkpoint')
  assert.equal(range.shadowedTokens, 70_000)
  assert.ok(!range.startIdx <= 1, 'a shadowed span never includes the protected message')
})

test('E03: an interior range starts after the protected message even when it is not the first node', () => {
  const range = selectRange(rangeInput([10_000, 30, 35, 40_000, 10_000], {
    systemHeadSeq: 1,
    protectedIndex: 2,
    retainTokens: 2_000,
    minShadowTokens: 5_000,
    targetTokens: 25_000,
    summaryTokenEstimate: 500,
  }))
  assert.ok(range !== null)
  assert.equal(range.kind, 'interior')
  assert.equal(range.startIdx, 3)
  assert.ok(range.endIdx >= range.startIdx)
  assert.ok(range.startIdx > 2, 'the protected message cannot enter the shadowed span')
})

test('E03: an interior start skips boundaries that would split a tool pair or step', () => {
  const range = selectRange(rangeInput([10_000, 30, 40_000, 30_000, 10_000], {
    systemHeadSeq: 1,
    protectedIndex: 1,
    retainTokens: 2_000,
    minShadowTokens: 5_000,
    targetTokens: 25_000,
    summaryTokenEstimate: 500,
    isBalancedBefore: seq => seq !== 3,
  }))
  assert.ok(range !== null)
  assert.equal(range.kind, 'interior')
  assert.equal(range.startIdx, 3, 'the unbalanced target-tail start is skipped for the next balanced one')
  assert.equal(range.endIdx, 3)
  assert.equal(range.shadowedTokens, 30_000)
})

test('E03: only the protected message plus one huge newest tool result has no safe range', () => {
  const range = selectRange(rangeInput([10_000, 35, 35, 30_000], {
    systemHeadSeq: 1,
    protectedIndex: 2,
    retainTokens: 2_000,
    minShadowTokens: 5_000,
    targetTokens: 20_000,
    summaryTokenEstimate: 500,
  }))
  assert.equal(range, null)
})

test('E03: without a protected real user message the existing prefix behavior is unchanged', () => {
  const range = selectRange(rangeInput([10_000, 5_000, 20_000, 30_000], {
    systemHeadSeq: 1,
    protectedIndex: null,
    retainTokens: 4_000,
    minShadowTokens: 5_000,
    targetTokens: 20_000,
    summaryTokenEstimate: 500,
  }))
  assert.ok(range !== null)
  assert.equal(range.kind, 'prefix')
  assert.equal(range.startIdx, 1)
})

test('R1: tool-result protection stays inside the total retention budget instead of stacking another retain budget', () => {
  const tokens = Array.from({ length: 14 }, () => 10_000)
  const toolIndexes = new Set([0, 1, 2, 3, 13])
  const totalTokens = 140_000
  const range = selectRange({
    nodes: rangeNodes(tokens),
    surface: tokens.map((_, index) => index + 1),
    systemHeadSeq: null,
    isBalancedBefore: () => true,
    isToolResult: seq => toolIndexes.has(seq - 1),
    retainTokens: 40_000,
    minShadowTokens: 5_000,
    protectedIndex: null,
    targetTokens: 120_000,
    summaryTokenEstimate: 10_000,
  })
  assert.ok(range !== null)
  assert.equal(range.shadowedTokens, 30_000)
  assert.equal(range.predictedAfterTokens, 120_000,
    'the predicted post-checkpoint total honours the target instead of retaining two retain budgets')
  assert.equal(totalTokens - range.shadowedTokens, 110_000,
    'the retained tail is bounded by the target-derived retention budget')
  assert.ok(range.predictedAfterTokens <= 120_000)
})

test('R1: the newest tool result remains a whole protected block even outside the ordinary retention window', () => {
  const range = selectRange({
    nodes: rangeNodes([5_000, 20_000, 30_000, 30_000]),
    surface: [1, 2, 3, 4],
    systemHeadSeq: null,
    isBalancedBefore: () => true,
    isToolResult: seq => seq === 2,
    retainTokens: 10_000,
    minShadowTokens: 1_000,
    protectedIndex: null,
    targetTokens: 200_000,
    summaryTokenEstimate: 0,
  })
  assert.ok(range !== null)
  assert.equal(range.shadowedTokens, 5_000)
  assert.equal(range.endIdx, 0, 'only the older message before the protected newest tool result is shadowed')
})

class RecoverySession {
  constructor(texts) {
    this.events = texts.map((text, index) => ({
      seq: index,
      type: 'tool/result',
      data: {
        message: {
          role: 'tool',
          toolCallId: `big-${index}`,
          isError: false,
          content: [{ type: 'text', text }],
        },
      },
    }))
    this.surface = { nodes: this.events.map(event => event.seq), replaceGeneration: 0 }
  }
  get seq() { return this.events.length }
  eventAt(seq) { return this.events[Number(seq)] }
  deriveEventMessage(event) { return event?.data?.message ?? null }
  append(inputs) {
    for (const [type, payload, opts] of inputs) {
      const seq = this.events.length
      const event = { seq, type, data: structuredClone(payload) }
      if (opts) Object.assign(event, opts)
      this.events.push(event)
      if (type === 'tool/result') {
        const index = this.surface.nodes.indexOf(opts.surfaceOp.startSeq)
        this.surface.nodes.splice(index, 1, seq)
        this.surface.replaceGeneration += 1
      }
    }
    return this.events.slice(-inputs.length)
  }
}

const recoveryCtx = {
  tokenMeter: {
    estimateMessage(message) {
      return Math.ceil((message?.content ?? []).map(block => block.text ?? '').join('').length / 4)
    },
  },
}

function recoveryRouteNodes(session) {
  return session.surface.nodes.map(seq => ({
    seq,
    tokens: recoveryCtx.tokenMeter.estimateMessage(session.deriveEventMessage(session.eventAt(seq))),
  }))
}

test('A03: emergency reduction excludes its own preview so repeated rounds cannot shrink or re-head it', () => {
  const original = `HEAD ${'x'.repeat(8_000)} TAIL`
  const session = new RecoverySession([original])
  const first = reduceOversizedResults(recoveryCtx, session, recoveryRouteNodes(session))
  assert.ok(first !== null)
  assert.equal(first.replaced.length, 1)
  const replacement = session.eventAt(session.surface.nodes[0]).data.message.content[0].text
  assert.equal((replacement.match(/\[context-curator: oversized tool result/g) ?? []).length, 1)
  const eventsAfterFirst = session.events.length

  assert.deepEqual(planEmergencyReductions(recoveryCtx, session, recoveryRouteNodes(session)), [],
    'the generated preview is not eligible for another reduction')
  assert.equal(reduceOversizedResults(recoveryCtx, session, recoveryRouteNodes(session)), null)
  assert.equal(session.events.length, eventsAfterFirst, 'no prune/replacement events are appended again')
  assert.equal(session.surface.replaceGeneration, 1)
  assert.equal(session.eventAt(session.surface.nodes[0]).data.message.content[0].text, replacement)
  assert.equal(session.events[0].data.message.content[0].text, original, 'the raw original stays untouched')
})

test('A03: older untouched oversized results are still reduced after previews are excluded', () => {
  const originals = ['a'.repeat(20_000), 'b'.repeat(18_000), 'c'.repeat(16_000), 'd'.repeat(8_000)]
  const session = new RecoverySession(originals)
  const first = reduceOversizedResults(recoveryCtx, session, recoveryRouteNodes(session))
  assert.ok(first !== null)
  assert.equal(first.replaced.length, 3, 'the batch limit still applies to original oversized results')
  assert.equal(session.surface.nodes.length, 4)

  const second = reduceOversizedResults(recoveryCtx, session, recoveryRouteNodes(session))
  assert.ok(second !== null)
  assert.equal(second.replaced.length, 1, 'the remaining original result is reduced on the next round')
  assert.equal(second.replaced[0].seq, 3)
  assert.equal(planEmergencyReductions(recoveryCtx, session, recoveryRouteNodes(session)).length, 0)
  assert.equal(reduceOversizedResults(recoveryCtx, session, recoveryRouteNodes(session)), null)

  const previews = session.surface.nodes
    .map(seq => session.eventAt(seq))
    .filter(event => event.type === 'tool/result')
  assert.equal(previews.length, 4)
  for (const event of previews) {
    const text = event.data.message.content[0].text
    assert.equal((text.match(/\[context-curator: oversized tool result/g) ?? []).length, 1,
      'each preview carries exactly one generated header')
  }
  assert.deepEqual(session.events.slice(0, 4).map(event => event.data.message.content[0].text), originals)
})

/** One large historical exchange plus a protected latest instruction. */
function appendCheckpointHistory(session) {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'old instruction '.repeat(750) }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', assistantEvent(1, [
    { type: 'text', text: 'old answer '.repeat(750) },
  ]), { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'latest instruction' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

test('E07: a lease release failure after a committed checkpoint never replaces its result', async () => {
  const session = pressureSession('audit-release-failure')
  appendCheckpointHistory(session)
  const gateWaits = []
  const lease = {
    released: false,
    async release(options = {}) {
      gateWaits.push(options.gateWaitMs)
      throw new Error('lease gate is busy')
    },
  }
  const logs = []
  const engine = bareEngine({ stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-audit-e07-')) }, {
    flush: async () => true,
  })
  // Mirror the production wiring: the engine's own serializer reports a release
  // failure as a diagnostic instead of failing the completed checkpoint.
  engine.serializer = new SessionSerializer(async () => lease, {
    onReleaseError: (releasedSession, error) => engine.reportLeaseReleaseFailure(releasedSession, error),
  })
  engine.log = (event, fields = {}) => { logs.push({ event, ...fields }) }
  const result = await engine.compactIfNeeded({ session }, 'pressure', signal)
  assert.ok(result !== null && result.compactionId !== undefined,
    'the committed checkpoint stays successful despite the failed cleanup')
  assert.equal(gateWaits.length, 2, 'the release is retried exactly once')
  assert.equal(gateWaits[0], undefined)
  assert.equal(gateWaits[1], 1_000, 'the retry is bounded by a shortened gate wait')
  assert.equal(engine.failureBackoff.has(session), false, 'cleanup never arms a compaction backoff')
  const health = engine.sessionHealth.get(session.id)
  assert.equal(health.phase, 'idle')
  assert.equal(health.lastFailure, null)
  assert.match(health.leaseReleaseError.message, /lease gate is busy/)
  const diagnostic = logs.find(entry => entry.event === 'lease-release-failed')
  assert.ok(diagnostic !== undefined, 'the final release failure is logged as a diagnostic')
  assert.match(diagnostic.message, /lease gate is busy/)
})

test('E04/E08: a concurrent abort never hides an unconfirmed persistence failure', async () => {
  const session = pressureSession('audit-abort-persistence')
  appendCheckpointHistory(session)
  const controller = new AbortController()
  const host = new Error('host storage rejected the write')
  host.code = 'EIO'
  const engine = bareEngine({ stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-audit-e08-')) }, {
    flush: async () => {
      controller.abort(new Error('operator cancelled while the host was writing'))
      throw host
    },
  })
  await assert.rejects(
    () => engine.compactIfNeeded({ session }, 'pressure', controller.signal),
    error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN' && error.hostCode === 'EIO',
  )
  const health = engine.sessionHealth.get(session.id)
  assert.equal(health.phase, 'failed', 'a durability failure is not reported as an idle cancellation')
  assert.equal(health.persistenceUnknown, true)
  assert.equal(health.lastFailure.code, 'CURATION_PERSISTENCE_UNCERTAIN')
  assert.equal(health.lastFailure.hostCode, 'EIO')
  assert.equal(engine.failureBackoff.has(session), false, 'a cancelled turn still arms no backoff')
})
