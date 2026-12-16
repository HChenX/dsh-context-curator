import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { CompactionEngine } from '@deepseek-ai/dsh-compaction'
import { CuratorEngine } from '../engine.js'
import * as packageRoot from '../index.js'

const source = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')

test('the package exports the settings service and a CompactionEngine provider', () => {
  assert.equal(packageRoot.default, packageRoot.CuratorRuntime)
  assert.equal(packageRoot.CuratorEngine, CuratorEngine)
  assert.equal(Object.getPrototypeOf(CuratorEngine), CompactionEngine)
  for (const method of ['compactIfNeeded', 'compactNow', 'compactRegion']) {
    assert.equal(typeof CuratorEngine.prototype[method], 'function')
  }
})

test('the runtime has no wrapper over another backend and no delegation source file', () => {
  assert.equal(existsSync(new URL('../attach.js', import.meta.url)), false)
  assert.equal(existsSync(new URL('../controller.js', import.meta.url)), false)
  const executable = ['runtime.js', 'engine.js', 'coordinator.js', 'journal.js'].map(source).join('\n')
  assert.doesNotMatch(executable, /dsh-compaction-basic/)
  assert.doesNotMatch(executable, /\.original\b/)
  assert.doesNotMatch(executable, /autoAttach|excludePresets/)
})

test('all four trigger paths are owned by the provider itself', () => {
  const engine = source('engine.js')
  assert.match(engine, /agent\/pre-step/)
  assert.match(engine, /agent\/request-error/)
  assert.match(engine, /async compactNow\(/)
  assert.match(engine, /async compactRegion\(/)
  assert.match(engine, /async compactIfNeeded\(/)
  assert.doesNotMatch(engine, /unknown trigger[^\n]*return null/)
})
