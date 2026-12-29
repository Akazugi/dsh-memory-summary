// Minimal SDK stdio JSON-RPC client for the isolated memory-summary smoke test.
// Drives a real `dsh --profile sdk` child, but the model provider is the local fake server only.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

const [exe, bin, smokeHome, workDir, port, logDir, fakeLogDirArg] = process.argv.slice(2)
if (!exe || !bin || !smokeHome || !workDir || !port || !logDir) {
  console.error('usage: node sdk-smoke.mjs <exe> <bin.js> <DSH_HOME> <workDir> <fakePort> <logDir>')
  process.exit(2)
}
fs.mkdirSync(logDir, { recursive: true })
const fakeLogDir = fakeLogDirArg || logDir
const fakeCountsFile = path.join(fakeLogDir, 'counts.json')
const incomingFile = path.join(logDir, 'sdk-incoming.ndjson')
const outgoingFile = path.join(logDir, 'sdk-outgoing.ndjson')
const stderrFile = path.join(logDir, 'sdk.stderr.log')
const resultFile = path.join(logDir, 'sdk-driver-result.json')
for (const f of [incomingFile, outgoingFile, stderrFile]) fs.writeFileSync(f, '')

const env = { ...process.env }
delete env.MEMORY_SUMMARY_TRACE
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
// Optional first arg after env: trace=1
if (process.env.MEMORY_SUMMARY_SMOKE_TRACE === '1') env.MEMORY_SUMMARY_TRACE = '1'

const child = spawn(exe, [bin, '--profile', 'sdk'], {
  cwd: workDir,
  env,
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
})
let nextId = 0
const pending = new Map()
const notifications = []
let stderrText = ''
let exitInfo = null
const closeWaiters = []

function appendStderr(chunk) {
  stderrText += chunk.toString('utf8')
  fs.appendFileSync(stderrFile, chunk)
}
child.stderr.on('data', appendStderr)

const rl = readline.createInterface({ input: child.stdout })
rl.on('line', (line) => {
  fs.appendFileSync(incomingFile, line + '\n')
  let msg
  try { msg = JSON.parse(line) } catch (error) {
    appendStderr(`\n[driver] non-JSON stdout line: ${error.message} :: ${line.slice(0, 220)}\n`)
    return
  }
  if (Object.prototype.hasOwnProperty.call(msg, 'id') && !msg.method) {
    const p = pending.get(msg.id)
    if (!p) { appendStderr(`[driver] response without pending request id=${msg.id}\n`); return }
    pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.error) p.reject(new Error(`${p.method} JSON-RPC error ${msg.error.code}: ${msg.error.message}`))
    else p.resolve(msg.result)
    return
  }
  if (msg.method) {
    notifications.push(msg)
    if (Object.prototype.hasOwnProperty.call(msg, 'id')) {
      // Server-to-client request: not expected with approvalRequests omitted.
      fs.appendFileSync(outgoingFile, JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported by smoke driver' } }) + '\n')
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported by smoke driver' } }) + '\n')
      return
    }
    if (msg.method === 'session.event') {
      const e = msg.params?.event
      if (e && ['user/message', 'assistant/message', 'turn/start', 'turn/end', 'step/start', 'step/end'].includes(e.type)) {
        const blocks = e.type === 'assistant/message' ? e.data?.message?.content : e.data?.content
        console.log(`[notify session.event] ${msg.params.sessionId} seq=${e.seq} type=${e.type} chars=${Array.isArray(blocks) ? blocks.map((b) => (b.text ?? '').length).join(',') : ''}${e.type === 'turn/end' ? ' reason=' + JSON.stringify(e.data?.reason) : ''}`)
      }
    } else if (msg.method === 'session.status') {
      console.log(`[notify session.status] ${msg.params?.sessionId} status=${msg.params?.status}`)
    }
  }
})
child.on('error', (error) => appendStderr(`[driver] child error: ${error.stack ?? error}\n`))
child.on('exit', (code, signal) => {
  exitInfo = { code, signal, at: new Date().toISOString() }
  for (const p of pending.values()) {
    clearTimeout(p.timer)
    p.reject(new Error(`child exited code=${code} signal=${signal} before response to ${p.method}`))
  }
  pending.clear()
  while (closeWaiters.length) closeWaiters.shift()()
})

function request(method, params, timeoutMs = 90000) {
  const id = ++nextId
  const frame = { jsonrpc: '2.0', id, method, params }
  fs.appendFileSync(outgoingFile, JSON.stringify(frame) + '\n')
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.has(id)) return
      pending.delete(id)
      reject(new Error(`timeout waiting for ${method} after ${timeoutMs} ms`))
    }, timeoutMs)
    pending.set(id, { resolve, reject, method, timer })
    try {
      child.stdin.write(JSON.stringify(frame) + '\n')
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      reject(error)
    }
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
function readState() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch { return null }
}
function readFakeCounts() {
  try { return JSON.parse(fs.readFileSync(fakeCountsFile, 'utf8')) } catch { return null }
}

const stamp = Date.now().toString(36)
const sessionA = `session-smoke-a-${stamp}`
const sessionB = `session-smoke-b-${stamp}`
const sessionC = `session-smoke-c-${stamp}`
const taskA = '这是一次隔离宿主的合成冒烟测试，不涉及真实文件或用户的真实数据。请只简短回答“收到了”，不要调用任何工具。测试代号是蓝鲸一号。'
const taskB = '这是第二轮合成测试，用于验证新会话能看到摘要。请只简短回答“第二轮收到了”，不要调用任何工具。'
const taskC = '谢谢你，辛苦了。'
const result = {
  driver: 'sdk-smoke.mjs',
  startedAt: new Date().toISOString(),
  sessionA,
  sessionB,
  sessionC,
  init: null,
  promptA: null,
  waitA: null,
  stateAfterA: null,
  promptB: null,
  waitB: null,
  countsBeforeC: null,
  promptC: null,
  waitC: null,
  stateAfterC: null,
  countsAfterC: null,
  shutdownResponse: null,
  exit: null,
  notifications: [],
  errors: [],
  stderr: '',
}
let finished = false
try {
  const init = await request('initialize', {
    cwd: workDir,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    approvalRequests: false,
    capabilities: { userQuestions: false },
  }, 90000)
  result.init = init
  console.log('INITIALIZE OK', JSON.stringify(init))
  result.promptA = await request('session/prompt', { sessionId: sessionA, contentBlocks: [{ type: 'text', text: taskA }], timeZone: 'Asia/Shanghai' })
  console.log('PROMPT A queued', JSON.stringify(result.promptA))
  result.waitA = await request('session/wait', { sessionId: sessionA }, 60000)
  console.log('WAIT A returned', JSON.stringify(result.waitA))
  let stateA = null
  for (let i = 0; i < 80; i++) {
    stateA = readState()
    if (stateA?.cursors?.[sessionA] !== undefined && stateA?.digest?.version >= 1) break
    await sleep(250)
  }
  result.stateAfterA = stateA
  console.log('STATE after A', stateA ? `version=${stateA.digest?.version} cursorA=${stateA.cursors?.[sessionA]} summaryChars=${stateA.digest?.summary?.length}` : 'MISSING')
  result.promptB = await request('session/prompt', { sessionId: sessionB, contentBlocks: [{ type: 'text', text: taskB }], timeZone: 'Asia/Shanghai' })
  console.log('PROMPT B queued', JSON.stringify(result.promptB))
  result.waitB = await request('session/wait', { sessionId: sessionB }, 60000)
  console.log('WAIT B returned', JSON.stringify(result.waitB))
  // The adapter debounces completed turns (2000 ms by default). Wait for B's
  // own cursor to be persisted before we take the pre-C count snapshot.
  let stateB = null
  for (let i = 0; i < 80; i++) {
    stateB = readState()
    if (stateB?.cursors?.[sessionB] !== undefined) break
    await sleep(250)
  }
  await sleep(150)
  result.stateAfterB = readState()
  console.log('STATE after B', result.stateAfterB ? `version=${result.stateAfterB.digest?.version} cursorB=${result.stateAfterB.cursors?.[sessionB]}` : 'MISSING')
  // Third turn: an obviously trivial acknowledgement in a fresh session. It should
  // advance that session's cursor without another digest-model request.
  result.countsBeforeC = readFakeCounts()
  result.promptC = await request('session/prompt', { sessionId: sessionC, contentBlocks: [{ type: 'text', text: taskC }], timeZone: 'Asia/Shanghai' })
  console.log('PROMPT C queued (trivial)', JSON.stringify(result.promptC))
  result.waitC = await request('session/wait', { sessionId: sessionC }, 60000)
  console.log('WAIT C returned', JSON.stringify(result.waitC))
  let stateC = null
  for (let i = 0; i < 40; i++) {
    stateC = readState()
    if (stateC?.cursors?.[sessionC] !== undefined) break
    await sleep(150)
  }
  await sleep(400)
  result.stateAfterC = readState()
  result.countsAfterC = readFakeCounts()
  console.log('STATE after C', result.stateAfterC ? `version=${result.stateAfterC.digest?.version} cursorC=${result.stateAfterC.cursors?.[sessionC]}` : 'MISSING', 'countsBeforeC=', JSON.stringify(result.countsBeforeC), 'countsAfterC=', JSON.stringify(result.countsAfterC))
  result.shutdownResponse = await request('shutdown', {}, 30000)
  console.log('SHUTDOWN response', JSON.stringify(result.shutdownResponse))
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
  result.finishedAt = new Date().toISOString()
  result.exit = result.exit ?? exitInfo
  result.stderr = stderrText
  result.notifications = notifications.map((m) => {
    if (m.method === 'session.event') {
      const e = m.params?.event
      return { method: m.method, sessionId: m.params?.sessionId, seq: e?.seq, type: e?.type, reason: e?.data?.reason?.kind }
    }
    if (m.method === 'session.status') return { method: m.method, sessionId: m.params?.sessionId, status: m.params?.status }
    return { method: m.method }
  })
  result.exitInfo = exitInfo
  fs.writeFileSync(resultFile, JSON.stringify(result, null, 2) + '\n')
  console.log('DRIVER finished=', finished, 'exit=', JSON.stringify(exitInfo), 'errors=', result.errors.length)
  console.log('--- child stderr ---')
  console.log(stderrText.slice(0, 12000))
  process.exitCode = finished && result.errors.length === 0 ? 0 : 1
}
