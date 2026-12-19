import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  ingestJournal,
  journalFile,
  mutateJournal,
  readJournal,
  recallEntries,
  renderRecall,
  refreshJournal,
  workingSet,
} from '../src/memory/journal.js'
import { acquireSessionLease, isSessionLeaseHeld } from '../src/runtime/lease.js'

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
  addTodoSnapshot(todos, callId) {
    const callSeq = this.events.length
    this.events.push({
      seq: callSeq,
      type: 'tool/call',
      data: { callId, name: 'todo_write', arguments: JSON.stringify({ todos }) },
    })
    this.events.push({
      seq: this.events.length,
      type: 'tool/result',
      data: { message: { toolCallId: callId, isError: false, content: [{ type: 'text', text: 'updated' }] } },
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

test('the memory journal is durable, independent and idempotent across repeated extraction', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-'))
  const session = new FactsSession()
  session.addUser('Always keep the public API stable.')
  session.addUser('Always keep the public API stable.')
  const agent = { session }
  const first = await refreshJournal(ctx, { stateDir }, agent)
  assert.equal(first.cursor, 2)
  const second = await refreshJournal(ctx, { stateDir }, agent)
  assert.equal(first.entries.filter(item => item.kind === 'directive').length, 1)
  assert.equal(second.entries.length, first.entries.length)
  session.addUser('Always keep the later directive appended incrementally.')
  const third = await refreshJournal(ctx, { stateDir }, agent)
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

test('resident memory is bounded without deleting active facts from the journal', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-'))
  const session = new FactsSession()
  for (let index = 0; index < 20; index += 1) {
    session.addUser(`Always keep directive number ${index} with enough detail to consume tokens in a tiny working set.`)
  }
  const journal = await refreshJournal(ctx, { stateDir }, { session })
  const fit = workingSet(ctx, journal, 512)
  assert.ok(fit.omitted > 0)
  assert.ok(fit.included > 0 && fit.included < journal.entries.length)
  assert.ok(fit.tokens <= 512)
  assert.ok(fit.mandatoryOverflow !== null)
  assert.equal(fit.omittedIds.length, fit.omitted)
  for (const item of journal.entries) {
    assert.ok(fit.block.includes(item.id), `required fact ${item.id} must be resident or explicitly listed`)
  }
  assert.match(fit.block, /context_recall id=D-/)
  const stored = readJournal({ stateDir }, session)
  assert.equal(stored.entries.filter(item => item.status === 'active').length, 20)
})

test('a later successful operation archives the unresolved error it repaired', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-'))
  const session = new FactsSession()
  const args = JSON.stringify({ file_path: 'a.js' })
  session.events.push(
    { seq: 0, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: args } },
    { seq: 1, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'disk unavailable' }] } } },
  )
  const failed = await refreshJournal(ctx, { stateDir }, { session })
  assert.equal(failed.entries.find(item => item.kind === 'error').status, 'active')
  session.events.push(
    { seq: 2, type: 'tool/call', data: { callId: 'c2', name: 'read', arguments: args } },
    { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'ok' }] } } },
  )
  const recovered = await refreshJournal(ctx, { stateDir }, { session })
  assert.equal(recovered.entries.find(item => item.kind === 'error').status, 'archived')
  assert.equal(workingSet(ctx, recovered, 100_000).block.includes('disk unavailable'), false)
  const recalled = recallEntries(recovered, { query: 'disk unavailable' })
  assert.equal(recalled.items.length, 1)
  assert.equal(recalled.items[0].status, 'archived')
  assert.match(recalled.items[0].text, /disk unavailable/)
})

test('an oversized user fact has an explicit resident preview while its full text remains searchable', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-'))
  const session = new FactsSession()
  const long = `Always keep every public symbol intact. ${'detail '.repeat(700)}`
  session.addUser(long)
  const journal = await refreshJournal(ctx, { stateDir }, { session })
  const fit = workingSet(ctx, journal, 500)
  assert.equal(fit.mandatoryOverflow, null)
  assert.equal(fit.included, 1)
  assert.match(fit.block, new RegExp(`residency preview; full stored text via context_recall id=${journal.entries[0].id}`))
  const recalled = recallEntries(journal, { query: 'public symbol' })
  assert.equal(recalled.items[0].text, long)
})

test('an essential todo that cannot fit even a pointer fails closed instead of emitting a silent ledger', async () => {
  const journal = {
    entries: [{
      id: 'T-1', kind: 'todo', status: 'active', text: `Finish audit ${'x'.repeat(5000)}`,
      protected: true, sourceSeq: 1, revision: 1,
    }],
  }
  assert.throws(
    () => workingSet(ctx, journal, 5),
    error => error.code === 'LEDGER_OVERFLOW' && /explicit omission manifest/.test(error.message),
  )
})

test('an omitted essential fact leaves a recall pointer instead of blocking compression', async () => {
  const journal = {
    entries: [{
      id: 'T-2', kind: 'todo', status: 'active', text: `Finish audit ${'x'.repeat(5000)}`,
      protected: true, sourceSeq: 1, revision: 1,
    }],
  }
  const fit = workingSet(ctx, journal, 120)
  assert.equal(fit.mandatoryOverflow, 'T-2')
  assert.equal(fit.included, 0)
  assert.match(fit.block, /context_recall id=T-2/)
  assert.ok(fit.tokens <= 120)
})

test('recall pages results and renders the continuation offset', async () => {
  const entries = Array.from({ length: 5 }, (_, index) => ({
    id: `U-${index}`, kind: 'directive', status: 'active', text: `common fact ${index}`,
    sourceSeq: index, revision: 1,
  }))
  const page = recallEntries({ entries }, { query: 'common', limit: 2, offset: 2 })
  assert.equal(page.total, 5)
  assert.equal(page.nextOffset, 4)
  assert.match(renderRecall(page), /offset 4/)
})

test('a long conversation never archives or expires protected user directives', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-retention-'))
  const session = new FactsSession()
  for (let index = 0; index < 5; index += 1) session.addUser(`Always keep instruction number ${index}`)
  const journal = await refreshJournal(ctx, {
    stateDir,
    memory: { enabled: true, maxArchived: 2 },
  }, { session })
  assert.equal(journal.entries.filter(item => item.status === 'active').length, 5)
  assert.equal(journal.entries.filter(item => item.status === 'archived').length, 0)
  assert.equal(journal.retention.forgotten, 0)
  assert.match(recallEntries(journal, { query: 'instruction number 0' }).items[0].text, /instruction number 0/i)
  const stored = readJournal({ stateDir, memory: { enabled: true } }, session)
  assert.equal(stored.entries.length, 5)
})

test('a damaged journal fails explicitly and its original bytes are preserved', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-corrupt-'))
  const session = new FactsSession()
  session.addUser('Never delete the deployment audit log.')
  const first = await refreshJournal(ctx, { stateDir }, { session })
  assert.equal(first.entries.length, 1)
  const files = readdirSync(path.join(stateDir, 'sessions')).filter(name => name.endsWith('.json'))
  const file = path.join(stateDir, 'sessions', files[0])
  const damaged = '{"version":1,"entries":['
  writeFileSync(file, damaged, 'utf8')
  await assert.rejects(
    () => refreshJournal(ctx, { stateDir }, { session }),
    error => error.code === 'STATE_CORRUPT' && error.reason === 'invalid-json',
  )
  assert.equal(readFileSync(file, 'utf8'), damaged, 'damaged state must not be overwritten or quarantined into a blank journal')
})

test('a tool call and its result can be paired across two journal refreshes', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-pending-'))
  const session = new FactsSession()
  const args = JSON.stringify({ file_path: 'shared.txt' })
  session.events.push({ seq: 0, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: args } })
  const waiting = await refreshJournal(ctx, { stateDir }, { session })
  assert.equal(waiting.pendingCalls.c1.name, 'read')
  session.events.push({
    seq: 1,
    type: 'tool/result',
    data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'temporarily unavailable' }] } },
  })
  const failed = await refreshJournal(ctx, { stateDir }, { session })
  assert.equal(failed.entries.find(item => item.kind === 'error').status, 'active')
  assert.equal(failed.entries.find(item => item.kind === 'error').key, `read\u0000${args}`)
  assert.deepEqual(failed.pendingCalls, {})
  session.events.push(
    { seq: 2, type: 'tool/call', data: { callId: 'c2', name: 'read', arguments: args } },
    { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'ok' }] } } },
  )
  const resolved = await refreshJournal(ctx, { stateDir }, { session })
  assert.equal(resolved.entries.find(item => item.kind === 'error').status, 'archived')
})

test('working set follows kind priority, and every active user directive participates in the budget', async () => {
  const fixture = [
    { id: 'goal-1', kind: 'goal', text: 'ship it', pinned: false, sourceSeq: 0 },
    { id: 'dir-old', kind: 'directive', text: 'Always keep old.', pinned: false, sourceSeq: 1 },
    { id: 'dir-pinned', kind: 'directive', text: 'Always keep pinned.', pinned: true, sourceSeq: 0 },
    { id: 'dir-new', kind: 'directive', text: 'Always keep new.', pinned: false, sourceSeq: 2 },
    { id: 'todo-1', kind: 'todo', text: '[open] finish', pinned: false, sourceSeq: 0 },
    { id: 'error-1', kind: 'error', text: '[read] ENOENT', pinned: false, sourceSeq: 0 },
    { id: 'file-1', kind: 'file', text: 'a.js (read)', pinned: false, sourceSeq: 0 },
  ].map(item => ({
    ...item, status: 'active', authority: 'user', origin: 'user', protected: true, revision: 1,
  }))
  const fit = workingSet(ctx, { entries: fixture }, 100_000)
  assert.deepEqual([...fit.block.matchAll(/"id":"([^"]+)"/g)].map(match => match[1]), [
    'goal-1', 'dir-pinned', 'dir-new', 'dir-old', 'todo-1', 'error-1', 'file-1',
  ])
  assert.equal(fit.omitted, 0)
  assert.equal(fit.mandatoryOverflow, null)

  const many = Array.from({ length: 20 }, (_, index) => ({
    id: `D-${String(index).padStart(2, '0')}`,
    kind: 'directive',
    status: 'active',
    text: `Always preserve directive ${index} for the release.`,
    authority: 'user',
    origin: 'user',
    protected: true,
    pinned: false,
    revision: 1,
    sourceSeq: index,
  }))
  const roomy = workingSet(ctx, { entries: many }, 4096)
  assert.equal(roomy.included, 20)
  assert.equal(roomy.omitted, 0)
  assert.equal(roomy.mandatoryOverflow, null)
  assert.equal(roomy.block.includes('M-OMISSIONS'), false)
  for (const item of many) assert.ok(roomy.block.includes(item.id))
})

test('exact-ID recall finds active and archived facts but never deleted or superseded records', async () => {
  const entries = [
    { id: 'D-active', kind: 'directive', status: 'active', text: 'Always active.' },
    { id: 'D-archived', kind: 'directive', status: 'archived', text: 'Old archived data.' },
    { id: 'D-deleted', kind: 'directive', status: 'deleted', text: 'Forgotten secret.' },
    { id: 'D-superseded', kind: 'directive', status: 'superseded', text: 'Retired rule.' },
  ]
  assert.equal(recallEntries({ entries }, { id: 'D-active', query: 'does-not-match' }).items[0].text, 'Always active.')
  assert.equal(recallEntries({ entries }, { id: 'D-archived' }).items[0].text, 'Old archived data.')
  for (const id of ['D-deleted', 'D-superseded', 'D-missing']) {
    assert.equal(recallEntries({ entries }, { id, status: 'deleted', includeHistory: true }).total, 0, id)
  }
  assert.equal(recallEntries({ entries }, { id: 'D-active', kind: 'todo' }).total, 0)
})

test('a forgotten todo occurrence stays deleted on replay, while a later identical occurrence becomes active', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-todo-occurrence-'))
  const config = { stateDir }
  const session = new FactsSession()
  const task = { content: 'Run the release checks', status: 'pending' }
  const other = { content: 'Update the changelog', status: 'pending' }
  session.addTodoSnapshot([task], 'todo-1')
  let journal = await refreshJournal(ctx, config, { session })
  const old = journal.entries.find(item => item.kind === 'todo')
  journal = (await mutateJournal(config, session, { op: 'forget', id: old.id })).journal

  // The same occurrence continues in later snapshots and must remain forgotten.
  session.addTodoSnapshot([task, other], 'todo-2')
  journal = await refreshJournal(ctx, config, { session })
  assert.equal(journal.entries.find(item => item.id === old.id).status, 'deleted')
  assert.equal(journal.entries.filter(item => item.kind === 'todo' && item.status === 'active').length, 1)

  // Absence ends the old occurrence; the same wording returning later is new.
  session.addTodoSnapshot([other], 'todo-3')
  await refreshJournal(ctx, config, { session })
  session.addTodoSnapshot([task, other], 'todo-4')
  journal = await refreshJournal(ctx, config, { session })
  const occurrences = journal.entries.filter(item => item.kind === 'todo' && item.text.endsWith(task.content))
  assert.equal(occurrences.length, 2)
  assert.equal(occurrences.find(item => item.id === old.id).status, 'deleted')
  const fresh = occurrences.find(item => item.id !== old.id)
  assert.equal(fresh.status, 'active')
  assert.ok(fresh.sourceSeq > old.sourceSeq)

  const replayed = ingestJournal({
    ...journal,
    cursor: 0,
    generation: journal.generation + 1,
  }, ctx, { session }, {})
  const shape = value => value.entries
    .filter(item => item.kind === 'todo')
    .map(item => [item.id, item.status, item.occurrenceSeq, item.lastSeenSeq])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  assert.deepEqual(shape(replayed), shape(journal))
  assert.equal(replayed.entries.filter(item => item.status === 'active' && item.id === old.id).length, 0)
})

test('a todo occurrence that disappears and returns within one refresh is still a new occurrence', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-todo-multisnapshot-'))
  const config = { stateDir }
  const session = new FactsSession()
  const task = { content: 'Refresh the deployment certificate', status: 'pending' }
  const other = { content: 'Notify the release owner', status: 'pending' }
  session.addTodoSnapshot([task], 'todo-1')
  let journal = await refreshJournal(ctx, config, { session })
  const old = journal.entries.find(item => item.kind === 'todo')
  await mutateJournal(config, session, { op: 'forget', id: old.id })

  session.addTodoSnapshot([other], 'todo-2')
  session.addTodoSnapshot([task, other], 'todo-3')
  journal = await refreshJournal(ctx, config, { session })
  const matching = journal.entries.filter(item => item.kind === 'todo' && item.text.endsWith(task.content))
  assert.equal(matching.find(item => item.id === old.id).status, 'deleted')
  assert.equal(matching.filter(item => item.status === 'active').length, 1)
  assert.notEqual(matching.find(item => item.status === 'active').id, old.id)
})

test('turn end clears unmatched pending call snapshots from the journal', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-pending-turn-'))
  const session = new FactsSession()
  session.addUser('Always preserve the pending-call invariant.')
  session.events.push({
    seq: session.events.length,
    type: 'tool/call',
    data: { callId: 'never-returned', name: 'read', arguments: '{"file_path":"large.txt"}' },
  })
  let journal = await refreshJournal(ctx, { stateDir }, { session })
  assert.equal(journal.pendingCalls['never-returned'].name, 'read')
  session.events.push({ seq: session.events.length, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
  journal = await refreshJournal(ctx, { stateDir }, { session })
  assert.deepEqual(journal.pendingCalls, {})
  assert.equal(journal.cursor, 3)
  assert.equal(journal.entries.some(item => item.kind === 'error'), false)
})

test('refresh reuses the lease a compaction already holds and never bypasses a stale handle', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-refresh-lease-'))
  const config = { stateDir, memory: { enabled: true } }
  const session = new FactsSession()
  session.addUser('Always preserve the compaction refresh lease.')

  // The compaction serializer holds the raw session lease; passing that same
  // handle must reuse it instead of self-deadlocking with MEMORY_IN_USE.
  const held = await acquireSessionLease(config, session)
  try {
    const journal = await refreshJournal(ctx, config, { session }, undefined, { lease: held })
    assert.equal(journal.entries.length, 1)
    assert.equal(isSessionLeaseHeld(config, session.id, held), true, 'refresh must not release the caller lease')
    await assert.rejects(
      () => acquireSessionLease(config, session),
      error => error.code === 'COMPACTION_BUSY',
    )
  } finally {
    await held.release()
  }

  // A released handle is not proof of ownership: the refresh acquires the lock
  // itself (and therefore succeeds only because the lock is actually free).
  const afterRelease = await refreshJournal(ctx, config, { session }, undefined, { lease: held })
  assert.equal(afterRelease.entries.length, 1)

  // A live lease of *another* session never authorizes this session.
  const foreign = await acquireSessionLease(config, { id: 'refresh-lease-other' })
  try {
    const viaForeign = await refreshJournal(ctx, config, { session }, undefined, { lease: foreign })
    assert.equal(viaForeign.entries.length, 1)
  } finally {
    await foreign.release()
  }

  // A stale handle must fail closed while a different owner holds the lock,
  // and it must not write state outside the lease.
  const live = await acquireSessionLease(config, session)
  try {
    const file = journalFile(config, { id: session.id })
    const before = readFileSync(file, 'utf8')
    session.addUser('Always fail closed on a stale lease handle.')
    await assert.rejects(
      () => refreshJournal(ctx, config, { session }, undefined, { lease: held }),
      error => error.code === 'MEMORY_IN_USE',
    )
    assert.equal(readFileSync(file, 'utf8'), before, 'a refused refresh must not write unprotected state')
  } finally {
    await live.release()
  }
  const retried = await refreshJournal(ctx, config, { session }, undefined, { lease: held })
  assert.equal(retried.entries.length, 2)
})

test('a completed pinned todo stops advertising itself as open', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-completed-todo-'))
  const config = { stateDir }
  const session = new FactsSession()
  const task = { content: 'Ship the release notes', status: 'pending' }
  session.addTodoSnapshot([task], 'todo-1')
  let journal = await refreshJournal(ctx, config, { session })
  const todo = journal.entries.find(item => item.kind === 'todo')
  assert.match(todo.text, /^\[open\] /)
  journal = (await mutateJournal(config, session, { op: 'pin', id: todo.id })).journal
  assert.equal(journal.entries.find(item => item.id === todo.id).pinned, true)

  session.addTodoSnapshot([{ ...task, status: 'completed' }], 'todo-2')
  journal = await refreshJournal(ctx, config, { session })
  const completed = journal.entries.find(item => item.id === todo.id)
  // Pinned facts are never archived, so the completed occurrence stays
  // resident; its display text must no longer claim the task is open.
  assert.equal(completed.status, 'active')
  assert.equal(completed.occurrenceClosed, true)
  assert.equal(completed.text, '[completed] Ship the release notes')
  assert.equal(journal.entries.some(item => item.kind === 'todo' && /\[open\]/.test(item.text)), false)
})

test('a non-string host session id is normalized before it can be persisted', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-journal-id-normalize-'))
  const session = new FactsSession()
  session.id = 4242
  session.addUser('Always keep numeric session ids readable.')
  const journal = await refreshJournal(ctx, { stateDir }, { session })
  assert.equal(journal.sessionId, '4242')
  assert.equal(journal.entries.length, 1)
  // The shared read path resolves the same String id, so a caller that still
  // holds the numeric id never mistakes the stored journal for corrupt state.
  assert.equal(readJournal({ stateDir }, { id: 4242 }).sessionId, '4242')
  assert.equal(readJournal({ stateDir }, { id: '4242' }).entries.length, 1)
})
