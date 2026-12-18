import { deriveEventMessage as derive } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { imageOffloadProjection } from '../src/compaction/image-recovery.js'

/**
 * Faithful in-memory session used by recovery regressions. Surface membership
 * is folded by the installed DSH implementation, including every surface event
 * type, positional replacements and source-event validation.
 */
export class RealisticFakeSession {
  constructor(id = 'realistic-session') {
    this.id = id
    this.events = []
    this.surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 }
    this.header = { config: { provider: 'p', model: 'm' }, tools: [] }
  }

  get seq() { return this.events.length }

  eventAt(seq) { return this.events[Number(seq)] }

  requestHeader() { return this.header }

  deriveEventMessage(event) { return derive(event) }

  toolHistory() { return [] }

  append(typeOrBatch, data, options) {
    const inputs = Array.isArray(typeOrBatch) ? typeOrBatch : [[typeOrBatch, data, options]]
    const committed = inputs.map(([type, payload, opts], index) => {
      const event = {
        seq: this.events.length + index,
        time: Date.now(),
        type,
        data: structuredClone(payload),
      }
      if (opts?.surfaceOp !== undefined) event.surfaceOp = structuredClone(opts.surfaceOp)
      if (opts?.sourceEventSeqs !== undefined) event.sourceEventSeqs = [...opts.sourceEventSeqs]
      return event
    })
    const next = [...this.events, ...committed]
    const folded = foldSurface(next, [imageOffloadProjection])
    this.events = next
    this.surface = {
      nodes: [...folded.nodes],
      replaceGeneration: folded.replacements.length,
      contentGeneration: folded.replacements.length,
    }
    return Array.isArray(typeOrBatch) ? committed : committed[0]
  }
}

export function assistantEvent(step, content, extra = {}) {
  return {
    turn: 1,
    step,
    message: {
      id: `assistant-${step}`,
      role: 'assistant',
      content,
      ...extra,
    },
    stream: [],
  }
}

export function developerEvent(step, text) {
  return {
    turn: 1,
    step,
    message: {
      role: 'developer',
      content: [{ type: 'text', text }],
    },
  }
}

export function toolResultEvent(step, callId, text) {
  return {
    turn: 1,
    step,
    message: {
      role: 'tool',
      toolCallId: callId,
      content: [{ type: 'text', text }],
    },
  }
}
