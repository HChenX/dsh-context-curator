#!/usr/bin/env node
/**
 * Real-browser end-to-end verification of message retraction ("rewind") in a
 * throwaway DSH profile and DSH_HOME. The user's running GUI and profile are
 * never touched: a temporary DSH_HOME is created, a web profile is copied from
 * the shipped defaults, the packed bundle is installed into it, and a local
 * mock Messages server plays the model.
 *
 * Scenarios:
 * 1. Idle retraction of a message carrying a file reference, a plugin
 *    reference, a session reference, a quote block and attachments. The
 *    retraction must switch to a new child session, archive the source, drop
 *    the retracted message and everything after it from the child's model
 *    surface, restore the text, reference chips, quote and attachments to the
 *    composer, and leave no retracted content in the next model request.
 * 2. Retraction while a turn is running: the turn is cancelled and the
 *    retraction still completes and restores the composer.
 * 3. Failure paths: the first message is refused with a visible notice, a
 *    rapid double click retracts once, and an unknown message id is refused
 *    without changing the session.
 *
 * The script requires playwright-core (devDependency) and an installed
 * Chromium-family browser. Set CURATOR_BROWSER_PATH to override discovery.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { killTimedOutSync, stopChild } from './process.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const tarball = process.argv[2] ?? path.join(root, 'dist', `hchenx-dsh-context-curator-${version}.tgz`)
if (!existsSync(tarball)) throw new Error(`build the tarball first (npm run pack): ${tarball}`)

const artifactDir = path.join(root, 'dist', 'verify-artifacts')
function locateDshBin() {
  if (process.env.CURATOR_DSH_BIN && existsSync(process.env.CURATOR_DSH_BIN)) return process.env.CURATOR_DSH_BIN
  const candidates = []
  try {
    const npmRoot = (process.platform === 'win32'
      ? runSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'npm root -g'], {})
      : runSync('npm', ['root', '-g'], {})).trim()
    candidates.push(path.join(npmRoot, '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  } catch { /* fall through to fixed candidates */ }
  if (process.platform === 'win32') {
    candidates.push(path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  }
  candidates.push(
    path.join(path.dirname(process.execPath), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
    '/usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
  )
  return candidates.find(candidate => candidate && existsSync(candidate))
}
const dshBin = locateDshBin()
if (dshBin === undefined) throw new Error('cannot locate the installed DSH package; set CURATOR_DSH_BIN')
const browserCandidates = [
  process.env.CURATOR_BROWSER_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
].filter(Boolean)
const browserPath = browserCandidates.find(candidate => existsSync(candidate))
if (!browserPath) {
  console.error('No Chromium-family browser found. Set CURATOR_BROWSER_PATH to run rewind verification.')
  process.exit(2)
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const stamp = new Date().toISOString().replace(/[:.]/g, '-')

/** Local Messages-compatible mock model. `HOLD` requests stream until aborted. */
function startMockLlm() {
  const requests = []
  const other = []
  const holds = { opened: 0, closed: 0 }
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      if (!req.url.includes('/messages')) {
        other.push({ url: req.url, method: req.method })
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not found' }))
        return
      }
      let payload = {}
      try { payload = JSON.parse(body) } catch { /* keep empty */ }
      const messages = Array.isArray(payload.messages) ? payload.messages : []
      const last = messages.at(-1)
      const blocks = Array.isArray(last?.content) ? last.content : []
      const lastText = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
      const serial = requests.length + 1
      requests.push({ serial, url: req.url, model: payload.model, messageCount: messages.length, lastText: lastText.slice(0, 160), body })
      const hold = lastText.includes('HOLD-RUNNING')
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const send = event => { res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`) }
      send({ type: 'message_start', message: { id: `msg_${serial}`, type: 'message', role: 'assistant', model: payload.model ?? 'mock', content: [], usage: { input_tokens: 20, output_tokens: 0 } } })
      send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      let closed = false
      const heartbeat = setInterval(() => {
        if (closed) { clearInterval(heartbeat); return }
        send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '.' } })
      }, 500)
      const stop = () => {
        if (closed) return
        closed = true
        clearInterval(heartbeat)
        if (hold) holds.closed += 1
      }
      req.on('close', stop)
      res.on('close', stop)
      if (!hold) {
        send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `MOCK-REPLY-${serial} :: ${lastText.replace(/\s+/g, ' ').slice(0, 50)}` } })
        send({ type: 'content_block_stop', index: 0 })
        send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } })
        send({ type: 'message_stop' })
        stop()
        res.end()
        return
      }
      holds.opened += 1
      send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'WORKING-ON-IT' } })
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({
        url: `http://127.0.0.1:${address.port}/anthropic`,
        requests, other, holds,
        close: () => new Promise(done => { server.closeAllConnections?.(); server.close(() => done()) }),
      })
    })
  })
}

function runSync(command, args, options) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 180_000, ...options })
  if (result.error) {
    killTimedOutSync(result)
    throw result.error
  }
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').slice(-1500)}`)
  return result.stdout
}

function isImageRef(value) {
  return value !== null && typeof value === 'object' && typeof value.attachmentId === 'string'
}

/** Read one persisted session log written by the throwaway Host's JSONL store. */
function readSessionLog(dshHome, sessionId) {
  const sessionsRoot = path.join(dshHome, 'sessions')
  let found
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const entry = path.join(dir, name)
      if (statSync(entry).isDirectory()) walk(entry)
      else if (name.endsWith('.zstd') && path.basename(dir) === sessionId) found = entry
    }
  }
  if (!existsSync(sessionsRoot)) return undefined
  walk(sessionsRoot)
  if (found === undefined) return undefined
  const lines = zlib.zstdDecompressSync(readFileSync(found)).toString('utf8').split('\n').filter(Boolean)
  return { header: JSON.parse(lines[0]), events: lines.slice(1).map(line => JSON.parse(line)) }
}

function listSessionIds(dshHome) {
  const sessionsRoot = path.join(dshHome, 'sessions')
  const ids = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const entry = path.join(dir, name)
      if (statSync(entry).isDirectory()) walk(entry)
      else if (name.endsWith('.zstd')) ids.push(path.basename(dir))
    }
  }
  if (existsSync(sessionsRoot)) walk(sessionsRoot)
  return [...new Set(ids)]
}

/** Model-visible surface of a log: appended and replacement surface events. */
function surfaceText(events) {
  return JSON.stringify(events.filter(event => event.surfaceOp === 'append' || (typeof event.surfaceOp === 'object' && event.surfaceOp !== null)))
}

function archivedIds(dshHome) {
  const file = path.join(dshHome, 'storages', 'workspace.json')
  if (!existsSync(file)) return []
  try { return JSON.parse(readFileSync(file, 'utf8'))?.global?.archivedSessionIds ?? [] } catch { return [] }
}

function parseCommandReceipt(log) {
  const done = log.events.filter(event => event.type === 'command/done').at(-1)
  if (done === undefined) return undefined
  const text = String(done.data.text ?? '')
  if (!text.startsWith('curator-rewind:')) return { text }
  try { return { text, receipt: JSON.parse(text.slice('curator-rewind:'.length)) } } catch { return { text } }
}

const results = { checks: [], evidence: {} }
function check(condition, message) {
  if (!condition) throw new Error(`rewind verification failed: ${message}`)
  results.checks.push(message)
}

async function dismissOnboarding(page) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const dialogs = page.locator('[role="dialog"][aria-modal="true"]:visible')
    const count = await dialogs.count()
    if (count === 0) return false
    let clicked = false
    for (let index = 0; index < count; index += 1) {
      const button = dialogs.nth(index).getByRole('button', { name: /^(Continue|继续|Close|关闭|Skip|跳过|Got it|知道了|Not now|稍后)$/i }).first()
      if (await button.count() > 0) {
        await button.click({ timeout: 5_000 }).catch(() => {})
        clicked = true
      }
    }
    if (!clicked) return true
    await pause(700)
  }
  return true
}

async function waitComposerReady(page) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await dismissOnboarding(page)
    const modals = await page.locator('[role="dialog"][aria-modal="true"]:visible').count()
    const box = page.locator('div[data-composer-input="true"][contenteditable="true"]').first()
    if (modals === 0 && await box.isVisible().catch(() => false)) return box
    await pause(250)
  }
  throw new Error('the composer did not become ready')
}

async function openWorkspace(page, workspaceDir) {
  await page.getByRole('button', { name: /New Session/i }).first().waitFor({ timeout: 30_000 })
  await pause(1200)
  await dismissOnboarding(page)
  await page.getByRole('button', { name: /Choose workspace/i }).first().click()
  await page.getByText('Add workspace…', { exact: true }).first().click()
  await page.getByRole('dialog').waitFor({ timeout: 10_000 })
  await pause(800)
  await dismissOnboarding(page)
  await page.getByRole('dialog').getByRole('button', { name: /Edit path/i }).first().click()
  const pathInput = page.getByRole('textbox', { name: /Edit path/i }).first()
  await pathInput.waitFor({ timeout: 5_000 })
  await pathInput.fill(workspaceDir)
  await pathInput.press('Enter')
  const openButton = page.getByRole('dialog').getByRole('button', { name: /^Open$/i }).first()
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (!(await openButton.isDisabled().catch(() => true))) break
    await pause(250)
  }
  await dismissOnboarding(page)
  await openButton.click()
  await pause(2500)
  await dismissOnboarding(page)
  await waitComposerReady(page)
  await pause(1500)
}

let browser
let host
let mock
let dshHome
let baseDir
let page
let hostOut = ''
let hostErr = ''
let stage = 'setup'
const network = { uploads: [] }
const observed = { pageErrors: [], consoleErrors: [] }

try {
  stage = 'start throwaway environment'
  dshHome = mkdtempSync(path.join(os.tmpdir(), 'curator-rewind-home-'))
  baseDir = mkdtempSync(path.join(os.tmpdir(), 'curator-rewind-base-'))
  const workspaceDir = path.join(baseDir, 'workspace')
  mkdirSync(path.join(workspaceDir, 'src'), { recursive: true })
  writeFileSync(path.join(workspaceDir, 'notes.txt'), 'notes file\n')
  writeFileSync(path.join(workspaceDir, 'src', 'app.js'), 'export const x = 1\n')
  const profile = 'curator-rewind-verify'
  const baseEnv = { ...process.env }
  for (const key of Object.keys(baseEnv)) {
    if (key.startsWith('DSH_') || /^(?:https?|all)_proxy$/i.test(key)) delete baseEnv[key]
  }
  const env = {
    ...baseEnv,
    DSH_HOME: dshHome,
    DEEPSEEK_API_KEY: 'curator-e2e-not-a-real-key',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    // The adaptive directory picker chooses the in-page browser only when the
    // host looks remote (or non-loopback); an SSH marker keeps the OS-native
    // folder dialog off the desktop while this throwaway host runs.
    SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 22',
  }
  const shell = process.platform === 'win32'
  const runDsh = args => runSync(shell ? ['dsh', ...args].map(v => `"${String(v).replaceAll('"', '""')}"`).join(' ') : 'dsh',
    shell ? [] : args, { env, shell, cwd: root }).toString()
  mock = await startMockLlm()
  runDsh(['--profile', profile, '--from-default-profile', 'web', '--dump-config'])
  const patchFile = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml')
  writeFileSync(patchFile, [
    '- id: llm-deepseek',
    '  config:',
    `    baseURL: ${mock.url}`,
    '- id: session-title-llm',
    '  disabled: true',
    '',
  ].join('\n'), 'utf8')
  runDsh(['plugin', '--profile', profile, 'add', `file:${path.resolve(tarball)}`])
  host = spawn(process.execPath, [dshBin, '--profile', profile, '--port', '0', '--no-open'], {
    cwd: root, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  })
  let url
  host.stdout.on('data', chunk => { hostOut += String(chunk) })
  host.stderr.on('data', chunk => { hostErr += String(chunk) })
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    const match = hostOut.match(/https?:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)
    if (match) { url = match[0]; break }
    if (host.exitCode !== null) break
    await pause(100)
  }
  if (url === undefined) throw new Error(`the throwaway host did not print a URL: ${(hostErr || hostOut).slice(-2000)}`)
  const require = createRequire(path.join(root, 'package.json'))
  const { chromium } = require('playwright-core')
  browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--no-sandbox'] })
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, locale: 'en-US' })
  page = await context.newPage()
  page.on('pageerror', error => observed.pageErrors.push(String(error).slice(0, 500)))
  page.on('console', message => { if (message.type() === 'error') observed.consoleErrors.push(message.text().slice(0, 300)) })
  page.on('response', async response => {
    if (!response.url().includes('uploadFileBinary')) return
    try {
      const text = (await response.text()).slice(0, 500)
      network.uploads.push({ status: response.status(), body: text })
    } catch { /* diagnostics only */ }
  })

  const composer = () => page.locator('div[data-composer-input="true"][contenteditable="true"]').first()
  const chatFlow = () => page.locator('[data-chat-flow]').first()
  const currentSessionId = async () => {
    try { return JSON.parse(await page.evaluate(() => localStorage.getItem('dsh.sessions.current')))?.sessionId } catch { return undefined }
  }
  const waitFor = async (probe, description, timeoutMs = 20_000, intervalMs = 150) => {
    const until = Date.now() + timeoutMs
    let last
    while (Date.now() < until) {
      last = await probe().catch(() => undefined)
      if (last) return last
      await pause(intervalMs)
    }
    throw new Error(`timed out waiting for ${description}${last === undefined ? '' : ` (last: ${String(last).slice(0, 200)})`}`)
  }
  const waitForReply = async (serial, timeoutMs = 30_000) => {
    await waitFor(async () => (await chatFlow().innerText()).includes(`MOCK-REPLY-${serial}`), `assistant reply ${serial}`, timeoutMs)
  }
  const waitIdle = async (timeoutMs = 30_000) => {
    await waitFor(async () => (await composer().getAttribute('data-phase').catch(() => undefined)) === 'plain', 'composer idle phase', timeoutMs)
  }
  const sendMessage = async (text) => {
    const before = mock.requests.length
    const box = await waitComposerReady(page)
    await box.click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type(text)
    await page.keyboard.press('Enter')
    await waitFor(async () => mock.requests.length > before, `model request for "${text.slice(0, 30)}"`, 30_000)
    const serial = mock.requests.length
    await waitForReply(serial)
    await waitIdle()
    await pause(500)
    return serial
  }
  const pickOption = async (label, filter) => {
    const option = page.getByRole('option').filter({ hasText: filter }).first()
    await waitFor(async () => (await option.count()) > 0, `reference option for ${label}`, 25_000)
    await option.click()
    await pause(800)
  }
  const composerState = async () => composer().evaluate((element) => ({
    text: element.innerText,
    chips: [...element.querySelectorAll('[data-composer-chip]')].map(node => ({
      kind: node.getAttribute('data-composer-chip'),
      label: node.querySelector('[class*="_label"]')?.textContent ?? node.innerText.trim(),
    })),
    quotes: [...element.querySelectorAll('[data-composer-quote]')].map(node => node.innerText.trim()),
  }))
  const composerAttachments = async () => {
    const images = await page.locator('img[src^="blob:"]').count()
    const rail = await page.getByRole('group', { name: 'Pending attachments' }).innerText().catch(() => '')
    return { images, rail: rail.replace(/\s+/g, ' ').trim() }
  }

  stage = 'open workspace'
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 40_000 })
  await openWorkspace(page, workspaceDir)
  const firstSession = await currentSessionId()

  // ---------------------------------------------------------------------
  // Scenario 1: idle retraction with a rich draft.
  // ---------------------------------------------------------------------
  stage = 'idle retraction: reference session'
  await waitComposerReady(page)
  await sendMessage('REFERENCE-SESSION-ALPHA note')
  const referenceSession = await currentSessionId()
  check(typeof referenceSession === 'string' && referenceSession === firstSession, 'the reference session is open')

  stage = 'idle retraction: source session'
  await page.locator('button[aria-label="New session"], button[aria-label="New Session"]').first().click()
  await pause(2500)
  await waitComposerReady(page)
  const sourceId = await currentSessionId()
  check(typeof sourceId === 'string' && sourceId !== referenceSession, 'a fresh blank source session was opened')
  const firstReply = await sendMessage('FIRST-ANCHOR message one')

  stage = 'idle retraction: compose rich message'
  await waitComposerReady(page)
  await page.locator('input[type=file]').first().setInputFiles([
    { name: 'shot.png', mimeType: 'image/png', buffer: PNG },
    { name: 'upload.txt', mimeType: 'text/plain', buffer: Buffer.from('uploaded text\n') },
  ])
  await waitFor(async () => {
    const state = await composerAttachments()
    return state.images >= 1 && state.rail.includes('upload.txt')
  }, 'original attachments in the composer', 15_000)
  let box = await waitComposerReady(page)
  await box.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('SECOND-ANCHOR ')
  await page.keyboard.type('@notes')
  await pickOption('file reference', 'notes.txt')
  await page.keyboard.type(' plus @curator')
  await pickOption('plugin reference', '@hchenx/dsh-context-curator')
  await page.keyboard.type(' plus @REFERENCE')
  await pickOption('session reference', /ALPHA|now/)
  await page.keyboard.type(' tail')
  // Quote text from the first assistant reply through the real selection action.
  const selected = await page.evaluate((needle) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const value = node.nodeValue ?? ''
      if (node.parentElement?.closest('[data-composer-input]')) continue
      const index = value.indexOf(needle)
      if (index >= 0) {
        const range = document.createRange()
        range.setStart(node, index)
        range.setEnd(node, index + needle.length)
        const selection = window.getSelection()
        selection.removeAllRanges()
        selection.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
        return true
      }
    }
    return false
  }, `MOCK-REPLY-${firstReply}`)
  check(selected, 'the first assistant reply can be selected for quoting')
  const quoteButton = page.getByRole('button', { name: /Quote text/i }).first()
  await waitFor(async () => (await quoteButton.count()) > 0, 'quote action for the selection', 8_000)
  await quoteButton.click()
  await waitFor(async () => (await page.locator('[data-composer-quote]').count()) === 1, 'quote block in the composer', 8_000)
  const draft = await composerState()
  check(draft.chips.length === 3, 'the rich draft carries three reference chips before sending')
  check(draft.chips[0]?.kind === 'reference' && draft.chips[0]?.label === 'notes.txt', 'the file reference chip is present before sending')
  check(draft.chips[1]?.kind === 'plugin' && draft.chips[1]?.label === 'Context curator', 'the plugin reference chip is present before sending')
  check(draft.chips[2]?.kind === 'reference' && draft.chips[2]?.label.includes('REFERENCE-SESSION-ALPHA'), 'the session reference chip is present before sending')
  check(draft.quotes.length === 1 && draft.quotes[0].includes(`MOCK-REPLY-${firstReply}`), 'the quote block is present before sending')

  stage = 'idle retraction: send rich message and a trailing message'
  let before = mock.requests.length
  box = await waitComposerReady(page)
  await box.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  await waitFor(async () => mock.requests.length > before, 'model request for the rich message', 30_000)
  const richSerial = mock.requests.length
  await waitForReply(richSerial)
  await waitIdle()
  await pause(600)
  const richBody = mock.requests[richSerial - 1].body
  const richMessages = JSON.parse(richBody).messages
  const richJson = JSON.stringify(richMessages)
  check(richJson.includes('SECOND-ANCHOR'), 'the model request carries the rich message text')
  check(richJson.includes('notes.txt'), 'the model request carries the file reference')
  check(richJson.includes('Context curator'), 'the model request carries the plugin reference')
  check(richJson.includes('REFERENCE-SESSION-ALPHA'), 'the model request carries the session reference')
  check(richJson.includes(`MOCK-REPLY-${firstReply}`), 'the model request carries the quoted text')
  check(richJson.includes('upload.txt'), 'the model request carries the file attachment handle')
  check(richJson.includes('"type":"image"'), 'the model request carries the image attachment')
  const thirdReply = await sendMessage('THIRD-ANCHOR message three')

  stage = 'idle retraction: click retract'
  const sourceLogBefore = readSessionLog(dshHome, sourceId)
  const humansBefore = sourceLogBefore.events.filter(event => event.type === 'user/message' && event.surfaceOp === 'append' && ['user', 'user-rpc'].includes(event.data.source?.kind))
  check(humansBefore.length === 3, 'the source session holds three human messages before the retraction')
  const retractedId = humansBefore[1].data.id
  const retractedIdThird = humansBefore[2].data.id
  const buttonsBefore = await page.locator('[data-curator-rewind="action"]').count()
  check(buttonsBefore === 3, 'every durable user message shows one retract action')
  network.uploads.length = 0
  const clickTime = Date.now()
  // Durable user messages carry one action button each, in transcript order;
  // the second human message of the source session is the middle one.
  await page.locator('[data-curator-rewind="action"]').nth(1).click()
  const childId = await waitFor(async () => {
    const id = await currentSessionId()
    return typeof id === 'string' && id !== sourceId ? id : undefined
  }, 'the client to switch to the rewind child session', 25_000)
  const elapsedMs = Date.now() - clickTime
  results.evidence.idle = { sourceId, childId, retractedId, elapsedMs }
  check(elapsedMs < 20_000, 'the idle retraction switches to the child session promptly')
  await waitFor(async () => (await composer().innerText().catch(() => '')).includes('SECOND-ANCHOR'), 'the restored draft in the child composer', 15_000)
  await pause(1500)

  stage = 'idle retraction: assert restored composer and clean transcript'
  const restored = await composerState()
  const restoredAttachments = await composerAttachments()
  results.evidence.restoredDraft = { chips: restored.chips, quotes: restored.quotes, attachments: restoredAttachments, uploadResponses: network.uploads }
  await page.screenshot({ path: path.join(artifactDir, `rewind-restored-${stamp}.png`), fullPage: true }).catch(() => {})
  check(restored.text.includes('SECOND-ANCHOR') && restored.text.includes('tail'), 'the retracted text is back in the child composer')
  check(restored.chips.length === 3, 'the composer restores three reference chips')
  check(restored.chips[0]?.kind === 'reference' && restored.chips[0]?.label === 'notes.txt', 'the file reference is a chip again, not plain text')
  check(restored.chips[1]?.kind === 'plugin' && restored.chips[1]?.label === 'Context curator', 'the plugin reference is a chip again, not plain text')
  check(restored.chips[2]?.kind === 'reference' && restored.chips[2]?.label.includes('REFERENCE-SESSION-ALPHA'), 'the session reference is a chip again, not plain text')
  check(restored.quotes.length === 1 && restored.quotes[0].includes(`MOCK-REPLY-${firstReply}`), 'the quote is an editable quote block again')
  check(restoredAttachments.images >= 1 && restoredAttachments.rail.includes('upload.txt'), 'the image and file attachments are restored as composer attachments')
  // Observe how the Host answered the browser's re-upload of identical bytes.
  // DSH 0.3.0-rc.4 on Windows refuses a duplicate content-addressed object
  // (fs.link returns EISDIR instead of EEXIST); POSIX hosts deduplicate it.
  results.evidence.attachmentUploads = network.uploads.map(entry => {
    try {
      const parsed = JSON.parse(entry.body)
      return parsed.ok === true ? 'stored' : parsed.error?.details?.reason ?? parsed.error?.code ?? 'rejected'
    } catch { return 'unreadable' }
  })
  const transcript = await chatFlow().innerText()
  check(transcript.includes('FIRST-ANCHOR') && transcript.includes(`MOCK-REPLY-${firstReply}`), 'the child transcript keeps the conversation before the retracted message')
  check(!transcript.includes('SECOND-ANCHOR') && !transcript.includes(`MOCK-REPLY-${richSerial}`), 'the child transcript no longer shows the retracted message or its reply')
  check(!transcript.includes('THIRD-ANCHOR') && !transcript.includes(`MOCK-REPLY-${thirdReply}`), 'the child transcript no longer shows messages after the retracted one')

  stage = 'idle retraction: edit restored draft, then send a fresh message'
  box = await waitComposerReady(page)
  await box.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type(' EDITED')
  const edited = await composerState()
  check(edited.text.includes('EDITED') && edited.chips.length === 3 && edited.quotes.length === 1, 'the restored draft is editable while keeping its chips and quote')
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Delete')
  await pause(400)
  const cleared = await composerState()
  check(cleared.text.trim() === '' && cleared.chips.length === 0 && cleared.quotes.length === 0, 'the restored draft can be cleared for a fresh message')
  // A refused upload keeps the draft unsendable on this host, so the restored
  // attachment cards are removed through their own rail controls first.
  const rail = page.getByRole('group', { name: 'Pending attachments' })
  for (const pattern of [/Remove image/i, /Remove file/i]) {
    const remove = rail.getByRole('button', { name: pattern }).first()
    if (await remove.count() > 0) { await remove.click({ timeout: 5_000 }); await pause(300) }
  }
  await waitFor(async () => {
    const state = await composerAttachments()
    return state.images === 0 && state.rail === ''
  }, 'the restored attachment rail to clear', 10_000)
  const freshReply = await sendMessage('FRESH-AFTER-REWIND question four')
  const freshBody = mock.requests[mock.requests.length - 1].body
  check(freshBody.includes('FRESH-AFTER-REWIND'), 'the next model request carries the fresh message')
  check(freshBody.includes('FIRST-ANCHOR'), 'the next model request keeps the pre-retraction conversation')
  check(!freshBody.includes('SECOND-ANCHOR'), 'the next model request has no retracted message text')
  check(!freshBody.includes('THIRD-ANCHOR'), 'the next model request has no later message text')
  check(!freshBody.includes('REFERENCE-SESSION-ALPHA'), 'the next model request has no retracted session-reference context')
  check(!freshBody.includes('upload.txt') && !freshBody.includes('shot.png'), 'the next model request has no retracted attachment content')

  stage = 'idle retraction: host state'
  const childLog = readSessionLog(dshHome, childId)
  check(childLog !== undefined, 'the rewind child session log exists on disk')
  check(childLog.header.origin === 'rewind' && childLog.header.parentSession === sourceId && childLog.header.isSeeded === true, 'the child header records origin rewind and its archived source as parent')
  const childSurface = surfaceText(childLog.events)
  check(childSurface.includes('FIRST-ANCHOR') && !childSurface.includes('SECOND-ANCHOR') && !childSurface.includes('THIRD-ANCHOR'), 'the child model surface excludes the retracted message and everything after it')
  check(!childSurface.includes('REFERENCE-SESSION-ALPHA') && !childSurface.includes(`MOCK-REPLY-${richSerial}`) && !childSurface.includes(`MOCK-REPLY-${thirdReply}`), 'the child model surface excludes the retracted references and replies')
  check(!childLog.events.some(event => event.type === 'user/message' && [retractedId, retractedIdThird].includes(event.data.id)), 'the child log has no appended user message for the retracted or later id')
  // The Host archives the source in the background once the cancelled turn
  // has settled, so its arrival is awaited after the switch.
  const archiveWaitStart = Date.now()
  await waitFor(async () => archivedIds(dshHome).includes(sourceId), 'the Host to archive the settled source session', 20_000)
  results.evidence.idle.archiveObservedAfterSwitchMs = Date.now() - archiveWaitStart
  check(archivedIds(dshHome).includes(sourceId), 'the Host archived the source session in the background')
  await waitFor(async () => (await page.locator('button[aria-label="Session actions for FIRST-ANCHOR message one"]').count()) === 1,
    'the archived source to leave the active session list', 10_000)
  const childActions = await page.locator('button[aria-label="Session actions for FIRST-ANCHOR message one"]').count()
  check(childActions === 1, 'the archived source is no longer listed beside its rewind child')
  const sourceLog = readSessionLog(dshHome, sourceId)
  const receipt = parseCommandReceipt(sourceLog)
  check(receipt?.receipt?.sessionId === childId && receipt.receipt.cutSeq >= 0, 'the source command receipt names the child and the cut')
  check(receipt.receipt.restore.text.includes('@[REFERENCE-SESSION-ALPHA note](dsh-session:'), 'the receipt restores the submitted canonical session mention')
  check(parseCommandReceipt(childLog) === undefined, 'no command receipt was written into the child log')

  // ---------------------------------------------------------------------
  // Scenario 2: retraction while a turn is running.
  // ---------------------------------------------------------------------
  stage = 'running retraction: start a held turn'
  const source2 = childId
  box = await waitComposerReady(page)
  before = mock.requests.length
  await box.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('HOLD-RUNNING-ANCHOR please keep working')
  await page.keyboard.press('Enter')
  await waitFor(async () => mock.requests.length > before, 'the held model request', 20_000)
  await waitFor(async () => mock.holds.opened >= 1, 'the mock to hold the turn open', 10_000)
  await waitFor(async () => (await page.locator('[data-curator-rewind="action"]').count()) >= 3, 'the running message retract action', 15_000)
  // The streamed partial text is an observation, not a gate: the mock hold and
  // the durable user message already prove the turn is running.
  results.evidence.runningStreamingVisible = await page.waitForFunction(
    () => (document.querySelector('[data-chat-flow]')?.innerText ?? '').includes('WORKING-ON-IT'), undefined, { timeout: 5_000 },
  ).then(() => true, () => false)
  stage = 'running retraction: click retract'
  const runStart = Date.now()
  await page.locator('[data-curator-rewind="action"]').last().click()
  const child2 = await waitFor(async () => {
    const id = await currentSessionId()
    return typeof id === 'string' && id !== source2 ? id : undefined
  }, 'the client to switch to the child of the running retraction', 25_000)
  const runElapsed = Date.now() - runStart
  results.evidence.running = { sourceId: source2, childId: child2, elapsedMs: runElapsed }
  await waitFor(async () => (await composer().innerText().catch(() => '')).includes('HOLD-RUNNING-ANCHOR'), 'the restored running message in the composer', 15_000)
  await waitFor(async () => mock.holds.closed >= 1, 'the held model stream to be aborted', 10_000)
  await pause(800)
  const held = await composerState()
  check(held.text.includes('HOLD-RUNNING-ANCHOR'), 'the cancelled message text is restored to the composer')
  check(held.chips.length === 0 && held.quotes.length === 0, 'the plain cancelled message restores without extra atoms')
  const source2Log = readSessionLog(dshHome, source2)
  const aborted = source2Log.events.filter(event => event.type === 'turn/end').at(-1)
  check(aborted?.data?.reason?.kind === 'aborted', 'the source session records an aborted turn')
  check(mock.holds.closed >= 1, 'the running model stream was terminated')
  const child2Log = readSessionLog(dshHome, child2)
  check(child2Log.header.origin === 'rewind' && child2Log.header.parentSession === source2, 'the running-retraction child records its rewind lineage')
  const surface2 = surfaceText(child2Log.events)
  check(!surface2.includes('HOLD-RUNNING-ANCHOR') && !surface2.includes('WORKING-ON-IT'), 'the child of the running retraction contains no held message or partial reply in its model surface')
  check(surface2.includes('FRESH-AFTER-REWIND'), 'the running-retraction child keeps the earlier conversation')
  await waitFor(async () => archivedIds(dshHome).includes(source2), 'the Host to archive the settled running source', 20_000)
  check(archivedIds(dshHome).includes(source2), 'the Host archived the source of the running retraction in the background')
  const transcript2 = await chatFlow().innerText()
  check(!transcript2.includes('HOLD-RUNNING-ANCHOR') && !transcript2.includes('WORKING-ON-IT'), 'the running message and its partial reply are gone from the transcript')

  // ---------------------------------------------------------------------
  // Scenario 3: failure paths.
  // ---------------------------------------------------------------------
  stage = 'failure paths: first message'
  await page.locator('button[aria-label="New session"], button[aria-label="New Session"]').first().click()
  await pause(2500)
  await waitComposerReady(page)
  const failureSession = await currentSessionId()
  check(typeof failureSession === 'string' && failureSession !== child2, 'a new session was opened for the failure paths')
  await sendMessage('ONLY-MESSAGE-FIRST question')
  const logsBeforeRefusal = listSessionIds(dshHome).length
  await page.locator('[data-curator-rewind="action"]').first().click()
  const firstError = await waitFor(async () => {
    const text = await page.locator('[data-curator-rewind="error"]').first().innerText().catch(() => '')
    return text.trim() === '' ? undefined : text
  }, 'the first-message refusal notice', 15_000)
  check(/first message/i.test(firstError), 'retracting the first message shows a clear notice')
  check(await currentSessionId() === failureSession, 'the first-message refusal keeps the session selected')
  check((await chatFlow().innerText()).includes('ONLY-MESSAGE-FIRST'), 'the first-message refusal keeps the message in the transcript')
  check(listSessionIds(dshHome).length === logsBeforeRefusal, 'the first-message refusal forks no session')
  check(!archivedIds(dshHome).includes(failureSession), 'the first-message refusal leaves the session active')
  const retryButton = page.locator('[data-curator-rewind="action"]').first()
  check(await retryButton.getAttribute('aria-busy') === null, 'the action leaves its busy state after a refusal')

  stage = 'failure paths: rapid duplicate click'
  const secondReply = await sendMessage('SECOND-IN-FAILSESSION question')
  const dupBefore = listSessionIds(dshHome).length
  const dupButton = page.locator('[data-curator-rewind="action"]').nth(1)
  // Two clicks in one task: the component guard and the Host in-flight guard
  // must leave exactly one retraction standing.
  await dupButton.evaluate((element) => { element.click(); element.click() })
  const failureChild = await waitFor(async () => {
    const id = await currentSessionId()
    return typeof id === 'string' && id !== failureSession ? id : undefined
  }, 'the child created by the duplicate-click retraction', 25_000)
  await waitFor(async () => (await composer().innerText().catch(() => '')).includes('SECOND-IN-FAILSESSION'), 'the duplicate-click draft restore', 15_000)
  await pause(1200)
  const idsAfterDup = listSessionIds(dshHome)
  const forkedChildren = idsAfterDup.filter(id => {
    const log = readSessionLog(dshHome, id)
    return log?.header.origin === 'rewind' && log?.header.parentSession === failureSession
  })
  check(forkedChildren.length === 1 && forkedChildren[0] === failureChild, 'the duplicate click creates exactly one rewind child')
  check(idsAfterDup.length === dupBefore + 1, 'the duplicate click adds exactly one session')
  const dupRestored = await composerState()
  check(dupRestored.text.includes('SECOND-IN-FAILSESSION'), 'the duplicate-click retraction restores the text once')
  await waitFor(async () => archivedIds(dshHome).includes(failureSession), 'the Host to archive the duplicate-click source', 20_000)
  check(archivedIds(dshHome).includes(failureSession), 'the duplicate-click retraction archives the source in the background')

  stage = 'failure paths: unknown message id through the real command'
  const beforeUnknown = listSessionIds(dshHome).length
  const unknownId = '00000000-0000-4000-8000-000000000000'
  const unknownBox = await waitComposerReady(page)
  await unknownBox.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Delete')
  await pause(300)
  await page.keyboard.type(`/curator-rewind ${unknownId}`)
  await pause(800)
  await page.keyboard.press('Enter')
  const unknownDone = await waitFor(async () => {
    const log = readSessionLog(dshHome, failureChild)
    return log?.events.some(event => event.type === 'command/done' && String(event.data.text ?? '').includes('message-not-found'))
  }, 'the unknown-message refusal in the command log', 15_000)
  check(unknownDone, 'an unknown message id is refused with message-not-found')
  await waitIdle()
  await pause(500)
  check(await currentSessionId() === failureChild, 'the unknown-message refusal keeps the session selected')
  check(listSessionIds(dshHome).length === beforeUnknown, 'the unknown-message refusal forks no session')
  check(!archivedIds(dshHome).includes(failureChild), 'the unknown-message refusal leaves the session active')
  const childAfterUnknown = readSessionLog(dshHome, failureChild)
  check(childAfterUnknown.events.some(event => event.type === 'user/message' && event.surfaceOp === 'append' && String(event.data.content?.[0]?.text ?? '').includes('ONLY-MESSAGE-FIRST')), 'the session content is intact after the unknown-message refusal')
  check(parseCommandReceipt(childAfterUnknown)?.text?.includes('message-not-found') === true, 'the refusal is recorded as a command result, not a turn')
  results.evidence.failure = { firstNotice: firstError, unknownId: 'refused in command/done' }

  stage = 'finish'
  results.ok = true
  results.host = runDsh(['--version']).trim()
  results.dshHome = 'throwaway'
  results.profile = 'throwaway'
  results.browser = path.basename(browserPath)
  results.pageErrors = observed.pageErrors
  results.consoleErrors = observed.consoleErrors
  console.log(JSON.stringify(results, null, 2))
} catch (error) {
  const diagnostics = {
    ok: false, stage, message: error instanceof Error ? error.stack ?? error.message : String(error),
    checks: results.checks, evidence: results.evidence, network,
    pageErrors: observed.pageErrors, consoleErrors: observed.consoleErrors,
    hostStdout: hostOut.slice(-3000), hostStderr: hostErr.slice(-3000),
  }
  try {
    mkdirSync(artifactDir, { recursive: true })
    if (page !== undefined) await page.screenshot({ path: path.join(artifactDir, `rewind-failure-${stamp}.png`), fullPage: true }).catch(() => {})
    const reportPath = path.join(artifactDir, `rewind-failure-${stamp}.json`)
    writeFileSync(reportPath, `${JSON.stringify(diagnostics, null, 2)}\n`, 'utf8')
    console.error(`rewind verification failed at stage "${stage}": ${error instanceof Error ? error.message : String(error)}`)
    console.error(`failure report: ${reportPath}`)
  } catch (reportError) {
    console.error('could not write failure diagnostics:', reportError)
  }
  process.exitCode = 1
} finally {
  try { await browser?.close() } catch { /* best-effort */ }
  try { if (host !== undefined) await stopChild(host) } catch { /* best-effort */ }
  try { await mock?.close() } catch { /* best-effort */ }
  for (const dir of [dshHome, baseDir]) {
    if (typeof dir !== 'string') continue
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* temp */ }
  }
  process.exit(process.exitCode ?? 0)
}
