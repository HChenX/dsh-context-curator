#!/usr/bin/env node
/**
 * Pack the bundle into `dist/` so it can be installed into a profile with
 * `dsh plugin add <tarball>` or the Plugin Manager.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const destination = join(root, 'dist')
mkdirSync(destination, { recursive: true })

/** Run npm's CLI through Node, avoiding the Windows .cmd spawn boundary. */
const npmCli = process.env.npm_execpath?.endsWith('npm-cli.js') === true
  ? process.env.npm_execpath
  : join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
if (!existsSync(npmCli)) {
  console.error(`[context-curator] cannot find npm-cli.js at ${npmCli}`)
  process.exit(1)
}
execFileSync(process.execPath, [npmCli, 'pack', '--pack-destination', destination], {
  cwd: root,
  stdio: ['ignore', 'inherit', 'inherit'],
})
console.log(`[context-curator] package written under ${destination}`)