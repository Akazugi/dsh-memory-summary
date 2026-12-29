// Same-origin bridge between the DSH Client settings section and the in-process
// digest runtime. The route is optional: SDK/headless hosts without webServer
// simply never activate it. Only loopback, JSON-only, explicitly headed POSTs
// may trigger a sync or restore; GET is read-only.

import { MAX_AUTO_COOLDOWN_MS, MAX_DAILY_AUTO_LIMIT } from './store.js'

export const BRIDGE_PATH = '/memory-summary/api'
export const BRIDGE_ACTION_HEADER = 'x-memory-summary-action'
export const BRIDGE_MAX_BODY_BYTES = 8192

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function header(request, name) {
  const value = request?.headers?.[name] ?? request?.headers?.[name.toLowerCase()]
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function isLocalOrigin(origin) {
  try {
    const url = new URL(origin)
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTNAMES.has(url.hostname)
  } catch {
    return false
  }
}

function isLocalHostHeader(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return true
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${value.trim()}`).hostname)
  } catch {
    return false
  }
}

function sendJson(response, status, body, { head = false, allow } = {}) {
  if (response.writableEnded) return
  const text = JSON.stringify(body)
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  }
  if (allow) headers.allow = allow
  response.writeHead(status, headers)
  response.end(head ? undefined : text)
}

function failure(code, error) {
  return { ok: false, code, error }
}

async function readJsonBody(request, maxBytes) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maxBytes) {
      const error = new Error('request body is too large')
      error.code = 'PAYLOAD_TOO_LARGE'
      throw error
    }
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim().length === 0) {
    const error = new Error('request body is empty')
    error.code = 'BAD_REQUEST'
    throw error
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    const error = new Error('request body must be valid JSON')
    error.code = 'BAD_REQUEST'
    throw error
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    const error = new Error('request body must be a JSON object')
    error.code = 'BAD_REQUEST'
    throw error
  }
  return value
}

function snapshotForClient(snapshot) {
  const digest = snapshot?.digest ?? {}
  return {
    version: snapshot?.version,
    savedAt: snapshot?.savedAt ?? null,
    reason: snapshot?.reason ?? 'unknown',
    digest: {
      version: digest.version,
      summary: typeof digest.summary === 'string' ? digest.summary : '',
      updatedAt: digest.updatedAt ?? null,
      lastChange: digest.lastChange ? { ...digest.lastChange } : null,
      lastSync: digest.lastSync ? { ...digest.lastSync } : null,
    },
  }
}

/**
 * Create the testable request handler plus a small busy flag. One sync/restore
 * at a time; auto updates still share the runtime tail independently.
 */
export function createMemoryBridge({ runtime } = {}) {
  if (!runtime || typeof runtime.syncMemorySource !== 'function'
    || typeof runtime.restoreDigestSnapshot !== 'function'
    || typeof runtime.listDigestSnapshots !== 'function'
    || typeof runtime.listMemorySources !== 'function') {
    throw new TypeError('createMemoryBridge needs a digest runtime')
  }
  let busy = false

  async function readState() {
    const digest = runtime.data?.digest ?? {}
    let auxiliaryModel
    let automation
    if (typeof runtime.getAuxiliaryModelState === 'function') {
      try {
        auxiliaryModel = await runtime.getAuxiliaryModelState()
      } catch {
        auxiliaryModel = {
          selected: runtime.data?.auxiliaryModel ?? null,
          groups: [],
          catalogAvailable: false,
          selectedAvailable: null,
          unavailableProviders: 0,
        }
      }
    }
    if (typeof runtime.getAutomationState === 'function') {
      try {
        automation = runtime.getAutomationState()
      } catch {
        automation = undefined
      }
    }
    return {
      ok: true,
      busy,
      digest: {
        version: Number.isSafeInteger(digest.version) ? digest.version : 0,
        summary: typeof digest.summary === 'string' ? digest.summary : '',
        updatedAt: digest.updatedAt ?? null,
        lastChange: digest.lastChange ? { ...digest.lastChange } : null,
        lastSync: digest.lastSync ? { ...digest.lastSync } : null,
      },
      snapshots: runtime.listDigestSnapshots().map(snapshotForClient),
      sources: runtime.listMemorySources(),
      stats: runtime.stats ? { ...runtime.stats } : undefined,
      ...(auxiliaryModel === undefined ? {} : { auxiliaryModel }),
      ...(automation === undefined ? {} : { automation }),
    }
  }

  async function handle(request, response) {
    const method = typeof request?.method === 'string' ? request.method.toUpperCase() : ''
    const reject = (status, code, error, options) => sendJson(response, status, failure(code, error), options)
    if (!isLoopbackAddress(request?.socket?.remoteAddress)) {
      return reject(403, 'FORBIDDEN', '只允许本机回环地址访问此接口。')
    }
    if (!isLocalHostHeader(header(request, 'host'))) {
      return reject(403, 'FORBIDDEN_HOST', 'Host 必须是本机回环地址。')
    }
    if (method === 'GET' || method === 'HEAD') {
      return sendJson(response, 200, await readState(), { head: method === 'HEAD' })
    }
    if (method !== 'POST') {
      return reject(405, 'METHOD_NOT_ALLOWED', '只支持 GET、HEAD 或 POST。', { allow: 'GET, HEAD, POST' })
    }
    if (header(request, BRIDGE_ACTION_HEADER) !== '1') {
      return reject(403, 'FORBIDDEN', '写操作缺少同源动作标记。')
    }
    const origin = header(request, 'origin')
    if (origin !== '' && !isLocalOrigin(origin)) {
      return reject(403, 'FORBIDDEN_ORIGIN', '写操作只接受来自本机界面的请求。')
    }
    const contentType = header(request, 'content-type').split(';')[0].trim().toLowerCase()
    if (contentType !== 'application/json') {
      return reject(415, 'UNSUPPORTED_MEDIA_TYPE', '请求必须是 application/json。')
    }
    let body
    try {
      body = await readJsonBody(request, BRIDGE_MAX_BODY_BYTES)
    } catch (error) {
      if (error?.code === 'PAYLOAD_TOO_LARGE') {
        return reject(413, 'PAYLOAD_TOO_LARGE', '请求体过大。', { allow: undefined })
      }
      return reject(400, 'BAD_REQUEST', error?.message ?? '请求体无效。')
    }
    if (body.action !== 'sync' && body.action !== 'restore' && body.action !== 'set-model' && body.action !== 'save-controls') {
      return reject(400, 'BAD_REQUEST', 'action 必须是 sync、restore、set-model 或 save-controls。')
    }
    if (body.action === 'set-model') {
      const target = body.model
      const valid = target === null || (typeof target === 'object' && target !== null && !Array.isArray(target)
        && typeof target.provider === 'string' && target.provider.trim().length > 0 && target.provider.length <= 200
        && typeof target.model === 'string' && target.model.trim().length > 0 && target.model.length <= 300)
      if (!valid) {
        return reject(400, 'BAD_REQUEST', 'model 必须为 null 或包含非空 provider、model 字符串的对象。')
      }
    }
    if (body.action === 'save-controls') {
      const controls = body.controls
      const valid = typeof controls === 'object' && controls !== null && !Array.isArray(controls)
        && (controls.autoUpdate === null || typeof controls.autoUpdate === 'boolean')
        && Number.isInteger(controls.dailyLimit) && controls.dailyLimit >= 0 && controls.dailyLimit <= MAX_DAILY_AUTO_LIMIT
        && Number.isInteger(controls.cooldownMs) && controls.cooldownMs >= 0 && controls.cooldownMs <= MAX_AUTO_COOLDOWN_MS
      if (!valid) {
        return reject(400, 'BAD_REQUEST', `controls 必须包含 autoUpdate(null|boolean)、dailyLimit(0–${MAX_DAILY_AUTO_LIMIT})、cooldownMs(0–${MAX_AUTO_COOLDOWN_MS})。`)
      }
    }
    if (busy) {
      return reject(409, 'BUSY', '已有同步或恢复操作正在进行，请稍候。')
    }
    busy = true
    try {
      let result
      if (body.action === 'set-model') {
        if (typeof runtime.setAuxiliaryModel !== 'function') {
          return reject(500, 'INTERNAL_ERROR', '当前运行时不支持选择辅助模型。')
        }
        result = await runtime.setAuxiliaryModel(body.model)
      } else if (body.action === 'save-controls') {
        if (typeof runtime.setControls !== 'function') {
          return reject(500, 'INTERNAL_ERROR', '当前运行时不支持自动摘要控制。')
        }
        result = await runtime.setControls(body.controls)
      } else if (body.action === 'sync') {
        if (body.source !== undefined && body.source !== 'memory-hub' && typeof body.source !== 'string') {
          return reject(400, 'BAD_REQUEST', 'source 必须是字符串。')
        }
        result = await runtime.syncMemorySource(body.source ?? 'memory-hub')
      } else {
        if (typeof body.version !== 'number' || !Number.isSafeInteger(body.version) || body.version < 0) {
          return reject(400, 'BAD_REQUEST', '请求的历史摘要标识无效。')
        }
        result = await runtime.restoreDigestSnapshot(body.version)
      }
      return sendJson(response, 200, result)
    } catch (error) {
      return reject(500, 'INTERNAL_ERROR', '操作未完成，请稍后重试。')
    } finally {
      busy = false
    }
  }

  return {
    path: BRIDGE_PATH,
    handle,
    get busy() { return busy },
  }
}

/**
 * Register the optional webServer route on the Host. No-op when the host lacks
 * ctx.inject (SDK/tests) or webServer; failures never disable digest updates.
 */
export function registerMemoryBridge(ctx, runtime, { logger } = {}) {
  if (typeof ctx?.inject !== 'function') return false
  const bridge = createMemoryBridge({ runtime })
  const warn = (...args) => {
    try { (logger ?? ctx.logger)?.warn?.(...args) } catch {}
  }
  try {
    ctx.inject(['webServer'], (scope) => {
      try {
        const server = scope.get?.('webServer') ?? scope.webServer
        if (!server || typeof server.register !== 'function') return
        const handler = (request, response) => {
          Promise.resolve(bridge.handle(request, response)).catch((error) => {
            warn('memory-summary: bridge request failed: %s', error?.message ?? error)
            try {
              if (!response.writableEnded) {
                response.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
                response.end(JSON.stringify(failure('INTERNAL_ERROR', '操作未完成，请稍后重试。')))
              }
            } catch {
              // response is already unusable; nothing else to clean up
            }
          })
        }
        scope.effect?.(() => server.register({ kind: 'exact', path: BRIDGE_PATH, handler }))
      } catch (error) {
        warn('memory-summary: bridge registration failed: %s', error?.message ?? error)
      }
    })
    return true
  } catch (error) {
    warn('memory-summary: bridge injection failed: %s', error?.message ?? error)
    return false
  }
}
