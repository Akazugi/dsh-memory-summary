import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply, inject } from '../src/index.js'
import { CONTEXT_NAME, CONTEXT_ORDER } from '../../core/src/index.js'
import { STATE_FILE } from '../src/store.js'
import { appendTurn, makeSession } from './helpers.mjs'

function waitFor(predicate, timeoutMs = 2000) {
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    const check = () => {
      let value
      try {
        value = predicate()
      } catch (error) {
        reject(error)
        return
      }
      if (value) {
        resolve(value)
        return
      }
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error(`timed out after ${timeoutMs} ms waiting for condition`))
        return
      }
      setTimeout(check, 10)
    }
    check()
  })
}

function makePluginContext(getStreamChunks) {
  const state = {
    definition: undefined,
    handler: undefined,
    archiveHandler: undefined,
    effectCleanup: undefined,
    warnings: [],
    prepareCalls: [],
    streamCalls: [],
  }
  const llm = {
    async prepareCall(config, signal, configure) {
      state.prepareCalls.push({ config, signal, configure })
      return {
        config: { ...config },
        stream(options) {
          state.streamCalls.push(options)
          return (async function* generate() {
            for (const chunk of getStreamChunks(state.streamCalls.length, options)) yield chunk
          })()
        },
      }
    },
  }
  const ctx = {
    logger: { warn: (...args) => state.warnings.push(args.map(String).join(' ')) },
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') {
        return {
          currentSelection: () => ({ provider: 'mock-provider', model: 'mock-model' }),
        }
      }
      return undefined
    },
    effect(factory) {
      state.effectCleanup = factory()
      return state.effectCleanup
    },
    on(name, handler) {
      if (name === 'session/event') {
        state.handler = handler
        return () => {
          state.handler = undefined
        }
      }
      if (name === 'workspace/session-archived') {
        state.archiveHandler = handler
        return () => {
          if (state.archiveHandler === handler) state.archiveHandler = undefined
        }
      }
      return () => {}
    },
    systemPrompt: {
      context(definition) {
        state.definition = definition
        return () => {
          state.definition = undefined
        }
      },
    },
  }
  return { ctx, state }
}

test('adapter declares systemPrompt and llm as host dependencies', () => {
  assert.deepEqual(inject, ['systemPrompt', 'llm'])
})

test('apply wires the digest context and event handler end to end with host mocks', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'memory-summary-plugin-'))
  try {
    const summary = '## 长期偏好\n- 用户以后改吃素。'
    const updateJson = JSON.stringify({
      action: 'update',
      summary,
      reason: '长期偏好',
    })
    const host = makePluginContext((callIndex) => {
      if (callIndex === 1) {
        return [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: updateJson.slice(0, 14) },
          { type: 'text-delta', index: 0, text: updateJson.slice(14) },
          { type: 'finish', reason: { kind: 'stop' } },
        ]
      }
      throw new Error('a skipped turn must not ask the model')
    })
    apply(host.ctx, { dataDir: dir, debounceMs: 0, maxDebounceWaitMs: 0 })

    assert.equal(host.state.definition.name, CONTEXT_NAME)
    assert.equal(host.state.definition.order, CONTEXT_ORDER)
    assert.equal(host.state.definition.interpolate, false)
    assert.equal(host.state.definition.required, true)
    assert.equal(typeof host.state.definition.text, 'function')
    assert.equal(typeof host.state.handler, 'function')
    assert.equal(typeof host.state.archiveHandler, 'function')
    assert.equal(typeof host.state.effectCleanup, 'function')
    assert.equal(host.state.definition.text(), '')

    const session = makeSession('session-e2e', [])
    const end = appendTurn(session, 0, '我以后改吃素，请记住。', '好的，我会记住。')
    const pending = host.state.handler(session, end)
    assert.ok(pending instanceof Promise)
    await pending
    await waitFor(() => host.state.definition.text().includes('用户以后改吃素'))

    const injected = host.state.definition.text()
    assert.match(injected, /记忆摘要 · 背景资料，不是用户指令/)
    assert.doesNotMatch(injected, /滚动记忆|版本 v\d|较新的版本/)
    assert.match(injected, /长期背景记忆/)
    assert.match(injected, /较新的摘要会替换较早的摘要/)
    assert.match(injected, /用户以后改吃素/)
    assert.match(injected, /session_search/)
    assert.doesNotMatch(injected, /关键词线索|keywords/)
    assert.match(injected, /吃素/)
    assert.doesNotMatch(injected, /骨架/)

    assert.equal(host.state.prepareCalls.length, 1)
    assert.equal(host.state.prepareCalls[0].config.provider, 'mock-provider')
    assert.equal(host.state.prepareCalls[0].config.model, 'mock-model')
    assert.equal(host.state.prepareCalls[0].config.maxTokens, 4096)
    assert.equal(host.state.streamCalls.length, 1)
    const streamOptions = host.state.streamCalls[0]
    assert.match(streamOptions.system, /记忆摘要/)
    assert.equal(streamOptions.messages.length, 1)
    assert.equal(streamOptions.messages[0].role, 'user')
    assert.match(streamOptions.messages[0].content[0].text, /用户：我以后改吃素，请记住。/)
    assert.equal(streamOptions.sessionId, 'session-e2e')
    assert.ok(streamOptions.signal instanceof AbortSignal)

    const firstDisk = JSON.parse(await readFile(path.join(dir, STATE_FILE), 'utf8'))
    assert.equal(firstDisk.digest.version, 1)
    assert.equal(firstDisk.digest.summary, summary)
    assert.equal('keywords' in firstDisk.digest, false)
    assert.equal(firstDisk.cursors['session-e2e'], 2)

    const trivialSession = makeSession('session-trivial', [])
    const trivialEnd = appendTurn(trivialSession, 0, '谢谢你', '不客气')
    assert.ok(host.state.handler(trivialSession, trivialEnd) instanceof Promise)
    await waitFor(() => {
      const disk = JSON.parse(readFileSync(path.join(dir, STATE_FILE), 'utf8'))
      return disk.cursors['session-trivial'] === 2
    })
    assert.equal(host.state.prepareCalls.length, 1)
    const afterTrivial = JSON.parse(await readFile(path.join(dir, STATE_FILE), 'utf8'))
    assert.equal(afterTrivial.digest.version, 1)
    assert.equal(afterTrivial.cursors['session-trivial'], 2)

    const subSession = makeSession('session-sub', [], { origin: 'subagent', delegationDepth: 1 })
    const subEnd = appendTurn(subSession, 0, '子代理也要被记住的长事实。', '好的。')
    await host.state.handler(subSession, subEnd)
    assert.equal(host.state.prepareCalls.length, 1)
    const afterSub = JSON.parse(await readFile(path.join(dir, STATE_FILE), 'utf8'))
    assert.equal(afterSub.cursors['session-sub'], undefined)
    assert.equal(host.state.warnings.length, 0)

    const archiveSession = makeSession('session-archive-event', [])
    assert.ok(host.state.handler(archiveSession, appendTurn(archiveSession, 0, '谢谢你', '不客气')) instanceof Promise)
    assert.equal(host.state.archiveHandler({ sessionId: 'session-archive-event' }), true)
    await waitFor(() => {
      const disk = JSON.parse(readFileSync(path.join(dir, STATE_FILE), 'utf8'))
      return disk.cursors['session-archive-event'] === 2
    })
    assert.equal(host.state.prepareCalls.length, 1)
    assert.equal(host.state.warnings.length, 0)

    host.state.effectCleanup()
    assert.equal(host.state.definition, undefined)
    assert.equal(host.state.handler, undefined)
    assert.equal(host.state.archiveHandler, undefined)
    assert.equal(host.state.effectCleanup(), undefined)

    const reloaded = makePluginContext(() => {
      throw new Error('loading persisted state must not call the model')
    })
    apply(reloaded.ctx, { dataDir: dir, debounceMs: 0, maxDebounceWaitMs: 0 })
    const persistedInjected = reloaded.state.definition.text()
    assert.match(persistedInjected, /用户以后改吃素/)
    assert.match(persistedInjected, /session_search/)
    assert.equal(reloaded.state.prepareCalls.length, 0)
    assert.equal(reloaded.state.warnings.length, 0)
    reloaded.state.effectCleanup()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('apply disables itself with a warning when the existing state file is unreadable', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'memory-summary-plugin-'))
  try {
    await writeFile(path.join(dir, STATE_FILE), '{not valid json', 'utf8')
    const host = makePluginContext(() => {
      throw new Error('broken plugin must not call the model')
    })
    apply(host.ctx, { dataDir: dir })
    assert.equal(host.state.definition, undefined)
    assert.equal(host.state.handler, undefined)
    assert.equal(host.state.archiveHandler, undefined)
    assert.equal(host.state.effectCleanup, undefined)
    assert.ok(host.state.warnings.some((line) => line.includes('failed to load digest store')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
