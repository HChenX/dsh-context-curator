/** Durable, bounded focus projection checkpoints (cache, never authority). */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function focusDirectory(config) {
  const root = typeof config?.stateDir === 'string' && config.stateDir.length > 0
    ? config.stateDir
    : path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'context-curator')
  return path.join(root, 'focus')
}

function focusFile(config, session) {
  const id = String(session.id ?? session.sessionId ?? 'session')
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 20)
  return path.join(focusDirectory(config), `${digest}.json`)
}

export function readFocusSnapshot(config, session) {
  const file = focusFile(config, session)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed?.version === 1 ? parsed : null
  } catch {
    return null
  }
}

export function writeFocusSnapshot(config, session, snapshot) {
  if (snapshot === null || snapshot === undefined) return false
  const file = focusFile(config, session)
  mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(snapshot)}\n`, { encoding: 'utf8', mode: 0o600 })
    const descriptor = openSync(temporary, 'r+')
    try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
    renameSync(temporary, file)
    try {
      const directory = openSync(path.dirname(file), 'r')
      try { fsyncSync(directory) } finally { closeSync(directory) }
    } catch (error) {
      if (!['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP', 'EACCES'].includes(error?.code)) throw error
    }
    return true
  } finally {
    if (existsSync(temporary)) rmSync(temporary, { force: true })
  }
}

export function deleteFocusSnapshot(config, sessionId) {
  const file = focusFile(config, { id: sessionId })
  if (!existsSync(file)) return false
  rmSync(file, { force: true })
  return true
}
