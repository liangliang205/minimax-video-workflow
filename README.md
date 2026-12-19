# MiniMax Video Workflow (`minimax_video_workflow`)

> 基于 **MiniMax Code（M4）** 深度定制的强编排短视频生产工作流。  
> **默认走 MiniMax Code 宿主**：用已登录会话的工具处理媒体工单，结合本地 HyperFrames、FFmpeg、VSR 和 ComfyUI。默认无需配置 MiniMax API Key，具体生成能力取决于当前账号已启用的工具。

[MiniMax 能力与选型表](miniapps/minimax-video-workbench/skills/minimax-video-workbench/references/minimax-capabilities.md)随工作台发布。工作流优先匹配官方 MiniMax 工具，制作、审批与验收的独立规程由 Skill 按阶段加载。

## 生成约束与写词口径（2026-12-15）

- **视频写词**：前四种 H3 模式按 `integrated_multimodal_description` → `overall_soundscape` → `non_diegetic_music`，Ref2VA 按 `subject_definitions` → `summary` → `retention_analysis` → `detailed_description` → `overall_soundscape` → `non_diegetic_music` 编写提示词。分节名只属于提示词内部结构，不是 API 参数；描述使用英文，对白、歌词和画内文字保留原语言。`video_prompt` 工单 `context` 提供 `promptStructure` 与语言规则，静态闸门会校验结构化提示词的缺项、模式与顺序。
- **Ref2VA 限制**：参考图 ≤ 9 张、参考视频 ≤ 3 段、参考音频 ≤ 3 段，合计 ≤ 12 项；音频必须搭配参考图或参考视频；`video_extend` 续接视频计入数量。首尾帧与参考媒体仍严格互斥。
- **H3 Image**：官方推荐约 1600 万像素工作点，接口上限 2000 万像素，宽高比 1:3–3:1。参考图编辑按输入顺序使用 `<Picture 1>`…（最多 16 张），描述最终整张画面并保留画中文字原文。平台文生图默认关闭提示词扩写（`disable_prompt_enhanced: true`），云端编辑恒开启扩写；接口返回的扩写文本记入资产 `metadata.revised_prompt`。返回结果会检查 `failed_count`、`failures` 与实际张数，部分失败任务进入待人工核实，不自动重试。
- **分镜与表演**：先定观众感受再定机位，单镜聚焦 1 个主节拍（最多 3 个），原生对白镜头不追加「说完之后」的拍子，成片片尾预留约 1.5 秒余量。详见 [H3 分镜与表演指南](docs/h3-storyboard-guide.md)。剧本工单提供 `context.storyboardGuide`，提示词工单提供 `context.promptCraft`，H3 审片工单提供 `context.tailMarginSec`；节拍过密或对白后仍有镜内节拍会给出 warning。
- **代码镜头（HyperFrames）**：逐帧 seek 必须确定（跳到 t 与从 0 播到 t 同帧）；GSAP 用 paused 时间线并注册 `window.__timelines["<data-composition-id>"]`，CSS/WAAPI 有限循环，Canvas/p5/Three 监听 `hf-seek`；中文字体放 `assets/fonts/` 并用 `@font-face`；关键文字留在 80% 标题安全区；组件先用 `catalog` 英文检索再 `add`。`code_video_author` 与 `master_composition` 工单提供 `context.hyperframesGuide`（总剪辑另有 `context.masterGuide`）。写完后用 `lint` → `check --json` → `snapshot` 自检；母版响度仍由渲染后的 FFmpeg 归一化。详见 [HyperFrames 代码镜头与总剪辑指南](docs/hyperframes-authoring-guide.md)。
- **语音生成（TTS 与官方音色复刻）**：中文项目必须显式指定中文 `voice_id`（`mmx` 默认 `English_expressive_narrator` 是英文）；`speech-2.8-turbo` 试读、`speech-2.8-hd` 定稿。角色定制音色优先查 `POST /v1/get_voice` 复用已有音色，或经用户明确授权调用 MiniMax 官方 `POST /v1/voice_clone` / `POST /v1/voice_design` 注册官方 `voice_id`，**严禁未经当前会话明确授权对 TTS 输出叠加本地 RVC 变声，也禁止谎报 `voiceId`**。剧本五维核对覆盖 H3 与代码全部镜头的累加语速与局部节拍窗口（> 6.5 字/秒硬拦截）；`references_author` 支持提交音色试听样音先听后拍；`buildDialogue()` 硬拦截音频截断、暴速失真与未授权变声；仅修改 `kind: 'voice'` 音色锚点时无损保留全部已定稿画面镜头直接回 `tts` 重配。详见 [语音生成与音色管理指南](docs/speech-generation-guide.md)。
- **音乐生成（BGM / Music 3）**：bgm 轨可用 `caption`（三段式，≤2000 字符）、`lyrics`（≤3500 字符）与 `is_instrumental`；非纯音乐必须提供歌词，纯音乐不填歌词。不要把 Speech 2.8 的 `<#x#>` 停顿或 `(laughs)` 等语气标签写进歌词，演唱要求放 Caption。引擎按脚本自动拼装三段 Caption，平台/本地生成后写 `bgm-request.json` 请求指纹，改词、改描述或改配置后重生成；非纯音乐缺歌词报 `MUSIC_LYRICS_REQUIRED`。宿主音乐工单提供 `context.musicGuide`；中国大陆平台音乐模型自 2026-08-20 起不再向新用户开放，宿主无音乐能力时改用本地 MiniMax-Music3 或已有素材。详见 [音乐生成指南](docs/music-generation-guide.md)。

- **剧本创作**：一句话前提写清谁、眼下要做什么、失败会失去什么；每场有可表演的改变，冲突双方都有理由且下一步互相妨碍，台词遮住角色名仍可分辨，转折提前埋可见线索，结尾兑现开头承诺。保留作者已确认事实与逐字原稿，改写时单列理由与可能失去的信息；本镜意图写 `shots[].dramatic_intent`（可选，≤500 字，只供导演与审稿，不写进 H3 Prompt），H3 节拍起止状态相同触发 `PLAN_AUDIT_BEAT_STATIC_STATE` warning（不拒收）。剧本类工单提供 `context.scriptGuide`。详见 [剧本创作与审稿指南](docs/script-craft-guide.md)。

## 设计理念

1. **文档驱动（Doc-First）**：所有状态机、Schema、MMX CLI 能力映射与本地适配器均以 `docs/` 为唯一真相源。
2. **视频制作初始阶段可插拔 + 人机双视图**：
   - 将 **剧本、锚点（角色/场景/道具/音色）、分镜与节拍** 统一收敛为「视频制作初始阶段（Init Stage）」。
   - **默认由 M4 生成**，同时**原生支持外部强创作模型（Claude / GPT / Gemini 等）事前产出剧本并直接导入校验**，M4 专注工程化实现。
   - **人机双视图同步**：`script.yaml` 负责机器强校验，`script.md` 提供符合导演阅读习惯的中文分镜稿；支持人类直接编辑/批注 `script.md`，引擎通过 `sha256` 脏检查自动触发同步回写 `script.yaml`，既不丢修改也不破坏唯一性。
3. **混合镜头双轨生产**：
   - **AI 实拍镜头**：路由至 **H3 Video V2**（7 款模型、5 大模式 `t2va / i2va_first / i2va_last / i2va_first_last / r2va`、`480P / 768P / 2K`、`4–15s` 逐秒步进、原生 `generate_audio` 开关 + `H3-Context-IR` + `768P→2K` 再生），前置由 **H3 Image**（文生图 + 1–16 图编辑）产出锚点定妆与首尾帧。
   - **代码视频镜头**：发挥 **M4 超强前端能力**，直接编写 **HyperFrames** HTML/CSS/SVG/Canvas 组件渲染图表、UI 演示、文字动效、片头片尾，彻底规避 AI 视频文字崩坏。
4. **强编排与资金安全**：
   - 继承 VAO（Video Agent Orchestrator）核心机制：**Server-Driven Ticket 工单协议**、**五重付费预检 + `UNKNOWN` 硬熔断**、**File-as-State + Git 自动提交**、**VSR / ComfyUI 仅用户显式要求才触发的硬门禁**。

## 权威设计文档与创作规程分类索引

### 核心架构与系统规范
| 文档 | 内容范围 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 总体四层架构、Server-Driven Ticket 状态机、混合镜头流水线与成本护栏 |
| [docs/init-stage-spec.md](docs/init-stage-spec.md) | **视频制作初始阶段规范**：外部剧本导入协议、M4 默认生成、Canonical `script.yaml` Schema 与五维核对 |
| [docs/minimax-capabilities-spec.md](docs/minimax-capabilities-spec.md) | MiniMax 全栈能力矩阵（M4 / H3 Image / H3 Video / TTS / BGM / ASR）与官方 OpenAPI / MMX CLI 双通道契约 |
| [docs/tools-integration-spec.md](docs/tools-integration-spec.md) | HyperFrames / FFmpeg / VSR / ComfyUI 集成契约与零硬编码薄适配器规范 |
| [docs/shot-lookahead-scheduling.md](docs/shot-lookahead-scheduling.md) | **AI 等待期代码镜头前瞻调度规范**：Platform/Host 双模式并发前瞻、连戏依赖校验与安全回退 |
| [docs/post-delivery-compaction.md](docs/post-delivery-compaction.md) | **交付后中间产物精简与归档规范**：L1 无损去重 / L2 归档精简 / L3 冷归档与白名单保护 |
| [docs/script-version-management.md](docs/script-version-management.md) | **剧本版本管理设计**：基于项目 Git 的只读版本历史、结构化差异对比与受控恢复 |
| [docs/workbench-ux-spec.md](docs/workbench-ux-spec.md) | **幕序（Actria）工作台前端交互与视觉规范**：液态玻璃一体化制作台、横竖屏自适应、可拖拽安全区与只读归档 |

### 创作与制作规程（按制作阶段分类）
| 分类 | 文档 | 内容范围 |
|---|---|---|
| **一、前期创作（剧本与分镜）** | [docs/script-craft-guide.md](docs/script-craft-guide.md) | **剧本创作与审稿指南**：前提、冲突、对白、短视频前 3 秒钩子、信息揭晓、结尾兑现与 `dramatic_intent` 映射 |
| | [docs/h3-storyboard-guide.md](docs/h3-storyboard-guide.md) | **H3 分镜、表演与写词模式指南**：分镜节拍、表演、参考构图、官方 T2VA/I2VA/FL2VA/L2VA/Ref2VA 写词细则与片尾余量 |
| | [docs/cinematography-guide.md](docs/cinematography-guide.md) | **摄影视听语言、布光与跨镜连戏指南**：SCLCAM 顺序、景别/焦段/角度速查、布光情绪、180° 轴线与连戏短语 |
| **二、视觉生成（图像定妆与编辑）** | [docs/image-generation-guide.md](docs/image-generation-guide.md) | **H3 Image 图像提示词、定妆与参考图编辑指南**：六步规划、任务先于风格、引号逐字与禁字声明、行列网格、`<Picture N>` 三段式编辑与连戏锁 |
| **三、代码视频与动效设计** | [docs/hyperframes-authoring-guide.md](docs/hyperframes-authoring-guide.md) | **HyperFrames 工程与总剪辑指南**：确定性时间线、中文字体与安全区、Registry 复用、渲染前自检 |
| | [docs/motion-design-guide.md](docs/motion-design-guide.md) | **代码视频动效美学、矢量衔接与反 PPT 指南**：Motion Doctrine 矢量连续律、单向流、禁待机抖动、高潮前静默、迪士尼 12 原则工程落地、接力字效与防白闪 |
| **四、音频与配乐（语音 / BGM / SFX）** | [docs/speech-generation-guide.md](docs/speech-generation-guide.md) | **语音生成与音色管理指南**：中文音色基线、官方 `/v1/voice_clone` / `/v1/voice_design` / `/v1/get_voice`、禁擅自变声与语速/截断硬门禁 |
| | [docs/music-generation-guide.md](docs/music-generation-guide.md) | **音乐生成指南**：Music 3 三段式 Caption、18 类曲风路由与五级约束优先级、歌词与段落标签、本地 ComfyUI/Diffusers 与指纹失效 |
| | [docs/sound-design-guide.md](docs/sound-design-guide.md) | **视频音效设计（SFX）与声画卡点指南**：克制/有因/统一材质铁律、标准声画映射表、点击/打字/卡片/Drop/Logo 收尾对齐帧与响度边界 |
| **五、剪辑与后期** | [docs/video-editing-guide.md](docs/video-editing-guide.md) | **视频剪辑节奏、节拍切镜、字幕样式与避让混音指南**：压缩剪辑、H3 片尾收刀、J/L-cut、节拍换算 `round(t*fps)`、分层 Ducking 与移动端静音可读字幕 |

## 安装与使用

需要 Node.js 22 或更新版本、pnpm、Git、FFmpeg 和 ffprobe。本地 Diffusers 适配器的 dry-run 需要 Python 3。

1. 运行 `pnpm install` 和 `pnpm build`。
2. 复制 `config/providers.example.yaml` 到 `config/providers.yaml`，按需配置 HyperFrames、VSR、ComfyUI 路径。默认保留 `generationMode: host`。独立运行且需要直连平台时，再显式设为 `platform` 并按所选通道配置凭据。
3. 通过 `pnpm host-config` 输出 MiniMax Code 的 MCP 注册片段，或直接运行 `node dist/cli/mvw.js guide` 查看流程。用 `node dist/cli/mvw.js tools` 查看同一套操作的输入格式。
4. 在独立空目录建项。管理员只需在剧本、定妆、逐镜和交付节点记录导演决定。已有外部剧本可按 [导出模板](templates/external-script-prompt.md) 准备，再用 `import-script --project-dir <项目目录> --input-file <剧本.yaml>` 导入。
5. 修改 `script.md` 后，用 `next` 获取带差异的同步工单。用 `render-doc --project-dir <项目目录> --format html` 生成浏览器审稿稿。


## 本地 ComfyUI 配乐

将 `music.mode` 设为 `local_comfyui`，或沿用 `music.fallbackMode: local_comfyui`。宿主模式中，两种写法都可从配乐工单直接运行本机 ComfyUI。也可在宿主会话提交已生成的音乐文件。仅在独立的 `platform` 模式下，`music.mode: api` 会优先尝试平台 Music API（中国大陆平台音乐模型自 2026-08-20 起不再向新用户开放，先确认账号权限）。

`tools.local_comfyui` 的 `--server` 指向已启动的本机实例。示例使用 `http://127.0.0.1:8192`。该实例需有 MiniMax-Music3 原生节点，以及内置工作流指定的 INT8 扩散模型、INT8 文本编码器和 DAV VAE；内置工作流使用 `VAEDecodeAudioTiled` 分块解码。适配器把定稿镜头的合计时长传给模型，最长 300 秒，并通过 `--prompt` 与 `--lyrics` 传入三段 Caption 与歌词（纯音乐传 `[Instrumental]` 占位），把输出转为 WAV 交给现有混音流程。8GB 显存与分块拼接听感未实测。


## 零付费验收

```bash
pnpm typecheck
pnpm test
pnpm build
node scripts/smoke-local-config.mjs
```

Vitest 拦截未注入 mock 的网络请求。Smoke 使用合成素材实际运行 FFmpeg 和 ffprobe，并对适配器执行 dry-run。没有本机配置时，它校验示例配置和适配器参数。传入 `node scripts/smoke-local-config.mjs <配置文件>` 可额外检查本机配置中的工具路径。
