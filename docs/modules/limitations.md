# 限制与运行边界

本页记录两个子路径的已知限制与残余风险。正常行为分别由 [escalation-args](escalation-args.md) 与 [stream-retry](stream-retry.md) 拥有，DSH 边界与共存顺序由 [architecture.md](../architecture.md) 拥有；上层已声明的约束在此链接而非复述。

## 共同边界

- 尚无真实 DSH 运行时的安装与交互验收：当前验证只有离线 `npm run check` 与 `npm test`；Plugins 页加载、真实会话中的模型调用日志与 Web 端实际表现仍待用户验收。
- 两个子路径均为 Host-only，无 UI、命令或自有持久化存储；`escalation-args` 的可选 `config.tools` 只能通过插件配置传入，`stream-retry` 无自有配置。
- 真实部署不修改 profile；本机已安装 `dsh-auto-retry` 且不得由插件或普通维护任务擅自卸载/修改，见本地 `AGENTS.md`。

## escalation-args

- 只修正带 `block-end` 的 tool-call 块；若上游适配器只发 delta 不发 `block-end`，则不会改写。
- 补句是程序生成的英文/参数派生句子，不保证与用户语言一致；只在请求严格更宽（或模式未知的 fail-safe 路径）且 `justification` 缺失/空白时使用。
- 模式解析失败（无会话、无 agent、无 `sandboxPolicy` 或解析异常）时按 fail-safe 保留升级请求，仅补缺失/空白的理由，仍可能由宿主报出真实升级错误或要求审批。
- 只处理目标工具集合中的工具；默认集合外的自定义工具需要配置 `config.tools`，否则其升级参数不会被规范化。
- 不改变工具 schema、系统提示词、`options` 或最终执行参数之外的宿主校验语义；如果 DSH 上游调整校验规则、会话/策略服务形状或 `llm/stream` 块结构，需要同步复核本模块。

## stream-retry

- 只匹配四种已确认的流截断文案（`stream closed before response.completed` / `stream disconnected before completion` / `stream closed before a terminal event` / 整条消息为 `unexpected EOF`，大小写不敏感、允许空白；`unexpected EOF` 须为整条消息，嵌入 JSON/API 错误体不匹配）；其他 provider 文案或已归类为其他不可重试码的失败按 waterfall 调用 `next()`。
- 重试完全遵循 provider `retryPolicy`：自定义 `retryableCodes` 同时不含 `TRANSPORT`、`PI_AI_ERROR` 和失败具体码时不会重试；`normal` 在预算耗尽或 provider 延迟超过 `maxDelayMs` 时委托下游。
- `always` 模式可能产生无上限计费请求；`providerRetryAfterMs` 超过 `maxDelayMs` 时 `normal` 委托 `next()`，`always` 改用本地退避而不是终止。
- 依赖宿主已定义的 `llm/retry` / `llm/retry-started` 事件形状、`session.append` 的 session v4 关系校验、`agent/request-error` waterfall 与 `sessionProjections` 注册接口；DSH 升级若改变这些契约或 pi-ai 分类/默认策略，需要同步更新匹配、资格、投影与测试。
- 取消或插件 dispose 发生在等待中时，会话日志会保留一条未写 `llm/retry-started` 的 `llm/retry` 记录（与内置 `llm-retry` 行为一致）；dispose 会 abort 并 drain 活动恢复。
- `session.append` 写入失败不会被吞掉；投影读取/延迟计算异常在 `normal` 委托下游、在已咨询下游的 `always` 返回 `undefined` 并警告。Host-only 投影不写入 wire，状态由会话日志重建。
- 与 `dsh-auto-retry` 或内置 `llm-retry` 并存时，`normal` 预算耗尽或 `always` 咨询下游后，下游插件可能继续按自身预算重试；需要单一重试预算时应在 Plugins 页停用 `dsh-auto-retry`，详见[架构级共存说明](../architecture.md#与-dsh-auto-retry-的共存)。
