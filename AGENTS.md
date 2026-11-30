# AGENTS.md

本仓库是一个最小可用的 Cordis Agent harness，遵循
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的架构：
每项能力都是插件；服务是接缝；注册是可回滚的副作用。

这棵插件树以刻意较小的规模端到端实现：两个模型适配器（DeepSeek 与
Seed/豆包）、DeepSeek、Brave 与 Tavily 三个搜索 provider、HTTP 与 Firecrawl
两个抓取 provider、一个文件系统 provider，以及四个模型可见工具
（`web_search`、`web_fetch`、`read`、`crawl_topic`）。主题爬取由 `ctx.crawl`
提供有界并发、同站链接跟进、规则抽取和 JSONL 来源溯源。所有能力都由离线行为
测试覆盖；真实运行需要 `DEEPSEEK_API_KEY` 和 `TAVILY_API_KEY`（或 `ARK_API_KEY`
用于 Seed 模型）。
每次只扩展一个接缝，并同时补齐它的测试与文档，而不是在现有 `apply()` 内部继续
堆叠行为。

## 目录结构

```
src/core/<service>/            公共契约与服务（llm、web、crawl、fs、tools、……）
  index.ts                     Service 子类或服务入口
  types.ts                     服务词汇（非平凡时）
src/core/extract/              规则抽取辅助（纯函数，不是插件）
src/core/error/  src/core/util/ 共享边界校验与错误
src/plugins/providers/         模型、抓取与文件系统 provider
  deepseek/  seed/             模型适配器（adapter.ts + index.ts）
  web-fetch-*/                 抓取 provider
  fs-local/                    文件系统 provider
  openai-compatible/           共享 OpenAI 兼容传输（库，不是插件）
src/plugins/websearch/         搜索 provider（deepseek/、brave/、tavily/）
src/plugins/tools/             模型可见工具实现（web、crawl、fs）
presets/                       可选启动 preset；index.yml 映射到完整 profile
src/app/                       `acd` 启动器（参数、profile 装载、转录）
  conversation.ts              UI 无关的会话/turn/取消控制器
  history.ts                   聊天历史 JSONL 保存、列表与恢复
  repl.ts / tui/               行式 REPL 与全屏 TUI（state、render、raw-mode 输入）
src/main.ts                    公共导出入口
src/upstream/                  上游核心包只读快照（不参与构建）
bin/acd.js                     可执行文件，转发到 lib/main.js
tests/                         node:test 行为测试套件
scripts/chat-trace.mjs         聊天历史工具 trace 查看器
cordis.yml                     完整的最小 profile
cordis.crawl.yml               无模型爬取 profile（Brave 搜索 + HTTP 抓取 + crawl）
cordis.crawl.deepseek.yml      无模型爬取 profile（DeepSeek 搜索 + HTTP 抓取 + crawl）
cordis.crawl.firecrawl.yml     无模型爬取 profile（DeepSeek 搜索 + Firecrawl 抓取 + crawl）
cordis.crawl.tavily.yml        无模型爬取 profile（Tavily 搜索 + Firecrawl 抓取 + crawl）
tsconfig.base.json             共享严格编译选项
tsconfig.json                  rootDir: src, outDir: lib
```

每个模块都是 ESM，在单个 `tsc -b` 项目下以 `strict` 编译，并通过相对路径和
显式 `.ts` 后缀导入同级模块；`tsc` 会把它们重写为 `.js`。`lib/` 是生成产物，
绝不手工编辑。

框架包与 DSH 的 vendor 构建保持一致：从 `@deepseek-ai/cordis`、
`@deepseek-ai/cordis-plugin-timer` 和 `@deepseek-ai/schemastery` 导入；
不要重新引入上游 `cordis` 或 `@cordisjs/*` 说明符。

## 插件协议

插件是以下之一：

- 导出 `name`、可选 `inject`、可选 `Config` 和 `apply` 的模块；
- 以 `default` 导出的 `Service` 子类（服务认领一个 `ctx.<key>`）。

使用 `inject` 声明必需服务，让激活顺序成为依赖声明，而不是启动时序。
对每个随部署变化的值使用 `Config`（schemastery）；不要把隐藏常量写进 `apply`。

这棵树中的服务键：

| 键 | 所属模块 | 用途 |
|---|---|---|
| `ctx.llm` | `src/core/llm` | 适配器注册表与流式调用 |
| `ctx.sessions` | `src/core/session` | 追加式会话事件日志 |
| `ctx.systemPrompt` | `src/core/system-prompt` | 提示词分段装配 |
| `ctx.tools` | `src/core/tools` | 工具注册表与执行管线 |
| `ctx.agents` | `src/core/agent` | 实时 Agent 注册表 |
| `ctx.agentLoop` | `src/core/agent-loop` | Turn/step 驱动 |
| `ctx.web` | `src/core/web` | 搜索与抓取 provider 接缝、多 backend 搜索融合 |
| `ctx.crawl` | `src/core/crawl` | 主题爬取、并发、去重、规则抽取与 JSONL 数据资产 |
| `ctx.fs` | `src/core/fs` | 文件系统 provider 接缝 |

## 规则

- **每次修改都从整个项目出发。** 修改代码时不能忽视整体项目的合理性：如果
  留下 imports、`cordis.yml`、tsconfig、测试或文档不一致，局部补丁就没有完成。
  应在同一次变更中更新所有耦合文件，优先修正共享契约，而不是增加并行路径或
  死导出。
- **注册即副作用。** 通过 `ctx.effect()` 或 `ctx.on()` 安装贡献；返回 disposer。
  绝不把清理工作留给手工记账。
- **waterfall 监听器必须调用 `next()`** 才能委派。不调用就返回会短路整条链。
- **模型可见 ⟺ 已记录。** 新增的模型可见输入必须对应一条 session 事件。
- **插件角色保持分离。** 工具模块负责 schema、校验与渲染；provider 模块负责
  I/O。`src/plugins/tools/web` 绝不导入 HTTP 客户端；
  `src/plugins/providers/web-fetch-http` 绝不注册工具。core 只依赖 core 契约；
  插件通过 `inject` 使用服务，不互相导入；共享传输逻辑放在
  `src/plugins/providers/openai-compatible` 这类库模块中，而不是复制到每个
  provider。
- **显式优于隐式。** 在显式的 `resolve()` / config 步骤中确定默认值，不要把
  `??` 埋在执行路径里。
- **配置写错了，要在最早能发现的那一刻就报错停住，并且报得清楚、可修，而不是带着错配置继续跑，拖到很深的调用栈里才炸，或者干脆静默降级。**
- **类型化事件使用声明合并**，并在 JSDoc 中标注 `@mode`。
- **按判别标签 switch**；封闭联合类型以穷尽检查收尾。
- **不要新增到 `unknown` 的断言**；在 parser、wire、tool-JSON 与持久化边界
  做校验。
- 文件结尾恰好一个换行。

## 命令

```sh
pnpm install     # 安装依赖并建立链接
pnpm build       # tsc -b（所有项目引用）
pnpm typecheck   # 同上，输出更友好的诊断
pnpm test        # 构建后运行 node --test tests/*.test.mjs（报告同时写入 tests/output/test-run.txt）
pnpm clean       # 删除构建产物
pnpm acd         # 全屏 TUI（TTY；--plain 或 ACD_PLAIN=1 回退行式 REPL）
pnpm acd --preset <name>  # 从 presets/index.yml 选择启动 profile
pnpm acd --list-presets   # 列出可用 preset
pnpm acd "<text>"  # 一次性 headless 运行
pnpm acd crawl "<topic>" [--site <host>] [--max-pages <n>]   # 无模型直连爬取（默认加载 cordis.crawl.yml）
pnpm chat:trace [file]           # 从聊天历史 JSONL 导出工具调用 trace
pnpm crawl:view [file]           # 查看爬取 JSONL 数据资产
```

`tests/` 使用 Node.js 内置测试运行器，不引入额外框架。测试覆盖插件协议、
完整插件树的装配与卸载，以及每一层的行为：会话投影、工具管线、LLM SSE
解析器、网页搜索与抓取映射、规则抽取、主题爬取的并发/去重/JSONL 溯源、
文件系统读取、turn 循环，以及 CLI 对脚本化模型服务器的端到端运行。测试必须
保持离线且无需真实凭据；通过环境变量提供占位值，用假适配器和假服务器代替真实调用。
