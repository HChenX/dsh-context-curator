/** Read-only model-facing recall over the curator's independent memory journal. */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { ingestJournal, readJournal, recallEntries, renderRecall } from './journal.js'

const OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string', required: true },
    },
  },
  render: (_args, value) => [{ type: 'text', text: value.text }],
}

export function registerRecallTool(ctx, readConfig) {
  if (typeof ctx.tools?.register !== 'function') return () => {}
  return ctx.tools.register(defineTool({
    name: 'context_recall',
    host: 'independent',
    description: 'Search exact facts saved by Context curator for this session, including facts omitted from the '
      + 'current context and superseded facts. Returns entries with kind, status, revision and source event.',
    parameters: {
      query: {
        type: 'string',
        description: 'Space-separated words to match. Omit to list the newest stored facts.',
      },
      kind: {
        type: 'string',
        description: 'Optional kind: directive, goal, todo, error or file.',
      },
      limit: {
        type: 'number',
        description: 'Maximum entries to return, 1 through 20. Defaults to 8.',
      },
    },
    output: OUTPUT,
    execute(args, exec) {
      const agent = exec.agent
      if (agent?.session === undefined) {
        return Promise.resolve({ text: 'Context recall requires the calling agent session.' })
      }
      const config = readConfig()
      if (!config.memory.enabled) {
        return Promise.resolve({ text: 'Context memory is disabled in curator settings.' })
      }
      try {
        const saved = readJournal(config, agent.session)
        const current = ingestJournal(saved, ctx, agent)
        const result = recallEntries(current, args)
        return Promise.resolve({ text: renderRecall(result) })
      } catch (error) {
        return Promise.resolve({
          text: `Context recall could not read its durable journal: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
    },
  }))
}
