# 架构级说明

## Host 与 DSH 的边界

`dsh-issue-fixes` 是 DSH 0.3 的 Host-only bundle，不修改 DSH 上游包，也不修改 profile。DSH 拥有工具校验与执行、会话日志、provider 路由解析、重试策略与内置重试执行；本仓库只通过宿主注入的 `ctx` 服务与事件在既有 seam 上工作，运行时代码零依赖且不直接 import `@deepseek-ai/*`、`zod` 或 profile 安装包。

| 子路径 | 入口 | 插件名 | `inject` | 注册/监听 |
| --- | --- | --- | --- | --- |
| `./escalation-args` | `escalation-args.js` → `lib/escalation-args.js` | `issue-fixes-escalation-args` | `llm` | `ctx.on('llm/stream', wrapper, { global: true })` |
| `./stream-retry` | `stream-retry.js` → `lib/stream-retry.js` | `issue-fixes-stream-retry` | `sessionProjections` | `sessionProjections.register(...)` 与 `ctx.on('agent/request-error', handler, { prepend: true })` |

两个子路径由 `cordis.patch.yml` 的两个 `insert` 行分别挂载，可在 Plugins 页独立启停，不共享状态或监听事件。项目边界与约束见 [project.md](project.md#范围与约束)；模块行为与配置见 [escalation-args](modules/escalation-args.md) 与 [stream-retry](modules/stream-retry.md)。

## 问题 1 升级参数链路

DSH 0.3 的校验链路先于审批 no-op：

- `dsh-tool-bash/src/index.ts` 的 `validateBashArgs` 与 `dsh-tool-fs/src/sandbox.ts` 的 `approvedMode` 仅在 `sandbox_permissions === effectiveMode` 时提前返回；之后调用 `dsh-sandbox/src/escalation.ts` 的 `validateEscalationArgs`。
- `validateEscalationArgs` 要求 `sandbox_permissions` 与 `justification` 成对出现，且 `justification.trim().length > 0`；空字符串直接抛出 `SANDBOX_ESCALATION_INVALID_ARGUMENT`：`invalid justification: expected a non-empty sentence`。
- `approveEscalation` 原本会对相等或更弱模式做无审批 no-op，但校验在此之前已经失败；`workspace-write` 请求在 `danger-full-access` 会话里、相等模式请求以及空 `justification` / 孤立 `justification` 都会触发。实际日志中模型在 `danger-full-access` 会话仍传入 `sandbox_permissions: "workspace-write"` 且 `justification: ""`（或省略 justification）。

本插件的 seam 是 `llm/stream` waterfall 中的 `block-end` tool-call 块：

- 只改 async stream 中的 `block-end` 工具调用块（`block.type === 'tool-call'`），不改工具 schema、系统提示词、`options` 请求对象，也不经过 `tools/pre-execute` 改写冻结执行参数；其他 chunk、非目标工具和非法 JSON 参数按原引用透传。
- `BlockAssembler` 以 `block-end.block` 为权威块，工具调用日志与最终 assistant 消息都来自该块，因此消息、日志与实际执行参数保持一致。
- 有效模式通过 `options.sessionId` → `ctx.get('agents').get(sessionId).session` → `ctx.get('sandboxPolicy').resolve({ session }).mode` 解析，只接受 `read-only` / `workspace-write` / `danger-full-access`。无法解析时 fail-safe：保留 `sandbox_permissions`，仅在 `justification` 缺失/空白时补句，不误删真正可能更宽的升级请求。
- 改写规则、补句、配置与失败语义由 [escalation-args 模块](modules/escalation-args.md) 拥有；实现级不变量见 [代码级说明](code/implementation.md#必须保持的不变量)。

## 问题 2 流断开重试链路

DSH 0.3 的流中断归类与默认策略使这类失败成为终态：

- 已确认的实际失败为 `code: "PI_AI_ERROR"`、`message` 属于以下流截断文案：`stream error: stream disconnected before completion: stream closed before response.completed`（WebSocket 传输也有 `WebSocket stream closed before response.completed`）、`upstream stream closed before a terminal event (last event: response.output_item.done)`，以及整条消息为 `unexpected EOF`。
- `dsh-llm-pi-ai/src/stream.ts` 的 `transportCode()` 只匹配 `stream ended (before|without)`、network/connection/socket/fetch、terminated、premature close 等措辞，未覆盖 `stream disconnected before completion` / `stream closed before response.completed` / `stream closed before a terminal event` / 整条 `unexpected EOF`，失败落入 `PI_AI_ERROR`。
- `dsh-llm/src/retry-policy.ts` 默认 `normal` 策略的 `retryableCodes` 为 `EMPTY_RESPONSE`、`INVALID_TOOL_ARGUMENTS`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`（`maxRetries` 5、初始 500ms、上限 10000ms、抖动 0.1），不含 `PI_AI_ERROR`；`dsh-llm-retry` 因此不会重试，步骤以错误结束。

本插件的 seam 是 `agent/request-error` waterfall 与宿主 `sessionProjections`：

- 监听使用 `prepend: true`，先于内置 `dsh-llm-retry` 与 `dsh-auto-retry` 看到匹配错误；不匹配、策略缺失/非法、坐标或 session 不可写等情况按约定委托 `next()`，不写事件。
- 只读 `payload.retryPolicy`，不另造重试规则；`normal` 把匹配的流中断视作 `TRANSPORT` 资格，按 `retryableCodes` 与 `maxRetries` 判断；`always` 先咨询下游恢复，再以自身无次数上限链回退；规则细节由 [stream-retry 模块](modules/stream-retry.md) 拥有。
- 等待前追加宿主已定义的 `llm/retry`，等待成功后追加 `llm/retry-started` 并返回 `{ kind: 'retry' }`；不新增 Session 事件类型，字段严格符合 `dsh-llm-retry/types.ts` 与 session v4 校验。
- 重试链通过 Host-only `sessionProjections` 单元 `issueFixesRetry`（`stateVersion: 1`、无 `wire`）共享：它折叠全部插件的 `llm/retry` 事件并在 `step/start`、`turn/end` 重置；同一 `[provider, policyKey]` 从最近一次 `llm/retry` 续写 `retry + 1` 并复用同一 `retryId`，因此与内置 `dsh-llm-retry` 共享预算、重试序号与 `retryId`。
- 等待使用 `AbortSignal.any([payload.signal, lifetimeSignal])`；取消或插件 dispose 时清除定时器、不写 `llm/retry-started` 并返回 `undefined`。dispose 先移除监听，再 abort lifetime 并等待所有活动恢复结束（包括 `always` 模式等待下游恢复的情况）。
- 投影读取失败、延迟计算失败等异常在 `normal` 模式委托 `next()`，在已咨询下游的 `always` 路径返回 `undefined` 并记录警告；`session.append` 写入失败不吞掉。具体规则与事件字段见 [stream-retry 模块](modules/stream-retry.md)，实现不变量见 [代码级说明](code/implementation.md#必须保持的不变量)。

## 与 dsh-auto-retry 的共存

`dsh-auto-retry` 属于重试路径；`escalation-args` 不监听 `agent/request-error`、不注册 `sessionProjections`、不写 `llm/retry`/`llm/retry-started`，与 `stream-retry` 无共享状态。

- `stream-retry` 以 `prepend: true` 先于内置 `dsh-llm-retry` 与 `dsh-auto-retry` 看到匹配错误；它按 provider 策略与预算重试，并在同一 `provider/policyKey` 链上与内置 `dsh-llm-retry` 共享投影序号/`retryId`。
- `normal` 预算耗尽、不可重试码、provider 延迟超上限或非匹配错误时调用 `next()`。若 `dsh-auto-retry` 仍启用，它可能继续按自身内存预算重试（写入自己的 `policyKey: 'auto-retry'` 链和独立 `retryId`，与内置链的 `policyKey` 不同，故 session v4 校验仍有效）。
- `always` 模式先咨询下游，因此 `dsh-auto-retry` 或内置 `llm-retry` 可能先接手恢复并写各自的事件；只有下游拒绝/抛错时才由本插件写入无上限 `always` 链。
- 本机 profile 已含 `dsh-auto-retry` 1.0.2；不要擅自卸载或修改 profile。用户若只希望保留一套重试预算，应在 Plugins 页停用 `dsh-auto-retry`。

## 组件与模块划分

| 组件 | 源码 | 职责 |
| --- | --- | --- |
| 入口转发 | `escalation-args.js`、`stream-retry.js` | 分别转发 `lib/` 实现，保持 subpath 独立导出 |
| 问题 1 实现 | `lib/escalation-args.js` | 监听 `llm/stream`，解析有效模式并规范化 tool-call 参数 |
| 问题 2 实现 | `lib/stream-retry.js` | 监听 `agent/request-error`，注册重试投影，生成/等待宿主重试事件 |
| 清单检查 | `scripts/check-manifest.mjs` | manifest、exports/patch 双向对应、locale、图标、docs、零依赖与语法检查 |
| 离线测试 | `test/escalation-args.test.mjs`、`test/stream-retry.test.mjs` | 使用 fake ctx/session 的离线回归 |
| 挂载与元数据 | `cordis.patch.yml`、`locale/{en,zh}.json`、`icon.svg` | bundle 挂载与 Plugin Manager 元数据 |

模块级行为归 [modules/escalation-args.md](modules/escalation-args.md)、[modules/stream-retry.md](modules/stream-retry.md) 与 [modules/limitations.md](modules/limitations.md)；源码符号与测试触点见 [code/implementation.md](code/implementation.md)。
