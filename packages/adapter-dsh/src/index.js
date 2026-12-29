// DSH adapter entry: connect the host event stream and system-prompt context
// to the pure memory-summary core, through the runtime in runtime.js.

import {
  CONTEXT_NAME,
  CONTEXT_ORDER,
  renderInjectionContext,
} from '../../core/src/index.js'
import { createDigestRuntime } from './runtime.js'
import { registerMemoryBridge } from './bridge.js'

export const inject = ['systemPrompt', 'llm']

/**
 * Cordis plugin entry. Registers one systemPrompt context (the live digest),
 * one session/event listener and one workspace/session-archived listener; the
 * runtime debounces and serializes background model updates.
 */
export function apply(ctx, config = {}) {
  let runtime
  try {
    runtime = createDigestRuntime(ctx, config)
  } catch (error) {
    try {
      ctx.logger?.warn?.('memory-summary: failed to load digest store; plugin disabled: %s', error?.message ?? error)
    } catch {
      // logging is best effort
    }
    return
  }

  // Optional localhost bridge for the Client settings section. Profiles without
  // webServer (SDK/headless) simply never activate this injection.
  registerMemoryBridge(ctx, runtime)

  ctx.effect(() => {
    const disposeContext = ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: CONTEXT_ORDER,
      interpolate: false,
      // Keep the digest snapshot available even when a preset suppresses optional
      // runtime context. Compaction may still shadow the user-message snapshot;
      // DSH regenerates required/optional runtime contexts after compaction.
      required: true,
      text() {
        return renderInjectionContext(runtime.data.digest, {
          windowDays: runtime.settings.recentWindowDays,
        })
      },
    })
    const disposeEvent = ctx.on('session/event', (session, event) => {
      return runtime.handleSessionEvent(session, event)
    })
    const disposeArchive = ctx.on('workspace/session-archived', (request) => {
      return runtime.handleSessionArchived(request)
    })
    return () => {
      try {
        disposeContext?.()
      } catch {
        // ignore disposal error
      }
      try {
        disposeEvent?.()
      } catch {
        // ignore disposal error
      }
      try {
        disposeArchive?.()
      } catch {
        // ignore disposal error
      }
      runtime.dispose()
    }
  })
}
