# 配置与验证

[文档索引](README.md) · [安装与使用](../README.md)

`package.json` 的 `engines` 和 `exports` 定义兼容范围及入口，`cordis.patch.yml` 分别挂载三个 Host 子路径和带 Web 入口的根包。运行时只使用宿主提供的服务、事件和平台内置 API，不依赖其它安装包，不写配置或持久化目录。修改入口或行为时同步清单、挂载、两种语言的说明和[运行边界](limitations.md)。

## 配置

根行 `issue-fixes-reasoning-levels` 接受 `sourceUrl`、`deepseekSourceUrl` 与 `refreshIntervalMs`：`sourceUrl` 指向 Codex JSON，`deepseekSourceUrl` 指向 GitHub contents 格式的 DeepSeek 目录；`refreshIntervalMs` 是 `1` 至 `2147483647` 的整数毫秒数，缺省 3 天；超界或非整数告警并回退到默认值，避免 Node 将溢出值安排为 1 毫秒。

`issue-fixes-glob-resilient` 接受 `timeoutMs`（正整数毫秒，缺省跟随内置 `glob` 声明，默认 30000，上限同 Node 定时器）和 `excludes`（非空字符串 glob 列表，缺省空；缺少前导 `!` 时自动补齐）。非法超时回退到内置预算，排除项逐条处理，保留有效项并按类别告警一次。回退条件见 [glob 运行边界](limitations.md#glob-resilient)。

## 验证流程

常规路径：运行 `npm run check` 检查导出、挂载、资源和语法；再运行 `npm test` 检查四个插件行、glob 包装和手动刷新界面。测试使用内存数据和离线响应，不依赖真实服务、会话或凭据。任一步失败即停止。成本是本地检查时间；等到安装后再发现请求行为变化，可能已经影响正在运行的会话。

| 特殊情况 | 在常规路径上增加的验证与停止条件 | 普通用户的成本；能否等到故障后再做 |
| --- | --- | --- |
| 适配器或宿主版本变化 | 设置 `DSH_INSTALL_DIR` 为 DSH CLI 安装目录，用支持 `node:module.registerHooks` 的 Node 运行相同测试。确认 Cordis / pi-ai 卸载与请求隔离、原生及 PTC 搜索授权和预算、真实 Session 引用与异步打开用例通过。缺少安装目录或相应 API 时有用例跳过，不能据此宣称宿主兼容。 | 仅测试时加载宿主包；不能等到真实请求被改变后才核对。 |
| 运行时或界面变化 | 在获准的环境加载后，检查四个插件行、模型选择器、手动刷新进度和逐源反馈；确认 glob 区分根路径失败和不可读子目录，切回最近会话预览可见、最新历史到达才就绪，重连不因最近视图额外订阅。切换根行，确认其界面、最近会话缓存与额外档位移除、其它三行仍可用。异常时按插件名和阶段检查脱敏警告，停止交付。 | 仅验收时需要实际宿主；离线检查无法代替交互验证。 |
| 仅文档或测试变化 | 不增加宿主加载步骤；核对文档链接和双语说明即可。 | 不打断会话；运行时没有变化，可留到下次运行时变更再验收。 |
