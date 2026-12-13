/**
 * Real-Session integration test for the atomic clearing batch.
 *
 * The planner is pure and the fake test covers the failure path; this test
 * proves that the shadow-price marker and its replacement are accepted by the
 * shipped Session validator as one batch and that the replacement enters the
 * surface at the original position.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Session } from '@deepseek-ai/dsh-session'
import { createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { applyClear } from '../clear-apply.js'
import { resolveConfig } from '../config.js'

function buildSession() {
  const session = Session.create('integration-clearing')
  session.append('turn/start', { turn: 1 })
  const result = callId => createToolResultMessage({
    callId,
    content: [{ type: 'text', text: 'x'.repeat(5000) }],
    isError: false,
  })
  session.append('tool/call', {
    turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"file_path":"a.js"}',
  })
  session.append('tool/result', { turn: 1, step: 1, message: result('c1') }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })
  session.append('tool/call', {
    turn: 2, step: 1, callId: 'c2', name: 'read', arguments: '{"file_path":"a.js"}',
  })
  session.append('tool/result', { turn: 2, step: 1, message: result('c2') }, { surfaceOp: 'append' })
  return session
}

test('a real Session accepts the prune + replacement batch and keeps surface order', () => {
  const session = buildSession()
  const ctx = { tokenMeter: { estimateMessage: message => message.content[0].text.length } }
  const config = resolveConfig({ clear: { enabled: true, minClearTokens: 1, minResultChars: 10 } })
  const cleared = applyClear(ctx, session, config, { duplicateTools: ['read'], pollTools: [] })

  assert.equal(cleared.applied, 1)
  assert.ok(cleared.estimatedTokens > 0)
  const events = session.snapshotEvents()
  const prune = events.find(event => event.type === 'compaction/prune')
  assert.notEqual(prune, undefined)
  assert.deepEqual(prune.data.shadowedSeqs, [2])
  const replacement = events.find(event => (
    event.type === 'tool/result' && event.sourceEventSeqs?.includes(2)
  ))
  assert.notEqual(replacement, undefined)
  assert.equal(replacement.sourceEventSeqs.length, 1)
  assert.equal(replacement.sourceEventSeqs[0], 2)
  assert.equal(replacement.data.message.content[0].text.length < 5000, true)
  assert.deepEqual(session.surface.nodes, [replacement.seq, 6])
})