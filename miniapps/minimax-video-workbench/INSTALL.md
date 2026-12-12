# 安装与桌面验证

1. 确认 `minimax_video_workflow` 已构建：`pnpm build`（`dist/index.js` 存在）。
2. 在 MiniMax Code 桌面端，让 Agent 执行（把路径换成本机实际路径）：

```json
{ "action": "publish", "pluginId": "minimax-video-workbench", "sourcePath": "D:/minimax_video_workflow/miniapps/dist/minimax-video-workbench" }
```

3. 打开工作台：

```json
{ "action": "open", "pluginId": "minimax-video-workbench", "path": "/workbench" }
```

4. 页面顶部应显示「引擎就绪」。在「项目与引擎」填入项目目录并点「切换项目」，即可看到进度、预算、素材和导演稿。
5. 托管 MCP：在对话里引用该 Mini App，Agent 应能看到 `mvw_status`、`mvw_next`、`mvw_submit`、`mvw_run_workers`、`mvw_project_init`、`mvw_import_script`，且没有审批工具。

本包未发布到公网，也未覆盖任何其他插件。
