import { isRecord } from '../util/guards.ts'
import { UNKNOWN, countMatches, dateConfidence, evidenceLabels, evidenceRoles } from './evidence.ts'
import { boundary, iso, offsetMinutes, timeRange, type TimeRange } from './time.ts'

interface Observation {
  provenance: ReturnType<typeof provenance>[]
  at?: string
  range?: ReturnType<typeof timeRange>
  value: number
  id?: string
  kind: 'change' | 'snapshot'
}

export interface Coverage {
  from: number
  through: number
  provenance: ReturnType<typeof provenance>
}

export function field(row: Record<string, unknown>, key: string): string {
  const text = row[key]
  if (typeof text !== 'string' || !text.trim()) throw new Error(`Expected nonempty ${key}`)
  if (text.trim().toLowerCase() === UNKNOWN && ['subject', 'metric', 'source', 'id'].includes(key)) {
    throw new Error(`Expected identifiable ${key}`)
  }
  return text.trim()
}

function integer(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) throw new Error('Expected safe integer value')
  return raw
}

const common = ['kind', 'subject', 'metric', 'source', 'evidenceRole', 'excerpt', ...evidenceLabels]
const allowed = {
  change: new Set([...common, 'eventAt', 'id', 'value', 'dateConfidence']),
  snapshot: new Set([...common, 'effectiveAt', 'value', 'dateConfidence', 'match']),
  coverage: new Set([...common, 'from', 'through']),
}

function provenance(row: Record<string, unknown>, source: string, at?: string) {
  const labels: Record<string, string> = {}
  for (const key of [...evidenceLabels, 'excerpt']) {
    if (row[key] !== undefined) labels[key] = field(row, key)
  }
  const role = row.evidenceRole ?? UNKNOWN
  if (!evidenceRoles.some(value => value === role)) throw new Error('Unknown evidenceRole')
  if (role === 'http_error' || role === 'verification' || role === 'archive_index') {
    throw new Error('This evidenceRole cannot support a timeline record')
  }
  if (row.match !== undefined && !countMatches.some(value => value === row.match)) throw new Error('Unknown match')
  if (row.kind === 'coverage') return { source, ...labels, evidenceRole: role }
  const confidence = dateConfidence(at ?? UNKNOWN)
  if (row.dateConfidence !== undefined && row.dateConfidence !== confidence) {
    throw new Error('dateConfidence must agree with the reported effective or event time')
  }
  return {
    source, ...labels, evidenceRole: role, dateConfidence: confidence,
    ...(at === undefined ? {} : { reportedAt: at }),
    reportedValue: integer(row.value),
  }
}

/** One input describes exactly one subject, metric and unit. */
export function normalize(args: Record<string, unknown>, limit: number) {
  const subject = field(args, 'subject')
  const metric = field(args, 'metric')
  const zone = args.zone === undefined ? 'Z' : field(args, 'zone')
  const offset = offsetMinutes(zone)
  if (!Array.isArray(args.records) || args.records.length > limit) throw new Error(`Expected at most ${limit} records`)
  const observations: Observation[] = []
  const coverage: Coverage[] = []
  const changes = new Map<string, Observation>()
  const reportedTimes = new Map<string, (TimeRange | undefined)[]>()
  const conflicts = new Set<string>()
  for (const row of args.records) {
    if (!isRecord(row)) throw new Error('Expected a timeline record')
    if (row.subject !== undefined && row.subject !== subject || row.metric !== undefined && row.metric !== metric) {
      throw new Error('Mixed subjects or metrics')
    }
    if (row.kind !== 'coverage' && row.kind !== 'change' && row.kind !== 'snapshot') throw new Error('Unknown record kind')
    for (const key of Object.keys(row)) {
      if (!allowed[row.kind].has(key)) throw new Error(`Unexpected ${row.kind} field: ${key}`)
    }
    const source = field(row, 'source')
    if (row.kind === 'coverage') {
      const from = boundary(field(row, 'from'), offset)
      const through = boundary(field(row, 'through'), offset)
      if (through <= from) throw new Error('Coverage must advance in time')
      coverage.push({ from, through, provenance: provenance(row, source) })
      continue
    }
    const value = integer(row.value)
    if (row.kind === 'snapshot' && value < 0) throw new Error('Negative snapshot')
    const key = row.kind === 'change' ? 'eventAt' : 'effectiveAt'
    const at = row[key] === undefined ? undefined : field(row, key)
    const evidence = provenance(row, source, at)
    const entry: Observation = { kind: row.kind, value, provenance: [evidence] }
    if (at !== undefined && at !== UNKNOWN) {
      entry.at = at
      entry.range = timeRange(at, offset)
    }
    if (row.kind === 'change') {
      const id = field(row, 'id')
      entry.id = id
      const ranges = reportedTimes.get(id) ?? []
      ranges.push(entry.range)
      reportedTimes.set(id, ranges)
      const existing = changes.get(id)
      if (existing) {
        existing.provenance.push(evidence)
        if (existing.value !== value) conflicts.add(id)
        if (entry.range && existing.range) {
          const a = existing.range
          const b = entry.range
          if (b.start > a.end || a.start > b.end) conflicts.add(id)
        }
        if (entry.range && (!existing.range || entry.range.end - entry.range.start < existing.range.end - existing.range.start)) {
          existing.range = entry.range
          existing.at = entry.at!
        }
        continue
      }
      changes.set(id, entry)
    }
    observations.push(entry)
  }
  observations.sort((a, b) => (a.range?.start ?? Infinity) - (b.range?.start ?? Infinity))
  coverage.sort((a, b) => a.from - b.from)
  return { subject, metric, zone, offset, observations, coverage, conflicts: [...conflicts], reportedTimes }
}

export type Timeline = ReturnType<typeof normalize>

export function describe(timeline: Timeline) {
  const { subject, metric, zone, observations, coverage, conflicts } = timeline
  return {
    subject, metric, zone, conflicts,
    records: observations.map(({ range, at, ...item }) => ({
      ...item, [item.kind === 'change' ? 'eventAt' : 'effectiveAt']: at ?? UNKNOWN,
      dateConfidence: dateConfidence(at ?? UNKNOWN),
      timeRange: range ? { start: iso(range.start), end: iso(range.end), precision: range.precision } : null,
    })),
    coverage: coverage.map(({ from, through, ...evidence }) => ({ ...evidence, from: iso(from), through: iso(through) })),
  }
}
