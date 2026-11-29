/**
 * Prompt-section vocabulary. Sections are the only supported way to add
 * model-visible guidance; assembly order is stable across reloads.
 * @module @agent-crawler/system-prompt/types
 */

/** Context available while rendering one section. */
export interface PromptContext {
  /** Working directory of the agent, when known. */
  readonly cwd?: string
}

/** One ordered prompt section. */
export interface PromptSection {
  /** Stable section name; re-registering the same name replaces nothing by accident. */
  readonly name: string
  /** Ascending assembly order. */
  readonly order: number
  /** Fixed text, or a pure projection of the current prompt context. */
  readonly text: string | ((context: PromptContext) => string)
}

/** Inputs of one prompt assembly. */
export interface AssembleContext {
  /** Working directory of the agent, when known. */
  readonly cwd?: string
  /** Model id selected for the step. */
  readonly model?: string
}
