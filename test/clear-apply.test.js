import test from 'node:test'
import assert from 'node:assert/strict'
import { applyClear } from '../clear-apply.js'
import { resolveConfig } from '../config.js'

/** One session with two duplicate reads of the same path on the surface. */
function fakeSession(textLength = 5000) {
  const message = (callId) => ({
    role: 'tool',
    toolCallId: callId,
    content: [{ type: 'text', text: 'x'.repeat(textLength) }],
  })
  const events = new Map([
    [0, { seq: 0, type: 'turn/start', data: { turn: 1 } }],
    [1, { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{"file_path":"a.js"}' } }],
    [2, { seq: 2, type: 'tool/result', data: { message: message('c1') } }],
    [3, { seq: 3, type: 'tool/call', data: { callId: 'c2', name: 'read', arguments: '{"file_path":"a.js"}' } }],
    [4, { seq: 4, type: 'tool/result', data: { message: message('c2') } }],
  ])
  const appends = []
  return {
    appends,
    seq: 5,
    surface: { nodes: [2, 4] },
    eventAt: seq => events.get(Number(seq)),
    deriveEventMessage: event => (event.type === 'tool/result' ? event.data.message : null),
    append(type, data, options) {
      const seq = 10 + appends.length
      appends.push({ type, data, options, seq })
      return { seq }
    },
  }
}

/** The meter prices a message by its text length, so the tombstone is cheaper. */
const meter = { estimateMessage: message => message.content[0].text.length }
const ctx = { tokenMeter: meter }
const options = { duplicateTools: ['read', 'grep', 'glob'], pollTools: [] }

test('a pass below minClearTokens writes nothing', () => {
  const session = fakeSession()
  const config = resolveConfig({ clear: { enabled: true, minClearTokens: 100_000 } })
  const result = applyClear(ctx, session, config, options)
  assert.deepEqual(result, { applied: 0, charsRemoved: 0, estimatedTokens: 0 })
  assert.equal(session.appends.length, 0, 'no durable replacement is attempted')
})

test('a worthwhile pass lands the shadow-price pair per replacement', () => {
  const session = fakeSession()
  const config = resolveConfig({ clear: { enabled: true, minClearTokens: 1000 } })
  const result = applyClear(ctx, session, config, options)
  assert.equal(result.applied, 1)
  assert.ok(result.estimatedTokens >= 1000)
  assert.ok(result.charsRemoved > 0)
  assert.equal(session.appends.length, 2, 'one prune event plus one replacement')
  assert.equal(session.appends[0].type, 'compaction/prune')
  assert.equal(session.appends[1].type, 'tool/result')
  assert.deepEqual(session.appends[1].options.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 2 })
  assert.ok(session.appends[1].data.message.content[0].text.length < 5000)
})