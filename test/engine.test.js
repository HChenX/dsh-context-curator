import test from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CuratorEngine } from '../engine.js'
import { SessionSerializer } from '../coordinator.js'
import { resolveConfig } from '../config.js'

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
  engine.initialConfig = { memory: { enabled: false }, focus: { enabled: false } }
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
    memory: { enabled: false },
    focus: { enabled: false },
  })
  await engine[Service.init]()
  try {
    const session = new EngineSession(90)
    session.toolHistory = () => []
    session.deriveEventMessage = () => null
    const agent = { session, options: {} }
    const decision = await ctx.waterfall('agent/pre-step', {
      agent,
      messages: [],
      signal,
      modelSelection: { provider: 'p', model: 'm' },
    }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    assert.deepEqual(decision, { kind: 'enter', messages: [] })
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
      if (provider === 'small') return { context: { contextWindow: 1_500 }, defaultMaxTokens: 0 }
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
    summarizationProvider: 'summary',
    summarizationModel: 'summary-model',
  })
  await engine[Service.init]()
  try {
    const session = new CompactionSession()
    session.append('system/message', { content: [{ type: 'text', text: 'system prompt' }], source: { kind: 'system' } }, { surfaceOp: 'append' })
    for (let index = 0; index < 20; index += 1) {
      session.append('user/message', {
        content: [{ type: 'text', text: `instruction ${index}: ${'evidence '.repeat(48)}` }],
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
    assert.match(JSON.stringify(session.eventAt(session.surface.nodes[1]).data), /context-ledger/)
    assert.equal(session.events.at(-1).type, 'compaction/end')
    assert.equal(session.events.at(-1).data.error, undefined)
    assert.equal(flushes.length, 1)
    const health = engine.sessionHealth.get(session.id)
    assert.equal(health.phase, 'idle')
    assert.ok(health.lastCheckpoint.after < health.lastCheckpoint.before)

    const switched = await ctx.waterfall('agent/pre-step', {
      agent,
      messages: [],
      signal,
      modelSelection: { provider: 'medium', model: 'medium' },
    }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    assert.deepEqual(switched, { kind: 'enter', messages: [] })
    assert.ok(session.surface.nodes.includes(20), 'the latest real user instruction remains verbatim after the switch')
    assert.equal(session.events.at(-1).data.error, undefined)
    assert.equal(flushes.length, 1, 'a destination with enough working room needs no extra checkpoint')
    const switchedHealth = engine.sessionHealth.get(session.id)
    assert.equal(switchedHealth.provider, 'medium')
    assert.ok(switchedHealth.totalTokens <= 2_014)
    assert.equal(summaryCalls, 1)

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
