/**
 * Process/owner identity for local private-state leases. Kept free of DSH and
 * journal imports so the offline operator CLI can create the same atomic delete
 * claim as the runtime.
 */

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'

const START_TOLERANCE_MS = 5_000
let cachedOwnStart

function readSmall(file) {
  try {
    const value = readFileSync(file, 'utf8').trim()
    return value.length > 0 && value.length < 256 ? value : ''
  } catch {
    return ''
  }
}

export function localHostIdentity() {
  const hostname = os.hostname()
  const machine = readSmall('/etc/machine-id')
    || readSmall('/var/lib/dbus/machine-id')
    || readSmall('/proc/sys/kernel/random/boot_id')
  let macs = []
  try {
    macs = Object.values(os.networkInterfaces())
      .flat()
      .filter(item => item !== undefined && item !== null && typeof item.mac === 'string')
      .map(item => item.mac)
      .sort()
  } catch {
    macs = []
  }
  const explicit = typeof process.env.CURATOR_HOST_ID === 'string' && process.env.CURATOR_HOST_ID.length > 0
    ? process.env.CURATOR_HOST_ID
    : ''
  const raw = explicit.length > 0
    ? `explicit|${explicit}`
    : [hostname, process.platform, process.arch, machine, macs.join(',')].join('|')
  return {
    hostId: `v1:${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`,
    hostname,
  }
}

export function processStartMillis(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  if (pid === process.pid) {
    if (cachedOwnStart === undefined) cachedOwnStart = Math.round(Date.now() - process.uptime() * 1_000)
    return cachedOwnStart
  }
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      if (close < 0) return null
      const fields = stat.slice(close + 2).trim().split(/\s+/)
      const ticks = Number(fields[19])
      const boot = Number(readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)/m)?.[1])
      if (!Number.isFinite(ticks) || !Number.isFinite(boot)) return null
      return Math.round((boot + ticks / 100) * 1_000)
    }
    if (process.platform === 'win32') {
      const script = [
        `$p = Get-Process -Id ${pid} -ErrorAction Stop;`,
        '[DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()',
      ].join(' ')
      const text = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', timeout: 3_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      const value = Number(text)
      return Number.isFinite(value) ? value : null
    }
    if (process.platform === 'darwin') {
      const text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8', timeout: 3_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      const value = Date.parse(text)
      return Number.isFinite(value) ? value : null
    }
  } catch {
    return null
  }
  return null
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
  const identity = {
    hostId: overrides.hostId ?? local.hostId,
    hostname: overrides.hostname ?? local.hostname,
    pid,
    procStart: overrides.procStart ?? processStartMillis(pid),
  }
  return {
    identity,
    processAlive: overrides.processAlive ?? processAlive,
    processStart: overrides.processStart ?? (candidate => (
      candidate === pid && Number.isFinite(identity.procStart)
        ? identity.procStart
        : processStartMillis(candidate)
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

/**
 * Tri-state liveness: only 'alive' and 'dead' are proven; missing identity,
 * another host, unknown hostname or unavailable process-start evidence is
 * 'unknown' and must never be stolen
 */
export function ownerState(owner, env) {
  if (owner === null || typeof owner !== 'object' || Array.isArray(owner)) return 'unknown'
  if (typeof owner.hostId !== 'string' || owner.hostId.length === 0) return 'unknown'
  if (typeof owner.hostname !== 'string' || owner.hostname.length === 0) return 'unknown'
  if (owner.hostId !== env.identity.hostId || owner.hostname !== env.identity.hostname) return 'unknown'
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return 'unknown'
  const alive = env.processAlive(owner.pid)
  if (alive === false) return 'dead'
  if (alive !== true) return 'unknown'
  const currentStart = env.processStart(owner.pid)
  if (!Number.isFinite(currentStart) || !Number.isFinite(owner.procStart)) return 'unknown'
  return Math.abs(Number(owner.procStart) - Number(currentStart)) <= START_TOLERANCE_MS ? 'alive' : 'dead'
}
