import test from 'node:test'
import assert from 'node:assert/strict'
import { clipInstruction, renderFocus, todoLine } from '../focus-render.js'

test('the card renders each collected part', () => {
  const text = renderFocus({
    goal: { objective: 'Ship the curator', phase: 'active' },
    todos: [{ content: 'write tests', status: 'completed' }, { content: 'install', status: 'in_progress' }],
    files: [{ path: 'engine.js', op: 'edit' }],
    lastInstruction: 'make it invisible',
  }, 1600)
  assert.match(text, /Current goal: Ship the curator \(active\)/)
  assert.match(text, /\[x\] write tests/)
  assert.match(text, /\[~\] install/)
  assert.match(text, /Recently touched: engine\.js \(edit\)/)
  assert.match(text, /Last user instruction: make it invisible/)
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

test('todo markers and instruction clipping are stable', () => {
  assert.equal(todoLine({ content: 'x', status: 'pending' }), '- [ ] x')
  assert.equal(clipInstruction('  a\n b  ', 10), 'a b')
  assert.ok(clipInstruction('x'.repeat(500), 400).length <= 400)
})
