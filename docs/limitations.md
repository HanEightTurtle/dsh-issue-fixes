# 运行边界与宿主契约

[文档索引](README.md) · [配置与验证](project.md)

## escalation-args

`lib/escalation-args.js` 只处理 `llm/stream` 的 `block-end` → `tool-call`，不会从 delta 拼接参数。已有合法配对、非对象和非法 JSON 原样通过。工具声明位于 `options.tools[].parameters.properties`；明确只声明 `justification` 的工具保持原样。缺少匹配的 schema 时仍按 DSH 的升级协议处理，不能推断第三方工具的字段含义。

缺失、空白或非字符串理由由工具参数生成：命令和程序取 `description`，文件操作取路径，补丁取第一个可识别路径，其余用工具名兜底。细节压成单行并限制到 160 个字符。仅修复调用格式，不决定是否升级。

## stream-retry

`lib/stream-retry.js` 只重分类 `finish` 中 `reason.kind === 'error'` 且 `failure.code === 'PI_AI_ERROR'` 的失败：

| 匹配（忽略大小写） | 结果 |
| --- | --- |
| `stream closed before response.completed`、`stream disconnected before completion`、`stream closed before a terminal event` | `TRANSPORT`，允许前后文和词间空白 |
| `unexpected EOF` | `TRANSPORT`，须为去掉首尾空白后的完整消息，不匹配 API 错误体内的 EOF |
| 独立词 `overloaded`（包括 `server_is_overloaded`） | `SERVER` |

Agent 的 `llm/stream` 保留原始 `providerRetryAfterMs`。在 `agent/request-error` 的前置监听器中，使用该请求的 `retryPolicy`，不重新读取可能已变化的路由配置。仅当策略为 `normal`、仍允许重试、失败码在 `retryableCodes` 中且有限正延迟严格超过 `maxDelayMs` 时，向下游提供不含延迟的失败副本。下游结束后恢复原字段；不改原始失败对象。`assistant/attempt` 保留原延迟，采用本地退避的 `llm/retry` 收到副本。

`ABORTED`、限内延迟和无法确定策略的失败保留延迟。是否还有预算、延迟抖动及取消由 `dsh-llm-retry` 决定。`always` 在服务端延迟超限时也使用本地有界退避；要真正等待该延迟只能提高 `retryPolicy.backoff.maxDelayMs`。

直接调用 `ctx.llm.stream()` 不会启动 Agent 重试。普通直接请求按 `providerRetryPolicy(provider)` 处理延迟。DSH 0.3 不通过 `ctx` 暴露 Agent 请求标记，因此同时带有 `toolHistory`、`sessionId` 和 `signal` 的冻结请求按 Agent 请求处理；形状相同的手工请求将保留原延迟。

两个流插件都只复制需要改动的块，原样传播下游异常和提前关闭。修复过程遇到意外错误时保留原输入，每次加载按阶段告警一次，不输出调用内容。

## glob-resilient

`lib/glob-resilient.js` 在 `tools/execute` 核对本次定义、当前作用域的注册和 `tool-fs-search` 活动实例。直接调用检查当前工具，PTC 程序子调用检查已注册的绑定。只有唯一匹配时才将 `effectiveConfig` 的 `rawOutputMaxBytes`、`stderrMaxBytes`、`graceMs` 交给 `runGlob`。没有预算时该函数返回 `DELEGATE`，不另猜上限。缺少定义、同名覆盖、宿主接口不兼容、远程调用或系统 `rg` 不可用均交回 DSH。插件的 `timeoutMs`、`excludes` 不作用于回退路径。

从查找 `rg`、确认工作目录到搜索和排除项检查共用一次可取消的超时预算。先超时返回 `TOOL_TIMEOUT`，先取消返回 `SEARCH_ABORTED`；等待进程清理不改变原因。退出码 2 有路径时保留路径与 `incomplete`（诊断可以为空）；无路径时，仅当全部诊断明确指向搜索根以下的权限错误，才返回空的部分结果。目标缺失返回 `FS_NOT_FOUND`，非法搜索模式返回 `SEARCH_INVALID_PATTERN`，无法识别的失败返回 `SEARCH_FAILED`，不猜测被截断或本地化的诊断。

接管的调用保留内置输出校验、渲染、封顶与 spill 后处理，不经过内层 `tools/execute` 包装器（如会话检查点刷新）。每次本地调用都先核对注册和预算，否则执行后无法追回越权读取或超额开销。只有出现模式错误或诊断被截断时，才用空标准输入单独检查排除项，移除被拒绝的项后最多重试一次。正常搜索不增加探测进程；调用者的错误文本不能修改有效规则。

## recent-view-cache

根行通过可选的 `sessions` 注入包装 `retain`，只把兼容的 `recentViews` 引用改成 `connection: false`。DSH 0.3.0-rc.3 在断开和打开前同步发布 `retainInfo`：最后一个连接释放时先用 `bufferOlder()` 裁剪空闲窗口，单独保存尾页；再次连接时只在同一绑定的冷启动空窗口恢复预览。原生 `open()`、`ready`、加载提示和最新历史替换不变，不改 `Session` 原型。其他消费者仍可自行持有连接。

每个最近视图占用一个计数订阅和至多一页预览；不能等异步断开结束再保存，否则窗口已清空且旧请求可能落后于新连接。分页或跳转中不保存；重新打开尚未完成时只复用插件刚恢复的预览。最近引用归零、绑定更换或卸载时释放监听和缓存，附件草稿不受影响。缺少必要接口时按阶段告警一次，保持原生保留行为；没有会话服务不影响手动刷新入口。

## reasoning-levels

**目录。** `lib/reasoning-levels.js` 只接受 Codex 的 `gpt-*` 和 DeepSeek 的 `deepseek-*.toml`。DeepSeek 只读取 `[capabilities]` 下单行内联 `reasoning` 表；`base_model` 末段须以 `deepseek-` 开头，不能覆盖主模型。先匹配完整 ID，再匹配 `/` 后的末段。目录只提供能力声明，不采用其中的指令或期限模板。Codex 目录不代表普通 OpenAI API 的所有能力。

**优先级。** `modelOverrides[模型 ID].reasoningEfforts === false` 时完全跳过。保留已有原生等级，只追加可用的额外等级。DSH 0.3.0-rc.3 在解析自定义 `models` 列表时会丢弃原始声明，因而其中的 `false` 和未配置在最终描述里可能无法区分；此时要完全停用自动补齐，需关闭根插件行。

**传输。** 自动等级优先使用可用的路由 `reasoning`，其次使用目录默认值。Codex 的 `none`/`off` 和 DeepSeek 的关闭开关映射为 `off` → `none`；DeepSeek 未指定默认且支持 `high` 时默认 `high`。Ultra 优先选支持的 `multi_agent_reasoning_effort`，否则取最高非关闭档位。Persistent 要求目录声明、API 名含 `responses` 或未声明，且有值为 `null`、不是 `off` 或路由默认值的槽位。没有合适槽位就隐藏 Persistent。选择额外等级时，`systemPrompt.context` 按当前步骤的 `modelSelection` 提供固定指导，缺失时才回退到 Agent 当前选择。

**请求隔离。** 就地包装 `ctx.llm.adapters` 中的 `resolveModel`、`prepareCall`、`stream`，与保留 `this` 的包装器（如 `dsh-plugin-plain-session-id`）按调用顺序组合。pi-ai 准备时捕获 `current()`，派发时再通过 `modelOf()` 读取请求专用描述；不写共享模型或原始 `options`。刷新、替换和卸载不改变已准备请求的映射。卸载只恢复仍由本插件持有的方法。读取不到匹配模型描述时每个路由告警一次，保留原调用；实际适配器失败直接传播，不再次派发。

**刷新和页面。** 两个源并行、手动与定时刷新共用在途请求，结束后重新计时。每个 HTTP 请求限时 30 秒，GitHub 匿名访问有速率限制。请求失败或解析不到任何符合条件的模型时保留该源内存目录，连续失败只告警一次。重启后需重新获取。合并目录的变化不一定影响当前路由；刷新及卸载只对可枚举且有效等级发生变化的路由发布 `llm/models-updated`。

DSH 0.3 只扫描裸包名行的浏览器入口。根导出配合 `dsh.client` 和 `./client` 加载 `ui/client.js`，通过 `ctx.remote.$mount` 与宿主 `typertRemote`、`remote-methods` 原型描述符发现 `issueFixesReasoningLevels/refresh`。该操作仅供 owner Peer 使用。浏览器入口或远程发现不可用不影响自动刷新。升级 DSH 后需复核这些内部接口及适配器契约。
