import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildProvisionedPatch,
  detachProfile,
  inspectProfile,
  provisionProfile,
} from '../provisioning.js'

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
  const managed = readFileSync(patchFile, 'utf8')
  writeFileSync(patchFile, `${managed}\n# user edit\n`)
  assert.throws(() => detachProfile(directory), /was edited after attach/)
  writeFileSync(patchFile, managed)
  assert.deepEqual(detachProfile(directory), { patchFile, restored: true })
  assert.equal(readFileSync(patchFile, 'utf8'), original)
  assert.equal(inspectProfile(directory).attached, false)
  assert.equal(provisionProfile(directory, defaultConfig).presets[0], 'preset-demo')
  assert.equal(detachProfile(directory).restored, true)
})

test('attach refuses to overwrite a pre-existing active profile patch', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'curator-profile-manual-'))
  writeFileSync(path.join(directory, 'cordis.patch.yml'), '- id: logger\n  disabled: true\n')
  assert.throws(() => provisionProfile(directory, defaultConfig), /already has active entries/)
})
