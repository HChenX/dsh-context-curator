import test from 'node:test'
import assert from 'node:assert/strict'
import { applyClear, currentTurnOf } from '../clear-apply.js'
import { resolveConfig } from '../config.js'

/** One session with two duplicate reads of the same path on the surface. */
function fakeSession(textLength = 5000, { failAppend = false } = {}) {
  const message = (callId) => ({
    role: 'tool',
    toolCallId: callId,
    content: [{ type: 'text', text: 'x'.repeat(textLength) }],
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
  const appends = []
  return {
    appends,
    seq: 7,
    surface: { nodes: [2, 4] },
    eventAt: seq => events.get(Number(seq)),
    deriveEventMessage: event => (event.type === 'tool/result' ? event.data.message : null),
    append(type, data, options) {
      // The production Session accepts a batch of [type, data, opts] tuples;
      // the fake flattens it so assertions still see one entry per event.
      const batch = Array.isArray(type) ? type : [[type, data, options]]
      if (failAppend) throw new Error('session rejected the batch')
      for (const [eventType, eventData, eventOptions] of batch) {
        const seq = 10 + appends.length
        appends.push({ type: eventType, data: eventData, options: eventOptions, seq })
      }
      return { seq: 10 + appends.length - 1 }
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

test('a rejected batch leaves neither a prune nor a replacement behind', () => {
  const session = fakeSession(5000, { failAppend: true })
  const config = resolveConfig({ clear: { enabled: true, minClearTokens: 1000 } })
  const result = applyClear(ctx, session, config, options)
  assert.deepEqual(result, { applied: 0, charsRemoved: 0, estimatedTokens: 0 })
  assert.equal(session.appends.length, 0, 'the atomic batch committed nothing')
})

test('a closed turn is not reported as the current turn', () => {
  const events = new Map([
    [0, { seq: 0, type: 'turn/start', data: { turn: 1 } }],
    [1, { seq: 1, type: 'turn/end', data: { turn: 1 } }],
  ])
  const session = { seq: 2, eventAt: seq => events.get(Number(seq)) }
  assert.equal(currentTurnOf(session), null)
})

/** A PTC session with the same read-only program on two surface results. */
function ptcSession() {
  const events = [
    [0, { seq: 0, type: 'turn/start', data: { turn: 1 } }],
    [1, { seq: 1, type: 'tool/call', data: {
      callId: 'r1', name: 'run_code', arguments: JSON.stringify({ code: 'await tools.read({ file_path: "a.js" })' }),
    } }],
    [7, { seq: 7, type: 'tool/call', data: {
      callId: 'r2', name: 'run_code', arguments: JSON.stringify({ code: 'await tools.read({ file_path: "a.js" })' }),
    } }],
  ]
  for (const [callId, base] of [['r1', 2], ['r2', 8]]) {
    const sub = `${callId}:ptc:1`
    events.push([base, { seq: base, type: 'tool/ptc-dispatch-start', data: {
      rootCallId: callId, parentCallId: callId, subCallId: sub, name: 'read', arguments: { file_path: 'a.js' },
    } }])
    events.push([base + 1, { seq: base + 1, type: 'tool/ptc-dispatch', data: {
      rootCallId: callId, parentCallId: callId, subCallId: sub, name: 'read', arguments: { file_path: 'a.js' },
      isError: false, content: [{ type: 'text', text: 'x'.repeat(5000) }],
    } }])
    events.push([base + 2, { seq: base + 2, type: 'tool/result', data: {
      turn: 1,
      message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'summary '.repeat(800) }] },
    } }])
  }
  events.push([11, { seq: 11, type: 'turn/end', data: { turn: 1 } }])
  events.push([12, { seq: 12, type: 'turn/start', data: { turn: 2 } }])
  const map = new Map(events)
  const appends = []
  return {
    appends,
    seq: 13,
    surface: { nodes: [4, 10] },
    eventAt: seq => map.get(Number(seq)),
    deriveEventMessage: event => (event.type === 'tool/result' ? event.data.message : null),
    append(type, data, options) {
      const batch = Array.isArray(type) ? type : [[type, data, options]]
      for (const [eventType, eventData, eventOptions] of batch) {
        appends.push({ type: eventType, data: eventData, options: eventOptions, seq: 13 + appends.length })
      }
      return { seq: 13 + appends.length - 1 }
    },
  }
}

test('duplicate read-only PTC run_code results use the PTC saving threshold', () => {
  const session = ptcSession()
  const config = resolveConfig({
    clear: { enabled: true, minClearTokens: 1_000_000, ptcMinClearTokens: 1, minResultChars: 10 },
  })
  const result = applyClear(ctx, session, config, options)
  assert.equal(result.applied, 1)
  assert.equal(session.appends[0].type, 'compaction/prune')
  assert.match(session.appends[1].data.message.content[0].text, /PTC program/)
})

test('PTC and standard clearing floors are independent', () => {
  const events = new Map()
  const surface = []
  const appends = []
  let seq = 0
  const add = (type, data) => {
    const event = { seq, type, data }
    events.set(seq, event)
    seq += 1
    return event
  }
  const result = (callId, text) => {
    const event = add('tool/result', {
      turn: 1,
      message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] },
    })
    surface.push(event.seq)
  }
  add('turn/start', { turn: 1 })
  add('tool/call', { callId: 'c1', name: 'read', arguments: '{"file_path":"a.js"}' })
  result('c1', 'x'.repeat(5000))
  add('tool/call', { callId: 'c2', name: 'read', arguments: '{"file_path":"a.js"}' })
  result('c2', 'x'.repeat(5000))
  for (const [callId] of [['r1'], ['r2']]) {
    add('tool/call', {
      callId,
      name: 'run_code',
      arguments: JSON.stringify({ code: 'await tools.read({ file_path: "a.js" })' }),
    })
    const sub = `${callId}:ptc:1`
    add('tool/ptc-dispatch-start', {
      rootCallId: callId, parentCallId: callId, subCallId: sub, name: 'read', arguments: { file_path: 'a.js' },
    })
    add('tool/ptc-dispatch', {
      rootCallId: callId, parentCallId: callId, subCallId: sub, name: 'read', arguments: { file_path: 'a.js' },
      isError: false, content: [{ type: 'text', text: 'content' }],
    })
    result(callId, 'y'.repeat(12_000))
  }
  add('turn/end', { turn: 1 })
  add('turn/start', { turn: 2 })
  const session = {
    seq,
    surface: { nodes: surface },
    eventAt: value => events.get(Number(value)),
    deriveEventMessage: event => (event.type === 'tool/result' ? event.data.message : null),
    append(type, data, options) {
      const batch = Array.isArray(type) ? type : [[type, data, options]]
      for (const [eventType, eventData, eventOptions] of batch) {
        appends.push({ type: eventType, data: eventData, options: eventOptions, seq: seq + appends.length })
      }
      return { seq: seq + appends.length - 1 }
    },
  }
  const config = resolveConfig({
    clear: { enabled: true, minClearTokens: 40_000, ptcMinClearTokens: 2_000, minResultChars: 10 },
  })
  const cleared = applyClear(
    { tokenMeter: { estimateMessage: message => message.content[0].text.length / 4 } },
    session,
    config,
    options,
  )
  assert.equal(cleared.applied, 1)
  assert.ok(cleared.estimatedTokens > 2_000)
  const prunes = appends.filter(entry => entry.type === 'compaction/prune')
  assert.equal(prunes.length, 1, 'only the PTC category met its floor')
  const replacement = appends.find(entry => entry.type === 'tool/result')
  assert.match(replacement.data.message.content[0].text, /PTC program/)
})