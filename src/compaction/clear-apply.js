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
import { planClear, stableKey } from './plan-clear.js'
import { clearIsWorthIt } from './policy.js'
import { collectPtcRuns } from './ptc.js'

const CLEAR_RULES = Object.freeze({
  minResultChars: 200,
  maxReplacementsPerPass: 40,
  staleRead: true,
  duplicateCalls: true,
  stalePolls: true,
  ptcDuplicatePrograms: true,
  excludeTools: Object.freeze(['read_image']),
})

/** Read the open turn number from the log, or null when no turn is open. */
function currentTurnOf(session) {
  for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) continue
    if (event.type === 'turn/end') return null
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
  const ptcRuns = collectPtcRuns(session)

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
    const ptcRun = ptcRuns.get(message.toolCallId)
    results.push({
      seq,
      callId: message.toolCallId,
      name: call?.name ?? 'tool',
      args: parseArgs(call?.arguments),
      chars,
      isError: message.isError === true,
      hasNonText,
      turn: event.data?.turn ?? null,
      ptc: ptcRun === undefined
        ? null
        : { readOnly: ptcRun.readOnly === true, code: ptcRun.code },
      resultKey: stableKey(textBlocks.map(block => String(block.text))),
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
 * @param budgets - resolved token floors from the factor model.
 * @param options - tool lists and optional internal rule overrides.
 * @returns applied count, removed characters, and the estimated token saving.
 */
export function applyClear(ctx, session, budgets, options = {}) {
  const plan = planClearInputs(ctx, session, budgets, options)
  if (plan.entries.length === 0) return { applied: 0, charsRemoved: 0, estimatedTokens: 0 }
  try {
    // The whole pass is one validated append. A rejection leaves no prefix of
    // the pass on the visible surface.
    session.append(plan.inputs)
  } catch (error) {
    try {
      ctx.logger?.warn?.(
        `[context-curator] clearing pass was rejected: ${error instanceof Error ? error.message : String(error)}`,
      )
    } catch {
      // Logging is best-effort.
    }
    return { applied: 0, charsRemoved: 0, estimatedTokens: 0 }
  }
  return {
    applied: plan.entries.length,
    charsRemoved: plan.entries.reduce((sum, entry) => sum + entry.charsBefore - entry.replacementLength, 0),
    estimatedTokens: plan.estimatedTokens,
  }
}

/**
 * Plan the exact prune/replacement pairs without writing. The caller can make
 * these part of the same append batch as its checkpoint.
 */
export function planClearInputs(ctx, session, budgets, options = {}) {
  const turn = currentTurnOf(session)
  const rules = {
    ...CLEAR_RULES,
    ...(options.rules ?? {}),
    duplicateTools: options.duplicateTools,
    pollTools: options.pollTools,
  }
  const candidates = planClear({
    results: snapshotResults(session),
    rules,
    currentTurn: turn,
  })
  const excluded = options.excludeSeqs instanceof Set ? options.excludeSeqs : new Set()
  const eligibleCandidates = candidates.filter(candidate => !excluded.has(candidate.seq))
  if (eligibleCandidates.length === 0) return { inputs: [], entries: [], estimatedTokens: 0 }

  const planned = []
  for (const candidate of eligibleCandidates) {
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
      tokensAfter,
      saving: tokensBefore - tokensAfter,
      charsBefore: candidate.charsBefore,
      replacementLength: replacedText.length,
      ptc: candidate.reason === 'duplicate-ptc-program',
    })
  }
  // The standard and PTC floors are independent and apply to what will
  // actually be written after the per-pass cap, not merely to the pre-cap
  // candidate total. If a selected category misses its floor under the cap,
  // drop it and try the remaining eligible categories so an early
  // non-qualifying category can neither authorize a weak pass nor starve a
  // qualifying one.
  const categoryOf = entry => entry.ptc ? 'ptc' : 'normal'
  const floorOf = { normal: budgets.minClearTokens, ptc: budgets.ptcMinClearTokens }
  const eligible = new Set(['normal', 'ptc'].filter(category => clearIsWorthIt(
    planned.filter(entry => categoryOf(entry) === category).reduce((sum, entry) => sum + entry.saving, 0),
    floorOf[category],
  )))
  let selected = []
  while (eligible.size > 0) {
    const trial = planned
      .filter(entry => eligible.has(categoryOf(entry)))
      .sort((left, right) => right.saving - left.saving || left.seq - right.seq)
      .slice(0, rules.maxReplacementsPerPass)
    const saving = { normal: 0, ptc: 0 }
    for (const entry of trial) saving[categoryOf(entry)] += entry.saving
    const dropped = [...eligible].filter(category => saving[category] < floorOf[category])
    if (dropped.length === 0) {
      selected = trial.sort((left, right) => left.seq - right.seq)
      break
    }
    for (const category of dropped) eligible.delete(category)
  }
  if (selected.length === 0) return { inputs: [], entries: [], estimatedTokens: 0 }

  const entries = []
  const inputs = []
  for (const entry of selected) {
    const pair = [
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
    inputs.push(...pair)
    entries.push({
      seq: entry.event.seq,
      charsBefore: entry.charsBefore,
      replacementLength: entry.replacementLength,
      tokensBefore: entry.tokensBefore,
      tokensAfter: entry.tokensAfter,
      inputs: pair,
    })
  }
  return {
    inputs,
    entries,
    estimatedTokens: entries.reduce((sum, entry) => sum + entry.tokensBefore - entry.tokensAfter, 0),
  }
}
