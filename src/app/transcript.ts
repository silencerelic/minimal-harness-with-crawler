/**
 * Terminal rendering for committed session events and crawl results. Data and
 * transcripts are written to stdout; diagnostics belong to the caller's stderr.
 * @module @agent-crawler/app/transcript
 */

import type { CrawlResult } from '../core/crawl/types.ts'
import type { ContentBlock } from '../core/llm/index.ts'
import type { SessionEvent } from '../core/session/index.ts'
import { HarnessError } from '../core/error/index.ts'

/** Join the text and image placeholders of one message for terminal display. */
function textOf(content: readonly ContentBlock[]): string {
  let text = ''
  for (const block of content) {
    if (block.type === 'text') {
      text += block.text
    } else if (block.type === 'image') {
      text += `${text.length > 0 ? ' ' : ''}[图片: ${block.name ?? block.mediaType}]`
    }
  }
  return text
}

/**
 * Render one session event as terminal lines.
 *
 * The interactive REPL subscribes to `session/event` and renders each event as
 * it commits, so this function is the single formatting source shared with
 * `printTranscript()`. Lifecycle events intentionally render nothing.
 * @param event - one committed event.
 * @returns lines to write, in display order.
 */
export function renderSessionEvent(event: SessionEvent): readonly string[] {
  switch (event.type) {
    case 'user/message': {
      return [`\n> ${textOf(event.message.content)}`]
    }
    case 'assistant/message': {
      const lines: string[] = []
      for (const block of event.message.content) {
        if (block.type === 'text' && block.text.length > 0) lines.push(`\n${block.text}`)
        if (block.type === 'tool-call') lines.push(`[tool call] ${block.name} ${block.arguments}`)
      }
      return lines
    }
    case 'tool/result': {
      return event.message.content.map((block) => {
        const text = block.type === 'text' || block.type === 'reasoning'
          ? block.text
          : block.type === 'tool-call'
            ? block.arguments
            : `[图片: ${block.name ?? block.mediaType}]`
        return `[tool result${event.message.isError === true ? ' error' : ''}] ${text}`
      })
    }
    case 'tool/call':
    case 'turn/start':
    case 'turn/end': {
      return []
    }
    default: {
      const never: never = event
      throw new HarnessError(`Unknown session event: ${JSON.stringify(never)}`, 'CLI_UNKNOWN_EVENT')
    }
  }
}

/**
 * Print the durable transcript of one run.
 * @param events - committed session events in sequence order.
 */
export function printTranscript(events: readonly SessionEvent[]): void {
  for (const event of events) {
    for (const line of renderSessionEvent(event)) console.log(line)
  }
}

/**
 * Print one model-free crawl outcome: counts, dataset path, queries, and the
 * source URLs that were stored.
 * @param result - the completed crawl.
 */
export function printCrawlResult(result: CrawlResult): void {
  console.log(`Crawled ${result.documents} page(s) for "${result.topic}".`)
  console.log(`Dataset: ${result.datasetPath}`)
  if (result.site !== undefined) {
    console.log(`Site: ${result.site}  Filtered sources: ${result.filteredSources}`)
  }
  console.log(`Queries: ${result.queries.join(' | ')}`)
  console.log(`Failures: ${result.failures.length}  Search failures: ${result.searchFailures.length}`)
  if (result.sources.length === 0) return

  console.log('Sources:')
  result.sources.forEach((source, index) => {
    console.log(`${index + 1}. ${source.title ?? source.url}`)
    console.log(`   ${source.url}`)
  })
}
