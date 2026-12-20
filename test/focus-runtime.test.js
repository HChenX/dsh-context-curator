import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt, renderContextSections } from '@deepseek-ai/dsh-system-prompt'
import { FOCUS_OPTIONS, focusAnchorText, focusRuntimeText, registerFocus } from '../src/focus/focus.js'

class FakeSession {
  constructor() {
    this.events = []
    this.seq = 0
    this.surface = { nodes: [], replaceGeneration: 0 }
  }

  eventAt(seq) {
    return this.events[Number(seq)]
  }

  push(type, data) {
    const event = { type, data, seq: this.events.length }
    this.events.push(event)
    this.seq = this.events.length
    return event
  }

  pushEvent(event) {
    return this.push(event.type, event.data)
  }
}

const user = text => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const call = (name, args, id) => ({
  type: 'tool/call', data: { callId: id, name, arguments: JSON.stringify(args) },
})
const result = (id, isError = false) => ({
  type: 'tool/result', data: { message: { toolCallId: id, isError, content: [{ type: 'text', text: 'ok' }] } },
})
const ctx = { get: () => undefined }

function runStep(session, events) {
  for (const event of events) session.pushEvent(event)
}

test('runtime focus is stable across ordinary tool steps and refreshes on durable task changes', () => {
  const session = new FakeSession()
  const agent = { session, id: 'agent' }
  session.pushEvent(user('Fix login without changing the public API'))
  const first = focusRuntimeText(ctx, agent, FOCUS_OPTIONS)
  assert.match(first, /Focus projection through event 0\./)
  assert.match(first, /Last user instruction: Fix login without changing the public API/)

  runStep(session, [
    call('read', { file_path: 'auth.js' }, 'r1'),
    result('r1'),
  ])
  // The live renderer still updates immediately for diagnostics and tests,
  // while the emitted runtime-context string stays byte-for-byte stable.
  assert.match(focusAnchorText(ctx, agent, FOCUS_OPTIONS), /Recently touched: auth\.js \(read\)/)
  assert.equal(focusRuntimeText(ctx, agent, FOCUS_OPTIONS), first,
    'a successful read must not force a full runtime-context refresh')

  runStep(session, [
    call('glob', { pattern: '**/*.js' }, 'g1'),
    result('g1'),
  ])
  assert.equal(focusRuntimeText(ctx, agent, FOCUS_OPTIONS), first,
    'ordinary exploration must not force a refresh')

  runStep(session, [
    call('todo_write', { todos: [
      { content: 'patch login', status: 'completed' },
      { content: 'run tests', status: 'open' },
    ] }, 't1'),
    result('t1'),
  ])
  const planned = focusRuntimeText(ctx, agent, FOCUS_OPTIONS)
  assert.notEqual(planned, first, 'a committed todo plan is a durable task-state change')
  assert.match(planned, /Open todos:\n- \[ \] run tests/)
  assert.match(planned, /Recently touched: auth\.js \(read\)/, 'the refresh includes work done since the previous card')
  assert.match(planned, /Focus projection through event 6\./)

  runStep(session, [
    call('read', { file_path: 'auth.test.js' }, 'r2'),
    result('r2'),
  ])
  assert.equal(focusRuntimeText(ctx, agent, FOCUS_OPTIONS), planned,
    'later reads must not refresh the card again')

  session.pushEvent(user('Update the docs first, then run the tests'))
  const redirected = focusRuntimeText(ctx, agent, FOCUS_OPTIONS)
  assert.notEqual(redirected, planned, 'a new real user instruction refreshes the card')
  assert.match(redirected, /Last user instruction: Update the docs first, then run the tests/)
  assert.match(redirected, /Recently touched: auth\.test\.js \(read\)/)
})

test('runtime focus refreshes at a context replacement boundary and then stays stable again', () => {
  const session = new FakeSession()
  const agent = { session, id: 'agent' }
  session.pushEvent(user('Review the deployment config'))
  const first = focusRuntimeText(ctx, agent, FOCUS_OPTIONS)
  runStep(session, [
    call('read', { file_path: 'deploy.yml' }, 'r1'),
    result('r1'),
  ])
  assert.equal(focusRuntimeText(ctx, agent, FOCUS_OPTIONS), first)

  // DSH increments surface.replaceGeneration when a checkpoint (or tool-result
  // clearing replacement) rewrites the surface.
  session.surface.replaceGeneration += 1
  const boundary = focusRuntimeText(ctx, agent, FOCUS_OPTIONS)
  assert.notEqual(boundary, first, 'a replacement boundary refreshes the focus card')
  assert.match(boundary, /Focus projection through event 2\./)
  assert.match(boundary, /Recently touched: deploy\.yml \(read\)/)

  runStep(session, [
    call('read', { file_path: 'release-notes.md' }, 'r2'),
    result('r2'),
  ])
  assert.equal(focusRuntimeText(ctx, agent, FOCUS_OPTIONS), boundary,
    'work after the checkpoint waits for the next boundary or task-state change')
})

test('a user message from a finished turn does not cause a stale refresh on the next turn', () => {
  const session = new FakeSession()
  const agent = { session, id: 'agent' }
  session.pushEvent({ type: 'turn/start', data: { turn: 1 } })
  session.pushEvent(user('Inspect the build output'))
  runStep(session, [call('read', { file_path: 'build.log' }, 'r1'), result('r1')])
  const first = focusRuntimeText(ctx, agent, FOCUS_OPTIONS)
  assert.match(first, /Inspect the build output/)
  session.pushEvent({ type: 'turn/end', data: { turn: 1 } })

  // This quick turn finishes without another model step, so focus never gets
  // a chance to refresh while its instruction is active.
  session.pushEvent({ type: 'turn/start', data: { turn: 2 } })
  session.pushEvent(user('Quick question: just say yes'))
  session.pushEvent({ type: 'turn/end', data: { turn: 2 } })
  session.pushEvent({ type: 'turn/start', data: { turn: 3 } })
  assert.equal(focusRuntimeText(ctx, agent, FOCUS_OPTIONS), first,
    'the card must not refresh to the closed turn instruction at the start of the next turn')

  session.pushEvent(user('Ship the release'))
  runStep(session, [call('read', { file_path: 'release.md' }, 'r2'), result('r2')])
  const next = focusRuntimeText(ctx, agent, FOCUS_OPTIONS)
  assert.notEqual(next, first)
  assert.match(next, /Last user instruction: Ship the release/)
  assert.doesNotMatch(next, /Quick question/)
  assert.match(next, /Recently touched: release\.md \(read\)/)
})

test('interrupted work refreshes the card, and disabling focus removes its contribution', () => {
  const session = new FakeSession()
  const agent = { session, id: 'agent' }
  const config = { focus: { enabled: true } }
  let definition
  const providerContext = {
    get(name) {
      if (name === 'systemPrompt') return { context(value) { definition = value; return () => {} } }
      return undefined
    },
  }
  registerFocus(providerContext, () => config, () => true)
  assert.equal(definition.name, 'curator:focus')

  session.pushEvent(user('Write the generated report'))
  const first = definition.text({ agent })
  assert.match(first, /Last user instruction: Write the generated report/)
  runStep(session, [call('read', { file_path: 'template.md' }, 'r1'), result('r1')])
  assert.equal(definition.text({ agent }), first)

  runStep(session, [
    call('write', { file_path: 'report.md' }, 'w1'),
    { type: 'turn/end', data: { turn: 1 } },
  ])
  const interrupted = definition.text({ agent })
  assert.notEqual(interrupted, first)
  assert.match(interrupted, /Unfinished actions:\n- write report\.md \(interrupted\)/)
  assert.match(focusRuntimeText(ctx, agent, FOCUS_OPTIONS), /Unfinished actions:/)

  config.focus.enabled = false
  assert.equal(definition.text({ agent }), '', 'a disabled focus card contributes no runtime-context section')
  config.focus.enabled = true
  const reenabled = definition.text({ agent })
  assert.match(reenabled, /Recently touched: template\.md \(read\)/)
  assert.match(reenabled, /Unfinished actions:\n- write report\.md \(interrupted\)/)
})

test('the real DSH SystemPrompt renders one stable curator:focus section across ordinary tool steps', async () => {
  const config = SystemPrompt.Config['~standard'].validate({}).value
  const promptContext = new Context()
  const systemPrompt = new SystemPrompt(promptContext, config)
  const settings = { focus: { enabled: true } }
  registerFocus(promptContext, () => settings, () => true)
  const session = new FakeSession()
  const agent = { session, id: 'agent' }
  const readSections = async () => {
    const assembly = await systemPrompt.assemble({ agent, session: undefined })
    const sections = renderContextSections(assembly)
    const refreshed = renderContextSections(systemPrompt.refreshContext(assembly, { agent, session: undefined }))
    assert.deepEqual(refreshed, sections, 'assembly and request-start refresh agree on the stable section text')
    return sections
  }
  const focusSection = async () => (await readSections()).find(section => section.name === 'curator:focus')?.text

  session.pushEvent(user('Fix login without changing the public API'))
  const firstSections = await readSections()
  const first = await focusSection()
  assert.match(first, /Focus projection through event 0\./)
  assert.match(first, /Last user instruction: Fix login without changing the public API/)

  runStep(session, [call('read', { file_path: 'auth.js' }, 'r1'), result('r1')])
  assert.equal(await focusSection(), first, 'the real prompt assembly sees no text change after a tool result')
  assert.deepEqual(await readSections(), firstSections, 'the whole runtime-context section list stays equal, so DSH emits no new snapshot')
  runStep(session, [call('read', { file_path: 'auth.test.js' }, 'r2'), result('r2')])
  assert.equal(await focusSection(), first, 'repeated reads keep the same section text')
  assert.deepEqual(await readSections(), firstSections)

  runStep(session, [
    call('todo_write', { todos: [{ content: 'run tests', status: 'open' }] }, 't1'),
    result('t1'),
  ])
  const planned = await focusSection()
  assert.notEqual(planned, first)
  assert.match(planned, /Open todos:\n- \[ \] run tests/)
  assert.match(planned, /Recently touched: auth\.test\.js \(read\)/)

  runStep(session, [call('read', { file_path: 'auth.config.js' }, 'r3'), result('r3')])
  assert.equal(await focusSection(), planned, 'ordinary work after a todo update stays frozen')
  session.surface.replaceGeneration += 1
  const afterBoundary = await focusSection()
  assert.notEqual(afterBoundary, planned, 'a compaction replacement refreshes the real prompt section')
  assert.match(afterBoundary, /Focus projection through event 8\./)
  assert.match(afterBoundary, /Recently touched: auth\.config\.js \(read\)/)

  runStep(session, [call('glob', { pattern: '*.js' }, 'g1'), result('g1')])
  assert.equal(await focusSection(), afterBoundary, 'post-checkpoint exploration waits for the next permitted refresh')
})
