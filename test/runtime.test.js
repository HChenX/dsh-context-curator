import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { CuratorRuntime } from '../runtime.js'

function root() {
  const logs = []
  const ctx = new Context()
  ctx.provide('logger', { info() {}, warn(line) { logs.push(line) } })
  return { ctx, logs }
}

test('the runtime reflects live settings and exposes a detached health view', async () => {
  const { ctx } = root()
  const runtime = new CuratorRuntime(ctx, {})
  runtime.health.set('scope', { owner: 'curator' })
  const view = runtime.snapshot()
  assert.deepEqual(view, { scope: { owner: 'curator' } })
  view.scope.owner = 'changed'
  assert.equal(runtime.health.get('scope').owner, 'curator')
  assert.equal(runtime.currentConfig().memory.enabled, true)
  const original = runtime.initialConfig
  runtime.initialConfig = { ...original, memoryEnabled: false }
  assert.equal(runtime.currentConfig().memory.enabled, false)
  await runtime.teardown()
  assert.equal(runtime.health.size, 0)
})

test('invalid paired summary routes are rejected instead of silently changing the effective route', () => {
  const { ctx } = root()
  const runtime = new CuratorRuntime(ctx, {
    summarizationProvider: 'provider-only',
    summarizationModel: '',
  })
  assert.throws(() => runtime.currentConfig(), /set together/)
})

test('the settings service never edits a loader or preset declaration', async () => {
  const { ctx } = root()
  const original = {
    id: 'standard',
    plugins: [{
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      config: [{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' }],
    }],
  }
  const entry = { options: { id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset', config: original } }
  let updated = false
  const loader = {
    store: { 'preset-standard': entry },
    await() { return Promise.resolve() },
    async update() { updated = true },
  }
  ctx.provide('loader', loader)
  const runtime = new CuratorRuntime(ctx, {})
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(updated, false)
  assert.equal(entry.options.config, original)
  assert.equal(runtime.health.has('modes'), false)
  await runtime.teardown()
  assert.equal(entry.options.config, original)
})
