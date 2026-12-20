/**
 * Current focus for the model.
 *
 * The projection is folded from committed log events. Tool calls are pending
 * until their result settles successfully; failed, cancelled, and unfinished
 * calls never change todos or files. A checkpoint is not a reason to freeze
 * the card: later actions remain visible immediately.
 */

import { SessionSeq } from '@deepseek-ai/dsh-session'
import { createHash } from 'node:crypto'
import { parseArgs } from '../compaction/evidence.js'
import { projectContent } from '../memory/memory.js'
import { actionTarget, clipInstruction, renderFocus } from './focus-render.js'
import { FOCUS_SNAPSHOT_LIMITS, isValidFocusSnapshot, readFocusSnapshot } from './focus-store.js'

export const FOCUS_OPTIONS = Object.freeze({
  order: 230,
  maxChars: 1600,
  includeGoal: true,
  includeTodos: true,
  includeRecentFiles: true,
  includeLastInstruction: true,
  includeResume: true,
})

/** Weak per-session projections: no ended session is retained by the plugin. */
const PROJECTIONS = new WeakMap()
/** Last stable runtime-context text for each session, never authored into the log. */
const EMISSIONS = new WeakMap()
const MAX_RECENT_ACTIONS = FOCUS_SNAPSHOT_LIMITS.recentActions
const MAX_PENDING = FOCUS_SNAPSHOT_LIMITS.pending
const MAX_INTERRUPTED = FOCUS_SNAPSHOT_LIMITS.interrupted
const MAX_TODO_ITEMS = FOCUS_SNAPSHOT_LIMITS.todos

function objectArgs(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
  return parseArgs(value)
}

function newProjection() {
  return {
    cursor: 0,
    recentActions: [],
    pending: new Map(),
    interruptedActions: [],
    files: [],
    todos: null,
    lastInstruction: null,
    instructionActive: false,
  }
}

function eventAt(session, seq) {
  try {
    return session.eventAt(SessionSeq(seq))
  } catch {
    return undefined
  }
}

function pendingKey(source, callId) {
  return `${source}:${callId}`
}

function todoPlan(args) {
  if (!Array.isArray(args?.todos)) return null
  return args.todos.slice(0, MAX_TODO_ITEMS).map(todo => ({
    content: clipInstruction(typeof todo?.content === 'string' ? todo.content : '', 300),
    status: typeof todo?.status === 'string' ? todo.status.slice(0, 24) : 'open',
  }))
}

function addAction(projection, source, seq, callId, name, rawArgs) {
  // The persisted snapshot only accepts actions with a non-empty call id, so an
  // id-less dispatch is dropped here instead of poisoning the whole focus cache
  // with a file its own validator will reject on restore.
  if (typeof callId !== 'string' || callId.length === 0) return
  const args = objectArgs(rawArgs)
  const filePath = args !== null && typeof args.file_path === 'string'
    && (name === 'read' || name === 'edit' || name === 'write')
    ? args.file_path.slice(0, 1024)
    : null
  const action = {
    source,
    seq,
    callId,
    name,
    target: actionTarget(args).slice(0, 240),
    status: 'pending',
    filePath,
    todoPlan: name === 'todo_write' ? todoPlan(args) : null,
  }
  projection.recentActions.push(action)
  if (projection.recentActions.length > MAX_RECENT_ACTIONS) projection.recentActions.shift()
  projection.pending.set(pendingKey(source, callId), action)
  // An abandoned call must not keep an unbounded argument snapshot alive.
  while (projection.pending.size > MAX_PENDING) {
    const oldest = projection.pending.keys().next().value
    projection.pending.delete(oldest)
  }
}

function settleAction(projection, source, callId, isError) {
  if (typeof callId !== 'string' || callId.length === 0) return
  const key = pendingKey(source, callId)
  const action = projection.pending.get(key)
  if (action === undefined) return
  projection.pending.delete(key)
  action.status = isError === true ? 'error' : 'ok'
  if (action.status !== 'ok') return
  if (action.name === 'todo_write' && action.todoPlan !== null) {
    projection.todos = action.todoPlan
  }
  if (action.filePath !== null) {
    projection.files = [
      { path: action.filePath, op: action.name },
      ...projection.files.filter(file => file.path !== action.filePath),
    ].slice(0, 6)
  }
}

function interruptPending(projection) {
  for (const action of projection.pending.values()) {
    action.status = 'interrupted'
    if (!projection.interruptedActions.includes(action)) {
      projection.interruptedActions.push(action)
    }
  }
  if (projection.interruptedActions.length > MAX_INTERRUPTED) {
    projection.interruptedActions.splice(0, projection.interruptedActions.length - MAX_INTERRUPTED)
  }
  projection.pending.clear()
}

function formatActions(actions) {
  return actions.map(action => {
    const target = action.target.length > 0 ? ` ${action.target}` : ''
    const status = action.status === 'ok' ? '' : ` (${action.status})`
    return `${action.name}${target}${status}`
  })
}

/** Fold only newly appended events into the session's projection. */
function updateProjection(session) {
  let projection = PROJECTIONS.get(session)
  if (projection === undefined) {
    projection = newProjection()
    PROJECTIONS.set(session, projection)
  }
  const end = Number(session.seq)
  for (let seq = projection.cursor; seq < end; seq += 1) {
    const event = eventAt(session, seq)
    // Never advance past an event that could not be read. It may be available
    // on the next projection and skipping it would silently lose a directive
    // or the result that settles a pending tool call.
    if (event === undefined) break
    if (event.type === 'turn/end' || event.type === 'session/end-seed') {
      interruptPending(projection)
      projection.instructionActive = false
      projection.cursor = seq + 1
      continue
    }
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      const text = projectContent(event.data.content)
      if (text.trim().length > 0) projection.lastInstruction = clipInstruction(text)
      projection.instructionActive = true
      projection.cursor = seq + 1
      continue
    }
    if (event.type === 'tool/ptc-dispatch-start') {
      addAction(
        projection,
        'ptc',
        seq,
        event.data?.subCallId,
        typeof event.data?.name === 'string' ? event.data.name : 'tool',
        event.data?.arguments,
      )
      projection.cursor = seq + 1
      continue
    }
    if (event.type === 'tool/ptc-dispatch') {
      settleAction(projection, 'ptc', event.data?.subCallId, event.data?.isError === true)
      projection.cursor = seq + 1
      continue
    }
    if (event.type === 'tool/call') {
      addAction(
        projection,
        'direct',
        seq,
        event.data?.callId,
        typeof event.data?.name === 'string' ? event.data.name : 'tool',
        event.data?.arguments,
      )
      projection.cursor = seq + 1
      continue
    }
    if (event.type === 'tool/result') {
      const message = event.data?.message
      const callId = message?.toolCallId ?? message?.source?.callId
      settleAction(projection, 'direct', callId, message?.isError === true)
    }
    projection.cursor = seq + 1
  }
  return projection
}

function tailDigest(session, cursor) {
  if (cursor === 0) return createHash('sha256').update('empty').digest('hex')
  const event = eventAt(session, cursor - 1)
  if (event === undefined) return null
  try {
    return createHash('sha256').update(JSON.stringify({
      seq: event.seq,
      type: event.type,
      data: event.data,
    })).digest('hex')
  } catch {
    return null
  }
}

/** Serialisable, log-positioned cache of the focus projection. */
export function captureFocusSnapshot(session) {
  const projection = updateProjection(session)
  const digest = tailDigest(session, projection.cursor)
  if (digest === null) return null
  return {
    version: 1,
    cursor: projection.cursor,
    tailDigest: digest,
    recentActions: projection.recentActions,
    pending: [...projection.pending.entries()].map(([key, action]) => ({ key, action })),
    interruptedActions: projection.interruptedActions,
    files: projection.files,
    todos: projection.todos,
    lastInstruction: projection.lastInstruction,
  }
}

/** Install a snapshot only when it still names the same committed log point. */
export function restoreFocusSnapshot(session, snapshot) {
  // Validate every field before touching PROJECTIONS: a malformed cache must
  // be a clean miss so the caller replays the committed log, never a poisoned
  // projection that renders once and then disappears.
  if (!isValidFocusSnapshot(snapshot, { strict: true })) return false
  const cursor = snapshot.cursor
  if (cursor > Number(session.seq)) return false
  if (snapshot.tailDigest !== tailDigest(session, cursor)) return false
  const pending = new Map()
  for (const entry of snapshot.pending) {
    pending.set(entry.key, entry.action)
  }
  const recentActions = snapshot.recentActions.map(action => {
    const key = pendingKey(action.source, action.callId)
    return pending.get(key) ?? action
  })
  PROJECTIONS.set(session, {
    cursor,
    recentActions,
    pending,
    interruptedActions: snapshot.interruptedActions ?? [],
    files: snapshot.files,
    todos: snapshot.todos ?? null,
    lastInstruction: snapshot.lastInstruction ?? null,
    // A persisted snapshot does not record an in-flight turn. The first render
    // after restoration still emits the current instruction; this flag only
    // decides whether a later user message should replace the cached card.
    instructionActive: false,
  })
  return true
}

function currentState(ctx, agent, projection, options) {
  const state = {
    asOf: Math.max(0, projection.cursor - 1),
    goal: null,
    todos: [],
    files: [],
    lastInstruction: null,
    resume: [],
    unfinished: [],
  }
  if (options.includeGoal) {
    try {
      const goals = ctx.get?.('goals')
      const goal = goals?.get?.(agent)
      if (goal !== undefined && goal !== null && goal.phase !== 'complete') {
        state.goal = { objective: goal.objective, phase: goal.phase }
      }
    } catch {
      // A live goal read is best-effort; the log-derived state stays valid.
    }
  }
  if (options.includeResume) state.resume = formatActions(projection.recentActions)
  if (options.includeResume) {
    const unfinished = []
    const seen = new Set()
    const add = action => {
      if (action === null || typeof action !== 'object') return
      if (action.status !== 'pending' && action.status !== 'interrupted') return
      const key = `${action.source}\u0000${action.seq}\u0000${action.callId}`
      if (seen.has(key)) return
      seen.add(key)
      unfinished.push(action)
    }
    for (const action of projection.pending.values()) add(action)
    for (const action of projection.interruptedActions) add(action)
    for (const action of projection.recentActions) add(action)
    unfinished.sort((left, right) => Number(left.seq ?? 0) - Number(right.seq ?? 0))
    state.unfinished = formatActions(unfinished)
  }
  if (options.includeLastInstruction) state.lastInstruction = projection.lastInstruction
  if (options.includeTodos && projection.todos !== null) state.todos = projection.todos
  if (options.includeRecentFiles) state.files = projection.files
  return state
}

/**
 * Return the focus text for the current committed state. `asOf` names the
 * newest event folded into the log-derived fields.
 */
export function focusAnchorText(ctx, agent, options, config = undefined) {
  const live = liveFocus(ctx, agent, options, config)
  return live === undefined ? '' : renderFocus(live.state, options.maxChars)
}

function liveFocus(ctx, agent, options, config) {
  const session = agent?.session
  if (!session) return undefined
  if (!PROJECTIONS.has(session) && config !== undefined) {
    try {
      const snapshot = readFocusSnapshot(config, session)
      if (snapshot !== null) restoreFocusSnapshot(session, snapshot)
    } catch {
      // A cache miss or unreadable cache falls back to committed log replay.
    }
  }
  const projection = updateProjection(session)
  const state = currentState(ctx, agent, projection, options)
  return { session, projection, state }
}

function surfaceBoundary(session) {
  const generation = session?.surface?.replaceGeneration
  return Number.isSafeInteger(generation) && generation >= 0 ? generation : 0
}

/**
 * Stable runtime-context text for the focus card.
 *
 * DSH rewrites the whole runtime-context snapshot whenever any section text
 * differs, so ordinary tool traffic (asOf advancing, recent actions and
 * touched files changing) must not change this string. The emitted card is
 * recomputed only when durable task state changes — goal, todos, unfinished
 * actions, or the real user instruction of the active turn — and when the
 * host replaces the context surface (a compaction or clearing boundary).
 * The refreshed card still includes the latest recent work and files as an
 * anchor for the new surface.
 */
export function focusRuntimeText(ctx, agent, options, config = undefined) {
  const live = liveFocus(ctx, agent, options, config)
  if (live === undefined) return ''
  const { session, projection, state } = live
  const cached = EMISSIONS.get(session)
  // A user message from a turn that finished without another model step must
  // not refresh the card retrospectively at the start of the next turn. Carry
  // the last emitted instruction until a new active-turn instruction arrives.
  const instruction = projection.instructionActive === true
    ? state.lastInstruction
    : (cached?.instruction ?? null)
  const key = JSON.stringify([
    state.goal,
    state.todos,
    state.unfinished,
    instruction,
    surfaceBoundary(session),
    options,
  ])
  if (cached !== undefined && cached.key === key) return cached.text
  const text = renderFocus(state, options.maxChars)
  EMISSIONS.set(session, { key, text, instruction })
  return text
}

/** Register the focus card as runtime context for the lifetime of `ctx`. */
export function registerFocus(ctx, configOrProvider, accept = () => true) {
  const read = typeof configOrProvider === 'function' ? configOrProvider : () => configOrProvider
  try {
    const systemPrompt = ctx.get?.('systemPrompt') ?? ctx.systemPrompt
    if (systemPrompt === undefined || typeof systemPrompt.context !== 'function') {
      throw new Error('the scoped systemPrompt service is unavailable')
    }
    return systemPrompt.context({
      name: 'curator:focus',
      order: FOCUS_OPTIONS.order,
      text: (assembled) => {
        try {
          const agent = assembled?.agent
          if (!agent?.session || accept(agent) === false) return ''
          const current = read()
          if (!current.focus.enabled) {
            EMISSIONS.delete(agent.session)
            return ''
          }
          return focusRuntimeText(ctx, agent, FOCUS_OPTIONS, current)
        } catch {
          return ''
        }
      },
    })
  } catch (error) {
    ctx.logger?.warn?.(
      `[context-curator] focus card unavailable: ${error instanceof Error ? error.message : String(error)}`,
    )
    return () => {}
  }
}
