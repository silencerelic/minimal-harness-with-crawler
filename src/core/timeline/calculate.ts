import type { Timeline, Coverage } from './normalize.ts'
import { iso, type TimeRange } from './time.ts'

/** All change intervals use (from, through]. */
function gaps(coverage: Coverage[], from: number, through: number) {
  const missing = []
  let cursor = from
  for (const span of coverage) {
    if (span.through <= cursor) continue
    if (span.from >= through) break
    if (span.from > cursor) missing.push({ from: iso(cursor), through: iso(span.from) })
    cursor = span.through
    if (cursor >= through) break
  }
  if (cursor < through) missing.push({ from: iso(cursor), through: iso(through) })
  return missing
}

function safe(value: number): number {
  if (!Number.isSafeInteger(value)) throw new Error('Count exceeds safe integer range')
  return value
}

function outside(range: TimeRange, from: number, through: number): boolean {
  return range.end <= from || range.start > through
}

function interval(timeline: Timeline, from: number, through: number) {
  const missingCoverage = gaps(timeline.coverage, from, through)
  const uncertainEvents: string[] = []
  const eventIds: string[] = []
  const conflicts = new Set(timeline.conflicts)
  const conflictingEvents: string[] = []
  let observedNet = 0
  for (const item of timeline.observations) {
    if (item.kind !== 'change') continue
    const id = item.id!
    if (conflicts.has(id)) {
      const reports = timeline.reportedTimes.get(id)!
      if (reports.some(range => !range || !outside(range, from, through))) conflictingEvents.push(id)
      continue
    }
    const range = item.range
    if (range && outside(range, from, through)) continue
    if (!range || range.start <= from || range.end > through) {
      uncertainEvents.push(id)
      continue
    }
    observedNet = safe(observedNet + item.value)
    eventIds.push(id)
  }
  const complete = !missingCoverage.length && !uncertainEvents.length && !conflictingEvents.length
  return { from: iso(from), through: iso(through), observedNet, eventIds, uncertainEvents, conflictingEvents, missingCoverage, complete }
}

// One gap list per direction is enough to seek the nearest usable baseline.
function missingEvidence(intervals: ReturnType<typeof interval>[], target?: number) {
  const missing = []
  if (target !== undefined) missing.push({ kind: 'historical_snapshot', at: iso(target) })
  const uncertain = new Set<string>()
  const conflicting = new Set<string>()
  for (const interval of intervals) {
    for (const gap of interval.missingCoverage) missing.push({ kind: 'event_history', ...gap })
    for (const id of interval.uncertainEvents) uncertain.add(id)
    for (const id of interval.conflictingEvents) conflicting.add(id)
  }
  for (const id of uncertain) missing.push({ kind: 'event_time', id })
  for (const id of conflicting) missing.push({ kind: 'conflicting_event', id })
  return missing
}

export function calculate(timeline: Timeline, target: number, from?: number) {
  if (from !== undefined) {
    if (from >= target) throw new Error('Interval start must precede target')
    const result = interval(timeline, from, target)
    return { ...result, missingEvidence: missingEvidence([result]), net: result.complete ? result.observedNet : null }
  }
  const values = new Set<number>()
  const paths = []
  let nearestBefore = -Infinity
  let nearestAfter = Infinity
  let before: ReturnType<typeof interval> | undefined
  let after: ReturnType<typeof interval> | undefined
  for (const item of timeline.observations) {
    if (item.kind !== 'snapshot') continue
    const range = item.range
    if (!range || range.precision === 'year' || range.precision === 'month') continue
    const at = range.end
    const changes = at === target ? undefined : interval(timeline, Math.min(at, target), Math.max(at, target))
    const direction = at === target ? 'direct' : at < target ? 'forward' : 'backward'
    if (at < target && at > nearestBefore) {
      nearestBefore = at
      before = changes
    }
    if (at > target && at < nearestAfter) {
      nearestAfter = at
      after = changes
    }
    let result: number | null = null
    if (!changes || changes.complete) {
      const net = changes?.observedNet ?? 0
      result = safe(item.value + (at < target ? net : -net))
      values.add(result)
    }
    paths.push({ baseline: item.value, at: iso(at), sources: item.provenance.map(entry => entry.source), direction, changes, result })
  }
  const [single] = values
  const conflict = values.size > 1 || (single !== undefined && single < 0)
  const total = conflict ? null : single ?? null
  const nearest = [before, after].filter(path => path !== undefined)
  return {
    missingEvidence: total === null ? missingEvidence(nearest, target) : [],
    target: iso(target), paths, conflict,
    total,
    missingSnapshot: !paths.length,
  }
}
