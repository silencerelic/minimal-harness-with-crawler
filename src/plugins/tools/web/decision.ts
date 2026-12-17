import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '../../../core/session/index.ts'
import { canonicalizeUrl } from '../../../core/util/url.ts'
import { UNKNOWN, type CountEvidence } from '../../../core/timeline/evidence.ts'

export interface CountReading extends Pick<CountEvidence, 'metric' | 'effectiveAt' | 'source'> {
  readonly subject?: string
  readonly value: number
}

interface SubjectCounts {
  readonly subject: string
  readonly source: string
  readonly metrics: Map<string, Map<string, Set<number>>>
}

const MAX_SUMMARIES = 6
const MAX_VALUES = 6

/** Summarize explicitly attributed readings from each source separately. */
export class CountReview {
  private readonly subjects = new Map<string, SubjectCounts>()
  private readonly sent = new Map<string, string>()

  add({ subject, metric, effectiveAt, value, source: url }: CountReading): void {
    if (!subject) return
    const source = canonicalizeUrl(url)
    if (!source) return

    // A shared name does not establish that two sources describe the same entity.
    const key = JSON.stringify([source, subject])
    let group = this.subjects.get(key)
    if (!group) {
      group = { subject, source, metrics: new Map() }
      this.subjects.set(key, group)
    }
    const dates = group.metrics.get(metric) ?? new Map<string, Set<number>>()
    const values = dates.get(effectiveAt) ?? new Set<number>()
    values.add(value)
    dates.set(effectiveAt, values)
    group.metrics.set(metric, dates)
  }

  render(day: string, changesOnly = false): string {
    const lines: string[] = []
    let truncated = false
    for (const { subject, source, metrics } of this.subjects.values()) {
      for (const [metric, dates] of metrics) {
        const dated = [...dates.keys()].filter(date => date !== UNKNOWN).sort()
        const days = [day, dated.findLast(date => date < day), dated.find(date => date > day), UNKNOWN]
        const observations = days.flatMap(date => {
          const values = date && dates.get(date)
          if (!values) return []
          return [{ effectiveAt: date, values: [...values].slice(0, MAX_VALUES),
            conflict: values.size > 1, ...(values.size > MAX_VALUES ? { truncated: true } : {}) }]
        })
        const line = JSON.stringify({ subject, metric, source, observations })
        const key = JSON.stringify([day, source, subject, metric])
        if (changesOnly && this.sent.get(key) === line) continue
        if (lines.length === MAX_SUMMARIES) {
          truncated = true
          break
        }
        lines.push(line)
        if (changesOnly) this.sent.set(key, line)
      }
      if (truncated) break
    }
    if (!lines.length) return ''
    if (truncated) lines.push('[Review truncated. Consult individual Count evidence records.]')
    return `\nCount review (${changesOnly ? 'changed groups, ' : ''}explicit source attribution, cutoff ${day}):\n` + lines.join('\n')
  }
}

/** Merge only readings emitted by the tools and clear them at turn end. */
export function createReviews(ctx: Context) {
  const turns = new Map<SessionId, CountReview>()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') turns.set(session, new CountReview())
    if (event.type === 'turn/end') turns.delete(session)
  })
  return (session: SessionId, days: readonly string[] | undefined, readings: CountReading[]): string => {
    if (days?.length !== 1) return ''
    const review = turns.get(session) ?? new CountReview()
    for (const reading of readings) review.add(reading)
    return review.render(days[0]!, true)
  }
}
