# MiniMax Video Workflow 总体架构设计（v0.1 · Doc-First）

> 目标仓库：`D:\minimax_video_workflow`（Node.js >= 22 + TypeScript ESM + Zod + MCP / JSON CLI）  
> 核心参考：`video_agent_orchestrator`（VAO v1.7）强编排底盘，针对 **MiniMax Code（M4）单订阅生态** 深度定制与重构。

---

## 1. 为什么独立重构为 `minimax_video_workflow`

`video_agent_orchestrator` 面向多宿主、多云供应商（Ark / Bailian / MMX + 腾讯云中转 + 本地 WeMM）。在**只订阅 MiniMax 一家**的个人/小团队高效生产场景下，深度定制可以带来四个质变：

1. **宿主优先的工具链**：默认由 MiniMax Code 中的 Agent 领取媒体工单，使用宿主已授权的生成工具，把本地文件交回引擎。引擎管理状态、预算估计、审核和剪辑。独立运行时可用 `generationMode: platform` 启用 MMX CLI 与官方 HTTP API。
2. **发挥 M4 最大长板（前端 + 原生视频/图像多模态）**：
   - **代码视频一等公民**：文字动效、数据图表、产品 UI 演示、知识卡片、片头/转场不再硬凑给 AI 视频模型，直接由 M4 编写 **HyperFrames** 代码镜头渲染。
   - **双层原生多模态质检**：先用 FFmpeg 抽关键帧，再审阅完整 MP4。有平台凭据时可通过 `purpose=video_understanding` 生成 `mm_file://{file_id}` 引用（≤ 512MB）。缺少平台凭据时，由 MiniMax Code 会话使用审片工单附带的本地视频和质检帧。
3. **补齐 M4 短板（创作解耦 + H3-Context-IR）**：将「**视频制作初始阶段**（剧本、锚点、分镜）」彻底模块化，既支持 M4 默认生成，更优先支持**外部强创作模型事前写好剧本直接注入**；生成前还可选调官方 `/v2/h3_context_ir` 深化多模态视频 Prompt（不消耗视频生成额度）。
4. **H3 原生三档分辨率弹性**：H3 支持 `480P / 768P / 2K`、`4–15s` 逐秒时长、原生 `generate_audio` 开关与 6 种画幅；支持「`480P/768P` 试拍 → **官方 `/v2/video_regeneration` 768P→2K 再生** 或直出 `2K` → 按需 **ComfyUI AI 镜头逐段超分 / 整片母版超分** 与 **ComfyUI RIFE 帧率插帧**」全梯度策略。

---

## 2. 总体四层架构

```mermaid
flowchart TB
    U[人类导演] <--> M4[MiniMax Code 宿主大脑 - M4<br/>编排推理 / 多模态截图质检 / HyperFrames 代码视频编写 / 计划同步]
    M4 <-->|MCP stdio 或 mvw JSON CLI| L1[Layer 1: 强编排入口<br/>唯一操作注册表 / Server-Driven Ticket / Zod 硬校验 / Checkpoint 硬锁]

    subgraph L2[Layer 2: 确定性编排与门禁引擎 - 纯 TS]
        INIT[初始阶段引擎<br/>外部剧本导入校验 / M4 默认创作 / 五维 Plan Audit]
        SEQ[混合镜头串行状态机<br/>active_shot_id / AI 尾帧链 + 代码视频双轨路由]
        GUARD[资金与合规硬门禁<br/>五重付费预检 / UNKNOWN 熔断 / 审片回写剧本 / VSR与超分显式锁]
        KB[项目经验知识库<br/>kb/lessons.jsonl + Markdown]
    end

    subgraph L3[Layer 3: 配置驱动执行内核 - 零硬编码]
        MMX[MMX CLI Runner<br/>H3 Image / H3 Video 多模式 / TTS / BGM / ASR]
        HF[HyperFrames Engine<br/>代码视频镜头渲染 + 最终母版总剪辑]
        FF[FFmpeg / ffprobe<br/>规格体检 / 精确抽尾帧 / 质检抽帧 / -14 LUFS]
        POST[按需后处理 - 硬门禁<br/>VSR 硬字幕擦除 / ComfyUI 超分 / RIFE 插帧]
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

    S1D --> S2[阶段 2: 锚点资产定妆<br/>H3 Image 生成角色/场景/道具图<br/>+ 绑定 MiniMax TTS 音色锚点 + 人工确认]

    S2 --> S3{阶段 3: 逐镜串行生产 1..N<br/>按 shot.engine 路由}
    S3 -->|engine = h3_video| S3A[H3 Video 多模式生成<br/>五重付费预检 / 尾帧链 / 主体参考]
    S3 -->|engine = hyperframes_code| S3B[M4 编写 HyperFrames 组件<br/>本地渲染独立代码视频镜头]

    S3A --> S4[阶段 4: 镜头质检<br/>ffprobe 体检 + FFmpeg 抽关键帧<br/>+ M4 多模态直读截图审查]
    S3B --> S4

    S4 --> S5{审核策略分流<br/>AI 逐镜人工审 / 代码按风格确认一次}
    S5 -->|退回修改| S5A[Feedback-to-Script Sync<br/>强制回写唯一 script.yaml + 沉淀 kb/] --> S3
    S5 -->|通过并定 in/out| S5B[若下镜为尾帧承接则抽精确尾帧<br/>解锁下一镜]

    S5B --> S6A[阶段 5A: VSR / AI 逐镜超分 / 镜头插帧<br/>硬门禁: 仅用户显式要求执行]
    S6A --> S6B[阶段 5B: 音频闭环 - 严格顺序<br/>① MiniMax TTS 配音 / 原声拆离<br/>② MiniMax BGM 分段配乐与避让<br/>③ MiniMax ASR 对齐生成精准字幕轨]
    S6B --> S7[阶段 6: HyperFrames 总剪辑渲染母版<br/>混剪 AI+代码镜头 + 音轨 + 字幕 + -14 LUFS]
    S7 --> S8[阶段 7: ComfyUI 母版超分 / 母版插帧<br/>硬门禁: 仅用户显式要求执行]
```

---

## 4. 强编排操作面（7 个核心操作 · MCP 与 `mvw` CLI 一一对应）

所有操作定义在单一注册表 `src/api/operations.ts`，同时暴露为 **MCP Tools**（注册给 MiniMax Code）与 **`mvw` JSON CLI**：

| MCP 工具名 | `mvw` CLI | 职责与硬约束 |
|---|---|---|
| `mvw_project_init` | `mvw project-init` | 初始化单视频项目、`git init`、写入 `project.yaml`、可选直接注入 `sourceBrief` 与外部 `script.yaml`（`initMode: 'external_script' \| 'm4_default'`）。 |
| `mvw_status` | `mvw status` | 返回当前阶段、`stepsSnapshot`、`active_shot_id`、阻塞原因、资产摘要与累计预估费用。 |
| `mvw_next` | `mvw next` | **核心驱动**：返回当前唯一合法的下一步 `Ticket`（含 `aim`、`stepsSnapshot`、最小上下文切片、参考锚点/尾帧路径、知识库提示与严格 JSON 输出 Schema）。遇人工锁返回 `BLOCKED_BY_HUMAN_CHECKPOINT`。 |
| `mvw_submit` | `mvw submit` | 接收 M4 提交的结构化产物（剧本/锚点定妆清单/Prompt/代码视频源码/质检结论/总剪辑工程），执行 Zod + 领域门禁校验；不通过直接拒收不推进状态。 |
| `mvw_run_workers` | `mvw run-workers` | 严格串行执行确定性后台任务：调用 MMX CLI（H3 Image / H3 Video / TTS / BGM / ASR）、HyperFrames 渲染、FFmpeg 抽帧与体检、以及已获显式批准的 VSR / ComfyUI。 |
| `mvw_human_decide` | `mvw human-decide` | 记录人类导演拍板：批准剧本、定妆确认、代码风格确认（`approve_style`）、逐镜通过（含 `in/out`）或退回、热切换安全自动批准（`set_auto_approve`）、显式开启 VSR（`request_vsr`）/ 超分（`request_upscale`）/ 插帧（`request_interpolate`）、核实解锁 `UNKNOWN` 付费任务。（在 MiniReel 轻应用托管 MCP 中不直接暴露无约束的 `mvw_human_decide`，而是通过 `mvw_request_approval` + 宿主原生 `ask_user` + `mvw_apply_approval` 闭环执行。） |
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
3. **审片修改强制回写剧本（Feedback-to-Script Sync）**：涉及台词、动作、机位、时长、道具或验收标准的返工，必须先经 `script_sync` 工单更新 `script.yaml`（升 `revision` 并重过五维核对），才解锁重生成。
4. **后处理显式硬门禁**：`VSR 硬字幕擦除`、`ComfyUI 超分`（AI 逐镜超分 `upscale_shot` 与母版超分 `upscale`）与 `ComfyUI RIFE 帧率插帧`（`interpolate` / `interpolate_master`）默认永久关闭，仅当用户显式授权后才允许执行，不受安全自动批准模式影响；代码镜头自动跳过 AI 逐镜超分。审核策略按类型分流：代码视频按风格确认一次（`style_checkpoint`，自动修复达上限时进入 `code_qa_failed`），AI 视频默认逐镜暂停，最终发布始终手动确认。
5. **零硬编码原则**：`src/` 不得写死具体模型版本号、API Key、本机工具路径；所有 MMX 命令模板与本机工具路径全部收拢在已 `.gitignore` 的 `config/providers.yaml`。
