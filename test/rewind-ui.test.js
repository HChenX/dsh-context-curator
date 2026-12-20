/**
 * Client-side coverage for message retraction ("rewind"): text-to-draft
 * reconstruction (quotes, reference chips, plain text), the client flow over
 * fake conversation services, and the action button's pending/failure states
 * with the tiny React hook runtime used by the other UI tests.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const clientDefinitions = []
globalThis.window = { __ModuleLoader__: { load(definition) { clientDefinitions.push(definition) } } }
await import('../src/ui/client.js')
const clientDefinition = clientDefinitions.find(definition => definition.id === '@hchenx/dsh-context-curator')
assert.ok(clientDefinition, 'client module must register its module-loader definition')

// A tiny React hook runtime mirroring the hook contracts the button uses.
function createMiniReact() {
  const instances = new Map()
  let current = null
  let rootNode = null
  let tree = null
  let pendingEffects = []
  let dirty = false
  let rendering = false
  let scheduled = false

  function instanceFor(key) {
    let instance = instances.get(key)
    if (instance === undefined) {
      instance = { hooks: [], key, index: 0 }
      instances.set(key, instance)
    }
    instance.index = 0
    return instance
  }

  function changed(previous, next) {
    if (previous === undefined || next === undefined) return true
    if (previous.length !== next.length) return true
    for (let index = 0; index < previous.length; index += 1) {
      if (!Object.is(previous[index], next[index])) return true
    }
    return false
  }

  function slot(factory) {
    const instance = current
    const index = instance.index
    instance.index += 1
    if (instance.hooks.length <= index) instance.hooks.push(factory())
    return instance.hooks[index]
  }

  function schedule() {
    dirty = true
    if (rendering || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      flush()
    })
  }

  function flush() {
    if (rendering) {
      dirty = true
      return
    }
    rendering = true
    try {
      do {
        dirty = false
        pendingEffects = []
        tree = renderNode(rootNode, 'root')
        while (pendingEffects.length > 0) {
          const batch = pendingEffects
          pendingEffects = []
          for (const effect of batch) {
            if (typeof effect.hook.cleanup === 'function') effect.hook.cleanup()
            effect.hook.cleanup = effect.fn()
          }
        }
      } while (dirty)
    } finally {
      rendering = false
    }
  }

  function renderNode(node, keyPath) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) {
      const out = []
      for (let index = 0; index < node.length; index += 1) {
        const rendered = renderNode(node[index], `${keyPath}.${index}`)
        if (Array.isArray(rendered)) out.push(...rendered)
        else if (rendered !== null) out.push(rendered)
      }
      return out
    }
    if (typeof node.type === 'function') {
      const name = node.type.name || 'Anonymous'
      const key = `${keyPath}>${name}`
      const instance = instanceFor(key)
      const previous = current
      current = instance
      let output
      try {
        output = node.type(node.props, node.children)
      } finally {
        current = previous
      }
      if (output === null || output === undefined) return null
      return renderNode(output, key)
    }
    const children = []
    for (let index = 0; index < (node.children ?? []).length; index += 1) {
      const rendered = renderNode(node.children[index], `${keyPath}/${index}`)
      if (Array.isArray(rendered)) children.push(...rendered)
      else if (rendered !== null) children.push(rendered)
    }
    return { type: node.type, props: node.props ?? {}, children }
  }

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      const instance = current
      const index = instance.index
      instance.index += 1
      if (instance.hooks.length <= index) {
        instance.hooks.push(typeof initial === 'function' ? initial() : initial)
      }
      const setState = (next) => {
        const previous = instance.hooks[index]
        const value = typeof next === 'function' ? next(previous) : next
        if (Object.is(previous, value)) return
        instance.hooks[index] = value
        schedule()
      }
      return [instance.hooks[index], setState]
    },
    useRef(initial) {
      return slot(() => ({ current: initial }))
    },
    useCallback(fn, deps) {
      const hook = slot(() => ({ fn, deps }))
      if (changed(hook.deps, deps)) {
        hook.fn = fn
        hook.deps = deps
      }
      return hook.fn
    },
    useEffect(fn, deps) {
      const hook = slot(() => ({ deps: undefined, cleanup: undefined }))
      if (changed(hook.deps, deps)) {
        hook.deps = deps
        pendingEffects.push({ hook, fn })
      }
    },
  }

  function mount(component, props = {}) {
    instances.clear()
    rootNode = { type: component, props, children: [] }
    tree = null
    dirty = true
    flush()
    return { get tree() { return tree } }
  }

  return { React, mount }
}

async function settle(rounds = 6) {
  for (let round = 0; round < rounds; round += 1) {
    for (let index = 0; index < 12; index += 1) await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}

function walkTree(node, visit) {
  if (node === null || node === undefined || typeof node === 'string') return
  visit(node)
  for (const child of node.children ?? []) walkTree(child, visit)
}

function findNodes(tree, predicate) {
  const found = []
  walkTree(tree, (node) => { if (predicate(node)) found.push(node) })
  return found
}

function pluginWith(react = createMiniReact().React) {
  return clientDefinition.factory((name) => {
    if (name === 'react') return react
    throw new Error(`unexpected client require: ${name}`)
  })
}

const plugin = pluginWith()
const { fromText, formatQuoteText, quoteTextOf, messageTextOf, parseReceipt, failureCode, failureKey, imageName, decodeBase64 } = plugin.rewindDraft

// ---------------------------------------------------------------------------
// Pure draft reconstruction
// ---------------------------------------------------------------------------

test('plain text restores verbatim with normalized newlines and no atoms', () => {
  assert.deepEqual(fromText('hello world'), { text: 'hello world', references: [] })
  assert.deepEqual(fromText('line one\r\nline two\r\n'), { text: 'line one\nline two\n', references: [] })
  assert.deepEqual(fromText(undefined), { text: '', references: [] })
  assert.deepEqual(fromText('mail me at someone@example.com or @notes.md'), {
    text: 'mail me at someone@example.com or @notes.md', references: [],
  })
})

test('canonical session and plugin mentions come back as reference chips with unescaped labels', () => {
  const session = '@[My \\] doc](dsh-session:c2Vzc2lvbg)'
  const plugin = '@[Demo \\[tool\\]](dsh-plugin:@scope/pkg)'
  const draft = fromText(`see ${session} and ${plugin} and @[bad](dsh-plugin:Not A Package)`)
  assert.equal(draft.references.length, 2)
  const [first, second] = draft.references
  assert.deepEqual(first, {
    source: 'reference', ref: session, offset: 4, length: session.length,
    label: 'My ] doc', appearance: 'session', clipboardText: session,
  })
  assert.equal(draft.text.slice(first.offset, first.offset + first.length), first.clipboardText)
  assert.deepEqual(second, {
    source: 'plugin', ref: plugin, offset: 4 + session.length + 5, length: plugin.length,
    label: 'Demo [tool]', clipboardText: plugin,
  })
  assert.equal(draft.text.slice(second.offset, second.offset + second.length), second.clipboardText)
  assert.equal(draft.references.some(reference => reference.clipboardText.includes('Not A Package')), false)
})

test('absolute file, quoted file and quoted folder mentions become the right chips', () => {
  const text = 'open @/abs/src/app.js, then @"C:\\my docs\\a b.txt" and @"C:\\my docs\\folder/ please'
  const { references } = fromText(text)
  assert.equal(references.length, 3)
  assert.deepEqual(references[0], {
    source: 'reference', ref: '@/abs/src/app.js', offset: 5, length: '@/abs/src/app.js'.length,
    label: 'app.js', appearance: 'file', clipboardText: '@/abs/src/app.js',
  })
  assert.equal(references[1].ref, '@"C:\\my docs\\a b.txt"')
  assert.equal(references[1].label, 'a b.txt')
  assert.equal(references[1].appearance, 'file')
  assert.equal(references[1].offset, text.indexOf('@"C:'))
  assert.equal(references[2].ref, '@"C:\\my docs\\folder/')
  assert.equal(references[2].label, 'folder/')
  assert.equal(references[2].appearance, 'folder')
  for (const reference of references) {
    assert.equal(text.slice(reference.offset, reference.offset + reference.length), reference.clipboardText)
  }
})

test('relative @words and fragments stay plain text', () => {
  for (const text of ['@notes.md', '@scope/pkg', 'x@y/z', '@', '@"unterminated', '@relative/path.txt']) {
    assert.deepEqual(fromText(text), { text, references: [] }, text)
  }
})

test('canonical `> ` blockquotes come back as quote blocks that round-trip exactly', () => {
  const quote = 'quoted line\nsecond line'
  const text = `lead\n\n${formatQuoteText(quote)}\n\nafter text`
  const draft = fromText(text)
  assert.equal(draft.references.length, 0)
  assert.equal(draft.quotes.length, 1)
  const [atom] = draft.quotes
  assert.equal(draft.text.slice(atom.offset, atom.offset + atom.length), formatQuoteText(quote))
  assert.equal(atom.text, quote)
  assert.equal(atom.offset, text.indexOf('> quoted'))
  assert.equal(atom.length, formatQuoteText(quote).length)
  assert.equal(quoteTextOf('> a\n> b'), 'a\nb')
  assert.equal(formatQuoteText('a\nb'), '> a\n> b')
})

test('hand-written non-canonical blockquote forms stay plain text', () => {
  for (const text of ['>no space', '  > indented', '>\ttab']) {
    const draft = fromText(text)
    assert.equal(draft.quotes, undefined, text)
    assert.equal(draft.text, text)
  }
})

test('references inside a quote stay quote content; atoms outside are restored in order', () => {
  const text = '> see @/abs/inside.js\n> second line\n\noutside @/abs/outside.js and @[Doc](dsh-session:AAAA)'
  const draft = fromText(text)
  assert.equal(draft.quotes.length, 1)
  assert.equal(draft.quotes[0].text, 'see @/abs/inside.js\nsecond line')
  assert.deepEqual(draft.references.map(reference => reference.clipboardText), ['@/abs/outside.js', '@[Doc](dsh-session:AAAA)'])
  for (const reference of draft.references) {
    assert.equal(text.slice(reference.offset, reference.offset + reference.length), reference.clipboardText)
    assert.ok(reference.offset >= draft.quotes[0].offset + draft.quotes[0].length)
  }
})

test('a sent draft with quote, file, folder, session and plugin atoms restores every span', () => {
  const text = '> quoted excerpt\n\ncheck @/abs/a.js and @"C:\\dir with space\\b c.txt" @"C:\\dir with space\\sub/ plus '
    + '@[S](dsh-session:QUJD) and @[P](dsh-plugin:pkg) done'
  const draft = fromText(text)
  assert.equal(draft.quotes.length, 1)
  assert.equal(draft.references.length, 5)
  const spans = [...draft.quotes, ...draft.references].sort((a, b) => a.offset - b.offset)
  let end = -1
  for (const span of spans) {
    assert.ok(span.offset >= end, 'atoms must not overlap and must be ordered')
    end = span.offset + span.length
    assert.ok(end <= text.length)
  }
  for (const reference of draft.references) {
    assert.equal(text.slice(reference.offset, reference.offset + reference.length), reference.clipboardText)
    assert.equal(reference.length, reference.clipboardText.length)
  }
  assert.equal(text.slice(draft.quotes[0].offset, draft.quotes[0].offset + draft.quotes[0].length), formatQuoteText(draft.quotes[0].text))
})

test('messageTextOf reads content parts and receipts decode defensively', () => {
  assert.equal(messageTextOf([{ type: 'image' }, { type: 'text', text: 'hello' }, { type: 'text', text: 'world' }]), 'hello\nworld')
  assert.equal(messageTextOf('plain'), 'plain')
  assert.equal(messageTextOf({ text: 'prepared' }), 'prepared')
  assert.equal(messageTextOf(undefined), '')
  assert.deepEqual(parseReceipt('curator-rewind:{"sessionId":"c","sourceSessionId":"s"}'), { sessionId: 'c', sourceSessionId: 's' })
  assert.equal(parseReceipt('curator-rewind:{'), undefined)
  assert.equal(parseReceipt('curator-rewind:{"sessionId":"c"}'), undefined)
  assert.equal(parseReceipt('rewind: no-prefix: x'), undefined)
  assert.equal(failureCode('rewind: no-prefix: first'), 'no-prefix')
  assert.equal(failureCode('rewind: fork-failed'), 'fork-failed')
  assert.equal(failureCode('something else'), 'generic')
  assert.equal(failureCode(undefined), 'generic')
  assert.equal(failureKey('no-prefix'), 'rewind.errorFirst')
  assert.equal(failureKey('stop-timeout'), 'rewind.errorTimeout')
  assert.equal(failureKey('retract-in-progress'), 'rewind.errorBusy')
  assert.equal(failureKey('message-not-found'), 'rewind.errorMissing')
  assert.equal(failureKey('not-a-user-message'), 'rewind.errorMissing')
  assert.equal(failureKey('subagent-not-supported'), 'rewind.errorSubagent')
  assert.equal(failureKey('unsupported-host'), 'rewind.errorUnsupported')
  assert.equal(failureKey('fork-failed'), 'rewind.errorGeneric')
  assert.equal(imageName({ name: 'shot.png', mediaType: 'image/png' }), 'shot.png')
  assert.equal(imageName({ mediaType: 'image/webp' }), 'image.webp')
  assert.equal(imageName({}), 'image.png')
  assert.deepEqual([...decodeBase64(Buffer.from('hello').toString('base64'))], [...Buffer.from('hello')])
  assert.deepEqual([...decodeBase64('')], [])
})

// ---------------------------------------------------------------------------
// Client flow over fake conversation services
// ---------------------------------------------------------------------------

const IMAGE_REF = Object.freeze({ attachmentId: 'sha256:img', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'shot.png' })
const FILE_REF = Object.freeze({ attachmentId: 'sha256:file', name: 'notes.txt', bytes: 5 })
const RECEIPT = Object.freeze({
  kind: 'rewind', sessionId: 'session-child', sourceSessionId: 'source', messageId: 'm2', cutSeq: 12,
  restore: {
    text: '> quoted\n\nsee @/abs/file.js\n',
    attachments: [
      { kind: 'image', attachment: IMAGE_REF },
      { kind: 'file', attachment: FILE_REF, dataBase64: Buffer.from('hello').toString('base64') },
    ],
  },
})

function createScope(options = {}) {
  const calls = []
  let retained = false
  let opened = false
  const input = {
    drafts: [], notices: [], attachments: [],
    setDraft(draft) {
      calls.push(['setDraft', draft])
      if (options.setDraftError) throw options.setDraftError
      this.drafts.push(draft)
    },
    addAttachments(ids) {
      calls.push(['addAttachments', ids])
      if (options.addAttachmentsRefuse) return false
      this.attachments = ids
      return true
    },
    notify(level, text) { this.notices.push([level, text]); calls.push(['notify', level, text]) },
  }
  const actx = { tag: 'child-scope' }
  const binding = {
    session: {
      async readAttachment(ref) {
        calls.push(['readAttachment', ref])
        if (options.readAttachmentError) throw options.readAttachmentError
        return { ok: true, value: { attachment: ref, data: new Uint8Array([1, 2, 3]) } }
      },
    },
  }
  const scope = {
    remote: {
      commands: {
        async execute(sessionId, line, attachments) {
          calls.push(['execute', sessionId, line, attachments])
          if (options.executeError) throw options.executeError
          return options.response ?? { ok: true, value: { result: { kind: 'success', text: `curator-rewind:${JSON.stringify(options.receipt ?? RECEIPT)}` } } }
        },
      },
    },
    uiWorkspace: {
      openSession(id) {
        calls.push(['openSession', id])
        if (options.openError) throw options.openError
        opened = true
      },
      async archiveSession(id, archiveOptions) {
        calls.push(['archiveSession', id, archiveOptions])
        if (options.archiveError) throw options.archiveError
      },
    },
    sessions: {
      scope(id) {
        calls.push(['scope', id])
        if (id !== 'session-child' || options.missingScope === true) return undefined
        // `options.noPreScope` models a host where the child's scope only
        // becomes available through opening it.
        if (options.noPreScope === true) return opened ? actx : undefined
        return retained || opened || options.preAttached === true ? actx : undefined
      },
      retain(id, retainOptions) {
        calls.push(['retain', id, retainOptions])
        if (options.retainError !== undefined) throw options.retainError
        retained = true
        return { release() { calls.push(['releaseRetain', id]); retained = false } }
      },
      binding(id) {
        if (id !== 'session-child') return undefined
        if (options.missingBinding === true) return undefined
        if (!retained && !opened) return undefined
        return options.lateBinding === true ? undefined : binding
      },
    },
    conversation: {
      input: { for(ctx) { if (ctx !== actx) throw new Error('input.for received a foreign scope'); return input } },
      createDrafts(sessionId, files, uploadImages) {
        calls.push(['createDrafts', sessionId, files.map(file => file.name), uploadImages])
        if (options.createDraftsError) throw options.createDraftsError
        return files.map((file, index) => ({ id: `draft-${index}`, file }))
      },
      releaseDraftAttachment(id) { calls.push(['release', id]) },
    },
  }
  return { scope, calls, input, binding }
}

const t = key => key

test('perform pre-stages the restored text, references, quotes and attachments on the child before opening it', async () => {
  const { scope, calls, input } = createScope()
  const result = await plugin.rewindAction.perform(scope, 'source', 'm2', t)
  assert.deepEqual(result, { ok: true })

  const execute = calls.find(call => call[0] === 'execute')
  assert.deepEqual(execute, ['execute', 'source', '/curator-rewind m2', []])
  const openIndex = calls.findIndex(call => call[0] === 'openSession')
  assert.deepEqual(calls[openIndex], ['openSession', 'session-child'])
  // The child is retained and its input shell filled before the view switches.
  const retainIndex = calls.findIndex(call => call[0] === 'retain')
  assert.ok(retainIndex >= 0 && retainIndex < openIndex)
  assert.deepEqual(calls[retainIndex], ['retain', 'session-child', { source: 'mainView', facets: { conversation: true } }])
  const setDraft = calls.find(call => call[0] === 'setDraft')
  assert.ok(calls.indexOf(setDraft) < openIndex)
  const draft = setDraft[1]
  assert.equal(draft.text, RECEIPT.restore.text)
  assert.equal(draft.quotes.length, 1)
  assert.equal(draft.quotes[0].text, 'quoted')
  assert.equal(draft.references.length, 1)
  assert.equal(draft.references[0].ref, '@/abs/file.js')
  assert.equal(draft.references[0].appearance, 'file')

  // Image bytes come from the child session; the file's bytes come from the receipt.
  const readIndex = calls.findIndex(call => call[0] === 'readAttachment')
  assert.deepEqual(calls[readIndex], ['readAttachment', IMAGE_REF])
  // Attachment staging starts while the view switches (before openSession returns).
  assert.ok(readIndex < openIndex)
  const create = calls.find(call => call[0] === 'createDrafts')
  assert.deepEqual(create, ['createDrafts', 'session-child', ['shot.png', 'notes.txt'], true])
  assert.deepEqual(input.attachments, ['draft-0', 'draft-1'])
  assert.deepEqual(input.notices, [])
  // The warm reference is released once the regular navigation owns the child.
  assert.deepEqual(calls.filter(call => call[0] === 'releaseRetain'), [['releaseRetain', 'session-child']])
  // Archiving is the Host's background job; the client never archives.
  assert.equal(calls.some(call => call[0] === 'archiveSession'), false)
})

test('perform restores the draft after the switch when the child scope is not available beforehand', async () => {
  const { scope, calls, input } = createScope({ noPreScope: true })
  assert.deepEqual(await plugin.rewindAction.perform(scope, 'source', 'm2', t), { ok: true })
  const openIndex = calls.findIndex(call => call[0] === 'openSession')
  const setDraftIndex = calls.findIndex(call => call[0] === 'setDraft')
  assert.ok(openIndex >= 0 && setDraftIndex > openIndex)
  assert.equal(calls[setDraftIndex][1].text, RECEIPT.restore.text)
  assert.deepEqual(input.attachments, ['draft-0', 'draft-1'])
  assert.deepEqual(input.notices, [])
  assert.equal(calls.some(call => call[0] === 'archiveSession'), false)
})

test('perform reuses a child scope that is already retained instead of retaining it twice', async () => {
  const { scope, calls } = createScope({ preAttached: true })
  assert.deepEqual(await plugin.rewindAction.perform(scope, 'source', 'm2', t), { ok: true })
  assert.equal(calls.some(call => call[0] === 'retain'), false)
  assert.equal(calls.some(call => call[0] === 'releaseRetain'), false)
  assert.equal(calls.some(call => call[0] === 'setDraft'), true)
})

test('perform reports host refusals and transport failures without navigating', async () => {
  const errorScope = createScope({ response: { ok: true, value: { result: { kind: 'error', text: 'rewind: no-prefix: first' } } } })
  assert.deepEqual(await plugin.rewindAction.perform(errorScope.scope, 'source', 'm1', t), { ok: false, code: 'no-prefix' })
  assert.equal(errorScope.calls.some(call => call[0] === 'openSession'), false)

  for (const code of ['message-not-found', 'retract-in-progress', 'stop-timeout', 'subagent-not-supported']) {
    const refused = createScope({ response: { ok: true, value: { result: { kind: 'error', text: `rewind: ${code}: nope` } } } })
    assert.deepEqual(await plugin.rewindAction.perform(refused.scope, 'source', 'm2', t), { ok: false, code })
  }
  const transport = createScope({ response: { ok: false, error: { code: 'gateway/closed', message: 'closed' } } })
  assert.deepEqual(await plugin.rewindAction.perform(transport.scope, 'source', 'm2', t), { ok: false, code: 'generic' })
  const thrown = createScope({ executeError: new Error('socket closed') })
  assert.deepEqual(await plugin.rewindAction.perform(thrown.scope, 'source', 'm2', t), { ok: false, code: 'generic' })
  const unmatched = createScope({ response: { ok: true, value: undefined } })
  assert.deepEqual(await plugin.rewindAction.perform(unmatched.scope, 'source', 'm2', t), { ok: false, code: 'generic' })
  const malformed = createScope({ response: { ok: true, value: { result: { kind: 'success', text: 'curator-rewind:not-json' } } } })
  assert.deepEqual(await plugin.rewindAction.perform(malformed.scope, 'source', 'm2', t), { ok: false, code: 'generic' })
  for (const result of [errorScope, transport, thrown, unmatched, malformed]) {
    assert.equal(result.calls.some(call => call[0] === 'openSession'), false)
  }
})

test('perform reports a navigation failure after the retraction and releases the warm child reference', async () => {
  const { scope, calls } = createScope({ openError: new Error('controller disposed') })
  assert.deepEqual(await plugin.rewindAction.perform(scope, 'source', 'm2', t), { ok: false, code: 'navigate-failed' })
  assert.equal(calls.some(call => call[0] === 'openSession'), true)
  assert.deepEqual(calls.filter(call => call[0] === 'releaseRetain'), [['releaseRetain', 'session-child']])
})

test('perform keeps the retraction when the draft cannot be restored and notifies the child composer', async () => {
  const { scope, calls, input } = createScope({ setDraftError: new Error('editor unavailable') })
  assert.deepEqual(await plugin.rewindAction.perform(scope, 'source', 'm2', t), { ok: true })
  assert.deepEqual(input.notices, [['error', 'rewind.restoreFailed']])
  assert.equal(calls.some(call => call[0] === 'createDrafts'), true)
})

test('a failed image read restores the remaining attachment and reports the loss once', async () => {
  const { scope, calls, input } = createScope({ readAttachmentError: new Error('missing blob') })
  assert.deepEqual(await plugin.rewindAction.perform(scope, 'source', 'm2', t), { ok: true })
  const create = calls.find(call => call[0] === 'createDrafts')
  assert.deepEqual(create[2], ['notes.txt'])
  assert.deepEqual(input.attachments, ['draft-0'])
  assert.deepEqual(input.notices, [['error', 'rewind.attachmentsFailed']])
})

test('a refused attachment admission releases the browser-owned drafts', async () => {
  const { scope, calls, input } = createScope({ addAttachmentsRefuse: true })
  assert.deepEqual(await plugin.rewindAction.perform(scope, 'source', 'm2', t), { ok: true })
  assert.deepEqual(calls.filter(call => call[0] === 'release').map(call => call[1]), ['draft-0', 'draft-1'])
  assert.deepEqual(input.notices, [['error', 'rewind.attachmentsFailed']])
})

test('attachments are skipped when the child binding disappears before bytes arrive', async () => {
  const { scope, calls, input } = createScope()
  const originalCreateDrafts = scope.conversation.createDrafts
  let bindingCalls = 0
  const realBinding = scope.sessions.binding
  scope.sessions.binding = (id) => (++bindingCalls === 1 ? realBinding(id) : undefined)
  assert.deepEqual(await plugin.rewindAction.perform(scope, 'source', 'm2', t), { ok: true })
  // The shell was still reachable when the draft was set; bytes were skipped.
  assert.equal(calls.some(call => call[0] === 'setDraft'), true)
  assert.equal(calls.some(call => call[0] === 'readAttachment'), true)
  assert.equal(calls.filter(call => call[0] === 'createDrafts').length, 0)
  assert.equal(originalCreateDrafts !== undefined, true)
  assert.deepEqual(input.notices, [])
})

// ---------------------------------------------------------------------------
// RewindAction component
// ---------------------------------------------------------------------------

test('the action button shows a busy state, ignores a second click and prints mapped failures', async () => {
  const ui = createMiniReact()
  const plugin = pluginWith(ui.React)
  const calls = []
  let release
  const retract = (messageId) => {
    calls.push(messageId)
    return new Promise((resolve) => { release = resolve })
  }
  const view = ui.mount(plugin.rewindAction.Action, { messageId: 'm2', retract, t })
  let buttons = findNodes(view.tree, node => node.props?.['data-curator-rewind'] === 'action')
  assert.equal(buttons.length, 1)
  assert.equal(buttons[0].props['aria-label'], 'rewind.action')
  assert.equal(buttons[0].props['aria-busy'], undefined)
  assert.equal(buttons[0].props['data-action-ongoing'], undefined)
  assert.equal(findNodes(view.tree, node => node.props?.['data-curator-rewind'] === 'error').length, 0)

  buttons[0].props.onClick()
  await settle()
  assert.deepEqual(calls, ['m2'])
  buttons = findNodes(view.tree, node => node.props?.['data-curator-rewind'] === 'action')
  assert.equal(buttons[0].props['aria-label'], 'rewind.busy')
  assert.equal(buttons[0].props['aria-busy'], true)
  assert.equal(buttons[0].props['data-action-ongoing'], true)

  // Two clicks dispatched before a re-render must still start one retraction.
  buttons[0].props.onClick()
  buttons[0].props.onClick()
  assert.deepEqual(calls, ['m2'])

  release({ ok: false, code: 'no-prefix' })
  await settle()
  buttons = findNodes(view.tree, node => node.props?.['data-curator-rewind'] === 'action')
  assert.equal(buttons[0].props['aria-busy'], undefined)
  const errors = findNodes(view.tree, node => node.props?.['data-curator-rewind'] === 'error')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].props.role, 'status')
  assert.equal(errors[0].children.join(''), 'rewind.errorFirst')

  // A later unknown failure falls back to the generic message, then a rejection too.
  buttons[0].props.onClick()
  await settle()
  release({ ok: false, code: 'fork-failed' })
  await settle()
  assert.equal(findNodes(view.tree, node => node.props?.['data-curator-rewind'] === 'error')[0].children.join(''), 'rewind.errorGeneric')

  buttons[0].props.onClick()
  await settle()
  release(Promise.reject(new Error('boom')))
  await settle(10)
  assert.equal(findNodes(view.tree, node => node.props?.['data-curator-rewind'] === 'error')[0].children.join(''), 'rewind.errorGeneric')
  assert.equal(calls.length, 3)
})

test('a successful retraction leaves the action pending until navigation unmounts it', async () => {
  const ui = createMiniReact()
  const plugin = pluginWith(ui.React)
  let release
  const view = ui.mount(plugin.rewindAction.Action, {
    messageId: 'm2', retract: () => new Promise((resolve) => { release = resolve }), t,
  })
  findNodes(view.tree, node => node.props?.['data-curator-rewind'] === 'action')[0].props.onClick()
  await settle()
  release({ ok: true })
  await settle()
  const buttons = findNodes(view.tree, node => node.props?.['data-curator-rewind'] === 'action')
  assert.equal(buttons[0].props['aria-label'], 'rewind.busy')
  assert.equal(findNodes(view.tree, node => node.props?.['data-curator-rewind'] === 'error').length, 0)
})
