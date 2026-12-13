import test from 'node:test'
import assert from 'node:assert/strict'
import { collectFocusState } from '../focus.js'

function start(seq, parent, sub, name, args) {
  return {
    seq,
    type: 'tool/ptc-dispatch-start',
    data: { rootCallId: parent, parentCallId: parent, subCallId: sub, name, arguments: args },
  }
}

function settle(seq, parent, sub, name, args, { isError = false, text = '' } = {}) {
  return {
    seq,
    type: 'tool/ptc-dispatch',
    data: {
      rootCallId: parent,
      parentCallId: parent,
      subCallId: sub,
      name,
      arguments: args,
      isError,
      content: [{ type: 'text', text }],
    },
  }
}

test('PTC focus reads todos, files and errors from dispatch events', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'keep going' }] } },
    { seq: 2, type: 'tool/call', data: { callId: 'r1', name: 'run_code', arguments: '{"code":"..."}' } },
    start(3, 'r1', 'r1:ptc:1', 'todo_write', { todos: [
      { content: 'finish A', status: 'completed' },
      { content: 'finish B', status: 'pending' },
    ] }),
    settle(4, 'r1', 'r1:ptc:1', 'todo_write', { todos: [
      { content: 'finish A', status: 'completed' },
      { content: 'finish B', status: 'pending' },
    ] }),
    start(5, 'r1', 'r1:ptc:2', 'read', { file_path: 'packages/a.js' }),
    settle(6, 'r1', 'r1:ptc:2', 'read', { file_path: 'packages/a.js' }, { text: 'a' }),
    start(7, 'r1', 'r1:ptc:3', 'read', { file_path: 'packages/b.js' }),
    settle(8, 'r1', 'r1:ptc:3', 'read', { file_path: 'packages/b.js' }, { isError: true, text: 'ENOENT' }),
    start(9, 'r1', 'r1:ptc:4', 'edit', { file_path: 'packages/c.js' }),
    settle(10, 'r1', 'r1:ptc:4', 'edit', { file_path: 'packages/c.js' }, { text: 'ok' }),
    { seq: 11, type: 'compaction/summary', data: {} },
  ]
  const session = { seq: events.length, eventAt: seq => events[Number(seq)] }
  const state = collectFocusState({ get: () => undefined }, { session }, {
    includeGoal: false,
    includeTodos: true,
    includeRecentFiles: true,
    includeLastInstruction: true,
    includeResume: true,
    includePtcDispatch: true,
  })
  assert.deepEqual(state.todos.map(todo => todo.content), ['finish A', 'finish B'])
  assert.deepEqual(state.files.map(file => [file.path, file.op]), [
    ['packages/c.js', 'edit'],
    ['packages/b.js', 'read'],
    ['packages/a.js', 'read'],
  ])
  assert.equal(state.lastInstruction, 'keep going')
  assert.ok(state.resume.some(item => item.includes('read packages/b.js') && item.includes('(error)')))
  assert.ok(state.resume.some(item => item.includes('edit packages/c.js')))
})

test('PTC focus falls back to the run_code wrapper when dispatch facts are disabled', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/call', data: {
      callId: 'r1',
      name: 'run_code',
      arguments: JSON.stringify({ code: 'const a = await tools.read({ file_path: "packages/a.js" })' }),
    } },
    start(2, 'r1', 'r1:ptc:1', 'read', { file_path: 'packages/a.js' }),
    settle(3, 'r1', 'r1:ptc:1', 'read', { file_path: 'packages/a.js' }, { text: 'a' }),
    { seq: 4, type: 'compaction/summary', data: {} },
  ]
  const session = { seq: events.length, eventAt: seq => events[Number(seq)] }
  const state = collectFocusState({ get: () => undefined }, { session }, {
    includeGoal: false,
    includeTodos: false,
    includeRecentFiles: false,
    includeLastInstruction: false,
    includeResume: true,
    includePtcDispatch: false,
  })
  assert.ok(state.resume.some(item => item.includes('run_code packages/a.js')))
})

test('the PTC focus window bounds the dispatch scan', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    start(1, 'r', 'r:ptc:1', 'read', { file_path: 'old.js' }),
    settle(2, 'r', 'r:ptc:1', 'read', { file_path: 'old.js' }, { text: 'old' }),
  ]
  for (let seq = 3; seq < 280; seq += 1) events.push({ seq, type: 'step/start', data: { turn: 1, step: seq } })
  events.push(start(280, 'r', 'r:ptc:2', 'read', { file_path: 'new.js' }))
  events.push(settle(281, 'r', 'r:ptc:2', 'read', { file_path: 'new.js' }, { text: 'new' }))
  const session = { seq: events.length, eventAt: seq => events[Number(seq)] }
  const state = collectFocusState({ get: () => undefined }, { session }, {
    includeGoal: false,
    includeTodos: false,
    includeRecentFiles: true,
    includeLastInstruction: false,
    includeResume: false,
    includePtcDispatch: true,
    ptcWindowEvents: 50,
  })
  assert.deepEqual(state.files.map(file => file.path), ['new.js'])
})