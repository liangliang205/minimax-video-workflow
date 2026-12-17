# 视频制作工作台工具交接清单（历史联调快照）

> **状态说明（历史快照）**：本文档记录早期联调阶段的任务清单，其中「托管 MCP 仅 6 个工具 / 页面执行审批与 VSR 超分入口」口径已过时。现行轻应用已定型为纯阅览页面，所有审批（`mvw_request_approval` / `mvw_apply_approval`）、环境管理（`mvw_environment_*`）、剧本版本（`mvw_script_*`）与后期申请（`mvw_request_shot_upscale` / `mvw_request_interpolate`）均通过托管 MCP + 原生对话问卷完成，详见 [miniapps/minimax-video-workbench/README.md](../miniapps/minimax-video-workbench/README.md)。

目标是在 `D:/minimax_video_workflow` 中把 MiniMax Code 桌面端工作台、已有工作流引擎和本机工具跑通。先复用现有适配器与工作流状态机。严格按 `docs/codex-implementation-spec.md`、`docs/tools-integration-spec.md`、`docs/minimax-capabilities-spec.md` 和 `docs/minimax-code-miniapp-spec.md` 验收。`D:/video_agent_orchestrator` 仅供只读参考。

## 工具与当前状态

| 优先级 | 工具 | 当前状态 | 交接任务 |
| --- | --- | --- | --- |
| P0 | MiniMax Code 托管 MCP | 已实现 `mvw_project_init`、`mvw_import_script`、`mvw_status`、`mvw_next`、`mvw_submit`、`mvw_run_workers`。引擎加载失败时，`tools/list` 会返回空列表。 | 用桌面宿主导入插件，确认引擎就绪，验证六个工具可见并用临时项目完成建项、读状态和领工单。确认人工审批只从工作台页面执行。 |
| P0 | FFmpeg / ffprobe | 本机已配置。零付费冒烟实测了媒体探测、尾帧、五张质检帧和 ASR 音频预处理。 | 保留现有配置。验收真实本地工具产物时，检查分辨率、时长、帧率与音轨。 |
| P0 | HyperFrames | 代码镜头和母版合成都已有引擎调用与 `hyperframes-render.mjs`。本机 `providers.yaml` 缺 `tools.hyperframes`。 | 核对已有 HyperFrames CLI 及适配器参数，配置实际入口，用自带测试素材分别渲染一条短镜头和一段母版，确认可预览且写入资产清单。 |
| P0 | MiniMax HTTP / MMX CLI | 引擎已有 H3 Image、H3 Video、视频任务轮询、参考上传、Context IR、2K 再生、TTS、ASR、云端 Music。当前 `hybrid` 配置没有 `mmxCommands`，相关调用走 HTTP。 | 用 mock 覆盖各阶段。若要启用 MMX，先在本机核对版本和 `--help`，按支持能力填 `mmxCommands`，再用 mock 验证命令参数及响应。 |
| P1 | ComfyUI 本地 BGM | 已配置云端 Music 优先、`local_comfyui` 备选，有工作流 JSON 和 HTTP 适配器。本次检查时 `127.0.0.1:8192` 无法连接。 | 核对服务启动方式、节点和模型。用 mock 模拟云端失败，再用本地 ComfyUI 生成短 WAV，验证降级、登记和工作台预览。 |
| P1 | VSR 硬字幕擦除 | 现有 `vsr.mjs` 和 `request_vsr` 门禁。本机未配置 `tools.vsr`，工作台缺按镜头发起入口。 | 先接可验证的本地 VSR CLI，并补按镜头显式申请的页面入口。用合成硬字幕样片核对去字、帧率、时长、原音轨和资产血缘。若评估 ComfyUI 擦除，先用遮罩样片验证时序效果、显存和模型许可。 |
| P1 | ComfyUI 2K 超分 | 有 `comfyui-upscale.mjs`、AnimeVideo / SeedVR2 选项及 `request_upscale` 门禁。本机未配置 `tools.upscale`，工作台缺入口。 | 对接现有本地 ComfyUI 超分脚本，明确 2K 输出尺寸，补母版显式申请入口。用短样片验证尺寸、帧率、时长、原音轨和资产登记。 |

## 验收与回报

- 先跑通桌面宿主的 `publish`、`open` 和托管 MCP，再逐项接实际本机工具。对每项记录配置状态、零付费验证方式、产物或失败原因。区分适配器 `--dry-run` 与真实本地渲染。
- 所有 MiniMax HTTP / CLI 用 mock。任何 VSR 或超分执行都需要页面显式授权，审批工具不暴露给托管 MCP，Safe Auto-Approve 不放行这两项。
- 回报 `pnpm typecheck`、`pnpm test`、`pnpm build`、`node scripts/smoke-local-config.mjs` 和 `node --test miniapps/minimax-video-workbench/tests` 的实际退出码。涉及打包时再验证 `node scripts/build-miniapp.mjs` 和桌面宿主打开。
