/**
 * Bind existing mode declarations to the curator by editing their runtime
 * loader configuration. No duplicate mode is created and no compaction method
 * is wrapped. The caller owns when the edit is applied and how it is restored.
 */

const CURATOR_ENGINE = '@hchenx/dsh-context-curator/engine'
const BASIC_ENGINE = '@deepseek-ai/dsh-compaction-basic'

function bindRow(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return { row, changed: false }
  let changed = false
  let next = row
  if (row.id === 'compaction-basic' && row.name === BASIC_ENGINE) {
    const { config: _discarded, ...rest } = row
    next = { ...rest, id: 'curator-compaction', name: CURATOR_ENGINE }
    changed = true
  } else if (row.id === 'tool-result-pruner' && row.disabled !== true) {
    // Curator clearing is part of its checkpoint transaction. The shipped
    // pruner must not write independently during a curated session.
    next = { ...row, disabled: true }
    changed = true
  } else if (row.group === true && Array.isArray(row.config)) {
    const children = []
    for (const child of row.config) {
      const result = bindRow(child)
      children.push(result.row)
      changed = changed || result.changed
    }
    if (changed) next = { ...row, config: children }
  }
  return { row: next, changed }
}

/**
 * Return a structurally shared preset config with its compaction provider
 * replaced. Function values and unrelated plugin configuration stay untouched.
 */
export function bindPresetConfig(config) {
  if (config === null || typeof config !== 'object' || !Array.isArray(config.plugins)) {
    return { config, changed: false }
  }
  const plugins = []
  let changed = false
  for (const plugin of config.plugins) {
    const result = bindRow(plugin)
    plugins.push(result.row)
    changed = changed || result.changed
  }
  return changed ? { config: { ...config, plugins }, changed: true } : { config, changed: false }
}

/**
 * Apply the binding to every loaded preset declaration that still names the
 * basic provider. Existing Agents keep the generation they already mounted;
 * only later compositions use the edited declaration.
 */
export async function bindLoadedPresets(loader, report = () => {}) {
  if (loader === undefined || loader === null || typeof loader.update !== 'function'
    || loader.store === null || typeof loader.store !== 'object') {
    return new Map()
  }
  await loader.await?.()
  const originals = new Map()
  for (const entry of Object.values(loader.store)) {
    if (entry?.options?.name !== '@deepseek-ai/dsh-agent-preset') continue
    const original = entry.options.config
    const result = bindPresetConfig(original)
    if (!result.changed) continue
    try {
      await loader.update(entry.options.id, { config: result.config })
      originals.set(entry.options.id, { original, applied: result.config })
      report('mode-bound', { entry: entry.options.id, preset: original.id })
    } catch (error) {
      report('mode-bind-failed', {
        entry: entry.options.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return originals
}

/** Restore only declarations whose config is still the exact edit we applied. */
export async function restoreLoadedPresets(loader, originals, report = () => {}) {
  if (originals === undefined || originals === null || loader?.store === undefined) return
  for (const [id, saved] of originals) {
    const current = loader.store[id]?.options?.config
    if (current !== saved.applied) continue
    try {
      await loader.update(id, { config: saved.original })
      report('mode-restored', { entry: id })
    } catch (error) {
      report('mode-restore-failed', {
        entry: id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
