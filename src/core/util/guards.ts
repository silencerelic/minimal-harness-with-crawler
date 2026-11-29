/**
 * Shared boundary guards for untrusted `unknown` values.
 * @module @agent-crawler/util/guards
 */

/**
 * Test whether a value is a plain record.
 * @param value - value received at a JSON, wire, or tool boundary.
 * @returns true for non-null, non-array objects.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
