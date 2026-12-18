#!/usr/bin/env node
/** Optional real-host smoke check using a throwaway DSH profile. */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { killTimedOutSync } from './process.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const tarball = process.argv[2] ?? path.join(root, 'dist', `hchenx-dsh-context-curator-${version}.tgz`)
if (!existsSync(tarball)) throw new Error(`build the tarball first (npm run pack): ${tarball}`)

const home = mkdtempSync(path.join(os.tmpdir(), 'curator-verify-profile-'))
const env = { ...process.env, DSH_HOME: home }
const profile = 'curator-verify'
const run = (command, args, shell = process.platform === 'win32') => {
  const quote = value => `"${String(value).replaceAll('"', '""')}"`
  const executable = shell ? [command, ...args].map(quote).join(' ') : command
  const result = spawnSync(executable, shell ? [] : args, {
    encoding: 'utf8', env, shell, windowsHide: true, timeout: 120_000,
  })
  if (result.error) {
    killTimedOutSync(result)
    throw result.error
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim().slice(0, 800)}`)
  }
  return result.stdout
}
const dump = () => run('dsh', ['--profile', profile, '--dump-config'])
const engines = text => (text.match(/name: '@hchenx\/dsh-context-curator\/engine'/g) ?? []).length
const rootRow = (text, id) => {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex(line => line === `- id: ${id}`)
  if (start < 0) return ''
  const next = lines.findIndex((line, index) => index > start && /^- /.test(line))
  return lines.slice(start, next < 0 ? undefined : next).join('\n')
}

try {
  run('dsh', ['--profile', profile, '--from-default-profile', 'web', '--dump-config'])
  const patch = path.join(home, 'profiles', profile, 'cordis.patch.yml')
  const original = readFileSync(patch, 'utf8')
  run('dsh', ['plugin', '--profile', profile, 'add', `file:${path.resolve(tarball)}`])
  if (readFileSync(patch, 'utf8') !== original) throw new Error('plugin installation edited the manual profile layer')
  const installed = dump()
  const runtimeRoot = rootRow(installed, 'curator-runtime')
  if (!runtimeRoot.includes('@hchenx/dsh-context-curator') || /^\s+disabled: true/m.test(runtimeRoot)) {
    throw new Error('curator runtime row is missing or disabled')
  }
  if (engines(installed) !== 0) throw new Error('static bundle inserted an unscoped root Curator engine')
  for (const id of ['compaction-basic', 'tool-result-pruner', 'image-offload']) {
    if (!/^\s+disabled: true/m.test(rootRow(installed, id))) {
      throw new Error(`root native provider remains enabled: ${id}`)
    }
  }
  console.log(JSON.stringify({
    ok: true,
    hostProfile: 'throwaway',
    automaticInstall: true,
    curatorRuntimeStatic: true,
    curatorEnginesInStaticComposition: engines(installed),
    rootNativeProvidersDisabled: true,
    manualProfileLayerUntouched: true,
  }, null, 2))
} finally {
  rmSync(home, { recursive: true, force: true })
}
