/**
 * Pure budget and range-selection math for the curator engine.
 *
 * The base engine's `selectCompactableRange` is not exported, so this module
 * mirrors its observable contract: never touch the system head, keep a priced
 * recent tail, never split an assistant tool-call/result pair, never pick a
 * range that is too small to justify a surface rewrite, and reject a measured
 * surface that no longer matches the session's current nodes.
 */

/**
 * Resolve the concrete pressure budgets for one routed target.
 * The trigger is `thresholdTokens` capped by the usable window budget; there is
 * no separate window fraction, so one knob decides when a checkpoint runs.
 * @param config - resolved curator configuration.
 * @param info - adapter model info (`context.contextWindow`, `defaultMaxTokens`).
 * @param header - latest durable request header, when one exists.
 * @returns frozen budgets, or throws with an actionable message.
 */
export function resolvePolicy(config, info, header) {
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
  const messageBudget = contextWindow - reserved
  const pressureBudget = messageBudget - config.headroomTokens
  if (pressureBudget <= 0) {
    throw new Error(
      `context-curator: ${contextWindow}-token window minus ${reserved} reserved output minus `
      + `${config.headroomTokens} headroom leaves no pressure budget; lower headroomTokens or maxTokens`,
    )
  }
  // One trigger knob: the absolute token ceiling, capped by what the window
  // can actually hold. The output reservation and the headroom already keep a
  // safety margin, so a second window-fraction trigger would only duplicate
  // this decision and silently switch policy on smaller windows.
  const hard = Math.floor(Math.min(
    pressureBudget,
    config.thresholdTokens === null ? Number.POSITIVE_INFINITY : config.thresholdTokens,
  ))
  const retain = Math.max(0, Math.min(config.retainTokens, Math.floor(hard / 3)))
  // Scale the shadow minimum with the resolved trigger as well: a fixed 40k
  // floor combined with a 24k tail makes "shadowed >= floor" unreachable just
  // above a small window's trigger, which is exactly where the pressure check
  // runs. Clamping keeps one useful checkpoint possible on every window.
  const minShadowTokens = Math.max(0, Math.min(config.minShadowTokens, Math.floor(hard / 2)))
  // A shallow target would re-trigger immediately, so never retain more than
  // half the trigger as the post-checkpoint working set.
  const target = Math.max(retain + 1, Math.min(config.targetTokens, Math.floor(hard / 2), hard - 1))
  const clearAt = Math.max(target + 1, Math.min(config.clear.clearAtTokens, hard - 1))
  return Object.freeze({
    contextWindow,
    reserved,
    hard,
    target,
    retain,
    clearAt,
    minShadowTokens,
  })
}

/**
 * Choose the oldest balanced surface span to replace with one checkpoint.
 * @param input.nodes - priced surface nodes from `tokenMeter.measure()`.
 * @param input.surface - current surface seqs, head to tail.
 * @param input.systemHeadSeq - seq known to hold the surface-node-0 system message, or null.
 * @param input.isBalancedBefore - predicate: cutting before this seq keeps tool pairs paired.
 * @param input.isToolResult - predicate: this seq is a tool result, when retention needs it.
 * @param input.retainTokens - priced recent tail kept verbatim.
 * @param input.retainToolResults - last N tool results kept whole regardless of the token tail.
 * @param input.minShadowTokens - minimum priced size of the shadowed span.
 * @param input.protectedIndex - first index the range end must stay below, or null.
 * @param input.targetTokens - desired post-checkpoint working set, or null.
 * @param input.summaryTokenEstimate - expected price of the replacement summary.
 * @returns inclusive index range and its priced size, or null when no useful span exists.
 */
export function selectRange(input) {
  const { nodes, surface, systemHeadSeq, isBalancedBefore, retainTokens, minShadowTokens } = input
  if (nodes.length === 0 || surface.length === 0) return null
  // A stale measurement would price the wrong nodes; the shipped selector
  // rejects the same mismatch instead of guessing a range.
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

  /** Keep a priced recent tail, plus the hard retention guarantees. */
  const keepBoundary = (minimumTailTokens) => {
    let accumulated = 0
    let boundary = nodes.length
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      accumulated += nodes[index].tokens
      boundary = index
      if (accumulated >= minimumTailTokens) break
    }
    if (boundary >= nodes.length) boundary = nodes.length - 1

    // Keep the last N tool results whole: a single large read must not be cut
    // in half just because the token tail happened to be smaller.
    if (input.retainToolResults > 0 && typeof input.isToolResult === 'function') {
      let seen = 0
      let index = surface.length - 1
      for (; index >= firstIdx; index -= 1) {
        if (input.isToolResult(surface[index])) seen += 1
        if (seen >= input.retainToolResults) break
      }
      if (seen >= input.retainToolResults && index < boundary) boundary = index
    }

    // Best-effort instruction protection: keep the last user message only
    // when doing so still leaves a useful span. A single old instruction at
    // the head of a long turn must not make compaction impossible; the
    // evidence sheet and checkpoint carry it instead.
    if (input.protectedIndex !== null && input.protectedIndex < boundary) {
      const candidate = input.protectedIndex
      if (candidate > firstIdx && price(firstIdx, candidate) >= minShadowTokens) boundary = candidate
    }

    while (boundary > firstIdx && !isBalancedBefore(surface[boundary])) boundary -= 1
    return boundary
  }

  // The old selection cut everything older than the retention tail. That made
  // `targetTokens` inert and often threw away far more recent work than the
  // target asked for. Start at the boundary which retains enough work to land
  // near the target after paying for the summary, then fall back to the
  // retention-only boundary when the target-shaped cut is below minShadow.
  const target = Number.isFinite(input.targetTokens) && input.targetTokens > 0
    ? input.targetTokens
    : null
  const summaryEstimate = Number.isFinite(input.summaryTokenEstimate) && input.summaryTokenEstimate > 0
    ? input.summaryTokenEstimate
    : 0
  // Post-checkpoint size is retainedTail + replacementSummary. Retaining
  // `target - summaryEstimate` therefore lands near the target after the
  // summary is inserted; using total-minus-target here would count the summary
  // twice and overshoot the target.
  const desiredRetain = target === null ? 0 : Math.max(0, target - summaryEstimate)
  const baseBoundary = keepBoundary(retainTokens)
  const targetBoundary = desiredRetain > 0 ? keepBoundary(desiredRetain) : baseBoundary

  // baseBoundary is the earliest boundary allowed by the verbatim retention
  // guarantee. A smaller targetBoundary retains more recent work and is the
  // target-shaped choice; a larger one would violate retention.
  let keepFrom = Math.min(baseBoundary, targetBoundary)
  let shadowed = price(firstIdx, keepFrom)
  if (keepFrom <= firstIdx || shadowed < minShadowTokens) {
    keepFrom = baseBoundary
    shadowed = price(firstIdx, keepFrom)
  }
  if (keepFrom <= firstIdx || shadowed < minShadowTokens) return null

  return Object.freeze({
    startIdx: firstIdx,
    endIdx: keepFrom - 1,
    shadowedTokens: shadowed,
    predictedAfterTokens: totalTokens - shadowed + summaryEstimate,
  })
}

/**
 * Decide whether a clearing pass is worth its cache cost.
 * @param tokensRemoved - estimated tokens removed by the planned replacements.
 * @param minClearTokens - configured floor.
 * @returns whether the pass should be applied.
 */
export function clearIsWorthIt(tokensRemoved, minClearTokens) {
  return tokensRemoved >= minClearTokens
}
