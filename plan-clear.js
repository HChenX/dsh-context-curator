/**
 * Pure planning for the deterministic clearing pass.
 *
 * The planner never mutates a session: it receives a snapshot of the current
 * tool results plus their parsed arguments and returns the exact replacements
 * worth applying. The caller prices the plan and decides whether the saving
 * justifies the cache cost of rewriting the surface (see `clear-apply.js`).
 */

/** Keep a path readable inside a tombstone without letting it dominate. */
export function shortPath(path, max = 60) {
  if (typeof path !== 'string') return 'unknown path'
  const normalized = path.replaceAll('\\', '/')
  if (normalized.length <= max) return normalized
  return `…${normalized.slice(-(max - 1))}`
}

/** Canonical JSON for duplicate detection: sorted keys, no whitespace. */
export function stableKey(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableKey(value[key])}`).join(',')}}`
}

/** Build one tombstone that is always shorter than the text it replaces. */
function tombstone(text, charsBefore) {
  const points = [...String(text)]
  if (points.length < charsBefore) return points.join('')
  return points.slice(0, Math.max(0, charsBefore - 1)).join('')
}

/** Discriminating argument that separates one job/schedule from another. */
function pollTarget(result) {
  const args = result.args
  if (args !== null && typeof args === 'object') {
    for (const key of ['job_id', 'id', 'schedule_id', 'session_id']) {
      const value = args[key]
      if (typeof value === 'string' && value.length > 0) return value
    }
  }
  return ''
}

/**
 * Plan replacements for one stable surface snapshot.
 * @param input.results - eligible tool results in surface order:
 *   `{ seq, callId, name, args, chars, isError, hasNonText, turn }`.
 * @param input.rules - `{ minResultChars, maxReplacementsPerPass, staleRead,
 *   duplicateCalls, stalePolls, excludeTools, duplicateTools, pollTools }`.
 * @param input.currentTurn - the open turn number, or null when unknown.
 * @returns replacements in surface order, each strictly smaller than its source.
 */
export function planClear(input) {
  const { results, rules } = input
  const currentTurn = input.currentTurn ?? null
  const excluded = new Set(rules.excludeTools ?? [])
  const duplicateTools = new Set(rules.duplicateTools ?? [])
  const pollTools = new Set(rules.pollTools ?? [])
  const candidates = new Map()

  const eligible = (result) => (
    !result.isError
    && !result.hasNonText
    && result.chars >= rules.minResultChars
    && !excluded.has(result.name)
    && (currentTurn === null || result.turn === null || result.turn < currentTurn)
  )

  const add = (result, reason, text) => {
    if (candidates.has(result.seq)) return
    if (!eligible(result)) return
    if (typeof text !== 'string' || text.length === 0) return
    const replacement = tombstone(text, result.chars)
    if ([...replacement].length >= result.chars) return
    candidates.set(result.seq, {
      seq: result.seq,
      callId: result.callId,
      reason,
      replacement,
      charsBefore: result.chars,
    })
  }

  // 1. An older read of a path is superseded by any later read/edit/write of it.
  if (rules.staleRead) {
    const byPath = new Map()
    for (const result of results) {
      const path = result.args !== null && typeof result.args.file_path === 'string'
        ? result.args.file_path
        : null
      if (path === null) continue
      const kind = result.name === 'read'
        ? 'read'
        : result.name === 'edit' || result.name === 'write' ? result.name : null
      if (kind === null) continue
      if (!byPath.has(path)) byPath.set(path, [])
      byPath.get(path).push({ result, kind })
    }
    for (const [path, operations] of byPath) {
      for (let index = 0; index < operations.length - 1; index += 1) {
        const { result, kind } = operations[index]
        if (kind !== 'read') continue
        const next = operations[index + 1]
        add(
          result,
          'superseded-read',
          `[context-curator] older read of ${shortPath(path)} (seq ${result.seq}) `
          + `superseded by later ${next.kind} at seq ${next.result.seq}; re-read the file if needed.`,
        )
      }
    }
  }

  // 2. Identical read-only calls: keep the latest result, collapse the rest.
  if (rules.duplicateCalls) {
    const groups = new Map()
    for (const result of results) {
      if (!duplicateTools.has(result.name) || result.args === null) continue
      const key = `${result.name}\u0000${stableKey(result.args)}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(result)
    }
    for (const group of groups.values()) {
      for (let index = 0; index < group.length - 1; index += 1) {
        const result = group[index]
        const latest = group[group.length - 1]
        add(
          result,
          'duplicate-call',
          `[context-curator] duplicate ${result.name} call (seq ${result.seq}); `
          + `latest result at seq ${latest.seq}.`,
        )
      }
    }
  }

  // 3. Polling tools: only the newest output of the same target can still be
  // current. Grouping by name alone would tombstone a different job's only
  // output and cite that other job as "latest".
  if (rules.stalePolls) {
    const groups = new Map()
    for (const result of results) {
      if (!pollTools.has(result.name)) continue
      const key = `${result.name}\u0000${pollTarget(result)}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(result)
    }
    for (const [key, group] of groups) {
      const name = key.slice(0, key.indexOf('\u0000'))
      for (let index = 0; index < group.length - 1; index += 1) {
        const result = group[index]
        const latest = group[group.length - 1]
        add(
          result,
          'stale-poll',
          `[context-curator] stale ${name} output (seq ${result.seq}); latest at seq ${latest.seq}.`,
        )
      }
    }
  }

  return [...candidates.values()]
    .sort((left, right) => left.seq - right.seq)
    .slice(0, rules.maxReplacementsPerPass ?? Number.POSITIVE_INFINITY)
}
