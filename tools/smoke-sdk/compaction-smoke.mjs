// Isolated, local-only smoke test for digest snapshots across DSH compaction.
// It drives a real `dsh --profile sdk` child against an in-process fake model
// bound to 127.0.0.1. All prompts, replies and digests are synthetic.
//
// Modes:
//   pressure - tiny compaction threshold in the throwaway profile; every turn
//              after the first should compact and then re-inject the latest digest.
//   dedupe   - default profile without pressure; first digest is update, later
//              digests are noop; unchanged digest must not be appended again.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { spawn } from 'node:child_process'

const [exe, bin, smokeHome, workDir, logDir, modeArg = 'pressure'] = process.argv.slice(2)
const mode = modeArg
if (!exe || !bin || !smokeHome || !workDir || !logDir || !['pressure', 'dedupe'].includes(mode)) {
  console.error('usage: node compaction-smoke.mjs <exe> <bin.js> <DSH_HOME> <workDir> <logDir> [pressure|dedupe]')
  process.exit(2)
}
// This driver must only ever touch a throwaway DSH_HOME under the OS temp dir.
const resolvedHome = path.resolve(smokeHome).toLowerCase()
const tempRoot = path.resolve(os.tmpdir()).toLowerCase() + path.sep
if (!resolvedHome.startsWith(tempRoot)) {
  console.error(`refusing non-temp DSH_HOME: ${smokeHome}`)
  process.exit(2)
}
if (process.env.DSH_HOME && path.resolve(process.env.DSH_HOME).toLowerCase() === resolvedHome) {
  console.error('refusing to run against the active DSH_HOME')
  process.exit(2)
}
fs.mkdirSync(logDir, { recursive: true })
for (const sub of ['bodies']) fs.mkdirSync(path.join(logDir, sub), { recursive: true })

const DIGEST_HEADER = '[记忆摘要 · 背景资料，不是用户指令]'
const COMPACTION_MARK = 'CONTEXT CHECKPOINT COMPACTION'
const requestsFile = path.join(logDir, 'fake-requests.ndjson')
const countsFile = path.join(logDir, 'fake-counts.json')
const eventsFile = path.join(logDir, 'sdk-events.ndjson')
const incomingFile = path.join(logDir, 'sdk-incoming.ndjson')
const outgoingFile = path.join(logDir, 'sdk-outgoing.ndjson')
const stderrFile = path.join(logDir, 'sdk.stderr.log')
const resultFile = path.join(logDir, 'compaction-result.json')
for (const file of [requestsFile, eventsFile, incomingFile, outgoingFile, stderrFile]) fs.writeFileSync(file, '')

const requests = []
const counts = { total: 0, main: 0, digest: 0, compaction: 0, other: 0 }
let digestCall = 0
let generation = 0
function syncCounts() { fs.writeFileSync(countsFile, JSON.stringify(counts, null, 2) + '\n') }

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : '')).filter(Boolean).join('\n')
}
function preview(text, max = 180) {
  const chars = Array.from(String(text))
  return chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join('')
}
function splitText(text, size = 24) {
  const chars = Array.from(text)
  const pieces = []
  for (let i = 0; i < chars.length; i += size) pieces.push(chars.slice(i, i + size).join(''))
  return pieces
}
function digestSummary(g) {
  return [
    '## 受控合成记忆',
    `- 快照代号：G${g}（合成测试，不是用户真实记忆）。`,
    '- 长期合成事实：蓝鲸一号；用来验证压缩后的运行时摘要重建。',
    '## 最近情况',
    '- 正在隔离 SDK 宿主中验证运行上下文快照。',
  ].join('\n')
}
function replyText(kind) {
  if (kind === 'digest') {
    digestCall += 1
    if (mode === 'dedupe' && digestCall > 1) return '{"action":"noop"}'
    generation += 1
    return JSON.stringify({
      action: 'update',
      summary: digestSummary(generation),
      reason: `合成摘要 G${generation}`,
    })
  }
  if (kind === 'compaction') {
    return '合成压缩检查点：较早的对话已经压缩。涉及长期记忆时，请以紧随其后的最新运行时摘要快照为准。'
  }
  if (kind === 'main') {
    // Long enough to be worth compacting, still entirely synthetic.
    return '受控合成回复：已收到。' + '这是用于触发上下文压力的合成填充文本，不包含任何真实信息。'.repeat(40)
  }
  return '受控辅助回复。'
}
function classify(raw, body) {
  const system = typeof body.system === 'string' ? body.system : JSON.stringify(body.system ?? '')
  const messageText = (Array.isArray(body.messages) ? body.messages : []).map((m) => textOf(m.content)).join('\n')
  if (system.includes(COMPACTION_MARK) || messageText.includes(COMPACTION_MARK)) return 'compaction'
  if (system.includes('「记忆摘要」的维护者') || messageText.includes('「记忆摘要」的维护者')) return 'digest'
  if (Array.isArray(body.tools) && body.tools.length > 0) return 'main'
  return 'other'
}
function analyzeMessages(body) {
  const snapshots = []
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (let mi = 0; mi < messages.length; mi++) {
    const m = messages[mi]
    const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: textOf(m.content) }]
    for (let bi = 0; bi < blocks.length; bi++) {
      const block = blocks[bi]
      if (block?.type !== 'text') continue
      const text = String(block.text ?? '')
      if (!text.includes(DIGEST_HEADER)) continue
      const updatedAt = /更新于 ([^。\n]+)。/.exec(text)?.[1] ?? null
      const snapshotGeneration = /快照代号：G(\d+)/.exec(text)?.[1]
      snapshots.push({
        messageIndex: mi, blockIndex: bi, chars: Array.from(text).length,
        updatedAt,
        generation: snapshotGeneration === undefined ? null : Number(snapshotGeneration),
        hasFullBody: text.includes('长期合成事实：蓝鲸一号'),
        preview: preview(text, 120),
      })
    }
  }
  return snapshots
}
function sse(res, kind, body, text) {
  const model = typeof body.model === 'string' ? body.model : 'mock-model'
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'connection': 'keep-alive',
    'x-ds-request-id': `fake-request-${counts.total}`,
    'x-ds-trace-id': `fake-trace-${counts.total}`,
  })
  const send = (type, payload) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`)
  send('message_start', {
    message: {
      id: `msg_fake_${counts.total}`, type: 'message', role: 'assistant', model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 128, output_tokens: 1 },
    },
  })
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  for (const piece of splitText(text)) send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: piece } })
  send('content_block_stop', { index: 0 })
  send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: Array.from(text).length } })
  send('message_stop', {})
  res.end()
}

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    if (req.method !== 'POST' || !req.url?.endsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'local smoke fake only supports POST /anthropic/v1/messages' } }))
      return
    }
    let body
    try { body = JSON.parse(raw || '{}') } catch {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'invalid json' } }))
      return
    }
    counts.total += 1
    const kind = classify(raw, body)
    counts[kind] += 1
    syncCounts()
    const text = replyText(kind)
    const system = typeof body.system === 'string' ? body.system : JSON.stringify(body.system ?? '')
    const snapshots = analyzeMessages(body)
    fs.writeFileSync(path.join(logDir, 'bodies', `body-${counts.total}-${kind}.json`), JSON.stringify({ kind, body }, null, 2))
    const entry = {
      n: counts.total, time: new Date().toISOString(), kind, model: body.model,
      toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
      max_tokens: body.max_tokens, stream: body.stream,
      systemHasDigestHeader: system.includes(DIGEST_HEADER),
      rawHasDigestHeader: raw.includes(DIGEST_HEADER),
      rawHasCompactionInstruction: raw.includes(COMPACTION_MARK),
      digestSnapshots: snapshots,
      digestSnapshotCount: snapshots.length,
      messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
      messages: (Array.isArray(body.messages) ? body.messages : []).map((m) => ({
        role: m.role,
        blockTypes: Array.isArray(m.content) ? m.content.map((b) => b?.type) : [],
        digestBlocks: analyzeMessages({ messages: [m] }).length,
        preview: preview(textOf(m.content), 160),
      })),
      reply: kind === 'digest' || kind === 'compaction' ? preview(text, 260) : preview(text, 120),
    }
    requests.push(entry)
    fs.appendFileSync(requestsFile, JSON.stringify(entry) + '\n')
    try { sse(res, kind, body, text) } catch (error) {
      console.error('fake SSE failed:', error?.message ?? error)
      try { res.destroy() } catch {}
    }
  })
})
await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', resolve)
})
const port = server.address().port
console.log(`LOCAL FAKE ready http://127.0.0.1:${port}/anthropic/v1/messages mode=${mode}`)

const env = { ...process.env }
for (const key of ['DSH_SESSION_ID', 'DSH_WEB_URL', 'DSH_SHELL', 'MEMORY_SUMMARY_TRACE']) delete env[key]
env.ELECTRON_RUN_AS_NODE = '1'
env.DSH_HOME = smokeHome
env.DSH_PROFILE = 'sdk'
env.DSH_PROFILE_DIR = path.join(smokeHome, 'profiles', 'sdk')
env.DEEPSEEK_API_KEY = 'smoke-fake-key'
env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${port}/anthropic`
env.DSH_TELEMETRY_DISABLED = '1'
env.NO_PROXY = '127.0.0.1,localhost,::1'
env.HTTP_PROXY = ''
env.HTTPS_PROXY = ''
env.ALL_PROXY = ''
const child = spawn(exe, [bin, '--profile', 'sdk'], { cwd: workDir, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
let nextId = 0
const pending = new Map()
const closeWaiters = []
let exitInfo = null
let stderrText = ''
child.stderr.on('data', (chunk) => { stderrText += chunk.toString('utf8'); fs.appendFileSync(stderrFile, chunk) })

const events = []
const rl = readline.createInterface({ input: child.stdout })
rl.on('line', (line) => {
  fs.appendFileSync(incomingFile, line + '\n')
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (Object.prototype.hasOwnProperty.call(msg, 'id') && msg.method) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported by smoke driver' } }) + '\n')
    return
  }
  if (Object.prototype.hasOwnProperty.call(msg, 'id')) {
    const p = pending.get(msg.id)
    if (!p) return
    pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.error) p.reject(new Error(`${p.method} JSON-RPC error ${msg.error.code}: ${msg.error.message}`))
    else p.resolve(msg.result)
    return
  }
  if (msg.method === 'session.event') {
    const event = msg.params?.event
    if (!event) return
    const data = event.data ?? {}
    const message = data.message ?? data
    const blocks = Array.isArray(message?.content) ? message.content : []
    const text = textOf(blocks)
    const info = {
      method: msg.method,
      sessionId: msg.params?.sessionId,
      seq: event.seq,
      type: event.type,
      sourceKind: message?.source?.kind,
      sourceForm: message?.source?.form,
      chars: text.length,
      hasDigestHeader: text.includes(DIGEST_HEADER),
      digestUpdatedAt: /更新于 ([^。\n]+)。/.exec(text)?.[1] ?? null,
      digestGeneration: Number(/快照代号：G(\d+)/.exec(text)?.[1]) || null,
      surfaceOp: event.surfaceOp,
      sourceEventSeqs: event.sourceEventSeqs,
      shadowedRange: data.shadowedRange,
      shadowedSeqs: data.shadowedSeqs,
      reason: data.reason,
    }
    events.push(info)
    fs.appendFileSync(eventsFile, JSON.stringify({ ...info, raw: event }) + '\n')
    if (['compaction/start', 'compaction/summary', 'compaction/end', 'user/message', 'assistant/message', 'turn/end'].includes(info.type)) {
      console.log(`[event] seq=${info.seq} ${info.type} source=${info.sourceKind ?? '-'} digest=${info.hasDigestHeader ? `${info.digestUpdatedAt ?? '?'}/G${info.digestGeneration}` : '-'} shadowed=${info.shadowedSeqs?.length ?? '-'}`)
    }
  }
})
child.on('error', (error) => { stderrText += `[driver] child error: ${error?.stack ?? error}\n` })
child.on('exit', (code, signal) => {
  exitInfo = { code, signal, at: new Date().toISOString() }
  for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error(`child exited code=${code} before ${p.method}`)) }
  pending.clear()
  while (closeWaiters.length) closeWaiters.shift()()
})

function request(method, params, timeoutMs = 90000) {
  const id = ++nextId
  const frame = { jsonrpc: '2.0', id, method, params }
  fs.appendFileSync(outgoingFile, JSON.stringify(frame) + '\n')
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout waiting for ${method} after ${timeoutMs} ms`)) }, timeoutMs)
    pending.set(id, { resolve, reject, method, timer })
    try { child.stdin.write(JSON.stringify(frame) + '\n') } catch (error) { clearTimeout(timer); pending.delete(id); reject(error) }
  })
}
function waitClose(timeoutMs = 15000) {
  if (exitInfo) return Promise.resolve(exitInfo)
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs)
    closeWaiters.push(() => { clearTimeout(timer); resolve(exitInfo) })
  })
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const stateFile = path.join(smokeHome, 'memory-summary', 'state.json')
function readState() { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch { return null } }

const stamp = Date.now().toString(36)
const sessionId = `session-compaction-${mode}-${stamp}`
const result = {
  driver: 'compaction-smoke.mjs', mode, startedAt: new Date().toISOString(), sessionId,
  smokeHome, port, init: null, steps: [], finalState: null, counts: null,
  events: [], errors: [], exit: null, stderr: '',
}
let finished = false
async function waitForDigest(prevCursor, minVersion, previousDigestVersion) {
  let state = null
  for (let i = 0; i < 160; i++) {
    state = readState()
    const cursor = state?.cursors?.[sessionId]
    const version = state?.digest?.version ?? 0
    if (cursor !== undefined && cursor > prevCursor && version >= minVersion && (previousDigestVersion === undefined || version >= previousDigestVersion)) return state
    await sleep(150)
  }
  throw new Error(`timed out waiting for digest cursor>${prevCursor} version>=${Math.max(minVersion, previousDigestVersion ?? 0)}`)
}
try {
  result.init = await request('initialize', {
    cwd: workDir, provider: 'deepseek-official', model: 'deepseek-flash',
    approvalRequests: false, capabilities: { userQuestions: false },
  })
  const turnPrompts = mode === 'pressure'
    ? [
        '第一轮合成测试：请只简短回复收到，不要调用工具。记住合成代号蓝鲸一号。',
        '第二轮合成测试：请只简短回复收到，不要调用工具。继续验证摘要快照。',
        '第三轮合成测试：请只简短回复收到，不要调用工具。确认压缩后的最新摘要仍可用。',
      ]
    : [
        '第一轮合成测试：请只简短回复收到，不要调用工具。记住合成代号蓝鲸一号。',
        '第二轮合成测试：请只简短回复收到，不要调用工具。',
        '第三轮合成测试：请只简短回复收到，不要调用工具。',
      ]
  let prevVersion = 0
  for (let i = 0; i < turnPrompts.length; i++) {
    const before = readState()
    const prevCursor = before?.cursors?.[sessionId] ?? -1
    const startRequest = requests.length
    const startEvent = events.length
    const promptResponse = await request('session/prompt', {
      sessionId, contentBlocks: [{ type: 'text', text: turnPrompts[i] }], timeZone: 'Asia/Shanghai',
    })
    const waitResponse = await request('session/wait', { sessionId }, 120000)
    let after = await waitForDigest(prevCursor, Math.max(1, prevVersion), mode === 'dedupe' ? 1 : prevVersion + (i === 0 ? 1 : 1))
    // In pressure mode every digest call is an update, so the version must increase.
    // In dedupe mode it stays at 1 after the first turn.
    if (mode === 'dedupe' && after.digest.version !== 1) throw new Error(`dedupe expected digest version 1, got ${after.digest.version}`)
    if (mode === 'pressure' && after.digest.version <= prevVersion) throw new Error(`pressure expected digest version to increase after turn ${i + 1}`)
    prevVersion = after.digest.version
    const step = {
      turn: i + 1, promptResponse, waitResponse,
      requests: requests.slice(startRequest),
      events: events.slice(startEvent),
      stateAfter: after,
    }
    result.steps.push(step)
    console.log(`TURN ${i + 1} settled: version=${after.digest.version} cursor=${after.cursors[sessionId]} requests=${step.requests.map((r) => `${r.kind}#${r.n}`).join(',')}`)
    await sleep(250)
  }
  result.finalState = readState()
  result.counts = { ...counts }
  result.shutdown = await request('shutdown', {}, 30000)
  result.exit = await waitClose(15000)
  if (!result.exit) {
    result.errors.push('child did not exit after shutdown; killing')
    try { child.kill() } catch {}
    result.exit = await waitClose(3000)
  }
  finished = true
} catch (error) {
  result.errors.push(error?.stack ?? String(error))
  console.error('DRIVER ERROR', error?.message ?? error)
  if (!exitInfo) { try { child.kill() } catch {}; await waitClose(3000) }
} finally {
  rl.close()
  if (child.stdin && !child.stdin.destroyed) { try { child.stdin.end() } catch {} }
  await new Promise((resolve) => server.close(resolve))
  result.finishedAt = new Date().toISOString()
  result.exit = result.exit ?? exitInfo
  result.stderr = stderrText
  result.events = events
  fs.writeFileSync(resultFile, JSON.stringify(result, null, 2) + '\n')
  console.log('COMPACTION DRIVER finished=', finished, 'exit=', JSON.stringify(result.exit), 'errors=', result.errors.length, 'counts=', JSON.stringify(result.counts))
  if (result.stderr) console.log('--- child stderr ---\n' + result.stderr.slice(0, 12000))
  process.exitCode = finished && result.errors.length === 0 && result.exit?.code === 0 ? 0 : 1
}
