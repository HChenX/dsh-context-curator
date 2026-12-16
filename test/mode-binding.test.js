import test from 'node:test'
import assert from 'node:assert/strict'
import { bindLoadedPresets, bindPresetConfig, restoreLoadedPresets } from '../src/runtime/mode-binding.js'

function config(id) {
  return {
    id,
    name: id,
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona' },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.8 } },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner' },
          { id: 'image-offload', name: '@deepseek-ai/dsh-compaction-image-offload' },
        ],
      },
    ],
  }
}

test('binding edits the existing preset provider and independent mutators without changing unrelated rows', () => {
  const original = config('standard')
  const result = bindPresetConfig(original)
  assert.equal(result.changed, true)
  assert.equal(result.config.id, 'standard')
  assert.equal(result.config.plugins[0], original.plugins[0])
  const group = result.config.plugins[1].config
  assert.equal(group.find(row => row.id === 'compaction-basic'), undefined)
  assert.equal(group.find(row => row.id === 'curator-compaction').name, '@hchenx/dsh-context-curator/engine')
  assert.equal(group.find(row => row.id === 'tool-result-pruner').disabled, true)
  assert.equal(group.find(row => row.id === 'image-offload').disabled, true)
  assert.equal(original.plugins[1].config[0].name, '@deepseek-ai/dsh-compaction-basic')
  assert.equal(bindPresetConfig(result.config).changed, false)
})

test('loaded presets are updated in place and can be restored by identity', async () => {
  const original = config('standard')
  const entry = { options: { id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset', config: original } }
  const loader = {
    store: { 'preset-standard': entry },
    async await() {},
    async update(id, options) {
      assert.equal(id, 'preset-standard')
      entry.options.config = options.config
    },
  }
  const events = []
  const originals = await bindLoadedPresets(loader, (event, fields) => events.push([event, fields]))
  assert.equal(events[0][0], 'mode-bound')
  assert.equal(entry.options.config.plugins[1].config[0].name, '@hchenx/dsh-context-curator/engine')
  await restoreLoadedPresets(loader, originals, (event, fields) => events.push([event, fields]))
  assert.equal(entry.options.config, original)
  assert.equal(events.at(-1)[0], 'mode-restored')
})

test('restore does not overwrite a declaration changed by someone else', async () => {
  const original = config('standard')
  const applied = bindPresetConfig(original).config
  const replacement = config('standard')
  const entry = { options: { id: 'preset-standard', config: replacement } }
  const loader = {
    store: { 'preset-standard': entry },
    async update() { throw new Error('must not update') },
  }
  await restoreLoadedPresets(loader, new Map([['preset-standard', { original, applied }]]))
  assert.equal(entry.options.config, replacement)
})
