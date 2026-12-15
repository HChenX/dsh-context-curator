import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const candidates = [
  process.env.DSH_ROOT,
  'C:\\Users\\HChen\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh',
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
