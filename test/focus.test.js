import test from 'node:test'
import assert from 'node:assert/strict'
import { collectFocusState } from '../focus.js'
import { actionTarget, clipInstruction, renderFocus, todoLine } from '../focus-render.js'

test('the card renders each collected part', () => {
  const text = renderFocus({
    goal: { objective: 'Ship the curator', phase: 'active' },
    todos: [{ content: 'write tests', status: 'completed' }, { content: 'install', status: 'in_progress' }],
    files: [{ path: 'engine.js', op: 'edit' }],
    lastInstruction: 'make it invisible',
  }, 1600)
  assert.match(text, /Current goal: Ship the curator \(active\)/)
  assert.doesNotMatch(text, /\[x\] write tests/, 'completed todos are not "open"')
  assert.match(text, /\[~\] install/)
  assert.match(text, /Recently touched: engine\.js \(edit\)/)
  assert.match(text, /Last user instruction: make it invisible/)
})

test('an all-completed todo list omits the open-todos section', () => {
  const text = renderFocus({
    goal: null,
    todos: [{ content: 'done', status: 'completed' }],
    files: [],
    lastInstruction: null,
  }, 1600)
  assert.equal(text, '')
})

test('an empty state renders nothing', () => {
  assert.equal(renderFocus({ goal: null, todos: [], files: [], lastInstruction: null }, 1600), '')
})

test('the budget trims trailing lines instead of overflowing', () => {
  const text = renderFocus({
    goal: { objective: 'g' },
    todos: [{ content: 'a'.repeat(200), status: 'pending' }],
    files: [{ path: 'f.js', op: 'read' }],
    lastInstruction: 'i',
  }, 80)
  assert.ok(text.length <= 80)
  assert.match(text, /Current goal: g/)
})

test('the resume section lists recent actions', () => {
  const text = renderFocus({
    goal: null,
    todos: [],
    files: [],
    lastInstruction: null,
    resume: ['read a.js', 'edit b.js', 'pwsh node --test (error)'],
  }, 1600)
  assert.match(text, /Resume after checkpoint:/)
  assert.match(text, /- read a\.js/)
  assert.match(text, /pwsh node --test \(error\)/)
})

test('action targets cover files, shells, and PTC scripts', () => {
  assert.equal(actionTarget({ file_path: 'src/a.js' }), 'src/a.js')
  assert.equal(actionTarget({ command: 'node   --test' }), 'node --test')
  assert.equal(actionTarget({ code: 'fix src/entities/vehicle/repo.js' }), 'src/entities/vehicle/repo.js')
  assert.equal(actionTarget({ code: 'const answer = 42' }), 'const answer = 42')
  assert.equal(actionTarget(null), '')
})

test('todo markers and instruction clipping are stable', () => {
  assert.equal(todoLine({ content: 'x', status: 'pending' }), '- [ ] x')
  assert.equal(clipInstruction('  a\n b  ', 10), 'a b')
  assert.ok(clipInstruction('x'.repeat(500), 400).length <= 400)
})

test('the last instruction survives a long tool-heavy turn', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'keep this instruction' }] },
    },
  ]
  for (let index = 2; index < 700; index += 1) {
    events.push({ seq: index, type: 'step/start', data: { turn: 1, step: index } })
  }
  const session = {
    seq: events.length,
    eventAt: seq => events[Number(seq)],
  }
  const state = collectFocusState({ get: () => undefined }, { session }, {
    includeGoal: false,
    includeTodos: true,
    includeRecentFiles: true,
    includeLastInstruction: true,
    includeResume: false,
  })
  assert.equal(state.lastInstruction, 'keep this instruction')
})

test('a continuation turn without a user message keeps the previous instruction', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'previous instruction' }] },
    },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
    { seq: 3, type: 'turn/start', data: { turn: 2 } },
    { seq: 4, type: 'step/start', data: { turn: 2, step: 1 } },
  ]
  const session = { seq: events.length, eventAt: seq => events[Number(seq)] }
  const state = collectFocusState({ get: () => undefined }, { session }, {
    includeGoal: false,
    includeTodos: false,
    includeRecentFiles: false,
    includeLastInstruction: true,
    includeResume: false,
  })
  assert.equal(state.lastInstruction, 'previous instruction')
})

test('the resume card appears once after a checkpoint and not after its focus snapshot', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'do the work' }] },
    },
    {
      seq: 2,
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"file_path":"a.js"}' },
    },
    { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false } } },
    { seq: 4, type: 'compaction/summary', data: {} },
  ]
  const session = { seq: events.length, eventAt: seq => events[Number(seq)] }
  const options = {
    includeGoal: false,
    includeTodos: false,
    includeRecentFiles: false,
    includeLastInstruction: false,
    includeResume: true,
  }
  const first = collectFocusState({ get: () => undefined }, { session }, options)
  assert.deepEqual(first.resume, ['read a.js'])

  events.push({
    seq: 5,
    type: 'user/message',
    data: {
      source: { kind: 'runtime-context', sections: [{ name: 'curator:focus', text: 'card' }] },
      content: [{ type: 'text', text: 'card' }],
    },
  })
  const second = collectFocusState({ get: () => undefined }, { session: { ...session, seq: 6 } }, options)
  assert.deepEqual(second.resume, [])
})
