# 项目级说明

## 项目定位

`dsh-issue-fixes` 收集 DeepSeek Harness（DSH）0.3 中一些具体问题的 Host-only 修复。每个修复作为独立的包 subpath 插件挂载在 `cordis.patch.yml`，可单独启停，也可通过 `config` 调整目标工具或行为。当前包含：

1. `escalation-args`：消除模型传入空 `justification` 时触发的 `invalid justification: expected a non-empty sentence`。
2. `stream-retry`：对已确认的流截断失败（`stream closed before response.completed`、`stream disconnected before completion`、`stream closed before a terminal event`，以及整条消息为 `unexpected EOF`）沿用 provider 解析后的 DSH 重试策略自动重试。

两个修复的 DSH 链路和职责边界见 [architecture.md](architecture.md)；具体规则和配置分别见 [escalation-args 模块](modules/escalation-args.md) 与 [stream-retry 模块](modules/stream-retry.md)。

## 当前状态与宿主基线

- 宿主基线由 `engines.dsh` 声明为 `>=0.3.0-rc.3 <0.4.0-0`（本机已安装 `0.3.0-rc.3`），Node.js `>=22.0.0`。
- `exports` 声明 `./escalation-args` 与 `./stream-retry` 两个子路径（另有 `./locale/*.json`、`./icon`、`./package.json`）；`cordis.patch.yml` 对应两行 `insert`：`issue-fixes-escalation-args` 与 `issue-fixes-stream-retry`。
- `scripts/check-manifest.mjs` 校验私有 package manifest、exports 与 patch 行双向对应、两个子路径存在、locale 元数据键一致、SVG 图标、文档文件存在、运行时代码零依赖/不引用宿主包以及 JS/MJS 语法。
- 本仓库不包含 `dsh.client`、`client.js`、`assets/icon-180.png` 或运行时依赖；图标为原创 `icon.svg`。
- 分发方式：只通过 `git push` 推送当前仓库；不发布 npm、不打发布 tag、不向 awesome-dsh-plugin 提交。
- 已完成离线检查与单元测试；尚未做真实 DSH 运行时的插件页安装、加载和真实会话交互验收，也未修改本机 profile。

## 范围与约束

### 功能边界

- `escalation-args` 只监听 `llm/stream` waterfall 并改写 `block-end` 的工具调用参数；不改工具 schema/系统提示词，不经过 `tools/pre-execute` 改写冻结执行参数，不改 `options`、其他 chunk 或其他工具，不写会话事件、文件或网络。
- `stream-retry` 只监听 `agent/request-error`，仅处理匹配的流中断失败；不新增 Session 事件类型，只写宿主已定义的 `llm/retry` / `llm/retry-started`，字段严格符合宿主契约与 session v4 校验；不改失败对象、工具 schema、提示词或 `retryPolicy`。
- 两个子路径彼此独立：`escalation-args` 不监听重试事件、不注册投影、不写重试事件；`stream-retry` 不接触工具参数或 `llm/stream`。用户可分别启停。
- 无 UI、命令、设置存储或后台任务；`escalation-args` 有可选 `config.tools`，`stream-retry` 无自有配置字段。

### 数据与安全

- 运行时代码零依赖，不写 `dependencies`，不直接 import `@deepseek-ai/*`、`zod` 或 profile 安装包；只通过宿主注入的 `ctx` 服务与事件访问宿主。
- 不写文件、不联网、不打印参数内容或用户正文。`stream-retry` 只在已有日志通道用 `ctx.logger.warn` 输出固定前缀的简短警告（见[代码级日志](code/implementation.md#运行时日志)），不新建日志文件、轮转或后台任务。
- 不提交凭据、`.env`、profile 文件、真实会话内容或测试产物；测试必须离线并使用内存/临时数据，不读写真实 `~/.dsh/sessions` 或 profile。
- 生成的 `justification` 仅由工具参数派生（命令描述、文件路径或补丁路径），不改写真实升级请求；宿主 session 的 `llm/retry` 事件只含重试元数据与宿主传入的 failure。

### 仓库与文档约定

- `docs/` 只记录已落地的现状和可复用知识点；按[四层索引](README.md)确定唯一约束来源，低层链接而非复述上层约束。流程或特殊场景变化同时更新[流程与未知场景](#流程与未知场景)中的两问取舍。
- 临时脚本、证据和草稿放 `temp/<会话 ID 或标题>/`；本机 profile、环境、凭据与跨项目维护放 `AGENTS.md` 和 `.local/`，均被 `.gitignore` 忽略。正式检查、测试和运行不依赖它们。
- 未获用户验收和明确要求前不得执行 `git commit`、`git push` 或创建 GitHub 仓库/remote；保持本地工作区等待用户决定。提交与推送是各自独立的授权动作；本仓库不发布 npm、不创建发布 tag，也不向 awesome-dsh-plugin 提交。

## 流程与未知场景

**主干和枝干都是通用流程。** 项目流程按主干（通用流程）和枝干（特殊场景）划分：主干覆盖绝大多数改动；特殊场景说明触发条件、相对主干增删替换的步骤、回归点/停止条件与验证入口。两者之外的未知场景保留日志和复现证据，需要跟踪时登记本地问题桶（见下文）。没有例外时不为流程增加步骤。

每条流程都问：**如果这次没有发生例外，普通用户为那个例外多付了什么？等到出现迹象再做，还来得及吗？** 答不清时不提前增加步骤或分支；本节记录当前答案和取舍，流程变化必须同步更新。

### 主干流程

1. **变更与验证。** 确认约束归属层级与受影响的 DSH seam；同步实现/配置、对应层级文档和测试。运行 `npm run check`（manifest/exports/patch/locale/icon/docs 与语法）和 `npm test`（离线 `node --test test/*.test.mjs`）。仅改文档或本地记录时无需 DSH 验证；改运行时代码或 profile/插件配置时，按 `AGENTS.md` 的本机步骤在 DSH 中实际验证效果与日志。
2. **验收门禁。** 把改动文件、检查/测试结果，以及（仅运行时或配置改动需要的）DSH 实测结果交给用户验收。等待用户验收通过并明确要求后才进入下一步；在此之前保持本地工作区改动，不提交、不推送。
3. **提交与推送。** 用户验收并明确要求后执行 `git commit`，再按明确要求 `git push` `main`；只推送当前仓库，不发布 npm、不打发布 tag、不提交 awesome-dsh-plugin。若改动描述、locale、exports 或 icon，先同步 `package.json`、locale、README 与 docs 并重跑 `npm run check`。
4. **问题处理。** 已知故障按对应模块规则处理（`escalation-args` 见 [modules/escalation-args.md](modules/escalation-args.md)，`stream-retry` 见 [modules/stream-retry.md](modules/stream-retry.md)）。两者都无法解释的现象按[未知场景](#未知场景)处理：保留脱敏日志与复现证据，不猜测性修改行为或扩大操作授权；复现后修复所属层级与回归测试，或补为特殊场景。

### 特殊场景

| 所属流程与触发条件 | 相对主干增删/替换的步骤 → 回归点或停止条件 | 验证入口 |
| --- | --- | --- |
| 文档或本地记录改动 | 替换主干 1 的运行时验证为 Markdown 链接/锚点与元数据/清单一致性核对；跳过 DSH 实测和重启；保留主干 2 验收门禁 | 离线链接核对；涉及 manifest、locale、metadata 时跑 `npm run check` |
| 新增一个 issue-fix 子路径 | 在主干 1 增加：新入口文件与 `lib/<name>.js`、对应测试、`package.json` `exports`、`cordis.patch.yml` 行、`scripts/check-manifest.mjs` 显式子路径校验、README 与四层文档及 locale 元数据；保持每个子路径可独立启停 | `npm run check && npm test`，并核对 Plugins 页独立启停（真实运行时验收） |
| 改运行时代码或 profile/插件配置 | 在主干 1 增加 DSH 重启与实测：本机按 `AGENTS.md` 重启会中断当前会话，先确认时机并保存工作；重启后验证插件加载、目标行为与日志；修改后需再次验证 | `npm run check && npm test` + DSH 实测效果/日志 |
| 改插件元数据（描述、locale、exports、icon） | 展开主干 3 的同步：`package.json` 描述、`locale/en.json`、`locale/zh.json`、README、四层文档与 `scripts/check-manifest.mjs` 对应断言 | `npm run check` |
| DSH 宿主基线（`engines.dsh`）升级 | 更新本页当前状态、[architecture.md](architecture.md) 的链路/边界、模块页与 limitations 的镜像措辞及受影响测试；在目标 DSH 安装上验证加载与行为 | `npm run check && npm test` + 目标基线 DSH 实测 |
| 上游错误分类或流中断文案变化 | `stream-retry` 仅匹配约定文案；若上游改变分类/措辞，更新匹配/资格判断、架构与模块文档及测试，并对照新宿主 `retry-policy`/事件契约复核；不要扩大匹配范围来掩盖未确认错误 | `test/stream-retry.test.mjs` 与新契约核对 |
| 与 `dsh-auto-retry` 等下游重试插件共存或 profile 变动 | 不在普通任务中卸载或修改 profile；由用户在 Plugins 页启停或验收后按本机步骤操作。保持 `stream-retry` 先于内置/下游看到匹配错误，`normal` 耗尽时委托 `next()`，`always` 先咨询下游；如需单一重试预算，用户停用 `dsh-auto-retry` | `test/stream-retry.test.mjs` 共存/委托用例 + DSH 实测 |
| 首次配置 GitHub 远端或创建仓库 | 本机当前无 remote；GitHub 建仓需账号级 `Administration: Read and write` PAT 或先在网页建空仓库；仅配置当前仓库 remote 并推送 `main`，不发布 npm、不打 tag | 建仓/配置后核对 `git remote -v`、`git ls-remote origin refs/heads/main` |

### 未知场景

现有主干和特殊场景都无法解释的现象，先保留必要现场与复现证据：在 DSH/插件现有日志中按固定前缀、失败码与相关 id 串起触发顺序；需要落盘的脱敏日志片段、最小复现脚本和草稿放忽略的 `temp/<会话 ID 或标题>/` 或验收报告。证据不得包含凭据、profile 私有配置、完整会话正文或敏感参数。不要猜测性改写状态或扩大操作授权；只读任务只报告发现，不修改文件。

需要持续观察或证据不足待裁决的未知场景登记在本地问题桶 `.local/issues.md`（忽略，不进 Git）：合并重复项，记录首次/最近日期与次数、流程链接、触发条件、脱敏证据、影响、两问答案与取舍、下次复核日与结论；开始可写维护任务前按 `AGENTS.md` 检查复核日期，距上次满 7 天的首次维护复核全部开放项，同类复发或明显影响可用性时提前复核，无后台定时任务。复现后以回归测试固化触发条件，再决定修复所属层级或补为特殊场景；解决或不再适用时记录关闭依据并更新复核结论。

### 两问与取舍

| 流程项 | 没有发生例外时普通用户的额外成本 | 等到出现迹象再做来得及吗？ | 取舍 |
| --- | --- | --- | --- |
| 主干 1 变更与验证 | 无直接用户成本；增加维护者时间 | 否：错误行为或会话失败已在真实会话发生，事后补测试仍需修复与验证 | 保留离线 `npm run check && npm test`；仅运行时/配置改动追加 DSH 实测 |
| 主干 2 验收门禁 | 用户需等待人工确认后才推送 | 否：已推送的改动不能当作从未公开撤回 | 保留门禁；未获明确要求只保留本地工作区 |
| 主干 3 提交与推送 | 无直接用户成本；增加提交与推送步骤 | 否：未验收改动推送后会到达所有拉取者 | 验收后提交并推送 `main`，不发布 npm、不打 tag |
| 主干 4 问题处理 | 主要是排查时间；普通用户通常无直接成本 | 否：一次性现场/日志常在重启或重载后丢失 | 保留必要日志/复现证据；问题桶按 7 天节奏复核，不设后台任务 |
| 特殊：文档或本地记录改动 | 无直接用户成本；节省运行时验证时间 | 通常是：纯文案可后补，但过期文档与坏链会误导，元数据/清单不一致会被检查拦截 | 保留轻量链接与元数据/清单核对，跳过 DSH 重启 |
| 特殊：新增子路径 | 无直接用户成本；增加入口/导出/patch/测试/文档同步量 | 否：缺少导出/patch/文档会让插件无法加载或独立启停 | 保留完整同步与双向校验；每个子路径保持独立 |
| 特殊：运行时/插件配置改动 | 无直接用户成本；重启会中断当前会话并占用实测时间 | 否：未验证的运行时改动会在用户会话中暴露 | 仅在改动/测试后进行；先确认时机并保存工作 |
| 特殊：插件元数据改动 | 无直接用户成本；多处文本同步成本 | 否：错误描述或不完整清单会随仓库被拉取者看到 | 保留同步与 `npm run check` |
| 特殊：DSH 基线（`engines.dsh`）升级 | 无直接用户成本；兼容审查与镜像文档同步成本 | 否：插件加载/行为破坏会在升级后到达用户 | 更新边界与镜像文档并在目标基线验证 |
| 特殊：上游错误分类或文案变化 | 无直接用户成本；需要复核宿主契约与匹配范围 | 否：流中断恢复失效时用户会看到错误结束的步骤 | 仅匹配已确认文案并保留委托逻辑，契约变化时同步测试/文档 |
| 特殊：下游重试插件共存或 profile 变动 | 无直接用户成本；用户可能面对两套重试预算 | 否：预算冲突/重复重试可能增加请求计费，无法靠事后解释消除 | 不擅自改 profile；文档说明共存与停用 `dsh-auto-retry` 的选项 |
| 特殊：首次配置远端或建仓 | 无直接用户成本；一次性凭据/网页操作成本 | 否：仓库不存在就无从推送，且建仓可能需要账号级权限 | 允许一次性手工配置，只推送当前仓库 |
| 未知场景处理 | 大多仅排查时间；无直接用户成本 | 否：现场日志易失，晚做可能无法复现 | 保留日志/复现证据并登记可跟踪问题桶；不猜测性改行为 |

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| `escalation-args.js` / `stream-retry.js` | 两个 subpath 入口，仅转发对应 `lib/` 实现 |
| `lib/escalation-args.js` | 问题 1 实现（纯 ESM、零依赖） |
| `lib/stream-retry.js` | 问题 2 实现（纯 ESM、零依赖、仅 `node:crypto`） |
| `test/` | 离线 `node:test` 单测 |
| `scripts/check-manifest.mjs` | manifest/导出/patch/locale/图标/文档/语法/零依赖检查 |
| `cordis.patch.yml`、`locale/`、`icon.svg` | bundle patch、Plugin Manager 元数据与图标 |
| `docs/` | 当前状态与知识点文档，入口 [docs/README.md](README.md) |
| `README.md` | 面向安装用户的说明与验证范围 |
| `temp/`、`AGENTS.md`、`.local/` | 忽略的临时工作、本机维护与本地问题桶 |
