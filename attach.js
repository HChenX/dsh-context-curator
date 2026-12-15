/**
 * Stable, idempotent attachment of a CuratorController over an existing
 * compaction service instance.
 *
 * Only own methods are installed once per service; the prototype and the
 * backend's config are untouched. All private DSH assumptions are captured in
 * this adapter so a future public middleware seam only has to replace it.
 */

import { CuratorController } from './controller.js'

export const ATTACHMENT = Symbol.for('@hchenx/dsh-context-curator/attachment')
const METHODS = ['compactIfNeeded', 'compactRegion', 'summarize']

/** Capture callable methods from the current instance/prototype chain. */
function capture(engine) {
  if (engine === null || typeof engine !== 'object' || engine.ctx === undefined) return null
  const original = {}
  for (const method of METHODS) {
    if (typeof engine[method] !== 'function') return null
    original[method] = engine[method]
  }
  return original
}

function install(engine, marker) {
  const previous = new Map()
  try {
    for (const method of METHODS) {
      previous.set(method, Object.getOwnPropertyDescriptor(engine, method))
      const wrapper = function (...args) {
        const current = engine[ATTACHMENT]?.current
        if (current !== undefined && current !== null) return current[method](...args)
        const original = engine[ATTACHMENT]?.original?.[method]
        if (typeof original !== 'function') throw new Error(`context-curator: missing original ${method}`)
        return original.call(this, ...args)
      }
      Object.defineProperty(engine, method, {
        configurable: true,
        writable: true,
        enumerable: false,
        value: wrapper,
      })
    }
    Object.defineProperty(engine, ATTACHMENT, {
      configurable: true,
      writable: true,
      enumerable: false,
      value: marker,
    })
  } catch (error) {
    for (const method of METHODS) {
      const descriptor = previous.get(method)
      try {
        if (descriptor === undefined) delete engine[method]
        else Object.defineProperty(engine, method, descriptor)
      } catch {
        // The original failure is the useful diagnostic.
      }
    }
    try {
      delete engine[ATTACHMENT]
    } catch {
      // Best-effort rollback.
    }
    throw error
  }
}

/** Current attachment marker, for diagnostics and tests. */
export function attachmentOf(engine) {
  return engine?.[ATTACHMENT]
}

/**
 * Attach a runtime controller to a newly created Agent's backend and admit
 * only Agents created under the active runtime instance.
 */
export function attachRuntime(engine, baseline, options) {
  const existing = attachmentOf(engine)
  if (existing?.owner === 'runtime' && existing.current?.active === true
    && existing.current.ownerId === options.ownerId) {
    existing.current.admit(options.agent)
    return { ok: true, controller: existing.current, reused: true }
  }
  const original = existing?.original ?? capture(engine)
  if (original === null) return { ok: false, reason: 'incompatible-backend' }
  const controller = new CuratorController(engine, baseline, original, {
    ownerId: options.ownerId,
  })
  controller.admit(options.agent)
  if (existing === undefined) {
    install(engine, { owner: 'runtime', original, current: controller })
  } else {
    const previous = existing.current
    existing.current = controller
    if (previous !== undefined && previous !== null) previous.deactivate()
  }
  return { ok: true, controller, reused: false }
}

/** Runtime disposal: stop only if this controller is still the active one. */
export function detachRuntime(engine, controller) {
  const marker = attachmentOf(engine)
  if (marker?.owner !== 'runtime' || marker.current !== controller) {
    controller?.deactivate()
    return false
  }
  marker.current = null
  controller.deactivate()
  return true
}
