import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable } from 'node:stream'
import {
  BRIDGE_ACTION_HEADER,
  BRIDGE_MAX_BODY_BYTES,
  BRIDGE_PATH,
  createMemoryBridge,
  registerMemoryBridge,
} from '../src/bridge.js'
import { createEmptyDigest } from '../../core/src/index.js'

function makeRequest({
  method = 'GET',
  body,
  headers = {},
  remoteAddress = '127.0.0.1',
  host = '127.0.0.1:60604',
} = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body, 'utf8')])
  req.method = method
  req.headers = { host, ...headers }
  req.socket = { remoteAddress }
  return req
}

function makeResponse() {
  const res = {
    statusCode: 0,
    headers: undefined,
    chunks: [],
    writableEnded: false,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
      return this
    },
    end(chunk) {
      if (chunk !== undefined) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      this.writableEnded = true
      return this
    },
  }
  return {
    res,
    bodyText: () => Buffer.concat(res.chunks).toString('utf8'),
    json() { return JSON.parse(Buffer.concat(res.chunks).toString('utf8')) },
  }
}

function postHeaders(extra = {}) {
  return {
    [BRIDGE_ACTION_HEADER]: '1',
    origin: 'http://127.0.0.1:60604',
    'content-type': 'application/json',
    ...extra,
  }
}

function makeRuntime() {
  const digest = {
    ...createEmptyDigest(),
    version: 3,
    summary: '## 当前摘要\n这是合成摘要正文。',
    updatedAt: '2026-12-28T02:00:00.000Z',
    lastSource: { sessionId: 'sensitive-session-id', throughSeq: 99 },
    lastSync: { source: 'memory-hub', at: '2026-12-28T02:00:00.000Z', entryCount: 2 },
  }
  const snapshot = {
    version: 2,
    savedAt: '2026-12-28T02:00:00.000Z',
    reason: 'before-memory-sync',
    digest: { ...digest, version: 2, summary: '## 旧摘要\n合成旧版。', lastSource: { sessionId: 'secret-old', throughSeq: 10 } },
  }
  const calls = { sync: [], restore: [] }
  const modelCalls = []
  const controlCalls = []
  const modelState = {
    selected: null,
    groups: [{ id: 'opencode-go', name: 'OpenCode Go', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }] }],
    catalogAvailable: true,
    selectedAvailable: true,
    unavailableProviders: 0,
  }
  const automationState = {
    controls: { autoUpdate: null, dailyLimit: 50, cooldownMs: 0 },
    effectiveAutoUpdate: true,
    usage: {
      day: '2026-12-29', autoCallsToday: 2, autoCalls: 5, autoUpdates: 3, autoNoops: 1, autoFailures: 1,
      autoSkippedLimit: 0, autoSkippedCooldown: 0, manualSyncCalls: 2, manualSyncSuccesses: 2,
      manualSyncFailures: 0, restores: 1, lastAutoCallAt: '2026-12-29T02:00:00.000Z',
      lastManualSyncAt: null, lastRestoreAt: null, lastError: null, lastErrorAt: null,
    },
  }
  const runtime = {
    get data() { return { digest } },
    stats: { updates: 1, syncs: 2, restores: 1, failures: 0 },
    async getAuxiliaryModelState() { return structuredClone(modelState) },
    async setAuxiliaryModel(model) {
      modelCalls.push(structuredClone(model))
      return { ok: true, changed: true, auxiliaryModel: structuredClone(model) }
    },
    getAutomationState() { return structuredClone(automationState) },
    async setControls(controls) {
      controlCalls.push(structuredClone(controls))
      return { ok: true, changed: true, controls: structuredClone(controls) }
    },
    listDigestSnapshots: () => [structuredClone(snapshot)],
    listMemorySources: () => [{ id: 'memory-hub', name: 'DSH Memory Hub', reviewed: true, description: 'synthetic source' }],
    async syncMemorySource(source) {
      calls.sync.push(source)
      return { ok: true, changed: true, source, versionBefore: 3, versionAfter: 4 }
    },
    async restoreDigestSnapshot(version) {
      calls.restore.push(version)
      return { ok: true, changed: true, restoredFrom: version, versionBefore: 3, versionAfter: 4 }
    },
  }
  return { runtime, calls, digest, modelCalls, modelState, controlCalls, automationState }
}

test('bridge exposes a read-only sanitized state snapshot on loopback GET and HEAD', async () => {
  const { runtime, calls, modelState } = makeRuntime()
  const bridge = createMemoryBridge({ runtime })
  assert.equal(bridge.path, BRIDGE_PATH)

  const get = makeResponse()
  await bridge.handle(makeRequest(), get.res)
  assert.equal(get.res.statusCode, 200)
  assert.match(get.res.headers['content-type'], /application\/json/)
  assert.equal(get.res.headers['cache-control'], 'no-store')
  const state = get.json()
  assert.equal(state.ok, true)
  assert.equal(state.busy, false)
  assert.equal(state.digest.version, 3)
  assert.match(state.digest.summary, /合成摘要正文/)
  assert.equal('keywords' in state.digest, false)
  assert.equal('keywords' in state.snapshots[0].digest, false)
  assert.equal('lastSource' in state.digest, false, 'session ids are not exposed to the client')
  assert.equal(state.snapshots.length, 1)
  assert.equal(state.snapshots[0].version, 2)
  assert.equal(state.snapshots[0].reason, 'before-memory-sync')
  assert.match(state.snapshots[0].digest.summary, /合成旧版/)
  assert.equal('lastSource' in state.snapshots[0].digest, false)
  assert.deepEqual(state.sources, [{ id: 'memory-hub', name: 'DSH Memory Hub', reviewed: true, description: 'synthetic source' }])
  assert.equal(state.stats.syncs, 2)
  assert.equal(state.auxiliaryModel.selected, null)
  assert.deepEqual(state.auxiliaryModel.groups, modelState.groups)
  assert.deepEqual(state.automation.controls, { autoUpdate: null, dailyLimit: 50, cooldownMs: 0 })
  assert.equal(state.automation.effectiveAutoUpdate, true)
  assert.equal(state.automation.usage.autoCallsToday, 2)
  assert.equal(state.automation.usage.lastError, null)
  assert.equal(state.busy, false)

  const head = makeResponse()
  await bridge.handle(makeRequest({ method: 'HEAD' }), head.res)
  assert.equal(head.res.statusCode, 200)
  assert.equal(head.bodyText(), '')
  assert.ok(Number(head.res.headers['content-length']) > 0)
  assert.deepEqual(calls, { sync: [], restore: [] }, 'GET/HEAD never trigger actions')

  // A localhost Host header is also accepted (desktop may browse via localhost).
  const localhost = makeResponse()
  await bridge.handle(makeRequest({ method: 'GET', host: 'localhost:60604' }), localhost.res)
  assert.equal(localhost.res.statusCode, 200)
})

test('bridge rejects non-loopback access, cross-origin writes and malformed requests', async () => {
  const { runtime, calls } = makeRuntime()
  const bridge = createMemoryBridge({ runtime })
  async function call(options) {
    const out = makeResponse()
    await bridge.handle(makeRequest(options), out.res)
    return { status: out.res.statusCode, headers: out.res.headers, json: out.bodyText() ? out.json() : null }
  }
  const validBody = JSON.stringify({ action: 'sync', source: 'memory-hub' })
  let r = await call({ remoteAddress: '192.168.1.9' })
  assert.equal(r.status, 403)
  assert.equal(r.json.code, 'FORBIDDEN')
  r = await call({ headers: { host: 'evil.example:60604' } })
  assert.equal(r.status, 403)
  assert.equal(r.json.code, 'FORBIDDEN_HOST')
  r = await call({ method: 'PUT', body: validBody, headers: postHeaders() })
  assert.equal(r.status, 405)
  assert.equal(r.json.code, 'METHOD_NOT_ALLOWED')
  assert.equal(r.headers.allow, 'GET, HEAD, POST')
  r = await call({ method: 'POST', body: validBody, headers: { origin: 'http://127.0.0.1:60604', 'content-type': 'application/json' } })
  assert.equal(r.status, 403, 'custom action header is required')
  assert.equal(r.json.code, 'FORBIDDEN')
  r = await call({ method: 'POST', body: validBody, headers: postHeaders({ origin: 'https://evil.example' }) })
  assert.equal(r.status, 403)
  assert.equal(r.json.code, 'FORBIDDEN_ORIGIN')
  r = await call({ method: 'POST', body: validBody, headers: postHeaders({ 'content-type': 'text/plain' }) })
  assert.equal(r.status, 415)
  assert.equal(r.json.code, 'UNSUPPORTED_MEDIA_TYPE')
  r = await call({ method: 'POST', body: '{broken', headers: postHeaders() })
  assert.equal(r.status, 400)
  assert.equal(r.json.code, 'BAD_REQUEST')
  r = await call({ method: 'POST', body: '', headers: postHeaders() })
  assert.equal(r.status, 400)
  r = await call({ method: 'POST', body: 'x'.repeat(BRIDGE_MAX_BODY_BYTES + 1), headers: postHeaders() })
  assert.equal(r.status, 413)
  assert.equal(r.json.code, 'PAYLOAD_TOO_LARGE')
  r = await call({ method: 'POST', body: '{"action":"drop"}', headers: postHeaders() })
  assert.equal(r.status, 400)
  r = await call({ method: 'POST', body: '{"action":"sync","source":123}', headers: postHeaders() })
  assert.equal(r.status, 400)
  for (const version of [-1, 1.5, '1', null]) {
    r = await call({ method: 'POST', body: JSON.stringify({ action: 'restore', version }), headers: postHeaders() })
    assert.equal(r.status, 400, `bad version ${JSON.stringify(version)}`)
    assert.equal(r.json.code, 'BAD_REQUEST')
  }
  assert.deepEqual(calls, { sync: [], restore: [] }, 'rejected requests never reach the runtime')
})

test('bridge forwards one explicit sync or restore and returns the runtime structured result', async () => {
  const { runtime, calls } = makeRuntime()
  const bridge = createMemoryBridge({ runtime })
  async function post(payload) {
    const out = makeResponse()
    await bridge.handle(makeRequest({ method: 'POST', body: JSON.stringify(payload), headers: postHeaders() }), out.res)
    assert.equal(out.res.statusCode, 200)
    return out.json()
  }
  const synced = await post({ action: 'sync', source: 'memory-hub' })
  assert.equal(synced.ok, true)
  assert.equal(synced.changed, true)
  assert.equal(synced.versionAfter, 4)
  const restored = await post({ action: 'restore', version: 2 })
  assert.equal(restored.ok, true)
  assert.equal(restored.restoredFrom, 2)
  const defaultSource = await post({ action: 'sync' })
  assert.equal(defaultSource.ok, true)
  assert.deepEqual(calls.sync, ['memory-hub', 'memory-hub'])
  assert.deepEqual(calls.restore, [2])
  assert.equal(bridge.busy, false)

  const errorRuntime = {
    ...runtime,
    async syncMemorySource() { return { ok: false, code: 'NO_WORKSPACE', error: '没有活动工作区。' } },
    async restoreDigestSnapshot() { return { ok: false, code: 'UNKNOWN_SNAPSHOT', error: '找不到快照。' } },
  }
  const errorBridge = createMemoryBridge({ runtime: errorRuntime })
  const errorOut = makeResponse()
  await errorBridge.handle(makeRequest({ method: 'POST', body: '{"action":"sync"}', headers: postHeaders() }), errorOut.res)
  assert.equal(errorOut.res.statusCode, 200)
  assert.deepEqual(errorOut.json(), { ok: false, code: 'NO_WORKSPACE', error: '没有活动工作区。' })
})

test('bridge permits only one in-flight action and reports busy without calling the runtime twice', async () => {
  const { runtime } = makeRuntime()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let syncCalls = 0
  let restoreCalls = 0
  const blockedRuntime = {
    ...runtime,
    async syncMemorySource() {
      syncCalls += 1
      await gate
      return { ok: true, changed: false }
    },
    async restoreDigestSnapshot(version) {
      restoreCalls += 1
      return { ok: true, changed: true, restoredFrom: version }
    },
  }
  const bridge = createMemoryBridge({ runtime: blockedRuntime })
  const first = makeResponse()
  const firstPromise = bridge.handle(makeRequest({ method: 'POST', body: '{"action":"sync"}', headers: postHeaders() }), first.res)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(syncCalls, 1)
  assert.equal(bridge.busy, true)

  const busyPost = makeResponse()
  await bridge.handle(makeRequest({ method: 'POST', body: '{"action":"restore","version":2}', headers: postHeaders() }), busyPost.res)
  assert.equal(busyPost.res.statusCode, 409)
  assert.equal(busyPost.json().code, 'BUSY')
  assert.equal(restoreCalls, 0)
  const state = makeResponse()
  await bridge.handle(makeRequest(), state.res)
  assert.equal(state.json().busy, true)

  release()
  await firstPromise
  assert.equal(first.res.statusCode, 200)
  assert.equal(first.json().ok, true)
  assert.equal(bridge.busy, false)
  const after = makeResponse()
  await bridge.handle(makeRequest({ method: 'POST', body: '{"action":"restore","version":2}', headers: postHeaders() }), after.res)
  assert.equal(after.res.statusCode, 200)
  assert.equal(restoreCalls, 1)
})

test('bridge accepts only validated set-model actions and returns the runtime result', async () => {
  const { runtime, modelCalls } = makeRuntime()
  const bridge = createMemoryBridge({ runtime })
  async function post(payload) {
    const out = makeResponse()
    await bridge.handle(makeRequest({ method: 'POST', body: JSON.stringify(payload), headers: postHeaders() }), out.res)
    return { status: out.res.statusCode, body: out.json() }
  }
  let response = await post({ action: 'set-model', model: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { ok: true, changed: true, auxiliaryModel: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } })
  response = await post({ action: 'set-model', model: null })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { ok: true, changed: true, auxiliaryModel: null })
  assert.deepEqual(modelCalls, [{ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, null])
  assert.equal(bridge.busy, false)

  for (const bad of [{}, { action: 'set-model' }, { action: 'set-model', model: 'p/m' }, { action: 'set-model', model: [] }, { action: 'set-model', model: { provider: '', model: 'm' } }, { action: 'set-model', model: { provider: 'p', model: ' ' } }, { action: 'set-model', model: { provider: 1, model: 'm' } }, { action: 'set-model', model: { provider: 'p'.repeat(201), model: 'm' } }]) {
    response = await post(bad)
    assert.equal(response.status, 400, JSON.stringify(bad))
    assert.equal(response.body.code, 'BAD_REQUEST')
  }
  assert.equal(modelCalls.length, 2, 'malformed set-model requests never reach the runtime')
})

test('bridge accepts only valid save-controls payloads and returns the runtime result', async () => {
  const { runtime, controlCalls } = makeRuntime()
  const bridge = createMemoryBridge({ runtime })
  async function post(payload) {
    const out = makeResponse()
    await bridge.handle(makeRequest({ method: 'POST', body: JSON.stringify(payload), headers: postHeaders() }), out.res)
    return { status: out.res.statusCode, body: out.json() }
  }
  const valid = { autoUpdate: false, dailyLimit: 10, cooldownMs: 60000 }
  let response = await post({ action: 'save-controls', controls: valid })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { ok: true, changed: true, controls: valid })
  const cleared = { autoUpdate: null, dailyLimit: 0, cooldownMs: 0 }
  response = await post({ action: 'save-controls', controls: cleared })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { ok: true, changed: true, controls: cleared })
  assert.deepEqual(controlCalls, [valid, cleared])

  for (const controls of [
    undefined, null, [], 'auto', {},
    { autoUpdate: 'yes', dailyLimit: 10, cooldownMs: 0 },
    { autoUpdate: null, dailyLimit: -1, cooldownMs: 0 },
    { autoUpdate: null, dailyLimit: 1001, cooldownMs: 0 },
    { autoUpdate: null, dailyLimit: 1.5, cooldownMs: 0 },
    { autoUpdate: null, dailyLimit: 10, cooldownMs: -1 },
    { autoUpdate: null, dailyLimit: 10, cooldownMs: 86400001 },
  ]) {
    response = await post({ action: 'save-controls', ...(controls === undefined ? {} : { controls }) })
    assert.equal(response.status, 400, JSON.stringify(controls))
    assert.equal(response.body.code, 'BAD_REQUEST')
  }
  assert.equal(controlCalls.length, 2, 'malformed controls never reach the runtime')
})

test('registerMemoryBridge wires an optional webServer exact route and disposes it', async () => {
  const { runtime } = makeRuntime()
  let route
  let disposed = 0
  const warnings = []
  const scope = {
    get(name) { return name === 'webServer' ? { register(registration) { route = registration; return () => { disposed += 1 } } } : undefined },
    effect(factory) { return factory() },
  }
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    inject(names, callback) {
      assert.deepEqual(names, ['webServer'])
      callback(scope)
    },
  }
  assert.equal(registerMemoryBridge(ctx, runtime), true)
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, BRIDGE_PATH)
  assert.equal(typeof route.handler, 'function')
  assert.equal(disposed, 0)
  route.handler(makeRequest(), makeResponse().res)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(warnings.length, 0)

  // A Host without ctx.inject (SDK/headless) is a silent no-op.
  assert.equal(registerMemoryBridge({ logger: { warn() {} } }, runtime), false)
  // A registering server throwing is logged, never thrown into apply().
  const failingWarnings = []
  const failingCtx = {
    logger: { warn: (...args) => failingWarnings.push(args.join(' ')) },
    inject(names, callback) {
      callback({ get: () => ({ register() { throw new Error('route busy') } }), effect: (factory) => factory() })
    },
  }
  assert.equal(registerMemoryBridge(failingCtx, runtime), true)
  assert.ok(failingWarnings.some((line) => line.includes('bridge registration failed')))
})

test('bridge works over a real loopback HTTP server with same-origin JSON fetch', async () => {
  const { runtime, calls } = makeRuntime()
  const bridge = createMemoryBridge({ runtime })
  const server = http.createServer((request, response) => { bridge.handle(request, response) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const url = `http://127.0.0.1:${port}${BRIDGE_PATH}`
  try {
    const stateResponse = await fetch(url, { headers: { accept: 'application/json' } })
    assert.equal(stateResponse.status, 200)
    assert.match(stateResponse.headers.get('content-type'), /application\/json/)
    assert.equal(stateResponse.headers.get('cache-control'), 'no-store')
    const state = await stateResponse.json()
    assert.equal(state.ok, true)
    assert.equal(state.digest.version, 3)
    assert.equal(state.sources[0].id, 'memory-hub')

    const actionResponse = await fetch(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        [BRIDGE_ACTION_HEADER]: '1',
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ action: 'sync', source: 'memory-hub' }),
    })
    assert.equal(actionResponse.status, 200)
    const action = await actionResponse.json()
    assert.equal(action.ok, true)
    assert.equal(action.versionAfter, 4)
    assert.deepEqual(calls.sync, ['memory-hub'])
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
})
