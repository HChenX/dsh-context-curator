#!/usr/bin/env node
/**
 * Verify the packed artifact, not just the source checkout.
 *
 * Runs `npm pack`, installs the tarball into a temporary prefix, links the host
 * packages, and imports the package roots. This catches files omitted from
 * `files`, a missing CHANGELOG, and a broken host-package junction.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const temporary = mkdtempSync(join(tmpdir(), 'dsh-curator-pack-'))
const installRoot = join(temporary, 'install')
mkdirSync(installRoot, { recursive: true })
writeFileSync(join(installRoot, 'package.json'), '{"name":"curator-pack-check","private":true}\n')

const npmCli = process.env.npm_execpath?.endsWith('npm-cli.js') === true
  ? process.env.npm_execpath
  : join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
if (!existsSync(npmCli)) {
  console.error(`[context-curator] cannot find npm-cli.js at ${npmCli}`)
  process.exit(1)
}

const run = (args, cwd = root) => execFileSync(process.execPath, [npmCli, ...args], {
  cwd,
  stdio: ['ignore', 'inherit', 'inherit'],
})

try {
  run(['pack', '--pack-destination', temporary])
  const tarball = readdirSync(temporary).find(name => name.endsWith('.tgz'))
  if (tarball === undefined) throw new Error('npm pack did not produce a tarball')
  const tarballPath = join(temporary, tarball)

  run(['install', '--prefix', installRoot, '--no-save', '--ignore-scripts', tarballPath])
  const installed = join(installRoot, 'node_modules', '@local', 'dsh-context-curator')
  for (const required of ['package.json', 'README.md', 'CHANGELOG.md', 'LICENSE', 'engine.js', join('docs', 'DETAIL.md')]) {
    if (!existsSync(join(installed, required))) throw new Error(`packed artifact is missing ${required}`)
  }

  execFileSync(process.execPath, [join(installed, 'scripts', 'link-host.mjs')], {
    cwd: installed,
    stdio: 'inherit',
  })
  const importScript = `await import(${JSON.stringify(pathToFileURL(join(installed, 'index.js')).href)}); await import(${JSON.stringify(pathToFileURL(join(installed, 'engine.js')).href)})`
  execFileSync(process.execPath, ['--input-type=module', '-e', importScript], {
    cwd: installed,
    stdio: 'inherit',
  })
  console.log(`[context-curator] packed artifact verified: ${tarball}`)
} finally {
  rmSync(temporary, { recursive: true, force: true })
}