import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { acquireSessionLease, isSessionLeaseHeld } from '../src/runtime/lease.js'
import {
  buildHostIdentity,
  buildLeaseOwner,
  leaseEnvironment,
  localHostIdentity,
  ownerState,
  processStartMillis,
  resolveProcessStart,
} from '../src/runtime/lease-owner.js'

function tempState(prefix) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), `curator-audit-${prefix}-`))
  return { stateDir, config: { stateDir } }
}

function writeOwner(directory, owner) {
  mkdirSync(directory, { recursive: true })
  writeFileSync(path.join(directory, 'owner.json'), `${JSON.stringify(owner)}\n`)
}

function readOwnerFile(directory) {
  return JSON.parse(readFileSync(path.join(directory, 'owner.json'), 'utf8'))
}

function readToken(directory) {
  return readOwnerFile(directory).token
}

function deadOwner(env, token = 'dead', extra = {}) {
  return buildLeaseOwner(token, env, {
    pid: 2_147_000_000,
    procStart: Date.now() - 60_000,
    ...extra,
  })
}

test('F8: process start retries transient OS probe failures, never estimates from wall clock, and stays fail-closed when evidence is unavailable', () => {
  // Deterministic injected probe: a transient failure is retried; persistent
  // failure is a bounded null, and a thrown probe is treated as a failure.
  let transientCalls = 0
  const transientProbe = () => {
    transientCalls += 1
    return transientCalls === 1 ? null : 1_700_000_000_000
  }
  assert.equal(resolveProcessStart(process.pid, transientProbe), 1_700_000_000_000)
  assert.equal(transientCalls, 2, 'a single transient failure is retried until success')
  let failingCalls = 0
  assert.equal(resolveProcessStart(process.pid, () => { failingCalls += 1; return null }), null)
  assert.ok(failingCalls >= 2 && failingCalls <= 3, 'retries are finite; persistent failure stays null')
  let thrownCalls = 0
  const thrownResult = resolveProcessStart(process.pid, () => {
    thrownCalls += 1
    if (thrownCalls === 1) throw new Error('injected transient probe failure')
    return 1_700_000_000_001
  })
  assert.equal(thrownResult, 1_700_000_000_001)
  assert.equal(thrownCalls, 2)

  // Deterministic fail-closed: unavailable/no evidence is unknown, never a
  // guessed wall-clock start that could prove a live owner dead.
  const noEvidence = leaseEnvironment({ pid: process.pid, procStart: null })
  assert.equal(noEvidence.identity.procStart, null)
  assert.equal(ownerState(buildLeaseOwner('no-evidence', noEvidence), noEvidence), 'unknown')

  const originalNow = Date.now
  Date.now = () => originalNow() + 7 * 24 * 60 * 60 * 1000
  try {
    const shifted = processStartMillis(process.pid)
    const env = leaseEnvironment({ pid: process.pid })
    if (shifted !== null) {
      assert.ok(Math.abs(shifted - originalNow()) < 120_000,
        `own start ${shifted} must be the real process start, not a shifted wall-clock estimate`)
      assert.equal(env.identity.procStart, shifted)
      const owner = buildLeaseOwner('own-process', env)
      assert.equal(owner.procStart, shifted)
      assert.equal(ownerState(owner, env), 'alive')
    } else if (env.identity.procStart === null) {
      // Even when OS evidence stays unavailable, the result is fail-closed.
      assert.equal(ownerState(buildLeaseOwner('own-process', env), env), 'unknown')
    } else {
      // A later retry succeeded after the first call exhausted its attempts.
      // The value must still be real OS evidence, never the shifted wall clock.
      assert.ok(Math.abs(env.identity.procStart - originalNow()) < 120_000)
      const owner = buildLeaseOwner('own-process', env)
      assert.equal(ownerState(owner, env), 'alive')
    }
  } finally {
    Date.now = originalNow
  }
})

test('lease-held check: isSessionLeaseHeld and lease.isHeld verify token, epoch, hostId and directory and fail after release', async () => {
  const { stateDir, config } = tempState('lease-held')
  const session = { id: 'lease-held-session' }
  const lease = await acquireSessionLease(config, session)
  try {
    assert.equal(isSessionLeaseHeld(config, session.id, lease), true)
    assert.equal(isSessionLeaseHeld(config, session, lease), true)
    assert.equal(lease.isHeld(), true)
    assert.equal(lease.released, false)
    assert.equal(isSessionLeaseHeld(config, 'other-session', lease), false)
    assert.equal(isSessionLeaseHeld({ stateDir: `${stateDir}-other` }, session.id, lease), false)
    assert.equal(isSessionLeaseHeld(config, session.id, { ...lease, token: 'forged-token' }), false)
    assert.equal(isSessionLeaseHeld(config, session.id, { ...lease, epoch: lease.epoch + 1 }), false)
    assert.equal(isSessionLeaseHeld(config, session.id, { ...lease, hostId: 'v2:forged' }), false)
    assert.equal(isSessionLeaseHeld(config, session.id, { ...lease, directory: `${lease.directory}-other` }), false)
    assert.equal(isSessionLeaseHeld(config, session.id, { ...lease, released: true }), false)
    assert.equal(isSessionLeaseHeld(config, session.id, null), false)
    assert.equal(lease.isHeld(), true)
    // A tampered on-disk hostId with the same token/epoch is not our lease.
    const published = readOwnerFile(lease.directory)
    writeOwner(lease.directory, { ...published, hostId: 'v2:someone-else' })
    assert.equal(lease.isHeld(), false, 'owner hostId must match the handle')
    assert.equal(isSessionLeaseHeld(config, session.id, lease), false)
    writeOwner(lease.directory, published)
    assert.equal(lease.isHeld(), true)
  } finally {
    await lease.release()
  }
  assert.equal(lease.released, true)
  assert.equal(lease.isHeld(), false, 'a released handle is never held')
  assert.equal(isSessionLeaseHeld(config, session.id, lease), false)
  // A new owner of the same session never makes the old handle valid again.
  const successor = await acquireSessionLease(config, session)
  try {
    assert.notEqual(successor.token, lease.token)
    assert.equal(isSessionLeaseHeld(config, session.id, lease), false)
    assert.equal(successor.isHeld(), true)
    assert.equal(isSessionLeaseHeld(config, session.id, successor), true)
  } finally {
    await successor.release()
  }
  assert.equal(isSessionLeaseHeld(config, session.id, successor), false)
  assert.equal(successor.isHeld(), false)
})

test('F8: unavailable process-start evidence is null and owner liveness is unknown, never stolen', async () => {
  const { config } = tempState('f8-null')
  const session = { id: 'f8-null-session' }
  const probe = await acquireSessionLease(config, session)
  const directory = probe.directory
  await probe.release()

  const env = leaseEnvironment({ pid: process.pid, procStart: null })
  assert.equal(env.identity.procStart, null, 'explicit null must not fall back to another estimate')
  assert.equal(env.processStart(process.pid), null)
  const owner = buildLeaseOwner('unverified-start', env)
  assert.equal(owner.procStart, null)
  assert.equal(ownerState(owner, env), 'unknown')
  writeOwner(directory, owner)
  await assert.rejects(
    acquireSessionLease(config, session),
    error => error.code === 'COMPACTION_BUSY' && error.reason === 'lease-identity-unknown',
  )
  assert.equal(readToken(directory), 'unverified-start', 'an unknown owner is never removed')
})

test('F9: host identity is stable across NIC changes; MACs only feed retired v1 migration ids', () => {
  const base = {
    hostname: 'host-a', platform: 'win32', arch: 'x64',
    machineId: 'machine-1', legacyMachineId: 'machine-1',
  }
  const first = buildHostIdentity({ ...base, macs: ['aa:aa:aa:aa:aa:aa', 'bb:bb:bb:bb:bb:bb'] })
  const second = buildHostIdentity({ ...base, macs: ['aa:aa:aa:aa:aa:aa', 'cc:cc:cc:cc:cc:cc'] })
  assert.equal(first.hostId, second.hostId, 'a changed NIC set must not change the machine identity')
  assert.match(first.hostId, /^v2:/)
  assert.notDeepEqual(first.legacyHostIds, second.legacyHostIds,
    'only the retired v1 migration id depends on the old MAC set')
  const legacyRaw = ['host-a', 'win32', 'x64', 'machine-1',
    ['aa:aa:aa:aa:aa:aa', 'bb:bb:bb:bb:bb:bb'].sort().join(',')].join('|')
  const expectedLegacy = `v1:${createHash('sha256').update(legacyRaw).digest('hex').slice(0, 32)}`
  assert.deepEqual(first.legacyHostIds, [expectedLegacy])
  const fallback = buildHostIdentity({ ...base, machineId: '', legacyMachineId: '', macs: ['aa'] })
  const fallbackOther = buildHostIdentity({ ...base, machineId: '', legacyMachineId: '', macs: ['zz'] })
  assert.equal(fallback.hostId, fallbackOther.hostId, 'even the fallback identity never mixes in MACs')
  const otherMachine = buildHostIdentity({ ...base, machineId: 'machine-2', legacyMachineId: 'machine-2', macs: ['aa:aa:aa:aa:aa:aa', 'bb:bb:bb:bb:bb:bb'] })
  assert.notEqual(first.hostId, otherMachine.hostId)
  assert.match(localHostIdentity().hostId, /^(v2:|v1:)/)
})

test('F9: old v1 leases are unknown unless the same machine legacy id allows migration', async () => {
  const { config } = tempState('f9-migrate')
  const session = { id: 'f9-session' }
  const probe = await acquireSessionLease(config, session)
  const directory = probe.directory
  await probe.release()
  const local = leaseEnvironment()
  const newHostId = `v2:${'a'.repeat(32)}`
  const oldHostId = `v1:${'b'.repeat(32)}`
  const legacyOwner = buildLeaseOwner('old-v1-lease', local, {
    hostId: oldHostId,
    epoch: 3,
    purpose: 'writer',
  })
  legacyOwner.version = 2

  // Without a matching legacy id the old MAC-derived host is another host: unknown, never stolen.
  writeOwner(directory, legacyOwner)
  await assert.rejects(
    acquireSessionLease(config, session, { hostId: newHostId, legacyHostIds: [] }),
    error => error.code === 'COMPACTION_BUSY' && error.reason === 'lease-identity-unknown',
  )
  assert.equal(readToken(directory), 'old-v1-lease')
  assert.equal(readOwnerFile(directory).hostId, oldHostId)

  // A live old owner whose legacy id matches this machine is still alive: busy, not stolen.
  const liveLegacy = buildLeaseOwner('old-v1-live', local, {
    hostId: oldHostId,
    epoch: 4,
    purpose: 'writer',
  })
  writeOwner(directory, liveLegacy)
  await assert.rejects(
    acquireSessionLease(config, session, { hostId: newHostId, legacyHostIds: [oldHostId] }),
    error => error.code === 'COMPACTION_BUSY' && error.reason === 'lease-busy',
  )
  assert.equal(readToken(directory), 'old-v1-live')

  // A dead old owner with the matching legacy id migrates: recovered and replaced by a v2 owner.
  rmSync(directory, { recursive: true, force: true })
  writeOwner(directory, deadOwner({ ...local, identity: { ...local.identity, hostId: oldHostId } }, 'old-v1-dead', { epoch: 5, purpose: 'writer' }))
  const migrated = await acquireSessionLease(config, session, { hostId: newHostId, legacyHostIds: [oldHostId] })
  assert.equal(migrated.directory, directory)
  const published = readOwnerFile(directory)
  assert.equal(published.token, migrated.token)
  assert.equal(published.hostId, newHostId, 'new leases always use the stable v2 machine identity')
  assert.ok(published.epoch > 5, 'a recovered lease takes a strictly newer epoch')
  await migrated.release()
  assert.equal(existsSync(directory), false)
})

test('B01: stale dead-lease judgment never deletes a live lease published before quarantine', async () => {
  const { stateDir, config } = tempState('b01-lease')
  const session = { id: 'b01-lease-session' }
  const probe = await acquireSessionLease(config, session)
  const directory = probe.directory
  await probe.release()
  const env = leaseEnvironment()
  writeOwner(directory, deadOwner(env, 'dead-lease-1'))
  const successor = buildLeaseOwner('live-successor', env, { epoch: 99, purpose: 'writer' })
  let hooks = 0
  const acquiring = acquireSessionLease(config, session, {
    hooks: {
      async beforeQuarantine({ kind, directory: target }) {
        if (kind !== 'lease-recovery') return
        hooks += 1
        // Simulate a new live owner appearing after the dead liveness judgment
        // but before the recovery quarantine rename.
        rmSync(target, { recursive: true, force: true })
        writeOwner(target, successor)
      },
    },
  })
  await assert.rejects(acquiring, error => (
    error.code === 'COMPACTION_BUSY' && error.reason === 'lease-recovery-contended'
  ))
  assert.equal(hooks, 1)
  const survivor = readOwnerFile(directory)
  assert.equal(survivor.token, 'live-successor', 'the live replacement is restored, not deleted')
  assert.equal(survivor.epoch, 99)
  assert.equal(readdirSync(path.join(stateDir, 'leases')).some(name => name.includes('.stale-')), false,
    'no isolated live owner is left behind')
})

test('B01: release re-verifies the isolated owner and never removes a successor lease', async () => {
  const { stateDir, config } = tempState('b01-release')
  const session = { id: 'b01-release-session' }
  let lease
  let hooks = 0
  const successorOf = () => buildLeaseOwner('release-successor', leaseEnvironment(), {
    epoch: lease.epoch + 10,
    purpose: 'writer',
  })
  lease = await acquireSessionLease(config, session, {
    hooks: {
      async beforeQuarantine({ kind, directory: target }) {
        if (kind !== 'release') return
        hooks += 1
        rmSync(target, { recursive: true, force: true })
        writeOwner(target, successorOf())
      },
    },
  })
  const directory = lease.directory
  const held = readOwnerFile(directory)
  await assert.rejects(lease.release(), error => (
    error.code === 'COMPACTION_BUSY' && error.reason === 'lease-release-contended'
  ))
  assert.equal(hooks, 1)
  const survivor = readOwnerFile(directory)
  assert.equal(survivor.token, 'release-successor', 'release must not delete a newly published live lease')
  assert.equal(survivor.epoch, held.epoch + 10)
  assert.equal(readdirSync(path.join(stateDir, 'leases')).some(name => name.includes('.stale-')), false)
  // A retry sees the lease is no longer ours and leaves the successor untouched.
  await lease.release()
  assert.equal(readToken(directory), 'release-successor')
})

test('B01: legacy gate is recovered only after verified quarantine; a live replacement is restored and blocks', async () => {
  const { config } = tempState('b01-legacy-gate')
  const session = { id: 'b01-legacy-gate-session' }
  const probe = await acquireSessionLease(config, session)
  const directory = probe.directory
  await probe.release()
  const env = leaseEnvironment()
  const legacyGate = `${directory}.gate`

  // Live legacy gate blocks new contenders.
  writeOwner(legacyGate, buildLeaseOwner('legacy-live', env, { purpose: 'gate' }))
  await assert.rejects(
    acquireSessionLease(config, session, { gateWaitMs: 200 }),
    error => error.code === 'COMPACTION_BUSY' && error.reason === 'gate-busy',
  )
  assert.equal(readToken(legacyGate), 'legacy-live')

  // Dead legacy gate is isolated, re-read, verified and removed.
  rmSync(legacyGate, { recursive: true, force: true })
  writeOwner(legacyGate, deadOwner(env, 'legacy-dead', { purpose: 'gate' }))
  const recovered = await acquireSessionLease(config, session, { gateWaitMs: 1_000 })
  assert.equal(recovered.directory, directory)
  assert.equal(existsSync(legacyGate), false)
  await recovered.release()

  // Race: dead gate judged, live replacement published before quarantine.
  writeOwner(legacyGate, deadOwner(env, 'legacy-dead-2', { purpose: 'gate' }))
  let hooks = 0
  const replacement = buildLeaseOwner('legacy-live-2', env, { purpose: 'gate' })
  await assert.rejects(
    acquireSessionLease(config, session, {
      gateWaitMs: 300,
      hooks: {
        async beforeQuarantine({ kind, directory: target }) {
          if (kind !== 'legacy-gate') return
          hooks += 1
          rmSync(target, { recursive: true, force: true })
          writeOwner(target, replacement)
        },
      },
    }),
    error => error.code === 'COMPACTION_BUSY' && error.reason === 'gate-busy',
  )
  assert.equal(hooks, 1)
  assert.equal(readToken(legacyGate), 'legacy-live-2', 'the live replacement gate is restored, never deleted')
})

test('B01 epoch fencing: new epochs exceed both the durable counter and any existing owner epoch, even with a corrupt counter', async () => {
  const { config } = tempState('b01-epoch')
  const session = { id: 'b01-epoch-session' }
  const probe = await acquireSessionLease(config, session)
  const directory = probe.directory
  const firstEpoch = probe.epoch
  await probe.release()
  const again = await acquireSessionLease(config, session)
  assert.ok(again.epoch > firstEpoch, 'successive acquisitions are strictly increasing')
  await again.release()

  // A dead owner whose recorded epoch is ahead of the durable counter (e.g.
  // the counter file was deleted/rolled back) must still be fenced off.
  writeOwner(directory, deadOwner(leaseEnvironment(), 'epoch-dead', { epoch: 41 }))
  writeFileSync(`${directory}.epoch`, 'corrupt-epoch\n')
  const recovered = await acquireSessionLease(config, session)
  assert.ok(recovered.epoch > 41, 'the new epoch exceeds the existing owner epoch')
  assert.ok(recovered.epoch >= Date.now() - 5_000,
    'a corrupt durable counter jumps to wall-clock time instead of restarting at 1')
  const recoveredEpoch = recovered.epoch
  await recovered.release()
  const after = await acquireSessionLease(config, session)
  assert.ok(after.epoch > recoveredEpoch)
  await after.release()
})

test('B01: an interleaved contender waits for the ticket holder and never enters or deletes its lease', async () => {
  const { config } = tempState('b01-ticket')
  const session = { id: 'b01-ticket-session' }
  const probe = await acquireSessionLease(config, session)
  const directory = probe.directory
  await probe.release()
  const env = leaseEnvironment()
  writeOwner(directory, deadOwner(env, 'ticket-dead'))

  let releaseTicket
  const ticketGate = new Promise(resolve => { releaseTicket = resolve })
  let ticketPublished
  const ticketReady = new Promise(resolve => { ticketPublished = resolve })
  const first = acquireSessionLease(config, session, {
    gateWaitMs: 3_000,
    hooks: {
      async afterTicketPublished({ token }) {
        ticketPublished(token)
        await ticketGate
      },
    },
  })
  await ticketReady
  let secondOutcome = null
  const second = acquireSessionLease(config, session, { gateWaitMs: 2_000 }).then(
    value => { secondOutcome = { ok: true, value } },
    error => { secondOutcome = { ok: false, error } },
  )
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(secondOutcome, null, 'the later ticket holder must wait while the first contender has priority')
  releaseTicket()
  const lease = await first
  await second
  assert.equal(secondOutcome.ok, false)
  assert.equal(secondOutcome.error.code, 'COMPACTION_BUSY')
  assert.equal(readToken(directory), lease.token, 'the second contender did not steal or delete the live lease')
  await lease.release()
  assert.equal(existsSync(directory), false)
})
