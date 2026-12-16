/**
 * Host-level settings and health service.
 *
 * Context ownership belongs to CuratorEngine, which each mode mounts in place
 * of its compaction provider. This service deliberately knows nothing about
 * another engine and never edits compositions, attaches, wraps, or delegates.
 * A composition that names the curator engine is the durable ownership
 * declaration; there is no process-local takeover step.
 */

import { Service } from '@deepseek-ai/cordis'
import { resolveConfig } from './config.js'
import { Config, mergeSettings } from './settings.js'
import { assertProfileOwnership } from './provisioning.js'

export class CuratorRuntime extends Service {
  static Config = Config

  constructor(ctx, config = {}) {
    super(ctx, 'curatorRuntime')
    assertProfileOwnership()
    this.initialConfig = config
    this.defaults = resolveConfig({})
    this.warningKey = ''
    this.health = new Map()
    this.ctx.effect(() => () => this.teardown(), 'context-curator.runtime')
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
    this.health.clear()
  }
}

export default CuratorRuntime
