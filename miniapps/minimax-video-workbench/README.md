# 视频制作工作台（MiniMax Code Mini App）

把本机 `minimax_video_workflow` 接入 MiniMax Code 桌面端，从一个页面查看和推进本地视频项目。

## 页面能做什么

| 页面操作 | 工作流入口 |
| --- | --- |
| 创建项目、导入 YAML 或 JSON 剧本 | `project-init`、`import-script` |
| 读取预算、状态、当前工单与导演稿 | `status`、`next`、渲染当前项目的 Markdown 导演稿 |
| 运行当前后台步骤 | `run-workers`（后台执行，页面轮询） |
| 审批剧本、确认定妆、审片或发布 | Agent 在 MiniMax Code 对话调用原生 `ask_user`，用户在对话里选择批准或拒绝 |
| 查看镜头、关键帧、配乐及成片 | `assets/manifest.json` 中已登记的本地媒体 |

导演稿按项目概览、视觉与定妆、逐镜审阅、后期音画和修改意见组织。工作台优先显示当前阶段相关的内容。逐镜审阅默认选中当前镜头，先展示镜内节拍、动作、台词和验收清单，制作参数与参考可展开。切换到「完整稿」可查看全部内容。视图读取项目现有的 `script.md`，通过原有的导演稿同步流程回写修改。

在 MiniMax Code 对话中引用「视频制作工作台」并请 Agent 发起当前审批。Agent 先用 `mvw_request_approval` 准备请求，在宿主对话用原生问卷展示项目、操作、镜头及剪辑范围。用户选择后，Agent 用 `mvw_apply_approval` 执行或取消这条请求。拒绝请求不改变项目。切换项目、重启工作台或超过 15 分钟后需重新申请。发布交付登记本地成片。

将宿主对 `mvw_apply_approval` 的工具权限保持为询问。原生问卷由宿主管理，托管 MCP 收到 Agent 提交的结果参数，宿主未提供可由插件校验的问卷凭据。[MiniMax Code 权限说明](https://code.minimax.cn/docs/code/workflows/permissions)

问卷出现前，对话会先列出本次审批的本地文件链接。剧本审阅对应导演稿，定妆对应导演稿和已有参考图，审片对应当前候选视频和质检帧，发布对应待交付成片。新版本的引擎会提供当前镜头和定妆素材的准确路径，更新插件时请在引擎仓库重新执行 `pnpm build`。

## 首次运行检查

Agent 先只读检查本机现有软件、项目目录和配置，再按用户要运行的功能确定缺项。优先复用已安装的软件和模型。

| 检查项 | 怎么检查 | 何时需要 |
| --- | --- | --- |
| MiniMax Code 桌面端 | 在关于页面确认版本至少为 3.1.20，导入并启用工作台 | 打开工作台 |
| 工作流仓库与构建产物 | 询问或查找用户的仓库位置，确认其中的 `package.json`、`pnpm-lock.yaml`、`dist/index.js`。插件目录仅包含界面与桥接代码。缺少源码时可从[项目仓库](https://github.com/liangliang205/minimax-video-workflow)克隆，或使用用户提供的完整源码 | 引擎与托管 MCP |
| Node.js、pnpm、Git | `node --version`（22 或以上）、`pnpm --version`。使用 Git 下载源码时检查 `git --version` | 安装依赖或重新构建引擎 |
| FFmpeg / ffprobe | `ffmpeg -version`、`ffprobe -version`，或验证本机配置的程序路径 | 探测媒体、抽帧、混音、成片处理 |
| HyperFrames CLI | 确认现有可执行入口并查看 `--help`，检查 `tools.hyperframes` | 代码镜头、母版渲染 |
| MiniMax HTTP 或 MMX CLI | 检查 `config/providers.yaml` 的区域、传输方式和凭据来源是否已就绪。仅使用 CLI 时查看 `mmx --help` 并核对 `mmxCommands` | 云端生成、语音及识别。凭据由用户提供，检查时只报告是否已配置 |
| ComfyUI 与模型 | 检查配置中的本地服务、已装节点和对应权重。配乐检查 MiniMax-Music3，超分检查 AnimeVideo 或 SeedVR2 及现有超分脚本 | 启用对应的本地配乐或超分功能 |
| VSR | 确认用户已有的执行文件、模型和 `tools.vsr` 配置，检查 CLI 参数 | 用户明确要求擦除硬字幕 |
| 插帧 | 确认 ComfyUI 的 RIFE 节点、权重和 `tools.interpolate` 配置（默认 `http://127.0.0.1:8191`） | 用户在页面「本地插帧」里明确申请镜头或成片母版 |

发现缺项时，请先在 MiniMax Code 会话中向用户申请批准，列出软件、模型或包、版本或下载来源、目的、安装路径和需要的权限。使用宿主的批准提示或让用户在对话中明确同意。**收到明确批准后再执行对应的下载、克隆、依赖安装、模型拉取或升级。** 涉及修改系统 PATH、管理员权限或自动下载模型的安装脚本时，把这些操作一起列入批准请求。未获批准的项目标为待处理。

按批准范围准备好仓库后，在仓库根目录运行 `pnpm install --frozen-lockfile` 和 `pnpm build`，在工作台填写引擎目录，确认显示「引擎就绪」。引擎路径也可通过 `MVW_ENGINE_DIR` 配置。本机供应商配置可从 `config/providers.example.yaml` 复制为 `config/providers.yaml`，按需填入已安装的工具路径。插件运行目录由宿主管理，项目目录保存在宿主提供的 `dataDir/settings.json`。

用 `node scripts/smoke-local-config.mjs` 做零付费检查。端到端测试中的 MiniMax HTTP 和 CLI 全部使用 mock。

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
