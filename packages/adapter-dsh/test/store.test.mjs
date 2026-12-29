import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  STATE_FILE,
  createEmptyStore,
  createFileStore,
  defaultDataDir,
  normalizeStoreState,
} from '../src/store.js'
import { createEmptyDigest } from '../../core/src/index.js'

const NOW = '2026-12-26T12:00:00.000Z'

test('defaultDataDir follows DSH_HOME and falls back to ~/.dsh', () => {
  assert.equal(defaultDataDir({ DSH_HOME: 'C:/synthetic/home' }), path.join('C:/synthetic/home', 'memory-summary'))
  assert.match(defaultDataDir({}), /\.dsh[\\/]memory-summary$/)
})

test('normalizeStoreState fills defaults and drops invalid cursors', () => {
  assert.deepEqual(normalizeStoreState(null), createEmptyStore())
  const state = normalizeStoreState({
    digest: { summary: 123, keywords: 'oops', version: -4 },
    cursors: { ok: 22, negative: -1, text: 'x' },
    extra: true,
  })
  assert.deepEqual(state.digest, createEmptyDigest())
  assert.deepEqual(state.cursors, { ok: 22 })
  assert.equal(state.extra, undefined)
  assert.equal(state.auxiliaryModel, null)
})

test('normalizeStoreState keeps one valid auxiliary-model preference and rejects malformed values', () => {
  assert.deepEqual(
    normalizeStoreState({ auxiliaryModel: { provider: ' opencode-go ', model: ' model-a ', extra: 'ignored' } }).auxiliaryModel,
    { provider: 'opencode-go', model: 'model-a' },
  )
  for (const bad of [undefined, null, 'opencode-go/model-a', [], {}, { provider: '', model: 'm' }, { provider: 'p', model: ' ' }, { provider: 1, model: 'm' }, { provider: 'p', model: 'm'.repeat(301) }]) {
    assert.equal(normalizeStoreState({ auxiliaryModel: bad }).auxiliaryModel, null)
  }
})

test('normalizeStoreState supplies automation controls/usage defaults and rejects malformed counters', () => {
  const empty = normalizeStoreState({})
  assert.deepEqual(empty.controls, { autoUpdate: null, dailyLimit: 50, cooldownMs: 0 })
  assert.equal(empty.usage.day, null)
  assert.equal(empty.usage.autoCallsToday, 0)
  assert.equal(empty.usage.lastError, null)
  const valid = normalizeStoreState({
    controls: { autoUpdate: false, dailyLimit: 0, cooldownMs: 300000, extra: 'ignored' },
    usage: {
      day: '2026-12-29', autoCallsToday: 4, autoCalls: 9, autoUpdates: 3, autoNoops: 2, autoFailures: 1,
      autoSkippedLimit: 2, autoSkippedCooldown: 1, manualSyncCalls: 5, manualSyncSuccesses: 4,
      manualSyncFailures: 1, restores: 2, lastAutoCallAt: NOW, lastManualSyncAt: null,
      lastRestoreAt: NOW, lastErrorAt: NOW, lastError: 'provider failed', extra: 'ignored',
    },
  })
  assert.deepEqual(valid.controls, { autoUpdate: false, dailyLimit: 0, cooldownMs: 300000 })
  assert.equal(valid.usage.day, '2026-12-29')
  assert.equal(valid.usage.autoCalls, 9)
  assert.equal(valid.usage.manualSyncFailures, 1)
  assert.equal(valid.usage.lastError, 'provider failed')
  assert.equal(valid.usage.extra, undefined)
  const bad = normalizeStoreState({
    controls: { autoUpdate: 'yes', dailyLimit: -1, cooldownMs: 86400001 },
    usage: {
      day: 'not-a-day', autoCallsToday: -3, autoCalls: 1.5, autoUpdates: 'x', autoNoops: null,
      lastAutoCallAt: 42, lastError: 'x'.repeat(500),
    },
  })
  assert.deepEqual(bad.controls, { autoUpdate: null, dailyLimit: 50, cooldownMs: 0 })
  assert.equal(bad.usage.day, null)
  assert.equal(bad.usage.autoCallsToday, 0)
  assert.equal(bad.usage.autoCalls, 0)
  assert.equal(bad.usage.lastAutoCallAt, null)
  assert.equal(bad.usage.lastError.length, 300)
})

test('normalizeStoreState accepts legacy files without snapshots and keeps valid stored snapshots', () => {
  const legacy = normalizeStoreState({ digest: { version: 2, summary: '旧版摘要' }, cursors: { s: 3 } })
  assert.deepEqual(legacy.snapshots, [])
  const snapshotDigest = { ...createEmptyDigest(), version: 1, summary: '上一版摘要', keywords: ['旧'] }
  const state = normalizeStoreState({
    digest: { ...createEmptyDigest(), version: 2, summary: '当前摘要' },
    snapshots: [
      null,
      { version: 9, savedAt: NOW, reason: 'x', digest: createEmptyDigest() },
      { version: 1, savedAt: NOW, reason: ' before-memory-sync ', digest: snapshotDigest },
    ],
    cursors: {},
  })
  assert.equal(state.snapshots.length, 1)
  assert.equal(state.snapshots[0].version, 1)
  assert.equal(state.snapshots[0].reason, 'before-memory-sync')
  assert.equal(state.snapshots[0].digest.summary, '上一版摘要')
  assert.equal('keywords' in state.snapshots[0].digest, false, 'legacy keyword fields are dropped on normalize')
})

test('file store round-trips the digest and overwrites atomically inside its directory', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'memory-summary-store-'))
  try {
    const fileStore = createFileStore(dir)
    assert.deepEqual(fileStore.loadSync(), createEmptyStore())
    const data = createEmptyStore()
    data.digest.summary = '## 关于用户\n喜欢清咖啡。'
    data.digest.version = 2
    data.cursors['session-a'] = 10
    data.auxiliaryModel = { provider: 'chosen-provider', model: 'chosen-model' }
    data.controls = { autoUpdate: false, dailyLimit: 20, cooldownMs: 60000 }
    data.usage = { ...createEmptyStore().usage, day: '2026-12-29', autoCallsToday: 2, autoCalls: 3, autoUpdates: 1 }
    data.snapshots = [{
      version: 1,
      savedAt: NOW,
      reason: 'before-update',
      digest: { ...createEmptyDigest(), version: 1, summary: '更早的摘要' },
    }]
    await fileStore.save(data)
    assert.deepEqual(fileStore.loadSync(), data)

    data.digest.summary = '新的摘要'
    data.cursors['session-a'] = 12
    await fileStore.save(data)
    assert.deepEqual(fileStore.loadSync().digest.summary, '新的摘要')
    assert.deepEqual(fileStore.loadSync().cursors['session-a'], 12)
    assert.deepEqual(await readdir(dir), [STATE_FILE])
    const onDisk = JSON.parse(readFileSync(path.join(dir, STATE_FILE), 'utf8'))
    assert.equal(onDisk.schema, 'memory-summary.store.v1')
    assert.equal(onDisk.snapshots[0].digest.summary, '更早的摘要')
    assert.deepEqual(onDisk.auxiliaryModel, { provider: 'chosen-provider', model: 'chosen-model' })
    assert.deepEqual(onDisk.controls, { autoUpdate: false, dailyLimit: 20, cooldownMs: 60000 })
    assert.equal(onDisk.usage.autoCallsToday, 2)
    assert.equal(onDisk.usage.autoCalls, 3)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('file store does not silently replace a corrupt state file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'memory-summary-store-'))
  try {
    await writeFile(path.join(dir, STATE_FILE), '{not json', 'utf8')
    assert.throws(() => createFileStore(dir).loadSync())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
