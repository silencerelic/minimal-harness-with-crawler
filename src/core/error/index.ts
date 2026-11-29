/**
 * Shared error taxonomy for the agent harness. Failures that cross a service
 * boundary carry a stable `code` so callers can branch without parsing prose.
 * @module @agent-crawler/error
 */

/** Stable machine-readable failure identifier. */
export type ErrorCode = string

/**
 * Base class for failures reported across service boundaries.
 */
export class HarnessError extends Error {
  /** Stable machine-readable identifier for this failure. */
  readonly code: ErrorCode

  /**
   * @param message - actionable human-readable description.
   * @param code - stable identifier callers may branch on.
   * @param options - optional underlying cause.
   */
  constructor(message: string, code: ErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'HarnessError'
    this.code = code
  }
}
