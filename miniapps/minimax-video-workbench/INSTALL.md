# 安装与桌面验证

## 从 Git 仓库导入

在 MiniMax Code 桌面端打开「插件市场 → 创建 → 轻应用 → 从 Git 仓库导入」，填入[轻应用目录](https://github.com/liangliang205/minimax-video-workflow/tree/main/miniapps/minimax-video-workbench)，点击「预览」，核对名称后点击「导入」。插件包位于仓库子目录，导入时使用预览解析到的提交。修复上传后需重新预览。导入完成后在插件管理中启用，再从对话中打开「视频制作工作台」。

## 从本机安装

在项目根目录运行 `node scripts/build-miniapp.mjs`。将生成的 `miniapps/dist/minimax-video-workbench` 目录或同目录下的 ZIP 交给 MiniMax Code 桌面端 Agent。ZIP 由 Agent 解压后再发布。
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
