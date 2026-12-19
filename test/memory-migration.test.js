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
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { journalFile, readJournal } from '../src/memory/store.js'
import { listStoredSessions, exportSessionMemory } from '../src/memory/memory-admin.js'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const script = path.join(root, 'scripts', 'memory.mjs')

const sessionId = 'migration-parity-session'
const updatedAt = '2026-01-02T03:04:05.000Z'
const legacyFixture = {
  version: 1,
  sessionId,
  cursor: 7,
  generation: 2,
  pendingCalls: {},
  updatedAt,
  entries: [
    {
      id: 'D-directive', kind: 'directive', text: 'Always preserve the public API.', status: 'active',
      protected: true, sourceSeq: 0,
    },
    {
      id: 'G-goal', kind: 'goal', text: 'Finish the migration parity work.', status: 'active',
      protected: true, sourceSeq: 1, revision: 3,
    },
    {
      id: 'T-todo', kind: 'todo', text: '[open] run the parity test', status: 'active',
      protected: true, sourceSeq: 2,
    },
    {
      id: 'E-error', kind: 'error', text: '[read] ENOENT parity fixture', status: 'active',
      protected: true, sourceSeq: 3, key: 'read\u0000{"file_path":"missing.js"}',
    },
    {
      id: 'F-file', kind: 'file', text: 'src/parity.js (edit)', status: 'active',
      protected: true, sourceSeq: 4,
    },
    {
      id: 'D-archived', kind: 'directive', text: 'An archived old directive.', status: 'archived',
      protected: true, sourceSeq: 5,
    },
    {
      id: 'D-unprotected', kind: 'directive', text: 'A previously unprotected directive.', status: 'active',
      protected: false, sourceSeq: 6,
    },
  ],
}

function writeLegacy(stateDir) {
  const file = journalFile({ stateDir }, { id: sessionId })
  mkdirSync(path.dirname(file), { recursive: true })
  const text = `${JSON.stringify(legacyFixture, null, 2)}\n`
  writeFileSync(file, text, 'utf8')
  return { file, text }
}

function runCli(stateDir, args) {
  const env = { ...process.env }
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
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result.stdout
}

function persistedPayload(file) {
  const envelope = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(envelope.format, 'dsh-context-curator/state')
  assert.equal(envelope.kind, 'memory-journal')
  return envelope.payload
}

test('CLI-first and runtime-first v1 migration persist byte-identical journal payload fields for every legacy kind', async () => {
  const cliRoot = mkdtempSync(path.join(os.tmpdir(), 'curator-migration-cli-first-'))
  const runtimeRoot = mkdtempSync(path.join(os.tmpdir(), 'curator-migration-runtime-first-'))
  const cli = writeLegacy(cliRoot)
  const runtime = writeLegacy(runtimeRoot)

  // CLI pure read path triggers the shared migration once.
  const listed = runCli(cliRoot, ['list']).trim().split(/\r?\n/).filter(Boolean)
  assert.equal(listed.length, 1)
  const row = JSON.parse(listed[0])
  assert.equal(row.sessionId, sessionId)
  assert.equal(row.active, 6)
  assert.equal(row.archived, 1)
  const cliEnvelope = JSON.parse(readFileSync(cli.file, 'utf8'))
  assert.equal(cliEnvelope.migratedFrom, 1)
  assert.equal(cliEnvelope.migrationBackup.endsWith('.bak'), true)
  const backupName = cliEnvelope.migrationBackup
  const backupsBefore = readdirSync(path.dirname(cli.file)).filter(name => name.endsWith('.bak'))
  assert.equal(backupsBefore.length, 1)
  assert.equal(readFileSync(path.join(path.dirname(cli.file), backupName), 'utf8'), cli.text)
  const cliPayload = persistedPayload(cli.file)

  // Second pure reads are idempotent: no second backup, no payload drift.
  runCli(cliRoot, ['list'])
  const shown = JSON.parse(runCli(cliRoot, ['show', sessionId]))
  assert.deepEqual(shown.payload, cliPayload)
  const destination = path.join(cliRoot, 'export.json')
  runCli(cliRoot, ['export', sessionId, destination])
  assert.deepEqual(JSON.parse(readFileSync(destination, 'utf8')).payload, cliPayload)
  runCli(cliRoot, ['audit', sessionId])
  assert.deepEqual(persistedPayload(cli.file), cliPayload)
  assert.equal(readdirSync(path.dirname(cli.file)).filter(name => name.endsWith('.bak')).length, 1,
    'repeated reads do not repeat the migration backup')

  // Runtime read first on an identical raw v1 document.
  const runtimePayload = readJournal({ stateDir: runtimeRoot }, { id: sessionId })
  assert.deepEqual(runtimePayload, cliPayload)
  assert.deepEqual(persistedPayload(runtime.file), cliPayload)
  assert.equal(readdirSync(path.dirname(runtime.file)).filter(name => name.endsWith('.bak')).length, 1)
  // Cross-check: CLI show and export also agree when runtime migrated first.
  assert.deepEqual(JSON.parse(runCli(runtimeRoot, ['show', sessionId])).payload, runtimePayload)
  const runtimeExport = path.join(runtimeRoot, 'runtime-export.json')
  await exportSessionMemory({ stateDir: runtimeRoot }, sessionId, runtimeExport)
  assert.deepEqual(JSON.parse(readFileSync(runtimeExport, 'utf8')).payload, runtimePayload)

  // Explicit field specification for every legacy record shape.
  for (const entry of cliPayload.entries) {
    const userDirected = entry.kind === 'directive' || entry.kind === 'goal'
    assert.equal(entry.authority, userDirected ? 'user' : 'observed', `${entry.id} authority`)
    assert.equal(entry.origin, userDirected ? 'user' : 'tool', `${entry.id} origin`)
    assert.equal(entry.pinned, false, `${entry.id} must not pin merely because legacy protected=true`)
    assert.equal(entry.revision, Number.isSafeInteger(entry.revision) ? entry.revision : 1)
    assert.equal(typeof entry.protected, 'boolean')
  }
  const byId = Object.fromEntries(cliPayload.entries.map(entry => [entry.id, entry]))
  assert.equal(byId['D-directive'].protected, true)
  assert.equal(byId['G-goal'].revision, 3)
  assert.equal(byId['F-file'].protected, true, 'explicit legacy protected is preserved even for file facts')
  assert.equal(byId['D-archived'].status, 'archived')
  assert.equal(byId['D-archived'].authority, 'user')
  assert.equal(byId['D-unprotected'].protected, false)
  assert.equal(byId['T-todo'].authority, 'observed')
  assert.equal(byId['E-error'].authority, 'observed')
  assert.equal(byId['E-error'].key, 'read\u0000{"file_path":"missing.js"}')
  assert.equal(cliPayload.legacyMigrated, true)
  assert.equal(cliPayload.sessionId, sessionId)
  assert.equal(cliPayload.cursor, 7)
  assert.equal(cliPayload.generation, 2)
  assert.equal(cliPayload.updatedAt, updatedAt)
  assert.equal(listStoredSessions({ stateDir: cliRoot }).length, 1)
})

test('v1 tombstones migrate through the same shared path for offline reads and runtime', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-migration-tombstone-'))
  const sessions = path.join(stateDir, 'sessions')
  mkdirSync(sessions, { recursive: true })
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 20)
  const tombstone = path.join(sessions, `${digest}.tombstone`)
  writeFileSync(path.join(sessions, `${digest}.json`), `${JSON.stringify(legacyFixture)}\n`, 'utf8')
  writeFileSync(tombstone, `${JSON.stringify({ deletedAt: updatedAt })}\n`, 'utf8')
  const listed = runCli(stateDir, ['list'])
  assert.equal(listed.trim(), '')
  const envelope = JSON.parse(readFileSync(tombstone, 'utf8'))
  assert.equal(envelope.kind, 'memory-tombstone')
  assert.equal(envelope.payload.sessionId, sessionId)
  assert.equal(envelope.payload.deletedAt, updatedAt)
  assert.equal(existsSync(tombstone), true)
})

test('legacy tombstone migration accepts only v1/unversioned markers with non-empty deletedAt and rejects newer versions', () => {
  const validRoot = mkdtempSync(path.join(os.tmpdir(), 'curator-migration-tombstone-v1-'))
  const validSessions = path.join(validRoot, 'sessions')
  mkdirSync(validSessions, { recursive: true })
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 20)
  const validFile = path.join(validSessions, `${digest}.tombstone`)
  writeFileSync(validFile, `${JSON.stringify({ version: 1, sessionId, deletedAt: updatedAt })}\n`, 'utf8')
  assert.equal(readJournal({ stateDir: validRoot }, { id: sessionId }).tombstoned, true)
  assert.deepEqual(JSON.parse(readFileSync(validFile, 'utf8')).payload, {
    version: 2, sessionId, deletedAt: updatedAt,
  })

  const invalid = [
    ['{}', 'STATE_CORRUPT'],
    ['{"version":2,"deletedAt":"2026-01-02T03:04:05.000Z"}', 'STATE_CORRUPT'],
    ['{"version":3,"deletedAt":"2026-01-02T03:04:05.000Z"}', 'STATE_NEWER'],
    ['{"version":1,"deletedAt":""}', 'STATE_CORRUPT'],
    ['{"deletedAt":"   "}', 'STATE_CORRUPT'],
    ['{"version":1,"sessionId":42,"deletedAt":"2026-01-02T03:04:05.000Z"}', 'STATE_CORRUPT'],
  ]
  for (const [raw, code] of invalid) {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-migration-bad-tombstone-'))
    const sessions = path.join(stateDir, 'sessions')
    mkdirSync(sessions, { recursive: true })
    const journal = journalFile({ stateDir }, { id: sessionId })
    writeFileSync(journal, `${JSON.stringify(legacyFixture)}\n`, 'utf8')
    const tombstone = path.join(sessions, `${digest}.tombstone`)
    writeFileSync(tombstone, `${raw}\n`, 'utf8')
    assert.throws(
      () => readJournal({ stateDir }, { id: sessionId }),
      error => error.code === code,
      `${raw} must be rejected as ${code}`,
    )
    assert.equal(readFileSync(tombstone, 'utf8'), `${raw}\n`, 'a rejected legacy marker must not be migrated or overwritten')
    assert.equal(existsSync(journal), true)
  }
})

test('show first on a legacy journal migrates once through the same shared path', () => {
  const showRoot = mkdtempSync(path.join(os.tmpdir(), 'curator-migration-show-first-'))
  const runtimeRoot = mkdtempSync(path.join(os.tmpdir(), 'curator-migration-show-runtime-'))
  const show = writeLegacy(showRoot)
  const runtime = writeLegacy(runtimeRoot)
  const shown = JSON.parse(runCli(showRoot, ['show', sessionId]))
  assert.equal(shown.format, 'dsh-context-curator/state')
  assert.equal(shown.kind, 'memory-journal')
  assert.equal(shown.migratedFrom, 1)
  assert.equal(shown.payload.version, 2)
  const runtimePayload = readJournal({ stateDir: runtimeRoot }, { id: sessionId })
  assert.deepEqual(shown.payload, runtimePayload)
  assert.deepEqual(persistedPayload(show.file), runtimePayload)
  assert.equal(readdirSync(path.dirname(show.file)).filter(name => name.endsWith('.bak')).length, 1)
  // Repeating show is idempotent and produces the same canonical payload.
  const shownAgain = JSON.parse(runCli(showRoot, ['show', sessionId]))
  assert.deepEqual(shownAgain.payload, runtimePayload)
  assert.equal(readdirSync(path.dirname(show.file)).filter(name => name.endsWith('.bak')).length, 1)
})

test('listing an ownerless legacy journal never persists the filename digest as its session id', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'curator-migration-ownerless-'))
  const id = 'ownerless-legacy-session'
  const file = journalFile({ stateDir }, { id })
  mkdirSync(path.dirname(file), { recursive: true })
  const raw = `${JSON.stringify({
    version: 1,
    cursor: 3,
    generation: 1,
    pendingCalls: {},
    updatedAt,
    entries: [
      {
        id: 'D-ownerless', kind: 'directive', text: 'Always keep the ownerless policy.',
        status: 'active', protected: true, sourceSeq: 0,
      },
    ],
  })}\n`
  writeFileSync(file, raw, 'utf8')

  // The listing path only knows the filename digest. It must report the owner
  // as unknown instead of migrating the raw payload under the digest.
  const listed = listStoredSessions({ stateDir })
  assert.equal(listed.length, 1)
  assert.equal(listed[0].sessionId, null)
  assert.equal(listed[0].ownerUnknown, true)
  assert.equal(listed[0].corrupt, undefined)
  assert.equal(listed[0].active, 1)
  assert.equal(readFileSync(file, 'utf8'), raw, 'listing must not migrate or rewrite an ownerless legacy journal')
  assert.equal(readdirSync(path.dirname(file)).some(name => name.endsWith('.bak')), false)

  const cliRow = JSON.parse(runCli(stateDir, ['list']).trim())
  assert.equal(cliRow.sessionId, null)
  assert.equal(cliRow.ownerUnknown, true)
  assert.equal(readFileSync(file, 'utf8'), raw, 'the operator CLI listing must be read-only as well')

  // The real session id still adopts and reads the same file later without any
  // session-mismatch, and the digest is never written into the payload.
  const adopted = readJournal({ stateDir }, { id })
  assert.equal(adopted.sessionId, id)
  assert.equal(adopted.entries[0].id, 'D-ownerless')
  assert.equal(readJournal({ stateDir }, { id }).sessionId, id)
  assert.equal(persistedPayload(file).sessionId, id)
})
