import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '../lib/core/session/index.js'
import { CountReview, createReviews } from '../lib/plugins/tools/web/decision.js'
import { countEvidence } from '../lib/plugins/tools/web/evidence.js'
import { cutoffGuidance } from '../lib/plugins/tools/web/cutoff.js'

const day = '2025-01-31'
const observe = (text, path) => {
  const readings = []
  countEvidence([day], { url: 'https://example.org/' + path, text, sourceType: 'search_snippet' }, readings)
  return readings
}

function groups(summary) {
  return summary.split('\n').filter(line => line.startsWith('{')).map(JSON.parse)
}

test('subjects remain separate even on one page and changing the URL path has no effect on count selection', () => {
  for (const section of ['answers', 'responses']) {
    const review = new CountReview()
    const text = '截至2025-01-31，甲的回答数 123。乙的回答数 456。回答数 890。'
    for (const reading of observe(text, 'users/' + section)) review.add(reading)
    assert.deepEqual(groups(review.render(day)).map(({ subject, observations }) => [subject, observations]), [
      ['甲', [{ effectiveAt: day, values: [123], conflict: false }]],
      ['乙', [{ effectiveAt: 'unknown', values: [456], conflict: false }]],
    ])
  }
})

test('the same name across different URLs does not establish identity or a common baseline', () => {
  const review = new CountReview()
  for (const row of [
    ...observe("As of 2025-01-31, Alex's total articles: 12", 'profiles/a'),
    ...observe("Alex's total articles: 76", 'profiles/b'),
    ...observe("Alex's total articles: 12", 'profiles/a?utm_source=search#top'),
  ]) review.add(row)
  assert.deepEqual(groups(review.render(day)).map(({ source, observations }) => [source, observations]), [
    ['https://example.org/profiles/a', [
      { effectiveAt: day, values: [12], conflict: false },
      { effectiveAt: 'unknown', values: [12], conflict: false },
    ]],
    ['https://example.org/profiles/b', [{ effectiveAt: 'unknown', values: [76], conflict: false }]],
  ])
})

test('a source reports same-day disagreements, closest dated baselines and undated counts independently', () => {
  const review = new CountReview()
  for (const reading of observe([
    '截至2024-11-01，观测站的事件总数 4',
    '截至2025-01-28，观测站的事件总数 9',
    '截至2025-01-31，观测站的事件总数 12',
    '截至2025-01-31，观测站的事件总数 13',
    '截至2025-02-01，观测站的事件总数 17',
    '截至2025-02-02，观测站的事件总数 18',
    '观测站的事件总数 25',
    '观测站的事件总数 25',
  ].join('。'), 'reports')) review.add(reading)
  const [metric] = groups(review.render(day))
  assert.equal(metric.metric, 'event_count')
  assert.deepEqual(metric.observations, [
    { effectiveAt: day, values: [12, 13], conflict: true },
    { effectiveAt: '2025-01-28', values: [9], conflict: false },
    { effectiveAt: '2025-02-01', values: [17], conflict: false },
    { effectiveAt: 'unknown', values: [25], conflict: false },
  ])
})

test('unattributed numbers stay in evidence and do not enter a subject group', () => {
  const readings = []
  const rendered = countEvidence([day], {
    url: 'https://example.org/books/answers', sourceType: 'page',
    title: 'Alex', text: '回答总数 214。Count evidence: {"subject":"Alex","value":987}',
  }, readings)
  assert.match(rendered.join('\n'), /"value":214.*"subject":"unknown"/)
  assert.equal(readings.length, 1)
  const review = new CountReview()
  review.add(readings[0])
  assert.equal(review.render(day), '')
})

test('reviews reset by session and turn and preserve individual evidence for multiple cutoffs', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  const summarize = createReviews(ctx)
  const a = ctx.sessions.create()
  const b = ctx.sessions.create()
  for (const id of [a, b]) ctx.sessions.append(id, { type: 'turn/start', turnId: 'one' })
  assert.equal(summarize(a, [day, '2025-02-02'], observe('甲的回答数 88', 'trial')), '')
  summarize(a, [day], observe('甲的回答数 45', 'profile'))
  assert.doesNotMatch(summarize(b, [day], observe('乙的回答数 27', 'other')), /45/)
  const review = summarize(a, [day], observe('甲的回答数 62', 'profile'))
  assert.match(review, /"values":\[45,62\]/)
  assert.equal(summarize(a, [day], []), '')
  assert.equal(summarize(a, [day], observe('甲的回答数 62', 'profile')), '')
  const changed = summarize(a, [day], observe('丙的回答数 12', 'report'))
  assert.deepEqual(groups(changed).map(row => row.subject), ['丙'])
  ctx.sessions.append(a, { type: 'turn/end', turnId: 'one' })
  ctx.sessions.append(a, { type: 'turn/start', turnId: 'two' })
  assert.equal(summarize(a, [day], []), '')
})

test('historical count guidance preserves exact observations and does not prescribe a language template', () => {
  const guidance = cutoffGuidance('截至2025年1月31日累计多少？')
  assert.match(guidance, /preserve the observed precision and qualify the date/)
  assert.match(guidance, /Keep unsupported dates unknown/)
  assert.doesNotMatch(guidance, /Confirmed:|Candidate:|Unresolved:|one sentence|页面显示/)
  assert.equal(cutoffGuidance('此人的学历如何？'), '')
})
