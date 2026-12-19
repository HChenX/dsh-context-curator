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
  // The call-time workspace is historical state: derive it from the events
  // preceding each tool/call instead of reading today's working directory.
  // `/workspace-root/change` is the DSH v4 event; older logs stored
  // `/working-directory/change`, which is still honoured as a boundary so a
  // moved directory never makes an old result look superseded. `host` names a
  // non-local execution host; its own cwd is where relative paths resolve.
  let localCwd = typeof session.header?.cwd === 'string' && session.header.cwd.length > 0
    ? session.header.cwd
    : null
  let host = null
  for (let seq = 0; seq < Number(session.seq); seq += 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'workspace-root/change') {
      const data = event.data
      if (typeof data?.cwd === 'string' && data.cwd.length > 0) localCwd = data.cwd
      const selected = data?.host
      host = selected !== null && typeof selected === 'object'
        && typeof selected.id === 'string' && selected.id.length > 0
        && typeof selected.cwd === 'string' && selected.cwd.length > 0
        ? { id: selected.id, cwd: selected.cwd }
        : null
    } else if (event?.type === 'working-directory/change') {
      if (typeof event.data?.cwd === 'string' && event.data.cwd.length > 0) localCwd = event.data.cwd
      host = null
    } else if (event?.type === 'tool/call') {
      calls.set(event.data.callId, {
        name: event.data.name,
        arguments: event.data.arguments,
        cwd: host === null ? localCwd : host.cwd,
        host: host === null ? null : host.id,
      })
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
      cwd: call?.cwd ?? null,
      host: call?.host ?? null,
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
 * Choose the clearing batch after the shared per-pass cap while honouring each
 * category's own saving floor. A mixed batch can miss both floors even though
 * normal or PTC alone would reach its own floor under the same cap, so every
 * legitimate category subset (both, normal, PTC) is priced on its capped top-N
 * and the qualifying subset with the largest total saving wins.
 * @param planned - priced candidates with `seq`, `saving`, and `ptc`.
 * @param budgets - `{ minClearTokens, ptcMinClearTokens }`.
 * @param maxEntries - shared per-pass cap.
 * @returns the winning entries in surface order (empty when no subset qualifies).
 */
export function selectClearEntries(planned, budgets, maxEntries) {
  const categoryOf = entry => entry.ptc ? 'ptc' : 'normal'
  const floorOf = { normal: budgets.minClearTokens, ptc: budgets.ptcMinClearTokens }
  const subsets = [['normal', 'ptc'], ['normal'], ['ptc']]
  let selected = []
  let bestTotal = -Infinity
  for (const subset of subsets) {
    const allowed = new Set(subset)
    const trial = planned
      .filter(entry => allowed.has(categoryOf(entry)))
      .sort((left, right) => right.saving - left.saving || left.seq - right.seq)
      .slice(0, maxEntries)
    if (trial.length === 0) continue
    const saving = { normal: 0, ptc: 0 }
    for (const entry of trial) saving[categoryOf(entry)] += entry.saving
    if (!subset.every(category => clearIsWorthIt(saving[category], floorOf[category]))) continue
    const total = saving.normal + saving.ptc
    // Subsets run from the widest to the narrowest: a tie keeps the wider
    // combination, so a mixed batch that already qualified is never narrowed.
    if (total > bestTotal) {
      bestTotal = total
      selected = trial
    }
  }
  return selected.sort((left, right) => left.seq - right.seq)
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
      seq: candidate.seq,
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
  // candidate total. Price every category subset on its capped top-N instead
  // of eliminating all failing categories together: normal and PTC may each
  // be able to pass alone even when the mixed cap misses both floors.
  const selected = selectClearEntries(planned, budgets, rules.maxReplacementsPerPass)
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
