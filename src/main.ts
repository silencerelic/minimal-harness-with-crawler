/**
 * Public entry point for the harness. The launcher lives in `src/app/`; this
 * module re-exports its surface so `bin/acd.js` and library users share one
 * import.
 * @module agent-crawler-demo
 */

export { DEFAULT_CONFIG_PATH, main, parseArgs } from './app/index.ts'
export type { CliOptions } from './app/index.ts'
