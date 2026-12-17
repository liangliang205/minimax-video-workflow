# 视频制作初始阶段规范（Init Stage Spec · v0.1）

> **术语定义**：在 `minimax_video_workflow` 中，正式进入生图/生视频之前的全部创作与规划工作——包括 **创意简报、剧本正文、实体锚点（角色/场景/道具/音色）、分镜与镜内节拍、镜头生成路由、后期音画约定**——统称为 **「视频制作初始阶段（Init Stage）」**。

---

## 1. 核心目标：创作与实现解耦

MiniMax M4 具备极强的多模态理解、工程编排与前端代码视频能力，但长剧情/强创意/文学性剧本往往由外部顶级创作模型（如 Claude / GPT / Gemini 等）或人类导演提前打磨。

因此，初始阶段采用 **「统一契约、双入口接入」** 设计：

| 模式 | 触发方式 | 适用场景 | 初始阶段流程 |
|---|---|---|---|
| **`external_script`（外置剧本注入·推荐）** | `mvw_project_init` 传入 `script` 或后续调用 `mvw_import_script` | 已有外部模型或导演写好的结构化剧本/分镜 | 固化 `source/brief.md` → 校验导入 `script.yaml` → 自动跑五维核对 → 人工快速复核拍板 → 直接进入定妆阶段 |
| **`m4_default`（M4 默认生成）** | 未传入外部剧本 | 快速出片、科普解说、产品演示、简单短片 | 固化 `source/brief.md` → M4 按工单产出 `script.yaml`（剧本+锚点+分镜）→ 自动跑五维核对 → 人工拍板 |

> **关键约束**：无论来自外部模型还是 M4，最终都必须收敛为**唯一权威剧本 `script.yaml`**，并通过同一套确定性**五维规划核对（`ledger/plan-audit.json`）**，否则引擎拒绝进入下一阶段。

---

## 2. 初始阶段产物目录与「人机双视图」契约

为同时兼顾 **机器强校验的唯一性** 与 **人类导演高频阅读/修改体验**，初始阶段采用 **人机双视图 + 脏检查同步闸门（Twin-View with Dirty-Check Sync）**：

```text
<projectDir>/
├─ project.yaml              # 工程配置：画幅、可选默认分辨率(480P/768P/2K)、可选预算帽、MMX & 本地工具 Profile
├─ source/
│  └─ brief.md               # 可选，不可变原始创意/外部原稿快照（记录 sha256，禁止事后篡改）
├─ script.yaml               # 机器唯一权威真相源（schema_version: 1，驱动状态机与付费执行）
├─ script.md                 # 人类导演分镜稿（符合编剧/导演阅读习惯，支持直接阅读、修改与批注）
├─ script.preview.html       # 可选（按需 `mvw render-doc --format html` 生成，方便浏览器审稿）
└─ ledger/
   └─ plan-audit.json        # 确定性五维规划核对报告
```

### 2.1 `script.md` 人类阅读排版规范
`script.md` 由 `script.yaml` 确定性生成，严格面向人类导演阅读习惯，包含 5 个清晰分区：
1. **项目概览卡片**：标题、画幅/分辨率（未设置时显示「生成时选择」）、目标总时长 vs 当前汇总时长、来源模式（外部导入/M4）与当前版本号 `revision`。
2. **视觉与音频总纲**：画风圣经（`style_bible`）、音频策略、全局禁词/合规红线。
3. **实体锚点一览表**：按 `角色 / 场景 / 道具 / 音色` 分组表格展示（含外貌/音色描述与是否需定妆）。
4. **分镜脚本（逐镜卡片）**：按场次与镜号顺序展开，每镜清晰列出：
   - 头部标签：`[镜号]`、`引擎（H3视频 / HyperFrames代码）`、`模式（t2va/i2va/r2va）`、`时长`、`承接关系`、`引用锚点`；
   - **镜内节拍表**：时间段、景别/运镜、画面动作、台词/旁白（标明说话人）；
   - **验收清单**：Checkbox 列表（供审片打钩）。
5. **后期音画表**：配音轨、BGM 情绪与避让点、ASR 字幕策略、后期叠字/浮层清单。

### 2.2 人类直接修改 `script.md` 的双向同步机制（防覆盖、防漂移）
- **基准指纹记录**：每次生成/更新 `script.yaml` 时，引擎同步原子写入 `script.md`，并在 `ledger/state.json` 记录 `humanDocSha256`。
- **脏检查拦截（`HUMAN_DOC_EDIT_DETECTED`）**：人类导演可在任意编辑器（VS Code / Typora / Obsidian）直接修改 `script.md` 的台词、动作、时长，或写入 `<!-- 修改意见：... -->` 批注。下次执行 `mvw_next` / `mvw_run_workers` 时，引擎自动校验 `script.md` 当前 `sha256`：
  - 若与 `humanDocSha256` 一致：无改动，正常推进；
  - 若不一致：**严禁静默覆盖人类改动，也不允许带着漂移继续生视频**。引擎自动暂停并派发 `script_sync_from_md` 工单（附带与上次渲染版本的精确 diff），由 M4 将人类改动精准回写 `script.yaml`（升 `revision`）→ 重跑五维核对 → 重新渲染干净的 `script.md` 并更新 `humanDocSha256` → 自动 `git commit`。
- **口头修改等价同步**：若人类直接在对话中提出修改意见，同样走 `script_sync` 更新 `script.yaml` 并原子刷新 `script.md`，始终保证二者 100% 一致。

---

## 3. 唯一剧本 Schema（`script.yaml` · 5 大模块）

沿用并升级 VAO Canonical Script Schema，新增 **MiniMax 混合镜头路由（`h3_video` vs `hyperframes_code`）** 与 **音色锚点绑定**：

### 模块 1：`source`（原稿溯源与导入模式）
- `init_mode`: `'external_script' | 'm4_default'`
- `author_model`: 可选字符串（记录外部创作模型，如 `claude-opus` / `human` / `minimax-m4`，仅审计用）
- `brief_path` / `brief_sha256`: 指向不可变 `source/brief.md`
- `verbatim_coverage`: `'exact' | 'ordered_excerpts' | 'none'`（是否要求逐字覆盖原稿旁白/台词）

### 模块 2：`global`（全局创作契约）
- `title` / `genre` / `style_bible`: 视觉画风、光影、镜头语言与色彩总纲；若项目包含 `hyperframes_code` 代码镜头，应在 `style_bible` 中显式写出独立的 `代码视频风格` 说明（实际版式、色板、字阶与动效口径），供工作台直接读取展示
- `audio_strategy`: `'tts_voiceover' | 'native_video_audio' | 'hybrid' | 'music_only'`
- `target_duration_sec` / `duration_tolerance_sec`
- `constraints[]`: 全局禁词（`forbidden_term`）、必含事实（`required_fact`）、合规红线（`compliance`）

### 模块 3：`anchors`（实体锚点定义——定妆与声音唯一真相源）
- `entities[]`:
  - `anchor_id`: 唯一标识（如 `char_host`、`scene_lab`、`prop_chip`、`voice_narrator`）
  - `kind`: `'character' | 'scene' | 'prop' | 'layout' | 'voice'`
  - `name` / `description`: 视觉外貌或声音特质描述
  - `parent_anchor_id` / `variant_label`: 支持同角色换装/同场景日夜变体
  - `required_for_generation`: `boolean`（是否必须在阶段 2 先生成定妆图或绑定音色；实拍/美术可复用场景建议生成场景参考图 `assets/anchors/scene_*.jpg|png`，配音角色建议先产出 3–6 秒音色参考试听样音 `assets/anchors/voice_*.wav|mp3` 或 `assets/audio/voice_ref_*.wav|mp3` 供导演在 MiniReel 先行确认）
  - `voice_spec`（当 `kind === 'voice'` 时生效）：语速、情绪基调、目标 MiniMax 音色 ID 或克隆样本说明
- `exclusions[]`: 显式声明不单独建锚点的元素及处理方式（如合并进场景、留给后期叠字）

### 模块 4：`shots[]`（有序分镜、镜内节拍与双轨路由）
每个分镜 `shot` 包含：
- `shot_id` / `title` / `scene_group` / `source_excerpt`
- `dramatic_intent`（可选，1–500 字符）：本镜要让观众看懂什么，只供导演与审稿，不写入 H3 Prompt，也不是 API 参数；会渲染到 `script.md` 与 `script.preview.html`，旧剧本可缺省。详见 [剧本创作与审稿指南](script-craft-guide.md)。
- **`engine`**: **`'h3_video' | 'hyperframes_code'`**（决定本镜走 H3 AI 视频还是 M4 编写的 HyperFrames 代码视频）
- **`video_route`**（当 `engine === 'h3_video'` 时必填，严格对齐官方 `/v2/video_generation`）：
  - `mode`: **`'t2va' | 'i2va_first' | 'i2va_last' | 'i2va_first_last' | 'r2va'`**
  - `model_override`: 可选，从官方 7 款 H3 系列模型中选（默认继承 `project.yaml`，如 `MiniMax-H3` / `MiniMax-H3-Highspeed`）
  - `resolution_override`: 可选 `'480P' | '768P' | '2K'`（按所选模型能力校验）
  - `generate_audio`: `boolean`（默认按 `shot.audio.mode` 自动推导：原生对白/环境音为 `true`，纯旁白/静音为 `false`）
  - `use_context_ir`: `boolean`（可选，是否先调用 `/v2/h3_context_ir` 深化多模态 Prompt）
  - `r2va_refs`（仅 `mode === 'r2va'` 时允许，与首尾帧**严格互斥**）：`reference_image`（≤ 9）、`reference_video`（≤ 3，总长 ≤ 15s）、`reference_audio`（≤ 3，总长 ≤ 15s，可用于固定角色音色）；三类**合计 ≤ 12 项**，音频必须搭配至少一张参考图或一段参考视频，`video_extend` 续接视频也计入数量
- **`code_video_spec`**（当 `engine === 'hyperframes_code'` 时必填）：
  - `visual_type`: `'chart' | 'ui_demo' | 'kinetic_type' | 'title_card' | 'diagram' | 'custom'`
  - `data_payload`: 图表数据、文案卡片内容、高亮重点（纯数据，不写实现代码）
  - `registry_hints`: 可选 HyperFrames Registry 组件建议（检索与挂载方式见 [HyperFrames 代码镜头与总剪辑指南](hyperframes-authoring-guide.md)）
- `anchor_refs[]`: 本镜引用的锚点 ID（角色/场景/道具/音色）
- `continuity`:
  - `mode`: `'chain_start' | 'tail_frame' | 'video_extend' | 'hard_cut'`
  - `from_shot_id`: 当为 `tail_frame` / `video_extend` 时必填，引擎据此自动抽上一镜实测尾帧；**注意**：当 `continuity.mode === 'tail_frame'` 时，本镜 `video_route.mode` 必须为 `i2va_first` 或 `i2va_first_last`，不能与 `r2va` 冲突
- `timing`:
  - `duration_sec`: 镜头时长（**`MiniMax-H3 / Highspeed / Lite / MG / NC` 硬校验 `4..15` 秒整数；`MiniMax-H3-Max / Max-Turbo` 硬校验 `5..15` 秒整数**；`hyperframes_code` 支持任意精确秒数）
  - `speech_sec` / `action_pause_sec` / `rationale`
- `audio`:
  - `mode`: `'tts_voiceover' | 'native_speech' | 'ambient_only' | 'silent'`
  - `speaker_voice_anchor_id`: 绑定 `kind: 'voice'` 锚点
  - `forbid_bgm_in_generation`: 默认 `true`（生成单镜画面时禁止混入 BGM，统一留到后期）
- `beats[]`（镜内多阶段节拍，至少 1 个）：
  - `beat_id` / `start_sec` / `end_sec` / `camera` / `start_state` / `action` / `dialogue[]` / `end_state`
  - `dialogue[].role` 可显式区分旁白（`narration`）和角色对白（`dialogue`）。旧剧本中，旁白、解说、画外音等说话人按旁白处理。其余未标角色的 TTS 台词默认按旁白处理，已绑定角色锚点的对白除外。
  - `dialogue[].speech_text`（可选）：送读稿，实际发给 TTS 的文本（中文读法、`<#x#>` 停顿、行内纠音或语气标签）；显示、字幕与导演稿仍用 `text`。停顿标记只能放在两段可发音文字之间，范围 0.01–99.99 秒、最多两位小数、不能连续叠加或放在首尾，否则计划核对以 `SPEECH_PAUSE_MARKER_INVALID` 拒收。`script.md` 与 HTML 预览会在台词后显示 `（读法：…）`。
- `acceptance[]`: 本镜视觉与信息验收清单（供阶段 4 M4 多模态截图质检逐项打钩）

**全片旁白音色一致。** 片头、正文、片尾和补录统一使用 `tts_voiceover`，复用同一旁白锚点。情绪与语速可随内容调整。角色对白可保留各自的声音。

剧本审核比较已声明的旁白 `voice_id`，定妆绑定和合成前再比较实际绑定值。即使锚点别名不同，实际音色 ID 也必须一致。台词显式指定的音色优先，其次是镜头的旁白音色，最后才按说话人查找。宿主回交多句旁白时须为每条音频提供实际使用的 `voiceId`，缺失或不符则保留待处理工单。交付前还须试听，确认生成或导入的音频听感一致。

### 模块 5：`post_production`（后期合成契约——严格与单镜生成隔离）
- `audio_tracks[]`: 旁白轨（TTS）、配乐轨（MiniMax BGM；`kind: bgm` 可选 `caption` ≤2000 字符、`lyrics` ≤3500 字符、`is_instrumental`；非纯音乐必须有 `lyrics`，纯音乐不填歌词；Speech 2.8 停顿/语气标签不得入歌词；分段 Cue：`enter / duck / mute / swell / exit`）、音效轨（SFX）
- **配乐约束**：引擎按 bgm 轨自动生成 `Global Metadata / Vocal Details / Arrangement` 三段 Caption（`caption` 可覆盖）；`caption`/`lyrics` 同样接受禁词核对；生成后 `bgm-request.json` 指纹变化会重生成。
- `subtitles`: 是否启用 **MiniMax ASR** 自动对齐、字幕样式主题、避让安全区
- `overlays[]`: 标题条、角标、免责声明、数据浮层（**硬规则：严禁混入 H3 Video 生成 Prompt，统一在 HyperFrames 总剪辑阶段叠加**）
- `master`: 目标响度（默认 `-14 LUFS`）、转场策略、片头片尾规范

---

## 4. 确定性五维规划核对（`ledger/plan-audit.json`）

每次初始化、外部导入（`mvw_import_script`）、M4 提交剧本或 `script_sync` 回写时，引擎自动执行五维硬核对，任一 `error` 级问题即拒收：

1. **原文覆盖核对**：当 `verbatim_coverage !== 'none'` 时，核对 `source/brief.md` 关键段落/台词是否完整映射到 `shots[].source_excerpt` / `dialogue`。
2. **时长与规格核对**：
   - `engine === 'h3_video'` 镜头时长是否落在所选 H3 模型合法整数范围（`4–15s` 或 `5–15s`），且已确定的分辨率与 `ratio` 组合合法（如 `t2va` 禁止 `adaptive`、`Lite/NC` 禁止 `adaptive`、`Highspeed/Lite/Max/NC` 不支持 `2K`）；项目未设置默认分辨率且镜头无 `resolution_override` 时，分辨率在 `video_prompt` 阶段按镜头选择后再校验；
   - 全片总时长是否在 `target_duration_sec ± duration_tolerance_sec` 内；
   - 台词字数与 `duration_sec` 是否存在明显语速超载告警（按剥离停顿/语气标签后的送读稿估算语速，并把 `<#x#>` 停顿秒数计入台词时长）；
   - H3 镜头节拍超过 3 个（`PLAN_AUDIT_BEAT_DENSITY`）或 `native_speech` 镜头在最后一条对白后仍有镜内节拍（`PLAN_AUDIT_SPEECH_BEAT_CONFLICT`）时给出 warning（不拒收），依据见 [H3 分镜与表演指南](h3-storyboard-guide.md)。H3 镜头节拍同时写了相同的 `start_state` 与 `end_state` 时给出 `PLAN_AUDIT_BEAT_STATIC_STATE` warning（不拒收），依据见 [剧本创作与审稿指南](script-craft-guide.md)。
3. **锚点对账、模式互斥与参考容量核对**：
   - 所有 `anchor_refs` 与 `speaker_voice_anchor_id` 是否在 `anchors.entities` 中有定义；
   - **硬互斥检查**：`i2va`（`first_frame / last_frame`）与 `r2va`（`reference_image / reference_video / reference_audio`）严禁混用；
   - `r2va` 单镜参考数量不超上限（图 ≤ 9、视频 ≤ 3 且总长 ≤ 15s、音频 ≤ 3 且总长 ≤ 15s）。
4. **承接链拓扑核对**：
   - `tail_frame` / `video_extend` 的 `from_shot_id` 必须指向前面已出现的镜头且不能成环；
   - `hyperframes_code` 镜头与 `h3_video` 镜头之间的切换边界是否明确声明 `hard_cut` 或转场说明。
5. **前后期边界与红线核对**：
   - 检查单镜 `beats.action` 中是否误混入了「加字幕 / 叠大字 / 配 BGM」等后期指令（提示移入 `post_production`）；
   - 检查全局与分镜 `forbidden_term` 禁词红线（含 `shots[].dramatic_intent` 的 `scope: all` 词语）。

---

## 5. 给外部强模型用的「剧本导出 Prompt 模板」

仓库将在 `templates/external-script-prompt.md` 提供一份标准 Prompt 模板，用户可直接发给任意外部强创作模型：
- 附带 `script.yaml` 精简 Schema 说明 + H3 时长约束（`5–15s`）+ 何时选 `h3_video` vs `hyperframes_code` 的分流指南；
- 要求外部模型直接输出合法 YAML；
- 用户保存后一条命令 `mvw import-script --project-dir <dir> --input-file script.yaml` 即可完成校验入库，零手工搬运。
