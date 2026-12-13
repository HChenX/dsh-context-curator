/**
 * Compare the curator presets' plugin trees with the shipped `ptc` preset.
 *
 * Both the production and benchmark presets are copies of the upstream
 * composition with one backend row replaced. These copies are the plugin's
 * largest upgrade risk; this check fails when the host preset gains, removes,
 * or changes a row and a curator copy was not updated. It intentionally ignores
 * the preset id/name/order and the compaction backend row, which are the only
 * allowed differences.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findHostPackages } from './host-packages.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const host = findHostPackages()
if (host === undefined) {
  console.error('[context-curator] cannot find the DeepSeek Harness installation; skipping preset drift check.')
  process.exit(1)
}

const require = createRequire(join(host, 'dsh-compaction-basic', 'package.json'))
const yaml = require('js-yaml')

/** Preserve a `!!js` scalar as an inert marker; the value is platform-specific. */
const jsExpression = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: data => ({ __jsExpr: data }),
})
const schema = yaml.DEFAULT_SCHEMA.extend([jsExpression])
const load = path => yaml.load(readFileSync(path, 'utf8'), { schema })

/** Read one preset's plugin list from a patch document. */
function pluginsOf(document, presetId) {
  for (const entry of document) {
    for (const row of entry.insert ?? []) {
      if (row.id === presetId) return row.config?.plugins
    }
  }
  return undefined
}

/** Drop the backend row that is allowed to differ between the two presets. */
function normalizePlugins(plugins) {
  return plugins.map(row => {
    if (!Array.isArray(row.config)) return row
    const config = row.id === 'compaction'
      ? row.config.filter(child => (
        child.name !== '@deepseek-ai/dsh-compaction-basic'
        && child.name !== '@local/dsh-context-curator/engine'
      ))
      : row.config
    return { ...row, config: normalizePlugins(config) }
  })
}

/** Stable JSON so object key order is not treated as drift. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
}

/** Print the first structural difference. */
function diff(path, left, right) {
  if (JSON.stringify(left) === JSON.stringify(right)) return false
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) {
      console.error(`[context-curator] ${path}: length ${left.length} (shipped) != ${right.length} (curator)`)
      return true
    }
    for (let index = 0; index < left.length; index += 1) {
      if (diff(`${path}[${index}]`, left[index], right[index])) return true
    }
    return false
  }
  if (left !== null && right !== null && typeof left === 'object' && typeof right === 'object') {
    for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
      if (diff(`${path}.${key}`, left[key], right[key])) return true
    }
    return false
  }
  console.error(`[context-curator] ${path}: shipped=${JSON.stringify(left)} curator=${JSON.stringify(right)}`)
  return true
}

const shipped = pluginsOf(load(join(host, 'dsh-web-app', 'presets', 'ptc.patch.yml')), 'preset-ptc')
const curator = pluginsOf(load(join(root, 'cordis.patch.yml')), 'preset-curator')
const bench = pluginsOf(load(join(root, 'cordis.patch.yml')), 'preset-curator-bench')
if (shipped === undefined || curator === undefined) {
  console.error('[context-curator] cannot read preset-ptc or preset-curator from the patch documents.')
  process.exit(1)
}
if (bench === undefined) {
  console.error('[context-curator] cannot read preset-curator-bench from the patch document.')
  process.exit(1)
}

const left = canonical(normalizePlugins(shipped))
const right = canonical(normalizePlugins(curator))
if (diff('preset-curator.plugins', left, right)) {
  console.error('[context-curator] curator preset drifted from the shipped ptc composition.')
  process.exit(1)
}
if (diff('preset-curator-bench.plugins', right, canonical(normalizePlugins(bench)))) {
  console.error('[context-curator] bench preset drifted structurally from the curator composition.')
  process.exit(1)
}
console.log('[context-curator] preset drift check passed: curator matches ptc and bench matches curator except the compaction backend.')