import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTEXT_NAME,
  CONTEXT_ORDER,
  CORE_VERSION,
  applyModelDecision,
  createEmptyDigest,
  renderInjectionContext,
} from '../src/index.js'

test('core exposes stable context identity and the digest engine entry points', () => {
  assert.equal(CONTEXT_NAME, 'memory-summary:digest')
  assert.equal(typeof CONTEXT_ORDER, 'number')
  assert.equal(CORE_VERSION, '0.0.1')
  assert.equal(typeof applyModelDecision, 'function')
  assert.equal(typeof renderInjectionContext, 'function')
  assert.equal(renderInjectionContext(createEmptyDigest()), '')
})
