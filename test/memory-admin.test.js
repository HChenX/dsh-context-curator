import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  auditSessionMemory,
  deleteSessionMemory,
  exportSessionMemory,
  listStoredSessions,
  mutateSessionMemory,
  showSessionMemory,
} from '../src/memory/memory-admin.js'
import { refreshJournal } from '../src/memory/journal.js'
import { acquireSessionLease } from '../src/runtime/lease.js'
import { saveStagingNotes } from '../src/compaction/staging.js'
import { readOmission, saveOmission } from '../src/compaction/omissions.js'
import { readFocusSnapshot, writeFocusSnapshot } from '../src/focus/focus-store.js'

class Session {
  constructor() {
    this.id = 'admin-session'
    this.events = []
  }
  get seq() { return this.events.length }
  eventAt(seq) { return this.events[Number(seq)] }
  addUser(text) {
    this.events.push({
      seq: this.events.length,
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    })
  }
}

const ctx = {
  get() { return undefined },
  tokenMeter: { estimateMessage() { return 10 } },
}

test('operator listing, export and deletion never touch a session while its local lease exists', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-admin-'))
  const config = { stateDir: root, memory: { enabled: true } }
  const session = new Session()
  session.addUser('Always keep the private API stable.')
  await refreshJournal(ctx, config, { session })
  saveStagingNotes(config, session.id, 'a'.repeat(64), ['private partial note'], 1)
  writeFocusSnapshot(config, session, { version: 1, cursor: 1, tailDigest: 'x' })
  const omitted = saveOmission(config, session.id, {
    kind: 'source-messages-clipped', stageKey: 'a'.repeat(64), sourceSeq: 1,
    sourceSeqs: [1], originalText: 'user: private omitted text',
    originalTokens: 100, retainedTokens: 10,
  })

  const listed = listStoredSessions(config)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].sessionId, session.id)
  assert.equal(listed[0].active, 1)
  assert.doesNotMatch(JSON.stringify(listed), /private API/)

  const destination = path.join(root, 'export', 'session.json')
  const exported = await exportSessionMemory(config, session.id, destination)
  assert.equal(exported.entries, 1)
  assert.match(readFileSync(destination, 'utf8'), /private API stable/)

  const lease = await acquireSessionLease(config, { id: session.id })
  await assert.rejects(
    () => deleteSessionMemory(config, session.id, { waitMs: 0 }),
    error => error.code === 'MEMORY_IN_USE',
  )
  assert.equal(existsSync(destination), true)
  await lease.release()

  const removed = await deleteSessionMemory(config, session.id)
  assert.deepEqual(removed, { journalDeleted: true, stagesDeleted: 1, omissionsDeleted: 1 })
  assert.equal(readOmission(config, session.id, omitted.id).status, 'forgotten')
  assert.deepEqual(listStoredSessions(config), [])
  const afterDeletion = await refreshJournal(ctx, config, { session })
  assert.equal(afterDeletion.tombstoned, true)
  assert.equal(afterDeletion.entries.length, 0)
  assert.deepEqual(listStoredSessions(config), [], 'refresh must not recreate a forgotten journal')
  assert.equal(readFocusSnapshot(config, session), null)
})

test('an unknown listing session id fails closed instead of addressing a literal "null" session', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'curator-admin-unknown-'))
  const config = { stateDir: root, memory: { enabled: true } }
  const session = new Session()
  session.addUser('Always keep the operator-facing journal readable.')
  await refreshJournal(ctx, config, { session })
  const sessionsDirectory = path.join(root, 'sessions')
  const before = readdirSync(sessionsDirectory).sort()
  assert.ok(before.length > 0, 'the real journal must exist')

  const destination = path.join(root, 'unknown-export.json')
  // Every value a shell/JSON pipeline over `list` can produce for a row whose
  // sessionId is null must be refused before a lease, a read or a write.
  for (const unknown of [null, undefined, '', '   ', 'null', 'undefined']) {
    const isUnknown = error => error.code === 'MEMORY_SESSION_UNKNOWN'
    await assert.rejects(() => deleteSessionMemory(config, unknown), isUnknown)
    await assert.rejects(() => showSessionMemory(config, unknown), isUnknown)
    await assert.rejects(() => exportSessionMemory(config, unknown, destination), isUnknown)
    await assert.rejects(
      () => mutateSessionMemory(config, unknown, { op: 'forget', id: 'D-anything' }),
      isUnknown,
    )
    await assert.rejects(() => auditSessionMemory(config, unknown), isUnknown)
  }
  assert.equal(existsSync(destination), false, 'an unknown session must never export anything')
  assert.deepEqual(
    readdirSync(sessionsDirectory).sort(),
    before,
    'an unknown id must not create a journal, tombstone or backup',
  )
  assert.equal(readdirSync(sessionsDirectory).some(name => name.endsWith('.tombstone')), false)

  // The real session is completely untouched and still addressable.
  const stored = await showSessionMemory(config, session.id)
  assert.equal(stored.payload.entries.length, 1)
  assert.equal(listStoredSessions(config)[0].sessionId, session.id)
  const removed = await deleteSessionMemory(config, session.id)
  assert.equal(removed.journalDeleted, true, 'the real id still deletes the real journal')
  assert.equal(readdirSync(sessionsDirectory).some(name => name.endsWith('.tombstone')), true)
  const afterDelete = await showSessionMemory(config, session.id).then(
    () => 'shown',
    error => error.code,
  )
  assert.equal(afterDelete, 'MEMORY_DELETED')
})
