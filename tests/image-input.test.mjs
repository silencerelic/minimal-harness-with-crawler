/**
 * Minimal multimodal slice: one user image can be attached to a one-shot
 * prompt, persisted in history, and sent as an OpenAI-compatible image_url part
 * when the selected provider explicitly enables image input.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

import { main, parseArgs } from '../lib/main.js'
import { MAX_IMAGE_BYTES, extractImagePaths, readImage } from '../lib/app/image.js'
import { HistoryStore } from '../lib/app/history.js'
import { renderSessionEvent } from '../lib/app/transcript.js'
import LlmRuntime, { createUserMessage } from '../lib/core/llm/index.js'
import * as llmDeepseek from '../lib/plugins/providers/deepseek/index.js'

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlC8AAAAASUVORK5CYII='

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'acd-image-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('readImage validates image signatures and returns base64', async () => {
  await withTempDir(async (dir) => {
    const png = join(dir, 'photo.png')
    await writeFile(png, Buffer.from(PNG_BASE64, 'base64'))
    const image = await readImage(png)
    assert.equal(image.type, 'image')
    assert.equal(image.mediaType, 'image/png')
    assert.equal(image.data, PNG_BASE64)
    assert.equal(image.name, 'photo.png')

    const empty = join(dir, 'empty.png')
    await writeFile(empty, '')
    await assert.rejects(readImage(empty), (error) => error.code === 'CLI_IMAGE_EMPTY')

    const text = join(dir, 'notes.txt')
    await writeFile(text, 'not an image')
    await assert.rejects(readImage(text), (error) => error.code === 'CLI_IMAGE_TYPE')

    const jpeg = join(dir, 'photo.jpg')
    await writeFile(jpeg, Buffer.from([0xff, 0xd8, 0xff, 0x00]))
    assert.equal((await readImage(jpeg)).mediaType, 'image/jpeg')

    const gif = join(dir, 'photo.gif')
    await writeFile(gif, Buffer.from('GIF89a'))
    assert.equal((await readImage(gif)).mediaType, 'image/gif')

    const webp = join(dir, 'photo.webp')
    await writeFile(webp, Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))
    assert.equal((await readImage(webp)).mediaType, 'image/webp')

    await assert.rejects(readImage(join(dir, 'missing.png')), (error) => error.code === 'CLI_IMAGE_READ')
    assert.equal(MAX_IMAGE_BYTES, 10_000_000)
  })
})

test('extractImagePaths recognizes dropped, quoted, and file URL paths', async () => {
  await withTempDir(async (dir) => {
    const png = join(dir, 'photo.png')
    await writeFile(png, Buffer.from(PNG_BASE64, 'base64'))

    let result = await extractImagePaths(`${png} describe`)
    assert.equal(result.text, 'describe')
    assert.equal(result.images.length, 1)
    assert.equal(result.images[0].name, 'photo.png')

    const spaced = join(dir, 'my photo.png')
    await writeFile(spaced, Buffer.from(PNG_BASE64, 'base64'))
    result = await extractImagePaths(`'${spaced}' 描述`)
    assert.equal(result.text, '描述')
    assert.equal(result.images.length, 1)
    assert.equal(result.images[0].name, 'my photo.png')

    result = await extractImagePaths(`file://${png}`)
    assert.equal(result.images.length, 1)

    result = await extractImagePaths('please describe this')
    assert.equal(result.images.length, 0)
    assert.equal(result.text, 'please describe this')

    const missing = join(dir, 'missing.png')
    result = await extractImagePaths(missing)
    assert.equal(result.images.length, 0)
    assert.equal(result.text, missing)
  })
})

test('parseArgs accepts one image only with a one-shot prompt', () => {
  assert.deepEqual(parseArgs(['--image', 'photo.png', 'describe it']), {
    configPath: 'profiles/cordis.yml',
    image: 'photo.png',
    prompt: 'describe it',
  })
  assert.throws(
    () => parseArgs(['--image', 'photo.png']),
    (error) => error.code === 'CLI_INVALID_ARGS' && /requires a prompt/.test(error.message),
  )
  assert.throws(
    () => parseArgs(['crawl', '--image', 'photo.png', 'topic']),
    (error) => error.code === 'CLI_INVALID_ARGS' && /agent mode/.test(error.message),
  )
  assert.throws(
    () => parseArgs(['--image', 'a.png', '--image', 'b.png', 'topic']),
    (error) => error.code === 'CLI_INVALID_ARGS' && /at most once/.test(error.message),
  )
})

test('an adapter without the images capability rejects images before the network call', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(llmDeepseek, {
      apiKey: 'deepseek-test',
      baseURL: 'http://127.0.0.1:9',
      model: 'deepseek-chat',
    })
    await assert.rejects(async () => {
      for await (const chunk of ctx.llm.stream({
        messages: [createUserMessage({
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', mediaType: 'image/png', data: PNG_BASE64 },
          ],
        })],
      })) {
        void chunk
      }
    }, (error) => error.code === 'LLM_UNSUPPORTED_MODALITY')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('history accepts user image blocks and rendering shows a placeholder', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'history.jsonl')
    const header = {
      type: 'acd/history',
      version: 1,
      sessionId: 'session-image',
      createdAt: '2026-12-10T00:00:00.000Z',
    }
    const event = {
      type: 'user/message',
      seq: 0,
      message: {
        id: 'user-image',
        role: 'user',
        content: [
          { type: 'text', text: 'describe' },
          { type: 'image', mediaType: 'image/png', data: PNG_BASE64, name: 'photo.png' },
        ],
        source: { kind: 'user' },
      },
    }
    await writeFile(file, `${JSON.stringify(header)}\n${JSON.stringify(event)}\n`)

    const record = await new HistoryStore(dir).read(file)
    assert.equal(record.events.length, 1)
    assert.deepEqual(record.events[0].message.content[1], {
      type: 'image',
      mediaType: 'image/png',
      data: PNG_BASE64,
      name: 'photo.png',
    })
    assert.match(renderSessionEvent(record.events[0]).join('\n'), /describe \[图片: photo\.png\]/)
  })
})

test('acd --image sends an image_url content part for a vision-capable profile', async () => {
  const requests = []
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: {"choices":[{"delta":{"content":"seen"}}]}\n\n')
      response.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  await withTempDir(async (dir) => {
    const imagePath = join(dir, 'photo.png')
    await writeFile(imagePath, Buffer.from(PNG_BASE64, 'base64'))
    const configPath = join(dir, 'cordis.yml')
    const source = await readFile(new URL('../profiles/cordis.yml', import.meta.url), 'utf8')
    const withImages = /^\s*images:\s*true\s*$/m.test(source)
      ? source
      : source.replace('model: deepseek-flash\n', 'model: deepseek-flash\n    images: true\n')
    const patched = withImages
      .replace('baseURL: https://api.deepseek.com\n', `baseURL: ${base}\n`)
    assert.notEqual(patched, source, 'the profile must contain the model endpoint')
    await writeFile(configPath, patched, 'utf8')

    process.env.DEEPSEEK_API_KEY = 'test-key'
    process.env.TAVILY_API_KEY = 'test-key'
    try {
      const code = await main(['--config', configPath, '--image', imagePath, '--prompt', 'describe'])
      assert.equal(code, 0)
      assert.equal(requests.length, 1)
      const message = requests[0].messages.at(-1)
      assert.equal(message.role, 'user')
      assert.deepEqual(message.content, [
        { type: 'text', text: 'describe' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
      ])
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
