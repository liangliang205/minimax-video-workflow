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

4. 页面顶部应显示「引擎就绪」。页首常显当前工作区、项目名和完整路径：在当前工作区里通过对话新建或导入项目后，页面会自动绑定；同一工作区有多个项目时用「切换项目」选择，损坏项目会显示诊断，旧版全局路径只作为迁移提示。切换后旧预览清空、旧审批作废、旧轮询停止。
5. 打开「环境管理」页签（或运行 `mvw doctor --format json`）查看只读核查结果，页面不提供安装按钮。需要安装缺项时，在对话中让 Agent 用 `mvw_environment_plan` 生成计划，再用 `mvw_request_approval`（`type=install_environment`）贴出清单，经原生问卷确认后由 `mvw_apply_approval` 启动受控安装并复检。检测与计划不会下载软件或写入配置；安装只执行获批项，`dry-run` 通过不算模型就绪。
6. 在 MiniMax Code 新一轮对话里引用工作台，确认 Agent 可用 `mvw_request_approval` 和 `mvw_apply_approval`（代码视频按风格确认一次、AI 视频逐镜确认、最终发布手动）。让 Agent 发起审批，核对左侧对话里的原生问卷，分别确认拒绝不变更状态、批准后按当前请求推进。需要恢复历史剧本时，在导演稿标题旁点击版本标记查看只读历史与对比，再在对话中让 Agent 用 `mvw_request_approval`（`type=restore_script`）预览影响并经原生问卷确认。将宿主的执行审批工具权限保留为询问。
