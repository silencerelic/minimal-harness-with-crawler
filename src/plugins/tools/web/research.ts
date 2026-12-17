import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import type { SessionId } from '../../../core/session/index.ts'
import type { WebFetchResult, WebSearchResult } from '../../../core/web/index.ts'

interface Receipt<T> {
  readonly value: T
  readonly fetchedAt: string
  readonly durationMs: number
}

const MAX_ENTRIES = 32
const MAX_EXCERPTS = 512

/** Bounded turn-local requests. Failed and partial requests remain retryable. */
class Observations<T> {
  private readonly requests = new Map<string, Promise<Receipt<T>>>()

  async get(key: string, load: () => Promise<T>, keep: (value: T) => boolean, refresh = false) {
    const prior = this.requests.get(key)
    if (prior !== undefined && !refresh) return { ...await prior, reused: true }
    const started = performance.now()
    const pending = load().then(value => ({
      value, fetchedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - started),
    }))
    if (prior === undefined && this.requests.size === MAX_ENTRIES) {
      const first = this.requests.keys().next().value
      if (first !== undefined) this.requests.delete(first)
    }
    this.requests.set(key, pending)
    let cacheable = false
    try {
      const receipt = await pending
      cacheable = keep(receipt.value)
      return { ...receipt, reused: false }
    } finally {
      if (!cacheable && this.requests.get(key) === pending) this.requests.delete(key)
    }
  }
}

class TurnResearch {
  readonly searches = new Observations<WebSearchResult>()
  readonly pages = new Observations<WebFetchResult>()
  private readonly excerpts = new Map<string, string>()
  private readonly views = new Map<string, string>()
  private readonly images = new Set<string>()
  private readonly blockedImages = new Set<string>()

  admitImage(key: string): boolean {
    if (this.blockedImages.has(key)) return false
    if (this.images.size >= 3 || this.images.has(key)) return false
    this.images.add(key)
    return true
  }

  releaseImage(url: string, restricted: boolean): void {
    this.images.delete(url)
    if (restricted && this.blockedImages.size < MAX_ENTRIES) this.blockedImages.add(url)
  }

  seenExcerpt(fields: readonly (string | undefined)[], callId: string): string | undefined {
    return this.seen(this.excerpts, MAX_EXCERPTS, fields, callId)
  }

  seenView(fields: readonly string[], callId: string): string | undefined {
    return this.seen(this.views, MAX_ENTRIES, fields, callId)
  }

  private seen(map: Map<string, string>, limit: number, fields: readonly (string | undefined)[], callId: string) {
    const key = createHash('sha256').update(JSON.stringify(fields)).digest('hex')
    const previous = map.get(key)
    if (previous === undefined && map.size < limit) map.set(key, callId)
    return previous
  }
}

export type ResearchFor = (session: SessionId) => TurnResearch | undefined

export function researchTurns(ctx: Context, enabled: boolean): ResearchFor {
  const turns = new Map<SessionId, TurnResearch>()
  if (enabled) {
    ctx.on('session/event', (id, event) => {
      if (event.type === 'turn/start') turns.set(id, new TurnResearch())
      if (event.type === 'turn/end') turns.delete(id)
    })
  }
  return id => turns.get(id)
}

// Preserve signed query strings, path case and archive timestamps. Fragments
// alone do not affect the HTTP request.
export function requestKey(input: string): string {
  const url = URL.parse(input)
  return url === null ? input : url.href.split('#', 1)[0]!
}

export function researchNote(durationMs: number, reused: boolean, deadline?: number): string {
  const remaining = deadline === undefined ? '' : ` Research remaining: ${Math.max(0, deadline - Date.now())} ms.`
  return `\n[${reused ? 'Reused this turn’s observation.' : `Request took ${durationMs} ms.`}${remaining}]`
}
