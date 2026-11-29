# src/upstream — DeepSeek Harness 核心快照

这里是 [`deepseek-harness/packages/core`](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/core)
以及核心 `llm` 包的只读代码快照，用于对照学习与后续逐步适配。
来源提交和逐模块映射见 [`UPSTREAM.json`](UPSTREAM.json)。

## 布局

上游每个包的 `src/*.ts` 被展开到 `src/upstream/<module>/` 下的一层，不再保留
`src/` 嵌套：

| 模块 | 上游路径 | 职责 |
|---|---|---|
| [`llm/`](llm/) | `packages/llm/llm/src` | `ctx.llm` 适配器注册表、消息/内容词汇、流式调用 |
| [`scope/`](scope/) | `packages/core/scope/src` | 按 Agent 隔离注册与事件路由的作用域原语 |
| [`session/`](session/) | `packages/core/session/src` | `ctx.sessions` 追加式事件日志、投影与修复 |
| [`system-prompt/`](system-prompt/) | `packages/core/system-prompt/src` | `ctx.systemPrompt` 分段装配、工具 schema 与变量 |
| [`tools/`](tools/) | `packages/core/tools/src` | `ctx.tools` 注册表、校验与执行管线 |

原先的 `agent/` 与 `agent-loop/` 快照已在 2026-11-09 移除：运行中的
`src/core/agent` 与 `src/core/agent-loop` 已完整覆盖这条接缝，保留两份 agent
实现只会让阅读者分不清哪一份在运行。上游映射仍记录在
[`UPSTREAM.json`](UPSTREAM.json) 的 `removedModules` 中，可随时按提交号取回。
`tools/` 快照仍以 type-only 方式引用 `@deepseek-ai/dsh-agent`，那是上游原样，
不代表本仓库缺文件。

`llm/` 的逐文件职责、内部依赖图和与运行中 `src/core/llm` 的冗余判定见
[`llm/README.md`](llm/README.md)。其余模块目前只有代码快照，尚未做单独审查。

## 与当前构建的关系

快照保留上游 import 说明符（`@deepseek-ai/dsh-*`、`@earendil-works/pi-ai`、
`zod` 等），而本 demo 只安装了 Cordis 与 Schemastery，因此
[`tsconfig.json`](../../tsconfig.json) 用 `exclude` 把 `src/upstream` 排除在
`tsc -b` 之外。这里的代码**不参与** `pnpm build` / `pnpm test`，
`lib/upstream` 也不会生成。

适配顺序应是逐个接缝接入：先选定一个模块，把它依赖的类型收窄为 demo 已有的
契约，改写 import 并补行为测试，再把该模块从 `exclude` 中移出。不要直接
手改快照中的其他文件，以免和 `UPSTREAM.json` 记录的基线失去可比性。

## 阅读入口

- Cordis 调用集中在每个模块的 `index.ts`（`inject`、`ctx.effect`、
  `ctx.on`、waterfall 监听器）与 `runtime-types.ts` / `types.ts` 的声明合并。
- 先读 `llm/types.ts`、`session/types.ts`、`tools/contracts.ts`，再读各
  `index.ts` 的装配逻辑。
- agent 的 turn/step 总览请看运行中的
  [`src/core/agent-loop/index.ts`](../../core/agent-loop/index.ts)；快照这里不再
  保留第二份实现。

许可证见 [`LICENSE`](LICENSE)（MIT，Copyright (c) 2026 DeepSeek）。
