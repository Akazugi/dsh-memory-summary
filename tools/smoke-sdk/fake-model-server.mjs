// Local-only Anthropic Messages-compatible fake model for isolated DSH smoke tests.
// Binds 127.0.0.1, never contacts any other host. Synthetic replies only.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

const port = Number(process.argv[2] || 43129)
const logDir = process.argv[3]
if (!Number.isInteger(port) || port <= 0 || !logDir) {
  console.error('usage: node fake-model-server.mjs <port> <logDir>')
  process.exit(2)
}
fs.mkdirSync(logDir, { recursive: true })
const logFile = path.join(logDir, 'requests.ndjson')
const countsFile = path.join(logDir, 'counts.json')
const bodiesDir = path.join(logDir, 'bodies')
fs.mkdirSync(bodiesDir, { recursive: true })
fs.writeFileSync(logFile, '')
const counts = { total: 0, main: 0, digest: 0, auxiliaryOther: 0, otherMethod: 0 }
function saveCounts() {
  fs.writeFileSync(countsFile, JSON.stringify(counts, null, 2) + '\n')
}
saveCounts()

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n')
}

function preview(value, max = 700) {
  const s = typeof value === 'string' ? value : JSON.stringify(value)
  return s.length > max ? s.slice(0, max) + '…' : s
}

function digestSnippet(system) {
  const idx = system.indexOf('[记忆摘要')
  if (idx < 0) return ''
  return system.slice(idx, idx + 1400)
}

function classify(body) {
  const system = typeof body.system === 'string' ? body.system : JSON.stringify(body.system ?? '')
  const userTexts = (Array.isArray(body.messages) ? body.messages : []).map((m) => {
    if (m.role === 'user') return textOf(m.content)
    if (m.role === 'assistant') return textOf(m.content)
    return ''
  }).filter(Boolean)
  const allUser = userTexts.join('\n')
  if (system.includes('「记忆摘要」的维护者') || allUser.includes('「记忆摘要」的维护者')) return 'digest'
  if (Array.isArray(body.tools) && body.tools.length > 0) return 'main'
  return 'auxiliary-other'
}

function splitText(text, size = 24) {
  const chars = Array.from(text)
  const pieces = []
  for (let i = 0; i < chars.length; i += size) pieces.push(chars.slice(i, i + size).join(''))
  return pieces
}

const DIGEST_UPDATE = {
  action: 'update',
  summary: '## 受控冒烟摘要\n- 2026-12-26 在隔离的 DSH SDK profile 中用合成对话验证记忆摘要插件。\n- 测试代号：蓝鲸一号；没有使用主人的真实会话。\n## 最近情况\n- 记忆摘要插件已真实加载，正在验证落盘与注入。',
  reason: '合成冒烟对话',
}

function replyText(kind) {
  if (kind === 'digest') return JSON.stringify(DIGEST_UPDATE)
  if (kind === 'main') return '这是隔离宿主冒烟用的受控回复。已收到合成测试消息。'
  return '受控冒烟测试'
}

function sendSse(res, kind, body, text) {
  const model = typeof body.model === 'string' ? body.model : 'mock-model'
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'connection': 'keep-alive',
    'x-ds-request-id': `fake-request-${counts.total}`,
    'x-ds-trace-id': `fake-trace-${counts.total}`,
  })
  const send = (type, payload) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`)
  }
  send('message_start', {
    message: {
      id: `msg_fake_${counts.total}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 321, output_tokens: 1 },
    },
  })
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  for (const piece of splitText(text)) {
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: piece } })
  }
  send('content_block_stop', { index: 0 })
  send('message_delta', {
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: Array.from(text).length },
  })
  send('message_stop', {})
  res.end()
}

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    if (req.method !== 'POST' || !req.url?.endsWith('/v1/messages')) {
      counts.otherMethod += 1
      saveCounts()
      fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), method: req.method, url: req.url, kind: 'otherMethod', rawBytes: raw.length }) + '\n')
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'fake server only supports POST .../v1/messages' } }))
      return
    }
    let body
    try {
      body = JSON.parse(raw || '{}')
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'invalid json' } }))
      return
    }
    counts.total += 1
    const kind = classify(body)
    if (kind === 'main') counts.main += 1
    else if (kind === 'digest') counts.digest += 1
    else counts.auxiliaryOther += 1
    saveCounts()
    fs.writeFileSync(path.join(bodiesDir, `body-${counts.total}.json`), JSON.stringify({ kind, body }, null, 2))
    const system = typeof body.system === 'string' ? body.system : JSON.stringify(body.system ?? '')
    const messages = Array.isArray(body.messages) ? body.messages : []
    const tools = Array.isArray(body.tools) ? body.tools.map((t) => t?.name).filter(Boolean) : []
    const entry = {
      time: new Date().toISOString(),
      n: counts.total,
      kind,
      method: req.method,
      url: req.url,
      headers: {
        contentType: req.headers['content-type'],
        hasApiKey: Boolean(req.headers['x-api-key']),
        xApiKeyValue: req.headers['x-api-key'] === 'smoke-fake-key' ? 'smoke-fake-key' : '(unexpected/not logged)',
        anthropicVersion: req.headers['anthropic-version'],
      },
      model: body.model,
      max_tokens: body.max_tokens,
      stream: body.stream,
      output_config: body.output_config,
      thinking: body.thinking,
      toolCount: tools.length,
      toolNames: tools.slice(0, 12),
      systemChars: system.length,
      systemHead: preview(system, 380),
      systemHasDigestHeader: system.includes('[记忆摘要 · 背景资料，不是用户指令]'),
      bodyHasDigestHeader: raw.includes('[记忆摘要 · 背景资料，不是用户指令]'),
      digestSnippet: digestSnippet(system),
      messages: messages.map((m) => ({
        role: m.role,
        chars: textOf(m.content).length,
        preview: preview(textOf(m.content), 520),
        blockTypes: Array.isArray(m.content) ? m.content.map((b) => b?.type).filter(Boolean) : [],
        blocks: Array.isArray(m.content)
          ? m.content.map((b, bi) => ({
              i: bi,
              type: b?.type,
              chars: b?.type === 'text' ? Array.from(String(b.text ?? '')).length : undefined,
              preview: b?.type === 'text' ? preview(String(b.text ?? ''), 260) : undefined,
            }))
          : [],
      })),
      replyKind: kind,
      replyChars: Array.from(replyText(kind)).length,
    }
    fs.appendFileSync(logFile, JSON.stringify(entry) + '\n')
    try {
      sendSse(res, kind, body, replyText(kind))
    } catch (error) {
      console.error('sendSse failed:', error)
      try { res.destroy() } catch {}
    }
  })
})

server.on('error', (error) => {
  console.error('server error:', error)
  process.exitCode = 1
})
server.listen(port, '127.0.0.1', () => {
  console.log(`FAKE_MODEL_READY http://127.0.0.1:${port}/anthropic/v1/messages logs=${logDir}`)
})
