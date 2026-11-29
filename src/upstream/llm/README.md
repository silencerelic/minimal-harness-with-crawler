# upstream/llm 结构审查

本目录是上游 `@deepseek-ai/dsh-llm` 的展开快照（13 个文件）。结论先说：

- **内部没有功能性冗余。** 每个文件都有明确职责，依赖方向基本是从词汇层流向服务层。
- **项目层面存在冗余。** 它与运行中的
  [src/core/llm](../../core/llm/) +
  [src/plugins/providers/deepseek](../../plugins/providers/deepseek/)
  是两套 `ctx.llm` 实现，只是本目录被排除在 `tsc -b` 之外，所以不会在运行时冲突。
- **不能直接替换运行代码。** 它依赖 9 个本仓库未安装的包，且 `StreamChunk` /
  `GenerateOptions` / `LlmAdapter` 协议都与现有实现不同。

## 内部依赖图

箭头从导入方指向被导入方；只列 `./` 内部依赖。

```text
                         brand.ts
                            ▲
        types.ts ◄──────────┘
          │  ▲
          │  └────────────── message.ts
          │                     ▲
          ├── adapter-failure.ts│
          ├── assembler.ts ─────┘◄── assistant-stream.ts
          ├── content.ts ───────┘
          ├── call-config.ts
          └── retry-policy.ts ──► error.ts

index.ts ──► types, message, brand, error, api-key, adapter-failure,
             call-config, content, retry-policy, assembler, assistant-stream,
             attribution
             （同时 `export *` 上述大部分模块，是唯一公共出口）
```

`src/core/agent-loop` 只消费 `assembler.ts` 与 `assistant-stream.ts`；其余 core 模块
通过包名 `@deepseek-ai/dsh-llm` 导入词汇，不依赖本目录的相对路径。

## 各文件职责

| 文件 | 层次 | 职责 | 快照内消费者 | 接入 demo 的必要性 |
|---|---|---|---|---|
| [`brand.ts`](brand.ts) | 词汇 | `MessageId`/`ToolCallId`/`ProviderRequestId` 等品牌 id | 全部词汇层 | 必须 |
| [`types.ts`](types.ts) | 词汇 | 内容块、流协议、请求参数、模型目录/推理元数据 | 全部模块 | 必须 |
| [`message.ts`](message.ts) | 词汇 | 五类消息的值类型、来源、不可变构造器 | types/assembler/content/index | 必须 |
| [`content.ts`](content.ts) | 词汇投影 | 图片/文件/工具增删在请求期的文本投影 | index | 可选（需要 attachment） |
| [`call-config.ts`](call-config.ts) | 调用配置 | provider/model/采样参数、loop 请求标记 | index/agent-loop | 迁移 loop 时需要 |
| [`api-key.ts`](api-key.ts) | 凭证 | HTTP header 安全的 key 校验 | index | 可选 |
| [`error.ts`](error.ts) | 错误 | `HarnessError`、失败码与上下文/配额分类器 | adapter-failure/retry/index | 必须（但与 `src/core/error` 重复） |
| [`adapter-failure.ts`](adapter-failure.ts) | 服务边界 | 把适配器抛出的值归一为 `LlmFailure` | index | 必须 |
| [`retry-policy.ts`](retry-policy.ts) | 可选服务 | provider 级重试策略与 Schemastery schema | index | 可选（demo 无重试） |
| [`attribution.ts`](attribution.ts) | provider 层 | 生成 `User-Agent` 归因头 | 无 | 不属于 llm 核心 |
| [`assembler.ts`](assembler.ts) | 流消费 | `StreamChunk` → 内容块 / assistant 消息 | assistant-stream/agent-loop | 迁移 loop 时需要 |
| [`assistant-stream.ts`](assistant-stream.ts) | 流消费 | 压缩记录持久化、展开与读取辅助 | agent-loop | 迁移 loop 时需要 |
| [`index.ts`](index.ts) | 服务 | `LlmRuntime`：注册表、目录、模型发现、prepare、waterfall、dispatch | 公共入口 | 部分（demo 已有运行时） |

## 与 `src/core/llm` 的重叠

| 维度 | `src/core/llm`（运行中） | `src/upstream/llm`（参考快照） |
|---|---|---|
| 服务键 | `ctx.llm = LlmRuntime` | `ctx.llm = LlmRuntime` |
| 适配器 | `interface LlmAdapter { stream() }` | `abstract class LlmAdapter` + `prepareCall/listModels/resolveModel` |
| 流协议 | `text-delta` / `tool-call` / `finish(reason: string)` | `block-start` / `*-delta` / `block-end` / `usage` / `finish(reason: object)` |
| 请求 | `GenerateOptions`，`model?` 可选 | `GenerateOptions`，`provider`/`model` 必填，带 `signal`/`toolHistory` |
| 附加能力 | 无 | 模型目录与发现、可配置 provider 目录、typert 远程、重试、图片/文件投影、replay |
| 错误 | `src/core/error/index.ts` | 自己定义同名的 `HarnessError` |
| 构建 | 参与 `tsc -b`，有测试 | 被 `tsconfig.json` 排除 |

因此：

1. **不要现在删除任何一个。** 运行代码是已验证的实现；快照是迁移目标与对照基线。
2. **不要把快照接进 `cordis.yml`。** 它会与 `src/core/llm` 争用 `ctx.llm`，并因缺少依赖直接失败。
3. **不要在快照内部做无关重命名。** 迁移应按接缝进行，先词汇、后流装配、最后运行时，
   每一步改写 import 并补测试后，再把该文件移出 `exclude`。

## 快照自身可以改进的点

这些是“逻辑性”问题，不影响当前构建，迁移时应一并处理：

- `types.ts` 与 `message.ts` 互为类型依赖（`types → message` 与 `message → types`），
  且 `types.ts` 重导出消息类型。可在迁移时把 `ContentBlock` 等流内容类型下移到
  `message.ts`，或抽出 `content-types.ts`，消除环。
- `index.ts` 有 1222 行，混合了错误类型、凭证诊断、注册表、目录、模型发现、
  prepare/dispatch 六类职责。迁移时按 `runtime.ts` / `registry.ts` / `model-info.ts`
  拆分，保留 `index.ts` 仅做公共导出。
- `error.ts` 重复定义了 `src/core/error` 的 `HarnessError`。接入时应改为复用共享错误类，
  只把 LLM 特有失败码留在本模块。
- `attribution.ts` 在快照内没有消费者，且 `createRequire('../package.json')` 在展开布局下
  指向不存在的 `src/upstream/package.json`。它属于 provider 适配器层，迁移时应移到
  `src/plugins/providers/deepseek`，而不是留在 llm 核心。
- `retry-policy.ts`、模型发现/目录、typert 远程属于产品级可选能力；demo 没有对应消费者，
  接入顺序应排在核心流式调用之后。

## 迁移进度

运行代码按“先词汇、再流装配、最后运行时”的顺序迁移；每一阶段都保持
`pnpm build` 与离线测试为绿，快照本身不参与构建。

| 阶段 | 状态 | 落地内容 |
|---|---|---|
| 1. 流协议 | 已完成（2026-11-05） | `src/core/llm/types.ts` 采用 block/delta 协议与 `FinishReason` 判别联合；新增 `src/core/llm/assembler.ts`；DeepSeek 适配器输出带索引的块；`src/core/agent-loop` 改为消费 `BlockAssembler`。 |
| 2. 消息模型 | 已完成（2026-11-05） | 引入 `UserMessage` / `AssistantMessage` / `ToolResultMessage`、`MessageSource` 与消息构建器；工具结果从 `ContentBlock` 中移出；`session`、`tools`、适配器统一按消息投影。`DeveloperMessage` / `SystemMessage` 留到有真实生产者时再引入。 |
| 3. 运行时 | 部分完成 | 消息 source 所需的最小路由身份（`LlmAdapter.defaultModel`、`LlmRuntime.resolveRoute()`）已随阶段 2 落地；provider 键注册表、`prepareCall()`、失败归一化与重试策略仍待进行。 |
| 4. 可选能力 | 待进行 | 模型目录/发现、typert 远程、附件与图片/文件投影。 |

阶段 1 与阶段 2 都没有修改本目录的任何文件：快照仍是上游基线，运行侧从协议形状开始对齐。
