import test from 'node:test'
import assert from 'node:assert/strict'
import { buildEvidence, detectLanguage, parseArgs, textOf } from '../evidence.js'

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

test('textOf ignores non-text blocks', () => {
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'ab')
})
