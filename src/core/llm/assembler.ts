/**
 * Incremental chunk-to-block assembler. Adapters emit indexed deltas; the
 * agent loop feeds them here and reads the complete assistant blocks once the
 * stream ends, instead of duplicating the provider protocol in the loop.
 *
 * Adapted from the upstream `dsh-llm` BlockAssembler. Tolerant of delta-only
 * protocols: a delta for an index that was never opened starts a block
 * implicitly; deltas arriving after `block-end` are ignored so a misbehaving
 * adapter cannot corrupt or grow a closed block.
 *
 * @module @agent-crawler/llm/assembler
 */

import type {
  AssistantContentBlock,
  AssistantContentBlockType,
  FinishReason,
  StreamChunk,
  TokenUsage,
} from './types.ts'

/** One open or closed block under construction. */
interface PartialBlock {
  readonly blockType: AssistantContentBlockType
  text: string
  toolCallId?: string
  toolCallName?: string
  toolCallArguments: string
  /** Set by `block-end`; authoritative and freezes the partial. */
  block?: AssistantContentBlock
}

/** Assembles raw {@link StreamChunk}s into complete assistant content blocks. */
export class BlockAssembler {
  private readonly partials = new Map<number, PartialBlock>()
  private readonly order: number[] = []
  private usageValue: TokenUsage | undefined
  private finishReason: FinishReason | undefined

  /**
   * Feed one chunk into the assembly state.
   * @param chunk - the next raw chunk, in stream order.
   */
  push(chunk: StreamChunk): void {
    switch (chunk.type) {
      case 'block-start': {
        if (!this.partials.has(chunk.index)) {
          this.order.push(chunk.index)
          this.partials.set(chunk.index, {
            blockType: chunk.blockType,
            text: '',
            toolCallArguments: '',
          })
        }
        return
      }
      case 'text-delta':
      case 'reasoning-delta': {
        const partial = this.ensure(chunk.index, chunk.type === 'text-delta' ? 'text' : 'reasoning')
        if (partial.block) return
        partial.text += chunk.text
        return
      }
      case 'tool-call-delta': {
        const partial = this.ensure(chunk.index, 'tool-call')
        if (partial.block) return
        partial.toolCallId = chunk.id
        if (chunk.name !== undefined) partial.toolCallName = chunk.name
        partial.toolCallArguments += chunk.argumentsDelta
        return
      }
      case 'block-end': {
        const partial = this.ensure(chunk.index, chunk.block.type)
        // First close wins; a re-close would disagree with streamed output.
        if (partial.block) return
        partial.block = chunk.block
        return
      }
      case 'usage': {
        this.usageValue = chunk.usage
        return
      }
      case 'finish': {
        this.finishReason = chunk.reason
        return
      }
      default: {
        const never: never = chunk
        throw new Error(`Unknown stream chunk: ${JSON.stringify(never)}`)
      }
    }
  }

  private ensure(index: number, blockType: AssistantContentBlockType): PartialBlock {
    let partial = this.partials.get(index)
    if (!partial) {
      partial = { blockType, text: '', toolCallArguments: '' }
      this.partials.set(index, partial)
      this.order.push(index)
    }
    return partial
  }

  private mustGet(index: number): PartialBlock {
    const partial = this.partials.get(index)
    if (!partial) throw new Error(`BlockAssembler invariant violated: no partial for index ${index}`)
    return partial
  }

  private assemble(partial: PartialBlock, index: number): AssistantContentBlock {
    if (partial.block) return partial.block
    switch (partial.blockType) {
      case 'text': {
        return { type: 'text', text: partial.text }
      }
      case 'reasoning': {
        return { type: 'reasoning', text: partial.text }
      }
      case 'tool-call': {
        return {
          type: 'tool-call',
          id: partial.toolCallId !== undefined && partial.toolCallId.length > 0
            ? partial.toolCallId
            : `call-${index}`,
          name: partial.toolCallName ?? '',
          arguments: partial.toolCallArguments,
        }
      }
      default: {
        const never: never = partial.blockType
        throw new Error(`cannot assemble incomplete block of type "${String(never)}"`)
      }
    }
  }

  /**
   * Assemble every block seen so far in stream order.
   * @returns the assembled blocks; max-token truncation drops tool calls that
   *   cannot be executed safely.
   */
  blocks(): AssistantContentBlock[] {
    const all = this.order.map(index => this.assemble(this.mustGet(index), index))
    return this.finish.kind === 'max-tokens'
      ? all.filter(block => block.type !== 'tool-call')
      : all
  }

  /** Token usage from the `usage` chunk; undefined until one arrives. */
  get usage(): TokenUsage | undefined {
    return this.usageValue
  }

  /** Finish reason; `{ kind: 'stop' }` when the stream ended without one. */
  get finish(): FinishReason {
    return this.finishReason ?? { kind: 'stop' }
  }
}
