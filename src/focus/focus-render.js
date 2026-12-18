/**
 * Pure rendering for the tail focus card. Kept dependency-free so it can be
 * unit-tested without the Harness runtime.
 */

/** Normalize control characters so one untrusted field stays on one line. */
function singleLine(value) {
  return String(value).replaceAll(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()
}

/** One-line target for a tool call, used by the post-checkpoint resume card. */
export function actionTarget(args) {
  if (args === null || typeof args !== 'object') return ''
  if (typeof args.file_path === 'string') return args.file_path
  if (typeof args.command === 'string') return args.command.replaceAll(/\s+/g, ' ').slice(0, 60)
  if (typeof args.pattern === 'string') return args.pattern
  if (typeof args.job_id === 'string') return `job ${args.job_id}`
  if (typeof args.code === 'string') {
    // PTC run_code scripts carry no file_path; show the paths they touch, or
    // their first line, so the resume card is not three bare tool names.
    const paths = [...new Set(args.code.match(/[\w./\\-]+\.(?:js|mjs|cjs|json|md)/g) ?? [])].slice(0, 2)
    if (paths.length > 0) return paths.join(', ').slice(0, 70)
    const line = args.code.split('\n').map(part => part.trim()).find(part => part.length > 0) ?? ''
    return line.slice(0, 60)
  }
  return ''
}

/** Fold one todo item into a stable marker line. */
export function todoLine(todo) {
  const status = todo?.status === 'completed' ? 'x' : todo?.status === 'in_progress' ? '~' : ' '
  const content = typeof todo?.content === 'string' ? singleLine(todo.content) : ''
  return `- [${status}] ${content}`
}

/** Truncate by Unicode code point so a surrogate pair cannot be split. */
function clipPoints(text, max) {
  const points = [...text]
  return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`
}

/** Clip a user instruction without losing its beginning. */
export function clipInstruction(text, max = 200) {
  const single = String(text).replaceAll(/\s+/g, ' ').trim()
  return clipPoints(single, max)
}

/**
 * Render the card, dropping the least important lines first when over budget.
 * @param state - collected goal, todos, files, and last instruction.
 * @param maxChars - hard character budget.
 * @returns the section text, or an empty string when nothing is worth showing.
 */
export function renderFocus(state, maxChars) {
  const lines = []
  if (state.goal !== null && state.goal !== undefined) {
    const phase = state.goal.phase === undefined ? '' : ` (${state.goal.phase})`
    lines.push(`Current goal: ${singleLine(state.goal.objective)}${phase}`)
  }
  if (Array.isArray(state.todos) && state.todos.length > 0) {
    // "Open todos" must not be crowded out by completed items.
    const open = state.todos.filter(todo => todo?.status !== 'completed')
    if (open.length > 0) {
      lines.push('Open todos:')
      for (const todo of open.slice(0, 8)) lines.push(todoLine(todo))
    }
  }
  const unfinished = Array.isArray(state.unfinished)
    ? state.unfinished.filter(item => typeof item === 'string' && item.length > 0)
    : []
  const unfinishedText = new Set(unfinished)
  const recent = Array.isArray(state.resume)
    ? state.resume.filter(item => !unfinishedText.has(item))
    : []
  if (recent.length > 0) {
    lines.push('Recent actions:')
    for (const item of recent.slice(-3)) lines.push(`- ${singleLine(item)}`)
  }
  if (unfinished.length > 0) {
    lines.push('Unfinished actions:')
    for (const item of unfinished.slice(0, 8)) lines.push(`- ${singleLine(item)}`)
    if (unfinished.length > 8) lines.push(`- (+${unfinished.length - 8} more unfinished actions)`)
  }
  if (typeof state.lastInstruction === 'string' && state.lastInstruction.length > 0) {
    lines.push(`Last user instruction: ${singleLine(state.lastInstruction)}`)
  }
  if (Array.isArray(state.files) && state.files.length > 0) {
    lines.push('Recently touched: ' + state.files.slice(0, 6)
      .map(file => `${singleLine(file.path)} (${singleLine(file.op)})`).join(', '))
  }
  if (lines.length === 0) return ''
  if (Number.isSafeInteger(state.asOf) && state.asOf >= 0) {
    lines.unshift(`Focus projection through event ${state.asOf}.`)
  }

  let text = lines.join('\n')
  if (text.length <= maxChars) return text
  // Drop the least important tail (the file list) before clipping text; the
  // last user instruction and the resume actions stay longer.
  while (lines.length > 1 && lines.join('\n').length > maxChars) lines.pop()
  text = lines.join('\n')
  return clipPoints(text, maxChars)
}
