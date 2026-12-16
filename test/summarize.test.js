import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../src/runtime/config.js'
import { summarizeCurator } from '../src/compaction/summarize.js'

class SummarySession {
  constructor(events = []) {
    this.events = events
    this.seq = events.length
    this.id = 'summary-test'
    this.config = { provider: 'routed', model: 'main', maxTokens: 8192 }
  }

  requestHeader() {
    return { config: this.config, tools: [] }
  }

  toolHistory() {
    return []
  }

  eventAt(seq) {
    return this.events[Number(seq)]
  }
}

function ctxWith(outputs, calls = [], window = 100_000) {
  let index = 0
  return {
    calls,
    get() {
      return undefined
    },
    tokenMeter: {
      estimateMessage(message) {
        const text = Array.isArray(message.content)
          ? message.content.map(block => block.text ?? '').join('')
          : ''
        return Math.ceil(text.length / 4) + 8
      },
    },
    llm: {
      async resolveModelInfo() {
        return { context: { contextWindow: window }, defaultMaxTokens: 4096 }
      },
      async *stream(options) {
        calls.push(options)
        const output = outputs[Math.min(index, outputs.length - 1)]
        index += 1
        if (output instanceof Error) throw output
        yield { type: 'text-delta', index: 0, text: output }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
}

const userEvent = {
  type: 'user/message',
  seq: 0,
  data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep the public API stable.' }] },
}

test('routed model policy decides both summary route and cap exactly once', async () => {
  const config = resolveConfig({
    memory: { enabled: false },
    modelPolicies: [{
      provider: 'routed',
      model: 'main',
      summarizationProvider: 'summary-p',
      summarizationModel: 'summary-m',
      triggerPercent: 50,
      targetPercent: 20,
      retainPercent: 5,
      minShadowPercent: 8,
    }],
  })
  const calls = []
  const ctx = ctxWith(['summary text'], calls)
  const agent = { session: new SummarySession([userEvent]), options: {} }
  const result = await summarizeCurator(ctx, config, {
    messages: [{ role: 'user', content: userEvent.data.content }],
  }, agent)
  assert.equal(calls[0].provider, 'summary-p')
  assert.equal(calls[0].model, 'summary-m')
  assert.equal(calls[0].maxTokens, 2083)
  assert.equal(result.provider, 'summary-p')
  assert.equal(result.maxTokens, 2083)
})

test('evidence-backed summary uses the live route and factor cap', async () => {
  const config = resolveConfig({
    memory: { enabled: false },
    summarizationProvider: 'alternate',
    summarizationModel: 'alternate-model',
  })
  const calls = []
  const ctx = ctxWith(['live summary'], calls)
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'inspect src/a.js' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"src/a.js"}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'file contents' }] },
  ]
  const agent = { session: new SummarySession([userEvent]), options: {} }
  const result = await summarizeCurator(ctx, config, { messages }, agent)
  assert.equal(calls[0].provider, 'alternate')
  assert.equal(calls[0].maxTokens, 2187)
  const instruction = calls[0].messages.at(-1).content[0].text
  assert.match(instruction, /EVIDENCE \(deterministic extraction/)
  assert.equal(result.summary.some(block => block.type === 'text'), true)
})

test('memory ledger is appended deterministically and missing coverage retries once', async () => {
  const config = resolveConfig({})
  const session = new SummarySession([userEvent])
  const calls = []
  const ctx = ctxWith(['checkpoint [U-0]', 'checkpoint without citation'], calls)
  const agent = { session, options: {} }
  const result = await summarizeCurator(ctx, config, {
    messages: [{
      role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep the public API stable.' }],
    }],
    ledgerSpan: { start: 0, end: 0 },
  }, agent)
  assert.equal(calls.length, 1)
  assert.match(result.summary.at(-1).text, /<context-ledger>/)
  assert.match(result.summary.at(-1).text, /Keep the public API stable\./)

  const failingCtx = ctxWith(['omitted', 'still omitted'], [])
  await assert.rejects(
    summarizeCurator(failingCtx, config, {
      messages: [{
        role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep the public API stable.' }],
      }],
      ledgerSpan: { start: 0, end: 0 },
    }, { session, options: {} }),
    error => error.code === 'MEMORY_COVERAGE',
  )
  assert.equal(failingCtx.calls.length, 2)
})

test('summary retry respects both the doubled cap and available context capacity', async () => {
  const config = resolveConfig({
    memory: { enabled: false },
  })
  const calls = []
  let attempts = 0
  const ctx = ctxWith(['unused'])
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 18_000 }, defaultMaxTokens: 4096 })
  ctx.llm.stream = async function* (options) {
    calls.push(options)
    attempts += 1
    if (attempts === 1) {
      yield { type: 'text-delta', index: 0, text: 'partial summary' }
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
      return
    }
    yield { type: 'text-delta', index: 0, text: 'complete summary' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const agent = {
    session: new SummarySession([userEvent]),
    options: {},
  }
  await summarizeCurator(ctx, config, {
    messages: [{ role: 'user', content: userEvent.data.content }],
  }, agent)
  assert.equal(calls.length, 2)
  assert.ok(calls[0].maxTokens < 20_000)
  assert.ok(calls[1].maxTokens <= 18_000)
  assert.ok(calls[1].maxTokens >= calls[0].maxTokens)
})

test('an input larger than the summary model is staged inside the curator and still forms one checkpoint', async () => {
  const config = resolveConfig({ memory: { enabled: false } })
  const calls = []
  const ctx = ctxWith(['staged factual note.'], calls, 3_000)
  const session = new SummarySession([userEvent])
  session.config.maxTokens = 128
  const messages = Array.from({ length: 20 }, (_, index) => ({
    role: 'user',
    content: [{ type: 'text', text: `Instruction ${index}: ${'important detail '.repeat(20)}` }],
  }))
  const result = await summarizeCurator(ctx, config, { messages }, {
    session,
    options: {},
  })
  assert.ok(calls.length > 1, 'oversized input must be split instead of failing the summary route')
  assert.match(calls[0].messages.at(-1).content[0].text, /Condense part/)
  assert.match(calls.at(-1).messages[1].content[0].text, /condensed in stages|PARTIAL NOTES/)
  assert.match(result.summary.map(block => block.text).join('\n'), /staged factual note/)
})

test('a route with less output headroom than the configured cap stages before any oversized call', async () => {
  const config = resolveConfig({ memory: { enabled: false } })
  const calls = []
  const ctx = ctxWith(['partial factual note'], calls, 7_000)
  const session = new SummarySession([userEvent])
  session.config.maxTokens = 2048
  const messages = Array.from({ length: 12 }, (_, index) => ({
    role: 'user',
    content: [{ type: 'text', text: `Section ${index}: ${'evidence '.repeat(150)}` }],
  }))
  const result = await summarizeCurator(ctx, config, { messages }, {
    session,
    options: {},
  }, undefined, {
    summaryTokens: 2_000,
    evidenceTokens: 100,
    memoryTokens: 100,
    target: 9_555,
  })
  assert.ok(calls.length > 1, 'the direct route could not return the configured summary and must not be attempted')
  assert.match(calls[0].messages.at(-1).content[0].text, /Condense part/)
  assert.match(result.summary.map(block => block.text).join('\n'), /partial factual note/)
})

test('the default summary route is the last route that answered, not a newly selected route that overflowed', async () => {
  const config = resolveConfig({ memory: { enabled: false } })
  const calls = []
  const ctx = ctxWith(['answered-route summary'], calls)
  const events = [
    userEvent,
    {
      type: 'assistant/message',
      seq: 1,
      data: { message: { source: { provider: 'answered-p', model: 'answered-m' }, content: [] } },
    },
  ]
  const session = new SummarySession(events)
  session.config = { provider: 'new-p', model: 'new-m', maxTokens: 4096 }
  await summarizeCurator(ctx, config, {
    messages: [{ role: 'user', content: userEvent.data.content }],
  }, { session, options: {} })
  assert.equal(calls[0].provider, 'answered-p')
  assert.equal(calls[0].model, 'answered-m')
})

test('completed staged notes survive a failed attempt and are reused without repeating consumed batches', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-staging-'))
  const config = resolveConfig({ memory: { enabled: false }, stateDir: root })
  const session = new SummarySession([userEvent])
  session.config.maxTokens = 128
  const messages = Array.from({ length: 80 }, (_, index) => ({
    role: 'user',
    content: [{ type: 'text', text: `Instruction ${index}: ${'important detail '.repeat(20)}` }],
  }))
  const failingCalls = []
  const failingCtx = ctxWith(['first persisted note', new Error('route unavailable')], failingCalls, 3_000)
  await assert.rejects(summarizeCurator(failingCtx, config, { messages }, {
    session,
    options: {},
  }), /route unavailable/)
  assert.equal(failingCalls.length, 2)
  assert.equal(readdirSync(path.join(root, 'staging')).length, 1)

  const retryCalls = []
  const retryCtx = ctxWith(['continued note', 'final note'], retryCalls, 3_000)
  const result = await summarizeCurator(retryCtx, config, { messages }, {
    session,
    options: {},
  })
  assert.ok(retryCalls.length > 0)
  assert.match(retryCalls[0].messages.at(-1).content[0].text, /Condense part 2/)
  assert.match(result.summary.map(block => block.text).join('\n'), /final note/)
  assert.deepEqual(readdirSync(path.join(root, 'staging')), [])
})
