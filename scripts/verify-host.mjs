#!/usr/bin/env node
/**
 * Real-process lifecycle verification using a throwaway DSH_HOME/profile.
 *
 * The packed tarball is installed through the DSH plugin CLI. A test-only probe
 * bundle is installed first and reports content-free host observations from a
 * real DSH Web process. The harness never creates a session or sends a model
 * request. Disabling is simulated through the profile's bundle selection (the
 * same persisted field the Plugin Manager writes); uninstall uses the CLI.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { killTimedOutSync, stopChild } from './process.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const tarball = process.argv[2] ?? path.join(root, 'dist', `hchenx-dsh-context-curator-${version}.tgz`)
const probeDir = path.join(root, 'test', 'fixtures', 'host-probe')
const PACKAGE = '@hchenx/dsh-context-curator'
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
if (!existsSync(tarball)) throw new Error(`build the tarball first (npm run pack): ${tarball}`)

const dshHome = mkdtempSync(path.join(os.tmpdir(), 'curator-verify-host-'))
const profile = 'curator-host-verify'
const baseEnv = { ...process.env }
// Never let a verification child inherit the operator's real DSH profile or
// session environment. The CLI derives everything from DSH_HOME and --profile.
for (const key of Object.keys(baseEnv)) {
  if (key.startsWith('DSH_')) delete baseEnv[key]
}
const env = { ...baseEnv, DSH_HOME: dshHome }
const shell = process.platform === 'win32'
const quote = value => `"${String(value).replaceAll('"', '""')}"`

function runDsh(args, options = {}) {
  const command = ['dsh', ...args].map(quote).join(' ')
  const result = spawnSync(shell ? command : 'dsh', shell ? [] : args, {
    encoding: 'utf8',
    env: { ...env, ...(options.env ?? {}) },
    shell,
    windowsHide: true,
    cwd: root,
    timeout: options.timeout ?? 120_000,
  })
  if (result.error) {
    killTimedOutSync(result)
    throw result.error
  }
  if (result.status !== 0) {
    throw new Error(`dsh ${args.join(' ')} failed (code=${result.status}): ${(result.stderr || result.stdout || '').trim().slice(-1800)}`)
  }
  return result.stdout
}

async function waitForObservation(file, child, timeoutMs = 35_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        return parsed
      } catch {
        // Atomic rename makes this rare; try again.
      }
    }
    if (child.exitCode !== null) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`host probe did not write ${path.basename(file)} within ${timeoutMs}ms`)
}

async function observe(profileName, scenario, extraEnv = {}, extraArgs = []) {
  const output = path.join(dshHome, 'observations', `${scenario}.json`)
  const failures = path.join(dshHome, 'observations', `${scenario}.failed`)
  rmSync(output, { force: true })
  rmSync(failures, { force: true })
  const appArgs = ['--profile', profileName, ...extraArgs, '--port', '0', '--no-open']
  const child = spawn(shell ? ['dsh', ...appArgs].map(quote).join(' ') : 'dsh',
    shell ? [] : appArgs, {
      cwd: root,
      env: {
        ...env,
        CURATOR_PROBE_OUT: output,
        CURATOR_PROBE_SCENARIO: scenario,
        ...extraEnv,
      },
      shell,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += String(chunk) })
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  let observation
  try {
    observation = await waitForObservation(output, child)
  } catch (error) {
    const failure = existsSync(failures) ? readFileSync(failures, 'utf8').slice(-1000) : ''
    const debugFiles = (() => {
      try { return readdirSync(path.join(dshHome, 'observations')).join(', ') } catch { return '' }
    })()
    throw new Error(`${scenario}: ${error.message}\nprobe=${failure}\nobservations=${debugFiles}\nstdout=${stdout.slice(-1500)}\nstderr=${stderr.slice(-1500)}`)
  } finally {
    const stopped = await stopChild(child)
    if (!stopped) throw new Error(`${scenario}: host child ${child.pid} did not exit after tree termination`)
  }
  return { ...observation, processDiagnostics: { outputChars: stdout.length, errorChars: stderr.length } }
}

function check(condition, message) {
  if (!condition) throw new Error(`verification failed: ${message}`)
}

function profileDir() {
  return path.join(dshHome, 'profiles', profile)
}

function readProfilePackage() {
  return JSON.parse(readFileSync(path.join(profileDir(), 'package.json'), 'utf8'))
}

function setBundleSelected(selected) {
  const file = path.join(profileDir(), 'package.json')
  const pkg = readProfilePackage()
  const bundles = pkg?.dsh?.profile?.bundles
  check(Array.isArray(bundles), 'profile package has no dsh.profile.bundles')
  pkg.dsh.profile.bundles = selected
    ? [...new Set([...bundles, PACKAGE])]
    : bundles.filter(name => name !== PACKAGE)
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
}

try {
  // Report the release that actually serves as the host, not a hardcoded pin.
  const hostVersion = runDsh(['--version']).trim()
  runDsh(['--profile', profile, '--from-default-profile', 'web', '--dump-config'])
  const patchFile = path.join(profileDir(), 'cordis.patch.yml')
  const manualBefore = readFileSync(patchFile, 'utf8')
  // Install the probe bundle first so its row is composed before Curator and
  // can retain a generation while the initial preset declarations are native.
  runDsh(['plugin', '--profile', profile, 'add', `file:${path.resolve(probeDir)}`])
  const baseline = await observe(profile, 'baseline')
  check(baseline.ok === true, `baseline probe failed: ${baseline.error ?? 'unknown'}`)
  check(baseline.curatorLoaded === false, 'baseline unexpectedly loaded Curator')
  check(baseline.presets.some(row => row.id === 'standard' && row.broken === null), 'baseline has no usable standard preset')
  check(baseline.compositions.some(row => row.id === 'standard'
    && row.modules.includes('@deepseek-ai/dsh-compaction-basic')), 'baseline standard preset is not native-compacted')
  check((baseline.presetCompactionOwners ?? []).length === 5
    && baseline.presetCompactionOwners.every(row => row.broken === null && row.owner !== null
      && row.owner !== 'CuratorEngine'), 'baseline presets are not owned by the native backend')

  runDsh(['plugin', '--profile', profile, 'add', `file:${path.resolve(tarball)}`])
  check(readFileSync(patchFile, 'utf8') === manualBefore, 'install edited the user manual profile layer')
  check(readProfilePackage().dsh.profile.bundles.includes(PACKAGE), 'install did not select the bundle')
  const installedConfig = runDsh(['--profile', profile, '--dump-config'])

  const installed = await observe(profile, 'installed')
  check(installed.ok === true && installed.curatorLoaded === true, `installed probe failed: ${installed.error ?? 'unknown'}`)
  check(installed.modes?.complete === true && installed.modes?.phase === 'complete',
    `installed takeover is not complete: ${installed.modes?.phase}/${installed.modes?.reason}/${installed.modes?.error}`)
  check(installed.modes?.attempts === 1 && installed.modeDirty === false && installed.reconcileTimerActive === false,
    `first real include-nested takeover was unnecessarily repeated: attempts=${installed.modes?.attempts} modeDirty=${installed.modeDirty} reconcileTimer=${installed.reconcileTimerActive}`)

  const retained = await observe(profile, 'retain-before-bind', { CURATOR_PROBE_RETAIN_BEFORE: '1' })
  check(retained.ok === true, `retain-before probe failed: ${retained.error ?? 'unknown'}`)
  check(retained.curatorLoaded === true, 'Curator runtime was not loaded in real host')
  check(retained.modes?.bound?.length >= 5, `expected all loaded presets bound, got ${JSON.stringify(retained.modes?.bound)}`)
  check(Array.isArray(retained.retainedBefore)
    && retained.retainedBefore.includes('@deepseek-ai/dsh-compaction-basic'), 'pre-existing revision was not retained with native compaction')
  check(retained.modes?.complete === false && retained.modes?.reason === 'retained-legacy-revisions',
    `pre-existing native revision must make takeover degraded, got ${retained.modes?.phase}/${retained.modes?.reason}`)
  check(retained.retainedAfter?.released === true, 'retained verification revision was not released')
  const retainedAfterRelease = () => retained.modes.legacyNativeRevisions.length > 0
  check(retainedAfterRelease(), 'health did not expose the retained native revision')

  const restarted = await observe(profile, 'restart')
  check(restarted.ok === true && restarted.curatorLoaded === true, `restart probe failed: ${restarted.error ?? 'unknown'}`)
  check(restarted.modes?.complete === true && restarted.modes?.phase === 'complete',
    `restart should have complete ownership, got ${restarted.modes?.phase}/${restarted.modes?.reason}/${restarted.modes?.error}`)
  check(restarted.modes?.attempts === 1 && restarted.modeDirty === false && restarted.reconcileTimerActive === false,
    `successful include-nested takeover left residual reconcile state: attempts=${restarted.modes?.attempts} modeDirty=${restarted.modeDirty} reconcileTimer=${restarted.reconcileTimerActive}`)
  check(restarted.modes?.bound?.length >= 5, `restart bound ${restarted.modes?.bound?.length} presets`)
  check(restarted.modes?.rootMode === 'preset' && restarted.modes?.rootEngineActive === false,
    `preset profile unexpectedly mounted a root engine: ${restarted.modes?.rootMode}/${restarted.modes?.rootEngineActive}`)
  check(restarted.compactionOwner !== 'CuratorEngine',
    'root Curator engine is active in a preset profile and could register global hooks')
  check(Array.isArray(restarted.presetCompactionOwners)
    && restarted.presetCompactionOwners.length === 5
    && restarted.presetCompactionOwners.every(row => row.broken === null && row.owner === 'CuratorEngine'),
    `a current preset is not owned by Curator: ${JSON.stringify(restarted.presetCompactionOwners)}`)
  check(restarted.presets.every(row => row.broken === null), `a preset is broken: ${JSON.stringify(restarted.presets)}`)
  const liveCompositions = restarted.modes?.legacyNativeRevisions?.length ?? -1
  check(liveCompositions === 0, `fresh restart reports ${liveCompositions} native revisions`)
  const activeNativeInHealth = (restarted.modes?.root?.nativeActive ?? []).length
  check(activeNativeInHealth === 0, 'root reports active native providers')
  check(restarted.compositions.filter(row => row.id === 'standard')
    .every(row => !row.modules.includes('@deepseek-ai/dsh-compaction-basic')), 'restart retained a native standard revision')

  setBundleSelected(false)
  const disabled = await observe(profile, 'disabled')
  check(disabled.ok === true, `disabled probe failed: ${disabled.error ?? 'unknown'}`)
  check(disabled.curatorLoaded === false, 'Curator runtime remained loaded after bundle disable')
  check(disabled.rootRows.every(row => row.name !== '@hchenx/dsh-context-curator/engine'), 'curator root row remained after disable')
  check(disabled.compositions.some(row => row.id === 'standard'
    && row.modules.includes('@deepseek-ai/dsh-compaction-basic')), 'native baseline did not return for a new process after disable')
  check((disabled.presetCompactionOwners ?? []).length === 5
    && disabled.presetCompactionOwners.every(row => row.owner !== null && row.owner !== 'CuratorEngine'),
    'native compaction owner did not return for presets after disable')
  check(!disabled.rootRows.some(row => !row.disabled && row.name === '@deepseek-ai/dsh-compaction-basic'),
    'a root native provider was active after disable')

  setBundleSelected(true)
  const reenabled = await observe(profile, 're-enabled')
  check(reenabled.curatorLoaded === true && reenabled.modes?.complete === true,
    `re-enable did not restore complete ownership: ${reenabled.modes?.phase}/${reenabled.modes?.reason}/${reenabled.modes?.error}`)
  check(reenabled.modes?.attempts === 1 && reenabled.modeDirty === false,
    `re-enabled takeover was repeated or left dirty: attempts=${reenabled.modes?.attempts} modeDirty=${reenabled.modeDirty}`)

  const settingsValidation = await observe(profile, 'settings-validation')
  const configured = settingsValidation.settingsValidation
  check(settingsValidation.ok === true && configured !== undefined && configured.error === undefined,
    `direct host settings validation probe failed: ${configured?.error ?? settingsValidation.error ?? 'unknown'}`)
  check(configured.cases?.length === 4 && configured.cases.every(item => item.rejected === true && item.unchanged === true),
    `direct host settings API accepted or persisted an invalid combination: ${JSON.stringify(configured.cases)}`)
  check(configured.runtimeConfigHealthy === true && configured.runtimeTrigger === 20,
    `invalid settings left the runtime config unusable or changed: ${JSON.stringify(configured)}`)
  check(configured.partialUpdate?.persisted === true && configured.partialUpdate?.revisionAdvanced === true,
    'a legal partial settings update did not persist')
  check(configured.booleanUpdate?.persisted === true, 'a legal boolean update did not persist')
  check(configured.booleanReset?.persisted === true, 'an explicit boolean reset did not persist')

  runDsh(['plugin', '--profile', profile, 'remove', PACKAGE])
  const afterRemove = readProfilePackage()
  check(!hasOwn(afterRemove.dependencies ?? {}, PACKAGE), 'uninstall left the Curator package dependency')
  if ((afterRemove.dsh?.profile?.bundles ?? []).includes(PACKAGE)) {
    // Match Plugin Manager's remove-bundle behavior: the package and its
    // selection are both removed. A bare pnpm remove can leave the selection.
    setBundleSelected(false)
    runDsh(['--profile', profile, '--dump-config'])
  }
  const uninstalled = await observe(profile, 'uninstalled')
  check(uninstalled.ok === true && uninstalled.curatorLoaded === false, 'Curator remained loaded after uninstall')
  check(!uninstalled.rootRows.some(row => row.name === '@hchenx/dsh-context-curator/engine'), 'curator root row remained after uninstall')
  check(uninstalled.compositions.some(row => row.id === 'standard'
    && row.modules.includes('@deepseek-ai/dsh-compaction-basic')), 'native baseline did not return after uninstall')
  check((uninstalled.presetCompactionOwners ?? []).length === 5
    && uninstalled.presetCompactionOwners.every(row => row.owner !== null && row.owner !== 'CuratorEngine'),
    'native compaction owner did not return for presets after uninstall')
  const finalDump = runDsh(['--profile', profile, '--dump-config'])
  check(!finalDump.includes('@hchenx/dsh-context-curator'), 'uninstalled profile still composes Curator')

  // Validate the non-preset root path in a second throwaway profile. A
  // test-only overlay disables the five shipped preset declarations so the
  // runtime must mount one guarded root engine instead of editing presets.
  const rootProfile = 'curator-root-verify'
  runDsh(['--profile', rootProfile, '--from-default-profile', 'web', '--dump-config'])
  runDsh(['plugin', '--profile', rootProfile, 'add', `file:${path.resolve(probeDir)}`])
  runDsh(['plugin', '--profile', rootProfile, 'add', `file:${path.resolve(tarball)}`])
  const rootOverlay = path.join(dshHome, 'root-no-presets.patch.yml')
  writeFileSync(rootOverlay, [
    ...['preset-standard', 'preset-chat', 'preset-ptc', 'preset-minimal', 'preset-cordis'].flatMap(id => [
      `- id: ${id}`,
      '  disabled: true',
    ]),
    '',
  ].join('\n'), 'utf8')
  const rootFallback = await observe(rootProfile, 'root-fallback', {}, ['--patch', rootOverlay])
  check(rootFallback.ok === true && rootFallback.curatorLoaded === true,
    `root fallback probe failed: ${rootFallback.error ?? 'unknown'}`)
  check(rootFallback.modes?.rootMode === 'root' && rootFallback.modes?.rootEngineActive === true,
    `root engine was not mounted in a preset-free profile: ${rootFallback.modes?.rootMode}/${rootFallback.modes?.rootEngineActive}`)
  check(rootFallback.modes?.complete === true && rootFallback.modes?.phase === 'complete',
    `root fallback is not complete: ${rootFallback.modes?.phase}/${rootFallback.modes?.reason}/${rootFallback.modes?.error}`)
  check(rootFallback.modes?.attempts === 1 && rootFallback.modeDirty === false,
    `root fallback took extra attempts or stayed dirty: attempts=${rootFallback.modes?.attempts} modeDirty=${rootFallback.modeDirty}`)
  check(rootFallback.compactionOwner === 'CuratorEngine',
    `root compaction owner is ${rootFallback.compactionOwner}`)
  check((rootFallback.presets ?? []).length === 0 && (rootFallback.compositions ?? []).length === 0,
    'preset declarations were not disabled in the root-only scenario')

  console.log(JSON.stringify({
    ok: true,
    host: `@deepseek-ai/dsh@${hostVersion}`,
    dshHome: 'throwaway',
    profile: 'throwaway',
    modelRequests: 0,
    manualProfileLayerUntouched: true,
    installedConfigHasCurator: installedConfig.includes('@hchenx/dsh-context-curator'),
    phases: {
      baseline: {
        curatorLoaded: baseline.curatorLoaded,
        standardNative: true,
        presetCount: baseline.presets.length,
      },
      retainBeforeBind: {
        phase: retained.modes.phase,
        complete: retained.modes.complete,
        reason: retained.modes.reason,
        boundPresets: retained.modes.bound.length,
        legacyNativeRevisions: retained.modes.legacyNativeRevisions.length,
        retainedGenerationNative: true,
        retainedGenerationReleased: retained.retainedAfter.released,
      },
      restart: {
        phase: restarted.modes.phase,
        complete: restarted.modes.complete,
        boundPresets: restarted.modes.bound.length,
        boundModes: restarted.modes.boundModes,
        rootOwner: restarted.compactionOwner,
        rootMode: restarted.modes.rootMode,
        rootEngineActive: restarted.modes.rootEngineActive,
        presetOwners: restarted.presetCompactionOwners,
        revisionInventoryAvailable: restarted.revisionInventoryAvailable,
        allPresetsUsable: restarted.presets.every(row => row.broken === null),
        capabilities: restarted.modes.capabilities,
      },
      disabled: {
        curatorLoaded: disabled.curatorLoaded,
        nativeBaselineReturned: true,
        presetOwners: disabled.presetCompactionOwners,
      },
      reenabled: {
        curatorLoaded: reenabled.curatorLoaded,
        complete: reenabled.modes.complete,
        boundPresets: reenabled.modes.bound.length,
      },
      directSettingsValidation: {
        api: configured.api,
        invalidCases: configured.cases,
        runtimeConfigHealthy: configured.runtimeConfigHealthy,
        partialUpdatePersisted: configured.partialUpdate.persisted,
        booleanUpdatePersisted: configured.booleanUpdate.persisted,
        booleanResetPersisted: configured.booleanReset.persisted,
      },
      uninstalled: {
        curatorLoaded: uninstalled.curatorLoaded,
        packageDependencyRemoved: true,
        bundleSelectionRemoved: !(afterRemove.dsh?.profile?.bundles ?? []).includes(PACKAGE),
        nativeBaselineReturned: true,
      },
      rootFallback: {
        curatorLoaded: rootFallback.curatorLoaded,
        complete: rootFallback.modes.complete,
        rootMode: rootFallback.modes.rootMode,
        rootEngineActive: rootFallback.modes.rootEngineActive,
        rootOwner: rootFallback.compactionOwner,
        presetCount: rootFallback.presets.length,
      },
    },
  }, null, 2))
} finally {
  if (process.env.CURATOR_KEEP_TEMP === '1') {
    console.error(`kept throwaway DSH_HOME: ${dshHome}`)
  } else {
    try {
      rmSync(dshHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      // Windows may briefly hold a file after the killed process; the directory
      // is under the OS temp root and the verification result is already known.
    }
  }
}
