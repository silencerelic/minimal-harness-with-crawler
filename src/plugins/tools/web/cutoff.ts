import { calendarDay } from '../../../core/timeline/time.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '../../../core/system-prompt/index.ts'

/** Keep evidence extraction and prompt selection scoped to the same turn. */
function isHistoricalCount(question: string): boolean {
  return /(?:截至|截止|直至|\bas\s+of\b|\bby\s+\d{4}\b)/i.test(question)
    && /(?:累计|共计|总数|总计|次数|数量|回答数|问题数|文章数|事件数|粉丝数|订阅数|多少|几[个次条人]|\b(?:total|count|how many|cumulative)\b)/i.test(question)
}

/** Undefined disables evidence extraction. An empty list leaves the cutoff unresolved. */
export function cutoffDays(question = ''): string[] | undefined {
  if (!isHistoricalCount(question)) return undefined
  const days = new Set<string>()
  const dates = question.matchAll(/(?:截至到?|截止到?|直至|\bas\s+of\b|\bby\b)\s*(\d{4})\s*(?:年|[-/.])\s*(\d{1,2})\s*(?:月|[-/.])\s*(\d{1,2})(?!\d)\s*日?/gi)
  for (const match of dates) {
    const day = calendarDay(match[1]!, match[2]!, match[3]!)
    if (day) days.add(day)
  }
  return [...days]
}

/** Build a search plan from the original question, never from a tool result. */
export function cutoffGuidance(question: string): string {
  const days = cutoffDays(question)
  if (!days) return ''
  const anchors = days.map(day => {
    const date = new Date(day)
    date.setUTCDate(date.getUTCDate() + 1)
    return `${day} (next day ${date.toISOString().slice(0, 10)})`
  })
  return [
    anchors.length ? `Requested calendar dates: ${anchors.join(', ')}. Interpret them in the relevant time zone.` : '',
    'Check whether the evidence dates the value for the same subject, metric and unit. Keep unsupported dates unknown.',
    'Dated snapshots and complete records of intervening changes can support a cutoff value. Missing coverage limits what can be calculated or bounded.',
    'If a relevant exact reading stands out and its date is unverified, preserve the observed precision and qualify the date when the format permits.',
  ].filter(Boolean).join(' ')
}

/** Reuse the same policy during research and tool-free finalization. */
export function applyHistoricalCountGuidance(ctx: Context): void {
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool-web/historical-count',
    order: 111,
    text: ({ question }) => question === undefined ? '' : cutoffGuidance(question),
  }))
}
