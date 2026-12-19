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

test('a requested image index past the last image reports the actual matched and requested counts', () => {
  const session = new ImageSession()
  const original = session.deriveEventMessage(session.events[0])
  // Offloading [0, 2] matches image 0 only; image index 2 does not exist. The
  // failure must state the real counts instead of interpolating `indexes[selected]`.
  assert.throws(
    () => offloadMessageImages(original, [0, 2]),
    /1 of 2 requested image indexes were applied; the message contains 2 image occurrence/,
  )
  assert.throws(() => offloadMessageImages(original, [5]), /0 of 1 requested image indexes were applied/)
  assert.throws(() => offloadMessageImages(undefined, [0]), /not a message object/)
})

test('a target whose message cannot be derived fails with a controlled seq-scoped error', () => {
  const context = {
    baseSeq: 0,
    events: [{ seq: 0, type: 'tool/result', data: { message: null } }],
    nodes: [0],
    messages: new Map(),
  }
  // `context.messages` has no entry and the event payload has no message:
  // the projection must throw a controlled image/offload error, not a raw
  // TypeError from reading `.content` of undefined.
  assert.throws(
    () => imageOffloadProjection.project(
      { type: 'image/offload', data: { targets: [{ seq: 0, imageIndexes: [0] }] } },
      context,
    ),
    error => error instanceof Error
      && /image\/offload: target seq 0 has no derivable message/.test(error.message),
  )
})

test('image offload derivation failures never throw out of the request-error hook', () => {
  const session = new ImageSession()
  assert.equal(offloadOldestImages({
    eventAt() { throw new Error('event log unreadable') },
    deriveEventMessage: event => event,
    append() {},
  }, [0], 1), false)
  assert.equal(offloadOldestImages({
    eventAt: seq => session.eventAt(seq),
    deriveEventMessage() { throw new Error('projection failed') },
    append() {},
  }, [0], 1), false)
  assert.equal(offloadOldestImages({
    eventAt: seq => session.eventAt(seq),
    deriveEventMessage: event => session.deriveEventMessage(event),
    append() { throw new Error('append rejected') },
  }, [0], 1), false)
})

test('projected messages are deeply frozen detached copies and leave their sources untouched', () => {
  const session = new ImageSession()
  const original = session.deriveEventMessage(session.events[0])
  const pristine = structuredClone(original)
  const projected = offloadMessageImages(original, [1])

  const assertDeepFrozen = (value, label) => {
    if (value === null || typeof value !== 'object') return
    assert.equal(Object.isFrozen(value), true, `${label} must be frozen`)
    for (const [key, child] of Object.entries(value)) assertDeepFrozen(child, `${label}.${key}`)
  }
  assertDeepFrozen(projected, 'projected')
  assert.equal(projected.content[1].offloaded, undefined)
  assert.equal(projected.content[2].offloaded, true)
  assert.throws(() => { projected.content[2].offloaded = false }, TypeError)
  assert.equal(projected.content[2].offloaded, true, 'frozen projected blocks reject writes')

  // The copy is detached: nested blocks shared with the source are cloned,
  // not frozen in place through the returned message.
  assert.notEqual(projected.content[0], original.content[0])
  assert.notEqual(projected.content[1], original.content[1])
  assert.notEqual(projected.content[2], original.content[2])
  assert.notEqual(projected.content[1].attachment, original.content[1].attachment)
  assert.notEqual(projected.content[2].attachment, original.content[2].attachment)
  assert.equal(projected.id, original.id)
  assert.equal(projected.role, original.role)

  // A cached immutable projection can be projected again without being
  // unfrozen, mutated, or aliased into the next result.
  const again = offloadMessageImages(projected, [0])
  assertDeepFrozen(again, 'again')
  assert.notEqual(again, projected)
  assert.equal(again.content[1].offloaded, true)
  assert.equal(again.content[2].offloaded, true)
  assert.equal(projected.content[1].offloaded, undefined, 'the earlier cached projection is unchanged')
  assert.equal(Object.isFrozen(projected), true)

  // The source message, its blocks and attachments remain unfrozen and equal.
  assert.deepEqual(original, pristine)
  assert.equal(Object.isFrozen(original), false)
  assert.equal(Object.isFrozen(original.content), false)
  for (const block of original.content) {
    assert.equal(Object.isFrozen(block), false)
    if (block.attachment !== undefined) assert.equal(Object.isFrozen(block.attachment), false)
  }

  // The projection returns the same immutable contract for tool results and
  // never freezes the event payload it was derived from.
  const context = {
    baseSeq: 0,
    events: session.events,
    nodes: [0, 1],
    messages: new Map([[0, original], [1, session.deriveEventMessage(session.events[1])]]),
  }
  const selected = imageOffloadProjection.project({
    type: 'image/offload',
    data: { targets: [{ seq: 1, imageIndexes: [0] }] },
  }, context)
  const projectedTool = selected.get(1)
  assertDeepFrozen(projectedTool, 'projectedTool')
  assert.equal(projectedTool.content[0].offloaded, true)
  assert.equal(session.events[1].data.message.content[0].offloaded, undefined)
  assert.equal(Object.isFrozen(session.events[1].data.message), false)
  assert.equal(Object.isFrozen(session.events[1].data.message.content[0]), false)
  assert.notEqual(projectedTool.content[0].attachment, session.events[1].data.message.content[0].attachment)
})
