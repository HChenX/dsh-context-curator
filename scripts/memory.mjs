#!/usr/bin/env node
/** Inspect, export or delete private curator memory for closed sessions. */

import {
  auditSessionMemory,
  deleteSessionMemory,
  exportSessionMemory,
  listStoredSessions,
  mutateSessionMemory,
  showSessionMemory,
} from '../src/memory/memory-admin.js'

function usage() {
  console.log('Usage: node scripts/memory.mjs <command> [options]')
  console.log('  list                         List readable journals and counts (never prints facts)')
  console.log('  show <session-id>            Print one journal as JSON')
  console.log('  export <session-id> <file>   Export one journal as JSON')
  console.log('  delete <session-id> --yes    Delete one closed session\'s private memory, backups and staged state')
  console.log('  pin|unpin <session-id> <fact-id>')
  console.log('  forget <session-id> <fact-id>')
  console.log('  promote <session-id> <candidate-id>')
  console.log('  supersede <session-id> <fact-id> <replacement text>')
  console.log('  candidate <session-id> <text>   Record an unverified model candidate')
  console.log('  audit <session-id>           Show fact-operation audit (metadata only)')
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
const [command, sessionId, destination, ...rest] = args

try {
  if (command === 'list') {
    for (const session of listStoredSessions(config)) console.log(JSON.stringify(session))
  } else if (command === 'show' && sessionId !== undefined) {
    console.log(JSON.stringify(await showSessionMemory(config, sessionId), null, 2))
  } else if (command === 'export' && sessionId !== undefined && destination !== undefined) {
    const result = await exportSessionMemory(config, sessionId, destination)
    console.log(JSON.stringify(result))
  } else if (command === 'delete' && sessionId !== undefined && args.includes('--yes')) {
    const result = await deleteSessionMemory(config, sessionId)
    console.log(JSON.stringify({ sessionId, ...result }))
  } else if (['pin', 'unpin', 'forget'].includes(command) && sessionId !== undefined && destination !== undefined) {
    const result = await mutateSessionMemory(config, sessionId, { op: command, id: destination })
    console.log(JSON.stringify({ sessionId, ...result }))
  } else if (command === 'promote' && sessionId !== undefined && destination !== undefined) {
    const result = await mutateSessionMemory(config, sessionId, { op: 'promote', id: destination })
    console.log(JSON.stringify({ sessionId, ...result }))
  } else if (command === 'supersede' && sessionId !== undefined && destination !== undefined
    && rest.join(' ').trim().length > 0) {
    const result = await mutateSessionMemory(config, sessionId, {
      op: 'supersede',
      id: destination,
      replacementText: rest.join(' '),
    })
    console.log(JSON.stringify({ sessionId, ...result }))
  } else if (command === 'candidate' && sessionId !== undefined && destination !== undefined) {
    const result = await mutateSessionMemory(config, sessionId, {
      op: 'candidate',
      text: [destination, ...rest].join(' '),
    }, { actor: 'model' })
    console.log(JSON.stringify({ sessionId, ...result }))
  } else if (command === 'audit' && sessionId !== undefined) {
    console.log(JSON.stringify(await auditSessionMemory(config, sessionId), null, 2))
  } else {
    usage()
    process.exitCode = command === undefined ? 0 : 2
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
