# 剧本版本历史与恢复

工作台导演稿的版本历史来自项目自身 Git 仓库中修改根目录 `script.yaml` 的提交（只读，不读取工作流源码仓库）。页面与 Agent 共用同一份数据；页面只展示历史、预览与对比，不提供恢复按钮。

## 只读查看

- `mvw_script_versions(projectDir, query?, cursor?, limit?)`：列出历史版本（默认 30 条，最多 100）。每条包含 `commit` / `shortCommit`、`revision`、`summary`、`changeSummary`、`changedShotIds`、`current`、`published`、`restoredFrom`、`conflict`、`parseError`、`committedAt`。返回 `current`（含 `dirty` 与 `dirtyDiff`）、`published`、`total`、`nextCursor`。无 Git 或无提交时 `available: false`；不要把它当作“版本缺失”去初始化仓库，除非用户明确同意。
- `mvw_script_version(projectDir, commit)`：读取单个历史版本的导演稿 Markdown（`stored` 或 `rebuilt`，附 `markdownNote` / `markdownExtra`）与解析状态。`parseError` 的旧格式版本只能查看原文，不能恢复。
- `mvw_script_diff(projectDir, from, to)`：结构化对比两个版本（概览、锚点/排除项、分镜新增/删除/修改/移位、声音与字幕、制作参数、关联代码或合成文件 `relatedFiles` / `relatedNote`），同时给出 `textDiff` 与 `yamlDiff`。至少一方无法解析时 `comparable: false`，仍展示文本差异。
- 版本历史操作只读，不写项目；不要把历史版本内容当成当前工作稿。

## 恢复流程（必须由用户明确确认）

1. 用户说“把剧本恢复到 V12”等时，先用 `mvw_script_versions` 定位目标提交（按 revision 或 commit 找到完整哈希；不要猜 commit）。需要说明影响时先调用 `mvw_script_version` / `mvw_script_diff`，或在对话中简述差异。
2. 调用 `mvw_request_approval`，`type=restore_script`，`projectDir` 必填，`targetCommit`（7–64 位十六进制）与可选 `note`（≤500 字，写入提交记录并在版本历史显示）。该工具只生成只读预览与 15 分钟有效的计划，不写项目。
3. 返回 `reviewMarkdown` 与 `restorePreview`。先在普通消息中贴出 `reviewMarkdown` 的完整中文预览摘要（目标版本、将恢复/保留/需复核/可复用内容、发布归档处理、阻塞原因），再使用 MiniMax Code 原生 `ask_user` 问卷让用户明确确认“确认恢复为 Vn”或“取消”。不要凭用户之前一句“回退一下”就直接确认；必须针对本次预览取得确认。
4. 只有收到用户明确确认后才调用 `mvw_apply_approval(requestId, response="approve")`；用户取消或改主意时调用 `response="reject"`，不产生任何写入。绝不能替用户确认，也不存在绕过确认的恢复工具（`mvw_script_restore` 不暴露给 MCP）。
5. 应用成功后返回 `duplicate`、`planId`、`revision`、`commit`、`message`、`stage: "script_checkpoint"`、`requiresConfirmation: true`。恢复会作为新修订创建提交（例如 `Restore script V12 as V16`），不改写历史。随后项目停在 `script_checkpoint` 等待用户确认剧本；即使项目 `autoApprove` 也不会自动跳过。告诉用户结果，待用户确认（`approve_script`）后才继续后续制作；不会自动启动付费生成、超分或发布。

## 常见阻塞与错误

- `RESTORE_NO_GIT` / `RESTORE_TARGET_NOT_FOUND` / `RESTORE_TARGET_INCOMPATIBLE` / `RESTORE_PROJECT_MISMATCH` / `RESTORE_INIT_MODE_MISMATCH`：项目没有可用 Git、目标不存在或与项目不兼容；向用户说明，不要绕过。
- `CANONICAL_SCRIPT_CHANGED` / `SOURCE_BRIEF_CHANGED` / `HUMAN_DOC_EDIT_DETECTED`：当前剧本或原始需求有未同步修改；先按正常流程同步或解决，再重新预览。
- `RESTORE_CONFIRMATION_PENDING` / `RESTORE_VERSION_CONFLICT`：已有等待确认的恢复，或提交的修订号与当前冲突；先处理当前检查点或请用户选择。
- `PROJECT_BUSY` / `RESTORE_TASK_PENDING`：有工单或生成任务（含结果未知的 UNKNOWN 任务）正在进行；先等待或核实，不要强行恢复。
- `RESTORE_IDENTICAL`：目标内容与当前工作稿一致，不会创建空版本。
- `RESTORE_VALIDATION_FAILED` / `PLAN_AUDIT_FAILED` / `RESTORE_RELEASE_FILE_MISSING`：目标剧本未通过校验，或已发布项目的成片归档文件缺失；说明具体原因与所需操作。
- `RESTORE_PLAN_EXPIRED` / `RESTORE_PLAN_STALE` / `APPROVAL_STALE`：预览过期，或预览后项目状态/位置发生变化；重新调用 `mvw_request_approval` 生成新预览并再次请用户确认，不要复用旧 `requestId`。

## 影响与复用规则（向用户解释时）

- 恢复只创建新的剧本版本；已发布项目的成片不会被覆盖，旧成片会归档到 `releases/` 并记录哈希。
- 标题、场次、原稿摘录、戏剧意图等备注字段变化不要求重做；验收条件与约束需要复核。
- 只改时长、停顿、旁白音色或台词等音频相关内容时，已有视频镜头可复用，项目通常续作到 `tts`；其余代码镜头需重新编写/渲染，AI 镜头需重新生成，无法证明可复用的素材不会复用。
- 锚点（角色/场景/道具）变化会重置相关引用；风格设定变化会使画面全部重做。具体以恢复预览与后续工单为准。
- 在 幕序 · Actria 审阅台「概览」页内展示「修订 · Vn」入口（工作稿有未同步修改时标注 `*`），点击可打开内联「剧本修订」行内对比，并由「版本记录与恢复」进入只读完整历史页；页面不提供恢复按钮。
