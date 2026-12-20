/**
 * Durable, provider-owned compaction transactions.
 *
 * This module knows the public DSH session protocol and nothing about the
 * shipped compaction backend. A transaction takes ownership of one session
 * range, runs the curator summarizer, and commits the replacement as one
 * validated append batch. No operation in this file can call another
 * compaction engine.
 */

import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  ManualCompactionError,
  compactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { isSurfaceEligibleType, SessionSeq } from '@deepseek-ai/dsh-session'
import { collectPtcFacts, renderPtcEvidence } from './ptc.js'
import { clearStagingNotes } from './staging.js'
import { memoryDeletedError, readJournalTombstone } from '../memory/store.js'
import {
  beginTransaction,
  pruneTerminalTransactions,
  readTransaction,
  updateTransaction,
} from './transaction-store.js'

const DEFAULT_FLUSH_TIMEOUT_MS = 15_000
const DEFAULT_TRANSACTION_STORE = Object.freeze({
  begin: beginTransaction,
  update: updateTransaction,
})
// A lease release is cleanup, never the task's result. Mirror the lease
// module's contract: a bounded number of attempts, with the retry carrying a
// shorter gate wait so a contended gate cannot keep a finished compaction open.
const LEASE_RELEASE_ATTEMPTS = 2
const LEASE_RELEASE_RETRY_GATE_WAIT_MS = 1_000
const LEASE_RELEASE_RETRY_DELAY_MS = 25

const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. '
  + 'Treat the captured context as established background and build on it without restating it. '
  + 'Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

class SurfaceChangedError extends Error {}

function transactionStoreOf(options) {
  return options.transactionStore ?? DEFAULT_TRANSACTION_STORE
}

function collectPruneWarnings(config, sessionId) {
  try {
    const removed = pruneTerminalTransactions(config, sessionId)
    return Array.isArray(removed?.warnings) ? removed.warnings : []
  } catch (error) {
    return [{
      code: error?.code ?? 'CURATION_TERMINAL_PRUNE_FAILED',
      message: `context-curator: transaction retention needs operator review: ${error instanceof Error ? error.message : String(error)}`,
    }]
  }
}

function persistenceUncertain(message, cause = undefined) {
  const error = cause instanceof Error && cause.code === undefined
    ? cause
    : new Error(message, cause === undefined ? undefined : { cause })
  if (error.code === undefined) error.code = 'CURATION_PERSISTENCE_UNCERTAIN'
  return error
}

function recoveryRequired(message, cause = undefined) {
  const error = new Error(`context-curator: ${message}`, cause === undefined ? undefined : { cause })
  error.code = 'CURATION_RECOVERY_REQUIRED'
  return error
}

/**
 * Await a host flush with a bounded wait. A false return, rejection or
 * timeout is never evidence of durability; callers keep their recoverable
 * state and only publish a terminal sidecar after this resolves.
 */
export async function confirmFlush(flush, timeoutMs = DEFAULT_FLUSH_TIMEOUT_MS) {
  if (typeof flush !== 'function') {
    throw persistenceUncertain('context-curator: the host provided no flush confirmation')
  }
  let timer
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(persistenceUncertain('context-curator: the host flush timed out'))
      }, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_FLUSH_TIMEOUT_MS)
      timer.unref?.()
    })
    const confirmed = await Promise.race([
      Promise.resolve().then(() => flush()),
      timeout,
    ])
    if (confirmed === false) {
      throw persistenceUncertain('context-curator: the host did not confirm that the session was persisted')
    }
    return confirmed
  } catch (error) {
    if (error instanceof Error && error.code !== undefined) throw error
    throw persistenceUncertain(
      `context-curator: the host flush failed: ${error instanceof Error ? error.message : String(error)}`,
      error,
    )
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Wrap a secondary flush failure so it never erases the failure that caused
 * the rollback. The flush failure stays the top-level error (it owns the
 * durability meaning and its code), the original failure is attached through
 * the cause chain and both texts remain in the message.
 *
 * The flush error is host-owned evidence: it is never rewritten in place.
 * A new wrapper carries the durability code, the original failure as its
 * cause, and the untouched flush error (including its own cause chain) as
 * `flushFailure`.
 */
function secondaryFlushFailure(original, flushError) {
  const originalText = errorText(original)
  const flushText = errorText(flushError)
  const failure = new Error(
    `context-curator: the session durability barrier failed after: ${originalText}; `
    + `the flush itself failed with: ${flushText}`,
    { cause: original },
  )
  // A curator-coded flush failure keeps its own durability code. A raw host
  // code (EIO, ENOSPC, ...) is recorded as host evidence while the wrapper
  // states what it means for the curator, exactly like hostPersistenceFailure.
  const flushCode = typeof flushError?.code === 'string' && flushError.code.length > 0
    ? flushError.code
    : undefined
  failure.code = flushCode !== undefined && flushCode.startsWith('CURATION_')
    ? flushCode
    : 'CURATION_PERSISTENCE_UNCERTAIN'
  failure.originalFailure = original
  failure.flushFailure = flushError
  const hostCode = typeof flushError?.hostCode === 'string' && flushError.hostCode.length > 0
    ? flushError.hostCode
    : flushCode !== undefined && flushCode !== failure.code ? flushCode : undefined
  if (hostCode !== undefined) failure.hostCode = hostCode
  return failure
}

function sleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

/**
 * Release the lease one task took, without ever letting cleanup replace or
 * mask the task outcome. A final failure is reported to the serializer owner
 * and returned so the caller can attach it as a diagnostic.
 */
async function releaseTaskLease(lease, session, options) {
  if (lease === null || lease === undefined) return null
  if (typeof lease.release !== 'function') {
    // A handle that cannot release the lock is a broken contract, not a
    // successful cleanup. Report it and still return the task outcome: the
    // missing method is host evidence, not the compaction's result.
    const unsupported = new Error(
      'context-curator: the session lease handle cannot release the lock because it has no release() method',
    )
    unsupported.code = 'CURATION_LEASE_RELEASE_UNSUPPORTED'
    unsupported.reason = 'lease-release-unsupported'
    try {
      options?.onReleaseError?.(session, unsupported, lease)
    } catch {
      // Reporting a cleanup contract gap must never change the task outcome.
    }
    return null
  }
  let failure = null
  for (let attempt = 0; attempt < LEASE_RELEASE_ATTEMPTS; attempt += 1) {
    try {
      await lease.release(attempt === 0 ? {} : { gateWaitMs: LEASE_RELEASE_RETRY_GATE_WAIT_MS })
      return null
    } catch (error) {
      failure = error
      // A handle that reports itself released is done, whatever the rejection.
      if (lease.released === true) return null
      if (attempt === LEASE_RELEASE_ATTEMPTS - 1) break
      await sleep(LEASE_RELEASE_RETRY_DELAY_MS)
    }
  }
  try {
    options?.onReleaseError?.(session, failure, lease)
  } catch {
    // Reporting a cleanup failure must never change the task's outcome.
  }
  return failure
}

function attachLeaseReleaseFailure(target, failure) {
  if (failure === null || failure === undefined) return target
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return target
  try {
    target.leaseReleaseError = failure
  } catch {
    // A frozen value/error keeps its identity; the failure was reported.
  }
  return target
}

/** Run one task at a time per session, including across automatic and manual entry points. */
export class SessionSerializer {
  constructor(acquire, options = {}) {
    this.queues = new WeakMap()
    this.acquire = typeof acquire === 'function' ? acquire : null
    this.options = options ?? {}
  }

  run(session, task) {
    const previous = this.queues.get(session) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(async () => {
      const lease = this.acquire === null ? null : await this.acquire(session)
      let failed = false
      let value
      let taskError
      try {
        value = await task()
      } catch (error) {
        failed = true
        taskError = error
      }
      // The lease contract is explicit: releasing is cleanup and its failure
      // never replaces the value or error the task produced. It is retried a
      // bounded number of times and finally attached as diagnostics.
      const releaseFailure = await releaseTaskLease(lease, session, this.options)
      if (!failed) return attachLeaseReleaseFailure(value, releaseFailure)
      throw attachLeaseReleaseFailure(taskError, releaseFailure)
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
  const lifecycle = {
    compactionId,
    ...(start.data?.sourceCommandId === undefined ? {} : { sourceCommandId: start.data.sourceCommandId }),
    turn: start.data?.turn ?? null,
  }
  // A replacement only proves a commit when the complete start/summary/
  // replacement lifecycle validates: ordered and adjacent markers, matching
  // lifecycle, summary content/range/recomputed provenance and the exact
  // replacement payload. A malformed or reordered log is closed as failed
  // rather than reported as a successful checkpoint.
  let replaced = false
  if (typeof compactionId === 'string' && compactionId.length > 0) {
    const log = inspectLogTransaction(session, compactionId)
    if (!log.duplicate && log.start !== undefined
      && Number(log.start.seq) === Number(start.seq)
      && log.summary !== undefined && log.replacement !== undefined) {
      try {
        const turn = log.start.data?.turn
        const txnLike = {
          txnId: compactionId,
          kind: turn === null ? 'manual' : 'automatic',
          ...(log.start.data?.sourceCommandId === undefined
            ? {}
            : { sourceCommandId: log.start.data.sourceCommandId }),
          turn: turn ?? null,
        }
        validateLogOnlyCheckpoint(session, log, txnLike)
        replaced = true
      } catch {
        replaced = false
      }
    }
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
  let targetEnd
  for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
    const end = eventAt(session, seq)
    if (end?.type !== 'compaction/end' || end.data?.error !== undefined
      || end.data?.sourceCommandId !== sourceCommandId) continue
    if (targetEnd === undefined) {
      targetEnd = end
      continue
    }
    // Two distinct checkpoints claiming the same manual command is not a
    // harmless retry: only operator review can decide which one is real.
    if (end.data?.compactionId !== targetEnd.data?.compactionId) {
      throw recoveryRequired('multiple successful compactions claim the same manual command id')
    }
  }
  if (targetEnd === undefined) return null
  const compactionId = targetEnd.data?.compactionId
  if (typeof compactionId !== 'string' || compactionId.length === 0) {
    throw recoveryRequired('a successful manual compaction end has no compaction id')
  }
  const log = inspectLogTransaction(session, compactionId)
  if (log.duplicate) {
    throw recoveryRequired('duplicate compaction markers for the manual command require operator review')
  }
  if (log.start === undefined || log.summary === undefined
    || log.replacement === undefined || log.end === undefined) {
    throw recoveryRequired('the successful manual compaction log is incomplete')
  }
  // The start/end lifecycle must agree with the selected end marker. A
  // source-command commit normally runs outside a turn, but the lifecycle is
  // validated against the start marker itself rather than assumed. The shared
  // strict validation then checks marker ordering/adjacency, summary content
  // and range, recomputed provenance and the exact replacement payload.
  const turn = log.start.data?.turn
  const txnLike = {
    txnId: compactionId,
    kind: turn === null ? 'manual' : 'automatic',
    sourceCommandId,
    turn: turn ?? null,
  }
  const { lifecycle } = validateLogOnlyCheckpoint(session, log, txnLike)
  if (!isDeepStrictEqual(targetEnd.data, lifecycle)) {
    throw recoveryRequired('the successful manual compaction end marker contradicts its lifecycle')
  }
  const summaryData = log.summary.data
  const preconditions = validatedSummaryPreconditions(summaryData)
  return {
    compactionId,
    sourceCommandId,
    startSeq: Number(log.start.seq),
    summarySeq: Number(log.summary.seq),
    endSeq: Number(targetEnd.seq),
    summary: summaryData.summary,
    shadowedRange: { start: preconditions.start, end: preconditions.end },
    shadowedSeqs: [...preconditions.shadowedSeqs],
    shadowedTokenCount: preconditions.shadowedTokenCount,
    provenance: summaryData.provenance,
    ...(summaryData.summaryMeta === undefined ? {} : { summaryMeta: summaryData.summaryMeta }),
  }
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

/**
 * Tool call ids that own the selected surface nodes. A run_code call's
 * log-only PTC dispatch events never appear on the surface; they are linked
 * to the selected result/assistant nodes by the DSH call ids, not by their
 * seq position. After a historical checkpoint replacement the surface seq
 * order is not monotonic, so scanning every seq between the minimum and
 * maximum selected seq would include retained calls that are not shadowed.
 */
function selectedToolCallIds(session, seqs) {
  const ids = new Set()
  const add = value => {
    if (typeof value === 'string' && value.length > 0) ids.add(value)
  }
  for (const seq of seqs) {
    const event = eventAt(session, seq)
    if (event === undefined || event === null) continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    if (event.type === 'tool/result') {
      add(data.message?.source?.callId)
      add(data.message?.toolCallId)
      add(data.callId)
      add(data.toolCallId)
    } else if (event.type === 'tool/call') {
      add(data.callId)
    } else if (event.type === 'assistant/message') {
      const content = data.message?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool-call' || block?.type === 'tool_call' || block?.type === 'toolCall') {
            add(block.id)
            add(block.callId)
            add(block.toolCallId)
          }
        }
      }
      if (Array.isArray(data.message?.toolCalls)) {
        for (const block of data.message.toolCalls) {
          add(block?.id)
          add(block?.callId)
        }
      }
    } else if (event.type === 'tool/ptc-dispatch' || event.type === 'tool/ptc-dispatch-start') {
      add(data.subCallId)
      add(data.parentCallId)
      add(data.rootCallId)
    }
  }
  return ids
}

function anchorMessage(entry, seq) {
  const content = Array.isArray(entry?.message?.content) ? entry.message.content : []
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block?.type === 'image') {
      parts.push('[image attachment retained verbatim outside this checkpoint]')
    } else if (block?.type === 'file') {
      parts.push(`[file attachment ${String(block.attachment?.name ?? '')} retained verbatim outside this checkpoint]`)
    } else if (block?.type !== undefined) {
      parts.push(`[${String(block.type)} content retained outside this checkpoint]`)
    }
  }
  if (parts.length === 0) return null
  // The protected live instruction is read-only context for a middle-span
  // checkpoint. Render it as text so no image-offload retry can mutate the
  // original user message just because the summarizer saw it.
  return Object.freeze({
    role: 'user',
    content: [{
      type: 'text',
      text: '[context-curator] The message below is the latest real user instruction. It is retained '
        + 'verbatim in the live context outside this checkpoint and is provided only as context for the '
        + 'older middle span that follows. Do not summarize, replace or claim it was compacted.\n\n'
        + `<retained-user-instruction seq="${String(seq)}">\n${parts.join('\n')}\n</retained-user-instruction>`,
    }],
  })
}

function buildInput(session, shadowedSeqs, anchorSeqs = []) {
  const header = session.requestHeader()
  const head = systemHead(session)
  const system = head === undefined ? null : session.deriveEventMessage(head)
  // `messages` and `messageSeqs` must describe the same list: an empty content
  // system message derives to null and is dropped from `messages`, so its seq
  // has to be dropped here too or every downstream sourceSeq shifts by one.
  const systemMessages = system === null ? [] : [system]
  const systemSeqs = system === null ? [] : [Number(head.seq)]
  const regionEntries = shadowedSeqs
    .map(seq => ({ seq, message: session.deriveEventMessage(eventAt(session, seq)) }))
    .filter(entry => entry.message !== null && entry.message !== undefined)
  const shadowed = new Set(shadowedSeqs.map(Number))
  const anchorEntries = []
  for (const rawSeq of anchorSeqs ?? []) {
    const seq = Number(rawSeq)
    if (!Number.isSafeInteger(seq) || shadowed.has(seq)) continue
    if (anchorEntries.some(entry => Number(entry.seq) === seq)) continue
    const event = eventAt(session, seq)
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') continue
    const message = anchorMessage({ message: session.deriveEventMessage(event) }, seq)
    if (message === null) continue
    anchorEntries.push({ seq, message })
  }
  let ptcEvidence = ''
  try {
    const callIds = selectedToolCallIds(session, shadowedSeqs)
    if (callIds.size > 0) {
      // Filter PTC facts by the calls that own the selected surface nodes.
      // Scanning only the shadowed min..max seq range mixes in retained calls
      // whose dispatch events happen to fall between two selected seqs.
      ptcEvidence = renderPtcEvidence(collectPtcFacts(session, { callIds }))
    }
  } catch {
    // PTC evidence is additive. A malformed log must not make the core
    // checkpoint impossible; the selected messages remain authoritative.
  }
  return {
    ...(header?.tools === undefined ? {} : { tools: header.tools }),
    messages: [
      ...systemMessages,
      ...anchorEntries.map(entry => entry.message),
      ...regionEntries.map(entry => entry.message),
    ],
    // The anchor is carried by the same message/seq alignment as the
    // transcript so image/evidence handling stays consistent, but it is not a
    // shadowed source: provenance and replacement still use shadowedSeqs.
    messageSeqs: [
      ...systemSeqs,
      ...anchorEntries.map(entry => Number(entry.seq)),
      ...regionEntries.map(entry => entry.seq),
    ],
    playbackSeqs: [...(head === undefined ? [] : [Number(head.seq)]), ...shadowedSeqs],
    ...(ptcEvidence.length === 0 ? {} : { ptcEvidence }),
    ...(anchorEntries.length === 0 ? {} : { retainedAnchor: true }),
  }
}

function messageCount(result) {
  return Array.isArray(result?.summary) ? result.summary.length : 0
}

/** Match one sidecar transaction to its append-only log markers. */
export function inspectLogTransaction(session, txnId) {
  const starts = []
  const summaries = []
  const replacements = []
  const ends = []
  for (let seq = 0; seq < Number(session.seq); seq += 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) continue
    if (event.type === 'compaction/start' && event.data?.compactionId === txnId) starts.push(event)
    if (event.type === 'compaction/summary' && event.data?.compactionId === txnId) summaries.push(event)
    if (event.type === 'compaction/end' && event.data?.compactionId === txnId) ends.push(event)
    if (event.type === 'user/message'
      && event.data?.source?.kind === 'compact-checkpoint'
      && event.data?.source?.compactionId === txnId) replacements.push(event)
  }
  const startEvent = starts.at(-1)
  const summaryEvent = summaries.at(-1)
  const replacementEvent = replacements.at(-1)
  const endEvent = ends.at(-1)
  const duplicate = starts.length > 1 || summaries.length > 1
    || replacements.length > 1 || ends.length > 1
  return {
    start: startEvent,
    summary: summaryEvent,
    replacement: replacementEvent,
    end: endEvent,
    starts,
    summaries,
    replacements,
    ends,
    duplicate,
    committed: !duplicate && startEvent !== undefined && summaryEvent !== undefined
      && replacementEvent !== undefined && endEvent !== undefined
      && endEvent.data?.error === undefined,
  }
}

function shadowedDigest(session, seqs) {
  const hash = createHash('sha256')
  for (const seq of seqs) {
    const event = session.eventAt(SessionSeq(seq))
    hash.update(`${seq}\u0000${event?.type ?? ''}\u0000`)
    try {
      hash.update(JSON.stringify(event?.data ?? null))
    } catch {
      hash.update('<unserialisable>')
    }
    hash.update('\u0000')
  }
  return hash.digest('hex')
}

/**
 * The checkpoint is a replaceable model view. Keep an integrity link to the
 * exact source span and explicit ids of any prior checkpoints it supersedes so
 * provenance can be followed without treating model prose as a source of truth.
 */
export function summaryProvenance(session, seqs) {
  const supersedes = []
  const seen = new Set()
  for (const seq of seqs) {
    const event = eventAt(session, seq)
    if (event?.type !== 'user/message') continue
    const source = event.data?.source
    if (source?.kind !== 'compact-checkpoint' || typeof source?.compactionId !== 'string'
      || seen.has(source.compactionId)) continue
    seen.add(source.compactionId)
    let summarySeq = null
    for (let earlier = 0; earlier < Number(event.seq); earlier += 1) {
      const candidate = eventAt(session, earlier)
      if (candidate?.type === 'compaction/summary'
        && candidate.data?.compactionId === source.compactionId) {
        summarySeq = Number(candidate.seq)
        break
      }
    }
    supersedes.push({
      compactionId: source.compactionId,
      checkpointSeq: Number(event.seq),
      summarySeq,
    })
  }
  return {
    schemaVersion: 1,
    sourceDigest: shadowedDigest(session, seqs),
    sourceEventCount: seqs.length,
    supersedes,
  }
}

function summaryPayload(session, txnId, lifecycle, summaryResult, prepared, preconditions) {
  return {
    compactionId: txnId,
    ...(lifecycle.sourceCommandId === undefined ? {} : { sourceCommandId: lifecycle.sourceCommandId }),
    summary: summaryResult.summary,
    ...(summaryResult.llmStreamCall === true
      ? { rawOutput: summaryResult.rawOutput, llmStreamCall: true }
      : summaryResult.rawOutput === undefined ? {} : { rawOutput: summaryResult.rawOutput }),
    shadowedRange: { start: preconditions.start, end: preconditions.end },
    shadowedSeqs: [...preconditions.shadowedSeqs],
    shadowedTokenCount: preconditions.shadowedTokenCount,
    provenance: summaryProvenance(session, preconditions.shadowedSeqs),
    provider: summaryResult.provider,
    model: summaryResult.model,
    ...(summaryResult.maxTokens === undefined ? {} : { maxTokens: summaryResult.maxTokens }),
    ...(summaryResult.usage === undefined ? {} : { usage: summaryResult.usage }),
    ...(summaryResult.meta === undefined ? {} : { summaryMeta: summaryResult.meta }),
  }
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

function validateSummaryResult(result, errorFactory = recoveryRequired) {
  if (result === null || typeof result !== 'object' || !Array.isArray(result.summary)
    || result.summary.length === 0) {
    throw errorFactory('summarization produced no summary blocks')
  }
  let hasText = false
  for (const block of result.summary) {
    if (block === null || typeof block !== 'object' || Array.isArray(block)
      || block.type !== 'text' || typeof block.text !== 'string') {
      throw errorFactory('summarization produced an invalid summary block')
    }
    if (block.text.trim().length > 0) hasText = true
  }
  if (!hasText) throw errorFactory('summarization produced no checkpoint text')
  return result
}

function messageWithoutId(message) {
  if (message === null || typeof message !== 'object') return message
  const { id: _id, ...rest } = message
  return rest
}

function surfaceNodesAt(session, cutoff) {
  const nodes = []
  const limit = Math.min(Math.max(0, Number(cutoff)), Number(session.seq))
  for (let seq = 0; seq < limit; seq += 1) {
    const event = eventAt(session, seq)
    if (event === undefined) continue
    // The installed DSH session package owns the surface-event union. Reuse
    // its predicate instead of maintaining a local, incomplete type list.
    if (!isSurfaceEligibleType(event.type)) continue
    const op = event.surfaceOp
    if (op === 'append') {
      nodes.push(seq)
      continue
    }
    if (op !== undefined && op !== null && typeof op === 'object' && op.op === 'replace') {
      if (!Number.isSafeInteger(op.startSeq) || !Number.isSafeInteger(op.endSeq)) {
        throw recoveryRequired('a surface event in the recovery prefix has an invalid replacement range')
      }
      const startIdx = nodes.indexOf(Number(op.startSeq))
      const endIdx = nodes.indexOf(Number(op.endSeq))
      if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
        throw recoveryRequired('a surface replacement in the recovery prefix does not match its current surface')
      }
      nodes.splice(startIdx, endIdx - startIdx + 1, seq)
      continue
    }
    throw recoveryRequired(`surface event at seq ${seq} has an invalid surface operation`)
  }
  return nodes
}

/**
 * A read-only prefix view lets the current TokenMeter reprice the exact
 * pre-replacement surface even after a replacement already landed in the log.
 */
function recoveryView(session, cutoff) {
  const view = Object.create(session)
  const prefixEnd = () => Math.min(Math.max(0, Number(cutoff)), Number(session.seq))
  Object.defineProperty(view, 'seq', {
    configurable: true,
    get: prefixEnd,
  })
  Object.defineProperty(view, 'eventAt', {
    configurable: true,
    value: seq => (Number(seq) < prefixEnd() ? session.eventAt(SessionSeq(seq)) : undefined),
  })
  const prefixNodes = surfaceNodesAt(session, cutoff)
  function prefixEvents(fromSeq = 0, toSeqExclusive = prefixEnd()) {
    const start = Math.max(0, Number(fromSeq) || 0)
    const end = Math.min(prefixEnd(), Math.max(0, Number(toSeqExclusive) || 0))
    const events = []
    for (let seq = start; seq < end; seq += 1) {
      const event = session.eventAt(SessionSeq(seq))
      if (event !== undefined) events.push(event)
    }
    return Object.freeze(events)
  }
  // Real DSH Sessions expose `surface` as a prototype getter. Assignment in
  // strict mode throws a TypeError, so install an own data property instead of
  // mutating the inherited read-only accessor. Keep the original surface as
  // the prototype so unrelated read-only surface getters remain coherent.
  const surface = Object.create(session.surface, {
    nodes: {
      configurable: true,
      enumerable: true,
      value: prefixNodes,
    },
  })
  Object.defineProperty(view, 'surface', {
    configurable: true,
    enumerable: true,
    value: surface,
  })
  // DSH's projection-backed TokenMeter reads per-session state through
  // `readonlyView()`. A plain Object.create Session would otherwise report
  // the full immutable log (including the replacement) from that view. Return
  // a read-only prefix view so the real meter rebuilds state from exactly the
  // pre-replacement events; this also lets the pure fallback replay the same
  // prefix when projections are not initialized.
  const prefixData = {
    get header() { return session.header },
    get inheritedEventCount() { return session.inheritedEventCount },
    get seq() { return prefixEnd() },
    get isEmpty() { return prefixEnd() === 0 },
    eventAt: seq => (Number(seq) < prefixEnd() ? session.eventAt(SessionSeq(seq)) : undefined),
    snapshotEvents: (fromSeq = 0, toSeqExclusive = prefixEnd()) => prefixEvents(fromSeq, toSeqExclusive),
    readEvents: (fromSeq = 0, toSeqExclusive = prefixEnd()) => Promise.resolve(prefixEvents(fromSeq, toSeqExclusive)),
    getState: () => undefined,
    getStates: () => ({ asOfSeq: prefixEnd() - 1, states: {}, meta: {} }),
  }
  Object.defineProperty(view, 'readonlyView', {
    configurable: true,
    value: () => prefixData,
  })
  return view
}

function validateStartAgainstSidecar(log, txn) {
  const startTurn = log.start.data?.turn
  if (txn.kind === 'automatic') {
    if (typeof startTurn !== 'number' || startTurn !== txn.turn) {
      throw recoveryRequired('the start event turn does not match the automatic transaction sidecar')
    }
  } else if (txn.kind === 'manual') {
    if (startTurn !== null) {
      throw recoveryRequired('a manual transaction sidecar cannot own a turn-bound start event')
    }
  } else {
    throw recoveryRequired('transaction has an unknown kind')
  }
  if ((txn.sourceCommandId ?? null) !== (log.start.data?.sourceCommandId ?? null)) {
    throw recoveryRequired('the start event source command does not match the transaction sidecar')
  }
}

function validateLogOrder(log) {
  if (log.duplicate) {
    throw recoveryRequired(
      'duplicate compaction markers (duplicate summaries, replacements, starts or ends) require operator review',
    )
  }
  if (log.end !== undefined && log.end.data?.error !== undefined) {
    throw recoveryRequired('the transaction log already closed with an error')
  }
  if (log.replacement !== undefined && log.summary === undefined) {
    throw recoveryRequired('a checkpoint replacement exists without its summary event')
  }
  if (log.end !== undefined && log.replacement === undefined) {
    throw recoveryRequired('a successful compaction end exists without its replacement event')
  }
  const ordered = [log.start, log.summary, log.replacement, log.end].filter(Boolean)
  for (let index = 1; index < ordered.length; index += 1) {
    if (Number(ordered[index].seq) <= Number(ordered[index - 1].seq)) {
      throw recoveryRequired('compaction log markers are out of order or contradictory')
    }
  }
  if (log.summary !== undefined && log.replacement !== undefined
    && Number(log.replacement.seq) !== Number(log.summary.seq) + 1) {
    throw recoveryRequired('the existing checkpoint replacement is not adjacent to its summary event')
  }
}

/**
 * Extract and validate the frozen range description carried by a summary
 * event. Surface seqs are positional: after a historical checkpoint
 * replacement the selected nodes may have non-monotonic seqs (a late
 * checkpoint seq followed by older retained nodes), so only the endpoints and
 * uniqueness are invariant here.
 */
function validatedSummaryPreconditions(summaryData) {
  if (summaryData === null || typeof summaryData !== 'object' || Array.isArray(summaryData)) {
    throw recoveryRequired('the existing summary event has no structured payload')
  }
  const range = summaryData.shadowedRange
  const seqs = summaryData.shadowedSeqs
  if (range === null || typeof range !== 'object' || Array.isArray(range)
    || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)
    || !Array.isArray(seqs) || seqs.length === 0
    || seqs.some(seq => !Number.isSafeInteger(seq))
    || seqs[0] !== range.start || seqs.at(-1) !== range.end
    || new Set(seqs).size !== seqs.length
    || (summaryData.shadowedTokenCount !== undefined && !Number.isFinite(summaryData.shadowedTokenCount))) {
    throw recoveryRequired('the existing summary event does not describe a valid shadowed surface range')
  }
  return {
    start: range.start,
    end: range.end,
    shadowedSeqs: [...seqs],
    ...(summaryData.shadowedTokenCount === undefined
      ? {}
      : { shadowedTokenCount: summaryData.shadowedTokenCount }),
  }
}

/**
 * Validate a start/summary/replacement log (with an optional closing marker)
 * without replaying a private summary copy. The append-only log is the
 * authority once the lifecycle landed; provider/raw-output fields in the
 * sidecar are only needed when a missing marker still has to be appended from
 * that sidecar.
 */
function validateStandingCheckpointLog(session, log, txn, preconditions) {
  validateLogOrder(log)
  validateStartAgainstSidecar(log, txn)
  const lifecycle = {
    compactionId: txn.txnId,
    ...(log.start.data?.sourceCommandId === undefined
      ? {}
      : { sourceCommandId: log.start.data.sourceCommandId }),
    turn: log.start.data?.turn ?? null,
  }
  if (log.end !== undefined && !isDeepStrictEqual(log.end.data, lifecycle)) {
    throw recoveryRequired('the existing successful end marker contradicts the transaction lifecycle')
  }
  if (log.summary === undefined) {
    throw recoveryRequired('the transaction has no summary event in its log')
  }
  if (log.replacement === undefined) {
    throw recoveryRequired('the transaction has no checkpoint replacement in its log')
  }
  const summaryData = log.summary.data
  if (summaryData === null || typeof summaryData !== 'object' || Array.isArray(summaryData)) {
    throw recoveryRequired('the existing summary event has no structured payload')
  }
  validateSummaryResult(
    { summary: summaryData.summary },
    message => recoveryRequired(`the existing summary event is invalid: ${message}`),
  )
  if ((summaryData.sourceCommandId ?? undefined) !== (log.start.data?.sourceCommandId ?? undefined)) {
    throw recoveryRequired('the existing summary event source command does not match the start marker')
  }
  if (!isDeepStrictEqual(summaryData.shadowedRange, {
    start: preconditions.start,
    end: preconditions.end,
  }) || !isDeepStrictEqual(summaryData.shadowedSeqs, preconditions.shadowedSeqs)
    || (preconditions.shadowedTokenCount !== undefined
      && summaryData.shadowedTokenCount !== preconditions.shadowedTokenCount)) {
    throw recoveryRequired('the existing summary event does not match the saved checkpoint range')
  }
  if (!isDeepStrictEqual(
    summaryData.provenance,
    summaryProvenance(session, preconditions.shadowedSeqs),
  )) {
    throw recoveryRequired('the existing summary provenance does not match the selected history range')
  }
  // Every shadowed seq must still be a model-visible surface event in the
  // append-only log. A forged range must not point at log-only dispatch
  // events or at seqs that never existed.
  const eventCount = Number(session.seq)
  for (const seq of preconditions.shadowedSeqs) {
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= eventCount
      || !isSurfaceEligibleType(eventAt(session, seq)?.type)) {
      throw recoveryRequired('the saved checkpoint range does not match model-visible surface events in the log')
    }
  }
  const expectedCheckpointMessage = createUserMessage({
    content: frameCheckpoint(summaryData.summary),
    source: compactCheckpointSource(txn.txnId, log.start.data?.sourceCommandId),
  })
  const expectedSourceSeqs = [
    Number(log.start.seq),
    Number(log.summary.seq),
    ...preconditions.shadowedSeqs,
  ]
  if (!isDeepStrictEqual(messageWithoutId(log.replacement.data), messageWithoutId(expectedCheckpointMessage))
    || !isDeepStrictEqual(log.replacement.surfaceOp, {
      op: 'replace',
      startSeq: preconditions.start,
      endSeq: preconditions.end,
    })
    || !Array.isArray(log.replacement.sourceEventSeqs)
    || !isDeepStrictEqual(log.replacement.sourceEventSeqs, expectedSourceSeqs)) {
    throw recoveryRequired('the existing checkpoint replacement contradicts its summary log')
  }
  return { lifecycle, expectedCheckpointMessage }
}

/**
 * Sidecar preconditions are frozen at begin/summary time. Validate their
 * shape and the digest of the exact history they name before trusting any
 * marker (including the read-only already-committed fast path).
 */
function validateSidecarPreconditions(session, txn) {
  const preconditions = txn.preconditions
  if (preconditions === null || typeof preconditions !== 'object' || Array.isArray(preconditions)
    || !Array.isArray(preconditions.shadowedSeqs)
    || preconditions.shadowedSeqs.length === 0
    || preconditions.shadowedSeqs.some(seq => !Number.isSafeInteger(seq))
    || !Number.isSafeInteger(preconditions.start) || !Number.isSafeInteger(preconditions.end)
    || typeof preconditions.shadowedDigest !== 'string') {
    throw recoveryRequired('transaction preconditions are missing or invalid')
  }
  if (shadowedDigest(session, preconditions.shadowedSeqs) !== preconditions.shadowedDigest) {
    throw recoveryRequired('saved summary no longer matches the selected history range')
  }
  return preconditions
}

/**
 * Validate a log-only committed checkpoint (no trusted sidecar preconditions)
 * against the range frozen in its own summary event. Used by the legacy
 * synchronous helpers, which must never report a malformed or reordered log
 * as a successful commit.
 */
function validateLogOnlyCheckpoint(session, log, txnLike) {
  validateLogOrder(log)
  validateStartAgainstSidecar(log, txnLike)
  const preconditions = validatedSummaryPreconditions(log.summary?.data)
  return validateStandingCheckpointLog(session, log, txnLike, preconditions)
}

/** The checkpoint lifecycle described by the durable start marker. */
function lifecycleOf(log, txn) {
  return {
    compactionId: txn.txnId,
    ...(log.start.data?.sourceCommandId === undefined
      ? {}
      : { sourceCommandId: log.start.data.sourceCommandId }),
    turn: log.start.data?.turn ?? null,
  }
}

/**
 * Validate a never-replaced summary that the append batch already landed.
 *
 * The surface was never replaced, so this marker is log-only evidence that may
 * be closed as a retryable failure. It must nonetheless be provably this
 * transaction's summary for the frozen range: every field that can be
 * recomputed from the log is checked against the sidecar preconditions. When
 * the sidecar still holds the exact private summary result (summary_ready or
 * committing) the payload must additionally match it byte for byte. That
 * result is absent when a crash lost the `summary_ready` write while leaving
 * `intent`/`summary_started` behind; those states then rely on the recomputable
 * fields alone, which is why no text is trusted either way.
 */
function validateResidualSummary(session, log, txn) {
  if (log.summary === undefined) return null
  const summaryData = log.summary.data
  if (summaryData === null || typeof summaryData !== 'object' || Array.isArray(summaryData)) {
    throw recoveryRequired('the residual summary event has no structured payload')
  }
  validateSummaryResult(
    { summary: summaryData.summary },
    message => recoveryRequired(`the residual summary event is invalid: ${message}`),
  )
  if (summaryData.compactionId !== txn.txnId) {
    throw recoveryRequired('the residual summary event belongs to another transaction')
  }
  if ((summaryData.sourceCommandId ?? undefined) !== (log.start.data?.sourceCommandId ?? undefined)) {
    throw recoveryRequired('the residual summary event source command does not match the start marker')
  }
  const preconditions = validateSidecarPreconditions(session, txn)
  if (!isDeepStrictEqual(summaryData.shadowedRange, {
    start: preconditions.start,
    end: preconditions.end,
  }) || !isDeepStrictEqual(summaryData.shadowedSeqs, preconditions.shadowedSeqs)
    || (preconditions.shadowedTokenCount !== undefined
      && summaryData.shadowedTokenCount !== preconditions.shadowedTokenCount)) {
    throw recoveryRequired('the residual summary event does not match the saved checkpoint range')
  }
  if (!isDeepStrictEqual(
    summaryData.provenance,
    summaryProvenance(session, preconditions.shadowedSeqs),
  )) {
    throw recoveryRequired('the residual summary provenance does not match the selected history range')
  }
  const eventCount = Number(session.seq)
  for (const seq of preconditions.shadowedSeqs) {
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= eventCount
      || !isSurfaceEligibleType(eventAt(session, seq)?.type)) {
      throw recoveryRequired('the residual summary range does not match model-visible surface events in the log')
    }
  }
  if (txn.summaryResult !== undefined) {
    validateSummaryResult(txn.summaryResult)
    const expectedSummary = summaryPayload(
      session, txn.txnId, lifecycleOf(log, txn), txn.summaryResult, preconditions, preconditions,
    )
    if (!isDeepStrictEqual(summaryData, expectedSummary)) {
      throw recoveryRequired('the residual summary event contradicts the persisted summary sidecar')
    }
  }
  return preconditions
}

/**
 * Whether a pending checkpoint can only be downgraded, never completed.
 *
 * A crash between the summary and its replacement leaves a log prefix whose
 * surface was never replaced. DSH closes an interrupted turn when it reopens a
 * crashed log; a manual checkpoint has no turn, so a later session lifecycle
 * (seed) is its staleness evidence. Both kinds are downgraded for the same
 * reason: the checkpoint can no longer be completed inside the lifecycle that
 * produced it, and retrying it is safe because nothing was replaced.
 */
function stalePendingCheckpoint(entry, log, txn) {
  if (log.start === undefined) return false
  const seedRolled = entry.latestSeed !== undefined && entry.latestSeed > log.start.seq
  if (txn.kind !== 'automatic' && txn.kind !== 'manual') return false
  if (txn.kind === 'manual') return seedRolled
  const turn = log.start.data?.turn
  return seedRolled || (typeof turn === 'number' && entry.openTurn !== turn)
}

/**
 * Finish a transaction whose exact summary was persisted before a crash.
 * Never calls the summarizer. Existing start/summary/replacement/end events
 * are validated item by item and only the missing legal suffix is appended.
 * No sidecar is marked committed until a host flush confirms the log.
 */
export async function recoverSavedTransaction(options) {
  const {
    ctx, session, txn, flush, config, header,
    flushTimeoutMs = DEFAULT_FLUSH_TIMEOUT_MS,
  } = options
  if (config !== undefined
    && readJournalTombstone(config, { id: String(txn.sessionId ?? session.id ?? 'session') }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; a saved checkpoint cannot be recovered')
  }
  const store = transactionStoreOf(options)
  const log = inspectLogTransaction(session, txn.txnId)
  if (log.duplicate) {
    throw recoveryRequired(
      'duplicate compaction markers (duplicate summaries, replacements, starts or ends) require operator review',
    )
  }
  if (txn.state === 'committed') {
    if (!log.committed) {
      throw recoveryRequired('the transaction sidecar says committed but its log is incomplete')
    }
    // The marker shape alone is not enough: a committed sidecar is trusted
    // only when the whole checkpoint log still validates against the frozen
    // preconditions and summary provenance. This fast path is strictly
    // read-only: no append, no flush and no sidecar write.
    const preconditions = validateSidecarPreconditions(session, txn)
    validateStandingCheckpointLog(session, log, txn, preconditions)
    return { status: 'already-committed', compactionId: txn.txnId }
  }
  // `intent`, `summary_started` and `failed` only reach this function when this
  // transaction's log already carries markers (see prepareForCompaction): a
  // crash that lost sidecar writes can leave those states beside a residual
  // summary prefix (downgraded below) or beside the complete published
  // checkpoint (reconciled forward below). Everything in between stays fatal.
  const pendingStates = txn.state === 'intent' || txn.state === 'summary_started'
    || txn.state === 'summary_ready' || txn.state === 'committing'
    || txn.state === 'failed'
  if (!pendingStates) {
    throw recoveryRequired(`transaction state ${JSON.stringify(txn.state)} is not recoverable automatically`)
  }
  // DSH closes an interrupted turn with a synthetic turn/end when it reopens a
  // crashed log. A pending checkpoint that can no longer be completed inside
  // the lifecycle that produced it is downgraded to a retryable failure instead
  // of wedging every later compaction. `compactRangeDurable` writes summary,
  // replacement and closing marker as one append batch, so a crash can leave
  // the legal prefix "summary landed, replacement missing"; that prefix is
  // validated against the sidecar (or left for an operator) and closed with an
  // error marker, because the surface was never replaced. Automatic and manual
  // checkpoints share this decision: a manual checkpoint has no turn, so a new
  // session lifecycle is its staleness evidence.
  // A `failed` record is never downgraded again: it already carries the
  // terminal decision, and only the complete-log reconciliation below may
  // overturn it.
  if (txn.state !== 'failed'
    && !log.duplicate && log.start !== undefined && log.replacement === undefined) {
    const entry = inspectEntryState(session)
    if (stalePendingCheckpoint(entry, log, txn)) {
      validateStartAgainstSidecar(log, txn)
      // The lifecycle is derived from the durable start marker, which
      // validateStartAgainstSidecar just checked against the sidecar.
      const lifecycle = lifecycleOf(log, txn)
      // A summary that landed without its replacement may only be closed when
      // it is provably the summary this transaction produced for its frozen
      // range. Any other summary is contradictory evidence for an operator.
      validateResidualSummary(session, log, txn)
      if (log.end !== undefined && log.end.data?.error === undefined) {
        throw recoveryRequired('a successful compaction end exists without its replacement event')
      }
      // Manual checkpoints record an explicit downgrade reason so operators can
      // tell a lifecycle rollover apart from the automatic turn-ended path.
      const manual = txn.kind === 'manual'
      const downgradeReason = manual
        ? 'manual-checkpoint-rollover-before-commit'
        : 'automatic-turn-ended-before-commit'
      if (log.end === undefined) {
        session.append('compaction/end', {
          ...lifecycle,
          error: manual
            ? 'curator downgraded a manual checkpoint from a previous session lifecycle before surface replacement'
            : 'curator downgraded a stale automatic checkpoint before surface replacement',
        })
      }
      // The close marker is part of the log authority. Only a host-confirmed
      // flush allows the sidecar to become terminal and retryable.
      await confirmFlush(flush, flushTimeoutMs)
      const closedLog = inspectLogTransaction(session, txn.txnId)
      // The replacement must still be absent. A summary may only survive when
      // it is exactly the validated summary that was already in the log.
      const summaryMatches = log.summary === undefined
        ? closedLog.summary === undefined
        : closedLog.summary !== undefined && isDeepStrictEqual(closedLog.summary.data, log.summary.data)
      if (closedLog.duplicate || !summaryMatches || closedLog.replacement !== undefined
        || closedLog.end === undefined || closedLog.end.data?.error === undefined) {
        throw recoveryRequired(`the stale ${manual ? 'manual' : 'automatic'} transaction could not be closed cleanly for retry`)
      }
      let pruneWarnings = []
      if (config !== undefined) {
        store.update(config, txn.sessionId, txn.txnId, {
          state: 'failed',
          reason: downgradeReason,
          error: manual
            ? 'curator recovered a manual transaction whose session lifecycle ended before its checkpoint could be committed; a retry is allowed'
            : 'curator recovered an automatic transaction whose turn ended before its checkpoint could be committed; a retry is allowed',
          failedAt: new Date().toISOString(),
          closeFlushedAt: new Date().toISOString(),
          recoveredAt: new Date().toISOString(),
          // A validated summary may legally stay in the append-only log because
          // the surface was never replaced. Record that decision so a later
          // prepareSession can tell this downgrade apart from contradictory
          // summary/replacement evidence in a failed transaction.
          ...(closedLog.summary === undefined
            ? {}
            : {
              residualSummary: {
                kind: 'uncommitted',
                summarySeq: Number(closedLog.summary.seq),
              },
            }),
        }, { allowUnpublishedRollback: true })
        pruneWarnings = collectPruneWarnings(config, txn.sessionId)
      }
      return {
        status: 'recovered-failed',
        compactionId: txn.txnId,
        reason: downgradeReason,
        ...(pruneWarnings.length === 0 ? {} : { transactionStoreWarnings: pruneWarnings }),
      }
    }
  }
  // Forward-only reconciliation: a stored view that never recorded the
  // published summary (or recorded it as failed) may only be promoted when the
  // append-only log proves the complete start/summary/replacement/end
  // lifecycle. Any missing marker, a replacement attributed to another
  // compaction id or an out-of-order log stays with the operator
  // (validateStandingCheckpointLog below revalidates the whole lifecycle before
  // the promotion).
  const forwardFromLog = txn.state === 'intent' || txn.state === 'summary_started'
    || txn.state === 'failed'
  if (forwardFromLog && !log.committed) {
    throw recoveryRequired(`transaction state ${JSON.stringify(txn.state)} is not recoverable automatically`)
  }
  validateLogOrder(log)
  if (log.start === undefined) {
    throw recoveryRequired('transaction has no recoverable start/summary pair')
  }
  validateStartAgainstSidecar(log, txn)
  const preconditions = validateSidecarPreconditions(session, txn)
  if (log.committed) {
    validateStandingCheckpointLog(session, log, txn, preconditions)
    // The complete log is already authoritative. Confirm host durability and
    // publish the terminal sidecar without requiring the private summary copy
    // to be replayable; later turn/route/price changes must not re-approve it.
    await confirmFlush(flush, flushTimeoutMs)
    const finalLog = inspectLogTransaction(session, txn.txnId)
    if (!finalLog.committed) {
      throw recoveryRequired('the checkpoint log is still incomplete after reconciliation')
    }
    const landing = {
      startSeq: Number(finalLog.start.seq),
      summarySeq: Number(finalLog.summary.seq),
      endSeq: Number(finalLog.end.seq),
      shadowedSeqs: [...preconditions.shadowedSeqs],
    }
    let pruneWarnings = []
    if (config !== undefined) {
      store.update(config, txn.sessionId, txn.txnId, {
        state: 'committed',
        landing,
        committedAt: new Date().toISOString(),
        reconciledAt: new Date().toISOString(),
        reconciledFromLog: true,
        // A record promoted out of a stored pending/failed view keeps the fact
        // explicit and drops its degradation evidence, so no later reader
        // treats the now-published checkpoint as an uncommitted residual.
        ...(forwardFromLog
          ? { reconciledFromState: txn.state, residualSummary: undefined }
          : {}),
      }, forwardFromLog ? { reconcileFromLog: true } : {})
      const summaryData = log.summary.data
      const stageKey = summaryData.summaryMeta?.stageKey
        ?? txn.summaryResult?.meta?.stageKey
      if (typeof stageKey === 'string' && stageKey.length > 0) {
        clearStagingNotes(config, txn.sessionId, stageKey)
      }
      pruneWarnings = collectPruneWarnings(config, txn.sessionId)
    }
    const summaryData = log.summary.data
    return {
      status: 'recovered-committed',
      compactionId: txn.txnId,
      startSeq: landing.startSeq,
      summarySeq: landing.summarySeq,
      endSeq: landing.endSeq,
      summary: summaryData.summary,
      shadowedRange: { start: preconditions.start, end: preconditions.end },
      shadowedSeqs: [...preconditions.shadowedSeqs],
      shadowedTokenCount: preconditions.shadowedTokenCount,
      provenance: summaryData.provenance,
      ...(summaryData.summaryMeta === undefined ? {} : { summaryMeta: summaryData.summaryMeta }),
      ...(pruneWarnings.length === 0 ? {} : { transactionStoreWarnings: pruneWarnings }),
    }
  }
  // Only transactions that still need to append a summary or replacement
  // require the validated private summary result.
  if (txn.summaryResult === undefined) {
    throw recoveryRequired('transaction has no persisted summary result to recover')
  }
  validateSummaryResult(txn.summaryResult)
  const lifecycle = {
    compactionId: txn.txnId,
    ...(log.start.data?.sourceCommandId === undefined
      ? {}
      : { sourceCommandId: log.start.data.sourceCommandId }),
    turn: log.start.data?.turn ?? null,
  }
  const expectedCheckpointMessage = createUserMessage({
    content: frameCheckpoint(txn.summaryResult.summary),
    source: compactCheckpointSource(txn.txnId, log.start.data?.sourceCommandId),
  })

  const expectedSummary = summaryPayload(
    session, txn.txnId, lifecycle, txn.summaryResult, preconditions, preconditions,
  )
  if (log.summary !== undefined && !isDeepStrictEqual(log.summary.data, expectedSummary)) {
    throw recoveryRequired('the existing summary event contradicts the persisted summary sidecar')
  }
  if (log.replacement !== undefined) {
    const expectedSurface = {
      op: 'replace',
      startSeq: preconditions.start,
      endSeq: preconditions.end,
    }
    const expectedSourceSeqs = [
      Number(log.start.seq),
      Number(log.summary.seq),
      ...preconditions.shadowedSeqs,
    ]
    if (!isDeepStrictEqual(messageWithoutId(log.replacement.data), messageWithoutId(expectedCheckpointMessage))
      || !isDeepStrictEqual(log.replacement.surfaceOp, expectedSurface)
      || !Array.isArray(log.replacement.sourceEventSeqs)
      || !isDeepStrictEqual(log.replacement.sourceEventSeqs, expectedSourceSeqs)) {
      throw recoveryRequired('the existing checkpoint replacement contradicts the persisted summary sidecar')
    }
  }
  if (log.end !== undefined && !isDeepStrictEqual(log.end.data, lifecycle)) {
    throw recoveryRequired('the existing successful end marker contradicts the transaction lifecycle')
  }

  const plannedSummarySeq = log.summary === undefined ? Number(session.seq) : Number(log.summary.seq)
  const toAppend = []
  if (log.summary === undefined) {
    toAppend.push(['compaction/summary', expectedSummary])
  }
  if (log.replacement === undefined) {
    // DSH consumers expect summary -> replacement adjacency. If anything was
    // appended after the summary, only an operator may decide how to finish.
    if (log.summary !== undefined && Number(log.summary.seq) !== Number(session.seq) - 1) {
      throw recoveryRequired(
        'the existing summary is no longer the final log event; refusing to append a non-adjacent replacement without operator review',
      )
    }
    toAppend.push(['user/message', expectedCheckpointMessage, {
      surfaceOp: { op: 'replace', startSeq: preconditions.start, endSeq: preconditions.end },
      sourceEventSeqs: [Number(log.start.seq), plannedSummarySeq, ...preconditions.shadowedSeqs],
    }])
  }
  if (log.end === undefined) {
    toAppend.push(['compaction/end', lifecycle])
  }
  let currentShadowedRouteTokenCount
  let currentShadowedTokenCount
  const needsSummaryOrReplacement = log.summary === undefined || log.replacement === undefined
  if (needsSummaryOrReplacement) {
    // Current lifecycle and pricing apply only while a summary or replacement
    // still has to be written. Closing a replacement that already landed must
    // not re-approve the summary against today's turn, model route or image
    // prices; start/summary/replacement were already validated above.
    const entry = inspectEntryState(session)
    if (txn.kind === 'automatic') {
      if (entry.openTurn !== log.start.data.turn) {
        throw recoveryRequired('the current open turn does not match the saved automatic checkpoint turn')
      }
    } else if (entry.openTurn !== null) {
      throw recoveryRequired('manual saved checkpoint cannot commit inside an open turn')
    }
    if (entry.latestSeed !== undefined && entry.latestSeed > log.start.seq) {
      throw recoveryRequired('the saved checkpoint belongs to a previous session lifecycle')
    }

    // Reprice the original selection through the current meter/header. A
    // replacement prefix is excluded by the prefix view so its source span is
    // still measurable rather than trusting the crash-time shadow price.
    const cutoff = log.replacement === undefined ? Number(session.seq) : Number(log.replacement.seq)
    const view = recoveryView(session, cutoff)
    const current = validateRegion(view, preconditions.start, preconditions.end)
    if (!isDeepStrictEqual(current.shadowedSeqs, preconditions.shadowedSeqs)) {
      throw recoveryRequired('saved summary no longer matches the selected history range')
    }
    const currentHeader = header ?? session.requestHeader()
    const measurement = ctx.tokenMeter.measure(view, currentHeader)
    const measuredNodes = measurement.nodes.slice(current.startIdx, current.endIdx + 1)
    if (measuredNodes.length !== preconditions.shadowedSeqs.length
      || measuredNodes.some((node, index) => node?.seq !== preconditions.shadowedSeqs[index])) {
      throw recoveryRequired('current token measurement does not match the selected history range')
    }
    currentShadowedRouteTokenCount = measuredNodes.reduce((sum, node) => sum + node.tokens, 0)
    currentShadowedTokenCount = measuredNodes.reduce((sum, node) => sum + node.heuristicTokens, 0)
    const framedTokens = ctx.tokenMeter.estimateMessage(expectedCheckpointMessage)
    if (!Number.isFinite(framedTokens)
      || !Number.isFinite(currentShadowedRouteTokenCount)
      || framedTokens >= currentShadowedRouteTokenCount) {
      throw recoveryRequired('saved summary no longer passes the shrink guard under current pricing')
    }
  }
  if (toAppend.length > 0) session.append(toAppend)

  // Only a host-confirmed flush makes the log commit durable. A timeout,
  // false return or exception leaves the sidecar pending and recoverable.
  await confirmFlush(flush, flushTimeoutMs)
  const finalLog = inspectLogTransaction(session, txn.txnId)
  if (!finalLog.committed) {
    throw recoveryRequired('the checkpoint log is still incomplete after reconciliation')
  }
  const landing = {
    startSeq: Number(finalLog.start.seq),
    summarySeq: Number(finalLog.summary.seq),
    endSeq: Number(finalLog.end.seq),
    shadowedSeqs: [...preconditions.shadowedSeqs],
  }
  let pruneWarnings = []
  if (config !== undefined) {
    store.update(config, txn.sessionId, txn.txnId, {
      state: 'committed',
      landing,
      committedAt: new Date().toISOString(),
      reconciledAt: new Date().toISOString(),
      ...(log.committed ? { reconciledFromLog: true } : {}),
      ...(Number.isFinite(currentShadowedRouteTokenCount)
        ? { currentShadowedRouteTokenCount, currentShadowedTokenCount }
        : {}),
    })
    const stageKey = txn.summaryResult.meta?.stageKey
    if (typeof stageKey === 'string' && stageKey.length > 0) {
      clearStagingNotes(config, txn.sessionId, stageKey)
    }
    pruneWarnings = collectPruneWarnings(config, txn.sessionId)
  }
  const provenance = expectedSummary.provenance
  return {
    status: 'recovered-committed',
    compactionId: txn.txnId,
    startSeq: landing.startSeq,
    summarySeq: landing.summarySeq,
    endSeq: landing.endSeq,
    summary: txn.summaryResult.summary,
    shadowedRange: { start: preconditions.start, end: preconditions.end },
    shadowedSeqs: [...preconditions.shadowedSeqs],
    shadowedTokenCount: preconditions.shadowedTokenCount,
    provenance,
    ...(txn.summaryResult.meta === undefined ? {} : { summaryMeta: txn.summaryResult.meta }),
    ...(pruneWarnings.length === 0 ? {} : { transactionStoreWarnings: pruneWarnings }),
  }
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
    owner = 'current-turn', sourceCommandId, flush, flushStart, transactionConfig,
    flushTimeoutMs = DEFAULT_FLUSH_TIMEOUT_MS,
    anchorSeqs = [],
  } = options
  const store = transactionStoreOf(options)
  if (transactionConfig !== undefined
    && readJournalTombstone(transactionConfig, { id: String(session.id ?? 'session') }) !== null) {
    throw memoryDeletedError('context-curator: that session was forgotten; compaction cannot create private state')
  }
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
  const preconditions = {
    sessionSeq: Number(session.seq),
    start,
    end,
    shadowedSeqs: [...selection.shadowedSeqs],
    shadowedDigest: shadowedDigest(session, selection.shadowedSeqs),
  }
  if (transactionConfig !== undefined) {
    store.begin(transactionConfig, {
      txnId: compactionId,
      sessionId: String(session.id ?? 'session'),
      kind: owner === null ? 'manual' : 'automatic',
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
      turn: lifecycle.turn,
      preconditions,
    })
  }
  const startEvent = session.append('compaction/start', lifecycle)

  let stage = 'summary'
  let closed = false
  let prepared
  let summaryResult
  let summaryValidated = false
  let summaryPersisted = false
  let landing
  let hostFlushed = false
  let flushAttempted = false
  try {
    if (typeof flushStart === 'function') await confirmFlush(flushStart, flushTimeoutMs)
    const measurement = ctx.tokenMeter.measure(session, header)
    const selectedNodes = measurement.nodes.slice(selection.startIdx, selection.endIdx + 1)
    if (selectedNodes.length !== selection.shadowedSeqs.length
      || selectedNodes.some((node, index) => node.seq !== selection.shadowedSeqs[index])) {
      throw new SurfaceChangedError('the selected surface changed before summarization began')
    }
    prepared = {
      ...selection,
      start,
      end,
      selectedNodes,
      eventSeq: Number(session.seq),
      shadowedRouteTokenCount: selectedNodes.reduce((sum, node) => sum + node.tokens, 0),
      shadowedTokenCount: selectedNodes.reduce((sum, node) => sum + node.heuristicTokens, 0),
    }
    signal?.throwIfAborted()
    preconditions.shadowedRouteTokenCount = prepared.shadowedRouteTokenCount
    preconditions.shadowedTokenCount = prepared.shadowedTokenCount
    if (transactionConfig !== undefined) {
      store.update(transactionConfig, String(session.id ?? 'session'), compactionId, {
        state: 'summary_started',
        preconditions,
        summaryStartedAt: new Date().toISOString(),
      })
    }
    summaryResult = await summarize(
      buildInput(session, selection.shadowedSeqs, anchorSeqs), agent, signal,
    )
    signal?.throwIfAborted()
    validateSummaryResult(summaryResult, message => new Error(message))
    if (messageCount(summaryResult) === 0) throw new Error('summarization produced no summary blocks')
    assertStable(session, prepared, ctx.tokenMeter, header)
    preconditions.shadowedRouteTokenCount = prepared.shadowedRouteTokenCount
    preconditions.shadowedTokenCount = prepared.shadowedTokenCount
    const checkpointMessage = createUserMessage({
      content: frameCheckpoint(summaryResult.summary),
      source: compactCheckpointSource(compactionId, sourceCommandId),
    })
    const framedTokens = ctx.tokenMeter.estimateMessage(checkpointMessage)
    // The denominator can be non-finite when the route meter returns a broken
    // sum. `framedTokens >= NaN` is always false, so a finite numerator alone
    // would silently disable the shrink guard.
    const shadowedRouteTokenCount = prepared.shadowedRouteTokenCount
    if (!Number.isFinite(framedTokens) || !Number.isFinite(shadowedRouteTokenCount)
      || framedTokens >= shadowedRouteTokenCount) {
      throw new Error(
        `summary is not smaller than the shadowed content (${framedTokens} >= ${shadowedRouteTokenCount})`,
      )
    }
    summaryValidated = true
    if (transactionConfig !== undefined) {
      // Only a result that passed structural, size and stability checks may be
      // persisted as the exact replayable model result.
      store.update(transactionConfig, String(session.id ?? 'session'), compactionId, {
        state: 'summary_ready',
        summaryResult,
        preconditions,
        summaryReadyAt: new Date().toISOString(),
      })
      summaryPersisted = true
    }
    if (owner === null) signal?.throwIfAborted()

    stage = 'commit'
    const summaryInput = summaryPayload(session, compactionId, lifecycle, summaryResult, prepared, preconditions)
    // The summary event is the next event at append time. Deriving the seq
    // from the opening marker assumed no intervening image-offload events.
    const summarySeq = Number(session.seq)
    if (!(summarySeq > Number(startEvent.seq))) throw new Error('compaction log sequence is not monotonic')
    const replacement = ['user/message', checkpointMessage, {
      surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
      sourceEventSeqs: [startEvent.seq, summarySeq, ...selection.shadowedSeqs],
    }]
    const extraInputs = typeof extras === 'function' ? extras(session) : []
    if (transactionConfig !== undefined) {
      store.update(transactionConfig, String(session.id ?? 'session'), compactionId, {
        state: 'committing',
        plannedSummarySeq: summarySeq,
        preconditions,
      })
    }
    const events = session.append([
      ['compaction/summary', summaryInput],
      replacement,
      ...extraInputs,
      ['compaction/end', lifecycle],
    ])
    closed = true
    const summaryEvent = events[0]
    const endEvent = events.at(-1)
    landing = {
      startSeq: Number(startEvent.seq),
      summarySeq: Number(summaryEvent.seq),
      endSeq: Number(endEvent.seq),
      shadowedSeqs: [...selection.shadowedSeqs],
    }
    const result = {
      compactionId,
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
      startSeq: landing.startSeq,
      summarySeq: landing.summarySeq,
      endSeq: landing.endSeq,
      summary: summaryResult.summary,
      shadowedRange: { start, end },
      shadowedSeqs: [...selection.shadowedSeqs],
      shadowedTokenCount: prepared.shadowedTokenCount,
      provenance: summaryInput.provenance,
      ...(summaryResult.meta === undefined ? {} : { summaryMeta: summaryResult.meta }),
    }
    if (transactionConfig !== undefined) {
      store.update(transactionConfig, String(session.id ?? 'session'), compactionId, {
        state: 'committing', landing, preconditions,
      })
    }
    if (flush !== undefined || transactionConfig !== undefined) {
      flushAttempted = true
      try {
        await confirmFlush(flush, flushTimeoutMs)
        hostFlushed = true
      } catch (error) {
        if (owner === null) {
          throw new ManualCompactionError('persistence', 'manual compaction durability checkpoint failed', { cause: error })
        }
        throw error
      }
    }
    if (transactionConfig !== undefined) {
      store.update(transactionConfig, String(session.id ?? 'session'), compactionId, {
        state: 'committed', landing, committedAt: new Date().toISOString(),
      })
      const pruneWarnings = collectPruneWarnings(transactionConfig, String(session.id ?? 'session'))
      if (pruneWarnings.length > 0) result.transactionStoreWarnings = pruneWarnings
    }
    return result
  } catch (error) {
    const sessionId = String(session.id ?? 'session')
    // A secondary failure on this path (an unreadable log, an unwritable
    // sidecar) must never replace the error that caused the rollback. Collect
    // it as a warning on whichever error is finally thrown.
    const secondaryWarnings = []
    const withWarnings = target => {
      if (target instanceof Error && secondaryWarnings.length > 0) {
        target.transactionStoreWarnings = [
          ...(Array.isArray(target.transactionStoreWarnings) ? target.transactionStoreWarnings : []),
          ...secondaryWarnings,
        ]
      }
      return target
    }
    let landed
    try {
      landed = session !== undefined && compactionId !== undefined
        ? inspectLogTransaction(session, compactionId)
        : { start: undefined, summary: undefined, replacement: undefined, end: undefined, committed: false }
    } catch (inspectError) {
      // The log shape cannot be proven here. Appending a close marker or
      // publishing a terminal sidecar could contradict a batch that did land,
      // so leave the transaction pending for recovery and keep the original
      // failure as the thrown error.
      secondaryWarnings.push({
        code: inspectError?.code ?? 'CURATION_LOG_INSPECTION_FAILED',
        message: 'context-curator: the compaction log could not be inspected after a failure; '
          + `the transaction remains pending for recovery: ${inspectError instanceof Error ? inspectError.message : String(inspectError)}`,
      })
      throw withWarnings(error)
    }
    const landedBatch = landed.committed
    if (landedBatch) {
      // append may have applied the complete batch before the sidecar update
      // threw. Still require a host flush before recovery can record a commit;
      // never append a contradictory error marker to a replaced surface.
      closed = true
      if (!flushAttempted) {
        flushAttempted = true
        try {
          await confirmFlush(flush, flushTimeoutMs)
          hostFlushed = true
        } catch (flushError) {
          throw secondaryFlushFailure(error, flushError)
        }
      }
      throw error
    }
    // store.update may have published summary_ready and then failed at
    // directory fsync/readback. Re-read the integrity-checked sidecar before
    // downgrading: a matching higher state means the summary is persisted.
    let summaryFailureUncertain = false
    let summaryFailureRetryable = false
    if (summaryValidated && !summaryPersisted && transactionConfig !== undefined) {
      let observed
      let readFailed = false
      try {
        observed = readTransaction(transactionConfig, sessionId, compactionId)
      } catch {
        readFailed = true
      }
      if (observed !== null && ['summary_ready', 'committing', 'committed'].includes(observed.state)) {
        if (isDeepStrictEqual(observed.summaryResult, summaryResult)
          && (observed.preconditions === undefined
            || isDeepStrictEqual(observed.preconditions, preconditions))) {
          summaryPersisted = true
        } else {
          throw recoveryRequired(
            'the persisted transaction state holds a different summary or preconditions; operator review required',
          )
        }
      } else if (observed?.state === 'summary_started') {
        // The on-disk state proves that no validated result was published.
        // Close the transaction like any other pre-summary failure instead of
        // poisoning it with an unrecoverable `uncertain` state.
        summaryFailureRetryable = true
      } else if (readFailed) {
        summaryFailureUncertain = true
      }
    }
    if (summaryPersisted && (landed.summary !== undefined || landed.replacement !== undefined)) {
      // A legal partial commit prefix is recoverable from the persisted
      // summary. Leave the sidecar pending and, when possible, flush what the
      // host already applied; recovery validates and appends only the suffix.
      closed = landed.end !== undefined
      if (!flushAttempted && typeof flush === 'function') {
        flushAttempted = true
        await confirmFlush(flush, flushTimeoutMs)
        hostFlushed = true
      }
      throw error
    }
    if (summaryPersisted) {
      // The validated summary is safely in the sidecar. A failure before the
      // log append (or with no applied batch prefix) stays recoverable rather
      // than being converted into a retryable failure or lost summary.
      throw error
    }
    if (summaryValidated && !summaryFailureRetryable) {
      // Uncertain is only legal when the on-disk sidecar was genuinely
      // unreadable. A confirmed summary_started transaction is closed below as
      // retryable failed; a higher state is never downgraded.
      if (!summaryFailureUncertain) throw error
      if (transactionConfig !== undefined) {
        try {
          store.update(transactionConfig, sessionId, compactionId, {
            state: 'uncertain',
            error: errorText(error),
            reason: 'summary-produced-but-not-persisted',
            ...(landing === undefined ? {} : { landing }),
          })
        } catch {
          // The sidecar may itself be unavailable; the original error remains
          // and the persisted summary_started state still blocks duplicate work.
        }
      }
    } else {
      // Close the log lock first, confirm that close through the host, and only
      // then record the terminal failed sidecar. If either step is uncertain,
      // leave the transaction pending so recovery can safely close it again.
      let hasStart = landed.start !== undefined
      if (!closed && hasStart && landed.end === undefined) {
        try {
          session.append('compaction/end', { ...lifecycle, error: errorText(error) })
          closed = true
        } catch {
          // Leave the unmatched start and pending sidecar for recovery.
        }
      }
      if (transactionConfig !== undefined) {
        if (hasStart) {
          if (!closed && landed.end === undefined) {
            throw persistenceUncertain(
              'context-curator: the failure close marker could not be appended; recovery remains pending',
              error,
            )
          }
          if (typeof flush !== 'function') {
            throw persistenceUncertain(
              'context-curator: no host flush is available to confirm the failure close marker',
              error,
            )
          }
          if (!hostFlushed) {
            try {
              await confirmFlush(flush, flushTimeoutMs)
              hostFlushed = true
            } catch (flushError) {
              throw secondaryFlushFailure(error, flushError)
            }
          }
          try {
            store.update(transactionConfig, sessionId, compactionId, {
              state: 'failed',
              error: errorText(error),
              failedAt: new Date().toISOString(),
              closeFlushedAt: new Date().toISOString(),
              ...(landing === undefined ? {} : { landing }),
            })
          } catch (storeError) {
            // The close marker is already durable and flushed; only the
            // terminal sidecar write failed. Recovery re-reads the log, so keep
            // the original failure and report the secondary one as a warning.
            secondaryWarnings.push({
              code: storeError?.code ?? 'CURATION_FAILED_STATE_NOT_RECORDED',
              message: 'context-curator: the failed transaction state could not be recorded; '
                + `recovery will reconcile it from the log: ${storeError instanceof Error ? storeError.message : String(storeError)}`,
            })
          }
        } else {
          try {
            store.update(transactionConfig, sessionId, compactionId, {
              state: 'failed',
              error: errorText(error),
              failedAt: new Date().toISOString(),
              ...(landing === undefined ? {} : { landing }),
            })
          } catch (storeError) {
            secondaryWarnings.push({
              code: storeError?.code ?? 'CURATION_FAILED_STATE_NOT_RECORDED',
              message: 'context-curator: the failed transaction state could not be recorded: '
                + (storeError instanceof Error ? storeError.message : String(storeError)),
            })
          }
        }
        collectPruneWarnings(transactionConfig, sessionId)
      }
    }
    if (owner === null) {
      if (error instanceof ManualCompactionError) throw withWarnings(error)
      if (stage === 'commit') {
        throw withWarnings(new ManualCompactionError('commit', 'manual compaction did not commit cleanly', { cause: error }))
      }
      if (error instanceof SurfaceChangedError) {
        throw withWarnings(new ManualCompactionError('changed', 'the compacted history changed during manual compaction', { cause: error }))
      }
      throw withWarnings(new ManualCompactionError('summary', 'manual compaction could not produce a smaller summary', { cause: error }))
    }
    throw withWarnings(error)
  }
}
