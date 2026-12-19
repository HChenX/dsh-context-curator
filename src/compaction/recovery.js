/**
 * Curator-owned emergency reduction for an oversized tool result.
 *
 * This is deliberately separate from optional stale-result clearing: when a
 * provider confirms an overflow and no normal checkpoint range can help, a
 * large result is still eligible. The replacement keeps a bounded head/tail
 * preview and the original raw log sequence; the append-only log remains the
 * authoritative copy of the full result. Original savings use the routed
 * token price; the logged prune shadow price stays the fixed heuristic price.
 */

import { randomUUID } from 'node:crypto'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'

const PREVIEW_HEAD = 900
const PREVIEW_TAIL = 300
const MAX_REPLACEMENTS = 3
/** Marker that identifies a preview this module already generated. */
const PREVIEW_HEADER = /^\[context-curator: oversized tool result at log event \d+ was reduced to this preview\. It is not the complete output\.\]/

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

export function planEmergencyReductions(ctx, session, routeNodes) {
  let routed = Array.isArray(routeNodes)
  if (!routed && typeof ctx.tokenMeter?.measure === 'function') {
    try {
      routeNodes = ctx.tokenMeter.measure(session).nodes
      routed = Array.isArray(routeNodes)
    } catch {
      routeNodes = []
    }
  }
  const routeTokens = new Map()
  for (const node of routeNodes ?? []) routeTokens.set(Number(node.seq), node.tokens)
  const planned = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type !== 'tool/result') continue
    const original = session.deriveEventMessage(event)
    if (original === null || original === undefined) continue
    const content = Array.isArray(original.content) ? original.content : []
    const text = content.filter(block => block?.type === 'text').map(block => block.text).join('\n')
    // Never reduce this module's own preview again: the replacement is already
    // bounded, and re-reducing it would trim the preview and stack another
    // generated header on every round.
    if (PREVIEW_HEADER.test(text)) continue
    const nonText = content.filter(block => block?.type !== 'text')
    let tokensBefore = routeTokens.get(Number(seq))
    if (!Number.isFinite(tokensBefore) && !routed) {
      try {
        tokensBefore = ctx.tokenMeter.estimateMessage(original)
      } catch {
        continue
      }
    }
    if (!Number.isFinite(tokensBefore) || tokensBefore <= 0) continue
    let shadowPrice
    try {
      shadowPrice = ctx.tokenMeter.estimateMessage(original)
    } catch {
      continue
    }
    if (!Number.isFinite(shadowPrice)) continue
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
    if (!Number.isFinite(tokensAfter) || saving <= 0) continue
    planned.push({
      seq,
      event,
      original,
      replacementMessage,
      tokensBefore,
      tokensAfter,
      saving,
      shadowPrice,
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
      shadowedTokenCount: entry.shadowPrice,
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
export function reduceOversizedResults(ctx, session, routeNodes) {
  const planned = planEmergencyReductions(ctx, session, routeNodes)
  if (planned.length === 0) return null
  const inputs = planned.flatMap(replacementInputs)
  try {
    session.append(inputs)
  } catch (error) {
    const code = error !== null && typeof error === 'object' ? error.code : undefined
    const message = error instanceof Error ? error.message : String(error)
    // The append is the durable decision record. Treating a rejected append as
    // "nothing eligible to reduce" reported NO_BALANCED_RANGE and discarded the
    // real disk/session error, so callers could not tell an empty plan from a
    // failed write. Keep the diagnostic and surface a distinct coded failure.
    try {
      ctx.logger?.info?.(
        `[context-curator] ${JSON.stringify({
          event: 'emergency-reduction-append-failed',
          at: new Date().toISOString(),
          code,
          message,
          seqs: planned.map(entry => entry.seq),
        })}`,
      )
    } catch {
      // Diagnostics never alter the failure.
    }
    const failure = new Error(
      `context-curator: emergency reduction of ${planned.length} oversized result(s) could not be recorded: `
      + message + (code === undefined ? '' : ` (${String(code)})`),
    )
    failure.code = 'CURATION_EMERGENCY_REDUCTION_FAILED'
    if (code !== undefined) failure.hostCode = code
    failure.cause = error
    throw failure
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
