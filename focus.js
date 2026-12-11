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
import { clipInstruction, renderFocus } from './focus-render.js'

/** One-line target for a tool call, used by the post-checkpoint resume card. */
function actionTarget(args) {
  if (args === null) return ''
  if (typeof args.file_path === 'string') return args.file_path
  if (typeof args.command === 'string') return args.command.replaceAll(/\s+/g, ' ').slice(0, 60)
  if (typeof args.pattern === 'string') return args.pattern
  if (typeof args.job_id === 'string') return `job ${args.job_id}`
  return ''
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
      if (goal !== undefined && goal !== null) state.goal = { objective: goal.objective, phase: goal.phase }
    } catch {
      // A goal read is best-effort.
    }
  }

  const session = agent?.session
  if (!session) return state

  let lastInstruction = null
  let todos = null
  let lastCompactionSeq = -1
  let lastFocusSeq = -1
  const files = []
  const seenPaths = new Set()
  const resultErrors = new Map()
  const recentActions = []
  const floor = Math.max(0, Number(session.seq) - 600)

  for (let seq = Number(session.seq) - 1; seq >= floor; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) continue
    if (lastCompactionSeq < 0 && event.type === 'compaction/summary') lastCompactionSeq = Number(event.seq)
    if (lastFocusSeq < 0 && event.type === 'user/message'
      && event.data?.source?.kind === 'runtime-context'
      && (event.data.source.sections ?? []).some(section => section.name === 'curator:focus')) {
      lastFocusSeq = Number(event.seq)
    }
    if (lastInstruction === null && event.type === 'user/message'
      && event.data?.source?.kind === 'user') {
      const text = Array.isArray(event.data.content)
        ? event.data.content.filter(block => block?.type === 'text').map(block => block.text).join('')
        : ''
      if (text.trim().length > 0) lastInstruction = clipInstruction(text)
    }
    if (event.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId ?? event.data?.message?.source?.callId
      if (callId !== undefined) resultErrors.set(callId, event.data?.message?.isError === true)
    }
    if (event.type === 'tool/call') {
      const name = event.data?.name
      if (recentActions.length < 3 && name !== 'todo_write') {
        recentActions.push({ callId: event.data.callId, name, args: parseArgs(event.data.arguments) })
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
  // one resume card per compaction, listing what the session just did.
  if (options.includeResume && lastCompactionSeq > lastFocusSeq && recentActions.length > 0) {
    state.resume = recentActions.map((action) => {
      const target = actionTarget(action.args)
      const error = resultErrors.get(action.callId) === true ? ' (error)' : ''
      return `${action.name}${target.length > 0 ? ` ${target}` : ''}${error}`
    })
  }

  if (options.includeLastInstruction) state.lastInstruction = lastInstruction
  if (options.includeTodos && todos !== null) state.todos = todos
  if (options.includeRecentFiles) state.files = files
  return state
}

/**
 * Register the focus card as runtime context for the lifetime of `ctx`.
 * @param ctx - plugin context with the `systemPrompt` service.
 * @param config - resolved curator configuration.
 */
export function registerFocus(ctx, config) {
  ctx.systemPrompt.context({
    name: 'curator:focus',
    order: config.focus.order,
    text: (assembled) => {
      try {
        const agent = assembled?.agent
        if (!agent?.session) return ''
        return renderFocus(collectFocusState(ctx, agent, config.focus), config.focus.maxChars)
      } catch {
        return ''
      }
    },
  })
}
