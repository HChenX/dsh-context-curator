/**
 * Host-level automatic curation runtime.
 *
 * The runtime does not mount another compaction provider. On each new Agent it
 * finds that Agent's existing scoped compaction service and installs one
 * stable controller wrapper. This covers shipped, custom and future presets
 * without copying their tool, persona or isolation composition.
 */

import { Service } from '@deepseek-ai/cordis'
import { resolveConfig } from './config.js'
import { attachRuntime, detachRuntime } from './attach.js'
import { Config, mergeSettings } from './settings.js'

let runtimeSequence = 0

export class CuratorRuntime extends Service {
  static inject = ['agents']
  static Config = Config

  constructor(ctx, config = {}) {
    super(ctx, 'curatorRuntime')
    this.initialConfig = config
    this.defaults = resolveConfig({})
    this.warningKey = ''
    this.ownerId = `curator-runtime-${++runtimeSequence}`
    this.controllers = new Map()
    this.skipped = new Map()
    this.listening = false
    this.ctx.effect(() => () => this.teardown(), 'context-curator.runtime')
  }

  /**
   * Resolve the live Loader row into the controller's internal config shape.
   * The object passed to the constructor is Loader-owned; volatile edits mutate
   * its fields, so every read reflects the current form value.
   */
  currentConfig() {
    const warnings = []
    const live = {}
    for (const [key, value] of Object.entries(this.initialConfig ?? {})) {
      live[key] = value !== null && typeof value === 'object' && typeof value.get === 'function'
        ? value.get()
        : value
    }
    const result = mergeSettings(this.defaults, live, warnings)
    const key = warnings.join('\n')
    if (key !== this.warningKey) {
      this.warningKey = key
      for (const warning of warnings) {
        try {
          this.ctx.logger?.warn?.(`[context-curator] settings guardrail: ${warning}`)
        } catch {
          // Configuration warnings are best-effort.
        }
      }
    }
    return result
  }

  async [Service.init]() {
    if (this.listening) return
    this.listening = true
    this.ctx.on('agent/created', ({ agent }) => {
      this.consider(agent)
    })
  }

  /** Preset identity for logs and exclusions; null when the host cannot tell. */
  presetOf(agent) {
    try {
      const presets = this.ctx.get?.('agentPresets')
      const composition = presets?.inspectCompositions?.(agent.ctx)?.[0]
      if (typeof composition?.id === 'string') return composition.id
      const recorded = presets?.presetForSession?.(agent.session)
      return typeof recorded === 'string' ? recorded : null
    } catch {
      return null
    }
  }

  /** Record a skip once per preset/reason instead of every new Agent. */
  skip(reason, presetId, agent) {
    const key = `${presetId ?? 'unknown'}\u0000${reason}`
    if (!this.skipped.has(key)) {
      this.skipped.set(key, true)
      this.record('runtime-skip', { preset: presetId, reason })
    }
    return { ok: false, reason, preset: presetId, agent }
  }

  /** Attach one newly created Agent. Existing Agents are never enumerated. */
  consider(agent) {
    const presetId = this.presetOf(agent)
    if (presetId !== null && this.currentConfig().excludePresets.includes(presetId)) {
      return this.skip('excluded-preset', presetId, agent)
    }
    let engine
    try {
      engine = agent?.ctx?.get?.('compaction')
    } catch {
      engine = undefined
    }
    if (engine === undefined || engine === null) return this.skip('no-compaction-service', presetId, agent)

    let result
    try {
      result = attachRuntime(engine, () => this.currentConfig(), { agent, ownerId: this.ownerId })
    } catch (error) {
      this.record('runtime-skip', {
        preset: presetId,
        reason: 'attach-failed',
        error: error instanceof Error ? error.message : String(error),
      })
      return { ok: false, reason: 'attach-failed', preset: presetId, agent }
    }
    if (result.ok !== true) return this.skip(result.reason, presetId, agent)

    const known = this.controllers.get(engine)
    if (known !== result.controller) {
      this.controllers.set(engine, result.controller)
    }
    this.record(result.reused ? 'runtime-admit' : 'runtime-attach', {
      preset: presetId,
      owner: result.controller.ownerId,
    })
    return result
  }

  record(event, fields) {
    try {
      this.ctx.logger?.info?.(
        `[context-curator] ${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}`,
      )
    } catch {
      // Runtime diagnostics are best-effort.
    }
  }

  /** Disable all controllers owned by this runtime and restore delegation. */
  teardown() {
    for (const [engine, controller] of this.controllers) {
      detachRuntime(engine, controller)
      this.record('runtime-detach', { owner: controller.ownerId })
    }
    this.controllers.clear()
  }
}

export default CuratorRuntime
