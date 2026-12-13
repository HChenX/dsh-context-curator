#!/usr/bin/env node
/**
 * Verify the package installed in a DSH profile against this checkout.
 *
 * This is the non-destructive half of deployment verification: it checks the
 * installed version, the shipped file hashes, the host-package junction, and
 * the pinned Harness version. It cannot confirm that the running Host loaded
 * the new module generation; `plugin_manager` reports that separately as
 * `restart-required`.
 *
 * Usage: node scripts/verify-install.mjs [--profile <path>]
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const profileFlag = args.indexOf('--profile')
const profileInput = profileFlag >= 0 && args[profileFlag + 1] !== undefined
  ? args[profileFlag + 1]
  : process.env.DSH_PROFILE
const profile = profileInput === undefined || profileInput.length === 0
  ? join(homedir(), '.dsh', 'profiles', 'web')
  : isAbsolute(profileInput) || profileInput.includes('/') || profileInput.includes('\\')
    ? resolve(profileInput)
    : join(homedir(), '.dsh', 'profiles', profileInput)
const installed = join(profile, 'node_modules', '@local', 'dsh-context-curator')

const problems = []
const check = (condition, message) => {
  if (!condition) problems.push(message)
}

if (!existsSync(installed)) {
  console.error(`[context-curator] installed package not found: ${installed}`)
  process.exit(1)
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const sourceManifest = readJson(join(root, 'package.json'))
const installedManifest = readJson(join(installed, 'package.json'))
check(
  sourceManifest.version === installedManifest.version,
  `version differs: source ${sourceManifest.version}, installed ${installedManifest.version}`,
)

/** Expand a package `files` entry into concrete relative file paths. */
function expand(entry) {
  const absolute = join(root, entry)
  if (!existsSync(absolute)) return []
  if (!statSync(absolute).isDirectory()) return [entry]
  const files = []
  for (const name of readdirSync(absolute)) {
    files.push(...expand(join(entry, name)))
  }
  return files
}

const shipped = new Set([
  ...sourceManifest.files.flatMap(expand),
  'package.json',
  'README.md',
  'LICENSE',
])

const profileManifestPath = join(profile, 'package.json')
if (existsSync(profileManifestPath)) {
  const dependency = readJson(profileManifestPath).dependencies?.[sourceManifest.name]
  if (typeof dependency === 'string' && (dependency.startsWith('file:') || dependency.startsWith('link:'))) {
    const raw = dependency.slice(5)
    const dependencyPath = isAbsolute(raw) ? raw : resolve(profile, raw)
    if (!existsSync(dependencyPath)) {
      problems.push(`profile dependency source is missing: ${dependency}`)
    }
  }
}
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
for (const relativePath of [...shipped].sort()) {
  const sourcePath = join(root, relativePath)
  const installedPath = join(installed, relativePath)
  if (!existsSync(sourcePath)) continue
  if (!existsSync(installedPath)) {
    problems.push(`missing installed file: ${relativePath}`)
    continue
  }
  if (hash(sourcePath) !== hash(installedPath)) {
    problems.push(`content differs: ${relativePath}`)
  }
}

const hostLink = join(installed, 'node_modules', '@deepseek-ai')
check(existsSync(hostLink), `host-package junction missing: ${hostLink}`)
if (existsSync(hostLink)) {
  const resolved = realpathSync.native(hostLink)
  // The junction points at <dsh>/node_modules/@deepseek-ai; the main package
  // manifest sits two levels above that directory.
  const hostManifest = join(resolved, '..', '..', 'package.json')
  if (!existsSync(hostManifest)) {
    problems.push(`host package manifest not found through ${hostLink}`)
  } else {
    const hostVersion = readJson(hostManifest).version
    check(
      sourceManifest.engines?.dsh === `=${hostVersion}`,
      `engines.dsh is ${sourceManifest.engines?.dsh}; installed Harness is ${hostVersion}`,
    )
  }
}

if (problems.length > 0) {
  console.error(`[context-curator] install verification failed for ${installed}:`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}

console.log(`[context-curator] install verified: ${installed}`)
console.log(`  version ${installedManifest.version}; ${shipped.size} files; host link ${hostLink}`)
console.log('  If this was installed while DSH was running, restart DSH to load the new module generation.')