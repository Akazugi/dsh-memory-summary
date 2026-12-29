import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_MAX_TRANSCRIPT_CHARS,
  extractTranscriptDelta,
  textOfContent,
} from '../src/transcript.js'
import { assistantEvent, turnEndEvent, userEvent } from './helpers.mjs'

test('transcript only includes genuine user messages and assistant text', () => {
  const events = [
    userEvent(0, '这是系统注入的上下文', 'system-prompt'),
    userEvent(1, '你好'),
    { seq: 2, type: 'tool/call', data: { name: 'read', arguments: '{}' } },
    assistantEvent(3, '你好呀'),
    assistantEvent(4, '再补一句'),
    {
      seq: 5,
      type: 'assistant/message',
      data: { message: { content: [{ type: 'reasoning', text: 'internal reasoning' }] } },
    },
    userEvent(6, '我改吃素了'),
    turnEndEvent(7),
  ]

  const delta = extractTranscriptDelta(events)
  assert.deepEqual(delta.userTexts, ['你好', '我改吃素了'])
  assert.equal(delta.lastSeq, 7)
  assert.equal(delta.messageCount, 4)
  assert.match(delta.text, /用户：你好/)
  assert.match(delta.text, /助手：你好呀/)
  assert.match(delta.text, /助手：再补一句/)
  assert.match(delta.text, /用户：我改吃素了/)
  assert.doesNotMatch(delta.text, /系统注入/)
  assert.doesNotMatch(delta.text, /internal reasoning/)
})

test('transcript respects afterSeq and tolerates out-of-order input', () => {
  const events = [
    turnEndEvent(7),
    userEvent(6, '我改吃素了'),
    assistantEvent(5, '你好呀'),
    userEvent(1, '你好'),
  ]
  const delta = extractTranscriptDelta(events.slice().reverse(), { afterSeq: 4 })
  assert.deepEqual(delta.userTexts, ['我改吃素了'])
  assert.equal(delta.lastSeq, 7)
  assert.match(delta.text, /助手：你好呀/)
  assert.match(delta.text, /用户：我改吃素了/)
  assert.doesNotMatch(delta.text, /用户：你好/)
})

test('transcript returns no text when no new events exist', () => {
  const delta = extractTranscriptDelta([userEvent(1, '你好')], { afterSeq: 1 })
  assert.equal(delta.text, '')
  assert.equal(delta.lastSeq, -1)
  assert.deepEqual(delta.userTexts, [])
  assert.deepEqual(extractTranscriptDelta(null), { text: '', lastSeq: -1, userTexts: [], messageCount: 0 })
})

test('transcript keeps the newest characters and prefixes a truncation marker', () => {
  const longText = '旧'.repeat(200) + '最后重要'
  const delta = extractTranscriptDelta(
    [userEvent(1, longText), assistantEvent(2, '好的')],
    { maxChars: 24 },
  )
  assert.match(delta.text, /^\[更早的内容已省略\]\n/)
  assert.match(delta.text, /最后重要/)
  assert.match(delta.text, /助手：好的/)
  const body = delta.text.slice('[更早的内容已省略]\n'.length)
  assert.ok(Array.from(body).length <= 24)
  assert.ok(DEFAULT_MAX_TRANSCRIPT_CHARS >= 24)
})

test('textOfContent accepts strings and text blocks only', () => {
  assert.equal(textOfContent('plain'), 'plain')
  assert.equal(textOfContent([{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'b' }, { type: 'text', text: 'c' }]), 'a\nc')
  assert.equal(textOfContent(undefined), '')
})
