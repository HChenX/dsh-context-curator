/**
 * Durable, user-invoked profile composition for the curator.
 *
 * A profile's cordis.patch.yml is a persistent user layer. Attaching rewrites
 * that layer to replace every shipped compaction provider and independent
 * surface mutator with one curator engine. It is deliberately not a runtime
 * mutation: a restart composes the same result, and an uninstalled curator
 * leaves no native fallback row behind.
 */

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Document, parseDocument } from 'yaml'

export const CURATOR_ENGINE = '@hchenx/dsh-context-curator/engine'
export const BASIC_ENGINE = '@deepseek-ai/dsh-compaction-basic'
export const PRUNER_ENGINE = '@deepseek-ai/dsh-compaction-tool-result-pruner'
export const IMAGE_ENGINE = '@deepseek-ai/dsh-compaction-image-offload'
const MARKER = 'curator-managed-composition'
const STATE_FILE = 'curator-provision.json'

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** True only for the untouched template (`[]` plus comments) or an empty file. */
export function isEmptyProfilePatch(text) {
  const withoutComments = text.split(/\r?\n/).filter(line => !/^\s*#/.test(line)).join('\n').trim()
  return withoutComments === '' || withoutComments === '[]'
}

function rewritePluginList(doc, sequence) {
  let changed = false
  for (const item of [...sequence.items]) {
    const name = item.get('name')
    if (name === BASIC_ENGINE) {
      item.set('id', 'curator-compaction')
      item.set('name', CURATOR_ENGINE)
      item.delete('config')
      changed = true
      continue
    }
    if (name === PRUNER_ENGINE || name === IMAGE_ENGINE) {
      sequence.items.splice(sequence.items.indexOf(item), 1)
      changed = true
      continue
    }
    const child = item.get('config', true)
    if (item.get('group') === true && child?.constructor?.name === 'YAMLSeq') {
      changed = rewritePluginList(doc, child) || changed
    }
  }
  return changed
}

/**
 * Build a standalone profile patch from a `dsh --dump-default-config` YAML
 * document. Existing comments and `!!js` tags in cloned preset rows remain
 * AST nodes, so they are serialised back with their tags intact.
 */
export function buildProvisionedPatch(defaultConfigText) {
  const source = parseDocument(defaultConfigText)
  if (source.errors.length > 0) throw new Error(`cannot parse DSH default config: ${source.errors[0].message}`)
  const rows = source.toJS()
  if (!Array.isArray(rows) || !source.contents?.items) throw new Error('DSH default config is not a row list')
  const out = new Document()
  out.contents = out.createNode([])
  const summary = { rootProviders: [], presets: [] }

  for (const [index, row] of rows.entries()) {
    const names = []
    const collect = (value) => {
      if (Array.isArray(value)) {
        for (const child of value) collect(child)
      } else if (value !== null && typeof value === 'object') {
        if (value.name === BASIC_ENGINE) names.push(BASIC_ENGINE)
        if (value.name === PRUNER_ENGINE || value.name === IMAGE_ENGINE) names.push(value.name)
        if (Array.isArray(value.plugins)) collect(value.plugins)
        if (Array.isArray(value.config)) collect(value.config)
      }
    }
    collect(row)
    const isPreset = row?.config !== null && typeof row?.config === 'object'
      && Array.isArray(row.config.plugins)
    if (isPreset) {
      const clone = source.contents.items[index].clone()
      const plugins = clone.get('config', true).get('plugins', true)
      if (!rewritePluginList(out, plugins)) continue
      const entry = out.createNode({ id: row.id })
      entry.set('config', clone.get('config', true))
      out.contents.items.push(entry)
      summary.presets.push(row.id)
      continue
    }
    if (names.includes(BASIC_ENGINE)) {
      out.contents.items.push(out.createNode({ id: row.id, disabled: true }))
      summary.rootProviders.push(row.id)
    }
    if (names.includes(PRUNER_ENGINE)) {
      out.contents.items.push(out.createNode({ id: row.id, disabled: true }))
      summary.rootProviders.push(row.id)
    }
    if (names.includes(IMAGE_ENGINE)) {
      out.contents.items.push(out.createNode({ id: row.id, disabled: true }))
      summary.rootProviders.push(row.id)
    }
  }

  if (summary.rootProviders.length === 0 && summary.presets.length === 0) {
    throw new Error('the composed profile contains no recognized compaction provider to replace')
  }
  // The root curator owns compaction for profiles/agents that do not use an
  // agent preset. Preset rows above carry their own isolated curator engine.
  out.contents.items.push(out.createNode({
    insert: [{ id: 'curator-compaction', name: CURATOR_ENGINE, config: {} }],
  }))
  summary.rootProviders = [...new Set(summary.rootProviders)]
  return {
    text: `# ${MARKER}\n# Remove with scripts/provision.mjs detach. Do not edit this block by hand.\n${out.toString()}# /${MARKER}\n`,
    summary,
  }
}

export function provisionProfile(profileDirectory, defaultConfigText) {
  const patchFile = path.join(profileDirectory, 'cordis.patch.yml')
  const stateFile = path.join(profileDirectory, STATE_FILE)
  const backup = path.join(profileDirectory, 'cordis.patch.yml.curator-original')
  if (!existsSync(patchFile)) throw new Error(`profile patch is missing: ${patchFile}`)
  const original = readFileSync(patchFile, 'utf8')
  if (existsSync(stateFile)) {
    let state
    try { state = JSON.parse(readFileSync(stateFile, 'utf8')) } catch { state = null }
    if (state !== null && sha256(original) === state.patchHash) {
      throw new Error('curator composition is already attached to this profile')
    }
    // A detached profile should not retain state. Recover from an older
    // implementation that restored the patch but left its manifest behind.
    if (state !== null && sha256(original) === state.originalHash
      && existsSync(backup) && sha256(readFileSync(backup, 'utf8')) === state.originalHash) {
      rmSync(stateFile, { force: true })
      rmSync(backup, { force: true })
    } else {
      throw new Error('curator provisioning state exists but the profile patch does not match it; inspect before continuing')
    }
  }
  if (!isEmptyProfilePatch(original)) {
    throw new Error('cordis.patch.yml already has active entries; refusing to overwrite a hand-written profile layer')
  }
  const generated = buildProvisionedPatch(defaultConfigText)
  copyFileSync(patchFile, backup)
  writeFileSync(patchFile, generated.text, 'utf8')
  const state = {
    version: 1,
    packageVersion: '0.7.0',
    originalHash: sha256(original),
    patchHash: sha256(generated.text),
    summary: generated.summary,
    attachedAt: new Date().toISOString(),
  }
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  return { patchFile, stateFile, ...generated.summary }
}

export function detachProfile(profileDirectory) {
  const patchFile = path.join(profileDirectory, 'cordis.patch.yml')
  const stateFile = path.join(profileDirectory, STATE_FILE)
  if (!existsSync(stateFile)) throw new Error('curator composition is not attached to this profile')
  const state = JSON.parse(readFileSync(stateFile, 'utf8'))
  const current = readFileSync(patchFile, 'utf8')
  if (sha256(current) !== state.patchHash) {
    throw new Error('cordis.patch.yml was edited after attach; refusing to overwrite it. Merge or restore it manually.')
  }
  const backup = path.join(profileDirectory, 'cordis.patch.yml.curator-original')
  if (!existsSync(backup) || sha256(readFileSync(backup, 'utf8')) !== state.originalHash) {
    throw new Error('the original profile patch backup is missing or changed; refusing to detach')
  }
  writeFileSync(patchFile, readFileSync(backup, 'utf8'), 'utf8')
  rmSync(stateFile, { force: true })
  rmSync(backup, { force: true })
  return { patchFile, restored: true }
}

export function inspectProfile(profileDirectory) {
  const patchFile = path.join(profileDirectory, 'cordis.patch.yml')
  const stateFile = path.join(profileDirectory, STATE_FILE)
  if (!existsSync(stateFile)) return { attached: false, patchFile }
  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf8'))
    const currentMatches = existsSync(patchFile) && sha256(readFileSync(patchFile, 'utf8')) === state.patchHash
    return { attached: true, currentMatches, version: state.version, summary: state.summary, attachedAt: state.attachedAt }
  } catch {
    return { attached: false, corruptState: true, patchFile }
  }
}

export function profileDirectory(dshHome, name) {
  return path.join(dshHome, 'profiles', name)
}
