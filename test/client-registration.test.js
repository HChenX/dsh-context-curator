/**
 * Contract test for the browser half: the settings row must be keyed by the
 * bundle's package name plus the row id its patch declares, and the page must
 * bind the Host `curator-settings` namespace. This is the regression guard for
 * the page silently disappearing when the row keeps a subpath specifier.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { CuratorSettings } from '../settings.js'

const clientPath = fileURLToPath(new URL('../client.js', import.meta.url))
const ROW_KEY = '@local/dsh-context-curator#curator-settings'
const NAMESPACE = 'curator-settings'

const FIELDS = {
  thresholdRatio: 0.42,
  thresholdTokens: 400000,
  targetTokens: 120000,
  retainTokens: 24000,
  retainToolResults: 3,
  headroomTokens: 32768,
  maxTokens: 16384,
  minShadowTokens: 40000,
  clearEnabled: false,
  clearAtTokens: 300000,
  minClearTokens: 40000,
  ptcDuplicatePrograms: true,
  ptcMinClearTokens: 2000,
  minResultChars: 200,
  summaryMode: 'curator',
  summaryLanguage: 'auto',
  evidenceMaxTokens: 1500,
  includeFileLedger: true,
  includePtcEvidence: true,
  focusEnabled: true,
  focusMaxChars: 1600,
  includeGoal: true,
  includeTodos: true,
  includeRecentFiles: true,
  includeLastInstruction: true,
  includeResume: true,
  includePtcDispatch: true,
  ptcWindowEvents: 1200,
  protectLastUserMessage: true,
  keepCurrentTurn: false,
}

/** Minimal React the bundle's factory needs: function components expand inline. */
function fakeReact() {
  const createElement = (type, props, ...children) => {
    if (typeof type === 'function') return type({ ...props, children })
    return { type, props, children }
  }
  return {
    createElement,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
  }
}

/** Execute client.js against a stub module loader and return its plugin object. */
function loadPlugin() {
  let registration
  vm.runInNewContext(readFileSync(clientPath, 'utf8'), {
    window: { __ModuleLoader__: { load: (value) => { registration = value } } },
    console,
  })
  assert.equal(registration.id, '@local/dsh-context-curator', 'registration id is the bare package name')
  return registration.factory((specifier) => {
    if (specifier === 'react') return fakeReact()
    throw new Error(`unexpected module request: ${specifier}`)
  })
}

/** A form controller stub that records writes. */
function fakeForm(writes, values = {}) {
  const snapshot = { status: 'ready', value: { ...FIELDS, ...values }, writable: true, revision: 7 }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: (field, value) => { writes.push([field, value]); return Promise.resolve(true) },
    unset: (field) => { writes.push([field, undefined]); return Promise.resolve(true) },
  }
}

/** Minimal Client locale stub: records registration and the summary/unavailable copy. */
function fakeLocale(calls) {
  const dict = {
    summary: '触发阈值、保留量、清理、摘要与焦点卡的实时设置。',
    unavailable: '该设置页暂时不可用：Host 没有提供 curator-settings 命名空间。',
  }
  return {
    register: (...args) => {
      calls.push(['register', ...args])
      return () => {}
    },
    bind: (namespace) => {
      calls.push(['bind', namespace])
      return key => dict[key] ?? key
    },
  }
}

/** Mount the plugin with a stub client context. */
function mount(plugin, form, registrations, localeCalls = []) {
  const effects = []
  const ctx = {
    locale: fakeLocale(localeCalls),
    configForms: {
      get: (namespace) => {
        assert.equal(namespace, NAMESPACE, 'the page binds the row settings namespace')
        return form
      },
      whileServed: (namespaces, register) => {
        assert.deepEqual([...namespaces], [NAMESPACE], 'the page follows the served namespace')
        return register(new Set(namespaces))
      },
    },
    slots: {
      inject: (name, callback) => {
        assert.equal(name, 'plugins.row.config', 'the page occupies the row configuration slot')
        return callback()
      },
      register: (options, component) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
    effect: (factory, label) => {
      effects.push(label)
      return factory()
    },
  }
  plugin.apply(ctx)
  return effects
}

/** Depth-first walk over the fake element tree, flattening child arrays. */
function* walk(node) {
  if (Array.isArray(node)) {
    for (const child of node) yield* walk(child)
    return
  }
  yield node
  if (Array.isArray(node?.children)) yield* walk(node.children)
}

/** Visible text leaves, for warning/error assertions. */
function texts(node) {
  return [...walk(node)].filter(item => typeof item === 'string')
}

test('the page covers exactly the live settings schema', () => {
  assert.deepEqual(
    Object.keys(FIELDS).sort(),
    Object.keys(CuratorSettings.Config.dict).sort(),
    'a settings field added to the Host schema needs a form control',
  )
})

test('the page defaults match the Host schema defaults', () => {
  for (const [key, value] of Object.entries(FIELDS)) {
    const expected = CuratorSettings.Config.dict[key]?.meta?.default
    assert.equal(value, expected, `default drifted for ${key}`)
  }
})

test('the settings page registers the row key the bundle patch declares', () => {
  const plugin = loadPlugin()
  assert.deepEqual([...plugin.inject], ['slots', 'configForms', 'locale'])
  const registrations = []
  mount(plugin, fakeForm([]), registrations)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].options.key, ROW_KEY)
  assert.equal(registrations[0].options.name, 'plugins.row.config')
  assert.equal(typeof registrations[0].component, 'function')
})

test('the summary view stays a one-liner', () => {
  const plugin = loadPlugin()
  const registrations = []
  mount(plugin, fakeForm([]), registrations)
  const summary = registrations[0].component({ view: 'summary' })
  assert.equal(typeof summary, 'string')
  assert.match(summary, /触发阈值/)
})

test('the page renders one control per declared field and writes immediately', () => {
  const plugin = loadPlugin()
  const writes = []
  const registrations = []
  mount(plugin, fakeForm(writes), registrations)
  const tree = registrations[0].component({ view: 'page' })
  const nodes = [...walk(tree)]
  const inputs = nodes.filter((node) => node?.type === 'input')
  const checkboxes = inputs.filter((node) => node.props.type === 'checkbox')
  const numbers = inputs.filter((node) => node.props.type === 'number')
  const selects = nodes.filter((node) => node?.type === 'select')
  assert.equal(checkboxes.length, 13, 'every boolean field renders a checkbox')
  assert.equal(numbers.length, 15, 'every numeric field renders a number input')
  assert.equal(selects.length, 2, 'the summary mode and language render selects')
  assert.deepEqual(
    nodes.filter(node => node?.props?.['data-field'] !== undefined)
      .map(node => node.props['data-field']).sort(),
    Object.keys(FIELDS).sort(),
    'the form covers exactly the settings fields',
  )
  const ratio = numbers.find((node) => node.props.value === '0.42')
  assert.notEqual(ratio, undefined, 'the trigger ratio field renders its value')
  const checkbox = checkboxes.find((node) => node.props.checked === false)
  assert.notEqual(checkbox, undefined)
  checkbox.props.onChange({ target: { checked: true } })
  assert.deepEqual(writes[0][1], true)
})

test('an unavailable namespace renders a diagnostic instead of an empty form', () => {
  const plugin = loadPlugin()
  const form = {
    getSnapshot: () => ({ status: 'unavailable', value: undefined, writable: false }),
    subscribe: () => () => {},
    set: () => Promise.resolve(false),
  }
  const registrations = []
  mount(plugin, form, registrations)
  const tree = registrations[0].component({ view: 'page' })
  assert.match(tree.children[0], /暂时不可用/)
})

test('unsafe settings render a guardrail warning', () => {
  const plugin = loadPlugin()
  const registrations = []
  mount(plugin, fakeForm([], { thresholdTokens: 2000 }), registrations)
  const tree = registrations[0].component({ view: 'page' })
  assert.match(texts(tree).join('\n'), /warning\.thresholdLow/)
})

test('each field exposes a reset control that clears the user override', () => {
  const plugin = loadPlugin()
  const writes = []
  const registrations = []
  mount(plugin, fakeForm(writes), registrations)
  const tree = registrations[0].component({ view: 'page' })
  const button = [...walk(tree)].find(node => (
    node?.type === 'button' && String(node.props?.['aria-label']).startsWith('resetField')
  ))
  assert.notEqual(button, undefined)
  button.props.onClick()
  assert.deepEqual(writes[0], ['thresholdRatio', undefined])
})

test('reset all clears every field override', async () => {
  const plugin = loadPlugin()
  const writes = []
  const registrations = []
  mount(plugin, fakeForm(writes), registrations)
  const tree = registrations[0].component({ view: 'page' })
  const button = [...walk(tree)].find(node => (
    node?.type === 'button' && node.props?.['aria-label'] === 'resetAll'
  ))
  assert.notEqual(button, undefined)
  await button.props.onClick()
  assert.equal(writes.length, Object.keys(FIELDS).length)
  assert.deepEqual(
    new Set(writes.map(([field, value]) => `${field}:${value === undefined ? 'unset' : 'set'}`)),
    new Set(Object.keys(FIELDS).map(field => `${field}:unset`)),
  )
})

test('import applies recognized fields and rejects invalid documents', async () => {
  const plugin = loadPlugin()
  assert.equal(typeof plugin.settingsTransfer.parse, 'function')
  assert.equal(typeof plugin.settingsTransfer.serialize, 'function')

  const writes = []
  const registrations = []
  mount(plugin, fakeForm(writes), registrations)
  const tree = registrations[0].component({ view: 'page' })
  const file = [...walk(tree)].find(node => node?.type === 'input' && node.props?.type === 'file')
  assert.notEqual(file, undefined)
  await file.props.onChange({
    target: {
      files: [{ text: async () => JSON.stringify({ values: { thresholdRatio: 0.3, clearEnabled: true } }) }],
      value: 'selected.json',
    },
  })
  assert.deepEqual(writes, [['thresholdRatio', 0.3], ['clearEnabled', true]])

  const invalidType = plugin.settingsTransfer.parse('{"values":{"thresholdRatio":"0.3"}}')
  assert.equal(invalidType.ok, false)
  assert.equal(invalidType.error.code, 'type')
  const outOfRange = plugin.settingsTransfer.parse('{"values":{"thresholdRatio":2}}')
  assert.equal(outOfRange.ok, false)
  assert.equal(outOfRange.error.code, 'range')
  const empty = plugin.settingsTransfer.parse('{"format":"x","values":{"unknown":1}}')
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'empty')
})

test('export document carries the current values and a stable envelope', () => {
  const plugin = loadPlugin()
  const document = plugin.settingsTransfer.serialize(FIELDS)
  assert.equal(document.format, 'dsh-context-curator/settings')
  assert.equal(document.version, 1)
  assert.equal(document.namespace, 'curator-settings')
  assert.deepEqual({ ...document.values }, FIELDS)
})

test('the page exposes reset-all, export, and import controls', () => {
  const plugin = loadPlugin()
  const registrations = []
  mount(plugin, fakeForm([]), registrations)
  const tree = registrations[0].component({ view: 'page' })
  const nodes = [...walk(tree)]
  const labels = nodes.map(node => node?.props?.['aria-label']).filter(Boolean)
  assert.ok(labels.includes('resetAll'))
  assert.ok(labels.includes('exportJson'))
  assert.ok(labels.includes('applyImport'))
  assert.notEqual(nodes.find(node => node?.type === 'textarea'), undefined)
  assert.notEqual(nodes.find(node => node?.type === 'input' && node.props?.type === 'file'), undefined)
})

test('clear-at-at-or-below-target renders the guardrail warning', () => {
  const plugin = loadPlugin()
  const registrations = []
  mount(plugin, fakeForm([], { targetTokens: 20000, clearAtTokens: 20000, clearEnabled: true }), registrations)
  const tree = registrations[0].component({ view: 'page' })
  assert.match(texts(tree).join('\n'), /warning\.clearAt/)
})

test('the page registers and binds its own locale namespace with both dictionaries', () => {
  const plugin = loadPlugin()
  const localeCalls = []
  mount(plugin, fakeForm([]), [], localeCalls)
  const registration = localeCalls.find(call => call[0] === 'register')
  assert.equal(registration[1], 'dsh-context-curator')
  assert.ok(Object.hasOwn(registration[2], 'en'))
  assert.ok(Object.hasOwn(registration[2], 'zh'))
  assert.ok(localeCalls.some(call => call[0] === 'bind' && call[1] === 'dsh-context-curator'))
})
