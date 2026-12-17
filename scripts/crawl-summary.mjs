#!/usr/bin/env node
/**
 * Print a readable Chinese summary of a crawl JSONL dataset.
 * Usage: node scripts/crawl-summary.mjs [file] [options]
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DATA_DIR = join(ROOT, 'data')
const DEFAULT_LIMIT = 10
const PREVIEW_CHARS = 240

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }

  const datasetPath = resolveDataset(options.file)
  const records = readRecords(datasetPath)
  const documents = records.filter((record) => record.type === 'document')
  const fetchFailures = records.filter((record) => record.type === 'failure')
  const searchFailures = records.filter((record) => record.type === 'search-failure')
  const invalid = records.invalid ?? 0

  let shown = documents
  if (options.host !== undefined) {
    const needle = options.host.toLowerCase()
    shown = shown.filter((record) => hostname(record.url).toLowerCase().includes(needle))
  }
  if (options.keyword !== undefined) {
    const needle = options.keyword.toLowerCase()
    shown = shown.filter((record) => `${record.title ?? ''}\n${record.text ?? ''}`.toLowerCase().includes(needle))
  }

  const limit = options.all ? shown.length : options.limit
  const page = shown.slice(0, limit)

  console.log('════════════════════════════════════════')
  console.log('爬取数据查看')
  console.log('════════════════════════════════════════')
  console.log(`数据集：${datasetPath}`)
  const first = documents[0] ?? records[0]
  if (first?.topic !== undefined) console.log(`主题：${first.topic}`)
  if (first?.taskId !== undefined) console.log(`任务：${String(first.taskId).slice(0, 8)}`)
  console.log(`记录：文档 ${documents.length} 条 | 抓取失败 ${fetchFailures.length} 条 | 搜索失败 ${searchFailures.length} 条`)
  if (invalid > 0) console.log(`警告：${invalid} 行不是合法 JSON，已跳过`)
  if (options.host !== undefined || options.keyword !== undefined) {
    console.log(`筛选后文档：${shown.length} 条`)
  }
  const times = documents.map((record) => record.fetchedAt).filter(Boolean).sort()
  if (times.length > 0) {
    console.log(`抓取时间：${formatTime(times[0])} 至 ${formatTime(times.at(-1))}`)
  }
  if (shown.length > 0) {
    console.log(`显示：第 1-${page.length} 条 / 共 ${shown.length} 条`)
  } else {
    console.log('没有符合条件的文档。')
  }
  console.log('')

  page.forEach((record, index) => printDocument(record, index + 1, options.full))

  if (options.failures) {
    printFailures(fetchFailures, searchFailures)
  } else if (fetchFailures.length + searchFailures.length > 0) {
    console.log(`提示：使用 --failures 查看 ${fetchFailures.length + searchFailures.length} 条失败记录。`)
  }
}

function printDocument(record, index, full) {
  const text = typeof record.text === 'string' ? record.text : ''
  console.log(`[${index}] ${record.title || '（无标题）'}`)
  console.log(`    来源：${record.siteName || hostname(record.url)}`)
  if (record.publishedAt !== undefined) console.log(`    发布：${record.publishedAt}`)
  console.log(`    抓取：${formatTime(record.fetchedAt)}`)
  if (typeof record.fetchedBy === 'string' && record.fetchedBy.length > 0) {
    console.log(`    抓取来源：${record.fetchedBy}`)
  }
  if (Array.isArray(record.discoveredBy) && record.discoveredBy.length > 0) {
    console.log(`    发现来源：${record.discoveredBy.join(', ')}`)
  }
  console.log(`    页面：${record.url}`)
  if (record.contentHash !== undefined) console.log(`    哈希：${record.contentHash}`)
  if (text.length > 0) {
    if (full) {
      console.log('    正文：')
      for (const line of text.split('\n')) console.log(`      ${line}`)
    } else {
      const preview = text.replace(/\s+/g, ' ').trim()
      const shortened = preview.length > PREVIEW_CHARS ? `${preview.slice(0, PREVIEW_CHARS)}…` : preview
      console.log(`    正文：${shortened}`)
    }
  }
  console.log('')
}

function printFailures(fetchFailures, searchFailures) {
  console.log('────────────────────────────────────────')
  console.log(`失败记录（${fetchFailures.length + searchFailures.length} 条）`)
  console.log('────────────────────────────────────────')
  for (const record of fetchFailures) {
    console.log(`[抓取失败] ${record.url}`)
    console.log(`    原因：${record.error}`)
    console.log(`    时间：${formatTime(record.failedAt)}`)
    console.log('')
  }
  for (const record of searchFailures) {
    console.log(`[搜索失败] 查询：${record.query}`)
    if (typeof record.provider === 'string') console.log(`    Provider：${record.provider}`)
    console.log(`    原因：${record.error}`)
    console.log(`    时间：${formatTime(record.failedAt)}`)
    console.log('')
  }
}

function parseArgs(argv) {
  const options = { limit: DEFAULT_LIMIT, all: false, full: false, failures: false, help: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    switch (arg) {
      case '--all':
        options.all = true
        break
      case '--full':
        options.full = true
        break
      case '--failures':
        options.failures = true
        break
      case '--host': {
        const value = argv[++index]
        if (value === undefined) fail('--host 需要一个主机名')
        options.host = value
        break
      }
      case '--keyword': {
        const value = argv[++index]
        if (value === undefined) fail('--keyword 需要一个关键词')
        options.keyword = value
        break
      }
      case '--limit': {
        const value = argv[++index]
        const parsed = Number.parseInt(value ?? '', 10)
        if (!Number.isInteger(parsed) || parsed <= 0) fail('--limit 需要正整数')
        options.limit = parsed
        break
      }
      case '--help':
      case '-h':
        options.help = true
        break
      default:
        if (arg.startsWith('-')) fail(`未知选项：${arg}`)
        if (options.file !== undefined) fail(`多余的文件参数：${arg}`)
        options.file = arg
    }
  }
  return options
}

function resolveDataset(input) {
  if (input === undefined) return latestDataset(DATA_DIR)
  const target = resolve(process.cwd(), input)
  let stats
  try {
    stats = statSync(target)
  } catch {
    fail(`找不到文件或目录：${target}`)
  }
  return stats.isDirectory() ? latestDataset(target) : target
}

function latestDataset(directory) {
  let names
  try {
    names = readdirSync(directory)
  } catch {
    fail(`没有找到数据目录：${directory}\n请先运行一次 crawl_topic 生成数据。`)
  }
  const files = names
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => {
      const path = join(directory, name)
      return { path, mtime: statSync(path).mtimeMs }
    })
    .sort((left, right) => right.mtime - left.mtime)
  if (files.length === 0) fail(`目录中没有 .jsonl 文件：${directory}`)
  return files[0].path
}

function readRecords(file) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim().length > 0)
  const records = []
  let invalid = 0
  for (const line of lines) {
    try {
      records.push(JSON.parse(line))
    } catch {
      invalid++
    }
  }
  Object.defineProperty(records, 'invalid', { value: invalid, enumerable: false })
  return records
}

function hostname(url) {
  try {
    return new URL(url).hostname
  } catch {
    return String(url ?? '未知来源')
  }
}

function formatTime(value) {
  if (typeof value !== 'string' || value.length === 0) return '未知'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { hour12: false })
}

function printHelp() {
  console.log(`用法：pnpm crawl:view [文件] [选项]
       node scripts/crawl-summary.mjs [文件] [选项]

不传文件时，自动选择 data/ 下最新的 .jsonl。

选项：
  --all              显示全部文档
  --limit <数量>     显示前 N 条文档（默认 ${DEFAULT_LIMIT}）
  --full             显示完整正文
  --failures         显示抓取/搜索失败记录
  --host <主机名>    只显示指定站点，例如 pbz.s-game.com
  --keyword <关键词> 只显示标题或正文包含关键词的文档
  -h, --help         显示本帮助

示例：
  pnpm crawl:view
  pnpm crawl:view --all
  pnpm crawl:view --host pbz.s-game.com --full
  pnpm crawl:view --keyword 延期 --failures`)
}

function fail(message) {
  console.error(`错误：${message}`)
  process.exit(1)
}

main()
