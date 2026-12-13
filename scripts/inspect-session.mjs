#!/usr/bin/env node
/**
 * Inspect a DSH session log for curator activity.
 *
 * Usage:
 *   node scripts/inspect-session.mjs [session.v4.jsonl.zstd]
 *   node scripts/inspect-session.mjs --latest [--workspace <substring>] [--preset <id>]
 *
 * It decompresses the session log, counts compaction/focus/PTC events, and
 * prints the checkpoint and prune sequence so a tester can confirm the plugin
 * actually acted rather than trusting the chat transcript.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const args = process.argv.slice(2)
const latest = args.includes('--latest') || args.length === 0
const workspaceFlag = args.indexOf('--workspace')
const workspace = workspaceFlag >= 0 ? args[workspaceFlag + 1] : undefined
const presetFlag = args.indexOf('--preset')
const preset = presetFlag >= 0 ? args[presetFlag + 1] : undefined
const explicitFile = args.find(argument => argument.endsWith('.jsonl.zstd'))

/** Read every session log, newest first. */
function sessionFiles() {
  const root = join(homedir(), '.dsh', 'sessions')
  const found = []
  for (const workspaceDir of readdirSync(root)) {
    const directory = join(root, workspaceDir)
    for (const sessionDir of readdirSync(directory)) {
      const file = join(directory, sessionDir, 'session.v4.jsonl.zstd')
      try {
        const stat = statSync(file)
        found.push({ file, workspaceDir, sessionDir, mtimeMs: stat.mtimeMs })
      } catch {
        // Not every session has a log yet.
      }
    }
  }
  return found.sort((left, right) => right.mtimeMs - left.mtimeMs)
}

/** Parse the decompressed JSONL, ignoring a torn final line. */
function readEvents(file) {
  const text = zstdDecompressSync(readFileSync(file)).toString('utf8')
  const events = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // Ignore a torn final line.
    }
  }
  return events
}

/** Latest selected preset recorded by the session, when present. */
function selectedPreset(events) {
  let selected
  for (const event of events) {
    if (event.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string') {
      selected = event.data.agentPreset
    }
  }
  return selected
}

/** Pick the newest non-empty session matching the filters. */
function findLatest() {
  for (const candidate of sessionFiles()) {
    const matchesWorkspace = workspace === undefined
      || candidate.workspaceDir.includes(workspace)
      || candidate.sessionDir.includes(workspace)
    if (!matchesWorkspace) continue
    const events = readEvents(candidate.file)
    if (events.length < 5) continue
    if (preset !== undefined && selectedPreset(events) !== preset) continue
    return candidate.file
  }
  return undefined
}

const file = explicitFile ?? (latest ? findLatest() : undefined)
if (file === undefined) {
  console.error('usage: node scripts/inspect-session.mjs <session.v4.jsonl.zstd> | --latest [--workspace <text>] [--preset <id>]')
  process.exit(1)
}

let events
try {
  events = readEvents(file)
} catch (error) {
  console.error(`cannot decompress ${file}: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

const header = events.find(event => event.type === 'session')
const counts = new Map()
for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1)

console.log(`file: ${file}`)
console.log(`session: ${header?.id ?? basename(file)}`)
console.log(`cwd: ${header?.cwd ?? '<unknown>'}`)
console.log(`agentPreset: ${selectedPreset(events) ?? header?.agentPreset ?? '<unknown>'}`)
console.log(`events: ${events.length}`)
console.log('')
for (const [type, count] of [...counts.entries()].sort((left, right) => right - left)) {
  console.log(`${String(count).padStart(6)}  ${type}`)
}

const relevant = events.filter(event => (
  event.type.startsWith('compaction/')
  || (event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint')
))
const resumeMessages = relevant.filter(event => event.type === 'user/message')
const prunes = events.filter(event => event.type === 'compaction/prune')
const checkpoints = events.filter(event => event.type === 'compaction/summary')
console.log('')
console.log(`curator compaction events: ${relevant.length - resumeMessages.length}`)
console.log(`checkpoint summaries: ${checkpoints.length}`)
console.log(`checkpoint resume messages: ${resumeMessages.length}`)
console.log(`compaction/prune: ${prunes.length}`)
console.log(`PTC dispatch starts: ${counts.get('tool/ptc-dispatch-start') ?? 0}`)
console.log(`PTC dispatch settles: ${counts.get('tool/ptc-dispatch') ?? 0}`)

const focus = events.filter(event => (
  event.type === 'user/message'
  && event.data?.source?.kind === 'runtime-context'
  && (event.data.source.sections ?? []).some(section => section.name === 'curator:focus')
))
console.log(`curator focus snapshots: ${focus.length}`)
const lastFocus = focus.at(-1)?.data?.source?.sections?.find(section => section.name === 'curator:focus')?.text
if (lastFocus !== undefined) {
  console.log('last focus card:')
  for (const line of String(lastFocus).split('\n').slice(0, 12)) console.log(`  ${line}`)
}

if (relevant.length === 0) {
  console.log('')
  console.log('no curator compaction events found; the session may have finished before compaction or used another preset')
}
if (prunes.length > 0) {
  console.log('')
  console.log('prune sequence:')
  for (const event of prunes) {
    const range = event.data?.shadowedRange ?? {}
    console.log(`  seq ${String(event.seq).padStart(6)}  shadowed ${String(range.start)}-${String(range.end)}  ~${String(event.data?.shadowedTokenCount ?? '?')} tokens`)
  }
}