# MiniMax 能力与选择规则

口径为 2026-12-15。以当前会话显示的模型、工具输入结构、插件启用状态、用户授权和账户报价为执行依据。平台目录用来判断模型适用性，宿主的实际工具清单决定当前会话可以调用什么。

## MiniMax Code 的能力边界

| 入口 | 本项目怎么用 |
| --- | --- |
| Coding、Work、项目上下文、文件和终端、代码审阅 | 理解需求和原始素材，编写导演稿、代码镜头和母版工程，运行仓库已有命令。Coding 适合实现，Work 适合策划和素材整理。 |
| 内置浏览器、Chrome 扩展、Computer Use、无限画布 | 优先用内置浏览器验收工程页面和公开资料。需要登录态或桌面操作时，再按用户授权使用宿主 Chrome 扩展或 Computer Use。画布和文件侧栏用于比对真实素材和审片。 |
| Skills、记忆、插件市场、MCP、Mini Apps、插件扩展 | Skill 负责路由和规程。插件和 MCP 提供工具。工作台与引擎负责状态、审批、进度和资产。Mini App Node 的 `context.tool` 只涵盖已挂载的 MCP 和 Connector，Agent 自己的文件、终端和浏览器能力在宿主会话中使用。 |
| Agent Team、Advisor、自定义 Agent、Goal、调度、远控和消息集成 | 分别支持任务协作、专项咨询、长期目标、定时和远程操作。生产工单仍按工作流依赖推进。用户要求派发、调度或跨应用发送时再启用相应入口。 |
| H3/H3 Max、模型配置、订阅与额度 | 使用已登录宿主的官方视频生成插件。工具是否能提供指定参考模式、分辨率、时长、音轨、任务状态、付费确认与本地文件，按实际插件验证。 |

[MiniMax Code 官方总览](https://code.minimax.io/docs/code/welcome) · [H3 与 H3 Max](https://code.minimax.io/docs/code/agents/h3-max) · [Mini App 统一工具入口](https://code.minimax.io/docs/miniapp/authors/data)

## 官方模型目录与本项目用途

| 类别 | 查到的模型或产品 | 优先选择 |
| --- | --- | --- |
| 语言与多模态推理 | 当前主要为 MiniMax-M4、MiniMax-M3.1-Flash。价格页同时列 MiniMax-M3 的标准和 Priority 旧档 | 剧本、导演决策、跨镜一致性和完整质检优先 M4。工单整理、短改写和格式转换可用 M3.1-Flash，选择以当前会话模型为准。 |
| 视频 | MiniMax-H3、H3-Highspeed、H3-Lite；H3-Max、Max-Turbo、MG、NC、RH；旧款 Hailuo-2.3、Hailuo-2.3-Fast、Hailuo-02 | 定稿优先工单要求的 H3，草稿按批准的质量与成本用 Highspeed/Lite。H3 Max 可通过官方宿主插件使用。平台部分扩展款标注第三方供给方，当前项目默认使用 MiniMax 官方宿主和官方通道。H3-RH 发布页按 H3 480P 请求，不拼接模型 ID。 |
| 视频再生与提示增强 | H3 Regeneration、H3 Context-IR | 再生针对符合条件的 H3 768P 源，按需生成 2K。Context-IR 独立计费。只有工单要求且实际工具支持时启用。 |
| 图像 | MiniMax-H3-Image、H3-Image-Highspeed、H3-Image-Context-IR；旧款 image-01、image-01-live | 定妆、首尾帧和参考图默认使用 H3 Image。确认真实工具支持所需参考图数量与尺寸。 |
| 配音与音色 | speech-2.8-hd、speech-2.8-turbo，旧款 speech-2.6-hd、speech-2.6-turbo、speech-02-hd、speech-02-turbo；官方音色管理 `/v1/get_voice`、快速声音复刻 `/v1/voice_clone`、音色设计 `/v1/voice_design` | 优先复用已有音色（`/v1/get_voice` 查 `system` / `voice_cloning` / `voice_generation`）；用户提供 10s–5min 干声参考时走官方 `/v1/files/upload` (`purpose="voice_clone"`) → `/v1/voice_clone`；需新造角色声线时走 `/v1/voice_design`。中文项目显式指定中文音色（mmx 默认英文旁白）。Turbo 试读、HD 定稿，换模型后重算字幕与卡点。严禁未经用户明确同意使用本机 RVC/变声器或伪造 `voiceId`。 |
| 转写与视觉工具 | Speech-to-Text（ASR）、API-vlm、服务端 web_search | ASR 负责真实对白和时间戳，优先宿主 MiniMax 转写或已有 MiniMax TTS 时间戳。视觉理解优先用宿主 MiniMax 模型；公开资料检索优先使用 MiniMax Code 当前提供的检索能力。 |
| 音乐 | MiniMax-Music3 官方开源权重；平台曾提供 Music 3.0 | 先检查宿主当前是否有官方音乐工具。官方文档注明中国大陆平台音乐模型自 2026-08-20 起不再向新用户开放、免费接口停服，旧模型名无需自动验证或试调用。宿主缺项时，优先已配置的本机 `MiniMaxAI/MiniMax-Music3` 或用户已有素材；ComfyUI 在这条路线上负责运行 MiniMax 权重。 |

[MiniMax 官方模型与计费目录](https://platform.minimax.io/docs/pricing/overview) · [Token Plan 音乐服务说明](https://platform.minimax.io/subscribe/token-plan) · [MiniMax-Music3 官方模型](https://huggingface.co/MiniMaxAI/MiniMax-Music3)

## H3 视频与图像生成约束

- 官方写词结构：前四种视频模式按 `integrated_multimodal_description` → `overall_soundscape` → `non_diegetic_music` 顺序；Ref2VA 按 `subject_definitions` → `summary` → `retention_analysis` → `detailed_description` → `overall_soundscape` → `non_diegetic_music` 顺序。这些分节名是提示词内部结构，不是 API 参数。画面和声音描述用英文，对白、歌词和画中文字保留原语言；中文分镜留作审稿，采用结构化写词时只转换一次，执行时保留已审定的文本。
- 视频参考限制：首尾帧模式与多模态参考模式互斥。参考图最多 9 张、参考视频最多 3 段、参考音频最多 3 段，合计最多 12 项；音频需搭配至少一张参考图或一段参考视频。`video_extend` 注入的上一镜续接视频也计入视频数与总项数。这些是云端执行入口的限制。单次 4–15 秒整数秒；云端 CLI 默认 2K，本工作流在 `video_prompt` 阶段显式选择分辨率。
- 视频任务恢复：提交后保留任务 ID；超时或断连先查原任务记录，不重复提交生成。
- H3 Image 尺寸与构图：官方推荐约 1600 万像素工作点，接口允许最高 2000 万像素，宽高比 1:3 至 3:1。做视频资产时先对齐目标镜头比例构图，再出高分辨率定稿。
- 参考图编辑：按输入顺序使用 `<Picture 1>`、`<Picture 2>` 等标记，最多 16 张。用英文描述最终整张画面，画中文字保留原文，分别说明每张图贡献的内容、要修改的区域和必须保留的细节。使用标签时不得越界，并需覆盖每张输入图。
- 扩写与失败检查：平台文生图默认关闭提示词扩写（`disable_prompt_enhanced: true`），显式设为 `false` 才开启；云端编辑恒开启扩写。接口返回扩写文本（如 `revised_prompt`）时记入锚点资产元数据，便于排查改图后的背景或服装变化。H3 Image 同步请求重复执行会再次计费；返回后必须检查 `failed_count` 与 `failures`，有失败时不视为成功、不自动重试，按未知任务保留并核实。

## 语音与字幕约束

- 音色管理与官方复刻优先级：① `POST /v1/get_voice` 复用已有音色（`system` / `voice_cloning` / `voice_generation`）；② 用户有 10s–5min 干声参考音频时，先 `POST /v1/files/upload`（`purpose="voice_clone"`）再 `POST /v1/voice_clone`（可选 `clone_prompt` 增强、支持 `text`+`model` 试听；若未实际在 TTS 中使用将在 7 天后自动过期）；③ 无参考音频需造新声线时用 `POST /v1/voice_design`。**严禁未经用户明确同意使用本机 RVC / Applio 等声线转换工具，或为绕过重做伪造 `voice_id`**。
- 中文项目必须显式指定中文 voice ID（mmx 默认 `English_expressive_narrator` 是英文）；`speech-2.8-turbo` 试读、`speech-2.8-hd` 定稿，换模型必须用新音频重算字幕和卡点。
- 显示稿与送读稿分离：屏幕字幕用 `text`，送读稿用 `speech_text`（中文读法、停顿、行内纠音、语气标签）。`<#x#>` 只能放在两段可发音文字之间，0.01–99.99 秒、最多两位小数、不叠加；`fluent`/`whisper` 仅 2.6。
- 语速与防截断硬门禁：全片所有引擎（含 `hyperframes_code` 与 `h3_video`）的剧本审核拦截 > 6.5 字/秒（单镜与单拍均测）；TTS 配音阶段引擎拦截 `speed > 1.35`、实测语速 > 6.5 字/秒、音频溢出镜头时长 > 0.35s；超长必须精简台词或调镜头时长。
- 字幕配置 `subtitleEnable`/`subtitleType` 生效：`word` 用于逐词动效，`sentence` 用于整句字幕；回传 `subtitlesPath` 为 JSON。时间缺失先定位问题段，必要时用 ASR 或退回句级，不能平分整句时长冒充逐词时间。
- 计费字符：汉字 2、其他 1，以响应 `usage_characters` 为准；中国大陆按量价参考：Turbo ¥2/万、HD ¥3.5/万，音色设计/复刻 ¥9.9/音色，ASR ¥2.5/小时。
- H3 原生开口镜头先审原声；只给画外音单独生成 TTS，避免重复念词。

## 音乐与配乐约束

- 三段 Caption：`Global Metadata`（场合/拍感/情绪/时长）、`Vocal Details`（纯音乐写清无演唱；人声写谁唱与演唱要求）、`Arrangement`（乐器进入/撤出/变化，旁白段留空间）。bgm 轨 `caption` ≤2000 字符；省略时由引擎按 `style/description` 自动拼装。
- 歌词与纯音乐：`lyrics` ≤3500 字符；非纯音乐必填，纯音乐不填；`is_instrumental: false` 必须配 `lyrics`。只放歌词与官方段落标签（`[Intro]`、`[Verse]`、`[Pre Chorus]`、`[Chorus]`、`[Interlude]`、`[Bridge]`、`[Outro]`、`[Post Chorus]`、`[Transition]`、`[Break]`、`[Hook]`、`[Build Up]`、`[Inst]`、`[Solo]`）。
- 不要把 Speech 2.8 的 `<#x#>` 停顿、`(laughs)/(breath)` 等语气标签或导演指令写进歌词；停顿、演唱方式写进 Caption。歌词/描述/Caption 都接受禁词核对。
- 配旁白时先锁语音再配乐；MV/动效先锁音乐，再用 `npx hyperframes beats --json` 取拍点；30fps 下按绝对时间 `round(t*fps)` 换算帧，避免累计误差。单变量迭代（Caption、歌词、seed、时长每次只改一项），本地 ComfyUI 工作流的 seed 固定或单改。
- 交付前先单听音乐查结尾截断，再与旁白/音效合听；耳机与小音箱各检查一次，听不清先减配器再调音量。母带保留无损 WAV，响度由 FFmpeg 按目标 LUFS 归一化。
- 渠道：`mmx 1.0.31` 无 music 命令，不调用 `mmx music generate`、`music-2.6-free` 或 `music-cover`（需参考音频，未接入）；中国大陆平台 `music-3.0` 仅历史付费账号可用。8GB 显存、低显存分块解码与社区写词经验均未在本仓库实测。

## 工单选型检查

1. 确认媒体类型、模型、操作模式、输出规格、参考输入以及时序。如果宿主只支持不同模型或模式，在派发前把差异交给用户确认，保持 MiniMax 路线。
2. 查会话里实际可见的工具及输入结构，核对官方来源、权限、账号额度和结果交付方式。使用宿主提供的工具名。价格页上的 API 型号、订阅账户与宿主工具是不同的入口。
3. 有合适的官方 MiniMax 宿主工具就使用它。若其所需能力缺失、拒绝授权或额度不足，向用户说明原因，核对可用的 MiniMax 备选。已配置的本机 MiniMax-Music3 和用户提供的已有素材可以继续使用。其他模型、外部供应商或独立平台凭据需要用户另外明确选择。
4. FFmpeg、FFprobe、HyperFrames 与本机已有的擦除、补帧、超分工具用于确定性编解码、质检、排版渲染和显式后处理。只有具有同等契约且经验证的 MiniMax 能力才接手对应步骤。涉及分辨率、构图、音轨或时长变化时回到工单核验。
