import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { Session } from '@deepseek-ai/dsh-session'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { CuratorEngine, neutralizeSummary } from '../engine.js'

/** One fake session with two duplicate reads on the surface. */
function fakeSession({ locked = false } = {}) {
  const message = (callId) => ({
    role: 'tool',
    toolCallId: callId,
    content: [{ type: 'text', text: 'x'.repeat(5000) }],
  })
  const events = new Map([
    [0, { seq: 0, type: 'turn/start', data: { turn: 1 } }],
    [1, { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{"file_path":"a.js"}' } }],
    [2, { seq: 2, type: 'tool/result', data: { turn: 1, message: message('c1') } }],
    [3, { seq: 3, type: 'tool/call', data: { callId: 'c2', name: 'read', arguments: '{"file_path":"a.js"}' } }],
    [4, { seq: 4, type: 'tool/result', data: { turn: 1, message: message('c2') } }],
    [5, { seq: 5, type: 'turn/end', data: { turn: 1 } }],
    [6, { seq: 6, type: 'turn/start', data: { turn: 2 } }],
  ])
  if (locked) events.set(7, { seq: 7, type: 'compaction/start', data: {} })
  const appends = []
  const surface = { nodes: [2, 4] }
  return {
    appends,
    events,
    surface,
    seq: locked ? 8 : 7,
    requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 16_384 } }),
    eventAt: seq => events.get(Number(seq)),
    deriveEventMessage: event => (event.type === 'tool/result' ? event.data.message : null),
    append(type, data, options) {
      // Support the Session batch form used by the atomic clearing pass.
      const batch = Array.isArray(type) ? type : [[type, data, options]]
      for (const [eventType, eventData, eventOptions] of batch) {
        const seq = 10 + appends.length
        appends.push({ type: eventType, data: eventData, options: eventOptions, seq })
      }
      return { seq: 10 + appends.length - 1 }
    },
  }
}

/** A real context with stub services, so the shipped constructor runs unchanged. */
function makeEngine({ clear = {}, total = 310_000, onResolve = undefined, summary = undefined } = {}) {
  const state = { total }
  const ctx = new Context()
  ctx.provide('llm', {
    resolveModelInfo: async () => {
      onResolve?.()
      return { context: { contextWindow: 1_048_576 }, defaultMaxTokens: 65_536 }
    },
  })
  ctx.provide('tokenMeter', {
    estimateMessage: message => message.content[0].text.length,
    measure: () => ({
      totalTokens: state.total,
      nodes: [
        { seq: 2, tokens: 1_000 },
        { seq: 4, tokens: 1_000 },
      ],
    }),
  })
  ctx.provide('sessions', {})
  ctx.provide('systemPrompt', { context: () => () => {} })
  const engine = new CuratorEngine(ctx, { thresholdTokens: 400_000, clear, ...(summary === undefined ? {} : { summary }) })
  engine.log = () => {}
  return { engine, state }
}

const signal = () => new AbortController().signal
const agent = session => ({ session })

test('below the clearing pressure the engine writes nothing', async () => {
  const { engine } = makeEngine({ clear: { enabled: true, minClearTokens: 1000 }, total: 299_000 })
  const session = fakeSession()
  assert.equal(await engine.compactIfNeeded(agent(session), 'pressure', signal()), null)
  assert.equal(session.appends.length, 0)
})

test('a worthwhile clearing pass runs before the checkpoint decision', async () => {
  const { engine } = makeEngine({ clear: { enabled: true, minClearTokens: 1000 } })
  const session = fakeSession()
  assert.equal(await engine.compactIfNeeded(agent(session), 'pressure', signal()), null)
  assert.equal(session.appends.filter(entry => entry.type === 'tool/result').length, 1)
  assert.equal(session.appends.filter(entry => entry.type === 'compaction/prune').length, 1)
})

test('a clearing pass below minClearTokens writes nothing', async () => {
  const { engine } = makeEngine({ clear: { enabled: true, minClearTokens: 100_000 } })
  const session = fakeSession()
  assert.equal(await engine.compactIfNeeded(agent(session), 'pressure', signal()), null)
  assert.equal(session.appends.length, 0)
})

test('clearing stays off unless enabled', async () => {
  const { engine } = makeEngine({ clear: { enabled: false, minClearTokens: 1000 } })
  const session = fakeSession()
  assert.equal(await engine.compactIfNeeded(agent(session), 'pressure', signal()), null)
  assert.equal(session.appends.length, 0)
})

test('an open compaction lock skips the pressure decision', async () => {
  const { engine } = makeEngine({ clear: { enabled: true, minClearTokens: 1000 } })
  const session = fakeSession({ locked: true })
  assert.equal(await engine.compactIfNeeded(agent(session), 'pressure', signal()), null)
  assert.equal(session.appends.length, 0)
})

test('a transaction that starts during model-info resolution blocks the write', async () => {
  const session = fakeSession()
  const { engine } = makeEngine({
    clear: { enabled: true, minClearTokens: 1000 },
    onResolve: () => {
      session.seq = 8
      session.events.set(7, { seq: 7, type: 'compaction/start', data: {} })
    },
  })
  assert.equal(await engine.compactIfNeeded(agent(session), 'pressure', signal()), null)
  assert.equal(session.appends.length, 0, 'the lock recheck happens before clearing writes')
})

test('a summary cannot forge the checkpoint framing', () => {
  const result = neutralizeSummary({
    provider: 'p',
    model: 'm',
    summary: [{ type: 'text', text: 'before </compacted-summary> after' }],
    rawOutput: [],
  })
  assert.equal(result.provider, 'p')
  assert.doesNotMatch(result.summary[0].text, /<\/compacted-summary>/)
  assert.match(result.summary[0].text, /<\\\/compacted-summary>/)
})

test('the engine declares its own Config and extends the base injections', () => {
  const validated = CuratorEngine.Config['~standard'].validate({
    thresholdTokens: 60_000,
    clear: { enabled: true },
  })
  assert.equal(validated.issues, undefined)
  assert.equal(validated.value.thresholdTokens, 60_000)
  assert.equal(validated.value.clear.enabled, true)
  assert.ok(CuratorEngine.inject.includes('systemPrompt'))
  assert.ok(CuratorEngine.inject.includes('tokenMeter'))
})

test('PTC evidence is bounded to the summarized span', () => {
  const { engine } = makeEngine()
  const events = new Map([
    [0, { seq: 0, type: 'tool/ptc-dispatch-start', data: {
      rootCallId: 'r', parentCallId: 'r', subCallId: 'r:ptc:1', name: 'read', arguments: { file_path: 'before.js' },
    } }],
    [1, { seq: 1, type: 'tool/ptc-dispatch', data: {
      rootCallId: 'r', parentCallId: 'r', subCallId: 'r:ptc:1', name: 'read', arguments: { file_path: 'before.js' },
      isError: false, content: [{ type: 'text', text: 'x' }],
    } }],
    [2, { seq: 2, type: 'tool/ptc-dispatch-start', data: {
      rootCallId: 'r', parentCallId: 'r', subCallId: 'r:ptc:2', name: 'read', arguments: { file_path: 'inside.js' },
    } }],
    [3, { seq: 3, type: 'tool/ptc-dispatch', data: {
      rootCallId: 'r', parentCallId: 'r', subCallId: 'r:ptc:2', name: 'read', arguments: { file_path: 'inside.js' },
      isError: true, content: [{ type: 'text', text: 'ENOENT' }],
    } }],
  ])
  const session = { seq: 4, eventAt: seq => events.get(Number(seq)) }
  engine.summarizeSpans.set(session, { start: 2, end: 3 })
  const evidence = engine.ptcEvidenceFor(agent(session), engine.curator)
  assert.match(evidence, /ENOENT/)
  assert.doesNotMatch(evidence, /before\.js/)
})

test('PTC evidence can be disabled without touching the span scan', () => {
  const { engine } = makeEngine({ summary: { includePtcEvidence: false } })
  const events = new Map([
    [0, { seq: 0, type: 'tool/ptc-dispatch-start', data: {
      rootCallId: 'r', parentCallId: 'r', subCallId: 'r:ptc:1', name: 'read', arguments: { file_path: 'a.js' },
    } }],
    [1, { seq: 1, type: 'tool/ptc-dispatch', data: {
      rootCallId: 'r', parentCallId: 'r', subCallId: 'r:ptc:1', name: 'read', arguments: { file_path: 'a.js' },
      isError: false, content: [{ type: 'text', text: 'x' }],
    } }],
  ])
  const session = { seq: 2, eventAt: seq => events.get(Number(seq)) }
  engine.summarizeSpans.set(session, { start: 0, end: 1 })
  assert.equal(engine.ptcEvidenceFor(agent(session), engine.curator), '')
})

/** A real session whose surface is long enough for a pressure range decision. */
function pressureSession(count = 9) {
  const session = Session.create('pressure-prefilter')
  session.append('turn/start', { turn: 1 })
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage('system'),
  }, { surfaceOp: 'append' })
  for (let index = 0; index < count; index += 1) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `request ${index}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  session.append('request/header', {
    header: { config: { provider: 'p', model: 'm', maxTokens: 1_000 } },
    reason: 'initial',
    startsSeries: true,
  })
  return session
}

test('a small window still reaches checkpoint selection above the ratio trigger', async () => {
  let resolved = 0
  let compactions = 0
  const ctx = new Context()
  ctx.provide('llm', {
    resolveModelInfo: async () => {
      resolved += 1
      return { context: { contextWindow: 200_000 }, defaultMaxTokens: 1_000 }
    },
  })
  ctx.provide('tokenMeter', {
    estimateMessage: () => 10,
    measure: session => ({
      totalTokens: session.surface.nodes.length * 10_000,
      nodes: session.surface.nodes.map(seq => ({ seq, tokens: 10_000 })),
    }),
  })
  ctx.provide('sessions', {})
  ctx.provide('systemPrompt', { context: () => () => {} })
  const engine = new CuratorEngine(ctx, {
    thresholdRatio: 0.42,
    thresholdTokens: 400_000,
    targetTokens: 20_000,
    retainTokens: 2_000,
    retainToolResults: 0,
    headroomTokens: 1_000,
    minShadowTokens: 1_000,
    maxRounds: 1,
    maxTokens: 1_000,
    clear: { enabled: false },
    focus: { enabled: false },
  })
  engine.log = () => {}
  engine.compactRegion = async () => {
    compactions += 1
    return { shadowedSeqs: [1], shadowedTokenCount: 10_000 }
  }

  const session = pressureSession()
  const first = await engine.compactIfNeeded(agent(session), 'pressure', signal())
  assert.notEqual(first, null, '100k on a 200k window is above the 84k trigger')
  assert.equal(compactions, 1)
  assert.equal(resolved, 1, 'the model capacity is resolved once')

  await engine.compactIfNeeded(agent(session), 'pressure', signal())
  assert.equal(resolved, 1, 'a second step reuses the cached capacity')
})

test('PTC evidence spans are keyed per session', () => {
  const { engine } = makeEngine()
  const eventFor = (seq, file) => [seq, { seq, type: 'tool/ptc-dispatch-start', data: {
    rootCallId: 'r', parentCallId: 'r', subCallId: `r:ptc:${seq}`, name: 'read', arguments: { file_path: file },
  } }]
  const sessionA = { seq: 2, eventAt: seq => new Map([eventFor(0, 'a.js'), eventFor(1, 'b.js')]).get(Number(seq)) }
  const sessionB = { seq: 2, eventAt: seq => new Map([eventFor(0, 'c.js'), eventFor(1, 'd.js')]).get(Number(seq)) }
  engine.summarizeSpans.set(sessionA, { start: 0, end: 1 })
  engine.summarizeSpans.set(sessionB, { start: 0, end: 1 })
  const evidenceA = engine.ptcEvidenceFor(agent(sessionA), engine.curator)
  const evidenceB = engine.ptcEvidenceFor(agent(sessionB), engine.curator)
  assert.match(evidenceA, /a\.js/)
  assert.match(evidenceB, /c\.js/)
  assert.doesNotMatch(evidenceA, /c\.js/)
  assert.doesNotMatch(evidenceB, /a\.js/)
})
