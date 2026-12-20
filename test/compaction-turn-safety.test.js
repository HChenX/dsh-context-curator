import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { CuratorEngine } from '../src/compaction/engine.js'

const signal = new AbortController().signal

/**
 * Minimal append-only session for drive-level pressure tests. It implements
 * only what the curator reads here: a mutable surface, event lookup and token
 * weights. Messages carry real roles/content so buildInput can render them.
 */
class TurnSession {
  constructor(id) {
    this.id = `turn-safety-${id}`
    this.events = []
    this.surface = { nodes: [], replaceGeneration: 0 }
    this.weights = new Map()
    this.header = { config: { provider: 'main', model: 'main', maxTokens: 0 }, tools: [] }
  }

  get seq() { return this.events.length }
  eventAt(seq) { return this.events[Number(seq)] }
  requestHeader() { return this.header }
  toolHistory() { return [] }

  deriveEventMessage(event) {
    if (event === undefined || event === null) return null
    if (event.type === 'user/message' || event.type === 'system/message') {
      return {
        role: event.type === 'system/message' ? 'system' : 'user',
        content: event.data.content,
        ...(event.data.source === undefined ? {} : { source: event.data.source }),
      }
    }
    if (event.type === 'assistant/message' || event.type === 'tool/result') {
      return event.data?.message ?? null
    }
    return null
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
      const op = opts?.surfaceOp
      if (op === 'append') {
        this.surface.nodes.push(event.seq)
      } else if (op !== undefined && typeof op === 'object' && op.op === 'replace') {
        const start = this.surface.nodes.indexOf(op.startSeq)
        const end = this.surface.nodes.indexOf(op.endSeq)
        if (start === -1 || end === -1 || start > end) throw new Error('invalid surface replacement')
        this.surface.nodes.splice(start, end - start + 1, event.seq)
        this.surface.replaceGeneration += 1
      }
      committed.push(event)
    }
    return Array.isArray(typeOrBatch) ? committed : committed[0]
  }

  addSurface(type, payload, tokens) {
    const event = this.append(type, payload, { surfaceOp: 'append' })
    if (tokens !== undefined) this.weights.set(event.seq, tokens)
    return event
  }

  addSystem(tokens = 2_000) {
    this.addSurface('system/message', {
      role: 'system',
      content: [{ type: 'text', text: 'system prompt' }],
      source: { kind: 'system' },
    }, tokens)
  }

  addUser(text, tokens = 100) {
    return this.addSurface('user/message', {
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }, tokens)
  }

  addAssistant(text, tokens = 3_000, turn = 1, step = 1) {
    return this.addSurface('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'text', text }] },
      turn,
      step,
    }, tokens)
  }
}

function estimate(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  const text = content.map(block => block.text ?? '').join('')
  return Math.ceil(text.length / 4) + 8
}

async function harness(id, { script } = {}) {
  const calls = []
  const logs = []
  const ctx = new Context()
  ctx.provide('logger', { info(line) { logs.push(line) }, warn(line) { logs.push(line) } })
  ctx.provide('tokenMeter', {
    estimateMessage: estimate,
    measure(session) {
      const nodes = session.surface.nodes.map(seq => {
        const message = session.deriveEventMessage(session.eventAt(seq))
        const tokens = session.weights.get(seq) ?? estimate(message)
        return { seq, tokens, heuristicTokens: tokens }
      })
      return { totalTokens: nodes.reduce((sum, node) => sum + node.tokens, 0), nodes }
    },
  })
  ctx.provide('llm', {
    async resolveModelInfo() {
      return { context: { contextWindow: 100_000 }, defaultMaxTokens: 0 }
    },
    async *stream(options) {
      calls.push(options)
      const output = script === undefined ? 'condensed middle checkpoint' : script(options, calls.length - 1)
      if (output instanceof Error) throw output
      yield { type: 'text-delta', index: 0, text: output }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  ctx.provide('sessions', { async flush() {} })
  ctx.provide('systemPrompt', { context() { return () => {} } })
  ctx.provide('tools', { register() { return () => {} } })
  const engine = new CuratorEngine(ctx, {
    stateDir: mkdtempSync(path.join(os.tmpdir(), `curator-turn-safety-${id}-`)),
    memory: { enabled: false },
    focus: { enabled: false },
    modelPolicies: [{
      provider: 'main',
      model: 'main',
      triggerPercent: 20,
      targetPercent: 12,
      retainPercent: 4,
      minShadowPercent: 8,
    }],
  })
  await engine[Service.init]()
  return { ctx, engine, calls, logs }
}

function preStep(ctx, agent) {
  return ctx.waterfall('agent/pre-step', {
    agent,
    messages: [],
    signal,
    modelSelection: { provider: 'main', model: 'main' },
  }, () => Promise.resolve({ kind: 'enter', messages: [] }))
}

test('a protected first user message no longer blocks pre-step pressure: an interior range is summarized', async () => {
  const { ctx, engine, calls } = await harness('interior')
  try {
    const session = new TurnSession('interior')
    session.addSystem()
    const protectedEvent = session.addUser('Fix the bug without changing the public API.', 100)
    for (let index = 0; index < 8; index += 1) {
      session.addAssistant(`older middle work item ${index}: ${'detail '.repeat(80)}`)
    }
    session.append('turn/start', { turn: 1 })
    const agent = { session, options: {} }
    assert.equal(ctx.tokenMeter.measure(session).totalTokens, 26_100)

    await preStep(ctx, agent)

    assert.equal(calls.length, 1, 'one interior checkpoint is generated')
    const summaryEvent = session.events.find(event => event.type === 'compaction/summary')
    assert.ok(summaryEvent)
    assert.deepEqual(summaryEvent.data.shadowedRange, { start: 2, end: 6 })
    assert.deepEqual(summaryEvent.data.shadowedSeqs, [2, 3, 4, 5, 6])
    assert.equal(summaryEvent.data.shadowedSeqs.includes(protectedEvent.seq), false)
    assert.ok(session.surface.nodes.includes(protectedEvent.seq), 'the protected user message stays on the surface')
    assert.equal(session.eventAt(protectedEvent.seq).data.content[0].text, 'Fix the bug without changing the public API.')
    for (const seq of [2, 3, 4, 5, 6]) assert.equal(session.surface.nodes.includes(seq), false)
    for (const seq of [7, 8, 9]) assert.ok(session.surface.nodes.includes(seq), 'the newest tail stays verbatim')
    const checkpoint = session.events.find(event => event.type === 'user/message'
      && event.data?.source?.kind === 'compact-checkpoint')
    assert.ok(session.surface.nodes.includes(checkpoint.seq))
    assert.equal(checkpoint.surfaceOp.startSeq, 2)
    assert.equal(checkpoint.surfaceOp.endSeq, 6)

    const anchor = calls[0].messages.find(message => String(message.content?.[0]?.text ?? '').includes('<retained-user-instruction'))
    assert.ok(anchor, 'the summarizer receives the protected instruction as read-only context')
    assert.match(anchor.content[0].text, /<retained-user-instruction seq="1">/)
    assert.match(anchor.content[0].text, /Fix the bug without changing the public API\./)
    assert.match(calls[0].messages.at(-1).content[0].text, /read-only copy of the latest real user instruction/)
    assert.ok(ctx.tokenMeter.measure(session).totalTokens < 20_000, 'the interior checkpoint drops below the trigger')
    assert.equal(engine.sessionHealth.get(session.id).lastFailure, null)
  } finally {
    await engine.cleanup()
  }
})

test('turn-stopping compacts above the trigger while the turn is still open, before turn/end', async () => {
  const { ctx, engine, calls } = await harness('turn-end')
  try {
    const session = new TurnSession('turn-end')
    session.addSystem()
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const protectedEvent = session.addUser('Continue the long single-turn refactor.', 100)
    for (let index = 0; index < 8; index += 1) {
      session.addAssistant(`turn work item ${index}: ${'detail '.repeat(80)}`)
    }
    session.append('step/end', { turn: 1, step: 1 })
    const agent = { session, options: {} }

    await ctx.serial('agent/turn-stopping', { agent, turn: 1, signal })

    assert.equal(calls.length, 1)
    const stepEnd = session.events.findIndex(event => event.type === 'step/end')
    const start = session.events.findIndex(event => event.type === 'compaction/start')
    const summary = session.events.findIndex(event => event.type === 'compaction/summary')
    const end = session.events.findIndex(event => event.type === 'compaction/end')
    assert.ok(start > stepEnd && summary > start && end > summary, 'compaction events land after step/end')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const turnEnd = session.events.findIndex(event => event.type === 'turn/end')
    assert.ok(end < turnEnd, 'the checkpoint is committed before turn/end')
    assert.ok(session.surface.nodes.includes(protectedEvent.seq))
    assert.equal(session.events[start].data.turn, 1, 'automatic compaction stays inside its open turn')
    assert.equal(engine.sessionHealth.get(session.id).phase, 'idle')
    assert.ok(engine.sessionHealth.get(session.id).lastCheckpoint)
  } finally {
    await engine.cleanup()
  }
})

test('turn-stopping does nothing below the trigger and skips an aborted turn', async () => {
  const { ctx, engine, calls } = await harness('turn-end-calm')
  try {
    const session = new TurnSession('calm')
    session.addSystem()
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.addUser('short request', 100)
    session.addAssistant('short answer', 3_000)
    session.append('step/end', { turn: 1, step: 1 })
    const agent = { session, options: {} }
    await ctx.serial('agent/turn-stopping', { agent, turn: 1, signal })
    assert.equal(calls.length, 0, 'below the trigger no summarization is started')
    assert.equal(session.events.some(event => event.type.startsWith('compaction/')), false)

    for (let index = 0; index < 8; index += 1) session.addAssistant(`more work ${index}: ${'detail '.repeat(80)}`)
    const aborted = new AbortController()
    aborted.abort()
    await ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: aborted.signal })
    assert.equal(calls.length, 0, 'an aborted turn is never compacted eagerly')
  } finally {
    await engine.cleanup()
  }
})

test('a failed eager compression records the failure but never rejects the finished turn', async () => {
  const { ctx, engine, calls } = await harness('turn-end-failure', {
    script: () => new Error('summary stream failed'),
  })
  try {
    const session = new TurnSession('failure')
    session.addSystem()
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.addUser('long request', 100)
    for (let index = 0; index < 8; index += 1) session.addAssistant(`work ${index}: ${'detail '.repeat(80)}`)
    session.append('step/end', { turn: 1, step: 1 })
    const agent = { session, options: {} }

    await ctx.serial('agent/turn-stopping', { agent, turn: 1, signal })

    assert.equal(calls.length, 1)
    const end = session.events.find(event => event.type === 'compaction/end')
    assert.ok(end, 'the failed attempt closes its durable marker')
    assert.ok(end.data.error)
    const health = engine.sessionHealth.get(session.id)
    assert.equal(health.phase, 'failed')
    assert.match(health.lastFailure.message, /summary stream failed/)
    const protectedStillThere = session.events.some(event => event.type === 'user/message'
      && event.data?.source?.kind === 'user')
    assert.equal(protectedStillThere, true, 'the failed eager attempt leaves the live history untouched')
  } finally {
    await engine.cleanup()
  }
})

test('proactive pressure above admission reduces an oversized tool result when no balanced range exists', async () => {
  const { ctx, engine, calls } = await harness('emergency')
  try {
    const session = new TurnSession('emergency')
    session.addSystem(2_000)
    session.addSurface('tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: 'call_big',
        content: [{ type: 'text', text: `BIG_HEAD ${'oversized output '.repeat(800)} BIG_TAIL` }],
      },
    }, 100_000)
    session.addUser('latest instruction stays whole', 100)
    const agent = { session, options: {} }
    assert.equal(ctx.tokenMeter.measure(session).totalTokens, 102_100, 'above the 95_000 admission envelope')

    const result = await engine.compactIfNeeded(agent, 'pressure', signal)

    assert.equal(calls.length, 0, 'no model summary can help; the emergency reduction is deterministic')
    assert.ok(result?.emergencyReduction, 'the proactive path records the emergency reduction')
    assert.ok(result.emergencyReduction.savedTokens > 0)
    assert.ok(session.events.some(event => event.type === 'compaction/prune'))
    assert.ok(ctx.tokenMeter.measure(session).totalTokens <= 95_000)
    const health = engine.sessionHealth.get(session.id)
    assert.equal(health.phase, 'idle')
    assert.ok(health.lastEmergencyReduction)
    assert.equal(health.lastFailure, null)
    assert.ok(session.surface.nodes.includes(0), 'the system head stays')
    const user = session.events.find(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
    assert.ok(session.surface.nodes.includes(user.seq), 'the protected user message is never replaced by emergency reduction')
    const replacement = session.events.find(event => event.type === 'tool/result' && event.surfaceOp?.op === 'replace')
    assert.ok(replacement)
    assert.match(replacement.data.message.content[0].text, /context-curator: oversized tool result/)
  } finally {
    await engine.cleanup()
  }
})
