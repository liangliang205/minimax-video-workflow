# MiniMax Video Workflow (`minimax_video_workflow`)

> 基于 **MiniMax Code（M4）** 深度定制的强编排短视频生产工作流。  
> **默认走 MiniMax Code 宿主**：用已登录会话的工具处理媒体工单，结合本地 HyperFrames、FFmpeg、VSR 和 ComfyUI。默认无需配置 MiniMax API Key，具体生成能力取决于当前账号已启用的工具。

[MiniMax 能力与选型表](miniapps/minimax-video-workbench/skills/minimax-video-workbench/references/minimax-capabilities.md)随工作台发布。工作流优先匹配官方 MiniMax 工具，制作、审批与验收的独立规程由 Skill 按阶段加载。

## 设计理念

1. **文档驱动（Doc-First）**：所有状态机、Schema、MMX CLI 能力映射与本地适配器均以 `docs/` 为唯一真相源。
2. **视频制作初始阶段可插拔 + 人机双视图**：
   - 将 **剧本、锚点（角色/场景/道具/音色）、分镜与节拍** 统一收敛为「视频制作初始阶段（Init Stage）」。
   - **默认由 M4 生成**，同时**原生支持外部强创作模型（Claude / GPT / Gemini 等）事前产出剧本并直接导入校验**，M4 专注工程化实现。
   - **人机双视图同步**：`script.yaml` 负责机器强校验，`script.md` 提供符合导演阅读习惯的中文分镜稿；支持人类直接编辑/批注 `script.md`，引擎通过 `sha256` 脏检查自动触发同步回写 `script.yaml`，既不丢修改也不破坏唯一性。
3. **混合镜头双轨生产**：
   - **AI 实拍镜头**：路由至 **H3 Video V2**（7 款模型、5 大模式 `t2va / i2va_first / i2va_last / i2va_first_last / r2va`、`480P / 768P / 2K`、`4–15s` 逐秒步进、原生 `generate_audio` 开关 + `H3-Context-IR` + `768P→2K` 再生），前置由 **H3 Image**（文生图 + 1–16 图编辑）产出锚点定妆与首尾帧。
   - **代码视频镜头**：发挥 **M4 超强前端能力**，直接编写 **HyperFrames** HTML/CSS/SVG/Canvas 组件渲染图表、UI 演示、文字动效、片头片尾，彻底规避 AI 视频文字崩坏。
4. **强编排与资金安全**：
   - 继承 VAO（Video Agent Orchestrator）核心机制：**Server-Driven Ticket 工单协议**、**五重付费预检 + `UNKNOWN` 硬熔断**、**File-as-State + Git 自动提交**、**VSR / ComfyUI 仅用户显式要求才触发的硬门禁**。

## 权威设计文档索引

| 文档 | 内容范围 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 总体四层架构、Server-Driven Ticket 状态机、混合镜头流水线与成本护栏 |
| [docs/init-stage-spec.md](docs/init-stage-spec.md) | **视频制作初始阶段规范**：外部剧本导入协议、M4 默认生成、Canonical `script.yaml` Schema 与五维核对 |
| [docs/minimax-capabilities-spec.md](docs/minimax-capabilities-spec.md) | MiniMax 全栈能力矩阵（M4 / H3 Image / H3 Video / TTS / BGM / ASR）与官方 OpenAPI / MMX CLI 双通道契约 |
| [docs/tools-integration-spec.md](docs/tools-integration-spec.md) | HyperFrames / FFmpeg / VSR / ComfyUI 集成契约与零硬编码薄适配器规范 |
| [docs/codex-implementation-spec.md](docs/codex-implementation-spec.md) | **Codex 实施交接规范**：Phase 1–4 文件清单、不可妥协铁律、官方 API 校验规则与零付费验收命令 |

## 安装与使用

需要 Node.js 22 或更新版本、pnpm、Git、FFmpeg 和 ffprobe。本地 Diffusers 适配器的 dry-run 需要 Python 3。

1. 运行 `pnpm install` 和 `pnpm build`。
2. 复制 `config/providers.example.yaml` 到 `config/providers.yaml`，按需配置 HyperFrames、VSR、ComfyUI 路径。默认保留 `generationMode: host`。独立运行且需要直连平台时，再显式设为 `platform` 并按所选通道配置凭据。
3. 通过 `pnpm host-config` 输出 MiniMax Code 的 MCP 注册片段，或直接运行 `node dist/cli/mvw.js guide` 查看流程。用 `node dist/cli/mvw.js tools` 查看同一套操作的输入格式。
4. 在独立空目录建项。管理员只需在剧本、定妆、逐镜和交付节点记录导演决定。已有外部剧本可按 [导出模板](templates/external-script-prompt.md) 准备，再用 `import-script --project-dir <项目目录> --input-file <剧本.yaml>` 导入。
5. 修改 `script.md` 后，用 `next` 获取带差异的同步工单。用 `render-doc --project-dir <项目目录> --format html` 生成浏览器审稿稿。


## 本地 ComfyUI 配乐

将 `music.mode` 设为 `local_comfyui`，或沿用 `music.fallbackMode: local_comfyui`。宿主模式中，两种写法都可从配乐工单直接运行本机 ComfyUI。也可在宿主会话提交已生成的音乐文件。仅在独立的 `platform` 模式下，`music.mode: api` 会优先尝试平台 Music API。

`tools.local_comfyui` 的 `--server` 指向已启动的本机实例。示例使用 `http://127.0.0.1:8192`。该实例需有 MiniMax-Music3 原生节点，以及内置工作流指定的 INT8 扩散模型、INT8 文本编码器和 DAV VAE。适配器把定稿镜头的合计时长传给模型，最长 300 秒，并把输出转为 WAV 交给现有混音流程。


## 零付费验收

```bash
pnpm typecheck
pnpm test
pnpm build
node scripts/smoke-local-config.mjs
```

Vitest 拦截未注入 mock 的网络请求。Smoke 使用合成素材实际运行 FFmpeg 和 ffprobe，并对适配器执行 dry-run。没有本机配置时，它校验示例配置和适配器参数。传入 `node scripts/smoke-local-config.mjs <配置文件>` 可额外检查本机配置中的工具路径。
