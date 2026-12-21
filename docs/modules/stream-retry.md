# stream-retry 模块

本模块负责问题 2 的流断开重试。DSH 分类/重试链路、插件挂载顺序与下游共存边界见[架构级说明](../architecture.md#问题-2-流断开重试链路)与[与 dsh-auto-retry 的共存](../architecture.md#与-dsh-auto-retry-的共存)；项目范围与通用约定见[项目级说明](../project.md)。本页只记录本子路径的匹配、重试、事件、投影、配置与失败语义。

## 匹配与委托

- 仅当失败为普通对象、`code !== 'ABORTED'`、`message` 匹配已确认的流截断文案：`stream closed before response.completed`、`stream disconnected before completion`、`stream closed before a terminal event`（大小写不敏感，单词间允许任意空白；`WebSocket `、`upstream ` 等前缀和 `(last event: …)` 后缀自然匹配），或整条消息仅为 `unexpected EOF`（允许首尾空白）时才进入恢复路径。嵌入 JSON/API 错误体的 `unexpected EOF` 不匹配，交由自身错误码与下游链路处理。
- 不匹配、无 `retryPolicy`、策略结构非法（缺字段、mode 未知、空/非法码表、负/非整数 `maxRetries`、非法退避字段）、缺少可写 `agent.session`、`turn`/`step`/`provider` 非法时调用 `next()`。
- `normal` 模式下资格：`retryableCodes` 包含该失败的具体 `code`，或包含 `TRANSPORT`，或包含 `PI_AI_ERROR`。否则调用 `next()`。默认策略含 `TRANSPORT`，因此默认即可恢复该 `PI_AI_ERROR` 失败。
- `normal` 达到 `maxRetries`（含之前同链重试）时调用 `next()`；`providerRetryAfterMs` 超过 `maxDelayMs` 时 `normal` 调用 `next()`。
- 策略合法性要求：`initialDelayMs`、`maxDelayMs` 为正有限数且 `initialDelayMs <= maxDelayMs`；`jitterRatio` 为 `[0,1]` 有限数；`normal` 还需非负安全整数 `maxRetries` 与非空字符串数组 `retryableCodes`；`always` 不需要 `maxRetries` / `retryableCodes`。

## 重试链与投影

- `policyKey` 与内置 `dsh-llm-retry` 完全一致：`normal` 为 `JSON.stringify(['normal', maxRetries, [...retryableCodes].sort(), initialDelayMs, maxDelayMs, jitterRatio])`；`always` 为 `JSON.stringify(['always', initialDelayMs, maxDelayMs, jitterRatio])`。
- 自建 Host-only `sessionProjections` 单元：`key: 'issueFixesRetry'`、`stateVersion: 1`、无 `wire`。`stateSchema.parse` 是鸭子类型校验器，要求状态为纯对象且每个值为 `{ retry: 非负安全整数（非 -0）, retryId: 非空字符串 }`，返回剥离额外字段的新对象；`init` 返回 `{}`。
- 投影 `apply` 对 `step/start` 与 `turn/end` 返回 `{}` 重置；其他非 `llm/retry` 事件返回原 state 引用；`llm/retry` 按 `retryStateKey(provider, policyKey) = JSON.stringify([provider, policyKey])` 更新 `{ retry, retryId }`，相同 `retry`/`retryId` 重复到达时返回原引用；字段缺失或非法的 `llm/retry` 事件忽略。
- 处理失败时读取该投影：同一 `[provider, policyKey]` 的 `previous.retry` 作为已用预算，`retry = previous.retry + 1`，`retryId = previous.retryId ?? randomUUID()`。由于投影折叠全部插件的 `llm/retry` 事件（包括内置 `dsh-llm-retry`），同一链的重试序号从 1 连续、`retryId` 唯一且一致，满足 session v4 关系与 provider/策略预算共享。
- 投影读取失败或状态非普通对象时：`normal` 委托 `next()`；已咨询过下游的 `always` 返回 `undefined` 并记录警告，避免写入不连续历史。`retry` 非安全整数时同样按模式委托或返回 `undefined`。

## 事件、等待与取消

- 等待前 `session.append('llm/retry', eventData)`：`normal` 字段为 `retryId`、`turn`、`step`、`provider`、`mode: 'normal'`、`policyKey`、`retry`、`maxRetries`、`delayMs`、`failure`；`always` 除无 `maxRetries` 外相同。`failure` 原样保留宿主传入的可序列化对象。
- 延迟后 `session.append('llm/retry-started', { retryId, turn, step, retry })` 并返回 `{ kind: 'retry' }`。
- 延迟选择：`failure.providerRetryAfterMs` 为有限正数且 `<= maxDelayMs` 时采用该值（即使 `> maxDelayMs` 在 `always` 模式也不终止，改用本地退避）；否则本地退避 `min(min(initialDelayMs * 2 ** min(retry - 1, 1024), maxDelayMs) * (1 - jitterRatio + 2 * jitterRatio * random()), maxDelayMs)`。
- 等待使用 `AbortSignal.any([payload.signal, lifetimeSignal])`（对缺失/异常 signal 退化为 lifetime signal）。已 abort 的 signal 或已 dispose 的插件在等待前直接返回 `undefined`，不写事件、不调用 `next()`；等待中 abort/dispose 会清除定时器、不写 `llm/retry-started`、返回 `undefined`。
- 监听包装每个恢复 Promise 并跟踪活动集合；`ctx.effect` 的 disposer 先移除监听，再 abort lifetime 并 `Promise.allSettled` 等待所有活动恢复结束（包括 `always` 模式等待下游恢复的情况）。
- `always` 模式与内置 `llm-retry` 对齐：先用 `settleDownstream(next)` 咨询下游；等待下游时取消/dispose 则抑制回退；下游返回 `{ kind: 'retry' }` 时直接返回该决定且本插件不写事件；下游抛错时记录警告并继续本插件的无次数上限 `always` 重试。`always` 链不计 `maxRetries`，但 `retry` 仍必须保持安全整数。
- 写事件失败（如宿主 `session.append` 拒绝）不吞掉；`warn` 本身捕获日志异常，不影响恢复流程。投影读取失败、延迟计算失败或计算出无效延迟时：`normal` 委托 `next()`，已咨询下游的 `always` 记录警告并返回 `undefined`。

## 配置

`stream-retry` 无自有配置字段；`config` 可留空，重试模式、预算、可重试码与退避完全来自 provider 配置解析出的 `retryPolicy`。`apply` 第三参数 `internals.random` 仅作为测试用抖动采样钩子（默认 `Math.random`）。无 UI、命令或存储；与下游重试插件的交互见[架构级共存说明](../architecture.md#与-dsh-auto-retry-的共存)，运行限制见[限制与运行边界](limitations.md)。
