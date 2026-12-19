/**
 * Process/owner identity for local private-state leases. Kept free of DSH and
 * journal imports so the offline operator CLI can create the same atomic delete
 * claim as the runtime.
 *
 * A process generation is (pid, process start). This process's own start is
 * derived in-process from `Date.now() - process.uptime()` (source 'uptime'):
 * it never spawns a probe, never blocks and cannot fail, so our own identity is
 * unconditional and a loaded host can never turn this process's live lease into
 * 'unknown'. On Linux the raw `/proc/self/stat` starttime ticks and the kernel
 * boot id are attached when readable, because they compare exactly across
 * wall-clock steps; they never replace the in-process value.
 *
 * Another process's start is probed from the OS, which can block (Windows
 * spawns a shell), so every probe is bounded: one shell call has a short
 * timeout and one complete probe plus all of its retry attempts share explicit
 * deadlines computed up front. A failed peer probe is never replaced by a
 * wall-clock estimate: that owner reports 'unknown' and is never stolen. Linux
 * peer records compare raw `/proc/<pid>/stat` starttime ticks plus boot id
 * exactly; a value derived from `/proc/stat` btime is still recorded for legacy
 * readers but never used for the comparison.
 */

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'

/** One process-start probe may spawn a shell; keep a single call short. */
const PROBE_TIMEOUT_MS = 3_000
/** A complete probe, including fallback shells, shares this deadline. */
const PROBE_BUDGET_MS = 5_000
/** Every retry attempt of one resolution shares this deadline. */
const RESOLVE_BUDGET_MS = 8_000
const RESOLVE_ATTEMPTS = 3
/** Tolerance for millisecond records that carry no raw tick evidence. */
const START_TOLERANCE_MS = 5_000
/**
 * A cached peer value can only go stale when the PID is recycled. The cache is
 * used to confirm liveness (fail closed); a cached "dead" verdict is always
 * re-probed before it is allowed to condemn an owner.
 */
const PEER_EVIDENCE_TTL_MS = 1_000
const PEER_EVIDENCE_LIMIT = 256
const HOST_ID_VERSION = 'v2'
let cachedMachineId
let cachedLegacyMachineId
let cachedBootId
let cachedSelfEvidence = null
/**
 * This process's own OS-probe start time, resolved at most once per process.
 * `undefined` means "not probed yet", `null` means "the probe failed once and
 * this process publishes no OS evidence" (the requirement is exactly one probe,
 * so a transient failure is not retried: the heartbeat and the uptime value
 * still protect the record).
 */
let cachedSelfOsEvidence
/** pid -> { at, value }, where value is start evidence or null for a failure. */
const cachedPeerEvidence = new Map()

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

function linuxBootId() {
  if (cachedBootId === undefined) {
    const value = readSmall('/proc/sys/kernel/random/boot_id')
    cachedBootId = value.length > 0 ? value : null
  }
  return cachedBootId
}

/**
 * Linux evidence: the raw starttime field (22, zero-based index 19 after the
 * parenthesized comm field) in clock ticks, plus the boot id and a legacy
 * millisecond value. The tick + boot pair is exact across wall-clock steps.
 */
function linuxProcessEvidence(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const close = stat.lastIndexOf(')')
  if (close < 0) return null
  const fields = stat.slice(close + 2).trim().split(/\s+/)
  const ticks = fields[19]
  if (typeof ticks !== 'string' || !/^\d+$/.test(ticks)) return null
  let ms = null
  try {
    const boot = readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)/m)
    if (boot !== null) {
      const bootMs = Number(boot[1]) * 1_000
      if (Number.isFinite(bootMs)) ms = Math.round(bootMs + Number(ticks) * 10)
    }
  } catch {
    // The legacy millisecond value is optional; ticks are the authority.
  }
  return { ms, ticks, bootId: linuxBootId(), source: 'os' }
}

function windowsProcessEvidence(pid, deadline) {
  const script = [
    `$p = Get-Process -Id ${pid} -ErrorAction Stop;`,
    '[DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()',
  ].join(' ')
  // pwsh starts considerably faster where installed; both shells read the same
  // Win32 process creation time. Either may be slow on a loaded host, so each
  // call is short and the pair shares one deadline instead of one timeout each.
  for (const shell of ['pwsh', 'powershell.exe']) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    try {
      const text = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: Math.max(1, Math.min(PROBE_TIMEOUT_MS, remaining)),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      const value = Number(text)
      if (Number.isFinite(value) && value > 0) return { ms: value, ticks: null, bootId: null, source: 'os' }
    } catch {
      // Try the next shell; both failing reports a probe failure.
    }
  }
  return null
}

function darwinProcessEvidence(pid, deadline) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return null
  const text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: Math.max(1, Math.min(PROBE_TIMEOUT_MS, remaining)),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
  const value = Date.parse(text)
  if (!Number.isFinite(value) || value <= 0) return null
  return { ms: value, ticks: null, bootId: null, source: 'os' }
}

/** One OS probe. Returns start evidence or null; never throws. */
function probeStartEvidence(pid, deadline = Date.now() + PROBE_BUDGET_MS) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    if (process.platform === 'linux') return linuxProcessEvidence(pid)
    if (process.platform === 'win32') return windowsProcessEvidence(pid, deadline)
    if (process.platform === 'darwin') return darwinProcessEvidence(pid, deadline)
  } catch {
    return null
  }
  return null
}

/** Millisecond-only view of one probe, for callers of the numeric API. */
function probeProcessStart(pid, deadline) {
  const evidence = probeStartEvidence(pid, deadline === undefined ? Date.now() + PROBE_BUDGET_MS : deadline)
  return evidence !== null && Number.isFinite(evidence.ms) ? evidence.ms : null
}

function hasStartEvidence(value) {
  return value !== null
    && typeof value === 'object'
    && (Number.isFinite(value.ms) || (typeof value.ticks === 'string' && /^\d+$/.test(value.ticks)))
}

/**
 * Resolve the OS process-start evidence with a small, bounded retry for
 * transient probe failures (shell startup timeouts, loaded hosts). The total
 * budget is decoupled from the attempt count: the deadline is computed first
 * and every retry stops once it is reached. A failed probe is never replaced
 * by a wall-clock estimate; `probe` is injectable for deterministic tests.
 */
export function resolveProcessStart(pid, probe = probeProcessStart, attempts = RESOLVE_ATTEMPTS) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  const limit = Number.isSafeInteger(attempts) && attempts > 0 ? Math.min(attempts, 5) : RESOLVE_ATTEMPTS
  const deadline = Date.now() + RESOLVE_BUDGET_MS
  for (let attempt = 0; attempt < limit; attempt += 1) {
    if (attempt > 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      pause(Math.min(attempt === 1 ? 25 : 100, remaining))
    }
    let value = null
    try { value = probe(pid, deadline) } catch { value = null }
    if (Number.isFinite(value) && value > 0) return value
  }
  return null
}

/** Evidence-returning resolution with the same bounded retry contract. */
function resolveStartEvidence(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  const deadline = Date.now() + RESOLVE_BUDGET_MS
  for (let attempt = 0; attempt < RESOLVE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      pause(Math.min(attempt === 1 ? 25 : 100, remaining))
    }
    const evidence = probeStartEvidence(pid, deadline)
    if (hasStartEvidence(evidence)) return evidence
  }
  return null
}

/**
 * This process's own start evidence, computed in-process on first use and then
 * cached for the process lifetime. `Math.round(Date.now() - uptime * 1000)` is
 * this process's creation time to millisecond precision, needs no shell and
 * cannot fail, so our own identity is unconditional. Linux tick evidence from
 * `/proc/self/stat` (a cheap read, not a probe) is attached when available
 * because the tick + boot pair compares exactly across wall-clock steps; it
 * never replaces the in-process value.
 */
function selfStartEvidence() {
  if (cachedSelfEvidence !== null) return cachedSelfEvidence
  const derived = Math.round(Date.now() - process.uptime() * 1_000)
  let ticks = null
  let bootId = null
  if (process.platform === 'linux') {
    try {
      const evidence = linuxProcessEvidence(process.pid)
      if (evidence !== null) {
        ticks = evidence.ticks
        bootId = evidence.bootId
      }
    } catch {
      // The in-process value alone is enough for a same-generation judgment.
    }
  }
  cachedSelfEvidence = {
    ms: Number.isFinite(derived) ? derived : null,
    ticks,
    bootId,
    source: 'uptime',
  }
  return cachedSelfEvidence
}

/**
 * The OS-probe view of this process's own start, published next to the uptime
 * estimate so a peer that probes this PID with the same OS mechanism can
 * compare like for like. On Windows/macOS the uptime estimate and a peer's OS
 * reading are different measurements (they drift over a long running host), so
 * a record carrying only the uptime value is incomparable from another
 * process and used to be stuck at 'unknown' forever. The probe runs once per
 * process and is cached; a failure stores `null` and the field is omitted.
 */
function selfOsStartEvidence() {
  if (cachedSelfOsEvidence !== undefined) return cachedSelfOsEvidence
  let evidence = null
  try {
    evidence = probeStartEvidence(process.pid)
  } catch {
    evidence = null
  }
  cachedSelfOsEvidence = evidence !== null && Number.isFinite(evidence.ms) ? evidence : null
  return cachedSelfOsEvidence
}

/**
 * Start evidence for a process: always available in-process for this process,
 * probed from the OS for anyone else. A `{ ms, ticks, bootId, source }` record
 * or null when a peer cannot be inspected. Peer results are cached briefly so a
 * gate wait does not re-probe (or spawn a shell) on every scan iteration.
 */
export function processStartEvidence(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  if (pid === process.pid) return selfStartEvidence()
  const now = Date.now()
  const cached = cachedPeerEvidence.get(pid)
  if (cached !== undefined && now - cached.at < PEER_EVIDENCE_TTL_MS) return cached.value
  const value = resolveStartEvidence(pid)
  if (cachedPeerEvidence.size >= PEER_EVIDENCE_LIMIT) cachedPeerEvidence.clear()
  cachedPeerEvidence.set(pid, { at: now, value })
  return value
}

/**
 * Authoritative millisecond start time for a process, or null when the OS
 * cannot provide it. ownerState then reports 'unknown' for a record that needs
 * this evidence (fail closed).
 */
export function processStartMillis(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  const evidence = processStartEvidence(pid)
  return evidence !== null && Number.isFinite(evidence.ms) ? evidence.ms : null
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

/**
 * Build the liveness environment for one writer. Tests may override identity
 * and probes; production callers pass none. An explicit `procStart` override
 * declares the start evidence itself, so `procStartTicks`/`bootId` must be
 * passed alongside it when the caller wants the exact Linux comparison.
 */
export function leaseEnvironment(overrides = {}) {
  const local = localHostIdentity()
  const pid = overrides.pid ?? process.pid
  const hostId = overrides.hostId ?? local.hostId
  const legacyHostIds = overrides.legacyHostIds !== undefined
    ? (Array.isArray(overrides.legacyHostIds) ? overrides.legacyHostIds.filter(id => typeof id === 'string') : [])
    : (overrides.hostId !== undefined ? [] : local.legacyHostIds)
  const explicitStart = overrides.procStart !== undefined
  const evidenceOverride = typeof overrides.processStartEvidence === 'function'
    ? overrides.processStartEvidence
    : null
  let procStart = null
  let procStartTicks = null
  let bootId = null
  let startSource = null
  if (explicitStart) {
    procStart = Number.isFinite(overrides.procStart) ? overrides.procStart : null
    procStartTicks = typeof overrides.procStartTicks === 'string' ? overrides.procStartTicks : null
    bootId = typeof overrides.bootId === 'string' && overrides.bootId.length > 0 ? overrides.bootId : null
  } else if (pid === process.pid) {
    // Our own identity is derived in-process and is therefore always available;
    // a loaded host can never make this process's own generation "unknown".
    const evidence = selfStartEvidence()
    procStart = Number.isFinite(evidence.ms) ? evidence.ms : null
    procStartTicks = typeof evidence.ticks === 'string' ? evidence.ticks : null
    bootId = typeof evidence.bootId === 'string' && evidence.bootId.length > 0 ? evidence.bootId : null
    startSource = typeof evidence.source === 'string' ? evidence.source : null
  } else if (evidenceOverride === null) {
    const evidence = processStartEvidence(pid)
    if (evidence !== null && typeof evidence === 'object') {
      procStart = Number.isFinite(evidence.ms) ? evidence.ms : null
      procStartTicks = typeof evidence.ticks === 'string' ? evidence.ticks : null
      bootId = typeof evidence.bootId === 'string' && evidence.bootId.length > 0 ? evidence.bootId : null
      startSource = typeof evidence.source === 'string' ? evidence.source : null
    }
  }
  const identity = {
    hostId,
    hostname: overrides.hostname ?? local.hostname,
    legacyHostIds,
    pid,
    procStart,
    procStartTicks,
    bootId,
    startSource,
  }
  const numericStart = typeof overrides.processStart === 'function' ? overrides.processStart : null
  const evidenceFor = (candidate, fresh) => {
    if (evidenceOverride !== null) {
      const override = evidenceOverride(candidate, fresh)
      // A probe that reports "no evidence" must stay a described absence, never
      // a crash in the numeric view of the same environment.
      return override !== null && typeof override === 'object'
        ? override
        : { ms: null, ticks: null, bootId: null, source: 'os' }
    }
    // An explicit numeric probe keeps its historical meaning: it answers for
    // every PID, including this process.
    if (numericStart !== null) return { ms: numericStart(candidate), ticks: null, bootId: null, source: 'os' }
    // This process never consults a probe, cached or fresh.
    if (candidate === process.pid) return selfStartEvidence()
    const evidence = fresh ? resolveStartEvidence(candidate) : processStartEvidence(candidate)
    return evidence !== null && typeof evidence === 'object'
      ? evidence
      : { ms: null, ticks: null, bootId: null, source: 'os' }
  }
  return {
    identity,
    processAlive: overrides.processAlive ?? processAlive,
    processStart: candidate => (
      candidate === pid ? identity.procStart : (evidenceFor(candidate, false).ms ?? null)
    ),
    processStartEvidence: candidate => evidenceFor(candidate, false),
    /**
     * Uncached re-probe. A cached look at a recycled PID must never be the only
     * reason an otherwise live owner is declared dead.
     */
    refreshProcessStartEvidence: candidate => evidenceFor(candidate, true),
  }
}

export function buildLeaseOwner(token, env, extra = {}) {
  const identity = env?.identity ?? {}
  // A caller that supplies its own `procStart` also supplies a whole process
  // generation; attaching this process's tick/boot evidence would contradict
  // it (and is what fake-owner tests rely on).
  const startOverridden = extra !== null && typeof extra === 'object' && Object.hasOwn(extra, 'procStart')
  const ticks = startOverridden
    ? null
    : (typeof identity.procStartTicks === 'string' && /^\d+$/.test(identity.procStartTicks)
      ? identity.procStartTicks
      : null)
  const bootId = startOverridden
    ? null
    : (typeof identity.bootId === 'string' && identity.bootId.length > 0 ? identity.bootId : null)
  const procStart = Number.isFinite(identity.procStart) ? identity.procStart : null
  // The second, OS-derived evidence is only attached to a real record of this
  // process. A caller-supplied `procStart` (or an explicit identity override)
  // declares the whole generation itself, and a fabricated record must never
  // carry this process's actual OS start time.
  const selfDerived = !startOverridden
    && identity.pid === process.pid
    && identity.startSource === 'uptime'
  const osEvidence = selfDerived ? selfOsStartEvidence() : null
  const startedAt = new Date().toISOString()
  const osStart = osEvidence !== null && Number.isFinite(osEvidence.ms) ? osEvidence.ms : null
  return {
    version: 2,
    token,
    hostId: identity.hostId,
    hostname: identity.hostname,
    pid: identity.pid,
    procStart,
    // 'os' evidence: the same probe a peer uses on this PID, so both sides can
    // be compared exactly instead of staying 'unknown'.
    ...(osStart === null ? {} : { procStartOs: osStart, startSourceOs: 'os' }),
    procStartTicks: ticks,
    bootId,
    startSource: typeof identity.startSource === 'string'
      ? identity.startSource
      : (ticks !== null || procStart !== null ? 'os' : 'unavailable'),
    startedAt,
    // Freshness of a live holder; refreshed every heartbeat interval. An old
    // record with `heartbeatAt` missing falls back to `publishedAt`, then
    // `startedAt`, then the owner file's mtime on the read side.
    heartbeatAt: startedAt,
    publishedAt: startedAt,
    ...extra,
  }
}

function hostMatches(owner, env) {
  if (owner.hostId === env.identity.hostId) return true
  const legacy = env.identity.legacyHostIds
  return Array.isArray(legacy) && legacy.includes(owner.hostId)
}

function ownerTicks(owner) {
  const value = owner?.procStartTicks
  if (typeof value === 'string' && /^\d+$/.test(value)) return value
  if (Number.isSafeInteger(value) && value >= 0) return String(value)
  return null
}

function evidenceTicks(evidence) {
  const value = evidence?.ticks
  if (typeof value === 'string' && /^\d+$/.test(value)) return value
  if (Number.isSafeInteger(value) && value >= 0) return String(value)
  return null
}

function evidenceBootId(evidence) {
  const value = evidence?.bootId
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Compare a published owner record with freshly observed start evidence.
 * Returns 'alive', 'dead', or null when the two records share no comparable
 * evidence. Raw ticks dominate: they are exact, boot-scoped and independent of
 * the wall clock. The millisecond tolerance is only for records that predate
 * tick evidence.
 */
export function compareStartEvidence(owner, evidence) {
  if (owner === null || typeof owner !== 'object' || evidence === null || typeof evidence !== 'object') return null
  const recordedTicks = ownerTicks(owner)
  const currentTicks = evidenceTicks(evidence)
  if (recordedTicks !== null && currentTicks !== null) {
    const recordedBoot = typeof owner.bootId === 'string' && owner.bootId.length > 0 ? owner.bootId : null
    const currentBoot = evidenceBootId(evidence)
    // A different boot id proves the recorded process cannot still be running.
    if (recordedBoot !== null && currentBoot !== null && recordedBoot !== currentBoot) return 'dead'
    return recordedTicks === currentTicks ? 'alive' : 'dead'
  }
  // Prefer the like-for-like OS evidence both sides published/probed. This is
  // what makes a record from this process comparable from another process on
  // Windows/macOS, where the uptime estimate is not a peer-observable value.
  const recordedOsStart = Number.isFinite(owner.procStartOs) ? owner.procStartOs : null
  const currentSource = typeof evidence.source === 'string' && evidence.source.length > 0
    ? evidence.source
    : 'os'
  const currentOsStart = currentSource === 'os' && Number.isFinite(evidence.ms) ? evidence.ms : null
  if (recordedOsStart !== null && currentOsStart !== null) {
    return Math.abs(recordedOsStart - currentOsStart) <= START_TOLERANCE_MS ? 'alive' : 'dead'
  }
  const recordedStart = owner.procStart
  const currentStart = evidence.ms
  // Milliseconds are only comparable when both sides were measured the same
  // way. A value derived in-process from `process.uptime()` (published when no
  // OS probe exists, e.g. Windows/macOS) is apples to apples only against our
  // own in-process value; a peer's OS reading drifts from it over a long
  // running host, so a difference proves nothing about process identity.
  // Treating mixed sources as comparable would let a live owner be declared
  // dead and stolen, so a source mismatch is 'unknown' — the PID liveness check
  // above still reclaims the record once its process is really gone.
  const recordedSource = typeof owner.startSource === 'string' && owner.startSource.length > 0
    ? owner.startSource
    : 'unknown'
  if (recordedSource !== currentSource) return null
  if (!Number.isFinite(recordedStart) || !Number.isFinite(currentStart)) return null
  return Math.abs(recordedStart - currentStart) <= START_TOLERANCE_MS ? 'alive' : 'dead'
}

function startEvidenceFor(env, pid) {
  if (typeof env?.processStartEvidence === 'function') {
    const evidence = env.processStartEvidence(pid)
    if (evidence !== null && typeof evidence === 'object') return evidence
  }
  return { ms: typeof env?.processStart === 'function' ? env.processStart(pid) : null, ticks: null, bootId: null }
}

function freshStartEvidenceFor(env, pid) {
  if (typeof env?.refreshProcessStartEvidence === 'function') {
    const evidence = env.refreshProcessStartEvidence(pid)
    if (evidence !== null && typeof evidence === 'object') return evidence
  }
  return startEvidenceFor(env, pid)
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
  // A PID that is not running is dead no matter what start evidence exists, so
  // an unverifiable record is still reclaimable once its process is gone.
  if (alive === false) return 'dead'
  if (alive !== true) return 'unknown'
  const verdict = compareStartEvidence(owner, startEvidenceFor(env, owner.pid))
  if (verdict === 'alive') return 'alive'
  if (verdict === 'dead') {
    const confirmed = compareStartEvidence(owner, freshStartEvidenceFor(env, owner.pid))
    return confirmed ?? 'unknown'
  }
  return 'unknown'
}

export const __testing = {
  PROBE_TIMEOUT_MS,
  PROBE_BUDGET_MS,
  RESOLVE_BUDGET_MS,
  RESOLVE_ATTEMPTS,
  START_TOLERANCE_MS,
}
