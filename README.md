# dsh-issue-fixes

DeepSeek Harness（DSH）0.3 的问题修复合集，无第三方运行时依赖。四个插件行可在 **Plugins** 中独立启停，不改写 DSH 配置或上游包。

| 插件行 | 作用 |
| --- | --- |
| `dsh-issue-fixes/escalation-args` | 修复工具调用中的空白或孤立升级理由，保留其它工具自有的 `justification` 参数。 |
| `dsh-issue-fixes/stream-retry` | 修正流截断与服务器过载的错误分类，让内置重试器在超限 `Retry-After` 下仍能按策略退避。 |
| `dsh-issue-fixes/glob-resilient` | 让 `glob` 把不可读子目录作为部分结果、缺失路径返回 `FS_NOT_FOUND`，并提供可配置超时与排除规则。 |
| `dsh-issue-fixes` | 最近查看的会话只缓存最后一页而不保留实时历史流；从 GitHub 目录自动补齐 `gpt-*` 与 `deepseek-*` 模型的推理等级，并提供手动刷新按钮。 |

## 安装

使用 Node.js 22 或更高版本和 DSH `>=0.3.0-rc.3 <0.4.0-0`。通过 Git 获取仓库，在 DSH Web → **Plugins → Add plugin** 选择本地目录，按页面提示完成加载。不发布 npm 包或发布标签。

## 工具调用、搜索与重试

`escalation-args` 只在工具调用块结束时补齐请求升级所需的非空英文理由，或删除误传的孤立理由。已有合法配对和非法 JSON 原样通过。若工具明确声明 `justification` 但未声明 `sandbox_permissions`，则不改写。插件不改变工具权限和审批规则。

`stream-retry` 将已知流截断从 `PI_AI_ERROR` 改为 `TRANSPORT`，将过载改为 `SERVER`。Agent 使用准备本次请求时捕获的 `normal` 策略；若失败可重试且服务端要求的等待时间超过上限，内置重试器改用本地有界退避。重试仍消耗预算，也可能产生额外计费。**要按服务端要求等待更长时间，请提高 `retryPolicy.backoff.maxDelayMs`。** `always` 取消次数上限，不取消等待时长上限。具体匹配文案和直接流调用的差异见[运行边界](docs/limitations.md#stream-retry)。

`glob-resilient` 用系统 `rg` 执行已获准的本地内置 `glob`，沿用当前预设的输出限制和终止宽限期。不可读子目录会标记为部分结果；目标不存在返回 `FS_NOT_FOUND`，根目录不可读或搜索失败不会当成空结果。可设置 [超时与排除规则](docs/project.md#配置)。没有系统 `rg`、无法确认工具或预算、远程执行时交回 DSH，见[运行边界](docs/limitations.md#glob-resilient)。

## 最近会话缓存

切走时，最近视图不再单独维持实时历史流。切回时先显示内存中的尾页预览，保留 DSH 的“载入历史…”提示，等最新历史到达后再进入就绪状态。正在翻页时跳过缓存；最近视图被淘汰后，即使附件草稿仍在也会释放预览。草稿、未读和待答状态仍由 DSH 管理。详见[运行边界](docs/limitations.md#recent-view-cache)。

## 推理等级与订阅

- `gpt-*` 来自 OpenAI Codex 的 [models.json](https://raw.githubusercontent.com/openai/codex/refs/heads/main/codex-rs/models-manager/models.json)。`deepseek-*` 来自 models.dev 的 [DeepSeek 模型目录](https://github.com/anomalyco/models.dev/tree/dev/providers/deepseek/models)，支持 `base_model` 别名。
- **Settings → Models** 中的手写等级和内置目录原生等级优先。想使用自动档位时，请移除手写等级声明。未知模型保持原状；可识别的 `modelOverrides` 显式关闭设置不会被覆盖。自定义路由的限制见[推理等级边界](docs/limitations.md#reasoning-levels)。
- 目录允许时，`Ultra` 使用受支持的原生档位并附加规划、验证、委派指导；`Persistent` 使用 Responses 类 API 的空闲非 `off` 档位发送 `disabled` 并附加持续工作指导。它们不新增工具、任务期限或执行权限。
- 启用根插件行后，打开 **Plugins → dsh-issue-fixes → 模型推理目录订阅 → 手动刷新订阅**。刷新期间按钮禁用；结果分别列出成功的模型数（不重复计算别名）或失败原因。有源成功时同时显示合并目录是否变化。
- 启动时并行拉取两个源，默认每 3 天刷新。失败的源保留上一份内存目录，不影响另一个源。已准备的请求继续使用原来的等级映射。

## 验证与维护

```sh
npm run check  # 校验清单、挂载行、资源与脚本语法
npm test       # 离线测试；不启动 DSH，不请求真实服务
```

[文档索引](docs/README.md) · [配置与验证](docs/project.md) · [运行边界](docs/limitations.md) · [MIT 许可证](LICENSE)
