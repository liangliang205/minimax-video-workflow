# HyperFrames 代码镜头与总剪辑指南

> **来源**：用户提供的《HyperFrames 代码视频生成 Skills 选型报告》（`HyperFrames-Skills-Research.zh-CN.md`，2026-12-15），以及本机官方技能 `hyperframes`、`hyperframes-cli`、`hyperframes-registry` 的参考文档（同日核对）。
> **验证状态**：规则与 CLI 用法来自报告和官方技能文档的静态核对，本仓库未在本机 HyperFrames 实例上逐条实测；组件名来自官方注册表示例，实际可用性以本地 `catalog` 索引为准。
> **与报告第 5 节的区别**：报告核查的是另一个 VAO 工作区的 `hyperframes-compose.mjs`（接受 `--loudness-lufs` 但未传给渲染命令）。本仓库使用 `scripts/adapters/hyperframes-render.mjs`，母版渲染后由 FFmpeg `normalizeMaster` 做响度归一化，镜头与母版渲染后都用 `ffprobe` 校验时长与分辨率（`native_speech` 镜头还要求带音轨）；适配器不处理响度，母版响度统一由渲染后的 FFmpeg 步骤负责。

## 一、确定性时间线（硬性要求）

关键测试：**直接跳到第 5 秒，与从零播放到第 5 秒，必须看到同一帧**。HyperFrames 逐帧 seek，动画只能是时间的函数，不能依赖上一帧状态。

- GSAP：每个 composition 构建一条 `paused: true` 的时间线，**构建完成后再注册** `window.__timelines["<data-composition-id>"] = tl`；在 `document.fonts.ready.then(...)` 等异步回调里构建时，也在回调末尾注册。tween 写绝对秒数；起始态用 `fromTo` 写在 tween 里，不写在 CSS；布局只测量一次，不放进 `onUpdate`；只做有限重复；场景时间线不能操作其他文件里的元素，两条时间线不能同时改同一元素的同一属性。
- CSS `@keyframes`：有限循环，`animation-fill-mode: both`，元素带 `data-start`。
- WAAPI：`element.animate(…, { fill: "both" })` 之后 `pause()`，用 `delay` 控制起始时间。
- Lottie / dotLottie：`autoplay: false`，显式设置 `loop`，实例推入 `window.__hfLottie`；anime.js v4 用 `autoplay: false` 并推入 `window.__hfAnime`。
- Canvas / p5 / Three.js / WebGPU：监听 `hf-seek`，用 `e.detail.time` 计算当帧状态；异步工作用 `e.detail.waitUntil(promise)`；根节点设 `data-duration`；禁止用 `requestAnimationFrame` 循环或定时器充当时间源；随机数用固定种子的 PRNG（如 mulberry32）。重资源初始化可用 `window.__hf.buildReady["<key>"]` 注册 Promise。
- 图表/地图：由 GSAP tween 的 `onUpdate` 驱动，禁用图表库自带的独立时钟；核对起点、中点和最终数值。
- 文本适配：需要限定宽度时可用 `window.__hyperframes.fitTextFontSize(text, { fontFamily, fontWeight, maxWidth })`，测量用 `window.__hyperframes.pretext`。
- 运动意图可写进 `*.motion.json` sidecar，让 `check` 在 seek 下自动验证入场、错峰顺序与出框。

## 二、中文排版、音频与安全区

- 只有官方打包内的字体能按字体名解析；其余字体把字体文件放进 `assets/fonts/`，并在使用它的文件里写 `@font-face`（`src: url('assets/fonts/x.woff2')`），否则 `lint` 报 `font_family_without_font_face`；只用 `local()` 会告警 `font_face_local_only`，云端渲染拿不到本机字体，需随工程带文件。
- 长标题、长数字和中英文混排都要截帧检查换行与缺字。
- 内容留在 90% 动作安全区内，字幕和关键文字留在 80% 标题安全区内。横幅字幕距底 80–120px；9:16 竖幅字幕底边距底至少 672px（y 不高于 1248），不要盖住人脸。不要自己画安全区辅助线。
- 每个音频元素分配独立 `id`；字幕跟随最终配音/混音；素材用工程内相对路径，缺失会渲染无声或失败。

## 三、复用 HyperFrames Registry

先用英文描述画面需求检索，再取回可编辑源码：

```bash
npx hyperframes catalog --query "<what the beat should do, in English>" --json
npx hyperframes add <name> --json
```

- 检索默认只匹配词项（可离线）；`--type block|component`、`--tag <tag>` 可收窄。`--on-device` 语义检索需一次性下载约 33MB，必须先征得用户同意，不能静默启用。
- `add` 会写出文件并打印挂载片段；已安装过的条目也需要联网。
- **Block** 装到 `compositions/<name>.html`，用 `data-composition-src`、匹配的 `data-composition-id`、`data-start` 和 `data-duration` 挂载。**Component** 装到 `compositions/components/<name>.html`，把标记、样式和脚本复制进场景，按注释接入时间线，保留原 id 前缀避免冲突。
- 变量用宿主上的 `data-variable-values`，或 `add --vars '{"title":"…"}'`；节拍绑定类区块用 `npx hyperframes beats --json` 的击拍时间减去 `data-start`。
- 报告给出的常见映射（实际可用性以本地索引为准）：编程讲解 / 产品更新 → `code-diff`、`code-slice-hero`、`agent-cursor`；前后对比 → `browser-device-stage`、`before-after-wipe`；数据增长 / 排名 → `data-chart`、`bar-chart-race`；字幕关键词 → `caption-editorial-emphasis`、`caption-clip-wipe`；片头与场景切换 → `beat-freeze-cut`、`cinematic-zoom`。

## 四、动效与结构

- 把画面拆成**背景、可独立运动的前景、文字/数据层**，避免整张海报只做推拉；纯几何动画可直接用 SVG 或页面组件。
- 动作节拍以实际音乐或配音为准，不硬套 120 BPM 或 60 fps；同一主体连接前后镜，不要每镜更换转场。
- 一个项目只保留一份权威镜头表：场景时间、字幕时间和音频时间都回到它。本仓库以 `script.yaml` 与 `shot.code_video_spec` 为准。
- 批量文案版本把文案、颜色、媒体路径暴露为变量，使用 `render --batch rows.json -o "renders/{name}.mp4"`。

## 五、渲染前自检与验收

1. 写完后先跑 `npx hyperframes lint`（迭代辅助，不是最终门禁）。
2. 提交前跑 `npx hyperframes check --json`：返回信封含 `ok`、`browserSkipped`、`lint`、`runtime`、`layout`、`motion`、`contrast`、`craft`、`snapshots`；`browserSkipped: true` 或 0 个采样表示**没有检查到**，不能当作通过。修复全部 error；需要看画面时加 `--snapshots`，或按场景中段与转场前后用 `snapshot --at <t,…>` / `--range START,END` 抽帧。3 秒以上全程无可见变化会报 `sweep_static`；文字对比度需 4.5:1（大字 3:1），失败项带 `suggestedColor`。
3. 布局错误默认按缺陷处理；确属入场飞出、有意叠字、刻意遮挡、字幕带文字等情况时，在对应元素或最窄容器上标注 `data-layout-allow-overflow` / `data-layout-allow-overlap` / `data-layout-allow-occlusion` / `data-layout-allow-caption-zone`，装饰元素用 `data-layout-ignore`，刻意静止用 `data-hold`。
4. Craft 提醒（仅警告）：`line_unread`（文字停留不足）、`dead_stretch`（超过 3 秒无变化）、`text_below_floor`（字号过小）、`first_frame_empty`（首帧只有背景）、`film_silent`（超过 15 秒无声）、`blank_span`（硬切之间空白）；`--strict` 会把警告也判为失败。
5. 如果本机未配置 HyperFrames CLI，提交时说明未运行 `check`/`snapshot`，并至少按第一、二节做静态核对；引擎侧不对 `check` 做强制调用，避免未安装 CLI 的环境被阻断。
6. 渲染使用 `render --quality draft`（迭代）或 `delivery`（定稿）；引擎在渲染后用 `ffprobe` 校验时长与分辨率（`native_speech` 镜头还需带音轨），并抽取 5 张关键帧供审片。母版渲染后再由 FFmpeg 做目标响度归一化（默认 `-14 LUFS`），适配器本身不处理响度。

## 六、与 H3 的分工

- 留在 HyperFrames：精确数字、品牌字标、中文排版、UI 操作演示、图表和字幕。
- 交给 H3：人物、真实场景、实拍感片段等镜头素材，作为代码镜头的输入或前后镜。
- 代码镜头按 `shot.code_video_spec`（`visual_type`、`data_payload`、`registry_hints`）编写，不要把 H3 视频提示词规则搬进代码工程。

## 七、未采纳或仅按需启用

- 固定 120 BPM / 60 fps 的日文模板：以实际音频节拍为准，不强制改帧率。
- 多角色派发等编排流程：本仓库的编排仍由 `script.yaml` → 工单 → 引擎负责。
- `p5.brush` 离线渲染 MP4、`camera-3d-captions`（需要词级时间戳、人物分割和特定版本的去背景命令）、`figma`、`slideshow` 等社区技能：仅在项目确有相应需求时按需参考，不设为默认路径。
- 报告的首轮 12 秒 A/B 对照测试是创作实验建议，不写进流水线强制步骤。

## 八、在本仓库中的落点

| 位置 | 内容 |
| --- | --- |
| `code_video_author` 工单 `context.hyperframesGuide` | 确定性时间线、运行时、中文排版与安全区、组件库检索、动效结构、渲染前自检 |
| `master_composition` 工单 `context.hyperframesGuide` / `context.masterGuide` | 总剪辑时间线、音轨/字幕/浮层与母版响度流程 |
| `docs/tools-integration-spec.md` | HyperFrames 双角色的输入输出与自检/响度边界 |
| 本指南 | 制作说明与自检清单 |
