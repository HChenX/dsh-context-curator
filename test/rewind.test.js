/**
 * Host-side coverage for message retraction ("rewind"): pure planning logic
 * and the retract transaction against a real Cordis context with fake Host
 * services. The real-host path is exercised by scripts/verify-rewind.mjs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import CuratorRewind, {
  REWIND_RESULT_PREFIX,
  RewindError,
  cutForMessage,
  decodeRewindReceipt,
  findRetractableMessage,
  isRetractableMessage,
  messageAttachments,
  messageText,
  parseMessageId,
  planRewind,
  readStoredFile,
  submittedMessage,
} from '../src/rewind/index.js'

const IMAGE_REF = Object.freeze({
  attachmentId: 'sha256:2c2a2f3c561df75e10a5432117568d0f8e4ebd68d311b9c9c4b4648ddb03d77e',
  mediaType: 'image/png', bytes: 12, width: 2, height: 2, name: 'shot.png',
})
const FILE_REF = Object.freeze({
  attachmentId: 'sha256:93f59da87396a0ff42b82c8e5f6cca5f83e9284a0b39c844340efdcbe2084196',
  name: 'notes.txt', bytes: 5,
})

function humanEvent(seq, id, text, options = {}) {
  const content = options.content ?? [{ type: 'text', text }]
  return {
    seq, time: 1_700_000_000_000 + seq, type: 'user/message', surfaceOp: 'append',
    data: {
      id, role: 'user',
      source: options.source ?? { kind: 'user' },
      content,
    },
  }
}

function event(seq, type, data = {}) {
  return { seq, time: 1_700_000_000_000 + seq, type, data }
}

/**
 * Build a contiguous log covering:
 * - turn 1: m1 (the first human message);
 * - turn 2: m2 (text, an image and a file), with m3 queued while it runs;
 * - turn 3: m3;
 * - turn 4: m4, then steering m5 claimed at step 2;
 * - turn 5: m6 and m7 claimed in the same first step.
 */
function buildLog() {
  const events = []
  const add = (type, data) => events.push(event(events.length, type, data))
  const human = (id, text, options) => events.push(humanEvent(events.length, id, text, options))
  const splice = (target, fields) => add('agent/inbox/spliced', { target, start: 0, inserted: [], ...fields })
  // The submitted copy the inbox carries: content survives pre-step rewrites.
  const queued = (id, text, content) => ({ id, source: { kind: 'user' }, content: content ?? [{ type: 'text', text }] })

  add('model/selection', { provider: 'deepseek-official', model: 'deepseek-flash' })
  // Turn 1: m1
  splice('next-turn', { inserted: [queued('m1', 'First message')] })
  add('turn/start', { turn: 1 })
  splice('next-turn', { removedCount: 1 })
  add('step/start', { turn: 1, step: 1 })
  add('system/message', { turn: 1, step: 1, message: { role: 'system', content: [] } })
  human('m1', 'First message')
  add('assistant/message', { turn: 1, step: 1 })
  add('step/end', { turn: 1, step: 1 })
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Turn 2: m2 (second human message), m3 queued while it runs. The inbox
  // copy keeps the submitted canonical session mention; the appended message
  // was rewritten by the pre-step hook to its plain display label.
  const m2Content = [
    { type: 'image', attachment: IMAGE_REF },
    { type: 'text', text: 'Second message with @[Ref](dsh-session:QUJD) and @/abs/file.js' },
    { type: 'file', attachment: FILE_REF },
  ]
  splice('next-turn', { inserted: [queued('m2', '', m2Content)] })
  add('turn/start', { turn: 2 })
  splice('next-turn', { removedCount: 1 })
  add('step/start', { turn: 2, step: 1 })
  add('system/message', { turn: 2, step: 1, message: { role: 'system', content: [] } })
  human('m2', 'Second message', {
    content: [
      { type: 'image', attachment: IMAGE_REF },
      { type: 'text', text: 'Second message with Ref and @/abs/file.js' },
      { type: 'file', attachment: FILE_REF },
    ],
  })
  add('assistant/message', { turn: 2, step: 1 })
  splice('next-turn', { start: 0, inserted: [queued('m3', 'Third message')] })
  add('step/end', { turn: 2, step: 1 })
  add('turn/end', { turn: 2, reason: { kind: 'completed' } })

  // Turn 3: m3
  add('turn/start', { turn: 3 })
  splice('next-turn', { removedCount: 1 })
  add('step/start', { turn: 3, step: 1 })
  add('system/message', { turn: 3, step: 1, message: { role: 'system', content: [] } })
  human('m3', 'Third message')
  add('assistant/message', { turn: 3, step: 1 })
  add('step/end', { turn: 3, step: 1 })
  add('turn/end', { turn: 3, reason: { kind: 'completed' } })

  // Turn 4: m4, then steering m5 claimed at step 2.
  splice('next-turn', { inserted: [queued('m4', 'Fourth message')] })
  add('turn/start', { turn: 4 })
  splice('next-turn', { removedCount: 1 })
  add('step/start', { turn: 4, step: 1 })
  add('system/message', { turn: 4, step: 1, message: { role: 'system', content: [] } })
  human('m4', 'Fourth message')
  add('assistant/message', { turn: 4, step: 1 })
  splice('next-step', { inserted: [queued('m5', 'Steering message')] })
  add('step/end', { turn: 4, step: 1 })
  splice('next-step', { removedCount: 1 })
  add('step/start', { turn: 4, step: 2 })
  add('system/message', { turn: 4, step: 2, message: { role: 'system', content: [] } })
  human('m5', 'Steering message')
  add('assistant/message', { turn: 4, step: 2 })
  add('step/end', { turn: 4, step: 2 })
  add('turn/end', { turn: 4, reason: { kind: 'completed' } })

  // Turn 5: m6 (queued) and m7 (steering) claimed into the same first step.
  splice('next-turn', { inserted: [queued('m6', 'Queued message')] })
  splice('next-step', { inserted: [queued('m7', 'Later steering message in the same step')] })
  add('turn/start', { turn: 5 })
  splice('next-turn', { removedCount: 1 })
  splice('next-step', { removedCount: 1 })
  add('step/start', { turn: 5, step: 1 })
  add('system/message', { turn: 5, step: 1, message: { role: 'system', content: [] } })
  human('m6', 'Queued message')
  human('m7', 'Later steering message in the same step')
  add('assistant/message', { turn: 5, step: 1 })
  add('step/end', { turn: 5, step: 1 })
  add('turn/end', { turn: 5, reason: { kind: 'completed' } })
  events.push({
    seq: events.length, time: 1_700_000_100_000, type: 'user/message', surfaceOp: 'append',
    data: { id: 'ctx-1', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'injected' }] },
  })
  return events
}

function seqOf(events, type, predicate = () => true) {
  const found = events.find(entry => entry.type === type && predicate(entry))
  assert.ok(found !== undefined, `missing ${type}`)
  return found.seq
}

// ---------------------------------------------------------------------------
// Pure planning
// ---------------------------------------------------------------------------

test('isRetractableMessage accepts only appended human user messages', () => {
  const events = buildLog()
  assert.equal(isRetractableMessage(events.find(entry => entry.data?.id === 'm2')), true)
  assert.equal(isRetractableMessage({ ...events.find(entry => entry.data?.id === 'm2'), surfaceOp: { op: 'replace', replaces: [] } }), false)
  assert.equal(isRetractableMessage(events.find(entry => entry.data?.id === 'ctx-1')), false)
  assert.equal(isRetractableMessage(events.find(entry => entry.type === 'assistant/message')), false)
  assert.equal(isRetractableMessage(undefined), false)
  const rpc = humanEvent(0, 'rpc', 'from rpc', { source: { kind: 'user-rpc' } })
  assert.equal(isRetractableMessage(rpc), true)
  assert.equal(findRetractableMessage(events, 'm2')?.data.id, 'm2')
  assert.equal(findRetractableMessage(events, ''), undefined)
  assert.equal(findRetractableMessage(events, undefined), undefined)
})

test('planRewind cuts before the turn or step that carried the message, never the message clone', () => {
  const events = buildLog()
  const turn2 = seqOf(events, 'turn/start', entry => entry.data.turn === 2)
  const m2 = events.find(entry => entry.data?.id === 'm2')
  assert.equal(m2.seq, seqOf(events, 'user/message', entry => entry.data.id === 'm2'))
  assert.equal(planRewind(events, 'm2').cutSeq, turn2 - 1, 'an ordinary message cuts before its turn starts')
  assert.equal(planRewind(events, 'm2').target, m2)

  const m3 = events.find(entry => entry.data?.id === 'm3')
  const turn3 = seqOf(events, 'turn/start', entry => entry.data.turn === 3)
  assert.ok(m3.seq > turn2, 'm3 was queued before its turn')
  assert.equal(planRewind(events, 'm3').cutSeq, turn3 - 1)

  const m4 = events.find(entry => entry.data?.id === 'm4')
  const turn4 = seqOf(events, 'turn/start', entry => entry.data.turn === 4)
  assert.equal(planRewind(events, 'm4').cutSeq, turn4 - 1)

  // Steering inside a running turn: cut before its own step, keeping earlier steps.
  const m5 = events.find(entry => entry.data?.id === 'm5')
  const step42 = seqOf(events, 'step/start', entry => entry.data.turn === 4 && entry.data.step === 2)
  assert.equal(planRewind(events, 'm5').cutSeq, step42 - 1)
  assert.ok(m5.seq > m4.seq)
})

test('planRewind keeps an earlier human message claimed into the same step', () => {
  const events = buildLog()
  const m6 = events.find(entry => entry.data?.id === 'm6')
  const m7 = events.find(entry => entry.data?.id === 'm7')
  assert.equal(m7.seq, m6.seq + 1)
  // m6 is the step's first human message: cut before its turn.
  const turn5 = seqOf(events, 'turn/start', entry => entry.data.turn === 5)
  assert.equal(planRewind(events, 'm6').cutSeq, turn5 - 1)
  // m7 shares the step with m6, so m6 must stay: cut directly before m7.
  assert.equal(planRewind(events, 'm7').cutSeq, m7.seq - 1)
})

test('planRewind falls back to the message boundary when the log has no step markers', () => {
  const events = [
    { seq: 0, type: 'user/message', surfaceOp: 'append', data: { id: 'a', role: 'user', source: { kind: 'user' }, content: [] } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { id: 'b', role: 'user', source: { kind: 'user' }, content: [] } },
    { seq: 2, type: 'assistant/message', data: {} },
  ]
  assert.equal(cutForMessage(events, events[1]), 0)
  assert.equal(planRewind(events, 'b').cutSeq, 0)
})

test('planRewind refuses the first message, unknown ids and non-human events', () => {
  const events = buildLog()
  assert.throws(() => planRewind(events, 'm1'), error => error instanceof RewindError && error.code === 'no-prefix')
  assert.throws(() => planRewind(events, 'missing'), error => error instanceof RewindError && error.code === 'message-not-found')
  assert.throws(() => planRewind(events, 'ctx-1'), error => error instanceof RewindError && error.code === 'not-a-user-message')
  assert.throws(() => planRewind(events, undefined), error => error instanceof RewindError && error.code === 'not-a-user-message')
  // A non-appended copy of a human message (compaction replacement) is not retractable either.
  const replaced = events.map(entry => entry.data?.id === 'm3' ? { ...entry, surfaceOp: { op: 'replace', replaces: [0, 1] } } : entry)
  assert.throws(() => planRewind(replaced, 'm3'), error => error instanceof RewindError && error.code === 'not-a-user-message')
})

test('planRewind reports a non-contiguous log instead of guessing a cut', () => {
  // Drop one event before the target: array positions no longer match event seqs.
  const broken = buildLog().filter(entry => entry.seq !== 5)
  assert.throws(() => planRewind(broken, 'm2'), error => error instanceof RewindError && error.code === 'log-not-contiguous')
})

test('messageText and messageAttachments read durable content parts in order', () => {
  const events = buildLog()
  const m2 = events.find(entry => entry.data?.id === 'm2')
  assert.equal(messageText(m2), 'Second message with Ref and @/abs/file.js')
  assert.equal(messageText(submittedMessage(events, m2)), 'Second message with @[Ref](dsh-session:QUJD) and @/abs/file.js')
  assert.equal(submittedMessage(events, m2).content[0].attachment, IMAGE_REF)
  assert.equal(submittedMessage(events, events.find(entry => entry.data?.id === 'missing')), undefined)
  assert.deepEqual(messageAttachments(m2), [
    { kind: 'image', attachment: IMAGE_REF },
    { kind: 'file', attachment: FILE_REF },
  ])
  const multi = humanEvent(0, 'multi', '', { content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] })
  assert.equal(messageText(multi), 'one\ntwo')
  assert.equal(messageText({ data: { content: 'not-an-array' } }), '')
  assert.deepEqual(messageAttachments({}), [])
})

test('parseMessageId trims command input and rejects non-strings', () => {
  assert.equal(parseMessageId('  abc-123 \n'), 'abc-123')
  assert.equal(parseMessageId(undefined), '')
  assert.equal(parseMessageId(42), '')
})

test('decodeRewindReceipt accepts only complete receipts', () => {
  const receipt = { sessionId: 'session-child', sourceSessionId: 'source', restore: { text: 'hi', attachments: [] } }
  assert.deepEqual(decodeRewindReceipt(`${REWIND_RESULT_PREFIX}${JSON.stringify(receipt)}`), receipt)
  assert.equal(decodeRewindReceipt('rewind: no-prefix: nope'), undefined)
  assert.equal(decodeRewindReceipt(`${REWIND_RESULT_PREFIX}{`), undefined)
  assert.equal(decodeRewindReceipt(`${REWIND_RESULT_PREFIX}null`), undefined)
  assert.equal(decodeRewindReceipt(`${REWIND_RESULT_PREFIX}{"sessionId":"x"}`), undefined)
})

test('readStoredFile concatenates streamed chunks and rejects hosts without file reads', async () => {
  const store = {
    async *readFileStream(ref) {
      assert.equal(ref, FILE_REF)
      yield new Uint8Array([104, 101])
      yield new Uint8Array([108, 108, 111])
    },
  }
  assert.equal((await readStoredFile(store, FILE_REF)).toString(), 'hello')
  await assert.rejects(readStoredFile({}, FILE_REF), /file attachment reads are unavailable/)
})

// ---------------------------------------------------------------------------
// Retract transaction
// ---------------------------------------------------------------------------

function createHarness(options = {}) {
  const ctx = new Context()
  const events = options.events ?? buildLog()
  const calls = []
  const logs = []
  let observations = 0
  ctx.logger = { warn: message => logs.push(String(message)) }
  ctx.provide('sessionQuery', {
    async observeSession(id) {
      observations += 1
      calls.push(['observe', id, observations])
      return {
        header: { id, origin: options.origin },
        events,
        projections: { values: { agentPreset: options.agentPreset ?? 'standard' } },
        data: {
          async fork(childId, forkOptions) {
            calls.push(['fork', childId, forkOptions])
            if (options.forkError !== undefined) throw options.forkError
            return { childId, forkOptions }
          },
        },
        [Symbol.dispose]() { calls.push(['dispose', observations]) },
      }
    },
  })
  let childAgent
  ctx.provide('agents', {
    async createFromData(data, createOptions) {
      calls.push(['createFromData', createOptions])
      if (options.createError !== undefined) throw options.createError
      childAgent = { inbox: { clear() { calls.push(['child.inbox.clear']) } } }
      return { agent: childAgent, dispose: async () => {} }
    },
  })
  const workspace = {
    sessionIds: ['source'],
    async attachSession(id) {
      calls.push(['attach', id])
      if (options.attachError !== undefined) throw options.attachError
      if (options.attachGate !== undefined) await options.attachGate
    },
  }
  ctx.provide('workspaceRegistry', {
    list: () => [workspace],
    async archiveSession(id, archiveOptions) {
      calls.push(['archive', id, archiveOptions])
      if (options.archiveError !== undefined) throw options.archiveError
    },
  })
  ctx.provide('attachments', {
    async *readFileStream(ref) {
      calls.push(['readFile', ref])
      if (options.readFileError !== undefined) throw options.readFileError
      yield new TextEncoder().encode('hello')
    },
  })
  ctx.provide('agentPresets', {
    presetForSession: () => options.agentPresetForSession === undefined ? 'standard' : options.agentPresetForSession,
    resolve: async id => ({ id: id ?? 'default' }),
    mount: async (_agentCtx, id) => { calls.push(['preset.mount', id]) },
  })
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'fallback', model: 'fallback-model' }) })

  const agent = {
    session: { id: 'source' },
    status: 'running',
    cancel(cause, cancelOptions) {
      calls.push(['cancel', cause, cancelOptions])
    },
    whenIdle() {
      calls.push(['whenIdle'])
      if (options.whenIdle !== undefined) return options.whenIdle
      return Promise.resolve()
    },
    model: {
      current: () => options.model === null
        ? undefined
        : options.model ?? { provider: 'deepseek-official', model: 'deepseek-flash' },
    },
  }
  const service = new CuratorRewind(ctx)
  service._stopWaitMs = options.stopWaitMs ?? 5_000
  return { ctx, service, calls, logs, events, agent, getChild: () => childAgent }
}

/** Wait until the background work records a call with the given name. */
async function waitForCall(harness, name, attempts = 250) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (harness.calls.some(call => call[0] === name)) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error(`the harness never recorded "${name}"`)
}

test('retract cancels at once, forks the child at the cut, clears queued input, then archives after the source settles', async () => {
  const gate = Promise.withResolvers()
  const harness = createHarness({ whenIdle: gate.promise })
  const receipt = await harness.service.retract({ agent: harness.agent, messageId: 'm2' })
  assert.equal(receipt.kind, 'rewind')
  assert.match(receipt.sessionId, /^session-[0-9a-f-]{36}$/)
  assert.equal(receipt.sourceSessionId, 'source')
  assert.equal(receipt.messageId, 'm2')
  const turn2 = seqOf(harness.events, 'turn/start', entry => entry.data.turn === 2)
  assert.equal(receipt.cutSeq, turn2 - 1)
  // The receipt is returned without waiting for the old turn to settle or the
  // source to be archived: both run behind the client's switch.
  assert.equal('archived' in receipt, false)
  assert.equal(harness.calls.some(call => call[0] === 'archive'), false)
  assert.equal(receipt.restore.text, 'Second message with @[Ref](dsh-session:QUJD) and @/abs/file.js')
  assert.deepEqual(receipt.restore.attachments, [
    { kind: 'image', attachment: IMAGE_REF },
    { kind: 'file', attachment: FILE_REF, dataBase64: Buffer.from('hello').toString('base64') },
  ])

  const names = harness.calls.map(call => call[0])
  const order = name => names.indexOf(name)
  assert.ok(order('cancel') < order('fork'))
  assert.ok(order('fork') < order('createFromData'))
  assert.ok(order('createFromData') < order('child.inbox.clear'))
  assert.ok(order('child.inbox.clear') < order('attach'))
  assert.ok(order('attach') < order('readFile'))
  assert.ok(order('readFile') < order('whenIdle'))
  assert.equal(names.filter(name => name === 'observe').length, 2)
  assert.equal(names.filter(name => name === 'dispose').length, 2)

  assert.deepEqual(harness.calls.find(call => call[0] === 'cancel').slice(1), [{ kind: 'user' }, { keepInbox: false }])
  const fork = harness.calls.find(call => call[0] === 'fork')
  assert.equal(fork[1], receipt.sessionId)
  assert.deepEqual(fork[2], {
    at: receipt.cutSeq,
    meta: { origin: 'rewind', parentSession: 'source', agentPreset: 'standard' },
  })
  const create = harness.calls.find(call => call[0] === 'createFromData')
  assert.equal(create[1].mode, 'create')
  assert.deepEqual(create[1].agentOptions, { provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.equal(typeof create[1].setup, 'function')
  assert.equal(harness.getChild() !== undefined, true)
  assert.deepEqual(harness.calls.find(call => call[0] === 'attach'), ['attach', receipt.sessionId])

  // Only after the cancelled source reports idle does the background archive
  // run; the earlier receipt did not wait for this gate.
  gate.resolve()
  await waitForCall(harness, 'archive')
  const settled = harness.calls.map(call => call[0])
  assert.ok(settled.indexOf('whenIdle') < settled.indexOf('archive'))
  assert.deepEqual(harness.calls.find(call => call[0] === 'archive'), ['archive', 'source', { stopActivity: true }])
})

test('retract falls back to the default model route and preferred preset', async () => {
  const harness = createHarness({ model: null, agentPresetForSession: null, agentPreset: 'ptc' })
  const receipt = await harness.service.retract({ agent: harness.agent, messageId: 'm2' })
  const create = harness.calls.find(call => call[0] === 'createFromData')
  assert.deepEqual(create[1].agentOptions, { provider: 'fallback', model: 'fallback-model' })
  assert.equal(harness.calls.find(call => call[0] === 'fork')[2].meta.agentPreset, 'ptc')
  assert.equal(receipt.kind, 'rewind')
})

test('retract refuses the first message before touching the running task', async () => {
  const harness = createHarness()
  await assert.rejects(harness.service.retract({ agent: harness.agent, messageId: 'm1' }),
    error => error instanceof RewindError && error.code === 'no-prefix')
  assert.equal(harness.calls.some(call => call[0] === 'cancel'), false)
  assert.equal(harness.calls.some(call => call[0] === 'fork'), false)
  // The failed attempt released its in-flight slot: a later retraction still works.
  const receipt = await harness.service.retract({ agent: harness.agent, messageId: 'm2' })
  assert.equal(receipt.kind, 'rewind')
})

test('retract reports missing messages and subagent sessions without forking', async () => {
  const harness = createHarness()
  await assert.rejects(harness.service.retract({ agent: harness.agent, messageId: 'gone' }),
    error => error instanceof RewindError && error.code === 'message-not-found')
  assert.equal(harness.calls.some(call => call[0] === 'fork'), false)

  const subagent = createHarness({ origin: 'subagent' })
  await assert.rejects(subagent.service.retract({ agent: subagent.agent, messageId: 'm2' }),
    error => error instanceof RewindError && error.code === 'subagent-not-supported')
  assert.equal(subagent.calls.some(call => call[0] === 'cancel'), false)
})

test('a concurrent retraction of the same source is refused and the first one still finishes', async () => {
  const gate = Promise.withResolvers()
  const harness = createHarness({ attachGate: gate.promise })
  const first = harness.service.retract({ agent: harness.agent, messageId: 'm2' })
  await waitForCall(harness, 'attach')
  await assert.rejects(harness.service.retract({ agent: harness.agent, messageId: 'm2' }),
    error => error instanceof RewindError && error.code === 'retract-in-progress')
  gate.resolve()
  const receipt = await first
  assert.equal(receipt.kind, 'rewind')
  assert.equal(harness.calls.filter(call => call[0] === 'fork').length, 1)
  assert.equal(harness.calls.filter(call => call[0] === 'cancel').length, 1)
  // The in-flight slot is released after the receipt: a later retraction of
  // the same source is considered afresh.
  assert.equal((await harness.service.retract({ agent: harness.agent, messageId: 'm2' })).kind, 'rewind')
})

test('a source that does not settle in time still gets its receipt and is archived after the deadline', async () => {
  const harness = createHarness({ whenIdle: new Promise(() => {}), stopWaitMs: 10 })
  const receipt = await harness.service.retract({ agent: harness.agent, messageId: 'm2' })
  assert.equal(receipt.kind, 'rewind')
  assert.equal(harness.calls.some(call => call[0] === 'archive'), false)
  await waitForCall(harness, 'archive')
  assert.ok(harness.logs.some(line => line.includes('did not settle before archive')))
})

test('an already aborted request retracts nothing', async () => {
  const controller = new AbortController()
  controller.abort()
  const harness = createHarness()
  await assert.rejects(harness.service.retract({ agent: harness.agent, messageId: 'm2', signal: controller.signal }),
    error => error instanceof RewindError && error.code === 'aborted')
  assert.equal(harness.calls.some(call => call[0] === 'cancel'), false)
  assert.equal(harness.calls.some(call => call[0] === 'fork'), false)
})

test('a failed fork or child start leaves the source unarchived', async () => {
  const forkFailure = createHarness({ forkError: new Error('boundary rejected') })
  await assert.rejects(forkFailure.service.retract({ agent: forkFailure.agent, messageId: 'm2' }),
    error => error instanceof RewindError && error.code === 'fork-failed')
  assert.equal(forkFailure.calls.some(call => call[0] === 'archive'), false)

  const publishFailure = createHarness({ createError: new Error('preset failed') })
  await assert.rejects(publishFailure.service.retract({ agent: publishFailure.agent, messageId: 'm2' }),
    error => error instanceof RewindError && error.code === 'publish-failed')
  assert.equal(publishFailure.calls.some(call => call[0] === 'archive'), false)
  assert.equal(publishFailure.calls.some(call => call[0] === 'attach'), false)
})

test('a workspace attach failure is reported and does not archive the source', async () => {
  const harness = createHarness({ attachError: new Error('workspace refused') })
  await assert.rejects(harness.service.retract({ agent: harness.agent, messageId: 'm2' }),
    error => error instanceof RewindError && error.code === 'workspace-attach-failed')
  assert.equal(harness.calls.some(call => call[0] === 'archive'), false)
})

test('an archive failure is logged instead of undoing the retraction', async () => {
  const harness = createHarness({ archiveError: new Error('archive refused') })
  const receipt = await harness.service.retract({ agent: harness.agent, messageId: 'm2' })
  assert.match(receipt.sessionId, /^session-/)
  assert.equal(receipt.kind, 'rewind')
  await waitForCall(harness, 'archive')
  assert.ok(harness.logs.some(line => line.includes('source archive failed')))
})

test('an unreadable file attachment is marked and does not fail the retraction', async () => {
  const harness = createHarness({ readFileError: new Error('checksum mismatch') })
  const receipt = await harness.service.retract({ agent: harness.agent, messageId: 'm2' })
  assert.equal(receipt.kind, 'rewind')
  const file = receipt.restore.attachments.find(item => item.kind === 'file')
  assert.equal(file.error, 'checksum mismatch')
  assert.equal('dataBase64' in file, false)
  assert.equal(receipt.restore.attachments.find(item => item.kind === 'image').attachment, IMAGE_REF)
})

test('command handler returns receipt text on success and stable error text on failure', async () => {
  const harness = createHarness()
  const ok = await harness.service._handleCommand(harness.agent, '  m2  ', undefined)
  assert.equal(ok.kind, 'success')
  assert.ok(ok.text.startsWith(REWIND_RESULT_PREFIX))
  assert.equal(decodeRewindReceipt(ok.text).messageId, 'm2')

  const first = await harness.service._handleCommand(harness.agent, 'm1', undefined)
  assert.equal(first.kind, 'error')
  assert.match(first.text, /^rewind: no-prefix: /)
  const missing = await harness.service._handleCommand(harness.agent, 'nope', undefined)
  assert.match(missing.text, /^rewind: message-not-found: /)
  const empty = await harness.service._handleCommand(harness.agent, '   ', undefined)
  assert.equal(empty.kind, 'error')
  assert.match(empty.text, /^rewind: message-not-found: /)
})
