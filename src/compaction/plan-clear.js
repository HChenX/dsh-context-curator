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
  // A budget below 2 cannot hold the ellipsis plus any path character, and
  // `slice(-(max - 1))` would become `slice(-0)` and return the whole path.
  // Non-finite budgets are clamped the same way so the result is always a
  // shortening of a longer input.
  const requested = Number(max)
  const budget = Number.isFinite(requested) ? Math.max(2, Math.trunc(requested)) : 2
  const normalized = path.replaceAll('\\', '/')
  if (normalized.length <= budget) return normalized
  return `…${normalized.slice(-(budget - 1))}`
}

/** Canonical JSON for duplicate detection: sorted keys, no whitespace. */
export function stableKey(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableKey(value[key])}`).join(',')}}`
}

/**
 * Workspace identity of one call. Relative paths resolve against the call-time
 * working directory and execution host, so results from different workspaces
 * are never interchangeable even when their raw arguments look identical.
 * Results without workspace metadata share the conservative `unknown` group.
 */
function workspaceKey(result) {
  return stableKey([
    typeof result.host === 'string' && result.host.length > 0 ? result.host : null,
    typeof result.cwd === 'string' && result.cwd.length > 0 ? result.cwd : null,
  ])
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

/** Poll-like tools whose successive results are not interchangeable snapshots. */
const NON_REPLACEABLE_POLL_TOOLS = new Set(['job_output', 'schedule_list'])

/**
 * Plan replacements for one stable surface snapshot.
 * @param input.results - eligible tool results in surface order:
 *   `{ seq, callId, name, args, chars, isError, hasNonText, turn }`.
 * @param input.rules - `{ minResultChars, maxReplacementsPerPass, staleRead,
 *   duplicateCalls, stalePolls, excludeTools, duplicateTools, pollTools }`.
 * @param input.currentTurn - the open turn number, or null when unknown.
 * @returns all replacements in surface order, each strictly smaller than its
 *   source. The caller prices them and applies the per-pass cap only after the
 *   independent saving floors have authorized a category.
 */
export function planClear(input) {
  const { results, rules } = input
  const currentTurn = input.currentTurn ?? null
  const excluded = new Set(rules.excludeTools ?? [])
  const duplicateTools = new Set(rules.duplicateTools ?? [])
  const pollTools = new Set(rules.pollTools ?? [])
  const candidates = new Map()

  /**
   * A result can only supersede an earlier one when it is itself usable: a
   * failed or non-text call did not replace the earlier information, so
   * tombstoning the earlier result would lose the only usable copy.
   */
  const successful = (result) => result.isError !== true && result.hasNonText !== true

  /**
   * DSH reads are bounded windows, even without explicit pagination arguments.
   * A missing limit means the host default and is not comparable to an
   * explicit numeric limit; only the same file + window replaces an old read.
   */
  const readWindow = (result) => {
    const args = result.args
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return null
    return {
      offset: args.offset === undefined ? 1 : args.offset,
      limit: args.limit === undefined ? null : args.limit,
    }
  }
  const sameReadWindow = (left, right) => {
    const a = readWindow(left)
    const b = readWindow(right)
    return a !== null && b !== null && a.offset === b.offset && a.limit === b.limit
  }

  const eligible = (result) => (
    successful(result)
    && result.chars >= rules.minResultChars
    && !excluded.has(result.name)
    // A result without turn metadata cannot be proven older than the open
    // turn. Clearing is destructive, so keep it unless no turn is open at all.
    && (currentTurn === null || (result.turn !== null && result.turn < currentTurn))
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

  // 1. An older read of a path is superseded by a later edit/write of it, or
  // by a later successful read of the same bounded window. A different
  // offset/limit covers different information and must not supersede it.
  if (rules.staleRead) {
    const byPath = new Map()
    for (const result of results) {
      if (!successful(result)) continue
      const path = result.args !== null && typeof result.args.file_path === 'string'
        ? result.args.file_path
        : null
      if (path === null) continue
      const kind = result.name === 'read'
        ? 'read'
        : result.name === 'edit' || result.name === 'write' ? result.name : null
      if (kind === null) continue
      // The same relative path in another workspace (or on another host) is a
      // different file: only results from the same workspace may supersede it.
      const key = `${workspaceKey(result)}\u0000${path}`
      if (!byPath.has(key)) byPath.set(key, { path, operations: [] })
      byPath.get(key).operations.push({ result, kind })
    }
    for (const { path, operations } of byPath.values()) {
      for (let index = 0; index < operations.length - 1; index += 1) {
        const { result, kind } = operations[index]
        if (kind !== 'read') continue
        const next = operations
          .slice(index + 1)
          .find(operation => operation.kind !== 'read' || sameReadWindow(result, operation.result))
        if (next === undefined) continue
        add(
          result,
          'superseded-read',
          `[context-curator] older read of ${shortPath(path)} (seq ${result.seq}) `
          + `superseded by later ${next.kind} at seq ${next.result.seq}; re-read the file if needed.`,
        )
      }
    }
  }

  // 2. Identical read-only calls: keep the latest successful result, collapse
  // the rest. A later failed duplicate did not produce a replacement value.
  if (rules.duplicateCalls) {
    const groups = new Map()
    for (const result of results) {
      if (!successful(result)) continue
      if (!duplicateTools.has(result.name) || result.args === null) continue
      // Identical arguments do not make a read-only call duplicate when the
      // call-time workspace changed: grep/glob and relative reads search
      // different trees on the other side of a workspace-root/change.
      const key = `${result.name}\u0000${workspaceKey(result)}\u0000${stableKey(result.args)}`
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

  // 3. PTC exposes only run_code; its inner reads are log-only and never enter
  // context. The clearable unit is an older outer run_code result whose program
  // is an identical, fully successful read-only program. Keep the newest
  // result; a mixed, failed, pure-computation, or single program is never
  // touched.
  if (rules.ptcDuplicatePrograms) {
    const groups = new Map()
    for (const result of results) {
      if (!successful(result)) continue
      if (result.name !== 'run_code' || result.ptc?.readOnly !== true) continue
      const code = typeof result.ptc.code === 'string' && result.ptc.code.length > 0
        ? result.ptc.code
        : null
      if (code === null) continue
      // Identical code is not identical evidence: the program may also depend
      // on time, randomness or external state, and read tools may return a new
      // value after a write. Only a same-code, same-result later run can make
      // the older result redundant.
      if (typeof result.resultKey !== 'string' || result.resultKey.length === 0) continue
      const key = `${workspaceKey(result)}\u0000${code}\u0000${result.resultKey}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(result)
    }
    for (const group of groups.values()) {
      for (let index = 0; index < group.length - 1; index += 1) {
        const result = group[index]
        const latest = group[group.length - 1]
        add(
          result,
          'duplicate-ptc-program',
          `[context-curator] earlier read-only PTC program (seq ${result.seq}) `
          + `repeated at seq ${latest.seq}; latest run_code result retained.`,
        )
      }
    }
  }

  // 4. Snapshot polling tools: only the newest successful output of the same
  // target can still be current. A failed poll did not produce a new value, so
  // it must not supersede an earlier successful one. Incremental stream reads
  // and filter/paged lists are never interchangeable snapshots, even if a
  // caller accidentally lists them here.
  if (rules.stalePolls) {
    const groups = new Map()
    for (const result of results) {
      if (!successful(result)) continue
      if (!pollTools.has(result.name)) continue
      if (NON_REPLACEABLE_POLL_TOOLS.has(result.name)) continue
      const key = `${result.name}\u0000${workspaceKey(result)}\u0000${pollTarget(result)}`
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

  return [...candidates.values()].sort((left, right) => left.seq - right.seq)
}
