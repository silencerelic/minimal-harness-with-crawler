/**
 * Service Definition for prompt assembly (`ctx.systemPrompt`). Plugins add
 * sections; the loop assembles them once per step.
 * @module @agent-crawler/system-prompt
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../error/index.ts'
import type { AssembleContext, PromptContext, PromptSection } from './types.ts'

export type { AssembleContext, PromptContext, PromptSection } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    systemPrompt: SystemPrompt
  }
}

/** Default persona used when the plugin config omits one. */
export const DEFAULT_PERSONA = 'You are a helpful assistant.'

/** Plugin config for the prompt service. */
export interface Config {
  /** Base persona prepended before every other section. */
  persona?: string
  /** Append a runtime-context section describing cwd and model. */
  includeRuntimeContext?: boolean
}

/** Ordered prompt-section registry, registered as `ctx.systemPrompt`. */
export class SystemPrompt extends Service {
  static Config: z<Config> = z.object({
    persona: z.string().default(DEFAULT_PERSONA),
    includeRuntimeContext: z.boolean().default(false),
  })

  private readonly sections = new Map<string, PromptSection>()
  private readonly persona: string
  private readonly includeRuntimeContext: boolean

  /**
   * @param ctx - the owning plugin context.
   * @param config - resolved plugin config.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'systemPrompt')
    this.persona = config.persona ?? DEFAULT_PERSONA
    this.includeRuntimeContext = config.includeRuntimeContext ?? false
  }

  /**
   * Register one ordered section.
   * @param section - the section to add.
   * @returns the disposer that removes it.
   */
  section(section: PromptSection): () => void {
    if (!section.name) {
      throw new HarnessError('Prompt section name must be a non-empty string', 'PROMPT_INVALID_SECTION')
    }
    if (this.sections.has(section.name)) {
      throw new HarnessError(`Prompt section "${section.name}" is already registered`, 'PROMPT_DUPLICATE_SECTION')
    }
    this.sections.set(section.name, section)
    return () => {
      if (this.sections.get(section.name) === section) this.sections.delete(section.name)
    }
  }

  /**
   * Read the conventional order slot for a named section.
   * @param name - section name.
   * @returns its configured order.
   */
  getSectionOrder(name: string): number {
    const section = this.sections.get(name)
    if (!section) {
      throw new HarnessError(`Prompt section "${name}" is not registered`, 'PROMPT_UNKNOWN_SECTION')
    }
    return section.order
  }

  /**
   * Assemble the system prompt for one step.
   * @param context - runtime context of the step.
   * @returns the joined system prompt.
   */
  assemble(context: AssembleContext = {}): string {
    const parts: string[] = []
    if (this.persona.trim().length > 0) parts.push(this.persona)

    const promptContext: PromptContext = {
      ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
      ...(context.cwd === undefined ? {} : { cwd: context.cwd }),
      ...(context.question === undefined ? {} : { question: context.question }),
    }
    const ordered = [...this.sections.values()].sort(
      (left, right) => left.order - right.order || left.name.localeCompare(right.name),
    )
    for (const section of ordered) {
      const text = typeof section.text === 'function' ? section.text(promptContext) : section.text
      if (text.trim().length > 0) parts.push(text)
    }

    if (this.includeRuntimeContext) {
      const runtime = [`Working directory: ${context.cwd ?? '(unknown)'}`]
      if (context.model !== undefined) runtime.push(`Model: ${context.model}`)
      parts.push(`## Runtime context\n\n${runtime.join('\n')}`)
    }

    return parts.join('\n\n')
  }
}

export default SystemPrompt
