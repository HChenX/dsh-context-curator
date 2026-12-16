/**
 * Current focus for the model.
 *
 * The projection is folded from committed log events. Tool calls are pending
 * until their result settles successfully; failed, cancelled, and unfinished
 * calls never change todos or files. A checkpoint is not a reason to freeze
 * the card: later actions remain visible immediately.
 */

import { SessionSeq } from '@deepseek-ai/dsh-session'
import { parseArgs } from './evidence.js'
import { projectContent } from './memory.js'
import { actionTarget, clipInstruction, renderFocus } from './focus-render.js'

export const FOCUS_OPTIONS = Object.freeze({
  order: 230,
  maxChars: 1600,
  includeGoal: true,
  includeTodos: true,
  includeRecentFiles: true,
  includeLastInstruction: true,
  includeResume: true,
  includePtcDispatch: true,
})

/** Weak per-session projections: no ended session is retained by the plugin. */
const PROJECTIONS = new WeakMap()
const MAX_RECENT_ACTIONS = 24
const MAX_PENDING = 256
const MAX_TODO_ITEMS = 50

function objectArgs(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
  return parseArgs(value)
}

function newProjection() {
  return {
    cursor: 0,
    recentActions: [],
    pending: new Map(),
    files: [],
    todos: null,
    lastInstruction: null,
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
  if (typeof callId === 'string' && callId.length > 0) {
    projection.pending.set(pendingKey(source, callId), action)
    // An abandoned call must not keep an unbounded argument snapshot alive.
    while (projection.pending.size > MAX_PENDING) {
      const oldest = projection.pending.keys().next().value
      projection.pending.delete(oldest)
    }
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
    if (event === undefined) continue
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      const text = projectContent(event.data.content)
      if (text.trim().length > 0) projection.lastInstruction = clipInstruction(text)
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
      continue
    }
    if (event.type === 'tool/ptc-dispatch') {
      settleAction(projection, 'ptc', event.data?.subCallId, event.data?.isError === true)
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
      continue
    }
    if (event.type === 'tool/result') {
      const message = event.data?.message
      const callId = message?.toolCallId ?? message?.source?.callId
      settleAction(projection, 'direct', callId, message?.isError === true)
    }
  }
  projection.cursor = end
  return projection
}

function currentState(ctx, agent, projection, options) {
  const state = {
    asOf: Math.max(0, projection.cursor - 1),
    goal: null,
    todos: [],
    files: [],
    lastInstruction: null,
    resume: [],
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
  if (options.includeLastInstruction) state.lastInstruction = projection.lastInstruction
  if (options.includeTodos && projection.todos !== null) state.todos = projection.todos
  if (options.includeRecentFiles) state.files = projection.files
  return state
}

/**
 * Return the focus text for the current committed state. `asOf` names the
 * newest event folded into the log-derived fields.
 */
export function focusAnchorText(ctx, agent, options) {
  const session = agent?.session
  if (!session) return ''
  const projection = updateProjection(session)
  const state = currentState(ctx, agent, projection, options)
  return renderFocus(state, options.maxChars)
}

/** Compatibility entry point for consumers needing the structured state. */
export function collectFocusState(ctx, agent, options) {
  const projection = updateProjection(agent.session)
  return currentState(ctx, agent, projection, options)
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
          if (!current.focus.enabled) return ''
          return focusAnchorText(ctx, agent, FOCUS_OPTIONS)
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
