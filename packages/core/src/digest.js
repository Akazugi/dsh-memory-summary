// Host-independent digest state, model-output parsing and validation.
// No DSH/OpenCode imports and no I/O in this module.

export const DIGEST_SCHEMA = 'memory-summary.digest.v1'
export const DEFAULT_RECENT_WINDOW_DAYS = 60
export const DEFAULT_SNAPSHOT_LIMIT = 10
export const MAX_SNAPSHOT_LIMIT = 50
export const SNAPSHOT_REASONS = Object.freeze({
  beforeUpdate: 'before-update',
  beforeMemorySync: 'before-memory-sync',
  beforeRestore: 'before-restore',
})

export class DigestValidationError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DigestValidationError'
    this.code = code
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function countCharacters(text) {
  return Array.from(String(text)).length
}

function limitCharacters(text, limit) {
  return Array.from(text).slice(0, limit).join('')
}

const CREDENTIAL_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /AKIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9]{36,}/,
  /sk-[A-Za-z0-9_-]{20,}/,
]

/**
 * Best-effort heuristic, not a DLP guarantee. Refuses obviously credential-like
 * strings from becoming part of the injected digest.
 */
export function looksLikeCredential(text) {
  if (typeof text !== 'string') return false
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))
}

export function createEmptyDigest() {
  return {
    schema: DIGEST_SCHEMA,
    version: 0,
    summary: '',
    updatedAt: null,
    lastChange: null,
    lastSource: null,
    lastSync: null,
  }
}

/**
 * Load a persisted value defensively: fill missing fields, ignore unknown ones.
 */
export function normalizeDigestState(value) {
  if (!isRecord(value)) return createEmptyDigest()
  return {
    schema: DIGEST_SCHEMA,
    version: Number.isSafeInteger(value.version) && value.version >= 0 ? value.version : 0,
    summary: typeof value.summary === 'string' ? value.summary : '',
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
    lastChange: isRecord(value.lastChange)
      ? {
          action: typeof value.lastChange.action === 'string' ? value.lastChange.action : null,
          reason: typeof value.lastChange.reason === 'string' ? value.lastChange.reason : null,
          at: typeof value.lastChange.at === 'string' ? value.lastChange.at : null,
        }
      : null,
    lastSource: isRecord(value.lastSource)
      ? {
          sessionId: typeof value.lastSource.sessionId === 'string' ? value.lastSource.sessionId : null,
          throughSeq: Number.isSafeInteger(value.lastSource.throughSeq) ? value.lastSource.throughSeq : null,
        }
      : null,
    lastSync: isRecord(value.lastSync) && typeof value.lastSync.source === 'string'
      ? {
          source: value.lastSync.source,
          at: typeof value.lastSync.at === 'string' ? value.lastSync.at : null,
          entryCount: Number.isSafeInteger(value.lastSync.entryCount) && value.lastSync.entryCount >= 0
            ? value.lastSync.entryCount
            : null,
        }
      : null,
  }
}

function normalizeSnapshotReason(value) {
  if (typeof value !== 'string') return 'unknown'
  const reason = limitCharacters(value.trim().replace(/\s+/g, ' '), 64)
  return reason.length > 0 ? reason : 'unknown'
}

/**
 * Defensively load persisted pre-change digest snapshots. Only non-empty C0
 * digests are kept; later duplicates of the same version replace earlier ones.
 * Snapshots are stored oldest -> newest so trimming drops the oldest first.
 */
export function normalizeDigestSnapshots(value, { limit = MAX_SNAPSHOT_LIMIT } = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('snapshot limit must be a positive integer')
  if (!Array.isArray(value)) return []
  const byVersion = new Map()
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const digest = normalizeDigestState(raw.digest)
    if (digest.summary.trim().length === 0) continue
    const savedAt = typeof raw.savedAt === 'string' && raw.savedAt.length > 0
      ? raw.savedAt
      : digest.updatedAt
    if (typeof savedAt !== 'string' || savedAt.length === 0) continue
    if (byVersion.has(digest.version)) byVersion.delete(digest.version)
    byVersion.set(digest.version, {
      version: digest.version,
      savedAt,
      reason: normalizeSnapshotReason(raw.reason),
      digest,
    })
  }
  return [...byVersion.values()].slice(-limit)
}

/**
 * Capture the current non-empty digest before a version-increasing change.
 * Pure and non-mutating; callers persist the returned ring with the new state.
 */
export function appendDigestSnapshot(snapshots, digest, {
  now,
  reason = SNAPSHOT_REASONS.beforeUpdate,
  limit = DEFAULT_SNAPSHOT_LIMIT,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('snapshot limit must be a positive integer')
  const existing = normalizeDigestSnapshots(snapshots, { limit: MAX_SNAPSHOT_LIMIT })
  const source = normalizeDigestState(digest)
  if (source.summary.trim().length === 0) return existing.slice(-limit)
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    throw new TypeError('snapshot reason must be a non-empty string')
  }
  const savedAt = toIsoTimestamp(now)
  const snapshot = {
    version: source.version,
    savedAt,
    reason: normalizeSnapshotReason(reason),
    digest: source,
  }
  return [
    ...existing.filter((item) => item.version !== source.version),
    snapshot,
  ].slice(-limit)
}

/**
 * Restore the summary from an earlier snapshot as a NEW version (history
 * stays monotonic). Capture the current digest separately before calling this
 * when a restore is configurable; identical restored content is a no-op.
 */
export function applyDigestRestore(state, snapshot, { now } = {}) {
  if (!isRecord(state)) throw new TypeError('state must be an object')
  if (!isRecord(snapshot) || !isRecord(snapshot.digest)) throw new TypeError('snapshot with digest is required')
  const current = normalizeDigestState(state)
  const restored = normalizeDigestState(snapshot.digest)
  if (restored.summary.trim().length === 0) {
    throw new DigestValidationError('EMPTY_SNAPSHOT', 'cannot restore an empty summary snapshot')
  }
  if (current.summary.trim() === restored.summary.trim()) {
    return { state, changed: false }
  }
  const at = toIsoTimestamp(now)
  const next = {
    schema: DIGEST_SCHEMA,
    version: current.version + 1,
    summary: restored.summary.trim(),
    updatedAt: at,
    lastChange: {
      action: 'restore',
      reason: '恢复自历史摘要',
      at,
    },
    lastSource: restored.lastSource ? { ...restored.lastSource } : null,
    lastSync: restored.lastSync ? { ...restored.lastSync } : null,
  }
  return { state: next, changed: true }
}

function cleanReason(value) {
  if (typeof value !== 'string') return null
  const reason = limitCharacters(value.trim().replace(/\s+/g, ' '), 200)
  return reason.length > 0 ? reason : null
}

/**
 * Parse the model's JSON reply.
 * Accepted: {"action":"update",...}, {"action":"noop"}, or plain NO_CHANGE.
 * A summary has no character cap; only empty, credential-like or malformed
 * output is rejected. Length is an editorial concern, not a parse failure.
 * Returns {kind:'update', summary, reason} or {kind:'noop'}. Legacy keyword
 * fields in old model replies are ignored.
 */
export function parseModelDecision(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new DigestValidationError('EMPTY_RESPONSE', 'the model returned an empty response')
  }
  let text = raw.trim()
  if (/^NO(?:_|-| )?CHANGE[.!。]?$/i.test(text)) return { kind: 'noop' }

  // Tolerate one surrounding Markdown code fence, but never accept arbitrary prose.
  text = text.replace(/^```[a-z0-9_-]*\s*\r?\n?/i, '').replace(/\s*```$/, '').trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) {
    throw new DigestValidationError('NOT_JSON', 'the model reply did not contain a JSON object')
  }
  let payload
  try {
    payload = JSON.parse(text.slice(start, end + 1))
  } catch {
    throw new DigestValidationError('NOT_JSON', 'the model reply was not valid JSON')
  }
  if (!isRecord(payload)) {
    throw new DigestValidationError('NOT_JSON', 'the model reply must be a JSON object')
  }

  const action = typeof payload.action === 'string'
    ? payload.action.trim().toLowerCase().replace(/[\s-]+/g, '_')
    : ''
  if (action === 'noop' || action === 'no_op' || action === 'no_change') {
    return { kind: 'noop' }
  }
  if (action !== 'update') {
    throw new DigestValidationError('INVALID_ACTION', 'action must be "update" or "noop"')
  }
  if (typeof payload.summary !== 'string' || payload.summary.trim().length === 0) {
    throw new DigestValidationError('EMPTY_SUMMARY', 'an update needs a non-empty summary')
  }

  const summary = payload.summary.trim()
  if (looksLikeCredential(summary)) {
    throw new DigestValidationError('UNSAFE_CREDENTIAL', 'the summary looks like it contains a credential')
  }

  return { kind: 'update', summary, reason: cleanReason(payload.reason) }
}

function toIsoTimestamp(value) {
  if (value === undefined || value === null) {
    throw new TypeError('meta.now is required')
  }
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) throw new RangeError('meta.now must be a valid date')
  return date.toISOString()
}

/**
 * Apply an already-validated decision. Never mutates the input state.
 * A noop returns the original state object and changed=false.
 */
export function applyModelDecision(state, decision, meta = {}) {
  if (!isRecord(state)) throw new TypeError('state must be an object')
  if (!isRecord(decision)) throw new TypeError('decision must be an object')
  if (decision.kind === 'noop') return { state, changed: false }
  if (decision.kind !== 'update') throw new TypeError('decision.kind must be "update" or "noop"')
  if (typeof decision.summary !== 'string' || decision.summary.trim().length === 0) {
    throw new DigestValidationError('EMPTY_SUMMARY', 'an update needs a non-empty summary')
  }

  const at = toIsoTimestamp(meta.now)
  const version = Number.isSafeInteger(state.version) && state.version >= 0 ? state.version : 0
  const { keywords: _legacyKeywords, ...stateWithoutKeywords } = state
  const next = {
    ...stateWithoutKeywords,
    schema: DIGEST_SCHEMA,
    version: version + 1,
    summary: decision.summary.trim(),
    updatedAt: at,
    lastChange: {
      action: 'update',
      reason: typeof decision.reason === 'string' && decision.reason.trim().length > 0
        ? decision.reason.trim()
        : null,
      at,
    },
    lastSync: state.lastSync ?? null,
  }
  if (typeof meta.sessionId === 'string' || Number.isSafeInteger(meta.throughSeq)) {
    next.lastSource = {
      sessionId: typeof meta.sessionId === 'string' ? meta.sessionId : null,
      throughSeq: Number.isSafeInteger(meta.throughSeq) ? meta.throughSeq : null,
    }
  }
  if (isRecord(meta.memorySync) && typeof meta.memorySync.source === 'string' && meta.memorySync.source.trim().length > 0) {
    next.lastSync = {
      source: meta.memorySync.source.trim(),
      at,
      entryCount: Number.isSafeInteger(meta.memorySync.entryCount) && meta.memorySync.entryCount >= 0
        ? meta.memorySync.entryCount
        : null,
    }
    next.lastChange = { ...next.lastChange, action: 'memory-sync' }
  }
  return { state: next, changed: true }
}

const ACK_ONLY = /^(?:你好|您好|嗨|哈喽|早上好|早安|午安|晚安|谢谢|谢谢你|多谢|感谢|好的|好|好嘞|行|可以|嗯|嗯嗯|哦|哦哦|收到|明白|了解|知道了|ok|okay|hi|hello|hey|thanks|thankyou|bye|拜拜|再见|辛苦了?)+$/iu

/**
 * Conservative pre-filter for obvious one-line acknowledgements, pure emoji,
 * and slash commands. It is only a cheap skip; the auxiliary model remains
 * the authority on whether to write an update (NO_CHANGE).
 */
export function isTrivialUserMessage(text) {
  if (typeof text !== 'string') return false
  const compact = text.replace(/\s+/g, '').replace(/[.,!?;:~，。！？；：、～…—\-]/g, '')
  if (compact.length === 0) return true
  if (/^[\p{Extended_Pictographic}\u200d\uFE0F]+$/u.test(compact)) return true
  if (compact.startsWith('/')) return true
  return ACK_ONLY.test(compact)
}
