# MiniMax 全栈能力矩阵与官方 API / MMX CLI 集成规范（v0.2 · 已对齐官方 OpenAPI）

> **权威依据**：`https://platform.minimax.io/docs/guides/models-intro` 及对应 OpenAPI 3.1 规范（`https://api.minimax.io`）。  
> **调用策略**：默认 `generationMode: host`，媒体生成通过宿主 Agent 工单完成，本地引擎接收并验证产物。以下 MiniMax HTTP 和 MMX CLI 的接口契约适用于显式配置 `generationMode: platform` 的独立运行场景。

---

## 1. MiniMax 官方模型与接口总览

| 能力域 | 官方模型名 | 官方端点 / CLI | 核心特性与硬约束 |
|---|---|---|---|
| **编排大脑 & 代码视频** | `MiniMax-M4`（可选 `MiniMax-M3.1-Flash`） | MiniMax Code 宿主原生 / Anthropic & OpenAI 兼容 API | 2.74T 原生多模态、1M 上下文、超长程编码与前端能力；支持通过 `mm_file://{file_id}` 直读完整视频与图片 |
| **视频生成（主）** | `MiniMax-H3` 及系列扩展模型（共 7 款） | `POST /v2/video_generation` + `GET /v2/query/video_generation/{task_id}` / `mmx video generate` | 24fps、`480P / 768P / 2K`、`4–15s` 逐秒步进、原生 `generate_audio` 开关（默认 `true`）、5 大输入模式 |
| **视频提示词增强** | `MiniMax-H3`（`h3_context_ir`） | `POST /v2/h3_context_ir` | 深度理解文本+图+音+视频多模态上下文，返回结构化 `integrated_multimodal_description` + 声景 + 配乐描述，**不扣视频生成费** |
| **视频 768P→2K 再生** | `MiniMax-H3`（`regeneration`） | `POST /v2/video_regeneration` | 将符合 H3 `768P` 规格的视频再生为 `2K`（支持按 `source_task_id` 或 `base_video`） |
| **图像生成 & 编辑** | `MiniMax-H3-Image`、`MiniMax-H3-Image-Highspeed` | `POST /v1/images/generations`、`POST /v1/images/edits`、`POST /v1/images/context_ir` / `mmx image generate` | 文生图 + **1–16 张参考图编辑**；`1K / 2K / 4K` 或自定义 `WIDTHxHEIGHT`；单次最多 `n=10`；**非幂等，超时 ≥ 600s，严禁自动重试** |
| **语音合成（TTS）** | `speech-2.8-hd`、`speech-2.8-turbo` | `POST /v1/t2a_v2`（同步/流式）+ 异步长文本 / `mmx speech synthesize` | 40 语种、7 情绪（`fluent`/`whisper` 仅 2.6）、停顿 `<#x#>`（仅两段可发音文字之间，0.01–99.99 秒，最多两位小数，不叠加）、拼音/IPA 纠音、19 种拟声词标签；原生支持 `subtitle_enable` 输出词/句级毫秒时间戳；中文项目必须显式指定中文 `voice_id`。 |
| **音色复刻 / 设计 / 查询** | MiniMax Voice Clone & Voice Design | `POST /v1/voice_clone`、`POST /v1/voice_design`、`POST /v1/get_voice` | 先用 `POST /v1/get_voice` 查账号已有系统/复刻/设计音色；复刻需先上传 `purpose=voice_clone` 干声（MP3/M4A/WAV，10s–5min，≤20MB，可选 `prompt_audio`），须用户显式授权且 7 天内调用防清理；**严禁未经授权对 TTS 输出叠加本地 RVC 变声**。 |
| **语音识别（ASR）** | `asr-1.0` | `POST /v1/speech_to_text` | `multipart/form-data`（≤ 500s、≤ 50MB）；输出 `json / verbose_json / srt / vtt`；支持 `timestamp_level=word\|sentence` 与多说话人分离（`S1/S2`） |
| **背景音乐（BGM）** | `music-3.0`（云端首选；2026-08-20 起不再向新用户开放）/ `MiniMax-Music3`（本地次选） | 首选：`POST /v1/music_generation`；次选：本地 **ComfyUI / Diffusers（8–24GB VRAM）/ SGLang-Omni / 已有素材** | 官方 `prompt` ≤2000、`lyrics` ≤3500（非纯音乐必填）、`is_instrumental` 默认 `false`（本仓库默认 `true` 并显式发送）；支持段落标签与 `audio_setting`（16000/24000/32000/44100 Hz，mp3/wav/pcm）；本地版最长 5 分钟 32kHz 立体声 WAV（离线降级） |
| **文件上传通道** | Platform Files | `POST /v1/files/upload` | 本地素材直传获取 `mm_file://{file_id}`（7 天有效），**彻底免除第三方公网图床/腾讯云中转** |

---

## 2. MiniMax-H3 Video V2 完整规格与路由契约

### 2.1 7 款官方 H3 系列模型能力对照

| 模型名 | 分辨率 | 时长（整数秒） | `ratio: adaptive` | 特有参数 / 适用定位 |
|---|---|---|---|---|
| `MiniMax-H3` | `480P` / `768P` / `2K` | `4–15s` | 支持 | 旗舰高质量（`480P` 由 RunningHub 承接，无需换模型名） |
| `MiniMax-H3-Highspeed` | `480P` / `768P`（无 2K） | `4–15s` | 支持 | 质量与速度均衡 |
| `MiniMax-H3-Lite` | `480P` / `768P`（无 2K） | `4–15s` | **不支持**（须显式画幅） | 轻量低成本 |
| `MiniMax-H3-Max` | `480P` / `768P`（无 2K） | **`5–15s`**（无 4s） | 支持 | 快速生成；支持 `extra.prompt_expansion_mode`（`disabled \| balanced \| quality`） |
| `MiniMax-H3-Max-Turbo` | `480P` / `768P`（无 2K） | **`5–15s`**（无 4s） | 支持 | `H3-Max` 更高速低价版，适合试拍 |
| `MiniMax-H3-MG` | `768P` / `2K`（无 480P） | `4–15s` | 支持 | MachGen 托管，支持最高 2K |
| `MiniMax-H3-NC` | `480P` / `768P`（无 2K） | `4–15s` | **不支持**（须显式画幅） | Nunchux AI 极速预览迭代 |

### 2.2 五大输入模式与硬互斥规则（`content[]`）

每个请求**必须**包含 1 条非空 `type: "text"` 提示词，支持 `ratio` 枚举：`adaptive | 21:9 | 16:9 | 4:3 | 1:1 | 3:4 | 9:16`。

| 逻辑模式（`video_route.mode`） | `content[]` 组合 | `ratio` 规则 | 典型用途 |
|---|---|---|---|
| `t2va` | 仅 `text` | **必填且不能为 `adaptive`** | 空镜、场景建立 |
| `i2va_first` | `text` + 1× `image_url(role=first_frame)` | 恒按首帧 `adaptive` | 锚点首帧起拍、**上一镜实测尾帧承接链** |
| `i2va_last` | `text` + 1× `image_url(role=last_frame)` | 恒按尾帧 `adaptive` | 倒推收敛到指定定格画面 |
| `i2va_first_last` | `text` + `first_frame` + `last_frame` | 恒按首尾帧 `adaptive` | 精准起止构图过渡、转场镜头 |
| `r2va` | `text` + 任意组合：`reference_image`(≤9)、`reference_video`(≤3)、`reference_audio`(≤3)，**合计 ≤12 项** | 可选，默认 `adaptive`（`Lite/NC` 须显式指定） | **多锚点一致性表演**（固定角色+场景+参考动作视频+参考音色说话！） |

> **官方结构化写词（仅提示词内部结构，不是 API 参数）**：前四种模式按 `integrated_multimodal_description` → `overall_soundscape` → `non_diegetic_music` 顺序；Ref2VA 按 `subject_definitions` → `summary` → `retention_analysis` → `detailed_description` → `overall_soundscape` → `non_diegetic_music` 顺序。画面与声音描述用英文，对白、歌词和画内文字保留原语言。静态闸门会校验结构化提示词的缺项、模式匹配与顺序，普通非结构化提示词仍可使用。

> **引擎硬门禁（Schema + Pre-Flight 双重拦截）**：
> 1. **绝对互斥**：`first_frame / last_frame` 与 `reference_image / reference_video / reference_audio` **严禁在同一请求混用**；
> 2. **Ref2VA 容量与配对**：图片 ≤ 9、视频 ≤ 3、音频 ≤ 3，**合计 ≤ 12 项**；音频必须搭配至少 1 张参考图或 1 段参考视频；`video_extend` 注入的上一镜续接视频同样计入视频数与总项数；
> 3. **媒体规格预检**（请求总大小 ≤ 64 MB，推荐通过 `/v1/files/upload` 转 `mm_file://{file_id}`）：
>    - 图片：`JPG/JPEG/PNG/WEBP/HEIC/HEIF`，单张 ≤ 30 MB，宽高 `[256, 5760]`，宽高比 `[0.4, 2.5]`，参考图 ≤ 9 张；
>    - 参考视频：`MP4/MOV`（H.264/H.265 + AAC/MP3），单条 ≤ 50 MB，≤ 3 条，单段 `[2, 15]s` 且**总时长 ≤ 15s**，帧率 `[23.976, 60]`；
>    - 参考音频：`WAV/MP3`，单条 ≤ 15 MB，≤ 3 条，单段 `[2, 15]s` 且**总时长 ≤ 15s**。
> 4. **任务查询窗口**：`/v2/query/video_generation/{task_id}` 与 `/v2/list/video_generation` 仅保留 **最近 7 天** 任务，结果 URL 限时有效——Worker 成功后必须**立即下载落盘并计算 sha256 登记进 `assets/manifest.json`**；同时 `/v2/list/video_generation` 直接赋能 `UNKNOWN` 付费锁核查！

---

## 3. H3-Image 规格与非幂等防呆锁

- **文生图**：`POST /v1/images/generations`（支持 `disable_prompt_enhanced: true/false`）。按官方随附脚本口径，平台生成路径（HTTP 客户端与生成 worker）未显式指定时默认发送 `disable_prompt_enhanced: true`（关闭扩写）；显式传 `false` 才开启扩写。
- **多图编辑**：`POST /v1/images/edits`（支持 **1–16 张参考图**，单张 ≤ 64 MiB，宽高 `[128, 8192]`，长短边比 ≤ `4:1`，支持 `mm_file://{file_id}` 或 multipart；编辑模式恒开启提示词增强，不发送该开关）。提示词按输入顺序使用 `<Picture 1>`、`<Picture 2>`…；用英文描述最终整张画面，保留画中文字原文，并分别说明每张图的贡献、修改区域与必须保留的细节。启用标签时不得越界，且需覆盖每张输入图。
- **尺寸策略**：二选一互斥——要么传精确 `size: "WIDTHxHEIGHT"`（面积 `655,360 .. 20,000,000 px`，比例 `1:3 .. 3:1`），要么省略 `size`（或 `auto`）并传 `aspect_ratio` + `area: 1K | 2K | 4K`（默认 `4K`；如 `2K + 16:9` 输出 `2720x1536`）。约 1600 万像素是官方推荐工作点，2000 万像素是接口上限；制作视频资产时先对齐目标镜头比例完成构图，再出高分辨率定稿。
- **扩写与失败检查**：接口返回扩写文本（如 `revised_prompt` / `expanded_prompt`）时，引擎将其写入锚点资产 `assets/manifest.json` 的 `metadata.revised_prompt`，便于排查改图后背景或服装变化的原因。返回结果必须检查 `failed_count` 与 `failures`（以及实际返回张数是否少于请求的 `n`）；任一项表明部分失败时，不视为完整成功，任务进入待人工核实状态，不自动重试。
- **付费防呆铁律**：官方文档明确警告 **H3-Image 非幂等，服务端最长等待 600s，断连也会照常扣费**。因此客户端必须设置 `timeout >= 600s` 且 **`max_retries = 0`**，同样纳入引擎单飞文件锁与 `UNKNOWN` 熔断管理！

---

## 4. 文件上传通道（`mm_file://{file_id}`）免中转机制

镜头质检阶段总会先用 FFprobe 检查成片，并用 FFmpeg 生成本地质检帧和归档视频。未配置平台 HTTP 凭据时，镜头审阅工单返回本地视频与质检帧的绝对路径，由已登录的 MiniMax Code 会话审阅。只有实际审阅过完整视频及质检帧才能提交为通过。配置了 HTTP 凭据时，沿用完整视频上传与 `mm_file://` 引用。

所有本地素材在提交给 H3 Video / H3 Image / M4 视频质检前，由确定性 Worker 自动调用 `POST /v1/files/upload` 并按 `sha256` 缓存 `file_id`（记录 `uploadedAt`，超过 6 天自动视为过期重传）：

| `purpose` | 用途 | 允许格式与单文件上限 | 有效期 |
|---|---|---|---|
| `video_generation_input` | H3 Video 首尾帧 / 参考图 / 参考视频 / 参考音频 | 图 30MB / 视频 50MB / 音频 15MB | 7 天 |
| `image_generation_input` | H3 Image 编辑参考图（1–16 张） | 图 64MB | 7 天 |
| `video_understanding` | **M4 多模态完整视频质检** | `mp4/avi/mov/mkv` ≤ 512MB | 7 天 |
| `voice_clone` / `prompt_audio` | 角色音色克隆与提示音频 | `mp3/m4a/wav` | — |

---

## 5. 音频闭环执行顺序（对齐官方 TTS / BGM / ASR 能力）

1. **① 配音最优先（`speech-2.8-hd` / `speech-2.8-turbo`）**：
   - 调用 `POST /v1/t2a_v2`，按 `speech.subtitleEnable` / `subtitleType` 发送 **`subtitle_enable` + `subtitle_type`**（默认 `true` + `"word"`，整句字幕可设 `"sentence"`），一次请求同时拿到高质量配音与**词级/句级毫秒时间戳**；请求体可用 `subtitle_enable` / `subtitle_type` 单次覆盖。非流式字幕在 `subtitle_file` 的 JSON 下载链接里，需立即落盘归档。
   - 显示稿与送读稿分离：`dialogue[].text` 是显示稿（字幕/画面），`dialogue[].speech_text` 是送读稿（省略时等同 `text`）。台词支持 `<#x#>` 精确停顿（只能放在两段可发音文字之间，0.01–99.99 秒、最多两位小数、不叠加，违规报 `SPEECH_PAUSE_MARKER_INVALID`）、(拼音/IPA) 行内纠音、`pronunciation_dict.tone` 及 2.8 的 19 种语气标签；`fluent`/`whisper` 仅 2.6。
   - `speech-2.8-turbo` 试读、`speech-2.8-hd` 定稿；换模型、改送读文本或改字幕配置必须重算音频、字幕与卡点（引擎用 `tts-<shot>-<n>.request.json` 请求指纹使旧 receipt 失效）。计费：汉字按 2、其他按 1，以响应 `extra_info.usage_characters` 为准；可选配置 `estimatedCostPer10kChars` 按字符估算，宿主 speech 工单同时给出 `request.speechChars` 与 `context.speechGuide`。
   - **音色复刻与禁止擅自变声**：需要角色专属音色时，优先查 `POST /v1/get_voice` 复用账号已有音色，或在用户明确授权后走官方 `POST /v1/voice_clone`（10s–5min ≤20MB 干声上传 `purpose=voice_clone`）或 `POST /v1/voice_design` 注册官方 `voice_id` 直出 `speech-2.8-hd`；严禁未获当前会话授权对 TTS 叠加本地 RVC 二次变声，也禁止谎报 `voiceId`；引擎在 `buildDialogue()` 中硬拦截截断（`AUDIO_CLIP_TRUNCATED`）、暴速失真（`AUDIO_SPEECH_RATE_EXCEEDED`）与未授权变声（`VOICE_CONVERSION_NOT_AUTHORIZED`）。
   - 若镜头本身使用 H3 `generate_audio: true` 生成原生对白，则由 FFmpeg 拆离原声轨作为对白轨；H3 原生开口镜头另加画外音时先审原声，只给画外音单独生成 TTS，避免重复念词。
2. **② BGM 其次（宿主官方音乐工具优先；独立平台 `music-3.0` 仅限历史付费账号，新用户改用本地 `MiniMax-Music3` 或已有素材）**：
   - **平台 API（`api`，仅历史付费账号或明确配置的独立平台模式）**：调用 `POST /v1/music_generation`；官方文档注明自 2026-08-20 起中国大陆音乐模型不再向新用户开放、免费接口停服；不要调用 `mmx music generate`（mmx 1.0.31 无 music 命令）或 `music-2.6-free`。
   - **请求字段**：`prompt` 1–2000 字符（可写 `music-caption-rewriter` 三段：`Global Metadata` / `Vocal Details` / `Arrangement`）；`lyrics` ≤3500 字符且非纯音乐必填（段落标签 `[Intro]` `[Verse]` …，Speech 停顿/语气标签不得入歌词）；`is_instrumental` 官方默认 `false`，本仓库默认 `true` 并显式发送；`audio_setting` 支持 `sample_rate` 16000/24000/32000/44100、`bitrate` 32000/64000/128000/256000、`format` mp3/wav/pcm；`output_format` 默认 `hex`。引擎按 `bgm-request.json` 指纹失效重生成，缺歌词报 `MUSIC_LYRICS_REQUIRED`、超限或违规报 `INVALID_MUSIC_REQUEST`。
   - **次选 A（`local_comfyui`）**：云端不可用或需要离线降级时，复用本机 ComfyUI 的 `MiniMax-Music3` 原生节点工作流生成 32kHz 立体声 WAV；适配器传三段 Caption、`--lyrics`（纯音乐占位 `[Instrumental]`）与合计时长（最长 300 秒），内置工作流已用 `VAEDecodeAudioTiled`；8GB 显存与分块拼接听感未实测；
   - **次选 B（`local_diffusers`）**：Windows 通过 Python 薄适配器调用 `ModularPipeline("MiniMaxAI/MiniMax-Music3")`（24GB 直跑，22GB 开 CPU offload，最低 8GB 开 `leaf_level` 流式 offload）；只传 `prompt`/`lyrics`，未猜加 `max_duration` 或 seed 参数；
   - **次选 C（`local_sglang` / `local_file`）**：Linux/WSL `sgl-omni serve`（`POST /v1/audio/speech`），或直接导入用户本地 BGM 文件；
   - 混音阶段按对白区间自动 ducking（`-12 dB` 至 `-16 dB`）。引擎按脚本 bgm 轨自动拼装 `Global Metadata` / `Vocal Details` / `Arrangement` 三段 Caption（可用 `caption` 显式覆盖）；宿主音乐工单提供 `context.musicGuide`，剧本与总剪辑工单也携带该指南。
3. **③ 字幕与卡点终审对齐（`asr-1.0`）**：
   - 对**已定稿的最终混合对白轨**（尤其是含 H3 原生对白或多段拼接配音时），先经 FFmpeg 转为 **16kHz 单声道 MP3/WAV**（确保 ≤ 500s 且 ≤ 50MB），调用 `POST /v1/speech_to_text`（`model: "asr-1.0"`, `response_format: "verbose_json"`, `timestamp_level: "word"`），拿到带说话人标签（`S1/S2`）的精确逐字/逐词时间轴；
   - 若全片为纯 TTS 旁白，也可直接复用 TTS 返回的 `subtitle_file` 词级时间戳，省去一次 ASR 调用。

---

## 6. 声明式配置骨架（`config/providers.yaml`）

```yaml
minimax:
  baseUrl: https://api.minimax.io     # 国内/海外按账号区域配置
  apiKeyEnv: MINIMAX_API_KEY
  mmxExecutable: '{{env.MVW_MMX_EXE}}'
  defaultTransport: hybrid            # mmx_cli 优先，完整 V2/多模态/Files/ASR 走官方 HTTP API
  video:
    defaultModel: MiniMax-H3
    draftModel: MiniMax-H3-Highspeed  # 480P/768P 快速试拍
    defaultResolution: 768P           # 768P 试拍 + 按需 2K 再生或直出 2K
    enableContextIR: true             # 可选先跑 /v2/h3_context_ir 增强 Prompt
    estimatedCostPerSec: 1.0
  image:
    defaultModel: MiniMax-H3-Image
    timeoutMs: 650000                 # 官方要求 >= 600s
    maxRetries: 0                     # 官方警告非幂等，严禁自动重试
  speech:
    defaultModel: speech-2.8-hd
    subtitleEnable: true
    subtitleType: word                # word（逐词动效）| sentence（整句字幕）
    # estimatedCostPer10kChars: 3.5   # 可选：按计费字符估算（汉字 2、其他 1；中国大陆 HD 参考价 3.5，Turbo 2）
  asr:
    model: asr-1.0
    responseFormat: verbose_json
    timestampLevel: word
  music:
    mode: api                         # 首选 api；次选 local_comfyui | local_diffusers | local_sglang | local_file
    model: music-3.0                  # 本地模式使用 MiniMaxAI/MiniMax-Music3
    vramProfile: auto                 # 本地 diffusers 用: full_24g | cpu_offload_22g | stream_8g
    isInstrumental: true              # 仓库默认纯音乐；官方 API 默认 false，请求会显式发送
    sampleRate: 44100                 # 16000 | 24000 | 32000 | 44100
```

