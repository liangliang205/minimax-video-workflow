# MiniMax Video Workflow 总体架构设计（v0.1 · Doc-First）

> 目标仓库：`D:\minimax_video_workflow`（Node.js >= 22 + TypeScript ESM + Zod + MCP / JSON CLI）  
> 核心参考：`video_agent_orchestrator`（VAO v1.7）强编排底盘，针对 **MiniMax Code（M4）单订阅生态** 深度定制与重构。

---

## 1. 核心定位与设计亮点

面向 **MiniMax Code（M4）单订阅生态** 深度定制的强编排短视频生产工作流，核心具备四项能力：

1. **宿主优先的工具链**：默认由 MiniMax Code 中的 Agent 领取媒体工单，使用宿主已授权的生成工具，把本地文件交回引擎。引擎管理状态、预算估计、审核和剪辑。独立运行时可用 `generationMode: platform` 启用 MMX CLI 与官方 HTTP API。
2. **发挥 M4 最大长板（前端 + 原生视频/图像多模态）**：
   - **代码视频一等公民**：文字动效、数据图表、产品 UI 演示、知识卡片、片头/转场不再硬凑给 AI 视频模型，直接由 M4 编写 **HyperFrames** 代码镜头渲染。
   - **双层原生多模态质检**：先用 FFmpeg 抽关键帧，再审阅完整 MP4。有平台凭据时可通过 `purpose=video_understanding` 生成 `mm_file://{file_id}` 引用（≤ 512MB）。缺少平台凭据时，由 MiniMax Code 会话使用审片工单附带的本地视频和质检帧。
3. **补齐 M4 短板（创作解耦 + H3-Context-IR）**：将「**视频制作初始阶段**（剧本、锚点、分镜）」彻底模块化，既支持 M4 默认生成，更优先支持**外部强创作模型事前写好剧本直接注入**；生成前还可选调官方 `/v2/h3_context_ir` 深化多模态视频 Prompt（不消耗视频生成额度）。
4. **H3 原生三档分辨率弹性**：H3 支持 `480P / 768P / 2K`、`4–15s` 逐秒时长、原生 `generate_audio` 开关与 6 种画幅；支持「`480P/768P` 试拍 → **官方 `/v2/video_regeneration` 768P→2K 再生** 或直出 `2K` → 按需 **ComfyUI 整片 2K 超分**」全梯度策略。

---

## 2. 总体四层架构

```mermaid
flowchart TB
    U[人类导演] <--> M4[MiniMax Code 宿主大脑 - M4<br/>编排推理 / 多模态截图质检 / HyperFrames 代码视频编写 / 计划同步]
    M4 <-->|MCP stdio 或 mvw JSON CLI| L1[Layer 1: 强编排入口<br/>唯一操作注册表 / Server-Driven Ticket / Zod 硬校验 / Checkpoint 硬锁]

    subgraph L2[Layer 2: 确定性编排与门禁引擎 - 纯 TS]
        INIT[初始阶段引擎<br/>外部剧本导入校验 / M4 默认创作 / 五维 Plan Audit]
        SEQ[混合镜头编排状态机<br/>active_shot_id / AI 尾帧链 + 等待期代码镜头前瞻调度]
        GUARD[资金与合规硬门禁<br/>五重付费预检 / UNKNOWN 熔断 / 审片回写剧本 / VSR与超分显式锁]
        KB[项目经验知识库<br/>kb/lessons.jsonl + Markdown]
    end

    subgraph L3[Layer 3: 配置驱动执行内核 - 零硬编码]
        MMX[MMX CLI Runner<br/>H3 Image / H3 Video 多模式 / TTS / BGM / ASR]
        HF[HyperFrames Engine<br/>代码视频镜头渲染 + 最终母版总剪辑]
        FF[FFmpeg / ffprobe<br/>规格体检 / 精确抽尾帧 / 质检抽帧 / -14 LUFS]
        POST[按需后处理 - 硬门禁<br/>VSR 硬字幕擦除 / ComfyUI 2K 超分]
    end

    L1 <--> L2
    L2 <--> L3
    L3 <--> FS[(Layer 4: 单项目 File-as-State + Git<br/>project.yaml / source/ / script.yaml / assets/ / shots/ / ledger/)]
```

---

## 3. 核心生产流水线（端到端阶段划分）

```mermaid
flowchart TD
    S0[阶段 0: 建项与 Git 初始化<br/>画幅 / 可选预算帽 / MMX Profile] --> S1

    subgraph INIT_STAGE[视频制作初始阶段 - Init Stage]
        S1{剧本来源}
        S1 -->|外部强模型事前提供| S1A[导入校验 external_script<br/>固化 source/brief.md + script.yaml]
        S1 -->|M4 默认创作| S1B[M4 走工单产出<br/>剧本 + 锚点 + 分镜与节拍]
        S1A --> S1C[确定性五维核对<br/>ledger/plan-audit.json]
        S1B --> S1C
        S1C --> S1D[人工 Checkpoint 拍板剧本 + Git Commit]
    end

    S1D --> S2[阶段 2: 锚点定妆与音色试听<br/>H3 Image 定妆图 + 绑定官方/复刻音色与试听样音<br/>→ FFmpeg 试音卡 MP4 → M4 references_review 前置复查 → 人工确认]

    S2 --> S3{阶段 3: 逐镜编排生产 1..N<br/>按 shot.engine 路由；AI 等待期可前瞻制作后续无依赖代码镜头}
    S3 -->|engine = h3_video| S3A[H3 Video 多模式生成<br/>五重付费预检 / 尾帧链 / 主体参考 / 后台生成可前瞻代码镜头]
    S3 -->|engine = hyperframes_code| S3B[M4 编写 HyperFrames 组件<br/>本地渲染独立代码视频镜头]

    S3A --> S4[阶段 4: 镜头质检与 M4 强制复查<br/>ffprobe 体检 + FFmpeg 抽关键帧 + mm_file:// 上传<br/>→ M4 shot_review 原生看视频并提交时间戳证据<br/>代码镜 severe 自动回退修复；干净后再按策略进人工确认]
    S3B --> S4

    S4 --> S5{人工 Review / 风格确认后自动放行}
    S5 -->|退回修改| S5A[Feedback-to-Script Sync<br/>强制回写唯一 script.yaml + 沉淀 kb/] --> S3
    S5 -->|通过并定 in/out| S5B[若下镜为尾帧承接则抽精确尾帧<br/>解锁下一镜]

    S5B --> S6A[阶段 5A: 单镜后处理 VSR / 2K 超分 / 补帧<br/>硬门禁: 仅用户显式要求执行 → M4 post_review 前后对比复查]
    S6A --> S6B[阶段 5B: 音频闭环 - 严格顺序<br/>① MiniMax TTS 配音 / 原声拆离<br/>② MiniMax BGM 分段配乐与避让<br/>③ MiniMax ASR 对齐生成精准字幕轨<br/>→ FFmpeg 试听 MP4 → M4 audio_review 听审复查]
    S6B --> S7[阶段 6: HyperFrames 总剪辑渲染母版<br/>混剪 AI+代码镜头 + 音轨 + 字幕 + -14 LUFS]
    S7 --> S8[阶段 7: 可选母版 2K 超分 / 补帧<br/>→ M4 master_review 完整成片看/听复查 → 人工 release_checkpoint 终审交付]
```

> **等待期前瞻调度**：当 `h3_video` 镜头进入生成等待期（Platform `video_poll` 进行中，或 Host `host_media` 领取后 `defer: true`），引擎自动/按需将其挂入后台并切换前台先行制作后续无未就绪连戏依赖的 `hyperframes_code` 镜头，详见 [shot-lookahead-scheduling.md](./shot-lookahead-scheduling.md)。

---

## 4. 强编排操作面（MCP 与 `mvw` CLI 唯一操作注册表）

所有操作定义在单一注册表 `src/api/operations.ts`，同时暴露为 **MCP Tools**（注册给 MiniMax Code）与 **`mvw` JSON CLI**：

| MCP 工具名 | `mvw` CLI | 职责与硬约束 |
|---|---|---|
| `mvw_project_init` | `mvw project-init` | 初始化单视频项目、`git init`、写入 `project.yaml`、可选直接注入 `sourceBrief` 与外部 `script.yaml`（`initMode: 'external_script' \| 'm4_default'`）。 |
| `mvw_status` | `mvw status` | 返回当前阶段、`stepsSnapshot`、`active_shot_id`、阻塞原因、资产摘要、计费视图（`billingMode: 'quota' \| 'budget'`）、云端真实用量汇总（`usageSummary`：AI 视频次数/秒数/分辨率、生图张数、语音字数、配乐/ASR 次数与代码镜头数）与累计预估费用。 |
| `mvw_next` | `mvw next` | **核心驱动**：返回当前唯一合法的下一步 `Ticket`（含 `aim`、`stepsSnapshot`、最小上下文切片、参考锚点/尾帧路径、知识库提示与严格 JSON 输出 Schema）。遇人工锁返回 `BLOCKED_BY_HUMAN_CHECKPOINT`。 |
| `mvw_submit` | `mvw submit` | 接收 M4 提交的结构化产物（剧本/锚点定妆清单/Prompt/代码视频源码/质检结论/总剪辑工程），执行 Zod + 领域门禁校验；不通过直接拒收不推进状态。 |
| `mvw_run_workers` | `mvw run-workers` | 严格串行执行确定性后台任务：调用 MMX CLI（H3 Image / H3 Video / TTS / BGM / ASR）、HyperFrames 渲染、FFmpeg 抽帧与体检、以及已获显式批准的 VSR / ComfyUI。 |
| `mvw_human_decide` | `mvw human-decide` | 记录人类导演拍板：批准剧本、定妆确认、逐镜通过（含 `in/out`）或退回、热切换安全自动批准（`set_auto_approve`）、显式开启 VSR（`request_vsr`）或 ComfyUI 超分（`request_upscale`）、核实解锁 `UNKNOWN` 付费任务。 |
| `mvw_import_script` | `mvw import-script` | **初始阶段专用快捷入口**：从外部文件（YAML / JSON）导入其他强模型产出的剧本，运行 Zod + 五维核对并原子落盘 `script.yaml` + 人类导演稿 `script.md` + `ledger/plan-audit.json`。 |
| — | `mvw render-doc` | 确定性辅助命令：基于 `script.yaml` 重新渲染人类阅读版 `script.md` 或浏览器审稿版 `script.preview.html`（若检测到 `script.md` 存在未同步的人类修改，默认拒绝覆盖，需先走同步工单）。 |

---

## 5. 五大不可妥协的工程铁律

1. **视频付费五重硬预检 + `UNKNOWN` 硬熔断**：
   - 版本一致性锁（`expectedScriptRevision === script.yaml.revision`）；
   - 确定性 `jobId` 去重（`sha256(profile + canonicalArgs + sortedRefSha256s)`），同签名已存在则硬拦截；
   - 单飞文件锁（`ledger/.lock.<shotId>`），防并发重复扣费；
   - 预算帽校验（`costs.jsonl` 累计 + 本次预估 <= `budgetCap`；项目未设置 `budgetCap` 时跳过）；
   - 本地参考图存在性与格式自检。
   - CLI 超时/断连导致接单不明时，硬锁为 `status: UNKNOWN`，**绝对禁止自动重提**，必须人类核实远端任务后经 `resolve_unknown` 解锁。
2. **真相源与运行态物理隔离 + 人机双视图同步**：`script.yaml` 是唯一机器真相源（永不写入运行状态、任务 ID、本地绝对路径），同时自动维护符合人类阅读习惯的导演分镜稿 `script.md`；引擎通过 `sha256` 脏检查识别人类对 `script.md` 的直接编辑或批注，强制先同步回 `script.yaml` 并重过五维核对，绝不静默覆盖或产生漂移。所有二进制资产统一归口 `assets/` 并登记于 `assets/manifest.json`；文本状态自动 `git commit`，大二进制自动 `.gitignore`。
3. **审片修改强制回写剧本（Feedback-to-Script Sync）与精准依赖失效**：涉及台词、动作、机位、时长、道具或验收标准的返工，必须先经 `script_sync` 工单更新 `script.yaml`（升 `revision` 并重过五维核对），才解锁重生成。日常修订（`revise()`）与历史版本恢复（`script-restore`）统一执行**按字段与连戏依赖精准失效**，严禁「改 1 镜连坐清空后面全部镜头」或「改音色/改标题清空全部画面镜头」：
   - **仅备注/说明改动**（`global.title` / 目标时长、镜头 `title` / `scene_group` / `source_excerpt` / `dramatic_intent`、`acceptance` / `constraints`）：0 镜头失效、0 音频失效、0 母版失效；
   - **仅音色或画外音改动**（`kind: 'voice'` 锚点且所需音色均已绑定、`tts_voiceover` 镜头台词/语速预算、`global.audio_strategy`）：保留全部视觉定妆图与已定稿画面镜头，直达 `tts` 重配；仅改 BGM 轨保留已有 `dialogue` 直达 `bgm`；仅改字幕配置保留已有 `dialogue` 与 `bgm` 直达 `asr`；仅改后期浮层/转场/母版参数直达 `master_composition`；
   - **单镜画面/时长改动或新增镜头**：仅失效发生媒体变化的镜头，以及通过 `tail_frame` / `video_extend` 显式依赖它的下游镜头；其余已完成镜头全部保留并标记 `resumeReady` 自动跳过；
   - **单个视觉锚点改动**（`character` / `scene` / `prop` / `exclusions`）：保留未变更的定妆图与音色绑定，仅失效引用该锚点的镜头及其连戏下游；`references_checkpoint` 审批通过后自动跳过未受影响的已完成镜头；
   - **全片视觉规范改动**（`global.style_bible`）：全部画面镜头按新风格重做；
   - **配音入库硬门禁**：硬拦截静默截断（`AUDIO_CLIP_TRUNCATED`）、暴速失真（`AUDIO_SPEECH_RATE_EXCEEDED`）与未授权变声（`VOICE_CONVERSION_NOT_AUTHORIZED`）。
4. **后处理双硬门禁与全链路 M4 多模态前置复查**：
   - `VSR`、`ComfyUI 2K 超分` 与本地插帧默认永久关闭，仅当用户通过 `mvw_human_decide` 显式授权才允许执行，不受安全自动批准模式影响。
   - **全链路前置复查铁律（「凡涉及画面或声音的修改产物，必须先由 M4 多模态复查拦掉硬伤，再呈给人类终审」）**：
     1. **`references_review`**：定妆图生成/绑定或提供音色试听样音后，引擎用 FFmpeg 合成轻量化试音卡 MP4（定妆图/色卡 + 音色样音），由 M4 看图听声复查明显硬伤（男声错配、英文默认音、电音/静音、画崩/违禁字）；出现 `severe` 问题直接退回 `references_author` 修复，干净后再进 `references_checkpoint`。
     2. **`shot_review`（全引擎强制 + 实看证据）**：**全部 `h3_video` 与全部 `hyperframes_code` 镜头**均必须通过 M4 视觉复查（不得因 `style_once` 跳过第 2～N 个代码镜头的画面审核）；提交必须附带 `inspectionMethod` 与覆盖片头/中段/片尾的 `observedTimeline` 时间戳实看证据，禁止仅凭 `true` 布尔值过关；代码镜头报 `severe` 自动退回 `code_video_author` 修复（触发 `CODE_MAX_REPAIR_FAILURES` 熔断上限）；H3 镜头报 `severe` 保留关键帧并阻断自动放行。
     3. **`audio_review`**：有音频/字幕的项目在 `asr` 后合成轻量化试听 MP4（静态信息卡 + 混音轨）并附字幕摘要，由 M4 复查发音/音色一致性/BGM 压声/字幕错字；`severe` 按归因精准退回 `tts` / `bgm` / `asr`，不影响任何已完成视觉镜头。
     4. **`post_review`**：单镜 `vsr` / `upscale_shot` / `interpolate` 产出新画面后，抽取关键帧并附原片/增强片对照，由 M4 视觉复查无擦糊、崩脸或果冻伪影后再放行。
     5. **`master_review`**：`master_render`（及可选母版 2K 超分/补帧）完成后，抽取全片关键帧并提供完整成片 MP4（Platform 模式同步上传 `mm_file://`），由 M4 完整看/听一遍成片并提交时间戳实看证据，拦截闪白、黑屏、字幕遮挡、声画错位与截断等硬伤，干净后再进入 `release_checkpoint` 交人类交付拍板。
5. **零硬编码原则**：`src/` 不得写死具体模型版本号、API Key、本机工具路径；所有 MMX 命令模板与本机工具路径全部收拢在已 `.gitignore` 的 `config/providers.yaml`。
