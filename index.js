/**
 * DeepSeek Harness package root: the profile-level settings row.
 *
 * `dsh-client-modules` attaches a package's browser half (`./client`) to the
 * Loader row whose specifier is this bare package name, so this row keeps that
 * name; a subpath row never composes a browser half. The row provides the live
 * `ctx.curatorSettings` service the preset engine reads, and its browser half
 * opens the settings form on the Plugins page.
 *
 * The compaction engine itself lives in `./engine`; the bundle patch mounts it
 * inside each agent preset, not at profile level.
 */

export { CuratorSettings, CuratorSettings as default } from './settings.js'

/** Stable Cordis plugin name used by loader diagnostics. */
export const name = 'context-curator-settings'