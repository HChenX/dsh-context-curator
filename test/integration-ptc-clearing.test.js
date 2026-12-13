/**
 * Real-Session integration test for PTC duplicate clearing.
 *
 * The fake planner test covers eligibility; this proves the shipped Session
 * validator accepts the dispatch events, the shadow-price marker and the
 * run_code replacement batch together.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { Session } from '@deepseek-ai/dsh-session'
import { createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { applyClear } from '../clear-apply.js'
import { resolveConfig } from '../config.js'
import { CuratorEngine } from '../engine.js'

const code = 'const a = await tools.read({ file_path: "a.js" })'

function buildSession({ closeTurn = true } = {}) {
  const session = Session.create('integration-ptc-clearing')
  session.append('turn/start', { turn: 1 })
  for (const [callId, step] of [['r1', 1], ['r2', 2]]) {
    session.append('tool/call', {
      turn: 1,
      step,
      callId,
      name: 'run_code',
      arguments: JSON.stringify({ code, description: 'read a.js' }),
    })
    const subCallId = `${callId}:ptc:1`
    session.append('tool/ptc-dispatch-start', {
      rootCallId: callId,
      parentCallId: callId,
      subCallId,
      name: 'read',
      arguments: { file_path: 'a.js' },
    })
    session.append('tool/ptc-dispatch', {
      rootCallId: callId,
      parentCallId: callId,
      subCallId,
      name: 'read',
      arguments: { file_path: 'a.js' },
      isError: false,
      content: [{ type: 'text', text: 'export const a = 1\n'.repeat(200) }],
    })
    session.append('tool/result', {
      turn: 1,
      step,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: `read a.js; ${'summary '.repeat(400)}` }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
  }
  if (closeTurn) {
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
  }
  return session
}

test('duplicate PTC results from the open turn are never cleared', () => {
  const session = buildSession({ closeTurn: false })
  const ctx = { tokenMeter: { estimateMessage: message => message.content[0].text.length } }
  const config = resolveConfig({
    clear: { enabled: true, minClearTokens: 1, ptcMinClearTokens: 1, minResultChars: 10 },
  })
  const cleared = applyClear(ctx, session, config, { duplicateTools: ['read'], pollTools: [] })
  assert.equal(cleared.applied, 0)
  assert.equal(session.snapshotEvents().filter(event => event.type === 'compaction/prune').length, 0)
})

test('the pressure path clears a duplicate read-only PTC program without a checkpoint', async () => {
  const session = buildSession()
  session.append('request/header', {
    header: { config: { provider: 'p', model: 'm', maxTokens: 1_000 } },
    reason: 'initial',
    startsSeries: true,
  })
  const ctx = new Context()
  ctx.provide('llm', {
    resolveModelInfo: async () => ({
      context: { contextWindow: 1_000_000 },
      defaultMaxTokens: 1_000,
    }),
  })
  ctx.provide('tokenMeter', {
    estimateMessage: message => Math.max(1, Math.ceil((message.content?.[0]?.text?.length ?? 0) / 4)),
    measure: measured => ({
      totalTokens: 50_000,
      nodes: measured.surface.nodes.map(seq => ({ seq, tokens: 25_000 })),
    }),
  })
  ctx.provide('sessions', { flush: async () => {} })
  ctx.provide('systemPrompt', { context: () => () => {} })
  const engine = new CuratorEngine(ctx, {
    thresholdRatio: 0.42,
    thresholdTokens: 100_000,
    targetTokens: 5_000,
    retainTokens: 1_000,
    retainToolResults: 1,
    headroomTokens: 1_000,
    minShadowTokens: 50_000,
    maxRounds: 1,
    maxTokens: 1_000,
    clear: {
      enabled: true,
      clearAtTokens: 1_000,
      minClearTokens: 1,
      ptcMinClearTokens: 1,
      minResultChars: 10,
    },
    summary: { mode: 'curator', language: 'en' },
    focus: { enabled: false },
  })
  engine.log = () => {}

  const result = await engine.compactIfNeeded({ session, options: {} }, 'pressure', new AbortController().signal)
  assert.equal(result, null, 'clearing is below the 100k checkpoint trigger')
  const events = session.snapshotEvents()
  const prunes = events.filter(event => event.type === 'compaction/prune')
  assert.equal(prunes.length, 1)
  assert.deepEqual(prunes[0].data.shadowedSeqs, [4], 'only the older run_code result is cleared')
  assert.equal(events.filter(event => event.type === 'compaction/start').length, 0)
  const replacement = events.find(event => event.type === 'tool/result' && event.sourceEventSeqs?.includes(4))
  assert.match(replacement.data.message.content[0].text, /PTC program/)
})

test('a real Session accepts the PTC prune + run_code replacement batch', () => {
  const session = buildSession()
  const ctx = { tokenMeter: { estimateMessage: message => message.content[0].text.length } }
  const config = resolveConfig({
    clear: { enabled: true, minClearTokens: 1_000_000, ptcMinClearTokens: 1, minResultChars: 10 },
  })
  const cleared = applyClear(ctx, session, config, { duplicateTools: ['read'], pollTools: [] })
  assert.equal(cleared.applied, 1)
  const events = session.snapshotEvents()
  const prune = events.find(event => event.type === 'compaction/prune')
  assert.notEqual(prune, undefined)
  const replacement = events.find(event => (
    event.type === 'tool/result' && event.sourceEventSeqs?.includes(prune.data.shadowedSeqs[0])
  ))
  assert.notEqual(replacement, undefined)
  assert.match(replacement.data.message.content[0].text, /PTC program/)
  assert.equal(session.surface.nodes.length, 2)
})