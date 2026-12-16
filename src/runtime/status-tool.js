/** Read-only, content-free diagnostic view of the curator for one session. */

import { defineTool } from '@deepseek-ai/dsh-tools'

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

export function registerStatusTool(ctx, readStatus) {
  if (typeof ctx.tools?.register !== 'function') return () => {}
  return ctx.tools.register(defineTool({
    name: 'context_status',
    host: 'independent',
    description: 'Read Context curator health for this session: current phase, owner, last checkpoint, '
      + 'token thresholds and last failure. Returns metadata only, never conversation content.',
    parameters: {},
    output: OUTPUT,
    execute(_args, exec) {
      const session = exec.agent?.session
      if (session === undefined) {
        return Promise.resolve({ text: 'Context status requires the calling agent session.' })
      }
      try {
        const status = readStatus(session)
        return Promise.resolve({ text: JSON.stringify({
          owner: 'curator',
          ownership: 'explicit-composition',
          hostContract: 'not-available',
          ...status,
        }, null, 2) })
      } catch {
        return Promise.resolve({ text: 'Context curator status is temporarily unavailable.' })
      }
    },
  }))
}
