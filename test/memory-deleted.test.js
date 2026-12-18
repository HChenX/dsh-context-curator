import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { CuratorEngine } from '../src/compaction/engine.js'
import { writeJournalTombstone } from '../src/memory/journal.js'
import { createRealSession } from './real-session.js'

const signal = new AbortController().signal

function engineContext() {
  const ctx = new Context()
  ctx.provide('logger', { info() {}, warn() {} })
  ctx.provide('llm', {
    async resolveModelInfo() {
      return { context: { contextWindow: 10_000 }, defaultMaxTokens: 0 }
    },
    async *stream() {
      throw new Error('no model request is allowed for a forgotten session')
    },
  })
  ctx.provide('tokenMeter', {
    estimateMessage() { return 10 },
    measure(session) {
      const nodes = session.surface.nodes.map(seq => ({
        seq, tokens: 100, heuristicTokens: 100,
      }))
      return { totalTokens: nodes.length * 100, nodes }
    },
  })
  ctx.provide('sessions', { async flush() { return true } })
  ctx.provide('systemPrompt', { context() { return () => {} } })
  ctx.provide('tools', { register() { return () => {} } })
  return ctx
}

function privateDirectories(stateDir) {
  return ['focus', 'staging', 'transactions', 'omissions', 'leases']
    .filter(name => existsSync(path.join(stateDir, name)))
}

test('compactIfNeeded and the real pre-step waterfall propagate MEMORY_DELETED instead of deferring a forgotten session', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-memory-deleted-prestep-'))
  const config = { stateDir, memory: { enabled: false }, focus: { enabled: false } }
  const ctx = engineContext()
  const engine = new CuratorEngine(ctx, config)
  await engine[Service.init]()
  try {
    const session = createRealSession('forgotten-prestep')
    session.append('request/header', {
      header: { config: { provider: 'p', model: 'm' } },
      reason: 'initial',
    })
    writeJournalTombstone(config, session)
    const agent = { session, options: {}, async runMaintenance(task) { return task(signal) } }
    let downstreamCalls = 0
    const next = () => {
      downstreamCalls += 1
      return Promise.resolve({ kind: 'enter', messages: [] })
    }
    for (const modelSelection of [
      undefined,
      { provider: 'switched', model: 'switched-model' },
    ]) {
      await assert.rejects(() => ctx.waterfall('agent/pre-step', {
        agent,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'continue after deletion' }] }],
        signal,
        ...(modelSelection === undefined ? {} : { modelSelection }),
      }, next), error => error?.code === 'MEMORY_DELETED')
    }
    assert.equal(downstreamCalls, 0, 'the downstream model step must not run')

    for (const trigger of ['pressure', 'context-overflow']) {
      await assert.rejects(() => engine.compactIfNeeded(agent, trigger, signal),
        error => error?.code === 'MEMORY_DELETED')
    }
    await assert.rejects(() => engine.pressure(agent, { config: { provider: 'p', model: 'm' } }, signal),
      error => error?.code === 'MEMORY_DELETED')
    await assert.rejects(() => engine.compactNow(agent, signal, 'manual-command'),
      error => error?.code === 'MEMORY_DELETED')
    assert.deepEqual(privateDirectories(stateDir), [],
      'tombstoned pre-step, pressure and manual paths must not recreate private state or leases')
    const sessions = path.join(stateDir, 'sessions')
    assert.equal(readdirSync(sessions).every(name => name.endsWith('.tombstone')), true)
  } finally {
    await engine.cleanup()
  }
})
