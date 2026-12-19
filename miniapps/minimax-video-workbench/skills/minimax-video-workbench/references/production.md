# 制作与工单

## 创意到制作

- 同一个视频从片头到片尾必须使用同一旁白音色，分段生成、跨镜头和补录都沿用已确认的 `voice_id`。旁白统一标记 `role: narration`，用 `tts_voiceover` 和同一个音色锚点。角色对白用 `role: dialogue`，可单独指定音色。音色获取严格按「复用已有音色（`POST /v1/get_voice`）→ 官方快速声音复刻（`/v1/files/upload` `purpose="voice_clone"` + `POST /v1/voice_clone`）→ 官方音色设计（`POST /v1/voice_design`）」顺序执行；**严禁未经用户明确同意使用本机 RVC / Applio 等声线转换工具，也禁止伪造或冒充 `voiceId`**。在 `references_author` 阶段鼓励为每个角色音色提供 3–5 秒试听样音（`voices[].samplePath`）供导演在 `references_checkpoint` 直接试听确认；若后续仅修改 `kind: "voice"` 锚点，编排器会自动保留全部已生成视觉镜头并直达 `tts` 无损重配。
- 中文项目必须显式指定中文音色（`mmx` 默认 `English_expressive_narrator` 是英文）。显示稿写 `dialogue[].text`（字幕与画面原文），送读稿写 `dialogue[].speech_text`（中文读法、`<#x#>` 停顿、行内纠音、语气标签）；停顿标记只能放在两段可发音文字之间（0.01–99.99 秒、最多两位小数、不叠加）。**全片所有引擎（含 `hyperframes_code` 与 `h3_video`）均受语速与防截断硬门禁约束**：剧本审核拦截单镜或单拍 > 6.5 字/秒（约 390 字/分），配音阶段限制 `speed <= 1.35`、实测语速 ≤ 6.5 字/秒、音频溢出不超过镜头时长 + 0.35s；超长必须改精简台词或调镜头时长，不得拉高倍速硬塞或静默截断。`speech-2.8-turbo` 试读、`speech-2.8-hd` 定稿，换模型或改送读文本后必须重做音频、字幕与卡点。详见 [语音生成指南](speech-generation-guide.md)。
- 配乐轨（`kind: bgm`）遵守 `context.musicGuide`：用 `caption`（三段式 Caption，≤2000 字符）或 `description/style` 让引擎生成三段 Caption；用 `lyrics`（≤3500 字符）与 `is_instrumental` 区分人声/纯音乐——非纯音乐必须提供歌词，纯音乐不填歌词；`[Verse]` 等段落标签只放歌词，Speech 2.8 的 `<#x#>` 停顿或 `(laughs)/(breath)` 语气标签不要写进歌词，演唱要求放 Vocal Details。旁白片在 Arrangement 留下频段空间并用 cues 的 `duck` 标明对白区间；解说片先锁语音再配乐，MV/品牌动效先锁音乐再用 `npx hyperframes beats --json` 取拍点。详见 [音乐生成指南](music-generation-guide.md)。
- 新项目先检查工作区和已有素材。确认目的、受众、时长、画幅和交付规格；预算上限可选，分辨率在 AI 视频生成阶段按镜头选择。有现成剧本时走导入流程。面向已有项目，仅核对当前缺项。
- 新建项目用 `mvw_project_init`，默认目录放在当前工作区的 `projects/<project_id>` 下，页面会自动发现并绑定；导入外部剧本用 `mvw_import_script`。引擎未就绪时用 `mvw_configure_engine` 配置工作流仓库目录。
- 用户明确要求本地插帧时，用 `mvw_request_interpolate` 登记镜头或成片母版及倍率；用户未提及不得调用。
- 把用户已确认的创意拆为镜头、前置资产、验收点和人工关口。用工作流返回的 `stepsSnapshot` 更新宿主待办。剧本与资产确认按原生对话审批执行。
- `TICKET_READY` 按 `role`、`aim`、`context` 和 `outputSchema` 回交。代码镜头和母版遵守工单指定的目录和时间线。遇到 `HUMAN_DOC_EDIT_DETECTED` 先回写导演稿改动，再生成新素材。
- `video_prompt` 工单的 `context` 提供 `model`、`allowedResolutions`、`resolutionRequired`、`promptStructure` 与 `promptLanguageRule`。按 `promptStructure` 的官方顺序编写提示词：前四种模式为 `integrated_multimodal_description` → `overall_soundscape` → `non_diegetic_music`，Ref2VA 为 `subject_definitions` → `summary` → `retention_analysis` → `detailed_description` → `overall_soundscape` → `non_diegetic_music`。这些分节属于提示词内部结构，不逐项作为 API 参数提交。画面与声音描述用英文，对白、歌词和画内文字保留原语言。普通非结构化提示词仍可使用；一旦使用官方分节键，缺项、模式不匹配或顺序错误会被静态闸门拒绝。
- Ref2VA 参考图最多 9 张、参考视频最多 3 段、参考音频最多 3 段，合计最多 12 项；音频必须搭配至少一张参考图或一段参考视频。`video_extend` 续接的上一镜视频同样计入视频数与总项数。
- 分镜遵守 `context.storyboardGuide`：先定这一镜让观众感受到什么，再定机位与人物位置；单镜聚焦 1 个主节拍（最多 3 个表情节拍，大肢体动作可更多）；原生对白镜头不放「说完之后」的拍子；沉默角色用呼吸、眨眼、重心变化填充；不写「完全静止」，固定机位只写一句。计划核对会以 `PLAN_AUDIT_BEAT_DENSITY`、`PLAN_AUDIT_SPEECH_BEAT_CONFLICT` 给出 warning（不拒收）。详见 [H3 分镜与表演指南](h3-storyboard-guide.md)。
- 剧本创作遵守 `context.scriptGuide`：一句话前提（谁、要做什么、失败失去什么）、每场可表演的改变、双方有理由的冲突、遮名可辨的台词、信息揭晓时机与结尾兑现；保留作者已确认事实与逐字原稿，改写时单列理由与可能失去的信息，作者版与建议版分开保留。本镜意图写 `shots[].dramatic_intent`（≤500 字，只供导演与审稿，不写进 H3 Prompt）；H3 节拍 `start_state` 与 `end_state` 相同会触发 `PLAN_AUDIT_BEAT_STATIC_STATE` warning（不拒收）。详见 [剧本创作与审稿指南](script-craft-guide.md)。
- `video_prompt` 按 `context.promptCraft` 写词：固定机位一句 `static, on a tripod, with no camera movement whatsoever`；静止物件用正面状态描述；对白保留原语言且避免 `continuing` / `And` 开头的续接暗示与台词外评论；动作以执行部位为主语并写明接触或恒定距离，拍结果不拍碰撞瞬间；尺寸用裁切或画面内参照物；表情拍让脸占画面约 1/3 以上，远景改用位置、剪影与服装特征；逐字重述 6–8 个外观特征，只写本镜可见物件；人数、站位与环境强度服从参考图。
- 项目未设默认分辨率且剧本未用 `resolution_override` 指定时，提交提示词必须带 `resolution`（`480P` / `768P` / `2K`，需受当前模型支持）；缺少分辨率会返回 `RESOLUTION_REQUIRED`。未设置预算上限的项目不做预算拦截，仍需在付费前向用户说明预估费用并取得确认。
- 定妆图与参考图编辑按 `context.imageGuide` 执行：文生图用英文描述最终整张画面并保留画中文字原文；参考图编辑按输入顺序使用 `<Picture 1>`…（最多 16 张），分别说明每张图贡献、改动区域和保留细节。先对齐目标镜头比例构图，再出高分辨率定稿（约 1600 万像素为推荐工作点，上限 2000 万像素）。平台文生图默认关闭提示词扩写（`disable_prompt_enhanced: true`），云端编辑恒开启扩写；接口返回扩写文本时记入资产元数据。生成结果若报告 `failed_count` 或 `failures`，任务进入待人工核实状态，不自动重试。
- `code_video_author` 工单按 `context.hyperframesGuide` 在 `context.directory` 下写独立工程：动画只能是时间的函数（跳到 t 与播放到 t 同帧）；GSAP 用 paused 时间线并在构建后注册 `window.__timelines["<data-composition-id>"]`；CSS/WAAPI 有限循环，Lottie 禁用 autoplay，Canvas/p5/Three 监听 `hf-seek` 并用 `e.detail.time`；中文字体放 `assets/fonts/` 并写 `@font-face`；内容留在 90% 安全区、字幕与关键文字留在 80% 标题安全区；组件先 `npx hyperframes catalog --query "<English>" --json` 再 `npx hyperframes add <name> --json`（`--on-device` 需先征得同意）。提交前运行 `lint`、`check --json`、`snapshot`；本机无 CLI 时说明未运行并静态核对。详见 [HyperFrames 代码镜头与总剪辑指南](hyperframes-authoring-guide.md)。
- `master_composition` 工单按 `context.hyperframesGuide` 与 `context.masterGuide` 编写 `composition/master.html`：按 `context.timeline` 的顺序、offset 与 [in, out] 摆放素材；音频取 `context.audio`，每个音频元素独立 id，字幕跟随最终音轨；浮层和转场取 `context.postProduction`；不要自己改响度，渲染后由 FFmpeg 按目标 LUFS 归一化。
- **全链路 M4 多模态前置复查**：凡涉及画面或声音的产物，均须先经 M4 原生视频/图像理解能力复查并给出实看证据，拦掉明显硬伤后再交给人类导演终审：
  - `references_review`：用工单提供的定妆图与 FFmpeg 试音卡 MP4 核对画风/禁物与性别/语种/失真，`severe` 硬伤自动退回 `references_author` 修复；
  - `shot_review`：对**全部 AI 镜头与全部代码镜头**（不再跳过第 2～N 个代码镜头）均须真正读完整 MP4 与关键帧，提交 `inspectionMethod` 与时间戳实看证据 `observedTimeline`；代码镜头报 `severe` 自动回退 `code_video_author` 修复；
  - `audio_review`：听审试听 MP4 与字幕摘要，拦截多音字念错、跨镜变声、BGM 盖人声与字幕错字；
  - `post_review`：单镜 `vsr` / `upscale_shot` / `interpolate` 后对照原片与增强片复查伪影；
  - `master_review`：成片渲染（及可选超分/补帧）后必须完整看/听一遍成片并提交时间戳实看证据，拦截闪白、黑屏、字幕遮挡、声画错位与截断，干净后再进入 `release_checkpoint`。
- `WORKER_REQUIRED` 运行工单指定的本地工序。完成后重新调用 `mvw_next`，由引擎选择下一步。

## 宿主媒体工单

语音工单中，按 `context.speechGuide` 用 `request.lines[].text` 作送读稿、`displayText` 作屏幕字幕，按 `request.subtitle`（`word` 逐词动效 / `sentence` 整句字幕）返回 JSON 时间戳，并逐句核对 `narration: true` 的 `voice_setting.voice_id`。每条旁白音频随 `id` 和 `localPath` 回传实际使用的 `voiceId`（及可选 `speed`）；字幕 JSON 用 `subtitlesPath` 回传。禁止擅自叠本机 RVC/变声（`voiceConversion: true` 会被引擎硬拒）、禁止用 `speed > 1.35` 或实测语速 > 6.5 字/秒硬塞超长台词、禁止音频溢出镜头时长 > 0.35s 导致尾部被截断。无法确认来源或指定音色不可用时，保留待处理状态，不得猜填或临时换声。

1. 读 `context.kind`、`request`、`outputs`、`projectDir` 和 `providerPolicy`。按[能力表](minimax-capabilities.md)确认当前 MiniMax 工具可完成当前请求。
2. 已有合用的素材直接走登记。需要付费生成时，展示实际工具、模型、输入范围和宿主报价，在原生对话获准后用当前 `ticketId` 提交 `{ claim: true, provider: "minimax", tool: "<会话确证的工具名>" }`，再调用该工具。工单预算估计和宿主实际账单分别报告。引擎会保存工具名与领取记录。
3. `claimed: true` 或 `recover_video` 表示恢复已领取工作。查看工具的任务 ID、历史结果和产物位置。超时或断开后先核对，切勿重复提交生成。若 `kind: "video"` 工单带有 `canDeferForCodeShots: true` 且宿主视频工具支持异步等待，可在领取时附带 `defer: true`（或在启动生成后用同一 `ticketId` 提交 `{ defer: true, taskId? }`），先制作后续无未就绪连戏依赖的 `hyperframes_code` 代码镜头；AI 视频完成后随时用 `backgroundVideo.submitTicketId` 回交 `{ assets: [{ id, localPath }] }`。Platform 模式下，`video_poll` 查到远端仍在生成时会自动切入后续代码镜头前瞻制作，并在代码镜头完成间隙自动附带轮询（也可随时显式调用 `mvw_run_workers({ operation: "video_poll" })`）。
4. 将实际结果保存到当前项目内，用同一个 `ticketId` 提交 `{ assets: [{ id, localPath }] }`。每个 `outputs` ID 对应一个文件。镜头使用 MP4。语音可以同时提供 `subtitlesPath`。转写交付包含 `start_sec`、`end_sec`、`text` 的实际片段。保留工单的参考素材、声画和时长要求。
5. 配乐先选满足要求的官方 MiniMax 宿主工具，按工单 `request` 的三段 `prompt`、`lyrics`（仅人声）与 `instrumental` 执行，并遵守 `context.musicGuide`。宿主不具备音乐能力时，若工单给出 `localWorker: bgm`，用 `mvw_run_workers({ operation: "bgm" })` 显式运行本机 MiniMax-Music3 或使用已配置的现成音乐文件。工具双方都不可用时，请用户提供音乐文件。
6. 宿主不能完成所需操作时，指出具体能力差异和工单状态。在用户给出可用素材或明确选择下一步前保留工单。

## 设计依据

借鉴 Superpowers 的三项做法：入口按任务加载规程、先澄清与计划再执行、凭新鲜验收证据报告完成。工作台保留自己的工单与审批协议。 [Superpowers 工作流](https://github.com/obra/superpowers) · [阶段前的澄清](https://github.com/obra/superpowers/tree/main/skills/brainstorming) · [交付前验证](https://github.com/obra/superpowers/tree/main/skills/verification-before-completion)
