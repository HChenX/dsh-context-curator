import test from 'node:test'
import assert from 'node:assert/strict'
import { imageOffloadProjection, offloadMessageImages, offloadOldestImages } from '../src/compaction/image-recovery.js'

class ImageSession {
  constructor() {
    this.events = [
      {
        seq: 0,
        type: 'user/message',
        data: {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', attachment: { attachmentId: 'first' } },
            { type: 'image', attachment: { attachmentId: 'second' } },
          ],
        },
      },
      {
        seq: 1,
        type: 'tool/result',
        data: {
          message: {
            role: 'tool',
            toolCallId: 't1',
            content: [{ type: 'image', attachment: { attachmentId: 'third' } }],
          },
        },
      },
    ]
  }
  eventAt(seq) { return this.events[Number(seq)] }
  deriveEventMessage(event) {
    return event.type === 'user/message' ? event.data : event.data.message
  }
  append(type, data) {
    const event = { seq: this.events.length, type, data }
    this.events.push(event)
    return event
  }
}

test('the curator records oldest image decisions and leaves original attachment blocks untouched', () => {
  const session = new ImageSession()
  assert.equal(offloadOldestImages(session, [0, 1], 2), true)
  const decision = session.events.at(-1)
  assert.equal(decision.type, 'image/offload')
  assert.deepEqual(decision.data.targets, [
    { seq: 0, imageIndexes: [0, 1] },
  ])
  assert.equal(session.events[0].data.content[1].offloaded, undefined)
  assert.equal(offloadOldestImages(session, [0, 1], 0), false)
  assert.equal(offloadOldestImages({
    eventAt: seq => session.eventAt(seq),
    deriveEventMessage: event => session.deriveEventMessage(event),
    append() { throw new Error('reject') },
  }, [0], 1), false)
})

test('image replacement is projected immutably and validates its targets', () => {
  const session = new ImageSession()
  const original = session.deriveEventMessage(session.events[0])
  const projected = offloadMessageImages(original, [0, 1])
  assert.equal(projected.content[1].offloaded, true)
  assert.equal(projected.content[2].offloaded, true)
  assert.equal(original.content[1].offloaded, undefined)
  assert.throws(() => offloadMessageImages(projected, [0]), /already offloaded/)

  const context = {
    baseSeq: 0,
    events: session.events,
    nodes: [0, 1],
    messages: new Map([[0, original], [1, session.deriveEventMessage(session.events[1])]]),
  }
  const selected = imageOffloadProjection.project({
    type: 'image/offload',
    data: { targets: [{ seq: 0, imageIndexes: [1] }] },
  }, context)
  assert.equal(selected.get(0).content[1].offloaded, undefined)
  assert.equal(selected.get(0).content[2].offloaded, true)
  assert.throws(() => imageOffloadProjection.project({ element: 'image/offload', data: { targets: [] } }, context), /nonempty targets/)
})
