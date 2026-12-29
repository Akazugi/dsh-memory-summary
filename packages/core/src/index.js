// Host-independent core. No DSH/OpenCode imports, no file or network I/O here.

export * from './digest.js'
export * from './prompt.js'

export const CORE_VERSION = '0.0.1'
export const CONTEXT_NAME = 'memory-summary:digest'
export const CONTEXT_ORDER = 900
