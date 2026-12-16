import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { acquireSessionLease } from '../src/runtime/lease.js'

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
  writeFileSync(path.join(directory, 'owner.json'), JSON.stringify({
    token: 'dead',
    pid: 2_147_000_000,
    hostname: os.hostname(),
    createdAt: new Date().toISOString(),
  }))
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
  writeFileSync(path.join(directory, 'owner.json'), JSON.stringify({
    token: 'dead',
    pid: 2_147_000_000,
    hostname: os.hostname(),
    createdAt: new Date().toISOString(),
  }))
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
