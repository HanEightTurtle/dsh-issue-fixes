# dsh-issue-fixes

DeepSeek Harness（DSH）`0.3.x` 的问题修复合集（Host-only，无 UI、无运行时依赖）。包含两个由 `cordis.patch.yml` 分别挂载、可在 Plugins 页独立启停的子路径：

1. **升级参数规范化（`dsh-issue-fixes/escalation-args`）**：解决会话中偶发的 `Error: invalid justification: expected a non-empty sentence`。
2. **流截断自动重试（`dsh-issue-fixes/stream-retry`）**：对已确认的流截断失败（`stream closed before response.completed`、`stream disconnected before completion`、`stream closed before a terminal event`，以及整条消息为 `unexpected EOF`）沿用 provider 解析后的 DSH 重试策略自动重试。

## 文档

当前状态、架构、模块和代码约束见 [docs/README.md](docs/README.md)；流程划分、未知场景处理与两问取舍见 [docs/project.md](docs/project.md#流程与未知场景)。本机 profile、凭据和跨项目维护信息放在忽略的 `AGENTS.md` 与 `.local/`，会话临时脚本、证据和草稿放在忽略的 `temp/<会话 ID 或标题>/`；三者均不进入 Git。

## 问题 1：`invalid justification: expected a non-empty sentence`

### 原因与处理

DSH 0.3 的 `dsh-sandbox` 校验 `sandbox_permissions` 与 `justification` 必须成对出现且 `justification` 非空。`bash` / `edit` / `write` / `apply_patch` 只在 `sandbox_permissions === effectiveMode` 时提前跳过校验；当模型在 `danger-full-access` 会话里传入 `sandbox_permissions: "workspace-write", justification: ""`（相等/更弱模式或空理由），或仅传孤立的 `justification` 时，会在真正执行前抛出 `invalid justification: expected a non-empty sentence`。实际会话中大量调用本身并不需要升级审批。

插件监听 `llm/stream` waterfall，只改写异步流里的 `block-end` 工具调用块（`block.type === 'tool-call'`），不改工具 schema、系统提示词、`options` 请求对象，也不使用 `tools/pre-execute` 改写执行参数。`BlockAssembler` 以 `block-end.block` 为权威块，工具调用日志与最终 assistant 消息都来自该块，因此消息、日志与实际执行参数保持一致。对默认工具 `bash`、`edit`、`write`、`apply_patch`（可由 `config.tools` 扩展）：

- 请求模式已知且**等于或弱于**当前会话有效模式：删除 `sandbox_permissions` 与 `justification`（无需审批的 no-op）。
- 请求模式**严格更宽**且 `justification` 缺失或空白：保留 `sandbox_permissions`，按工具参数补一句非空理由（`bash` 取 `description`，`edit`/`write` 取 `file_path`，`apply_patch` 取补丁首个路径；否则使用固定英文句子）。
- 只有 `justification` 没有 `sandbox_permissions`：删除孤立的 `justification`。
- 无法解析会话有效模式（无会话、无 agent、无 `sandboxPolicy` 或解析异常）时 fail-safe：保留 `sandbox_permissions`，仅在缺失/空白 `justification` 时补句，不误删真正可能更宽的升级请求。
- 其他 chunk、非目标工具、非法 JSON 参数保持原样；所有输入对象不被修改，改动时返回新 chunk/block。任何内部异常 fail-open 为原始 chunk。

完整规则与配置语义见 [escalation-args 模块](docs/modules/escalation-args.md)；DSH 校验链路见 [架构说明](docs/architecture.md#问题-1-升级参数链路)。

### 配置（`config`）

```yaml
- id: issue-fixes-escalation-args
  name: dsh-issue-fixes/escalation-args
  config:
    tools: [bash, edit, write, apply_patch] # 可选；默认即这 4 个工具
```

- `tools`：目标工具名数组（非空字符串，去重）；缺省、非数组或没有有效项时回退默认 4 个工具。
- 不读取、不写入任何文件或会话事件，不访问网络，不输出凭据。

## 问题 2：流截断自动重试

DSH 0.3 默认重试策略 `normal` 只重试 `EMPTY_RESPONSE`、`INVALID_TOOL_ARGUMENTS`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`（`maxRetries` 5、初始 500ms、上限 10s、抖动 0.1）。`dsh-llm-pi-ai` 的 `transportCode()` 未覆盖 `stream disconnected before completion: stream closed before response.completed`、`stream closed before a terminal event` 与 `unexpected EOF` 等流截断文案，失败被归为 `PI_AI_ERROR`，因此内置 `dsh-llm-retry` 不会重试。

### 修复行为

`stream-retry` Host 子路径以 `agent/request-error`（`prepend: true`）先于内置 `dsh-llm-retry` 和 `dsh-auto-retry` 监听失败。只处理失败 message 匹配 `stream closed before response.completed`、`stream disconnected before completion`、`stream closed before a terminal event`（大小写不敏感、兼容空白以及 `WebSocket ` / `upstream ` 前缀和 `(last event: …)` 后缀），或整条 message 仅为 `unexpected EOF`（允许首尾空白）且 `code !== 'ABORTED'` 的请求；嵌入 JSON/API 错误体的 `unexpected EOF` 不匹配，其余情况一律调用 `next()` 交回下游。它不修改失败对象、工具 schema 或提示词，不新增 Session 事件类型，只写宿主已定义的 `llm/retry` 与 `llm/retry-started`。

- **沿用 provider 策略**：读取 `payload.retryPolicy`（`ResolvedRetryPolicy`），不另造重试规则；缺失或结构非法时 fail-safe 委托 `next()`。`policyKey` 与内置 `llm-retry` 完全一致：`normal` 为 `JSON.stringify(['normal', maxRetries, [...retryableCodes].sort(), initialDelayMs, maxDelayMs, jitterRatio])`，`always` 为 `JSON.stringify(['always', initialDelayMs, maxDelayMs, jitterRatio])`。
- **normal 资格**：把该类流中断视作 TRANSPORT 资格判断。`retryableCodes` 含 `TRANSPORT`、`PI_AI_ERROR` 或该失败的具体 `code` 时才重试，否则委托 `next()`；默认策略含 `TRANSPORT` 所以默认即可恢复。达到 `maxRetries` 预算时委托 `next()`。
- **共享连续重试链**：注册 Host-only `sessionProjections` 单元（`key: 'issueFixesRetry'`，`stateVersion: 1`，最小 `stateSchema.parse` 校验纯 JSON 状态），折叠所有 `llm/retry` 事件并在 `step/start`、`turn/end` 重置。对同一 `[provider, policyKey]`，从最近一次 `llm/retry` 续写 `retry + 1` 并复用同一 `retryId`；因此与内置 `dsh-llm-retry` 的同一策略链共享预算、重试序号与 `retryId`，满足 session v4 关系校验。
- **事件与等待**：等待前追加 `llm/retry`（`normal` 含 `maxRetries`，`always` 不含；含 `retryId`、`turn`、`step`、`provider`、`mode`、`policyKey`、`retry`、`delayMs`、`failure`），等待成功后追加 `llm/retry-started`（`retryId`、`turn`、`step`、`retry`）并返回 `{ kind: 'retry' }`。等待使用 `AbortSignal.any([payload.signal, lifetimeSignal])`；取消或插件 dispose 时清除定时器、不写 `llm/retry-started` 并返回 `undefined`，dispose 会 abort 并 drain 活动的恢复等待。
- **延迟**：`failure.providerRetryAfterMs` 为有效正数且不超过 `maxDelayMs` 时直接采用；超过上限时 `normal` 委托 `next()`，`always` 改用本地退避。否则本地退避与内置一致：`min(min(initialDelayMs * 2 ** min(retry - 1, 1024), maxDelayMs) * (1 - jitterRatio + 2 * jitterRatio * random()), maxDelayMs)`。
- **always 模式**：与内置 `llm-retry` 相同，先咨询下游恢复（`next()`）：下游返回 `{ kind: 'retry' }` 时直接沿用；下游拒绝或抛错时再以自身无次数上限的 `always` 链重试（下游抛错只记录警告，不中断回退）。`providerRetryAfterMs` 超上限不会终止 `always` 链。
- **fail-safe**：无法读取投影、策略非法、坐标非法或找不到可写的 session 时不会写入无效历史；`normal` 委托下游，已咨询过下游的 `always` 路径返回 `undefined`。`session.append` 等宿主写入异常不被吞掉。

完整规则、事件字段与投影语义见 [stream-retry 模块](docs/modules/stream-retry.md)；DSH 链路见 [架构说明](docs/architecture.md#问题-2-流断开重试链路)。

### 配置（`config`）

`stream-retry` 无自有配置字段；重试预算、可重试码与退避均来自 provider 的 `retryPolicy`。`config` 可留空。

### 与 `dsh-auto-retry` 共存

- `escalation-args` 不监听重试事件、不修改重试预算，与 `dsh-auto-retry` 无交互。
- `stream-retry` 只在其匹配的流中断错误上按 provider 策略与预算重试；`normal` 预算耗尽、不可重试码、provider 延迟超上限或非匹配错误时按 waterfall 约定 `next()` 交回下游。若 `dsh-auto-retry` 仍启用，它可能继续按自身预算和 `auto-retry` `policyKey`（独立 `retryId`）重试该错误。`always` 模式本身会先咨询下游，因此下游可能先于本插件接手恢复。
- 由于本插件与内置 `llm-retry` 使用同一 `policyKey` 并折叠全部 `llm/retry` 事件，同一 provider/策略链的重试序号和 `retryId` 保持连续；`dsh-auto-retry` 使用独立 `policyKey` 与自己的内存预算，不会与这条链冲突。如果只想保留一套重试预算，建议在 Plugins 页停用 `dsh-auto-retry`。

跨插件顺序与边界见[架构级共存说明](docs/architecture.md#与-dsh-auto-retry-的共存)。

## 安装

本仓库通过 Git 仓库分发，不发布 npm、不打发布 tag。安装时在 DSH Web 的 Plugins 页选择 **Add plugin**，指向本仓库的本地目录；按提示重启 DSH。也可以使用本地目录依赖安装，但**不要手改** `~/.dsh/profiles/web` 的 `package.json` / `cordis.patch.yml`。

安装前可先运行：

```bash
npm run check   # manifest / exports / patch rows / locale / icon / docs / 语法
npm test        # 离线 node:test，不启动 DSH，不读写真实会话或 profile
```

## 验证范围与限制

- 已完成：离线单元测试覆盖问题 1（默认四个工具、相等/更弱模式剔除、严格更宽补句、孤立 justification 删除、未知模式 fail-safe、非目标工具/坏 JSON/其他 chunk 透传、流错误传播与参数对象不可变）与问题 2（四种匹配文案含整条 `unexpected EOF` 与 `ABORTED`、已观测 `upstream stream closed before a terminal event` / `unexpected EOF` 的实际恢复路径、默认/自定义 `retryableCodes`、`always` 模式及下游优先、次数预算、序号与 `retryId` 连续、`step/start`/`turn/end` 重置、延迟边界与 jitter、取消与等待中取消、dispose drain、provider 延迟、事件字段形状、投影 parse/apply）。测试只用 Node 内置 `node:test` / `assert`，不接触真实 `~/.dsh/sessions` 或 profile。
- 未完成：真实 DSH 运行时的安装与交互验收（Plugins 页加载、真实会话中模型调用日志核对、Web 端实际表现）。本轮没有重启 DSH，也没有修改 profile。
- 已知限制：问题 1 只修正带 `block-end` 的 tool-call 块；若上游适配器只发 delta 不发 `block-end` 则不会改写。补句是程序生成的英文/参数派生句子，不保证与用户语言一致；模式解析失败时按 fail-safe 保留升级请求，仍可能由宿主报出真实升级错误。问题 2 只匹配上述四种流截断文案（`unexpected EOF` 须为整条消息）；若 provider 以其他文案或已归类为其他不可重试码结束，则按 waterfall 交回下游。重试遵循 provider `retryPolicy`（自定义 `retryableCodes` 同时不含 `TRANSPORT`、`PI_AI_ERROR` 和失败码时不会重试）；`always` 模式可能产生无上限计费请求；插件 dispose 或取消发生在等待中时，会话日志会保留一条未写 `llm/retry-started` 的 `llm/retry` 记录（与内置 `llm-retry` 行为一致）。完整边界见 [限制与运行边界](docs/modules/limitations.md)。

## License

[MIT](LICENSE)。
