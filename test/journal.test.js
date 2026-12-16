import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { readJournal, recallEntries, refreshJournal, workingSet } from '../journal.js'

class FactsSession {
  constructor() {
    this.id = 'facts-session'
    this.events = []
  }
  get seq() { return this.events.length }
  eventAt(seq) { return this.events[Number(seq)] }
  addUser(text) {
    const seq = this.events.length
    this.events.push({
      seq,
      type: 'user/message',
      data: createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    })
  }
}

const ctx = {
  get() { return undefined },
  tokenMeter: {
    estimateMessage(message) {
      return Math.ceil(JSON.stringify(message).length / 4)
    },
  },
}

test('the memory journal is durable, independent and idempotent across repeated extraction', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-'))
  const session = new FactsSession()
  session.addUser('Keep the public API stable.')
  session.addUser('Keep the public API stable.')
  const agent = { session }
  const first = refreshJournal(ctx, { stateDir }, agent)
  assert.equal(first.cursor, 2)
  const second = refreshJournal(ctx, { stateDir }, agent)
  assert.equal(first.entries.filter(item => item.kind === 'directive').length, 1)
  assert.equal(second.entries.length, first.entries.length)
  session.addUser('A later instruction is appended incrementally.')
  const third = refreshJournal(ctx, { stateDir }, agent)
  assert.equal(third.cursor, 3)
  assert.equal(third.entries.filter(item => item.kind === 'directive').length, 2)
  const stored = readJournal({ stateDir }, session)
  assert.equal(stored.version, 1)
  assert.match(stored.entries[0].text, /public API stable/)
  const files = readdirSync(stateDir).filter(name => name.endsWith('.json'))
  assert.equal(files.length, 1)
  const raw = readFileSync(path.join(stateDir, files[0]), 'utf8')
  assert.match(raw, /public API stable/)
})

test('resident memory is bounded without deleting active facts from the journal', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-'))
  const session = new FactsSession()
  for (let index = 0; index < 20; index += 1) {
    session.addUser(`Directive number ${index} with enough detail to consume tokens in a tiny working set.`)
  }
  const journal = refreshJournal(ctx, { stateDir }, { session })
  const fit = workingSet(ctx, journal, 100)
  assert.ok(fit.omitted > 0)
  assert.ok(fit.tokens <= 100)
  const stored = readJournal({ stateDir }, session)
  assert.equal(stored.entries.filter(item => item.status === 'active').length, 20)
})

test('a later successful operation archives the unresolved error it repaired', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-'))
  const session = new FactsSession()
  const args = JSON.stringify({ file_path: 'a.js' })
  session.events.push(
    { seq: 0, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: args } },
    { seq: 1, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'disk unavailable' }] } } },
  )
  const failed = refreshJournal(ctx, { stateDir }, { session })
  assert.equal(failed.entries.find(item => item.kind === 'error').status, 'active')
  session.events.push(
    { seq: 2, type: 'tool/call', data: { callId: 'c2', name: 'read', arguments: args } },
    { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'ok' }] } } },
  )
  const recovered = refreshJournal(ctx, { stateDir }, { session })
  assert.equal(recovered.entries.find(item => item.kind === 'error').status, 'archived')
  assert.equal(workingSet(ctx, recovered, 100_000).block.includes('disk unavailable'), false)
  const recalled = recallEntries(recovered, { query: 'disk unavailable' })
  assert.equal(recalled.items.length, 1)
  assert.equal(recalled.items[0].status, 'archived')
  assert.match(recalled.items[0].text, /disk unavailable/)
})
