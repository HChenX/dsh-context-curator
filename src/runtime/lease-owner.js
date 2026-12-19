/**
 * Process/owner identity for local private-state leases. Kept free of DSH and
 * journal imports so the offline operator CLI can create the same atomic delete
 * claim as the runtime.
 */

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'

const START_TOLERANCE_MS = 5_000
const HOST_ID_VERSION = 'v2'
let cachedMachineId
let cachedLegacyMachineId
let cachedAuthoritativeOwnStart = null

function readSmall(file) {
  try {
    const value = readFileSync(file, 'utf8').trim()
    return value.length > 0 && value.length < 256 ? value : ''
  } catch {
    return ''
  }
}

function digest(raw) {
  return createHash('sha256').update(raw).digest('hex').slice(0, 32)
}

/**
 * A stable machine identifier. MAC addresses are intentionally NOT part of the
 * primary identity: VPNs, virtual adapters, USB docks and sleep/wake cycles can
 * change them at any time and would turn a live owner into "unknown".
 */
function readStableMachineId() {
  if (cachedMachineId !== undefined) return cachedMachineId
  let value = ''
  if (process.platform === 'win32') {
    try {
      const text = execFileSync(
        'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { encoding: 'utf8', timeout: 3_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      )
      const match = text.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]+)/)
      if (match !== null) value = match[1].toLowerCase()
    } catch {
      // Fall through to the hostname-qualified fallback identity.
    }
  } else {
    value = readSmall('/etc/machine-id') || readSmall('/var/lib/dbus/machine-id')
  }
  if (value.length === 0 && process.platform === 'darwin') {
    try {
      const text = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8', timeout: 3_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      })
      const match = text.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)
      if (match !== null) value = match[1].toLowerCase()
    } catch {
      // Fall through to the hostname-qualified fallback identity.
    }
  }
  // Cache only a real machine id; a failed probe may be retried by the next call.
  if (value.length > 0) cachedMachineId = value
  return value
}

/**
 * The pre-v2 machine-id inputs. /proc/sys/kernel/random/boot_id was used as a
 * last resort because old releases did; it is only consulted to derive the
 * legacy host ids used for one-way migration, never for new identities.
 */
function readLegacyMachineId() {
  if (cachedLegacyMachineId === undefined) {
    cachedLegacyMachineId = readSmall('/etc/machine-id')
      || readSmall('/var/lib/dbus/machine-id')
      || readSmall('/proc/sys/kernel/random/boot_id')
  }
  return cachedLegacyMachineId
}

function readMacs() {
  try {
    return Object.values(os.networkInterfaces())
      .flat()
      .filter(item => item !== undefined && item !== null && typeof item.mac === 'string')
      .map(item => item.mac)
      .sort()
  } catch {
    return []
  }
}

/**
 * Pure identity derivation, exported so tests can prove that MAC changes never
 * affect the primary identity. `macs` only contributes to the retired v1 ids
 * that allow an old, still-dead lease to be migrated by this same machine.
 */
export function buildHostIdentity({
  explicit = '', hostname = '', platform = process.platform, arch = process.arch,
  machineId = '', legacyMachineId = '', macs = [],
} = {}) {
  if (typeof explicit === 'string' && explicit.length > 0) {
    // Explicit operator-chosen ids keep the exact historical derivation.
    return { hostId: `v1:${digest(`explicit|${explicit}`)}`, legacyHostIds: [] }
  }
  const legacyRaw = [hostname, platform, arch, legacyMachineId, [...macs].sort().join(',')].join('|')
  const raw = [HOST_ID_VERSION, hostname, platform, arch, machineId.length > 0 ? machineId : 'no-machine-id'].join('|')
  return {
    hostId: `${HOST_ID_VERSION}:${digest(raw)}`,
    legacyHostIds: [`v1:${digest(legacyRaw)}`],
  }
}

export function localHostIdentity() {
  const hostname = os.hostname()
  const explicit = typeof process.env.CURATOR_HOST_ID === 'string' && process.env.CURATOR_HOST_ID.length > 0
    ? process.env.CURATOR_HOST_ID
    : ''
  const built = buildHostIdentity({
    explicit,
    hostname,
    platform: process.platform,
    arch: process.arch,
    machineId: readStableMachineId(),
    legacyMachineId: readLegacyMachineId(),
    macs: readMacs(),
  })
  return {
    hostId: built.hostId,
    hostname,
    legacyHostIds: built.legacyHostIds,
  }
}

function pause(milliseconds) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
  } catch {
    // Pausing is only a retry backoff; failing to pause does not change safety.
  }
}

/** One OS probe. Returns a positive millisecond value or null; never throws. */
function probeProcessStart(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      if (close < 0) return null
      const fields = stat.slice(close + 2).trim().split(/\s+/)
      const ticks = Number(fields[19])
      const bootMatch = readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)/m)
      const boot = bootMatch === null ? NaN : Number(bootMatch[1])
      if (!Number.isFinite(ticks) || !Number.isFinite(boot)) return null
      const value = Math.round((boot + ticks / 100) * 1_000)
      if (!Number.isFinite(value) || value <= 0) return null
      return value
    }
    if (process.platform === 'win32') {
      const script = [
        `$p = Get-Process -Id ${pid} -ErrorAction Stop;`,
        '[DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()',
      ].join(' ')
      // pwsh starts considerably faster where installed; both shells read the
      // same Win32 process creation time. Under heavy load either shell can
      // transiently time out, so try the other one before reporting failure.
      for (const shell of ['pwsh', 'powershell.exe']) {
        try {
          const text = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
            encoding: 'utf8', timeout: 25_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
          }).trim()
          const value = Number(text)
          if (Number.isFinite(value) && value > 0) return value
        } catch {
          // Try the next shell; both failing reports null to the retry loop.
        }
      }
      return null
    }
    if (process.platform === 'darwin') {
      const text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8', timeout: 3_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      const value = Date.parse(text)
      if (!Number.isFinite(value) || value <= 0) return null
      return value
    }
  } catch {
    return null
  }
  return null
}

/**
 * Resolve the OS process-start evidence with a small, bounded retry for
 * transient probe failures (shell startup timeouts, loaded hosts). A failed
 * probe is never replaced by a wall-clock estimate: if every attempt fails the
 * result is null and ownerState reports 'unknown' (fail closed). `probe` is
 * injectable for deterministic tests.
 */
export function resolveProcessStart(pid, probe = probeProcessStart, attempts = 3) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  const limit = Number.isSafeInteger(attempts) && attempts > 0 ? Math.min(attempts, 5) : 3
  const started = Date.now()
  for (let attempt = 0; attempt < limit; attempt += 1) {
    if (attempt > 0 && Date.now() - started > 45_000) break
    let value = null
    try { value = probe(pid) } catch { value = null }
    if (Number.isFinite(value) && value > 0) return value
    if (attempt < limit - 1) pause(attempt === 0 ? 25 : 100)
  }
  return null
}

/**
 * Authoritative process start time from the operating system. The same source
 * is used for this process and for every other process on the host: a
 * wall-clock estimate for our own PID is not comparable with a peer's value and
 * breaks after suspend or clock changes. When the OS cannot provide the value
 * this returns null; ownerState then reports 'unknown' (fail closed).
 */
export function processStartMillis(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  const own = pid === process.pid
  if (own && cachedAuthoritativeOwnStart !== null) return cachedAuthoritativeOwnStart
  const value = resolveProcessStart(pid)
  if (value === null) return null
  if (own) cachedAuthoritativeOwnStart = value
  return value
}

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    return null
  }
}

export function leaseEnvironment(overrides = {}) {
  const local = localHostIdentity()
  const pid = overrides.pid ?? process.pid
  const hostId = overrides.hostId ?? local.hostId
  const legacyHostIds = overrides.legacyHostIds !== undefined
    ? (Array.isArray(overrides.legacyHostIds) ? overrides.legacyHostIds.filter(id => typeof id === 'string') : [])
    : (overrides.hostId !== undefined ? [] : local.legacyHostIds)
  const explicitStart = overrides.procStart !== undefined ? overrides.procStart : processStartMillis(pid)
  const procStart = Number.isFinite(explicitStart) ? explicitStart : null
  const identity = {
    hostId,
    hostname: overrides.hostname ?? local.hostname,
    legacyHostIds,
    pid,
    procStart,
  }
  return {
    identity,
    processAlive: overrides.processAlive ?? processAlive,
    processStart: overrides.processStart ?? (candidate => (
      candidate === pid ? identity.procStart : processStartMillis(candidate)
    )),
  }
}

export function buildLeaseOwner(token, env, extra = {}) {
  return {
    version: 2,
    token,
    hostId: env.identity.hostId,
    hostname: env.identity.hostname,
    pid: env.identity.pid,
    procStart: env.identity.procStart,
    startedAt: new Date().toISOString(),
    ...extra,
  }
}

function hostMatches(owner, env) {
  if (owner.hostId === env.identity.hostId) return true
  const legacy = env.identity.legacyHostIds
  return Array.isArray(legacy) && legacy.includes(owner.hostId)
}

/**
 * Tri-state liveness: only 'alive' and 'dead' are proven; missing identity,
 * another host, unknown hostname or unavailable process-start evidence is
 * 'unknown' and must never be stolen. A pre-v2 hostId may match the explicit
 * legacyHostIds of the same machine (stable machine-id, old MAC set) for
 * migration; an old lease whose legacy id no longer matches is 'unknown'.
 */
export function ownerState(owner, env) {
  if (owner === null || typeof owner !== 'object' || Array.isArray(owner)) return 'unknown'
  if (typeof owner.hostId !== 'string' || owner.hostId.length === 0) return 'unknown'
  if (typeof owner.hostname !== 'string' || owner.hostname.length === 0) return 'unknown'
  if (!hostMatches(owner, env)) return 'unknown'
  if (owner.hostname !== env.identity.hostname) return 'unknown'
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return 'unknown'
  const alive = env.processAlive(owner.pid)
  if (alive === false) return 'dead'
  if (alive !== true) return 'unknown'
  const currentStart = env.processStart(owner.pid)
  if (!Number.isFinite(currentStart) || !Number.isFinite(owner.procStart)) return 'unknown'
  return Math.abs(Number(owner.procStart) - Number(currentStart)) <= START_TOLERANCE_MS ? 'alive' : 'dead'
}
