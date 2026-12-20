import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readPluginMeta } from '@deepseek-ai/dsh-app-boot'

const REWIND = '@hchenx/dsh-context-curator/rewind'
const BUNDLE = '@hchenx/dsh-context-curator'

test('the rewind row exports its own localized name, description and icon through DSH metadata', () => {
  const meta = readPluginMeta(REWIND, import.meta.url)
  assert.equal(meta?.error, undefined)
  assert.equal(meta.title.en, 'Message retraction')
  assert.equal(meta.title.zh, '消息撤回')
  assert.match(meta.description.en, /^Retract a message you sent:/)
  assert.match(meta.description.en, /new conversation from before that message/)
  assert.match(meta.description.en, /text, quotes and attachments back in the composer/)
  assert.match(meta.description.en, /first message and subagent messages cannot be retracted/)
  assert.match(meta.description.zh, /^撤回自己发送的消息：/)
  assert.match(meta.description.zh, /原文、引用与附件放回输入框/)
  assert.match(meta.description.zh, /首条消息和子智能体消息不支持撤回/)
  assert.match(meta.icon, /^data:image\/svg\+xml;base64,/u)
  const svg = Buffer.from(meta.icon.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8')
  assert.equal(svg, readFileSync(new URL('../src/rewind/icon.svg', import.meta.url), 'utf8'))
  assert.match(svg, /aria-label="Message retraction"/u)
  // The subpath never inherits its parent bundle's artwork.
  assert.notEqual(meta.icon, readPluginMeta(BUNDLE, import.meta.url).icon)
})
