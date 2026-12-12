/**
 * Pure rendering for the tail focus card. Kept dependency-free so it can be
 * unit-tested without the Harness runtime.
 */

/** Fold one todo item into a stable marker line. */
export function todoLine(todo) {
  const status = todo?.status === 'completed' ? 'x' : todo?.status === 'in_progress' ? '~' : ' '
  const content = typeof todo?.content === 'string' ? todo.content : ''
  return `- [${status}] ${content}`
}

/** Clip a user instruction without losing its beginning. */
export function clipInstruction(text, max = 200) {
  const single = String(text).replaceAll(/\s+/g, ' ').trim()
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`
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
    lines.push(`Current goal: ${state.goal.objective}${phase}`)
  }
  if (Array.isArray(state.todos) && state.todos.length > 0) {
    lines.push('Open todos:')
    for (const todo of state.todos.slice(0, 8)) lines.push(todoLine(todo))
  }
  if (Array.isArray(state.resume) && state.resume.length > 0) {
    lines.push('Resume after checkpoint:')
    for (const item of state.resume.slice(0, 3)) lines.push(`- ${item}`)
  }
  if (typeof state.lastInstruction === 'string' && state.lastInstruction.length > 0) {
    lines.push(`Last user instruction: ${state.lastInstruction}`)
  }
  if (Array.isArray(state.files) && state.files.length > 0) {
    lines.push('Recently touched: ' + state.files.slice(0, 6).map(file => `${file.path} (${file.op})`).join(', '))
  }
  if (lines.length === 0) return ''

  let text = lines.join('\n')
  if (text.length <= maxChars) return text
  // Drop the least important tail (the file list) before clipping text; the
  // last user instruction and the resume actions stay longer.
  while (lines.length > 1 && lines.join('\n').length > maxChars) lines.pop()
  text = lines.join('\n')
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
}
