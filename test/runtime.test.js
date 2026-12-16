import test from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { CuratorRuntime } from '../src/runtime/runtime.js'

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

test('enabling the runtime automatically binds loaded presets without deadlocking init', async () => {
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
  let releaseLoader
  const loaderReady = new Promise(resolve => { releaseLoader = resolve })
  const loader = {
    store: { 'preset-standard': entry },
    await() { return loaderReady },
    async update(_id, options) { entry.options.config = options.config },
  }
  ctx.provide('loader', loader)
  const runtime = new CuratorRuntime(ctx, {})
  await Promise.race([
    runtime[Service.init](),
    new Promise((_, reject) => setTimeout(() => reject(new Error('service init deadlocked')), 300)),
  ])
  assert.equal(entry.options.config, original)
  releaseLoader()
  await new Promise(resolve => setTimeout(resolve, 10))
  await runtime.bindPromise
  assert.equal(entry.options.config.plugins[0].config[0].name, '@hchenx/dsh-context-curator/engine')
  assert.deepEqual(runtime.health.get('modes'), { bound: ['preset-standard'] })
  await runtime.teardown()
  assert.equal(entry.options.config, original)
})
