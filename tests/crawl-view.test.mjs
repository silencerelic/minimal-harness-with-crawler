import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const viewer = fileURLToPath(new URL('../scripts/crawl-summary.mjs', import.meta.url))

test('crawl viewer renders a Chinese summary and failure records', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'acd-view-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const dataset = join(directory, 'sample.jsonl')
  const records = [
    {
      type: 'document',
      taskId: 'task-1234',
      topic: '影之刃零',
      query: '影之刃零 最新消息',
      url: 'https://example.com/news',
      fetchedAt: '2026-11-02T08:37:30.000Z',
      contentHash: 'a'.repeat(64),
      title: '官方公告',
      siteName: '示例站',
      fetchedBy: 'firecrawl',
      publishedAt: '2026-06-02',
      text: '《影之刃零》发售日延期至 2026-10-29。',
    },
    {
      type: 'failure',
      url: 'https://example.com/blocked',
      error: 'HTTP 403',
      failedAt: '2026-11-02T08:37:31.000Z',
    },
    {
      type: 'search-failure',
      query: '影之刃零 新闻',
      error: '无结果',
      failedAt: '2026-11-02T08:37:32.000Z',
    },
  ]
  await writeFile(dataset, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`)

  const { stdout } = await execFileAsync(process.execPath, [viewer, dataset, '--all', '--failures'])

  assert.match(stdout, /爬取数据查看/)
  assert.match(stdout, /文档 1 条/)
  assert.match(stdout, /抓取失败 1 条/)
  assert.match(stdout, /搜索失败 1 条/)
  assert.match(stdout, /官方公告/)
  assert.match(stdout, /抓取来源：firecrawl/)
  assert.match(stdout, /发售日延期至 2026-10-29/)
  assert.match(stdout, /\[抓取失败\] https:\/\/example\.com\/blocked/)
  assert.match(stdout, /HTTP 403/)
  assert.match(stdout, /查询：影之刃零 新闻/)
})
