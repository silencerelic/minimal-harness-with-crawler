import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import WebRuntime from '../lib/core/web/index.js'
import ToolsService from '../lib/core/tools/index.js'
import SystemPrompt from '../lib/core/system-prompt/index.js'
import TimelineService from '#core/timeline'
import SessionStore from '../lib/core/session/index.js'
import * as timelineTools from '#plugin/tool-timeline'
import * as toolWeb from '../lib/plugins/tools/web/index.js'
import { countEvidence } from '../lib/plugins/tools/web/evidence.js'

const url = 'https://example.org/member'
const day = '2024-02-29'
const lines = (text, options = {}) => countEvidence([day], { text, url, sourceType: 'page', ...options })
const records = (text, options) => lines(text, options)
  .filter(line => line.startsWith('Count evidence: '))
  .map(line => JSON.parse(line.slice('Count evidence: '.length)))

test('explicit undated counts survive repeated labels, unrelated articles, votes and date labels', () => {
  const header = '回答总数 1,237。'
  const [item, ...extra] = records(`文章发表于 2024-01-01。 ${header} ${header} 获得 42,000 次赞同`, {
    sourceType: 'search_snippet', url: url + '?page=1', dateLabel: day, provider: 'one',
    fetchedAt: '2024-03-02T12:00:00Z',
  })
  assert.deepEqual(extra, [])
  assert.deepEqual(item, {
    kind: 'snapshot', sourceType: 'search_snippet', evidenceRole: 'paginated', source: url + '?page=1', provider: 'one',
    metric: 'answer_count', value: 1237, subject: 'unknown', publishedAt: 'unknown', dateLabel: day, excerpt: '回答总数 1,237',
    fetchedAt: '2024-03-02T12:00:00Z', effectiveAt: 'unknown', match: 'unknown', dateConfidence: 'unknown',
  })
  assert.deepEqual(records('回答数1238，获得42005 次赞同。回答数1240，获得42009 次赞同')
    .map(row => [row.value, row.effectiveAt]), [[1238, 'unknown'], [1240, 'unknown']])
})

test('only an explicit adjacent as-of date matches, even when a later record is published first', () => {
  const result = records([
    'As of 2024-03-01 total answers: 93',
    '截至2024年2月29日，回答总数为 91。回答数 92',
    '截止到 2023 年 2 月 29 日，回答数 38',
    '截至2024年2月29日，',
    '回答数 50',
  ].join('\n'), { publishedAt: '2024-03-02' })
  assert.deepEqual(result.map(row => [row.value, row.effectiveAt, row.match]), [
    [91, day, 'same_day'], [93, '2024-03-01', 'other_day'], [92, 'unknown', 'unknown'],
    [38, 'unknown', 'unknown'], [50, 'unknown', 'unknown'],
  ])
  assert.ok(result.every(row => row.publishedAt === '2024-03-02'))
})

test('list ordinals, page lengths, ambiguous quantities and dates cannot become exact totals', () => {
  assert.deepEqual(records('动态 回答 10 视频 5\n回答 1｜甲 回答 2｜乙 回答 3、4\n回答 20 条\n回答 2024-02-29\n赞同总数 95'), [])
  assert.equal(records('回答数 123', { truncated: true })[0].value, 'unknown')
  for (const raw of ['1.5万', '2 万', '20%', '90,00', '9007199254740992', '未知', '']) {
    const [row] = records('回答数 ' + raw, { url: '' })
    assert.equal(row.value, 'unknown', raw)
    assert.equal(row.source, 'unknown')
    assert.equal(row.fetchedAt, 'unknown')
  }
})

test('only root JSON aggregate fields count, including zero and excluding list items', () => {
  const [aggregate] = records('{"name":"River Watch","answer_count":0,"voteup_count":721,"updated_at":"2024-02-29"}')
  assert.equal(aggregate.subject, 'River Watch')
  assert.equal(aggregate.value, 0)
  assert.equal(aggregate.effectiveAt, 'unknown')
  const data = Array.from({ length: 20 }, (_, i) => ({ answer_count: i + 2 }))
  const page = JSON.stringify({ data, paging: { totals: 123, limit: 20 } })
  for (const text of [page, page.slice(0, -1), '最近回答 20 条']) {
    const [row, ...extra] = records(text, { url: url + '/answers?limit=20&offset=0' })
    assert.deepEqual(extra, [])
    assert.equal(row.evidenceRole, 'paginated')
    assert.equal(row.value, 'unknown')
  }
})

test('an attribution in a neighboring sentence or a page title does not label a count', () => {
  const result = records("As of 2024-02-29, River Watch's total subscribers: 20. Total subscribers: 29", {
    title: 'River Watch',
  })
  assert.deepEqual(result.map(row => [row.subject, row.value, row.effectiveAt]), [
    ['River Watch', 20, day], ['unknown', 29, 'unknown'],
  ])
})

test('error, verification and archive index pages cannot date or supply an aggregate', () => {
  const text = '截至2024年2月29日，回答数 123'
  for (const [body, status, role] of [
    [text, 403, 'http_error'],
    ['请点击下方验证按钮进行验证 ' + text, 200, 'verification'],
    ['[["urlkey","timestamp","statuscode"],["example","20240229000000","403"]]', 200, 'archive_index'],
    ['{"archived_snapshots":{"answer_count":123}}', 200, 'archive_index'],
  ]) {
    const [record] = records(body, { status })
    assert.equal(record.evidenceRole, role)
    assert.equal(record.value, 'unknown')
    assert.equal(record.effectiveAt, 'unknown')
  }
})

test('large excerpts prioritize a late same-day match and disclose omissions', () => {
  const body = Array.from({ length: 30 }, (_, i) => '回答数 ' + i).join('\n') + '\nAs of 2024-02-29 total answers: 72'
  assert.equal(records(body)[0].value, 72)
  assert.match(lines(body).at(-1), /truncated/)
})

test('single-provider tools use only the original question for historical evidence', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(ToolsService)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(WebRuntime, { searchProvider: 'one', fetchProvider: 'two' })
  await ctx.plugin(toolWeb, { search: true, fetch: true, fetchExtractHtml: true })
  const snippet = '回答数 72'
  ctx.web.registerSearchProvider({
    id: 'one', available: () => true, async search() { return { sources: [{ url, snippet }], truncated: false } },
  })
  ctx.web.registerFetchProvider({
    id: 'two', available: () => true, async fetch() {
      const content = '<head><title>回答数 90</title></head><nav>回答数 72</nav><article>新闻</article>'
      return { url, statusCode: 200, body: { kind: 'html', content }, truncated: false }
    },
  })
  const run = async question => ctx.tools.execute([
    { id: 's', name: 'web_search', args: { queries: ['截至2024-02-29回答总数是多少？'] } },
    { id: 'f', name: 'web_fetch', args: { url } },
  ], { agent: {}, question })
  for (const result of await run('请查找此人的学历')) {
    assert.equal(result.isError, false)
    assert.doesNotMatch(result.content[0].text, /Count evidence/)
  }
  const historical = await run('截止到 2024年2月29日共计回答多少问题？')
  assert.deepEqual(historical.map(result => {
    const item = JSON.parse(result.content[0].text.match(/^Count evidence: (.+)$/m)[1])
    return [item.provider, item.value, item.effectiveAt]
  }), [['one', 72, 'unknown'], ['two', 72, 'unknown']])
})

test('web previews retain late count evidence and allow an expanded read', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(ToolsService)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(WebRuntime, { searchProvider: 'one', fetchProvider: 'two' })
  await ctx.plugin(toolWeb, { searchSnippetChars: 600, fetchPreviewChars: 6000, fetchExtractHtml: true })

  const count = '截至2024年2月29日，档案馆的回答数 417'
  const context = '工作人员核对了当日登记表。'
  const opening = '档案馆的活动记录。'
  const closing = '完整附录结束。'
  const filler = '这段内容描述资料的归档过程。'.repeat(1000)
  const snippet = `${filler}\n${context} ${count}`
  const content = `<article><p>${opening}</p><p>${filler}</p><p>${context}</p><p>${count}</p><p>${filler}</p><p>${closing}</p></article>`
  ctx.web.registerSearchProvider({
    id: 'one', available: () => true, async search() {
      return { sources: [{ url, title: '登记表', snippet, dateLabel: '2024-03-01' }], truncated: false }
    },
  })
  ctx.web.registerFetchProvider({
    id: 'two', available: () => true, async fetch() {
      return { url, statusCode: 200, body: { kind: 'html', content }, truncated: false }
    },
  })
  const run = async (name, args, question) => {
    const [result] = await ctx.tools.execute([{ id: 'tool', name, args }], { agent: {}, question })
    assert.equal(result.isError, false)
    return result.content[0].text
  }
  const question = '截至2024年2月29日共计多少回答？'
  const search = await run('web_search', { queries: ['档案馆'] }, question)
  assert.match(search, /登记表/)
  assert.ok(search.includes(url))
  assert.ok(search.includes(context))
  assert.match(search, /"dateLabel":"2024-03-01".*"effectiveAt":"2024-02-29"/)
  assert.ok(search.length < 1400)
  const preview = await run('web_fetch', { url }, question)
  const full = await run('web_fetch', { url, view: 'full' }, question)
  assert.ok(preview.includes(opening))
  assert.ok(preview.includes(context))
  assert.ok(preview.includes(count))
  assert.match(preview, /view "full"/)
  assert.ok(preview.length < full.length / 4)
  assert.ok(full.includes(closing))
  assert.doesNotMatch(full, /Page preview/)
  const ordinary = await run('web_fetch', { url }, '档案馆做过哪些活动？')
  assert.ok(ordinary.includes(opening))
  assert.doesNotMatch(ordinary, /Count evidence/)
})

test('attributed search and page snapshots pass directly into timeline tools', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(ToolsService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(TimelineService)
  await ctx.plugin(timelineTools)

  const [undated] = records('档案馆的回答数 418', {
    sourceType: 'search_snippet', dateLabel: day, publishedAt: day, fetchedAt: day,
  })
  const [dated] = records('截至2024年2月29日，档案馆的回答数 417', {
    archivedAt: '2024-03-01', updatedAt: '2024-03-01',
  })
  const run = async records => {
    const [result] = await ctx.tools.execute([{
      id: 'counts', name: 'calculate_changes',
      args: { target: day, subject: '档案馆', metric: 'answer_count', records },
    }], { agent: {} })
    return result.isError ? result : JSON.parse(result.content[0].text)
  }
  const result = await run([undated, dated])
  assert.equal(result.calculation.total, 417)
  const [direct, unknown] = result.records
  assert.equal(direct.dateConfidence, 'explicit')
  assert.equal(direct.provenance[0].archivedAt, '2024-03-01')
  assert.equal(direct.provenance[0].updatedAt, '2024-03-01')
  assert.equal(direct.provenance[0].source, url)
  assert.equal(unknown.dateConfidence, 'unknown')
  assert.equal(unknown.effectiveAt, 'unknown')
  assert.equal(unknown.provenance[0].publishedAt, day)
  assert.equal(unknown.provenance[0].dateLabel, day)
  assert.equal((await run([undated])).calculation.total, null)
  assert.equal((await run([{ ...undated, dateConfidence: 'explicit' }])).isError, true)
  assert.equal((await run([{ ...dated, evidenceRole: 'verification' }])).isError, true)
  assert.equal((await run([{ ...dated, subject: '另一家档案馆' }])).isError, true)
})
