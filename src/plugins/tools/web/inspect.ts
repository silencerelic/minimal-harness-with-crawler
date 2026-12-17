import { HarnessError } from '../../../core/error/index.ts'
import { calendarDay, timeRange } from '../../../core/timeline/time.ts'
import { isRecord } from '../../../core/util/guards.ts'
import { omitOpaque } from './document.ts'

const pointerDescription = 'RFC 6901 JSON Pointer. An empty string refers to the root.'
const pointerSchema = { type: 'string', description: pointerDescription }
const datePattern = /^(\d{4})(?:([-/.])(\d{1,2})\2(\d{1,2})|年\s*(\d{1,2})月\s*(\d{1,2})日)$/
const MAX_ROWS = 1_000

export const inspectSchema = {
  type: 'object',
  description: 'Inspect a source record, compare numeric values in a received array, or count observed rows in a calendar interval.',
  properties: {
    mode: { type: 'string', enum: ['fields', 'maximum', 'minimum', 'dates'] },
    path: pointerSchema,
    fields: { type: 'array', items: pointerSchema, description: 'Field pointers relative to each selected record.' },
    where: { type: 'object', description: 'Exact scalar field matches, keyed by pointer relative to each record.' },
    metric: { ...pointerSchema, description: 'Numeric field for comparison or date field for interval inspection.' },
    identity: { ...pointerSchema, description: 'Stable item ID field for interval deduplication.' },
    from: { type: 'string', description: 'Inclusive start in YYYY-MM-DD.' },
    through: { type: 'string', description: 'Inclusive end in YYYY-MM-DD.' },
  },
  required: ['mode', 'path'],
  additionalProperties: false,
}

function invalid(detail: string): never {
  throw new HarnessError(detail, 'TOOL_INVALID_ARGS')
}

function pointer(value: unknown): string {
  if (typeof value !== 'string' || value.length > 240
    || value !== '' && (!value.startsWith('/') || /~(?![01])/.test(value))) {
    return invalid('Expected a valid JSON Pointer of at most 240 characters')
  }
  return value
}

function at(value: unknown, path: string): unknown {
  if (!path) return value
  for (const segment of path.slice(1).split('/')) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(value) && /^(?:0|[1-9]\d*)$/.test(key)) value = value[Number(key)]
    else if (isRecord(value) && Object.hasOwn(value, key)) value = value[key]
    else return undefined
  }
  return value
}

function scalar(value: unknown): value is string | number | boolean | null {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

function day(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const label = value.trim()
  const m = datePattern.exec(label)
  if (m !== null) return calendarDay(m[1]!, (m[3] ?? m[5])!, (m[4] ?? m[6])!)
  if (!label.includes('T')) return undefined
  try {
    return timeRange(label, 0).precision === 'instant' ? label.slice(0, 10) : undefined
  } catch {
    return undefined
  }
}

function fieldValue(value: unknown): unknown {
  if (typeof value === 'string') {
    const rendered = omitOpaque(value)
    return rendered.length > 280 ? `${rendered.slice(0, 280)} […]` : rendered
  }
  return scalar(value) ? value : '[missing or structured field]'
}

/** All comparisons are scoped to the data actually received from this source. */
export function inspectRecords(data: unknown, args: unknown, incomplete: boolean) {
  if (!isRecord(args) || !Object.hasOwn(args, 'mode') || !Object.hasOwn(args, 'path')) {
    return invalid('inspect requires mode and path')
  }
  if (Object.keys(args).some(key => !Object.hasOwn(inspectSchema.properties, key))) {
    return invalid('Unknown inspect option')
  }
  const path = pointer(args.path)
  const fields = args.fields === undefined ? [] : args.fields
  if (!Array.isArray(fields) || fields.length > 12) return invalid('inspect.fields accepts at most 12 field pointers')
  const selected = fields.map(pointer)
  const where = args.where === undefined ? {} : args.where
  if (!isRecord(where) || Object.keys(where).length > 8) return invalid('inspect.where accepts at most 8 exact field matches')
  const predicates = Object.entries(where).map(([key, value]) => {
    if (!scalar(value) || typeof value === 'string' && value.length > 200
      || typeof value === 'number' && !Number.isFinite(value)) return invalid('Expected an exact scalar field match')
    return { field: pointer(key), value }
  })
  const source = at(data, path)
  if (!Array.isArray(source) && !isRecord(source)) return { path, status: 'record_or_array_unavailable' }
  const scope = { path, scope: 'received_records', sourceIncomplete: incomplete, overallCoverage: 'unverified' }
  const rows = (Array.isArray(source) ? source.slice(0, MAX_ROWS) : [source]).flatMap((row: unknown, index: number) =>
    predicates.every(({ field, value }) => at(row, field) === value) ? [{
      path: Array.isArray(source) ? `${path}/${index}` : path,
      value: row,
    }] : [])
  const summary = { ...scope, matched: rows.length, scanTruncated: Array.isArray(source) && source.length > MAX_ROWS }
  const show = (row: typeof rows[number]) => ({
    path: row.path, fields: Object.fromEntries(selected.map(field => [field, fieldValue(at(row.value, field))])),
  })
  switch (args.mode) {
    case 'fields':
      if (!selected.length) return invalid('fields mode requires field pointers')
      return { ...summary, records: rows.slice(0, 12).map(show), omittedMatches: Math.max(0, rows.length - 12) }
    case 'maximum':
    case 'minimum': {
      const field = pointer(args.metric)
      const compare = args.mode === 'maximum' ? Math.max : Math.min
      const numeric = rows.flatMap(row => {
        const value = at(row.value, field)
        return typeof value === 'number' && Number.isFinite(value) ? [{ row, value }] : []
      })
      const observed = numeric.length ? compare(...numeric.map(item => item.value)) : undefined
      const ties = numeric.filter(item => item.value === observed)
      return { ...summary, metric: field, compared: numeric.length, missing: rows.length - numeric.length,
        observed: observed ?? 'unknown', ties: ties.length, records: ties.slice(0, 12).map(item => show(item.row)) }
    }
    case 'dates': {
      const field = pointer(args.metric)
      const identity = pointer(args.identity)
      const from = typeof args.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.from) ? day(args.from) : undefined
      const through = typeof args.through === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.through) ? day(args.through) : undefined
      if (from === undefined || through === undefined || from > through) return invalid('Expected an ordered calendar interval')
      const dates = new Map<string | number, Set<string>>()
      let missing = 0
      for (const { value } of rows) {
        const when = day(at(value, field))
        const id = at(value, identity)
        if (when === undefined || !(typeof id === 'number' && Number.isFinite(id) || typeof id === 'string' && id)) {
          missing++
          continue
        }
        const days = dates.get(id) ?? new Set<string>()
        days.add(when)
        dates.set(id, days)
      }
      const seen = [...dates.values()].flatMap(days => [...days]).sort()
      const conflicts = [...dates.values()].filter(days => days.size > 1
        && [...days].some(when => when >= from && when <= through)).length
      const count = [...dates.values()].filter(days => days.size === 1
        && [...days].some(when => when >= from && when <= through)).length
      return { ...summary, from, through, dateBasis: 'as_written_at_source', observedCount: count, missing, conflicts,
        earliestObserved: seen[0] ?? 'unknown', latestObserved: seen.at(-1) ?? 'unknown',
        observationsOnOrBeforeStart: seen.some(when => when <= from),
        observationsOnOrAfterEnd: seen.some(when => when >= through) }
    }
    default: return invalid('Unknown inspect mode')
  }
}
