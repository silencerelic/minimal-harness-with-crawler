/**
 * Harness-Bench runner. The benchmark invokes this executable once per task
 * with `--baseurl`, `--key`, and one `prompt` string. The runner downloads the
 * prompt's `[附件 N](URL)` links, mounts the bench profile with a runtime model
 * override, runs one turn, writes a trace, and prints one submission JSON
 * object to stdout. Credentials are never written to profiles, output, or the
 * trace.
 * @module @agent-crawler/app/bench
 */

import { channel } from 'node:diagnostics_channel'
import { closeSync, openSync, writeSync } from 'node:fs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import yaml from 'js-yaml'
import { HarnessError } from '../core/error/index.ts'
import { createUserMessage } from '../core/llm/index.ts'
import type { ContentBlock, ImageBlock } from '../core/llm/index.ts'
import type { SessionEvent, SessionId } from '../core/session/index.ts'
import { isRecord } from '../core/util/guards.ts'
import { detectImageMediaType } from '../core/util/image.ts'
import { mountTree } from './mount.ts'
import { benchOutput } from './bench-output.ts'

/** Fixed command-line contract printed on a usage error. */
export const BENCH_USAGE =
  'acd-bench --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词>"'

/** Benchmark profile with search and fetch providers that make no model calls. */
export const BENCH_PROFILE = fileURLToPath(
  new URL('../../profiles/cordis.bench.yml', import.meta.url),
)

/** Largest single downloaded attachment. */
export const MAX_ASSET_BYTES = 20_000_000
const MAX_ANSWER_BYTES = 1024 * 1024
const MAX_TRACE_BYTES = 4 * 1024 * 1024
const MAX_STDOUT_BYTES = 24 * 1024 * 1024
const DEFAULT_RESEARCH_MS = 110_000
const DEFAULT_TASK_MS = 165_000
const ATTACHMENT_LINK = /!?\[(附件\s+\d+)\]\(([^)\s]+)\)/g

/** Parsed benchmark arguments. */
export interface BenchArgs {
  readonly baseURL: string
  readonly key: string
  readonly prompt: string
}

/** One declared output file in a submission. */
export interface BenchOutput {
  readonly content: string
  readonly path: string
}

/** Submission object consumed by harness-bench. */
export interface BenchSubmission {
  readonly status: 'ok' | 'error'
  readonly answer: string
  /** Absolute path to a `.jsonl` file containing one trace record per line. */
  readonly trace: string
  readonly outputs: readonly BenchOutput[]
  readonly duration_ms: number
  readonly usage: { readonly total_tokens: number }
}

/**
 * One trace record. Harness-Bench rejects any field outside the role's exact
 * whitelist, so message records carry only `content`, tool records carry only
 * `name`/`arguments`/`result`/`end_time`, and neither carries the other's fields.
 */
export type BenchTraceRecord =
  | {
    readonly seq: number
    readonly turn: number
    readonly time: number
    readonly role: 'user' | 'assistant' | 'system'
    readonly content: string
  }
  | {
    readonly seq: number
    readonly turn: number
    readonly time: number
    readonly role: 'tool'
    readonly name: string
    readonly arguments: Record<string, unknown>
    readonly result: string
    readonly end_time: number
  }
  | {
    readonly seq: number
    readonly turn: number
    readonly time: number
    readonly role: 'context'
    readonly content: string
    readonly source?: string
  }

/** Runtime controls used by tests and embedders. */
export interface RunBenchOptions {
  /** Model id override; defaults to the profile's llm-deepseek model. */
  readonly model?: string
  /** Profile path override for tests. */
  readonly profilePath?: string
  /** Wall-clock budgets including attachment download, in milliseconds. */
  readonly researchMs?: number
  readonly taskMs?: number
}

interface DownloadedAsset {
  readonly label: string
  readonly name: string
  readonly mediaType: string
  readonly path: string
  readonly image?: ImageBlock
}

/**
 * Parse the fixed six-argument contract.
 * @param argv - arguments after the executable name.
 * @returns validated benchmark arguments.
 * @throws {@link HarnessError} with `BENCH_USAGE` for any mismatch.
 */
export function parseBenchArgs(argv: readonly string[]): BenchArgs {
  if (argv.length !== 6) throw new HarnessError(BENCH_USAGE, 'BENCH_USAGE')
  const baseFlag = argv[0]!
  const baseURL = argv[1]!
  const keyFlag = argv[2]!
  const key = argv[3]!
  const promptCommand = argv[4]!
  const prompt = argv[5]!
  if (baseFlag !== '--baseurl' || keyFlag !== '--key' || promptCommand !== 'prompt') {
    throw new HarnessError(BENCH_USAGE, 'BENCH_USAGE')
  }
  const endpoint = URL.parse(baseURL)
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new HarnessError('--baseurl must be an absolute HTTP(S) model base URL', 'BENCH_USAGE')
  }
  if (key.trim().length === 0) {
    throw new HarnessError('--key must be non-empty', 'BENCH_USAGE')
  }
  return { baseURL, key, prompt }
}

/**
 * Run one benchmark task and return its submission.
 * @param args - validated benchmark arguments.
 * @param options - optional model/profile overrides for tests.
 * @returns a submission; task failures become `status: error` rather than
 *   escaping, so the runner always receives one JSON object.
 */
export async function runBench(
  args: BenchArgs,
  options: RunBenchOptions = {},
): Promise<BenchSubmission> {
  const startedAt = Date.now()
  const workDir = await mkdtemp(join(tmpdir(), 'acd-bench-'))
  const tracePath = join(workDir, 'trace.jsonl')
  const context = new Context()
  let events: readonly SessionEvent[] = []
  let sessionId: SessionId | undefined
  const eventTimes: number[] = []
  const links = [...args.prompt.matchAll(ATTACHMENT_LINK)].map((match) => ({ label: match[1]!, url: match[2]! }))
  const sanitize = (text: string): string => redact(
    links.reduce((value, { label, url }) => value.replaceAll(url, `[${label}]`), text.replace(ATTACHMENT_LINK, '[$1]')),
    args.key,
  )

  try {
    const researchMs = options.researchMs ?? Number(process.env.ACD_BENCH_RESEARCH_MS ?? DEFAULT_RESEARCH_MS)
    const taskMs = options.taskMs ?? Number(process.env.ACD_BENCH_TASK_MS ?? DEFAULT_TASK_MS)
    if (!Number.isSafeInteger(researchMs) || !Number.isSafeInteger(taskMs)
      || researchMs < 1 || taskMs <= researchMs || taskMs > 2_147_483_647) {
      throw new HarnessError('Bench budgets must be positive milliseconds with research below the task limit', 'BENCH_INVALID_BUDGET')
    }
    const elapsed = Date.now() - startedAt
    const modelGraceMs = Math.min(10_000, Math.floor((taskMs - researchMs) / 3))
    const finalizeSignal = AbortSignal.timeout(Math.max(0, researchMs - elapsed))
    const finalizeModelSignal = AbortSignal.timeout(Math.max(0, researchMs + modelGraceMs - elapsed))
    const signal = AbortSignal.timeout(Math.max(0, taskMs - elapsed))
    const assets = await downloadAssets(links, workDir, signal)
    const images = assets.flatMap((asset) => asset.image === undefined ? [] : [asset.image])
    const input = promptWithLocalAssets(args.prompt, assets)
    const profilePath = options.profilePath ?? BENCH_PROFILE
    const model = options.model
      ?? process.env.ACD_BENCH_MODEL
      ?? await profileModel(profilePath)

    await mountTree(context, profilePath, {
      overrides: {
        'llm-deepseek': {
          apiKey: args.key,
          baseURL: args.baseURL,
          model,
          images: true,
          stream: false,
        },
      },
    })

    if (context.sessions === undefined || context.agents === undefined
      || context.agentLoop === undefined || context.tools === undefined) {
      throw new HarnessError('Bench profile is missing agent services', 'BENCH_PROFILE_INVALID')
    }
    const cwd = process.cwd()
    const outputs: BenchOutput[] = []
    await context.plugin(benchOutput, { cwd, outputs, sanitize })
    sessionId = context.sessions.create({ cwd })
    context.on('session/event', (session, event) => {
      if (session === sessionId) eventTimes[event.seq] = Date.now()
    })
    context.sessions.append(sessionId, {
      type: 'user/message',
      message: createUserMessage({
        content: [
          { type: 'text', text: input },
          ...images,
        ],
      }),
    })
    const agent = await context.agents.create({ sessionId })
    await context.agentLoop.runTurn(agent, {
      signal, finalizeSignal, finalizeModelSignal, researchDeadline: startedAt + researchMs,
    })
    events = context.sessions.events(sessionId)

    const answer = sanitize(answerOf(events))
    if (answer.trim().length === 0) {
      throw new HarnessError('The model did not return a textual final answer', 'BENCH_EMPTY_ANSWER')
    }
    if (Buffer.byteLength(answer) > MAX_ANSWER_BYTES) {
      throw new HarnessError('Benchmark answer exceeds 1 MiB', 'BENCH_ANSWER_TOO_LARGE')
    }
    const trace = buildTrace(events, eventTimes, startedAt, args.prompt, sanitize)
    const result = submission('ok', answer, tracePath, startedAt, outputs)
    if (Buffer.byteLength(resultBlock(result)) > MAX_STDOUT_BYTES) {
      throw new HarnessError('Benchmark output exceeds 24 MiB', 'BENCH_OUTPUT_LIMIT')
    }
    await writeFile(tracePath, traceJsonl(trace), 'utf8')
    return result
  } catch (error) {
    if (sessionId !== undefined && context.sessions !== undefined) {
      try {
        events = context.sessions.events(sessionId)
      } catch {
        // Fall back to the original task prompt when the session is unavailable.
      }
    }
    const trace = buildTrace(events, eventTimes, startedAt, args.prompt, sanitize)
    if (trace.length === 0) {
      pushMessage(trace, 1, startedAt, 'user', sanitize(args.prompt))
    }
    let jsonl: string
    try {
      jsonl = traceJsonl(trace)
    } catch {
      jsonl = traceJsonl([{ seq: 0, turn: 1, time: startedAt, role: 'user', content: '[trace exceeded 4 MiB]' }])
    }
    await writeFile(tracePath, jsonl, 'utf8')
    const detail = sanitize(errorText(error))
    return submission('error', Buffer.byteLength(detail) <= MAX_ANSWER_BYTES ? detail : 'Benchmark task failed', tracePath, startedAt)
  } finally {
    await context.fiber.dispose()
  }
}

/**
 * CLI entry. Prints exactly one submission JSON object to stdout.
 * @param argv - arguments after the executable name.
 * @returns process exit code.
 */
export async function main(argv: readonly string[]): Promise<number> {
  let args: BenchArgs
  try {
    args = parseBenchArgs(argv)
  } catch (error) {
    process.stderr.write(`${errorText(error)}\n`)
    return 2
  }
  const stopNetworkLog = startNetworkLog(process.env.ACD_BENCH_NETWORK_LOG)
  try {
    const result = await runBench(args)
    if (result.status === 'error') process.stderr.write(`${result.answer}\n`)
    process.stdout.write(resultBlock(result))
    return result.status === 'ok' ? 0 : 1
  } finally {
    stopNetworkLog?.()
  }
}

/** Preserve sanitized network events even if the Runner terminates the task. */
function startNetworkLog(path: string | undefined): (() => void) | undefined {
  if (!path) return
  const warn = () => process.stderr.write('acd-bench could not write ACD_BENCH_NETWORK_LOG\n')
  let file: number
  try {
    file = openSync(path, 'a', 0o600)
  } catch {
    warn()
    return
  }
  const requests = new WeakMap<object, { id: number; host: string; method: string; tunnelHost: string | undefined }>()
  let sequence = 0
  let failed = false
  const subscriptions: (() => void)[] = []
  const log = (event: string, fields: Record<string, unknown>) => {
    try {
      writeSync(file, `${JSON.stringify({ time: Date.now(), pid: process.pid, event, ...fields })}\n`)
    } catch {
      failed = true
      warn()
    }
  }
  const subscribe = (name: string, listener: (message: Record<string, unknown>) => void) => {
    const source = channel(`undici:${name}`)
    const receive = (message: unknown) => {
      if (!failed && isRecord(message)) listener(message)
    }
    source.subscribe(receive)
    subscriptions.push(() => source.unsubscribe(receive))
  }
  const requestEvents = [
    ['request:create', 'start'],
    ['client:sendHeaders', 'sent'],
    ['request:headers', 'response'],
    ['request:error', 'error'],
  ] as const
  for (const [name, event] of requestEvents) {
    subscribe(name, ({ request, response, error }) => {
      if (!isRecord(request)) return
      if (event === 'start' && typeof request.origin === 'string' && typeof request.method === 'string') {
        const host = URL.parse(request.origin)?.hostname
        if (!host) return
        const tunnelHost = request.method === 'CONNECT' && typeof request.path === 'string'
          ? URL.parse(`https://${request.path}`)?.hostname
          : undefined
        requests.set(request, { id: ++sequence, host, method: request.method, tunnelHost })
      }
      const requestInfo = requests.get(request)
      if (requestInfo === undefined) return
      const status = isRecord(response) && typeof response.statusCode === 'number' ? response.statusCode : undefined
      log(event, { ...requestInfo, status, ...(event === 'error' && networkError(error)) })
    })
  }
  for (const [name, event] of [
    ['client:connected', 'connected'],
    ['client:connectError', 'connect_error'],
  ] as const) {
    subscribe(name, ({ connectParams, error }) => {
      if (!isRecord(connectParams) || typeof connectParams.hostname !== 'string') return
      const { hostname: host, protocol } = connectParams
      if (protocol !== 'https:' && protocol !== 'http:') return
      log(event, { host, protocol, ...(event === 'connect_error' && networkError(error)) })
    })
  }
  return () => {
    for (const unsubscribe of subscriptions) unsubscribe()
    closeSync(file)
  }
}

function networkError(error: unknown): { codes: string[]; reason?: string } {
  const codes: string[] = []
  for (let level = 0; level < 4 && isRecord(error); level++, error = error.cause) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return { codes, reason: error.name }
    if (typeof error.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(error.code)) codes.push(error.code)
  }
  return { codes }
}

function resultBlock(result: BenchSubmission): string {
  const payload = {
    answer: result.answer,
    outputs: result.outputs,
    trace: result.trace,
  }
  const json = JSON.stringify(payload).replaceAll('<', '\\u003c')
  return `<hb_result>${json}</hb_result>\n`
}

/** Read the default model id from the benchmark profile. */
export async function profileModel(profilePath: string): Promise<string> {
  let text: string
  try {
    text = await readFile(profilePath, 'utf8')
  } catch (error) {
    throw new HarnessError(
      `Cannot read bench profile ${profilePath}: ${errorText(error)}`,
      'BENCH_PROFILE_INVALID',
      { cause: error },
    )
  }
  let data: unknown
  try {
    data = yaml.load(text)
  } catch (error) {
    throw new HarnessError(
      `Cannot parse bench profile ${profilePath}: ${errorText(error)}`,
      'BENCH_PROFILE_INVALID',
      { cause: error },
    )
  }
  if (!Array.isArray(data)) {
    throw new HarnessError(`Bench profile ${profilePath} is not a row list`, 'BENCH_PROFILE_INVALID')
  }
  for (const row of data) {
    if (!isRecord(row) || row.id !== 'llm-deepseek' || !isRecord(row.config)) continue
    const model = row.config.model
    if (typeof model === 'string' && model.trim().length > 0) return model.trim()
  }
  throw new HarnessError(
    `Bench profile ${profilePath} has no llm-deepseek model`,
    'BENCH_PROFILE_INVALID',
  )
}

/** Build one submission with a zero-token placeholder usage. */
function submission(
  status: 'ok' | 'error',
  answer: string,
  trace: string,
  startedAt: number,
  outputs: readonly BenchOutput[] = [],
): BenchSubmission {
  return {
    status,
    answer: answer.trim().length > 0 ? answer : '(no textual answer)',
    trace,
    outputs,
    duration_ms: Date.now() - startedAt,
    usage: { total_tokens: 0 },
  }
}

/** Download prompt attachment links into a task-local directory. */
async function downloadAssets(
  links: readonly { label: string; url: string }[],
  workDir: string,
  signal: AbortSignal,
): Promise<DownloadedAsset[]> {
  const downloaded = new Map<string, Buffer>()
  const assets: DownloadedAsset[] = []
  for (const [index, { label, url }] of links.entries()) {
    signal.throwIfAborted()
    const buffer = downloaded.get(url) ?? await readAsset(url, signal)
    if (buffer.byteLength > MAX_ASSET_BYTES) {
      throw new HarnessError(
        `Attachment ${url} is larger than ${MAX_ASSET_BYTES} bytes`,
        'BENCH_ASSET_TOO_LARGE',
      )
    }
    downloaded.set(url, buffer)
    const mediaType = guessMediaType(url, buffer)
    const name = safeName(url, index, mediaType)
    const path = join(workDir, name)
    await writeFile(path, buffer, { signal })
    assets.push({
      label,
      name,
      mediaType,
      path,
      ...(mediaType.startsWith('image/')
        ? { image: { type: 'image' as const, mediaType, data: buffer.toString('base64'), name } }
        : {}),
    })
  }
  return assets
}

/** Read one HTTP(S) or data URL with a timeout. */
async function readAsset(url: string, signal: AbortSignal): Promise<Buffer> {
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',')
    if (comma < 0) throw new HarnessError(`Malformed data URL: ${url}`, 'BENCH_ASSET_INVALID')
    const meta = url.slice(5, comma)
    const data = url.slice(comma + 1)
    return meta.endsWith(';base64')
      ? Buffer.from(data, 'base64')
      : Buffer.from(decodeURIComponent(data), 'utf8')
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new HarnessError(`Invalid attachment URL: ${url}`, 'BENCH_ASSET_INVALID')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HarnessError(`Unsupported attachment URL: ${url}`, 'BENCH_ASSET_INVALID')
  }
  let response: Response
  try {
    response = await fetch(parsed, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) })
  } catch (error) {
    throw new HarnessError(
      `Failed to download attachment ${url}: ${errorText(error)}`,
      'BENCH_ASSET_FAILED',
      { cause: error },
    )
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new HarnessError(
      `Attachment ${url} returned HTTP ${response.status}`,
      'BENCH_ASSET_HTTP_ERROR',
    )
  }
  const chunks: Uint8Array[] = []
  let bytes = 0
  if (response.body !== null) {
    for await (const chunk of response.body) {
      bytes += chunk.byteLength
      if (bytes > MAX_ASSET_BYTES) {
        throw new HarnessError(
          `Attachment ${url} is larger than ${MAX_ASSET_BYTES} bytes`,
          'BENCH_ASSET_TOO_LARGE',
        )
      }
      chunks.push(chunk)
    }
  }
  return Buffer.concat(chunks, bytes)
}

/** Append local attachment paths so the read tool can inspect files. */
function promptWithLocalAssets(prompt: string, assets: readonly DownloadedAsset[]): string {
  if (assets.length === 0) return prompt
  const lines = assets.map((asset) => `[本地${asset.label}] ${asset.path} (${asset.mediaType})`)
  return `${prompt}\n\n本地附件（图片已随消息提供；文本文件可用 read 工具读取）：\n${lines.join('\n')}`
}

/** Text of the final assistant message. */
function answerOf(events: readonly SessionEvent[]): string {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type !== 'assistant/message') continue
    return textOf(event.message.content)
  }
  return ''
}

/** Serialize trace records as JSONL; the runner wraps lines into a JSON array. */
function traceJsonl(records: readonly BenchTraceRecord[]): string {
  if (records.length === 0) return ''
  const jsonl = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
  if (Buffer.byteLength(jsonl) + 1 > MAX_TRACE_BYTES) {
    throw new HarnessError('Benchmark trace exceeds 4 MiB', 'BENCH_TRACE_TOO_LARGE')
  }
  return jsonl
}

/** Build the benchmark trace array from committed session events. */
function buildTrace(
  events: readonly SessionEvent[],
  eventTimes: readonly number[],
  startedAt: number,
  prompt: string,
  sanitize: (text: string) => string,
): BenchTraceRecord[] {
  const records: BenchTraceRecord[] = []
  const calls = new Map<string, { name: string; args: unknown; time: number }>()
  let turn = 0
  for (const event of events) {
    const time = eventTimes[event.seq] ?? startedAt
    if (event.type === 'turn/start') {
      turn++
      continue
    }
    if (event.type === 'turn/end') continue
    if (event.type === 'tool/call') {
      calls.set(event.callId, { name: event.name, args: event.args, time })
      continue
    }
    if (event.type === 'user/message') {
      const input = event.seq === 0 ? prompt : textOf(event.message.content)
      pushMessage(records, Math.max(1, turn), time, 'user', sanitize(input))
      continue
    }
    if (event.type === 'assistant/message') {
      const text = textOf(event.message.content)
      if (text.trim().length > 0 || event.message.content.some((block) => block.type === 'tool-call')) {
        pushMessage(records, turn, time, 'assistant', sanitize(text))
      }
      continue
    }
    if (event.type === 'tool/result') {
      const call = calls.get(event.message.toolCallId)
      pushTool(
        records,
        turn,
        call?.time ?? time,
        time,
        sanitize(call?.name ?? 'tool'),
        call?.args ?? {},
        sanitize(textOf(event.message.content)),
        sanitize,
      )
    }
  }
  return records
}

/** Append a user/assistant/system record; these roles accept only `content`. */
function pushMessage(
  records: BenchTraceRecord[],
  turn: number,
  time: number,
  role: 'user' | 'assistant' | 'system',
  content: string,
): void {
  const seq = records.length
  records.push({
    seq,
    turn,
    time,
    role,
    content,
  })
}

/** Append a tool record; these roles accept only name/arguments/result/end_time. */
function pushTool(
  records: BenchTraceRecord[],
  turn: number,
  time: number,
  endTime: number,
  name: string,
  args: unknown,
  result: string,
  sanitize: (text: string) => string,
): void {
  const seq = records.length
  const redacted = redactValue(args, sanitize)
  records.push({
    seq,
    turn,
    time,
    role: 'tool',
    name: name.trim().length > 0 ? name : 'tool',
    // The validator requires a non-empty JSON object, never an array or scalar.
    arguments: isRecord(redacted) ? redacted : { value: redacted },
    result: result.length > 0 ? result : '(empty)',
    end_time: Math.max(time, endTime),
  })
}

/** Join text blocks and describe images without embedding base64. */
function textOf(content: readonly ContentBlock[]): string {
  let text = ''
  for (const block of content) {
    if (block.type === 'text') {
      text += block.text
    } else if (block.type === 'image') {
      text += `${text.length > 0 ? ' ' : ''}[图片: ${block.name ?? block.mediaType}]`
    }
  }
  return text
}

/** Name one downloaded asset without path traversal. */
function safeName(url: string, index: number, mediaType: string): string {
  let name = ''
  try {
    name = basename(new URL(url).pathname)
  } catch {
    name = ''
  }
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  const extension = extname(safe).length > 0 ? '' : extensionFor(mediaType)
  return `asset-${index + 1}-${safe.length > 0 ? safe : 'attachment'}${extension}`
}

/** Guess a media type from the response payload. */
function guessMediaType(url: string, buffer: Buffer): string {
  const magic = detectImageMediaType(buffer)
  if (magic !== undefined) return magic
  const extension = extname(new URL(url, 'http://local').pathname).toLowerCase()
  switch (extension) {
    case '.json': return 'application/json'
    case '.csv': return 'text/csv'
    case '.md': return 'text/markdown'
    case '.txt': return 'text/plain'
    case '.html': return 'text/html'
    case '.xml': return 'application/xml'
    case '.pdf': return 'application/pdf'
    case '.docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case '.xlsx': return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    default: return 'application/octet-stream'
  }
}

function extensionFor(mediaType: string): string {
  switch (mediaType) {
    case 'image/png': return '.png'
    case 'image/jpeg': return '.jpg'
    case 'image/gif': return '.gif'
    case 'image/webp': return '.webp'
    case 'application/json': return '.json'
    case 'text/csv': return '.csv'
    case 'text/markdown': return '.md'
    default: return '.txt'
  }
}

function redact(text: string, secret: string): string {
  return secret.length === 0 ? text : text.split(secret).join('[redacted]')
}

function redactValue(value: unknown, sanitize: (text: string) => string): unknown {
  if (typeof value === 'string') return sanitize(value)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, sanitize))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [sanitize(key), redactValue(item, sanitize)]),
    )
  }
  return value
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
