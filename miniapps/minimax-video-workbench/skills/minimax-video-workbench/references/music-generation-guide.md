# 音乐生成指南（Music 3、Caption、歌词与本地运行）

> **来源**：用户提供的《MiniMax Music 3 音乐生成 Skills 选型报告》（MiniMax-Music-Skills-Research.zh-CN.md，2026-12-15），以及官方文档 music-generation.md（2026-12-15 核对中国大陆站 `https://platform.minimax.cn/docs/api-reference/music-generation.md`；海外站本次未能读取）。社区经验来自报告转述，未在本仓库复现。
> **验证状态**：字数上限、必填规则、歌词段落标签、`audio_setting` 选项与响应字段来自官方文档静态核对；本仓库未发起真实付费音乐调用、未下载模型权重或 ComfyUI 节点、未试听任何生成音频。报告中的听感、显存与社区写词建议按“未实测”标注。
> **与报告第 5 节的区别**：报告核查的是另一个 VAO 工作区（`src/schemas/ticket.ts` 等）。本仓库的剧本 schema、音乐配置、ComfyUI/Diffusers 适配器与混音流程已具备对应落点（见第九节），不照搬该节的“缺口”结论。

## 一、入口与模型

| 入口 | 适用 | 说明 |
| --- | --- | --- |
| 宿主官方音乐工具（`host_media` 工单） | 已登录 MiniMax Code 且当前会话有官方音乐工具 | 宿主音乐工单提供 `context.musicGuide` 与 `request`（`prompt` 为三段 Caption，非纯音乐带 `lyrics`，`instrumental` 为生效值）。 |
| 平台 HTTP `POST /v1/music_generation` | 独立 `platform` 模式、明确选择平台 API | 模型 `music-3.0`（推荐）/ `music-2.6`；覆盖模型不在本仓库范围内。 |
| 本地 ComfyUI（`MiniMaxAI/MiniMax-Music3` 原生节点） | 宿主或平台无音乐能力、需离线降级 | 示例工作流把 `MiniMaxMusic3TextEncode`、`VAEDecodeAudioTiled` 与 `SaveAudio` 串联；输出转 24-bit WAV。 |
| 本地 Diffusers（`ModularPipeline`） | Windows / 有 Python 与显存的机器 | `vramProfile: auto / full_24g / cpu_offload_22g / stream_8g`；输出 32kHz WAV。 |
| `local_sglang` / `local_file` | Linux/WSL 的 SGLang-Omni，或用户已有素材 | `local_file` 直接复制现成配乐；`local_sglang` 仅发送 `input`（不猜协议加歌词字段）。 |

- **渠道限制（官方文档）**：中国大陆开放平台音乐模型自 **2026-08-20** 起不再向新用户开放（历史付费用户可继续使用），免费接口停服；文档同时指向 MiniMax Audio 与开源权重。本仓库不教新用户直接调用 `music-3.0` 或 `music-2.6-free`；先检查宿主当前是否有官方音乐工具。
- **不要接不存在的命令**：`mmx 1.0.31` 帮助里没有 music 命令，不要调用 `mmx music generate`，也不要使用已停服的 `music-2.6-free`。
- **官方默认值**：`is_instrumental` 的 API 默认是 `false`；本仓库是视频配乐工作流，`config/providers.yaml` 的 `minimax.music.isInstrumental` 默认 `true`，HTTP 客户端每次都会把生效值显式写入请求。
- **本地模型规格**：报告记录本地 MiniMax-Music3 约 5 分钟、32kHz 立体声（示例需要双 CUDA）；本仓库未下载权重实测。

## 二、Caption 三段式

报告建议配视频时使用官方 `music-caption-rewriter` 的三段结构（18 类风格、1000 模板，本仓库未安装或调用该技能）：

| 段落 | 写什么 | 示例要点 |
| --- | --- | --- |
| `Global Metadata` | 场合、拍感/速度、情绪、时长 | “15s 科技解说片头，约 120 BPM，冷静推进” |
| `Vocal Details` | 纯音乐明确“全程无演唱”；人声写清谁唱、语言、音色与演唱要求 | “Entirely instrumental. No vocals…” 或 “中文女声，柔和主歌，副歌打开” |
| `Arrangement` | 各段乐器进入/撤出/变化，给旁白留空间，结尾收束 | “前 4 秒稀疏脉冲，旁白段压低中频，结尾 2 秒自然收束” |

- 引擎会自动按脚本生成三段 Caption：`Global Metadata` 汇总 `title`、`style_bible`、各 bgm 轨 `style/description` 与合计时长；`Vocal Details` 按生效的纯音乐/人声模式写；`Arrangement` 有对白时写“给旁白留空间”，无对白时写清晰开头与完整结尾，并附 cue 备注。
- 需要精确控制时，在 bgm 轨写 `caption`（trim 后 1–2000 字符）；多条 bgm 轨的显式 `caption` 用空行合并，且不再自动生成。三段标题建议用 `### Global Metadata` / `### Vocal Details` / `### Arrangement`（英文标题；正文可英文或中文，最好与投放语言一致）。
- 官方限制：`music-3.0` / `music-2.6` 的 `prompt` 最长 **2000 字符**；纯音乐时 `prompt` 为必填（1–2000），非纯音乐时可省略（0–2000）。超长会以 `INVALID_MUSIC_REQUEST` 拒收。
- 本地 ComfyUI 适配器检测到三段标题后会把 Caption 原样写入节点，不再二次包裹；未带三段结构时才按旧版说明自动包装。只写了三段中的部分标题（如只写 Global Metadata 与 Vocal Details）会被 `INVALID_MUSIC_REQUEST` 拒收，避免不完整 Caption 被再次包裹；请补齐三段或只写普通描述。

## 三、歌词、段落标签与纯音乐

| 字段 | 规则 |
| --- | --- |
| `audio_tracks[].lyrics` | 仅 `kind: bgm` 可用；trim 后 1–**3500 字符**；多条 bgm 轨用空行合并。非纯音乐时必填，纯音乐时不要填写。 |
| `audio_tracks[].is_instrumental` | 可选布尔；显式 `false` 时必须同时在本轨提供 `lyrics`；显式 `true` 时不能提供 `lyrics`。 |
| 生效规则 | 所有 bgm 轨显式值一致 → 使用该值；否则有 `lyrics` → 人声；否则使用 `minimax.music.isInstrumental`（默认 `true`）。显式值冲突报 `MUSIC_INSTRUMENTAL_CONFLICT`；人声缺歌词报 `MUSIC_LYRICS_REQUIRED`。 |
| 段落标签（官方列表） | `[Intro]`、`[Verse]`、`[Pre Chorus]`、`[Chorus]`、`[Interlude]`、`[Bridge]`、`[Outro]`、`[Post Chorus]`、`[Transition]`、`[Break]`、`[Hook]`、`[Build Up]`、`[Inst]`、`[Solo]`。正文只放真正要唱的字。 |
| Speech 标记禁止入歌词 | **不要把 Speech 2.8 的 `<#x#>` 停顿、`(laughs)`/`(breath)` 等语气标签或导演指令写进 `lyrics`**；歌词出现这些标记会以 `INVALID_MUSIC_REQUEST` 拒收。停顿、呼吸、情绪与演唱要求写进 Caption（`Vocal Details`/`Arrangement`）。 |
| 纯音乐 | 平台 API 纯音乐时不发送 `lyrics`；本地适配器在无歌词时发送占位 `[Instrumental]`（与内置 ComfyUI 工作流的段落默认写法一致；本地听感未实测）。 |

多条 bgm 轨各自按上表配对：人声轨把 `lyrics` 与 `is_instrumental: false` 写在同一轨，引擎把所有 bgm 轨的歌词按顺序用空行合并，并检查显式模式是否冲突。

## 四、创作与迭代

以下为报告中的创作建议，属于经验规则而非官方承诺：

- **结构分工**：主歌与副歌分工清楚；换气处留空隙；2–4 音动机重复时，第二次只换音色/配器，避免整段复制。
- **高潮推进**：进入高潮前先撤掉低音或一层配器，再逐层加回，比单纯加大音量更有层次。
- **配旁白**：旁白期间用柔和脉冲或稀疏铺底，不抢中频；混音阶段再按 cue 做 ducking（本仓库 `mixAudio` 按 cues 处理 `enter/exit/duck/mute/swell`，`hit` 目前忽略）。
- **单变量迭代**：每次只改 Caption、歌词、seed 或时长中的一项，保留已批准候选与 seed；本地 ComfyUI 工作流的 `KSampler` 与 `MiniMaxMusic3TextEncode` 里都有 `seed`，单改其一并记录。
- **母带**：优先保留无损 WAV；本仓库平台与 ComfyUI 路径默认输出 WAV（ComfyUI 适配器把 `SaveAudio` 的 `.flac/.wav` 转为 `pcm_s24le` WAV）。
- 中文歌社区技能/提示词仓库（如报告提到的 `Cicaba/minimax-m3-prompts`）未在本仓库安装或引用。

## 五、时间线与混音验收

- **解说/旁白片**：先锁定语音（TTS/原生对白）的最终时长与停顿，再安排配乐与 cues；避免先做音乐再反复追着语音改剪。
- **MV / 品牌动效**：先锁定音乐，再用 `npx hyperframes beats --json` 从实际音轨取拍点（需本机已装 HyperFrames CLI；本仓库未自动运行）。30fps 下 120 BPM 的 3.75s 落在两帧之间，换算帧号要按绝对时间 `round(t * fps)`，不要逐段四舍五入累计误差。
- **交付前试听**：先单听音乐检查结尾是否被截断（生成时长不足或分块拼接），再与旁白/音效合听；耳机与小音箱各听一遍。听不清对白时，先减少配器或压低音乐中频，再考虑整体音量自动化。
- **响度**：仓库混音后由 FFmpeg 按 `post_production.master.loudness_target_lufs`（默认 -14 LUFS）归一化；不要自行在工程里重复归一化。

## 六、本地 ComfyUI / Diffusers

- **ComfyUI 示例工作流**（`config/comfyui-music3.api.json`）：使用 INT8 扩散模型 `minimax_music3_dit_int8_convrot.safetensors`、INT8 文本编码器 `minimax_music3_text_encoder_pruned_int8_convrot.safetensors`、DAV VAE，以及 `VAEDecodeAudioTiled`（`tile_size: 1536`、`overlap: 64`）。适配器 `scripts/adapters/comfyui-music3.mjs` 只允许 `.wav` 输出，`SaveAudio` 只接受 `.flac/.wav` 且 `type: output`；最长 300 秒（取全片定稿镜头合计时长）。`--server` 只允许本机回环地址，提交 `/prompt` 后轮询 `/history/<id>`。
- **低显存**：报告机器为单卡 RTX 4060 8GB，建议 INT8 扩散 + INT8 文本编码器 + 分块 VAE 解码。本仓库示例工作流已带 `VAEDecodeAudioTiled`，但 8GB 下其他阶段仍可能爆显存，分块解码也可能出现拼接杂音；这两点均未实测，需在目标机器上以小样确认。
- **Diffusers**：`scripts/adapters/diffusers-music3.py` 按 `vramProfile` 选择 `full_24g`（≥24GB）、`cpu_offload_22g`（≥22GB）或 `stream_8g`（`enable_group_offload` + 流式 offload），输出 32kHz WAV。当前只传 `prompt` 与 `lyrics`，**未猜加 `max_duration`、seed 等官方未核对的 pipeline 参数**。
- **配置**：`tools.local_comfyui` 与 `tools.local_diffusers` 的 args 预留 `--prompt`、`--lyrics`、`--output` 等变量；`node scripts/smoke-local-config.mjs` 会对已配置的适配器执行 `--dry-run`（使用非空 `[Instrumental]` 占位）。
- `local_sglang` 仍只发送 `model`、`input`（Caption）、`response_format: "wav"`，未验证其是否支持歌词字段，因此不传歌词。

## 七、脚本字段、引擎规则与请求指纹

- 剧本 `post_production.audio_tracks[]`（`kind: bgm`）支持 `caption`、`lyrics`、`is_instrumental`；`voiceover`、`sfx` 轨使用这些字段会在导入时报错。`script.md` 会显示 `配乐形式`、`配乐描述`、`歌词`；禁词扫描覆盖 `description`、`caption` 与 `lyrics`。
- 平台请求：非纯音乐发送 `lyrics` 与 `is_instrumental: false`；纯音乐不发送 `lyrics`。`audio_setting` 默认 `{ sample_rate: minimax.music.sampleRate, bitrate: 256000, format: "wav" }`，可用单次请求 `audio_setting` 覆盖（官方 sample_rate：16000/24000/32000/44100；bitrate：32000/64000/128000/256000；format：mp3/wav/pcm）。`output_format` 默认 `hex`（可选 `url`，链接 24 小时有效）。
- 宿主工单：`request` 包含 `model`、`prompt`（Caption）、`instrumental`、`duration`，非纯音乐时附 `lyrics`；工单上下文提供 `musicGuide`。若宿主只返回音频文件，导入路径会转换为 48kHz WAV 并删除旧的请求指纹。
- **缓存失效**：平台或宿主本地生成成功后写入 `assets/audio/r<revision>/bgm-request.json`（含 SHA-256 指纹、模式、模型、Caption、歌词、生效的 instrumental、时长与音频参数）。改 Caption、歌词、时长、模型、采样率、vramProfile 或 `localFile`（含文件大小/修改时间）后指纹变化，引擎重新请求/渲染并覆盖旧音频与 receipt；旧版没有 sidecar 的 `bgm.wav` 按原行为复用并补写指纹。若同时上报 `HUMAN_DOC_EDIT_DETECTED`，先同步 `script.md` 再生成。
- 平台错误码：`INVALID_MUSIC_REQUEST`（长度/必填/Speech 标记违规）、`MUSIC_LYRICS_REQUIRED`（非纯音乐缺歌词）、`MUSIC_INSTRUMENTAL_CONFLICT`（多轨显式值冲突）、`MUSIC_LYRICS_CONFLICT`（纯音乐带歌词）。

## 八、小样与交付验证清单

报告未做同声线/种子/歌词固定只换 Skill 的对照，也未给社区项目听感排名；本仓库建议按以下清单做人工小样：

1. **Captions**：同一歌词与时长下，只改 Caption 的 `Arrangement`，确认段落变化可听出；再固定 Caption 只改歌词，确认演唱内容正确。
2. **纯音乐**：确认无哼唱、无采样人声、无突然截断；旁白段是否让出中频。
3. **人声**：核对歌词发音、段落标签是否被唱出（标签不应读出来）、是否有 Speech 停顿/语气标记残留。
4. **时间线**：核对 30fps 卡点无累计漂移；片尾音乐完整收束，混音后对白清晰。
5. **交付记录**：记录模型、Caption、歌词、seed（本地）、候选版本与重做次数；母带保留无损 WAV。测试模拟只证明引擎与工单逻辑，不证明某个账号、本地显存或听感已实测。

## 九、官方 `music-caption-rewriter` 曲风路由与约束优先级（静态吸收）

依据 `MiniMax-AI/MiniMax-Music3` 官方 `skills/music-caption-rewriter`（`SKILL.md` + `references/genre-router.md`），写精准三段式 Caption 时遵循以下规则（无需安装 1,000 份模板包）：

1. **五级约束优先级**：① 用户显式要求与排除项 > ② 歌词段落标签的局部指令 > ③ Caption 强暗示 > ④ 曲风参考特征 > ⑤ 保守默认。绝不静默反转用户指定的纯音乐/人声、音色性别、速度限制或禁用的乐器。
2. **反编造与反复述纪律**：
   - **严禁在 Caption 里引述、改写或总结歌词正文**（歌词仅用来判断整体情绪张力，可执行指令只看 `[Verse]` 等方括号标签）。
   - 未明确要求时，**不编造精确 BPM、调号（key/scale）或孤立技术参数**，用速度区间或定性拍感即可。
   - **纯音乐的 `Vocal Details` 必须写清“由哪种主奏乐器或音色承担主旋律”**（例如独奏钢琴、柔和合成器主音或大提琴），而不只写一句“无人声”。
   - **`Arrangement` 写成按段落推进的时间线**（约 250–450 英文词，逐段写明乐器进入、演变、转折与撤出），不要写成静态器材清单。
3. **18 类曲风渐进路由速查**（先看主曲风、律动与配器，不要单凭 `cinematic / emotional / epic / dark / 燃` 等情绪修饰词误判曲风；融合风格采用“1 主族 + 至多 1 辅族”）：
   - 华语/东亚：`east-asian-modern`（电音/R&B/摇滚现代编曲）、`east-asian-ballad-heritage`（抒情/原声/国风流行）
   - 律动/人声：`modern-rnb-neo-soul`、`soul-blues-gospel`、`hip-hop-rap`、`jazz-swing-big-band`、`traditional-vocal-stage`
   - 影视/情绪：`cinematic-pop-ballad`（影视人声歌）、`cinematic-orchestral-epic`（仅当交响/预告片配乐为主体时）
   - 电子/舞曲：`electronic-synth-ambient-pop`（合成器/氛围流行）、`dance-pop-disco-funk`（迪斯科/放克律动）、`club-edm-house-trance`（俱乐部 Drop/House/Techno）
   - 摇滚/民谣/原声：`pop-alternative-rock`、`metal-heavy-rock`、`contemporary-folk-acoustic`、`roots-traditional-global`（凯尔特/中国传统民族乐器为主）、`country-americana`、`general-pop-ballad`（仅无明确曲风线索时兜底）

## 十、在本仓库中的落点

| 位置 | 内容 |
| --- | --- |
| `src/schemas/script.ts` | `audio_tracks[]` 的 `caption` / `lyrics` / `is_instrumental` 与仅限 bgm 的校验 |
| `src/schemas/providers.ts` | `music.sampleRate` 限定 16000/24000/32000/44100；保留 `isInstrumental` 默认 `true` |
| `src/guards/music.ts` | `buildMusicCaption`、`hasMusicCaptionSections`、`musicRequestIssues`、`musicLyricsIssues`、`musicRequestFingerprint` 与官方常量 |
| `src/minimax/http-client.ts` | `music()` 尊重 `isInstrumental`/`sampleRate`/单次 `audio_setting` 覆盖；纯音乐移除 `lyrics`；提交前校验 |
| `src/engine/audio-workers.ts` | `musicSpec` 合并 bgm 轨与生效模式；`bgm-request.json` 指纹失效重生成；本地适配器传 `lyrics` 占位与合计时长 |
| `src/engine/host-work.ts` | 宿主音乐工单 `musicGuide` 与 `request` 的 `prompt/lyrics/instrumental/duration` |
| `src/engine/orchestrator.ts` | 剧本类工单与 `master_composition` 上下文提供 `musicGuide` |
| `src/init-stage/doc-renderer.ts`、`plan-audit.ts` | 导演稿显示配乐字段；禁词扫描覆盖 Caption/歌词 |
| `scripts/adapters/comfyui-music3.mjs` | 识别已有三段 Caption 不二次包裹；按纯音乐/人声切换 Vocal Details；透传 `--lyrics` |
| `config/providers.example.yaml`、`scripts/smoke-local-config.mjs` | `sampleRate`、渠道注释、本地 args 的 `{{lyrics}}` 与 dry-run 字段 |
| 本指南 | 制作、曲风路由、渠道边界、时间线与验收清单 |

## 十一、未采纳

- 不整包安装 `music-caption-rewriter` 的 1,000 份离线模板文件或社区提示词仓库（如 `Cicaba/minimax-m3-prompts`）；仅吸收其 18 类曲风路由、五级约束优先级与三段式写词纪律。
- 不接入 `mmx music generate`（当前 mmx 无此命令）、`music-2.6-free`（已停服）或 `music-cover` 覆盖模型（需要参考音频，不在本次范围）。
- 不自动调用付费音乐接口；平台 `music-3.0` 仅用于历史已付费账号或明确配置的独立平台模式。
- 不给 `diffusers-music3.py` 猜加 `max_duration`、seed 等参数；不对 8GB 显存能否跑通、分块解码听感或社区写词效果作未实测承诺。
