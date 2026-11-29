#!/usr/bin/env node
/**
 * Print a readable tool-call trace from a saved chat history JSONL.
 * Usage: node scripts/chat-trace.mjs [file] [--turn N] [--full] [--output file]
 */

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HISTORY_DIR = join(ROOT, 'data', 'acd爬取对话历史')
const DEFAULT_PREVIEW = 600

/** Build a turn-grouped trace from history events. */
export function formatTrace(events, options = {}) {
  const turns = groupTurns(events)
  const selected = options.turn === undefined ? turns : turns.filter((_, index) => index + 1 === options.turn)
  const lines = []
  for (const [offset, turn] of selected.entries()) {
    const number = options.turn === undefined ? offset + 1 : options.turn
    lines.push(`── Turn ${number} ──`)
    if (turn.user !== undefined) lines.push(`USER: ${textOf(turn.user.message)}`)
    const names = new Map()
    for (const event of turn.events) {
      if (event.type === 'tool/call') {
        names.set(event.callId, event.name)
        lines.push(`TOOL CALL: ${event.name}`)
        lines.push(`  args: ${JSON.stringify(event.args)}`)
        continue
      }
      if (event.type === 'tool/result') {
        const name = names.get(event.message.toolCallId) ?? 'tool'
        const status = event.message.isError === true ? 'error' : 'ok'
        lines.push(`TOOL RESULT: ${name} (${status})`)
        lines.push(indent(preview(textOf(event.message), options.full ? Infinity : (options.preview ?? DEFAULT_PREVIEW))))
        continue
      }
      if (event.type === 'assistant/message') {
        const text = textOf(event.message).trim()
        if (text.length > 0) lines.push(`ASSISTANT: ${preview(text, options.full ? Infinity : 400)}`)
      }
    }
    lines.push('')
  }
  return lines.join('\n').trimEnd() + '\n'
}

/** Read one history file. */
export function readHistory(file) {
  const text = readFileSync(file, 'utf8')
  const records = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    records.push(JSON.parse(line))
  }
  const header = records[0]
  if (!header || header.type !== 'acd/history') throw new Error(`Not a chat history file: ${file}`)
  return { header, events: records.slice(1) }
}

/** CLI entry point. */
function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }
  const file = resolveHistory(options.file)
  const { header, events } = readHistory(file)
  const output = [
    'Chat trace',
    `File: ${file}`,
    `Session: ${header.sessionId}`,
    `Created: ${header.createdAt}`,
    '',
    formatTrace(events, options),
  ].join('\n')

  if (options.output === undefined) {
    process.stdout.write(output)
  } else {
    mkdirSync(dirname(resolve(options.output)), { recursive: true })
    writeFileSync(resolve(options.output), output, 'utf8')
    console.log(`Wrote ${resolve(options.output)}`)
  }
}

function groupTurns(events) {
  const turns = []
  let current
  let pendingUser
  for (const event of events) {
    if (event.type === 'user/message') {
      pendingUser = event
      continue
    }
    if (event.type === 'turn/start') {
      current = { user: pendingUser, events: [] }
      pendingUser = undefined
      turns.push(current)
      continue
    }
    if (event.type === 'turn/end') {
      current = undefined
      continue
    }
    if (current !== undefined) current.events.push(event)
  }
  if (pendingUser !== undefined) turns.push({ user: pendingUser, events: [] })
  return turns
}

function textOf(message) {
  return (message.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

function preview(text, limit) {
  const value = text.replace(/\r/g, '')
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function indent(text) {
  return text.split('\n').map((line) => `  ${line}`).join('\n')
}

function resolveHistory(input) {
  if (input !== undefined) return resolve(process.cwd(), input)
  let names
  try {
    names = readdirSync(HISTORY_DIR)
  } catch {
    fail(`No history directory: ${HISTORY_DIR}`)
  }
  const files = names
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => ({ path: join(HISTORY_DIR, name), mtime: statSync(join(HISTORY_DIR, name)).mtimeMs }))
    .sort((left, right) => right.mtime - left.mtime)
  if (files.length === 0) fail(`No .jsonl history files in ${HISTORY_DIR}`)
  return files[0].path
}

function parseArgs(argv) {
  const options = { full: false, help: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    switch (arg) {
      case '--full':
        options.full = true
        break
      case '--turn': {
        const value = argv[++index]
        const parsed = Number.parseInt(value ?? '', 10)
        if (!Number.isInteger(parsed) || parsed < 1) fail('--turn requires a positive integer')
        options.turn = parsed
        break
      }
      case '--preview': {
        const value = argv[++index]
        const parsed = Number.parseInt(value ?? '', 10)
        if (!Number.isInteger(parsed) || parsed < 1) fail('--preview requires a positive integer')
        options.preview = parsed
        break
      }
      case '--output': {
        const value = argv[++index]
        if (value === undefined) fail('--output requires a file path')
        options.output = value
        break
      }
      case '--help':
      case '-h':
        options.help = true
        break
      default:
        if (arg.startsWith('-')) fail(`Unknown option: ${arg}`)
        if (options.file !== undefined) fail(`Unexpected argument: ${arg}`)
        options.file = arg
    }
  }
  return options
}

function printHelp() {
  console.log([
    'Usage: node scripts/chat-trace.mjs [file] [options]',
    '',
    'Options:',
    '  --turn <n>       Only print turn n',
    '  --full           Do not truncate tool results or assistant text',
    '  --preview <n>    Tool result preview length (default 600)',
    '  --output <file>  Write the trace to a file',
    '  -h, --help       Show this help',
  ].join('\n'))
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}
