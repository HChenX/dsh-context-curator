#!/usr/bin/env node
/**
 * Process-level smoke for an already attached DSH web profile.
 * Verifies persistent composition, boots a real server on a temporary port,
 * fetches the authenticated page, then stops the process tree.
 */

import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parseDocument } from 'yaml'

const args = process.argv.slice(2)
const option = name => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const profile = option('--profile')
const dshHome = option('--dsh-home') ?? process.env.DSH_HOME
if (!profile) {
  console.error('Usage: node scripts/verify-web.mjs --profile <attached-profile> [--dsh-home <dir>]')
  process.exit(2)
}
const env = { ...process.env, ...(dshHome ? { DSH_HOME: path.resolve(dshHome) } : {}) }
const shell = process.platform === 'win32'

function runDsh(extra) {
  const result = spawnSync('dsh', ['--profile', profile, ...extra], { encoding: 'utf8', env, shell, windowsHide: true })
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'dsh command failed').trim().slice(0, 800))
  return result.stdout
}

function providerInventory(rows) {
  const active = rows.filter(row => row?.disabled !== true)
  const names = []
  const visit = value => {
    if (Array.isArray(value)) for (const child of value) visit(child)
    else if (value !== null && typeof value === 'object') {
      if (typeof value.name === 'string') names.push(value.name)
      if (Array.isArray(value.plugins)) visit(value.plugins)
      if (Array.isArray(value.config)) visit(value.config)
    }
  }
  for (const row of active) visit(row?.config?.plugins ?? [])
  return {
    activeBasic: active.filter(row => row?.name === '@deepseek-ai/dsh-compaction-basic').length,
    activePruner: active.filter(row => row?.name === '@deepseek-ai/dsh-compaction-tool-result-pruner').length,
    activeImage: active.filter(row => row?.name === '@deepseek-ai/dsh-compaction-image-offload').length,
    activeRootCurator: active.filter(row => row?.name === '@hchenx/dsh-context-curator/engine').length,
    nestedCurator: names.filter(name => name === '@hchenx/dsh-context-curator/engine').length,
    nestedBasic: names.filter(name => name === '@deepseek-ai/dsh-compaction-basic').length,
  }
}

const dump = runDsh(['--dump-config'])
const rows = parseDocument(dump).toJS()
if (!Array.isArray(rows)) throw new Error('dsh --dump-config did not return a row list')
const inventory = providerInventory(rows)
if (inventory.activeBasic !== 0 || inventory.activePruner !== 0 || inventory.activeImage !== 0
  || inventory.activeRootCurator !== 1 || inventory.nestedCurator < 1 || inventory.nestedBasic !== 0) {
  throw new Error(`profile is not exclusively curated: ${JSON.stringify(inventory)}. Run provision attach first.`)
}

const child = spawn('dsh', ['--profile', profile, '--port', '0', '--no-open'], {
  env, shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
})
let output = ''
let errors = ''
let settled = false
const url = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => finish(new Error(`web server did not report a URL within 30s: ${(errors || output).slice(-500)}`)), 30_000)
  const finish = (error, value) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    if (error) reject(error)
    else resolve(value)
  }
  const inspect = chunk => {
    output += String(chunk)
    const match = output.match(/https?:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)
    if (match) finish(null, match[0])
    else if (/error|Cannot find|skipping profile bundle/i.test(output)) {
      // Keep waiting for a definitive exit; these lines can also be warnings.
    }
  }
  child.stdout.on('data', inspect)
  child.stderr.on('data', chunk => { errors += String(chunk); inspect(chunk) })
  child.on('exit', (code, signal) => {
    if (!settled) finish(new Error(`web server exited before reporting a URL (code=${code}, signal=${signal}): ${(errors || output).slice(-800)}`))
  })
})

let httpStatus
let title
try {
  let response = await fetch(url, { redirect: 'manual' })
  if (response.status >= 300 && response.status < 400) {
    const cookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean)
    const location = new URL(response.headers.get('location') ?? '/', url).href
    response = await fetch(location, {
      headers: { cookie: cookies.map(value => value.split(';')[0]).join('; ') },
    })
  }
  httpStatus = response.status
  const body = await response.text()
  title = body.match(/<title>(.*?)<\/title>/i)?.[1] ?? ''
  if (!response.ok || title !== 'DeepSeek Harness') {
    throw new Error(`authenticated web page check failed: HTTP ${response.status}, title=${JSON.stringify(title)}`)
  }
} finally {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } else {
    child.kill('SIGTERM')
  }
}

const origin = new URL(url).origin
console.log(JSON.stringify({ profile, inventory, httpStatus, title, origin, stopped: true }, null, 2))
