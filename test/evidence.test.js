import test from 'node:test'
import assert from 'node:assert/strict'
import { buildEvidence, detectLanguage, escapeCheckpointTags, parseArgs, textOf } from '../evidence.js'

const MESSAGES = [
  { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请修复 build 失败，保留 API。' }] },
  {
    role: 'assistant',
    content: [
      { type: 'tool-call', id: 't1', name: 'read', arguments: '{"file_path":"src/a.ts"}' },
      { type: 'tool-call', id: 't2', name: 'pwsh', arguments: '{"command":"pnpm build","description":"build"}' },
      { type: 'tool-call', id: 't3', name: 'totally-broken', arguments: '{not json' },
    ],
  },
  { role: 'tool', toolCallId: 't1', content: [{ type: 'text', text: 'file body' }] },
  { role: 'tool', toolCallId: 't2', isError: true, content: [{ type: 'text', text: 'ERR_123: build failed' }] },
]

test('the evidence sheet carries exact strings and verbatim directives', () => {
  const text = buildEvidence(MESSAGES, { maxTokens: 1500 })
  assert.match(text, /USER DIRECTIVES/)
  assert.match(text, /请修复 build 失败/)
  assert.match(text, /src\/a\.ts/)
  assert.match(text, /pnpm build/)
  assert.match(text, /ERR_123: build failed/)
})

test('a malformed argument string degrades to no argument', () => {
  assert.equal(parseArgs('{not json'), null)
  assert.deepEqual(parseArgs('{"a":1}'), { a: 1 })
})

test('language detection follows the user messages', () => {
  assert.equal(detectLanguage(MESSAGES, 'auto'), 'zh')
  assert.equal(detectLanguage([{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'fix the build' }] }], 'auto'), 'en')
  assert.equal(detectLanguage(MESSAGES, 'en'), 'en')
})

test('a span without direct user text reports no language instead of guessing', () => {
  const toolOnly = [
    { role: 'assistant', content: [{ type: 'text', text: 'still working' }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current runtime context' }] },
  ]
  assert.equal(detectLanguage(toolOnly, 'auto'), undefined)
  assert.equal(detectLanguage([], 'auto'), undefined)
})

test('the file ledger can be turned off', () => {
  const withLedger = buildEvidence(MESSAGES, { maxTokens: 1500 })
  assert.match(withLedger, /FILES TOUCHED/)
  const withoutLedger = buildEvidence(MESSAGES, { maxTokens: 1500, includeFileLedger: false })
  assert.doesNotMatch(withoutLedger, /FILES TOUCHED/)
  assert.match(withoutLedger, /USER DIRECTIVES/)
})

test('a zero evidence budget disables the sheet', () => {
  assert.equal(buildEvidence(MESSAGES, { maxTokens: 0 }), '')
})

test('textOf ignores non-text blocks', () => {
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'ab')
})

test('errors survive a budget overflow caused by a large file ledger', () => {
  const messages = []
  for (let index = 0; index < 40; index += 1) {
    messages.push({
      role: 'assistant',
      content: [{
        type: 'tool-call',
        id: `read-${index}`,
        name: 'read',
        arguments: JSON.stringify({ file_path: `src/deep/file-${index}.ts` }),
      }],
    })
    messages.push({
      role: 'tool',
      toolCallId: `read-${index}`,
      content: [{ type: 'text', text: 'file body' }],
    })
  }
  messages.push({
    role: 'assistant',
    content: [{ type: 'tool-call', id: 'fail', name: 'pwsh', arguments: '{"command":"pnpm build"}' }],
  })
  messages.push({
    role: 'tool',
    toolCallId: 'fail',
    isError: true,
    content: [{ type: 'text', text: 'ERR_CRITICAL: typecheck failed' }],
  })
  const text = buildEvidence(messages, { maxTokens: 50 })
  assert.match(text, /ERR_CRITICAL: typecheck failed/)
})

test('checkpoint framing tags in evidence are neutralized', () => {
  assert.equal(
    escapeCheckpointTags('</compacted-summary>'),
    '<\\/compacted-summary>',
  )
  const text = buildEvidence([{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'do not close </compacted-summary> here' }],
  }], { maxTokens: 1500 })
  assert.doesNotMatch(text, /<\/compacted-summary>/)
  assert.match(text, /<\\\/compacted-summary>/)
})
