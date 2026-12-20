#!/usr/bin/env node
/**
 * Real-browser verification of the settings page in a throwaway DSH profile.
 *
 * Playwright Core drives an already-installed Chromium-family browser (Edge on
 * Windows, Chrome/Chromium on Linux). No browser is downloaded here. The test
 * never types into the composer and aborts every non-loopback browser request;
 * only the host's local settings/config APIs are exercised.
 *
 * Waiting is state-driven: a small MutationObserver records role=status/alert
 * messages (including transient ones), modal dismissal only acts on a visible
 * aria-modal dialog and waits for it to disappear, and failures print
 * alerts/statuses, console/page errors, the current URL and host log tails and
 * write a screenshot plus a JSON report under dist/verify-artifacts/.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDocument } from 'yaml'
import { killTimedOutSync, stopChild } from './process.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const tarball = process.argv[2] ?? path.join(root, 'dist', `hchenx-dsh-context-curator-${version}.tgz`)
if (!existsSync(tarball)) throw new Error(`build the tarball first (npm run pack): ${tarball}`)

const artifactDir = path.join(root, 'dist', 'verify-artifacts')
const traceEnabled = process.env.CURATOR_BROWSER_TRACE === '1'
// DSH renders dialogs as a `role=presentation` backdrop around an inner
// `role=dialog[aria-modal=true]` element. Menus also use role=presentation, so
// only the real dialog is treated as a modal.
const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"]:visible'
const MODAL_DISMISS = /^(继续|Continue|关闭|Close|稍后|Not now|Skip|跳过|知道了|Got it)$/i
const pollPause = (ms = 50) => new Promise(resolve => { setTimeout(resolve, ms) })
const normalizeUiText = value => String(value ?? '').replace(/\s+/g, ' ').trim()
const redact = value => String(value ?? '').replace(/([?&]token=)[^\s&"'<>]+/g, '$1<redacted>')

function writeStderr(text) {
  return new Promise(resolve => {
    process.stderr.write(text.endsWith('\n') ? text : `${text}\n`, () => resolve())
  })
}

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
  console.error('No Chromium-family browser found. Set CURATOR_BROWSER_PATH to run browser verification.')
  process.exit(2)
}

const dshHome = mkdtempSync(path.join(os.tmpdir(), 'curator-verify-browser-'))
const profile = 'curator-browser-verify'
const baseEnv = { ...process.env }
for (const key of Object.keys(baseEnv)) {
  if (key.startsWith('DSH_')) delete baseEnv[key]
}
const env = { ...baseEnv, DSH_HOME: dshHome }
const shell = process.platform === 'win32'
const quote = value => `"${String(value).replaceAll('"', '""')}"`

let server
let browser
let activePage
let stage = 'setup'
const observed = {
  pageErrors: [],
  consoleErrors: [],
  consoleWarnings: [],
  externalRequests: [],
  apiRequests: [],
  apiResponses: [],
  failedRequests: [],
  pendingConsoleArgReads: [],
}
const watchedPages = new WeakSet()

function runDsh(args) {
  const command = ['dsh', ...args].map(quote).join(' ')
  const result = spawnSync(shell ? command : 'dsh', shell ? [] : args, {
    encoding: 'utf8', env, shell, windowsHide: true, cwd: root, timeout: 120_000,
  })
  if (result.error) {
    killTimedOutSync(result)
    throw result.error
  }
  if (result.status !== 0) throw new Error(`dsh ${args.join(' ')} failed: ${(result.stderr || result.stdout).slice(-1200)}`)
  return result.stdout
}

async function startServer() {
  const args = ['--profile', profile, '--port', '0', '--no-open']
  const child = spawn(shell ? ['dsh', ...args].map(quote).join(' ') : 'dsh', shell ? [] : args, {
    cwd: root, env, shell, windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let errors = ''
  child.stdout.on('data', chunk => { output += String(chunk) })
  child.stderr.on('data', chunk => { errors += String(chunk) })
  const deadline = Date.now() + 40_000
  try {
    while (Date.now() < deadline) {
      const match = output.match(/https?:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)
      if (match) return { child, url: match[0], output: () => output, errors: () => errors }
      if (child.exitCode !== null) break
      await pollPause(100)
    }
    throw new Error(`server did not become ready: ${redact(errors || output).slice(-1600)}`)
  } catch (error) {
    const stopped = await stopChild(child).catch(() => false)
    if (!stopped) error.message += `; host child ${child.pid} did not exit after tree termination`
    throw error
  }
}

function sectionConfig() {
  const file = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml')
  const rows = parseDocument(readFileSync(file, 'utf8')).toJS()
  const row = Array.isArray(rows) ? rows.find(item => item?.id === 'curator-runtime') : undefined
  return { file, config: row?.config ?? {} }
}

function check(condition, message) {
  if (!condition) throw new Error(`browser verification failed: ${message}`)
}

async function waitForConfig(predicate, message, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      last = sectionConfig().config
      if (predicate(last)) return last
    } catch { /* patch may be mid-rename */ }
    await pollPause(100)
  }
  throw new Error(`browser verification failed: ${message}; last config=${JSON.stringify(last ?? null).slice(0, 800)}`)
}

async function stableFile(file, quietMs = 250, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  let last
  let unchangedSince = 0
  while (Date.now() < deadline) {
    let current
    try { current = readFileSync(file, 'utf8') } catch { current = undefined }
    if (current !== undefined) {
      if (current === last) {
        if (Date.now() - unchangedSince >= quietMs) return current
      } else {
        last = current
        unchangedSince = Date.now()
      }
    }
    await pollPause(50)
  }
  if (last === undefined) throw new Error(`settings file did not become readable: ${file}`)
  return last
}

/** Poll the rendered value of an input until it matches the expected UI state. */
async function waitForValue(locator, expected, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  let last
  let lastError
  while (Date.now() < deadline) {
    try {
      last = await locator.inputValue({ timeout: 1_000 })
      lastError = undefined
      if (last === expected) return last
    } catch (error) {
      lastError = error
    }
    await pollPause(50)
  }
  throw new Error(`browser verification failed: ${message}; expected=${JSON.stringify(expected)} actual=${JSON.stringify(last)}${lastError ? `; ${String(lastError.message).split('\n')[0]}` : ''}`)
}

/**
 * Installed into every document before the app boots. Curator shows its
 * success/error message as role=status / role=alert inside the settings form;
 * a config-triggered re-render can replace that node almost immediately, so the
 * verifier records every distinct message the UI actually rendered instead of
 * sampling only the DOM that happens to survive. No app state is touched.
 */
function installUiRecorder() {
  const KEY = '__curatorVerifyUiRecorder'
  if (globalThis[KEY] !== undefined) return
  const state = { nextSeq: 1, entries: [] }
  globalThis[KEY] = state
  const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim()
  const seen = new WeakMap()
  const record = (kind, node) => {
    const text = normalize(node.textContent)
    const previous = seen.get(node)
    if (previous !== undefined && previous.kind === kind && previous.text === text) return
    seen.set(node, { kind, text })
    if (text.length === 0) return
    state.entries.push({ seq: state.nextSeq, kind, text, at: Date.now() })
    state.nextSeq += 1
    if (state.entries.length > 400) state.entries.splice(0, state.entries.length - 400)
  }
  const scan = () => {
    for (const kind of ['status', 'alert']) {
      for (const node of document.querySelectorAll(`[role="${kind}"]`)) record(kind, node)
    }
  }
  new MutationObserver(scan).observe(document.documentElement ?? document, {
    childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['role'],
  })
  scan()
}

async function readUiRecorder(page) {
  return page.evaluate(() => {
    const recorder = window.__curatorVerifyUiRecorder
    const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim()
    const live = { status: [], alert: [] }
    for (const kind of ['status', 'alert']) {
      live[kind] = [...document.querySelectorAll(`[role="${kind}"]`)]
        .map(node => normalize(node.textContent)).filter(text => text.length > 0)
    }
    return {
      installed: recorder !== undefined,
      nextSeq: recorder?.nextSeq ?? 0,
      entries: recorder?.entries.map(entry => ({ ...entry })) ?? [],
      live,
    }
  }).catch(error => ({
    installed: false, nextSeq: 0, entries: [], live: { status: [], alert: [] }, readError: String(error),
  }))
}

/** Watermark for the next UI message plus the texts that were already live. */
async function markUi(page) {
  let state = await readUiRecorder(page)
  if (!state.installed) {
    await page.evaluate(installUiRecorder).catch(() => {})
    state = await readUiRecorder(page)
  }
  return { seq: state.nextSeq, live: { status: [...state.live.status], alert: [...state.live.alert] } }
}

/**
 * Wait for a role=status/alert message produced after the watermark. A message
 * recorded after the watermark counts even when a re-render already removed it;
 * a still-live message only counts when it was not already on screen at the
 * watermark (so a stale success message can never satisfy a new action).
 */
async function waitForNewRoleMessage(page, kind, pattern, mark, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    const state = await readUiRecorder(page)
    last = state
    const recorded = state.entries.find(entry => entry.seq > mark.seq && entry.kind === kind && pattern.test(entry.text))
    if (recorded !== undefined) {
      if (traceEnabled) {
        const now = await readUiRecorder(page).catch(() => undefined)
        console.error(`[verify-browser] trace ${label}:`, JSON.stringify({ matched: recorded, liveNow: now?.live }))
      }
      return recorded
    }
    const live = state.live[kind].find(text => pattern.test(text) && !mark.live[kind].includes(text))
    if (live !== undefined) {
      if (traceEnabled) console.error(`[verify-browser] trace ${label}:`, JSON.stringify({ matched: live, liveOnly: true }))
      return { seq: mark.seq + 1, kind, text: live, at: Date.now(), liveOnly: true }
    }
    await pollPause(50)
  }
  const recent = (last?.entries ?? []).slice(-12)
    .map(entry => `#${entry.seq} ${entry.kind}: ${entry.text}`).join(' | ')
  throw new Error(`browser verification failed: timed out after ${timeoutMs}ms waiting for ${label}; `
    + `live alerts=${JSON.stringify(last?.live.alert ?? [])} statuses=${JSON.stringify(last?.live.status ?? [])}; `
    + `recent UI messages=${recent || 'none'}`)
}

async function uiDiagnosticSnapshot(page) {
  return page.evaluate(() => {
    const text = value => String(value ?? '').replace(/\s+/g, ' ').trim()
    const visible = node => {
      const rect = node.getBoundingClientRect()
      const style = getComputedStyle(node)
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
    }
    const recorder = window.__curatorVerifyUiRecorder
    const textarea = document.querySelector('textarea')
    return {
      url: location.href.replace(/([?&]token=)[^&]+/, '$1<redacted>'),
      title: document.title,
      statuses: [...document.querySelectorAll('[role="status"]')].filter(visible).map(node => text(node.textContent)),
      alerts: [...document.querySelectorAll('[role="alert"]')].filter(visible).map(node => text(node.textContent)),
      modalDialogs: [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].filter(visible)
        .map(node => text(node.textContent).slice(0, 400)),
      presentationElements: [...document.querySelectorAll('[role="presentation"]')].filter(visible).length,
      textarea: textarea === null ? null : {
        valueLength: textarea.value.length, disabled: textarea.disabled, readOnly: textarea.readOnly,
      },
      inputs: [...document.querySelectorAll('[data-field] input, input[id^="curator-field-"]')].map(element => ({
        id: element.id || element.closest('[data-field]')?.getAttribute('data-field') || '',
        value: element.value,
        disabled: element.disabled,
      })),
      recentUiEvents: recorder === undefined ? [] : recorder.entries.slice(-25)
        .map(entry => ({ seq: entry.seq, kind: entry.kind, text: entry.text })),
      visibleTextTail: text(document.body?.innerText ?? '').slice(-1500),
    }
  })
}

async function traceUi(page, label) {
  if (!traceEnabled) return
  const snapshot = await uiDiagnosticSnapshot(page).catch(error => ({ error: String(error) }))
  console.error(`[verify-browser] trace ${label}:`, JSON.stringify({
    url: snapshot.url,
    statuses: snapshot.statuses,
    alerts: snapshot.alerts,
    modalDialogs: snapshot.modalDialogs,
    presentationElements: snapshot.presentationElements,
    recentUiEvents: snapshot.recentUiEvents?.slice(-6),
  }))
}

async function describeConsoleArg(handle) {
  try {
    return await handle.evaluate(value => {
      if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`
      if (typeof value === 'string') return value
      if (value === null || typeof value !== 'object') return String(value)
      try { return JSON.stringify(value) } catch { return Object.prototype.toString.call(value) }
    })
  } catch {
    try { return String(handle) } catch { return '<unserializable>' }
  }
}

function formatConsoleError(entry) {
  const location = entry.location?.url ? ` (${entry.location.url}:${entry.location.lineNumber}:${entry.location.columnNumber})` : ''
  const args = Array.isArray(entry.args) && entry.args.length > 0 ? ` args=${JSON.stringify(entry.args)}` : ''
  return `${entry.text}${location}${args}`
}

async function watchPage(page) {
  if (watchedPages.has(page)) return
  watchedPages.add(page)
  page.on('pageerror', error => observed.pageErrors.push({ message: error.message, stack: error.stack ?? '' }))
  page.on('console', message => {
    if (message.type() === 'error') {
      const entry = { type: 'console.error', text: message.text(), location: message.location(), args: [] }
      observed.consoleErrors.push(entry)
      const pending = Promise.all(message.args().map(describeConsoleArg))
        .then(values => { entry.args = values })
        .catch(() => {})
      observed.pendingConsoleArgReads.push(pending)
    } else if (message.type() === 'warning') {
      observed.consoleWarnings.push(message.text())
    }
  })
  page.on('requestfailed', request => {
    observed.failedRequests.push({
      method: request.method(), url: redact(request.url()), error: request.failure()?.errorText ?? 'unknown',
    })
  })
  page.on('response', response => {
    let url
    try { url = new URL(response.url()) } catch { return }
    if (!url.pathname.startsWith('/api/')) return
    const entry = { method: response.request().method(), path: url.pathname, status: response.status() }
    observed.apiResponses.push(entry)
    if (url.pathname.includes('settings')) {
      response.text().then(body => { entry.body = redact(body).slice(0, 1200) }).catch(() => {})
    }
  })
  page.on('request', request => {
    let url
    try { url = new URL(request.url()) } catch { return }
    if (url.pathname.startsWith('/api/')) observed.apiRequests.push(url.pathname)
  })
}

async function guardContext(context) {
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return route.continue()
    observed.externalRequests.push(route.request().url())
    return route.abort()
  })
  await context.addInitScript(installUiRecorder)
  context.on('page', page => { watchPage(page) })
}

async function visibleModalSnapshot(page) {
  return page.locator(MODAL_SELECTOR).evaluateAll(nodes => nodes
    .map(node => String(node.innerText ?? node.textContent ?? '').replace(/\s+/g, ' ').trim())
    .join('\u0000'))
}

async function waitForModalChange(page, before, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await visibleModalSnapshot(page) !== before) return true
    await pollPause(50)
  }
  return false
}

/**
 * Close only modal dialogs that are visibly open right now. A dialog is first
 * offered its explicit Continue/Close-style button, then Escape only while it
 * is still on screen; each dismissal waits for the visible dialog count to
 * drop. With no visible modal this is a no-op and never sends Escape.
 */
async function dismissModals(page) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const modals = page.locator(MODAL_SELECTOR)
    const before = await modals.count()
    if (before === 0) return false
    const beforeSnapshot = await visibleModalSnapshot(page)
    const modal = modals.last()
    const dismiss = modal.getByRole('button', { name: MODAL_DISMISS })
    let closed = false
    let clickError
    let clicked = false
    if (await dismiss.count() > 0) {
      const candidate = dismiss.last()
      try {
        await candidate.waitFor({ state: 'visible', timeout: 5_000 })
        // Let Playwright's actionability checks wait for an initially
        // disabled Continue button while the fresh profile is still loading.
        await candidate.click({ timeout: 20_000 })
        clicked = true
      } catch (error) {
        clickError = error
      }
    }
    if (clicked) {
      // A dialog may be replaced by the next onboarding step without the
      // visible count changing. Snapshot text detects either close or
      // replacement; the next iteration handles the new dialog.
      closed = await waitForModalChange(page, beforeSnapshot, 8_000)
    }
    if (!closed && await modals.count() > 0) {
      // Escape is sent once, only while an actual visible modal still exists.
      await page.keyboard.press('Escape')
      closed = await waitForModalChange(page, beforeSnapshot, 4_000)
    }
    if (closed) continue
    if (await modals.count() === 0) return true
    const remaining = await modals.count()
    if (remaining === 0) return true
    const text = await modal.innerText().catch(() => '')
    const buttons = await modal.getByRole('button').allTextContents().catch(() => [])
    throw new Error(
      `browser verification failed: a visible modal dialog did not close (${remaining} remaining): `
      + `${normalizeUiText(text).slice(0, 300)}; buttons=${JSON.stringify(buttons)}`
      + (clickError === undefined
        ? ''
        : `; dismissClickError=${normalizeUiText(clickError.message).slice(0, 400)}`),
    )
  }
  const remaining = await page.locator(MODAL_SELECTOR).count()
  if (remaining === 0) return true
  if (remaining > 0) {
    const text = await page.locator(MODAL_SELECTOR).last().innerText().catch(() => '')
    throw new Error(`browser verification failed: ${remaining} visible modal dialog(s) remained open: ${normalizeUiText(text).slice(0, 300)}`)
  }
  return true
}

async function openCurator(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 40_000 })
  const plugins = page.getByRole('button', { name: /^(插件|Plugins)$/ })
  await plugins.first().waitFor({ timeout: 25_000 })
  // A fresh Linux profile opens with the Preview Notice modal over the app,
  // which makes the otherwise visible Plugins button inert. Dismiss visible
  // modals before clicking, and retry if another one appears during startup.
  let pluginsOpened = false
  let pluginsError
  for (let attempt = 0; attempt < 4 && !pluginsOpened; attempt += 1) {
    await dismissModals(page)
    await traceUi(page, `plugins attempt ${attempt + 1}`)
    try {
      await plugins.first().click({ timeout: 6_000 })
      pluginsOpened = true
    } catch (error) {
      pluginsError = error
      await dismissModals(page)
    }
  }
  if (!pluginsOpened) throw pluginsError ?? new Error('browser verification failed: could not open the Plugins page')
  const card = page.getByRole('button', { name: /查看.*上下文管理员|View.*Context curator/i })
  await card.first().waitFor({ timeout: 50_000 })
  const continueButton = page.getByRole('button', { name: /^(继续|Continue)$/ })
  if (await continueButton.count() > 0 && await continueButton.first().isVisible().catch(() => false)) {
    await continueButton.first().click()
  }
  let opened = false
  let lastError
  for (let attempt = 0; attempt < 4 && !opened; attempt += 1) {
    await dismissModals(page)
    await traceUi(page, `open attempt ${attempt + 1}`)
    try {
      await card.first().click({ timeout: 6_000 })
      opened = true
    } catch (error) {
      // A dialog can become visible between the pre-check and the click. Close
      // only what is really visible, then retry the same user action; the
      // locator's own actionability wait handles the remaining transition.
      lastError = error
    }
  }
  if (!opened) throw lastError ?? new Error('browser verification failed: could not open the Context curator settings page')
  await page.locator('[data-field="triggerPercent"] input').waitFor({ timeout: 15_000 })
  // The fresh profile may show an unrelated sign-in/preview dialog over the
  // settings form. Dismiss it only if it is actually visible.
  await dismissModals(page)
  // The rewind row is a subpath plugin: it must show its own name and
  // introduction in the bundle row list, not fall back to its module id.
  await page.getByText('Message retraction', { exact: true }).first().waitFor({ state: 'visible', timeout: 20_000 })
  await page.getByText(/Retract a message you sent:/).first().waitFor({ state: 'visible', timeout: 20_000 })
  await traceUi(page, 'curator opened')
}

async function fillStable(page, locator, value) {
  let lastError
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await dismissModals(page)
    try {
      await locator.waitFor({ state: 'visible', timeout: 8_000 })
      await locator.fill(value, { timeout: 8_000 })
      return
    } catch (error) {
      lastError = error
      await dismissModals(page)
    }
  }
  throw lastError
}

/**
 * Fill the import box and click Apply import. Returns a UI watermark taken
 * immediately before the click so the caller can wait for a message that
 * belongs to this action and not to an earlier one still on screen.
 */
async function applyImport(page, value) {
  await dismissModals(page)
  const textarea = page.locator('textarea').first()
  await textarea.waitFor({ state: 'attached', timeout: 10_000 })
  await textarea.evaluate(element => {
    const details = element.closest('details')
    if (details) details.open = true
  })
  await dismissModals(page)
  await traceUi(page, 'before filling import box')
  await fillStable(page, textarea, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  await dismissModals(page)
  const applyButton = page.getByRole('button', { name: /^(应用导入|Apply import)$/ })
  await applyButton.waitFor({ state: 'visible', timeout: 10_000 })
  await traceUi(page, 'before apply import click')
  const mark = await markUi(page)
  let lastError
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await dismissModals(page)
    try {
      await applyButton.click({ timeout: 5_000 })
      return mark
    } catch (error) {
      lastError = error
      await pollPause(200)
    }
  }
  throw lastError ?? new Error('browser verification failed: could not apply import')
}

async function collectFailureDiagnostics(error) {
  await Promise.allSettled(observed.pendingConsoleArgReads)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const diagnostics = {
    ok: false,
    stage,
    timestamp: new Date().toISOString(),
    error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) },
    browser: { url: null, title: null, ui: null },
    pageErrors: observed.pageErrors,
    consoleErrors: observed.consoleErrors,
    consoleWarnings: observed.consoleWarnings,
    externalRequests: observed.externalRequests,
    apiRequests: observed.apiRequests,
    apiResponses: observed.apiResponses,
    failedRequests: observed.failedRequests,
    server: null,
    config: null,
    artifacts: { screenshot: null, report: null, directory: artifactDir },
    artifactErrors: [],
  }
  try {
    const pages = browser ? browser.contexts().flatMap(context => context.pages()) : []
    const page = activePage && !activePage.isClosed() ? activePage : pages.reverse().find(candidate => !candidate.isClosed())
    if (page) {
      diagnostics.browser.url = redact(page.url())
      try { diagnostics.browser.title = await page.title() } catch (titleError) {
        diagnostics.artifactErrors.push(`title: ${titleError.message}`)
      }
      try { diagnostics.browser.ui = await uiDiagnosticSnapshot(page) } catch (snapshotError) {
        diagnostics.artifactErrors.push(`ui snapshot: ${snapshotError.message}`)
      }
      try {
        mkdirSync(artifactDir, { recursive: true })
        const screenshotPath = path.join(artifactDir, `verify-browser-failure-${stamp}.png`)
        await page.screenshot({ path: screenshotPath, fullPage: true, timeout: 20_000 })
        diagnostics.artifacts.screenshot = screenshotPath
      } catch (screenshotError) {
        diagnostics.artifactErrors.push(`screenshot: ${screenshotError.message}`)
      }
    } else {
      diagnostics.artifactErrors.push('no live browser page was available for a screenshot')
    }
  } catch (browserError) {
    diagnostics.artifactErrors.push(`browser diagnostics: ${browserError.message}`)
  }
  if (server) {
    diagnostics.server = {
      pid: server.child.pid,
      exitCode: server.child.exitCode,
      stdoutTail: redact(server.output()).slice(-5000),
      stderrTail: redact(server.errors()).slice(-5000),
    }
  } else {
    diagnostics.server = { note: 'host server was not running at failure time' }
  }
  try {
    diagnostics.config = sectionConfig().config
  } catch (configError) {
    diagnostics.config = { error: configError.message }
  }
  try {
    mkdirSync(artifactDir, { recursive: true })
    const reportPath = path.join(artifactDir, `verify-browser-failure-${stamp}.json`)
    writeFileSync(reportPath, `${JSON.stringify(diagnostics, null, 2)}\n`, 'utf8')
    diagnostics.artifacts.report = reportPath
  } catch (reportError) {
    diagnostics.artifactErrors.push(`report: ${reportError.message}`)
  }
  return diagnostics
}

try {
  stage = 'install throwaway profile'
  // Report the release that actually serves as the host, not a hardcoded pin.
  const hostVersion = runDsh(['--version']).trim()
  runDsh(['--profile', profile, '--from-default-profile', 'web', '--dump-config'])
  runDsh(['plugin', '--profile', profile, 'add', `file:${path.resolve(tarball)}`])
  const manualLayer = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml')
  check(Array.isArray(parseDocument(readFileSync(manualLayer, 'utf8')).toJS())
    && parseDocument(readFileSync(manualLayer, 'utf8')).toJS().length === 0,
  'throwaway profile user layer was not empty before settings writes')

  stage = 'start host server and browser'
  server = await startServer()
  const { chromium } = await import('playwright-core')
  browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--no-sandbox'] })
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, acceptDownloads: true, locale: 'en-US' })
  await guardContext(context)
  const page = await context.newPage()
  watchPage(page)
  activePage = page

  stage = 'open curator settings page'
  await openCurator(page, server.url)
  const triggerInput = page.locator('[data-field="triggerPercent"] input')
  await waitForValue(triggerInput, '20', 'default trigger is not 20 before changes', 8_000)
  await waitForValue(page.locator('[data-field="targetPercent"] input'), '12', 'default target is not 12 before changes', 8_000)

  // 1. Atomic multi-field import including a per-model policy, with no summary route.
  stage = 'atomic multi-field import'
  const policy = [{
    provider: 'test-route', model: 'test-model',
    triggerPercent: 60, targetPercent: 20, retainPercent: 5, minShadowPercent: 8,
  }]
  let importMark = await applyImport(page, {
    format: 'dsh-context-curator/settings', version: 1, namespace: 'curator-runtime',
    values: {
      triggerPercent: 60, targetPercent: 24, retainPercent: 6, minShadowPercent: 8,
      modelPolicies: policy,
    },
  })
  await waitForNewRoleMessage(page, 'status', /已导入|Applied/, importMark, 'import success status')
  let saved = await waitForConfig(config => config.triggerPercent === 60
    && config.targetPercent === 24 && config.retainPercent === 6 && config.minShadowPercent === 8,
  'imported settings were not persisted together')
  check(saved.triggerPercent === 60 && saved.targetPercent === 24, 'imported budget factors were not persisted')
  check(saved.retainPercent === 6 && saved.minShadowPercent === 8, 'imported retention or minimum span was not persisted')
  check(!('summarizationProvider' in saved) && !('summarizationModel' in saved),
    'removed summary route fields were persisted')
  check(Array.isArray(saved.modelPolicies) && saved.modelPolicies.length === 1, 'model policy was not persisted')
  check(await page.locator('#curator-field-summarizationProvider').count() === 0
    && await page.locator('#curator-field-summarizationModel').count() === 0,
  'removed summary route controls are still rendered')
  await waitForValue(triggerInput, '60', 'settings form did not render the imported value')
  const alertsAfterValidImport = await page.getByRole('alert').allTextContents()
  check(alertsAfterValidImport.length === 0,
    `valid import displayed an unexpected alert: ${alertsAfterValidImport.join(' | ')}`)

  // 2. Illegal relations and removed summary-route fields must be rejected without file changes.
  stage = 'illegal percentage relation import'
  await stableFile(manualLayer)
  const beforeInvalid = JSON.stringify(sectionConfig().config)
  importMark = await applyImport(page, { values: { triggerPercent: 20, targetPercent: 24 } })
  await waitForNewRoleMessage(page, 'alert', /目标|target/i, importMark, 'illegal percentage relation alert')
  await stableFile(manualLayer)
  check(JSON.stringify(sectionConfig().config) === beforeInvalid, 'illegal percentage relation was persisted')

  stage = 'removed summary route import'
  importMark = await applyImport(page, { values: { summarizationProvider: 'provider-only', summarizationModel: '' } })
  await waitForNewRoleMessage(page, 'alert', /no recognized|没有识别/i, importMark, 'removed summary route alert')
  await stableFile(manualLayer)
  check(JSON.stringify(sectionConfig().config) === beforeInvalid, 'removed summary route fields were persisted')
  check(await triggerInput.inputValue() === '60', 'rejected imports changed the rendered percentage')

  stage = 'illegal span relation import'
  importMark = await applyImport(page, { values: { triggerPercent: 60, targetPercent: 55, retainPercent: 6, minShadowPercent: 8 } })
  await waitForNewRoleMessage(page, 'alert', /minShadow|Smallest span|最小整理/i, importMark, 'illegal span relation alert')
  await stableFile(manualLayer)
  check(JSON.stringify(sectionConfig().config) === beforeInvalid, 'illegal span relation was persisted')
  check(await triggerInput.inputValue() === '60', 'rejected span import changed the rendered percentage')

  // 3. A direct numeric edit still persists through the ordinary field path.
  stage = 'direct numeric field write'
  await dismissModals(page)
  const targetInput = page.locator('[data-field="targetPercent"] input')
  await fillStable(page, targetInput, '25')
  await targetInput.press('Enter')
  saved = await waitForConfig(config => config.targetPercent === 25, 'direct targetPercent write did not persist')
  check(saved.targetPercent === 25, 'direct targetPercent write did not persist')
  // form.set resolves after the host accepts it; allow the config controller
  // to publish the new snapshot to the form before exporting that snapshot.
  await pollPause(4_000)

  // 4. Export is versioned; modifying and importing an export applies as one mutation and survives reload.
  stage = 'export settings JSON'
  await dismissModals(page)
  const downloadPromise = page.waitForEvent('download', { timeout: 15_000 })
  await page.getByRole('button', { name: /^(导出 JSON|Export JSON)$/ }).click()
  const download = await downloadPromise
  const exportPath = await download.path()
  check(exportPath !== null, 'browser did not provide the exported file')
  const exported = JSON.parse(readFileSync(exportPath, 'utf8'))
  check(exported.format === 'dsh-context-curator/settings' && exported.version === 1
    && exported.namespace === 'curator-runtime', 'exported JSON has the wrong envelope')
  check(exported.values.triggerPercent === 60 && exported.values.targetPercent === 25
    && exported.values.retainPercent === 6 && exported.values.minShadowPercent === 8,
  `exported values do not match the saved settings: ${JSON.stringify(exported.values)}`)
  check(!('summarizationProvider' in exported.values) && !('summarizationModel' in exported.values),
    'exported values still contain the removed summary route')

  stage = 'import modified export'
  exported.values.triggerPercent = 56
  importMark = await applyImport(page, exported)
  await waitForNewRoleMessage(page, 'status', /已导入|Applied/, importMark, 'exported settings import status')
  saved = await waitForConfig(config => config.triggerPercent === 56
    && config.targetPercent === 25,
  're-imported export did not persist atomically')
  check(saved.triggerPercent === 56 && saved.targetPercent === 25, 're-imported export did not persist atomically')

  // Reload the authenticated page against the same host and reopen the page.
  stage = 'page reload persistence'
  await openCurator(page, server.url)
  await waitForValue(page.locator('[data-field="triggerPercent"] input'), '56', 'reloaded page lost triggerPercent')
  await waitForValue(page.locator('[data-field="targetPercent"] input'), '25', 'reloaded page lost targetPercent')
  check(await page.locator('#curator-field-summarizationProvider').count() === 0
    && await page.locator('#curator-field-summarizationModel').count() === 0,
  'reloaded page still renders removed summary route controls')

  // 5. Restart the real host with the same throwaway profile and verify persistence from disk.
  stage = 'restart host and verify persistence'
  await browser.close()
  browser = undefined
  const stopped = await stopChild(server.child)
  check(stopped, 'host child did not exit before restart')
  server = undefined
  server = await startServer()
  browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--no-sandbox'] })
  const restartedContext = await browser.newContext({ viewport: { width: 1440, height: 1100 }, locale: 'en-US' })
  await guardContext(restartedContext)
  const restartedPage = await restartedContext.newPage()
  watchPage(restartedPage)
  activePage = restartedPage
  await openCurator(restartedPage, server.url)
  await waitForValue(restartedPage.locator('[data-field="triggerPercent"] input'), '56', 'triggerPercent did not survive host restart')
  await waitForValue(restartedPage.locator('[data-field="targetPercent"] input'), '25', 'targetPercent did not survive host restart')
  saved = sectionConfig().config
  check(saved.triggerPercent === 56 && saved.targetPercent === 25
    && saved.retainPercent === 6 && saved.minShadowPercent === 8,
  'persisted patch after restart does not match the browser')

  stage = 'final invariants'
  check(observed.pageErrors.length === 0, `browser page errors: ${observed.pageErrors.map(error => error.message).join('; ')}`)
  check(observed.consoleErrors.length === 0, `browser console errors: ${observed.consoleErrors.map(formatConsoleError).join('; ')}`)
  check(observed.externalRequests.length === 0, `unexpected external browser requests: ${observed.externalRequests.join(', ')}`)
  check(observed.apiRequests.includes('/api/settings/describe'), 'settings page never called the host settings API')

  console.log(JSON.stringify({
    ok: true,
    host: `@deepseek-ai/dsh@${hostVersion}`,
    dshHome: 'throwaway',
    profile: 'throwaway',
    browser: path.basename(browserPath),
    modelRequests: 0,
    externalBrowserRequests: observed.externalRequests.length,
    browserErrors: observed.pageErrors.length,
    consoleErrors: observed.consoleErrors.length,
    checks: {
      importedAtomicMultiField: true,
      illegalBudgetRelationRejectedWithoutPersistence: true,
      removedSummaryRouteRejectedWithoutPersistence: true,
      illegalSpanRelationRejectedWithoutPersistence: true,
      removedSummaryRouteControlsAbsent: true,
      directFieldWritePersisted: true,
      exportEnvelope: { format: exported.format, version: exported.version, namespace: exported.namespace },
      exportedImportRoundTrip: true,
      pageReloadPersistence: true,
      hostRestartPersistence: true,
      finalValues: {
        triggerPercent: saved.triggerPercent,
        targetPercent: saved.targetPercent,
        retainPercent: saved.retainPercent,
        minShadowPercent: saved.minShadowPercent,
        modelPolicies: Array.isArray(saved.modelPolicies) ? saved.modelPolicies.length : 0,
      },
    },
  }, null, 2))
} catch (error) {
  const diagnostics = await collectFailureDiagnostics(error)
  const lines = [
    error instanceof Error ? (error.stack ?? error.message) : String(error),
    '--- verify-browser failure diagnostics (JSON) ---',
    JSON.stringify(diagnostics, null, 2),
  ]
  if (diagnostics.artifacts.screenshot) lines.push(`failure screenshot: ${diagnostics.artifacts.screenshot}`)
  if (diagnostics.artifacts.report) lines.push(`failure diagnostics report: ${diagnostics.artifacts.report}`)
  await writeStderr(lines.join('\n'))
  process.exitCode = 1
} finally {
  const cleanupProblems = []
  try { await browser?.close() } catch (error) {
    cleanupProblems.push(`browser close: ${error instanceof Error ? error.message : String(error)}`)
  }
  browser = undefined
  if (server) {
    const stopped = await stopChild(server.child).catch(error => {
      cleanupProblems.push(`host child ${server.child.pid}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    })
    if (!stopped) cleanupProblems.push(`host child ${server.child.pid} did not exit after tree termination`)
    server = undefined
  }
  if (process.env.CURATOR_KEEP_TEMP === '1') {
    console.error(`kept throwaway DSH_HOME: ${dshHome}`)
  } else {
    let removalError
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        rmSync(dshHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
        removalError = undefined
        break
      } catch (error) {
        removalError = error
      }
      await pollPause(300)
    }
    if (removalError !== undefined || existsSync(dshHome)) {
      cleanupProblems.push(`could not remove throwaway DSH_HOME ${dshHome}: ${removalError?.message ?? 'still exists'}`)
    }
  }
  if (cleanupProblems.length > 0) {
    console.error(`browser verification cleanup failed:\n${cleanupProblems.join('\n')}`)
    process.exitCode = 1
  }
}
process.exit(process.exitCode ?? 0)
