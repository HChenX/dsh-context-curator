import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { acquireSessionLease, isSessionLeaseHeld } from '../src/runtime/lease.js'
import {
  buildLeaseOwner,
  compareStartEvidence,
  leaseEnvironment,
  ownerState,
  processStartEvidence,
} from '../src/runtime/lease-owner.js'

function deadOwner(token = 'dead') {
  return buildLeaseOwner(token, leaseEnvironment(), {
    pid: 2_147_000_000,
    procStart: Date.now() - 60_000,
  })
}

test('one session has one filesystem writer lease across serializer instances', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-lease-'))
  const config = { stateDir }
  const session = { id: 'shared-session' }
  const first = await acquireSessionLease(config, session)
  await assert.rejects(
    acquireSessionLease(config, session),
    error => error.code === 'COMPACTION_BUSY',
  )
  await first.release()
  await first.release()
  const second = await acquireSessionLease(config, session)
  await second.release()
})

test('a dead owner is quarantined and a new writer recovers the lease', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-lease-'))
  const config = { stateDir }
  const session = { id: 'crashed-session' }
  const lease = await acquireSessionLease(config, session)
  const directory = lease.directory
  await lease.release()
  mkdirSync(directory)
  writeFileSync(path.join(directory, 'owner.json'), JSON.stringify(deadOwner()))
  const recovered = await acquireSessionLease(config, session)
  assert.equal(recovered.directory, directory)
  await recovered.release()
})

test('concurrent contenders recover one dead lease without stealing the new live owner', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-lease-race-'))
  const config = { stateDir }
  const session = { id: 'contended-session' }
  const lease = await acquireSessionLease(config, session)
  const directory = lease.directory
  await lease.release()
  mkdirSync(directory)
  writeFileSync(path.join(directory, 'owner.json'), JSON.stringify(deadOwner()))
  const results = await Promise.allSettled([
    acquireSessionLease(config, session),
    acquireSessionLease(config, session),
    acquireSessionLease(config, session),
  ])
  const held = results.filter(result => result.status === 'fulfilled').map(result => result.value)
  assert.equal(held.length, 1, 'exactly one contender may enter the critical section')
  assert.equal(results.filter(result => result.status === 'rejected'
    && result.reason.code === 'COMPACTION_BUSY').length, 2)
  await assert.rejects(
    acquireSessionLease(config, session),
    error => error.code === 'COMPACTION_BUSY',
    'the winner must not be quarantined by a later contender',
  )
  await held[0].release()
  const after = await acquireSessionLease(config, session)
  await after.release()
})

test('a reused PID with a different process start is dead; a live PID is never stolen by age', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-lease-identity-'))
  const config = { stateDir }
  const env = leaseEnvironment()
  const session = { id: 'reused-pid' }
  const probe = await acquireSessionLease(config, session)
  const directory = probe.directory
  await probe.release()

  mkdirSync(directory)
  writeFileSync(path.join(directory, 'owner.json'), JSON.stringify(buildLeaseOwner('old', env, {
    pid: process.pid,
    procStart: env.identity.procStart - 60_000,
  })))
  const recovered = await acquireSessionLease(config, session)
  assert.equal(recovered.directory, directory)

  // Same PID and start identity, even with an ancient timestamp: alive.
  const old = buildLeaseOwner('live', env, { startedAt: '2000-01-01T00:00:00.000Z' })
  await recovered.release()
  mkdirSync(directory)
  writeFileSync(path.join(directory, 'owner.json'), JSON.stringify(old))
  await assert.rejects(
    acquireSessionLease(config, session),
    error => error.code === 'COMPACTION_BUSY' && error.reason === 'lease-busy',
  )
  assert.equal(JSON.parse(readFileSync(path.join(directory, 'owner.json'), 'utf8')).token, 'live')
})

test('missing hostname, legacy owner records and unavailable process identity fail closed', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-lease-unknown-'))
  const config = { stateDir }
  const session = { id: 'unknown-owner' }
  const probe = await acquireSessionLease(config, session)
  const directory = probe.directory
  await probe.release()

  const legacy = {
    token: 'legacy', pid: 2_147_000_000, hostname: os.hostname(), createdAt: new Date().toISOString(),
  }
  for (const owner of [legacy, { ...legacy, hostname: undefined, hostId: 'v1:missing-hostname' }]) {
    mkdirSync(directory)
    writeFileSync(path.join(directory, 'owner.json'), JSON.stringify(owner))
    await assert.rejects(
      acquireSessionLease(config, session),
      error => error.code === 'COMPACTION_BUSY' && error.reason === 'lease-identity-unknown',
    )
    assert.match(readFileSync(path.join(directory, 'owner.json'), 'utf8'), new RegExp(owner.token))
    rmSync(directory, { recursive: true, force: true })
  }

  // The identity matches, but the OS cannot provide a process-start value:
  // liveness is unknown, so acquisition must refuse rather than guess.
  const env = leaseEnvironment()
  mkdirSync(directory)
  writeFileSync(path.join(directory, 'owner.json'), JSON.stringify(buildLeaseOwner('unverified', env, {
    pid: 424242,
    procStart: env.identity.procStart,
  })))
  await assert.rejects(
    acquireSessionLease(config, session, {
      processAlive: () => true,
      processStart: () => null,
    }),
    error => error.code === 'COMPACTION_BUSY' && error.reason === 'lease-identity-unknown',
  )
})

test('own identity never depends on an external probe: an own leftover lease is reclaimed while peer probes fail', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-lease-self-'))
  const config = { stateDir }
  const session = { id: 'self-leftover' }
  const seed = await acquireSessionLease(config, session)
  const directory = seed.directory
  await seed.release()

  const own = processStartEvidence(process.pid)
  assert.ok(Number.isFinite(own?.ms), 'own start evidence is available in-process')
  assert.equal(own.source, 'uptime')

  // A previous process generation that owned this PID left a lease behind and
  // this process now owns that PID (legacy-style record: milliseconds only).
  mkdirSync(directory)
  writeFileSync(path.join(directory, 'owner.json'), JSON.stringify(buildLeaseOwner('recycled-pid', leaseEnvironment(), {
    pid: process.pid,
    procStart: own.ms - 60_000,
  })))

  // Every non-self probe fails, exactly like a loaded host where the shell
  // probe times out. Only the in-process self evidence may decide.
  const peerProbesFail = candidate => (candidate === process.pid ? own : null)
  const lease = await acquireSessionLease(config, session, { processStartEvidence: peerProbesFail })
  try {
    assert.equal(lease.directory, directory, 'the leftover own generation was recovered, not refused as unknown')
    const published = JSON.parse(readFileSync(path.join(directory, 'owner.json'), 'utf8'))
    assert.equal(published.token, lease.token)
    assert.equal(published.startSource, 'uptime')
  } finally {
    await lease.release()
  }

  // The same failing-probe environment still refuses an unverifiable peer.
  const foreignEnv = leaseEnvironment({ processAlive: () => true, processStartEvidence: peerProbesFail })
  const foreign = buildLeaseOwner('foreign-live', foreignEnv, { pid: 424242, procStart: 1 })
  assert.equal(ownerState(foreign, foreignEnv), 'unknown', 'a peer without probe evidence is still never stolen')
})

test('own uptime evidence within ±5s of a recorded millisecond start is the same generation', () => {
  const own = processStartEvidence(process.pid)
  assert.ok(Number.isFinite(own.ms))
  assert.equal(own.source, 'uptime')
  const env = leaseEnvironment()
  assert.equal(env.identity.startSource, 'uptime')
  const recomputed = Math.round(Date.now() - process.uptime() * 1_000)
  assert.ok(Math.abs(env.identity.procStart - recomputed) < 1_000, 'procStart is the in-process creation time')

  const generation = offset => buildLeaseOwner('same-generation', env, {
    pid: process.pid,
    procStart: own.ms + offset,
  })
  assert.equal(ownerState(generation(2_000), env), 'alive')
  assert.equal(ownerState(generation(-4_000), env), 'alive')
  assert.equal(ownerState(generation(6_000), env), 'dead')
  assert.equal(ownerState(generation(-6_000), env), 'dead')
  // A record written by an earlier release from a shell probe stays compatible:
  // the tolerance still decides, and the live generation is never stolen.
  const legacy = buildLeaseOwner('legacy-ms', env, { pid: process.pid, procStart: own.ms })
  assert.equal(ownerState(legacy, env), 'alive')
  assert.equal(ownerState(buildLeaseOwner('legacy-old', env, { pid: process.pid, procStart: own.ms - 60_000 }), env), 'dead')
})

test('a millisecond record is never compared across different start-evidence sources', () => {
  const own = processStartEvidence(process.pid)
  assert.ok(Number.isFinite(own.ms))
  // Our own published record is derived from `process.uptime()`; a peer probing
  // us reads the OS value. The two clocks drift apart over a long running host,
  // so a 60s difference there proves nothing and must not prove us dead.
  assert.equal(compareStartEvidence(
    { pid: 4242, procStart: own.ms - 60_000, startSource: 'uptime' },
    { ms: own.ms, ticks: null, bootId: null },
  ), null, 'mixed sources stay incomparable')
  assert.equal(compareStartEvidence(
    { pid: 4242, procStart: own.ms - 60_000, startSource: 'uptime' },
    { ms: own.ms, ticks: null, bootId: null, source: 'os' },
  ), null, 'an explicit OS probe still does not compare with an uptime estimate')
  assert.equal(compareStartEvidence(
    { pid: 4242, procStart: own.ms - 60_000, startSource: 'os' },
    { ms: own.ms, ticks: null, bootId: null, source: 'os' },
  ), 'dead', 'like-for-like OS evidence keeps the tolerance judgement')
  assert.equal(compareStartEvidence(
    { pid: 4242, procStart: own.ms, startSource: 'uptime' },
    { ms: own.ms, ticks: null, bootId: null, source: 'uptime' },
  ), 'alive', 'our own generation still compares against itself')
})

test('a failed release relinquishes the handle instead of leaving a usable stale writer', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-lease-fence-'))
  const config = { stateDir }
  const session = { id: 'fenced-session' }
  const lease = await acquireSessionLease(config, session, {
    hooks: {
      afterReleaseObserved: () => { throw new Error('simulated release failure') },
    },
  })
  assert.equal(lease.isHeld(), true, 'the fresh handle owns the lease')
  await assert.rejects(lease.release(), /simulated release failure/)
  assert.equal(lease.released, false, 'an exhausted release stays retryable')
  assert.equal(lease.relinquished, true, 'the handle was frozen before the marker was written')
  assert.equal(lease.isHeld(), false, 'a relinquished handle never claims ownership again')
  assert.equal(isSessionLeaseHeld(config, session, lease), false,
    'inherited lease reuse must not authorise writes through a frozen handle')

  // The abandoned generation is reclaimable: the next acquisition finishes the
  // release rather than waiting for this process to exit.
  const next = await acquireSessionLease(config, session)
  assert.notEqual(next.token, lease.token)
  await next.release()
})
