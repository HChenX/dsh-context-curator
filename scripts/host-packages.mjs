/**
 * Locate the installed Harness `@deepseek-ai` package directory.
 *
 * Shared by the host-package linker and the preset drift check so both use the
 * same detection order. Explicit environment overrides win over heuristics.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** @returns every candidate path, in detection order. */
export function hostCandidates() {
  const found = []
  if (process.env.DSH_HOST_PACKAGES) found.push(process.env.DSH_HOST_PACKAGES)
  if (process.env.DSH_ROOT) found.push(join(process.env.DSH_ROOT, 'node_modules', '@deepseek-ai'))
  if (process.env.APPDATA) {
    found.push(join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'))
  }
  if (process.env.HOME) {
    found.push(join(process.env.HOME, '.npm-global', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'))
  }
  try {
    const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (globalRoot.length > 0) {
      found.push(join(globalRoot, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'))
    }
  } catch {
    // npm is optional; an explicit override still works.
  }
  try {
    const require = createRequire(import.meta.url)
    const manifest = require.resolve('@deepseek-ai/dsh/package.json')
    found.push(join(dirname(manifest), 'node_modules', '@deepseek-ai'))
  } catch {
    // Not resolvable from the bundle before the link exists; expected.
  }
  return [...new Set(found)]
}

/** @returns the first candidate that looks like the installed package set. */
export function findHostPackages() {
  return hostCandidates().find(candidate => (
    existsSync(join(candidate, 'dsh-compaction-basic', 'package.json'))
    && existsSync(join(candidate, 'dsh-session', 'package.json'))
    && existsSync(join(candidate, 'dsh-web-app', 'package.json'))
  ))
}