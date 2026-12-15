/**
 * Tail focus anchor.
 *
 * The card is a checkpoint-epoch snapshot, not a live status panel. Runtime
 * context is append-only, so re-rendering it on every file or todo change used
 * to leave every old snapshot in the transcript. The projection below is
 * updated incrementally, but its rendered text is frozen until the next
 * successful checkpoint (or an explicit display-setting change).
 */

import { SessionSeq } from '@deepseek-ai/dsh-session'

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
import { parseArgs } from './evidence.js'
import { actionTarget, clipInstruction, renderFocus } from './focus-render.js'

/** Weak per-session projections: no ended session is retained by the plugin. */
const PROJECTIONS = new WeakMap()

/** Dispatch arguments are objects; direct tool-call arguments are JSON strings. */
function objectArgs(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
  return parseArgs(value)
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

function newProjection() {
  return {
    cursor: 0,
    epochSeq: -1,
    recentActions: [],
    resultErrors: new Map(),
    files: [],
    todos: null,
    lastInstruction: null,
    resumePtc: [],
    resumeDirect: [],
    hasPtcDispatch: false,
    anchor: null,
  }
}

function eventAt(session, seq) {
  try {
    return session.eventAt(SessionSeq(seq))
  } catch {
    return undefined
  }
}

function addAction(projection, source, seq, callId, name, rawArgs) {
  if (name === 'todo_write') {
    const args = objectArgs(rawArgs)
    if (args !== null && Array.isArray(args.todos)) projection.todos = args.todos
    return
  }
  const args = objectArgs(rawArgs)
  const action = { source, seq, callId, name, args }
  projection.recentActions.push(action)
  if (projection.recentActions.length > 24) projection.recentActions.shift()
  if (callId !== undefined) projection.resultErrors.set(callId, false)
  if (args !== null && typeof args.file_path === 'string'
    && (name === 'read' || name === 'edit' || name === 'write')) {
    projection.files = [
      { path: args.file_path, op: name },
      ...projection.files.filter(file => file.path !== args.file_path),
    ].slice(0, 6)
  }
}

function formatResume(actions, errors) {
  return actions.map(action => {
    const target = actionTarget(action.args)
    const error = errors.get(action.callId) === true ? ' (error)' : ''
    return `${action.name}${target.length > 0 ? ` ${target}` : ''}${error}`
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
    if (event.type === 'compaction/summary') {
      const eligible = projection.recentActions
      const ptc = eligible.filter(action => action.source === 'ptc').slice(-3)
      const direct = eligible.filter(action => action.source === 'direct').slice(-3)
      projection.resumePtc = formatResume(ptc, projection.resultErrors)
      projection.resumeDirect = formatResume(direct, projection.resultErrors)
      projection.epochSeq = Number(event.seq)
      // Calls before the checkpoint are now represented by the resume card and
      // the visible tail. A later compaction must only describe its own epoch.
      projection.recentActions = []
      projection.resultErrors = new Map()
      continue
    }
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      const text = textOf(event.data.content)
      if (text.trim().length > 0) projection.lastInstruction = clipInstruction(text)
      continue
    }
    if (event.type === 'tool/ptc-dispatch-start') {
      projection.hasPtcDispatch = true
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
      projection.hasPtcDispatch = true
      const callId = event.data?.subCallId
      if (callId !== undefined && projection.resultErrors.has(callId)) {
        projection.resultErrors.set(callId, event.data?.isError === true)
      }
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
      if (callId !== undefined && projection.resultErrors.has(callId)) {
        projection.resultErrors.set(callId, message?.isError === true)
      }
    }
  }
  projection.cursor = end
  return projection
}

function selectResume(projection, options) {
  if (options.includePtcDispatch !== false && projection.hasPtcDispatch
    && projection.resumePtc.length > 0) return projection.resumePtc
  return projection.resumeDirect
}

function currentState(ctx, agent, projection, options) {
  const state = { goal: null, todos: [], files: [], lastInstruction: null, resume: [] }
  if (options.includeGoal) {
    try {
      const goals = ctx.get?.('goals')
      const goal = goals?.get?.(agent)
      if (goal !== undefined && goal !== null && goal.phase !== 'complete') {
        state.goal = { objective: goal.objective, phase: goal.phase }
      }
    } catch {
      // A goal read is best-effort.
    }
  }
  if (options.includeResume) state.resume = selectResume(projection, options)
  if (options.includeLastInstruction) state.lastInstruction = projection.lastInstruction
  if (options.includeTodos && projection.todos !== null) state.todos = projection.todos
  if (options.includeRecentFiles) state.files = projection.files
  return state
}

function anchorKey(projection, options) {
  return [
    projection.epochSeq,
    options.maxChars,
    options.includeGoal === true,
    options.includeTodos === true,
    options.includeRecentFiles === true,
    options.includeLastInstruction === true,
    options.includeResume !== false,
    options.includePtcDispatch !== false,
  ].join('|')
}

/**
 * Return the frozen focus text for the current checkpoint epoch. The first
 * call scans the session once; later calls fold only appended events.
 */
export function focusAnchorText(ctx, agent, options) {
  const session = agent?.session
  if (!session) return ''
  const projection = updateProjection(session)
  const key = anchorKey(projection, options)
  // An empty first render is not an anchor. At the start of a turn the loop
  // assembles before the claimed user message is appended to the session; if
  // that empty result were frozen, the epoch would never get a useful card.
  if (projection.anchor?.key !== key || projection.anchor.text.length === 0) {
    const state = currentState(ctx, agent, projection, options)
    projection.anchor = { key, state, text: renderFocus(state, options.maxChars) }
  }
  return projection.anchor.text
}

/**
 * Compatibility entry point for consumers that need the structured anchor
 * state. It follows the same epoch freeze as the rendered card.
 */
export function collectFocusState(ctx, agent, options) {
  focusAnchorText(ctx, agent, options)
  return PROJECTIONS.get(agent.session)?.anchor?.state
    ?? { goal: null, todos: [], files: [], lastInstruction: null, resume: [] }
}

/**
 * Register the focus anchor as runtime context for the lifetime of `ctx`.
 * @param ctx - plugin context with the `systemPrompt` service.
 * @param configOrProvider - resolved config, or a function returning the
 *   current config so the settings row can change the card live.
 */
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
