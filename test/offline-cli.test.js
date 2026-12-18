import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const script = path.join(root, 'scripts', 'memory.mjs')

function runCli(stateDir, args) {
  const env = { ...process.env }
  // The child must resolve everything with plain Node, without the test
  // resolver hook, NODE_PATH shortcuts or a booted DSH process.
  delete env.NODE_OPTIONS
  delete env.NODE_PATH
  delete env.DSH_ROOT
  delete env.DSH_HOME
  const result = spawnSync(process.execPath, [script, ...args, '--state-dir', stateDir], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  })
  assert.equal(result.error, undefined, String(result.error))
  return result
}

function ok(result) {
  assert.equal(result.status, 0, `plain Node memory CLI failed: ${result.stderr || result.stdout}`)
  assert.equal(result.stderr.includes('ERR_MODULE_NOT_FOUND'), false, result.stderr)
  assert.equal(result.stderr.includes('@deepseek-ai'), false, result.stderr)
  return result.stdout
}

test('all offline memory CLI commands run in plain Node without the DSH test resolver', (t) => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-offline-cli-'))
  t.after(() => {
    try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch { /* temp */ }
  })
  const sessionId = 'offline-cli-session'
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 20)
  const sessions = path.join(stateDir, 'sessions')
  mkdirSync(sessions, { recursive: true })
  const journalFile = path.join(sessions, `${digest}.json`)
  writeFileSync(journalFile, `${JSON.stringify({
    version: 1,
    sessionId,
    cursor: 0,
    generation: 0,
    entries: [
      { id: 'D-pin', kind: 'directive', text: 'Always pin this offline directive.', status: 'active', protected: true },
      { id: 'D-old', kind: 'directive', text: 'Always keep the old offline rule.', status: 'active', protected: true },
      { id: 'D-forget', kind: 'directive', text: 'Always forget this offline directive.', status: 'active', protected: true },
    ],
  }, null, 2)}\n`, 'utf8')

  const listed = ok(runCli(stateDir, ['list'])).trim().split(/\r?\n/).filter(Boolean)
  assert.equal(listed.length, 1)
  const listRow = JSON.parse(listed[0])
  assert.equal(listRow.sessionId, sessionId)
  assert.equal(listRow.active, 3)
  assert.equal(existsSync(journalFile), true, 'reading/migration keeps the canonical journal')
  assert.ok(readdirSync(sessions).some(name => name.includes('.bak')), 'v1 CLI migration leaves a byte backup')

  const shown = JSON.parse(ok(runCli(stateDir, ['show', sessionId])))
  assert.equal(shown.payload.version, 2)
  assert.equal(shown.payload.entries.length, 3)

  const exportedPath = path.join(stateDir, 'offline-export.json')
  const exportedResult = JSON.parse(ok(runCli(stateDir, ['export', sessionId, exportedPath])))
  assert.equal(exportedResult.entries, 3)
  const exported = JSON.parse(readFileSync(exportedPath, 'utf8'))
  assert.equal(exported.format, 'dsh-context-curator/state')
  assert.equal(exported.kind, 'memory-journal-export')
  assert.equal(exported.payload.entries.length, 3)

  ok(runCli(stateDir, ['pin', sessionId, 'D-pin']))
  ok(runCli(stateDir, ['unpin', sessionId, 'D-pin']))
  ok(runCli(stateDir, ['candidate', sessionId, 'Maybe remember this offline candidate.']))
  let current = JSON.parse(ok(runCli(stateDir, ['show', sessionId]))).payload
  const candidate = current.entries.find(entry => entry.kind === 'candidate')
  assert.ok(candidate)
  assert.equal(candidate.authority, 'candidate')
  ok(runCli(stateDir, ['promote', sessionId, candidate.id]))
  current = JSON.parse(ok(runCli(stateDir, ['show', sessionId]))).payload
  const promoted = current.entries.find(entry => entry.id === candidate.id)
  assert.equal(promoted.kind, 'directive')
  assert.equal(promoted.origin, 'model')
  assert.equal(promoted.authority, 'operator')
  assert.equal(promoted.status, 'active')

  ok(runCli(stateDir, ['supersede', sessionId, 'D-old', 'Always keep the newer offline rule.']))
  current = JSON.parse(ok(runCli(stateDir, ['show', sessionId]))).payload
  assert.equal(current.entries.find(entry => entry.id === 'D-old').status, 'superseded')
  assert.ok(current.entries.some(entry => entry.text === 'Always keep the newer offline rule.'
    && entry.status === 'active'))
  ok(runCli(stateDir, ['forget', sessionId, 'D-forget']))
  current = JSON.parse(ok(runCli(stateDir, ['show', sessionId]))).payload
  assert.equal(current.entries.find(entry => entry.id === 'D-forget').status, 'deleted')

  const audit = JSON.parse(ok(runCli(stateDir, ['audit', sessionId])))
  const ops = audit.audit.map(record => record.op)
  for (const op of ['pin', 'unpin', 'candidate', 'promote', 'supersede', 'forget']) {
    assert.ok(ops.includes(op), `missing audit op ${op}`)
  }

  const deleted = JSON.parse(ok(runCli(stateDir, ['delete', sessionId, '--yes'])))
  assert.equal(deleted.sessionId, sessionId)
  assert.equal(deleted.journalDeleted, true)
  assert.equal(existsSync(journalFile), false)
  assert.equal(readdirSync(sessions).some(name => name.endsWith('.tombstone')), true)
  const afterDelete = ok(runCli(stateDir, ['list'])).trim()
  assert.equal(afterDelete.includes(sessionId), false)
  assert.equal(runCli(stateDir, ['show', sessionId]).status, 1)
})
