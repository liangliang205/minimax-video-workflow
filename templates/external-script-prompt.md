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
  style_bible: 画风、光影、镜头语言、色彩总纲（一段话）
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
    engine: h3_video              # h3_video | hyperframes_code
    video_route:                  # engine=h3_video 时必填
      mode: t2va                  # t2va | i2va_first | i2va_last | i2va_first_last | r2va
      model_override: MiniMax-H3  # 可选，默认继承项目
      resolution_override: 768P   # 可选
      ratio: "16:9"               # 可选；t2va 必须显式指定（对自适应模型也一样建议显式）
      generate_audio: false       # 原生对白/环境音为 true
      use_context_ir: false       # 可选：生成前先调 H3-Context-IR 强化 Prompt
      # first_frame / last_frame: 路径或锚点 ID（仅 i2va_*）；与 r2va_refs 严禁混用
      # r2va_refs:                 # 仅 mode=r2va；参考图 ≤9、参考视频 ≤3(各 2–15s, 总 ≤15s)、参考音频 ≤3(同)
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
            text: 你知道吗？                           # 必填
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

### 四、如何选择 `engine`（分流指南）

- **`h3_video`（AI 实拍镜头）**：人物表演、真实场景、氛围空镜、需要镜头运动与连贯画面。
- **`hyperframes_code`（代码视频镜头）**：文字动效、数据图表、UI 演示、知识卡片、片头片尾、示意动画。**凡是画面主体是清晰文字/图形/数据的镜头，一律用代码视频**，规避 AI 视频文字崩坏。

### 五、五维核对会被拒收的典型错误

1. **原文覆盖**：`verbatim_coverage` 非 `none` 时，`source_excerpt` 必须按顺序完整映射原稿。
2. **时长与规格**：H3 镜头非整数秒、超出模型时长范围、分辨率不被模型支持、`t2va` 用 `adaptive`、Lite/NC 用 `adaptive`。
3. **锚点与互斥**：`anchor_refs`、说话人锚点未定义；`i2va` 首尾帧与 `r2va` 参考素材混用；r2va 参考数量或总时长超限。
4. **承接链**：`tail_frame` / `video_extend` 的 `from_shot_id` 指向不存在的或后面的镜头；`h3_video` 与 `hyperframes_code` 切换处既非 `hard_cut` 又无 `transition_note`。
5. **前后期边界**：把「加字幕 / 叠大字 / 配 BGM」写进了 `beats.action`，或台词/画面命中禁词。

### 六、我的创作需求

请在此粘贴：主题、受众、时长目标、必需事实/卖点、风格偏好、必须出现或禁止出现的内容、可用角色与场景设定等。

---

## 导入后常见修复

- 报告 `PLAN_AUDIT_TOTAL_DURATION_MISMATCH`：调整镜头时长或 `global.target_duration_sec`。
- 报告 `PLAN_AUDIT_SPEECH_RATE_TOO_HIGH`：拆分台词或延长镜头。
- 报告 `PLAN_AUDIT_POST_PRODUCTION_IN_BEAT`：把浮层字幕等指令移到 `post_production.overlays`。
- 报告 `PLAN_AUDIT_MODE_CONFLICT`：r2va 与首尾帧二选一。
