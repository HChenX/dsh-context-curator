#!/usr/bin/env node
/**
 * Optional real-host verification. Uses a throwaway DSH_HOME, never the
 * caller's profile, and requires the `dsh` CLI plus the already-built tarball.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
    encoding: 'utf8',
    env,
    shell,
  })
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim().slice(0, 800)}`)
  }
  return result.stdout
}
const dump = () => run('dsh', ['--profile', profile, '--dump-config'])
const activeNative = (text) => {
  const lines = text.split(/\r?\n/)
  let active = 0
  for (let index = 0; index < lines.length; index += 1) {
    if (!/name: '@deepseek-ai\/dsh-compaction-(?:basic|tool-result-pruner|image-offload)'/.test(lines[index])) continue
    const window = lines.slice(index + 1, index + 12).join('\n')
    if (!/^\s+disabled: true/m.test(window)) active += 1
  }
  return active
}
const engines = text => (text.match(/name: '@hchenx\/dsh-context-curator\/engine'/g) ?? []).length

try {
  run('dsh', ['--profile', profile, '--from-default-profile', 'web', '--dump-config'])
  const patch = path.join(home, 'profiles', profile, 'cordis.patch.yml')
  const original = readFileSync(patch, 'utf8')
  run('dsh', ['plugin', '--profile', profile, 'add', `file:${path.resolve(tarball)}`])
  run(process.execPath, [path.join(root, 'scripts', 'provision.mjs'), 'attach', '--profile', profile, '--dsh-home', home], false)
  const attached = dump()
  if (engines(attached) === 0) throw new Error('attach produced no curator engine')
  if (activeNative(attached) !== 0) throw new Error('an enabled native context mutator remains after attach')
  run(process.execPath, [path.join(root, 'scripts', 'provision.mjs'), 'detach', '--profile', profile, '--dsh-home', home], false)
  if (engines(dump()) !== 0) throw new Error('curator engine remains after detach')
  if (readFileSync(patch, 'utf8') !== original) throw new Error('detach did not restore the original profile patch')
  console.log(JSON.stringify({
    ok: true,
    hostProfile: 'throwaway',
    curatorEnginesAfterAttach: engines(attached),
    activeNativeMutatorsAfterAttach: 0,
    originalLayerRestored: true,
  }, null, 2))
} finally {
  rmSync(home, { recursive: true, force: true })
}
