# 制作与工单

## 创意到制作

- 同一个视频从片头到片尾必须使用同一旁白音色，分段生成、跨镜头和补录都沿用已确认的 `voice_id`。旁白统一标记 `role: narration`，用 `tts_voiceover` 和同一个音色锚点。角色对白用 `role: dialogue`，可单独指定音色。
- 新项目先检查工作区和已有素材。确认目的、受众、时长、画幅和交付规格；预算上限可选，分辨率在 AI 视频生成阶段按镜头选择。有现成剧本时走导入流程。面向已有项目，仅核对当前缺项。
- 新建项目用 `mvw_project_init`，默认目录放在当前工作区的 `projects/<project_id>` 下，页面会自动发现并绑定；导入外部剧本用 `mvw_import_script`。引擎未就绪时用 `mvw_configure_engine` 配置工作流仓库目录。
- 用户明确要求本地插帧时，用 `mvw_request_interpolate` 登记镜头或成片母版及倍率；用户未提及不得调用。
- 把用户已确认的创意拆为镜头、前置资产、验收点和人工关口。用工作流返回的 `stepsSnapshot` 更新宿主待办。剧本与资产确认按原生对话审批执行。
- `TICKET_READY` 按 `role`、`aim`、`context` 和 `outputSchema` 回交。代码镜头和母版遵守工单指定的目录和时间线。遇到 `HUMAN_DOC_EDIT_DETECTED` 先回写导演稿改动，再生成新素材。
- `video_prompt` 工单的 `context` 提供 `model`、`allowedResolutions` 与 `resolutionRequired`。项目未设默认分辨率且剧本未用 `resolution_override` 指定时，提交提示词必须带 `resolution`（`480P` / `768P` / `2K`，需受当前模型支持）；缺少分辨率会返回 `RESOLUTION_REQUIRED`。未设置预算上限的项目不做预算拦截，仍需在付费前向用户说明预估费用并取得确认。
- `WORKER_REQUIRED` 运行工单指定的本地工序。完成后重新调用 `mvw_next`，由引擎选择下一步。

## 宿主媒体工单

语音工单中，逐句核对 `narration: true` 的 `voice_setting.voice_id`。每条旁白音频随 `id` 和 `localPath` 回传实际使用的 `voiceId`。无法确认来源或指定音色不可用时，保留待处理状态，不得猜填或临时换声。

1. 读 `context.kind`、`request`、`outputs`、`projectDir` 和 `providerPolicy`。按[能力表](minimax-capabilities.md)确认当前 MiniMax 工具可完成当前请求。
2. 已有合用的素材直接走登记。需要付费生成时，展示实际工具、模型、输入范围和宿主报价，在原生对话获准后用当前 `ticketId` 提交 `{ claim: true, provider: "minimax", tool: "<会话确证的工具名>" }`，再调用该工具。工单预算估计和宿主实际账单分别报告。引擎会保存工具名与领取记录。
3. `claimed: true` 或 `recover_video` 表示恢复已领取工作。查看工具的任务 ID、历史结果和产物位置。超时或断开后先核对，切勿重复提交生成。
4. 将实际结果保存到当前项目内，用同一个 `ticketId` 提交 `{ assets: [{ id, localPath }] }`。每个 `outputs` ID 对应一个文件。镜头使用 MP4。语音可以同时提供 `subtitlesPath`。转写交付包含 `start_sec`、`end_sec`、`text` 的实际片段。保留工单的参考素材、声画和时长要求。
5. 配乐先选满足要求的官方 MiniMax 宿主工具。宿主不具备音乐能力时，若工单给出 `localWorker: bgm`，用 `mvw_run_workers({ operation: "bgm" })` 显式运行本机 MiniMax-Music3 或使用已配置的现成音乐文件。工具双方都不可用时，请用户提供音乐文件。
6. 宿主不能完成所需操作时，指出具体能力差异和工单状态。在用户给出可用素材或明确选择下一步前保留工单。

## 设计依据

借鉴 Superpowers 的三项做法：入口按任务加载规程、先澄清与计划再执行、凭新鲜验收证据报告完成。工作台保留自己的工单与审批协议。 [Superpowers 工作流](https://github.com/obra/superpowers) · [阶段前的澄清](https://github.com/obra/superpowers/tree/main/skills/brainstorming) · [交付前验证](https://github.com/obra/superpowers/tree/main/skills/verification-before-completion)
