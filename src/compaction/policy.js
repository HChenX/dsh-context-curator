/** Budget derivation and balanced span selection. */

export const SAFETY_RATIO = 0.05
/**
 * Upper bound for checkpoint framing and the memory authority preamble. The
 * reserve derived from it is a percentage of the target capped here, so this
 * constant is the maximum on large targets, not a minimum floor on small ones.
 */
export const CHECKPOINT_OVERHEAD_TOKENS = 256
export const DERIVED = Object.freeze({
  standardClear: 0.13,
  ptcClear: 0.007,
  summary: 0.08,
  memory: 0.03,
  evidence: 0.015,
})

/** Resolve the hard request envelope without requiring factor feasibility. */
export function resolveAdmission(info, header) {
  const contextWindow = info?.context?.contextWindow
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
    throw new Error(
      'context-curator: the routed model declares no context capacity; '
      + 'configure contextWindow on that adapter model',
    )
  }
  const reserved = header?.config?.maxTokens ?? info?.defaultMaxTokens ?? 0
  if (!Number.isSafeInteger(reserved) || reserved < 0) {
    throw new Error('context-curator: the routed output reservation must be a non-negative integer')
  }
  const safety = Math.floor(contextWindow * SAFETY_RATIO)
  const admission = contextWindow - reserved - safety
  if (admission <= 0) {
    throw new Error(
      `context-curator: a ${contextWindow}-token window minus ${reserved} reserved output and `
      + `${safety} safety margin leaves no working budget`,
    )
  }
  return { contextWindow, reserved, safety, admission }
}

/** Shared token budget used by runtime policy and settings validation. */
export function checkpointBudgetTokens(targetTokens, memoryEnabled) {
  const target = Number.isFinite(targetTokens) && targetTokens > 0 ? Math.floor(targetTokens) : 0
  const summaryTokens = Math.max(128, Math.floor(target * DERIVED.summary))
  const memoryTokens = Math.max(384, Math.floor(target * DERIVED.memory))
  // Reserve framing proportionally to the target, capped at the declared
  // worst case. The cap keeps large windows exact; the proportional share
  // keeps the reference-window budget (and the small synthetic windows used by
  // recovery tests) feasible instead of reserving a fixed 256-token cost that
  // can exceed the target itself.
  const checkpointOverheadTokens = Math.min(CHECKPOINT_OVERHEAD_TOKENS, Math.floor(target * 0.02))
  const checkpointReserveTokens = summaryTokens
    + (memoryEnabled === true ? memoryTokens : 0)
    + checkpointOverheadTokens
  return { summaryTokens, memoryTokens, checkpointOverheadTokens, checkpointReserveTokens }
}

/**
 * Convert model capacity and user factors into concrete token budgets.
 * @param config - factor config, optionally with a route override.
 * @param info - adapter model info.
 * @param header - latest durable request header.
 */
export function resolvePolicy(config, info, header) {
  const { contextWindow, reserved, safety, admission } = resolveAdmission(info, header)
  const pct = value => Math.floor(contextWindow * value / 100)
  const trigger = pct(config.triggerPercent)
  const target = pct(config.targetPercent)
  const retain = pct(config.retainPercent)
  const minShadowTokens = pct(config.minShadowPercent)
  if (target <= retain || trigger <= target) {
    throw new Error('context-curator: factor shares do not produce valid token budgets for this model')
  }
  if (trigger > admission) {
    throw new Error(
      `context-curator: triggerPercent ${config.triggerPercent}% of ${contextWindow} is ${trigger} tokens, `
      + `above the ${admission}-token admission budget after ${reserved} reserved output and ${safety} safety margin; `
      + 'lower triggerPercent or the request output reservation',
    )
  }
  if (minShadowTokens > trigger - target) {
    throw new Error(
      `context-curator: minShadowPercent ${config.minShadowPercent}% (${minShadowTokens} tokens) exceeds `
      + `the trigger-to-target gap (${trigger - target} tokens) for this model`,
    )
  }
  const budget = checkpointBudgetTokens(target, config.memory?.enabled === true)
  const { summaryTokens, memoryTokens, checkpointOverheadTokens, checkpointReserveTokens } = budget
  if (retain + checkpointReserveTokens > target) {
    throw new Error(
      `context-curator: retain budget ${retain} plus checkpoint budget ${checkpointReserveTokens} `
      + `exceeds target ${target}; raise targetPercent or lower retainPercent`,
    )
  }
  return Object.freeze({
    contextWindow,
    reserved,
    safety,
    available: admission,
    /** The request envelope's hard admission limit after output and safety reservations. */
    admission,
    /** Measured context reaching this percentage of the full window starts proactive curation. */
    trigger,
    /** Upper target for measured context after a checkpoint, including checkpoint content. */
    target,
    retain,
    minShadowTokens,
    minClearTokens: Math.max(1, Math.floor(trigger * DERIVED.standardClear)),
    ptcMinClearTokens: Math.max(1, Math.floor(trigger * DERIVED.ptcClear)),
    summaryTokens,
    memoryTokens,
    checkpointOverheadTokens,
    checkpointReserveTokens,
    evidenceTokens: Math.max(64, Math.floor(target * DERIVED.evidence)),
  })
}

/**
 * Choose a balanced span to shadow. The prefix mode keeps the newest work
 * (including the latest real user message) byte-for-byte and summarizes only
 * older history. When that prefix is too small, the interior mode keeps the
 * same protected message and recent tail in place and summarizes an older
 * middle span after the protected message.
 *
 * The newest tool result is always kept whole; older results are added only
 * while their priced total fits the retain budget. A protected latest real
 * user message is never part of a shadowed span.
 */
export function selectRange(input) {
  const { nodes, surface, systemHeadSeq, isBalancedBefore, retainTokens, minShadowTokens } = input
  if (nodes.length === 0 || surface.length === 0) return null
  if (nodes.length !== surface.length || nodes.some((node, index) => node.seq !== surface[index])) {
    throw new Error('context-curator: token-meter surface does not match the current session surface')
  }
  const firstIdx = systemHeadSeq !== null && surface[0] === systemHeadSeq ? 1 : 0
  const price = (from, to) => {
    let total = 0
    for (let index = from; index < to; index += 1) total += nodes[index].tokens
    return total
  }
  const totalTokens = price(0, nodes.length)

  const keepBoundary = (minimumTailTokens, clampToProtected = true) => {
    let accumulated = 0
    let boundary = nodes.length
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      accumulated += nodes[index].tokens
      boundary = index
      if (accumulated >= minimumTailTokens) break
    }

    if (typeof input.isToolResult === 'function') {
      // Tool results share the same total retention budget as the ordinary
      // recent tail. Pricing them against a separate bucket stacked two full
      // retain budgets in the tail and made the checkpoint overshoot its
      // target. The newest tool result is a protected block: it is always
      // kept whole, even when it alone exceeds the floor. Older results are
      // added only when the whole retained tail still fits the budget.
      let first = true
      for (let index = surface.length - 1; index >= firstIdx; index -= 1) {
        if (!input.isToolResult(surface[index])) continue
        if (first) {
          first = false
          boundary = Math.min(boundary, index)
          continue
        }
        if (price(index, nodes.length) > minimumTailTokens) break
        boundary = Math.min(boundary, index)
      }
    }

    if (clampToProtected && input.protectedIndex !== null && input.protectedIndex !== undefined) {
      const candidate = input.protectedIndex
      if (Number.isInteger(candidate) && candidate >= firstIdx) {
        // The latest real user instruction is a hard constraint: the retained
        // tail must start at or before it even when the span before it is too
        // small to summarize. Callers return null rather than fall back past
        // this point.
        boundary = Math.min(boundary, candidate)
      }
    }
    while (boundary > firstIdx && !isBalancedBefore(surface[boundary])) boundary -= 1
    return boundary
  }

  const target = Number.isFinite(input.targetTokens) && input.targetTokens > 0 ? input.targetTokens : null
  const estimate = Number.isFinite(input.summaryTokenEstimate) && input.summaryTokenEstimate > 0
    ? input.summaryTokenEstimate
    : 0
  const fixedOverhead = Number.isFinite(input.overheadTokens) && input.overheadTokens > 0
    ? input.overheadTokens
    : 0
  // targetTokens bounds the whole measured context: system head, verbatim tail
  // and the worst-case checkpoint budget. Keeping only target - estimate would
  // overshoot by the protected system prompt.
  const systemTokens = price(0, firstIdx)
  const desiredRetain = target === null
    ? 0
    : Math.max(0, target - estimate - systemTokens - fixedOverhead)
  const baseBoundary = keepBoundary(retainTokens)
  const targetBoundary = desiredRetain > 0 ? keepBoundary(desiredRetain) : baseBoundary
  let keepFrom = Math.min(baseBoundary, targetBoundary)
  let shadowed = price(firstIdx, keepFrom)
  if (keepFrom <= firstIdx || shadowed < minShadowTokens) {
    keepFrom = baseBoundary
    shadowed = price(firstIdx, keepFrom)
  }
  if (!(keepFrom <= firstIdx || shadowed < minShadowTokens)) {
    return Object.freeze({
      kind: 'prefix',
      startIdx: firstIdx,
      endIdx: keepFrom - 1,
      shadowedTokens: shadowed,
      predictedAfterTokens: totalTokens - shadowed + estimate,
    })
  }

  // A prefix smaller than minShadowTokens used to make every pressure step
  // defer until the context grew to the hard admission limit (or a new user
  // message moved the protected point). Keep the protected message verbatim
  // and summarize only the older work that follows it. The retained tail uses
  // the same rules as the prefix mode; only the protected clamp is absent,
  // because the start below is strictly after the protected index.
  const protectedIndex = input.protectedIndex
  if (!Number.isInteger(protectedIndex) || protectedIndex < firstIdx) return null
  const targetTail = desiredRetain > 0 ? keepBoundary(desiredRetain, false) : null
  const baseTail = keepBoundary(retainTokens, false)
  const candidates = []
  if (targetTail !== null) candidates.push(targetTail)
  if (baseTail !== targetTail) candidates.push(baseTail)
  for (const boundary of candidates) {
    if (boundary <= protectedIndex + 1) continue
    // The earliest balanced start maximizes the shadowed span. Later starts
    // only remove more tokens from it, so the first balanced start that misses
    // the minimum proves this boundary cannot satisfy it.
    for (let start = Math.max(protectedIndex + 1, firstIdx); start < boundary; start += 1) {
      if (!isBalancedBefore(surface[start])) continue
      const middle = price(start, boundary)
      if (middle < minShadowTokens) break
      return Object.freeze({
        kind: 'interior',
        startIdx: start,
        endIdx: boundary - 1,
        shadowedTokens: middle,
        predictedAfterTokens: totalTokens - middle + estimate,
      })
    }
  }
  return null
}

export function clearIsWorthIt(tokensRemoved, minClearTokens) {
  return tokensRemoved >= minClearTokens
}
