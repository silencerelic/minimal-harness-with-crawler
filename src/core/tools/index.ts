/**
 * Service Definition for the tool registry (`ctx.tools`) and its guarded
 * execution pipeline. Tool packages register definitions; the agent loop
 * executes admitted batches through the waterfalls declared here.
 * @module @agent-crawler/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { HarnessError } from '../error/index.ts'
import { isRecord } from '../util/guards.ts'
import type { ToolSchema } from '../llm/index.ts'
import { ToolImageResult } from './types.ts'
import type { ExecuteOptions, ToolCall, ToolDefinition, ToolResult, ToolRunContext } from './types.ts'

export type { ExecuteOptions, ToolCall, ToolDefinition, ToolResult, ToolRunContext } from './types.ts'
export { defineTool, ToolImageResult } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: ToolsService
  }

  interface Events {
    /**
     * Waterfall before execution. Policy listeners may reject or rewrite the
     * call; observers must call `next()`.
     * @param call - the requested call.
     * @param next - delegates to the next policy, then execution.
     * @mode waterfall
     */
    'tools/pre-execute'(call: ToolCall, next: () => Promise<ToolResult>): Promise<ToolResult>

    /**
     * Waterfall around the tool body. Call `next()` to run the registered
     * implementation, or replace the result.
     * @param call - the requested call.
     * @param next - delegates to the next wrapper, then the tool body.
     * @mode waterfall
     */
    'tools/execute'(call: ToolCall, next: () => Promise<ToolResult>): Promise<ToolResult>

    /**
     * Waterfall after execution. Listeners may inspect or replace the normalized
     * result; observers must call `next()`.
     * @param call - the completed call.
     * @param result - the normalized outcome so far.
     * @param next - delegates to the next post-execution policy.
     * @mode waterfall
     */
    'tools/post-execute'(call: ToolCall, result: ToolResult, next: () => Promise<ToolResult>): Promise<ToolResult>
  }
}

/** Tool registry and execution pipeline, registered as `ctx.tools`. */
export class ToolsService extends Service {
  private readonly definitions = new Map<string, ToolDefinition>()

  /**
   * @param ctx - the owning plugin context.
   */
  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  /**
   * Register a tool definition.
   * @param definition - schema plus execution body.
   * @returns the disposer that unregisters the tool.
   */
  register(definition: ToolDefinition): () => void {
    if (!definition.name) {
      throw new HarnessError('Tool name must be a non-empty string', 'TOOL_INVALID_DEFINITION')
    }
    if (this.definitions.has(definition.name)) {
      throw new HarnessError(`Tool "${definition.name}" is already registered`, 'TOOL_DUPLICATE')
    }
    this.definitions.set(definition.name, definition)
    return () => {
      if (this.definitions.get(definition.name) === definition) this.definitions.delete(definition.name)
    }
  }

  /**
   * Look up a tool visible in one scope.
   * @param name - tool name.
   * @param _scope - optional agent scope; omitted means the root scope.
   * @returns the definition, or undefined when not admitted.
   */
  get(name: string, _scope?: unknown): ToolDefinition | undefined {
    return this.definitions.get(name)
  }

  /**
   * List model-visible schemas for the next request.
   * @returns admitted tool declarations.
   */
  schemas(): readonly ToolSchema[] {
    return [...this.definitions.values()].map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    }))
  }

  /**
   * Execute one batch of model-requested calls.
   * @param calls - calls in model order.
   * @param options - agent scope, cancellation, and concurrency limit.
   * @returns one normalized result per call, in model order.
   */
  async execute(calls: readonly ToolCall[], options: ExecuteOptions): Promise<readonly ToolResult[]> {
    if (calls.length === 0) return []
    if (options.signal?.aborted === true) return calls.map(() => cancelledResult())
    const limit = Math.max(1, Math.min(options.maxConcurrency ?? calls.length, calls.length))
    const results: Array<ToolResult | undefined> = new Array(calls.length)
    let cursor = 0

    const worker = async (): Promise<void> => {
      while (true) {
        const index = cursor++
        if (index >= calls.length) return
        if (options.signal?.aborted === true) {
          results[index] = cancelledResult()
          continue
        }
        const call = calls[index]!
        results[index] = await this.executeOne(call, options)
      }
    }

    await Promise.all(Array.from({ length: limit }, worker))
    return results.map((result) => result ?? errorResult('Tool execution produced no result'))
  }

  private async executeOne(call: ToolCall, options: ExecuteOptions): Promise<ToolResult> {
    if (options.signal?.aborted === true) return cancelledResult()
    const definition = this.definitions.get(call.name)
    if (!definition) {
      return errorResult(`Unknown tool: ${call.name}`)
    }

    const invalid = validateArguments(definition.parameters, call.args)
    if (invalid !== undefined) {
      return errorResult(invalid)
    }

    const exec: ToolRunContext = {
      ...(options.question === undefined ? {} : { question: options.question }),
      ...(options.researchDeadline === undefined ? {} : { researchDeadline: options.researchDeadline }),
      toolCallId: call.id,
      signal: options.signal ?? new AbortController().signal,
      agent: options.agent,
    }

    const runBody = async (): Promise<ToolResult> => {
      try {
        const value = await definition.execute(call.args, exec)
        return { content: toContent(value), isError: false }
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error))
      }
    }

    const executed = await this.ctx.waterfall('tools/pre-execute', call, () =>
      this.ctx.waterfall('tools/execute', call, runBody))

    return this.ctx.waterfall('tools/post-execute', call, executed, async () => executed)
  }
}

/** Normalize a tool's canonical value into model-facing content blocks. */
function toContent(value: unknown): ToolResult['content'] {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  if (value instanceof ToolImageResult) return [{ type: 'text', text: value.text }, ...value.images]
  try {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) ?? 'null' }]
  } catch {
    return [{ type: 'text', text: String(value) }]
  }
}

/** Build a failure result; tool failures are results, not thrown errors. */
function errorResult(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/** Close a tool call whose turn was cancelled before or during execution. */
function cancelledResult(): ToolResult {
  return errorResult('Tool execution cancelled because the turn was aborted')
}

/** Validate the subset of JSON Schema the harness emits at tool boundaries. */
function validateArguments(
  schema: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
): string | undefined {
  if (schema.type !== 'object') return undefined

  const properties = isRecord(schema.properties) ? schema.properties : {}
  const required = Array.isArray(schema.required)
    ? schema.required.filter((name): name is string => typeof name === 'string')
    : []

  for (const name of required) {
    if (!(name in args)) return `Missing required argument: ${name}`
  }

  if (schema.additionalProperties === false) {
    for (const name of Object.keys(args)) {
      if (!(name in properties)) return `Unknown argument: ${name}`
    }
  }

  for (const [name, value] of Object.entries(args)) {
    const property = properties[name]
    if (!isRecord(property)) continue
    const type = property.type
    if (typeof type === 'string' && !matchesType(type, value)) {
      return `Argument "${name}" must be of type ${type}`
    }
    if (Array.isArray(property.enum) && !property.enum.includes(value)) {
      return `Argument "${name}" must be one of: ${property.enum.join(', ')}`
    }
  }

  return undefined
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return isRecord(value)
    default:
      return true
  }
}

export default ToolsService
