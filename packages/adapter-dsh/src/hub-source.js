// Built-in, READ-ONLY DSH Memory Hub source for the manual "sync once" action.
// It reads the owner-approved Markdown files described by Hub's public format:
//   <Hub root>/knowledge/<type>/<ID>.md  (YAML frontmatter + Markdown body)
// It never writes Hub files, never touches pending/rejected/superseded entries,
// and never runs automatically. Other memory plugins can be added later as
// additional sources with the same collect() contract.

import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { countCharacters } from '../../core/src/index.js'
import { MemorySourceError } from './memory-source.js'

export const HUB_SOURCE_ID = 'memory-hub'
export const HUB_SOURCE_NAME = 'DSH Memory Hub'
export const DEFAULT_MEMORY_SYNC_MAX_CHARS = 80000
export const MIN_MEMORY_SYNC_MAX_CHARS = 2000
export const MAX_MEMORY_SYNC_MAX_CHARS = 400000

const TYPE_PRIORITY = new Map([
  ['constraint', 0],
  ['decision', 1],
  ['process', 2],
  ['knowledge', 3],
  ['api-catalog', 4],
  ['runtime-base', 5],
  ['playbooks', 6],
  ['assets', 7],
  ['open-questions', 8],
])

function unquoteScalar(raw) {
  const value = raw.trim()
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  return value
}

function camelKey(key) {
  return key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())
}

/**
 * Parse the small YAML subset Hub uses for its config: core_workspaces and
 * workspaces lists with scalar fields plus domains lists. Unknown top-level
 * sections are ignored; nested lists (policies etc.) are never interpreted.
 * This is intentionally not a general YAML parser.
 */
export function parseHubConfig(text) {
  if (typeof text !== 'string') throw new MemorySourceError('HUB_CONFIG_INVALID', 'Hub config is not text')
  const coreWorkspaces = []
  const workspaces = []
  let section = null
  let current = null
  let lastKey = null
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const indent = line.match(/^\s*/)?.[0].length ?? 0
    const trimmed = line.trim()
    if (indent === 0) {
      current = null
      lastKey = null
      section = null
      const top = trimmed.match(/^([A-Za-z_][A-Za-z0-9_-]*):(?:\s*(.*))?$/)
      if (!top) continue
      const key = top[1]
      if ((key === 'core_workspaces' || key === 'workspaces') && (top[2] === undefined || top[2].trim() === '')) {
        section = key
      }
      continue
    }
    if (section !== 'core_workspaces' && section !== 'workspaces') continue
    const list = section === 'core_workspaces' ? coreWorkspaces : workspaces
    if (trimmed.startsWith('- ')) {
      const rest = trimmed.slice(2).trim()
      const kv = rest.match(/^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/)
      if (kv) {
        current = {}
        list.push(current)
        const key = camelKey(kv[1])
        const raw = kv[2].trim()
        current[key] = key === 'domains' ? raw : unquoteScalar(raw)
        lastKey = key
      } else if (current && lastKey === 'domains') {
        current.domains.push(unquoteScalar(rest))
      }
      continue
    }
    if (!current) continue
    const kv = trimmed.match(/^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/)
    if (!kv) continue
    const key = camelKey(kv[1])
    const raw = kv[2].trim()
    lastKey = key
    if (key === 'domains') {
      if (raw === '') current.domains = []
      else if (raw.startsWith('[') && raw.endsWith(']')) {
        current.domains = raw.slice(1, -1).split(',').map(unquoteScalar).filter(Boolean)
      } else current.domains = [unquoteScalar(raw)]
    } else if (key === 'enabled') {
      current.enabled = raw.toLowerCase() !== 'false'
    } else {
      current[key] = unquoteScalar(raw)
    }
  }
  return {
    coreWorkspaces: coreWorkspaces.filter((item) => typeof item.id === 'string' && typeof item.root === 'string'),
    workspaces: workspaces
      .filter((item) => typeof item.id === 'string' && typeof item.root === 'string')
      .map((item) => ({
        id: item.id,
        root: item.root,
        coreId: typeof item.coreId === 'string' && item.coreId.length > 0 ? item.coreId : null,
        domains: Array.isArray(item.domains) ? item.domains.filter((d) => typeof d === 'string' && d.length > 0) : [],
        enabled: item.enabled !== false,
      })),
  }
}

function normalizedPath(value, platform) {
  const resolved = path.resolve(value)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isWithinRoot(root, cwd, platform) {
  const relative = path.relative(normalizedPath(root, platform), normalizedPath(cwd, platform))
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

/**
 * Pick the most specific enabled workspace containing workspaceRoot and derive
 * its visible Hub scopes. Hub visibility: global + own project + shared core
 * project + the workspace's configured domains.
 */
export function resolveHubScope(config, workspaceRoot, { platform = process.platform } = {}) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0) {
    throw new MemorySourceError('NO_WORKSPACE', '无法确定当前工作区；请先在一个工作区会话中执行过事件，或明确传入 workspaceRoot。')
  }
  const candidates = config.workspaces
    .filter((workspace) => workspace.enabled !== false && isWithinRoot(workspace.root, workspaceRoot, platform))
    .sort((a, b) => normalizedPath(b.root, platform).length - normalizedPath(a.root, platform).length)
  const workspace = candidates[0]
  if (!workspace) {
    throw new MemorySourceError('NO_WORKSPACE', `工作目录「${path.resolve(workspaceRoot)}」不在 Hub 配置的任何已启用工作区中。`)
  }
  const core = workspace.coreId ? config.coreWorkspaces.find((item) => item.id === workspace.coreId) : undefined
  if (!core || typeof core.root !== 'string') {
    throw new MemorySourceError('NO_HUB_ROOT', `工作区「${workspace.id}」未映射到可用的 Hub 核心根目录。`)
  }
  const visibleScopes = new Set(['global', `project:${workspace.id}`])
  if (workspace.coreId) visibleScopes.add(`project:${workspace.coreId}`)
  for (const domain of workspace.domains) visibleScopes.add(`domain:${domain}`)
  return {
    workspaceId: workspace.id,
    coreId: workspace.coreId,
    hubRoot: path.resolve(core.root),
    visibleScopes: [...visibleScopes],
  }
}

function timestampOf(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return null
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : parsed
}

/** Parse one Hub knowledge Markdown file (frontmatter + body). */
export function parseHubMarkdown(text) {
  if (typeof text !== 'string') return null
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = source.split('\n')
  if (lines[0].trim() !== '---') return null
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') { end = i; break }
  }
  if (end < 0) return null
  const meta = {}
  for (let i = 1; i < end; i++) {
    const line = lines[i]
    if (!line || /^\s/.test(line) || /^\s*#/.test(line)) continue
    const kv = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/)
    if (!kv) continue
    const key = kv[1]
    const raw = kv[2].trim()
    if (raw === '|' || raw === '>') {
      const parts = []
      while (i + 1 < end && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i += 1
        parts.push(lines[i].replace(/^\s+/, ''))
      }
      meta[key] = raw === '>' ? parts.join(' ').trim() : parts.join('\n').trim()
    } else {
      meta[key] = unquoteScalar(raw)
    }
  }
  return { meta, body: lines.slice(end + 1).join('\n').trim() }
}

async function walkMarkdownFiles(dir) {
  const found = []
  async function walk(current) {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile() && entry.name.endsWith('.md')) found.push(full)
    }
  }
  await walk(dir)
  return found
}

function renderEntryText(entry, index) {
  const lines = [
    `### 来源条目 ${index}`,
    `id：${entry.id}`,
    `类型：${entry.type}`,
    `范围：${entry.scope}`,
    `版本：${entry.version ?? '未知'}`,
  ]
  if (entry.updatedAt) lines.push(`更新时间：${entry.updatedAt}`)
  lines.push(`标题：${entry.title}`)
  if (entry.summary) lines.push(`摘要：${entry.summary}`)
  if (entry.body) lines.push('正文：', entry.body)
  return lines.join('\n')
}

/**
 * Read active owner-approved entries visible to the workspace, render them
 * into bounded source material, and report counts for UI/audit. Read-only.
 */
export async function readApprovedHubMaterial({
  hubRoot,
  visibleScopes,
  maxChars = DEFAULT_MEMORY_SYNC_MAX_CHARS,
  now = new Date(),
}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now)
  if (!Number.isFinite(nowMs)) throw new RangeError('now must be a valid date')
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new RangeError('maxChars must be a positive integer')
  const scopeSet = new Set(visibleScopes)
  const files = await walkMarkdownFiles(path.join(hubRoot, 'knowledge'))
  const entries = []
  const skipped = { nonAccepted: 0, outOfScope: 0, scheduled: 0, expired: 0, unreadable: 0 }
  for (const file of files) {
    let parsed
    try {
      parsed = parseHubMarkdown(await readFile(file, 'utf8'))
    } catch {
      skipped.unreadable += 1
      continue
    }
    if (!parsed) { skipped.unreadable += 1; continue }
    const meta = parsed.meta
    if (meta.status !== 'accepted') { skipped.nonAccepted += 1; continue }
    if (!scopeSet.has(meta.scope)) { skipped.outOfScope += 1; continue }
    if (typeof meta.id !== 'string' || meta.id.length === 0 || typeof meta.title !== 'string' || meta.title.length === 0) {
      skipped.unreadable += 1
      continue
    }
    const validFrom = timestampOf(meta.valid_from)
    const expiresAt = timestampOf(meta.expires_at)
    if (validFrom !== null && validFrom > nowMs) { skipped.scheduled += 1; continue }
    if (expiresAt !== null && expiresAt <= nowMs) { skipped.expired += 1; continue }
    const version = Number.isSafeInteger(Number(meta.version)) ? Number(meta.version) : null
    entries.push({
      id: meta.id,
      type: typeof meta.type === 'string' ? meta.type : 'unknown',
      scope: meta.scope,
      version,
      title: meta.title,
      summary: typeof meta.summary === 'string' ? meta.summary : '',
      body: parsed.body,
      updatedAt: typeof meta.updated_at === 'string' ? meta.updated_at : null,
      validFrom: validFrom === null ? null : validFrom,
      expiresAt: expiresAt === null ? null : expiresAt,
    })
  }
  entries.sort((a, b) => {
    const typeDelta = (TYPE_PRIORITY.get(a.type) ?? 50) - (TYPE_PRIORITY.get(b.type) ?? 50)
      || a.id.localeCompare(b.id)
    return typeDelta
  })
  const blocks = entries.map((entry, index) => renderEntryText(entry, index + 1))
  const included = []
  let usedChars = 0
  let truncated = false
  for (const block of blocks) {
    const blockChars = countCharacters(block)
    const separatorChars = included.length > 0 ? 2 : 0
    if (usedChars + separatorChars + blockChars <= maxChars) {
      included.push(block)
      usedChars += separatorChars + blockChars
      continue
    }
    if (included.length === 0) {
      const marker = '\n[此条目超出本次同步字数预算，内容已截断]'
      const allowance = Math.max(0, maxChars - countCharacters(marker))
      included.push(Array.from(block).slice(0, allowance).join('') + marker)
      usedChars = countCharacters(included[0])
      truncated = true
    } else {
      truncated = true
    }
    break
  }
  return {
    entriesTotal: entries.length,
    entriesUsed: included.length,
    entriesOmitted: entries.length - included.length,
    skipped,
    truncated,
    chars: usedChars,
    maxChars,
    text: included.join('\n\n'),
  }
}

function configPathFor(env) {
  const home = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
    ? env.DSH_HOME.trim()
    : path.join(homedir(), '.dsh')
  return path.join(home, 'memory-hub', 'config.yaml')
}

/**
 * Create the built-in Hub source. The source is READ-ONLY and only does work
 * when collect() is invoked by the explicit manual-sync action.
 */
export function createHubMemorySource({ env = process.env, configPath } = {}) {
  return {
    id: HUB_SOURCE_ID,
    name: HUB_SOURCE_NAME,
    reviewed: true,
    description: 'DSH Memory Hub 中当前工作区可见的已审核（accepted）条目',
    async collect({ workspaceRoot, now = new Date(), settings = {}, signal } = {}) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('memory-summary: memory sync aborted')
      const cfgPath = configPath ?? configPathFor(env)
      let configText
      try {
        configText = await readFile(cfgPath, 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') {
          throw new MemorySourceError('NO_HUB_CONFIG', `未找到 Hub 配置文件：${cfgPath}`)
        }
        throw error
      }
      let config
      try {
        config = parseHubConfig(configText)
      } catch (error) {
        if (error instanceof MemorySourceError) throw error
        throw new MemorySourceError('HUB_CONFIG_INVALID', `Hub 配置解析失败：${error.message}`)
      }
      const scope = resolveHubScope(config, workspaceRoot)
      const maxChars = settings.memorySyncMaxChars ?? DEFAULT_MEMORY_SYNC_MAX_CHARS
      const material = await readApprovedHubMaterial({
        hubRoot: scope.hubRoot,
        visibleScopes: scope.visibleScopes,
        maxChars,
        now,
      })
      if (material.entriesTotal === 0) {
        throw new MemorySourceError(
          'MEMORY_SOURCE_EMPTY',
          `工作区「${scope.workspaceId}」没有可同步的已审核 Hub 记忆（${scope.visibleScopes.join(' / ')}）。`,
        )
      }
      return {
        ...material,
        sourceId: HUB_SOURCE_ID,
        name: HUB_SOURCE_NAME,
        reviewed: true,
        workspaceId: scope.workspaceId,
        coreId: scope.coreId,
        hubRoot: scope.hubRoot,
        visibleScopes: scope.visibleScopes,
      }
    },
  }
}
