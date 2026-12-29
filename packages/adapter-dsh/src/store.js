// File-backed digest state for the DSH adapter. Data lives outside the repo,
// under $DSH_HOME/memory-summary by default. The core stays pure.

import { mkdirSync, readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  createEmptyDigest,
  normalizeDigestSnapshots,
  normalizeDigestState,
} from '../../core/src/index.js'

export const STORE_SCHEMA = 'memory-summary.store.v1'
export const STATE_FILE = 'state.json'
export const DEFAULT_DAILY_AUTO_LIMIT = 50
export const MAX_DAILY_AUTO_LIMIT = 1000
export const MAX_AUTO_COOLDOWN_MS = 86400000

export function defaultDataDir(env = process.env) {
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
    ? env.DSH_HOME.trim()
    : path.join(homedir(), '.dsh')
  return path.join(home, 'memory-summary')
}

export function createEmptyStore() {
  return {
    schema: STORE_SCHEMA,
    digest: createEmptyDigest(),
    cursors: {},
    snapshots: [],
    auxiliaryModel: null,
    controls: normalizeControls(undefined),
    usage: normalizeUsage(undefined),
  }
}

function normalizeCursors(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const cursors = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof key === 'string' && key.length > 0 && Number.isSafeInteger(raw) && raw >= 0) {
      cursors[key] = raw
    }
  }
  return cursors
}

function normalizeAuxiliaryModel(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (provider.length === 0 || model.length === 0 || provider.length > 200 || model.length > 300) return null
  return { provider, model }
}

export function normalizeControls(value) {
  const raw = typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
  return {
    autoUpdate: typeof raw.autoUpdate === 'boolean' ? raw.autoUpdate : null,
    dailyLimit: Number.isInteger(raw.dailyLimit) && raw.dailyLimit >= 0 && raw.dailyLimit <= MAX_DAILY_AUTO_LIMIT
      ? raw.dailyLimit : DEFAULT_DAILY_AUTO_LIMIT,
    cooldownMs: Number.isInteger(raw.cooldownMs) && raw.cooldownMs >= 0 && raw.cooldownMs <= MAX_AUTO_COOLDOWN_MS
      ? raw.cooldownMs : 0,
  }
}

const USAGE_COUNTERS = [
  'autoCallsToday', 'autoCalls', 'autoUpdates', 'autoNoops', 'autoFailures',
  'autoSkippedLimit', 'autoSkippedCooldown', 'manualSyncCalls', 'manualSyncSuccesses',
  'manualSyncFailures', 'restores',
]
const USAGE_TIMES = ['lastAutoCallAt', 'lastManualSyncAt', 'lastRestoreAt', 'lastErrorAt']

export function normalizeUsage(value) {
  const raw = typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
  const usage = {
    day: typeof raw.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.day) ? raw.day : null,
  }
  for (const key of USAGE_COUNTERS) {
    usage[key] = Number.isSafeInteger(raw[key]) && raw[key] >= 0 ? raw[key] : 0
  }
  for (const key of USAGE_TIMES) {
    usage[key] = typeof raw[key] === 'string' && raw[key].length > 0 && raw[key].length <= 64 ? raw[key] : null
  }
  usage.lastError = typeof raw.lastError === 'string' && raw.lastError.length > 0 ? raw.lastError.slice(0, 300) : null
  return usage
}

export function normalizeStoreState(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return createEmptyStore()
  return {
    schema: STORE_SCHEMA,
    digest: normalizeDigestState(value.digest),
    cursors: normalizeCursors(value.cursors),
    snapshots: normalizeDigestSnapshots(value.snapshots),
    auxiliaryModel: normalizeAuxiliaryModel(value.auxiliaryModel),
    controls: normalizeControls(value.controls),
    usage: normalizeUsage(value.usage),
  }
}

export function createFileStore(dataDir) {
  const dir = path.resolve(dataDir)
  const file = path.join(dir, STATE_FILE)
  return {
    dataDir: dir,
    file,
    loadSync() {
      try {
        return normalizeStoreState(JSON.parse(readFileSync(file, 'utf8')))
      } catch (error) {
        if (error && error.code === 'ENOENT') return createEmptyStore()
        throw error
      }
    },
    async save(store) {
      const normalized = normalizeStoreState(store)
      mkdirSync(dir, { recursive: true })
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, JSON.stringify(normalized, null, 2) + '\n', 'utf8')
      await rename(tmp, file)
    },
  }
}
