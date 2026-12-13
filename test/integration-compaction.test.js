/**
 * Real-Session integration test for the curator pressure path.
 *
 * The token meter and LLM are deterministic fakes, but the session surface,
 * compaction transaction, shrink validation, checkpoint framing, and event
 * log are the shipped implementations. This is the contract the pure unit
 * tests cannot cover.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { Session } from '@deepseek-ai/dsh-session'
import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { CuratorEngine } from '../engine.js'

function textOf(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content.filter(block => block?.type === 'text').map(block => block.text).join('')
}

/** Every surface node costs 10k tokens; the checkpoint is small in reality. */
function fakeMeter() {
  return {
    estimateMessage: message => Math.max(1, Math.ceil(textOf(message).length / 4)),
    measure: session => {
      const nodes = session.surface.nodes.map(seq => ({
        seq,
        tokens: 10_000,
        heuristicTokens: 10_000,
      }))
      return { totalTokens: nodes.reduce((sum, node) => sum + node.tokens, 0), nodes }
    },
  }
}

function fakeLlm() {
  return {
    resolveModelInfo: async () => ({
      context: { contextWindow: 1_000_000 },
      defaultMaxTokens: 1_000,
    }),
    // eslint-disable-next-line require-yield
    stream: async function* stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'checkpoint summary' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'checkpoint summary' } }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function buildSession() {
  const session = Session.create('integration-pressure')
  session.append('turn/start', { turn: 1 })
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage('system prompt'),
  }, { surfaceOp: 'append' })
  for (let group = 1; group <= 5; group += 1) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `request ${group}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{
          type: 'tool-call',
          id: `c${group}`,
          name: 'read',
          arguments: `{"file_path":"f${group}.js"}`,
        }],
        source: { provider: 'p', model: 'm' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: `c${group}`,
      name: 'read',
      arguments: `{"file_path":"f${group}.js"}`,
    })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: `c${group}`,
        content: [{ type: 'text', text: 'result' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
  }
  session.append('request/header', {
    header: { config: { provider: 'p', model: 'm', maxTokens: 1_000 } },
    reason: 'initial',
    startsSeries: true,
  })
  return session
}

function makeEngine() {
  const ctx = new Context()
  ctx.provide('llm', fakeLlm())
  ctx.provide('tokenMeter', fakeMeter())
  ctx.provide('sessions', { flush: async () => {} })
  ctx.provide('systemPrompt', { context: () => () => {} })
  const engine = new CuratorEngine(ctx, {
    thresholdRatio: 0.42,
    thresholdTokens: 60_000,
    targetTokens: 20_000,
    retainTokens: 2_000,
    retainToolResults: 0,
    headroomTokens: 1_000,
    minShadowTokens: 1_000,
    maxRounds: 3,
    maxTokens: 1_000,
    summary: { mode: 'curator', language: 'en', includeFileLedger: true, evidenceMaxTokens: 100 },
    clear: { enabled: false },
    focus: { enabled: false },
  })
  engine.log = () => {}
  return engine
}

test('a pressure checkpoint lands through the real session transaction and stops at the trigger', async () => {
  const session = buildSession()
  const engine = makeEngine()
  const result = await engine.compactIfNeeded(
    { session, options: {} },
    'pressure',
    new AbortController().signal,
  )

  assert.notEqual(result, null)
  assert.ok(result.shadowedSeqs.length > 0, 'the checkpoint shadowed a useful span')

  const events = session.snapshotEvents()
  const starts = events.filter(event => event.type === 'compaction/start')
  const summaries = events.filter(event => event.type === 'compaction/summary')
  const ends = events.filter(event => event.type === 'compaction/end')
  assert.equal(starts.length, 1, 'one checkpoint is enough once pressure is below the trigger')
  assert.equal(summaries.length, 1)
  assert.equal(ends.length, 1)

  const checkpoint = events.find(event => (
    event.type === 'user/message' && event.data.source?.kind === 'compact-checkpoint'
  ))
  assert.notEqual(checkpoint, undefined)
  assert.match(textOf(checkpoint.data), /checkpoint summary/)
  assert.equal(summaries[0].data.provider, 'p')
  assert.equal(summaries[0].data.model, 'm')
  assert.equal(summaries[0].data.usage?.outputTokens, 10)

  const pressureAfter = fakeMeter().measure(session).totalTokens
  assert.ok(pressureAfter < 60_000, `pressure ${pressureAfter} should be below the trigger`)
  assert.ok(session.surface.nodes.includes(checkpoint.seq))
})
