import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  HUB_SOURCE_ID,
  HUB_SOURCE_NAME,
  createHubMemorySource,
  parseHubConfig,
  parseHubMarkdown,
  readApprovedHubMaterial,
  resolveHubScope,
} from '../src/hub-source.js'

const NOW = new Date('2026-12-26T12:00:00.000Z')

function yamlQuote(value) {
  return JSON.stringify(String(value))
}

function configText({ hubRoot, workRoot, otherRoot, disabledRoot }) {
  return [
    'version: 1',
    'hub:',
    '  id: primary',
    'core_workspaces:',
    '  - id: core1',
    '    name: "Synthetic Core"',
    `    root: ${yamlQuote(hubRoot)}`,
    'workspaces:',
    '  - id: main',
    '    core_id: core1',
    `    root: ${yamlQuote(workRoot)}`,
    '    domains: [chem, tools]',
    '    enabled: true',
    '  - id: other',
    '    core_id: core1',
    `    root: ${yamlQuote(otherRoot)}`,
    '    domains: []',
    '  - id: disabled',
    '    core_id: core1',
    `    root: ${yamlQuote(disabledRoot)}`,
    '    enabled: false',
    'policy:',
    '  preflight:',
    '    mode: per-turn',
    '  temporal:',
    '    aging_days: 90',
    '',
  ].join('\n')
}

function entryText({ id, type, scope, status = 'accepted', version = 1, title, summary = '', tags = [], validFrom, expiresAt, updatedAt = '2026-12-20T08:00:00+08:00' }) {
  const lines = [
    '---',
    `id: ${id}`,
    `type: ${type}`,
    `scope: ${scope}`,
    `status: ${status}`,
    `version: ${version}`,
    `title: ${title}`,
    `summary: ${summary}`,
    'tags:',
    ...tags.map((tag) => `  - ${tag}`),
  ]
  if (validFrom) lines.push(`valid_from: ${validFrom}`)
  if (expiresAt) lines.push(`expires_at: ${expiresAt}`)
  lines.push(`updated_at: ${updatedAt}`, '---', '')
  lines.push(`## 结论`, '', `${title} 的正文。`, '')
  lines.push('## 依据', '', `- 这是 ${id} 的合成依据。`, '')
  return lines.join('\n')
}

async function makeFixture() {
  const base = await mkdtemp(path.join(tmpdir(), 'memory-summary-hub-'))
  const hubRoot = path.join(base, 'hub')
  const workRoot = path.join(base, 'work-main')
  const otherRoot = path.join(base, 'work-other')
  const disabledRoot = path.join(base, 'work-disabled')
  for (const dir of [hubRoot, workRoot, otherRoot, disabledRoot]) await mkdir(dir, { recursive: true })
  const configPath = path.join(hubRoot, 'config.yaml')
  await writeFile(configPath, configText({ hubRoot, workRoot, otherRoot, disabledRoot }), 'utf8')
  const files = {
    'CON-000101.md': entryText({ id: 'CON-000101', type: 'constraint', scope: 'project:main', title: '先备份再修改', summary: '改文件前先做完整快照备份。', tags: ['备份', '约束'] }),
    'PRC-000101.md': entryText({ id: 'PRC-000101', type: 'process', scope: 'project:core1', title: '核心流程：串行写', summary: '核心 Hub 只允许单写者。' }),
    'KNO-000101.md': entryText({ id: 'KNO-000101', type: 'knowledge', scope: 'global', title: '全局知识：时区', summary: '未限定时间的表达按本地时区理解。' }),
    'KNO-000102.md': entryText({ id: 'KNO-000102', type: 'knowledge', scope: 'domain:chem', title: '领域知识：催化', summary: '领域条目应可见。' }),
    'CON-000102.md': entryText({ id: 'CON-000102', type: 'constraint', scope: 'project:other', title: '别的工作区约束', summary: '该项目空间不可见。' }),
    'KNO-000103.md': entryText({ id: 'KNO-000103', type: 'knowledge', scope: 'domain:finance', title: '别的领域知识', summary: '该领域未配置为可见。' }),
    'KNO-000104.md': entryText({ id: 'KNO-000104', type: 'knowledge', scope: 'project:main', status: 'deprecated', title: '已废弃知识', summary: '不应同步。' }),
    'KNO-000105.md': entryText({ id: 'KNO-000105', type: 'knowledge', scope: 'project:main', title: '未来才生效', summary: '不应同步。', validFrom: '2099-01-01T00:00:00+08:00' }),
    'KNO-000106.md': entryText({ id: 'KNO-000106', type: 'knowledge', scope: 'project:main', title: '已经过期', summary: '不应同步。', expiresAt: '2020-01-01T00:00:00+08:00' }),
  }
  for (const [name, text] of Object.entries(files)) {
    const type = name.startsWith('CON') ? 'constraint' : name.startsWith('PRC') ? 'process' : 'knowledge'
    const dir = path.join(hubRoot, 'knowledge', type)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, name), text, 'utf8')
  }
  // A malformed knowledge file must be skipped, not crash the source.
  await writeFile(path.join(hubRoot, 'knowledge', 'knowledge', 'KNO-000107.md'), '---\nid: incomplete\n', 'utf8')
  // Pending proposals live outside knowledge/ and must never be read.
  await mkdir(path.join(hubRoot, 'pending'), { recursive: true })
  await writeFile(path.join(hubRoot, 'pending', 'PRO-999999.md'), '---\nid: PRO-999999\nstatus: accepted\ntitle: 不应被读取\n---\nsecret-ish pending body', 'utf8')
  return { base, hubRoot, workRoot, otherRoot, disabledRoot, configPath }
}

test('Hub config parser and scope resolver follow Hub visibility rules', () => {
  const cfg = parseHubConfig(configText({ hubRoot: 'C:/synthetic/hub', workRoot: 'C:/synthetic/work', otherRoot: 'C:/synthetic/other', disabledRoot: 'C:/synthetic/disabled' }))
  assert.equal(cfg.coreWorkspaces.length, 1)
  assert.equal(cfg.coreWorkspaces[0].id, 'core1')
  assert.equal(cfg.workspaces.length, 3)
  const main = cfg.workspaces.find((w) => w.id === 'main')
  assert.equal(main.coreId, 'core1')
  assert.deepEqual(main.domains, ['chem', 'tools'])
  assert.equal(cfg.workspaces.find((w) => w.id === 'disabled').enabled, false)

  const scope = resolveHubScope(cfg, 'C:/synthetic/work/sub/dir')
  assert.equal(scope.workspaceId, 'main')
  assert.equal(scope.coreId, 'core1')
  assert.deepEqual(new Set(scope.visibleScopes), new Set(['global', 'project:main', 'project:core1', 'domain:chem', 'domain:tools']))
  assert.throws(() => resolveHubScope(cfg, 'C:/synthetic/work-disabled'), (error) => error?.code === 'NO_WORKSPACE')
  assert.throws(() => resolveHubScope(cfg, 'C:/elsewhere'), (error) => error?.code === 'NO_WORKSPACE')
  assert.throws(() => resolveHubScope(cfg, ''), (error) => error?.code === 'NO_WORKSPACE')
  assert.equal(parseHubMarkdown('not frontmatter'), null)
  const parsed = parseHubMarkdown(entryText({ id: 'KNO-9', type: 'knowledge', scope: 'global', title: '标题: 带冒号', summary: "it's fine" }))
  assert.equal(parsed.meta.title, '标题: 带冒号')
  assert.match(parsed.body, /## 结论/)
})

test('Hub source collects only visible active accepted entries, full body, and never reads pending', async () => {
  const fx = await makeFixture()
  try {
    const beforeFiles = (await readdir(path.join(fx.hubRoot, 'knowledge'), { recursive: true })).sort()
    const source = createHubMemorySource({ configPath: fx.configPath })
    assert.equal(source.id, HUB_SOURCE_ID)
    assert.equal(source.name, HUB_SOURCE_NAME)
    assert.equal(source.reviewed, true)
    const material = await source.collect({
      workspaceRoot: fx.workRoot,
      now: NOW,
      settings: { memorySyncMaxChars: 80000 },
    })
    assert.equal(material.entriesTotal, 4)
    assert.equal(material.entriesUsed, 4)
    assert.equal(material.entriesOmitted, 0)
    assert.equal(material.truncated, false)
    assert.equal(material.reviewed, true)
    assert.equal(material.workspaceId, 'main')
    assert.equal(material.coreId, 'core1')
    assert.deepEqual(material.skipped, { nonAccepted: 1, outOfScope: 2, scheduled: 1, expired: 1, unreadable: 1 })
    assert.ok(material.chars <= material.maxChars)
    assert.match(material.text, /id：CON-000101/)
    assert.match(material.text, /先备份再修改 的正文。/)
    assert.match(material.text, /id：PRC-000101/)
    assert.match(material.text, /id：KNO-000101/)
    assert.match(material.text, /id：KNO-000102/)
    for (const excluded of ['CON-000102', 'KNO-000103', 'KNO-000104', 'KNO-000105', 'KNO-000106', 'KNO-000107', 'PRO-999999', '别的工作区约束', '不应被读取', 'pending body']) {
      assert.equal(material.text.includes(excluded), false, `must not include ${excluded}`)
    }
    // Deterministic type priority: constraints, then process, then knowledge.
    assert.ok(material.text.indexOf('CON-000101') < material.text.indexOf('PRC-000101'))
    assert.ok(material.text.indexOf('PRC-000101') < material.text.indexOf('KNO-000101'))
    assert.ok(material.text.indexOf('KNO-000101') < material.text.indexOf('KNO-000102'))
    const afterFiles = (await readdir(path.join(fx.hubRoot, 'knowledge'), { recursive: true })).sort()
    assert.deepEqual(afterFiles, beforeFiles, 'manual sync source must be read-only')
    // A session in a child directory of the workspace root still maps to main.
    const nested = await source.collect({ workspaceRoot: path.join(fx.workRoot, 'nested'), now: NOW, settings: {} })
    assert.equal(nested.workspaceId, 'main')
    // An enabled sibling workspace sees its own project scope, not main's.
    const other = await source.collect({ workspaceRoot: fx.otherRoot, now: NOW, settings: {} })
    assert.ok(other.entriesTotal === 3)
    assert.match(other.text, /别的工作区约束/)
    assert.doesNotMatch(other.text, /先备份再修改/)
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})

test('Hub source applies the total character budget and reports omitted entries', async () => {
  const fx = await makeFixture()
  try {
    const source = createHubMemorySource({ configPath: fx.configPath })
    const material = await source.collect({
      workspaceRoot: fx.workRoot,
      now: NOW,
      settings: { memorySyncMaxChars: 260 },
    })
    assert.equal(material.maxChars, 260)
    assert.equal(material.truncated, true)
    assert.ok(material.entriesUsed >= 1)
    assert.ok(material.entriesOmitted >= 1)
    assert.equal(material.entriesUsed + material.entriesOmitted, material.entriesTotal)
    assert.ok(Array.from(material.text).length <= 260)
    assert.match(material.text, /CON-000101/)
    const tiny = await source.collect({
      workspaceRoot: fx.workRoot,
      now: NOW,
      settings: { memorySyncMaxChars: 120 },
    })
    assert.equal(tiny.entriesUsed, 1)
    assert.equal(tiny.entriesOmitted, material.entriesTotal - 1)
    assert.equal(tiny.truncated, true)
    assert.ok(Array.from(tiny.text).length <= 120)
    assert.match(tiny.text, /此条目超出本次同步字数预算，内容已截断/)
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})

test('Hub source returns structured errors for missing/invalid config, unknown workspace and empty Hub', async () => {
  const fx = await makeFixture()
  try {
    const missingCfg = createHubMemorySource({ configPath: path.join(fx.base, 'nope', 'config.yaml') })
    await assert.rejects(missingCfg.collect({ workspaceRoot: fx.workRoot, now: NOW }), (error) => error?.code === 'NO_HUB_CONFIG')
    const source = createHubMemorySource({ configPath: fx.configPath })
    await assert.rejects(source.collect({ workspaceRoot: 'C:/definitely/outside', now: NOW }), (error) => error?.code === 'NO_WORKSPACE')
    await assert.rejects(source.collect({ now: NOW }), (error) => error?.code === 'NO_WORKSPACE')

    const badCfg = path.join(fx.base, 'bad.yaml')
    await writeFile(badCfg, 'version: 1\ncore_workspaces: []\nworkspaces: []\n', 'utf8')
    const noRoot = createHubMemorySource({ configPath: badCfg })
    await assert.rejects(noRoot.collect({ workspaceRoot: fx.workRoot, now: NOW }), (error) => error?.code === 'NO_WORKSPACE')

    // Workspace exists but root is missing/unusable -> NO_HUB_ROOT via direct scope check.
    const incomplete = parseHubConfig([
      'core_workspaces: []',
      'workspaces:',
      '  - id: main',
      `    root: ${yamlQuote(fx.workRoot)}`,
      '    core_id: missing-core',
      '',
    ].join('\n'))
    assert.throws(() => resolveHubScope(incomplete, fx.workRoot), (error) => error?.code === 'NO_HUB_ROOT')

    const emptyRoot = path.join(fx.base, 'empty-hub')
    await mkdir(emptyRoot, { recursive: true })
    const emptyCfg = path.join(emptyRoot, 'config.yaml')
    await writeFile(emptyCfg, ['core_workspaces:', '  - id: core1', `    root: ${yamlQuote(emptyRoot)}`, 'workspaces:', '  - id: main', '    core_id: core1', `    root: ${yamlQuote(fx.workRoot)}`, ''].join('\n'), 'utf8')
    const emptySource = createHubMemorySource({ configPath: emptyCfg })
    await assert.rejects(emptySource.collect({ workspaceRoot: fx.workRoot, now: NOW, settings: {} }), (error) => error?.code === 'MEMORY_SOURCE_EMPTY')
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})
