import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MAX_DEBOUNCE_WAIT_MS,
  createAuxiliaryCaller,
  createDigestRuntime,
  DIGEST_TASK_ID,
  normalizeAdapterConfig,
  summarizeTurn,
} from '../src/runtime.js'
import { STATE_FILE, createEmptyStore, createFileStore } from '../src/store.js'
import { DEFAULT_MEMORY_SYNC_MAX_CHARS } from '../src/hub-source.js'
import { MemorySourceError } from '../src/memory-source.js'
import { DEFAULT_SNAPSHOT_LIMIT, createEmptyDigest } from '../../core/src/index.js'
import { appendTurn, assistantEvent, makeSession, turnEndEvent, userEvent } from './helpers.mjs'

const NOW = new Date('2026-12-26T12:00:00.000Z')
const BASE_SETTINGS = normalizeAdapterConfig({ dataDir: 'C:/synthetic/memory-summary' })
const FAST_CONFIG = { debounceMs: 0, maxDebounceWaitMs: 0 }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const UPDATE_JSON = JSON.stringify({
  action: 'update',
  summary: '## 长期偏好\n- 用户改吃素了。',
  reason: '长期饮食习惯',
})

test('adapter config uses safe defaults and rejects out-of-range overrides', () => {
  const s = normalizeAdapterConfig({
    dataDir: ' C:/synthetic/data ',
    recentWindowDays: 0,
    summaryMaxTokens: 10,
    maxTranscriptChars: 1,
    debounceMs: -1,
    maxDebounceWaitMs: 1,
    autoUpdate: false,
  })
  assert.equal(s.dataDir, 'C:/synthetic/data')
  assert.equal('summaryMaxChars' in s, false, 'the old character cap is no longer part of the config')
  assert.equal(s.recentWindowDays, 60)
  assert.equal(s.summaryMaxTokens, 4096)
  assert.equal(s.maxTranscriptChars, 16000)
  assert.equal(s.snapshotLimit, DEFAULT_SNAPSHOT_LIMIT)
  assert.equal(s.snapshotLimit, 10)
  assert.equal(s.memorySyncMaxChars, DEFAULT_MEMORY_SYNC_MAX_CHARS)
  assert.equal(s.memorySyncMaxChars, 80000)
  assert.equal(s.debounceMs, DEFAULT_DEBOUNCE_MS)
  assert.equal(s.debounceMs, 2000)
  assert.equal(s.maxDebounceWaitMs, 2000)
  assert.equal(s.autoUpdate, false)

  const custom = normalizeAdapterConfig({
    dataDir: 'C:/synthetic/data',
    recentWindowDays: 30,
    summaryMaxTokens: 2048,
    maxTranscriptChars: 2000,
    snapshotLimit: 25,
    workspaceRoot: ' C:/synthetic/configured-workspace ',
    memorySyncMaxChars: 120000,
    debounceMs: 750,
    maxDebounceWaitMs: 500,
  })
  assert.equal('summaryMaxChars' in custom, false, 'legacy summaryMaxChars overrides are ignored')
  assert.equal(custom.recentWindowDays, 30)
  assert.equal(custom.summaryMaxTokens, 2048)
  assert.equal(custom.maxTranscriptChars, 2000)
  assert.equal(custom.snapshotLimit, 25)
  assert.equal(custom.workspaceRoot, 'C:/synthetic/configured-workspace')
  assert.equal(custom.memorySyncMaxChars, 120000)
  assert.equal(custom.debounceMs, 750)
  assert.equal(custom.maxDebounceWaitMs, 750)
  assert.equal(custom.autoUpdate, true)
  assert.equal(DEFAULT_MAX_DEBOUNCE_WAIT_MS, 30000)

  const immediate = normalizeAdapterConfig({ debounceMs: 0, maxDebounceWaitMs: 0 })
  assert.equal(immediate.debounceMs, 0)
  assert.equal(immediate.maxDebounceWaitMs, 0)
  assert.equal(immediate.autoUpdate, true)
  assert.equal(normalizeAdapterConfig({ memorySyncMaxChars: 50 }).memorySyncMaxChars, 80000)
  assert.equal(normalizeAdapterConfig({ memorySyncMaxChars: 9999999 }).memorySyncMaxChars, 80000)
  assert.equal(normalizeAdapterConfig({ snapshotLimit: 0 }).snapshotLimit, 10)
  assert.equal(normalizeAdapterConfig({ snapshotLimit: 51 }).snapshotLimit, 10)
  assert.equal(normalizeAdapterConfig({ workspaceRoot: '   ' }).workspaceRoot, undefined)
})

test('summarizeTurn reports unchanged without calling the model when no event is newer than the cursor', async () => {
  const data = createEmptyStore()
  data.cursors.s = 2
  let calls = 0
  const result = await summarizeTurn({
    data,
    sessionId: 's',
    events: [userEvent(0, '旧消息'), assistantEvent(1, '旧回复'), turnEndEvent(2)],
    settings: BASE_SETTINGS,
    now: NOW,
    callModel: async () => {
      calls += 1
      return UPDATE_JSON
    },
  })
  assert.equal(result.data, data)
  assert.equal(result.outcome.kind, 'unchanged')
  assert.equal(calls, 0)
})

test('summarizeTurn skips trivial turns, textless turns and assistant-only slices while advancing the cursor', async () => {
  let calls = 0
  const callModel = async () => {
    calls += 1
    return UPDATE_JSON
  }
  const data = createEmptyStore()
  const trivial = await summarizeTurn({
    data,
    sessionId: 's',
    events: [userEvent(0, '谢谢'), assistantEvent(1, '不客气'), turnEndEvent(2)],
    settings: BASE_SETTINGS,
    now: NOW,
    callModel,
  })
  assert.equal(trivial.outcome.kind, 'skip')
  assert.equal(trivial.outcome.reason, 'trivial')
  assert.equal(trivial.data.cursors.s, 2)
  assert.equal(trivial.data.digest, data.digest)

  const textless = await summarizeTurn({
    data: trivial.data,
    sessionId: 's',
    events: [turnEndEvent(3)],
    settings: BASE_SETTINGS,
    now: NOW,
    callModel,
  })
  assert.deepEqual(textless.outcome, { kind: 'skip', reason: 'no-text' })
  assert.equal(textless.data.cursors.s, 3)

  const assistantOnly = await summarizeTurn({
    data: textless.data,
    sessionId: 's',
    events: [assistantEvent(4, '继续解释'), turnEndEvent(5)],
    settings: BASE_SETTINGS,
    now: NOW,
    callModel,
  })
  assert.deepEqual(assistantOnly.outcome, { kind: 'skip', reason: 'no-user-message' })
  assert.equal(assistantOnly.data.cursors.s, 5)
  assert.equal(calls, 0)
})

test('summarizeTurn builds the prompt, applies an update and advances the cursor', async () => {
  const data = createEmptyStore()
  const events = [
    userEvent(1, '我改吃素了，请记住。'),
    assistantEvent(2, '好的，我会记住。'),
    turnEndEvent(3),
  ]
  const calls = []
  const result = await summarizeTurn({
    data,
    sessionId: 'session-a',
    events,
    settings: BASE_SETTINGS,
    now: NOW,
    callModel: async (request) => {
      calls.push(request)
      return UPDATE_JSON
    },
  })
  assert.equal(calls.length, 1)
  assert.match(calls[0].system, /记忆摘要/)
  assert.doesNotMatch(calls[0].system, /滚动记忆摘要|版本 v\d/)
  assert.match(calls[0].user, /用户：我改吃素了，请记住。/)
  assert.match(calls[0].user, /助手：好的，我会记住。/)
  assert.equal(calls[0].maxTokens, 4096)
  assert.equal(calls[0].sessionId, 'session-a')

  assert.equal(result.outcome.kind, 'update')
  assert.equal(result.outcome.changed, true)
  assert.equal(result.data.digest.version, 1)
  assert.equal(result.data.digest.summary, '## 长期偏好\n- 用户改吃素了。')
  assert.equal(result.data.digest.updatedAt, NOW.toISOString())
  assert.equal('keywords' in result.data.digest, false)
  assert.deepEqual(result.data.digest.lastSource, {
    sessionId: 'session-a',
    throughSeq: 3,
  })
  assert.equal(result.data.cursors['session-a'], 3)
  assert.equal(data.cursors['session-a'], undefined)
  assert.equal(data.digest.version, 0)
})

test('summarizeTurn applies noop with the cursor advanced but the digest untouched', async () => {
  const data = createEmptyStore()
  data.cursors.s = 4
  const result = await summarizeTurn({
    data,
    sessionId: 's',
    events: [userEvent(5, '今天天气挺好'), assistantEvent(6, '是的'), turnEndEvent(7)],
    settings: BASE_SETTINGS,
    now: NOW,
    callModel: async () => 'NO_CHANGE',
  })
  assert.equal(result.outcome.kind, 'noop')
  assert.equal(result.outcome.changed, false)
  assert.equal(result.data.digest, data.digest)
  assert.equal(result.data.digest.version, 0)
  assert.equal(result.data.cursors.s, 7)
})

test('summarizeTurn rejects malformed model output without returning an advanced cursor', async () => {
  const data = createEmptyStore()
  await assert.rejects(
    summarizeTurn({
      data,
      sessionId: 's',
      events: [userEvent(1, '我改吃素了。'), assistantEvent(2, '好的。'), turnEndEvent(3)],
      settings: BASE_SETTINGS,
      now: NOW,
      callModel: async () => 'not json at all',
    }),
    (error) => error?.code === 'NOT_JSON',
  )
  assert.equal(data.cursors.s, undefined)
  assert.equal(data.digest.version, 0)
})

test('runtime serializes turns, persists update and noop, and reloads the digest from disk', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'memory-summary-runtime-'))
  try {
    const session = makeSession('session-a', [])
    const firstEnd = appendTurn(session, 0, '我改吃素了，以后别给我做肉菜。', '知道了，用户。')
    let markStarted
    const firstStarted = new Promise((resolve) => {
      markStarted = resolve
    })
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const order = []
    let calls = 0
    let observedSignal
    const runtime = createDigestRuntime({ logger: { warn() {} } }, { dataDir: dir, ...FAST_CONFIG }, {
      store: createFileStore(dir),
      now: () => NOW,
      callModel: async (request) => {
        calls += 1
        const call = calls
        order.push(`start${call}`)
        observedSignal = request.signal
        if (call === 1) {
          markStarted()
          await gate
          order.push('end1')
          return UPDATE_JSON
        }
        order.push(`end${call}`)
        return '{"action":"noop"}'
      },
    })

    assert.ok(runtime.handleSessionEvent(session, firstEnd) instanceof Promise)
    await firstStarted
    const secondEnd = appendTurn(session, 3, '我其实还是吃素，不过也喜欢吃豆腐。', '明白，会记录。')
    assert.ok(runtime.handleSessionEvent(session, secondEnd) instanceof Promise)
    assert.equal(calls, 1)
    assert.equal(runtime.stats.updates, 0)

    release()
    await runtime.idle()
    assert.deepEqual(order, ['start1', 'end1', 'start2', 'end2'])
    assert.ok(observedSignal instanceof AbortSignal)
    assert.equal(observedSignal.aborted, false)
    assert.equal(runtime.stats.updates, 1)
    assert.equal(runtime.stats.noops, 1)
    assert.equal(runtime.stats.failures, 0)
    assert.equal(runtime.data.digest.version, 1)
    assert.equal(runtime.data.digest.summary, '## 长期偏好\n- 用户改吃素了。')
    assert.equal(runtime.data.cursors['session-a'], 5)

    const onDisk = JSON.parse(await readFile(path.join(dir, STATE_FILE), 'utf8'))
    assert.equal(onDisk.digest.version, 1)
    assert.equal(onDisk.digest.summary, '## 长期偏好\n- 用户改吃素了。')
    assert.equal(onDisk.cursors['session-a'], 5)

    await runtime.dispose()
    let reloadedCalls = 0
    const reloaded = createDigestRuntime({ logger: { warn() {} } }, { dataDir: dir, ...FAST_CONFIG }, {
      callModel: async () => {
        reloadedCalls += 1
        return UPDATE_JSON
      },
    })
    assert.equal(reloaded.data.digest.summary, '## 长期偏好\n- 用户改吃素了。')
    assert.equal(reloaded.data.cursors['session-a'], 5)
    await reloaded.idle()
    assert.equal(reloadedCalls, 0)
    await reloaded.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('automatic updates snapshot the previous digest, trim to snapshotLimit and persist snapshots for reload', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'memory-summary-snapshots-'))
  try {
    let calls = 0
    const runtime = createDigestRuntime({ logger: { warn() {} } }, { dataDir: dir, ...FAST_CONFIG, snapshotLimit: 2 }, {
      store: createFileStore(dir),
      now: () => NOW,
      callModel: async () => {
        calls += 1
        return JSON.stringify({
          action: 'update',
          summary: `## 自动记忆\n- 第 ${calls} 版合成事实。`,
          reason: `自动更新 ${calls}`,
        })
      },
    })
    const session = makeSession('snapshot-session', [])
    for (let turn = 0; turn < 4; turn += 1) {
      const end = appendTurn(session, turn * 3, `第 ${turn + 1} 段合成信息，请记住。`, `已收到第 ${turn + 1} 段。`)
      runtime.handleSessionEvent(session, end)
      await runtime.idle()
      assert.equal(runtime.data.digest.version, turn + 1)
    }
    assert.equal(calls, 4)
    assert.equal(runtime.data.digest.version, 4)
    assert.equal(runtime.data.digest.summary, '## 自动记忆\n- 第 4 版合成事实。')
    assert.deepEqual(runtime.data.snapshots.map((item) => item.version), [2, 3])
    assert.deepEqual(runtime.data.snapshots.map((item) => item.digest.summary), [
      '## 自动记忆\n- 第 2 版合成事实。',
      '## 自动记忆\n- 第 3 版合成事实。',
    ])
    assert.ok(runtime.data.snapshots.every((item) => item.reason === 'before-update' && item.savedAt === NOW.toISOString()))
    assert.equal(runtime.data.cursors['snapshot-session'], 11)

    const listed = runtime.listDigestSnapshots()
    assert.deepEqual(listed.map((item) => item.version), [3, 2], 'list is newest-first')
    assert.equal(listed[0].digest.summary, '## 自动记忆\n- 第 3 版合成事实。')
    listed[0].digest.lastChange.reason = '外部修改'
    listed[0].digest.lastChange.action = 'tampered'
    assert.equal(runtime.data.snapshots[1].digest.lastChange.reason, '自动更新 3')
    assert.equal(runtime.data.snapshots[1].digest.lastChange.action, 'update')

    const onDisk = JSON.parse(await readFile(path.join(dir, STATE_FILE), 'utf8'))
    assert.deepEqual(onDisk.snapshots.map((item) => item.version), [2, 3])
    await runtime.dispose()

    let reloadCalls = 0
    const reloaded = createDigestRuntime({ logger: { warn() {} } }, { dataDir: dir, ...FAST_CONFIG, snapshotLimit: 2 }, {
      callModel: async () => {
        reloadCalls += 1
        return UPDATE_JSON
      },
    })
    assert.equal(reloaded.data.digest.version, 4)
    assert.deepEqual(reloaded.data.snapshots.map((item) => item.version), [2, 3])
    assert.deepEqual(reloaded.listDigestSnapshots().map((item) => item.version), [3, 2])
    await reloaded.idle()
    assert.equal(reloadCalls, 0)
    await reloaded.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runtime logs a failed model update, keeps the cursor, and can succeed on the next turn', async () => {
  let saved = 0
  const store = {
    loadSync: () => createEmptyStore(),
    async save() {
      saved += 1
    },
  }
  const warnings = []
  let calls = 0
  const runtime = createDigestRuntime({ logger: { warn: (...args) => warnings.push(args.join(' ')) } }, FAST_CONFIG, {
    store,
    now: () => NOW,
    callModel: async () => {
      calls += 1
      return calls === 1 ? 'broken model reply' : UPDATE_JSON
    },
  })
  const session = makeSession('session-b', [])
  const firstEnd = appendTurn(session, 0, '我换成无糖咖啡了。', '好的，记住了。')
  runtime.handleSessionEvent(session, firstEnd)
  await runtime.idle()
  assert.equal(runtime.stats.failures, 1)
  assert.equal(runtime.stats.updates, 0)
  assert.equal(runtime.lastError?.code, 'NOT_JSON')
  assert.equal(runtime.data.cursors['session-b'], undefined)
  assert.equal(runtime.data.digest.version, 0)
  assert.equal(saved, 1, 'a failed model attempt persists usage counters without advancing the digest cursor')
  assert.equal(runtime.data.usage.autoFailures, 1)
  assert.equal(runtime.data.usage.autoCalls, 1)
  assert.match(runtime.data.usage.lastError, /did not contain a JSON object/)
  assert.ok(warnings.some((line) => line.includes('digest update failed')))

  const secondEnd = appendTurn(session, 3, '还有，以后都喝无糖的。', '记住了。')
  runtime.handleSessionEvent(session, secondEnd)
  await runtime.idle()
  assert.equal(calls, 2)
  assert.equal(runtime.stats.updates, 1)
  assert.equal(runtime.data.cursors['session-b'], 5)
  assert.equal(runtime.data.digest.version, 1)
  assert.equal(saved, 2)
  await runtime.dispose()
})

test('runtime ignores subagent and non-completed turns, and autoUpdate false disables all updates', async () => {
  let calls = 0
  const store = {
    loadSync: () => createEmptyStore(),
    async save() {},
  }
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store,
    callModel: async () => {
      calls += 1
      return UPDATE_JSON
    },
  })
  const sub = makeSession('sub', [], { origin: 'subagent', delegationDepth: 1 })
  const subEnd = appendTurn(sub, 0, '子代理请帮我记住长期事实。', '好的。')
  runtime.handleSessionEvent(sub, subEnd)
  const root = makeSession('root', [])
  const abortedEnd = appendTurn(root, 0, '这条任务没有完成。', '中断前回复。')
  abortedEnd.data.reason.kind = 'aborted'
  runtime.handleSessionEvent(root, abortedEnd)
  runtime.handleSessionEvent(root, userEvent(3, '不是 turn/end'))
  await runtime.idle()
  assert.equal(calls, 0)
  assert.equal(runtime.stats.updates + runtime.stats.failures + runtime.stats.skips, 0)
  assert.deepEqual(runtime.data.cursors, {})

  const disabled = createDigestRuntime({ logger: { warn() {} } }, { ...FAST_CONFIG, autoUpdate: false }, {
    store,
    callModel: async () => {
      calls += 1
      return UPDATE_JSON
    },
  })
  const normal = makeSession('normal', [])
  const normalEnd = appendTurn(normal, 0, '我以后都喝无糖拿铁。', '记住了。')
  disabled.handleSessionEvent(normal, normalEnd)
  assert.equal(disabled.handleSessionArchived({ sessionId: 'normal' }), false)
  await disabled.idle()
  assert.equal(calls, 0)
  assert.deepEqual(disabled.data.cursors, {})
  await disabled.dispose()
  await runtime.dispose()
})

test('runtime falls back to sessionQuery observation and releases it', async () => {
  const session = makeSession('persisted-session', [])
  const end = appendTurn(session, 0, '我对花生过敏。', '已记下。')
  let disposed = 0
  let seenArgs
  const ctx = {
    logger: { warn() {} },
    get(name) {
      if (name !== 'sessionQuery') return undefined
      return {
        async observeSession(id, options) {
          seenArgs = { id, options }
          return {
            data: {
              seq: 3,
              async readEvents(from, to) {
                return session.events.filter((event) => event.seq >= from && event.seq < to)
              },
            },
            [Symbol.dispose]() {
              disposed += 1
            },
          }
        },
      }
    },
  }
  const bareSession = { id: 'persisted-session', header: { id: 'persisted-session' } }
  const runtime = createDigestRuntime(ctx, FAST_CONFIG, {
    store: { loadSync: () => createEmptyStore(), async save() {} },
    now: () => NOW,
    callModel: async () => UPDATE_JSON,
  })
  runtime.handleSessionEvent(bareSession, end)
  await runtime.idle()
  assert.deepEqual(seenArgs, { id: 'persisted-session', options: { projectionMode: 'none' } })
  assert.equal(disposed, 1)
  assert.equal(runtime.stats.updates, 1)
  assert.equal(runtime.data.digest.version, 1)
  await runtime.dispose()
})

test('runtime debounces and merges rapid turns for one session into one model call', async () => {
  const prompts = []
  let saved = 0
  const runtime = createDigestRuntime({ logger: { warn() {} } }, { debounceMs: 40, maxDebounceWaitMs: 500 }, {
    store: {
      loadSync: () => createEmptyStore(),
      async save() { saved += 1 },
    },
    now: () => NOW,
    callModel: async (request) => {
      prompts.push(request)
      return UPDATE_JSON
    },
  })
  const session = makeSession('debounce-session', [])
  runtime.handleSessionEvent(session, appendTurn(session, 0, '我以后都喝无糖拿铁。', '记住了。'))
  assert.equal(prompts.length, 0)
  runtime.handleSessionEvent(session, appendTurn(session, 3, '还有，我也对花生过敏。', '好的，记下了。'))
  await runtime.idle()
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].user, /用户：我以后都喝无糖拿铁。/)
  assert.match(prompts[0].user, /用户：还有，我也对花生过敏。/)
  assert.equal(runtime.data.cursors['debounce-session'], 5)
  assert.equal(runtime.data.digest.version, 1)
  assert.equal(runtime.stats.updates, 1)
  assert.equal(runtime.stats.failures, 0)
  assert.equal(saved, 1)
  await runtime.dispose()
})

test('runtime caps the debounce window when turns keep arriving', async () => {
  let calls = 0
  let markCalled
  const called = new Promise((resolve) => { markCalled = resolve })
  const runtime = createDigestRuntime({ logger: { warn() {} } }, { debounceMs: 60, maxDebounceWaitMs: 90 }, {
    store: {
      loadSync: () => createEmptyStore(),
      async save() {},
    },
    now: () => NOW,
    callModel: async () => {
      calls += 1
      markCalled()
      return UPDATE_JSON
    },
  })
  const session = makeSession('debounce-cap', [])
  runtime.handleSessionEvent(session, appendTurn(session, 0, '持续对话第一条。', '收到。'))
  let nextSeq = 3
  const interval = setInterval(() => {
    runtime.handleSessionEvent(session, appendTurn(session, nextSeq, `持续对话补充（第 ${nextSeq} 条）。`, '收到。'))
    nextSeq += 3
  }, 25)
  const calledInTime = await Promise.race([
    called.then(() => true),
    sleep(1000).then(() => false),
  ])
  clearInterval(interval)
  if (calledInTime) await runtime.idle()
  else {
    await runtime.dispose()
    await runtime.idle()
  }
  assert.equal(calledInTime, true)
  assert.equal(calls, 1)
  assert.equal(runtime.stats.updates, 1)
  assert.equal(runtime.stats.failures, 0)
  assert.ok(runtime.data.cursors['debounce-cap'] >= 5)
  await runtime.dispose()
})

test('runtime skips inherited prefixes for side/rewind sessions and clamps an outdated cursor', async () => {
  const prompts = []
  const saved = []
  const initial = createEmptyStore()
  initial.cursors['rewind-old-cursor'] = 0
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store: {
      loadSync: () => initial,
      async save(data) { saved.push(data) },
    },
    initialData: initial,
    now: () => NOW,
    callModel: async (request) => {
      prompts.push(request)
      return UPDATE_JSON
    },
  })
  const cases = [
    ['side-session', 'side', undefined],
    ['rewind-session', 'rewind', undefined],
    ['rewind-old-cursor', 'rewind', 0],
  ]
  for (const [id, origin, presetCursor] of cases) {
    const session = makeSession(id, [], { origin }, { inheritedEventCount: 3 })
    appendTurn(session, 0, '父会话旧消息不应被重摘要。', '父会话旧回复。')
    const end = appendTurn(session, 3, `这是 ${id} 的新消息。`, '新回复。')
    if (presetCursor !== undefined) assert.equal(runtime.data.cursors[id], presetCursor)
    runtime.handleSessionEvent(session, end)
  }
  await runtime.idle()
  assert.equal(prompts.length, 3)
  for (const [i, [id]] of cases.entries()) {
    assert.doesNotMatch(prompts[i].user, /父会话旧消息/)
    assert.match(prompts[i].user, new RegExp(`这是 ${id} 的新消息。`))
  }
  for (const [id] of cases) assert.equal(runtime.data.cursors[id], 5)
  assert.equal(runtime.data.digest.version, 3)
  assert.equal(runtime.stats.failures, 0)
  assert.equal(saved.length, 3)
  await runtime.dispose()
})

test('runtime archive handler cancels that session debounce, returns immediately, and flushes', async () => {
  let calls = 0
  let saved = 0
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  const runtime = createDigestRuntime({ logger: { warn() {} } }, { debounceMs: 5000, maxDebounceWaitMs: 5000 }, {
    store: {
      loadSync: () => createEmptyStore(),
      async save() { saved += 1 },
    },
    now: () => NOW,
    callModel: async () => {
      calls += 1
      markStarted()
      return UPDATE_JSON
    },
  })
  const session = makeSession('archive-live', [])
  runtime.handleSessionEvent(session, appendTurn(session, 0, '归档前最后一轮：请记住我喜欢无糖的。', '记住了。'))
  assert.equal(calls, 0)
  const returned = runtime.handleSessionArchived({ sessionId: 'archive-live' })
  assert.equal(returned, true)
  assert.equal(typeof returned, 'boolean')
  const outcome = await Promise.race([
    started.then(() => 'started'),
    sleep(500).then(() => 'debounce-not-canceled'),
  ])
  if (outcome !== 'started') {
    await runtime.dispose()
    await runtime.idle()
  }
  assert.equal(outcome, 'started')
  await runtime.idle()
  assert.equal(calls, 1)
  assert.equal(runtime.data.cursors['archive-live'], 2)
  assert.equal(runtime.data.digest.version, 1)
  assert.equal(saved, 1)
  await runtime.dispose()
})

test('runtime archive flush can read a stored session through sessionQuery and releases observation', async () => {
  const session = makeSession('archived-persisted', [])
  appendTurn(session, 0, '归档后也应该记住：我对花生过敏。', '好的。')
  let calls = 0
  let saved = 0
  let observedArgs
  let disposedCount = 0
  const ctx = {
    logger: { warn() {} },
    get(name) {
      if (name !== 'sessionQuery') return undefined
      return {
        async observeSession(id, options) {
          observedArgs = { id, options }
          return {
            data: {
              seq: 3,
              inheritedEventCount: 0,
              async readEvents(from, to) {
                return session.events.filter((event) => event.seq >= from && event.seq < to)
              },
            },
            [Symbol.dispose]() { disposedCount += 1 },
          }
        },
      }
    },
  }
  const runtime = createDigestRuntime(ctx, FAST_CONFIG, {
    store: {
      loadSync: () => createEmptyStore(),
      async save() { saved += 1 },
    },
    now: () => NOW,
    callModel: async () => {
      calls += 1
      return UPDATE_JSON
    },
  })
  assert.equal(runtime.handleSessionArchived({ sessionId: 'archived-persisted' }), true)
  await runtime.idle()
  assert.deepEqual(observedArgs, { id: 'archived-persisted', options: { projectionMode: 'none' } })
  assert.equal(disposedCount, 1)
  assert.equal(calls, 1)
  assert.equal(runtime.data.cursors['archived-persisted'], 2)
  assert.equal(runtime.data.digest.version, 1)
  assert.equal(saved, 1)
  await runtime.dispose()
})

test('runtime dispose drops pending debounced turns and does not call the model', async () => {
  let calls = 0
  let saved = 0
  const runtime = createDigestRuntime({ logger: { warn() {} } }, { debounceMs: 100, maxDebounceWaitMs: 100 }, {
    store: {
      loadSync: () => createEmptyStore(),
      async save() { saved += 1 },
    },
    now: () => NOW,
    callModel: async () => {
      calls += 1
      return UPDATE_JSON
    },
  })
  const session = makeSession('dispose-pending', [])
  runtime.handleSessionEvent(session, appendTurn(session, 0, '这条消息不应在卸载后触发模型。', '好的。'))
  runtime.dispose()
  await runtime.idle()
  await sleep(130)
  assert.equal(calls, 0)
  assert.equal(saved, 0)
  assert.deepEqual(runtime.data.cursors, {})
  assert.equal(runtime.stats.failures, 0)
  assert.equal(runtime.handleSessionArchived({ sessionId: 'dispose-pending' }), false)
})

test('runtime dispose aborts an in-flight model call, skips queued jobs and logs no failure', async () => {
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  let aborted = false
  let saved = 0
  const calls = []
  const warnings = []
  const runtime = createDigestRuntime({
    logger: { warn: (...args) => warnings.push(args.map(String).join(' ')) },
  }, FAST_CONFIG, {
    store: {
      loadSync: () => createEmptyStore(),
      async save() { saved += 1 },
    },
    now: () => NOW,
    callModel: (request) => new Promise((resolve, reject) => {
      calls.push(request.sessionId)
      if (calls.length === 1) {
        request.signal.addEventListener('abort', () => {
          aborted = true
          reject(request.signal.reason ?? new Error('aborted'))
        }, { once: true })
        markStarted()
        return
      }
      resolve(UPDATE_JSON)
    }),
  })
  const first = makeSession('dispose-first', [])
  runtime.handleSessionEvent(first, appendTurn(first, 0, '第一条重要消息。', '好的。'))
  await started
  const second = makeSession('dispose-second', [])
  runtime.handleSessionEvent(second, appendTurn(second, 0, '第二条消息不应调用模型。', '好的。'))
  await sleep(15)
  assert.deepEqual(calls, ['dispose-first'])
  runtime.dispose()
  await runtime.idle()
  assert.equal(aborted, true)
  assert.deepEqual(calls, ['dispose-first'])
  assert.equal(saved, 0)
  assert.equal(runtime.stats.failures, 0)
  assert.equal(runtime.lastError, null)
  assert.equal(warnings.length, 0)
  assert.deepEqual(runtime.data.cursors, {})
})

function makeMemoryStore() {
  const saved = []
  return {
    saved,
    store: {
      loadSync: () => createEmptyStore(),
      async save(data) { saved.push(data) },
    },
  }
}

test('manual memory sync rewrites the whole digest once, persists lastSync, and leaves cursors alone', async () => {
  const { store, saved } = makeMemoryStore()
  const calls = []
  let sourceCalls = 0
  let seenArgs
  const source = {
    id: 'fake-source',
    name: 'Synthetic Hub',
    reviewed: true,
    description: 'synthetic reviewed source',
    async collect(args) {
      sourceCalls += 1
      seenArgs = args
      return {
        name: 'Synthetic Hub',
        reviewed: true,
        entriesUsed: 3,
        entriesTotal: 4,
        entriesOmitted: 1,
        chars: 120,
        maxChars: 80000,
        text: '### 来源条目 1\nid：CON-000001\n类型：constraint\n标题：先备份再修改\n正文：改文件前先做完整快照备份。',
      }
    },
  }
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store,
    memorySources: [source],
    now: () => NOW,
    workspaceRoot: 'C:/synthetic/workspace',
    callModel: async (prompt) => {
      calls.push(prompt)
      return JSON.stringify({
        action: 'update',
        summary: '## 约束与决定\n- 修改文件前必须先做完整快照备份。\n## 近期项目与进展\n- 正在整理记忆摘要插件。',
        reason: '把已审核的 Hub 约束融入项目进展',
      })
    },
  })
  assert.deepEqual(runtime.listMemorySources(), [
    { id: 'fake-source', name: 'Synthetic Hub', reviewed: true, description: 'synthetic reviewed source' },
  ])
  const result = await runtime.syncMemorySource('fake-source')
  assert.equal(result.ok, true)
  assert.equal(result.source, 'fake-source')
  assert.equal(result.sourceName, 'Synthetic Hub')
  assert.equal(result.changed, true)
  assert.equal(result.versionBefore, 0)
  assert.equal(result.versionAfter, 1)
  assert.equal(result.entriesUsed, 3)
  assert.equal(result.entriesTotal, 4)
  assert.equal(result.entriesOmitted, 1)
  assert.equal(result.entriesChars, 120)
  assert.equal(result.reason, '把已审核的 Hub 约束融入项目进展')
  assert.equal(sourceCalls, 1)
  assert.equal(seenArgs.workspaceRoot, 'C:/synthetic/workspace')
  assert.equal(seenArgs.now, NOW)
  assert.equal(seenArgs.settings.memorySyncMaxChars, 80000)
  assert.equal(calls.length, 1)
  assert.match(calls[0].system, /筛选出关于用户的长期个人记忆/)
  assert.match(calls[0].system, /不设字数上限/)
  assert.match(calls[0].system, /不列清单或表格/)
  assert.match(calls[0].system, /引用、转述、假设、玩笑、截图/)
  assert.match(calls[0].system, /已由用户审核/)
  assert.match(calls[0].system, /涉及用户信息且与旧摘要冲突时，以来源材料为准/)
  assert.match(calls[0].system, /不要输出来源编号、条目标题或同步过程/)
  assert.match(calls[0].user, /<current_summary>\n（当前没有摘要）\n<\/current_summary>/)
  assert.match(calls[0].user, /来源名称：Synthetic Hub/)
  assert.match(calls[0].user, /来源条目：4 条（另有 1 条因本次同步预算未纳入）/)
  assert.match(calls[0].user, /正文：改文件前先做完整快照备份。/)
  assert.equal(calls[0].maxTokens, 4096)
  assert.ok(calls[0].signal instanceof AbortSignal)
  assert.equal(calls[0].sessionId, undefined)
  assert.equal(saved.length, 1)
  assert.equal(runtime.data.digest.version, 1)
  assert.equal(runtime.data.digest.lastChange.action, 'memory-sync')
  assert.deepEqual(runtime.data.digest.lastSync, { source: 'fake-source', at: NOW.toISOString(), entryCount: 3 })
  assert.equal(runtime.data.digest.lastSource, null)
  assert.deepEqual(runtime.data.cursors, {})
  assert.equal('keywords' in runtime.data.digest, false)
  assert.equal(runtime.stats.syncs, 1)
  assert.equal(runtime.stats.updates, 0)
  assert.equal(runtime.stats.failures, 0)
  assert.equal(saved[0], runtime.data)
  await runtime.dispose()
})

test('manual memory sync returns structured expected errors and handles noop without saving', async () => {
  const { store, saved } = makeMemoryStore()
  let modelCalls = 0
  const sources = [
    {
      id: 'empty',
      name: 'Empty',
      async collect() { throw new MemorySourceError('MEMORY_SOURCE_EMPTY', 'nothing approved') },
    },
    {
      id: 'blank',
      name: 'Blank',
      async collect() { return { entriesUsed: 0, entriesTotal: 0, entriesOmitted: 0, text: 'x' } },
    },
    {
      id: 'noop',
      name: 'Noop',
      async collect() { return { entriesUsed: 1, entriesTotal: 1, entriesOmitted: 0, text: 'material', name: 'Noop' } },
    },
  ]
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store,
    memorySources: sources,
    now: () => NOW,
    workspaceRoot: 'C:/synthetic/workspace',
    callModel: async () => {
      modelCalls += 1
      return '{"action":"noop"}'
    },
  })
  const missing = await runtime.syncMemorySource('missing')
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'UNKNOWN_SOURCE')
  assert.equal(modelCalls, 0)
  const empty = await runtime.syncMemorySource('empty')
  assert.deepEqual(empty, { ok: false, code: 'MEMORY_SOURCE_EMPTY', error: 'nothing approved' })
  assert.equal(modelCalls, 0)
  const blank = await runtime.syncMemorySource('blank')
  assert.equal(blank.ok, false)
  assert.equal(blank.code, 'MEMORY_SOURCE_EMPTY')
  assert.equal(modelCalls, 0)
  const noop = await runtime.syncMemorySource('noop')
  assert.equal(noop.ok, true)
  assert.equal(noop.changed, false)
  assert.equal(noop.versionBefore, 0)
  assert.equal(noop.versionAfter, 0)
  assert.equal(modelCalls, 1)
  assert.equal(saved.length, 1, 'noop persists usage counters but leaves the digest unchanged')
  assert.equal(saved[0].digest.version, 0)
  assert.equal(saved[0].usage.manualSyncCalls, 1)
  assert.equal(saved[0].usage.manualSyncSuccesses, 1)
  assert.equal(runtime.data.digest.version, 0)
  assert.equal(runtime.data.digest.lastSync, null)
  assert.equal(runtime.stats.syncs, 0)
  assert.equal(runtime.stats.failures, 0)
  await runtime.dispose()
  const afterDispose = await runtime.syncMemorySource('noop')
  assert.equal(afterDispose.ok, false)
  assert.equal(afterDispose.code, 'DISPOSED')
})

test('manual memory sync reports model validation failure without changing state and records a failure', async () => {
  const { store, saved } = makeMemoryStore()
  const warnings = []
  const source = {
    id: 'bad-model',
    name: 'Source',
    async collect() { return { entriesUsed: 2, entriesTotal: 2, entriesOmitted: 0, text: 'material' } },
  }
  const runtime = createDigestRuntime({ logger: { warn: (...args) => warnings.push(args.join(' ')) } }, FAST_CONFIG, {
    store,
    memorySources: [source],
    now: () => NOW,
    workspaceRoot: 'C:/synthetic/workspace',
    callModel: async () => 'not json at all',
  })
  const result = await runtime.syncMemorySource('bad-model')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'NOT_JSON')
  assert.match(result.error, /did not contain a JSON object/)
  assert.equal(saved.length, 1, 'invalid model output records a failed manual call without changing the digest')
  assert.equal(saved[0].digest.version, 0)
  assert.equal(saved[0].usage.manualSyncCalls, 1)
  assert.equal(saved[0].usage.manualSyncFailures, 1)
  assert.match(saved[0].usage.lastError, /did not contain a JSON object/)
  assert.equal(runtime.data.digest.version, 0)
  assert.equal(runtime.data.digest.lastSync, null)
  assert.equal(runtime.stats.syncs, 0)
  assert.equal(runtime.stats.failures, 1)
  assert.equal(runtime.lastError?.code, 'NOT_JSON')
  assert.ok(warnings.some((line) => line.includes('manual memory sync failed')))
  await runtime.dispose()
})

test('session events never read memory sources; latest observed session cwd is passed as sync workspace', async () => {
  const { store } = makeMemoryStore()
  let sourceCalls = 0
  let seenWorkspace
  const source = {
    id: 'tracked',
    name: 'Tracked',
    reviewed: true,
    async collect(args) {
      sourceCalls += 1
      seenWorkspace = args.workspaceRoot
      return { entriesUsed: 1, entriesTotal: 1, entriesOmitted: 0, text: 'material', name: 'Tracked' }
    },
  }
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store,
    memorySources: [source],
    now: () => NOW,
    callModel: async (prompt) => (prompt.user.includes('<memory_source') ? '{"action":"noop"}' : UPDATE_JSON),
  })
  const session = makeSession('with-cwd', [])
  session.header.cwd = 'C:/synthetic/session-workspace'
  runtime.handleSessionEvent(session, appendTurn(session, 0, '这是一条自动摘要消息。', '收到。'))
  await runtime.idle()
  assert.equal(runtime.stats.updates, 1)
  assert.equal(sourceCalls, 0, 'automatic session events must never collect an external memory source')
  const result = await runtime.syncMemorySource('tracked')
  assert.equal(result.ok, true)
  assert.equal(result.changed, false)
  assert.equal(sourceCalls, 1)
  assert.equal(seenWorkspace, 'C:/synthetic/session-workspace')
  await runtime.dispose()
})

test('manual sync falls back to the most recently updated session cwd when no event was observed yet', async () => {
  let listed = 0
  let seenWorkspace
  let listSignal
  const ctx = {
    logger: { warn() {} },
    get(name) {
      if (name !== 'sessionController') return undefined
      return {
        async list(_options, signal) {
          listed += 1
          listSignal = signal
          return {
            items: [
              { sessionId: 'missing-cwd', updatedAt: 9999, cwd: '' },
              { sessionId: 'older', updatedAt: 10, cwd: 'C:/synthetic/older' },
              { sessionId: 'recent', updatedAt: 30, cwd: 'C:/synthetic/recent-workspace' },
              { sessionId: 'middle', updatedAt: 20, cwd: 'C:/synthetic/middle' },
            ],
          }
        },
      }
    },
  }
  const runtime = createDigestRuntime(ctx, FAST_CONFIG, {
    store: { loadSync: () => createEmptyStore(), async save() {} },
    now: () => NOW,
    memorySources: [{
      id: 'fallback',
      name: 'Fallback',
      async collect(args) {
        seenWorkspace = args.workspaceRoot
        return { entriesUsed: 1, entriesTotal: 1, entriesOmitted: 0, text: 'material', name: 'Fallback' }
      },
    }],
    callModel: async () => '{"action":"noop"}',
  })
  const result = await runtime.syncMemorySource('fallback')
  assert.equal(result.ok, true)
  assert.equal(listed, 1)
  assert.ok(listSignal instanceof AbortSignal)
  assert.equal(seenWorkspace, 'C:/synthetic/recent-workspace')
  await runtime.dispose()
})

test('manual memory sync joins the serialized queue after an in-flight automatic update', async () => {
  const { store } = makeMemoryStore()
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let modelCalls = 0
  let sourceCalls = 0
  let digestVersionWhenCollected = null
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store,
    now: () => NOW,
    workspaceRoot: 'C:/synthetic/workspace',
    memorySources: [{
      id: 'ordered',
      name: 'Ordered',
      reviewed: true,
      async collect() {
        sourceCalls += 1
        digestVersionWhenCollected = runtime.data.digest.version
        return { entriesUsed: 1, entriesTotal: 1, entriesOmitted: 0, text: 'material', name: 'Ordered' }
      },
    }],
    callModel: async (prompt) => {
      modelCalls += 1
      if (modelCalls === 1) {
        assert.match(prompt.user, /<new_conversation>/)
        markStarted()
        await gate
        return UPDATE_JSON
      }
      assert.match(prompt.user, /<memory_source/)
      assert.match(prompt.user, /用户改吃素了/)
      return JSON.stringify({
        action: 'update',
        summary: '## 偏好与约定\n- 用户改吃素了，推荐食物不要含肉。\n## 约束与决定\n- 记录来源整理。',
        reason: '把已审核来源与自动摘要融合',
      })
    },
  })
  const session = makeSession('queue-session', [])
  runtime.handleSessionEvent(session, appendTurn(session, 0, '我改吃素了。', '记住了。'))
  await started
  const syncPromise = runtime.syncMemorySource('ordered')
  await sleep(15)
  assert.equal(sourceCalls, 0, 'sync must wait for the in-flight automatic job')
  release()
  const result = await syncPromise
  assert.equal(result.ok, true)
  assert.equal(result.changed, true)
  assert.equal(result.versionBefore, 1)
  assert.equal(result.versionAfter, 2)
  assert.equal(sourceCalls, 1)
  assert.equal(digestVersionWhenCollected, 1)
  assert.equal(modelCalls, 2)
  assert.equal(runtime.data.digest.version, 2)
  assert.deepEqual(runtime.data.digest.lastSync, { source: 'ordered', at: NOW.toISOString(), entryCount: 1 })
  assert.equal(runtime.data.cursors['queue-session'], 2)
  await runtime.idle()
  await runtime.dispose()
})

test('manual sync snapshots the prior digest; restore creates new versions, keeps cursors, and can be undone', async () => {
  const RESTORE_NOW = '2026-12-28T02:00:00.000Z'
  const UNDO_NOW = '2026-12-28T03:00:00.000Z'
  const { store, saved } = makeMemoryStore()
  let sourceCalls = 0
  let autoCalls = 0
  const modelCalls = []
  const runtime = createDigestRuntime({ logger: { warn() {} } }, { ...FAST_CONFIG, snapshotLimit: 10 }, {
    store,
    now: () => NOW,
    workspaceRoot: 'C:/synthetic/workspace',
    memorySources: [{
      id: 'fake-source',
      name: 'Synthetic Hub',
      reviewed: true,
      async collect() {
        sourceCalls += 1
        return { entriesUsed: 2, entriesTotal: 2, entriesOmitted: 0, text: '合成来源材料', name: 'Synthetic Hub' }
      },
    }],
    callModel: async (prompt) => {
      modelCalls.push(prompt)
      if (prompt.user.includes('<memory_source')) {
        return JSON.stringify({
          action: 'update',
          summary: '## 来源整理\n- Hub 约束已融入摘要。',
          reason: '手动融合',
        })
      }
      autoCalls += 1
      return autoCalls === 1
        ? JSON.stringify({ action: 'update', summary: '## 自动记忆\n- 第一版事实。', reason: '自动一' })
        : JSON.stringify({ action: 'update', summary: '## 自动记忆\n- 第三版事实。', reason: '自动二' })
    },
  })

  const session = makeSession('snap-session', [])
  runtime.handleSessionEvent(session, appendTurn(session, 0, '第一段合成事实。', '已记下。'))
  await runtime.idle()
  assert.equal(runtime.data.digest.version, 1)
  assert.deepEqual(runtime.data.snapshots, [])

  const sync = await runtime.syncMemorySource('fake-source')
  assert.equal(sync.ok, true)
  assert.equal(sync.changed, true)
  assert.equal(sync.versionBefore, 1)
  assert.equal(sync.versionAfter, 2)
  assert.equal(sourceCalls, 1)
  assert.equal(runtime.data.digest.version, 2)
  assert.equal(runtime.data.snapshots.length, 1)
  assert.equal(runtime.data.snapshots[0].version, 1)
  assert.equal(runtime.data.snapshots[0].reason, 'before-memory-sync')
  assert.equal(runtime.data.snapshots[0].savedAt, NOW.toISOString())
  assert.equal(runtime.data.snapshots[0].digest.summary, '## 自动记忆\n- 第一版事实。')
  assert.equal('keywords' in runtime.data.snapshots[0].digest, false)
  assert.deepEqual(runtime.data.cursors, { 'snap-session': 2 })
  assert.equal(runtime.stats.syncs, 1)

  runtime.handleSessionEvent(session, appendTurn(session, 3, '第二段合成事实。', '好的。'))
  await runtime.idle()
  assert.equal(runtime.data.digest.version, 3)
  assert.equal(runtime.data.digest.summary, '## 自动记忆\n- 第三版事实。')
  assert.deepEqual(runtime.data.snapshots.map((item) => item.version), [1, 2])
  assert.deepEqual(runtime.data.snapshots.map((item) => item.reason), ['before-memory-sync', 'before-update'])
  assert.equal(runtime.data.snapshots[1].digest.summary, '## 来源整理\n- Hub 约束已融入摘要。')
  assert.deepEqual(runtime.data.cursors, { 'snap-session': 5 })

  const listed = runtime.listDigestSnapshots()
  assert.deepEqual(listed.map((item) => item.version), [2, 1], 'newest snapshot first')
  assert.equal(listed[0].digest.lastSync.source, 'fake-source')
  listed[0].digest.lastChange.reason = '外部污染'
  listed[0].digest.lastSync.source = 'tampered'
  assert.equal(runtime.data.snapshots[1].digest.lastChange.reason, '手动融合')
  assert.equal(runtime.data.snapshots[1].digest.lastSync.source, 'fake-source')

  const savesBeforeRestore = saved.length
  const callsBeforeRestore = modelCalls.length
  const restored = await runtime.restoreDigestSnapshot(1, { now: RESTORE_NOW })
  assert.equal(restored.ok, true)
  assert.equal(restored.changed, true)
  assert.equal(restored.restoredFrom, 1)
  assert.equal(restored.versionBefore, 3)
  assert.equal(restored.versionAfter, 4)
  assert.equal(restored.updatedAt, RESTORE_NOW)
  assert.equal('keywords' in restored, false)
  assert.equal(restored.reason, '恢复自历史摘要')
  assert.equal(modelCalls.length, callsBeforeRestore, 'restore never calls a model')
  assert.equal(saved.length, savesBeforeRestore + 1)
  assert.equal(saved.at(-1), runtime.data)
  assert.equal(runtime.data.digest.version, 4)
  assert.equal(runtime.data.digest.summary, '## 自动记忆\n- 第一版事实。')
  assert.equal('keywords' in runtime.data.digest, false)
  assert.equal(runtime.data.digest.updatedAt, RESTORE_NOW)
  assert.deepEqual(runtime.data.digest.lastChange, { action: 'restore', reason: '恢复自历史摘要', at: RESTORE_NOW })
  assert.equal(runtime.data.digest.lastSync, null)
  assert.deepEqual(runtime.data.digest.lastSource, { sessionId: 'snap-session', throughSeq: 2 })
  assert.deepEqual(runtime.data.cursors, { 'snap-session': 5 }, 'cursors keep their forward progress')
  assert.deepEqual(runtime.data.snapshots.map((item) => item.version), [1, 2, 3])
  assert.deepEqual(runtime.data.snapshots.map((item) => item.reason), ['before-memory-sync', 'before-update', 'before-restore'])
  assert.equal(runtime.data.snapshots[2].digest.summary, '## 自动记忆\n- 第三版事实。')
  assert.equal(runtime.data.snapshots[2].savedAt, RESTORE_NOW)
  assert.equal(runtime.stats.restores, 1)
  assert.equal(runtime.stats.updates, 2)
  assert.equal(runtime.stats.failures, 0)

  const undoTarget = runtime.listDigestSnapshots()
  assert.deepEqual(undoTarget.map((item) => item.version), [3, 2, 1])
  const undo = await runtime.restoreDigestSnapshot(3, { now: UNDO_NOW })
  assert.equal(undo.ok, true)
  assert.equal(undo.changed, true)
  assert.equal(undo.restoredFrom, 3)
  assert.equal(undo.versionBefore, 4)
  assert.equal(undo.versionAfter, 5)
  assert.equal(runtime.data.digest.summary, '## 自动记忆\n- 第三版事实。')
  assert.deepEqual(runtime.data.snapshots.map((item) => item.version), [1, 2, 3, 4])
  assert.equal(runtime.data.snapshots[3].reason, 'before-restore')
  assert.equal(runtime.data.snapshots[3].digest.version, 4)
  assert.equal(runtime.data.snapshots[3].digest.summary, '## 自动记忆\n- 第一版事实。')
  assert.equal(runtime.stats.restores, 2)

  const savesAfterUndo = saved.length
  const same = await runtime.restoreDigestSnapshot(3, { now: '2026-12-28T04:00:00.000Z' })
  assert.equal(same.ok, true)
  assert.equal(same.changed, false)
  assert.equal(same.restoredFrom, 3)
  assert.equal(same.versionBefore, 5)
  assert.equal(same.versionAfter, 5)
  assert.equal(same.reason, null)
  assert.equal(saved.length, savesAfterUndo, 'identical restored content does not save')
  assert.equal(runtime.data.digest.version, 5)
  assert.equal(runtime.stats.restores, 2)

  const missing = await runtime.restoreDigestSnapshot(99)
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'UNKNOWN_SNAPSHOT')
  const invalid = await runtime.restoreDigestSnapshot('1')
  assert.equal(invalid.ok, false)
  assert.equal(invalid.code, 'UNKNOWN_SNAPSHOT')
  assert.equal(saved.length, savesAfterUndo)
  assert.equal(runtime.stats.failures, 0)
  await runtime.dispose()
  const afterDispose = await runtime.restoreDigestSnapshot(1)
  assert.equal(afterDispose.ok, false)
  assert.equal(afterDispose.code, 'DISPOSED')
})

test('digest restore reports a storage failure without switching to the unsaved state', async () => {
  const initial = createEmptyStore()
  initial.digest = {
    ...initial.digest,
    version: 3,
    summary: '当前稳定摘要',
    updatedAt: NOW.toISOString(),
  }
  initial.snapshots = [{
    version: 1,
    savedAt: NOW.toISOString(),
    reason: 'before-update',
    digest: { ...createEmptyDigest(), version: 1, summary: '旧版稳定摘要', updatedAt: NOW.toISOString() },
  }]
  const warnings = []
  let saveCalls = 0
  const runtime = createDigestRuntime({ logger: { warn: (...args) => warnings.push(args.join(' ')) } }, FAST_CONFIG, {
    store: {
      loadSync: () => initial,
      async save() {
        saveCalls += 1
        throw new Error('synthetic disk full')
      },
    },
    now: () => NOW,
    callModel: async () => {
      throw new Error('restore must not call a model')
    },
  })
  const result = await runtime.restoreDigestSnapshot(1, { now: '2026-12-28T02:00:00.000Z' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'RESTORE_FAILED')
  assert.match(result.error, /synthetic disk full/)
  assert.equal(saveCalls, 1)
  assert.equal(runtime.data, initial)
  assert.equal(runtime.data.digest.version, 3)
  assert.equal(runtime.data.digest.summary, '当前稳定摘要')
  assert.deepEqual(runtime.data.snapshots.map((item) => item.version), [1])
  assert.equal(runtime.stats.restores, 0)
  assert.equal(runtime.stats.failures, 1)
  assert.match(runtime.lastError?.message ?? '', /synthetic disk full/)
  assert.ok(warnings.some((line) => line.includes('digest restore failed')))
  await runtime.dispose()
})

function makeAuxiliaryHost({
  withAuxiliary = true,
  resolveError = false,
  chunks,
  withLlm = true,
  withPrimary = true,
  catalog,
} = {}) {
  const record = {
    bindings: [],
    resolutions: [],
    prepares: [],
    streams: [],
    warnings: [],
    primaryResults: [],
    configureCalls: 0,
    catalogCalls: 0,
  }
  let slot
  class FakeAuxiliaryModel {
    static bindSlot(ctxArg, descriptor, origin) {
      record.bindings.push({ ctx: ctxArg, descriptor, origin })
      slot = {
        async resolve(primary, signal) {
          const primaryRoute = primary()
          record.primaryResults.push(primaryRoute)
          record.resolutions.push({ signal })
          if (resolveError) throw new Error('mock route failure')
          return {
            route: { provider: 'aux-provider', model: 'aux-model' },
            requestedEffort: 'lowest',
            configure(controls) {
              record.configureCalls += 1
              return { ...controls, reasoningEffort: 'lowest', configured: true }
            },
          }
        },
      }
      return slot
    }
  }
  const auxiliary = withAuxiliary ? new FakeAuxiliaryModel() : undefined
  const llm = {
    async prepareCall(config, signal, configure) {
      record.prepares.push({ config, signal, configure })
      const finalConfig = typeof configure === 'function'
        ? configure({ ...config }, { provider: config.provider, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } })
        : { ...config }
      return {
        config: finalConfig,
        stream(options) {
          record.streams.push(options)
          return (async function* generate() {
            for (const chunk of chunks ?? [
              { type: 'text-delta', index: 0, text: '{"action":"update",' },
              { type: 'text-delta', index: 0, text: '"summary":"ok"}' },
              { type: 'finish', reason: { kind: 'stop' } },
            ]) {
              yield chunk
            }
          })()
        },
      }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'auxiliaryModel') return auxiliary
      if (name === 'llm') return withLlm ? llm : undefined
      if (name === 'agentDefaultModel') {
        if (!withPrimary) return undefined
        return {
          currentSelection: () => ({
            provider: 'primary-provider',
            model: 'primary-model',
            reasoningEffort: 'high',
          }),
        }
      }
      if (name === 'modelController' && catalog !== undefined) {
        return {
          async catalog() {
            record.catalogCalls += 1
            return typeof catalog === 'function' ? catalog() : structuredClone(catalog)
          },
        }
      }
      return undefined
    },
  }
  const logger = { warn: (...args) => record.warnings.push(args.map(String).join(' ')) }
  return { ctx, logger, record }
}

test('auxiliary caller binds one builtin task and streams the selected auxiliary route', async () => {
  const { ctx, logger, record } = makeAuxiliaryHost()
  const callModel = createAuxiliaryCaller(ctx, BASE_SETTINGS, logger)
  const controller = new AbortController()
  const raw = await callModel({
    system: 'synthetic system prompt',
    user: 'synthetic user prompt',
    maxTokens: 2048,
    sessionId: 'session-mock',
    signal: controller.signal,
  })
  assert.equal(raw, '{"action":"update","summary":"ok"}')
  assert.equal(record.bindings.length, 1)
  assert.equal(record.bindings[0].ctx, ctx)
  assert.equal(record.bindings[0].origin, 'builtin')
  assert.deepEqual(record.bindings[0].descriptor, {
    id: DIGEST_TASK_ID,
    label: { en: 'Memory digest', zh: '记忆摘要' },
    defaultModel: 'auxiliary',
    defaultEffort: 'lowest',
  })
  assert.equal(DIGEST_TASK_ID, 'memory-summary-digest')
  assert.deepEqual(record.primaryResults, [{ provider: 'primary-provider', model: 'primary-model' }])
  assert.equal(record.resolutions.length, 1)
  assert.equal(record.resolutions[0].signal, controller.signal)
  assert.equal(record.configureCalls, 1)
  assert.equal(record.prepares.length, 1)
  assert.equal(record.prepares[0].config.provider, 'aux-provider')
  assert.equal(record.prepares[0].config.model, 'aux-model')
  assert.equal(record.prepares[0].config.maxTokens, 2048)
  assert.equal(record.prepares[0].signal, controller.signal)
  assert.equal(typeof record.prepares[0].configure, 'function')
  assert.equal(record.streams.length, 1)
  const streamOptions = record.streams[0]
  assert.equal(streamOptions.provider, 'aux-provider')
  assert.equal(streamOptions.model, 'aux-model')
  assert.equal(streamOptions.maxTokens, 2048)
  assert.equal(streamOptions.reasoningEffort, 'lowest')
  assert.equal(streamOptions.configured, true)
  assert.equal(streamOptions.system, 'synthetic system prompt')
  assert.equal(streamOptions.sessionId, 'session-mock')
  assert.equal(streamOptions.signal, controller.signal)
  assert.deepEqual(streamOptions.messages, [
    { role: 'user', content: [{ type: 'text', text: 'synthetic user prompt' }] },
  ])
})

test('auxiliary caller falls back to the primary route when task resolution fails or no service exists', async () => {
  for (const hostOptions of [{ resolveError: true }, { withAuxiliary: false }]) {
    const { ctx, logger, record } = makeAuxiliaryHost(hostOptions)
    const callModel = createAuxiliaryCaller(ctx, BASE_SETTINGS, logger)
    const raw = await callModel({
      system: 's',
      user: 'u',
      maxTokens: 1024,
      sessionId: 'session-fallback',
      signal: new AbortController().signal,
    })
    assert.equal(raw, '{"action":"update","summary":"ok"}')
    assert.equal(record.prepares.length, 1)
    assert.equal(record.prepares[0].config.provider, 'primary-provider')
    assert.equal(record.prepares[0].config.model, 'primary-model')
    assert.equal(record.prepares[0].configure, undefined)
    assert.equal(record.streams[0].provider, 'primary-provider')
    assert.equal(record.streams[0].model, 'primary-model')
    if (hostOptions.resolveError) {
      assert.ok(record.warnings.some((line) => line.includes('auxiliary route resolution failed')))
    } else {
      assert.equal(record.bindings.length, 0)
    }
  }
})

test('auxiliary caller rejects non-stop finishes, empty responses, missing llm and missing routes', async () => {
  const length = makeAuxiliaryHost({ chunks: [{ type: 'finish', reason: { kind: 'length' } }] })
  await assert.rejects(
    createAuxiliaryCaller(length.ctx, BASE_SETTINGS, length.logger)({
      system: 's',
      user: 'u',
      maxTokens: 1024,
    }),
    /did not finish cleanly \(length\)/,
  )

  const empty = makeAuxiliaryHost({ chunks: [{ type: 'finish', reason: { kind: 'stop' } }] })
  await assert.rejects(
    createAuxiliaryCaller(empty.ctx, BASE_SETTINGS, empty.logger)({
      system: 's',
      user: 'u',
      maxTokens: 1024,
    }),
    /empty response/,
  )

  const noLlm = makeAuxiliaryHost({ withLlm: false })
  await assert.rejects(
    createAuxiliaryCaller(noLlm.ctx, BASE_SETTINGS, noLlm.logger)({
      system: 's',
      user: 'u',
      maxTokens: 1024,
    }),
    /llm service is unavailable/,
  )

  const noRoute = makeAuxiliaryHost({ withAuxiliary: false, withPrimary: false })
  await assert.rejects(
    createAuxiliaryCaller(noRoute.ctx, BASE_SETTINGS, noRoute.logger)({
      system: 's',
      user: 'u',
      maxTokens: 1024,
    }),
    /no model route/,
  )
})

test('auxiliary caller honors an explicit model choice and applies the lowest supported reasoning effort', async () => {
  const { ctx, logger, record } = makeAuxiliaryHost()
  let choice = { provider: 'chosen-provider', model: 'chosen-model' }
  const callModel = createAuxiliaryCaller(ctx, BASE_SETTINGS, logger, () => choice)
  const raw = await callModel({ system: 's', user: 'u', maxTokens: 1024 })
  assert.equal(raw, '{"action":"update","summary":"ok"}')
  assert.equal(record.resolutions.length, 0, 'explicit choice does not consult the shared auxiliary slot')
  assert.equal(record.prepares.length, 1)
  assert.equal(record.prepares[0].config.provider, 'chosen-provider')
  assert.equal(record.prepares[0].config.model, 'chosen-model')
  assert.equal(record.prepares[0].config.maxTokens, 1024)
  assert.equal(typeof record.prepares[0].configure, 'function')
  const configured = record.prepares[0].configure(
    { provider: 'chosen-provider', model: 'chosen-model' },
    { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
  )
  assert.equal(configured.reasoningEffort, 'low')
  assert.equal(record.streams[0].provider, 'chosen-provider')
  assert.equal(record.streams[0].reasoningEffort, 'low')

  choice = { provider: 'second-provider', model: 'second-model' }
  await callModel({ system: 's', user: 'u', maxTokens: 512 })
  assert.equal(record.prepares[1].config.provider, 'second-provider')
  assert.equal(record.prepares[1].config.model, 'second-model')
  assert.equal(record.resolutions.length, 0)

  choice = null
  await callModel({ system: 's', user: 'u', maxTokens: 512 })
  assert.equal(record.resolutions.length, 1, 'clearing the choice follows the DSH auxiliary slot again')
  assert.equal(record.prepares[2].config.provider, 'aux-provider')
  assert.equal(record.prepares[2].config.model, 'aux-model')
})

test('runtime reads the live callable model catalog, validates choices and persists only valid preferences', async () => {
  const cat = {
    groups: [
      {
        id: 'p1', name: ' Provider One ', models: [
          { id: 'm1', name: 'Model One', description: 'hidden', badge: 'new' },
          { id: 'm1', name: 'duplicate ignored' },
        ],
      },
      { id: 'p2', name: 'Provider Two', models: [{ id: 'm2', name: 'Model Two' }] },
      { id: 'empty', name: 'Empty Provider', models: [] },
    ],
    failures: [{ id: 'broken', name: 'Broken Provider', message: 'do-not-expose-provider-error' }],
  }
  let currentCatalog = structuredClone(cat)
  const host = makeAuxiliaryHost({ catalog: () => typeof currentCatalog === 'function' ? currentCatalog() : structuredClone(currentCatalog) })
  const saved = []
  const store = {
    loadSync: () => createEmptyStore(),
    async save(data) { saved.push(structuredClone(data)) },
  }
  const runtime = createDigestRuntime(host.ctx, FAST_CONFIG, {
    store, now: () => NOW, callModel: async () => UPDATE_JSON, memorySources: [], logger: host.logger,
  })
  try {
    const info = await runtime.getAuxiliaryModelState()
    assert.deepEqual(info, {
      selected: null,
      groups: [
        { id: 'p1', name: 'Provider One', models: [{ id: 'm1', name: 'Model One' }] },
        { id: 'p2', name: 'Provider Two', models: [{ id: 'm2', name: 'Model Two' }] },
      ],
      catalogAvailable: true,
      selectedAvailable: true,
      unavailableProviders: 1,
    })
    assert.equal(JSON.stringify(info).includes('do-not-expose-provider-error'), false)
    assert.equal(host.record.catalogCalls, 1)

    let result = await runtime.setAuxiliaryModel({ provider: 'p1', model: 'm1' })
    assert.deepEqual(result, { ok: true, changed: true, auxiliaryModel: { provider: 'p1', model: 'm1' } })
    assert.deepEqual(runtime.data.auxiliaryModel, { provider: 'p1', model: 'm1' })
    assert.equal(runtime.data.digest.version, 0, 'preference updates never create a digest version')
    assert.equal(saved.length, 1)
    assert.deepEqual(saved[0].auxiliaryModel, { provider: 'p1', model: 'm1' })

    result = await runtime.setAuxiliaryModel({ provider: 'p1', model: 'm1' })
    assert.deepEqual(result, { ok: true, changed: false, auxiliaryModel: { provider: 'p1', model: 'm1' } })
    assert.equal(saved.length, 1, 'same selection does not rewrite state')

    result = await runtime.setAuxiliaryModel({ provider: 'p1', model: 'not-listed' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'MODEL_UNAVAILABLE')
    assert.match(result.error, /不在可调用列表中/)
    assert.deepEqual(runtime.data.auxiliaryModel, { provider: 'p1', model: 'm1' })
    assert.equal(saved.length, 1)

    for (const invalid of [{ provider: '', model: 'm1' }, { provider: 'p1', model: '' }, { provider: 1, model: 'm1' }, 'p1/m1']) {
      result = await runtime.setAuxiliaryModel(invalid)
      assert.equal(result.ok, false)
      assert.equal(result.code, 'INVALID_MODEL')
    }
    assert.equal(saved.length, 1)

    currentCatalog = { groups: [cat.groups[1]], failures: [] }
    const afterRemoval = await runtime.getAuxiliaryModelState()
    assert.deepEqual(afterRemoval.selected, { provider: 'p1', model: 'm1' })
    assert.equal(afterRemoval.selectedAvailable, false)
    assert.equal(afterRemoval.unavailableProviders, 0)
    assert.deepEqual(afterRemoval.groups.map(group => group.id), ['p2'])

    result = await runtime.setAuxiliaryModel(null)
    assert.deepEqual(result, { ok: true, changed: true, auxiliaryModel: null })
    assert.equal(runtime.data.auxiliaryModel, null)
    assert.equal(saved.length, 2)
    assert.equal(saved[1].auxiliaryModel, null)
    assert.equal(saved[1].digest.version, 0)

    currentCatalog = () => { throw new Error('catalog-query-boom') }
    const unavailable = await runtime.getAuxiliaryModelState()
    assert.equal(unavailable.catalogAvailable, false)
    assert.deepEqual(unavailable.groups, [])
    assert.equal(unavailable.selectedAvailable, true)
    assert.ok(host.record.warnings.some(line => line.includes('callable model catalog unavailable')))
    result = await runtime.setAuxiliaryModel({ provider: 'p2', model: 'm2' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'MODEL_CATALOG_UNAVAILABLE')
    assert.equal(runtime.data.auxiliaryModel, null)
    assert.equal(saved.length, 2)
  } finally {
    await runtime.dispose()
  }
})

test('selected auxiliary model is used by runtime memory sync and survives digest updates until cleared', async () => {
  const cat = {
    groups: [{ id: 'chosen', name: 'Chosen Provider', models: [{ id: 'chosen-model', name: 'Chosen Model' }] }],
    failures: [],
  }
  const host = makeAuxiliaryHost({ catalog: cat, chunks: [
    { type: 'text-delta', index: 0, text: UPDATE_JSON },
    { type: 'finish', reason: { kind: 'stop' } },
  ] })
  const saved = []
  const store = {
    loadSync: () => createEmptyStore(),
    async save(data) { saved.push(structuredClone(data)) },
  }
  const memorySources = [{
    id: 'synthetic', name: 'Synthetic Source', reviewed: true, description: '',
    async collect() {
      return { entriesUsed: 1, entriesTotal: 1, entriesOmitted: 0, text: 'synthetic source material', name: 'Synthetic Source' }
    },
  }]
  const runtime = createDigestRuntime(host.ctx, FAST_CONFIG, {
    store, now: () => NOW, memorySources,
  })
  try {
    let result = await runtime.setAuxiliaryModel({ provider: 'chosen', model: 'chosen-model' })
    assert.equal(result.ok, true)
    const first = await runtime.syncMemorySource('synthetic')
    assert.equal(first.ok, true)
    assert.equal(first.changed, true)
    assert.equal(first.versionAfter, 1)
    assert.equal(host.record.resolutions.length, 0)
    assert.equal(host.record.prepares.at(-1).config.provider, 'chosen')
    assert.equal(host.record.prepares.at(-1).config.model, 'chosen-model')
    assert.equal(host.record.prepares.at(-1).config.maxTokens, BASE_SETTINGS.summaryMaxTokens)
    assert.equal(host.record.streams.at(-1).reasoningEffort, 'low')
    assert.deepEqual(runtime.data.auxiliaryModel, { provider: 'chosen', model: 'chosen-model' })
    assert.deepEqual(saved.at(-1).auxiliaryModel, { provider: 'chosen', model: 'chosen-model' })
    assert.equal(saved.at(-1).digest.version, 1)

    result = await runtime.setAuxiliaryModel(null)
    assert.equal(result.ok, true)
    const second = await runtime.syncMemorySource('synthetic')
    assert.equal(second.ok, true)
    assert.equal(host.record.resolutions.length, 1)
    assert.equal(host.record.prepares.at(-1).config.provider, 'aux-provider')
    assert.equal(host.record.prepares.at(-1).config.model, 'aux-model')
    assert.equal(host.record.streams.at(-1).reasoningEffort, 'lowest')
    assert.equal(runtime.data.auxiliaryModel, null)
    assert.ok(saved.at(-1).digest.version >= 2)
    assert.equal(saved.at(-1).auxiliaryModel, null)
  } finally {
    await runtime.dispose()
  }
})

test('failed auxiliary-model preference save leaves state and routing unchanged', async () => {
  const host = makeAuxiliaryHost({ catalog: {
    groups: [{ id: 'chosen', name: 'Chosen Provider', models: [{ id: 'chosen-model', name: 'Chosen Model' }] }],
    failures: [],
  } })
  const runtime = createDigestRuntime(host.ctx, FAST_CONFIG, {
    store: { loadSync: () => createEmptyStore(), async save() { throw new Error('disk-full') } },
    now: () => NOW, callModel: async () => UPDATE_JSON, memorySources: [], logger: host.logger,
  })
  try {
    const result = await runtime.setAuxiliaryModel({ provider: 'chosen', model: 'chosen-model' })
    assert.deepEqual(result, { ok: false, code: 'PREFERENCE_SAVE_FAILED', error: '辅助模型选择保存失败，未更改。' })
    assert.equal(runtime.data.auxiliaryModel, null)
    assert.ok(host.record.warnings.some(line => line.includes('could not save auxiliary model preference')))
  } finally {
    await runtime.dispose()
  }
})

test('automatic-update controls persist, can disable automatic updates, and manual sync remains available', async () => {
  const saved = []
  const store = {
    loadSync: () => createEmptyStore(),
    async save(data) { saved.push(structuredClone(data)) },
  }
  let modelCalls = 0
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store,
    now: () => NOW,
    memorySources: [{
      id: 'manual', name: 'Manual Source', reviewed: true, description: '',
      async collect() { return { entriesUsed: 1, entriesTotal: 1, entriesOmitted: 0, text: 'manual material', name: 'Manual Source' } },
    }],
    callModel: async () => {
      modelCalls += 1
      return UPDATE_JSON
    },
  })
  try {
    const initial = runtime.getAutomationState()
    assert.deepEqual(initial.controls, { autoUpdate: null, dailyLimit: 50, cooldownMs: 0 })
    assert.equal(initial.effectiveAutoUpdate, true)
    assert.equal(initial.usage.autoCallsToday, 0)
    assert.equal(initial.usage.autoCalls, 0)

    let result = await runtime.setControls({ autoUpdate: false, dailyLimit: 10, cooldownMs: 60000 })
    assert.deepEqual(result, { ok: true, changed: true, controls: { autoUpdate: false, dailyLimit: 10, cooldownMs: 60000 } })
    assert.equal(runtime.getAutomationState().effectiveAutoUpdate, false)
    assert.deepEqual(saved.at(-1).controls, { autoUpdate: false, dailyLimit: 10, cooldownMs: 60000 })
    assert.equal(saved.at(-1).digest.version, 0)

    const session = makeSession('disabled-session', [])
    runtime.handleSessionEvent(session, appendTurn(session, 0, '我决定以后每周一开会。', '知道了。'))
    await runtime.idle()
    assert.equal(modelCalls, 0, 'disabled automatic updates never call the model')
    assert.equal(runtime.data.cursors['disabled-session'], undefined)
    assert.equal(runtime.data.digest.version, 0)

    const manual = await runtime.syncMemorySource('manual', { workspaceRoot: 'C:/synthetic/work' })
    assert.equal(manual.ok, true)
    assert.equal(manual.changed, true)
    assert.equal(modelCalls, 1, 'manual sync still works while automatic updates are disabled')
    let usage = runtime.getAutomationState().usage
    assert.equal(usage.autoCalls, 0)
    assert.equal(usage.autoCallsToday, 0)
    assert.equal(usage.manualSyncCalls, 1)
    assert.equal(usage.manualSyncSuccesses, 1)
    assert.equal(typeof usage.lastManualSyncAt, 'string')

    result = await runtime.setControls({ autoUpdate: true, dailyLimit: 0, cooldownMs: 0 })
    assert.equal(result.ok, true)
    assert.equal(result.changed, true)
    const secondEnd = appendTurn(session, 3, '再补充：会议改成周二。', '记住了。')
    runtime.handleSessionEvent(session, secondEnd)
    await runtime.idle()
    assert.equal(modelCalls, 2)
    assert.equal(runtime.data.digest.version, 2)
    usage = runtime.getAutomationState().usage
    assert.equal(usage.autoCalls, 1)
    assert.equal(usage.autoCallsToday, 1)
    assert.equal(usage.autoUpdates, 1)
    assert.equal(usage.manualSyncCalls, 1)

    const invalid = await runtime.setControls({ autoUpdate: 'yes', dailyLimit: 10, cooldownMs: 0 })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.code, 'INVALID_CONTROLS')
    assert.equal(runtime.getAutomationState().controls.autoUpdate, true)
    for (const bad of [
      { autoUpdate: null, dailyLimit: -1, cooldownMs: 0 },
      { autoUpdate: null, dailyLimit: 1.5, cooldownMs: 0 },
      { autoUpdate: null, dailyLimit: 1001, cooldownMs: 0 },
      { autoUpdate: null, dailyLimit: 10, cooldownMs: 86400001 },
      null,
    ]) {
      const rejected = await runtime.setControls(bad)
      assert.equal(rejected.ok, false)
      assert.equal(rejected.code, 'INVALID_CONTROLS')
    }

    const failing = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
      store: { loadSync: () => createEmptyStore(), async save() { throw new Error('synthetic disk full') } },
      now: () => NOW, callModel: async () => UPDATE_JSON, memorySources: [],
    })
    try {
      const failed = await failing.setControls({ autoUpdate: false, dailyLimit: 10, cooldownMs: 0 })
      assert.deepEqual(failed, { ok: false, code: 'PREFERENCE_SAVE_FAILED', error: '自动摘要控制保存失败，未更改。' })
      assert.deepEqual(failing.getAutomationState().controls, { autoUpdate: null, dailyLimit: 50, cooldownMs: 0 })
      assert.equal(failing.getAutomationState().effectiveAutoUpdate, true)
    } finally {
      await failing.dispose()
    }
  } finally {
    await runtime.dispose()
  }
})

test('daily limit and cooldown skip automatic calls without advancing cursor, then resume; manual sync bypasses them', async () => {
  const saved = []
  const store = {
    loadSync: () => createEmptyStore(),
    async save(data) { saved.push(structuredClone(data)) },
  }
  let clock = new Date(2026, 11, 29, 10, 0, 0)
  let modelCalls = 0
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store,
    now: () => clock,
    memorySources: [{
      id: 'manual', name: 'Manual Source', reviewed: true, description: '',
      async collect() { return { entriesUsed: 1, entriesTotal: 1, entriesOmitted: 0, text: 'manual material', name: 'Manual Source' } },
    }],
    callModel: async () => {
      modelCalls += 1
      return UPDATE_JSON
    },
  })
  try {
    let result = await runtime.setControls({ autoUpdate: true, dailyLimit: 1, cooldownMs: 0 })
    assert.equal(result.ok, true)
    const session = makeSession('limit-session', [])
    runtime.handleSessionEvent(session, appendTurn(session, 0, '今天先确认第一件长期事实。', '记下了。'))
    await runtime.idle()
    assert.equal(modelCalls, 1)
    assert.equal(runtime.data.digest.version, 1)
    const firstCursor = runtime.data.cursors['limit-session']
    assert.equal(firstCursor, 2)
    let usage = runtime.getAutomationState().usage
    assert.equal(usage.autoCallsToday, 1)
    assert.equal(usage.autoCalls, 1)
    assert.equal(usage.autoUpdates, 1)
    assert.equal(usage.lastAutoCallAt, clock.toISOString())

    // Same local day, cap of one reached: skip and keep cursor for later.
    runtime.handleSessionEvent(session, appendTurn(session, 3, '第二条事实需要等到限额恢复后再处理。', '好的。'))
    await runtime.idle()
    assert.equal(modelCalls, 1)
    assert.equal(runtime.data.cursors['limit-session'], firstCursor)
    assert.equal(runtime.data.digest.version, 1)
    usage = runtime.getAutomationState().usage
    assert.equal(usage.autoCallsToday, 1)
    assert.equal(usage.autoSkippedLimit, 1)
    assert.equal(usage.autoCalls, 1)
    assert.equal(saved.at(-1).cursors['limit-session'], firstCursor)
    assert.equal(saved.at(-1).usage.autoSkippedLimit, 1)

    // Remove daily cap but require a minute between automatic calls.
    result = await runtime.setControls({ autoUpdate: true, dailyLimit: 0, cooldownMs: 60000 })
    assert.equal(result.ok, true)
    runtime.handleSessionEvent(session, appendTurn(session, 6, '第三条事实出现在冷却期间。', '嗯。'))
    await runtime.idle()
    assert.equal(modelCalls, 1)
    assert.equal(runtime.data.cursors['limit-session'], firstCursor)
    usage = runtime.getAutomationState().usage
    assert.equal(usage.autoSkippedCooldown, 1)
    assert.equal(usage.autoSkippedLimit, 1)

    // Manual sync is explicit user action: cooldown does not block it.
    const manual = await runtime.syncMemorySource('manual', { workspaceRoot: 'C:/synthetic/work' })
    assert.equal(manual.ok, true)
    assert.equal(modelCalls, 2)
    assert.equal(runtime.data.digest.version, 2)
    usage = runtime.getAutomationState().usage
    assert.equal(usage.autoCalls, 1)
    assert.equal(usage.manualSyncCalls, 1)
    assert.equal(usage.manualSyncSuccesses, 1)
    assert.equal(usage.autoSkippedCooldown, 1)

    // After the cooldown, the next automatic turn resumes with the backlog.
    clock = new Date(clock.getTime() + 61000)
    runtime.handleSessionEvent(session, appendTurn(session, 9, '冷却结束后的第四条事实。', '好。'))
    await runtime.idle()
    assert.equal(modelCalls, 3)
    assert.ok(runtime.data.cursors['limit-session'] > firstCursor)
    assert.equal(runtime.data.digest.version, 3)
    usage = runtime.getAutomationState().usage
    assert.equal(usage.autoCalls, 2)
    assert.equal(usage.autoUpdates, 2)
    assert.equal(usage.lastAutoCallAt, clock.toISOString())
    assert.equal(usage.manualSyncCalls, 1)

    // Next local calendar day resets only the daily auto counter.
    clock = new Date(clock.getTime() + 24 * 60 * 60 * 1000)
    result = await runtime.setControls({ autoUpdate: true, dailyLimit: 1, cooldownMs: 0 })
    assert.equal(result.ok, true)
    const nextDaySession = makeSession('next-day-session', [])
    runtime.handleSessionEvent(nextDaySession, appendTurn(nextDaySession, 0, '新的一天，第一条自动摘要应当重新获准。', '明白。'))
    await runtime.idle()
    assert.equal(modelCalls, 4)
    assert.equal(runtime.data.digest.version, 4)
    usage = runtime.getAutomationState().usage
    assert.equal(usage.autoCalls, 3)
    assert.equal(usage.autoCallsToday, 1)
    assert.equal(usage.autoSkippedLimit, 1)
    assert.equal(runtime.data.cursors['limit-session'] > firstCursor, true)
  } finally {
    await runtime.dispose()
  }
})

test('persisted last model error is sanitized and truncated', async () => {
  const saved = []
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store: { loadSync: () => createEmptyStore(), async save(data) { saved.push(structuredClone(data)) } },
    now: () => NOW,
    callModel: async () => { throw new Error(`provider failed Bearer secret-token-value ${'sk-'}${'1234567890abcdef'} ${'x'.repeat(400)}`) },
  })
  try {
    const session = makeSession('error-session', [])
    runtime.handleSessionEvent(session, appendTurn(session, 0, '这是一次会失败的真实性测试消息。', '收到。'))
    await runtime.idle()
    assert.equal(runtime.stats.failures, 1)
    const usage = runtime.getAutomationState().usage
    assert.equal(usage.autoCalls, 1)
    assert.equal(usage.autoFailures, 1)
    assert.equal(usage.autoUpdates, 0)
    assert.equal(usage.lastError.includes('secret-token-value'), false)
    assert.equal(usage.lastError.includes(`${'sk-'}${'1234567890abcdef'}`), false)
    assert.match(usage.lastError, /Bearer <redacted>/)
    assert.ok(Array.from(usage.lastError).length <= 240)
    assert.equal(typeof usage.lastErrorAt, 'string')
    assert.equal(runtime.data.cursors['error-session'], undefined)
    assert.equal(saved.at(-1).usage.autoFailures, 1)
  } finally {
    await runtime.dispose()
  }
})

test('a successful automatic update clears a previous model error from usage and runtime state', async () => {
  const saved = []
  let calls = 0
  const initial = createEmptyStore()
  initial.usage.autoCalls = 2
  initial.usage.autoFailures = 1
  initial.usage.lastError = 'earlier provider failure'
  initial.usage.lastErrorAt = '2026-12-26T11:00:00.000Z'
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store: {
      loadSync: () => structuredClone(initial),
      async save(data) { saved.push(structuredClone(data)) },
    },
    now: () => NOW,
    callModel: async () => {
      calls += 1
      if (calls === 1) throw new Error('temporary provider failure')
      return UPDATE_JSON
    },
  })
  try {
    const first = makeSession('error-then-success-1', [])
    runtime.handleSessionEvent(first, appendTurn(first, 0, '第一次调用会失败。', '好的。'))
    await runtime.idle()
    assert.equal(runtime.stats.failures, 1)
    assert.match(runtime.getAutomationState().usage.lastError, /temporary provider failure/)
    assert.equal(runtime.lastError?.message, 'temporary provider failure')

    const second = makeSession('error-then-success-2', [])
    runtime.handleSessionEvent(second, appendTurn(second, 0, '我以后吃素，请记住。', '好的。'))
    await runtime.idle()
    assert.equal(calls, 2)
    assert.equal(runtime.stats.failures, 1)
    const usage = runtime.getAutomationState().usage
    assert.equal(usage.autoCalls, 4)
    assert.equal(usage.autoFailures, 2)
    assert.equal(usage.autoUpdates, 1)
    assert.equal(usage.lastError, null)
    assert.equal(usage.lastErrorAt, null)
    assert.equal(runtime.lastError, null)
    assert.equal(saved.at(-1).usage.lastError, null)
    assert.equal(saved.at(-1).usage.lastErrorAt, null)
  } finally {
    await runtime.dispose()
  }
})

test('a successful manual memory sync clears a previous model error from usage and runtime state', async () => {
  const saved = []
  let calls = 0
  const source = {
    id: 'synthetic-source',
    name: 'Synthetic Hub',
    reviewed: true,
    async collect() {
      return {
        name: 'Synthetic Hub',
        reviewed: true,
        entriesUsed: 1,
        entriesTotal: 1,
        entriesOmitted: 0,
        text: 'synthetic material',
      }
    },
  }
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store: {
      loadSync: () => createEmptyStore(),
      async save(data) { saved.push(structuredClone(data)) },
    },
    memorySources: [source],
    now: () => NOW,
    workspaceRoot: 'C:/synthetic/workspace',
    callModel: async () => {
      calls += 1
      if (calls === 1) throw new Error('temporary manual failure')
      return UPDATE_JSON
    },
  })
  try {
    const first = await runtime.syncMemorySource('synthetic-source')
    assert.equal(first.ok, false)
    assert.match(runtime.getAutomationState().usage.lastError, /temporary manual failure/)
    assert.equal(runtime.lastError?.message, 'temporary manual failure')

    const second = await runtime.syncMemorySource('synthetic-source')
    assert.equal(second.ok, true)
    assert.equal(second.changed, true)
    const usage = runtime.getAutomationState().usage
    assert.equal(usage.manualSyncCalls, 2)
    assert.equal(usage.manualSyncFailures, 1)
    assert.equal(usage.manualSyncSuccesses, 1)
    assert.equal(usage.lastError, null)
    assert.equal(usage.lastErrorAt, null)
    assert.equal(runtime.lastError, null)
    assert.equal(saved.at(-1).usage.lastError, null)
    assert.equal(saved.at(-1).usage.lastErrorAt, null)
  } finally {
    await runtime.dispose()
  }
})

test('runtime accepts and persists a summary longer than the former 3000-character cap', async () => {
  const prompts = []
  const saved = []
  const paragraph = '这是一段完整的说明文字，用连贯的叙述代替逐条登记，也验证摘要不再受旧的字数上限约束。'.repeat(30)
  const longSummary = '# 一篇较长的背景说明\n\n'
    + [paragraph, paragraph, paragraph, paragraph, paragraph, paragraph].join('\n\n')
  assert.ok(Array.from(longSummary).length > 5000, 'fixture far exceeds the removed cap')
  const runtime = createDigestRuntime({ logger: { warn() {} } }, FAST_CONFIG, {
    store: {
      loadSync: () => createEmptyStore(),
      async save(data) { saved.push(structuredClone(data)) },
    },
    now: () => NOW,
    callModel: async (request) => {
      prompts.push(request)
      return JSON.stringify({
        action: 'update',
        summary: longSummary,
        reason: '用完整文章重写并保留全部要点',
      })
    },
  })
  try {
    const session = makeSession('long-summary-session', [])
    runtime.handleSessionEvent(session, appendTurn(
      session,
      0,
      '请记住，我习惯把重要决定写成完整的说明文章，而不是逐条清单。',
      '明白了。',
    ))
    await runtime.idle()
    assert.equal(runtime.stats.failures, 0)
    assert.equal(runtime.stats.updates, 1)
    assert.equal(runtime.data.digest.summary, longSummary)
    assert.ok(Array.from(runtime.data.digest.summary).length > 5000)
    assert.equal(saved.at(-1).digest.summary, longSummary)
    assert.match(prompts[0].system, /不设字数上限/)
    assert.match(prompts[0].system, /连贯自然段/)
    assert.doesNotMatch(prompts[0].system, /最多 \d+ 个字符/)
  } finally {
    await runtime.dispose()
  }
})
