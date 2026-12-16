/**
 * Curator-owned emergency reduction for an oversized tool result.
 *
 * This is deliberately separate from optional stale-result clearing: when a
 * provider confirms an overflow and no normal checkpoint range can help, the
 * newest/largest text result is still eligible. The replacement keeps a
 * bounded head/tail preview and the original raw log sequence; the append-only
 * log remains the authoritative copy of the full result.
 */

import { randomUUID } from 'node:crypto'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'

const PREVIEW_HEAD = 900
const PREVIEW_TAIL = 300
const MAX_REPLACEMENTS = 3

function chars(text) {
  return [...String(text)].length
}

function previewText(text) {
  const points = [...String(text)]
  if (points.length <= PREVIEW_HEAD + PREVIEW_TAIL + 100) return text
  return [
    points.slice(0, PREVIEW_HEAD).join(''),
    '',
    `[context-curator: ${points.length - PREVIEW_HEAD - PREVIEW_TAIL} characters omitted from active context. Original remains in the append-only session log.]`,
    points.slice(-PREVIEW_TAIL).join(''),
  ].join('\n')
}

export function planEmergencyReductions(ctx, session) {
  const planned = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type !== 'tool/result') continue
    const original = session.deriveEventMessage(event)
    if (original === null || original === undefined) continue
    const content = Array.isArray(original.content) ? original.content : []
    const text = content.filter(block => block?.type === 'text').map(block => block.text).join('\n')
    const nonText = content.filter(block => block?.type !== 'text')
    if (chars(text) < 1_200 && nonText.length === 0) continue
    let tokensBefore
    try {
      tokensBefore = ctx.tokenMeter.estimateMessage(original)
    } catch {
      continue
    }
    const preview = previewText(text)
    const attachments = nonText.map(block => {
      const attachment = block?.attachment
      if (block?.type === 'image') {
        return `[image ${String(attachment?.name ?? attachment?.attachmentId ?? 'image')} omitted from active context; original block remains at log event ${seq}]`
      }
      if (block?.type === 'file') {
        return `[file ${String(attachment?.name ?? attachment?.attachmentId ?? 'file')} reference retained; original block remains at log event ${seq}]`
      }
      return `[${String(block?.type ?? 'non-text')} content omitted; original remains at log event ${seq}]`
    })
    const replacementText = [
      `[context-curator: oversized tool result at log event ${seq} was reduced to this preview. It is not the complete output.]`,
      preview,
      ...attachments,
    ].filter(part => part.length > 0).join('\n')
    const replacementMessage = freezeMessage({ ...original, content: [{ type: 'text', text: replacementText }] })
    let tokensAfter
    try {
      tokensAfter = ctx.tokenMeter.estimateMessage(replacementMessage)
    } catch {
      continue
    }
    const saving = tokensBefore - tokensAfter
    if (saving <= 0) continue
    planned.push({
      seq,
      event,
      original,
      replacementMessage,
      tokensBefore,
      tokensAfter,
      saving,
      reason: nonText.length > 0 ? 'oversized-result-with-attachments' : 'oversized-result',
    })
  }
  return planned.sort((left, right) => right.saving - left.saving).slice(0, MAX_REPLACEMENTS)
}

function replacementInputs(entry) {
  return [
    ['compaction/prune', {
      shadowedRange: { start: entry.event.seq, end: entry.event.seq },
      shadowedSeqs: [entry.event.seq],
      shadowedTokenCount: entry.tokensBefore,
    }],
    ['tool/result', { ...entry.event.data, message: entry.replacementMessage }, {
      surfaceOp: { op: 'replace', startSeq: entry.event.seq, endSeq: entry.event.seq },
      sourceEventSeqs: [entry.event.seq],
    }],
  ]
}

/**
 * Apply one emergency reduction batch. The caller must hold the per-session
 * serializer/lease and must request the durability flush after this returns.
 * The raw original event is never edited; only its surface projection shrinks.
 */
export function reduceOversizedResults(ctx, session) {
  const planned = planEmergencyReductions(ctx, session)
  if (planned.length === 0) return null
  const inputs = planned.flatMap(replacementInputs)
  try {
    session.append(inputs)
  } catch {
    return null
  }
  return {
    transactionId: randomUUID(),
    replaced: planned.map(entry => ({
      seq: entry.seq,
      reason: entry.reason,
      tokensBefore: entry.tokensBefore,
      tokensAfter: entry.tokensAfter,
    })),
    savedTokens: planned.reduce((sum, entry) => sum + entry.saving, 0),
  }
}
