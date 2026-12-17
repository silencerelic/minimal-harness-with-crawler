# Cordis 教程：构建高并发、持续爬取的 Agent

本教程以“情报雷达”为场景：一个 Agent 持续扫描若干站点，以**有界并发**抓取页面、
隔离单点失败，并把最新内容暴露给模型。示例不是玩具代码，而是本仓库现有
`ctx.web`、`ctx.tools`、`ctx.systemPrompt` 接缝的最小用法。教程示例与仓库中的
M-001 正式实现（[src/core/crawl/](../src/core/crawl/)、[src/core/extract/](../src/core/extract/)、
[src/plugins/tools/crawl/](../src/plugins/tools/crawl/)）用途相同但不逐行对应：正式实现额外包含
同站链接跟进、按域限速、URL 规范化和 JSONL 来源记录。

阅读前只需记住四个概念：

| 概念 | 本教程中的用途 |
|---|---|
| `ctx` | 能力容器；`ctx.web`、`ctx.tools` 等都是服务 |
| 插件 | 挂载 `apply(ctx, config)` 或 `Service` 子类 |
| `inject` | 声明依赖，激活顺序由依赖决定，不靠行序 |
| `ctx.effect()` | 把注册绑定到插件生命周期，卸载时自动回滚 |

---

## 1. 第一个插件：只做一件事

```ts
// src/core/crawl/index.ts
import type { Context } from '@deepseek-ai/cordis'

export const name = 'crawl'

export function apply(ctx: Context): void {
  console.log('crawler plugin mounted')
}
```

`apply` 在插件挂载时执行一次。`name` 用于 Cordis 诊断；`ctx` 不是全局单例，
而是**当前插件作用域**，通过它可以访问本插件声明过的依赖。

---

## 2. 用 `inject` 声明依赖

```ts
export const name = 'crawl'
export const inject = ['web', 'timer']

export function apply(ctx: Context): void {
  // 只有 ctx.web 与 ctx.timer 就绪后，apply 才会被调用
}
```

`inject` 把“先挂载谁”变成依赖声明。上例保证抓取器启动前 web 接缝与定时器
服务已存在；`profiles/cordis.yml` 里的行序不会影响激活顺序。

---

## 3. 把爬虫写成服务

服务是带 `ctx.<key>` 的插件，其他模块通过键找到它，而不是 import 具体实现。

```ts
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import type {} from '../web/index.ts'

export interface Config {
  concurrency?: number
  intervalMs?: number
  timeoutMs?: number
}

export class Crawler extends Service {
  static inject = ['web', 'timer']

  static Config: z<Config> = z.object({
    concurrency: z.number().default(8),
    intervalMs: z.number().default(30_000),
    timeoutMs: z.number().default(10_000),
  })

  private readonly concurrency: number
  private readonly intervalMs: number
  private readonly timeoutMs: number

  constructor(ctx: Context, config: Config) {
    super(ctx, 'crawler')
    this.concurrency = config.concurrency ?? 8
    this.intervalMs = config.intervalMs ?? 30_000
    this.timeoutMs = config.timeoutMs ?? 10_000
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    crawler: Crawler
  }
}

export default Crawler
```

`Service` 构造函数认领 `ctx.crawler`；`Config` 用 schemastery 声明部署参数，
`profiles/cordis.yml` 里的值会先经过校验再传入。`import type {}` 不引入运行时代码，
只为了让定时器与 web 的类型扩展进入本次编译。

---

## 4. 有界并发：固定数量的 worker

持续爬取最容易犯的错是 `Promise.all(urls.map(fetch))`——URL 一多就把并发打满。

```ts
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0

  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await task(items[index]!)
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}
```

只启动 `limit` 个 worker，它们共享一个游标取任务；任何时刻最多 `limit` 个请求
在飞，结果仍按输入顺序写回。并发不是越大越好：按目标站点的限流把值设在 4–16，
需要时再对单域单独限速。仓库里的
[src/core/tools/index.ts](../src/core/tools/index.ts) 用同一模式限制一批工具调用的并发。

---

## 5. 持续运行：队列、去重、不重叠

```ts
export interface CrawlOutcome {
  readonly url: string
  readonly ok: boolean
  readonly status?: number
  readonly text?: string
  readonly error?: string
}

export class Crawler extends Service {
  private readonly pending: string[] = []
  private readonly seen = new Set<string>()
  private running = false

  constructor(ctx: Context, config: Config) {
    super(ctx, 'crawler')
    // ...保存配置...
    ctx.effect(() => ctx.interval(() => void this.drain(), this.intervalMs))
  }

  enqueue(urls: readonly string[]): void {
    this.pending.push(...urls)
  }

  async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const batch = this.pending.splice(0).filter((url) => !this.seen.has(url))
      for (const url of batch) this.seen.add(url)
      await this.crawl(batch)
    } finally {
      this.running = false
    }
  }

  async crawl(urls: readonly string[]): Promise<readonly CrawlOutcome[]> {
    return mapLimit(urls, this.concurrency, (url) => this.fetchOne(url))
  }

  private async fetchOne(raw: string): Promise<CrawlOutcome> {
    // 见下一节
    throw new Error('see next section')
  }
}
```

三个细节决定“持续”是否可靠：

- `running` 防止上一轮没跑完就叠加下一轮；
- `seen` 做一次性去重，生产环境应换成有容量上限的 LRU；
- `ctx.interval` 返回 disposer，`ctx.effect` 把它绑定到插件，卸载时自动清除定时器。

真实站点发现新链接时，在 `crawl/fetched` 监听器里解析出 URL 再
`ctx.crawler.enqueue(...)`，队列就会持续有活；不要在监听器里直接发请求，
否则并发上限会被绕过。

---

## 6. 超时与失败隔离

事件类型先声明，抓取体才能通过 `ctx.waterfall` / `ctx.emit` 获得类型检查：

```ts
declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * 抓取前改写或跳过 URL。
     * @mode waterfall
     */
    'crawl/before-fetch'(url: string, next: () => Promise<string>): Promise<string>

    /** 一次抓取完成。 */
    'crawl/fetched'(url: string, statusCode: number): void

    /** 一次抓取抛错。 */
    'crawl/failed'(url: string, error: unknown): void
  }
}
```

然后给每个 URL 独立的超时与错误边界：

```ts
private async fetchOne(raw: string): Promise<CrawlOutcome> {
  const url = await this.ctx.waterfall('crawl/before-fetch', raw, async () => raw)
  try {
    const page = await this.ctx.web.fetch(
      { url },
      AbortSignal.timeout(this.timeoutMs),
    )
    this.ctx.emit('crawl/fetched', url, page.statusCode)
    return {
      url,
      ok: page.statusCode >= 200 && page.statusCode < 300,
      status: page.statusCode,
      text: page.body.content,
    }
  } catch (error) {
    this.ctx.emit('crawl/failed', url, error)
    return {
      url,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
```

每个 URL 独立 `try/catch`，一个站点超时或 DNS 失败不会拖垮整批；失败被归一化成
结果继续向上传递。`ctx.web.fetch` 把非 2xx 当作正常结果返回，只有传输层失败才抛错。

---

## 7. 用 waterfall 加入抓取策略

```ts
export const name = 'crawl-policy'
export const inject = ['crawler']

export function apply(ctx: Context): void {
  ctx.on('crawl/before-fetch', async (url, next) => {
    const clean = url.replace(/([?&])utm_[^&]+&?/g, '$1').replace(/[?&]$/, '')
    return clean === url ? next() : clean
  })
}
```

`before-fetch` 是 waterfall：每个监听器拿到 URL 和 `next()`。想改写就直接返回新
URL（短路后续监听器）；只做观察就必须调用 `next()` 把控制权交下去。工具管线
`tools/pre-execute`、`tools/execute`、`tools/post-execute` 用的是同一套机制。

---

## 8. 让模型调用：注册 `crawl_urls` 工具

```ts
// src/plugins/tools/crawl/index.ts
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../error/index.ts'
import { defineTool } from '../tools/index.ts'
import type {} from '../system-prompt/index.ts'
import type {} from '../tools/index.ts'
import type {} from '../crawl/index.ts'

export const name = 'tool-crawl'
export const inject = ['tools', 'crawler', 'systemPrompt']

export interface Config {
  maxUrls?: number
  maxChars?: number
}

export const Config: z<Config> = z.object({
  maxUrls: z.number().default(8),
  maxChars: z.number().default(2_000),
})

export function apply(ctx: Context, config: Config): void {
  const maxUrls = config.maxUrls ?? 8
  const maxChars = config.maxChars ?? 2_000

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'crawl_urls',
    description: 'Fetch several pages concurrently and return their text.',
    parameters: {
      type: 'object',
      properties: {
        urls: { type: 'array', items: { type: 'string' } },
      },
      required: ['urls'],
      additionalProperties: false,
    },
    async execute(args) {
      const urls = Array.isArray(args.urls)
        ? args.urls.filter((url): url is string => typeof url === 'string')
        : []
      if (urls.length === 0) {
        throw new HarnessError('crawl_urls needs at least one URL', 'TOOL_INVALID_ARGS')
      }

      const outcomes = await ctx.crawler.crawl(urls.slice(0, maxUrls))
      return outcomes.map((outcome) => outcome.ok
        ? `## ${outcome.url}\n${(outcome.text ?? '').slice(0, maxChars)}`
        : `## ${outcome.url}\nERROR: ${outcome.error}`).join('\n\n')
    },
  })))
}
```

`ctx.tools.register` 返回 disposer，`ctx.effect` 保证插件卸载时工具一起消失。
注册表会先做 schema 校验，工具体只处理合法输入；返回的字符串由 agent-loop
写入 `tool/result` 事件，再投影成模型可见的 `role: 'tool'` 消息。

---

## 9. 加一段模型可见的提示

```ts
ctx.effect(() => ctx.systemPrompt.section({
  name: 'tool-crawl',
  order: 140,
  text: 'Use crawl_urls to fetch several pages at once. '
    + 'Prefer it over repeated single-page fetches.',
}))
```

提示词分段的 `order` 决定装配顺序（现有 web 工具占 110/120，`read` 占 130）。
工具与它的提示段都绑定在同一个插件 fiber 上，插件卸载时一起消失，不会出现
“工具没了、提示还在”的半状态。

---

## 10. 装配插件树

```yaml
- id: timer
  name: '@deepseek-ai/cordis-plugin-timer'

- id: crawl
  name: '#core/crawl'
  config:
    concurrency: 8
    intervalMs: 30000
    timeoutMs: 10000

- id: tool-crawl
  name: '#plugin/tool-crawl'
  config:
    maxUrls: 8
    maxChars: 2000
```

仓库内的 profile 用 `package.json` 的 `imports` 逻辑名引用构建产物，所以移动
插件实现只需要改 `imports` 的 target，profile 不变；修改包名也不会影响 profile。
`mount.ts` 仍接受相对路径（按配置文件所在目录解析）、绝对路径和裸包名。`inject`
决定激活顺序；行序只影响阅读。改完执行 `pnpm build`，再运行：

```sh
DEEPSEEK_API_KEY=... pnpm acd "抓取这三篇文章并总结：https://..."
```

---

## 11. 测试并发上限

```js
// tests/crawl.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import timer from '@deepseek-ai/cordis-plugin-timer'
import WebRuntime from '../lib/core/web/index.js'
import Crawler from '../lib/core/crawl/index.js'

test('crawl respects the configured concurrency', async () => {
  const ctx = new Context()
  await ctx.plugin(timer)
  await ctx.plugin(WebRuntime, { fetchProvider: 'fake' })

  let active = 0
  let peak = 0
  ctx.web.registerFetchProvider({
    id: 'fake',
    available: () => true,
    async fetch(request) {
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active--
      return {
        url: request.url,
        statusCode: 200,
        body: { kind: 'text', content: 'ok' },
        truncated: false,
      }
    },
  })

  await ctx.plugin(Crawler, { concurrency: 3, intervalMs: 60_000 })
  try {
    await ctx.crawler.crawl(['https://a', 'https://b', 'https://c', 'https://d'])
    assert.equal(peak, 3)
  } finally {
    await ctx.fiber.dispose()
  }
})
```

用假 provider 记录活跃请求数，断言峰值等于配置值。测试不联网、不读真实凭据，
这也是 `tests/` 下所有用例的共同约束。

---

## 12. 与现有代码对照

| 本教程主题 | 现有实现 |
|---|---|
| 插件 + Config + effect | [src/plugins/providers/deepseek/index.ts](../src/plugins/providers/deepseek/index.ts) |
| Service 认领 `ctx.<key>` | [src/core/web/index.ts](../src/core/web/index.ts) |
| 有界并发 worker | [src/core/tools/index.ts](../src/core/tools/index.ts) |
| waterfall 管线 | [src/core/tools/index.ts](../src/core/tools/index.ts) 的 `executeOne` |
| 工具 schema 与注册 | [src/plugins/tools/web/search.ts](../src/plugins/tools/web/search.ts) |
| 提示词分段 | [src/plugins/tools/web/search.ts](../src/plugins/tools/web/search.ts) |
| turn/step 驱动 | [src/core/agent-loop/index.ts](../src/core/agent-loop/index.ts) |
| 有界并发主题爬取 + JSONL | [src/core/crawl/index.ts](../src/core/crawl/index.ts) |
| 规则正文/链接抽取 | [src/core/extract/index.ts](../src/core/extract/index.ts) |
| 插件树装配 | [profiles/cordis.yml](../profiles/cordis.yml) |

M-001 已按同一约定实现：`src/core/crawl` 只通过 `ctx.web` 做 I/O，
`src/core/extract` 保持纯函数，`src/plugins/tools/crawl` 只负责模型可见的
schema、校验与摘要渲染。

---

## 13. 上线前检查清单

- [ ] 并发上限来自 Config，不写死在循环里。
- [ ] 每轮抓取有超时，单点失败不取消整批。
- [ ] 定时任务不重叠；去重集合有容量上限。
- [ ] 所有注册都经 `ctx.effect()` / `ctx.on()`，卸载可回滚。
- [ ] waterfall 监听器该调 `next()` 时没有漏掉。
- [ ] 模型能看到的抓取结果都有对应的 session 事件。
- [ ] 测试离线、可重复，并断言并发峰值而不是只看最终结果。
