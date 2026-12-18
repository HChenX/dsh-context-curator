/**
 * Test-only DSH Host plugin used by scripts/verify-host.mjs. It lives only in
 * a throwaway profile, never requests a model, and writes a content-free JSON
 * observation to CURATOR_PROBE_OUT.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

function moduleNamesFromTree(tree) {
  const names = []
  if (tree === undefined || typeof tree.entries !== 'function') return names
  for (const entry of tree.entries()) {
    if (entry?.options?.group || entry?.disabled || entry?.fiber?.state !== 2) continue
    if (typeof entry.options.name === 'string') names.push(entry.options.name)
  }
  return [...new Set(names)].sort()
}

async function validateHostSettings(ctx) {
  const result = {
    api: 'settings.update -> ConfigEditor -> Cordis Config["~standard"].validate',
    cases: [],
    errors: [],
  }
  const settings = ctx.get('settings')
  if (settings === undefined || typeof settings.describe !== 'function'
    || typeof settings.update !== 'function') {
    result.error = 'settings service is unavailable'
    return result
  }
  const describe = () => settings.describe().find(row => row.ns === 'curator-runtime'
    || String(row.ns ?? '').includes('curator'))
  const row = await describe()
  if (row === undefined) {
    result.error = 'curator settings row is unavailable'
    return result
  }
  const document = settings.documentPath
  if (typeof document !== 'string') {
    result.error = 'settings document path is unavailable'
    return result
  }
  const invalidCases = [
    {
      name: 'illegal-budget-relation',
      patch: { triggerPercent: 20, targetPercent: 24 },
    },
    {
      name: 'half-paired-summary-route',
      patch: { summarizationProvider: 'provider-only', summarizationModel: '' },
    },
    {
      name: 'incomplete-model-policy',
      patch: { modelPolicies: [{ provider: 'p', model: 'm', triggerPercent: 60 }] },
    },
  ]
  for (const item of invalidCases) {
    const fresh = await describe()
    const before = readFileSync(document, 'utf8')
    let rejected = false
    let message = null
    try {
      await settings.update(fresh.ns, item.patch, fresh.revision)
    } catch (error) {
      rejected = true
      message = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500)
    }
    const after = readFileSync(document, 'utf8')
    result.cases.push({
      name: item.name,
      rejected,
      unchanged: before === after,
    })
    if (message !== null) result.errors.push(`${item.name}: ${message}`)
  }
  try {
    const runtime = ctx.get('curatorRuntime')
    const live = runtime?.currentConfig?.()
    result.runtimeConfigHealthy = live !== undefined && Number.isFinite(live.triggerPercent)
    result.runtimeTrigger = live?.triggerPercent ?? null
  } catch (error) {
    result.runtimeConfigHealthy = false
    result.runtimeConfigError = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
  }

  // Legal partial updates and an explicit empty pair reset must still save.
  const triggerRow = await describe()
  await settings.update(triggerRow.ns, { triggerPercent: 56 }, triggerRow.revision)
  const afterTrigger = await describe()
  result.partialUpdate = {
    persisted: afterTrigger.value.triggerPercent === 56,
    revisionAdvanced: afterTrigger.revision !== triggerRow.revision,
  }
  const routeRow = await describe()
  await settings.update(routeRow.ns, {
    summarizationProvider: 'route-p', summarizationModel: 'route-m',
  }, routeRow.revision)
  const afterRoute = await describe()
  result.routePair = {
    persisted: afterRoute.value.summarizationProvider === 'route-p'
      && afterRoute.value.summarizationModel === 'route-m',
  }
  const clearRow = await describe()
  await settings.update(clearRow.ns, {
    summarizationProvider: '', summarizationModel: '',
  }, clearRow.revision)
  const afterClear = await describe()
  result.routeReset = {
    persisted: afterClear.value.summarizationProvider === ''
      && afterClear.value.summarizationModel === '',
  }
  return result
}

export function apply(ctx) {
  const probeAppliedAt = new Date().toISOString()
  const probeEnvFlag = process.env.CURATOR_PROBE_RETAIN_BEFORE ?? null
  let disposed = false
  let timer
  let retainedGeneration
  let retainedBeforeModules = null
  let retainError = null
  let preflightHookInvoked = 0
  const hookStages = []
  ctx.on('curator/takeover-preflight', async (_payload, next) => {
    preflightHookInvoked += 1
    hookStages.push(`enter:${String(process.env.CURATOR_PROBE_RETAIN_BEFORE)}:${String(retainedGeneration !== undefined)}`)
    if (process.env.CURATOR_PROBE_RETAIN_BEFORE === '1' && retainedGeneration === undefined) {
      try {
        const registryForHook = ctx.get('agentPresets')
        hookStages.push('calling-retain')
        retainedGeneration = await registryForHook.retain('standard')
        hookStages.push('retained')
        retainedBeforeModules = moduleNamesFromTree(retainedGeneration.mount.tree)
        hookStages.push(`before-modules:${retainedBeforeModules.length}`)
      } catch (error) {
        retainError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        hookStages.push(`caught:${retainError}`)
      }
    }
    hookStages.push('next')
    return next()
  })
  ctx.effect(() => {
    timer = setTimeout(run, 0)
    return () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, 'context-curator.host-probe')

  async function run() {
    if (disposed) return
    const output = process.env.CURATOR_PROBE_OUT
    if (!output) return
    const observation = {
      ok: false,
      scenario: process.env.CURATOR_PROBE_SCENARIO ?? 'running',
      observedAt: new Date().toISOString(),
      pid: process.pid,
    }
    try {
      const loader = ctx.get('loader')
      const registry = ctx.get('agentPresets')

      const runtime = ctx.get('curatorRuntime')
      if (runtime !== undefined) {
        const deadline = Date.now() + 12_000
        while (Date.now() < deadline) {
          const phase = runtime.snapshot?.().modes?.phase
          if (phase !== 'waiting' && phase !== 'binding') break
          await new Promise(resolve => setTimeout(resolve, 25))
        }
      } else {
        await loader.await()
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      await new Promise(resolve => setTimeout(resolve, 100))

      if ((process.env.CURATOR_PROBE_SCENARIO ?? 'running') === 'settings-validation') {
        observation.settingsValidation = await validateHostSettings(ctx)
      }

      if (retainedBeforeModules !== null) observation.retainedBefore = retainedBeforeModules
      if (retainError !== null) observation.retainError = retainError

      observation.ok = true
      observation.probeAppliedAt = probeAppliedAt
      observation.probeEnvFlag = probeEnvFlag
      observation.preflightHookInvoked = preflightHookInvoked
      observation.hookStages = hookStages
      observation.curatorLoaded = runtime !== undefined
      observation.capabilities = runtime?.snapshot?.().modes?.capabilities ?? null
      observation.modes = runtime?.snapshot?.().modes ?? null
      observation.modeDirty = runtime === undefined ? null : runtime.modeDirty === true
      observation.reconcileTimerActive = runtime === undefined ? null : runtime.reconcileTimer !== undefined
      observation.retryTimerActive = runtime === undefined ? null : runtime.retryTimer !== undefined
      observation.runtimeDebug = runtime === undefined ? null : {
        rootEngineActive: runtime.rootEngineActive,
        rootEngineFiber: runtime.rootEngineFiber === undefined ? null : {
          state: runtime.rootEngineFiber.state ?? runtime.rootEngineFiber._getState?.() ?? null,
          error: typeof runtime.rootEngineFiber._error?.message === 'string'
            ? runtime.rootEngineFiber._error.message.slice(0, 400)
            : null,
        },
        rawRootMode: runtime.modeState?.rootMode ?? null,
        rawRootEngineActive: runtime.modeState?.rootEngineActive ?? null,
      }
      observation.compactionOwner = ctx.get('compaction')?.constructor?.name ?? null
      observation.rootRows = [...loader.entries()]
        .filter(entry => entry?.options?.name && !entry.options.group)
        .map(entry => ({
          id: entry.options.id,
          name: entry.options.name,
          disabled: Boolean(entry.disabled),
          fiberState: entry.fiber?.state ?? null,
          error: typeof entry.fiber?._error?.message === 'string'
            ? entry.fiber._error.message.slice(0, 400)
            : null,
        }))
      const definitions = typeof registry?.list === 'function' ? await registry.list() : []
      observation.presets = Array.isArray(definitions) ? definitions.map(row => ({
        id: row.id,
        broken: typeof row.broken === 'string' ? row.broken.slice(0, 240) : null,
      })) : []
      observation.registryAvailable = registry !== undefined
      observation.revisionInventoryAvailable = typeof registry?.inspectCompositions === 'function'
      try {
        observation.presetCompactionOwners = registry?.definitions instanceof Map
          ? [...registry.definitions.entries()].map(([id, record]) => {
            const tree = record?.generation?.mount?.tree
            let owner = null
            if (tree !== undefined && typeof tree.entries === 'function') {
              for (const entry of tree.entries()) {
                if (entry?.options?.group || entry?.disabled || entry?.fiber?.state !== 2) continue
                if (entry.options.name !== '@hchenx/dsh-context-curator/engine'
                  && entry.options.name !== '@deepseek-ai/dsh-compaction-basic') continue
                owner = entry.fiber.ctx.get('compaction')?.constructor?.name ?? null
                break
              }
            }
            return {
              id,
              broken: typeof record?.broken === 'string' ? record.broken.slice(0, 200) : null,
              owner,
            }
          })
          : null
      } catch (error) {
        observation.presetCompactionOwnersError = error instanceof Error ? error.message : String(error)
        observation.presetCompactionOwners = null
      }
      const compositions = typeof registry?.inspectCompositions === 'function'
        ? registry.inspectCompositions()
        : []
      observation.compositions = Array.isArray(compositions) ? compositions.map(composition => ({
        id: composition.id,
        modules: (composition.modules ?? []).map(module => module.moduleName).filter(Boolean),
        leakedServices: Array.isArray(composition.leakedServices) ? composition.leakedServices : [],
      })) : []
      observation.retainedAfter = retainedGeneration === undefined
        ? null
        : {
          modules: moduleNamesFromTree(retainedGeneration.mount.tree),
          released: false,
        }
      if (retainedGeneration !== undefined) {
        retainedGeneration.users = Math.max(0, retainedGeneration.users - 1)
        await registry.collect(retainedGeneration)
        retainedGeneration = undefined
        observation.retainedAfter.released = true
      }
    } catch (error) {
      observation.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    }
    try {
      mkdirSync(path.dirname(output), { recursive: true })
      const temporary = `${output}.${process.pid}.${randomUUID()}.tmp`
      writeFileSync(temporary, `${JSON.stringify(observation, null, 2)}\n`, 'utf8')
      renameSync(temporary, output)
    } catch (error) {
      try {
        writeFileSync(`${output}.failed`, `${observation.error ?? ''}\n${String(error)}\n`, 'utf8')
      } catch {
        // Parent will time out with the process diagnostics.
      }
    }
  }
}
