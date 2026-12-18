import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

function globalDshRoot() {
  try {
    const root = (process.platform === 'win32'
      ? execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'npm root -g'], {
        encoding: 'utf8', windowsHide: true, timeout: 10_000,
      })
      : execFileSync('npm', ['root', '-g'], {
        encoding: 'utf8', windowsHide: true, timeout: 10_000,
      })).trim()
    return path.join(root, '@deepseek-ai', 'dsh')
  } catch {
    return undefined
  }
}

const candidates = [
  process.env.DSH_ROOT,
  globalDshRoot(),
  '/usr/local/lib/node_modules/@deepseek-ai/dsh',
  '/usr/lib/node_modules/@deepseek-ai/dsh',
].filter(Boolean)
const root = candidates.find(candidate => existsSync(path.join(candidate, 'package.json')))
if (root === undefined) {
  throw new Error('Cannot locate DSH for tests. Set DSH_ROOT to the installed @deepseek-ai/dsh package.')
}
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
