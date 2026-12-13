/**
 * Link the host's `@deepseek-ai/*` packages into this bundle.
 *
 * A locally installed bundle imports the shipped Harness packages as bare
 * specifiers. The profile cannot provide them from its own node_modules
 * without breaking the host's dependency resolution, so the supported layout
 * is one junction inside the bundle. This script finds the installation,
 * verifies the link, and creates it when missing.
 *
 * Usage: `node scripts/link-host.mjs` (also runs as `pretest`).
 * Override detection with DSH_HOST_PACKAGES=/path/to/@deepseek-ai or
 * DSH_ROOT=/path/to/@deepseek-ai/dsh.
 */
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findHostPackages } from './host-packages.mjs'

const bundleRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const linkPath = join(bundleRoot, 'node_modules', '@deepseek-ai')

const target = findHostPackages()

if (target === undefined) {
  console.error('[context-curator] cannot find the DeepSeek Harness installation.')
  console.error('[context-curator] Set DSH_HOST_PACKAGES to the @deepseek-ai directory, for example:')
  console.error('  DSH_HOST_PACKAGES=/path/to/node_modules/@deepseek-ai node scripts/link-host.mjs')
  process.exit(1)
}

if (existsSync(linkPath)) {
  const stat = lstatSync(linkPath)
  if (stat.isSymbolicLink()) {
    const current = readlinkSync(linkPath)
    if (current === target) {
      console.log(`[context-curator] host packages already linked: ${linkPath} -> ${target}`)
      process.exit(0)
    }
    console.error(`[context-curator] ${linkPath} points at ${current}, expected ${target}.`)
    console.error('[context-curator] Remove that link (not the target) and re-run this script.')
    process.exit(1)
  }
  // Node reports a Windows junction as a directory, so compare the resolved
  // path instead of relying on lstat().isSymbolicLink(). The native resolver
  // follows reparse points on Windows.
  try {
    const resolve = realpathSync.native ?? realpathSync
    const current = resolve(linkPath)
    const expected = resolve(target)
    if (current === expected) {
      console.log(`[context-curator] host packages already linked: ${linkPath} -> ${expected}`)
      process.exit(0)
    }
    console.error(`[context-curator] ${linkPath} resolves to ${current}, expected ${expected}.`)
  } catch {
    console.error(`[context-curator] ${linkPath} exists but cannot be resolved.`)
  }
  console.error('[context-curator] Remove that directory/link (not the target) and re-run this script.')
  process.exit(1)
}

mkdirSync(dirname(linkPath), { recursive: true })
symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
console.log(`[context-curator] linked host packages: ${linkPath} -> ${target}`)