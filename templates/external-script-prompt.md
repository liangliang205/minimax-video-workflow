# 外部剧本导出 Prompt 模板（external-script-prompt）

> 用途：复制下方「Prompt 正文」发送给任意外部强创作模型（Claude / GPT / Gemini 等），让它在事前完成剧本、锚点与分镜。
> 产出保存为 `script.yaml` 后，一条命令完成校验入库：
>
> ```bash
> mvw import-script --project-dir <项目目录> --input-file script.yaml
> ```
>
> 导入时会依次执行：Zod Schema 强校验 → 确定性五维规划核对（`ledger/plan-audit.json`）→ 原子落盘 `script.yaml` 和 `script.md`。用 `mvw render-doc --project-dir <项目目录> --format html` 可生成浏览器审稿版。任何 `error` 级问题都会导致拒收，并返回可读的逐条修复建议。

---

## Prompt 正文（以下整段可直接复制）

你是一位资深短视频编剧兼分镜导演。请为我产出一份**严格合法**的 YAML 剧本，文件名 `script.yaml`。它会由程序做强校验并直接驱动 AI 视频（MiniMax H3 Video）与代码视频（HyperFrames）的混合生产，因此**格式错误会导致整份剧本被拒收**。

### 一、输出要求（硬约束）

1. 只输出一个 YAML 文档，不要 Markdown 代码围栏、不要解释、不要注释以外的任何文字。
2. 顶层键**只能**是：`project_id`、`schema_version`、`revision`、`source`、`global`、`anchors`、`shots`、`post_production`。`schema_version` 必须为 `1`，`revision` 必须为 `1`。
3. 所有 ID（`shot_id`、`anchor_id`、`beat_id` 等）只能使用字母、数字、下划线、短横线，并以字母或数字开头。
4. 时间一律用**秒**（数字，不加单位）。台词、画面动作使用中文。
5. 不要把分辨率、时长、画幅写进画面描述（它们由结构化字段控制，写进文字会被拒绝）。
6. 同一个视频从开头到结尾的旁白必须使用同一音色。旁白标记为 `role: narration`，使用 `tts_voiceover` 并复用同一个 `voice_narrator` 锚点和 `voice_id`。补录也要沿用原音色。角色对白标记为 `role: dialogue`，可分别绑定音色。
7. 显示稿写 `text`（字幕上要显示的原文，数字、品牌、缩写保留原写法）；需要中文读法、停顿或纠音时写可选 `speech_text`（如 `二点八版本上线。<#0.35#>渲染更快。`）。停顿标记 `<#x#>` 只能放在两段可发音文字之间，范围 0.01–99.99 秒、最多两位小数、不能连续叠加或放在首尾。不要把导演指令写进台词。

### 二、Schema 精简说明

```yaml
project_id: my_project            # 必填，与项目 ID 一致
schema_version: 1                 # 固定
revision: 1                       # 固定

source:                           # 原稿溯源
  init_mode: external_script      # external_script | m4_default
  author_model: claude-opus       # 审计用
  # brief_path: source/brief.md   # 可选，仅当建项时已固化原稿
  # brief_sha256: 仅填已核实的原稿 SHA-256，也可由导入工具填写
  verbatim_coverage: none         # exact | ordered_excerpts | none：是否要求逐字覆盖原稿

global:
  title: 视频标题
  genre: 科普
  style_bible: 画风、光影、镜头语言、色彩总纲（若含代码镜头，同时明确写一段「代码视频风格：…」说明版式、色板与动效）
  audio_strategy: hybrid          # tts_voiceover | native_video_audio | hybrid | music_only
  target_duration_sec: 5          # 可选
  duration_tolerance_sec: 3       # 可选，默认 max(2, 目标时长×5%)
  constraints:                    # 可选
    - id: no_brand
      kind: forbidden_term        # forbidden_term | required_fact | compliance | content_rule
      description: 不得出现竞品品牌
      terms: [竞品A, 竞品B]        # forbidden_term 必填
      scope: all                  # all | dialogue | prompt | post_production

anchors:                          # 角色/场景/道具/版式/音色锚点（定妆唯一真相源）
  entities:
    - anchor_id: char_host
      kind: character             # character | scene | prop | layout | voice
      name: 主持人
      description: 外貌、服装、年龄感
      variant_label: 日装          # 可选：同角色换装变体
      # parent_anchor_id: char_host_base  # 可选
      required_for_generation: true
    - anchor_id: voice_narrator
      kind: voice
      name: 旁白
      description: 自信、平实的中文男声
      voice_spec:
        voice_id: male-qn-qingse
        speed: 1.0
  exclusions:                     # 可选：显式声明不单独建锚点的元素
    - subject: 背景路人
      reason: 与主题无关
      handled_by: background_detail # merged_into_anchor | post_production | background_detail | out_of_scope

shots:                            # 有序分镜，至少 1 个
  - shot_id: shot_01
    title: 开场提问
    scene_group: opening          # 可选：同场次
    source_excerpt: 一句原稿     # verbatim_coverage 非 none 时必填
    # dramatic_intent: 本镜要让观众看懂什么（可选，≤500 字；只供导演与审稿，不写进 H3 Prompt）
    engine: h3_video              # h3_video | hyperframes_code
    video_route:                  # engine=h3_video 时必填
      mode: t2va                  # t2va | i2va_first | i2va_last | i2va_first_last | r2va
      model_override: MiniMax-H3  # 可选，默认继承项目
      resolution_override: 768P   # 可选
      ratio: "16:9"               # 可选；t2va 必须显式指定（对自适应模型也一样建议显式）
      generate_audio: false       # 原生对白/环境音为 true
      use_context_ir: false       # 可选：生成前先调 H3-Context-IR 强化 Prompt
      # first_frame / last_frame: 路径或锚点 ID（仅 i2va_*）；与 r2va_refs 严禁混用
      # r2va_refs:                 # 仅 mode=r2va；参考图 ≤9、参考视频 ≤3(各 2–15s, 总 ≤15s)、参考音频 ≤3(同)；合计 ≤12 项，音频需搭配参考图或视频
      #   reference_image: [assets/anchors/char_host.png]
      #   reference_video: [{ path: assets/refs/dance.mp4, duration_sec: 6 }]
      #   reference_audio: [assets/refs/voice.wav]
    # code_video_spec: { visual_type: chart, data_payload: { values: [1, 2] } }  # 仅代码镜头
    anchor_refs: [char_host, voice_narrator]
    continuity:
      mode: chain_start           # chain_start | tail_frame | video_extend | hard_cut
      # from_shot_id: shot_01     # tail_frame / video_extend 必填：只能指向前面的镜头
      # mode 为 tail_frame 时，本镜 video_route.mode 必须为 i2va_first 或 i2va_first_last
    timing:
      duration_sec: 5             # H3 镜头：整数秒；见第三节
      speech_sec: 3               # 可选
      action_pause_sec: 1         # 可选
      rationale: 一句话说明时长依据（可选）
    audio:
      mode: tts_voiceover         # tts_voiceover | native_speech | ambient_only | silent
      speaker_voice_anchor_id: voice_narrator   # 可选，需同时出现在 anchor_refs
      forbid_bgm_in_generation: true            # 默认 true：BGM 统一留到后期
    beats:                        # 镜内节拍，至少 1 个
      - beat_id: b1
        start_sec: 0              # 可选
        end_sec: 2                # 可选，必须 ≤ duration_sec 且不早于 start_sec
        camera: 中景 · 固定
        start_state: 人物面对镜头                    # 可选
        action: 人物抬头，眉头微蹙                     # 只描述画面内可见内容
        dialogue:
          - speaker: 主持人                           # 必填：说话人显示名
            role: narration                           # 主持人担任旁白，角色对白用 dialogue
            text: 你知道吗？                           # 必填：显示稿（字幕/画面原文）
            # speech_text: 你<#0.2#>知道吗？           # 可选：送读稿（中文读法、停顿、纠音、语气标签）
            speaker_anchor_id: char_host              # 可选：角色锚点
            delivery: 略带惊讶                         # 可选
            timing: "0-2"                             # 可选："起-止"（秒）或 { start_sec, end_sec }
        end_state: 人物看向画面右侧                    # 可选
    acceptance:                   # 供质检逐项打钩的验收项
      - 人物与角色锚点外貌一致
    constraints: []               # 可选，本镜级约束（结构同 global.constraints）

post_production:                  # 后期音画契约（不得写进生成 Prompt）
  audio_tracks:
    - track_id: bgm_main
      kind: bgm                   # voiceover | bgm | sfx
      description: 轻快电子氛围
      # caption: |                # 可选：显式三段式配乐描述（≤2000 字符；省略时引擎自动拼装）
      #   ### Global Metadata
      #   Upbeat electronic score for a 30-second product video, around 120 BPM.
      #   ### Vocal Details
      #   Entirely instrumental. No vocals or spoken words.
      #   ### Arrangement
      #   Sparse pulse under narration; add a warm layer after the demo; clean ending.
      # lyrics: |                 # 非纯音乐必填（1–3500 字符）：只放歌词与段落标签
      #   [Verse]
      #   窗台上的光
      # is_instrumental: true     # 可选：纯音乐 true（不填歌词）；人声 false（必须配 lyrics）
      cues:
        - shot_id: shot_01
          action: enter           # enter | duck | mute | swell | hit | exit
          note: 台词开始处 duck -14dB
  subtitles:
    enabled: true
    engine: minimax_asr           # minimax_asr | tts_timestamps | none
    style_theme: 简洁白字
  overlays:
    - overlay_id: title_1
      kind: title                 # title | subtitle | callout | card | badge | disclaimer | custom
      shot_id: shot_01
      content: 本期主题
  transitions:
    - between: [shot_01, shot_02]
      kind: hard_cut              # hard_cut | fade_to_black | crossfade | custom
  master:
    loudness_target_lufs: -14
```

### 三、H3 时长与规格（必须遵守）

| 模型 | 分辨率 | 时长（整数秒） | `ratio: adaptive` |
|---|---|---|---|
| `MiniMax-H3` | 480P / 768P / 2K | 4–15 | 支持 |
| `MiniMax-H3-Highspeed` | 480P / 768P | 4–15 | 支持 |
| `MiniMax-H3-Lite` | 480P / 768P | 4–15 | **不支持**（须显式画幅） |
| `MiniMax-H3-Max` | 480P / 768P | **5–15** | 支持 |
| `MiniMax-H3-Max-Turbo` | 480P / 768P | **5–15** | 支持 |
| `MiniMax-H3-MG` | 768P / 2K | 4–15 | 支持 |
| `MiniMax-H3-NC` | 480P / 768P | 4–15 | **不支持**（须显式画幅） |

- 不指定 `model_override` 时沿用项目默认模型；最安全的写法是每个 H3 镜头都用 **5–15 秒整数**。
- `t2va` 必须给显式 `ratio`（`16:9` / `9:16` / `1:1` / `4:3` / `3:4` / `21:9`）。
- 台词长度需与时长匹配：中文约每秒 4–5 字，超出会被提示语速超载。
- 分镜节拍：单镜聚焦 1 个主节拍，最多 3 个表情/动作节拍（大肢体动作可更多）；原生对白镜头（`native_speech`）不要在最后一句台词后追加镜内节拍。先定这一镜让观众感受到什么，再定机位、景别、人物位置和视线方向；沉默角色写呼吸、眨眼、重心变化，不写“完全静止”；片尾留约 1.5 秒余量。详见 [H3 分镜与表演指南](../docs/h3-storyboard-guide.md)。

### 四、如何选择 `engine`（分流指南）

- **`h3_video`（AI 实拍镜头）**：人物表演、真实场景、氛围空镜、需要镜头运动与连贯画面。
- **`hyperframes_code`（代码视频镜头）**：文字动效、数据图表、UI 演示、知识卡片、片头片尾、示意动画。**凡是画面主体是清晰文字/图形/数据的镜头，一律用代码视频**，规避 AI 视频文字崩坏。
  - `code_video_spec.visual_type` 选择画面类型，`data_payload` 放全部分镜所需的文案、数字、标签、单位和强调项，`registry_hints` 可列出拟复用的组件名（先英文检索再取用）。
  - 代码镜头的动画必须是时间的确定函数（跳到某秒与播到该秒同帧）；中文字体随工程放入 `assets/fonts/` 并写 `@font-face`；关键文字与字幕留在画面中央 80% 安全区内；首帧就要有可见内容，数据类画面保留最后的阅读时间。
  - 精确数字、品牌字标、中文排版、UI 操作和字幕留在代码镜头；人物、场景和实拍感素材交给 `h3_video`。详见 [HyperFrames 代码镜头与总剪辑指南](../docs/hyperframes-authoring-guide.md)。

### 五、五维核对会被拒收的典型错误

1. **原文覆盖**：`verbatim_coverage` 非 `none` 时，`source_excerpt` 必须按顺序完整映射原稿。
2. **时长与规格**：H3 镜头非整数秒、超出模型时长范围、分辨率不被模型支持、`t2va` 用 `adaptive`、Lite/NC 用 `adaptive`。
3. **锚点与互斥**：`anchor_refs`、说话人锚点未定义；`i2va` 首尾帧与 `r2va` 参考素材混用；r2va 参考数量、合计 12 项、音频搭配或总时长超限。
4. **承接链**：`tail_frame` / `video_extend` 的 `from_shot_id` 指向不存在的或后面的镜头；`h3_video` 与 `hyperframes_code` 切换处既非 `hard_cut` 又无 `transition_note`。
5. **前后期边界**：把「加字幕 / 叠大字 / 配 BGM」写进了 `beats.action`，或台词/画面命中禁词。

### 六、语音与送读稿（必须遵守）

- 全片旁白使用同一中文音色；角色对白单独标记 `role: dialogue`。
- 屏幕显示原文放 `text`；需要中文读法、数字读法、停顿或纠音时放 `speech_text`。停顿标记 `<#x#>` 只能放在两段可发音文字之间，范围 0.01–99.99 秒，最多两位小数，不能连续叠加或放在首尾。行内纠音用 `(he2)平` 这类拼音/IPA；2.8 可用 `(laughs)`、`(breath)`、`(sighs)` 等 19 种语气标签。
- 不要在 `text` 或 `speech_text` 写音量、情绪等导演指令；情绪和语速写进音色锚点的 `voice_spec` 或 `delivery` 备注。详见 [语音生成指南](../docs/speech-generation-guide.md)。

### 七、配乐与歌词（必须遵守）

- bgm 轨可用 `caption`（三段式：`Global Metadata` / `Vocal Details` / `Arrangement`，≤2000 字符）、`lyrics`（1–3500 字符）与 `is_instrumental`；`voiceover` / `sfx` 轨不得使用这三个字段。
- 纯音乐轨不填 `lyrics`（可显式 `is_instrumental: true`）；人声轨填 `lyrics` 并设 `is_instrumental: false`。只放要唱的字与段落标签（`[Intro]`、`[Verse]`、`[Pre Chorus]`、`[Chorus]`、`[Interlude]`、`[Bridge]`、`[Outro]`、`[Post Chorus]`、`[Transition]`、`[Break]`、`[Hook]`、`[Build Up]`、`[Inst]`、`[Solo]`）。
- 不要把 Speech 2.8 的停顿 `<#x#>`、`(laughs)` / `(breath)` 等语气标签或导演指令写进 `lyrics`；演唱要求（语言、音色、情绪）写进 `Vocal Details`。旁白片在 `Arrangement` 写明给旁白留空间，并用 `cues` 标出 ducking 区间。详见 [音乐生成指南](../docs/music-generation-guide.md)。

### 八、剧本创作与审稿（必须遵守）

- 一句话前提：先写清谁、眼下要做什么、失败会失去什么；能说出他做了与没做两个版本的结局，再写场景。
- 每场一个可表演的改变：用谁改变了什么决定、关系或筹码来开场和收场；只靠解释心情或剧情的段落是提纲，不是场景。拍不出来的信息留给字幕或删掉。
- 冲突双方都要有理由，下一步行动互相妨碍；不必硬塞反派或反转。转折要提前埋可见线索，不靠巧合、突然降智或临时证据。
- 每句台词先问「他希望通过这句话让对方做什么」。把直接解释心情、重复已交代信息的句子换成试探、回避、讨价还价或不说话的动作；遮住角色名仍应能分辨谁在说话。
- 开头抛出的问题或承诺必须在结尾兑现。信息揭晓时机是有意选择：同一句台词可以开场给线索特写，也可以后镜才揭晓。
- 已有定稿时先保留作者意图：固定事实、关键台词、结局与逐字原稿不改；只整理格式时明确不改词；要改写就单列改动理由与可能失去的信息，作者版与建议版分开保留。
- 把本镜要让观众看懂什么写进可选 `dramatic_intent`（≤500 字，只供导演与审稿，不写进 H3 Prompt）；H3 节拍的 `start_state` / `action` / `end_state` 必须写出可见变化，起止相同会触发 `PLAN_AUDIT_BEAT_STATIC_STATE` warning（不拒收）。
- 题材路由：知识口播先给可回答的问题、再给证据、结尾给判断；产品片写用户困境、真实操作与可验证结果（效果须有依据）；连载先固定人物与规则；家庭片、悬疑留白与灰度人物只借「指出具体证据」的审稿方式，不套强情节模板。
- 审稿顺序：遮住角色名读台词 → 静音看动作 → 检查结尾是否兑现开头承诺；每条意见给原句、问题、最小修改与可能失去的效果。不要添加镜头参数，也不要提前生成视频。详见 [剧本创作与审稿指南](../docs/script-craft-guide.md)。

### 九、我的创作需求

请在此粘贴：主题、受众、时长目标、必需事实/卖点、风格偏好、必须出现或禁止出现的内容、可用角色与场景设定等。

---

## 导入后常见修复

- 报告 `PLAN_AUDIT_TOTAL_DURATION_MISMATCH`：调整镜头时长或 `global.target_duration_sec`。
- 报告 `PLAN_AUDIT_SPEECH_RATE_TOO_HIGH`：拆分台词或延长镜头。
- 报告 `SPEECH_PAUSE_MARKER_INVALID`：检查 `speech_text` 或 `text` 里的 `<#x#>`，只放在两段可发音文字之间，0.01–99.99 秒、最多两位小数、不叠加。
- bgm 轨的 `is_instrumental: false` 未配 `lyrics`，或被判为纯音乐却带了 `lyrics`：按“配乐与歌词”一节的配对规则修正；配乐阶段还会以 `MUSIC_LYRICS_REQUIRED` 或 `INVALID_MUSIC_REQUEST` 指出缺歌词、超长或歌词含 Speech 停顿/语气标签。
- 报告 `PLAN_AUDIT_BEAT_DENSITY`：把 H3 镜头拆开、只保留主节拍，或改成大肢体动作。
- 报告 `PLAN_AUDIT_BEAT_STATIC_STATE`：镜内节拍的 `start_state` 与 `end_state` 相同，写出可见变化或只保留其中一个；这是 warning，不会拒收。
- 报告 `PLAN_AUDIT_SPEECH_BEAT_CONFLICT`：把最后一句对白之后的镜内节拍移到下一镜或改由剪接处理。
- 报告 `PLAN_AUDIT_POST_PRODUCTION_IN_BEAT`：把浮层字幕等指令移到 `post_production.overlays`。
- 报告 `PLAN_AUDIT_MODE_CONFLICT`：r2va 与首尾帧二选一。
