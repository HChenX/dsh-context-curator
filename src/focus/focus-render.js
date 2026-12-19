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

/**
 * Truncate by Unicode code point so a surrogate pair cannot be split.
 * A non-positive or non-finite budget yields '' (never a negative slice).
 */
function clipPoints(text, max) {
  if (typeof max !== 'number' || Number.isNaN(max) || max <= 0) return ''
  if (max === Infinity) return text
  const limit = Math.floor(max)
  if (limit <= 0) return ''
  const points = [...text]
  if (points.length <= limit) return text
  if (limit === 1) return '…'
  return `${points.slice(0, limit - 1).join('')}…`
}

/** Clip a user instruction without losing its beginning. */
export function clipInstruction(text, max = 200) {
  const single = String(text).replaceAll(/\s+/g, ' ').trim()
  return clipPoints(single, max)
}

/**
 * Clip rendered text to a UTF-16 code-unit budget without splitting a
 * surrogate pair. Used only when even one-character fields do not fit.
 */
function clipToBudget(text, maxChars) {
  let clipped = clipPoints(text, maxChars)
  while (clipped.length > maxChars && [...clipped].length > 1) {
    clipped = clipPoints(clipped, [...clipped].length - 1)
  }
  return clipped
}

/**
 * Render the card within a hard character budget.
 *
 * Over-budget cards are repaired by first clipping long field values (goal,
 * todo items, resume/unfinished actions, last instruction, touched files)
 * fairly: every value keeps at least one character and the largest values
 * lose the most. Whole sections are never popped from the tail while a
 * bounded form still fits, so a long goal cannot push out todos, unfinished
 * actions or the last user instruction. Only when even one-character fields
 * exceed the budget are optional sections omitted, in order: touched files,
 * recent actions, then the goal. The result is always at most maxChars
 * UTF-16 code units, and '' when maxChars <= 0.
 * @param state - collected goal, todos, files, and last instruction.
 * @param maxChars - hard character budget.
 * @returns the section text, or an empty string when nothing is worth showing.
 */
export function renderFocus(state, maxChars = 1600) {
  const budget = typeof maxChars === 'number' && !Number.isNaN(maxChars) ? maxChars : 1600
  if (budget <= 0) return ''
  const parts = []
  const fixed = (text, group = null) => parts.push({ fixed: text, group })
  const field = (prefix, value, suffix = '', group = null) => parts.push({ prefix, value, suffix, group })
  if (state.goal !== null && state.goal !== undefined) {
    const phase = state.goal.phase === undefined ? '' : ` (${clipPoints(singleLine(state.goal.phase), 40)})`
    field('Current goal: ', singleLine(state.goal.objective), phase, 'goal')
  }
  if (Array.isArray(state.todos) && state.todos.length > 0) {
    // "Open todos" must not be crowded out by completed items.
    const open = state.todos.filter(todo => todo?.status !== 'completed')
    if (open.length > 0) {
      const shown = open.slice(0, 8)
      fixed('Open todos:', 'todos')
      for (const todo of shown) {
        const status = todo?.status === 'completed' ? 'x' : todo?.status === 'in_progress' ? '~' : ' '
        field(`- [${status}] `, typeof todo?.content === 'string' ? singleLine(todo.content) : '', '', 'todos')
      }
      if (open.length > shown.length) fixed(`- (+${open.length - shown.length} more open todos)`, 'todos')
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
    fixed('Recent actions:', 'recent')
    for (const item of recent.slice(-3)) field('- ', singleLine(item), '', 'recent')
  }
  if (unfinished.length > 0) {
    fixed('Unfinished actions:', 'unfinished')
    for (const item of unfinished.slice(0, 8)) field('- ', singleLine(item), '', 'unfinished')
    if (unfinished.length > 8) fixed(`- (+${unfinished.length - 8} more unfinished actions)`, 'unfinished')
  }
  if (typeof state.lastInstruction === 'string' && state.lastInstruction.length > 0) {
    field('Last user instruction: ', singleLine(state.lastInstruction), '', 'instruction')
  }
  if (Array.isArray(state.files) && state.files.length > 0) {
    const files = state.files.slice(0, 6)
      .map(file => `${singleLine(file?.path ?? '')} (${singleLine(file?.op ?? '')})`).join(', ')
    field('Recently touched: ', files, '', 'files')
  }
  if (parts.length === 0) return ''
  if (Number.isSafeInteger(state.asOf) && state.asOf >= 0) {
    parts.unshift({ fixed: `Focus projection through event ${state.asOf}.`, group: null })
  }

  const render = (cap, dropped) => parts
    .filter(part => part.group === null || !dropped.has(part.group))
    .map(part => (part.fixed !== undefined
      ? part.fixed
      : `${part.prefix}${clipPoints(part.value, cap)}${part.suffix}`))
    .join('\n')

  const dropped = new Set()
  const full = render(Infinity, dropped)
  if (budget === Infinity || full.length <= budget) return full

  // Even one-character fields can be too large for a tiny budget. Give up
  // optional sections in reverse importance order, never popping the tail.
  let base = render(1, dropped)
  for (const group of ['files', 'recent', 'goal']) {
    if (base.length <= budget) break
    dropped.add(group)
    base = render(1, dropped)
  }
  if (base.length > budget) return clipToBudget(base, budget)

  // Fair bounded clipping: binary-search the largest per-field character cap
  // that keeps every remaining section (and its short values) in the budget.
  let high = 1
  for (const part of parts) {
    if (part.fixed === undefined) high = Math.max(high, [...part.value].length)
  }
  let low = 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (render(middle, dropped).length <= budget) low = middle
    else high = middle - 1
  }
  return render(low, dropped)
}
