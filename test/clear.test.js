import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../config.js'
import { planClear, shortPath, stableKey } from '../plan-clear.js'
import { applyClear } from '../clear-apply.js'
import { POLL_TOOLS, READ_ONLY_TOOLS } from '../config.js'

const baseResult = {
  callId: 'c',
  args: null,
  chars: 100,
  isError: false,
  hasNonText: false,
  turn: 1,
  ptc: null,
  resultKey: 'same',
}
const baseRules = {
  minResultChars: 10,
  maxReplacementsPerPass: 40,
  staleRead: false,
  duplicateCalls: false,
  stalePolls: false,
  ptcDuplicatePrograms: false,
  excludeTools: [],
  duplicateTools: READ_ONLY_TOOLS,
  pollTools: POLL_TOOLS,
}

test('a later partial read does not supersede an earlier whole read', () => {
  const rules = { ...baseRules, staleRead: true }
  const partialOnly = planClear({
    currentTurn: 2,
    rules,
    results: [
      { ...baseResult, seq: 1, callId: 'r1', name: 'read', args: { file_path: 'a.js' } },
      { ...baseResult, seq: 2, callId: 'r2', name: 'read', args: { file_path: 'a.js', offset: 10, limit: 5 } },
    ],
  })
  assert.equal(partialOnly.length, 0)
  const afterWhole = planClear({
    currentTurn: 2,
    rules,
    results: [
      { ...baseResult, seq: 1, callId: 'r1', name: 'read', args: { file_path: 'a.js' } },
      { ...baseResult, seq: 2, callId: 'r2', name: 'read', args: { file_path: 'a.js', offset: 10, limit: 5 } },
      { ...baseResult, seq: 3, callId: 'r3', name: 'read', args: { file_path: 'a.js' } },
    ],
  })
  assert.deepEqual(afterWhole.map(item => item.seq), [1, 2])
})

test('failed or non-text later calls never supersede an earlier successful result', () => {
  const rules = { ...baseRules, duplicateCalls: true }
  const failed = planClear({
    currentTurn: 2,
    rules,
    results: [
      { ...baseResult, seq: 1, callId: 'a', name: 'read', args: { file_path: 'a.js' } },
      { ...baseResult, seq: 2, callId: 'b', name: 'read', args: { file_path: 'a.js' }, isError: true },
    ],
  })
  assert.equal(failed.length, 0)
  const image = planClear({
    currentTurn: 2,
    rules,
    results: [
      { ...baseResult, seq: 1, callId: 'a', name: 'read', args: { file_path: 'a.js' } },
      { ...baseResult, seq: 2, callId: 'b', name: 'read', args: { file_path: 'a.js' }, hasNonText: true },
    ],
  })
  assert.equal(image.length, 0)
})

test('PTC clearing requires identical results, not merely identical read-only code', () => {
  const rules = { ...baseRules, ptcDuplicatePrograms: true }
  const item = (seq, resultKey) => ({
    ...baseResult,
    seq,
    callId: `p${seq}`,
    name: 'run_code',
    ptc: { readOnly: true, code: 'await tools.read({ file_path: "a.js" })' },
    resultKey,
  })
  assert.equal(planClear({ currentTurn: 2, rules, results: [item(1, 'old time'), item(2, 'new time')] }).length, 0)
  const equal = planClear({ currentTurn: 2, rules, results: [item(1, 'same'), item(2, 'same')] })
  assert.deepEqual(equal.map(entry => entry.seq), [1])
})

class FakeClearSession {
  constructor(events) {
    this.events = []
    this.seq = 0
    this.surface = { nodes: [] }
    for (const event of events) this.push(event.type, event.data, event.seq)
  }

  push(type, data, requestedSeq) {
    const event = { type, data, seq: requestedSeq ?? this.events.length }
    this.events[event.seq] = event
    this.seq = Math.max(this.seq, event.seq + 1)
    return event
  }

  eventAt(seq) {
    return this.events[Number(seq)]
  }

  deriveEventMessage(event) {
    return event?.type === 'tool/result' ? event.data.message : null
  }

  append(batch) {
    if (!Array.isArray(batch)) throw new Error('test session expects an atomic batch')
    const created = []
    for (const [type, data] of batch) {
      const event = this.push(type, data)
      created.push(event)
      if (type === 'tool/result') this.surface.nodes.push(event.seq)
    }
    return created
  }
}

function clearSession() {
  const call = id => ({ type: 'tool/call', data: { callId: id, name: 'read', arguments: '{"file_path":"a.js"}' } })
  const resultEvent = (id, seq, text) => ({
    type: 'tool/result',
    seq,
    data: {
      turn: 1,
      message: { toolCallId: id, isError: false, content: [{ type: 'text', text }], role: 'tool' },
    },
  })
  const session = new FakeClearSession([
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { ...call('r1'), seq: 1 },
    resultEvent('r1', 2, 'x'.repeat(300)),
    { ...call('r2'), seq: 3 },
    resultEvent('r2', 4, 'y'.repeat(300)),
    { ...call('r3'), seq: 5 },
    resultEvent('r3', 6, 'z'.repeat(300)),
    { type: 'turn/end', seq: 7, data: { turn: 1 } },
    { type: 'turn/start', seq: 8, data: { turn: 2 } },
  ])
  session.surface.nodes = [2, 4, 6]
  return session
}

function clearCtx() {
  return {
    tokenMeter: {
      estimateMessage(message) {
        return message.content?.[0]?.text?.length ?? 0
      },
    },
    logger: { warn() {} },
  }
}

test('applyClear applies a category floor before the pass cap and writes atomically', () => {
  const config = resolveConfig({
    clear: {
      enabled: true,
      minClearTokens: 10,
      minResultChars: 10,
      maxReplacementsPerPass: 1,
    },
  })
  const session = clearSession()
  const applied = applyClear(clearCtx(), session, config, {
    duplicateTools: READ_ONLY_TOOLS,
    pollTools: POLL_TOOLS,
  })
  assert.equal(applied.applied, 1, 'two old duplicates qualify, but the final cap is one')
  const appended = session.events.slice(9)
  assert.deepEqual(appended.map(event => event.type), ['compaction/prune', 'tool/result'])
  assert.equal(appended[0].data.shadowedRange.start, 2)
})

test('applyClear writes nothing when the category saving floor is not reached', () => {
  const config = resolveConfig({
    clear: {
      enabled: true,
      minClearTokens: 100_000,
      minResultChars: 10,
    },
  })
  const session = clearSession()
  const applied = applyClear(clearCtx(), session, config, {
    duplicateTools: READ_ONLY_TOOLS,
    pollTools: POLL_TOOLS,
  })
  assert.equal(applied.applied, 0)
  assert.equal(session.seq, 9)
})

test('the saving floor is measured on replacements actually written under the cap', () => {
  const config = resolveConfig({
    clear: {
      enabled: true,
      minClearTokens: 300,
      minResultChars: 10,
      maxReplacementsPerPass: 1,
    },
  })
  const session = clearSession()
  const applied = applyClear(clearCtx(), session, config, {
    duplicateTools: READ_ONLY_TOOLS,
    pollTools: POLL_TOOLS,
  })
  // Each of the two candidates saves ~193 tokens; the pre-cap total (~386)
  // clears 300, but one capped write (~193) does not. It must not spend a
  // cache invalidation for a pass below the configured floor.
  assert.equal(applied.applied, 0)
  assert.equal(session.seq, 9)
})

test('a non-qualifying standard category cannot consume the cap and starve a qualifying PTC pass', () => {
  const events = [{ type: 'turn/start', seq: 0, data: { turn: 1 } }]
  let seq = 1
  const add = (type, data) => events.push({ type, data, seq: seq++ })
  const directResult = id => ({
    type: 'tool/result',
    seq: seq++,
    data: {
      turn: 1,
      message: { toolCallId: id, isError: false, role: 'tool', content: [{ type: 'text', text: 'n'.repeat(300) }] },
    },
  })
  add('tool/call', { callId: 'n1', name: 'read', arguments: '{"file_path":"a.js"}' })
  events.push(directResult('n1'))
  add('tool/call', { callId: 'n2', name: 'read', arguments: '{"file_path":"a.js"}' })
  events.push(directResult('n2'))
  const code = 'await tools.read({ file_path: "p.txt" })'
  for (const id of ['p1', 'p2']) {
    add('tool/call', { callId: id, name: 'run_code', arguments: JSON.stringify({ code, description: 'read' }) })
    add('tool/ptc-dispatch-start', {
      subCallId: `${id}-sub`, parentCallId: id, name: 'read', arguments: { file_path: 'p.txt' },
    })
    add('tool/ptc-dispatch', {
      subCallId: `${id}-sub`, parentCallId: id, name: 'read', isError: false, content: [{ type: 'text', text: 'p' }],
    })
    add('tool/result', {
      turn: 1,
      message: {
        toolCallId: id,
        isError: false,
        role: 'tool',
        content: [{ type: 'text', text: 'R'.repeat(300) }],
      },
    })
  }
  add('turn/end', { turn: 1 })
  add('turn/start', { turn: 2 })
  const session = new FakeClearSession(events)
  session.surface.nodes = [2, 4, 8, 12]

  const config = resolveConfig({
    clear: {
      enabled: true,
      minClearTokens: 100_000,
      ptcMinClearTokens: 10,
      minResultChars: 10,
      maxReplacementsPerPass: 1,
    },
  })
  const applied = applyClear(clearCtx(), session, config, {
    duplicateTools: READ_ONLY_TOOLS,
    pollTools: POLL_TOOLS,
  })
  assert.equal(applied.applied, 1)
  const firstAppend = session.events.find(event => event.seq >= seq)
  assert.equal(firstAppend.type, 'compaction/prune')
  assert.equal(firstAppend.data.shadowedRange.start, 8, 'the qualifying PTC replacement must be selected')
})

test('stable keys and path clipping are deterministic', () => {
  assert.equal(stableKey({ b: 1, a: [2, { z: 3 }] }), '{"a":[2,{"z":3}],"b":1}')
  assert.equal(shortPath('C:\\very\\long\\path', 12).startsWith('…'), true)
})
