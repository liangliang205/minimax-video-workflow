# 本地工具链集成规范（HyperFrames / FFmpeg / VSR / ComfyUI · v0.1）

> **核心原则**：`src/` 保持 100% 零硬编码（不写死本机绝对路径与 Python 虚拟环境）；对原生 CLI 契约存在差异的工具，统一通过 `scripts/adapters/*.mjs` 零依赖 ESM 薄适配器（`execFile` + `shell: false`）规整参数与 JSON 输出。

---

## 1. 工具角色总览

| 工具 | 定位 | 触发方式 | 典型输入 → 输出 |
|---|---|---|---|
| **HyperFrames** | **双角色**：① 代码视频镜头渲染器；② 最终母版总剪辑合成器 | 常规流水线自动调度 | HTML/CSS/SVG/JS 工程 + 时间线 JSON + 音频/字幕 → MP4 |
| **FFmpeg / ffprobe** | 确定性媒体底座（体检、精确抽尾帧、质检抽帧、音轨处理、响度标准化） | 常规流水线自动调度 | MP4 / WAV → JSON 元数据 / PNG 帧 / 标准化音视频 |
| **VSR** | 硬字幕 / 水印擦除 | **硬门禁：仅用户显式要求** | 指定镜头 MP4 → 擦除后 MP4 |
| **ComfyUI** | **三项能力**：① AI 镜头逐段超分 / 2K 整片超分（**硬门禁：仅用户显式要求**，支持 `animevideo` / `seedvr2`，混合项目自动跳过代码镜头）；② RIFE 帧率插帧（**硬门禁：仅用户显式要求**，支持单镜与母版插帧，默认 `http://127.0.0.1:8191`）；③ 本地 `MiniMax-Music3` BGM 生成（默认 `http://127.0.0.1:8192`，宿主/平台 Music API 不可用时的次选降级） | 超分与插帧硬门禁；BGM 仅在次选模式启用 | 镜头/母版 MP4 → 2K 超分或高帧率插帧 MP4；三段 Caption / 歌词 → 32kHz WAV（`VAEDecodeAudioTiled` 分块解码；8GB 显存与拼接听感未实测） |

---

## 2. HyperFrames 深度集成（双角色设计）

MiniMax M4 的前端代码能力极强，因此本项目中 **HyperFrames 不再只是片尾合片工具，而是上升为「代码视频镜头引擎 + 总剪辑引擎」**：

### 2.1 角色 A：代码视频镜头渲染（`shot.engine === 'hyperframes_code'`）
- **生产流程**：
  1. `mvw_next` 派发 `code_video_author` 工单，附带该镜头的 `code_video_spec`（图表数据/文案/动效意图）、全局 `style_bible`、目标画幅与时长，以及 `context.hyperframesGuide`。
  2. M4 在项目目录 `shots/<shot_id>/code/` 下编写独立 HyperFrames 工程（可复用 HyperFrames Registry 组件），并通过 `mvw_submit` 登记入口 HTML 路径。
  3. `mvw_run_workers` 调用 `scripts/adapters/hyperframes-render.mjs` 渲染出独立镜头 MP4，落盘至 `assets/shots/<shot_id>.mp4` 并登记 `assets/manifest.json`。
  4. 渲染结果与 H3 AI 镜头**走完全相同的阶段 4 质检流**（`ffprobe` 体检 + FFmpeg 抽关键帧 + M4 多模态直读审查 + 人工确认）。
- **质量档位**：
  - 试看/迭代：`--quality draft`（极速渲染验证排版与动效）；
  - 定稿交付：`--quality delivery`。
- **编写契约**（详见 [HyperFrames 代码镜头与总剪辑指南](hyperframes-authoring-guide.md)）：
  - **确定性 seek**：跳到第 t 秒与从 0 播到第 t 秒必须同帧；GSAP 用 paused 时间线并在构建后注册 `window.__timelines["<data-composition-id>"]`；CSS/WAAPI 只做有限循环；Canvas/p5/Three.js 监听 `hf-seek` 用 `e.detail.time` 计算状态并使用固定种子随机数；图表由 GSAP `onUpdate` 驱动。
  - **中文排版与安全区**：非内置字体将文件放入 `assets/fonts/` 并写 `@font-face`；长标题、数字和中英混排截帧检查换行；关键文字留在 80% 标题安全区，内容留在 90% 动作安全区；每个音频元素独立 `id`。
  - **组件复用**：先用 `npx hyperframes catalog --query "<English>" --json` 检索，再 `add <name> --json` 取回可编辑源码与挂载片段；`--on-device` 需要下载，需先获同意。
  - **提交前自检**：`lint` → `check --json`（`browserSkipped` 或 0 采样不算通过）→ `snapshot`。本仓库不在引擎中强制调用 `check`/`snapshot`（本机 CLI 可选，且需要浏览器），由编写方按工单说明执行或声明未运行。

### 2.2 角色 B：最终母版总剪辑（阶段 6）
- **输入契约**：
  - 引擎自动汇总全部已批准镜头的实测 `localPath`、人工定稿的 `[in, out]` 秒数、TTS 配音轨、BGM 轨（含 ducking 策略）、MiniMax ASR 字幕时间轴 JSON 与 `post_production.overlays`；
  - 派发 `master_composition` 工单给 M4，生成总剪辑工程 `composition/master.html`；
  - `mvw_run_workers` 调用 `hyperframes-render.mjs` 渲染母版，再经 FFmpeg 完成 `-14 LUFS` 响度校验与封装，输出 `exports/master.mp4`。
- **响度边界**：适配器只负责把 HTML、输出路径与质量传给 `render`，不处理也不接受响度参数；母版响度由渲染后的 `normalizeMaster`（FFmpeg `loudnorm`）按 `post_production.master.loudness_target_lufs`（默认 `-14 LUFS`）处理，并随后重新 `ffprobe`。不要把「传过某个响度参数」当成成片已达标。
- **工单上下文**：`master_composition` 工单提供 `context.timeline`、`context.audio`、`context.postProduction`、`context.hyperframesGuide`、`context.masterGuide` 与 `context.musicGuide`（时间线对齐、音频独立 id、配乐与旁白避让、浮层来源与响度分工）。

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

## 5. ComfyUI 超分与 RIFE 帧率插帧（硬门禁·按需）

- **与 H3 原生 2K / 768P→2K 再生接口的配合策略**：
  - **路径 1（云端直出）**：阶段 3 直接用 `MiniMax-H3` `2K` 档位生成，免超分；
  - **路径 2（云端再生）**：阶段 3 用 `768P` 试拍通过后，对重点镜头调用官方 `POST /v2/video_regeneration`（按 `source_task_id` 或 `base_video`）升级至原生 `2K`；
  - **路径 3（本地 ComfyUI 超分）**：用户明确提出超分时，默认优先执行 **AI 镜头逐段超分**（`upscale_shot` / 托管 MCP `mvw_request_shot_upscale`，支持 `seedvr2` 或 `animevideo`，代码镜头自动跳过；产物存 `assets/upscale/<shotId>/`）；仅当用户明确要求整片增强时才走母版超分（`upscale`）。已发布项目执行逐镜超分仅新增独立素材，不覆盖原交付成片。
- **ComfyUI RIFE 帧率插帧（`interpolate` / `interpolate_master`）**：
  - 仅在用户明确要求提高帧率时由 `request_interpolate` / 托管 MCP `mvw_request_interpolate` 登记镜头或母版及目标倍率（默认服务地址 `http://127.0.0.1:8191`）。制作中严格按「VSR 擦除 → 超分 → 插帧 → 总剪辑」顺序执行。
- **门禁铁律**：超分与插帧均默认关闭。仅当用户显式授权后才允许执行，**永不受安全自动批准模式影响**。
- **适配器契约（`scripts/adapters/comfyui-upscale.mjs`）**：
  - 输入：`--input <video.mp4> --output <out.2k.mp4> --model <animevideo|seedvr2> [--min-mbps <num>] [--dry-run]`
  - 校验：执行前支持 `--dry-run` 零耗时校验路径；执行后校验输出文件非空且分辨率达到目标值，再登记资产并记录来源、模型与哈希。

---

## 6. 零付费验证（Smoke Test 规范）

所有适配器在实现阶段必须配套 `--dry-run` 模式与零付费验证脚本（`scripts/smoke-local-config.mjs`）：
- 验证 `config/providers.yaml` 通过 Zod Schema 校验；
- 对 HyperFrames / VSR / ComfyUI（含本地音乐 `comfyui-music3.mjs`、`diffusers-music3.py` 的 `--prompt`/`--lyrics`）适配器执行 `--dry-run` 确认本机可执行文件与脚本路径全部存在；
- 用 FFmpeg 生成 1 秒纯色测试视频，端到端实测 `probe` + `extractTail` + `extractReviewFrames`；
- **全流程测试严禁触发任何付费 MMX 云端生图/生视频调用**。
