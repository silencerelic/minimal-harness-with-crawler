/** Inclusive timestamp bounds. A day represents the entire local calendar day. */
export interface TimeRange {
  start: number
  end: number
  precision: 'year' | 'month' | 'day' | 'instant'
}

const DAY = 86_400_000

export function calendarDay(year: string, month: string, day: string): string | undefined {
  const iso = [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-')
  const date = new Date(iso)
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso) ? iso : undefined
}

export function offsetMinutes(zone: string): number {
  if (zone === 'Z') return 0
  if (!/^[+-](?:0\d|1[0-4]):[0-5]\d$/.test(zone)) throw new Error('Expected Z or a UTC offset such as +08:00')
  const minutes = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4))
  if (minutes > 840) throw new Error('UTC offset exceeds 14 hours')
  return zone.startsWith('-') ? -minutes : minutes
}

/** Parse only explicit calendar precision or an instant with a zone. */
export function timeRange(raw: string, offset: number): TimeRange {
  const calendar = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(raw)
  const instant = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/.exec(raw)
  const parts = calendar ?? instant
  if (!parts) throw new Error('Expected ISO year, month, date or timestamp with zone')
  const day = calendarDay(parts[1]!, parts[2] ?? '01', parts[3] ?? '01')
  if (!day) throw new Error('Invalid calendar date')
  if (instant) {
    offsetMinutes(instant[4]!)
    const start = Date.parse(raw)
    if (!Number.isFinite(start)) throw new Error('Invalid instant')
    return { start, end: start, precision: 'instant' }
  }
  const start = Date.parse(day) - offset * 60_000
  if (parts[3]) return { start, end: start + DAY - 1, precision: 'day' }
  const next = new Date(day)
  next.setUTCMonth(next.getUTCMonth() + (parts[2] ? 1 : 12))
  return { start, end: next.getTime() - offset * 60_000 - 1, precision: parts[2] ? 'month' : 'year' }
}

export function boundary(raw: string, offset: number): number {
  const range = timeRange(raw, offset)
  if (range.precision === 'month' || range.precision === 'year') throw new Error('Boundary needs a full date or zoned instant')
  return range.end
}

export function iso(time: number): string {
  return new Date(time).toISOString()
}
