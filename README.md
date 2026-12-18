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
- **语音生成（TTS）**：中文项目必须显式指定中文 voice ID（`mmx` 默认 `English_expressive_narrator` 是英文）；`speech-2.8-turbo` 试读、`speech-2.8-hd` 定稿，换模型或改送读文本后要重算字幕与卡点。显示稿写 `dialogue[].text`，送读稿写 `dialogue[].speech_text`（停顿 `<#x#>` 只能放在两段可发音文字之间，0.01–99.99 秒、最多两位小数、不叠加，违规以 `SPEECH_PAUSE_MARKER_INVALID` 拒收）。`config/providers.yaml` 的 `subtitleEnable`/`subtitleType` 真正生效；宿主 speech 工单提供 `context.speechGuide`、`request.speechChars` 与按字符估算。详见 [语音生成指南](docs/speech-generation-guide.md)。
- **音乐生成（BGM / Music 3）**：bgm 轨可用 `caption`（三段式，≤2000 字符）、`lyrics`（≤3500 字符）与 `is_instrumental`；非纯音乐必须提供歌词，纯音乐不填歌词。不要把 Speech 2.8 的 `<#x#>` 停顿或 `(laughs)` 等语气标签写进歌词，演唱要求放 Caption。引擎按脚本自动拼装三段 Caption，平台/本地生成后写 `bgm-request.json` 请求指纹，改词、改描述或改配置后重生成；非纯音乐缺歌词报 `MUSIC_LYRICS_REQUIRED`。宿主音乐工单提供 `context.musicGuide`；中国大陆平台音乐模型自 2026-08-20 起不再向新用户开放，宿主无音乐能力时改用本地 MiniMax-Music3 或已有素材。详见 [音乐生成指南](docs/music-generation-guide.md)。

- **剧本创作**：一句话前提写清谁、眼下要做什么、失败会失去什么；每场有可表演的改变，冲突双方都有理由且下一步互相妨碍，台词遮住角色名仍可分辨，转折提前埋可见线索，结尾兑现开头承诺。保留作者已确认事实与逐字原稿，改写时单列理由与可能失去的信息；本镜意图写 `shots[].dramatic_intent`（可选，≤500 字，只供导演与审稿，不写进 H3 Prompt），H3 节拍起止状态相同触发 `PLAN_AUDIT_BEAT_STATIC_STATE` warning（不拒收）。剧本类工单提供 `context.scriptGuide`。详见 [剧本创作与审稿指南](docs/script-craft-guide.md)。

## 核心设计思想与愿景

> **Intelligence with Everyone. Now, It is Video with Everyone.**

1. **用 Spec 驱动替代「Vibe Coding」，从源头压低废片率**：
   - 在 AI 视频制作中，**废片率直接决定最终成本**（代码视频渲染确定，不在此列）。靠自由聊天碰运气的“Vibe Coding 式制片”抽卡成本过高，必须转向 **Spec 驱动（规范驱动）**——通过 `docs/` 文档驱动、强 Schema 的 `script.yaml`、五维规划核对（`ledger/plan-audit.json`）以及按阶段加载的 10 份创作与制作规程，先把规则、锚点与节拍定死再生成，大幅降低返工与废片率。
2. **不依赖模型“自律”，用外部代码强编排驱动固定流程**：
   - 视频制作是一套相对固定的工业流程，不能靠软提示祈祷模型自觉按顺序调用工具。尤其在 AI 生成连续镜头时，必须严格依赖**首尾帧、关键帧、主体锚点与场景锚点**保障一致性；且镜头必须**逐个串行驱动（严禁并发乱跑）**，关键节点由**人类导演 Review 拍板**。本项目通过确定性状态机（Server-Driven Ticket）、五重付费预检与 `UNKNOWN` 硬熔断、以及 VSR / 超分 / 插帧显式硬门禁，把纪律交给代码而非模型自律。
3. **克制的前端设计（MiniReel）：能交给 Agent 的工作全交给 Agent**：
   - 既然工作流已经由 Agent 驱动，凡是可以交给 Agent 完成的建项、修改、重生成与环境配置，全部交给对话里的 Agent，把用户的学习成本降到最低。工作台前端 **MiniReel** 专注纯净预览，尽量减少冗余文字与按钮——**优秀的图标与交互设计远大于文字说明堆砌**（前者需要设计，后者只是把接口简单绑成按钮）。
4. **SuperAgent 工程实践：异构协作、唯一文档真相源与 Git 版本控制**：
   - **异构协作**：沿用 MiniMax Code 已有的顾问/实现协作模式与 SuperAgent 思路（如 M4 担任顾问、DeepSeek 负责实现；创作与工程解耦，外部强创作模型可插拔写剧本，M4 负责架构、审片与前端代码视频）。
   - **唯一文档与 Git 版本控制**：坚持文档先行与**唯一真相源**（`script.yaml` + 人机双视图 `script.md` + `sha256` 脏检查同步），不产生混乱的中间产物，确保项目随时可以无损移交给任意 Agent；同时直接用 **Git 管理文档**，清晰追踪每一次修改与删除，在长周期迭代中同步帮人类维护好上下文。
5. **AI 实拍 + 代码视频双轨混合**：
   - **AI 实拍镜头**：路由至 **H3 Video V2**（7 款模型、5 大模式 `t2va / i2va_first / i2va_last / i2va_first_last / r2va`、`480P / 768P / 2K`、`4–15s` 逐秒步进、原生 `generate_audio` 开关 + `H3-Context-IR` + `768P→2K` 再生），前置由 **H3 Image**（文生图 + 1–16 图编辑）产出角色/场景定妆与首尾帧。
   - **代码视频镜头**：发挥 **M4 超强前端能力**，直接编写 **HyperFrames** HTML/CSS/SVG/Canvas 组件渲染图表、UI 演示、文字动效与总剪辑，彻底规避 AI 视频文字崩坏并节省云端额度。

## 权威设计文档与创作规程分类索引

### 核心架构与系统规范
| 文档 | 内容范围 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 总体四层架构、Server-Driven Ticket 状态机、混合镜头流水线与成本护栏 |
| [docs/init-stage-spec.md](docs/init-stage-spec.md) | **视频制作初始阶段规范**：外部剧本导入协议、M4 默认生成、Canonical `script.yaml` Schema 与五维核对 |
| [docs/minimax-capabilities-spec.md](docs/minimax-capabilities-spec.md) | MiniMax 全栈能力矩阵（M4 / H3 Image / H3 Video / TTS / BGM / ASR）与官方 OpenAPI / MMX CLI 双通道契约 |
| [docs/tools-integration-spec.md](docs/tools-integration-spec.md) | HyperFrames / FFmpeg / VSR / ComfyUI 集成契约与零硬编码薄适配器规范 |
| [docs/codex-implementation-spec.md](docs/codex-implementation-spec.md) | **Codex 实施交接规范**：Phase 1–4 文件清单、不可妥协铁律、官方 API 校验规则与零付费验收命令 |
| [docs/script-version-management.md](docs/script-version-management.md) | **剧本版本管理设计**：基于项目 Git 的只读版本历史、结构化差异对比与对话审批恢复 |
| [docs/workbench-ux-spec.md](docs/workbench-ux-spec.md) | **MiniReel 工作台前端交互与视觉规范**：光学液态玻璃制作台、统一多模式舞台、成片/分镜与素材栏、5 标签阅览 |
| [miniapps/minimax-video-workbench/README.md](miniapps/minimax-video-workbench/README.md) | **MiniReel 轻应用接入、工作区隔离、环境管理与打包手册**（含 [INSTALL.md](miniapps/minimax-video-workbench/INSTALL.md)） |

### 创作与制作规程（按制作阶段分类）
| 分类 | 文档 | 内容范围 |
|---|---|---|
| **一、前期创作（剧本与分镜）** | [docs/script-craft-guide.md](docs/script-craft-guide.md) | **剧本创作与审稿指南**：前提、冲突、对白、短视频前 3 秒钩子、信息揭晓、结尾兑现与 `dramatic_intent` 映射 |
| | [docs/h3-storyboard-guide.md](docs/h3-storyboard-guide.md) | **H3 分镜、表演与写词模式指南**：分镜节拍、表演、参考构图、官方 T2VA/I2VA/FL2VA/L2VA/Ref2VA 写词细则与片尾余量 |
| | [docs/cinematography-guide.md](docs/cinematography-guide.md) | **摄影视听语言、布光与跨镜连戏指南**：SCLCAM 顺序、景别/焦段/角度速查、布光情绪、180° 轴线与连戏短语 |
| **二、视觉生成（图像定妆与编辑）** | [docs/image-generation-guide.md](docs/image-generation-guide.md) | **H3 Image 图像提示词、定妆与参考图编辑指南**：六步规划、任务先于风格、引号逐字与禁字声明、行列网格、`<Picture N>` 三段式编辑与连戏锁 |
| **三、代码视频与动效设计** | [docs/hyperframes-authoring-guide.md](docs/hyperframes-authoring-guide.md) | **HyperFrames 工程与总剪辑指南**：确定性时间线、中文字体与安全区、Registry 复用、渲染前自检 |
| | [docs/motion-design-guide.md](docs/motion-design-guide.md) | **代码视频动效美学、矢量衔接与反 PPT 指南**：Motion Doctrine 矢量连续律、单向流、禁待机抖动、高潮前静默、迪士尼 12 原则工程落地、接力字效与防白闪 |
| **四、音频与配乐（语音 / BGM / SFX）** | [docs/speech-generation-guide.md](docs/speech-generation-guide.md) | **语音生成指南**：中文音色与模型选择、计费字符、送读稿与停顿/语气标签、词级时间线换算、混音小样验证 |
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


## 自动推送与发布

首次启用前确认 `origin` 指向自己的仓库、Git 可以推送且没有其他钩子需要保留。在本机仓库执行 `git config --local core.hooksPath .githooks`。此后在 `main` 上每次提交都会推送到 `origin/main`，不会自动暂存或提交保存的文件。推送失败时提交仍保留在本地，处理报错后执行 `git push origin main` 重试。停用：`git config --local --unset core.hooksPath`。

GitHub Actions 在面向 `main` 的 PR 上只做检查；`main` 推送或手动运行 **MiniReel CI/CD** 后，构建、测试和安装包校验通过才发布。版本来自 `miniapps/minimax-video-workbench/.minimax-plugin/plugin.json`，同版本替换 ZIP 和发布说明，不移动旧标签；新版本创建对应 Release。发布说明由 `miniapps/install-guide.md` 生成。首次推送工作流需要 GitHub 的工作流写入权限。

本地构建完整包：安装依赖后运行 `pnpm build`，再运行 `node scripts/build-miniapp.mjs --bundle`。引擎按 Git 索引中的文件清单打包，新文件需先暂存。产物位于 `miniapps/dist/`。

## 零付费验收

```bash
pnpm typecheck
pnpm test
pnpm build
node scripts/smoke-local-config.mjs
```

Vitest 拦截未注入 mock 的网络请求。Smoke 使用合成素材实际运行 FFmpeg 和 ffprobe，并对适配器执行 dry-run。没有本机配置时，它校验示例配置和适配器参数。传入 `node scripts/smoke-local-config.mjs <配置文件>` 可额外检查本机配置中的工具路径。
