/**
 * Message retraction ("rewind"): an independent feature of the plugin.
 *
 * This module is deliberately independent of `src/compaction`: it shares no
 * code, state, configuration or event names with context compaction, and it
 * keeps working while compaction is disabled or has never run.
 *
 * DSH session logs are append-only, so a retracted message cannot be erased
 * from an existing log. Instead the retraction creates a `rewind` child
 * session whose inherited prefix ends at the clean boundary before the turn
 * (or step, or message) that carried the clicked user message, and archives
 * the source in the background once it has settled. The child therefore never
 * contained the retracted message, the replies after it, or any compaction
 * checkpoint produced after it: nothing can remain in the model context
 * because it was never copied.
 *
 * The browser reaches this module through the registered `curator-rewind`
 * session command because that is the supported Client-callable Host entry
 * point for a plain plugin. The command is an implementation detail of the
 * button; it is not exposed as an agent tool.
 */

import { randomUUID } from 'node:crypto'
import { Service } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'

/** Session command that carries the client's retraction request. */
export const REWIND_COMMAND = 'curator-rewind'
/** Prefix that marks a successful command result as a JSON rewind receipt. */
export const REWIND_RESULT_PREFIX = 'curator-rewind:'

/**
 * Message sources that identify a human prompt. Injected context, tool
 * approvals, compaction checkpoints and subagent traffic use other kinds and
 * are never retractable through the message action.
 */
export const HUMAN_MESSAGE_SOURCES = Object.freeze(['user', 'user-rpc'])

/** How long a cancelled turn may take to settle before the retraction gives up. */
export const STOP_WAIT_MS = 20_000

/** A retraction failure with a stable machine-readable reason. */
export class RewindError extends Error {
  /**
   * @param code - stable failure code shown to the client.
   * @param message - human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'RewindError'
    this.code = code
  }
}

/**
 * Whether one session event is a durable human prompt that may be retracted.
 * @param event - a session log event.
 * @returns true when the event is an appended human user/message.
 */
export function isRetractableMessage(event) {
  return event?.type === 'user/message'
    && event.surfaceOp === 'append'
    && event.data?.role === 'user'
    && HUMAN_MESSAGE_SOURCES.includes(event.data?.source?.kind)
}

/**
 * Find the appended human message carrying one durable message id.
 * @param events - the source session's complete log in sequence order.
 * @param messageId - durable identity of the clicked message.
 * @returns the matching event, or undefined.
 */
export function findRetractableMessage(events, messageId) {
  if (typeof messageId !== 'string' || messageId.length === 0 || !Array.isArray(events)) return undefined
  return events.find(event => event?.data?.id === messageId && isRetractableMessage(event))
}

/**
 * Locate the last event of one type strictly before a sequence number.
 * @param events - complete log in sequence order.
 * @param type - event type to find.
 * @param seq - exclusive upper bound.
 * @returns the nearest preceding event of that type, or undefined.
 */
function lastEventBefore(events, type, seq) {
  for (let index = Math.min(seq - 1, events.length - 1); index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === type) return event
  }
  return undefined
}

/**
 * Choose the inclusive cut that leaves the session as it was before the
 * clicked message was sent.
 *
 * A human message is appended inside a step, after that step's system prompt
 * and injected context. Cutting directly before the message would keep those
 * records of the retracted turn, so the cut is moved to the start of the
 * message's own step — or to the start of its turn when this is the turn's
 * first step. The one exception is a step that claimed several human messages
 * (queued input plus steering): an earlier message of the same step must stay,
 * so the cut then lands directly before the clicked message and the fork
 * closers balance the open step.
 *
 * @param events - complete log in sequence order.
 * @param target - the retracted user/message event.
 * @returns the inclusive cut sequence, or -1 when nothing precedes it.
 */
export function cutForMessage(events, target) {
  const stepStart = lastEventBefore(events, 'step/start', target.seq)
  if (stepStart === undefined) return target.seq - 1
  const earlierHumanInStep = events.some(event => event?.seq > stepStart.seq
    && event.seq < target.seq && isRetractableMessage(event))
  if (earlierHumanInStep) return target.seq - 1
  const turnStart = lastEventBefore(events, 'turn/start', stepStart.seq)
  if (stepStart.data?.step === 1 && turnStart !== undefined) return turnStart.seq - 1
  return stepStart.seq - 1
}

/**
 * Plan the cut for retracting one message.
 * @param events - the source session's complete log in sequence order.
 * @param messageId - durable identity of the clicked message.
 * @returns the target event and the inclusive cut sequence.
 * @throws {RewindError} when the message is missing, not a human prompt, is
 *   the first message of the session, or the log is not contiguous at the cut.
 */
export function planRewind(events, messageId) {
  const list = Array.isArray(events) ? events : []
  const target = findRetractableMessage(list, messageId)
  if (target === undefined) {
    const exists = list.some(event => event?.data?.id === messageId)
    if (exists) {
      throw new RewindError('not-a-user-message', 'only your own messages can be retracted')
    }
    throw new RewindError('message-not-found', `message "${String(messageId)}" is not in this session`)
  }
  const hasEarlierHuman = list.some(event => event?.seq < target.seq && isRetractableMessage(event))
  if (!hasEarlierHuman) {
    throw new RewindError('no-prefix', 'the first message of a session cannot be retracted')
  }
  const cutSeq = cutForMessage(list, target)
  if (!Number.isSafeInteger(cutSeq)) throw new RewindError('no-prefix', 'the message has no earlier history to rewind to')
  if (cutSeq < 0) throw new RewindError('no-prefix', 'the message has no earlier history to rewind to')
  if (list[cutSeq]?.seq !== cutSeq) {
    throw new RewindError('log-not-contiguous', 'the session log is not contiguous at the cut')
  }
  return { target, cutSeq }
}

/**
 * Recover one human message as it was submitted, before agent pre-step hooks
 * rewrote it for the model. A session reference becomes a plain label in the
 * message appended for the step, while the inbox insert keeps the canonical
 * mention text. Falls back to the appended message when no inbox copy exists.
 * @param events - the source session's complete log in sequence order.
 * @param target - the appended user/message event.
 * @returns the submitted message, or the target itself.
 */
export function submittedMessage(events, target) {
  const id = target?.data?.id
  if (typeof id !== 'string' || id.length === 0 || !Array.isArray(events)) return target
  let submitted
  for (const event of events) {
    if (event?.seq >= target.seq) break
    if (event?.type !== 'agent/inbox/spliced') continue
    const inserted = event.data?.inserted
    if (!Array.isArray(inserted)) continue
    for (const message of inserted) {
      if (message?.id === id) submitted = message
    }
  }
  return submitted ?? target
}

/**
 * Extract the plain text of a user/message. Quotes are stored as Markdown
 * blockquotes and references as their serialized model text; both are part of
 * this text and are re-recognised by the client's draft reconstructor.
 * @param event - a durable user/message event.
 * @returns the concatenated text parts.
 */
export function messageText(event) {
  const content = event?.data?.content ?? event?.content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n')
}

/**
 * List the durable attachments a user/message carried, in content order.
 * @param event - a durable user/message event.
 * @returns image and file attachment descriptors with their durable references.
 */
export function messageAttachments(event) {
  const content = event?.data?.content ?? event?.content
  if (!Array.isArray(content)) return []
  const attachments = []
  for (const part of content) {
    if (part?.type === 'image' && part.attachment !== undefined) {
      attachments.push({ kind: 'image', attachment: part.attachment })
    } else if (part?.type === 'file' && part.attachment !== undefined) {
      attachments.push({ kind: 'file', attachment: part.attachment })
    }
  }
  return attachments
}

/**
 * Read a stored file attachment completely into one Buffer.
 * @param store - the Host attachment store.
 * @param ref - durable file reference.
 * @param signal - optional cancellation.
 * @returns the exact stored bytes.
 */
export async function readStoredFile(store, ref, signal) {
  if (typeof store?.readFileStream !== 'function') {
    throw new Error('file attachment reads are unavailable on this host')
  }
  const chunks = []
  let length = 0
  for await (const chunk of store.readFileStream(ref, signal)) {
    const bytes = Buffer.from(chunk)
    chunks.push(bytes)
    length += bytes.length
  }
  return Buffer.concat(chunks, length)
}

/**
 * Race one promise against a deadline without leaving a timer behind.
 * @param promise - work to wait for.
 * @param ms - deadline in milliseconds.
 * @param onTimeout - builds the failure raised at the deadline.
 * @returns the promise's value.
 */
function withDeadline(promise, ms, onTimeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(onTimeout()) }, ms)
    timer.unref?.()
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

/** Parse the client-supplied message id from a command's raw input. */
export function parseMessageId(rawInput) {
  return typeof rawInput === 'string' ? rawInput.trim() : ''
}

/** Decode a successful command result's JSON receipt; undefined for anything else. */
export function decodeRewindReceipt(text) {
  if (typeof text !== 'string' || !text.startsWith(REWIND_RESULT_PREFIX)) return undefined
  try {
    const value = JSON.parse(text.slice(REWIND_RESULT_PREFIX.length))
    if (value === null || typeof value !== 'object') return undefined
    if (typeof value.sessionId !== 'string' || typeof value.sourceSessionId !== 'string') return undefined
    return value
  } catch {
    return undefined
  }
}

/**
 * Host service behind the per-message retraction action.
 *
 * It owns no persistent state: every retraction is a single transaction over
 * the live source Agent and the session registry. A source session with a
 * retraction already in flight rejects a concurrent request instead of
 * forking it twice.
 */
export class CuratorRewind extends Service {
  static inject = []

  /** @param ctx - the Host root context. */
  constructor(ctx) {
    super(ctx, 'curatorRewind')
    /** @type {Set<string>} sources with an in-flight retraction. */
    this._inFlight = new Set()
    /** Deadline for a cancelled turn to settle; exposed for tests. */
    this._stopWaitMs = STOP_WAIT_MS
  }

  /** Register the session command that carries client requests. */
  async [Service.init]() {
    this.ctx.inject(['commands'], (scope) => {
      scope.effect(() => scope.commands.register({
        definitionId: 'hchenx/dsh-context-curator/rewind',
        name: REWIND_COMMAND,
        description: 'Retract a user message: stop the turn, fork the conversation without it, and return its text to the composer',
        input: { hint: '<messageId>' },
        recordInput: false,
        handler: ({ agent, rawInput, signal }) => this._handleCommand(agent, rawInput, signal),
      }), 'context-curator: rewind command')
    })
  }

  /**
   * Command handler. Failures are returned as error results so the caller
   * keeps its draft; unexpected errors are reported with their message.
   * @param agent - the live agent the command was executed on.
   * @param rawInput - the message id typed after the command name.
   * @param signal - the request's abort signal.
   * @returns a command result whose text is the receipt or the failure.
   */
  async _handleCommand(agent, rawInput, signal) {
    const messageId = parseMessageId(rawInput)
    if (messageId.length === 0) {
      return { kind: 'error', text: 'rewind: message-not-found: messageId is required' }
    }
    try {
      const receipt = await this.retract({ agent, messageId, signal })
      return { kind: 'success', text: REWIND_RESULT_PREFIX + JSON.stringify(receipt) }
    } catch (error) {
      if (error instanceof RewindError) {
        this._warn(`retraction refused (${error.code}): ${error.message}`)
        return { kind: 'error', text: `rewind: ${error.code}: ${error.message}` }
      }
      const message = error instanceof Error ? error.message : String(error)
      this._warn(`retraction failed: ${message}`)
      return { kind: 'error', text: `rewind: internal: ${message}` }
    }
  }

  /**
   * Retract one durable user message of a live session.
   *
   * Order: validate the target, cancel the source (aborting running work and
   * dropping pending inbox), fork a `rewind` child from the clean prefix
   * before the target's turn or step, publish it through the Agent registry
   * with the source's preset and model, clear any input the inherited prefix
   * still queued, attach it to the source's Workspace, read the restore
   * payload (message text and attachments), then return the receipt. A failed
   * step before the child is published leaves the source active and visible.
   *
   * Waiting for the cancelled source to settle and archiving it are NOT on
   * this path: the prefix before the target is already complete when the
   * cancel is issued, so the child can be forked at once. The teardown of the
   * old turn and the workspace write run behind the receipt, which keeps the
   * click-to-switch time short.
   *
   * @param request.agent - live source agent.
   * @param request.messageId - durable id of the clicked user message.
   * @param request.signal - optional cancellation of the retraction.
   * @returns the receipt naming the new child session and its restore payload.
   * @throws {RewindError} on any refusal or failed step.
   */
  async retract({ agent, messageId, signal }) {
    const ctx = this.ctx
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string') throw new RewindError('not-live', 'the session is not live')
    if (this._inFlight.has(sessionId)) {
      throw new RewindError('retract-in-progress', 'another retraction is already running for this session')
    }
    this._inFlight.add(sessionId)
    try {
      const sessionQuery = ctx.get?.('sessionQuery') ?? ctx.sessionQuery
      if (typeof sessionQuery?.observeSession !== 'function') {
        throw new RewindError('unsupported-host', 'this DSH host does not provide session observation')
      }
      const first = await sessionQuery.observeSession(sessionId)
      try {
        if (first.header?.origin === 'subagent') {
          throw new RewindError('subagent-not-supported', 'messages of a subagent session cannot be retracted')
        }
        planRewind(first.events, messageId)
      } finally {
        releaseObservation(first)
      }
      if (signal?.aborted) throw new RewindError('aborted', 'the retraction was cancelled')

      // Stop the source and drop queued work. A retraction invalidates
      // everything after the target, including prompts still waiting to run.
      // Do not wait for the cancelled agent to settle here: the child is
      // forked from the prefix before the target, which no longer changes, and
      // waiting for the old turn's teardown was the largest part of the click
      // latency. Settlement and archiving are scheduled after the receipt.
      agent.cancel({ kind: 'user' }, { keepInbox: false })

      const observed = await sessionQuery.observeSession(sessionId)
      try {
        const { target, cutSeq } = planRewind(observed.events, messageId)
        if (observed.header?.origin === 'subagent') {
          throw new RewindError('subagent-not-supported', 'messages of a subagent session cannot be retracted')
        }
        const agents = ctx.get?.('agents') ?? ctx.agents
        if (typeof agents?.createFromData !== 'function' || typeof observed.data?.fork !== 'function') {
          throw new RewindError('unsupported-host', 'this DSH host cannot fork a session')
        }
        const composition = await this._compositionFor(agent, observed)
        let agentOptions
        try {
          agentOptions = agent.model?.current?.()
        } catch { /* fall back to the default route */ }
        if (agentOptions === undefined || typeof agentOptions.provider !== 'string' || typeof agentOptions.model !== 'string') {
          const fallback = ctx.get?.('agentDefaultModel')?.currentSelection?.()
          agentOptions = fallback === undefined
            ? undefined
            : {
              provider: fallback.provider,
              model: fallback.model,
              ...(fallback.reasoningEffort === undefined ? {} : { reasoningEffort: fallback.reasoningEffort }),
            }
        }
        const childId = `session-${randomUUID()}`
        let childData
        try {
          childData = await observed.data.fork(childId, {
            at: cutSeq,
            meta: {
              origin: 'rewind',
              parentSession: sessionId,
              ...(composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset }),
            },
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          throw new RewindError('fork-failed', message)
        }
        let handle
        try {
          handle = await agents.createFromData(childData, {
            mode: 'create',
            ...(agentOptions === undefined ? {} : { agentOptions }),
            setup: composition.setup,
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          throw new RewindError('publish-failed', `the rewind child "${childId}" was forked but could not be started: ${message}`)
        }
        // The inherited prefix may still hold messages queued after the
        // retracted one. They belong to the retracted suffix, so drop them
        // from the child's inbox before anyone can wake it.
        try {
          handle?.agent?.inbox?.clear?.()
        } catch (error) {
          this._warn(`could not clear the rewind child inbox: ${error instanceof Error ? error.message : String(error)}`)
        }

        const attach = await this._attachToWorkspace(sessionId, childId)
        if (attach !== undefined) {
          throw new RewindError('workspace-attach-failed', `the rewind child "${childId}" was created but could not be attached: ${attach}`)
        }
        const restore = await this._restorePayload(ctx, submittedMessage(observed.events, target), signal)
        this._settleThenArchive(agent, sessionId)
        return Object.freeze({
          kind: 'rewind',
          sessionId: childId,
          sourceSessionId: sessionId,
          messageId,
          cutSeq,
          restore,
        })
      } finally {
        releaseObservation(observed)
      }
    } catch (error) {
      if (error instanceof RewindError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new RewindError('internal', message)
    } finally {
      this._inFlight.delete(sessionId)
    }
  }

  /**
   * Wait for the cancelled source to settle, then archive it. Runs behind
   * the retraction receipt so neither the teardown of the old turn nor the
   * Workspace write delays the client's switch to the child. Failure is only
   * logged: the retraction already succeeded and the source merely stays
   * listed when archiving is refused.
   * @param agent - the cancelled source agent.
   * @param sourceId - source session id.
   */
  _settleThenArchive(agent, sourceId) {
    let settled
    try {
      settled = Promise.resolve(agent.whenIdle())
    } catch (error) {
      settled = Promise.reject(error)
    }
    withDeadline(settled, this._stopWaitMs, () =>
      new RewindError('stop-timeout', 'the cancelled source did not settle before archiving'))
      .catch(error => {
        this._warn(`source did not settle before archive: ${error instanceof Error ? error.message : String(error)}`)
      })
      .then(() => this._archiveSource(sourceId))
      .catch(error => {
        this._warn(`source archive failed after the retraction: ${error instanceof Error ? error.message : String(error)}`)
      })
  }

  /** Log one non-fatal cleanup warning when the Host exposes a logger. */
  _warn(message) {
    try { this.ctx.logger?.warn?.(`context-curator rewind: ${message}`) } catch { /* logging is best-effort */ }
  }

  /**
   * Build what the client needs to put the retracted message back into its
   * composer: its durable text and its attachments. Image bytes are read by
   * the client through the new session; verbatim file bytes travel in the
   * receipt because the client has no other read path for them.
   * @param ctx - Host context carrying the attachment store.
   * @param target - the retracted message as it was submitted.
   * @param signal - request cancellation for file reads.
   * @returns `{ text, attachments }`; a failed file read is marked on its entry.
   */
  async _restorePayload(ctx, target, signal) {
    const store = ctx.get?.('attachments') ?? ctx.attachments
    const attachments = []
    for (const item of messageAttachments(target)) {
      if (item.kind !== 'file') {
        attachments.push(item)
        continue
      }
      try {
        const bytes = await readStoredFile(store, item.attachment, signal)
        attachments.push({ ...item, dataBase64: bytes.toString('base64') })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        attachments.push({ ...item, error: message })
      }
    }
    return { text: messageText(target), attachments }
  }

  /**
   * Resolve the source's agent preset and the setup callback that mounts it.
   * Mirrors the Web controller's composition so the child gets the same
   * tools and prompt as its source would have on resume.
   * @param agent - the live source agent.
   * @param observed - the source session observation carrying its projections.
   * @returns preset identity (when known) and the setup callback.
   */
  async _compositionFor(agent, observed) {
    const presets = this.ctx.get?.('agentPresets') ?? this.ctx.agentPresets
    let setup = (agentCtx) => { installModelSelection(agentCtx) }
    if (typeof presets?.resolve !== 'function' || typeof presets?.mount !== 'function') {
      return { setup }
    }
    try {
      let requested
      try {
        requested = presets.presetForSession?.(agent.session) ?? observed.projections?.values?.agentPreset
      } catch {
        requested = observed.projections?.values?.agentPreset
      }
      const resolved = await presets.resolve(requested ?? undefined)
      const presetId = resolved?.id
      if (typeof presetId === 'string') {
        setup = async (agentCtx) => {
          installModelSelection(agentCtx)
          await presets.mount(agentCtx, presetId)
        }
        return { agentPreset: presetId, setup }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this._warn(`preset composition fell back to defaults: ${message}`)
      return { setup: (agentCtx) => { installModelSelection(agentCtx) } }
    }
    return { setup }
  }

  /**
   * Attach the new child to the Workspace that lists the source.
   * @param sourceId - source session id.
   * @param childId - new rewind child id.
   * @returns undefined on success or when no Workspace lists the source,
   *   otherwise the failure message.
   */
  async _attachToWorkspace(sourceId, childId) {
    const registry = this.ctx.get?.('workspaceRegistry') ?? this.ctx.workspaceRegistry
    if (typeof registry?.list !== 'function') return undefined
    let workspace
    try {
      workspace = registry.list().find(candidate => Array.isArray(candidate.sessionIds) && candidate.sessionIds.includes(sourceId))
    } catch {
      return undefined
    }
    if (workspace === undefined || typeof workspace.attachSession !== 'function') return undefined
    try {
      await workspace.attachSession(childId)
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  /**
   * Archive the source so it leaves the active conversation list. Archiving
   * with `stopActivity` also stops work the source still owns (jobs, schedules,
   * subagents). Runs after the receipt has been returned; failure is logged
   * and never undoes the retraction.
   * @param sourceId - source session id.
   * @returns whether the Host archived the source.
   */
  async _archiveSource(sourceId) {
    const registry = this.ctx.get?.('workspaceRegistry') ?? this.ctx.workspaceRegistry
    if (typeof registry?.archiveSession !== 'function') return false
    try {
      await registry.archiveSession(sourceId, { stopActivity: true })
      return true
    } catch (error) {
      this._warn(`source archive failed after the retraction: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }
}

/**
 * Release a Session observation through whichever disposer it exposes.
 * @param observation - the observation to release.
 */
function releaseObservation(observation) {
  try {
    if (typeof observation?.[Symbol.dispose] === 'function') observation[Symbol.dispose]()
    else if (typeof observation?.dispose === 'function') observation.dispose()
  } catch { /* releasing is best-effort */ }
}

export default CuratorRewind
