// Shared error contract for read-only memory sources used by manual sync.
// Sources live in adapter-*; core only receives already-bounded prompt material.

export class MemorySourceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'MemorySourceError'
    this.code = code
  }
}

/** Expected, user-actionable sync failures: returned as structured results, not background failures. */
export const EXPECTED_MEMORY_SOURCE_ERROR_CODES = new Set([
  'NO_WORKSPACE',
  'NO_HUB_CONFIG',
  'HUB_CONFIG_INVALID',
  'NO_HUB_ROOT',
  'MEMORY_SOURCE_EMPTY',
])
