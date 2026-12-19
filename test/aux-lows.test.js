/**
 * Regressions for the auxiliary low-severity findings of the 1.0.0 full source
 * audit:
 *   - a read-only recall must not clone and replay an up-to-date journal;
 *   - an unknown focus payload version is unsupported, never a cache miss;
 *   - `shortPath` must never return a path longer than its input;
 *   - tool-call arguments must be objects, never positional arrays;
 *   - PTC fact ledgers stay hard-bounded and keep paths deduplicated;
 *   - a swallowed status lookup failure still leaves one content-free trace;
 *   - an automatic bind releases its in-flight promise.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { resolveConfig } from '../src/runtime/config.js'
import { writeStateDocument } from '../src/runtime/state-store.js'
import { readJournal } from '../src/memory/journal.js'
import { emptyJournal, writeJournal } from '../src/memory/store.js'
import {
  recallErrorCode,
  recallFailureText,
  recallJournal,
  registerRecallTool,
} from '../src/memory/recall-tool.js'
import { readFocusSnapshot, writeFocusSnapshot } from '../src/focus/focus-store.js'
import { shortPath } from '../src/compaction/plan-clear.js'
import { parseArgs } from '../src/compaction/evidence.js'
import { collectPtcFacts, renderPtcEvidence } from '../src/compaction/ptc.js'
import { registerStatusTool } from '../src/runtime/status-tool.js'
import { CuratorRuntime } from '../src/runtime/runtime.js'

// ---------------------------------------------------------------------------
// Recall journal selection
// ---------------------------------------------------------------------------

class RecallSession {
  constructor(id) {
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

  addUser(text) {
    const event = {
      seq: this.events.length,
      time: Date.now(),
      type: 'user/message',
      data: structuredClone(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })),
    }
    this.events.push(event)
    this.surface.nodes.push(event.seq)
    return event
  }
}

function registerRecall(config) {
  let definition
  registerRecallTool({
    tokenMeter: { estimateMessage: message => Math.ceil((message?.content?.[0]?.text ?? '').length / 4) },
    tools: { register(value) { definition = value; return () => {} } },
  }, () => config)
  assert.ok(definition, 'context_recall must register a tool definition')
  return definition
}

test('recall only replays a journal that is behind the session', () => {
  const saved = { cursor: 4 }
  const replayed = { cursor: 9 }
  let ingests = 0
  const ingest = () => { ingests += 1; return replayed }
  assert.equal(recallJournal(saved, 4, ingest), saved, 'a journal at the session head is reused as-is')
  assert.equal(recallJournal(saved, 3, ingest), replayed, 'a journal ahead of the live log is repaired')
  // A cursor ahead of the live log means the log was truncated or replaced:
  // ingestJournal replays it from zero (cursorRolledBack), so recall must
  // repair instead of serving rolled-back facts.
  assert.equal(ingests, 1)
  assert.equal(recallJournal(saved, 5, ingest), replayed, 'a journal behind the session is replayed')
  assert.equal(ingests, 2)
  // Missing or malformed cursor metadata is stale, never silently current.
  assert.equal(recallJournal({}, 0, ingest), replayed)
  assert.equal(recallJournal({ cursor: 'bad' }, 0, ingest), replayed)
  assert.equal(ingests, 4)
})

test('the model-facing failure code prefers the native OS cause over a typed wrapper', () => {
  const wrapped = Object.assign(new Error('context-curator: cannot read the state document at journal.json'), {
    code: 'STATE_READ_FAILED',
    reason: 'read-failed',
    cause: Object.assign(new Error('EISDIR: illegal operation on a directory, read'), { code: 'EISDIR' }),
  })
  // A typed wrapper keeps the classification, but only the native code tells
  // the operator what actually happened.
  assert.equal(recallErrorCode(wrapped), 'EISDIR')
  assert.equal(
    recallFailureText('journal', wrapped),
    'Context recall could not read its durable journal (error code: EISDIR).',
  )
  assert.equal(recallFailureText('omission', wrapped), 'Context recall could not read its omission record (error code: EISDIR).')
  // Without a cause the typed classification is the best available answer, and
  // unsafe codes (paths, OS messages) still never reach the model.
  assert.equal(recallErrorCode(Object.assign(new Error('corrupt'), { code: 'STATE_CORRUPT' })), 'STATE_CORRUPT')
  assert.equal(recallErrorCode({ code: 'EISDIR: /secret/state/journal.json' }), 'UNKNOWN')
})

test('context_recall uses an up-to-date persisted journal and never writes it back', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-aux-recall-'))
  try {
    const config = resolveConfig({ stateDir, memory: { enabled: true } })
    const session = new RecallSession('aux-recall-fast-path')
    session.addUser('Always keep the log-derived directive.')
    const journal = emptyJournal(session.id)
    // The persisted journal already covers the only committed event.
    journal.cursor = session.seq
    journal.entries = [{
      id: 'D-auxfast',
      kind: 'directive',
      text: 'Always keep the persisted fact.',
      status: 'active',
      authority: 'user',
      origin: 'user',
      revision: 1,
      pinned: false,
      protected: true,
      sourceSeq: 0,
    }]
    writeJournal(config, session, journal)
    const definition = registerRecall(config)

    const persisted = await definition.execute({ id: 'D-auxfast' }, { agent: { session } })
    assert.match(persisted.text, /Always keep the persisted fact\./)
    const notIngested = await definition.execute({ query: 'log-derived' }, { agent: { session } })
    assert.equal(notIngested.text, 'No matching memory facts.',
      'an up-to-date journal must not be re-ingested for a read-only recall')

    // A journal behind the session is replayed in memory, so the newer fact is
    // visible through recall even though nothing is persisted.
    writeJournal(config, session, { ...journal, cursor: 0 })
    const replayed = await definition.execute({ query: 'log-derived' }, { agent: { session } })
    assert.match(replayed.text, /Always keep the log-derived directive\./)
    // Recall is read-only: the durable cursor is never advanced.
    assert.equal(readJournal(config, session).cursor, 0, 'recall must never write the journal')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Focus payload versions
// ---------------------------------------------------------------------------

test('an unknown focus payload version is unsupported, never a cache miss to overwrite', () => {
  const config = { stateDir: mkdtempSync(path.join(os.tmpdir(), 'curator-aux-focus-')) }
  const session = { id: 'aux-focus-payload-version' }
  assert.equal(readFocusSnapshot(config, session), null, 'a missing snapshot is a cache miss')
  writeFocusSnapshot(config, session, { version: 1, cursor: 1, tailDigest: 'abc' })
  const [name] = readdirSync(path.join(config.stateDir, 'focus')).filter(entry => entry.endsWith('.json'))
  const file = path.join(config.stateDir, 'focus', name)

  // A valid envelope around a newer payload version is a document this build
  // does not understand: reading must fail instead of reporting a miss, and a
  // write must not downgrade it.
  writeStateDocument(file, { version: 2, cursor: 2, tailDigest: 'future' }, { kind: 'focus-snapshot' })
  const newerBytes = readFileSync(file, 'utf8')
  assert.throws(() => readFocusSnapshot(config, session), error => error.code === 'STATE_NEWER')
  assert.throws(
    () => writeFocusSnapshot(config, session, { version: 1, cursor: 3, tailDigest: 'ours' }),
    error => error.code === 'STATE_NEWER',
  )
  assert.equal(readFileSync(file, 'utf8'), newerBytes, 'a newer payload must keep its bytes')

  // A version-1 payload that fails structural validation is corrupt, not empty.
  writeStateDocument(file, { version: 1, cursor: 'bad', tailDigest: 'abc' }, { kind: 'focus-snapshot' })
  assert.throws(() => readFocusSnapshot(config, session), error => error.code === 'STATE_CORRUPT')
})

// ---------------------------------------------------------------------------
// Path clipping
// ---------------------------------------------------------------------------

test('shortPath never returns a longer path than its input', () => {
  assert.equal(shortPath('C:\\very\\long\\path', 12).startsWith('…'), true)
  // A budget below 2 cannot hold the ellipsis plus a character; `slice(-(max-1))`
  // would become `slice(-0)` and return the whole path instead.
  for (const max of [1, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const clipped = shortPath('C:\\very\\long\\path', max)
    assert.equal(clipped, '…h', `max=${String(max)} must clamp to a 2-character budget`)
    assert.ok(clipped.length < 'C:\\very\\long\\path'.length)
  }
  assert.equal(shortPath('abcdef', 2), '…f')
  assert.equal(shortPath('ab', 2), 'ab', 'a path that already fits is unchanged')
  assert.equal(shortPath(undefined, 2), 'unknown path')
})

// ---------------------------------------------------------------------------
// Tool-call argument parsing
// ---------------------------------------------------------------------------

test('tool-call argument parsing rejects every non-object JSON value', () => {
  assert.deepEqual(parseArgs('{"file_path":"a.js"}'), { file_path: 'a.js' })
  // Arrays, primitives and malformed JSON are not argument objects: callers
  // index named fields and must never be handed a positional list.
  for (const raw of ['[]', '[{"file_path":"a.js"}]', '["a.js"]', 'null', '42', '"a.js"', 'true', '{ not-json', '']) {
    assert.equal(parseArgs(raw), null, `parseArgs(${JSON.stringify(raw)}) must be null`)
  }
  assert.equal(parseArgs(undefined), null)
  assert.equal(parseArgs({ file_path: 'a.js' }), null, 'only the raw string form is parsed')
})

// ---------------------------------------------------------------------------
// PTC fact ledgers
// ---------------------------------------------------------------------------

test('PTC fact ledgers stay hard-bounded and file paths are deduplicated', () => {
  const events = []
  let seq = 0
  const dispatch = (data, settle) => {
    const subCallId = `c:ptc:${seq}`
    events.push({ seq: seq++, type: 'tool/ptc-dispatch-start', data: { ...data, subCallId } })
    events.push({
      seq: seq++,
      type: 'tool/ptc-dispatch',
      data: { ...settle, subCallId, isError: false, content: [{ type: 'text', text: 'ok' }] },
    })
  }
  const call = data => ({ parentCallId: 'c', rootCallId: 'c', ...data })
  for (let index = 0; index < 300; index += 1) {
    dispatch(call({ name: 'read', arguments: { file_path: `src/file-${index}.js` } }), call({ name: 'read' }))
  }
  // Re-reading a path that was already seen (and already evicted from the
  // ledger) must neither duplicate the file list entry nor grow the ledger.
  dispatch(call({ name: 'read', arguments: { file_path: 'src/file-0.js' } }), call({ name: 'read' }))
  for (let index = 0; index < 300; index += 1) {
    dispatch(call({ name: 'bash', arguments: { command: `echo ${index}` } }), call({ name: 'bash' }))
  }

  const session = { seq: events.length, eventAt: at => events[Number(at)] }
  const facts = collectPtcFacts(session, { maxFiles: 500 })
  assert.equal(new Set(facts.files.map(file => file.path)).size, facts.files.length,
    'the first-seen file list must not contain duplicates')
  assert.equal(facts.files.length, 300)
  assert.equal(facts.fileLedger.length, 200, 'the file ledger keeps its hard bound')
  assert.equal(facts.fileLedger.at(-1).path, 'src/file-0.js', 'the most recently touched path survives')
  assert.equal(facts.fileLedger[0].path, 'src/file-101.js', 'the oldest paths are dropped first')
  assert.equal(facts.commands.length, 20, 'command output stays bounded after deduplication')
  assert.equal(facts.commands.at(-1), 'echo 299')
})

test('PTC file caps clamp to zero and the list and ledger share one default', () => {
  const events = []
  let seq = 0
  const dispatch = data => {
    const subCallId = `c:ptc:${seq}`
    events.push({ seq: seq++, type: 'tool/ptc-dispatch-start', data: { ...data, subCallId } })
    events.push({
      seq: seq++,
      type: 'tool/ptc-dispatch',
      data: { ...data, subCallId, isError: false, content: [{ type: 'text', text: 'ok' }] },
    })
  }
  const call = data => ({ parentCallId: 'c', rootCallId: 'c', ...data })
  for (let index = 0; index < 25; index += 1) {
    dispatch(call({ name: 'read', arguments: { file_path: `src/file-${index}.js` } }))
  }
  const session = { seq: events.length, eventAt: at => events[Number(at)] }
  // `slice(-0)` is `slice(0)` and would return every path; a zero budget must
  // return nothing from both the first-seen list and the working ledger.
  for (const maxFiles of [0, -5]) {
    const facts = collectPtcFacts(session, { maxFiles })
    assert.deepEqual(facts.files, [], `maxFiles=${maxFiles} must not return every file`)
    assert.deepEqual(facts.fileLedger, [], `maxFiles=${maxFiles} must not return the whole ledger`)
  }
  // The two halves of the same option no longer default to 20 vs 40.
  const defaults = collectPtcFacts(session)
  assert.equal(defaults.files.length, 20)
  assert.equal(defaults.fileLedger.length, 20)
  const capped = collectPtcFacts(session, { maxFiles: 3 })
  assert.equal(capped.files.length, 3)
  assert.equal(capped.fileLedger.length, 3)
  assert.deepEqual(capped.files.map(file => file.path), ['src/file-0.js', 'src/file-1.js', 'src/file-2.js'])
  assert.deepEqual(capped.fileLedger.map(entry => entry.path),
    ['src/file-22.js', 'src/file-23.js', 'src/file-24.js'])
})

test('PTC call facts stay bounded and successful output text is not retained', () => {
  const events = []
  let seq = 0
  const dispatch = (name, text, isError, filePath) => {
    const subCallId = `c:ptc:${seq}`
    const data = { parentCallId: 'c', rootCallId: 'c', subCallId, name, arguments: { file_path: filePath } }
    events.push({ seq: seq++, type: 'tool/ptc-dispatch-start', data })
    events.push({
      seq: seq++,
      type: 'tool/ptc-dispatch',
      data: { ...data, isError, content: [{ type: 'text', text }] },
    })
  }
  for (let index = 0; index < 500; index += 1) dispatch('read', `FULL-RESULT-BODY-${index}`, false, `src/${index}.js`)
  dispatch('read', 'BOOM: the diagnostic that must stay', true, 'src/broken.js')

  const session = { seq: events.length, eventAt: at => events[Number(at)] }
  const facts = collectPtcFacts(session)
  assert.equal(facts.callsTotal, 501, 'every paired fact is still counted')
  assert.equal(facts.calls.length, 200, 'the returned ledger keeps its hard bound')
  assert.equal(facts.calls.at(-1).isError, true, 'the newest facts survive the cap')
  for (const fact of facts.calls) {
    if (fact.isError === true) continue
    assert.equal(fact.text, '', 'a successful result must not pin its output text')
    assert.ok(fact.textLength > 0, 'only the result length is kept')
  }
  // Error evidence is unaffected: the diagnostic is still rendered.
  assert.match(facts.calls.at(-1).text, /BOOM/)
  assert.match(renderPtcEvidence(facts), /BOOM: the diagnostic that must stay/)
  // A caller can ask for every paired fact when it needs exact eligibility.
  const exact = collectPtcFacts(session, { maxCalls: 1000 })
  assert.equal(exact.calls.length, 501)
})

// ---------------------------------------------------------------------------
// Status diagnostics
// ---------------------------------------------------------------------------

test('a swallowed status lookup failure leaves one content-free debug trace', async () => {
  let captured
  const lines = []
  registerStatusTool({
    logger: { debug(line) { lines.push(String(line)) } },
    tools: { register(value) { captured = value; return () => {} } },
  }, () => {
    throw Object.assign(new Error('secret body text'), { code: 'STATE_CORRUPT' })
  })
  const result = await captured.execute({}, { agent: { session: { id: 's' } } })
  assert.equal(result.text, 'Context curator status is temporarily unavailable.')
  assert.equal(lines.length, 1, 'a swallowed failure must still leave one diagnostic trace')
  const line = lines[0]
  assert.ok(line.startsWith('[context-curator] '))
  const logged = JSON.parse(line.slice('[context-curator] '.length))
  assert.equal(logged.event, 'status-read-failed')
  assert.equal(logged.code, 'STATE_CORRUPT')
  assert.equal(logged.name, 'Error')
  assert.equal(line.includes('secret body text'), false, 'the trace must stay content-free')
  assert.equal(Object.hasOwn(logged, 'message'), false)
})

// ---------------------------------------------------------------------------
// Runtime in-flight bind promise
// ---------------------------------------------------------------------------

function minimalRuntime() {
  const ctx = new Context()
  ctx.provide('logger', { info() {}, warn() {}, error() {}, debug() {} })
  const runtime = new CuratorRuntime(ctx, {})
  runtime.modeLoader = { entries: () => [], store: {}, await: async () => {}, update: async () => {} }
  runtime.capabilities = runtime.probeCapabilities()
  return runtime
}

test('an automatic bind releases its in-flight promise instead of leaking it', async () => {
  const runtime = minimalRuntime()
  const run = runtime.enqueueBind()
  await run.catch(() => undefined)
  assert.equal(runtime.bindPromise, undefined, 'a settled bind must clear the in-flight promise field')
  // A later pass must run again rather than returning the stale settled promise.
  const second = runtime.bindModes()
  await second.catch(() => undefined)
  assert.equal(runtime.bindPromise, undefined)
  await runtime.teardown()
  assert.equal(runtime.bindPromise, undefined)
})
