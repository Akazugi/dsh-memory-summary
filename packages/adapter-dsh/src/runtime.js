// DSH adapter orchestration: event -> transcript delta -> auxiliary model ->
// core parse/apply -> atomic store -> injection text. The pure rules live in
// packages/core; this file only connects them to DSH services.

import {
  DEFAULT_RECENT_WINDOW_DAYS,
  DEFAULT_SNAPSHOT_LIMIT,
  MAX_SNAPSHOT_LIMIT,
  SNAPSHOT_REASONS,
  appendDigestSnapshot,
  applyDigestRestore,
  applyModelDecision,
  buildMemorySyncPrompt,
  buildUpdatePrompt,
  isTrivialUserMessage,
  parseModelDecision,
} from '../../core/src/index.js'
import { extractTranscriptDelta, DEFAULT_MAX_TRANSCRIPT_CHARS } from './transcript.js'
import {
  MAX_AUTO_COOLDOWN_MS,
  MAX_DAILY_AUTO_LIMIT,
  createFileStore,
  defaultDataDir,
  normalizeControls,
  normalizeUsage,
  normalizeStoreState,
} from './store.js'
import {
  DEFAULT_MEMORY_SYNC_MAX_CHARS,
  MAX_MEMORY_SYNC_MAX_CHARS,
  MIN_MEMORY_SYNC_MAX_CHARS,
  createHubMemorySource,
} from './hub-source.js'
import {
  EXPECTED_MEMORY_SOURCE_ERROR_CODES,
  MemorySourceError,
} from './memory-source.js'

export const DEFAULT_SUMMARY_MAX_TOKENS = 4096
export const DEFAULT_DEBOUNCE_MS = 2000
export const DEFAULT_MAX_DEBOUNCE_WAIT_MS = 30000
export const DIGEST_TASK_ID = 'memory-summary-digest'

function positiveInt(value, fallback, min) {
  return Number.isInteger(value) && value >= min ? value : fallback
}

function boundedInt(value, fallback, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback
}

export function normalizeAdapterConfig(config = {}) {
  const dataDir = typeof config.dataDir === 'string' && config.dataDir.trim().length > 0
    ? config.dataDir.trim()
    : defaultDataDir()
  const debounceMs = boundedInt(config.debounceMs, DEFAULT_DEBOUNCE_MS, 0, 600000)
  const maxDebounceWaitMs = Math.max(
    debounceMs,
    boundedInt(config.maxDebounceWaitMs, DEFAULT_MAX_DEBOUNCE_WAIT_MS, 0, 600000),
  )
  return {
    dataDir,
    recentWindowDays: positiveInt(config.recentWindowDays, DEFAULT_RECENT_WINDOW_DAYS, 1),
    summaryMaxTokens: positiveInt(config.summaryMaxTokens, DEFAULT_SUMMARY_MAX_TOKENS, 64),
    maxTranscriptChars: positiveInt(config.maxTranscriptChars, DEFAULT_MAX_TRANSCRIPT_CHARS, 500),
    snapshotLimit: boundedInt(
      config.snapshotLimit,
      DEFAULT_SNAPSHOT_LIMIT,
      1,
      MAX_SNAPSHOT_LIMIT,
    ),
    memorySyncMaxChars: boundedInt(
      config.memorySyncMaxChars,
      DEFAULT_MEMORY_SYNC_MAX_CHARS,
      MIN_MEMORY_SYNC_MAX_CHARS,
      MAX_MEMORY_SYNC_MAX_CHARS,
    ),
    debounceMs,
    maxDebounceWaitMs,
    workspaceRoot: typeof config.workspaceRoot === 'string' && config.workspaceRoot.trim().length > 0
      ? config.workspaceRoot.trim()
      : undefined,
    autoUpdate: config.autoUpdate !== false,
  }
}

function advanceCursor(data, sessionId, seq) {
  return { ...data, cursors: { ...data.cursors, [sessionId]: seq } }
}

/**
 * Pure orchestration for one already-fetched event slice. Never touches fs or
 * network; callModel is the only async dependency.
 * @returns {{data: object, outcome: {kind: string, reason?: string, changed?: boolean}}}
 */
export async function summarizeTurn({
  data,
  sessionId,
  events,
  callModel,
  settings,
  now = new Date(),
  cursor: cursorOverride,
  checkBudget,
}) {
  if (typeof callModel !== 'function') throw new TypeError('callModel is required')
  const storedCursor = Number.isSafeInteger(data.cursors?.[sessionId]) ? data.cursors[sessionId] : -1
  const cursor = Number.isSafeInteger(cursorOverride) && cursorOverride >= -1 ? cursorOverride : storedCursor
  const delta = extractTranscriptDelta(events, {
    afterSeq: cursor,
    maxChars: settings.maxTranscriptChars,
  })
  if (delta.lastSeq <= cursor) {
    return { data, outcome: { kind: 'unchanged' } }
  }

  const withCursor = advanceCursor(data, sessionId, delta.lastSeq)
  if (delta.text.length === 0) {
    return { data: withCursor, outcome: { kind: 'skip', reason: 'no-text' } }
  }
  if (delta.userTexts.length === 0) {
    return { data: withCursor, outcome: { kind: 'skip', reason: 'no-user-message' } }
  }
  if (delta.userTexts.every((text) => isTrivialUserMessage(text))) {
    return { data: withCursor, outcome: { kind: 'skip', reason: 'trivial' } }
  }
  if (typeof checkBudget === 'function') {
    const permit = await checkBudget({ now, data, sessionId, lastSeq: delta.lastSeq })
    if (permit && permit.allowed === false) {
      return {
        data,
        outcome: {
          kind: 'limited',
          code: typeof permit.code === 'string' ? permit.code : 'LIMITED',
          reason: typeof permit.reason === 'string' ? permit.reason : 'limited',
        },
      }
    }
  }

  const prompt = buildUpdatePrompt({
    state: data.digest,
    transcriptDelta: delta.text,
    now,
    recentWindowDays: settings.recentWindowDays,
  })
  const raw = await callModel({
    ...prompt,
    maxTokens: settings.summaryMaxTokens,
    sessionId,
  })
  const decision = parseModelDecision(raw)
  const applied = applyModelDecision(data.digest, decision, {
    now,
    sessionId,
    throughSeq: delta.lastSeq,
  })
  return {
    data: { ...withCursor, digest: applied.state },
    outcome: {
      kind: decision.kind === 'noop' ? 'noop' : 'update',
      changed: applied.changed,
    },
  }
}

function defaultPrimaryRoute(ctx) {
  try {
    const selection = (ctx.get?.('agentDefaultModel') ?? ctx.agentDefaultModel)?.currentSelection?.()
    if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return { provider: selection.provider, model: selection.model }
    }
  } catch {
    // fall through to no primary; the auxiliary candidates may still resolve
  }
  return undefined
}

function normalizeModelSelection(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (provider.length === 0 || model.length === 0 || provider.length > 200 || model.length > 300) return undefined
  return { provider, model }
}

// The official auxiliary task picks the lowest supported effort for a route.
// Mirror that policy when the user explicitly selects a model in our page.
function lowestEffortConfigure(controls, info) {
  const lowest = info?.reasoning?.efforts?.[0]
  return lowest ? { ...controls, reasoningEffort: lowest.id } : controls
}

function strictControls(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  if (!(value.autoUpdate === null || typeof value.autoUpdate === 'boolean')) return undefined
  if (!Number.isInteger(value.dailyLimit) || value.dailyLimit < 0 || value.dailyLimit > MAX_DAILY_AUTO_LIMIT) return undefined
  if (!Number.isInteger(value.cooldownMs) || value.cooldownMs < 0 || value.cooldownMs > MAX_AUTO_COOLDOWN_MS) return undefined
  return { autoUpdate: value.autoUpdate, dailyLimit: value.dailyLimit, cooldownMs: value.cooldownMs }
}

function localDayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function errorSummary(error) {
  let text = typeof error === 'string' ? error : (error?.message ?? String(error))
  text = String(text)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '<redacted>')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  return Array.from(text).slice(0, 240).join('')
}

/**
 * Make the host's auxiliary-model task slot and return a function that calls
 * the selected route via the host LLM service. Uses the service instance's
 * class (AuxiliaryModel.bindSlot) without bundling a DSH package import.
 */
export function createAuxiliaryCaller(ctx, settings, logger, getAuxiliaryModel) {
  const warn = (...args) => {
    try {
      logger?.warn?.(...args)
    } catch {
      // logging must never break a background job
    }
  }
  let slot
  try {
    const service = ctx.get?.('auxiliaryModel') ?? ctx.auxiliaryModel
    const Model = service && service.constructor
    if (Model && typeof Model.bindSlot === 'function') {
      slot = Model.bindSlot(ctx, {
        id: DIGEST_TASK_ID,
        label: { en: 'Memory digest', zh: '记忆摘要' },
        defaultModel: 'auxiliary',
        defaultEffort: 'lowest',
      }, 'builtin')
    }
  } catch (error) {
    warn('memory-summary: could not bind auxiliary task: %s', error?.message ?? error)
  }

  return async function callModel({ system, user, maxTokens, sessionId, signal }) {
    const llm = ctx.get?.('llm') ?? ctx.llm
    if (!llm || typeof llm.prepareCall !== 'function') {
      throw new Error('memory-summary: the host llm service is unavailable')
    }

    const chosen = typeof getAuxiliaryModel === 'function' ? normalizeModelSelection(getAuxiliaryModel()) : undefined
    let selection
    let routeError
    if (chosen) {
      // An explicit choice in the memory-summary page overrides the shared
      // auxiliary route and any global per-task preference. It never falls
      // back silently to another provider when the chosen route is unusable.
      selection = {
        route: { provider: chosen.provider, model: chosen.model },
        configure: lowestEffortConfigure,
      }
    } else if (slot) {
      try {
        selection = await slot.resolve(() => defaultPrimaryRoute(ctx), signal)
      } catch (error) {
        routeError = error
        warn('memory-summary: auxiliary route resolution failed: %s', error?.message ?? error)
      }
    }
    if (!selection) {
      const route = defaultPrimaryRoute(ctx)
      if (!route) {
        throw routeError ?? new Error('memory-summary: no model route for digest summarization')
      }
      selection = { route, configure: undefined }
    }
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('memory-summary: aborted')
    }

    const prepared = await llm.prepareCall(
      { ...selection.route, maxTokens },
      signal,
      selection.configure,
    )
    const messages = [{ role: 'user', content: [{ type: 'text', text: user }] }]
    const stream = prepared.stream({
      ...prepared.config,
      system,
      messages,
      ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
      ...(signal === undefined ? {} : { signal }),
    })

    let text = ''
    let finishKind
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') finishKind = chunk.reason?.kind
    }
    if (finishKind !== 'stop') {
      throw new Error(`memory-summary: model did not finish cleanly (${finishKind ?? 'no finish'})`)
    }
    if (text.trim().length === 0) {
      throw new Error('memory-summary: the model returned an empty response')
    }
    return text
  }
}

function inheritedBaseCursor(inheritedEventCount) {
  return Number.isSafeInteger(inheritedEventCount) && inheritedEventCount > 0
    ? inheritedEventCount - 1
    : -1
}

function effectiveCursor(storedCursor, inheritedEventCount) {
  const base = inheritedBaseCursor(inheritedEventCount)
  return Number.isSafeInteger(storedCursor) ? Math.max(storedCursor, base) : base
}

/**
 * Read the events newer than the session's effective cursor. Inherited/forked
 * prefixes (side / rewind / fork children) are skipped by deriving the initial
 * cursor from ReadonlySessionData.inheritedEventCount. Falls back to a stored
 * sessionQuery observation (also used for archive flushes without a live session).
 * @returns {Promise<{events: readonly object[], cursor: number}>}
 */
async function readSessionDelta(ctx, session, sessionId, storedCursor) {
  let firstError
  const view = typeof session?.readonlyView === 'function' ? session.readonlyView() : undefined
  if (view && typeof view.readEvents === 'function') {
    try {
      const cursor = effectiveCursor(storedCursor, view.inheritedEventCount)
      const fromSeq = cursor + 1
      if (typeof view.seq === 'number' && view.seq <= fromSeq) return { events: [], cursor }
      const events = typeof view.seq === 'number'
        ? await view.readEvents(fromSeq, view.seq)
        : await view.readEvents(fromSeq)
      return { events: Array.isArray(events) ? events : [], cursor }
    } catch (error) {
      firstError = error
    }
  }
  const query = ctx.get?.('sessionQuery') ?? ctx.sessionQuery
  if (query && typeof query.observeSession === 'function') {
    let observation
    try {
      observation = await query.observeSession(sessionId, { projectionMode: 'none' })
      const data = observation?.data
      if (data && typeof data.readEvents === 'function') {
        const cursor = effectiveCursor(storedCursor, data.inheritedEventCount)
        const fromSeq = cursor + 1
        if (typeof data.seq === 'number' && data.seq <= fromSeq) return { events: [], cursor }
        const events = typeof data.seq === 'number'
          ? await data.readEvents(fromSeq, data.seq)
          : await data.readEvents(fromSeq)
        return { events: Array.isArray(events) ? events : [], cursor }
      }
      firstError = firstError ?? new Error('memory-summary: session observation has no event reader')
    } catch (error) {
      firstError = firstError ?? error
    } finally {
      try {
        observation?.[Symbol.dispose]?.()
      } catch {
        // disposal is best effort
      }
    }
  }
  throw firstError ?? new Error('memory-summary: no session event reader available')
}

/**
 * Create the event-driven runtime used by the Cordis plugin (and by tests).
 * Jobs are serialized so the single digest never has two writers.
 */
export function createDigestRuntime(ctx, config = {}, overrides = {}) {
  const settings = overrides.settings ?? normalizeAdapterConfig(config)
  const logger = overrides.logger ?? ctx.logger ?? console
  const store = overrides.store ?? createFileStore(settings.dataDir)
  let currentData = overrides.initialData === undefined
    ? store.loadSync()
    : normalizeStoreState(overrides.initialData)
  const callModel = overrides.callModel ?? createAuxiliaryCaller(ctx, settings, logger, () => currentData.auxiliaryModel ?? null)
  const now = overrides.now ?? (() => new Date())
  const abortController = new AbortController()
  const debounceWaitMs = Math.max(settings.debounceMs, settings.maxDebounceWaitMs)
  const memorySources = overrides.memorySources ?? [createHubMemorySource()]
  const snapshotLimit = Number.isInteger(settings.snapshotLimit) && settings.snapshotLimit >= 1
    ? Math.min(settings.snapshotLimit, MAX_SNAPSHOT_LIMIT)
    : DEFAULT_SNAPSHOT_LIMIT
  if (currentData.snapshots.length > snapshotLimit) {
    currentData = { ...currentData, snapshots: currentData.snapshots.slice(-snapshotLimit) }
  }
  let tail = Promise.resolve()
  let disposed = false
  let lastError = null
  let lastSessionCwd = typeof overrides.workspaceRoot === 'string' && overrides.workspaceRoot.length > 0
    ? overrides.workspaceRoot
    : settings.workspaceRoot
  const pending = new Map()
  const idleWaiters = new Set()
  const stats = { updates: 0, noops: 0, skips: 0, unchanged: 0, failures: 0, syncs: 0, restores: 0 }

  function effectiveAutoUpdate() {
    const pref = currentData.controls?.autoUpdate
    return pref === null || pref === undefined ? settings.autoUpdate : pref
  }

  function usageForDay(base, date) {
    const usage = { ...base }
    const day = localDayKey(date)
    if (usage.day !== day) {
      usage.day = day
      usage.autoCallsToday = 0
    }
    return usage
  }

  function recordAutoAttempt(base, date, kind, error) {
    const usage = usageForDay(base, date)
    usage.autoCallsToday += 1
    usage.autoCalls += 1
    usage.lastAutoCallAt = date.toISOString()
    if (error !== undefined) {
      usage.autoFailures += 1
      usage.lastError = errorSummary(error)
      usage.lastErrorAt = date.toISOString()
    } else {
      usage.lastError = null
      usage.lastErrorAt = null
      if (kind === 'update') usage.autoUpdates += 1
      else if (kind === 'noop') usage.autoNoops += 1
    }
    return normalizeUsage(usage)
  }

  function recordAutoSkip(base, date, code) {
    const usage = usageForDay(base, date)
    if (code === 'DAILY_LIMIT') usage.autoSkippedLimit += 1
    else if (code === 'COOLDOWN') usage.autoSkippedCooldown += 1
    return normalizeUsage(usage)
  }

  function recordManualSync(base, date, { succeeded, error } = {}) {
    const usage = usageForDay(base, date)
    usage.manualSyncCalls += 1
    usage.lastManualSyncAt = date.toISOString()
    if (succeeded) {
      usage.manualSyncSuccesses += 1
      usage.lastError = null
      usage.lastErrorAt = null
    } else {
      usage.manualSyncFailures += 1
      usage.lastError = errorSummary(error ?? 'manual sync failed')
      usage.lastErrorAt = date.toISOString()
    }
    return normalizeUsage(usage)
  }

  function recordRestoreUsage(base, date) {
    const usage = usageForDay(base, date)
    usage.restores += 1
    usage.lastRestoreAt = date.toISOString()
    return normalizeUsage(usage)
  }

  async function persistUsageOnly(nextUsage) {
    const nextData = { ...currentData, usage: normalizeUsage(nextUsage) }
    await store.save(nextData)
    if (!disposed) currentData = nextData
  }

  function checkAutoBudget(nowDate) {
    const usage = currentData.usage
    const today = usage.day === localDayKey(nowDate) ? usage.autoCallsToday : 0
    const controls = currentData.controls
    if (controls.dailyLimit > 0 && today >= controls.dailyLimit) {
      return { allowed: false, code: 'DAILY_LIMIT', reason: 'daily-limit' }
    }
    if (controls.cooldownMs > 0 && usage.lastAutoCallAt !== null) {
      const last = Date.parse(usage.lastAutoCallAt)
      if (Number.isFinite(last) && nowDate.getTime() - last < controls.cooldownMs) {
        return { allowed: false, code: 'COOLDOWN', reason: 'cooldown' }
      }
    }
    return { allowed: true }
  }

  function wakeIdle() {
    if (idleWaiters.size === 0) return
    const waiters = [...idleWaiters]
    idleWaiters.clear()
    for (const resolve of waiters) resolve()
  }

  /**
   * Resolve when there are no pending debounce timers and the serialized job
   * queue has settled. Used by tests, archive callers and explicit shutdown.
   */
  async function idle() {
    for (;;) {
      const observedTail = tail
      if (pending.size > 0) {
        await new Promise((resolve) => idleWaiters.add(resolve))
        continue
      }
      await observedTail
      if (pending.size === 0 && tail === observedTail) return
    }
  }

  function recordOutcome(outcome) {
    if (outcome.kind === 'update') stats.updates += 1
    else if (outcome.kind === 'noop') stats.noops += 1
    else if (outcome.kind === 'skip' || outcome.kind === 'limited') stats.skips += 1
    else stats.unchanged += 1
  }

  async function processSession(session, sessionId) {
    if (disposed || !effectiveAutoUpdate()) return
    const turnNow = now()
    let autoAllowed = false
    try {
      const storedCursor = Number.isSafeInteger(currentData.cursors?.[sessionId])
        ? currentData.cursors[sessionId]
        : undefined
      const { events, cursor } = await readSessionDelta(ctx, session, sessionId, storedCursor)
      if (disposed) return
      const result = await summarizeTurn({
        data: currentData,
        sessionId,
        events,
        cursor,
        callModel: (prompt) => callModel({ ...prompt, signal: abortController.signal }),
        settings,
        now: turnNow,
        checkBudget: async () => {
          const permit = checkAutoBudget(turnNow)
          if (permit.allowed) autoAllowed = true
          return permit
        },
      })
      if (disposed) return
      if (result.outcome.kind === 'limited') {
        await persistUsageOnly(recordAutoSkip(currentData.usage, turnNow, result.outcome.code))
        if (disposed) return
        recordOutcome(result.outcome)
        return
      }
      if (autoAllowed) {
        const usage = recordAutoAttempt(currentData.usage, turnNow, result.outcome.kind)
        const withUsage = { ...result.data, usage }
        const snapshots = result.data.digest !== currentData.digest
          ? appendDigestSnapshot(currentData.snapshots, currentData.digest, {
              now: turnNow,
              reason: SNAPSHOT_REASONS.beforeUpdate,
              limit: snapshotLimit,
            })
          : currentData.snapshots
        const nextData = snapshots === currentData.snapshots
          ? withUsage
          : { ...withUsage, snapshots }
        await store.save(nextData)
        if (disposed) return
        currentData = nextData
        lastError = null
        recordOutcome(result.outcome)
        return
      }
      if (result.data !== currentData) {
        const nextData = result.data
        await store.save(nextData)
        if (disposed) return
        currentData = nextData
      }
      recordOutcome(result.outcome)
    } catch (error) {
      if (!disposed && autoAllowed) {
        const usage = recordAutoAttempt(currentData.usage, turnNow, undefined, error)
        try {
          await persistUsageOnly(usage)
        } catch {
          // best effort: the original failure is still surfaced below
        }
      }
      throw error
    }
  }

  function enqueueSession(sessionId, session) {
    if (disposed) return
    const job = tail.then(async () => {
      if (disposed) return
      await processSession(session, sessionId)
    })
    tail = job.catch((error) => {
      if (disposed) return
      stats.failures += 1
      lastError = error
      try {
        logger?.warn?.('memory-summary: digest update failed: %s', error?.message ?? error)
      } catch {
        // ignore logging failures
      }
    })
  }

  function firePending(sessionId) {
    const entry = pending.get(sessionId)
    if (!entry) return
    pending.delete(sessionId)
    wakeIdle()
    if (disposed) return
    enqueueSession(sessionId, entry.session)
  }

  function scheduleSession(sessionId, session) {
    if (disposed) return
    const nowMs = Date.now()
    let entry = pending.get(sessionId)
    if (!entry) {
      entry = {
        session,
        firstAt: nowMs,
        dueAt: nowMs + settings.debounceMs,
        timer: undefined,
      }
      pending.set(sessionId, entry)
    } else {
      entry.session = session ?? entry.session
      entry.dueAt = Math.min(nowMs + settings.debounceMs, entry.firstAt + debounceWaitMs)
      clearTimeout(entry.timer)
    }
    const delay = Math.max(0, entry.dueAt - nowMs)
    entry.timer = setTimeout(() => firePending(sessionId), delay)
  }

  function combinedSignal(external) {
    if (!external) return abortController.signal
    if (typeof AbortSignal.any === 'function') return AbortSignal.any([abortController.signal, external])
    return abortController.signal
  }

  function sourceSummary(source) {
    return {
      id: source.id,
      name: source.name ?? source.id,
      reviewed: source.reviewed !== false,
      description: source.description ?? '',
    }
  }

  function listMemorySources() {
    return memorySources.map(sourceSummary)
  }
  /**
   * Fresh Web hosts may be opened before any session/event reached this
   * plugin. Resolve a workspace root from recent session metadata only as a
   * read-only fallback; no message content is read or returned here.
   */
  async function resolveWorkspaceFallback(signal) {
    try {
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
      if (!controller || typeof controller.list !== 'function') return undefined
      const timeout = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(4000) : undefined
      const listSignal = signal && timeout && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, timeout])
        : (signal ?? timeout)
      const listed = await controller.list({}, listSignal)
      const items = Array.isArray(listed?.items) ? listed.items : []
      const candidates = items
        .filter((item) => item && typeof item.cwd === 'string' && item.cwd.trim().length > 0)
        .sort((left, right) => (Number.isFinite(right.updatedAt) ? right.updatedAt : 0)
          - (Number.isFinite(left.updatedAt) ? left.updatedAt : 0))
      return candidates.length > 0 ? candidates[0].cwd : undefined
    } catch {
      return undefined
    }
  }

  async function readAuxiliaryModelCatalog() {
    let controller
    try {
      controller = ctx.get?.('modelController') ?? ctx.modelController
    } catch {
      controller = undefined
    }
    if (!controller || typeof controller.catalog !== 'function') {
      return { available: false, groups: [], unavailableProviders: 0 }
    }
    try {
      const catalog = await controller.catalog()
      const groups = []
      const rawGroups = Array.isArray(catalog?.groups) ? catalog.groups : []
      for (const rawGroup of rawGroups) {
        if (!rawGroup || typeof rawGroup.id !== 'string' || rawGroup.id.trim().length === 0) continue
        const models = []
        const seen = new Set()
        for (const rawModel of Array.isArray(rawGroup.models) ? rawGroup.models : []) {
          if (!rawModel || typeof rawModel.id !== 'string' || rawModel.id.trim().length === 0) continue
          const id = rawModel.id.trim()
          if (seen.has(id)) continue
          seen.add(id)
          models.push({
            id,
            name: typeof rawModel.name === 'string' && rawModel.name.trim().length > 0 ? rawModel.name.trim() : id,
          })
        }
        if (models.length === 0) continue
        groups.push({
          id: rawGroup.id.trim(),
          name: typeof rawGroup.name === 'string' && rawGroup.name.trim().length > 0 ? rawGroup.name.trim() : rawGroup.id.trim(),
          models,
        })
      }
      return {
        available: true,
        groups,
        unavailableProviders: Array.isArray(catalog?.failures) ? catalog.failures.length : 0,
      }
    } catch (error) {
      try {
        logger?.warn?.('memory-summary: callable model catalog unavailable: %s', error?.message ?? error)
      } catch {
        // logging is best effort
      }
      return { available: false, groups: [], unavailableProviders: 0 }
    }
  }

  function selectionIsListed(selection, groups) {
    return selection === null || groups.some(group => group.id === selection.provider
      && group.models.some(model => model.id === selection.model))
  }

  /**
   * Read the live DSH callable-model catalog plus the persisted memory-summary
   * override. Only route metadata is exposed; provider failure messages stay
   * on the Host.
   */
  async function getAuxiliaryModelState() {
    const selected = currentData.auxiliaryModel ?? null
    const catalog = await readAuxiliaryModelCatalog()
    return {
      selected,
      groups: catalog.groups,
      catalogAvailable: catalog.available,
      selectedAvailable: selected === null ? true : (catalog.available ? selectionIsListed(selected, catalog.groups) : null),
      unavailableProviders: catalog.unavailableProviders,
    }
  }

  async function performSetAuxiliaryModel(rawSelection) {
    if (disposed) return { ok: false, code: 'DISPOSED', error: '记忆摘要插件已卸载，未更改辅助模型。' }
    const selection = rawSelection === null ? null : normalizeModelSelection(rawSelection)
    if (selection === undefined) {
      return { ok: false, code: 'INVALID_MODEL', error: '辅助模型参数无效，未更改。' }
    }
    const previous = currentData.auxiliaryModel ?? null
    if ((previous === null && selection === null)
      || (previous !== null && selection !== null && previous.provider === selection.provider && previous.model === selection.model)) {
      return { ok: true, changed: false, auxiliaryModel: selection }
    }
    if (selection !== null) {
      const catalog = await readAuxiliaryModelCatalog()
      if (!catalog.available) {
        return { ok: false, code: 'MODEL_CATALOG_UNAVAILABLE', error: '当前无法读取可调用模型列表，未更改辅助模型。' }
      }
      if (!selectionIsListed(selection, catalog.groups)) {
        return {
          ok: false,
          code: 'MODEL_UNAVAILABLE',
          error: `所选模型「${selection.provider} / ${selection.model}」当前不在可调用列表中，未更改。`,
        }
      }
    }
    if (disposed) return { ok: false, code: 'DISPOSED', error: '记忆摘要插件已卸载，未更改辅助模型。' }
    const nextData = { ...currentData, auxiliaryModel: selection }
    try {
      await store.save(nextData)
    } catch (error) {
      try {
        logger?.warn?.('memory-summary: could not save auxiliary model preference: %s', error?.message ?? error)
      } catch {
        // ignore logging failures
      }
      return { ok: false, code: 'PREFERENCE_SAVE_FAILED', error: '辅助模型选择保存失败，未更改。' }
    }
    currentData = nextData
    return { ok: true, changed: true, auxiliaryModel: selection }
  }

  /**
   * Persist the model used by both automatic digest updates and manual memory
   * syncs. null means "follow the DSH auxiliary-model settings". Serialized
   * with digest writes and never invokes a model itself.
   */
  function setAuxiliaryModel(selection) {
    const job = tail.then(() => performSetAuxiliaryModel(selection))
    tail = job.then(() => undefined, (error) => {
      try {
        logger?.warn?.('memory-summary: auxiliary model update failed: %s', error?.message ?? error)
      } catch {
        // ignore logging failures
      }
    })
    return job.then(
      (result) => result,
      (error) => ({ ok: false, code: 'PREFERENCE_SAVE_FAILED', error: error?.message ?? String(error) }),
    )
  }

  function getAutomationState() {
    const today = now()
    const usage = usageForDay(currentData.usage, today)
    return {
      controls: { ...currentData.controls },
      effectiveAutoUpdate: effectiveAutoUpdate(),
      usage: normalizeUsage(usage),
    }
  }

  async function performSetControls(rawControls) {
    if (disposed) return { ok: false, code: 'DISPOSED', error: '记忆摘要插件已卸载，未更改自动摘要设置。' }
    const controls = strictControls(rawControls)
    if (controls === undefined) {
      return { ok: false, code: 'INVALID_CONTROLS', error: '自动摘要控制参数无效，未更改。' }
    }
    const previous = currentData.controls
    if (previous.autoUpdate === controls.autoUpdate && previous.dailyLimit === controls.dailyLimit
      && previous.cooldownMs === controls.cooldownMs) {
      return { ok: true, changed: false, controls: { ...controls } }
    }
    if (disposed) return { ok: false, code: 'DISPOSED', error: '记忆摘要插件已卸载，未更改自动摘要设置。' }
    const nextData = { ...currentData, controls }
    try {
      await store.save(nextData)
    } catch (error) {
      try {
        logger?.warn?.('memory-summary: could not save automation controls: %s', error?.message ?? error)
      } catch {
        // ignore logging failures
      }
      return { ok: false, code: 'PREFERENCE_SAVE_FAILED', error: '自动摘要控制保存失败，未更改。' }
    }
    currentData = nextData
    if (!effectiveAutoUpdate()) {
      for (const entry of pending.values()) clearTimeout(entry.timer)
      pending.clear()
      wakeIdle()
    }
    return { ok: true, changed: true, controls: { ...controls } }
  }

  /**
   * Persist automatic-update controls. Joins the serialized tail so a toggle
   * cannot race an automatic write. Pending debounce timers are cancelled
   * immediately when the effective automatic-update setting becomes false.
   */
  function setControls(controls) {
    const job = tail.then(() => performSetControls(controls))
    tail = job.then(() => undefined, (error) => {
      try {
        logger?.warn?.('memory-summary: automation control update failed: %s', error?.message ?? error)
      } catch {
        // ignore logging failures
      }
    })
    return job.then(
      (result) => result,
      (error) => ({ ok: false, code: 'PREFERENCE_SAVE_FAILED', error: error?.message ?? String(error) }),
    )
  }

  function cloneSnapshot(snapshot) {
    return {
      version: snapshot.version,
      savedAt: snapshot.savedAt,
      reason: snapshot.reason,
      digest: {
        ...snapshot.digest,
        lastChange: snapshot.digest.lastChange ? { ...snapshot.digest.lastChange } : null,
        lastSource: snapshot.digest.lastSource ? { ...snapshot.digest.lastSource } : null,
        lastSync: snapshot.digest.lastSync ? { ...snapshot.digest.lastSync } : null,
      },
    }
  }

  /** List pre-change copies newest first; returned objects are detached clones. */
  function listDigestSnapshots() {
    return [...(currentData.snapshots ?? [])].reverse().map(cloneSnapshot)
  }

  async function performRestore(snapshotVersion, options = {}) {
    if (disposed) return { ok: false, code: 'DISPOSED', error: '记忆摘要插件已卸载，未执行回滚。' }
    const snapshot = (currentData.snapshots ?? []).find((item) => item.version === snapshotVersion)
    if (!snapshot) {
      return { ok: false, code: 'UNKNOWN_SNAPSHOT', error: '找不到这份历史摘要，可能已被更新的留档挤出。' }
    }
    const restoreNow = options.now ?? now()
    const restoreUsageMoment = restoreNow instanceof Date ? restoreNow : new Date(restoreNow)
    const restoreUsageDate = Number.isNaN(restoreUsageMoment.getTime()) ? now() : restoreUsageMoment
    const versionBefore = currentData.digest.version
    const applied = applyDigestRestore(currentData.digest, snapshot, { now: restoreNow })
    if (!applied.changed) {
      return {
        ok: true,
        changed: false,
        restoredFrom: snapshot.version,
        versionBefore,
        versionAfter: versionBefore,
        updatedAt: currentData.digest.updatedAt,
        reason: null,
      }
    }
    // Keep the digest being replaced so restoring the old version is itself undoable.
    const nextSnapshots = appendDigestSnapshot(currentData.snapshots, currentData.digest, {
      now: restoreNow,
      reason: SNAPSHOT_REASONS.beforeRestore,
      limit: snapshotLimit,
    })
    const nextData = {
      ...currentData,
      digest: applied.state,
      snapshots: nextSnapshots,
      usage: recordRestoreUsage(currentData.usage, restoreUsageDate),
    }
    await store.save(nextData)
    currentData = nextData
    stats.restores += 1
    return {
      ok: true,
      changed: true,
      restoredFrom: snapshot.version,
      versionBefore,
      versionAfter: applied.state.version,
      updatedAt: applied.state.updatedAt,
      reason: applied.state.lastChange.reason,
    }
  }

  /**
   * Restore an earlier digest snapshot as a new version. Joins the serialized
   * tail, never touches cursors, and returns structured results without rejecting.
   */
  function restoreDigestSnapshot(snapshotVersion, options = {}) {
    if (!Number.isSafeInteger(snapshotVersion) || snapshotVersion < 0) {
      return Promise.resolve({
        ok: false,
        code: 'UNKNOWN_SNAPSHOT',
        error: '找不到这份历史摘要，可能已被更新的留档挤出。',
      })
    }
    if (disposed) {
      return Promise.resolve({ ok: false, code: 'DISPOSED', error: '记忆摘要插件已卸载，未执行回滚。' })
    }
    const job = tail.then(() => performRestore(snapshotVersion, options))
    tail = job.then(() => undefined, (error) => {
      if (disposed) return
      stats.failures += 1
      lastError = error
      try {
        logger?.warn?.('memory-summary: digest restore failed: %s', error?.message ?? error)
      } catch {
        // ignore logging failures
      }
    })
    return job.then(
      (result) => result,
      (error) => ({
        ok: false,
        code: 'RESTORE_FAILED',
        error: error?.message ?? String(error),
      }),
    )
  }

  async function performMemorySync(source, options = {}) {
    if (disposed) return { ok: false, code: 'DISPOSED', error: '记忆摘要插件已卸载，未执行同步。' }
    const syncNow = options.now ?? now()
    const syncUsageMoment = syncNow instanceof Date ? syncNow : new Date(syncNow)
    const syncUsageDate = Number.isNaN(syncUsageMoment.getTime()) ? now() : syncUsageMoment
    const signal = combinedSignal(options.signal)
    if (signal.aborted) return { ok: false, code: 'ABORTED', error: '同步已取消。' }
    let workspaceRoot = options.workspaceRoot ?? lastSessionCwd
    if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0) {
      workspaceRoot = await resolveWorkspaceFallback(signal)
    }
    let material
    try {
      material = await source.collect({ ctx, settings, workspaceRoot, now: syncNow, signal })
    } catch (error) {
      if (error instanceof MemorySourceError && EXPECTED_MEMORY_SOURCE_ERROR_CODES.has(error.code)) {
        return { ok: false, code: error.code, error: error.message }
      }
      throw error
    }
    if (disposed) return { ok: false, code: 'DISPOSED', error: '记忆摘要插件已卸载，未执行同步。' }
    if (!material || typeof material.text !== 'string' || material.text.trim().length === 0
      || !Number.isInteger(material.entriesUsed) || material.entriesUsed <= 0) {
      return { ok: false, code: 'MEMORY_SOURCE_EMPTY', error: '没有可同步到摘要的记忆材料。' }
    }
    const sourceName = typeof material.name === 'string' && material.name.trim().length > 0
      ? material.name.trim()
      : (source.name ?? source.id)
    const reviewed = material.reviewed === undefined ? source.reviewed !== false : material.reviewed !== false
    const prompt = buildMemorySyncPrompt({
      state: currentData.digest,
      sourceName,
      sourceText: material.text,
      sourceReviewed: reviewed,
      sourceEntryCount: material.entriesTotal ?? material.entriesUsed,
      sourceOmittedCount: material.entriesOmitted ?? 0,
      now: syncNow,
    })
    let raw
    let decision
    try {
      raw = await callModel({
        ...prompt,
        maxTokens: settings.summaryMaxTokens,
        signal,
      })
      if (disposed) return { ok: false, code: 'DISPOSED', error: '记忆摘要插件已卸载，未执行同步。' }
      decision = parseModelDecision(raw)
    } catch (error) {
      if (!disposed) {
        try {
          await persistUsageOnly(recordManualSync(currentData.usage, syncUsageDate, { succeeded: false, error }))
        } catch {
          // best effort; the original model/parse failure is rethrown below
        }
      }
      throw error
    }
    const syncedUsage = recordManualSync(currentData.usage, syncUsageDate, { succeeded: true })
    const versionBefore = Number.isSafeInteger(currentData.digest?.version) ? currentData.digest.version : 0
    const counts = {
      entriesUsed: material.entriesUsed,
      entriesTotal: material.entriesTotal ?? material.entriesUsed,
      entriesOmitted: material.entriesOmitted ?? 0,
      entriesChars: Number.isInteger(material.chars) ? material.chars : null,
      maxChars: Number.isInteger(material.maxChars) ? material.maxChars : null,
    }
    if (decision.kind === 'noop') {
      const nextData = { ...currentData, usage: syncedUsage }
      await store.save(nextData)
      if (disposed) return { ok: false, code: 'DISPOSED', error: '记忆摘要插件已卸载，未执行同步。' }
      currentData = nextData
      lastError = null
      return {
        ok: true,
        source: source.id,
        sourceName,
        changed: false,
        versionBefore,
        versionAfter: versionBefore,
        ...counts,
        reason: null,
      }
    }
    const applied = applyModelDecision(currentData.digest, decision, {
      now: syncNow,
      memorySync: { source: source.id, entryCount: material.entriesUsed },
    })
    const nextSnapshots = appendDigestSnapshot(currentData.snapshots, currentData.digest, {
      now: syncNow,
      reason: SNAPSHOT_REASONS.beforeMemorySync,
      limit: snapshotLimit,
    })
    const nextData = { ...currentData, digest: applied.state, snapshots: nextSnapshots, usage: syncedUsage }
    await store.save(nextData)
    currentData = nextData
    lastError = null
    stats.syncs += 1
    return {
      ok: true,
      source: source.id,
      sourceName,
      changed: true,
      versionBefore,
      versionAfter: applied.state.version,
      ...counts,
      reason: decision.reason ?? null,
      updatedAt: applied.state.updatedAt,
    }
  }

  /**
   * Explicit user-triggered sync of ONE external memory source into the digest.
   * Never scheduled by session events; the settings action/API is the only caller.
   * Joins the serialized tail so it cannot race automatic writes, returns a
   * structured result and never rejects.
   */
  function syncMemorySource(sourceId, options = {}) {
    const source = memorySources.find((item) => item.id === sourceId)
    if (!source) {
      return Promise.resolve({ ok: false, code: 'UNKNOWN_SOURCE', error: `未知的记忆来源：${sourceId}` })
    }
    if (disposed) {
      return Promise.resolve({ ok: false, code: 'DISPOSED', error: '记忆摘要插件已卸载，未执行同步。' })
    }
    const job = tail.then(() => performMemorySync(source, options))
    tail = job.then(() => undefined, (error) => {
      if (disposed) return
      stats.failures += 1
      lastError = error
      try {
        logger?.warn?.('memory-summary: manual memory sync failed: %s', error?.message ?? error)
      } catch {
        // ignore logging failures
      }
    })
    return job.then(
      (result) => result,
      (error) => ({
        ok: false,
        code: typeof error?.code === 'string' ? error.code : 'SYNC_FAILED',
        error: error?.message ?? String(error),
      }),
    )
  }

  /**
   * Feed one host session/event pair. Completed root turns schedule a debounced
   * per-session flush; the returned promise resolves immediately and never
   * rejects to Cordis. Use idle() to wait for pending timers and queued jobs.
   */
  function handleSessionEvent(session, event) {
    if (disposed) return Promise.resolve()
    if (typeof session?.header?.cwd === 'string' && session.header.cwd.trim().length > 0) {
      lastSessionCwd = session.header.cwd
    }
    if (!event || event.type !== 'turn/end') return Promise.resolve()
    if (event.data?.reason?.kind !== 'completed') return Promise.resolve()
    const header = session?.header ?? {}
    if (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) return Promise.resolve()
    if (!effectiveAutoUpdate()) return Promise.resolve()
    const sessionId = typeof session?.id === 'string' ? session.id : header.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) return Promise.resolve()

    scheduleSession(sessionId, session)
    return Promise.resolve()
  }

  /**
   * Handle workspace/session-archived. The workspace registry awaits archive
   * listeners inside its write queue, so this is intentionally synchronous:
   * it cancels that session's debounce timer and enqueues a flush, then returns
   * immediately. The flush itself runs on the serialized queue.
   * @param {{sessionId?: string}|string} request
   * @returns {boolean} whether a flush job was enqueued
   */
  function handleSessionArchived(request) {
    if (disposed || !effectiveAutoUpdate()) return false
    const sessionId = typeof request === 'string' ? request : request?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false
    const entry = pending.get(sessionId)
    const session = entry?.session
    if (entry) {
      clearTimeout(entry.timer)
      pending.delete(sessionId)
      wakeIdle()
    }
    enqueueSession(sessionId, session)
    return true
  }

  function dispose() {
    if (disposed) return tail
    disposed = true
    for (const entry of pending.values()) clearTimeout(entry.timer)
    pending.clear()
    wakeIdle()
    abortController.abort(new Error('memory-summary: plugin disposed'))
    return tail
  }

  return {
    settings,
    stats,
    get data() { return currentData },
    get lastError() { return lastError },
    handleSessionEvent,
    handleSessionArchived,
    syncMemorySource,
    getAuxiliaryModelState,
    setAuxiliaryModel,
    getAutomationState,
    setControls,
    listMemorySources,
    listDigestSnapshots,
    restoreDigestSnapshot,
    idle,
    dispose,
  }
}
