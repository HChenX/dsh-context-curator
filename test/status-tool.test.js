import test from 'node:test'
import assert from 'node:assert/strict'
import { registerStatusTool } from '../src/runtime/status-tool.js'

test('context_status returns only metadata and marks durable host contract unavailable', async () => {
  let captured
  let disposed = false
  const disposer = registerStatusTool({
    tools: { register(definition) { captured = definition; return () => { disposed = true } } },
  }, session => ({ phase: 'idle', totalTokens: 42, session: session.id }))
  assert.equal(captured.name, 'context_status')
  assert.match(captured.description, /never conversation content/)
  const result = await captured.execute({}, { agent: { session: { id: 'private-session' } } })
  const value = JSON.parse(result.text)
  assert.equal(value.owner, 'curator')
  assert.equal(value.hostContract, 'not-available')
  assert.equal(value.phase, 'idle')
  assert.equal(value.session, 'private-session')
  disposer()
  assert.equal(disposed, true)
})

test('context_status does not expose a status lookup failure as conversation content', async () => {
  let captured
  registerStatusTool({ tools: { register(definition) { captured = definition; return () => {} } } }, () => {
    throw new Error('secret body text')
  })
  const result = await captured.execute({}, { agent: { session: { id: 's' } } })
  assert.equal(result.text, 'Context curator status is temporarily unavailable.')
})
