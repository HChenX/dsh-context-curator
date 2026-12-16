import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertProfileOwnership,
  buildProvisionedPatch,
  detachProfile,
  inspectProfile,
  provisionProfile,
} from '../src/runtime/provisioning.js'

const defaultConfig = [
  '- id: compaction-basic',
  "  name: '@deepseek-ai/dsh-compaction-basic'",
  '- id: tool-result-pruner',
  "  name: '@deepseek-ai/dsh-compaction-tool-result-pruner'",
  '- id: image-offload',
  "  name: '@deepseek-ai/dsh-compaction-image-offload'",
  '- id: preset-demo',
  "  name: '@deepseek-ai/dsh-agent-preset'",
  '  config:',
  '    id: demo',
  '    plugins:',
  '      - id: optional',
  "        name: '@deepseek-ai/dsh-optional'",
  '        disabled: !!js "process.platform !== \'win32\'"',
  '      - id: compaction',
  '        name: cordis:group',
  '        group: true',
  '        config:',
  '          - id: compaction-basic',
  "            name: '@deepseek-ai/dsh-compaction-basic'",
  '          - id: command-compact',
  "            name: '@deepseek-ai/dsh-command-compact'",
  '          - id: tool-result-pruner',
  "            name: '@deepseek-ai/dsh-compaction-tool-result-pruner'",
  '',
].join('\n')

test('provisioning replaces root and nested providers, removes independent mutators and preserves JS tags', () => {
  const generated = buildProvisionedPatch(defaultConfig)
  assert.deepEqual(generated.summary.rootProviders, ['compaction-basic', 'tool-result-pruner', 'image-offload'])
  assert.deepEqual(generated.summary.presets, ['preset-demo'])
  assert.match(generated.text, /- id: compaction-basic\n  disabled: true/)
  assert.match(generated.text, /- id: tool-result-pruner\n  disabled: true/)
  assert.match(generated.text, /- id: image-offload\n  disabled: true/)
  assert.match(generated.text, /- id: preset-demo\n  config:/)
  assert.match(generated.text, /- id: curator-compaction\n\s+- id: command-compact|curator-compaction/)
  assert.match(generated.text, /!!js "process\.platform !== 'win32'"/)
  assert.doesNotMatch(generated.text, /name: '@deepseek-ai\/dsh-compaction-basic'/)
  assert.doesNotMatch(generated.text, /name: '@deepseek-ai\/dsh-compaction-tool-result-pruner'/)
  assert.doesNotMatch(generated.text, /name: '@deepseek-ai\/dsh-compaction-image-offload'/, 'independent image-offload is removed')
  assert.match(generated.text, /@hchenx\/dsh-context-curator\/engine/)
})

test('attach records an exact hash, refuses user edits on detach and restores the original layer', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'curator-profile-'))
  const original = '# local comments\n[]\n'
  writeFileSync(path.join(directory, 'cordis.patch.yml'), original)
  const attached = provisionProfile(directory, defaultConfig)
  assert.equal(attached.presets[0], 'preset-demo')
  assert.equal(inspectProfile(directory).attached, true)
  assert.equal(inspectProfile(directory).currentMatches, true)
  assert.throws(() => provisionProfile(directory, defaultConfig), /already attached/)

  const patchFile = path.join(directory, 'cordis.patch.yml')
  assert.equal(existsSync(path.join(directory, '.curator-provision.lock')), false)
  const managed = readFileSync(patchFile, 'utf8')
  writeFileSync(patchFile, `${managed}\n# user edit\n`)
  assert.throws(() => assertProfileOwnership(directory), error => error.code === 'PROFILE_OWNERSHIP_DRIFT')
  assert.throws(() => detachProfile(directory), /was edited after attach/)
  writeFileSync(patchFile, managed)
  assert.deepEqual(detachProfile(directory), { patchFile, restored: true })
  assert.equal(readFileSync(patchFile, 'utf8'), original)
  assert.doesNotThrow(() => assertProfileOwnership(directory))
  assert.equal(inspectProfile(directory).attached, false)
  assert.equal(provisionProfile(directory, defaultConfig).presets[0], 'preset-demo')
  assert.equal(detachProfile(directory).restored, true)
  assert.equal(existsSync(path.join(directory, '.curator-provision.lock')), false)
})

test('attach refuses to overwrite a pre-existing active profile patch', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'curator-profile-manual-'))
  writeFileSync(path.join(directory, 'cordis.patch.yml'), '- id: logger\n  disabled: true\n')
  assert.throws(() => provisionProfile(directory, defaultConfig), /already has active entries/)
})

test('a lock left by a dead attach process is recovered without touching a live lock', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'curator-profile-lock-'))
  writeFileSync(path.join(directory, 'cordis.patch.yml'), '[]\n')
  const lock = path.join(directory, '.curator-provision.lock')
  writeFileSync(lock, JSON.stringify({ token: 'dead-owner', pid: 2_147_483_647, at: Date.now() }))
  assert.equal(provisionProfile(directory, defaultConfig).presets[0], 'preset-demo')
  assert.equal(existsSync(lock), false)
})

test('ownership verification is a no-op when the plugin was never attached', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'curator-profile-unmanaged-'))
  assert.doesNotThrow(() => assertProfileOwnership(directory))
})
