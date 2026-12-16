# 语音生成指南（TTS、送读稿、字幕时间线与成本）

> **来源**：用户提供的《MiniMax 语音生成 Skills 选型报告》（MiniMax-Speech-Skills-Research.zh-CN.md，2026-12-15），以及官方文档 speech-t2a-http.md（同日核对）。价格采用报告引用的中国大陆开放平台按量价，实际以账单为准。
> **验证状态**：停顿、行内纠音、语气标签、subtitle_enable/subtitle_type 与返回字段约束来自官方 HTTP 文档的静态核对；本仓库未发起真实付费合成、未安装或复刻社区技能，也未做听感或时间戳误差实测。真实听感需在具体账号下按第七节做小样验证。
> **与报告第 5 节的区别**：报告核查的是另一个 VAO 工作区（separate_voiceover、config/cli-providers.example.yaml、hyperframes-compose.mjs 等）。本仓库的剧本 schema、speech 配置、词级时间戳与母版响度归一化已具备对应落点（见第九节），不照搬该节的“缺口”结论。

## 一、入口与模型

| 入口 | 适用 | 说明 |
| --- | --- | --- |
| `mmx speech synthesize`（宿主或 `mmx_cli` 传输） | 单人口播、产品解说、整句字幕 | 默认 `speech-2.8-hd`，默认音色是 `English_expressive_narrator`（英文）；中文项目必须显式指定中文 voice ID。 |
| 同步 HTTP `POST /v1/t2a_v2` | 逐镜配音、指定词级时间、单段重做 | 本仓库平台模式默认路径；非流式字幕通过 `subtitle_file` 获取，随音频一起归档。 |
| 异步长文本 | 长篇、句级时间足够 | 直接输入或单文件最多 10 万字符，ZIP 单任务合计最多 100 万，提供句级时间戳；需要逐词动效时按语义段分批做同步合成。 |
| WebSocket | 边输入边播报 | 离线剪片优先完整文件，便于复核和替换。 |

- `speech-2.8-turbo` 用于试读，`speech-2.8-hd` 用于定稿。换模型必须用新音频重新计算字幕和卡点；项目反复改词时固定同一模型也能减少返工。
- `mmx` 的命令映射由 `config/providers.yaml` 的 `minimax.mmxCommands.speech` 提供；本仓库的 `HybridProvider.speech` 会按配置补全 `subtitle_enable`/`subtitle_type`，不再硬编码。
- `fluent`、`whisper` 两个 emotion 值官方标注仅 `speech-2.6` 生效，不要把 `whisper` 用于 2.8。

## 二、成本估算与计费字符

- 计费字符：1 个汉字按 2 计，英文字母、标点、空格等各按 1 计。响应 `extra_info.usage_characters` 是平台返回的计费字符数；本仓库宿主工单用同一口径预算 `request.speechChars`（`speechBillingChars`）。
- 中国大陆按量价（报告引用）：`speech-2.8-turbo` ¥2.00/万计费字符，`speech-2.8-hd` ¥3.50/万计费字符。
- 音色设计与快速复刻按 ¥9.90/音色计（首次正式合成使用时计入）；音色设计试听 ¥2/万字符，复刻试听按所选模型价格；ASR ¥2.50/小时。
- 配置项 `minimax.speech.estimatedCostPer10kChars` 启用按字符估算：宿主 speech 工单 `estimate = speechChars / 10000 × 单价`。未配置时退回旧的 `estimatedCost × 行数`。这是粗略估算（未实测停顿/语气标签等标记字符是否计费）；实际计费以响应 `extra_info.usage_characters` 与账单为准。
- 例：300 个纯汉字 = 600 计费字符，Turbo 约 ¥0.12、HD 约 ¥0.21；1,500 汉字 Turbo 约 ¥0.60、HD 约 ¥1.05。
- 同步合成单次 `text` 少于 10,000 字符（超过 3,000 建议流式）。本地引擎按句（逐条台词）请求，天然远低于上限。

## 三、音色基线与固定参数

首轮试听基线（官方系统音色目录；未做主观听评）：

| 试听方向 | voice_id | 重点听什么 |
| --- | --- | --- |
| 数据简报 | `Chinese (Mandarin)_News_Anchor` | 数字断句与语速 |
| 产品发布 | `Chinese (Mandarin)_Male_Announcer` | 品牌名称、重音、句末收束 |
| 轻松口播 | `Chinese (Mandarin)_Warm_Bestie` | 长句换气和亲近感 |
| 教程旁白 | `female-chengshu` | 中英文切换与连续听感 |

- 系列片在音色锚点（`anchors.entities[].voice_spec`）里固定 `voice_id` 与语速；模型由 `minimax.speech.defaultModel` 固定，情绪用 `emotion`。同时保存一段已批准的试听样本和发音表版本，跨段仍需听检。
- 全片旁白仍须同一 `voice_id`（详见 `docs/init-stage-spec.md`），情绪与语速可随内容微调。
- 音色设计用于原创品牌声线：描述音域、音质、咬字和表达方式（例：成年女声，中低音区，普通话清晰，辅音干净，句尾平稳收住，讲数字时放慢）。这类导演说明属于音色设计描述，**不要写进常规 TTS 的 `text`**，否则会被念出来。
- 音色复刻只用本人或明确获得授权的声音：MP3/M4A/WAV，10 秒–5 分钟，≤ 20 MB；要求个人或企业认证；复刻后 7 天内未正式调用会删除该音色。原始录音与密钥不要放进对外分享的工程包。

## 四、送读稿与显示稿

剧本台词支持两个字段：

- `dialogue[].text`：**显示稿**，用于导演稿、屏幕字幕和验收；数字、品牌、缩写保留原写法。
- `dialogue[].speech_text`（可选）：**送读稿**，实际发给 TTS 的文本；省略时等同 `text`。`script.md` 与 HTML 预览会在台词后显示 `（读法：…）`。

| 层次 | 写法 |
| --- | --- |
| 屏幕字幕（`text`） | `V2.8 上线，渲染时间缩短了 30%。` |
| 送读稿（`speech_text`） | `二点八版本上线。<#0.35#>渲染时间缩短了百分之三十。` |
| 导演备注（`delivery`） | `前半句平稳，后半句突出百分比，数字说完再切镜。` |

标记规则（官方 `speech-t2a-http.md`，导入与合成前由 `SPEECH_PAUSE_MARKER_INVALID` 校验）：

- 停顿 `<#x#>` 只能放在两段可发音文字之间，范围 0.01–99.99 秒，最多两位小数，不能连续叠加或放在句首句尾（标点不算可发音文字）。
- 行内纠音用英文小括号包裹拼音（带 1–5 声调）或 IPA，如 `(he2)平`、`(lɪv)`；粤语拼音 1–6 声调，如 `(sung3)`。固定品牌或专有名词可在请求里用 `pronunciation_dict.tone`（如 `处理/(chu3)(li3)`、`危险/dangerous`）。
- 2.8 支持 19 种语气标签：`(laughs)`、`(chuckle)`、`(coughs)`、`(clear-throat)`、`(groans)`、`(breath)`、`(pant)`、`(inhale)`、`(exhale)`、`(gasps)`、`(sniffs)`、`(sighs)`、`(snorts)`、`(burps)`、`(lip-smacking)`、`(humming)`、`(hissing)`、`(emm)`、`(sneezes)`。
- 不要让自动改写反复处理已人工确认的送读稿，以免重复插入停顿或丢失专有名词；字幕和送读稿要能逐句对应。
- 多人对白按角色和语义段分开合成，再按顺序放置音轨；`timbre_weights` 只用于混合音色，角色交替仍需逐段编排。

## 五、字幕与词级时间线

- `minimax.speech.subtitleEnable`（默认 `true`）与 `subtitleType`（`word` / `sentence`，默认 `word`；官方接口默认 `sentence`）现在会在 HTTP 与 Hybrid Provider 层生效，请求体可用 `subtitle_enable` / `subtitle_type` 单次覆盖。关闭 `subtitleEnable` 时不发送 `subtitle_type`。
- `word` 用于逐词高亮、数字/关键词/图标动画；`sentence` 用于整句字幕。非流式返回的 `subtitle_file` 是 JSON 下载链接，引擎会立即下载落盘归档。以下字段来自官方 T2ASubtitle 文档定义，本仓库未下载真实样本逐字段核对：句级含 `text`、`time_begin`、`time_end`（毫秒，句级每段 ≤ 50 字），`word` 类型另返回 `timestamped_words[]`（`word`、`word_begin`、`word_end`、`time_begin`、`time_end`），`sentence` 类型该字段为 null。流式模式用 `data.subtitle`/`subtitles`（`word_streaming` 仅流式）。
- 平台模式会把字幕 JSON 落盘为 `assets/audio/r<revision>/tts-<shot>-<n>.subtitles.json` 并登记资产；宿主模式回传 `subtitlesPath`（必须是 `.json`）。
- 本仓库 `tts-timeline.json` 的每条记录包含 `localPath`、`offset`、`start`、`end`，以及 `shotId`、`lineId`、`text`（显示稿）、`speechText`（送读稿）。`offset` 是该句合成音频在全片时间线上的起点，`start`/`end` 是该镜在成片时间线上的区间。
- 词级切分不保证一字一条，品牌、单位、数字应按显示词组聚合。把词起点换算成场景局部时间：`旁白入场时间 + 词起点 − 场景起点`。例：旁白在全片第 2 秒开始，某词在最终 WAV 第 6.4 秒出现，所在场景从全片第 7 秒开始，则该词是第 8.4 秒，场景内动画写在 1.4 秒。重新剪掉片头静音时同步更新时间线。
- 时间缺失时先定位问题段，必要时用 ASR 对齐或退回句级字幕；**不能平分整句时长冒充逐词时间**。

## 六、与 H3 原生对白分工

- H3 原生开口镜头（`native_speech`）先审原声；需要额外画外音时只给画外音单独生成 TTS，避免同一句被念两遍。
- 含 H3 原生对白的成片，字幕与卡点以最终混音轨为准；本仓库只在全片都不是 `native_speech` 且启用了 `tts_timestamps` 时直接复用 TTS 时间线，否则走 ASR 或导入转写。

## 七、一次小样验证

固定一款系统音色，用同一份文本分别生成 Turbo 与 HD；选定模型后再换另一款音色对照，避免同时改变两项因素。示例文本：`重庆银行的行长说，这一行数据还要重新核对。新版 API 已经上线，平均耗时从 2.8 秒降到 1.6 秒。接下来，我们看看屏幕右侧的变化。`

1. **发音**：核对“重庆、银行、行长、这一行、重新”、API 和两个小数；保留读错前后的短样作回归测试。
2. **时间**：检查开头、中间、末尾关键词与高亮。首轮建议把可见偏差控制在 3 帧以内（30 fps 约 100 毫秒）；这是项目建议值，不是接口精度承诺。
3. **可编辑性**：只改第二句重新生成，核对后续时间是否随音频移动、第一句能否复用。
4. **混音**：先单听干声，再与 H3 原声、BGM 合听，检查重复对白、吞字、片尾截断；用 FFprobe 核对音轨与时长，FFmpeg 检查响度。
5. **成本**：记录模型、音色、计费字符、重做次数和最终采用片段，按实际账单复核估算。

## 八、缓存与重生成

- 平台模式每句 TTS 的 receipt 旁写 `tts-<shot>-<n>.request.json`，记录请求指纹（模型、送读文本、音色/语速/情绪、音频参数、字幕开关与类型）、计费字符和平台返回的 `usageCharacters`。
- 改模型、改送读文本/台词、换绑定音色或改字幕配置后指纹变化，引擎会重新合成音频与字幕并覆盖旧文件；旧的 receipt 没有指纹文件时按原行为复用，并补写指纹。
- 平台模式的 receipt 若因 `HUMAN_DOC_EDIT_DETECTED` 被拦下，先同步 `script.md` 再合成。
- 宿主模式由工单驱动，修改台词后由宿主重新回传音频与 `subtitlesPath`。

## 九、在本仓库中的落点

| 位置 | 内容 |
| --- | --- |
| `src/schemas/script.ts` | `dialogue[].speech_text`（送读稿）；`text` 保持显示稿 |
| `src/guards/narration.ts` | `speechReadingText`、`speechPauseIssues`、`speechPauseSeconds`、`stripSpeechMarkers`、`speechBillingChars`、`speechRequestFingerprint`；TTS 行停顿校验 `SPEECH_PAUSE_MARKER_INVALID` |
| `src/init-stage/plan-audit.ts` | 台词时长/语速估算基于剥离标记后的送读稿，并加上停顿秒数 |
| `src/init-stage/doc-renderer.ts` | 导演稿与 HTML 显示 `（读法：…）` |
| `src/minimax/http-client.ts`、`hybrid-provider.ts` | 尊重 `speech.subtitleEnable`/`subtitleType` 与单次覆盖 |
| `src/schemas/providers.ts` | `speech.estimatedCostPer10kChars` 可选按字符计价 |
| `src/engine/audio-workers.ts` | 平台模式发送送读稿、请求指纹失效重生成、`tts-timeline.json` 记录镜头/台词/显示稿/送读稿 |
| `src/engine/host-work.ts` | 宿主 speech 工单 `context.speechGuide`、`request.speechChars`、`request.subtitle` 与按字符估算 |
| `docs/minimax-capabilities-spec.md`、`docs/init-stage-spec.md`、`templates/external-script-prompt.md` | 配置、字段与导向规则同步 |
| 本指南 | 制作、音色、成本与验收清单 |

## 十、未采纳

- 不安装、不复刻报告中的社区技能或脚本；本仓库只使用官方 HTTP / `mmx` 契约，文本处理与时间线由确定性代码和宿主工单完成。
- 不自动把 `subtitle_file` 猜成某种自定义词级结构：结构以平台实际文件为准；引擎只落盘、登记并在 `tts-timeline.json` 记录句级位置。
- 不把音色设计/复刻接入常规 `tts` 工单：这两项属于单独确认的付费步骤，需要用户明确授权。
