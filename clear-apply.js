/**
 * Durable application of the clearing plan.
 *
 * Each replacement mirrors the shipped tool-result pruner: a `compaction/prune`
 * shadow-price event immediately followed by one `tool/result` replacement that
 * cites the shadowed node through `sourceEventSeqs`. The original event stays
 * in the append-only log for exact replay.
 */

import { SessionSeq } from '@deepseek-ai/dsh-session'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import { parseArgs } from './evidence.js'
import { planClear } from './plan-clear.js'
import { clearIsWorthIt } from './policy.js'

/** Read the open turn number from the log, or null when no turn is open. */
export function currentTurnOf(session) {
  for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) continue
    if (event.type === 'turn/start') return event.data.turn
  }
  return null
}

/**
 * Whether a compaction transaction already holds the durable lock.
 * An unmatched start older than the newest lifecycle seed is stale and ignored.
 * @param session - the session to inspect.
 * @returns whether writes must stop.
 */
export function locked(session) {
  for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) continue
    if (event.type === 'session/end-seed') return false
    if (event.type === 'compaction/end') return false
    if (event.type === 'compaction/start') return true
  }
  return false
}

/** Snapshot every current tool result with the call facts the planner needs. */
function snapshotResults(session) {
  const calls = new Map()
  for (let seq = 0; seq < Number(session.seq); seq += 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'tool/call') {
      calls.set(event.data.callId, { name: event.data.name, arguments: event.data.arguments })
    }
  }

  const results = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    if (message === null || message === undefined) continue
    const content = Array.isArray(message.content) ? message.content : []
    const textBlocks = content.filter(block => block?.type === 'text')
    const hasNonText = content.some(block => block?.type !== 'text')
    let chars = 0
    for (const block of textBlocks) chars += [...String(block.text)].length
    const call = calls.get(message.toolCallId)
    results.push({
      seq,
      callId: message.toolCallId,
      name: call?.name ?? 'tool',
      args: parseArgs(call?.arguments),
      chars,
      isError: message.isError === true,
      hasNonText,
      turn: event.data?.turn ?? null,
    })
  }
  return results
}

/**
 * Clear stale tool results when the savings justify the rewrite.
 *
 * The plan is priced through the token meter before anything is appended: a
 * pass whose estimated saving is below `clear.minClearTokens` writes nothing,
 * because every replacement invalidates the provider's prefix cache. A shorter
 * result that the heuristic still prices at least as high as its source is
 * dropped from the pass as well.
 *
 * @param ctx - engine context (`tokenMeter` is required).
 * @param session - session whose surface may be rewritten.
 * @param config - resolved curator configuration.
 * @param options - `duplicateTools` and `pollTools` from the config module.
 * @returns applied count, removed characters, and the estimated token saving.
 */
export function applyClear(ctx, session, config, options) {
  const turn = currentTurnOf(session)
  const rules = {
    ...config.clear,
    duplicateTools: options.duplicateTools,
    pollTools: options.pollTools,
  }
  const candidates = planClear({
    results: snapshotResults(session),
    rules,
    currentTurn: turn,
  })
  if (candidates.length === 0) return { applied: 0, charsRemoved: 0, estimatedTokens: 0 }

  const planned = []
  let estimatedTokens = 0
  for (const candidate of candidates) {
    const event = session.eventAt(SessionSeq(candidate.seq))
    if (event?.type !== 'tool/result') continue
    const original = session.deriveEventMessage(event)
    if (original === null || original === undefined) continue
    const replacedText = [...candidate.replacement]
    const replacementMessage = freezeMessage({
      ...original,
      content: [{ type: 'text', text: candidate.replacement }],
    })
    const tokensBefore = ctx.tokenMeter.estimateMessage(original)
    const tokensAfter = ctx.tokenMeter.estimateMessage(replacementMessage)
    if (tokensAfter >= tokensBefore) continue
    planned.push({
      event,
      replacementMessage,
      tokensBefore,
      charsBefore: candidate.charsBefore,
      replacementLength: replacedText.length,
    })
    estimatedTokens += tokensBefore - tokensAfter
  }
  if (!clearIsWorthIt(estimatedTokens, config.clear.minClearTokens)) {
    return { applied: 0, charsRemoved: 0, estimatedTokens: 0 }
  }

  let applied = 0
  let appliedChars = 0
  for (const entry of planned) {
    let pruned = false
    try {
      session.append('compaction/prune', {
        shadowedRange: { start: entry.event.seq, end: entry.event.seq },
        shadowedSeqs: [entry.event.seq],
        shadowedTokenCount: entry.tokensBefore,
      })
      pruned = true
      session.append('tool/result', { ...entry.event.data, message: entry.replacementMessage }, {
        surfaceOp: { op: 'replace', startSeq: entry.event.seq, endSeq: entry.event.seq },
        sourceEventSeqs: [entry.event.seq],
      })
    } catch (error) {
      // A rejected replacement keeps earlier durable edits; stop the pass. If
      // the shadow-price event already landed without its replacement, say so:
      // the append-only log cannot retract it.
      try {
        ctx.logger?.warn?.(
          `[context-curator] clearing stopped at seq ${entry.event.seq}`
          + `${pruned ? ' after its shadow-price event landed' : ''}: `
          + `${error instanceof Error ? error.message : String(error)}`,
        )
      } catch {
        // Logging is best-effort.
      }
      break
    }
    applied += 1
    appliedChars += entry.charsBefore - entry.replacementLength
  }
  return { applied, charsRemoved: appliedChars, estimatedTokens }
}
