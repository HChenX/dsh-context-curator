import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { resolveConfig } from '../src/runtime/config.js'
import { acquireSessionLease } from '../src/runtime/lease.js'
import {
  beginTransaction,
  readTransaction,
  transactionFile,
  updateTransaction,
} from '../src/compaction/transaction-store.js'
import {
  deleteSessionMemory,
  mutateSessionMemory,
} from '../src/memory/memory-admin.js'
import {
  ingestJournal,
  mutateJournal,
  readJournal,
  readJournalTombstone,
  recallEntries,
  refreshJournal,
  writeJournalTombstone,
} from '../src/memory/journal.js'
import { applyFactOperation, classifyUserText } from '../src/memory/facts.js'
import {
  readOmission,
  saveOmission,
} from '../src/compaction/omissions.js'
import {
  readFocusSnapshot,
  writeFocusSnapshot,
} from '../src/focus/focus-store.js'
import { loadStagingNotes, saveStagingNotes } from '../src/compaction/staging.js'
import { registerRecallTool } from '../src/memory/recall-tool.js'
import { CuratorEngine } from '../src/compaction/engine.js'
import { frameCheckpoint, recoverSavedTransaction } from '../src/compaction/coordinator.js'
import { summaryProvenance } from '../src/compaction/coordinator.js'

class Session {
  constructor(id = 'memory-p0-session') {
    this.id = id
    this.events = []
    this.surface = { nodes: [] }
    this.header = { config: { provider: 'p', model: 'm' }, tools: [] }
  }
  get seq() { return this.events.length }
  eventAt(seq) { return this.events[Number(seq)] }
  requestHeader() { return this.header }
  deriveEventMessage(event) { return event.type === 'user/message' ? event.data : null }
  toolHistory() { return [] }
  addUser(text, source = { kind: 'user' }) {
    this.append('user/message', createUserMessage({
      content: [{ type: 'text', text }],
      source,
    }))
  }
  append(typeOrBatch, data, options) {
    const inputs = Array.isArray(typeOrBatch) ? typeOrBatch : [[typeOrBatch, data, options]]
    const committed = []
    for (const [type, payload, opts] of inputs) {
      const seq = this.events.length
      const event = { seq, time: Date.now(), type, data: structuredClone(payload) }
      if (opts !== undefined) {
        event.surfaceOp = opts.surfaceOp
        event.sourceEventSeqs = opts.sourceEventSeqs
      }
      this.events.push(event)
      if (type === 'user/message' || type === 'system/message') {
        const op = opts?.surfaceOp ?? 'append'
        if (op === 'append') this.surface.nodes.push(seq)
        else {
          const start = this.surface.nodes.indexOf(op.startSeq)
          const end = this.surface.nodes.indexOf(op.endSeq)
          if (start === -1 || end === -1 || start > end) throw new Error('invalid surface replacement')
          this.surface.nodes.splice(start, end - start + 1, seq)
        }
      }
      committed.push(event)
    }
    return Array.isArray(typeOrBatch) ? committed : committed[0]
  }
}

const ctx = {
  get() { return undefined },
  tokenMeter: {
    estimateMessage() { return 10 },
    measure(session) {
      return {
        totalTokens: session.surface.nodes.length * 100,
        nodes: session.surface.nodes.map(seq => ({ seq, tokens: 100, heuristicTokens: 100 })),
      }
    },
  },
}

function digestSpan(session, seqs) {
  const hash = createHash('sha256')
  for (const seq of seqs) {
    const event = session.eventAt(seq)
    hash.update(`${seq}\u0000${event?.type ?? ''}\u0000`)
    hash.update(JSON.stringify(event?.data ?? null))
    hash.update('\u0000')
  }
  return hash.digest('hex')
}

async function setupVerifiedJournal(config, session, text = 'Always preserve the private API.') {
  session.addUser(text)
  return refreshJournal(ctx, config, { session })
}

test('fact mutations use the per-session lease and return MEMORY_IN_USE instead of a stale read-modify-write', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-memory-lease-'))
  const config = { stateDir }
  const session = new Session('memory-lease')
  const journal = await setupVerifiedJournal(config, session)
  const fact = journal.entries[0]
  const lease = await acquireSessionLease(config, { id: session.id })
  await assert.rejects(
    () => mutateJournal(config, session, { op: 'pin', id: fact.id }),
    error => error.code === 'MEMORY_IN_USE',
  )
  await assert.rejects(
    () => mutateSessionMemory(config, session.id, { op: 'unpin', id: fact.id }),
    error => error.code === 'MEMORY_IN_USE',
  )
  assert.equal(readJournal(config, session).entries[0].pinned, false)
  await lease.release()
  const pinned = await mutateJournal(config, session, { op: 'pin', id: fact.id })
  assert.equal(pinned.journal.entries[0].pinned, true)
})

test('an expected generation prevents an old snapshot from overwriting a newer journal', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-memory-cas-'))
  const config = { stateDir }
  const session = new Session('memory-cas')
  const journal = await setupVerifiedJournal(config, session)
  const fact = journal.entries[0]
  const staleGeneration = journal.generation
  await mutateJournal(config, session, { op: 'pin', id: fact.id })
  await assert.rejects(
    () => mutateJournal(config, session, { op: 'forget', id: fact.id }, {
      expectedGeneration: staleGeneration,
    }),
    error => error.code === 'MEMORY_CONFLICT',
  )
  const latest = readJournal(config, session)
  assert.equal(latest.entries[0].status, 'active')
  assert.equal(latest.entries[0].pinned, true)
  assert.ok(latest.generation > staleGeneration)
})

test('concurrent delete and fact modification never resurrect a forgotten session', async () => {
  for (let round = 0; round < 4; round += 1) {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), `curator-memory-race-${round}-`))
    const config = { stateDir }
    const session = new Session(`memory-race-${round}`)
    const journal = await setupVerifiedJournal(config, session, `Always keep race constraint ${round}.`)
    const fact = journal.entries[0]
    const modify = mutateJournal(config, session, { op: 'pin', id: fact.id })
      .catch(error => error)
    const deleting = deleteSessionMemory(config, session.id)
    const [modifyResult, deleteResult] = await Promise.all([modify, deleting])
    assert.equal(deleteResult.journalDeleted, true)
    assert.ok(modifyResult instanceof Error || modifyResult.record.op === 'pin')
    assert.equal(readJournalTombstone(config, session) !== null, true)
    assert.equal(readJournal(config, session).tombstoned, true)
    assert.equal(existsSync(path.join(stateDir, 'sessions', `${createHash('sha256').update(session.id).digest('hex').slice(0, 20)}.json`)), false)
  }
})

test('session deletion removes journal migration backups, focus and backups, staging, omissions, transactions and lease epochs', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-memory-delete-all-'))
  const config = { stateDir }
  const session = new Session('memory-delete-all')
  const sessionsDir = path.join(stateDir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const digest = createHash('sha256').update(session.id).digest('hex').slice(0, 20)
  const journalPath = path.join(sessionsDir, `${digest}.json`)
  writeFileSync(journalPath, `${JSON.stringify({
    version: 1,
    sessionId: session.id,
    entries: [{
      id: 'U-0', kind: 'directive', text: 'Always keep private value.', status: 'active', protected: true,
    }],
  })}\n`, 'utf8')
  // readJournal migrates the v1 file and leaves its byte-for-byte .bak.
  const migrated = readJournal(config, session)
  assert.equal(migrated.entries.length, 1)
  assert.ok(readdirSync(sessionsDir).some(name => name.includes('.bak')))

  const focusDir = path.join(stateDir, 'focus')
  mkdirSync(focusDir, { recursive: true })
  writeFileSync(path.join(focusDir, `${digest}.json`), `${JSON.stringify({
    version: 1, cursor: 2, tailDigest: 'legacy-focus-digest', lastInstruction: null,
  })}\n`, 'utf8')
  const migratedFocus = readFocusSnapshot(config, session)
  assert.equal(migratedFocus.cursor, 2)
  assert.ok(readdirSync(focusDir).some(name => name.includes('.bak')))

  saveStagingNotes(config, session.id, 'a'.repeat(64), ['private staged note'], 1)
  const stagingDir = path.join(stateDir, 'staging')
  for (const name of readdirSync(stagingDir)) {
    writeFileSync(path.join(stagingDir, `${name}.corrupt-test.bak`), 'private backup')
  }
  const omitted = saveOmission(config, session.id, {
    kind: 'source-messages-clipped',
    stageKey: 'a'.repeat(64),
    sourceSeq: 1,
    sourceSeqs: [1],
    originalText: 'PRIVATE_OMISSION_NEEDLE',
    originalTokens: 100,
    retainedTokens: 10,
  })
  beginTransaction(config, {
    txnId: 'delete-all-txn', sessionId: session.id, kind: 'automatic', turn: 1, preconditions: {},
  })
  const txnFile = transactionFile(config, session.id, 'delete-all-txn')
  assert.equal(existsSync(txnFile), true)

  const removed = await deleteSessionMemory(config, session.id)
  assert.equal(removed.journalDeleted, true)
  assert.ok(removed.stagesDeleted >= 1)
  assert.equal(removed.omissionsDeleted >= 1, true)
  assert.equal(existsSync(journalPath), false)
  assert.deepEqual(readdirSync(sessionsDir), [`${digest}.tombstone`])
  assert.deepEqual(readdirSync(focusDir), [])
  assert.deepEqual(readdirSync(stagingDir), [])
  assert.equal(readOmission(config, session.id, omitted.id).status, 'forgotten')
  assert.equal(existsSync(path.dirname(txnFile)), false)
  const leaseDir = path.join(stateDir, 'leases')
  const leaseEntries = existsSync(leaseDir) ? readdirSync(leaseDir) : []
  assert.equal(leaseEntries.some(name => name.startsWith(createHash('sha256').update(session.id).digest('hex').slice(0, 32))), false)

  // Reentrant deletion after a completed pass is a successful cleanup no-op.
  const again = await deleteSessionMemory(config, session.id)
  assert.equal(again.journalDeleted, false)
  assert.equal(readJournal(config, session).tombstoned, true)
})

test('a tombstone written before a crash blocks omission recall, journal refresh and old-summary recovery', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-memory-tombstone-crash-'))
  const config = { stateDir, memory: { enabled: false } }
  const session = new Session('memory-tombstone-crash')
  await setupVerifiedJournal(config, session, 'Always preserve tombstone privacy.')
  const omitted = saveOmission(config, session.id, {
    kind: 'source-messages-clipped',
    stageKey: 'b'.repeat(64),
    sourceSeq: 1,
    sourceSeqs: [1],
    originalText: 'TOMBSTONED_SECRET_ORIGINAL',
    originalTokens: 100,
    retainedTokens: 10,
  })
  writeFocusSnapshot(config, session, { version: 1, cursor: 1, tailDigest: 'x' })

  // Set up a pending summary_ready transaction before simulating a crash
  // immediately after the durable tombstone was published.
  const txnId = 'txn-forgotten-pending'
  session.append('turn/start', { turn: 1 })
  session.append('system/message', createUserMessage({
    content: [{ type: 'text', text: 'system' }], source: { kind: 'system' },
  }), { surfaceOp: 'append' })
  for (const text of ['private one', 'private two', 'three', 'four']) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  const start = session.surface.nodes[1]
  const end = session.surface.nodes[2]
  const preconditions = {
    sessionSeq: session.seq,
    start,
    end,
    shadowedSeqs: [start, end],
    shadowedDigest: digestSpan(session, [start, end]),
    shadowedRouteTokenCount: 200,
    shadowedTokenCount: 200,
  }
  const summaryResult = {
    summary: [{ type: 'text', text: 'old private summary' }],
    rawOutput: [{ type: 'text', text: 'old private summary' }],
    llmStreamCall: true,
    provider: 'p',
    model: 'm',
    maxTokens: 100,
  }
  beginTransaction(config, {
    txnId, sessionId: session.id, kind: 'automatic', turn: 1, preconditions,
  })
  session.append('compaction/start', { compactionId: txnId, turn: 1 })
  updateTransaction(config, session.id, txnId, { state: 'summary_started', preconditions })
  updateTransaction(config, session.id, txnId, { state: 'summary_ready', summaryResult })
  const pendingTxn = readTransaction(config, session.id, txnId)
  writeJournalTombstone(config, session)
  const denied = readOmission(config, session.id, omitted.id)
  assert.notEqual(denied.status, 'ok')
  assert.equal(JSON.stringify(denied).includes('TOMBSTONED_SECRET_ORIGINAL'), false)
  assert.equal(readFocusSnapshot(config, session), null)
  assert.deepEqual(loadStagingNotes(config, session.id, 'b'.repeat(64)), { notes: [], consumed: 0 })
  const afterRefresh = await refreshJournal(ctx, config, { session })
  assert.equal(afterRefresh.tombstoned, true)
  assert.equal(afterRefresh.entries.length, 0)

  const engine = Object.create(CuratorEngine.prototype)
  engine.initialConfig = config
  engine.defaults = resolveConfig({})
  engine.modelInfo = new Map()
  engine.log = () => {}
  engine.unsettledCommits = new WeakSet()
  engine.sessionHealth = new Map()
  engine.ctx = {
    get() { return undefined },
    tokenMeter: ctx.tokenMeter,
    sessions: { async flush() { return true } },
  }
  await assert.rejects(() => engine.prepareSession(session, config),
    error => error.code === 'MEMORY_DELETED')
  await assert.rejects(() => recoverSavedTransaction({
    ctx,
    session,
    txn: pendingTxn,
    flush: async () => true,
    config,
  }), error => error.code === 'MEMORY_DELETED')
  assert.equal(session.events.some(event => event.type === 'compaction/summary'), false)
  assert.equal(session.events.some(event => event.data?.source?.compactionId === txnId), false)
  assert.equal(existsSync(transactionFile(config, session.id, txnId)), true, 'cleanup has not run yet')

  // Finishing deletion removes the old pending transaction and staging/focus data.
  await deleteSessionMemory(config, session.id)
  assert.equal(existsSync(transactionFile(config, session.id, txnId)), false)
  assert.equal(readJournal(config, session).tombstoned, true)
  assert.equal(readOmission(config, session.id, omitted.id).status, 'forgotten')
})

test('a forgotten session blocks new turns, pressure and every lower-level private-state write', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-forgotten-permanent-'))
  const config = { stateDir, memory: { enabled: true } }
  const session = new Session('forgotten-permanent')
  await setupVerifiedJournal(config, session, 'Always keep forgotten privacy intact.')
  await deleteSessionMemory(config, session.id)
  const tombstone = readJournalTombstone(config, session)
  assert.notEqual(tombstone, null)
  const engine = Object.create(CuratorEngine.prototype)
  engine.initialConfig = config
  engine.defaults = resolveConfig({})
  engine.modelInfo = new Map()
  engine.log = () => {}
  engine.unsettledCommits = new WeakSet()
  engine.sessionHealth = new Map()
  engine.ctx = {
    ...ctx,
    sessions: { flush: async () => true },
  }
  // A new turn and new user text after deletion still cannot resurrect the
  // engine or any private cache/sidecar.
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })
  session.addUser('Always recreate private state for this session.')
  await assert.rejects(() => engine.prepareSession(session, config),
    error => error.code === 'MEMORY_DELETED')
  await assert.rejects(() => engine.pressure({ session }, session.requestHeader(), new AbortController().signal),
    error => error.code === 'MEMORY_DELETED')
  assert.throws(() => writeFocusSnapshot(config, session, { version: 1, cursor: 2 }),
    error => error.code === 'MEMORY_DELETED')
  assert.throws(() => saveStagingNotes(config, session.id, 'c'.repeat(64), ['RESURRECTED_STAGE'], 1),
    error => error.code === 'MEMORY_DELETED')
  assert.throws(() => beginTransaction(config, {
    txnId: 'resurrected-txn', sessionId: session.id, kind: 'automatic', turn: 2, preconditions: {},
  }), error => error.code === 'MEMORY_DELETED')
  assert.throws(() => updateTransaction(config, session.id, 'resurrected-txn', { state: 'summary_ready' }),
    error => error.code === 'MEMORY_DELETED')
  assert.throws(() => saveOmission(config, session.id, {
    kind: 'source-messages-clipped',
    stageKey: 'c'.repeat(64),
    sourceSeq: 1,
    sourceSeqs: [1],
    originalText: 'RESURRECTED_OMISSION_SECRET',
    originalTokens: 10,
    retainedTokens: 5,
  }), error => error.code === 'MEMORY_DELETED')
  assert.equal(existsSync(path.join(stateDir, 'focus')), false)
  assert.equal(existsSync(path.join(stateDir, 'staging')), false)
  assert.equal(existsSync(path.join(stateDir, 'transactions')), false)
  assert.equal(existsSync(path.join(stateDir, 'omissions')), false)
  assert.equal(readOmission(config, session.id, 'o-00000000000000000000').status, 'forgotten')
  assert.equal(readJournal(config, session).tombstoned, true)
  assert.equal(readJournal(config, session).entries.length, 0)
})

test('recall never exposes deleted facts, ignores includeHistory, and only returns superseded on an explicit validated status', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-recall-privacy-'))
  const config = { stateDir }
  const session = new Session('recall-privacy')
  let journal = await setupVerifiedJournal(config, session, 'Always keep privacy fact.')
  const deletedId = journal.entries[0].id
  journal = (await mutateJournal(config, session, { op: 'forget', id: deletedId })).journal
  const supersededOld = journal.entries.find(item => item.id === deletedId)
  assert.equal(supersededOld.status, 'deleted')
  session.addUser('Always keep the original label for audit.')
  journal = await refreshJournal(ctx, config, { session })
  const target = journal.entries.find(item => item.text.includes('original label'))
  journal = (await mutateJournal(config, session, {
    op: 'supersede',
    id: target.id,
    replacementText: 'Always keep the replacement label.',
  })).journal
  const supersededId = target.id
  assert.equal(recallEntries(journal, { query: 'privacy', includeHistory: true }).items
    .some(item => item.id === deletedId), false)
  assert.equal(recallEntries(journal, { query: 'privacy', status: 'deleted' }).items.length, 0)
  assert.equal(recallEntries(journal, { query: 'original label', includeHistory: true }).items
    .some(item => item.id === supersededId), false)
  assert.equal(recallEntries(journal, { query: 'original label', status: 'superseded' }).items
    .some(item => item.id === supersededId), true)
  assert.equal(recallEntries(journal, { query: 'original label', status: 'superseded' }).items
    .some(item => item.id === deletedId), false)

  let definition
  const recallCtx = {
    tokenMeter: ctx.tokenMeter,
    tools: { register(value) { definition = value; return () => {} } },
  }
  registerRecallTool(recallCtx, () => resolveConfig({ stateDir, memory: { enabled: true } }))
  const ordinary = await definition.execute({ query: 'privacy' }, { agent: { session } })
  assert.equal(ordinary.text.includes(deletedId), false)
  const unknown = await definition.execute({
    query: 'privacy', includeHistory: true, status: 'deleted', unknownExtra: true,
  }, { agent: { session } })
  assert.equal(unknown.text.includes(deletedId), false)
  const history = await definition.execute({
    query: 'original label', includeHistory: true, status: 'superseded',
  }, { agent: { session } })
  assert.equal(history.text.includes('original label'), false)
})

test('promote and text supersede preserve real origin and operator authority; only real user messages get user authority', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-promote-authority-'))
  const config = { stateDir }
  const session = new Session('promote-authority')
  let journal = await setupVerifiedJournal(config, session, 'Always preserve real user authority.')
  const realUser = journal.entries.find(item => item.authority === 'user')
  assert.ok(realUser)
  journal = (await mutateJournal(config, session, {
    op: 'candidate', text: 'Maybe adopt this suggestion.', sourceSeq: 9,
  }, { actor: 'model' })).journal
  const candidate = journal.entries.find(item => item.kind === 'candidate')
  journal = (await mutateJournal(config, session, {
    op: 'promote', id: candidate.id, reason: 'operator reviewed',
  })).journal
  const promoted = journal.entries.find(item => item.id === candidate.id)
  assert.equal(promoted.kind, 'directive')
  assert.equal(promoted.origin, 'model')
  assert.notEqual(promoted.authority, 'user')
  assert.equal(promoted.authority, 'operator')
  assert.equal(promoted.adopted, true)
  const promoteAudit = journal.audit.findLast(record => record.op === 'promote')
  assert.equal(promoteAudit.actor, 'operator')
  assert.equal(promoteeHasUserAuthority(journal, candidate.id), false)
  journal = (await mutateJournal(config, session, {
    op: 'supersede',
    id: realUser.id,
    replacementText: 'Operator supplied replacement.',
  })).journal
  const replacement = journal.entries.find(item => item.status === 'active'
    && item.text === 'Operator supplied replacement.')
  assert.ok(replacement)
  assert.notEqual(replacement.authority, 'user')
  assert.notEqual(replacement.origin, 'user')
  assert.equal(journal.entries.filter(item => item.status === 'active'
    && item.authority === 'user').length, 0)
})

function promoteeHasUserAuthority(journal, id) {
  return journal.entries.some(item => item.id === id && item.authority === 'user')
}

test('classifyUserText requires explicit long-term scope and keeps one-off requests and quoted errors as requests', async () => {
  for (const text of [
    'Always preserve the public API.',
    'Never delete the audit log.',
    'From now on, run the linter before committing.',
    'Keep the deployment audit log for seven years.',
    'This is a standing rule: use spaces, not tabs.',
    '永远保留这个约束',
    '以后都使用 tabs 缩进',
  ]) {
    assert.equal(classifyUserText(text).constraint, true, text)
  }
  for (const text of [
    'Please keep the response short.',
    'Ensure the test passes.',
    "Don't touch package.json for this change.",
    'You must fix this bug.',
    'Only fix this error for this call: "don\'t use absolute paths".',
    'The error says "always use an absolute path" when this happens.',
    'Remember to buy milk.',
    'Never mind, use the other file.',
    'It always fails on Windows; debug it.',
    '请保持这个回答简短。',
    '记住帮我买牛奶。',
  ]) {
    assert.equal(classifyUserText(text).constraint, false, text)
  }
})

test('bare standing words in ordinary statements, denials, complaints and never-mind remarks are not standing directives', async () => {
  for (const text of [
    'I always get ENOENT when the config file is missing.',
    'I never said the legacy endpoint should be removed.',
    'We always get a timeout on the first request.',
    'I always forget to attach the log.',
    'I never delete the audit log.',
    'Actually, never mind.',
    'Never mind, use the other file.',
    'He always breaks the build after lunch.',
    'She never reviews pull requests on Fridays.',
    'The server always returns 500 on a cold start.',
    'They always forget the lock file.',
    'It always fails on Windows; debug it.',
    '我总是遇到 ENOENT。',
    '我永远记得那一天。',
    '他永远迟到。',
    '她始终不回复消息。',
    '这个服务始终返回 500。',
    '你永远不懂我。',
  ]) {
    assert.equal(classifyUserText(text).constraint, false, text)
  }
  for (const text of [
    'Always preserve the public API and never delete the audit log.',
    'Always keep backups before deleting anything.',
    'Keep the public API stable and never break it.',
    'Run the tests and never skip them.',
    'Please keep the audit log and always record operator actions.',
    'Never commit secrets to the repository.',
    'Please always run the linter before committing.',
    'You must always keep the audit log.',
    'I want you to always keep the public API stable.',
    'Remember to always run the tests before pushing.',
    'From now on, always use spaces for indentation.',
    '永远保留这个约束',
    '请永远保留这个约束',
    '永远不要删除审计日志',
    '始终使用 UTF-8 编码。',
    '以后都使用 tabs 缩进',
  ]) {
    assert.equal(classifyUserText(text).constraint, true, text)
  }
})

test('archived retention counts only evictable archived entries, not exempt directives and pinned facts', async () => {
  const base = {
    version: 2,
    sessionId: 'retention-session',
    updatedAt: new Date(0).toISOString(),
    cursor: 0,
    pendingCalls: {},
    entries: [
      ...Array.from({ length: 2 }, (_, index) => ({
        id: `D-${index}`, kind: 'directive', text: `archived directive ${index}`,
        status: 'archived', origin: 'user', authority: 'user', pinned: false,
        protected: true, revision: 1, updatedAt: `2020-01-0${index + 1}T00:00:00.000Z`,
      })),
      ...Array.from({ length: 2 }, (_, index) => ({
        id: `P-${index}`, kind: 'file', text: `pinned file ${index}`,
        status: 'archived', origin: 'tool', authority: 'observed', pinned: true,
        protected: false, revision: 1, updatedAt: `2020-02-0${index + 1}T00:00:00.000Z`,
      })),
      ...Array.from({ length: 3 }, (_, index) => ({
        id: `E-${index}`, kind: 'error', text: `archived error ${index}`,
        status: 'archived', origin: 'tool', authority: 'observed', pinned: false,
        protected: true, revision: 1, updatedAt: `2020-03-0${index + 1}T00:00:00.000Z`,
      })),
    ],
  }
  const session = { id: 'retention-session', seq: 0, eventAt() { return undefined } }
  const next = ingestJournal(base, ctx, { session }, { maxArchived: 2 })
  assert.equal(next.retention.lastExpired, 1)
  assert.equal(next.entries.filter(item => item.id.startsWith('E-')).length, 2)
  assert.equal(next.entries.filter(item => item.id.startsWith('E-')).some(item => item.id === 'E-0'), false)
  assert.equal(next.entries.filter(item => item.id.startsWith('D-')).length, 2)
  assert.equal(next.entries.filter(item => item.id.startsWith('P-')).length, 2)
})

test('context_recall resolves an exact fact id and pages a long fact with factOffset back to the original text', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-recall-pages-'))
  const config = resolveConfig({ stateDir, memory: { enabled: true } })
  const measureCtx = {
    get() { return undefined },
    tokenMeter: {
      estimateMessage(message) {
        return Math.ceil(JSON.stringify(message).length / 4)
      },
    },
  }
  const session = new Session('recall-long-fact')
  const long = `Always preserve every safety invariant. ${'do not omit critical deployment detail '.repeat(500)}`
  assert.ok([...long].length > 19_000)
  session.addUser(long)
  const journal = await refreshJournal(measureCtx, config, { session })
  const fact = journal.entries.find(item => item.kind === 'directive')
  let definition
  registerRecallTool({
    tokenMeter: measureCtx.tokenMeter,
    tools: { register(value) { definition = value; return () => {} } },
  }, () => config)

  const first = await definition.execute({ id: fact.id }, { agent: { session } })
  assert.match(first.text, new RegExp(`^Memory fact ${fact.id}; directive/active/rev1/user`))
  assert.match(first.text, /chars 1-\d+ of \d+\./)
  assert.match(first.text, new RegExp(`call context_recall id=${fact.id} factOffset=\\d+ for more`))

  const byQuery = await definition.execute({ query: 'safety invariant' }, { agent: { session } })
  assert.match(byQuery.text, /chars 1-\d+ of \d+\./)
  assert.match(byQuery.text, /factOffset=\d+ for more/)

  let offset = 0
  let restored = ''
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await definition.execute({ id: fact.id, factOffset: offset }, { agent: { session } })
    const range = page.text.match(/chars (\d+)-(\d+) of (\d+)\./)
    assert.ok(range, `page at ${offset} did not report a character range`)
    assert.equal(Number(range[1]), offset + 1)
    const bodyStart = page.text.indexOf('\n\n', page.text.indexOf('chars ')) + 2
    const footerStart = page.text.lastIndexOf('\n\n[fact ')
    assert.ok(bodyStart > 2 && footerStart >= bodyStart)
    restored += page.text.slice(bodyStart, footerStart)
    offset = Number(range[2])
    if (offset >= Number(range[3])) break
  }
  assert.equal(restored, long)
  assert.equal(offset, [...long].length)

  const pastEnd = await definition.execute({ id: fact.id, factOffset: offset }, { agent: { session } })
  assert.match(pastEnd.text, new RegExp(`Fact ${fact.id} has ${offset} characters; offset ${offset} is at or past the end`))
  const missing = await definition.execute({ query: fact.id }, { agent: { session } })
  assert.equal(missing.text, 'No matching memory facts.')

  // Deleted facts remain invisible even through the exact-ID path.
  const forgottenId = fact.id
  await mutateJournal(config, session, { op: 'forget', id: forgottenId })
  const forgotten = await definition.execute({ id: forgottenId }, { agent: { session } })
  assert.equal(forgotten.text, 'No matching memory facts.')
  assert.equal(forgotten.text.includes('safety invariant'), false)
})

test('context_recall refuses a tombstoned session and does not rebuild forgotten facts from the live log', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-recall-forgotten-'))
  const config = resolveConfig({ stateDir, memory: { enabled: true } })
  const session = new Session('recall-forgotten-session')
  const secret = 'Always keep the forgotten-session token PELICAN-8842 secret.'
  session.addUser(secret)
  const journal = await setupVerifiedJournal({ stateDir }, session, secret)
  const factId = journal.entries.find(item => item.text === secret).id
  let definition
  registerRecallTool({
    tokenMeter: ctx.tokenMeter,
    tools: { register(value) { definition = value; return () => {} } },
  }, () => config)
  await deleteSessionMemory(config, session.id)
  assert.equal(readJournal(config, session).tombstoned, true)

  for (const args of [{ query: 'PELICAN' }, { id: factId }, {}]) {
    const result = await definition.execute(args, { agent: { session } })
    assert.match(result.text, /session was forgotten/)
    assert.equal(result.text.includes('PELICAN-8842'), false)
    assert.equal(result.text.includes(factId), false)
  }
  const noId = await definition.execute({ factOffset: 10 }, { agent: { session } })
  assert.match(noId.text, /factOffset requires an exact fact id/)
})
