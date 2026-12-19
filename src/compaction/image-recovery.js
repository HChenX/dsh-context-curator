/**
 * Curator-owned image offload protocol.
 *
 * The DSH provider can reject a request with IMAGE_OFFLOAD_REQUIRED. The
 * curator records durable `image/offload` decisions itself and projects tagged
 * image blocks to provider placeholders. Original attachment blocks remain in
 * the append-only log; only the active projection marks them offloaded.
 */

import { freezeMessage } from '@deepseek-ai/dsh-llm'

const isIndex = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value)

export function offloadMessageImages(message, indexes) {
  if (!isRecord(message)) throw new Error('image/offload: the message to project is not a message object')
  let imageIndex = 0
  let selected = 0
  const visit = blocks => {
    let next
    for (const [index, block] of blocks.entries()) {
      let projected = block
      if (block?.type === 'image') {
        if (imageIndex === indexes[selected]) {
          if (block.offloaded === true) throw new Error(`image/offload: image index ${imageIndex} is already offloaded`)
          projected = { ...block, offloaded: true }
          selected += 1
        }
        imageIndex += 1
      }
      if (projected !== block) next ??= blocks.slice(0, index)
      next?.push(projected)
    }
    return next ?? blocks
  }
  const content = visit(Array.isArray(message.content) ? message.content : [])
  if (selected !== indexes.length) {
    // `indexes[selected]` is undefined here by definition: the requested index
    // that ran out of images is exactly the one that could not be matched.
    // Report the actual counts instead of interpolating an undefined index.
    throw new Error(
      `image/offload: ${selected} of ${indexes.length} requested image indexes were applied; `
      + `the message contains ${imageIndex} image occurrence(s)`,
    )
  }
  // A message projection must publish an immutable copy (DSH's message
  // contract). Freeze a detached clone so the returned message and every
  // nested block are deeply frozen without freezing or otherwise mutating the
  // source message that remains in the log, and without sharing mutable
  // nested objects that a cache would expose to later writers.
  return freezeMessage({ ...message, content })
}

export const imageOffloadProjection = {
  type: 'image/offload',
  project(event, context) {
    const data = event?.data
    if (!isRecord(data) || Object.keys(data).length !== 1 || !Array.isArray(data.targets) || data.targets.length === 0) {
      throw new Error('image/offload: data must contain a nonempty targets array')
    }
    const messages = new Map()
    const nodes = new Set(context.nodes)
    for (const target of data.targets) {
      if (!isRecord(target) || Object.keys(target).length !== 2 || !isIndex(target.seq)
        || !Array.isArray(target.imageIndexes) || target.imageIndexes.length === 0) {
        throw new Error('image/offload: each target must contain a seq and nonempty imageIndexes')
      }
      const seq = target.seq
      if (messages.has(seq)) throw new Error(`image/offload: duplicate target seq ${seq}`)
      if (!nodes.has(seq)) throw new Error(`image/offload: target seq ${seq} is not a current surface node`)
      const source = context.events[seq - context.baseSeq]
      if (source?.type !== 'user/message' && source?.type !== 'tool/result') {
        throw new Error(`image/offload: target seq ${seq} must be user/message or tool/result`)
      }
      let previous = -1
      for (const index of target.imageIndexes) {
        if (!isIndex(index) || index <= previous) {
          throw new Error('image/offload: imageIndexes must be strictly increasing non-negative safe integers')
        }
        previous = index
      }
      const message = context.messages.get(seq) ?? (source.type === 'user/message' ? source.data : source.data.message)
      if (!isRecord(message)) {
        throw new Error(`image/offload: target seq ${seq} has no derivable message to project`)
      }
      messages.set(seq, offloadMessageImages(message, target.imageIndexes))
    }
    return messages
  },
}

/**
 * Record omission of the oldest retained input-image occurrences. Image indexes
 * count all image occurrences (including already offloaded ones) per message.
 */
export function offloadOldestImages(session, sourceEventSeqs, requested) {
  const remainingRequested = Number.isSafeInteger(requested) && requested > 0 ? requested : 0
  if (remainingRequested === 0) return false
  // This runs inside the host's `agent/request-error` hook. Deriving messages
  // from the session can throw (for example a corrupted projection or an
  // append rejection), and a throwing hook replaces the original provider
  // failure with a hook error. Fail closed instead: report that nothing was
  // recorded so the caller can retry or surface the untouched original error.
  try {
    return appendOldestImageOffloads(session, sourceEventSeqs, remainingRequested)
  } catch {
    return false
  }
}

function appendOldestImageOffloads(session, sourceEventSeqs, requested) {
  let remaining = requested
  const targets = []
  for (const seq of sourceEventSeqs ?? []) {
    if (remaining === 0) break
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message' && event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    const blocks = Array.isArray(message?.content) ? message.content : []
    const imageIndexes = []
    let imageIndex = 0
    for (const block of blocks) {
      if (remaining === 0) break
      if (block?.type === 'image') {
        if (block.offloaded !== true) {
          imageIndexes.push(imageIndex)
          remaining -= 1
        }
        imageIndex += 1
      }
    }
    if (imageIndexes.length > 0) targets.push({ seq, imageIndexes })
  }
  if (targets.length === 0) return false
  session.append('image/offload', { targets })
  return true
}
