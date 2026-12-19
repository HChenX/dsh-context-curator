import test from 'node:test'
import assert from 'node:assert/strict'
import { estimateMessage as fixedEstimate } from '@deepseek-ai/dsh-token-meter/estimate'
import { planEmergencyReductions, reduceOversizedResults } from '../src/compaction/recovery.js'

class RecoverySession {
  constructor(input) {
    const content = Array.isArray(input) ? input : [{ type: 'text', text: input }]
    this.events = [{
      seq: 0,
      type: 'tool/result',
      data: {
        message: {
          role: 'tool',
          toolCallId: 'big',
          isError: false,
          content,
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
  const routeNodes = [{ seq: 0, tokens: ctx.tokenMeter.estimateMessage(session.events[0].data.message) }]
  const [plan] = planEmergencyReductions(ctx, session, routeNodes)
  assert.equal(plan.seq, 0)
  assert.ok(plan.saving > 0)
  const result = reduceOversizedResults(ctx, session, routeNodes)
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
  const routeNodes = [{ seq: 0, tokens: ctx.tokenMeter.estimateMessage(session.events[0].data.message) }]
  assert.deepEqual(planEmergencyReductions(ctx, session, routeNodes), [])
  assert.equal(reduceOversizedResults(ctx, session, routeNodes), null)
})

test('route-priced image content is emergency-reduced even when the fixed heuristic favors its reference only', () => {
  const image = {
    type: 'image',
    attachment: {
      attachmentId: 'img-0',
      name: 'img-0.png',
      mediaType: 'image/png',
      width: 2048,
      height: 2048,
      bytes: 4_000_000,
      path: '/tmp/img-0.png',
    },
  }
  const session = new RecoverySession([image])
  const original = session.events[0].data.message
  const meter = { tokenMeter: { estimateMessage: fixedEstimate } }
  assert.ok(fixedEstimate(original) < 100, 'the fixed heuristic prices only the attachment reference')
  const routeNodes = [{ seq: 0, tokens: 1_050 }]
  const [plan] = planEmergencyReductions(meter, session, routeNodes)
  assert.ok(plan !== undefined)
  assert.equal(plan.reason, 'oversized-result-with-attachments')
  assert.equal(plan.tokensBefore, 1_050)
  assert.equal(plan.tokensAfter, fixedEstimate(plan.replacementMessage))
  assert.equal(plan.saving, 1_050 - plan.tokensAfter)

  const result = reduceOversizedResults(meter, session, routeNodes)
  assert.equal(result.replaced[0].tokensBefore, 1_050)
  assert.equal(result.savedTokens, plan.saving)
  const prune = session.events.at(-2)
  assert.equal(prune.type, 'compaction/prune')
  assert.equal(prune.data.shadowedTokenCount, fixedEstimate(original),
    'the durable shadow price keeps the fixed heuristic protocol')
  assert.match(session.events.at(-1).data.message.content[0].text, /image img-0\.png omitted/)
})

test('short dense results are considered by token saving instead of a fixed character threshold', () => {
  const text = '日志内容。'.repeat(200)
  const session = new RecoverySession(text)
  assert.equal([...text].length, 1_000)
  const routeNodes = [{ seq: 0, tokens: 3_000 }]
  const [plan] = planEmergencyReductions(ctx, session, routeNodes)
  assert.ok(plan !== undefined, 'a sub-1200-character result can still be expensive on a small routed window')
  assert.equal(plan.tokensBefore, 3_000)
  assert.ok(plan.saving > 0)
})

test('a rejected emergency-reduction append surfaces a coded failure instead of "nothing to reduce"', () => {
  const session = new RecoverySession(`HEAD ${'x'.repeat(50_000)} TAIL`)
  const routeNodes = [{ seq: 0, tokens: ctx.tokenMeter.estimateMessage(session.events[0].data.message) }]
  const logs = []
  const loggingCtx = { ...ctx, logger: { info: line => logs.push(line) } }
  session.append = () => {
    const error = new Error('session log is read-only')
    error.code = 'EACCES'
    throw error
  }
  assert.throws(
    () => reduceOversizedResults(loggingCtx, session, routeNodes),
    error => error?.code === 'CURATION_EMERGENCY_REDUCTION_FAILED'
      && error.hostCode === 'EACCES'
      && error.cause?.code === 'EACCES'
      && /session log is read-only/.test(error.message),
    'a failed decision write must stay distinguishable from an empty plan',
  )
  assert.equal(logs.length, 1)
  assert.match(logs[0], /emergency-reduction-append-failed/)
  assert.match(logs[0], /EACCES/)

  const empty = new RecoverySession('short output')
  assert.equal(
    reduceOversizedResults(ctx, empty, [{ seq: 0, tokens: 4 }]),
    null,
    'an empty plan still returns null rather than throwing',
  )
})
