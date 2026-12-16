/**
 * Host-level settings and health service.
 *
 * Context ownership belongs to CuratorEngine, which each mode mounts in place
 * of its compaction provider. This service deliberately knows nothing about
 * another engine and never attaches, wraps, or delegates to one.
 */

import { Service } from '@deepseek-ai/cordis'
import { resolveConfig } from './config.js'
import { Config, mergeSettings } from './settings.js'
import { bindLoadedPresets, restoreLoadedPresets } from './mode-binding.js'

export class CuratorRuntime extends Service {
  static Config = Config
  static inject = ['loader']

  constructor(ctx, config = {}) {
    super(ctx, 'curatorRuntime')
    this.initialConfig = config
    this.defaults = resolveConfig({})
    this.warningKey = ''
    this.health = new Map()
    this.modeBindings = new Map()
    this.modeLoader = undefined
    this.bindTimer = undefined
    this.bindPromise = undefined
    this.ctx.effect(() => () => this.teardown(), 'context-curator.runtime')
  }

  async [Service.init]() {
    const loader = this.ctx.get?.('loader') ?? this.ctx.loader
    this.modeLoader = loader
    // Do not await loader.await() inside this service init: the loader is
    // waiting for this init to settle, so that would deadlock plugin boot.
    // Bind after init returns, when loader.await() can drain normally.
    this.bindTimer = setTimeout(() => {
      this.bindTimer = undefined
      this.bindPromise = this.bindModes().catch(error => {
        this.health.set('modes', {
          bound: [],
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }, 0)
  }

  async bindModes() {
    const loader = this.modeLoader
    this.modeBindings = await bindLoadedPresets(loader, (event, fields) => {
      try {
        this.ctx.logger?.info?.(
          `[context-curator] ${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}`,
        )
      } catch {
        // Mode binding diagnostics are best-effort.
      }
    })
    this.health.set('modes', { bound: [...this.modeBindings.keys()] })
  }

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

  /** Engines publish their last observed state; this is diagnostic only. */
  publish(scope, state) {
    this.health.set(scope, state)
  }

  async teardown() {
    if (this.bindTimer !== undefined) {
      clearTimeout(this.bindTimer)
      this.bindTimer = undefined
    }
    try {
      await this.bindPromise
    } catch {
      // A failed bind has no applied declarations to restore.
    }
    await restoreLoadedPresets(this.modeLoader, this.modeBindings, (event, fields) => {
      try {
        this.ctx.logger?.info?.(
          `[context-curator] ${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}`,
        )
      } catch {
        // Restore diagnostics are best-effort.
      }
    })
    this.modeBindings.clear()
    this.health.clear()
  }
}

export default CuratorRuntime
