import test from 'node:test'
import assert from 'node:assert/strict'
import { planClear, shortPath, stableKey } from '../src/compaction/plan-clear.js'
import { planClearInputs, selectClearEntries } from '../src/compaction/clear-apply.js'
import { POLL_TOOLS, READ_ONLY_TOOLS } from '../src/runtime/config.js'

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

test('a later read supersedes only the same file and bounded window', () => {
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
  assert.deepEqual(afterWhole.map(item => item.seq), [1],
    'a whole-file window does not cover the earlier offset window')

  const sameWindow = planClear({
    currentTurn: 2,
    rules,
    results: [
      { ...baseResult, seq: 1, callId: 'r1', name: 'read', args: { file_path: 'a.js', offset: 10, limit: 5 } },
      { ...baseResult, seq: 2, callId: 'r2', name: 'read', args: { file_path: 'a.js', offset: 10, limit: 5 } },
    ],
  })
  assert.deepEqual(sameWindow.map(item => item.seq), [1])

  const truncatedDefault = planClear({
    currentTurn: 2,
    rules,
    results: [
      { ...baseResult, seq: 1, callId: 'r1', name: 'read', args: { file_path: 'big.txt', offset: 2501, limit: 100 } },
      { ...baseResult, seq: 2, callId: 'r2', name: 'read', args: { file_path: 'big.txt' } },
    ],
  })
  assert.deepEqual(truncatedDefault, [],
    'a default-capped read does not contain a later page read earlier')

  const afterEdit = planClear({
    currentTurn: 2,
    rules,
    results: [
      { ...baseResult, seq: 1, callId: 'r1', name: 'read', args: { file_path: 'a.js' } },
      { ...baseResult, seq: 2, callId: 'r2', name: 'read', args: { file_path: 'a.js', offset: 10, limit: 5 } },
      { ...baseResult, seq: 3, callId: 'w1', name: 'edit', args: { file_path: 'a.js', old_string: 'a', new_string: 'b' } },
    ],
  })
  assert.deepEqual(afterEdit.map(item => item.seq), [1, 2],
    'an edit still invalidates every earlier read window')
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

test('incremental job output and paged schedule listings are never treated as replaceable polls', () => {
  assert.deepEqual([...POLL_TOOLS].sort(), ['job_list', 'schedule_view'])
  const rules = {
    ...baseRules,
    stalePolls: true,
    pollTools: [...POLL_TOOLS, 'job_output', 'schedule_list'],
  }
  const result = (seq, name, args, text) => ({
    ...baseResult,
    seq,
    callId: `p${seq}`,
    name,
    args,
    chars: [...text].length,
    resultKey: text,
  })
  const protectedResults = [
    result(1, 'job_output', { job_id: 'job-1' }, `chunk one ${'a'.repeat(240)}`),
    result(2, 'job_output', { job_id: 'job-1' }, `chunk two ${'b'.repeat(240)}`),
    result(3, 'schedule_list', { offset: 0, limit: 20 }, `page one ${'c'.repeat(240)}`),
    result(4, 'schedule_list', { offset: 20, limit: 20 }, `page two ${'d'.repeat(240)}`),
  ]
  assert.deepEqual(planClear({ currentTurn: 2, rules, results: protectedResults }), [])

  const snapshotResults = [
    result(1, 'job_list', {}, `jobs before ${'e'.repeat(240)}`),
    result(2, 'job_list', {}, `jobs after ${'f'.repeat(240)}`),
    result(3, 'schedule_view', { id: 's1' }, `view before ${'g'.repeat(240)}`),
    result(4, 'schedule_view', { id: 's1' }, `view after ${'h'.repeat(240)}`),
    result(5, 'schedule_view', { id: 's2' }, `other task ${'i'.repeat(240)}`),
  ]
  assert.deepEqual(
    planClear({ currentTurn: 2, rules, results: snapshotResults }).map(item => item.seq),
    [1, 3],
    'whole-list and per-task view snapshots keep only the newest success',
  )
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
  }
}

function runClearPlan(ctx, session, budgets, options) {
  const plan = planClearInputs(ctx, session, budgets, options)
  if (plan.inputs.length > 0) session.append(plan.inputs)
  return plan
}

test('the clearing plan applies a category floor before the pass cap', () => {
  const budgets = { minClearTokens: 10, ptcMinClearTokens: 10 }
  const session = clearSession()
  const plan = runClearPlan(clearCtx(), session, budgets, {
    duplicateTools: READ_ONLY_TOOLS,
    pollTools: POLL_TOOLS,
    rules: { minResultChars: 10, maxReplacementsPerPass: 1 },
  })
  assert.equal(plan.entries.length, 1, 'two old duplicates qualify, but the final cap is one')
  const appended = session.events.slice(9)
  assert.deepEqual(appended.map(event => event.type), ['compaction/prune', 'tool/result'])
  assert.equal(appended[0].data.shadowedRange.start, 2)
})

test('the clearing plan is empty when the category saving floor is not reached', () => {
  const budgets = { minClearTokens: 100_000, ptcMinClearTokens: 100_000 }
  const session = clearSession()
  const plan = runClearPlan(clearCtx(), session, budgets, {
    duplicateTools: READ_ONLY_TOOLS,
    pollTools: POLL_TOOLS,
    rules: { minResultChars: 10 },
  })
  assert.equal(plan.entries.length, 0)
  assert.equal(session.seq, 9)
})

test('the saving floor is measured on replacements actually written under the cap', () => {
  const budgets = { minClearTokens: 300, ptcMinClearTokens: 300 }
  const session = clearSession()
  const plan = runClearPlan(clearCtx(), session, budgets, {
    duplicateTools: READ_ONLY_TOOLS,
    pollTools: POLL_TOOLS,
    rules: { minResultChars: 10, maxReplacementsPerPass: 1 },
  })
  // Each of the two candidates saves ~193 tokens; the pre-cap total (~386)
  // clears 300, but one capped write (~193) does not. It must not spend a
  // cache invalidation for a pass below the configured floor.
  assert.equal(plan.entries.length, 0)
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

  const budgets = { minClearTokens: 100_000, ptcMinClearTokens: 10 }
  const plan = runClearPlan(clearCtx(), session, budgets, {
    duplicateTools: READ_ONLY_TOOLS,
    pollTools: POLL_TOOLS,
    rules: { minResultChars: 10, maxReplacementsPerPass: 1 },
  })
  assert.equal(plan.entries.length, 1)
  const firstAppend = session.events.find(event => event.seq >= seq)
  assert.equal(firstAppend.type, 'compaction/prune')
  assert.equal(firstAppend.data.shadowedRange.start, 8, 'the qualifying PTC replacement must be selected')
})

test('stable keys and path clipping are deterministic', () => {
  assert.equal(stableKey({ b: 1, a: [2, { z: 3 }] }), '{"a":[2,{"z":3}],"b":1}')
  assert.equal(shortPath('C:\\very\\long\\path', 12).startsWith('…'), true)
})

function workspaceClearOptions(rules = {}) {
  return {
    duplicateTools: READ_ONLY_TOOLS,
    pollTools: POLL_TOOLS,
    rules: { minResultChars: 10, ...rules },
  }
}

/**
 * Scripted session using the real DSH event shapes: `workspace-root/change`
 * carries `{ cwd, host?: { id, cwd } }`, and tool calls/results are separate
 * events so the call-time workspace can differ from the result-time one.
 */
function scriptedClearSession(ops, options = {}) {
  const events = [{ type: 'turn/start', seq: 0, data: { turn: 1 } }]
  let seq = 1
  const surface = []
  const push = (type, data) => {
    const event = { type, data, seq: seq++ }
    events.push(event)
    return event
  }
  for (const op of ops) {
    if (op.op === 'workspace') push('workspace-root/change', op.data)
    else if (op.op === 'legacy-workspace') push('working-directory/change', op.data)
    else if (op.op === 'call') {
      push('tool/call', {
        turn: 1, step: 1, callId: op.callId, name: op.name, arguments: JSON.stringify(op.args),
      })
    } else if (op.op === 'ptc-start') {
      push('tool/ptc-dispatch-start', {
        subCallId: `${op.callId}-sub`,
        parentCallId: op.callId,
        name: 'read',
        arguments: { file_path: 'src/ptc.txt' },
      })
    } else if (op.op === 'ptc-dispatch') {
      push('tool/ptc-dispatch', {
        subCallId: `${op.callId}-sub`,
        parentCallId: op.callId,
        name: 'read',
        isError: false,
        content: [{ type: 'text', text: 'ptc-read-output' }],
      })
    } else if (op.op === 'result') {
      const event = push('tool/result', {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: op.callId,
          isError: false,
          content: [{ type: 'text', text: op.text ?? `${op.callId}:${'x'.repeat(300)}` }],
        },
      })
      surface.push(event.seq)
    } else if (op.op === 'turn') {
      push('turn/end', { turn: 1 })
      push('turn/start', { turn: 2 })
    } else {
      throw new Error(`unknown scripted op: ${op.op}`)
    }
  }
  const session = new FakeClearSession(events)
  session.surface.nodes = surface
  if (options.cwd !== undefined) session.header = { cwd: options.cwd }
  return session
}

function resultSeqOf(session, callId) {
  return session.events.find(event => event?.type === 'tool/result'
    && event.data.message.toolCallId === callId)?.seq
}

function readOp(id) {
  return [
    { op: 'call', callId: id, name: 'read', args: { file_path: 'src/app.js' } },
    { op: 'result', callId: id },
  ]
}

test('duplicate calls and stale reads are grouped by call-time cwd and host', () => {
  const rules = { ...baseRules, staleRead: true, duplicateCalls: true }
  const item = (seq, name, args, extra = {}) => ({
    ...baseResult, seq, callId: `c${seq}`, name, args, ...extra,
  })
  const read = (seq, extra) => item(seq, 'read', { file_path: 'a.js' }, extra)

  // Results without workspace metadata keep their historical single-group
  // behavior: only real workspace changes split them.
  assert.deepEqual(
    planClear({ currentTurn: 2, rules, results: [read(1), read(2)] }).map(entry => entry.seq),
    [1],
  )
  assert.deepEqual(
    planClear({
      currentTurn: 2,
      rules,
      results: [read(1, { cwd: 'C:/ws-a' }), read(2, { cwd: 'C:/ws-b' })],
    }),
    [],
    'the same relative path in another cwd is a different file',
  )
  assert.deepEqual(
    planClear({
      currentTurn: 2,
      rules,
      results: [read(1, { cwd: 'C:/ws-a' }), read(2, { cwd: 'C:/ws-a' })],
    }).map(entry => entry.seq),
    [1],
    'reads in the same workspace still supersede each other',
  )
  assert.deepEqual(
    planClear({
      currentTurn: 2,
      rules,
      results: [read(1, { cwd: '/srv/project', host: 'host-a' }), read(2, { cwd: '/srv/project', host: 'host-b' })],
    }),
    [],
    'the same cwd on two execution hosts is not the same workspace',
  )
  assert.deepEqual(
    planClear({
      currentTurn: 2,
      rules,
      results: [read(1, { cwd: '/srv/project', host: 'host-a' }), read(2, { cwd: '/srv/project', host: 'host-a' })],
    }).map(entry => entry.seq),
    [1],
    'reads on the same execution host still supersede each other',
  )
  assert.deepEqual(
    planClear({
      currentTurn: 2,
      rules,
      results: [
        read(1, { cwd: 'C:/ws-a' }),
        item(2, 'edit', { file_path: 'a.js', old_string: 'a', new_string: 'b' }, { cwd: 'C:/ws-b' }),
      ],
    }),
    [],
    'an edit in another workspace does not invalidate a read here',
  )

  for (const [name, args] of [
    ['grep', { pattern: 'needle', path: 'src' }],
    ['glob', { pattern: '**/*.js' }],
  ]) {
    const first = item(1, name, args, { cwd: 'C:/ws-a' })
    const elsewhere = item(2, name, args, { cwd: 'C:/ws-b' })
    const repeated = item(3, name, args, { cwd: 'C:/ws-a' })
    assert.deepEqual(
      planClear({ currentTurn: 2, rules, results: [first, elsewhere] }),
      [],
      `${name} results from different cwds are not duplicates`,
    )
    assert.deepEqual(
      planClear({ currentTurn: 2, rules, results: [first, elsewhere, repeated] }).map(entry => entry.seq),
      [1],
      `${name} still collapses true duplicates inside the same workspace`,
    )
    assert.deepEqual(
      planClear({
        currentTurn: 2,
        rules,
        results: [item(1, name, args, { cwd: 'C:/same', host: 'h1' }), item(2, name, args, { cwd: 'C:/same', host: 'h2' })],
      }),
      [],
      `${name} results from different hosts are not duplicates`,
    )
  }
})

test('cross-workspace relative reads and grep/glob calls are never cleared', () => {
  const ops = [
    { op: 'workspace', data: { cwd: 'C:/ws-a' } },
    { op: 'call', callId: 'a-read', name: 'read', args: { file_path: 'src/app.js' } },
    { op: 'result', callId: 'a-read' },
    { op: 'call', callId: 'a-grep', name: 'grep', args: { pattern: 'needle', path: 'src' } },
    { op: 'result', callId: 'a-grep' },
    { op: 'call', callId: 'a-glob', name: 'glob', args: { pattern: '**/*.js' } },
    { op: 'result', callId: 'a-glob' },
    { op: 'workspace', data: { cwd: 'C:/ws-b' } },
    { op: 'call', callId: 'b-read', name: 'read', args: { file_path: 'src/app.js' } },
    { op: 'result', callId: 'b-read' },
    { op: 'call', callId: 'b-grep', name: 'grep', args: { pattern: 'needle', path: 'src' } },
    { op: 'result', callId: 'b-grep' },
    { op: 'call', callId: 'b-glob', name: 'glob', args: { pattern: '**/*.js' } },
    { op: 'result', callId: 'b-glob' },
    { op: 'turn' },
  ]
  const session = scriptedClearSession(ops)
  const seqBefore = session.seq
  const plan = runClearPlan(clearCtx(), session, { minClearTokens: 10, ptcMinClearTokens: 10 }, workspaceClearOptions())
  assert.deepEqual(plan.entries, [],
    'results produced in workspace A remain valid evidence after moving to workspace B')
  assert.equal(session.seq, seqBefore, 'a non-qualifying pass writes nothing')
})

test('same-workspace duplicates still clear after a later workspace move', () => {
  const ops = [
    { op: 'workspace', data: { cwd: 'C:/ws-a' } },
    { op: 'call', callId: 'a-read-1', name: 'read', args: { file_path: 'src/app.js' } },
    { op: 'result', callId: 'a-read-1' },
    { op: 'call', callId: 'a-grep-1', name: 'grep', args: { pattern: 'needle', path: 'src' } },
    { op: 'result', callId: 'a-grep-1' },
    { op: 'call', callId: 'a-glob-1', name: 'glob', args: { pattern: '**/*.js' } },
    { op: 'result', callId: 'a-glob-1' },
    { op: 'call', callId: 'a-read-2', name: 'read', args: { file_path: 'src/app.js' } },
    { op: 'result', callId: 'a-read-2' },
    { op: 'call', callId: 'a-grep-2', name: 'grep', args: { pattern: 'needle', path: 'src' } },
    { op: 'result', callId: 'a-grep-2' },
    { op: 'call', callId: 'a-glob-2', name: 'glob', args: { pattern: '**/*.js' } },
    { op: 'result', callId: 'a-glob-2' },
    { op: 'workspace', data: { cwd: 'C:/ws-b' } },
    { op: 'call', callId: 'b-read', name: 'read', args: { file_path: 'src/app.js' } },
    { op: 'result', callId: 'b-read' },
    { op: 'call', callId: 'b-grep', name: 'grep', args: { pattern: 'needle', path: 'src' } },
    { op: 'result', callId: 'b-grep' },
    { op: 'call', callId: 'b-glob', name: 'glob', args: { pattern: '**/*.js' } },
    { op: 'result', callId: 'b-glob' },
    { op: 'turn' },
  ]
  const session = scriptedClearSession(ops)
  const plan = runClearPlan(clearCtx(), session, { minClearTokens: 10, ptcMinClearTokens: 10 }, workspaceClearOptions())
  assert.deepEqual(plan.entries.map(entry => entry.seq), [
    resultSeqOf(session, 'a-read-1'),
    resultSeqOf(session, 'a-grep-1'),
    resultSeqOf(session, 'a-glob-1'),
  ], 'only the superseded workspace-A calls clear; the later workspace-B calls stay intact')
})

test('a result belongs to the workspace of its call seq, not the current or result-time cwd', () => {
  // Session ends back in ws-a, yet r2 was called (and ran) in ws-b. Using the
  // current global cwd would pair r1 with r2 and wrongly clear r1.
  const session = scriptedClearSession([
    { op: 'workspace', data: { cwd: 'C:/ws-a' } },
    ...readOp('r1'),
    { op: 'workspace', data: { cwd: 'C:/ws-b' } },
    ...readOp('r2'),
    { op: 'workspace', data: { cwd: 'C:/ws-a' } },
    { op: 'turn' },
  ])
  const plan = runClearPlan(clearCtx(), session, { minClearTokens: 10, ptcMinClearTokens: 10 }, workspaceClearOptions())
  assert.deepEqual(plan.entries, [])

  // r1 was called in ws-a and its result landed after the move to ws-b; r2
  // ran in ws-b. The call-time workspace keeps r1 from being paired with r2.
  const interleaved = scriptedClearSession([
    { op: 'workspace', data: { cwd: 'C:/ws-a' } },
    { op: 'call', callId: 'r3', name: 'read', args: { file_path: 'src/app.js' } },
    { op: 'workspace', data: { cwd: 'C:/ws-b' } },
    { op: 'result', callId: 'r3' },
    ...readOp('r4'),
    { op: 'turn' },
  ])
  assert.deepEqual(
    runClearPlan(clearCtx(), interleaved, { minClearTokens: 10, ptcMinClearTokens: 10 }, workspaceClearOptions()).entries,
    [],
    'a result-time cwd must not reassign a call to the new workspace',
  )
})

test('execution host selections are part of the workspace identity', () => {
  const grep = id => [
    { op: 'call', callId: id, name: 'grep', args: { pattern: 'needle', path: '.' } },
    { op: 'result', callId: id },
  ]
  const session = scriptedClearSession([
    { op: 'workspace', data: { cwd: 'C:/local', host: { id: 'host-a', cwd: '/srv/project' } } },
    ...grep('host-a'),
    { op: 'workspace', data: { cwd: 'C:/local' } },
    ...grep('local'),
    { op: 'workspace', data: { cwd: 'C:/local', host: { id: 'host-b', cwd: '/srv/project' } } },
    ...grep('host-b-1'),
    ...grep('host-b-2'),
    { op: 'workspace', data: { cwd: 'C:/local', host: { id: 'host-b', cwd: '/srv/other' } } },
    ...grep('host-b-other'),
    { op: 'turn' },
  ])
  const plan = runClearPlan(clearCtx(), session, { minClearTokens: 10, ptcMinClearTokens: 10 }, workspaceClearOptions())
  assert.deepEqual(plan.entries.map(entry => entry.seq), [resultSeqOf(session, 'host-b-1')],
    'only the repeated grep on the same host and directory clears')
})

test('legacy working-directory changes and the header cwd still bound workspace groups', () => {
  const legacy = scriptedClearSession([
    { op: 'legacy-workspace', data: { cwd: 'C:/ws-a' } },
    ...readOp('legacy-a'),
    { op: 'legacy-workspace', data: { cwd: 'C:/ws-b' } },
    ...readOp('legacy-b'),
    ...readOp('legacy-b-repeat'),
    { op: 'turn' },
  ])
  assert.deepEqual(
    runClearPlan(clearCtx(), legacy, { minClearTokens: 10, ptcMinClearTokens: 10 }, workspaceClearOptions())
      .entries.map(entry => entry.seq),
    [resultSeqOf(legacy, 'legacy-b')],
    'legacy directory moves split groups while same-directory duplicates still clear',
  )

  const seeded = scriptedClearSession([
    ...readOp('seed-a'),
    { op: 'workspace', data: { cwd: 'C:/ws-b' } },
    ...readOp('moved-b'),
    ...readOp('moved-b-repeat'),
    { op: 'turn' },
  ], { cwd: 'C:/ws-a' })
  assert.deepEqual(
    runClearPlan(clearCtx(), seeded, { minClearTokens: 10, ptcMinClearTokens: 10 }, workspaceClearOptions())
      .entries.map(entry => entry.seq),
    [resultSeqOf(seeded, 'moved-b')],
    'the header cwd seeds the initial workspace before any change event',
  )
})

test('each category subset is priced on its capped top-N and the largest qualifying saving wins', () => {
  const entry = (seq, saving, ptc = false) => ({ seq, saving, ptc })
  const floors = { minClearTokens: 150, ptcMinClearTokens: 150 }

  // The mixed cap of 2 grabs the two largest entries, one per category, and
  // misses BOTH floors (standard 130, PTC 120). Standard alone still reaches
  // 235 and PTC alone reaches 220, so the pass must not be empty.
  const normalEntries = [entry(1, 130), entry(2, 105)]
  const ptcEntries = [entry(3, 120, true), entry(4, 100, true)]
  assert.deepEqual(
    selectClearEntries([...normalEntries, ...ptcEntries], floors, 2).map(item => item.seq),
    [1, 2],
    'normal alone remains reachable when the mixed trial misses both floors and normal saves more',
  )

  // Symmetric case: the mixed cap again misses both floors, but now PTC alone
  // reaches 230 and beats normal alone (220), so the PTC batch must be chosen.
  const otherNormal = [entry(1, 120), entry(2, 100)]
  const otherPtc = [entry(3, 125, true), entry(4, 105, true)]
  assert.deepEqual(
    selectClearEntries([...otherNormal, ...otherPtc], floors, 2).map(item => item.seq),
    [3, 4],
    'PTC alone remains reachable when the mixed trial misses both floors and PTC saves more',
  )

  // When the mixed trial does meet both floors it keeps the wider batch.
  assert.deepEqual(
    selectClearEntries([
      entry(1, 200), entry(2, 50), entry(3, 150, true), entry(4, 40, true),
    ], { minClearTokens: 100, ptcMinClearTokens: 100 }, 3).map(item => item.seq),
    [1, 2, 3],
    'a qualifying mixed trial is selected and returned in surface order',
  )

  // No subset reaches its floor under the cap: still no write at all.
  assert.deepEqual(
    selectClearEntries([
      entry(1, 130), entry(2, 105), entry(3, 120, true), entry(4, 100, true),
    ], { minClearTokens: 300, ptcMinClearTokens: 300 }, 2),
    [],
  )
})

test('a mixed trial that misses both floors still writes a qualifying single category end to end', () => {
  const code = 'await tools.read({ file_path: "src/ptc.txt" })'
  const build = ptcLength => {
    const ops = []
    for (const [callId, length] of [['n1', 450], ['n2', 357], ['n3', 400]]) {
      ops.push({ op: 'call', callId, name: 'read', args: { file_path: 'a.js' } })
      ops.push({ op: 'result', callId, text: 'n'.repeat(length) })
    }
    for (const callId of ['p1', 'p2', 'p3']) {
      ops.push({ op: 'call', callId, name: 'run_code', args: { code, description: 'read' } })
      ops.push({ op: 'ptc-start', callId })
      ops.push({ op: 'ptc-dispatch', callId })
      ops.push({ op: 'result', callId, text: 'R'.repeat(ptcLength) })
    }
    ops.push({ op: 'turn' })
    return scriptedClearSession(ops)
  }
  const resultSeqs = session => session.events
    .filter(event => event?.type === 'tool/result')
    .map(event => event.seq)

  // The normal reads save 343 + 250 = 593; the three identical PTC runs save
  // 295 + 295 = 590. Under the shared cap of 2 the mixed top-2 is the best
  // normal read (343) plus the best PTC result (295): both miss their floors
  // (400 and 350). Normal alone (593) and PTC alone (590) each qualify, so
  // normal's larger total must be written instead of an empty plan.
  const normalSession = build(404)
  const normalResults = resultSeqs(normalSession)
  const normalPlan = planClearInputs(
    clearCtx(),
    normalSession,
    { minClearTokens: 400, ptcMinClearTokens: 350 },
    workspaceClearOptions({ maxReplacementsPerPass: 2 }),
  )
  assert.deepEqual(normalPlan.entries.map(entry => entry.seq), [normalResults[0], normalResults[1]],
    'the standard category is independently reachable when the mixed trial misses both floors')
  assert.equal(normalPlan.inputs.length, 4)

  // The identical PTC runs now return a 449-char result and save 340 + 340 =
  // 680 against normal's 593. With floors 400/360 the mixed top-2 (343 normal
  // + 340 PTC) still misses both, while PTC alone and normal alone both
  // qualify; PTC's larger total must now be written.
  const ptcSession = build(449)
  const ptcResults = resultSeqs(ptcSession)
  const ptcPlan = planClearInputs(
    clearCtx(),
    ptcSession,
    { minClearTokens: 400, ptcMinClearTokens: 360 },
    workspaceClearOptions({ maxReplacementsPerPass: 2 }),
  )
  assert.deepEqual(ptcPlan.entries.map(entry => entry.seq), [ptcResults[3], ptcResults[4]],
    'the PTC category is independently reachable when the mixed trial misses both floors')
  assert.equal(ptcPlan.inputs.length, 4)
})
