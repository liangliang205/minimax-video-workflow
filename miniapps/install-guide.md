# 幕序 · Actria {{version}} 安装与升级

在 MiniMax Code 桌面端（≥ 3.1.20）使用。准备 Node.js ≥ 22 和 pnpm 10。默认使用宿主模式，无需单独配置 MiniMax API Key。

幕序 · Actria 沿用原下载链接。请下载 Release 的 `MiniReel-{{version}}-install-bundle.zip`，不要下载 Source code。解压到新目录，例如 `D:\MiniReel-{{version}}`。升级时请保留原项目和本机配置，**同时更新轻应用与引擎**。

在 MiniMax Code 打开视频项目工作区，替换下方路径后发送给 Agent：

```text
请安装幕序 · Actria，解压目录为 D:\MiniReel-{{version}}，以下路径均相对于该目录：
1. 在 engine 目录执行 pnpm install --frozen-lockfile。
2. 将 miniapp\minimax-video-workbench 作为本地轻应用发布（publish），插件 ID 为 minimax-video-workbench。
3. 打开 幕序 · Actria（/workbench），调用 mvw_configure_engine，将引擎路径设为 engine 目录的绝对路径。
4. 检查 FFmpeg、HyperFrames 等运行环境，列出缺项，等我确认后再安装。
```

看到「引擎就绪」后，可在对话中输入「帮我新建一个 45 秒的产品宣传片项目，先给我看剧本」。在工作台查看剧本、分镜和素材，在对话中确认生成与发布。请保留解压目录。

也可从「插件市场 → 创建 → 轻应用 → 从 Git 仓库导入」导入本次构建的轻应用目录，预览确认 幕序 · Actria 后导入并启用。这只替代第 2 步。相同版本更新不会移动已有 Git 标签，请以发布说明中的构建提交为准。
