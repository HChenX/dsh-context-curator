import test from 'node:test'
import assert from 'node:assert/strict'
import { collectPtcFacts, collectPtcRuns, isPtcSession, renderPtcEvidence } from '../ptc.js'

function session(events) {
  return { seq: events.length, eventAt: seq => events[Number(seq)] }
}

function dispatchStart(seq, parent, sub, name, args) {
  return {
    seq,
    type: 'tool/ptc-dispatch-start',
    data: { rootCallId: parent, parentCallId: parent, subCallId: sub, name, arguments: args },
  }
}

function dispatchSettle(seq, parent, sub, name, args, { isError = false, text = '' } = {}) {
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

function runCall(seq, callId, code) {
  return {
    seq,
    type: 'tool/call',
    data: { callId, name: 'run_code', arguments: JSON.stringify({ code, description: 'read files' }) },
  }
}

test('PTC detection uses the request header or a dispatch event', () => {
  assert.equal(isPtcSession(session([])), false)
  assert.equal(isPtcSession({ seq: 1, requestHeader: () => ({ tools: [{ name: 'run_code' }] }) }), true)
  assert.equal(isPtcSession(session([dispatchStart(0, 'p', 'p:ptc:1', 'read', { file_path: 'a.js' })])), true)
})

test('dispatch facts expose files, commands, errors and todos', () => {
  const events = [
    dispatchStart(0, 'run', 'run:ptc:1', 'read', { file_path: 'packages/a.js' }),
    dispatchSettle(1, 'run', 'run:ptc:1', 'read', { file_path: 'packages/a.js' }, { text: 'export const a = 1' }),
    dispatchStart(2, 'run', 'run:ptc:2', 'read', { file_path: 'packages/a.js' }),
    dispatchSettle(3, 'run', 'run:ptc:2', 'read', { file_path: 'packages/a.js' }, { text: 'export const a = 1' }),
    dispatchStart(4, 'run', 'run:ptc:3', 'bash', { command: 'node   --test' }),
    dispatchSettle(5, 'run', 'run:ptc:3', 'bash', { command: 'node   --test' }, { text: 'ok' }),
    dispatchStart(6, 'run', 'run:ptc:4', 'read', { file_path: 'packages/b.js' }),
    dispatchSettle(7, 'run', 'run:ptc:4', 'read', { file_path: 'packages/b.js' }, { isError: true, text: 'ENOENT' }),
    dispatchStart(8, 'run', 'run:ptc:5', 'todo_write', { todos: [{ content: 'finish', status: 'pending' }] }),
    dispatchSettle(9, 'run', 'run:ptc:5', 'todo_write', { todos: [{ content: 'finish', status: 'pending' }] }),
  ]
  const facts = collectPtcFacts(session(events))
  assert.deepEqual(facts.files.map(file => file.path), ['packages/a.js'])
  assert.deepEqual(facts.fileLedger[0].ops, ['read', 'read'])
  assert.deepEqual(facts.commands, ['node --test'])
  assert.equal(facts.errors.length, 1)
  assert.match(facts.errors[0].text, /ENOENT/)
  assert.deepEqual(facts.todos, [{ content: 'finish', status: 'pending' }])
  assert.match(renderPtcEvidence(facts), /PTC FILES TOUCHED/)
})

test('collectPtcRuns marks only all-successful read-only programs clearable', () => {
  const events = [
    runCall(0, 'r1', 'const a = await tools.read({ file_path: "a.js" })'),
    dispatchStart(1, 'r1', 'r1:ptc:1', 'read', { file_path: 'a.js' }),
    dispatchSettle(2, 'r1', 'r1:ptc:1', 'read', { file_path: 'a.js' }, { text: 'x' }),
    runCall(3, 'r2', 'await tools.pwsh({ command: "node --test" })'),
    dispatchStart(4, 'r2', 'r2:ptc:1', 'pwsh', { command: 'node --test' }),
    dispatchSettle(5, 'r2', 'r2:ptc:1', 'pwsh', { command: 'node --test' }, { text: 'ok' }),
    runCall(6, 'r3', 'await tools.read({ file_path: "b.js" })'),
    dispatchStart(7, 'r3', 'r3:ptc:1', 'read', { file_path: 'b.js' }),
    dispatchSettle(8, 'r3', 'r3:ptc:1', 'read', { file_path: 'b.js' }, { isError: true, text: 'no' }),
    runCall(9, 'r4', 'const x = 1'),
    runCall(10, 'r5', 'await tools.read({ file_path: "c.js" })'),
    dispatchStart(11, 'r5', 'r5:ptc:1', 'read', { file_path: 'c.js' }),
  ]
  const runs = collectPtcRuns(session(events))
  assert.equal(runs.get('r1').readOnly, true)
  assert.equal(runs.get('r2').readOnly, false)
  assert.equal(runs.get('r3').readOnly, false)
  assert.equal(runs.get('r4').readOnly, false)
  assert.equal(runs.get('r5').readOnly, false, 'an unsettled program is not clearable')
  assert.match(runs.get('r1').code, /tools\.read/)
})

test('a range excludes dispatch events outside it', () => {
  const events = [
    dispatchStart(0, 'r', 'r:ptc:1', 'read', { file_path: 'before.js' }),
    dispatchSettle(1, 'r', 'r:ptc:1', 'read', { file_path: 'before.js' }, { text: 'x' }),
    dispatchStart(2, 'r', 'r:ptc:2', 'read', { file_path: 'inside.js' }),
    dispatchSettle(3, 'r', 'r:ptc:2', 'read', { file_path: 'inside.js' }, { text: 'x' }),
  ]
  const facts = collectPtcFacts(session(events), { startSeq: 2, endSeq: 3 })
  assert.deepEqual(facts.files.map(file => file.path), ['inside.js'])
})