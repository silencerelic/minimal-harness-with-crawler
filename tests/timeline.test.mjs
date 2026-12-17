import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '../lib/core/session/index.js'
import { createToolResultMessage } from '../lib/core/llm/index.js'
import TimelineService from '#core/timeline'
import ToolsService from '#core/tools'
import * as timelineTools from '#plugin/tool-timeline'
import { normalize } from '../lib/core/timeline/normalize.js'
import { calculate } from '../lib/core/timeline/calculate.js'

test('timeline normalizes dates, deduplicates changes and reports conflicts', () => {
  const timeline = normalize({ subject: 'A', metric: 'answers', zone: '+08:00', records: [
    { kind: 'snapshot', effectiveAt: '2025-01-01', value: 100, source: 'a' },
    { kind: 'change', id: 'x', eventAt: '2025-01-02', value: 3, source: 'a' },
    { kind: 'change', id: 'x', eventAt: '2025-01-02', value: 3, source: 'b' },
    { kind: 'change', id: 'y', eventAt: '2025-01-03', value: -1, source: 'c' },
    { kind: 'coverage', from: '2025-01-01', through: '2025-01-04', source: 'd' },
  ] }, 20)
  assert.equal(timeline.observations.filter(row => row.kind === 'change').length, 2)
  const result = calculate(timeline, Date.parse('2025-01-04T15:59:59.999Z'))
  assert.equal(result.total, 102)
  assert.deepEqual(result.paths[0].changes.eventIds, ['x', 'y'])
  assert.equal(timeline.observations[1].provenance.length, 2)
})

test('calculate_changes returns a conditional exact result and missing coverage', () => {
  const timeline = normalize({ subject: 'A', metric: 'answers', records: [
    { kind: 'snapshot', effectiveAt: '2025-01-01', value: 100, source: 'a' },
    { kind: 'change', id: 'x', eventAt: '2025-01-02', value: 3, source: 'a' },
    { kind: 'coverage', from: '2025-01-01', through: '2025-01-04', source: 'a' },
  ] }, 20)
  const result = calculate(timeline, Date.parse('2025-01-03T23:59:59.999Z'))
  assert.equal(result.total, 103)
  assert.equal(result.paths[0].result, 103)
  const incomplete = normalize({ subject: 'A', metric: 'answers', records: [
    { kind: 'snapshot', effectiveAt: '2025-01-01', value: 100, source: 'a' },
    { kind: 'change', id: 'x', eventAt: 'unknown', value: 3, source: 'a' },
  ] }, 20)
  assert.equal(calculate(incomplete, Date.parse('2025-01-03T23:59:59.999Z')).total, null)
})

const snapshot = (effectiveAt, value) => ({ kind: 'snapshot', source: 'register', effectiveAt, value })
const change = (id, eventAt, value) => ({ kind: 'change', source: 'log', id, eventAt, value })
const coverage = (from, through) => ({ kind: 'coverage', source: 'ledger', from, through })
const request = (records, extra = {}) => ({
  subject: 'Workshop', metric: 'published books', zone: '+08:00', target: '2024-02-29', records, ...extra,
})

async function setup(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(ToolsService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(TimelineService)
  await ctx.plugin(timelineTools)
  return ctx
}

test('registered tools reconcile earlier and later snapshots across leap day, deduplication and removals', async t => {
  const ctx = await setup(t)
  const records = [
    snapshot('2024-02-28', 1200), snapshot('2024-03-02', 1218),
    change('a', '2024-02-29', 8), change('b', '2024-03-01', 12),
    change('c', '2024-03-02', -2), coverage('2024-02-28', '2024-03-02'),
  ]
  const [built, calculated] = await ctx.tools.execute([
    { id: 'one', name: 'build_timeline', args: { subject: 'Workshop', metric: 'books', records } },
    { id: 'two', name: 'calculate_changes', args: request(records) },
  ], { agent: {} })
  assert.equal(built.isError, false)
  assert.equal(calculated.isError, false)
  const result = JSON.parse(calculated.content[0].text).calculation
  assert.equal(result.total, 1208)
  assert.deepEqual(result.paths.map(p => [p.direction, p.result]), [['forward', 1208], ['backward', 1208]])
  const inconsistent = ctx.timeline.calculate(request([...records, snapshot('2024-02-29', 1209)])).calculation
  assert.equal(inconsistent.conflict, true)
  assert.equal(inconsistent.total, null)
})

test('event windows respect local midnight, simultaneous IDs and source-backed empty periods', async t => {
  const ctx = await setup(t)
  const args = request([
    coverage('2024-02-28', '2024-02-29'),
    change('prior', '2024-02-28T15:59:59.999Z', 9),
    change('a', '2024-02-28T16:00:00Z', 1),
    change('b', '2024-02-29T00:00:00+08:00', 1),
    change('next', '2024-03-01', 8),
  ], { from: '2024-02-28' })
  const { calculation } = ctx.timeline.calculate(args)
  assert.equal(calculation.net, 2)
  assert.deepEqual(calculation.eventIds, ['a', 'b'])
  assert.equal(ctx.timeline.calculate({ ...args, records: [args.records[0]] }).calculation.net, 0)
  assert.equal(ctx.timeline.calculate({ ...args, records: [] }).calculation.net, null)
})

test('partial dates, uncertain times and conflicting IDs stay visible alongside missing coverage', async t => {
  const ctx = await setup(t)
  const records = [
    snapshot('2024-02-24', 15), change('a', '2024-02', 5),
    change('b', '2024-02-25', 1), change('b', '2024-02-26', 1),
    coverage('2024-02-24', '2024-02-25'), coverage('2024-02-27', '2024-03-01'),
  ]
  const result = ctx.timeline.calculate(request(records))
  assert.equal(result.calculation.total, null)
  assert.deepEqual(result.conflicts, ['b'])
  assert.deepEqual(result.calculation.paths[0].changes.uncertainEvents, ['a'])
  assert.deepEqual(result.calculation.paths[0].changes.missingCoverage, [
    { from: '2024-02-25T15:59:59.999Z', through: '2024-02-27T15:59:59.999Z' },
  ])
  assert.equal(result.records[0].timeRange.precision, 'month')
})

test('retrieval, publication, archive and update metadata cannot date a cumulative snapshot', async t => {
  const ctx = await setup(t)
  const result = ctx.timeline.calculate(request([{
    kind: 'snapshot', value: 417, source: 'profile', fetchedAt: '2024-03-01', publishedAt: '2024-02-29',
    archivedAt: '2024-03-02', updatedAt: '2024-02-28', timeSource: 'metadata',
  }]))
  assert.equal(result.calculation.total, null)
  assert.equal(result.calculation.missingSnapshot, true)
  assert.equal(result.records[0].timeRange, null)
  assert.equal(result.records[0].provenance[0].archivedAt, '2024-03-02')
})

test('invalid dates, offsets, fractional changes and cross-subject records are rejected', async t => {
  const ctx = await setup(t)
  for (const row of [
    snapshot('2023-02-29', 1), change('x', '2024-02', 1.5),
    { ...snapshot('2024', 2), subject: 'Someone else' }, { ...change('x', '2024', 1), metric: 'people' },
    { ...change('x', '2024', 1), effectiveAt: '2024-01-01' },
  ]) assert.throws(() => ctx.timeline.calculate(request([row])))
  assert.throws(() => ctx.timeline.calculate(request([], { zone: '+14:01' })))
  assert.throws(() => ctx.timeline.calculate(request([], { target: '2024-02' })))
})

test('staff changes exclude disputed amounts and expose only the nearest gaps per direction', async t => {
  const ctx = await setup(t)
  const records = [
    snapshot('2024-02-01', 10), snapshot('2024-02-28', 11), snapshot('2024-03-01', 12),
    change('hire', '2024-02-29', 2), change('hire', '2024-02-29', 3), change('exit', 'unknown', -1),
  ]
  const { calculation } = ctx.timeline.calculate(request(records, { metric: 'employees' }))
  assert.equal(calculation.paths[1].changes.observedNet, 0)
  assert.equal(calculation.total, null)
  assert.deepEqual(calculation.missingEvidence.map(e => e.kind),
    ['historical_snapshot', 'event_history', 'event_history', 'event_time', 'conflicting_event'])
  assert.throws(() => ctx.timeline.calculate(request([{ ...coverage('2024-02-28', '2024-03-01'), source: 'unknown' }])))
})

test('only conflicts that could affect the selected interval prevent reconciliation', async t => {
  const ctx = await setup(t)
  const window = { from: '2024-02-28' }
  const records = [
    coverage('2024-02-28', '2024-02-29'), change('verified', '2024-02-29', 2),
    change('disputed', '2024-02-27', 4), change('disputed', '2024-03-01', 5),
  ]
  const outside = ctx.timeline.calculate(request(records, window))
  assert.deepEqual(outside.conflicts, ['disputed'])
  assert.equal(outside.calculation.net, 2)
  assert.deepEqual(outside.calculation.missingEvidence, [])
  for (const at of ['2024-02-29', 'unknown']) {
    const { calculation } = ctx.timeline.calculate(request([...records, change('disputed', at, 4)], window))
    assert.equal(calculation.net, null)
    assert.deepEqual(calculation.conflictingEvents, ['disputed'])
    assert.deepEqual(calculation.missingEvidence, [{ kind: 'conflicting_event', id: 'disputed' }])
  }
})

test('a timeline reference reuses the session input with conflicts and coverage intact', async t => {
  const ctx = await setup(t)
  const sessionId = ctx.sessions.create()
  const run = async (name, id, args, session = sessionId) => {
    ctx.sessions.append(session, { type: 'tool/call', callId: id, name, args })
    const [result] = await ctx.tools.execute([{ name, id, args }], { agent: { sessionId: session } })
    ctx.sessions.append(session, { type: 'tool/result', message: createToolResultMessage({
      callId: id, content: result.content, isError: result.isError,
    }) })
    return result
  }
  ctx.sessions.append(sessionId, { type: 'turn/start', turnId: 'one' })
  const records = [
    snapshot('2024-02-28', 10), coverage('2024-02-28', '2024-03-01'),
    change('in-window', '2024-02-29', 2),
    change('disputed', '2024-03-01', 1), change('disputed', '2024-03-01', 2),
  ]
  const args = request(records)
  const { target, ...buildArgs } = args
  const built = await run('build_timeline', 'build-one', buildArgs)
  assert.equal(built.isError, false)
  const { timelineRef } = JSON.parse(built.content[0].text)
  const calculated = await run('calculate_changes', 'calculate-one', { target, timelineRef })
  assert.equal(calculated.isError, false)
  assert.deepEqual(JSON.parse(calculated.content[0].text), ctx.timeline.calculate(args))
  assert.equal(JSON.parse(calculated.content[0].text).calculation.total, 12)
  const conflicting = await run('calculate_changes', 'calculate-two', { target: '2024-03-01', timelineRef })
  assert.equal(JSON.parse(conflicting.content[0].text).calculation.total, null)
  assert.equal((await run('calculate_changes', 'mixed', { target, timelineRef, records })).isError, true)
  const other = ctx.sessions.create()
  ctx.sessions.append(other, { type: 'turn/start', turnId: 'other' })
  assert.equal((await run('calculate_changes', 'cross-session', { target, timelineRef }, other)).isError, true)
  ctx.sessions.append(sessionId, { type: 'turn/end', turnId: 'one' })
  ctx.sessions.append(sessionId, { type: 'turn/start', turnId: 'two' })
  assert.equal((await run('calculate_changes', 'cross-turn', { target, timelineRef })).isError, true)
})
