import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// `npm root -g` is the only way to find a global install here, and it is an
// external process: with one resolver per test file (`node --test` forks them
// all at once) a slow machine can push a single call past its timeout, which
// used to fail that whole file with "Cannot locate DSH". Discover once, then
// share the answer, and retry the probe instead of accepting a transient miss.
const CACHE_FILE = path.join(os.tmpdir(), 'curator-dsh-root.cache')
const PROBE_ATTEMPTS = 3
const PROBE_TIMEOUT_MS = 30_000

function usableRoot(candidate) {
  return typeof candidate === 'string' && candidate.length > 0
    && existsSync(path.join(candidate, 'package.json'))
}

function cachedRoot() {
  try {
    const text = readFileSync(CACHE_FILE, 'utf8').trim()
    return usableRoot(text) ? text : undefined
  } catch {
    return undefined
  }
}

function rememberRoot(root) {
  try {
    writeFileSync(CACHE_FILE, `${root}\n`, 'utf8')
  } catch {
    // The cache is an optimisation; a read-only tmp directory is not fatal.
  }
}

function globalDshRoot() {
  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
    try {
      const root = (process.platform === 'win32'
        ? execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'npm root -g'], {
          encoding: 'utf8', windowsHide: true, timeout: PROBE_TIMEOUT_MS,
        })
        : execFileSync('npm', ['root', '-g'], {
          encoding: 'utf8', windowsHide: true, timeout: PROBE_TIMEOUT_MS,
        })).trim()
      const candidate = path.join(root, '@deepseek-ai', 'dsh')
      if (usableRoot(candidate)) return candidate
    } catch {
      // A probe that timed out is retried; the last failure falls through.
    }
  }
  return undefined
}

const candidates = [
  process.env.DSH_ROOT,
  cachedRoot(),
  globalDshRoot(),
  '/usr/local/lib/node_modules/@deepseek-ai/dsh',
  '/usr/lib/node_modules/@deepseek-ai/dsh',
].filter(Boolean)
const root = candidates.find(usableRoot)
if (root === undefined) {
  throw new Error('Cannot locate DSH for tests. Set DSH_ROOT to the installed @deepseek-ai/dsh package.')
}
if (process.env.DSH_ROOT !== root) rememberRoot(root)
const requireFromDsh = createRequire(path.join(root, 'package.json'))

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@deepseek-ai/')) {
    try {
      return { url: pathToFileURL(requireFromDsh.resolve(specifier)).href, shortCircuit: true }
    } catch {
      // Let Node produce the normal module-not-found diagnostic.
    }
  }
  return nextResolve(specifier, context)
}
