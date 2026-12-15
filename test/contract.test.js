import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { CuratorEngine } from '../engine.js'
import { resolveConfig, toBaseConfig } from '../config.js'

function rootContext() {
  const root = new Context()
  root.provide('sessionProjections', {
    register() {
      return Promise.resolve({ stateOf() { return null } })
    },
  })
  root.provide('logger', { info() {}, warn() {} })
  root.provide('systemPrompt', { context() {} })
  return root
}

test('the installed base engine accepts the projected policy table', async () => {
  const root = rootContext()
  const config = resolveConfig({
    modelPolicies: [{
      provider: 'p',
      model: 'm',
      thresholdTokens: 100_000,
      summarizationProvider: 'summary-p',
      summarizationModel: 'summary-m',
      maxTokens: 4096,
    }],
  })
  const base = new BasicCompactionEngine(root, toBaseConfig(config))
  assert.deepEqual(base.config.modelPolicies, [{
    provider: 'p',
    model: 'm',
    summarizationProvider: 'summary-p',
    summarizationModel: 'summary-m',
    maxTokens: 4096,
  }])
})

test('CuratorEngine activates with the public policy and memory configuration', async () => {
  const root = rootContext()
  const config = resolveConfig({
    modelPolicies: [{
      provider: 'p',
      model: 'm',
      thresholdTokens: 100_000,
      headroomTokens: 4000,
    }],
    memory: { enabled: true, maxTokens: 5000, requireCoverage: true },
  })
  const engine = new CuratorEngine(root, config)
  assert.equal(engine.curator.memory.maxTokens, 5000)
  assert.equal(engine.config.modelPolicies.length, 1)
})

test('the pressure path cannot invoke the shipped unconditional pruner', () => {
  const source = readFileSync(new URL('../engine.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\.pruneSession\s*\(/)
})
