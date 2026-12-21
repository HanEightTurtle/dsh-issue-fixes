# 代码级实现与不变量

## 源码地图

| 文件 | 定位入口 |
| --- | --- |
| `escalation-args.js` | subpath 入口，仅 `export * from './lib/escalation-args.js'` |
| `lib/escalation-args.js` | `name`、`inject`、`DEFAULT_TOOLS`、`SANDBOX_MODE_RANK`、`buildJustification`、`resolveTools`、`resolveEffectiveMode`、`rewriteArguments`、`rewriteToolCallBlock`、`rewriteChunk`、`createStreamWrapper`、`apply` |
| `stream-retry.js` | subpath 入口，仅 `export * from './lib/stream-retry.js'` |
| `lib/stream-retry.js` | `name`、`inject`、`RETRY_PROJECTION_KEY`、`RETRY_PROJECTION_STATE_VERSION`、`STREAM_INTERRUPTION_PATTERN`、`matchesStreamInterruption`、`retryPolicyKey`、`retryStateKey`、`localDelay`、`retryDelayMs`、`retryStateSchema`、`createRetryProjection`、`apply`（含 `backoff`、`recover`、`cancellableDelay`、`settleDownstream`、`warn` 等内部函数） |
| `scripts/check-manifest.mjs` | 私有 manifest、exports/patch 双向对应、子路径显式校验、locale、图标、docs 文件存在、零依赖与语法 |
| `test/escalation-args.test.mjs`、`test/stream-retry.test.mjs` | 离线 `node:test` 回归 |
| `locale/en.json`、`locale/zh.json` | Plugin Manager 元数据（标题/描述与限制说明） |
| `cordis.patch.yml` | 挂载 `issue-fixes-escalation-args` 与 `issue-fixes-stream-retry` 两行 |
| `icon.svg` | 原创 36x36 图标 |

模块职责与行为规则见 [escalation-args 模块](../modules/escalation-args.md)、[stream-retry 模块](../modules/stream-retry.md) 与[限制与运行边界](../modules/limitations.md)；本页只记录代码级不变量、日志和测试触点。

## 必须保持的不变量

### escalation-args

- `apply(ctx, config = {})` 通过 `ctx.on('llm/stream', createStreamWrapper(ctx, new Set(resolveTools(config))), { global: true })` 注册并返回 disposer；`resolveTools` 对有效配置返回冻结的去重工具名数组，否则返回 `DEFAULT_TOOLS`。
- 匹配块永不原地修改参数对象、block 或 chunk；未改动时返回原引用，改动时返回 `{ ...chunk, block: { ...block, arguments } }`。`options` 只读。
- `resolveEffectiveMode` 内部 catch 所有异常并返回 `undefined`；`rewriteChunk` 只处理 `block-end` 的 tool-call 块，且对每个 chunk 的改写进行 fail-open try/catch，异常时 yield 原始 chunk。
- `createStreamWrapper` 返回 async generator；下游流只在迭代开始时调用一次 `next()`，chunk 顺序、末端错误与提前取消（含 generator 提前关闭）均原样传播/关闭。
- `rewriteArguments` 在无相关字段、请求模式合法且不宽于有效模式（删除两项）、存在合法非空 justification（严格更宽/未知模式）时按模块规则返回；补句来自 `buildJustification`，单行、限长且非空。

### stream-retry

- `STREAM_INTERRUPTION_PATTERN` 只匹配四种已确认流截断文案：`stream closed before response.completed`、`stream disconnected before completion`、`stream closed before a terminal event`（大小写不敏感、词间任意空白，前缀/后缀自然匹配），以及整条 message 仅为 `unexpected EOF`（允许首尾空白）；`ABORTED` 永不匹配，嵌入 JSON/API 错误体的 `unexpected EOF` 不匹配。
- `apply(ctx, config = {}, internals = {})` 为 async；缺少可用 `sessionProjections.register` 时抛错。先调用 `ctx.sessionProjections.register(createRetryProjection())` 注册投影，再注册 prepended `agent/request-error` 监听与 `ctx.effect` disposer，最后 `await projectionReady`；早期失败会等待投影就绪。
- 监听包裹 `track(recover(payload, next))`，跟踪活动恢复 Promise；disposer 依次移除监听、`lifetime.abort(...)`、`await Promise.allSettled([...active])`，等待所有活动恢复（含 `always` 等待下游）结束。
- `pluginInactive()` 在 lifetime 已 abort 或 `ctx.fiber.uid === null` 时视为非活动；`recover` 在等待前和咨询下游后检查 abort/inactive，避免写事件或返回重试决定。
- `policyKey` 必须与内置格式逐字节一致；`retryStateKey(provider, policyKey)` 固定为 `JSON.stringify([provider, policyKey])`；`retryStateSchema.parse` 是鸭子类型校验器，只保留 `{ retry, retryId }`，拒绝非普通对象、非安全非负整数（含 `-0`）、空/非字符串 `retryId` 及额外条目形状错误。
- 投影 `apply` 对 `step/start`、`turn/end` 返回新的 `{}`；对非 `llm/retry` 事件返回原 state 引用；对相同 `retry`/`retryId` 重复事件返回原引用；非法事件忽略；`llm/retry` 条目更新为 `{ retry, retryId }`。
- `backoff` 的 `llm/retry` 字段形状、`llm/retry-started` 字段形状与 `failure` 原样保留必须符合宿主契约（`normal` 含 `maxRetries`，`always` 不含）；`session.append` 失败向上传播；`warn` 内 catch 日志异常且前缀为 `issue-fixes-stream-retry:`。
- `cancellableDelay` 在已 abort signal 时不启动计时并返回 `false`；等待中 abort 时清除 `setTimeout` 并移除事件监听；`fuseSignals` 在缺失/异常 signal 或缺少 `AbortSignal.any` 时退化为 lifetime signal。
- `always` 先 `settleDownstream(next)`；下游返回 `{ kind: 'retry' }` 时原样返回且不写本插件事件；下游抛错时 `warn` 后继续自身 `always` 回退；取消/dispose 抑制回退。`normal` 的资格、预算、延迟与委托规则见模块页。
- 运行时代码只使用 `node:crypto`（`randomUUID`），零第三方依赖，不直接 import 宿主包或 `zod`。

## 运行时日志

`escalation-args` 无日志输出，所有内部异常按 fail-open 返回原始 chunk。`stream-retry` 沿用宿主 `ctx.logger.warn`（若可用）输出固定前缀的简短警告，不新建日志文件、轮转或后台任务；日志本身失败不影响请求恢复。触发点：

- `always` 模式下下游恢复抛错，继续本插件回退；
- 读取 `issueFixesRetry` 投影失败（`always` 已咨询下游后的路径）；
- 计算重试延迟抛错或算出无效延迟（`always` 已咨询下游后的路径）。

未知场景处理与本地问题桶约定见[项目级流程](../project.md#未知场景)。

## 测试触点

- `npm run check`：`node scripts/check-manifest.mjs`，校验私有 manifest、exports/patch 双向对应与子路径、locale 键一致、SVG 图标、`README.md`/docs 文档存在、运行时代码不引用宿主包/`zod` 以及所有 JS/MJS 语法。
- `npm test`：`node --test test/*.test.mjs`，离线运行，使用 fake ctx/session 与临时数据，不启动 DSH、不读写真实 profile/session 或 `~/.dsh/sessions`；当前共 42 项（escalation-args 18 项 + stream-retry 24 项）。
- `test/escalation-args.test.mjs` 覆盖：入口转发与全局 `llm/stream` 监听注册、默认/自定义工具集合、相等/更弱模式删除两项、严格更宽补句、合法理由保留、非字符串/空白理由替换、补句回退单行限长、孤立 justification 删除、未知有效/请求模式 fail-safe、非目标工具/非法 JSON 透传、输入不可变与字段保留、纯 helper 容错、流顺序/错误传播/lazy next/提前关闭与异常 fail-open。
- `test/stream-retry.test.mjs` 覆盖：入口元数据与 prepended 监听/host-only 投影、缺少服务与投影就绪等待、四种匹配文案（含整条 `unexpected EOF`、嵌入错误体不匹配）与 `ABORTED`、已观测 `upstream stream closed before a terminal event` / `unexpected EOF` 失败的实际恢复路径、非匹配/缺策略/非法策略委托、默认/自定义策略资格与精确事件形状、默认/自定义/always `policyKey`、预算与既有同链事件、序号/`retryId` 连续与 `step/start`/`turn/end` 重置、不同 provider/policy 链隔离、策略变化新链、`always` 下游优先与无上限回退、本地退避与 jitter、provider 延迟边界、预取消/等待中取消/`always` 下游等待取消、dispose abort 与 drain、投影 schema 与 fold/reset 行为。
- 尚未运行真实 DSH 运行时验收；状态与待办见[项目级当前状态](../project.md#当前状态与宿主基线)和[限制与运行边界](../modules/limitations.md)。
