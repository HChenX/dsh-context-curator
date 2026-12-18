import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { acquireSessionLease } from '../src/runtime/lease.js'
import { buildLeaseOwner, leaseEnvironment } from '../src/runtime/lease-owner.js'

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
