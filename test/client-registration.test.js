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
  minResultChars: 200,
  summaryMode: 'curator',
  summaryLanguage: 'auto',
  evidenceMaxTokens: 1500,
  includeFileLedger: true,
  focusEnabled: true,
  focusMaxChars: 1600,
  includeGoal: true,
  includeTodos: true,
  includeRecentFiles: true,
  includeLastInstruction: true,
  includeResume: true,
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
function fakeForm(writes) {
  const snapshot = { status: 'ready', value: { ...FIELDS }, writable: true, revision: 7 }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: (field, value) => { writes.push([field, value]); return Promise.resolve(true) },
  }
}

/** Mount the plugin with a stub client context. */
function mount(plugin, form, registrations) {
  const effects = []
  const ctx = {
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

test('the page covers exactly the live settings schema', () => {
  assert.deepEqual(
    Object.keys(FIELDS).sort(),
    Object.keys(CuratorSettings.Config.dict).sort(),
    'a settings field added to the Host schema needs a form control',
  )
})

test('the settings page registers the row key the bundle patch declares', () => {
  const plugin = loadPlugin()
  assert.deepEqual([...plugin.inject], ['slots', 'configForms'])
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
  assert.equal(checkboxes.length, 10, 'every boolean field renders a checkbox')
  assert.equal(numbers.length, 13, 'every numeric field renders a number input')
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