# escalation-args 模块

本模块负责问题 1 的升级参数规范化。DSH 校验链路、插件挂载点与职责边界见[架构级说明](../architecture.md#问题-1-升级参数链路)；项目范围与通用约定见[项目级说明](../project.md)。本页只记录本子路径的行为规则、配置与失败语义。

## 匹配条件

只处理同时满足以下条件的流块：

- `chunk.type === 'block-end'`，且 `chunk.block` 是 `type === 'tool-call'` 的对象；
- 工具名在目标工具集合中（默认 `bash` / `edit` / `write` / `apply_patch`，可由 `config.tools` 覆盖）；
- `block.arguments` 是合法 JSON 字符串且解析结果是普通对象（非数组、非 null）；
- 参数对象含有 `sandbox_permissions` 或 `justification` 至少一项。

其他 chunk、其他工具、非法 JSON 参数或非对象参数保持原样（同一对象引用）。匹配块永不原地修改参数对象、block 或 chunk；需要改动时返回新的 chunk/block。`options` 只读不写，即使深冻结也可正常运行。

`options.sessionId` → `ctx.get('agents').get(sessionId).session` → `ctx.get('sandboxPolicy').resolve({ session }).mode` 解析有效模式；只接受 `read-only` / `workspace-write` / `danger-full-access`，任何缺失、异常或未知值都视为未知模式。

## 改写规则

| 输入情况 | 输出 |
| --- | --- |
| 无 `sandbox_permissions`，无 `justification` | 原样 |
| 无 `sandbox_permissions`，有 `justification` | 删除 `justification` |
| 请求模式与有效模式均为已知值，且请求模式**等于或弱于**有效模式 | 删除 `sandbox_permissions` 与 `justification` |
| 请求模式严格更宽且 `justification` 非空（非纯空白字符串） | 原样 |
| 请求模式严格更宽且 `justification` 缺失/空白/非字符串 | 保留 `sandbox_permissions`，补 `buildJustification()` 句子 |
| 有效模式未知，或请求模式不是已知模式，带 `sandbox_permissions` | 保留 `sandbox_permissions`；`justification` 缺失/空白时补句，否则原样 |
| 非目标工具、非 JSON 对象参数、非 `block-end` 或非 tool-call 块 | 原样（同一对象引用） |

模式强弱阶梯：`read-only` < `workspace-write` < `danger-full-access`。有效模式未知时按 fail-safe 保留升级请求，仅补齐缺失/空白的理由。

## 补句规则

`buildJustification(toolName, args)` 生成确定性的单行英文句子，仅在需要补齐时使用：

- `bash`：取单行化并限长的 `description`；为空时使用固定英文句子。
- `edit` / `write`：取 `file_path`（兼容 `path`）；为空时使用对应固定句子。
- `apply_patch`：从 `input` 提取首个 `*** Add|Update|Delete File:` / `*** Move to:` / `+++` 路径（忽略 `/dev/null`）；提取不到时使用固定句子。
- 其他工具：使用工具名生成句子；仍为空时使用固定兜底句。

生成理由统一压缩空白为单行、按 `MAX_REASON_DETAIL = 160` 截断（末尾 `…`）并以句末标点（`.`、`!`、`?`、`。`、`！`、`？`）结尾，保证非空。生成的句子可能包含工具参数中的命令描述或路径；它不保证与用户语言一致。

## 配置

`config.tools?: string[]`：目标工具名数组。非字符串、空白项被忽略并去重；缺省、非数组或没有有效名称时回退 `DEFAULT_TOOLS`。`config` 其他字段不读取。无 UI、命令或存储；其余运行限制见[限制与运行边界](limitations.md)。

## 失败语义

- 有效模式解析内部 catch 所有异常并返回 `undefined`；流包装器对每个 chunk 的改写再包一层 try/catch，出现意外异常时 yield 原始 chunk（fail-open）。
- 下游流只在开始迭代时调用一次 `next()`，chunk 顺序、末端错误与提前取消均原样传播/关闭；不吞掉下游错误。
- 不写会话事件、不写文件、不联网、不打印参数内容；不改 `llm/stream` 的 `options`，不影响其他插件或适配器，不改工具 schema/系统提示词。
