import test from 'node:test'
import assert from 'node:assert/strict'
import { planEmergencyReductions, reduceOversizedResults } from '../src/compaction/recovery.js'

class RecoverySession {
  constructor(text) {
    this.events = [{
      seq: 0,
      type: 'tool/result',
      data: {
        message: {
          role: 'tool',
          toolCallId: 'big',
          isError: false,
          content: [{ type: 'text', text }],
        },
      },
    }]
    this.surface = { nodes: [0], replaceGeneration: 0 }
  }
  get seq() { return this.events.length }
  eventAt(seq) { return this.events[Number(seq)] }
  deriveEventMessage(event) { return event?.data?.message ?? null }
  append(inputs) {
    for (const [type, payload, opts] of inputs) {
      const seq = this.events.length
      const event = { seq, type, data: structuredClone(payload) }
      if (opts) Object.assign(event, opts)
      this.events.push(event)
      if (type === 'tool/result') {
        const op = opts.surfaceOp
        const index = this.surface.nodes.indexOf(op.startSeq)
        this.surface.nodes.splice(index, 1, seq)
        this.surface.replaceGeneration += 1
      }
    }
    return this.events.slice(-inputs.length)
  }
}

const ctx = {
  tokenMeter: {
    estimateMessage(message) {
      return Math.ceil(message.content.map(block => block.text ?? '').join('').length / 4)
    },
  },
}

test('an oversized current tool result is reduced with a bounded preview while the raw original is untouched', () => {
  const original = `HEAD ${'x'.repeat(50_000)} TAIL`
  const session = new RecoverySession(original)
  const [plan] = planEmergencyReductions(ctx, session)
  assert.equal(plan.seq, 0)
  assert.ok(plan.saving > 0)
  const result = reduceOversizedResults(ctx, session)
  assert.equal(result.replaced[0].seq, 0)
  assert.equal(session.events[0].data.message.content[0].text, original)
  const replacement = session.eventAt(session.surface.nodes[0]).data.message.content[0].text
  assert.match(replacement, /not the complete output/)
  assert.match(replacement, /Original remains in the append-only session log/)
  assert.match(replacement, /TAIL/)
  assert.ok(replacement.length < original.length)
  assert.equal(session.surface.replaceGeneration, 1)
})

test('small tool results are not emergency-reduced', () => {
  const session = new RecoverySession('short output')
  assert.deepEqual(planEmergencyReductions(ctx, session), [])
  assert.equal(reduceOversizedResults(ctx, session), null)
})
