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

import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from './config.js'
import { buildEvidence, detectLanguage, textOf } from './evidence.js'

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
  const provider = config.summarizationProvider || header?.provider || agent.options.provider
  const model = config.summarizationModel || header?.model || agent.options.model
  if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
    throw new Error(
      'no provider/model available for summarization: configure summarizationProvider/summarizationModel '
      + 'or route one request first',
    )
  }

  const language = detectLanguage(input.messages, config.summary.language)
  const evidence = buildEvidence(input.messages, { maxTokens: config.summary.evidenceMaxTokens })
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
      provider,
      model,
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
    const summary = rawOutput.filter(block => block.type === 'text')
    if (!summary.some(block => block.text.trim().length > 0)) {
      throw new Error('summarization produced no text summary content')
    }
    return {
      summary,
      rawOutput,
      llmStreamCall: true,
      provider,
      model,
      maxTokens,
      ...assembler.usage === undefined ? {} : { usage: assembler.usage },
    }
  }

  try {
    return await attempt(config.maxTokens)
  } catch (error) {
    // Reasoning tokens count toward the cap; one retry at double the budget
    // avoids failing the transaction for a checkpoint that was nearly done.
    if (error?.code === 'MAX_TOKENS' && config.maxTokens < 65536) {
      return attempt(Math.min(config.maxTokens * 2, 65536))
    }
    throw error
  }
}
