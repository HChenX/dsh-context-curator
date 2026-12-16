import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deleteSessionMemory, exportSessionMemory, listStoredSessions } from '../memory-admin.js'
import { refreshJournal } from '../journal.js'
import { acquireSessionLease } from '../lease.js'
import { saveStagingNotes } from '../staging.js'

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
  session.addUser('Keep the private API stable.')
  refreshJournal(ctx, config, { session })
  saveStagingNotes(config, session.id, 'a'.repeat(64), ['private partial note'], 1)

  const listed = listStoredSessions(config)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].sessionId, session.id)
  assert.equal(listed[0].active, 1)
  assert.doesNotMatch(JSON.stringify(listed), /private API/)

  const destination = path.join(root, 'export', 'session.json')
  const exported = exportSessionMemory(config, session.id, destination)
  assert.equal(exported.entries, 1)
  assert.match(readFileSync(destination, 'utf8'), /private API stable/)

  const lease = await acquireSessionLease(config, { id: session.id })
  assert.throws(() => deleteSessionMemory(config, session.id), error => error.code === 'MEMORY_IN_USE')
  assert.equal(existsSync(destination), true)
  await lease.release()

  const removed = deleteSessionMemory(config, session.id)
  assert.deepEqual(removed, { journalDeleted: true, stagesDeleted: 1 })
  assert.deepEqual(listStoredSessions(config), [])
})
