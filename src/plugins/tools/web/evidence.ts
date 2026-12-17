/** Extract conservative count candidates from one observation at a time. */
import { verificationPageReason } from '../../../core/extract/verification.ts'
import { isRecord } from '../../../core/util/guards.ts'
import type { CountReading } from './decision.ts'
import { calendarDay } from '../../../core/timeline/time.ts'
import { UNKNOWN, dateConfidence, type CountEvidence, type EvidenceRole } from '../../../core/timeline/evidence.ts'

interface Observation {
  readonly url: string
  readonly fetchedAt?: string | undefined
  readonly provider?: string | undefined
  readonly publishedAt?: string | undefined
  readonly updatedAt?: string | undefined
  readonly archivedAt?: string | undefined
  readonly dateLabel?: string | undefined
  readonly sourceType: 'search_snippet' | 'page'
  readonly text: string
  readonly title?: string | undefined
  readonly status?: number
  readonly truncated?: boolean
}

const MAX_RECORDS_PER_EXCERPT = 8
const METRIC_LABELS = {
  answer_count: ['回答总数', '回答数', '\\btotal answers\\b'],
  question_count: ['问题总数', '问题数', '\\btotal questions\\b'],
  article_count: ['文章总数', '文章数', '\\btotal articles\\b'],
  follower_count: ['粉丝总数', '粉丝数', '关注者总数', '\\btotal followers\\b'],
  event_count: ['事件总数', '事件数', '\\btotal events\\b'],
  subscriber_count: ['订阅者总数', '订阅数', '\\btotal subscribers\\b'],
  total_count: ['累计人数', '累计数量', '(?<![\\p{L}])总数', '\\b(?:closing count|total count)\\b'],
}
const METRICS = Object.keys(METRIC_LABELS)
const LABEL = new RegExp(Object.entries(METRIC_LABELS)
  .map(([metric, labels]) => `(?<${metric}>${labels.join('|')})`).join('|'), 'giu')
const NUMBER = /^[ \t]*(?:[:：=为][ \t]*)?(\d{1,3}(?:,\d{3})+|\d+)(?!\d|[,.\-/:]\d|[ \t]*[万亿年月日%％]|[a-z])/i
const AS_OF = /(?:截至到?|截止到?|\bas of)[ \t]*(\d{4})[ \t]*(?:年|[-/.])[ \t]*(\d{1,2})[ \t]*(?:月|[-/.])[ \t]*(\d{1,2})日?[ \t]*[,，:：]?[ \t]*/i
const CLAUSE_BOUNDARY = /[。！!？?；;\r\n]/
const SUBJECT_RELATION = /^([\p{Script=Han}]{1,40}?)的$|^([\p{L}][\p{L}\p{M}\d .&'-]{0,79})(?:['’]s|[:：])$/u

/** Use only the subject explicitly attached to the count within this clause. */
function subjectOf(prefix: string): string | undefined {
  const match = SUBJECT_RELATION.exec(prefix.trim())
  return (match?.[1] ?? match?.[2])?.trim()
}

function evidenceRole(input: Observation): EvidenceRole {
  if (input.status !== undefined && (input.status < 200 || input.status >= 300)) return 'http_error'
  if (verificationPageReason(input.title ?? '', input.text)) return 'verification'
  if (/"archived_snapshots"\s*:|^\s*\[\s*\[\s*"urlkey"\s*,\s*"timestamp"/i.test(input.text)) return 'archive_index'
  const url = URL.parse(input.url)
  if (url && ['page', 'offset', 'limit', 'cursor', 'per_page'].some(key => url.searchParams.has(key))) return 'paginated'
  return 'source'
}

function countValue(raw: unknown): number | typeof UNKNOWN {
  const value = typeof raw === 'string' && /^(?:\d{1,3}(?:,\d{3})+|\d+)$/.test(raw)
    ? Number(raw.replaceAll(',', '')) : raw
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : UNKNOWN
}

/** List entries may carry counts for other subjects. Never sum or promote them. */
function* candidates({ text, truncated }: Observation) {
  if (/^\s*(?:\{|\[)/.test(text)) {
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      // A truncated structured response cannot establish the scope of a field.
      if (/^\s*(?:\{|\[\s*(?:\{|\[))/.test(text)) return
    }
    if (isRecord(data)) {
      const name = Object.hasOwn(data, 'name') && typeof data.name === 'string' ? data.name.trim() : ''
      const subject = name && name.length <= 80 && !/[\r\n]/.test(name) ? name : undefined
      for (const metric of METRICS) {
        if (Object.hasOwn(data, metric)) yield { metric, value: countValue(data[metric]), effectiveAt: UNKNOWN, subject }
      }
    }
    if (data !== undefined) return
  }

  for (const match of text.matchAll(LABEL)) {
    const metric = METRICS.find(key => match.groups?.[key] !== undefined)!
    const after = text.slice(match.index + match[0].length)
    const parsed = NUMBER.exec(after)
    const number = truncated && parsed?.[0].length === after.length ? null : parsed
    const start = Math.max(0, match.index - 160)
    const prefix = text.slice(start, match.index)
    const parts = prefix.split(CLAUSE_BOUNDARY)
    const clause = parts.at(-1)!
    const date = AS_OF.exec(clause)
    // A date can introduce the clause or directly precede the count. Do not
    // skip intervening text unless it explicitly labels the subject.
    const beforeDate = date ? clause.slice(0, date.index).trim() : ''
    const afterDate = date ? clause.slice(date.index + date[0].length).trim() : ''
    const completeClause = parts.length > 1 || start === 0
    let subject: string | undefined
    if (completeClause) {
      if (!date) subject = subjectOf(clause)
      else if (!beforeDate) subject = subjectOf(afterDate)
      else if (!afterDate) subject = subjectOf(beforeDate.replace(/[,，]$/, ''))
    }
    const dated = date && (!afterDate || (!beforeDate && subject))
    const effectiveAt = dated ? calendarDay(date[1]!, date[2]!, date[3]!) : undefined
    const excerpt = (dated ? clause.slice(date.index) : '') + match[0] + (number?.[0] ?? '')
    yield {
      metric, value: countValue(number?.[1]), effectiveAt: effectiveAt || UNKNOWN, subject, excerpt: excerpt.slice(0, 100),
      position: match.index,
    }
  }
}

/** Mark calendar matches first. Subject identity and coverage still require verification. */
export function countEvidence(
  days: readonly string[], input: Observation, readings?: CountReading[], positions?: number[],
): string[] {
  const role = evidenceRole(input)
  const fields = {
    kind: 'snapshot',
    source: input.url || UNKNOWN,
    fetchedAt: input.fetchedAt || UNKNOWN,
    publishedAt: input.publishedAt || UNKNOWN,
    ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
    ...(input.archivedAt ? { archivedAt: input.archivedAt } : {}),
    dateLabel: input.dateLabel || UNKNOWN,
    provider: input.provider || UNKNOWN,
    sourceType: input.sourceType,
    evidenceRole: role,
  } as const
  type Match = { reading?: CountReading; position?: number }
  const sameDay = new Map<string, Match>()
  const other = new Map<string, Match>()
  if (role === 'source' || role === 'paginated') {
    for (const item of candidates(input)) {
      const { position, ...record } = item
      const comparable = days.length > 0 && record.effectiveAt !== UNKNOWN && record.value !== UNKNOWN
      const aligned = comparable && days.includes(record.effectiveAt)
      const bucket = aligned ? sameDay : other
      if (bucket.size > MAX_RECORDS_PER_EXCERPT) continue
      const match = aligned ? 'same_day' : comparable ? 'other_day' : UNKNOWN
      const evidence: CountEvidence = {
        ...fields, metric: record.metric, value: record.value, effectiveAt: record.effectiveAt,
        subject: record.subject ?? UNKNOWN, dateConfidence: dateConfidence(record.effectiveAt), match,
        ...('excerpt' in record && record.excerpt !== undefined ? { excerpt: record.excerpt } : {}),
      }
      const key = JSON.stringify(evidence)
      if (bucket.has(key)) continue
      const result: Match = {}
      if (typeof record.value === 'number') {
        result.reading = {
          ...(record.subject === undefined ? {} : { subject: record.subject }),
          metric: evidence.metric, value: record.value, effectiveAt: evidence.effectiveAt, source: evidence.source,
        }
        if (position !== undefined) result.position = position
      }
      bucket.set(key, result)
    }
  }
  const records = [...sameDay, ...other]
  if (!records.length && role !== 'source') {
    const unavailable: CountEvidence = {
      ...fields, subject: UNKNOWN, metric: UNKNOWN, value: UNKNOWN, effectiveAt: UNKNOWN, match: UNKNOWN, dateConfidence: UNKNOWN,
    }
    records.push([JSON.stringify(unavailable), {}])
  }
  const lines = records.slice(0, MAX_RECORDS_PER_EXCERPT).map(([record, { reading, position }]) => {
    if (reading) readings?.push(reading)
    if (position !== undefined) positions?.push(position)
    return `Count evidence: ${record}`
  })
  if (records.length > lines.length) lines.push('[Count evidence truncated. Check the source text for additional candidates.]')
  return lines
}
