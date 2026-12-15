/**
 * Evidence-backed compaction summarization.
 *
 * The conversation prefix is replayed byte-for-byte and the curator
 * instruction is appended as the final user message, so the provider's warm
 * prefix cache is reused up to that instruction.
 *
 * The output cap includes provider-counted reasoning tokens, so a long
 * checkpoint can hit it. A truncated checkpoint is incomplete and must not
 * land; the call retries once with a doubled cap instead of failing the
 * transaction.
 */

import { BlockAssembler, LlmError, contentHasImage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { applyModelPolicy, deepFreeze } from './config.js'
import { buildEvidence, detectLanguage, escapeCheckpointTags, textOf } from './evidence.js'
import {
  collectSpanFacts,
  currentGoal,
  extractLedgerFromMessages,
  fitLedger,
  mergeLedger,
  missingCoverage,
  renderLedgerInstruction,
} from './memory.js'

/** Hard ceiling for the one retry after a truncated checkpoint. */
const MAX_SUMMARY_TOKENS = 100_000

/** Shipped-style instruction used by the basic and augment modes. */
function renderBasicInstruction(hasPrior, evidence = '') {
  const prior = hasPrior
    ? `- If the conversation contains an earlier <compacted-summary> block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.`
    : ''
  const grounding = evidence.length > 0
    ? `\n\nUse this deterministic evidence sheet as ground truth for exact names, commands, paths and error strings:\n\n${evidence}`
    : ''
  return [
    'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
    '',
    'Include:',
    '- Current progress and key decisions made',
    '- Important context, constraints, or user preferences',
    '- What remains to be done (clear next steps)',
    '- Any critical data, examples, or references needed to continue',
    '',
    'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.',
    '',
    '- Output only the checkpoint text: do not call any tool.',
    ...(prior.length > 0 ? [prior] : []),
  ].join('\n') + grounding
}

/** Human-readable language name used inside the instruction. */
function languageName(code) {
  return code === 'zh' ? 'Simplified Chinese' : 'English'
}

/** Detect an earlier checkpoint so the model merges instead of copying it. */
function hasPriorCheckpoint(messages) {
  for (const message of messages ?? []) {
    if (message?.role !== 'user') continue
    if (textOf(message.content).includes('<compacted-summary>')) return true
  }
  return false
}

/**
 * Merge deterministic evidence and log-only PTC facts under one budget.
 * The emitted text is escaped again because PTC error text is untrusted.
 */
export function mergeEvidence(evidence, ptcEvidence, maxTokens) {
  const merged = [evidence, typeof ptcEvidence === 'string' ? ptcEvidence : '']
    .filter(part => part.length > 0)
    .join('\n\n')
  if (merged.length === 0) return ''
  const maxChars = Math.max(400, (maxTokens ?? 1500) * 4)
  const capped = merged.length <= maxChars
    ? merged
    : `${[...merged].slice(0, maxChars - 1).join('')}…`
  const safe = escapeCheckpointTags(capped)
  return safe.length <= maxChars ? safe : `${[...safe].slice(0, maxChars - 1).join('')}…`
}

/** Render the curator instruction appended after the replayed conversation. */
export function renderInstruction(options) {
  const sections = [
    '## Primary Request and Intent',
    "- [the user's original and evolving goals; quote the exact wording where it matters]",
    '',
    '## User Directives (verbatim)',
    '- [every explicit instruction, constraint, correction, or preference from the user, quoted verbatim with its turn when known]',
    '',
    '## Key Technical Concepts',
    '- [technologies, frameworks, patterns, and conventions in play]',
    '',
    '## Files and Code',
    '- [exact path: why it matters, the latest known state, key changes or snippets]',
    '',
    '## Errors and Fixes',
    '- [error string: how it was resolved, plus related user feedback]',
    '',
    '## Pending Jobs',
    '- [explicitly requested work not yet completed]',
    '',
    '## Current Work',
    '- [precisely what was in progress at this checkpoint]',
    '',
    '## Next Step',
    '- [the single next action in line with the most recent request, or "(none)"]',
    '',
    '## Critical Context',
    '- [decisions and their rationale, constraints, user preferences, data needed to continue]',
    '',
    '## Open Threads',
    '- [unresolved questions, hypotheses under test, or risks that later work depends on]',
  ].join('\n')

  const rules = [
    `Write concise ${languageName(options.language)} engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.`,
    'Capture user feedback and explicit instructions faithfully, especially corrections. Never paraphrase a directive that changes behavior.',
    'Use the evidence sheet for exact strings; never invent facts. Mark unknown details as "(unverified)".',
    'Do NOT mention this summarization request or that the context was compacted.',
    'Output only the checkpoint text: do not call any tool or take any other action.',
  ]
  if (options.hasPrior) {
    rules.push(
      'The conversation contains a PRIOR <compacted-summary> checkpoint. Merge it: keep still-true facts, drop superseded ones, and produce one consolidated checkpoint under this structure.',
    )
  }

  const evidence = options.evidence.length > 0
    ? `\n\nUse this evidence sheet as ground truth for names and strings:\n\n${options.evidence}`
    : ''

  return `You are now acting as a compaction engine for a long-running coding session. Condense the conversation ABOVE into one durable checkpoint that lets another model resume the work with no loss of essential context.

Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.

${sections}

Rules:
${rules.map(rule => `- ${rule}`).join('\n')}${evidence}`
}

/** Map a terminal finish reason to the same fail-closed error the base uses. */
function finishError(finish) {
  if (finish?.kind === 'error' || finish?.kind === 'aborted') {
    return LlmError.fromFailure(finish.failure)
  }
  if (finish?.kind === 'max-tokens') {
    const error = new Error('summarization truncated at the token cap (incomplete checkpoint)')
    error.code = 'MAX_TOKENS'
    return error
  }
  return undefined
}

/**
 * Resolve the exact provider/model tuple for the auxiliary call.
 *
 * Both fields come from one source: mixing a configured provider with a routed
 * model (or the reverse) can name a route the deployment never registered.
 * Precedence mirrors the shipped summarizer — explicit pair, then the latest
 * durable request, then the agent's own route.
 *
 * @param config - resolved curator configuration.
 * @param header - latest durable request config, when one exists.
 * @param options - agent-level route fallback (`provider`/`model`).
 * @returns the selected target.
 * @throws when no source names both fields.
 */
export function resolveSummaryTarget(config, header, options = {}) {
  const configuredProvider = typeof config.summarizationProvider === 'string' ? config.summarizationProvider : ''
  const configuredModel = typeof config.summarizationModel === 'string' ? config.summarizationModel : ''
  const configured = configuredProvider.length > 0 && configuredModel.length > 0
    ? { provider: configuredProvider, model: configuredModel }
    : undefined
  const latest = header !== undefined
    && typeof header.provider === 'string' && header.provider.length > 0
    && typeof header.model === 'string' && header.model.length > 0
    ? { provider: header.provider, model: header.model }
    : undefined
  const agentTarget = typeof options.provider === 'string' && options.provider.length > 0
    && typeof options.model === 'string' && options.model.length > 0
    ? { provider: options.provider, model: options.model }
    : undefined
  const target = configured ?? latest ?? agentTarget
  if (target === undefined) {
    throw new Error(
      'no provider/model available for summarization: configure summarizationProvider/summarizationModel '
      + 'or route one request first',
    )
  }
  return target
}

/**
 * Resolve the summarization route after applying the routed target's
 * `modelPolicies` entry. The pair is a per-route override, so it must be
 * merged before choosing the route; applying it afterwards would only affect
 * the output cap and silently ignore the configured provider/model.
 * @param config - resolved curator configuration.
 * @param header - latest durable request config, when one exists.
 * @param options - agent-level route fallback (`provider`/`model`).
 * @returns the selected target.
 */
export function resolveCuratorTarget(config, header, options = {}) {
  const routed = header !== undefined
    && typeof header.provider === 'string' && header.provider.length > 0
    && typeof header.model === 'string' && header.model.length > 0
    ? { provider: header.provider, model: header.model }
    : undefined
  const effective = routed === undefined ? config : applyModelPolicy(config, routed.provider, routed.model)
  return resolveSummaryTarget(effective, header, options)
}

/**
 * Synthesize the session's own user messages for the language fallback.
 *
 * The compacted span may hold no direct prompt: a checkpoint is a user message
 * with a compaction source, and newer prompts usually sit in the retained tail.
 * Scanning the whole session keeps `auto` from silently switching a Chinese
 * session's checkpoints to English after the first one.
 */
function sessionUserMessages(session) {
  const messages = []
  for (let seq = Number(session.seq) - 1; seq >= 0 && messages.length < 20; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type !== 'user/message') continue
    if (event.data?.source?.kind !== 'user') continue
    if (!Array.isArray(event.data.content)) continue
    messages.push({ role: 'user', source: event.data.source, content: event.data.content })
  }
  return messages
}

/**
 * Reserve room for the summary request itself. `maxTokens` is an output cap,
 * not free capacity: replaying a long shadowed span and then asking for a cap
 * larger than the remaining window can fail before the shrink guard runs.
 */
async function summaryCapacityCap(ctx, config, target, messages, tools, signal) {
  try {
    const info = await ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const window = info?.context?.contextWindow
    if (!Number.isSafeInteger(window) || window <= 0) return config.maxTokens
    let input = 0
    for (const message of messages) {
      try {
        input += ctx.tokenMeter.estimateMessage(message)
      } catch {
        input += Math.ceil(JSON.stringify(message).length / 4)
      }
    }
    if (tools !== undefined) input += Math.ceil(JSON.stringify(tools).length / 4)
    // Tool schemas, framing and provider-specific envelopes are not uniformly
    // visible to the message estimator.
    input += 1024
    const available = window - input - 256
    if (available < 1) {
      const error = new Error(
        `context-curator: summary input needs ~${input} tokens but ${target.provider}/${target.model} `
        + `only has ${window}; compact a smaller region or raise the route's context window`,
      )
      error.code = 'SUMMARY_INPUT_TOO_LARGE'
      throw error
    }
    return available
  } catch (error) {
    if (signal?.aborted === true) throw error
    if (error?.code === 'SUMMARY_INPUT_TOO_LARGE') throw error
    // Capacity metadata is optional on some adapters. The actual call and the
    // durable shrink guard remain fail-closed when it is unavailable.
    return config.maxTokens
  }
}

/**
 * Run one curator summarization request.
 * @param ctx - context providing the LLM service.
 * @param config - resolved curator configuration.
 * @param input - replayed conversation prefix (`messages`, `tools`).
 * @param agent - owning agent for routing fallbacks and tool history.
 * @param signal - optional cancellation.
 * @returns the text-only summary with the exact call envelope.
 */
export async function summarizeCurator(ctx, config, input, agent, signal) {
  const header = agent.session.requestHeader()?.config
  const routed = header !== undefined
    && typeof header.provider === 'string' && header.provider.length > 0
    && typeof header.model === 'string' && header.model.length > 0
    ? { provider: header.provider, model: header.model }
    : undefined
  // Resolve the routed target once. The summary target chosen below may be a
  // different provider/model; applying that target's policy a second time used
  // to overwrite the routed cap and silently change the configured semantics.
  const effective = routed === undefined ? config : applyModelPolicy(config, routed.provider, routed.model)
  const target = resolveSummaryTarget(effective, header, agent.options)
  const cap = effective.maxTokens
  const language = detectLanguage(input.messages, config.summary.language)
    ?? detectLanguage(sessionUserMessages(agent.session), 'auto')
    ?? 'en'
  const hasPrior = hasPriorCheckpoint(input.messages)
  const mode = config.summary.mode
  let ledgerFit = null
  if (config.memory?.enabled) {
    // The session log is append-only. Replaying it to the current point keeps
    // todos and error resolutions current even when those newer events sit in
    // the retained tail rather than inside this checkpoint's shadowed span.
    const facts = agent?.session === undefined
      ? { directives: [], errorOps: [], files: [], todos: null }
      : collectSpanFacts(agent.session, 0, Number(agent.session.seq) - 1)
    const merged = mergeLedger(
      extractLedgerFromMessages(input.messages),
      facts,
      currentGoal(ctx, agent),
    )
    ledgerFit = fitLedger(ctx, merged, config.memory.maxTokens)
  }
  let evidence = mode === 'basic'
    ? ''
    : mergeEvidence(
      buildEvidence(input.messages, {
        maxTokens: config.summary.evidenceMaxTokens,
        includeFileLedger: config.summary.includeFileLedger,
      }),
      input.ptcEvidence,
      config.summary.evidenceMaxTokens,
    )
  const ledgerText = ledgerFit === null ? '' : renderLedgerInstruction(ledgerFit)
  if (mode !== 'basic' && ledgerText.length > 0) {
    evidence = [evidence, ledgerText].filter(part => part.length > 0).join('\n\n')
  }
  const instruction = mode === 'curator'
    ? renderInstruction({ evidence, language, hasPrior })
    : renderBasicInstruction(hasPrior, mode === 'augment' ? evidence : ledgerText)
  const messages = [
    ...input.messages,
    deepFreeze({ role: 'user', content: [{ type: 'text', text: instruction }] }),
  ]

  const capacityCap = await summaryCapacityCap(ctx, effective, target, messages, input.tools, signal)
  const firstCap = Math.max(1, Math.min(cap, capacityCap))
  const attempt = async (maxTokens, requestMessages = messages) => {
    const options = {
      provider: target.provider,
      model: target.model,
      messages: requestMessages,
      toolHistory: agent.session.toolHistory(),
      ...input.tools === undefined ? {} : { tools: [...input.tools] },
      maxTokens,
      sessionId: agent.session.id,
      purpose: 'compaction',
      ...signal === undefined ? {} : { signal },
    }
    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
    const error = finishError(assembler.finish)
    if (error !== undefined) throw error

    const rawOutput = assembler.blocks()
    if (contentHasImage(rawOutput)) {
      throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
    }
    const summary = rawOutput.filter(block => block.type === 'text')
    if (!summary.some(block => block.text.trim().length > 0)) {
      throw new Error('summarization produced no text summary content')
    }
    return {
      summary,
      rawOutput,
      llmStreamCall: true,
      provider: target.provider,
      model: target.model,
      maxTokens,
      ...assembler.usage === undefined ? {} : { usage: assembler.usage },
    }
  }

  let result
  let activeCap = firstCap
  try {
    result = await attempt(activeCap)
  } catch (error) {
    // Reasoning tokens count toward the cap; one retry at double the budget
    // avoids failing the transaction for a checkpoint that was nearly done.
    if (error?.code === 'MAX_TOKENS' && firstCap < Math.min(capacityCap, MAX_SUMMARY_TOKENS)) {
      activeCap = Math.min(firstCap * 2, capacityCap, MAX_SUMMARY_TOKENS)
      result = await attempt(activeCap)
    } else {
      throw error
    }
  }

  if (ledgerFit !== null && config.memory.requireCoverage === true) {
    let missing = missingCoverage(ledgerFit.ledger, result.summary)
    if (missing.length > 0) {
      const ids = missing.map(id => `[${id}]`).join(', ')
      const correction = deepFreeze({
        role: 'user',
        content: [{
          type: 'text',
          text: 'Rewrite the complete checkpoint. Your previous response omitted these protected memory items: '
            + `${ids}. Cite every one by its exact [ID] and output only the checkpoint.`,
        }],
      })
      result = await attempt(activeCap, [...messages, correction])
      missing = missingCoverage(ledgerFit.ledger, result.summary)
      if (missing.length > 0) {
        const error = new Error(
          `context-curator: summary omitted protected memory items: ${missing.map(id => `[${id}]`).join(', ')}`,
        )
        error.code = 'MEMORY_COVERAGE'
        throw error
      }
    }
  }
  if (ledgerFit !== null) {
    result = {
      ...result,
      summary: [...result.summary, { type: 'text', text: ledgerFit.block }],
    }
  }
  return result
}
