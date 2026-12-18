import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { readJournal, recallEntries, renderRecall, refreshJournal, workingSet } from '../src/memory/journal.js'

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
  session.addUser('Always keep the public API stable.')
  session.addUser('Always keep the public API stable.')
  const agent = { session }
  const first = refreshJournal(ctx, { stateDir }, agent)
  assert.equal(first.cursor, 2)
  const second = refreshJournal(ctx, { stateDir }, agent)
  assert.equal(first.entries.filter(item => item.kind === 'directive').length, 1)
  assert.equal(second.entries.length, first.entries.length)
  session.addUser('Always keep the later directive appended incrementally.')
  const third = refreshJournal(ctx, { stateDir }, agent)
  assert.equal(third.cursor, 3)
  assert.equal(third.entries.filter(item => item.kind === 'directive').length, 2)
  const stored = readJournal({ stateDir }, session)
  assert.equal(stored.version, 2)
  assert.match(stored.entries[0].text, /public API stable/)
  const files = readdirSync(path.join(stateDir, 'sessions')).filter(name => name.endsWith('.json'))
  assert.equal(files.length, 1)
  const raw = readFileSync(path.join(stateDir, 'sessions', files[0]), 'utf8')
  assert.match(raw, /public API stable/)
})

test('resident memory is bounded without deleting active facts from the journal', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-'))
  const session = new FactsSession()
  for (let index = 0; index < 20; index += 1) {
    session.addUser(`Always keep directive number ${index} with enough detail to consume tokens in a tiny working set.`)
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

test('an oversized user fact has an explicit resident preview while its full text remains searchable', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-'))
  const session = new FactsSession()
  const long = `Always keep every public symbol intact. ${'detail '.repeat(700)}`
  session.addUser(long)
  const journal = refreshJournal(ctx, { stateDir }, { session })
  const fit = workingSet(ctx, journal, 500)
  assert.equal(fit.mandatoryOverflow, null)
  assert.equal(fit.included, 1)
  assert.match(fit.block, /residency preview; full stored text via context_recall/)
  const recalled = recallEntries(journal, { query: 'public symbol' })
  assert.equal(recalled.items[0].text, long)
})

test('an essential todo that cannot fit is reported rather than silently omitted', () => {
  const journal = {
    entries: [{
      id: 'T-1', kind: 'todo', status: 'active', text: `Finish audit ${'x'.repeat(5000)}`,
      protected: true, sourceSeq: 1, revision: 1,
    }],
  }
  const fit = workingSet(ctx, journal, 5)
  assert.equal(fit.included, 0)
  assert.equal(fit.mandatoryOverflow, 'T-1')
})

test('an omitted essential fact leaves a recall pointer instead of blocking compression', () => {
  const journal = {
    entries: [{
      id: 'T-2', kind: 'todo', status: 'active', text: `Finish audit ${'x'.repeat(5000)}`,
      protected: true, sourceSeq: 1, revision: 1,
    }],
  }
  const fit = workingSet(ctx, journal, 120)
  assert.equal(fit.mandatoryOverflow, 'T-2')
  assert.match(fit.block, /context_recall T-2/)
  assert.ok(fit.tokens <= 120)
})

test('recall pages results and renders the continuation offset', () => {
  const entries = Array.from({ length: 5 }, (_, index) => ({
    id: `U-${index}`, kind: 'directive', status: 'active', text: `common fact ${index}`,
    sourceSeq: index, revision: 1,
  }))
  const page = recallEntries({ entries }, { query: 'common', limit: 2, offset: 2 })
  assert.equal(page.total, 5)
  assert.equal(page.nextOffset, 4)
  assert.match(renderRecall(page), /offset 4/)
})

test('a long conversation never archives or expires protected user directives', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-retention-'))
  const session = new FactsSession()
  for (let index = 0; index < 5; index += 1) session.addUser(`Always keep instruction number ${index}`)
  const journal = refreshJournal(ctx, {
    stateDir,
    memory: { enabled: true, maxActiveDirectives: 2, maxArchived: 2 },
  }, { session })
  assert.equal(journal.entries.filter(item => item.status === 'active').length, 5)
  assert.equal(journal.entries.filter(item => item.status === 'archived').length, 0)
  assert.equal(journal.retention.forgotten, 0)
  assert.match(recallEntries(journal, { query: 'instruction number 0' }).items[0].text, /instruction number 0/i)
  const stored = readJournal({ stateDir, memory: { enabled: true } }, session)
  assert.equal(stored.entries.length, 5)
})

test('a damaged journal fails explicitly and its original bytes are preserved', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-corrupt-'))
  const session = new FactsSession()
  session.addUser('Never delete the deployment audit log.')
  const first = refreshJournal(ctx, { stateDir }, { session })
  assert.equal(first.entries.length, 1)
  const files = readdirSync(path.join(stateDir, 'sessions')).filter(name => name.endsWith('.json'))
  const file = path.join(stateDir, 'sessions', files[0])
  const damaged = '{"version":1,"entries":['
  writeFileSync(file, damaged, 'utf8')
  assert.throws(
    () => refreshJournal(ctx, { stateDir }, { session }),
    error => error.code === 'STATE_CORRUPT' && error.reason === 'invalid-json',
  )
  assert.equal(readFileSync(file, 'utf8'), damaged, 'damaged state must not be overwritten or quarantined into a blank journal')
})

test('a tool call and its result can be paired across two journal refreshes', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-pending-'))
  const session = new FactsSession()
  const args = JSON.stringify({ file_path: 'shared.txt' })
  session.events.push({ seq: 0, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: args } })
  const waiting = refreshJournal(ctx, { stateDir }, { session })
  assert.equal(waiting.pendingCalls.c1.name, 'read')
  session.events.push({
    seq: 1,
    type: 'tool/result',
    data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'temporarily unavailable' }] } },
  })
  const failed = refreshJournal(ctx, { stateDir }, { session })
  assert.equal(failed.entries.find(item => item.kind === 'error').status, 'active')
  assert.equal(failed.entries.find(item => item.kind === 'error').key, `read\u0000${args}`)
  assert.deepEqual(failed.pendingCalls, {})
  session.events.push(
    { seq: 2, type: 'tool/call', data: { callId: 'c2', name: 'read', arguments: args } },
    { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'ok' }] } } },
  )
  const resolved = refreshJournal(ctx, { stateDir }, { session })
  assert.equal(resolved.entries.find(item => item.kind === 'error').status, 'archived')
})
