/**
 * Durable, provider-owned compaction transactions.
 *
 * This module knows the public DSH session protocol and nothing about the
 * shipped compaction backend. A transaction takes ownership of one session
 * range, runs the curator summarizer, and commits the replacement as one
 * validated append batch. No operation in this file can call another
 * compaction engine.
 */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  ManualCompactionError,
  compactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { collectPtcFacts, renderPtcEvidence } from './ptc.js'

const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. '
  + 'Treat the captured context as established background and build on it without restating it. '
  + 'Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

class SurfaceChangedError extends Error {}

/** Run one task at a time per session, including across automatic and manual entry points. */
export class SessionSerializer {
  constructor(acquire) {
    this.queues = new WeakMap()
    this.acquire = typeof acquire === 'function' ? acquire : null
  }

  run(session, task) {
    const previous = this.queues.get(session) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(async () => {
      const lease = this.acquire === null ? null : await this.acquire(session)
      let failed = false
      try {
        return await task()
      } catch (error) {
        failed = true
        throw error
      } finally {
        try {
          await lease?.release?.()
        } catch (error) {
          // A cleanup failure on an otherwise successful task must not be
          // hidden. When the task itself failed, preserve its original cause.
          if (!failed) throw error
        }
      }
    })
    this.queues.set(session, next)
    return next
  }
}

/** Frame generated text with the checkpoint marker understood by DSH replay. */
export function frameCheckpoint(summary) {
  return [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n<compacted-summary>` },
    ...summary,
    { type: 'text', text: '</compacted-summary>' },
  ]
}

function systemHead(session) {
  const first = session.surface.nodes[0]
  if (first === undefined) return undefined
  const event = session.eventAt(first)
  return event?.type === 'system/message' ? event : undefined
}

function eventAt(session, seq) {
  return session.eventAt(SessionSeq(seq))
}

/**
 * Inspect the log rather than an in-memory flag. A start before the newest
 * lifecycle seed belongs to a previous process and is stale.
 */
export function inspectEntryState(session) {
  let openTurn = null
  let turnKnown = false
  let unmatchedStart
  let lockKnown = false
  let latestSeed
  for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
    const event = eventAt(session, seq)
    if (event === undefined) continue
    if (latestSeed === undefined && event.type === 'session/end-seed') latestSeed = event.seq
    if (!lockKnown) {
      if (event.type === 'compaction/start') {
        unmatchedStart = event
        lockKnown = true
      } else if (event.type === 'compaction/end') {
        lockKnown = true
      }
    }
    if (!turnKnown) {
      if (event.type === 'turn/start') {
        openTurn = event.data.turn
        turnKnown = true
      } else if (event.type === 'turn/end') {
        turnKnown = true
      }
    }
    if (lockKnown && turnKnown && latestSeed !== undefined) break
  }
  return { openTurn, unmatchedStart, latestSeed }
}

export function lockIsLive(session) {
  const state = inspectEntryState(session)
  return state.unmatchedStart !== undefined
    && (state.latestSeed === undefined || state.latestSeed < state.unmatchedStart.seq)
}

/**
 * Close a transaction whose opening marker survived without its closing event.
 * The caller must already own the session writer. A batch that made the
 * replacement durable is completed; one that stopped before replacing the
 * surface is explicitly failed and leaves that surface untouched.
 */
export function recoverCompactionState(session) {
  const entry = inspectEntryState(session)
  if (entry.unmatchedStart === undefined) return null
  if (entry.latestSeed !== undefined && entry.latestSeed > entry.unmatchedStart.seq) return null
  const start = entry.unmatchedStart
  const compactionId = start.data?.compactionId
  let replaced = false
  for (let seq = Number(start.seq) + 1; seq < Number(session.seq); seq += 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type !== 'user/message') continue
    if (event.data?.source?.kind === 'compact-checkpoint'
      && event.data?.source?.compactionId === compactionId
      && event.sourceEventSeqs?.includes(start.seq)) {
      replaced = true
      break
    }
  }
  const lifecycle = {
    compactionId,
    ...(start.data?.sourceCommandId === undefined ? {} : { sourceCommandId: start.data.sourceCommandId }),
    turn: start.data?.turn ?? null,
  }
  session.append('compaction/end', replaced
    ? lifecycle
    : { ...lifecycle, error: 'curator recovered an interrupted checkpoint before surface replacement' })
  return { compactionId, committed: replaced }
}

/**
 * Return the already-landed manual checkpoint for one command id. DSH command
 * retries and transport retries can reuse the id; summarizing the same range
 * again after a successful commit would replace the checkpoint needlessly.
 */
export function committedForCommand(session, sourceCommandId) {
  if (typeof sourceCommandId !== 'string' || sourceCommandId.length === 0) return null
  for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
    const end = eventAt(session, seq)
    if (end?.type !== 'compaction/end' || end.data?.error !== undefined
      || end.data?.sourceCommandId !== sourceCommandId) continue
    const compactionId = end.data?.compactionId
    let startSeq
    let summary
    let summarySeq
    for (let earlier = seq - 1; earlier >= 0; earlier -= 1) {
      const event = eventAt(session, earlier)
      if (event?.data?.compactionId !== compactionId) continue
      if (event.type === 'compaction/summary') {
        summary = event.data
        summarySeq = event.seq
      } else if (event.type === 'compaction/start') {
        startSeq = event.seq
        break
      }
    }
    if (startSeq === undefined || summary === undefined || summarySeq === undefined) continue
    return {
      compactionId,
      sourceCommandId,
      startSeq,
      summarySeq,
      endSeq: end.seq,
      summary: summary.summary,
      shadowedRange: summary.shadowedRange,
      shadowedSeqs: summary.shadowedSeqs,
      shadowedTokenCount: summary.shadowedTokenCount,
    }
  }
  return null
}

function validateRegion(session, start, end) {
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(start)
  const endIdx = nodes.indexOf(end)
  if (startIdx === -1) throw new Error(`compactRegion: start seq ${start} not found in surface`)
  if (endIdx === -1) throw new Error(`compactRegion: end seq ${end} not found in surface`)
  if (startIdx > endIdx) throw new Error('compactRegion: start is after end on the surface')
  if (startIdx === 0 && systemHead(session) !== undefined) {
    throw new Error('compactRegion: the selected range includes the protected initial system message')
  }
  if (!toolPairingBalancedBefore(session, nodes[startIdx])) {
    throw new Error('compactRegion: start would split a tool-call/result pair')
  }
  if (!toolPairingBalancedAfter(session, nodes[endIdx])) {
    throw new Error('compactRegion: end would split a step or the step is still open')
  }
  return { startIdx, endIdx, shadowedSeqs: nodes.slice(startIdx, endIdx + 1) }
}

function buildInput(session, shadowedSeqs) {
  const header = session.requestHeader()
  const head = systemHead(session)
  const system = head === undefined ? null : session.deriveEventMessage(head)
  const region = shadowedSeqs
    .map(seq => session.deriveEventMessage(eventAt(session, seq)))
    .filter(message => message !== null && message !== undefined)
  let ptcEvidence = ''
  try {
    const firstSeq = Math.min(...shadowedSeqs)
    const lastSeq = Math.max(...shadowedSeqs)
    ptcEvidence = renderPtcEvidence(collectPtcFacts(session, { startSeq: firstSeq, endSeq: lastSeq }))
  } catch {
    // PTC evidence is additive. A malformed log must not make the core
    // checkpoint impossible; the selected messages remain authoritative.
  }
  return {
    ...(header?.tools === undefined ? {} : { tools: header.tools }),
    messages: system === null ? region : [system, ...region],
    playbackSeqs: [...(head === undefined ? [] : [head]), ...shadowedSeqs],
    ...(ptcEvidence.length === 0 ? {} : { ptcEvidence }),
  }
}

function messageCount(result) {
  return Array.isArray(result?.summary) ? result.summary.length : 0
}

function errorText(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

function onlyImageRepricing(session, prepared, measured) {
  if (measured.length !== prepared.selectedNodes.length) return false
  if (measured.some((node, index) => node.seq !== prepared.selectedNodes[index].seq)) return false
  let sawOffload = false
  for (let seq = prepared.eventSeq; seq < Number(session.seq); seq += 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'image/offload') {
      sawOffload = true
      continue
    }
    return false
  }
  return sawOffload
}

function assertStable(session, prepared, meter, header) {
  const current = validateRegion(session, prepared.start, prepared.end)
  if (!isDeepStrictEqual(current.shadowedSeqs, prepared.shadowedSeqs)) {
    throw new SurfaceChangedError('the selected span changed during summarization')
  }
  const measurement = meter.measure(session, header)
  const measured = measurement.nodes.slice(current.startIdx, current.endIdx + 1)
  if (isDeepStrictEqual(measured, prepared.selectedNodes)) return
  // An image offload changes only the projection's price for an unchanged
  // surface node. The summarizer already re-derived and retried its input, so
  // accept exactly that repricing and update the shrink-guard baseline. Any
  // other surface or token change remains a conflict and must be replanned.
  if (!onlyImageRepricing(session, prepared, measured)) {
    throw new SurfaceChangedError('the selected span was repriced or rewritten during summarization')
  }
  prepared.selectedNodes = measured
  prepared.shadowedRouteTokenCount = measured.reduce((sum, node) => sum + node.tokens, 0)
  prepared.shadowedTokenCount = measured.reduce((sum, node) => sum + node.heuristicTokens, 0)
}

/**
 * Run one complete checkpoint.
 *
 * The opening marker is durable before the summarizer yields. The summary,
 * replacement and closing marker are one append batch, so readers never see a
 * checkpoint without its replacement or a half-replaced span. A failed
 * attempt closes its marker with the original diagnostic; the surface is not
 * changed.
 */
export async function compactRangeDurable(options) {
  const {
    ctx, session, agent, start, end, summarize, signal, extras, header,
    owner = 'current-turn', sourceCommandId, flush,
  } = options
  if (owner === null) signal?.throwIfAborted()

  const entry = inspectEntryState(session)
  if (entry.unmatchedStart !== undefined
    && (entry.latestSeed === undefined || entry.latestSeed < entry.unmatchedStart.seq)) {
    throw new ManualCompactionError(
      'busy',
      'compaction already in progress; the session compaction lock is already active',
    )
  }
  const selection = validateRegion(session, start, end)
  // Cancellation before the durable opening marker must leave no trace. Once
  // the marker exists the catch path below owns closing it.
  signal?.throwIfAborted()
  if (owner === null) {
    if (entry.openTurn !== null) {
      throw new ManualCompactionError('busy', 'manual compaction: the session already has an open turn')
    }
  } else if (entry.openTurn === null) {
    throw new Error('automatic compaction events must be enclosed in an open turn')
  }

  const compactionId = randomUUID()
  const lifecycle = {
    compactionId,
    ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
    turn: owner === null ? null : entry.openTurn,
  }
  const startEvent = session.append('compaction/start', lifecycle)

  let stage = 'summary'
  let closed = false
  try {
    const measurement = ctx.tokenMeter.measure(session, header)
    const selectedNodes = measurement.nodes.slice(selection.startIdx, selection.endIdx + 1)
    if (selectedNodes.length !== selection.shadowedSeqs.length
      || selectedNodes.some((node, index) => node.seq !== selection.shadowedSeqs[index])) {
      throw new SurfaceChangedError('the selected surface changed before summarization began')
    }
    const prepared = {
      ...selection,
      start,
      end,
      selectedNodes,
      eventSeq: Number(session.seq),
      shadowedRouteTokenCount: selectedNodes.reduce((sum, node) => sum + node.tokens, 0),
      shadowedTokenCount: selectedNodes.reduce((sum, node) => sum + node.heuristicTokens, 0),
    }
    signal?.throwIfAborted()
    const summaryResult = await summarize(buildInput(session, selection.shadowedSeqs), agent, signal)
    signal?.throwIfAborted()
    if (!Array.isArray(summaryResult?.summary) || !summaryResult.summary.some(
      block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0,
    )) {
      throw new Error('summarization produced no checkpoint text')
    }
    if (messageCount(summaryResult) === 0) throw new Error('summarization produced no summary blocks')
    if (owner === null) signal?.throwIfAborted()
    assertStable(session, prepared, ctx.tokenMeter, header)

    const checkpointMessage = createUserMessage({
      content: frameCheckpoint(summaryResult.summary),
      source: compactCheckpointSource(compactionId, sourceCommandId),
    })
    const framedTokens = ctx.tokenMeter.estimateMessage(checkpointMessage)
    if (framedTokens >= prepared.shadowedRouteTokenCount) {
      throw new Error(
        `summary is not smaller than the shadowed content (${framedTokens} >= ${prepared.shadowedRouteTokenCount})`,
      )
    }

    stage = 'commit'
    const callRecord = summaryResult.llmStreamCall === true
      ? { rawOutput: summaryResult.rawOutput, llmStreamCall: true }
      : summaryResult.rawOutput === undefined ? {} : { rawOutput: summaryResult.rawOutput }
    const summaryInput = {
      compactionId,
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
      summary: summaryResult.summary,
      ...callRecord,
      shadowedRange: { start, end },
      shadowedSeqs: [...selection.shadowedSeqs],
      shadowedTokenCount: prepared.shadowedTokenCount,
      provider: summaryResult.provider,
      model: summaryResult.model,
      ...(summaryResult.maxTokens === undefined ? {} : { maxTokens: summaryResult.maxTokens }),
      ...(summaryResult.usage === undefined ? {} : { usage: summaryResult.usage }),
    }
    // The batch assigns the summary event the next sequence after the opening
    // marker. No asynchronous step occurs between them, and the projection
    // cites its summary as required by the compaction record protocol.
    const summarySeq = Number(startEvent.seq) + 1
    const replacement = ['user/message', checkpointMessage, {
      surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
      sourceEventSeqs: [startEvent.seq, summarySeq, ...selection.shadowedSeqs],
    }]
    // Clearing is planned synchronously here, after the asynchronous summary
    // has returned. The summary replacement lands first and every prune target
    // is outside its shadowed span, so all of these events validate as one
    // batch and become visible together.
    const extraInputs = typeof extras === 'function' ? extras(session) : []
    const events = session.append([
      ['compaction/summary', summaryInput],
      replacement,
      ...extraInputs,
      ['compaction/end', lifecycle],
    ])
    closed = true
    const summaryEvent = events[0]
    const endEvent = events.at(-1)
    const result = {
      compactionId,
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
      startSeq: startEvent.seq,
      summarySeq: summaryEvent.seq,
      endSeq: endEvent.seq,
      summary: summaryResult.summary,
      shadowedRange: { start, end },
      shadowedSeqs: [...selection.shadowedSeqs],
      shadowedTokenCount: prepared.shadowedTokenCount,
    }
    if (flush !== undefined) {
      try {
        await flush()
      } catch (error) {
        try {
          if (error !== null && typeof error === 'object' && error.code === undefined) {
            error.code = 'CURATION_PERSISTENCE_UNCERTAIN'
          }
        } catch {
          // An immutable host error still keeps its original cause and message.
        }
        if (owner === null) {
          throw new ManualCompactionError('persistence', 'manual compaction durability checkpoint failed', { cause: error })
        }
        throw error
      }
    }
    return result
  } catch (error) {
    if (!closed) {
      try {
        session.append('compaction/end', { ...lifecycle, error: errorText(error) })
        closed = true
      } catch {
        // An unmatched start is the deliberate durable busy signal.
      }
    }
    if (owner === null) {
      if (error instanceof ManualCompactionError) throw error
      if (stage === 'commit') {
        throw new ManualCompactionError('commit', 'manual compaction did not commit cleanly', { cause: error })
      }
      if (error instanceof SurfaceChangedError) {
        throw new ManualCompactionError('changed', 'the compacted history changed during manual compaction', { cause: error })
      }
      throw new ManualCompactionError('summary', 'manual compaction could not produce a smaller summary', { cause: error })
    }
    throw error
  }
}
