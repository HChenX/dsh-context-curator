#!/usr/bin/env node
/**
 * Offline structural benchmark. It does not invent provider prices or cache hit
 * rates: those are only knowable from real usage records. It replays a fixed
 * growth workload through the actual policy functions and reports how often a
 * strategy rewrites context, how close it gets to its target, and how much
 * recent text each cut leaves.
 *
 * Optional: `node scripts/bench.mjs --logs path/to/log.jsonl` aggregates the
 * structured decision lines emitted by the engine.
 */
import { readFileSync } from 'node:fs'
import { resolveConfig } from '../config.js'
import { resolvePolicy, selectRange } from '../policy.js'

const WINDOWS = [128_000, 256_000, 1_000_000, 2_000_000]
const STEPS = 400
const GROWTH = 4_000
const RESERVED = 16_384

function run(window, target) {
  const config = resolveConfig(target === null ? {} : { targetTokens: target })
  const policy = resolvePolicy(config, { context: { contextWindow: window }, defaultMaxTokens: RESERVED }, {
    config: { maxTokens: RESERVED },
  })
  let total = 20_000
  let checkpoints = 0
  let minAfter = Number.POSITIVE_INFINITY
  let maxAfter = 0
  let recentRetained = 0
  for (let step = 0; step < STEPS; step += 1) {
    total += GROWTH
    if (total < policy.hard) continue
    // Uniform node prices are enough to measure range policy. Different
    // message/tool distributions are covered by the unit fixtures.
    const sizes = []
    let remaining = total
    while (remaining > 0) {
      const size = Math.min(2_000, remaining)
      sizes.push(size)
      remaining -= size
    }
    sizes.reverse()
    const nodes = sizes.map((tokens, index) => ({ seq: index + 1, tokens }))
    const range = selectRange({
      nodes,
      surface: nodes.map(node => node.seq),
      systemHeadSeq: null,
      isBalancedBefore: () => true,
      isToolResult: () => false,
      retainTokens: policy.retain,
      retainToolResults: config.retainToolResults,
      minShadowTokens: policy.minShadowTokens,
      protectedIndex: null,
      targetTokens: target === null ? null : policy.target,
      summaryTokenEstimate: Math.min(config.maxTokens, Math.max(512, Math.floor(total / 80))),
    })
    if (range === null) break
    total = total - range.shadowedTokens + Math.min(config.maxTokens, Math.max(512, Math.floor(total / 80)))
    checkpoints += 1
    minAfter = Math.min(minAfter, total)
    maxAfter = Math.max(maxAfter, total)
    recentRetained = Math.max(recentRetained, policy.retain)
  }
  return {
    window,
    target: policy.target,
    hard: policy.hard,
    checkpoints,
    minAfter: Number.isFinite(minAfter) ? minAfter : 0,
    maxAfter,
    recentRetained,
  }
}

function aggregateLogs(file) {
  const totals = new Map()
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const marker = line.indexOf('[context-curator] {')
    if (marker < 0) continue
    let record
    try {
      record = JSON.parse(line.slice(marker + '[context-curator] '.length))
    } catch {
      continue
    }
    if (record.event !== 'checkpoint') continue
    const key = `${record.provider}/${record.model}`
    const entry = totals.get(key) ?? { events: 0, savedTokens: 0, durationMs: 0, targetMet: 0 }
    entry.events += 1
    entry.savedTokens += Math.max(0, (record.before ?? 0) - (record.after ?? 0))
    entry.durationMs += record.durationMs ?? 0
    if (record.targetMet === true) entry.targetMet += 1
    totals.set(key, entry)
  }
  return totals
}

const args = process.argv.slice(2)
const logsIndex = args.indexOf('--logs')
if (logsIndex >= 0) {
  const file = args[logsIndex + 1]
  if (file === undefined) {
    console.error('usage: node scripts/bench.mjs [--logs engine-log.jsonl]')
    process.exit(1)
  }
  const totals = aggregateLogs(file)
  if (totals.size === 0) console.log('No structured checkpoint records found.')
  for (const [route, entry] of totals) {
    console.log(JSON.stringify({ route, ...entry, meanSaved: entry.events === 0 ? 0 : entry.savedTokens / entry.events }))
  }
  process.exit(0)
}

console.log('Offline structural replay (no provider price or cache-hit inference)')
for (const window of WINDOWS) {
  const retentionOnly = run(window, null)
  const targetAware = run(window, 120_000)
  console.log(JSON.stringify({
    window,
    retentionOnly: { checkpoints: retentionOnly.checkpoints, maxAfter: retentionOnly.maxAfter },
    targetAware: {
      checkpoints: targetAware.checkpoints,
      target: targetAware.target,
      minAfter: targetAware.minAfter,
      maxAfter: targetAware.maxAfter,
    },
  }))
}
