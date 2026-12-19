import test from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { CompactionEngine, ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CuratorEngine } from '../src/compaction/engine.js'
import * as packageRoot from '../src/index.js'
import { SessionSerializer } from '../src/compaction/coordinator.js'
import { extractLedgerFromMessages } from '../src/memory/memory.js'
import { resolveConfig } from '../src/runtime/config.js'
import { Config } from '../src/runtime/settings.js'

class EngineSession {
  constructor(totalTokens = 600) {
    this.id = 'engine-test'
    this.events = [
      { seq: 0, type: 'system/message', data: {} },
    ]
    this.seq = 1
    this.surface = { nodes: [0], replaceGeneration: 0 }
    this.totalTokens = totalTokens
    this.header = { config: { provider: 'p', model: 'm', maxTokens: 0 }, tools: [] }
  }
  eventAt(seq) { return this.events[Number(seq)] }
  requestHeader() { return this.header }
}

class CompactionSession {
  constructor() {
    this.id = 'engine-compaction-session'
    this.events = []
    this.surface = { nodes: [], replaceGeneration: 0 }
    this.header = { config: { provider: 'main', model: 'main', maxTokens: 0 }, tools: [] }
  }
  get seq() { return this.events.length }
  eventAt(seq) { return this.events[Number(seq)] }
  requestHeader() { return this.header }
  toolHistory() { return [] }
  deriveEventMessage(event) {
    return event?.type === 'user/message' || event?.type === 'system/message' ? event.data : null
  }
  append(typeOrBatch, data, options) {
    const inputs = Array.isArray(typeOrBatch) ? typeOrBatch : [[typeOrBatch, data, options]]
    const committed = []
    for (const [type, payload, opts] of inputs) {
      const event = { seq: this.events.length, time: Date.now(), type, data: structuredClone(payload) }
      if (opts !== undefined) {
        event.surfaceOp = opts.surfaceOp
        event.sourceEventSeqs = opts.sourceEventSeqs
      }
      this.events.push(event)
      if (type === 'user/message' || type === 'system/message') {
        const op = opts?.surfaceOp ?? 'append'
        if (op === 'append') this.surface.nodes.push(event.seq)
        else {
          const start = this.surface.nodes.indexOf(op.startSeq)
          const end = this.surface.nodes.indexOf(op.endSeq)
          if (start === -1 || end === -1 || start > end) throw new Error('invalid surface replacement')
          this.surface.nodes.splice(start, end - start + 1, event.seq)
          this.surface.replaceGeneration += 1
        }
      }
      committed.push(event)
    }
    return Array.isArray(typeOrBatch) ? committed : committed[0]
  }
}

function engineFor(session, { failPressure = false } = {}) {
  const engine = Object.create(CuratorEngine.prototype)
  engine.initialConfig = {
    triggerPercent: 60,
    targetPercent: 20,
    retainPercent: 5,
    minShadowPercent: 8,
    memory: { enabled: false },
    focus: { enabled: false },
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
  engine.serializer = new SessionSerializer(null)
  engine.ctx = {
    get() { return undefined },
    tokenMeter: {
      measure(current) {
        return {
          totalTokens: current.totalTokens,
          nodes: current.surface.nodes.map(seq => ({ seq, tokens: current.totalTokens, heuristicTokens: current.totalTokens })),
        }
      },
      estimateMessage() { return 10 },
    },
    llm: {
      async resolveModelInfo() {
        return { context: { contextWindow: 1_000 }, defaultMaxTokens: 0 }
      },
    },
  }
  if (failPressure) {
    engine.pressure = async () => {
      const failure = new Error('summary route unavailable')
      engine.failureBackoff.set(session, { failures: 1, until: Date.now() + 30_000, message: failure.message })
      throw failure
    }
  }
  return engine
}

const signal = new AbortController().signal

test('the package exports the runtime and a CompactionEngine provider', () => {
  assert.equal(packageRoot.default, packageRoot.CuratorRuntime)
  assert.equal(packageRoot.CuratorEngine, CuratorEngine)
  assert.equal(Object.getPrototypeOf(CuratorEngine), CompactionEngine)
  for (const method of ['compactIfNeeded', 'compactNow', 'compactRegion']) {
    assert.equal(typeof CuratorEngine.prototype[method], 'function')
  }
})

test('backoff is consulted only when the current request actually needs curation', async () => {
  const session = new EngineSession(90)
  const engine = engineFor(session)
  engine.failureBackoff.set(session, { failures: 1, until: Date.now() + 60_000, message: 'unavailable' })
  assert.equal(await engine.pressure({ session }, session.requestHeader(), signal, { recordBackoff: true }), null)
  session.totalTokens = 600
  await assert.rejects(
    engine.pressure({ session }, session.requestHeader(), signal, { recordBackoff: true }),
    error => error.code === 'CURATION_BACKOFF',
  )
})

test('a below-admission request is not failed by a trigger that exceeds admission', async () => {
  const session = new EngineSession(100)
  session.header = { config: { provider: 'p', model: 'm', maxTokens: 200 }, tools: [] }
  const engine = engineFor(session)
  engine.initialConfig = {
    triggerPercent: 90,
    targetPercent: 20,
    retainPercent: 5,
    minShadowPercent: 8,
    memory: { enabled: false },
    focus: { enabled: false },
  }
  assert.equal(await engine.compactIfNeeded({ session }, 'pressure', signal), null)
  session.totalTokens = 800
  await assert.rejects(
    engine.compactIfNeeded({ session }, 'pressure', signal),
    /above the .* admission budget/,
  )
})

test('a request inside the admission envelope is not blocked merely because proactive curation failed', async () => {
  const session = new EngineSession(600)
  const engine = engineFor(session, { failPressure: true })
  assert.equal(await engine.compactIfNeeded({ session }, 'pressure', signal), null)
  const backoff = engine.failureBackoff.get(session)
  assert.ok(backoff.until > Date.now(), 'the failed attempt remains visible as backoff')
  session.totalTokens = 1_000
  await assert.rejects(engine.compactIfNeeded({ session }, 'pressure', signal), /summary route unavailable/)
})

test('no safe range defers inside admission but fails above the hard envelope', async () => {
  const safe = new EngineSession(600)
  assert.equal(await engineFor(safe).pressure({ session: safe }, safe.requestHeader(), signal), null)
  const unsafe = new EngineSession(1_000)
  await assert.rejects(
    engineFor(unsafe).pressure({ session: unsafe }, unsafe.requestHeader(), signal),
    error => error.code === 'NO_BALANCED_RANGE',
  )
})

test('recovery and state failures are never deferred merely because the request is inside admission', async () => {
  const session = new EngineSession(600)
  const engine = engineFor(session)
  for (const code of [
    'CURATION_RECOVERY_REQUIRED',
    'CURATION_STATE_NEWER',
    'CURATION_TERMINAL_QUARANTINED',
    'CURATION_PERSISTENCE_UNAVAILABLE',
    'STATE_CORRUPT',
    'STATE_NEWER',
  ]) {
    engine.prepareSession = async () => {
      const error = new Error(`blocked: ${code}`)
      error.code = code
      throw error
    }
    await assert.rejects(
      () => engine.compactIfNeeded({ session }, 'pressure', signal),
      error => error.code === code,
    )
  }

  engine.prepareSession = async () => { throw new Error('unclassified recovery I/O') }
  await assert.rejects(
    () => engine.compactIfNeeded({ session }, 'pressure', signal),
    error => error.code === 'CURATION_RECOVERY_REQUIRED'
      && error.cause?.message === 'unclassified recovery I/O',
  )
})

test('model switch does not defer a recovery failure inside the destination envelope', async () => {
  const ctx = new Context()
  ctx.provide('logger', { info() {}, warn() {} })
  ctx.provide('llm', {
    async resolveModelInfo() { return { context: { contextWindow: 1_000 }, defaultMaxTokens: 0 } },
  })
  ctx.provide('tokenMeter', { measure() { return { totalTokens: 600, nodes: [] } } })
  ctx.provide('sessions', { async flush() {} })
  ctx.provide('systemPrompt', { context() { return () => {} } })
  ctx.provide('tools', { register() { return () => {} } })
  const engine = new CuratorEngine(ctx, {
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-engine-switch-fatal-')),
    triggerPercent: 60,
    targetPercent: 20,
    retainPercent: 5,
    minShadowPercent: 8,
    memory: { enabled: false },
    focus: { enabled: false },
  })
  await engine[Service.init]()
  try {
    const session = new EngineSession(600)
    session.toolHistory = () => []
    session.deriveEventMessage = () => null
    engine.prepareSession = async () => {
      const error = new Error('operator review required')
      error.code = 'CURATION_RECOVERY_REQUIRED'
      throw error
    }
    let downstreamCalls = 0
    await assert.rejects(ctx.waterfall('agent/pre-step', {
      agent: { session, options: {} },
      messages: [],
      signal,
      modelSelection: { provider: 'other', model: 'other' },
    }, () => {
      downstreamCalls += 1
      return Promise.resolve({ kind: 'enter', messages: [] })
    }), error => error.code === 'CURATION_RECOVERY_REQUIRED')
    assert.equal(downstreamCalls, 0)
  } finally {
    await engine.cleanup()
  }
})

test('an already-cancelled pressure attempt records no failure backoff', async () => {
  const session = new EngineSession(600)
  const engine = engineFor(session)
  const controller = new AbortController()
  controller.abort(new Error('user cancelled'))
  await assert.rejects(
    engine.pressure({ session }, session.requestHeader(), controller.signal, { recordBackoff: true }),
    error => error.message === 'user cancelled',
  )
  assert.equal(engine.failureBackoff.has(session), false)
})

test('a false host flush is an uncertain durable commit, not success', async () => {
  const session = new EngineSession(10)
  const engine = engineFor(session)
  engine.ctx.sessions = { async flush() { return false } }
  await assert.rejects(
    engine.committedFlush(session)(),
    error => error.code === 'CURATION_PERSISTENCE_UNCERTAIN',
  )
  assert.equal(engine.unsettledCommits.has(session), true)
})

test('a live durable lock is not closed without proving ownership', async () => {
  const session = new EngineSession(10)
  session.events.push({ seq: 1, type: 'compaction/start', data: { compactionId: 'other-writer', turn: 1 } })
  session.seq = 2
  session.append = undefined
  const engine = engineFor(session)
  await assert.rejects(engine.prepareSession(session), error => error.code === 'CURATION_BUSY')
  assert.equal(session.eventAt(1).type, 'compaction/start')
  assert.equal(session.events.some(event => event.type === 'compaction/end'), false)
})

test('admission includes the messages prepared for the pending step', async () => {
  const session = new EngineSession(600)
  const engine = engineFor(session)
  const safe = await engine.withinAdmission(session, session.requestHeader(), signal, 300)
  assert.equal(safe.total, 900)
  assert.equal(safe.safe, true)
  const unsafe = await engine.withinAdmission(session, session.requestHeader(), signal, 400)
  assert.equal(unsafe.total, 1_000)
  assert.equal(unsafe.safe, false)
})

test('service initialization accepts the reactive Cordis accessor for its own engine', async () => {
  const ctx = new Context()
  ctx.provide('logger', { info() {}, warn() {} })
  ctx.provide('llm', { async resolveModelInfo() { return {} } })
  ctx.provide('tokenMeter', {
    measure(session) {
      return {
        totalTokens: session.totalTokens,
        nodes: session.surface.nodes.map(seq => ({ seq, tokens: session.totalTokens, heuristicTokens: session.totalTokens })),
      }
    },
  })
  ctx.provide('sessions', { async flush() {} })
  ctx.provide('systemPrompt', { context() { return () => {} } })
  ctx.provide('tools', { register() { return () => {} } })
  const engine = new CuratorEngine(ctx, {})
  await assert.doesNotReject(engine[Service.init]())
  await engine.cleanup()
})

test('the registered pre-step hook enters through the real Cordis waterfall below the trigger', async () => {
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
  })
  ctx.provide('sessions', { async flush() {} })
  ctx.provide('systemPrompt', { context() { return () => {} } })
  ctx.provide('tools', { register() { return () => {} } })
  const engine = new CuratorEngine(ctx, {
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-engine-hook-')),
    triggerPercent: 60,
    targetPercent: 20,
    retainPercent: 5,
    minShadowPercent: 8,
    memory: { enabled: false },
    focus: { enabled: false },
  })
  await engine[Service.init]()
  try {
    const session = new EngineSession(90)
    session.toolHistory = () => []
    session.deriveEventMessage = () => null
    const agent = { session, options: {} }
    let downstreamCalls = 0
    const decision = await ctx.waterfall('agent/pre-step', {
      agent,
      messages: [],
      signal,
      modelSelection: { provider: 'p', model: 'm' },
    }, () => {
      downstreamCalls += 1
      return Promise.resolve({ kind: 'enter', messages: [] })
    })
    assert.deepEqual(decision, { kind: 'enter', messages: [] })
    assert.equal(downstreamCalls, 1)
    session.totalTokens = 900
    await assert.rejects(ctx.waterfall('agent/pre-step', {
      agent,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'pending '.repeat(400) }] }],
      signal,
      modelSelection: { provider: 'p', model: 'm' },
    }, () => {
      downstreamCalls += 1
      return Promise.resolve({ kind: 'enter', messages: [] })
    }), /no safe balanced range/)
    assert.equal(downstreamCalls, 1, 'downstream pre-step hooks do not run before failed curation')
  } finally {
    await engine.cleanup()
  }
})

test('the pre-step hook owns a real summarization, replacement, close and flush when over the trigger', async () => {
  const flushes = []
  const logs = []
  let summaryCalls = 0
  const ctx = new Context()
  ctx.provide('logger', { info(line) { logs.push(line) }, warn(line) { logs.push(line) } })
  const estimate = (message) => {
    const content = Array.isArray(message?.content) ? message.content : []
    const text = content.map(block => block.text ?? '').join('')
    return Math.ceil(text.length / 4) + 5
  }
  ctx.provide('tokenMeter', {
    estimateMessage: estimate,
    measure(session) {
      const nodes = session.surface.nodes.map(seq => ({
        seq,
        tokens: estimate(session.deriveEventMessage(session.eventAt(seq))),
        heuristicTokens: estimate(session.deriveEventMessage(session.eventAt(seq))),
      }))
      return { totalTokens: nodes.reduce((sum, node) => sum + node.tokens, 0), nodes }
    },
  })
  ctx.provide('llm', {
    async resolveModelInfo(provider) {
      if (provider === 'summary') return { context: { contextWindow: 50_000 }, defaultMaxTokens: 2_048 }
      if (provider === 'medium') return { context: { contextWindow: 4_000 }, defaultMaxTokens: 0 }
      // Leave room for the fixed curator instruction and one staged rewrite;
      // this route still cannot hold the existing checkpoint, so it must fail
      // closed as "summary is not smaller" after attempting the repair.
      if (provider === 'small') return { context: { contextWindow: 1_400 }, defaultMaxTokens: 0 }
      return { context: { contextWindow: 3_000 }, defaultMaxTokens: 0 }
    },
    async *stream() {
      summaryCalls += 1
      yield { type: 'text-delta', index: 0, text: 'condensed checkpoint' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  ctx.provide('sessions', { async flush(session) { flushes.push(session.id) } })
  ctx.provide('systemPrompt', { context() { return () => {} } })
  ctx.provide('tools', { register() { return () => {} } })
  const engine = new CuratorEngine(ctx, {
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-engine-compact-')),
    modelPolicies: [
      {
        provider: 'main',
        model: 'main',
        triggerPercent: 53,
        targetPercent: 24,
        retainPercent: 6,
        minShadowPercent: 8,
      },
      {
        provider: 'medium',
        model: 'medium',
        triggerPercent: 53,
        targetPercent: 24,
        retainPercent: 6,
        minShadowPercent: 8,
      },
      {
        provider: 'small',
        model: 'small',
        // A checkpoint may carry a durable memory ledger, so keep the small
        // route's trigger comfortably below the post-checkpoint measurement.
        triggerPercent: 50,
        targetPercent: 49,
        retainPercent: 5,
        minShadowPercent: 1,
      },
    ],
  })
  await engine[Service.init]()
  try {
    const session = new CompactionSession()
    session.append('system/message', { content: [{ type: 'text', text: 'system prompt' }], source: { kind: 'system' } }, { surfaceOp: 'append' })
    for (let index = 0; index < 20; index += 1) {
      session.append('user/message', {
        content: [{
          type: 'text',
          text: index === 0
            ? `Always keep instruction 0: ${'evidence '.repeat(48)}`
            : `Continue work item ${index}: ${'evidence '.repeat(120)}`,
        }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })
    }
    session.append('turn/start', { turn: 1 })
    const before = [...session.surface.nodes]
    const agent = { session, options: {} }
    const decision = await ctx.waterfall('agent/pre-step', {
      agent,
      messages: [],
      signal,
      modelSelection: { provider: 'main', model: 'main' },
    }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    assert.deepEqual(decision, { kind: 'enter', messages: [] })
    assert.ok(session.surface.nodes.length < before.length, 'the oldest messages were replaced by a checkpoint')
    const checkpointData = session.eventAt(session.surface.nodes[1]).data
    assert.match(JSON.stringify(checkpointData), /context-ledger/)
    const committedLedger = extractLedgerFromMessages([{
      role: 'user',
      content: checkpointData.content,
      source: { kind: 'compact-checkpoint' },
    }])
    assert.ok(committedLedger?.items.some(item => item.kind === 'directive'), 'committed ledger framing remains parseable')
    assert.equal(session.events.at(-1).type, 'compaction/end')
    assert.equal(session.events.at(-1).data.error, undefined)
    // The memory refresh inside this compaction reused the serializer's own
    // lease (a second acquisition would have failed with MEMORY_IN_USE and the
    // checkpoint above would not exist), and the reuse entry is cleaned up when
    // the task releases the lock.
    assert.equal(engine.memoryLeases.get(session), undefined,
      'the released compaction lease leaves no table entry behind')
  assert.equal(flushes.length, 2, 'the opening intent is flushed before summarization and the commit after it')
    const health = engine.sessionHealth.get(session.id)
    assert.equal(health.phase, 'idle')
    assert.ok(health.lastCheckpoint.after < health.lastCheckpoint.before)
    const mainCalls = summaryCalls
    assert.ok(mainCalls > 1, 'a large span on a small window is staged inside the current model')

    const switched = await ctx.waterfall('agent/pre-step', {
      agent,
      messages: [],
      signal,
      modelSelection: { provider: 'medium', model: 'medium' },
    }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    assert.deepEqual(switched, { kind: 'enter', messages: [] })
    assert.ok(session.surface.nodes.includes(20), 'the latest real user instruction remains verbatim after the switch')
    assert.equal(session.events.at(-1).data.error, undefined)
  assert.equal(flushes.length, 2, 'a destination with enough working room needs no extra checkpoint')
    const switchedHealth = engine.sessionHealth.get(session.id)
    assert.equal(switchedHealth.provider, 'medium')
    assert.ok(switchedHealth.totalTokens <= 2_014)
    assert.equal(summaryCalls, mainCalls, 'a destination with enough room makes no extra model request')

    const smaller = await ctx.waterfall('agent/pre-step', {
      agent,
      messages: [],
      signal,
      modelSelection: { provider: 'small', model: 'small' },
    }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    assert.deepEqual(smaller, { kind: 'enter', messages: [] })
    assert.ok(summaryCalls > 1, 'the smaller route attempted a repair')
    assert.match(session.events.at(-1).data.error, /summary is not smaller/)
    const afterFailure = summaryCalls
    const repeated = await ctx.waterfall('agent/pre-step', {
      agent,
      messages: [],
      signal,
      modelSelection: { provider: 'small', model: 'small' },
    }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    assert.deepEqual(repeated, { kind: 'enter', messages: [] })
    assert.equal(summaryCalls, afterFailure, 'a repeated safe switch does not pay for the known-unsuccessful rewrite again')
    assert.equal(engine.sessionHealth.get(session.id).provider, 'small')
  } finally {
    await engine.cleanup()
  }
})

test('emergency summarization reports an unavailable memory store instead of wedging', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-memory-outage-'))
  const notDirectory = path.join(root, 'state-file')
  writeFileSync(notDirectory, 'not a directory')
  const session = new CompactionSession()
  const estimate = (message) => {
    const text = Array.isArray(message?.content)
      ? message.content.map(block => block.text ?? '').join('')
      : ''
    return Math.ceil(text.length / 4) + 5
  }
  const ctx = {
    get() { return undefined },
    tokenMeter: { estimateMessage: estimate },
    llm: {
      async resolveModelInfo() { return { context: { contextWindow: 20_000 }, defaultMaxTokens: 0 } },
      async *stream() {
        yield { type: 'text-delta', index: 0, text: 'emergency checkpoint' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const engine = Object.create(CuratorEngine.prototype)
  engine.initialConfig = {
    stateDir: notDirectory,
    memory: { enabled: true },
    focus: { enabled: false },
  }
  engine.defaults = resolveConfig({})
  engine.ctx = ctx
  engine.summaryBudgets = new WeakMap()
  engine.modelInfo = new Map()
  engine.log = () => {}
  const input = {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep the critical constraint verbatim in mind.' }] }],
  }
  await assert.rejects(
    engine.summarizeRegion(input, { session, options: {} }, signal),
    error => ['ENOTDIR', 'EEXIST', 'EACCES', 'EPERM'].includes(error?.code)
      || (error?.code === 'STATE_WRITE_FAILED'
        && ['ENOTDIR', 'EEXIST', 'EACCES', 'EPERM'].includes(error?.cause?.code)),
  )
  const result = await engine.summarizeRegion(input, { session, options: {} }, signal, undefined, true)
  assert.match(result.summary.map(block => block.text).join('\n'), /context-memory-unavailable/)
  assert.match(result.summary.map(block => block.text).join('\n'), /Do not assume omitted standing instructions/)
})

test('provider-confirmed overflow allows memory degradation even when the token estimate is below admission', async () => {
  const estimate = (message) => {
    const text = Array.isArray(message?.content) ? message.content.map(block => block.text ?? '').join('') : ''
    return Math.ceil(text.length / 4) + 5
  }
  const ctx = new Context()
  ctx.provide('logger', { info() {}, warn() {} })
  ctx.provide('llm', {
    async resolveModelInfo() { return { context: { contextWindow: 1_000 }, defaultMaxTokens: 0 } },
  })
  ctx.provide('sessions', { async flush() {} })
  ctx.provide('tokenMeter', {
    estimateMessage: estimate,
    measure(session) {
      const nodes = session.surface.nodes.map(seq => {
        const tokens = estimate(session.deriveEventMessage(session.eventAt(seq)))
        return { seq, tokens, heuristicTokens: tokens }
      })
      const surfaceTokens = nodes.reduce((sum, node) => sum + node.tokens, 0)
      return { totalTokens: surfaceTokens, surfaceTokens, nodes }
    },
  })
  const engine = new CuratorEngine(ctx, {
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-mem-overflow-')),
    triggerPercent: 60,
    targetPercent: 20,
    retainPercent: 5,
    minShadowPercent: 8,
    memory: { enabled: false },
    focus: { enabled: false },
  })
  const session = new CompactionSession()
  session.id = 'engine-memory-overflow'
  session.append('system/message', {
    content: [{ type: 'text', text: 's'.repeat(400) }], source: { kind: 'system' },
  }, { surfaceOp: 'append' })
  for (let index = 0; index < 5; index += 1) {
    session.append('user/message', {
      content: [{ type: 'text', text: 'u'.repeat(400) }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
  }
  session.append('turn/start', { turn: 1 })
  const measured = await engine.withinAdmission(session, session.requestHeader(), signal)
  assert.ok(measured.total < measured.policy.admission, 'the provider overflow is below the curator estimate')

  const seen = []
  engine.summarizeRegion = async (input, owner, abort, snapshot, allowMemoryFailure) => {
    seen.push(allowMemoryFailure)
    if (!allowMemoryFailure) {
      const error = new Error('memory store unavailable')
      error.code = 'EACCES'
      throw error
    }
    return { summary: [{ type: 'text', text: 'small' }], provider: 'p', model: 'm' }
  }
  const result = await engine.pressure(
    { session, options: {} }, session.requestHeader(), signal, { ignoreTrigger: true },
  )
  assert.ok(result !== null)
  assert.ok(seen.length > 0)
  assert.equal(seen.every(Boolean), true)
})

test('manual compaction preserves recovery and persistence failures instead of reporting busy', async () => {
  const session = new EngineSession(600)
  const engine = engineFor(session)
  const agent = {
    session,
    options: {},
    runMaintenance: async job => job(new AbortController().signal),
  }
  for (const [code, expected] of [
    ['CURATION_RECOVERY_REQUIRED', 'commit'],
    ['CURATION_STATE_NEWER', 'commit'],
    ['STATE_CORRUPT', 'commit'],
    ['CURATION_PERSISTENCE_UNCERTAIN', 'persistence'],
    ['CURATION_PERSISTENCE_UNAVAILABLE', 'persistence'],
  ]) {
    engine.prepareSession = async () => {
      const error = new Error(`blocked: ${code}`)
      error.code = code
      throw error
    }
    await assert.rejects(
      () => engine.compactNow(agent, new AbortController().signal),
      error => error instanceof ManualCompactionError
        && error.code === expected
        && error.cause?.code === code,
    )
  }

  engine.prepareSession = async () => {
    const error = new Error('compaction already active')
    error.code = 'CURATION_BUSY'
    throw error
  }
  await assert.rejects(
    () => engine.compactNow(agent, new AbortController().signal),
    error => error instanceof ManualCompactionError
      && error.code === 'busy'
      && error.cause?.code === 'CURATION_BUSY',
  )

  engine.prepareSession = async () => {}
  const active = {
    session,
    options: {},
    runMaintenance() { throw new Error('agent already has active work') },
  }
  await assert.rejects(
    () => engine.compactNow(active, new AbortController().signal),
    error => error instanceof ManualCompactionError
      && error.code === 'busy'
      && /active work/.test(error.cause?.message),
  )
})

test('direct engine rows honor nested internal settings and flat overrides together', () => {
  const engine = Object.create(CuratorEngine.prototype)
  engine.defaults = resolveConfig({})
  engine.ctx = { get() { return undefined } }
  engine.initialConfig = {
    triggerPercent: 60,
    memory: { enabled: false, maxArchived: 5 },
    focus: { enabled: false },
    clear: { enabled: true },
  }
  let config = engine.effective()
  assert.equal(config.triggerPercent, 60)
  assert.equal(config.memory.enabled, false)
  assert.equal(config.memory.maxArchived, 5)
  assert.equal(config.focus.enabled, false)
  assert.equal(config.clear.enabled, true)

  engine.initialConfig = { memoryEnabled: false, triggerPercent: 70, stateDir: 'C:/state' }
  config = engine.effective()
  assert.equal(config.triggerPercent, 70)
  assert.equal(config.memory.enabled, false)
  assert.equal(config.stateDir, 'C:/state')
})

test('direct engine rows unwrap real Config refs and keep mixed nested/flat overrides validated', () => {
  const engine = Object.create(CuratorEngine.prototype)
  engine.defaults = resolveConfig({})
  engine.ctx = { get() { return undefined } }
  engine.initialConfig = Config({
    triggerPercent: 60,
    targetPercent: 25,
    retainPercent: 5,
    minShadowPercent: 10,
    clearEnabled: true,
    memoryEnabled: false,
    focusEnabled: false,
    summaryLanguage: 'zh',
  })
  let config = engine.effective()
  assert.equal(config.triggerPercent, 60)
  assert.equal(config.targetPercent, 25)
  assert.equal(config.retainPercent, 5)
  assert.equal(config.minShadowPercent, 10)
  assert.equal(config.clear.enabled, true)
  assert.equal(config.memory.enabled, false)
  assert.equal(config.focus.enabled, false)
  assert.equal(config.summary.language, 'zh')

  const live = Config({ triggerPercent: 58, clearEnabled: true })
  engine.initialConfig = {
    triggerPercent: live.triggerPercent,
    clearEnabled: live.clearEnabled,
    clear: { enabled: false },
    memory: { enabled: false, maxArchived: 7 },
  }
  config = engine.effective()
  assert.equal(config.triggerPercent, 58)
  assert.equal(config.clear.enabled, true, 'the flat live override wins over the nested value')
  assert.equal(config.memory.enabled, false)
  assert.equal(config.memory.maxArchived, 7)

  engine.initialConfig = { memory: { enabled: false }, bogusKey: true }
  assert.throws(() => engine.effective(), /unknown config key/)
})

test('a failed model-switch repair arms backoff and the next turn short-circuits it', async () => {
  const ctx = new Context()
  ctx.provide('logger', { info() {}, warn() {} })
  ctx.provide('llm', {
    async resolveModelInfo() { return { context: { contextWindow: 1_000 }, defaultMaxTokens: 0 } },
  })
  ctx.provide('tokenMeter', {
    measure(session) {
      return {
        totalTokens: session.totalTokens,
        nodes: session.surface.nodes.map(seq => ({
          seq, tokens: session.totalTokens, heuristicTokens: session.totalTokens,
        })),
      }
    },
    estimateMessage() { return 10 },
  })
  ctx.provide('sessions', { async flush() {} })
  ctx.provide('systemPrompt', { context() { return () => {} } })
  ctx.provide('tools', { register() { return () => {} } })
  const engine = new CuratorEngine(ctx, {
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-engine-switch-backoff-')),
    triggerPercent: 60,
    targetPercent: 20,
    retainPercent: 5,
    minShadowPercent: 8,
    memory: { enabled: false },
    focus: { enabled: false },
  })
  await engine[Service.init]()
  try {
    const session = {
      id: 'engine-switch-backoff',
      totalTokens: 980,
      events: [{ seq: 0, type: 'system/message', data: {} }],
      surface: { nodes: [0], replaceGeneration: 0 },
      eventAt(seq) { return this.events[Number(seq)] },
      requestHeader() { return { config: { provider: 'p', model: 'm', maxTokens: 0 }, tools: [] } },
      toolHistory() { return [] },
      deriveEventMessage() { return null },
    }
    const agent = { session, options: {} }
    let pressureCalls = 0
    engine.pressure = async () => {
      pressureCalls += 1
      throw new Error('summary route cannot fit this destination')
    }
    let downstreamCalls = 0
    const next = () => {
      downstreamCalls += 1
      return Promise.resolve({ kind: 'enter', messages: [] })
    }
    await assert.rejects(ctx.waterfall('agent/pre-step', {
      agent,
      messages: [],
      signal,
      modelSelection: { provider: 'other', model: 'other' },
    }, next), error => error.code === 'MODEL_SWITCH_COMPACTION_FAILED'
      && error.cause?.message === 'summary route cannot fit this destination')
    assert.equal(pressureCalls, 1)
    const backoff = engine.failureBackoff.get(session)
    assert.ok(backoff.until > Date.now(), 'the unsafe switch failure remains visible as backoff')
    assert.equal(backoff.outsideAdmission, true)

    // The destination cannot become safe without a successful rewrite, so a
    // repeated attempt inside the window would only pay for the same failing
    // full summarization again.
    await assert.rejects(ctx.waterfall('agent/pre-step', {
      agent,
      messages: [],
      signal,
      modelSelection: { provider: 'other', model: 'other' },
    }, next), error => error.code === 'MODEL_SWITCH_COMPACTION_FAILED'
      && error.cause?.code === 'CURATION_BACKOFF'
      // The diagnostic names the measurement that actually failed.
      && /980 measured tokens vs 950 admitted/.test(error.cause.message))
    assert.equal(pressureCalls, 1, 'the backoff window short-circuits the repeated repair')
    assert.equal(downstreamCalls, 0, 'an unsafe destination never reaches downstream pre-step hooks')
  } finally {
    await engine.cleanup()
  }
})

test('an unmeasurable admission probe is recorded as unknown and never fails fast', async () => {
  const ctx = new Context()
  ctx.provide('logger', { info() {}, warn() {} })
  ctx.provide('llm', {
    async resolveModelInfo() { return { context: { contextWindow: 1_000 }, defaultMaxTokens: 0 } },
  })
  ctx.provide('tokenMeter', {
    measure(session) {
      return {
        totalTokens: session.totalTokens,
        nodes: session.surface.nodes.map(seq => ({
          seq, tokens: session.totalTokens, heuristicTokens: session.totalTokens,
        })),
      }
    },
  })
  ctx.provide('sessions', { async flush() {} })
  ctx.provide('systemPrompt', { context() { return () => {} } })
  ctx.provide('tools', { register() { return () => {} } })
  const engine = new CuratorEngine(ctx, {
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-engine-switch-unknown-')),
    triggerPercent: 60,
    targetPercent: 20,
    retainPercent: 5,
    minShadowPercent: 8,
    memory: { enabled: false },
    focus: { enabled: false },
  })
  await engine[Service.init]()
  try {
    const session = {
      id: 'engine-switch-unknown-admission',
      totalTokens: 980,
      events: [{ seq: 0, type: 'system/message', data: {} }],
      surface: { nodes: [0], replaceGeneration: 0 },
      eventAt(seq) { return this.events[Number(seq)] },
      requestHeader() { return { config: { provider: 'p', model: 'm', maxTokens: 0 }, tools: [] } },
      toolHistory() { return [] },
      deriveEventMessage() { return null },
    }
    const agent = { session, options: {} }
    // A meter/model-info failure leaves the destination unmeasured: that is not
    // proof it does not fit.
    engine.withinAdmission = async () => { throw new Error('the token meter is unavailable') }
    let pressureCalls = 0
    engine.pressure = async () => {
      pressureCalls += 1
      throw new Error('summary route cannot fit this destination')
    }
    const next = () => Promise.resolve({ kind: 'enter', messages: [] })
    const modelSelection = { provider: 'other', model: 'other' }
    await assert.rejects(ctx.waterfall('agent/pre-step', {
      agent, messages: [], signal, modelSelection,
    }, next), error => error.code === 'MODEL_SWITCH_COMPACTION_FAILED'
      && error.cause?.message === 'summary route cannot fit this destination')
    const backoff = engine.failureBackoff.get(session)
    assert.equal(backoff.admissionUnknown, true, 'the unknown measurement is recorded as unknown')
    assert.equal(backoff.outsideAdmission, undefined,
      'an unmeasured destination must not be recorded as outside its envelope')
    assert.deepEqual(backoff.route, { provider: 'other', model: 'other' })
    // A later turn may still attempt the real repair: "unknown" never claims
    // "known not to fit", so no repair is skipped.
    await assert.rejects(ctx.waterfall('agent/pre-step', {
      agent, messages: [], signal, modelSelection,
    }, next), error => error.code === 'MODEL_SWITCH_COMPACTION_FAILED'
      && !/outside its admission envelope/.test(error.cause?.message ?? ''))
    assert.equal(pressureCalls, 2, 'the unknown record never short-circuits the repair')
  } finally {
    await engine.cleanup()
  }
})

test('the memory lease table keys by Session identity so shared ids cannot swap handles', async () => {
  const engine = Object.create(CuratorEngine.prototype)
  const leases = new Map()
  const releases = []
  const serializer = new SessionSerializer(async session => {
    const lease = {
      released: false,
      async release() {
        releases.push(session.name)
        lease.released = true
      },
    }
    leases.set(session, lease)
    return engine.trackMemoryLease(session, lease)
  })
  // Two distinct Session instances that happen to share an id.
  const first = { id: 'shared-id', name: 'first' }
  const second = { id: 'shared-id', name: 'second' }
  const observed = await Promise.all([
    serializer.run(first, async () => {
      // Yield so the other session acquires and publishes its handle while this
      // task is still inside its own critical section.
      await new Promise(resolve => setTimeout(resolve, 30))
      return engine.memoryLeases.get(first)
    }),
    serializer.run(second, async () => {
      await new Promise(resolve => setTimeout(resolve, 10))
      return engine.memoryLeases.get(second)
    }),
  ])
  assert.equal(observed[0], leases.get(first), 'the first session keeps its own lease handle')
  assert.equal(observed[1], leases.get(second), 'the second session keeps its own lease handle')
  assert.notEqual(observed[0], observed[1])
  assert.deepEqual([...releases].sort(), ['first', 'second'],
    'both leases were released by their own task')
  assert.equal(engine.memoryLeases.get(first), undefined)
  assert.equal(engine.memoryLeases.get(second), undefined)
})

test('the tracked memory lease forwards the bounded release options to the real release', async () => {
  const engine = Object.create(CuratorEngine.prototype)
  const session = { id: 'lease-option-session' }
  const gateWaits = []
  const lease = {
    released: false,
    async release(options = {}) {
      gateWaits.push(options?.gateWaitMs)
      // Stay busy: the serializer retries the release exactly once.
      throw new Error('lease gate is busy')
    },
  }
  // Production wiring: the serializer acquires through trackMemoryLease, so
  // the wrapped release is what releaseTaskLease actually calls.
  const serializer = new SessionSerializer(
    async () => engine.trackMemoryLease(session, lease),
    { onReleaseError: () => {} },
  )
  const value = await serializer.run(session, async () => 'committed checkpoint')
  assert.equal(value, 'committed checkpoint')
  assert.deepEqual(gateWaits, [undefined, 1_000],
    'the retry reaches the real release with the shortened gate wait instead of the default')
  assert.equal(engine.memoryLeases.get(session), undefined,
    'the tracked handle is retired even though its release kept failing')
})

test('a lease handle without a release method is reported instead of silently succeeding', async () => {
  const engine = Object.create(CuratorEngine.prototype)
  engine.ctx = { get() { return undefined } }
  engine.sessionHealth = new Map()
  const logs = []
  engine.log = (event, fields = {}) => { logs.push({ event, ...fields }) }
  const session = { id: 'lease-unsupported-session' }
  const serializer = new SessionSerializer(
    async () => ({ held: true }),
    { onReleaseError: (current, error, lease) => engine.reportLeaseReleaseFailure(current, error, lease) },
  )
  const value = await serializer.run(session, async () => 'committed checkpoint')
  assert.equal(value, 'committed checkpoint',
    'a broken cleanup contract never replaces the task result')
  const diagnostic = logs.find(entry => entry.event === 'lease-release-unsupported')
  assert.ok(diagnostic !== undefined, 'the missing release method is reported, not swallowed')
  assert.equal(diagnostic.code, 'CURATION_LEASE_RELEASE_UNSUPPORTED')
  const health = engine.sessionHealth.get('lease-unsupported-session')
  assert.equal(health.leaseReleaseUnsupported.code, 'CURATION_LEASE_RELEASE_UNSUPPORTED')
  assert.equal(health.leaseReleaseError, undefined,
    'a contract gap is not published as an ordinary release failure')
})

test('a failure backoff recorded for a route the user left does not block the current route', async () => {
  const session = new EngineSession(600)
  const engine = engineFor(session)
  engine.noteFailure(session, new Error('the small-window model could not fit'), {
    header: { config: { provider: 'small', model: 'tiny' } },
  })
  assert.deepEqual(engine.failureBackoff.get(session).route, { provider: 'small', model: 'tiny' })
  // The recorded destination still honors its own window.
  await assert.rejects(
    engine.pressure(
      { session },
      { config: { provider: 'small', model: 'tiny', maxTokens: 0 }, tools: [] },
      signal,
      { recordBackoff: true },
    ),
    error => error.code === 'CURATION_BACKOFF',
  )
  // Back on the safe model, the abandoned route's failure must not turn into a
  // CURATION_BACKOFF that drags the whole turn down.
  const result = await engine.pressure(
    { session }, session.requestHeader(), signal, { recordBackoff: true },
  )
  assert.equal(result, null)
  assert.equal(engine.failureBackoff.has(session), true,
    'the record stays visible for diagnostics after being ignored')
})
