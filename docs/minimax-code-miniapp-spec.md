# MiniMax Code 视频制作工作台实施设计（历史首版归档）

> **状态说明（已演进）**：本文档为轻应用首版立项设计稿。当前 **MiniReel（`v0.2.4`）** 已演进为「**纯阅览看片台 + 全部写操作/建项/审批/环境安装经 MiniMax Code 对话与托管 MCP 执行**」的架构，页面不再提供建项、导入剧本、运行后台步骤或引擎目录表单。现行权威规范请以 [docs/workbench-ux-spec.md](workbench-ux-spec.md) 与 [miniapps/minimax-video-workbench/README.md](../miniapps/minimax-video-workbench/README.md) 为准。

## 目标与范围

在 Windows 上将现有 `minimax_video_workflow` 接入 MiniMax Code 桌面端，供用户从一个页面查看和推进本地视频项目。首版覆盖单个当前项目的切换、建项、剧本导入、制作进度和预算、镜头与配乐预览、审核与发布。目标宿主为本机 MiniMax Code 3.1.25，清单最低要求为 3.1.20。

## 插件结构

源码存放在 `miniapps/minimax-video-workbench/`。插件使用 `.minimax-plugin/plugin.json`、`package.json#mcode`、`miniapp/miniapp.json`，并分别声明 `miniapp/client/` 和 `miniapp/node/`。Node 入口导出 `start(context)`，在宿主分配的回环地址启动 HTTP 服务，返回 `dispose`。插件包含制作 Skill，及由宿主接管地址的 Streamable HTTP MCP 端点（`servers.mcp.json` 中的端口 9 为占位值，宿主启动时改写为实际监听地址）。构建产物按宿主规范提供目录与 ZIP。

插件运行目录由宿主管理。工作台绑定现有工作流安装目录并从其 `dist/` 载入引擎。构建不复制模型、素材、账户密钥或 `node_modules`。本机安装可在页面填写引擎目录，或通过 `MVW_ENGINE_DIR` 指定，代码中不预置任何本机路径。用户选中的项目目录保存到宿主提供的 `dataDir`。

## 工作台与操作边界

| 页面操作 | 工作流入口 |
| --- | --- |
| 创建项目、导入 YAML 或 JSON | `project-init`、`import-script` |
| 读取预算、状态、当前工单与导演稿 | `status`、`next`、项目的 `script.md` |
| 运行当前后台步骤 | `run-workers`，后台执行并轮询状态 |
| 审批剧本、确认定妆、审片或发布 | Agent 通过托管 MCP 准备请求，用户在 MiniMax Code 对话原生问卷作答 |
| 查看镜头、关键帧、配乐及成片 | 素材清单和项目状态中已登记的本地媒体 |

Agent 通过托管 MCP 读取当前项目、领取和提交工单、推进后台步骤，也可通过 `mvw_request_approval` 申请审批。Agent 使用 MiniMax Code 原生 `ask_user` 请求用户确认或拒绝，再用 `mvw_apply_approval` 提交结果。引擎在项目锁内复核申请绑定的状态序号，托管 MCP 不接收宿主签发的问卷凭据。页面把项目上下文加入聊天输入框，发送由用户确认。页面只与插件自己的后端通信。媒体按素材 ID 读取，路径限制在当前项目目录，视频和音频支持 HTTP Range。引擎读取工作流与本地工具配置。宿主会话管理生成工具的登录和权限。配乐可从宿主工单导入或通过本机 ComfyUI 生成。

## 验收

工作台固定使用宿主模式；`providers.yaml` 显式写入 `generationMode: platform` 时页面会提示该设置仅对独立 CLI/MCP 生效，工作台不会静默切换。外部生成步骤返回 `host_media` 工单，由当前 MiniMax Code 会话调用实际可用的工具，或交回已有文件。付费生成先由用户在原生对话确认，再领取工单。引擎验证本地文件、更新状态，并完成本地质检、混音和合成。

1. 四条原有零付费命令继续通过，包括类型检查、单元测试、构建和本地 smoke。
2. 插件清单、声明、静态页面、Node 入口、MCP 声明和 Skill 均出现在打包目录与 ZIP。
3. 端到端模拟建项、导入剧本、读取状态和人工审批。验证托管 MCP 暴露工单工具，验证路径越界被拒绝，验证媒体字节范围读取。
4. 本机桌面端发现插件并可打开工作台。记录宿主版本和实际验证到的交互；云端 MiniMax 测试使用 mock，验收期间不得发生付费调用。

## 官方参考

- [包结构与清单](https://code.minimax.io/docs/miniapp/authors/package)
- [Node 运行入口](https://code.minimax.io/docs/miniapp/authors/node-runtime)
- [托管 MCP 与 Agent 协作](https://code.minimax.io/docs/miniapp/authors/agent)
- [本地发布与安装](https://code.minimax.io/docs/miniapp/authors/quickstart)

## 实施交接

由 MiniMax Code 直接完成实现、打包和验收。不得委派给 DeepSeek 或其他代理。所有实现改动限定在本项目，`D:/video_agent_orchestrator` 仅可作为只读参考。原有云端 MiniMax HTTP 和 CLI 测试维持 mock。桌面安装验收若受到宿主能力限制，列出已验证的部分和具体阻塞。
