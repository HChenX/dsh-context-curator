/**
 * Package root: the single Host runtime row. Its Config is the live settings
 * form served on the plugin detail page, and the same bare-package row carries
 * the browser half that renders that form.
 */

export { CuratorRuntime, CuratorRuntime as default } from './runtime.js'
export { CuratorEngine } from './engine.js'

/** Stable Cordis plugin name used by loader diagnostics. */
export const name = 'context-curator-runtime'
