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

> **当前状态：最小可用实现。** 十个服务、六个面向模型的工具（`web_search`、`web_fetch`、`read`、`crawl_topic`、`build_timeline`、`calculate_changes`）、DeepSeek 模型适配器、HTTP 抓取与 Firecrawl 抓取、DeepSeek 原生搜索、Brave、Tavily 与 Serper 四个搜索 provider、可选的 Tavily + DeepSeek 多 backend 搜索融合（RRF/merge）、带来源溯源的 JSONL 爬取数据资产、本地文件系统，以及带全屏 TUI、行式 REPL 和一次性任务三种模式的 `acd` 启动器（可选图片输入：一次性 `--image` 或 TUI 拖入）都已接通。`pnpm test` 可离线运行行为测试。项目已用《影之刃零》完成一次真实主题爬取（40 页）。

## 能力

最小可用 Agent 包含六项工具：

| 工具 | 所属模块 | 依赖的接缝 |
|---|---|---|
| `web_search` | `src/plugins/tools/web` | `ctx.web`（搜索 provider） |
| `web_fetch` | `src/plugins/tools/web` | `ctx.web`（抓取 provider） |
| `read` | `src/plugins/tools/fs` | `ctx.fs` |
| `crawl_topic` | `src/plugins/tools/crawl` | `ctx.crawl`（搜索 + 抓取 + 规则抽取 + JSONL） |
| `build_timeline`、`calculate_changes` | `src/plugins/tools/timeline` | [`ctx.timeline`](docs/packages/timeline.md) |

`crawl_topic` 面向“一个主题的几十页深度抓取”：规则生成查询（或模型提供的扩展查询）、
有界并发抓取、同站链接跟进、正文/标题/时间/链接抽取、URL 去重、按域限速，并把文档、失败和
来源链写入 `data/*.jsonl`。对梗、昵称、缩写类主题，模型可以给 `queries` 传 1–8 条扩展
查询（如把“二级功法”扩成“宗门第二招 梗”“What a Day 二级功法”）；无模型的 `acd crawl`
仍然使用规则模板。

## 目录结构

```text
agent-crawler-demo/
├── bin/acd.js                  # 可执行入口，转发到 lib/main.js
├── bin/acd-bench.js            # Harness-Bench 固定 6 参数 Agent 入口
├── scripts/crawl-summary.mjs   # 爬取 JSONL 中文查看器
├── scripts/chat-trace.mjs      # 聊天历史工具调用 trace 查看器
├── presets/                    # 可选启动 preset（只做加法，指向 profiles/）
│   ├── index.yml               # preset id → profile 文件
│   ├── crawl.fallback.yml      # Firecrawl → HTTP 降级爬取 preset
│   └── README.md
├── src/
│   ├── app/                    # acd 启动器（参数、profile 装载、转录）
│   │   ├── conversation.ts     # UI 无关的会话/turn/取消控制器
│   │   ├── history.ts          # 聊天历史 JSONL 保存、列表与恢复
│   │   ├── image.ts            # 图片读取、校验、base64 与拖入路径解析
│   │   ├── bench.ts            # Harness-Bench 任务、附件、trace 与 submission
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
│   │   │   ├── openai-compatible/ # 共享 OpenAI 兼容传输（库）
│   │   │   ├── web-fetch-http/      # HTTP 抓取 provider
│   │   │   ├── web-fetch-firecrawl/ # Firecrawl /v2/scrape 抓取 provider
│   │   │   └── fs-local/            # 本地文件系统 provider
│   │   ├── websearch/          # 搜索 provider
│   │   │   ├── deepseek/       # DeepSeek 原生搜索
│   │   │   ├── brave/          # Brave 搜索（不经过模型）
│   │   │   ├── tavily/         # Tavily 搜索（不经过模型）
│   │   │   └── serper/         # Serper Google 搜索（不经过模型）
│   │   └── tools/              # 模型可见工具
│   │       ├── web/            # web_search / web_fetch
│   │       ├── crawl/          # crawl_topic
│   │       └── fs/             # read
│   ├── upstream/               # 上游核心包只读快照（不参与构建）
│   └── main.ts                 # 公共导出入口
├── tests/                      # node:test 行为测试（结果写入 tests/output/）
├── docs/                       # 架构说明与模块笔记
├── profiles/                   # Cordis profile（插件树）集合
│   ├── cordis.yml              # 最小 profile：完整的 Cordis 插件树
│   ├── cordis.bench.yml        # Bench profile：Tavily + Serper 融合搜索 + Firecrawl 抓取
│   ├── cordis.fusion.yml       # 完整 profile：Tavily + DeepSeek 搜索融合 + Firecrawl 抓取
│   ├── cordis.crawl.yml        # 无模型 profile：Brave 搜索 + HTTP 抓取 + 爬取
│   ├── cordis.crawl.deepseek.yml   # 无模型 profile：DeepSeek 搜索 + HTTP 抓取 + 爬取
│   ├── cordis.crawl.firecrawl.yml  # 无模型 profile：DeepSeek 搜索 + Firecrawl 抓取 + 爬取
│   ├── cordis.crawl.tavily.yml     # 无模型 profile：Tavily 搜索 + Firecrawl 抓取 + 爬取
│   └── cordis.crawl.fusion.yml     # 无模型 profile：Tavily + DeepSeek 搜索融合 + Firecrawl 抓取
├── package.json                # 包信息 + imports 逻辑名映射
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

真实运行默认需要 DeepSeek 凭据（模型与 DeepSeek 搜索共用）；模型与搜索 provider 的配置见下文。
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

### 使用 Serper 搜索

在项目根目录的 `.env` 中填写 `SERPER_API_KEY`。`chat.serper` 还需要
`DEEPSEEK_API_KEY` 来运行对话模型，`crawl.serper` 只需要 Serper 凭据。
两个预设都使用 Serper 获取搜索结果，并通过 HTTP 抓取网页。

```sh
pnpm acd --preset chat.serper "用 web_search 搜索 Cordis 插件开发文档，并给出来源"
pnpm acd crawl --preset crawl.serper --max-pages 3 "Cordis 插件开发文档"
```

插件配置见 [Serper provider 文档](docs/packages/web-search-serper.md)。

### 交互式终端对话

不带任务文本运行 `pnpm acd`，在 TTY 中会启动全屏 TUI；`--plain`（或 `ACD_PLAIN=1`）
使用行式 REPL，输出被重定向或通过管道输入时也会自动回退到行式模式。

![信息抓取展示](report-assets/example.png)

![抓取后保存对话文件和爬取的数据记录](report-assets/result.png)

实际终端渲染是文本单元格近似：左上角为品牌和模型状态，中间是对话流，用户消息右对齐；助手回答使用带标题的边框卡片，并支持标题、列表、引用、代码块等轻量 Markdown；工具调用按顺序展开，`crawl_topic` 的结果解析为主题、页面/查询/失败、数据集路径和编号来源列表的对齐卡片。底部是输入框、发送按钮和状态栏。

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
| `/provider` | 查看搜索/抓取 provider；`/provider search <id>[,<id>...]`、`/provider fetch <id>[,<id>...]` 立即切换 |
| `/exit`、`/quit` | 退出 |

`/provider` 只在当前 profile **已挂载**的 provider 之间切换，立即生效且不重启，
影响后续 `web_search`、`web_fetch` 和 `crawl_topic`。默认 `profiles/cordis.yml` 用
`searchProviders: [tavily, deepseek]` 启用搜索融合，抓取优先使用 Firecrawl，必要时回退到公开 HTTP。
要加入 Brave，需先挂载 `web-search-brave` 行并提供 `BRAVE_SEARCH_API_KEY`。
在运行时用逗号列表选择融合的 provider：

```text
/provider search tavily,deepseek
```

融合会并行查询每个 backend，按规范化 URL 去重，默认用 RRF 排序，并在结果中标注
哪些来源被多个 backend 同时返回。单个 backend 失败不会丢掉其他结果；工具输出会附带
`(partial: …)` 说明。

默认对话及 Bench profile 使用 `fetchProviders: [firecrawl, http]`。抓取失败、
返回空壳、限流或服务端错误时，可用公开 HTTP 获取原始响应。目标站的 401/403、
登录页和验证页会结束当前抓取。发生降级时，`web_fetch` 会列出各次尝试的状态，
爬取数据用 `fetchedBy` 记录来源。用以下命令可在当前对话中切回单一抓取 provider。

```text
/provider fetch firecrawl
```

两个入口都支持在同一轮复用抓取、按位置阅读长文档、从 JSON 定位记录、按需读取源图，
以及检查已取得记录中的字段、极值和日期区间。参阅 [web 工具](docs/packages/tool-web.md)。

无模型的爬取任务可以用专门的 resilient preset：

```sh
DEEPSEEK_API_KEY=... pnpm acd crawl --preset crawl.fallback "影之刃零"
```

要固定使用融合，挂载 [`profiles/cordis.fusion.yml`](profiles/cordis.fusion.yml) 或启动 preset：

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
一次性任务，因此仍然可以用 `profiles/cordis.yml` 的 DeepSeek 行。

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

### 模型 provider

`ctx.llm` 是模型接入的公共契约；模型适配器放在 `src/plugins/providers/` 下。
当前内置的是 DeepSeek（`llm-deepseek`），通过共享的
`src/plugins/providers/openai-compatible/` 传输访问 `POST /chat/completions`。

一个 profile 只能挂载一个 LLM 适配器；同时挂载两个时 `ctx.llm.resolve()` 会报
`LLM_AMBIGUOUS_ADAPTER`，不会静默挑一个。要接入其他 OpenAI-compatible 模型，
新增一个 `LlmAdapter` 插件（或复用共享传输），并在 profile 中替换 `llm-deepseek`
行。运行中不热切换模型；切换模型就是切换 profile。

`presets/index.yml` 只负责把 preset id 映射到完整 profile；核心 profile 统一放在
[`profiles/`](profiles/)，preset 只做加法。可用 preset 用
`pnpm acd --list-presets` 查看。

### 图片输入（最小多模态）

一次性任务可以附带一张本地图片：

```sh
pnpm acd --image ./photo.png "描述这张图片的主要内容"
```

交互式全屏 TUI 支持拖入图片：把图片文件拖到终端，路径会像粘贴一样进入输入框，
稍后自动转成附件；也可以直接输入 `/image <路径>`。附件以 chip 形式显示在输入框
上方（序号 + 文件名），空输入时按 Backspace 移除最后一张，再按 Enter 发送。

- 支持 PNG、JPEG、WebP、GIF，单文件上限 10 MB。
- `--image` 只用于一次性任务，不能和 `crawl` 组合；行式 REPL（`--plain`）暂不
  支持附件预览，建议使用全屏 TUI。
- 图片会以 base64 写入 session/history，转录中显示为 `[图片: 文件名]`。
- 终端里的“预览”是附件 chip（文件名/类型），不是像素缩略图。
- **模型必须支持图片输入**：默认 profile 已为 `deepseek-flash` 开启 `images: true`，
  并已实测接受 `image_url` 图片输入。如果换成其他模型，请确认其支持视觉；不支持时
  关闭 `images` 或换回文本模型。
- 当前只支持用户输入图片；工具返回图片、模型生成图片、音频/视频都还未接入。

如果换成其他支持视觉的 OpenAI-compatible 模型，保持 `images: true` 并替换 `model`：

```yaml
- id: llm-deepseek
  name: '#plugin/llm-deepseek'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
    baseURL: <provider-base-url>
    model: <vision-model>
    images: true
```

### Harness-Bench 接入

`acd-bench` 是按 Harness-Bench 固定契约运行的一次性 Agent：

```sh
acd-bench \
  --baseurl <模型地址> \
  --key <临时凭据> \
  prompt "<完整提示词>"
```

只接受这 6 个参数，不需要额外传脚本路径、模型名或交互选项。请求发往
`<baseurl>/chat/completions`，使用 `Authorization: Bearer <key>` 和 `stream: false`，
并读取完整 JSON 响应。模型名读取
`ACD_BENCH_MODEL`；未设置时读取 `profiles/cordis.bench.yml` 中
`llm-deepseek` 的 `model`（当前 `deepseek-flash`）。

- 继承 Runner 的认证代理与临时 CA。配置代理时，模型请求经代理发出。
- 下载 prompt 中的 `![附件 N](URL)` 图片和 `[附件 N](URL)` 文件。
- `image/*` 作为图片内容块发送；其他文件落在临时目录，并把绝对路径追加到 prompt，
  供 `read` 工具读取。
- stdout 只输出一个 `<hb_result>...</hb_result>` 标记块，块内只有
  `answer`、`outputs`、`trace` 三个字段；日志和错误走 stderr；`--key` 在输出和
  trace 中替换为 `[redacted]`。
- 成功提交须有非空的最终文本回答，退出码为 0。任务失败时，`answer` 包含错误信息，
  进程以非零状态码退出。若在记录会话前失败，trace 保留脱敏后的原始任务提示词。
- `trace` 是绝对 `.jsonl` 路径，每行一个对象，从 0 连续编号，使用 Unix 毫秒时间戳；
  带签名的附件链接在轨迹中只保留附件编号。
- Bench 专用的 `write_file` 在启动目录创建新文本文件，并用 `{path, content}` 声明
  产物。没有产物时 `outputs` 为 `[]`。
- 使用 [`profiles/cordis.bench.yml`](profiles/cordis.bench.yml)，融合 Tavily 和 Serper 的网页搜索结果，
  页面抓取优先使用 Firecrawl，遇到可回退的故障时使用公开 HTTP。模型调用使用 Runner 下发的地址和凭据。
- Bench 模型请求遇到 HTTP 502、503、504 时，在原有时间预算内最多重试两次，
  分别等待 2 秒和 5 秒。同批搜索只压缩同一网址的完全重复摘要。同一主机连续抓取
  失败两次后，工具提示换来源，后续请求仍可执行。
- 历史累计值问题会在首次检索前核对截止日期。搜索记录按来源保留网址、观测时间、
  日期标签和不同的摘要。模型用活动列表核对区间增减，缺少完整记录时说明缺口。
  具体规则见 [Bench 文档](docs/packages/bench.md)。
- 和 `pnpm acd` 一样优先加载任务 cwd 的 `.env`，再回退到仓库根目录 `.env`，
  读取 `TAVILY_API_KEY`、`SERPER_API_KEY` 和可选的 `FIRECRAWL_API_KEY`；已存在的环境变量优先。设置
  `ACD_BENCH_LOAD_ENV=0` 可禁用 `.env` 加载。
- PDF/DOCX 附件不会自动转文本。

在 Harness-Bench 中把 Agent executable 指向该文件（先 `pnpm build`）：

```sh
harness-bench run --data-id <bench@version> -- /agent-crawler-demo/bin/acd-bench.js
```

详见 [docs/packages/bench.md](docs/packages/bench.md)。

### 不经过模型的直接爬取

`acd crawl <topic>` 挂载无模型 profile [`profiles/cordis.crawl.yml`](profiles/cordis.crawl.yml)，
直接调用 `ctx.crawl.run()`：Brave 搜索提供种子、HTTP provider 抓取、JSONL 落盘，
全程不需要模型调用，也不需要 `DEEPSEEK_API_KEY`：

```sh
BRAVE_SEARCH_API_KEY=... pnpm acd crawl "影之刃零"
pnpm acd crawl "影之刃零" --site ithome.com --max-pages 20
pnpm acd crawl --config profiles/cordis.crawl.yml --help
```

`--site <host>` 会为查询加上 `site:<host>` 限定，只保留该域名及其子域的搜索
种子和后续链接；`--max-pages <n>` 覆盖本次运行的页数上限（1–500）。重定向到站外
会记为失败记录，不会进入数据集。抽取后的正文少于 `minTextChars`（默认 200 字符）
的页面，以及验证码/登录拦截页，同样记为失败记录；把 `minTextChars` 设为 0 可关闭
长度门槛。
没有 Brave key 时，可改用只依赖 `DEEPSEEK_API_KEY` 的
[`profiles/cordis.crawl.deepseek.yml`](profiles/cordis.crawl.deepseek.yml)：

```sh
pnpm acd crawl "影之刃零" --config profiles/cordis.crawl.deepseek.yml
```

该 profile 仍不挂载模型适配器、会话和工具，但搜索走 DeepSeek 原生网页搜索，
会消耗 DeepSeek 额度。

需要抓取 JS 动态页或反爬页时，用
[`profiles/cordis.crawl.firecrawl.yml`](profiles/cordis.crawl.firecrawl.yml) 把下载环节换成
Firecrawl `/v2/scrape`：

```sh
FIRECRAWL_API_KEY=... pnpm acd crawl "影之刃零" --config profiles/cordis.crawl.firecrawl.yml
```

`FIRECRAWL_API_KEY` 是可选的：不设置时走 Firecrawl 的匿名低速率；搜索仍走
DeepSeek。Firecrawl 只替换抓取 provider，去重、同站跟进、正文抽取和 JSONL
溯源仍由 `ctx.crawl` 负责。独立的无模型爬取可使用 `--preset crawl.fallback`，
在 Firecrawl 请求失败时按顺序回退到匿名 HTTP。

默认对话 profile 使用 Tavily + DeepSeek 融合搜索，Bench 使用 Tavily + Serper。无模型爬取
可以用 [`profiles/cordis.crawl.tavily.yml`](profiles/cordis.crawl.tavily.yml)，一次组合 Tavily
搜索与 Firecrawl 抓取：

```sh
TAVILY_API_KEY=... FIRECRAWL_API_KEY=... pnpm acd crawl "影之刃零" --preset crawl.tavily
```

它先打印爬取页数、数据集绝对路径、站点过滤数量、查询和失败数，再列出来源 URL；
退出码 0 表示爬取完成。若要复用完整插件树（例如同时保留模型工具），用
`--config profiles/cordis.yml`。
要在 profile 中只使用一个搜索 provider，挂载对应插件行，并把 `searchProviders` 替换成
`searchProvider: <id>`。例如，`searchProvider: deepseek` 只使用 DeepSeek 搜索。

多 backend 融合爬取用 [`profiles/cordis.crawl.fusion.yml`](profiles/cordis.crawl.fusion.yml)：Tavily
与 DeepSeek 并行供种，RRF 合并后交给 Firecrawl 抓取：

```sh
TAVILY_API_KEY=... DEEPSEEK_API_KEY=... pnpm acd crawl "影之刃零" --preset crawl.fusion
```

文档记录的 `discoveredBy` 会写明哪些 backend 首次发现该 URL；某个 backend 失败时，
其余 backend 的种子仍会继续抓取，失败写入带 `provider` 的 `search-failure` 记录。
抓取走降级链时，记录还会带 `fetchedBy`，标明这一页实际由 Firecrawl 还是 HTTP 抓取。

### 查看爬取数据（中文）

`pnpm crawl:view` 会读取 `data/` 下最新的 JSONL，用中文标签输出标题、来源、
发布时间、抓取来源、抓取时间和正文摘要：

```sh
pnpm crawl:view                              # 最新数据集，前 10 条
pnpm crawl:view --all                        # 全部文档
pnpm crawl:view --failures                   # 同时显示抓取/搜索失败
pnpm crawl:view --host pbz.s-game.com --full # 按站点筛选并显示完整正文
pnpm crawl:view --keyword 延期               # 按标题/正文关键词筛选
pnpm crawl:view data/某次抓取.jsonl           # 指定数据集
```

数据文件本身仍是标准 JSONL；查看器只做格式化，不修改原始数据。

`acd` 从 profile 装载插件树。仓库内的 profile 通过 `package.json` 的 `imports`
逻辑名引用插件（如 `#plugin/web-search-tavily`），移动插件实现只需改 `imports`
的 target，profile 不变；修改包的 `name` 也不影响 profile。`mount.ts` 仍接受
相对路径、绝对路径和裸包名，供外部 profile 使用。交互模式在一个进程内
复用会话，逐行驱动 `turn/start → assistant/message → tool/call → tool/result → turn/end`；
一次性 Agent 模式把任务文本写入会话日志，跑完一轮后打印完整转录；`acd crawl` 模式跳过
模型，直接运行爬取并打印结果。`--config <path>` 可切换 profile，`--help` 查看用法。

缺少凭据时启动器在挂载阶段失败（`LLM_CREDENTIAL_MISSING`、
`LLM_MODEL_MISSING` 或 `WEB_CREDENTIAL_MISSING`），需要凭据的 provider 不会发出
匿名请求；Firecrawl 的匿名低速率是显式例外。HTTP 非 2xx、非法 URL、未知
provider 等都返回带 `code` 的 `HarnessError`。

### 行为要点

- **模型适配器**：DeepSeek 走 OpenAI 兼容的 `POST /chat/completions`，
  使用同一套 SSE 流式分片与 `tool_calls` 增量累积。
- **网页搜索**：默认融合 Tavily Search API（`POST /search`，Bearer key，
  `search_depth` 默认 `advanced`），映射 `results[].{url,title,content}`。
  以及 DeepSeek Anthropic 兼容端点的原生 `web_search` 工具（从
  `web_search_tool_result` 与引用块中提取结果）。其他预设可使用 Brave Web Search API
  （`/res/v1/web/search`，映射 `web.results`）或 Serper（`POST /search`，映射 `organic`）。未返回结果时报告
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
2. `core/llm` + `providers/deepseek`：适配器注册、`llm/stream` waterfall、
   block/delta 流协议、`BlockAssembler` 装配，以及共享的 OpenAI 兼容传输。
3. `core/tools`：作用域注册表、`tools/pre-execute` → `execute` → `post-execute` 管线。
4. `core/agent` + `core/agent-loop`：turn/step 生命周期、工具调用循环、失败关闭日志。
5. `core/web` + 六个 provider：DeepSeek / Brave / Tavily / Serper 搜索与 HTTP / Firecrawl 抓取，单选与多 backend 融合（RRF/merge）、部分失败诊断和可用的结构化错误。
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
- [docs/packages/](docs/packages/)：每个 core 服务、provider 与工具的职责和扩展点；模型接入见 `llm.md`、`llm-deepseek.md`，评测入口见 `bench.md`。
- [docs/cli-production-guide.md](docs/cli-production-guide.md)：从爬虫 CLI 到生产化与通用程序开发的阶段化学习路线。

## 约定

详见 [AGENTS.md](AGENTS.md)。三条最重要的：

- 新能力挂在已文档化的扩展点上，不改 agent loop。
- 每个注册都有 disposer；使用 `ctx.effect()`，不要手工管理生命周期。
- `router` 层与具体实现分离：工具模块只声明 schema 和校验，provider 模块只做 I/O。

## License

MIT，见 [LICENSE](LICENSE)。`src/upstream/` 保留其上游 MIT 许可证与 `UPSTREAM.json` 溯源信息。
