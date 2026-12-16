#!/usr/bin/env node
/** Inspect, export or delete private curator memory for closed sessions. */

import { existsSync, readFileSync } from 'node:fs'
import { deleteSessionMemory, exportSessionMemory, journalFile, listStoredSessions } from '../src/memory/memory-admin.js'

function usage() {
  console.log('Usage: node scripts/memory.mjs <command> [options]')
  console.log('  list                         List readable journals and counts (never prints facts)')
  console.log('  show <session-id>            Print one journal as JSON')
  console.log('  export <session-id> <file>   Export one journal as JSON')
  console.log('  delete <session-id> --yes    Delete one closed session journal and its staged notes')
  console.log('  --state-dir <dir>            Curator state root; defaults to DSH_HOME/context-curator')
}

const args = process.argv.slice(2)
const stateIndex = args.indexOf('--state-dir')
let stateDir = ''
if (stateIndex >= 0) {
  stateDir = args[stateIndex + 1] ?? ''
  args.splice(stateIndex, 2)
}
const config = { stateDir }
const [command, sessionId, destination] = args

try {
  if (command === 'list') {
    for (const session of listStoredSessions(config)) console.log(JSON.stringify(session))
  } else if (command === 'show' && sessionId !== undefined) {
    const file = journalFile(config, { id: sessionId })
    if (!existsSync(file)) throw new Error('no journal exists for that session')
    console.log(readFileSync(file, 'utf8'))
  } else if (command === 'export' && sessionId !== undefined && destination !== undefined) {
    const result = exportSessionMemory(config, sessionId, destination)
    console.log(JSON.stringify(result))
  } else if (command === 'delete' && sessionId !== undefined && args.includes('--yes')) {
    const result = deleteSessionMemory(config, sessionId)
    console.log(JSON.stringify({ sessionId, ...result }))
  } else {
    usage()
    process.exitCode = command === undefined ? 0 : 2
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
