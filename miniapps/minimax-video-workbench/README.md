# 视频制作工作台（MiniMax Code Mini App）

把本机 `minimax_video_workflow` 接入 MiniMax Code 桌面端，从一个页面查看和推进本地视频项目。

## 页面能做什么

| 页面操作 | 工作流入口 |
| --- | --- |
| 查看进度条与两级可展开的制作步骤 | `status` 的 `stepsSnapshot`（阶段概览在上，逐项细节折叠） |
| 查看页面使用方法与能力说明 | 页面「帮助」页签 |
| 读取花费、状态、当前工单与导演稿 | `status`、`next`、渲染当前项目的 Markdown 导演稿 |
| 运行当前后台步骤 | `run-workers`（后台执行，页面轮询） |
| 审批剧本、确认定妆、审片或发布 | Agent 在 MiniMax Code 对话调用原生 `ask_user`，用户在对话里选择批准或拒绝 |
| 查看成片与素材 | `assets/manifest.json` 中已登记的本地媒体，先按制作阶段分组，再分视频/图片/音频 |

页面只展示项目状态、导演稿和素材，不提供建项、导入剧本、插帧申请或引擎目录表单。这些能力由 Agent 通过托管 MCP 使用：`mvw_project_init`、`mvw_import_script`、`mvw_configure_engine`，以及仅在用户明确要求时调用的 `mvw_request_interpolate`。

创建项目时 `resolution`（项目默认分辨率）和 `budgetCap`（预算上限）都是可选项。未设置预算上限时不做预算拦截，页面花费行显示「未设置预算上限」。AI 视频镜头的分辨率在 `video_prompt` 阶段按镜头选择：工单 `context` 提供 `model`、`allowedResolutions` 和 `resolutionRequired`，提交提示词时传 `resolution`（`480P` / `768P` / `2K`，需受该模型支持）；若剧本 `video_route.resolution_override` 已指定，则以剧本为准。HyperFrames 代码镜头和母版渲染在未设置项目分辨率时使用供应商配置的默认分辨率。

导演稿按项目概览、视觉与定妆、逐镜审阅、后期音画和修改意见组织。工作台优先显示当前阶段相关的内容。逐镜审阅默认选中当前镜头，先展示镜内节拍、动作、台词和验收清单，制作参数与参考可展开。切换到「完整稿」可查看全部内容。视图读取项目现有的 `script.md`，通过原有的导演稿同步流程回写修改。

在 MiniMax Code 对话中引用「视频制作工作台」并请 Agent 发起当前审批。Agent 先用 `mvw_request_approval` 准备请求，在宿主对话用原生问卷展示项目、操作、镜头及剪辑范围。用户选择后，Agent 用 `mvw_apply_approval` 执行或取消这条请求。拒绝请求不改变项目。切换项目、重启工作台或超过 15 分钟后需重新申请。发布交付登记本地成片。

将宿主对 `mvw_apply_approval` 的工具权限保持为询问。原生问卷由宿主管理，托管 MCP 收到 Agent 提交的结果参数，宿主未提供可由插件校验的问卷凭据。[MiniMax Code 权限说明](https://code.minimax.cn/docs/code/workflows/permissions)

问卷出现前，对话会先列出本次审批的本地文件链接。剧本审阅对应导演稿，定妆对应导演稿和已有参考图，审片对应当前候选视频和质检帧，发布对应待交付成片。新版本的引擎会提供当前镜头和定妆素材的准确路径，更新插件时请在引擎仓库重新执行 `pnpm build`。

## 工作区隔离

- 页面按所在对话的工作区目录保存项目绑定：同一工作区的对话共享绑定，换一个工作区打开就是「尚未选择项目」。为此在 `miniapp/miniapp.json` 声明了 `permissions.session: ["read"]`，只用来读取当前对话的工作区目录；宿主会在页面上询问授权。
- 未获授权、宿主不支持或页面不在对话里时，本次打开不保存任何绑定，项目选择只存在于当前页面。
- 托管 MCP 工具必须显式传 `projectDir`，不再回退到上一次的项目目录；`mvw_request_approval` 同样要求 `projectDir`。通过对话新建或导入的项目，如果位于当前工作区目录内（推荐放在 `<工作区>/projects/<项目名>`），会自动绑定到该工作区；页面也会自动发现工作区内最新的、包含 `project.yaml` 的项目。
- 审批请求和后台步骤按项目目录分开，互不阻塞。
- 旧版写在 `settings.json` 里的全局 `projectDir` 在升级后会被丢弃，不会迁移到任何工作区。

## 首次运行检查

**默认使用宿主模式，工作台无需配置 MiniMax API Key。** 在已登录的 MiniMax Code 对话中引用此工作台。H3、定妆图、旁白、配乐和转写可通过 `host_media` 工单，由宿主会话使用实际已授权的工具，再把产物交回工作流。缺少工具时，可提交已有素材。配置了本机 ComfyUI 等配乐工具时，也能直接在工作台启动本地配乐。宿主的套餐、能力和工具授权按当前账号为准。

工作台 Skill 会按当前工单加载制作、工具选择或验收规程。优先核对 MiniMax Code 中已挂载的官方 MiniMax 工具与模型。宿主音乐能力缺失时，可显式启用本机 MiniMax-Music3 备选。详见[能力与选择规则](skills/minimax-video-workbench/references/minimax-capabilities.md)。

Agent 先只读检查本机现有软件、项目目录和配置，再按用户要运行的功能确定缺项。优先复用已安装的软件和模型。

| 检查项 | 怎么检查 | 何时需要 |
| --- | --- | --- |
| MiniMax Code 桌面端 | 在关于页面确认版本至少为 3.1.20，导入并启用工作台 | 打开工作台 |
| 工作流仓库与构建产物 | 询问或查找用户的仓库位置，确认其中的 `package.json`、`pnpm-lock.yaml`、`dist/index.js`。插件目录仅包含界面与桥接代码。缺少源码时可从[项目仓库](https://github.com/liangliang205/minimax-video-workflow)克隆，或使用用户提供的完整源码 | 引擎与托管 MCP |
| Node.js、pnpm、Git | `node --version`（22 或以上）、`pnpm --version`。使用 Git 下载源码时检查 `git --version` | 安装依赖或重新构建引擎 |
| FFmpeg / ffprobe | `ffmpeg -version`、`ffprobe -version`，或验证本机配置的程序路径 | 探测媒体、抽帧、混音、成片处理 |
| HyperFrames CLI | 确认现有可执行入口并查看 `--help`，检查 `tools.hyperframes` | 代码镜头、母版渲染 |
| MiniMax Code 宿主工具 | 在当前聊天检查已启用的 H3 视频、图像、语音、音乐和转写工具及其权限 | 处理相应媒体工单。素材缺项时等待宿主工具或用户提供文件 |
| ComfyUI 与模型 | 检查配置中的本地服务、已装节点和对应权重。配乐检查 MiniMax-Music3，超分检查 AnimeVideo 或 SeedVR2 及现有超分脚本 | 启用对应的本地配乐或超分功能 |
| VSR | 确认用户已有的执行文件、模型和 `tools.vsr` 配置，检查 CLI 参数 | 用户明确要求擦除硬字幕 |
| 插帧 | 确认 ComfyUI 的 RIFE 节点、权重和 `tools.interpolate` 配置（默认 `http://127.0.0.1:8191`） | 用户在对话中明确要求镜头或成片母版插帧 |

发现缺项时，请先在 MiniMax Code 会话中向用户申请批准，列出软件、模型或包、版本或下载来源、目的、安装路径和需要的权限。使用宿主的批准提示或让用户在对话中明确同意。**收到明确批准后再执行对应的下载、克隆、依赖安装、模型拉取或升级。** 涉及修改系统 PATH、管理员权限或自动下载模型的安装脚本时，把这些操作一起列入批准请求。未获批准的项目标为待处理。

按批准范围准备好仓库后，在仓库根目录运行 `pnpm install --frozen-lockfile` 和 `pnpm build`，在对话中让 Agent 调用 `mvw_configure_engine` 填写工作流仓库目录，确认页面显示「引擎就绪」。工作台不预置任何本机路径，页面也不再提供引擎目录表单；也可以用环境变量 `MVW_ENGINE_DIR` 作为默认值。本机供应商配置可从 `config/providers.example.yaml` 复制为 `config/providers.yaml`，按需填入已安装的工具路径。插件运行目录由宿主管理，各工作区的项目绑定保存在宿主提供的 `dataDir/settings.json` 的 `projects` 映射里（见「工作区隔离」）。

用 `node scripts/smoke-local-config.mjs` 做零付费检查。端到端测试中的 MiniMax HTTP 和 CLI 全部使用 mock。

宿主模式在镜头质检时会把本地归档视频与质检帧交给 MiniMax Code 会话审阅。工作台固定以宿主模式驱动工单；如果 `providers.yaml` 显式写了 `generationMode: platform`，页面会提示该设置只在独立 CLI 或 MCP 中生效。单独使用项目 CLI 或 MCP 并希望直接调用平台时，可在项目配置里显式选择 `generationMode: platform`，再按该渠道配置凭据。

插件包内的 `servers.mcp.json` 使用占位端口 `9` 和路径 `/mcp/video-workbench`，由宿主在启动时改写为实际监听地址，无需手工修改。

## 本地测试

```bash
node --test miniapps/minimax-video-workbench/tests
```

测试全部使用 mock 引擎或零付费操作，不触发任何付费 MiniMax HTTP/CLI 调用。

## 打包

```bash
node scripts/build-miniapp.mjs
```

产物为 `miniapps/dist/minimax-video-workbench/` 与同目录下的 `minimax-video-workbench-<版本>.zip`。
