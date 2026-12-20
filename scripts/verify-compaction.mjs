/**
 * Real-module compaction verification. It drives the installed DSH Session,
 * TokenMeter and Cordis dispatch with a fake model stream: no host profile,
 * real API key or running GUI is touched. The throwaway state directory and
 * in-memory session are removed on exit.
 *
 * It proves that a turn about to finish above the trigger is compacted inside
 * its still-open turn, that the middle span after the protected real user
 * message is replaced in place, and that the real DSH Session accepts every
 * appended event (including the checkpoint between step/end and turn/end).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { CuratorEngine } from '../src/compaction/engine.js'
import { createRealSession, createRealTokenMeter } from '../test/real-session.js'

const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-verify-compaction-'))
const signal = new AbortController().signal
const calls = []
const logs = []
const meter = createRealTokenMeter()

const ctx = new Context()
ctx.provide('logger', { info(line) { logs.push(line) }, warn(line) { logs.push(line) } })
ctx.provide('tokenMeter', {
  estimateMessage(message) { return meter.estimateMessage(message) },
  measure(session, header) { return meter.measure(session, header) },
})
ctx.provide('llm', {
  async resolveModelInfo() {
    return { context: { contextWindow: 100_000 }, defaultMaxTokens: 0 }
  },
  async *stream(options) {
    calls.push(options)
    yield { type: 'text-delta', index: 0, text: 'condensed middle checkpoint: preserved decisions and next step' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
})
ctx.provide('sessions', { async flush() {} })
ctx.provide('systemPrompt', { context() { return () => {} } })
ctx.provide('tools', { register() { return () => {} } })

const engine = new CuratorEngine(ctx, {
  stateDir,
  memory: { enabled: false },
  focus: { enabled: false },
  modelPolicies: [{
    provider: 'main',
    model: 'main',
    triggerPercent: 5,
    targetPercent: 3,
    retainPercent: 2,
    minShadowPercent: 1,
  }],
})

let checks = 0
const check = (condition, message) => {
  assert.ok(condition, message)
  checks += 1
}

try {
  await engine[Service.init]()
  const session = createRealSession('verify-compaction-session')
  // ArraySessionData has no state-projection service in this pure fixture, so
  // session.requestHeader() reads no projection. The same header is recorded
  // in the real log below and bound for the engine's requestHeader() reads.
  const header = { config: { provider: 'main', model: 'main', maxTokens: 0 } }

  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  // request/header must omit an empty tools list; config-only is sufficient.
  session.append('request/header', {
    header,
    reason: 'initial',
  })
  const user = createUserMessage({
    content: [{ type: 'text', text: 'Fix the bug without changing the public API or retracting attachments.' }],
    source: { kind: 'user' },
  })
  const protectedEvent = session.append('user/message', user, { surfaceOp: 'append' })
  const assistants = []
  for (let index = 0; index < 3; index += 1) {
    const text = `older middle work item ${index}: ${'detail '.repeat(1800)}`
    const message = freezeMessage({ role: 'assistant', content: [{ type: 'text', text }] })
    assistants.push(session.append('assistant/message', {
      turn: 1, step: 1, message, stream: [],
    }, { surfaceOp: 'append' }))
  }
  session.append('step/end', { turn: 1, step: 1 })

  const before = meter.measure(session, header).totalTokens
  check(before >= 5_000, `the fixture is above the 5% trigger (${before} tokens)`)
  const surfaceBefore = [...session.surface.nodes]
  check(surfaceBefore[0] === protectedEvent.seq, 'the protected real user message opens the visible surface')
  // Bind the header the log event carried while every other operation stays
  // the real Session implementation (this is also what an Agent would see).
  const engineSession = new Proxy(session, {
    get(target, property) {
      if (property === 'requestHeader') return () => header
      if (property === 'toolHistory') return () => []
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const agent = { session: engineSession, options: {} }

  // This is the event DSH dispatch.serial emits after the last step/end and
  // before turn/end. The turn is still open here.
  await ctx.serial('agent/turn-stopping', { agent, turn: 1, signal })
  check(calls.length === 1, 'the turn-stopping hook generated exactly one checkpoint summary')
  const summary = calls[0]
  const anchor = summary.messages.find(message => String(message.content?.[0]?.text ?? '').includes('<retained-user-instruction'))
  check(anchor !== undefined, 'the protected instruction reached the summarizer as read-only anchor context')
  check(anchor.content[0].text.includes('Fix the bug without changing the public API'), 'the anchor carries the protected wording')

  const surfaceAfter = [...session.surface.nodes]
  check(surfaceAfter.includes(protectedEvent.seq), 'the protected user message is still on the surface verbatim')
  check(session.eventAt(protectedEvent.seq).data.content[0].text === user.content[0].text, 'the protected message bytes are unchanged')
  check(surfaceAfter.includes(assistants[2].seq), 'the newest assistant work stays verbatim in the tail')
  check(!surfaceAfter.includes(assistants[0].seq) && !surfaceAfter.includes(assistants[1].seq),
    'the older middle assistant messages were replaced, not the protected message or newest tail')
  const summaryEventSeq = [...Array(session.seq).keys()].find(seq => session.eventAt(seq)?.type === 'compaction/summary')
  const summaryEvent = session.eventAt(summaryEventSeq)
  check(summaryEvent !== null && summaryEvent !== undefined, 'the real Session accepted the compaction events')
  check(summaryEvent.data.shadowedRange.start === assistants[0].seq
    && summaryEvent.data.shadowedRange.end === assistants[1].seq, 'the replaced range starts after the protected message')
  check(summaryEvent.data.provenance?.sourceEventCount === 2, 'provenance covers only the two shadowed middle messages')
  check(summaryEvent.data.summaryMeta?.generation?.initialMaxTokens !== undefined, 'summary metadata records generation diagnostics')
  const checkpointSeq = surfaceAfter.find(seq => session.eventAt(seq)?.type === 'user/message'
    && session.eventAt(seq)?.data?.source?.kind === 'compact-checkpoint')
  check(typeof checkpointSeq === 'number', 'the checkpoint message is the replacement surface node')
  const checkpoint = session.eventAt(checkpointSeq)
  check(checkpoint.surfaceOp?.startSeq === assistants[0].seq && checkpoint.surfaceOp?.endSeq === assistants[1].seq,
    'the replacement surface operation covers only the middle range')
  const starts = []
  const ends = []
  for (let seq = 0; seq < session.seq; seq += 1) {
    const type = session.eventAt(seq)?.type
    if (type === 'compaction/start') starts.push(seq)
    if (type === 'compaction/end') ends.push(seq)
  }
  check(starts.length === 1 && ends.length === 1 && starts[0] < summaryEventSeq && summaryEventSeq < ends[0],
    'one start/summary/end lifecycle was accepted inside the open turn')

  const after = meter.measure(session, header).totalTokens
  check(after < before, `the checkpoint reduces the real measured context (${before} -> ${after})`)
  check(after < 5_000, `the post-checkpoint context is below the trigger (${after} tokens)`)

  // The real loop appends turn/end after the awaited turn-stopping hook.
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const last = session.eventAt(session.seq - 1)
  check(last.type === 'turn/end', 'the real Session accepted turn/end after the checkpoint')
  const health = engine.sessionHealth.get(session.id)
  check(health?.phase === 'idle' && health?.lastCheckpoint?.persistence === 'confirmed', 'health reports the committed checkpoint')
  console.log(`verify:compaction OK — ${checks} checks; ${before} -> ${after} tokens; ${calls.length} summary call`)
} catch (error) {
  console.error(error)
  console.error(`verify:compaction kept its state for inspection: ${stateDir}`)
  process.exitCode = 1
} finally {
  await engine.cleanup().catch(() => {})
  if (process.exitCode !== 1) rmSync(stateDir, { recursive: true, force: true })
}
