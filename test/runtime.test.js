import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { resolveConfig } from '../config.js'
import { attachRuntime, attachmentOf, detachRuntime } from '../attach.js'
import { CuratorRuntime } from '../runtime.js'

function fakeContext() {
  const focus = []
  const logs = []
  const ctx = {
    get() { return undefined },
    logger: {
      info(line) { logs.push(line) },
      warn(line) { logs.push(line) },
    },
    systemPrompt: {
      context(contribution) {
        focus.push(contribution)
        return () => { contribution.disposed = true }
      },
      contributions: focus,
    },
  }
  return {
    ctx,
    focus,
    logs,
  }
}

class FakeEngine {
  constructor(ctx) {
    this.ctx = ctx
    this.calls = []
  }

  async compactIfNeeded(agent, trigger) {
    this.calls.push(['compactIfNeeded', agent.id, trigger])
    return null
  }

  async compactRegion(start, end, agent) {
    this.calls.push(['compactRegion', Number(start), Number(end), agent.id])
    return { summarySeq: 1, shadowedSeqs: [], shadowedTokenCount: 0 }
  }

  async summarize(input, agent) {
    this.calls.push(['summarize', agent.id])
    return { summary: [{ type: 'text', text: 'original' }] }
  }
}

function agent(id) {
  return {
    id,
    ctx: {},
    session: {
      id,
      requestHeader() { return undefined },
      eventAt() { return undefined },
    },
  }
}

const signal = new AbortController().signal

test('runtime attach is idempotent per Agent, gates old Agents, and can delegate live', async () => {
  const fake = fakeContext()
  const engine = new FakeEngine(fake.ctx)
  const baseConfig = resolveConfig({})
  let autoAttach = true
  const baseline = () => ({ ...baseConfig, autoAttach })
  const oldAgent = agent('old')
  const newAgent = agent('new')

  const first = attachRuntime(engine, baseline, { agent: newAgent, ownerId: 'runtime-a' })
  assert.equal(first.ok, true)
  assert.equal(first.reused, false)
  assert.equal(fake.focus.length, 1)
  assert.equal(attachmentOf(engine).owner, 'runtime')
  const wrappers = {
    compactIfNeeded: engine.compactIfNeeded,
    compactRegion: engine.compactRegion,
    summarize: engine.summarize,
  }

  // An Agent that predates this runtime is delegated untouched even though it
  // shares the same backend instance.
  await engine.compactIfNeeded(oldAgent, 'pressure', signal)
  assert.deepEqual(engine.calls.at(-1), ['compactIfNeeded', 'old', 'pressure'])
  await engine.compactIfNeeded(newAgent, 'pressure', signal)
  assert.equal(engine.calls.length, 1, 'managed pressure path is handled by the controller')

  const second = attachRuntime(engine, baseline, { agent: oldAgent, ownerId: 'runtime-a' })
  assert.equal(second.reused, true)
  assert.equal(fake.focus.length, 1, 'one engine instance has one focus registration')
  assert.equal(engine.compactIfNeeded, wrappers.compactIfNeeded)

  autoAttach = false
  await engine.compactIfNeeded(newAgent, 'pressure', signal)
  assert.deepEqual(engine.calls.at(-1), ['compactIfNeeded', 'new', 'pressure'])
  autoAttach = true
  await engine.compactIfNeeded(newAgent, 'pressure', signal)
  assert.equal(engine.calls.length, 2, 'turning the live switch off delegates immediately')

  assert.equal(detachRuntime(engine, first.controller), true)
  await engine.compactIfNeeded(newAgent, 'pressure', signal)
  assert.deepEqual(engine.calls.at(-1), ['compactIfNeeded', 'new', 'pressure'])
  assert.equal(engine.compactIfNeeded, wrappers.compactIfNeeded, 'detach must not stack wrappers')
  assert.equal(fake.focus[0].disposed, true)
})

test('a new runtime replaces the controller atomically without restacking wrappers', async () => {
  const fake = fakeContext()
  const engine = new FakeEngine(fake.ctx)
  const baseline = resolveConfig({})
  const firstAgent = agent('first')
  const secondAgent = agent('second')
  const first = attachRuntime(engine, baseline, { agent: firstAgent, ownerId: 'runtime-1' })
  const wrapper = engine.compactIfNeeded
  const oldController = first.controller

  const second = attachRuntime(engine, baseline, { agent: secondAgent, ownerId: 'runtime-2' })
  assert.equal(second.ok, true)
  assert.equal(second.reused, false)
  assert.equal(engine.compactIfNeeded, wrapper)
  assert.equal(attachmentOf(engine).current, second.controller)
  assert.equal(oldController.active, false)
  assert.equal(fake.focus[0].disposed, true)
  assert.equal(fake.focus.length, 2)

  // The first runtime's later disposal cannot disable the replacement.
  assert.equal(detachRuntime(engine, first.controller), false)
  assert.equal(attachmentOf(engine).current, second.controller)
  await engine.compactIfNeeded(secondAgent, 'pressure', signal)
  assert.equal(engine.calls.length, 0)
})

test('Host runtime attaches compatible Agents, respects exclusion, and skips missing services', () => {
  const setup = (presetId, config = {}) => {
    const root = new Context()
    root.provide('agents', {})
    root.provide('agentPresets', {
      inspectCompositions() { return [{ id: presetId }] },
    })
    return new CuratorRuntime(root, config)
  }
  const fake = fakeContext()
  const engine = new FakeEngine(fake.ctx)
  const runtime = setup('create')
  const newAgent = agent('create-agent')
  newAgent.ctx = { get(name) { return name === 'compaction' ? engine : undefined } }

  const attached = runtime.consider(newAgent)
  assert.equal(attached.ok, true)
  assert.equal(attachmentOf(engine).owner, 'runtime')
  assert.equal(runtime.controllers.size, 1)
  const secondEngine = new FakeEngine(fake.ctx)
  const excluded = agent('excluded-agent')
  excluded.ctx = { get(name) { return name === 'compaction' ? secondEngine : undefined } }
  const runtime2 = setup('excluded', { excludePresets: ['excluded'] })
  const skipped = runtime2.consider(excluded)
  assert.equal(skipped.ok, false)
  assert.equal(skipped.reason, 'excluded-preset')
  assert.equal(attachmentOf(secondEngine), undefined)

  const missing = agent('no-compaction')
  missing.ctx = { get() { return undefined } }
  assert.equal(runtime.consider(missing).reason, 'no-compaction-service')
})

test('the Host Service lifecycle installs the agent/created listener automatically', async () => {
  const root = new Context()
  root.provide('agents', {})
  root.provide('agentPresets', { inspectCompositions() { return [{ id: 'custom' }] } })
  await root.plugin(CuratorRuntime, {})
  const fake = fakeContext()
  const engine = new FakeEngine(fake.ctx)
  const incoming = agent('created-through-event')
  incoming.ctx = { get(name) { return name === 'compaction' ? engine : undefined } }
  root.emit('agent/created', { agent: incoming })
  assert.equal(attachmentOf(engine)?.owner, 'runtime')
  await engine.compactIfNeeded(incoming, 'pressure', signal)
  assert.equal(engine.calls.length, 0, 'the Agent admitted by the event is curated')
})
