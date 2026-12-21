# 项目文档

`docs/` 记录当前已落地的项目状态和可复用知识点，不包含本机 profile 路径、凭据、临时调查或历史过程。先按层级判断内容归属；同一约束只在能决定它的最高层写一次，低层文档用链接引用。

| 层级 | 文档 | 记录内容 | 不重复记录 |
| --- | --- | --- | --- |
| 项目级 | [project.md](project.md) | 项目定位、当前状态与宿主基线、范围/边界、数据与仓库约定、流程与未知场景 | 模块字段细节、函数级实现 |
| 架构级 | [architecture.md](architecture.md) | Host/DSH 边界、两条修复的 DSH 链路与触发点、重试链与 waterfall 顺序、下游共存、组件划分 | 单条配置字段、源码行级流程 |
| 模块级 | [modules/escalation-args.md](modules/escalation-args.md) · [modules/stream-retry.md](modules/stream-retry.md) · [modules/limitations.md](modules/limitations.md) | 各子路径的行为规则、配置与失败语义；跨模块运行限制 | 上层已声明的约束 |
| 代码级 | [code/implementation.md](code/implementation.md) | 源码地图、实现不变量、运行时日志、测试触点 | 上层业务规则复述 |

低层文档落到源码符号、参数或事件字段时保留精确名称，通用语义链接回能决定它的最高层文档。

临时脚本、证据和草稿放忽略的 `temp/<会话 ID 或标题>/`；本机 profile、凭据、部署和跨项目维护放忽略的 `AGENTS.md` 与 `.local/`。用户安装、配置示例与验证范围见 [README.md](../README.md)。

## 主题索引

| 主题 | 入口 |
| --- | --- |
| 项目定位、当前状态与宿主基线、范围与约定 | [project.md](project.md) |
| 通用流程、特殊场景、未知场景与问题桶、两问取舍 | [流程与未知场景](project.md#流程与未知场景) |
| DSH 边界、两条修复链路、重试链、共存与组件 | [architecture.md](architecture.md) |
| 升级参数规范化（问题 1）行为规则与配置 | [modules/escalation-args.md](modules/escalation-args.md) |
| 流断开重试（问题 2）行为规则、事件与配置 | [modules/stream-retry.md](modules/stream-retry.md) |
| 已知限制与运行边界 | [modules/limitations.md](modules/limitations.md) |
| 源码地图、不变量、日志与测试 | [code/implementation.md](code/implementation.md) |
| 安装、配置示例与验证范围 | [README.md](../README.md) |

## 文档核对

- 修改宿主基线、exports、patch 行或元数据（`package.json` 描述、locale）时同步 [project.md](project.md#当前状态与宿主基线)、[README.md](../README.md)、`package.json`、`cordis.patch.yml`、locale 元数据与 `scripts/check-manifest.mjs` 对应断言。
- 修改 DSH 校验/分类链路、waterfall 顺序、重试投影或与 `dsh-auto-retry` 的共存边界时同步 [architecture.md](architecture.md) 与对应模块页。
- 修改 `escalation-args` 的匹配条件、改写规则、补句或配置时同步 [modules/escalation-args.md](modules/escalation-args.md)、`lib/escalation-args.js`、`test/escalation-args.test.mjs` 和用户可见说明。
- 修改 `stream-retry` 的匹配文案、策略资格、事件字段、投影或取消/dispose 语义时同步 [modules/stream-retry.md](modules/stream-retry.md)、`lib/stream-retry.js`、`test/stream-retry.test.mjs`。
- 修改已知限制或运行边界时同步 [modules/limitations.md](modules/limitations.md) 和 [README.md](../README.md) 中对用户可见的部分。
- 修改通用流程、特殊场景或未知场景处理时更新 [project.md](project.md#流程与未知场景) 的两问答案/取舍，并同步所属层级文档。
- 验证离线运行：`npm run check`（manifest/exports/patch/locale/icon/docs 与语法检查）、`npm test`（`node --test test/*.test.mjs`，不启动 DSH，不读写真实 profile/session）。真实 DSH 运行时安装与交互验收状态见 [project.md](project.md#当前状态与宿主基线)。
