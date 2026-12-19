# 语音生成与音色管理指南（TTS、官方音色复刻、字幕时间线与硬门禁）

> **权威依据**：MiniMax 官方 Speech API（`speech-2.8-hd` / `speech-2.8-turbo`、`POST /v1/t2a_v2`、`POST /v1/voice_clone`、`POST /v1/voice_design`、`POST /v1/get_voice`）。价格仅作参考，实际消耗以当前账号订阅额度或平台账单为准。

---

## 一、入口与模型

| 入口 | 适用 | 说明 |
| --- | --- | --- |
| 宿主官方语音工具 / `mmx speech synthesize` | 默认宿主模式（MiniMax Code） | 默认 `speech-2.8-hd`；中文项目必须显式指定中文 `voice_id`（`mmx` 默认 `English_expressive_narrator` 是英文）。 |
| 同步 HTTP `POST /v1/t2a_v2` | 平台模式逐镜配音、词级时间戳、单段重做 | 返回音频与 `subtitle_file` JSON 下载链接，引擎自动归档并记录请求指纹。 |
| 异步长文本 | 长篇、句级时间足够 | 单次最多 10 万字符（ZIP 100 万），仅句级时间；需要逐词动效时按句走同步合成。 |

- **`speech-2.8-turbo` 试读、`speech-2.8-hd` 定稿**；换模型、改送读文本或改字幕配置后必须重算音频、字幕与卡点。
- `fluent`、`whisper` 情绪值仅 `speech-2.6` 生效，不要用于 `speech-2.8`。

---

## 二、官方音色管理、复刻与设计（严禁擅自本地变声）

### 2.1 官方三接口契约

| 接口 | 用途 | 关键参数与约束 |
| --- | --- | --- |
| `POST /v1/get_voice` | 查询账号下已有音色 | 返回系统音色、已复刻音色（`voice_cloning`）与已设计音色（`voice_generation`）。先查已有再决定是否新建。 |
| `POST /v1/voice_clone` | **官方快速音色复刻** | ① 先调 `POST /v1/files/upload` 上传 `purpose="voice_clone"` 原始干声（MP3/M4A/WAV，**10 秒–5 分钟，≤ 20 MB**）；可选再传 `purpose="prompt_audio"` 短示例音频；② 再调 `POST /v1/voice_clone` 传入 `file_id` 与自定义 `voice_id` 注册；③ 仅限本人或已获明确授权的声音；**复刻后 7 天内须正式调用一次**，否则系统自动清理。 |
| `POST /v1/voice_design` | **官方原创音色设计** | 无录音样本时，通过音域、音质、咬字和表达方式描述直接生成原创 `voice_id` 与试听样音；这类描述属于音色设计参数，**不得写进常规 TTS 的 `text`**。 |

### 2.2 音色选型优先级与红线

1. **优先级**：`账号已有系统音色 / 已复刻 voice_id（/v1/get_voice）` → `经用户明确授权调用 MiniMax 官方 /v1/voice_clone 或 /v1/voice_design 注册的 voice_id` → 仅当用户在**当前会话明确要求**时，才允许使用本地离线变声（如 RVC）。
2. **严禁擅自二次变声（硬门禁 `VOICE_CONVERSION_NOT_AUTHORIZED`）**：
   - 外部剧本 `clone_sample_note` 中的本地 RVC 模型路径仅作参考备注，**不等于已获授权执行本地变声**；
   - 严禁 Agent 在未获当前会话用户明确批准时，私自对 TTS 输出叠加本地 RVC 或变调处理；
   - 严禁**谎报 `voiceId`**（例如实际用系统女声合成却回填另一个 ID 绕过校验）。
3. **定妆阶段「先听后拍」**：在 `references_author` 阶段，每个实际用到的 `voice` 锚点应先生成一条 **3–5 秒真实试听样音**（`samplePath`），随 `references_checkpoint` 交给导演试听确认后再拍镜头。
4. **仅改音色无损重配**：项目进行中或交付后若只调整 `kind: 'voice'` 音色锚点（不动视觉锚点和画面），引擎 `revise()` 自动保留全部定妆图与已定稿画面镜头，直接回退至 `tts` 阶段重配干声、重混音并重渲母版。

### 2.3 官方中文系统音色试听基线

| 试听方向 | `voice_id` | 重点听什么 |
| --- | --- | --- |
| 数据简报 | `Chinese (Mandarin)_News_Anchor` | 数字断句与语速 |
| 产品发布 | `Chinese (Mandarin)_Male_Announcer` | 品牌名称、重音、句末收束 |
| 轻松口播 | `Chinese (Mandarin)_Warm_Bestie` | 长句换气和亲近感 |
| 教程旁白 | `female-chengshu` | 中英文切换与连续听感 |

- 全片旁白必须统一使用同一个 `voice_id`，角色对白单独标记 `role: dialogue`。

---

## 三、语速、防截断与防花栗鼠硬门禁

1. **剧本阶段全镜头核对（`plan-audit.ts`）**：
   - 同时覆盖 **`h3_video` 与 `hyperframes_code` 全部有台词的镜头**；
   - 中英混排按**中文字符时长 + 英文/数字词时长累加**核算，多节拍按**整镜累加 + 逐拍 `[start_sec, end_sec]` 局部窗口**双重核对；
   - 局部或整镜有效语速超过 **5.5 字/秒** 给 `warning`；超过 **6.5 字/秒** 直接以 `PLAN_AUDIT_SPEECH_RATE_EXCEEDED` 硬拦截，必须在定稿前精简台词或拉长镜头。
2. **配音入库三道硬门禁（`buildDialogue()`）**：
   - **防静默截断（`AUDIO_CLIP_TRUNCATED`）**：单条干声落位后若超出镜头时长 `> 0.35s`，直接拒收报错，绝不静默用 `-t` 砍掉尾句；
   - **防暴速失真（`AUDIO_SPEECH_RATE_EXCEEDED`）**：禁止把 TTS `speed` 调至 `> 1.35` 硬塞窗口；长台词（≥ 12 有效字）实测语速超过 **6.5 字/秒** 直接拒收；
   - **防擅自变声（`VOICE_CONVERSION_NOT_AUTHORIZED`）**：回传 `voiceConversion: true` 且未获显式授权时直接拒收。

---

## 四、送读稿与显示稿

- `dialogue[].text`：**显示稿**（字幕、画面与导演稿），数字/品牌/缩写保持原样。
- `dialogue[].speech_text`（可选）：**送读稿**（实际发给 TTS 的文本），省略时等同 `text`。

标记规则（导入与合成前由 `SPEECH_PAUSE_MARKER_INVALID` 校验）：
- 停顿 `<#x#>` 只能放在两段可发音文字之间，`0.01–99.99` 秒，最多两位小数，禁止连续叠加或放首尾；
- 行内纠音用英文小括号包裹拼音（1–5 声调）或 IPA，如 `(he2)平`、`(lɪv)`；固定专词可用 `pronunciation_dict.tone`；
- 2.8 支持 19 种语气标签：`(laughs)`、`(chuckle)`、`(coughs)`、`(clear-throat)`、`(groans)`、`(breath)`、`(pant)`、`(inhale)`、`(exhale)`、`(gasps)`、`(sniffs)`、`(sighs)`、`(snorts)`、`(burps)`、`(lip-smacking)`、`(humming)`、`(hissing)`、`(emm)`、`(sneezes)`；
- 不要把这些停顿或语气标签写进音乐歌词。

---

## 五、字幕与词级时间线

- `minimax.speech.subtitleEnable`（默认 `true`）与 `subtitleType`（`word` / `sentence`，默认 `word`）自动透传至 HTTP 与宿主工单；
- 平台模式将字幕落盘至 `assets/audio/r<revision>/tts-<shot>-<n>.subtitles.json`，宿主模式回传 `.json` 格式 `subtitlesPath`；
- `tts-timeline.json` 记录每句的 `localPath / offset / start / end / shotId / lineId / text / speechText`；
- 词级时间缺失时应定位问题段或改走 ASR / 退回句级，**严禁平分整句时长冒充逐词时间**。

---

## 六、计费字符、缓存与原声分工

- **计费字符**：1 个汉字计 2，英文/数字/标点计 1；平台按量参考价：`speech-2.8-turbo` ¥2.00/万字符、`speech-2.8-hd` ¥3.50/万字符；音色复刻/设计 ¥9.90/音色（首次正式调用计入）；ASR ¥2.50/小时。订阅额度模式下以 MiniMax 账号实际额度为准。
- **请求指纹缓存**：平台模式写入 `tts-<shot>-<n>.request.json`，改模型、送读稿、音色或字幕设置后自动失效重生成。
- **与 H3 原生对白分工**：`native_speech` 镜头先审原声；需要额外画外音时只给画外音生成 TTS，避免同一句重复念两遍。
