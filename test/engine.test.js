import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { CuratorEngine } from '../engine.js'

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
    [2, { seq: 2, type: 'tool/result', data: { message: message('c1') } }],
    [3, { seq: 3, type: 'tool/call', data: { callId: 'c2', name: 'read', arguments: '{"file_path":"a.js"}' } }],
    [4, { seq: 4, type: 'tool/result', data: { message: message('c2') } }],
  ])
  if (locked) events.set(5, { seq: 5, type: 'compaction/start', data: {} })
  const appends = []
  const surface = { nodes: [2, 4] }
  return {
    appends,
    surface,
    seq: locked ? 6 : 5,
    requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 16_384 } }),
    eventAt: seq => events.get(Number(seq)),
    deriveEventMessage: event => (event.type === 'tool/result' ? event.data.message : null),
    append(type, data, options) {
      const seq = 10 + appends.length
      appends.push({ type, data, options, seq })
      return { seq }
    },
  }
}

/** A real context with stub services, so the shipped constructor runs unchanged. */
function makeEngine({ clear = {}, total = 310_000 } = {}) {
  const state = { total }
  const ctx = new Context()
  ctx.provide('llm', {
    resolveModelInfo: async () => ({ context: { contextWindow: 1_048_576 }, defaultMaxTokens: 65_536 }),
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
  const engine = new CuratorEngine(ctx, { thresholdTokens: 400_000, clear })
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