# 本地工具链集成规范（HyperFrames / FFmpeg / VSR / ComfyUI · v0.1）

> **核心原则**：`src/` 保持 100% 零硬编码（不写死本机绝对路径与 Python 虚拟环境）；对原生 CLI 契约存在差异的工具，统一通过 `scripts/adapters/*.mjs` 零依赖 ESM 薄适配器（`execFile` + `shell: false`）规整参数与 JSON 输出。

---

## 1. 工具角色总览

| 工具 | 定位 | 触发方式 | 典型输入 → 输出 |
|---|---|---|---|
| **HyperFrames** | **双角色**：① 代码视频镜头渲染器；② 最终母版总剪辑合成器 | 常规流水线自动调度 | HTML/CSS/SVG/JS 工程 + 时间线 JSON + 音频/字幕 → MP4 |
| **FFmpeg / ffprobe** | 确定性媒体底座（体检、精确抽尾帧、质检抽帧、音轨处理、响度标准化） | 常规流水线自动调度 | MP4 / WAV → JSON 元数据 / PNG 帧 / 标准化音视频 |
| **VSR** | 硬字幕 / 水印擦除 | **硬门禁：仅用户显式要求** | 指定镜头 MP4 → 擦除后 MP4 |
| **ComfyUI** | **双能力**：① 2K 整片超分（**硬门禁：仅用户显式要求**）；② 本地 `MiniMax-Music3` BGM 生成（云端 Music API 不可用时的次选降级） | 2K 超分硬门禁；BGM 仅在次选模式启用 | 768P 母版 MP4 → 2K 超分成片 MP4；音乐描述/歌词 → 32kHz WAV |

---

## 2. HyperFrames 深度集成（双角色设计）

MiniMax M4 的前端代码能力极强，因此本项目中 **HyperFrames 不再只是片尾合片工具，而是上升为「代码视频镜头引擎 + 总剪辑引擎」**：

### 2.1 角色 A：代码视频镜头渲染（`shot.engine === 'hyperframes_code'`）
- **生产流程**：
  1. `mvw_next` 派发 `code_video_author` 工单，附带该镜头的 `code_video_spec`（图表数据/文案/动效意图）、全局 `style_bible`、目标画幅与时长。
  2. M4 在项目目录 `shots/<shot_id>/code/` 下编写独立 HyperFrames 工程（可复用 HyperFrames Registry 组件），并通过 `mvw_submit` 登记入口 HTML 路径。
  3. `mvw_run_workers` 调用 `scripts/adapters/hyperframes-render.mjs` 渲染出独立镜头 MP4，落盘至 `assets/shots/<shot_id>.mp4` 并登记 `assets/manifest.json`。
  4. 渲染结果与 H3 AI 镜头**走完全相同的阶段 4 质检流**（`ffprobe` 体检 + FFmpeg 抽关键帧 + M4 多模态直读审查 + 人工确认）。
- **质量档位**：
  - 试看/迭代：`--quality draft`（极速渲染验证排版与动效）；
  - 定稿交付：`--quality delivery`。

### 2.2 角色 B：最终母版总剪辑（阶段 6）
- **输入契约**：
  - 引擎自动汇总全部已批准镜头的实测 `localPath`、人工定稿的 `[in, out]` 秒数、TTS 配音轨、BGM 轨（含 ducking 策略）、MiniMax ASR 字幕时间轴 JSON 与 `post_production.overlays`；
  - 派发 `master_composition` 工单给 M4，生成总剪辑工程 `composition/master.html`；
  - `mvw_run_workers` 调用 `hyperframes-render.mjs` 渲染母版，再经 FFmpeg 完成 `-14 LUFS` 响度校验与封装，输出 `exports/master.mp4`。

---

## 3. FFmpeg / ffprobe 确定性能力清单

所有 FFmpeg / ffprobe 调用均通过参数数组执行（禁止 shell 拼接），覆盖 5 类确定性原子操作：

1. **`probe`**：读取视频分辨率、帧率、编码、时长、是否含音频流与音频采样率，写入 `assets/manifest.json`。
2. **`probeFrames` + `extractTail`**：严格按真实帧索引抽取上一镜最后有效帧（`tail_frame.png`），作为下一镜 H3 Video `i2va_first` 的首帧锚点，确保尾帧链零跳帧。
3. **`extractReviewFrames`**：按镜头时长均匀抽取关键帧（默认首/25%/50%/75%/尾 5 帧 PNG），附在质检工单里供 **M4 多模态直接看图审核**。
4. **`extractAudio` / `mixAudio` / `prepForAsr`**：拆离原生音轨、执行 TTS + BGM ducking 混音、`-14 LUFS`（`loudnorm`）响度标准化，以及将对白轨自动转码为 **16kHz 单声道**（满足 MiniMax `asr-1.0` ≤ 50MB / ≤ 500s 约束）。
5. **`trim`**：按人类导演在 `mvw_human_decide` 指定的 `[in, out]` 精确裁剪镜头片段。

---

## 4. VSR 硬字幕擦除（硬门禁·按需）

- **门禁铁律**：默认关闭。仅当用户在 `mvw_human_decide` 中显式提交 `request_vsr`（指定 `shotIds[]`）后，引擎才在 `state.explicitRequests.vsrShots` 中放行；未授权直接调用报错 `EXPLICIT_USER_REQUEST_REQUIRED`。
- **适配器契约**：
  - 输入：`--input <shot.mp4> --output <shot.vsr.mp4>`
  - 约束：保留原镜头文件不覆盖，擦除产物以独立资产 ID 登记进 `assets/manifest.json`（保留血缘 `derivedFrom`），并强制经过 `ffprobe` 校验 `size > 0` 与时长一致。

---

## 5. ComfyUI 2K 超分（硬门禁·按需）

- **与 H3 原生 2K / 768P→2K 再生接口的配合策略**：
  - **路径 1（云端直出）**：阶段 3 直接用 `MiniMax-H3` `2K` 档位生成，免超分；
  - **路径 2（云端再生）**：阶段 3 用 `768P` 试拍通过后，对重点镜头调用官方 `POST /v2/video_regeneration`（按 `source_task_id` 或 `base_video`）升级至原生 `2K`；
  - **路径 3（本地 ComfyUI 超分）**：终剪完成后，若用户希望零云端额外计费将 `768P` 整片母版统一超分至 `2K`，显式触发 ComfyUI 超分。
- **门禁铁律**：默认关闭。仅当用户通过 `mvw_human_decide` 显式提交 `request_upscale: true` 后才允许执行，**永不受安全自动批准模式影响**。
- **适配器契约（`scripts/adapters/comfyui-upscale.mjs`）**：
  - 输入：`--input <master.mp4> --output <master.2k.mp4> --model <animevideo|seedvr2> [--min-mbps <num>] [--dry-run]`
  - 校验：执行前支持 `--dry-run` 零耗时校验路径；执行后校验输出文件非空且分辨率达到目标值，再登记为最终交付母版。

---

## 6. 零付费验证（Smoke Test 规范）

所有适配器在实现阶段必须配套 `--dry-run` 模式与零付费验证脚本（`scripts/smoke-local-config.mjs`）：
- 验证 `config/providers.yaml` 通过 Zod Schema 校验；
- 对 HyperFrames / VSR / ComfyUI 适配器执行 `--dry-run` 确认本机可执行文件与脚本路径全部存在；
- 用 FFmpeg 生成 1 秒纯色测试视频，端到端实测 `probe` + `extractTail` + `extractReviewFrames`；
- **全流程测试严禁触发任何付费 MMX 云端生图/生视频调用**。
