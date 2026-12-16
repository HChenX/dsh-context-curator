/**
 * Host-level settings and health service.
 *
 * Loaded agent presets are bound automatically after service init yields, so
 * installing and enabling the bundle requires no manual profile edit. The root
 * bundle patch handles root-level providers, and disposal restores only the
 * exact in-memory preset edits made here.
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
    // The loader is waiting for this init to settle; bind on the next turn.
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
    this.modeBindings = await bindLoadedPresets(this.modeLoader, (event, fields) => {
      try {
        this.ctx.logger?.info?.(
          `[context-curator] ${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}`,
        )
      } catch {
        // Binding diagnostics never alter ownership.
      }
    })
    this.health.set('modes', { bound: [...this.modeBindings.keys()] })
  }

  currentConfig() {
    const live = {}
    for (const [key, value] of Object.entries(this.initialConfig ?? {})) {
      live[key] = value !== null && typeof value === 'object' && typeof value.get === 'function'
        ? value.get()
        : value
    }
    return mergeSettings(this.defaults, live)
  }

  /** Engines publish their last observed state; this is diagnostic only. */
  publish(scope, state) {
    this.health.set(scope, state)
  }

  /** A detached, serialisable health view; diagnostics never expose content. */
  snapshot() {
    return structuredClone(Object.fromEntries(this.health))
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
