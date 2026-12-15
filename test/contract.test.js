import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { resolveConfig } from '../config.js'
import { attachRuntime, attachmentOf, detachRuntime } from '../attach.js'
import * as packageRoot from '../index.js'

function rootContext() {
  const root = new Context()
  root.provide('sessionProjections', {
    register() {
      return Promise.resolve({ stateOf() { return null } })
    },
  })
  root.provide('logger', { info() {}, warn() {} })
  root.provide('systemPrompt', { context() { return () => {} } })
  return root
}

test('the package root is the Curator runtime service', () => {
  assert.equal(packageRoot.default, packageRoot.CuratorRuntime)
  assert.equal(packageRoot.name, 'context-curator-runtime')
})

test('the pressure controller cannot invoke the shipped unconditional pruner', () => {
  const source = readFileSync(new URL('../controller.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\.pruneSession\s*\(/)
})

test('a real BasicCompactionEngine instance accepts the runtime wrapper', async () => {
  const root = rootContext()
  const engine = new BasicCompactionEngine(root, {})
  const incoming = {
    id: 'contract-agent',
    session: { requestHeader() { return undefined } },
  }
  const result = attachRuntime(engine, resolveConfig({}), { agent: incoming, ownerId: 'contract' })
  assert.equal(result.ok, true)
  assert.equal(attachmentOf(engine).owner, 'runtime')
  assert.equal(await engine.compactIfNeeded(incoming, 'pressure', new AbortController().signal), null)
  assert.equal(detachRuntime(engine, result.controller), true)
})
