# agent-crawler-demo

按 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的架构风格搭建的最小 Cordis Agent。

依赖与 DSH 的 `vendor/` 保持一致：`@deepseek-ai/cordis@4.0.6-alpha.1`、
`@deepseek-ai/cordis-plugin-timer@1.1.8-alpha.1`、`@deepseek-ai/schemastery@3.18.6-alpha.1`，
而不是 npm 上游的 `cordis` 与 `@cordisjs/*`。源码中的导入路径同样使用 `@deepseek-ai/*`。

核心设计沿用 dsh 的五条原则：

- **一切皆插件**：模型适配器、工具注册表、会话日志、Agent 循环本身都是可替换的 Cordis 插件。
- **服务即接缝**：每项能力由 Service Definition（接口与注册表）、Service Provider（具体后端）、Consumer（通常是面向模型的工具）三个角色组成。
- **注册即副作用**：所有贡献通过 `ctx.effect()` / `ctx.on()` 安装，插件卸载时自动回滚。
- **事件是扩展点**：事件通过 TypeScript declaration merging 声明，并用 `emit` / `waterfall` / `serial` / `bail` 区分分发语义。
- **模型可见即已记录**：任何进入模型请求的内容都必须能从会话日志重建。

> **当前状态：最小可用实现。** 九个服务、四个面向模型的工具（`web_search`、`web_fetch`、`read`、`crawl_topic`）、DeepSeek 与 Seed（豆包）两个模型适配器、HTTP 抓取与 Firecrawl 抓取、DeepSeek 原生搜索、Brave 与 Tavily 三个搜索 provider、可选的 Tavily + DeepSeek 多 backend 搜索融合（RRF/merge）、带来源溯源的 JSONL 爬取数据资产、本地文件系统，以及带全屏 TUI、行式 REPL 和一次性任务三种模式的 `acd` 启动器都已接通。`pnpm test` 的 164 个行为测试全部离线通过；并已用《影之刃零》完成一次真实主题爬取（40 页）。

## 能力

最小可用 Agent 包含四项工具：

| 工具 | 所属模块 | 依赖的接缝 |
|---|---|---|
| `web_search` | `src/plugins/tools/web` | `ctx.web`（搜索 provider） |
| `web_fetch` | `src/plugins/tools/web` | `ctx.web`（抓取 provider） |
| `read` | `src/plugins/tools/fs` | `ctx.fs` |
| `crawl_topic` | `src/plugins/tools/crawl` | `ctx.crawl`（搜索 + 抓取 + 规则抽取 + JSONL） |

`crawl_topic` 面向“一个主题的几十页深度抓取”：规则生成查询（或模型提供的扩展查询）、
有界并发抓取、同站链接跟进、正文/标题/时间/链接抽取、URL 去重、按域限速，并把文档、失败和
来源链写入 `data/*.jsonl`。对梗、昵称、缩写类主题，模型可以给 `queries` 传 1–8 条扩展
查询（如把“二级功法”扩成“宗门第二招 梗”“What a Day 二级功法”）；无模型的 `acd crawl`
仍然使用规则模板。

## 目录结构

```text
agent-crawler-demo/
├── bin/acd.js                  # 可执行入口，转发到 lib/main.js
├── scripts/crawl-summary.mjs   # 爬取 JSONL 中文查看器
├── scripts/chat-trace.mjs      # 聊天历史工具调用 trace 查看器
├── presets/                    # 可选启动 preset（只做加法，不移动现有 profile）
│   ├── index.yml               # preset id → profile 文件
│   ├── chat.seed.yml           # Seed 对话完整 profile
│   └── README.md
├── src/
│   ├── app/                    # acd 启动器（参数、profile 装载、转录）
│   │   ├── conversation.ts     # UI 无关的会话/turn/取消控制器
│   │   ├── history.ts          # 聊天历史 JSONL 保存、列表与恢复
│   │   └── tui/                # 全屏 TUI：state reducer、render、raw-mode 输入
│   ├── core/                   # 公共契约与服务
│   │   ├── llm/                # ctx.llm：消息/流式词汇 + 适配器接缝
│   │   ├── session/            # ctx.sessions：追加式 SessionEvent 日志
│   │   ├── system-prompt/      # ctx.systemPrompt：提示词分段装配
│   │   ├── tools/              # ctx.tools：工具注册表与执行管线
│   │   ├── agent/              # ctx.agents：Agent 接口与实时注册表
│   │   ├── agent-loop/         # ctx.agentLoop：turn/step 驱动
│   │   ├── web/                # ctx.web：搜索/抓取 provider 接缝
│   │   ├── crawl/              # ctx.crawl：查询、并发抓取、去重、JSONL 数据资产
│   │   ├── fs/                 # ctx.fs：文件系统 provider 接缝
│   │   ├── extract/            # 规则解析：正文、标题、元数据、链接
│   │   ├── error/              # HarnessError
│   │   └── util/               # 共享边界校验（isRecord）
│   ├── plugins/
│   │   ├── providers/          # 模型、抓取与文件系统 provider
│   │   │   ├── deepseek/       # DeepSeek 模型适配器
│   │   │   ├── seed/           # Seed（豆包）模型适配器
│   │   │   ├── openai-compatible/ # 共享 OpenAI 兼容传输（库）
│   │   │   ├── web-fetch-http/      # HTTP 抓取 provider
│   │   │   ├── web-fetch-firecrawl/ # Firecrawl /v2/scrape 抓取 provider
│   │   │   └── fs-local/            # 本地文件系统 provider
│   │   ├── websearch/          # 搜索 provider
│   │   │   ├── deepseek/       # DeepSeek 原生搜索
│   │   │   ├── brave/          # Brave 搜索（不经过模型）
│   │   │   └── tavily/         # Tavily 搜索（不经过模型）
│   │   └── tools/              # 模型可见工具
│   │       ├── web/            # web_search / web_fetch
│   │       ├── crawl/          # crawl_topic
│   │       └── fs/             # read
│   ├── upstream/               # 上游核心包只读快照（不参与构建）
│   └── main.ts                 # 公共导出入口
├── tests/                      # node:test 行为测试（结果写入 tests/output/）
├── docs/                       # 架构说明与模块笔记
├── cordis.yml                  # 最小 profile：完整的 Cordis 插件树
├── cordis.crawl.yml            # 无模型 profile：Brave 搜索 + HTTP 抓取 + 爬取
├── cordis.crawl.deepseek.yml   # 无模型 profile：DeepSeek 搜索 + HTTP 抓取 + 爬取
├── cordis.crawl.firecrawl.yml  # 无模型 profile：DeepSeek 搜索 + Firecrawl 抓取 + 爬取
├── cordis.crawl.tavily.yml     # 无模型 profile：Tavily 搜索 + Firecrawl 抓取 + 爬取
├── cordis.fusion.yml           # 完整 profile：Tavily + DeepSeek 搜索融合 + Firecrawl 抓取
├── cordis.crawl.fusion.yml     # 无模型 profile：Tavily + DeepSeek 搜索融合 + Firecrawl 抓取
├── package.json
├── tsconfig.base.json          # 共享严格编译选项
├── tsconfig.json               # rootDir: src, outDir: lib
└── AGENTS.md                   # 面向后续开发者的约定
```

## 快速开始

```sh
pnpm install
cp .env.example .env   # 默认需要 DEEPSEEK_API_KEY 与 TAVILY_API_KEY
pnpm build             # tsc -b
pnpm test              # 构建后运行 tests/ 下的测试，报告同时写入 tests/output/test-run.txt
```

真实运行默认需要 DeepSeek 凭据（模型与 DeepSeek 搜索共用）；切换 Seed 模型见下文。
把它填在项目根目录的 `.env`
（已被 git 忽略），`pnpm acd` 会自动加载；也可以用 shell 环境变量覆盖：

```sh
pnpm acd                                                    # 交互式 TUI（TTY）
pnpm acd "搜索 Cordis 的插件模型，并读一下 README.md"        # 一次性任务
pnpm acd "用 crawl_topic 抓取《影之刃零》的最新信息，输出数据资产路径"
```

```sh
# 可选：临时覆盖 .env
DEEPSEEK_API_KEY=... pnpm acd "..."
```

`pnpm acd` 进入交互模式，直接输入内容并回车；同一进程内复用插件树和会话，可以连续追问。
一次性命令各自启动新会话，不继承上一条命令的上下文。第二条命令演示搜索、抓取与本地读取；
第三条命令让模型调用主题爬取工具，结果写入 `data/` 下的 JSONL，并返回可继续用 `read`
检查的文件路径。

### 交互式终端对话

不带任务文本运行 `pnpm acd`，在 TTY 中会启动全屏 TUI；`--plain`（或 `ACD_PLAIN=1`）
使用行式 REPL，输出被重定向或通过管道输入时也会自动回退到行式模式。

![信息抓取展示](report-assets/example.png)

![抓取后保存对话文件和爬取的数据记录](report-assets/result.png)

实际终端渲染是文本单元格近似：左上角为品牌和模型状态，中间是对话流，用户消息右对齐，助手回答和工具调用按顺序展开；底部是输入框、发送按钮和状态栏。

输入框使用终端的真实光标位置，而不是只画一个假光标，所以中文输入法的拼音 preedit 会
显示在输入位置。`↑` / `↓` 滚动聊天记录时，标题栏显示 `↑ 历史 N 行 · ↓ 返回底部`；
输入历史移到 `Ctrl+↑` / `Ctrl+↓`，不再和聊天滚动冲突。

| 操作 | 作用 |
|---|---|
| `Enter` | 发送当前输入 |
| 执行中 `Ctrl+C` / `Esc` | 取消当前轮，停止模型请求、搜索、抓取和爬取 |
| 空闲 `Ctrl+C` | 输入非空时清空；输入为空时退出 |
| `Ctrl+D` | 退出 |
| `↑` / `↓` | 滚动当次聊天记录（执行中也有效） |
| `PgUp` / `PgDn` | 按页滚动聊天记录 |
| `Ctrl+↑` / `Ctrl+↓` | 浏览输入历史 |
| `/help` | 显示帮助 |
| `/history` | 选择并打开已保存的对话 |
| `/clear` | 结束当前会话，创建新会话和新 Agent |
| `/provider` | 查看搜索/抓取 provider；`/provider search <id>[,<id>...]`、`/provider fetch <id>` 立即切换 |
| `/exit`、`/quit` | 退出 |

`/provider` 只在当前 profile **已挂载**的 provider 之间切换，立即生效且不重启，
影响后续 `web_search`、`web_fetch` 和 `crawl_topic`。默认 `cordis.yml` 注册了
Tavily/DeepSeek 搜索与 Firecrawl/HTTP 抓取；要加入 Brave，需先挂载
`web-search-brave` 行并提供 `BRAVE_SEARCH_API_KEY`。逗号列表启用运行时融合：

```text
/provider search tavily,deepseek
```

融合会并行查询每个 backend，按规范化 URL 去重，默认用 RRF 排序，并在结果中标注
哪些来源被多个 backend 同时返回。单个 backend 失败不会丢掉其他结果；工具输出会附带
`(partial: …)` 说明。

要固定使用融合，挂载 [`cordis.fusion.yml`](cordis.fusion.yml) 或启动 preset：

```sh
pnpm acd --preset chat.fusion
pnpm acd crawl --preset crawl.fusion "影之刃零"
```

融合是显式 opt-in：每条 `web_search` 查询都会产生 N 次后端调用，成本随 backend
数量线性增长。

![运行时切换搜索 provider](report-assets/backend.png)

取消是协作式的：已经发送的模型请求可能仍会计费；已经提交的 tool call 会先补齐一条
“cancelled” 工具结果，再结束本轮，保证会话历史仍能作为下一次模型请求的合法输入。
没有可取消的 I/O 时（例如本地 `read` 已接近完成），当前操作可能自然跑完。

### 保存与打开聊天历史

每次对话都会自动保存为 JSONL，位置是：

```text
data/acd爬取对话历史/<时间>-<session-id>-<随机后缀>.jsonl
```

第一行是会话头，后续行是该会话的 committed `SessionEvent`。标题取第一条用户消息，
列表按最后修改时间倒序。

- TUI 输入 `/history` 打开选择器：`↑/↓` 选择，`PgUp/PgDn` 翻页，`Enter` 打开，
  `Esc` 返回。
- 行式 REPL 输入 `/history` 列出编号，再输入 `/history <编号>` 打开。
- 打开历史会把事件恢复到新的内存会话，后续消息继续追加到同一个历史文件；回放期间
  暂停写盘，不会把旧事件重复写入。
- 历史文件损坏时，读取该文件会报 `HISTORY_INVALID_FILE`；列表会跳过损坏文件，避免
  一条坏记录阻塞其他对话。

TUI 使用 alternate screen 和 raw mode，退出、异常或收到信号时会恢复终端；会话目前只
保存在内存中，状态栏显示本次会话 id。`--config <path>` 同时适用于 TUI、行式 REPL 和
一次性任务，因此仍然可以用 `cordis.yml` 的 DeepSeek 行或换成 Seed 行。

### 查看工具 trace

TUI 只显示当前可见窗口；对话较长时，早先的 `web_search` 卡片可能已经滚出屏幕。完整的
工具调用链保存在聊天历史 JSONL 中，可以导出成可读文本：

```sh
pnpm chat:trace                                  # 最新一条聊天历史
pnpm chat:trace data/acd爬取对话历史/xxx.jsonl   # 指定历史文件
pnpm chat:trace --turn 1 --preview 300           # 只看第一轮
pnpm chat:trace --full --output report-assets/trace.md
```

输出按轮次列出 `USER`、`TOOL CALL`、参数和 `TOOL RESULT`，包括 `web_search` 和
`web_fetch`。它读取的是已经记录的事件，不会重新调用模型或网络。

### 切换模型 provider

`ctx.llm` 是模型接入的公共契约；具体模型放在 `src/plugins/providers/` 下。
默认挂载 DeepSeek，另有一个 Seed（豆包，Volcengine Ark）适配器。

最省事的方式是用 preset，默认行为不变：

```sh
pnpm acd --list-presets
ARK_API_KEY=... pnpm acd --preset chat.seed
```

`presets/index.yml` 只负责把 preset id 映射到完整 profile；现有 `cordis.yml` 和
crawl profile 不移动、不改名。`chat.seed` 是完整的 [presets/chat.seed.yml](presets/chat.seed.yml)，
除了 `ARK_API_KEY`，默认的 DeepSeek 搜索仍需要 `DEEPSEEK_API_KEY`；`model` 要换成
Ark 控制台里真实可用的模型或 endpoint id。

也可以继续手动把 `cordis.yml` 里的 `llm-deepseek` 行换成 Seed 行：

```sh
ARK_API_KEY=... pnpm acd "..."
```

preset 只影响**启动时加载哪棵插件树**，不支持运行中热切换模型。

一个 profile 只能挂载一个 LLM 适配器；同时挂载两个时 `ctx.llm.resolve()` 会报
`LLM_AMBIGUOUS_ADAPTER`，不会静默挑一个。DeepSeek 与 Seed 共用
`src/plugins/providers/openai-compatible/` 里的传输与 SSE 解析，新增同类 provider
只需要提供 `id`、`label`、凭据、endpoint 和默认模型。

### 不经过模型的直接爬取

`acd crawl <topic>` 挂载无模型 profile [`cordis.crawl.yml`](cordis.crawl.yml)，
直接调用 `ctx.crawl.run()`：Brave 搜索提供种子、HTTP provider 抓取、JSONL 落盘，
全程不需要模型调用，也不需要 `DEEPSEEK_API_KEY`：

```sh
BRAVE_SEARCH_API_KEY=... pnpm acd crawl "影之刃零"
pnpm acd crawl "影之刃零" --site ithome.com --max-pages 20
pnpm acd crawl --config cordis.crawl.yml --help
```

`--site <host>` 会为查询加上 `site:<host>` 限定，只保留该域名及其子域的搜索
种子和后续链接；`--max-pages <n>` 覆盖本次运行的页数上限（1–500）。重定向到站外
会记为失败记录，不会进入数据集。抽取后的正文少于 `minTextChars`（默认 200 字符）
的页面，以及验证码/登录拦截页，同样记为失败记录；把 `minTextChars` 设为 0 可关闭
长度门槛。
没有 Brave key 时，可改用只依赖 `DEEPSEEK_API_KEY` 的
[`cordis.crawl.deepseek.yml`](cordis.crawl.deepseek.yml)：

```sh
pnpm acd crawl "影之刃零" --config cordis.crawl.deepseek.yml
```

该 profile 仍不挂载模型适配器、会话和工具，但搜索走 DeepSeek 原生网页搜索，
会消耗 DeepSeek 额度。

需要抓取 JS 动态页或反爬页时，用
[`cordis.crawl.firecrawl.yml`](cordis.crawl.firecrawl.yml) 把下载环节换成
Firecrawl `/v2/scrape`：

```sh
FIRECRAWL_API_KEY=... pnpm acd crawl "影之刃零" --config cordis.crawl.firecrawl.yml
```

`FIRECRAWL_API_KEY` 是可选的：不设置时走 Firecrawl 的匿名低速率；搜索仍走
DeepSeek。Firecrawl 只替换抓取 provider，去重、同站跟进、正文抽取和 JSONL
溯源仍由 `ctx.crawl` 负责。默认的 `cordis.yml` 已把抓取接缝指向 Firecrawl
（`fetchProvider: firecrawl`），因此 LLM 驱动的 `crawl_topic` 也走 Firecrawl；
若要回到匿名 HTTP 抓取，把该字段改回 `http` 即可。

默认对话 profile 的搜索接缝是 Tavily（`searchProvider: tavily`）。无模型爬取
可以用 [`cordis.crawl.tavily.yml`](cordis.crawl.tavily.yml)，一次组合 Tavily
搜索与 Firecrawl 抓取：

```sh
TAVILY_API_KEY=... FIRECRAWL_API_KEY=... pnpm acd crawl "影之刃零" --preset crawl.tavily
```

它先打印爬取页数、数据集绝对路径、站点过滤数量、查询和失败数，再列出来源 URL；
退出码 0 表示爬取完成。若要复用完整插件树（例如同时保留模型工具），用
`--config cordis.yml`。
默认 `cordis.yml` 的搜索 provider 是 Tavily（`searchProvider: tavily`）。要换成
Brave 或 DeepSeek，挂载对应插件行并把 `searchProvider` 改成 `brave` / `deepseek`。

多 backend 融合爬取用 [`cordis.crawl.fusion.yml`](cordis.crawl.fusion.yml)：Tavily
与 DeepSeek 并行供种，RRF 合并后交给 Firecrawl 抓取：

```sh
TAVILY_API_KEY=... DEEPSEEK_API_KEY=... pnpm acd crawl "影之刃零" --preset crawl.fusion
```

文档记录的 `discoveredBy` 会写明哪些 backend 首次发现该 URL；某个 backend 失败时，
其余 backend 的种子仍会继续抓取，失败写入带 `provider` 的 `search-failure` 记录。

### 查看爬取数据（中文）

`pnpm crawl:view` 会读取 `data/` 下最新的 JSONL，用中文标签输出标题、来源、
发布时间、抓取时间和正文摘要：

```sh
pnpm crawl:view                              # 最新数据集，前 10 条
pnpm crawl:view --all                        # 全部文档
pnpm crawl:view --failures                   # 同时显示抓取/搜索失败
pnpm crawl:view --host pbz.s-game.com --full # 按站点筛选并显示完整正文
pnpm crawl:view --keyword 延期               # 按标题/正文关键词筛选
pnpm crawl:view data/某次抓取.jsonl           # 指定数据集
```

数据文件本身仍是标准 JSONL；查看器只做格式化，不修改原始数据。

`acd` 从 profile 装载插件树（相对路径按配置文件所在目录解析）。交互模式在一个进程内
复用会话，逐行驱动 `turn/start → assistant/message → tool/call → tool/result → turn/end`；
一次性 Agent 模式把任务文本写入会话日志，跑完一轮后打印完整转录；`acd crawl` 模式跳过
模型，直接运行爬取并打印结果。`--config <path>` 可切换 profile，`--help` 查看用法。

缺少凭据时启动器在挂载阶段失败（`LLM_CREDENTIAL_MISSING`、
`LLM_MODEL_MISSING` 或 `WEB_CREDENTIAL_MISSING`），需要凭据的 provider 不会发出
匿名请求；Firecrawl 的匿名低速率是显式例外。HTTP 非 2xx、非法 URL、未知
provider 等都返回带 `code` 的 `HarnessError`。

### 行为要点

- **模型适配器**：DeepSeek 与 Seed（豆包）都走 OpenAI 兼容的
  `POST /chat/completions`，共享同一套 SSE 流式分片与 `tool_calls` 增量累积；
  Seed 额外请求 `stream_options.include_usage`，并在挂载时要求显式 `model`。
- **网页搜索**：默认走 Tavily Search API（`POST /search`，Bearer key，
  `search_depth` 默认 `advanced`），映射 `results[].{url,title,content}`。
  可换成 DeepSeek Anthropic 兼容端点的原生 `web_search` 工具（从
  `web_search_tool_result` 与引用块中提取结果），或 Brave Web Search API
  （`/res/v1/web/search`，映射 `web.results`）。三者未返回结果时都报
  `WEB_SEARCH_NO_RESULTS`。`searchProviders` 配置启用融合：有界并发扇出、
  规范化 URL 去重、`merge` 或 `rrf` 排序、每 backend 超时、部分失败诊断和
  `foundBy` 溯源；全部失败报 `WEB_SEARCH_ALL_FAILED`。
- **网页抓取**：HTTP provider 手动跟随重定向、限制字节/字符数、按内容类型区分
  HTML 与纯文本；Firecrawl provider 调用 `/v2/scrape` 处理 JS/反爬页面，返回 HTML
  并保留元数据。两者都把目标页非 2xx 作为结果返回而不是抛出。
- **主题爬取**：规则生成查询，种子来自 `ctx.web.search`，可用 `site` 限定域名及其
  子域；抓取按全局并发上限和单域串行/间隔执行，同站链接最多跟进一层，URL 规范化
  去重，单次请求可覆盖页数上限；规则抽取优先取最大的
  `<article>` / `<main>`，否则取占正文多数的 class/id 标记内容容器，再剔除导航、
  侧栏、页脚和链接密集型容器，解码常见命名与
  数字实体，内联标签不拆词；标题、正文、时间、作者、描述和链接写入 JSONL，并带抓取
  时间、内容哈希和来源。
- **文件读取**：路径按会话 `cwd` 解析，支持 `offset` / `limit` 行窗口与字节截断，
  errno 映射为结构化错误。
- **工具管线**：`tools/pre-execute` → `tools/execute` → `tools/post-execute`
  waterfall，JSON Schema 子集校验，单个工具失败不拖垮同批其他调用。
- **模型可见即已记录**：用户、助手和工具结果都以带稳定 `id` 与 `source` 的
  `Message` 写入会话事件；`deriveMessages()` 直接返回这些消息，工具结果不再伪装成
  `tool-result` 内容块。助手消息记录解析出的 provider/model 路由。

## 实现里程碑

以下里程碑均已落地到最小可用程度，并由 `tests/` 下的行为测试覆盖：

1. `session`：追加式事件日志、`deriveMessages()` 投影。
2. `core/llm` + `providers/deepseek` + `providers/seed`：适配器注册、
   `llm/stream` waterfall、block/delta 流协议、`BlockAssembler` 装配，以及共享的
   OpenAI 兼容传输。
3. `core/tools`：作用域注册表、`tools/pre-execute` → `execute` → `post-execute` 管线。
4. `core/agent` + `core/agent-loop`：turn/step 生命周期、工具调用循环、失败关闭日志。
5. `core/web` + 五个 provider：DeepSeek / Brave / Tavily 搜索与 HTTP / Firecrawl 抓取，单选与多 backend 融合（RRF/merge）、部分失败诊断和可用的结构化错误。
6. `core/fs` + `providers/fs-local`：路径解析与读取窗口。
7. `plugins/tools/web` + `plugins/tools/fs`：工具 schema、校验、输出渲染。
8. `app`：profile 装载、全屏 TUI、行式 REPL、一次性 headless 运行、转录打印，以及 `acd crawl` 无模型直连爬取。
9. `core/extract` + `core/crawl` + `plugins/tools/crawl`：规则抽取、有界并发主题爬取、来源溯源和 JSONL 数据资产。

仍未实现：事件抽取与因果归因、会话持久化/回放、`profile` / `bundle` 补丁层、
审批与沙箱策略、按 Agent 的作用域注册。每个新里程碑都应同时补齐测试、类型契约与 README。

## 文档

- [docs/project.md](docs/project.md)：项目目标、需求清单、边界与决策记录（M-001 已完成《影之刃零》真实验收）。
- [docs/cordis-tutorial.md](docs/cordis-tutorial.md)：案例驱动教程，用“持续高并发爬取”场景讲解插件、服务、`effect`、waterfall 与工具注册。
- [docs/architecture.md](docs/architecture.md)：架构与扩展点说明。
- [docs/packages/](docs/packages/)：每个 core 服务、provider 与工具的职责和扩展点；模型接入见 `llm.md`、`llm-deepseek.md`、`llm-seed.md`。
- [docs/cli-production-guide.md](docs/cli-production-guide.md)：从爬虫 CLI 到生产化与通用程序开发的阶段化学习路线。

## 约定

详见 [AGENTS.md](AGENTS.md)。三条最重要的：

- 新能力挂在已文档化的扩展点上，不改 agent loop。
- 每个注册都有 disposer；使用 `ctx.effect()`，不要手工管理生命周期。
- `router` 层与具体实现分离：工具模块只声明 schema 和校验，provider 模块只做 I/O。

## License

MIT，见 [LICENSE](LICENSE)。`src/upstream/` 保留其上游 MIT 许可证与 `UPSTREAM.json` 溯源信息。
