import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { acquireSessionLease } from '../lease.js'

test('one session has one filesystem writer lease across serializer instances', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-lease-'))
  const config = { stateDir }
  const session = { id: 'shared-session' }
  const first = acquireSessionLease(config, session)
  assert.throws(
    () => acquireSessionLease(config, session),
    error => error.code === 'COMPACTION_BUSY',
  )
  first.release()
  first.release()
  const second = acquireSessionLease(config, session)
  second.release()
})

test('a dead owner is quarantined and a new writer recovers the lease', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-lease-'))
  const config = { stateDir }
  const session = { id: 'crashed-session' }
  const lease = acquireSessionLease(config, session)
  const directory = lease.directory
  lease.release()
  mkdirSync(directory)
  writeFileSync(path.join(directory, 'owner.json'), JSON.stringify({
    token: 'dead',
    pid: 2_147_000_000,
    createdAt: new Date().toISOString(),
  }))
  const recovered = acquireSessionLease(config, session)
  assert.equal(recovered.directory, directory)
  recovered.release()
})
