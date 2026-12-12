# 视频制作工作台（MiniMax Code Mini App）

把本机 `minimax_video_workflow` 接入 MiniMax Code 桌面端，从一个页面查看和推进本地视频项目。

## 页面能做什么

| 页面操作 | 工作流入口 |
| --- | --- |
| 创建项目、导入 YAML 或 JSON 剧本 | `project-init`、`import-script` |
| 读取预算、状态、当前工单与导演稿 | `status`、`next`、项目的 `script.md` |
| 运行当前后台步骤 | `run-workers`（后台执行，页面轮询） |
| 审批剧本、确认定妆、审片或发布 | `human-decide`，仅页面明确点击 |
| 查看镜头、关键帧、配乐及成片 | `assets/manifest.json` 中已登记的本地媒体 |

Agent 通过托管 MCP（`/mcp/video-workbench`）读取项目、领取和提交工单、推进后台步骤；托管 MCP 不暴露人工审批。

## 运行前提

- 宿主：MiniMax Code 3.1.25（清单最低要求 `>=3.1.20`）。
- 引擎：本机已构建的 `minimax_video_workflow`，插件从其 `dist/` 载入；目录可在页面修改，默认预填 `D:/minimax_video_workflow`，也可用环境变量 `MVW_ENGINE_DIR` 覆盖。
- 插件运行目录由宿主管理；选中的项目目录保存在宿主提供的 `dataDir/settings.json`。

## 本地测试

```bash
node --test miniapps/minimax-video-workbench/tests
```

测试全部使用 mock 引擎或零付费操作，不触发任何付费 MiniMax HTTP/CLI 调用。

## 打包

```bash
node scripts/build-miniapp.mjs
```

产物：`miniapps/dist/minimax-video-workbench/` 与 `miniapps/dist/minimax-video-workbench-0.1.0.zip`。
