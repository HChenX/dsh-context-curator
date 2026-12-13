/**
 * Tail focus card: a deterministic, low-noise reminder of the current goal,
 * open todos, recently touched files, and the user's latest instruction.
 *
 * It is registered as runtime context, so the loop appends it as a
 * `<system-reminder>` user message at the tail only when its rendered text
 * changes. Tail appends never invalidate the cached prefix.
 */

import { SessionSeq } from '@deepseek-ai/dsh-session'
import { parseArgs } from './evidence.js'
import { actionTarget, clipInstruction, renderFocus } from './focus-render.js'
import { isPtcSession } from './ptc.js'

/** Dispatch arguments are objects; direct tool-call arguments are JSON strings. */
function objectArgs(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
  return parseArgs(value)
}

/**
 * Start seq of the currently open turn, or null when no turn is open.
 * A user instruction may sit thousands of events behind the tail in a long
 * tool-heavy turn, so the focus card must not use a fixed small window for it.
 */
function currentTurnStartSeq(session) {
  for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'turn/end') return null
    if (event?.type === 'turn/start') return Number(event.seq)
  }
  return null
}

/**
 * Latest direct user instruction in one inclusive seq range, or null.
 * @param session - live session.
 * @param from - newest seq to inspect.
 * @param to - oldest seq to inspect.
 */
function findUserInstruction(session, from, to) {
  for (let seq = from; seq >= to; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') continue
    const text = Array.isArray(event.data.content)
      ? event.data.content.filter(block => block?.type === 'text').map(block => block.text).join('')
      : ''
    if (text.trim().length > 0) return clipInstruction(text)
  }
  return null
}

/**
 * Latest direct user instruction, scanning the whole open turn (falling back
 * to the previous turn when a continuation turn starts without a user message,
 * and to the recent window when no turn boundary is available).
 */
function lastUserInstruction(session) {
  const end = Number(session.seq) - 1
  const turnStart = currentTurnStartSeq(session)
  const floor = turnStart ?? Math.max(0, end - 600)
  const inTurn = findUserInstruction(session, end, floor)
  if (inTurn !== null || turnStart === null || turnStart === 0) return inTurn
  // Goal rounds and scheduled continuations can open a turn without a new user
  // message; the last user instruction then belongs to a previous turn.
  return findUserInstruction(session, turnStart - 1, 0)
}

/**
 * Collect focus state from the live session. The scan is bounded and
 * deterministic; every failure degrades to an empty card.
 * @param ctx - plugin context (optional `goals` service).
 * @param agent - the assembling agent.
 * @param options - which parts to include.
 * @returns the collected state.
 */
export function collectFocusState(ctx, agent, options) {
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

  const session = agent?.session
  if (!session) return state

  let todos = null
  let lastCompactionSeq = -1
  let lastFocusSeq = -1
  const files = []
  const seenPaths = new Set()
  const resultErrors = new Map()
  const recentActions = []
  const ptc = options.includePtcDispatch !== false && isPtcSession(session)
  const windowEvents = ptc ? (options.ptcWindowEvents ?? 1200) : 600
  const floor = Math.max(0, Number(session.seq) - windowEvents)

  for (let seq = Number(session.seq) - 1; seq >= floor; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) continue
    if (lastCompactionSeq < 0 && event.type === 'compaction/summary') lastCompactionSeq = Number(event.seq)
    if (lastFocusSeq < 0 && event.type === 'user/message'
      && event.data?.source?.kind === 'runtime-context'
      && (event.data.source.sections ?? []).some(section => section.name === 'curator:focus')) {
      lastFocusSeq = Number(event.seq)
    }
    if (event.type === 'tool/ptc-dispatch') {
      const subCallId = event.data?.subCallId
      if (subCallId !== undefined) resultErrors.set(subCallId, event.data?.isError === true)
      continue
    }
    if (ptc && event.type === 'tool/ptc-dispatch-start') {
      const name = event.data?.name
      const args = objectArgs(event.data?.arguments)
      if (recentActions.length < 3 && name !== 'todo_write') {
        recentActions.push({ callId: event.data?.subCallId, name, args, seq: Number(event.seq) })
      }
      if (todos === null && name === 'todo_write' && Array.isArray(args?.todos)) {
        todos = args.todos
      }
      if ((name === 'read' || name === 'edit' || name === 'write') && files.length < 6) {
        const path = args !== null && typeof args.file_path === 'string' ? args.file_path : null
        if (path !== null && !seenPaths.has(path)) {
          seenPaths.add(path)
          files.push({ path, op: name })
        }
      }
    }
    if (event.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId ?? event.data?.message?.source?.callId
      if (callId !== undefined) resultErrors.set(callId, event.data?.message?.isError === true)
    }
    if (event.type === 'tool/call') {
      const name = event.data?.name
      // Under PTC the only direct call is run_code; its inner calls are the
      // useful focus material. Do not let the wrapper crowd out those calls.
      if (ptc && name === 'run_code') continue
      if (recentActions.length < 3 && name !== 'todo_write') {
        recentActions.push({ callId: event.data.callId, name, args: parseArgs(event.data.arguments), seq: Number(event.seq) })
      }
      if (todos === null && name === 'todo_write') {
        const args = parseArgs(event.data.arguments)
        if (args !== null && Array.isArray(args.todos)) todos = args.todos
      }
      if ((name === 'read' || name === 'edit' || name === 'write') && files.length < 6) {
        const args = parseArgs(event.data.arguments)
        const path = args !== null && typeof args.file_path === 'string' ? args.file_path : null
        if (path !== null && !seenPaths.has(path)) {
          seenPaths.add(path)
          files.push({ path, op: name })
        }
      }
    }
  }

  // The card is emitted between the checkpoint and the next focus snapshot:
  // one resume card per compaction, listing what the session just did. Only
  // calls that landed before the checkpoint belong to it; a call appended
  // after the surface was replaced is already visible and must not be reported
  // as "resume".
  if (options.includeResume && lastCompactionSeq > lastFocusSeq) {
    state.resume = recentActions
      .filter(action => action.seq < lastCompactionSeq)
      .map((action) => {
        const target = actionTarget(action.args)
        const error = resultErrors.get(action.callId) === true ? ' (error)' : ''
        return `${action.name}${target.length > 0 ? ` ${target}` : ''}${error}`
      })
  }

  if (options.includeLastInstruction) state.lastInstruction = lastUserInstruction(session)
  if (options.includeTodos && todos !== null) state.todos = todos
  if (options.includeRecentFiles) state.files = files
  return state
}

/**
 * Register the focus card as runtime context for the lifetime of `ctx`.
 * @param ctx - plugin context with the `systemPrompt` service.
 * @param configOrProvider - resolved config, or a function returning the
 *   current config so the settings row can change the card live.
 */
export function registerFocus(ctx, configOrProvider) {
  const read = typeof configOrProvider === 'function' ? configOrProvider : () => configOrProvider
  const initial = read()
  ctx.systemPrompt.context({
    name: 'curator:focus',
    order: initial.focus.order,
    text: (assembled) => {
      try {
        const agent = assembled?.agent
        if (!agent?.session) return ''
        const current = read()
        if (!current.focus.enabled) return ''
        return renderFocus(collectFocusState(ctx, agent, current.focus), current.focus.maxChars)
      } catch {
        return ''
      }
    },
  })
}
