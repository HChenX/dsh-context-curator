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

/** Hard ceiling for the one retry after a truncated checkpoint. */
const MAX_SUMMARY_TOKENS = 100_000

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
  const target = resolveCuratorTarget(config, header, agent.options)
  // Per-target overrides apply to the curator's own cap as well as the routing.
  const effective = applyModelPolicy(config, target.provider, target.model)
  const cap = effective.maxTokens
  const language = detectLanguage(input.messages, config.summary.language)
    ?? detectLanguage(sessionUserMessages(agent.session), 'auto')
    ?? 'en'
  const evidence = mergeEvidence(
    buildEvidence(input.messages, {
      maxTokens: config.summary.evidenceMaxTokens,
      includeFileLedger: config.summary.includeFileLedger,
    }),
    input.ptcEvidence,
    config.summary.evidenceMaxTokens,
  )
  const instruction = renderInstruction({
    evidence,
    language,
    hasPrior: hasPriorCheckpoint(input.messages),
  })
  const messages = [
    ...input.messages,
    deepFreeze({ role: 'user', content: [{ type: 'text', text: instruction }] }),
  ]

  const attempt = async (maxTokens) => {
    const options = {
      provider: target.provider,
      model: target.model,
      messages,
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

  try {
    return await attempt(cap)
  } catch (error) {
    // Reasoning tokens count toward the cap; one retry at double the budget
    // avoids failing the transaction for a checkpoint that was nearly done.
    if (error?.code === 'MAX_TOKENS' && cap < MAX_SUMMARY_TOKENS) {
      return attempt(Math.min(cap * 2, MAX_SUMMARY_TOKENS))
    }
    throw error
  }
}
