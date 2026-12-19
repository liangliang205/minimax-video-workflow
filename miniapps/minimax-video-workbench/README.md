# 幕序 · Actria（视频制作工作台 · MiniMax Code Mini App）

把本机 `minimax_video_workflow` 接入 MiniMax Code 桌面端，以纯阅览液态玻璃制作台（`幕序 · Actria`）查看和审阅本地视频项目，并在对话中通过 Agent 推进制作。

## 页面能做什么

| 页面操作 | 工作流入口 |
| --- | --- |
| 查看进度条与制作看板 | `status` 的 `stepsSnapshot`（制作中顶部显示一行 6 阶段进度条，交付后自动收起；点击顶栏项目状态展开制作看板与分阶段明细） |
| 查看页面使用方法与常用指令 | 右上角「帮助」悬空玻璃卡片 |
| 读取花费、状态、当前工单与导演稿 | `status`、`next`、审阅台按 `概览 / 剧本 / 视觉 / 音频 / 后期` 展示整片内容，选单镜时聚焦该镜台词、节拍与动作 |
| 查看剧本修订与只读版本历史 | 项目自身 Git 中修改 `script.yaml` 的提交；由「概览」页内「修订 · Vn」进入内联剧本修订对比，再从「版本记录与恢复」打开只读完整历史页，不提供恢复按钮 |
| 审批剧本、确认定妆、审片或发布 | Agent 在 MiniMax Code 对话调用原生 `ask_user`，用户在对话里选择批准或拒绝 |
| 恢复历史剧本、安装环境缺项 | Agent 在对话中准备预览或清单（`mvw_request_approval`），贴出摘要并用原生问卷确认后再执行 |
| 统一预览成片、单镜与素材 | 左侧统一多模式媒体舞台（成片/单镜播放 + 无损「临时预览模式」查看定妆图/音色试听/字幕安全区/转场/画质对比）；底部连续时间轴与「成片与分镜 / 定妆图 / 配音配乐 / 历史素材」合并媒体栏，审阅帧不在页面展示并由引擎审片后自动清理 |
| 查看与切换当前工作区项目 | 自动静默绑定与刷新当前工作区项目；右上角「环境」悬空卡片内展示当前工作区、项目路径与「切换当前工作区项目」入口（列出候选、损坏诊断与旧路径提示） |
| 环境核查结果 | 右上角「环境」悬空卡片只读展示 Agent 回填的核查结果与缺项建议；安装由 Agent 在对话中确认后执行并复检 |

页面为纯阅览看片伴侣，不提供建项、导入剧本、打开项目、超分申请、后台步骤、插帧申请、引擎目录表单、环境安装/导出/日志按钮或恢复按钮；这些操作在 MiniMax Code 对话中用自然语言指挥 Agent 完成。Agent 通过托管 MCP 调用 `mvw_project_init`、`mvw_import_script`、`mvw_configure_engine`，且只在用户明确要求时调用 `mvw_request_shot_upscale` 或 `mvw_request_interpolate`。恢复历史剧本与环境安装缺项都先由 Agent 用 `mvw_request_approval` 准备只读预览或清单，贴出摘要并用原生问卷取得用户确认后，再用 `mvw_apply_approval` 执行。

创建项目时 `resolution`（项目默认分辨率）和 `budgetCap`（预算上限）都是可选项。未设置预算上限时不做预算拦截，页面花费行显示「未设置预算上限」。AI 视频镜头的分辨率在 `video_prompt` 阶段按镜头选择：工单 `context` 提供 `model`、`allowedResolutions` 和 `resolutionRequired`，提交提示词时传 `resolution`（`480P` / `768P` / `2K`，需受该模型支持）；若剧本 `video_route.resolution_override` 已指定，则以剧本为准。HyperFrames 代码镜头和母版渲染在未设置项目分辨率时使用供应商配置的默认分辨率。

审阅台选中「★ 完整成片」时按 `概览 / 剧本 / 视觉 / 音频 / 后期` 组织（默认落于「概览」），右侧点选定妆图、角色配音、配乐、字幕安全区、转场或画质对比时，左侧舞台无损切入临时预览模式并在退出时恢复成片原秒数；选中任意单镜时自动收起整片标签，仅展示该镜台词、节拍、景别/运镜、画面动作与可展开的制作参数。视图读取项目现有的 `script.md`，通过原有的导演稿同步流程回写修改。

## 剧本修订与版本管理

在审阅台「概览」页内展示「修订 · Vn」入口（工作稿有未同步修改时标注 `*`），点击在审阅台内联打开「剧本修订」对比视图（默认对比上一版与当前已提交版本，红删绿增行内高亮，点击分镜段落可联动定位画面）；点「版本记录与恢复」可进一步进入只读完整版本历史页。历史来自项目自身 Git 中修改根目录 `script.yaml` 的提交，不读取工作流源码仓库，也不会写入项目。

- 左栏可搜索版本号、摘要或备注，首屏 30 条并可继续加载更早版本；每条显示当前、已发布、恢复来源、修订冲突或旧格式标记。
- 右栏预览历史导演稿（缺失 `script.md` 时由历史 `script.yaml` 重建并标注），支持查看原文、与当前版对比、任选两个版本对比并交换方向，可只读切换结构化分析与「逐行文本 / 原始 YAML」差异；结构化的字段、分镜移位与关联代码/合成文件都带行内高亮。
- 页面不提供恢复按钮。需要恢复时在对话里说“把剧本恢复到 V12”，Agent 用 `mvw_request_approval`（`type=restore_script`）生成只读恢复预览，贴出影响摘要并在原生问卷中由你确认后，才由 `mvw_apply_approval` 创建新修订并停在剧本检查点；已发布项目的旧成片会归档保留，不会自动重新生成、超分或覆盖发布。

在 MiniMax Code 对话中引用「视频制作工作台」并请 Agent 发起当前审批。Agent 先用 `mvw_request_approval` 准备请求，在宿主对话用原生问卷展示项目、操作、镜头及剪辑范围。用户选择后，Agent 用 `mvw_apply_approval` 执行或取消这条请求。拒绝请求不改变项目。切换项目、重启工作台或超过 15 分钟后需重新申请。发布交付登记本地成片。

将宿主对 `mvw_apply_approval` 的工具权限保持为询问。原生问卷由宿主管理，托管 MCP 收到 Agent 提交的结果参数，宿主未提供可由插件校验的问卷凭据。[MiniMax Code 权限说明](https://code.minimax.cn/docs/code/workflows/permissions)

问卷出现前，对话会先列出本次审批的本地文件链接。剧本审阅对应导演稿，定妆对应导演稿和已有参考图，审片对应当前候选视频和质检帧，发布对应待交付成片。新版本的引擎会提供当前镜头和定妆素材的准确路径，更新插件时请在引擎仓库重新执行 `pnpm build`。

## 工作区隔离

- 页面按所在对话的工作区目录保存项目绑定：同一工作区的对话共享绑定，换一个工作区打开就是「尚未选择项目」。为此在 `miniapp/miniapp.json` 声明了 `permissions.session: ["read"]`，只用来读取当前对话的工作区目录；宿主会在页面上询问授权。
- 没有工作区路径时，使用宿主会话标识在内存中隔离项目。读不到会话标识时只在当前页面有效。旧版 default 绑定不再加载。切换窗口、恢复页面或执行写操作时重新核对工作区。

### 匹配顺序

打开、恢复窗口或切换工作区时，页面先清空旧项目视图，再按下列顺序解析当前项目（页面、MCP、媒体读取、后台任务、环境任务和审批共用同一解析逻辑）：

1. 工作区根目录自身就是项目（根目录有可解析且归属一致的 `project.yaml` 与 `ledger/state.json`）时直接加载；文件损坏（缺少 `project_id`、`state.json` 无法解析、`source/script.yaml` 的 `project_id` 不一致等）时显示诊断并停止自动发现，避免误建或误认项目。
2. 否则恢复该工作区上次明确选择的项目：仅当路径、项目身份和绑定关系仍有效才恢复；绑定的目录被删除或损坏时解除绑定、作废旧审批并进入下一步。
3. 仍无有效绑定时，在工作区内有限查找（最多两层，跳过 `assets`、`shots`、`ledger`、`exports`、`source` 等目录）：只有一个有效项目就自动绑定；多个则列出名称和完整路径供选择（`ambiguous`）；没有则提示在对话中新建项目、导入剧本或打开已有项目；损坏项目以诊断列出。
4. 无法确认工作区（非路径工作区或 `default`）时停在选择页（`unknown`），不会回退到其他工作区或旧版全局路径。

显式选择项目只接受当前工作区内的有效项目：持久工作区选择工作区之外的目录返回 `PROJECT_OUTSIDE_WORKSPACE`（403），损坏项目返回 `PROJECT_CORRUPT`（409），无效目录返回 `INVALID_PROJECT`（400）。选择本身不会创建或修改项目。

### 隔离与切换

- 右上角「环境」悬空卡片内展示当前工作区、项目路径与「切换当前工作区项目」入口，可查看工作区候选、诊断与旧路径提示，并切换或清除绑定。
- 写操作（页面操作、显式请求、后台步骤、环境安装）都会附带工作区版本 `workspaceEpoch` 与当前项目校验：切换后到达的旧请求返回 `WORKSPACE_CHANGED`（409）或 `PROJECT_CONFLICT`（409），不会落到新项目上。
- 切换项目时停止旧轮询、清空预览、丢弃迟到的响应并作废旧审批（旧 `requestId` 返回 `APPROVAL_STALE`）；已启动的后台任务仍记在原项目下，不会重复提交。审阅位置按项目保存在本机 `localStorage`。
- 托管 MCP 工具必须显式传 `projectDir`，不再回退到上一次的项目目录；`mvw_request_approval` 同样要求 `projectDir`。通过对话在当前工作区内新建或导入的项目（推荐放在 `<工作区>/projects/<项目名>`）会绑定到该工作区；其他工作区的绑定不受影响。
- 审批请求和后台步骤按项目目录分开，互不阻塞；页面、MCP 与审批始终指向同一项目。
- 旧版写在 `settings.json` 里的全局 `projectDir` 在升级后会被丢弃，仅作为 `legacyHint` 迁移提示显示，不会迁移或激活到任何工作区。

## AI 镜头超分

页面不再显示超分卡片或按钮。用户明确提出超分时，由 Agent 在对话中调用 `mvw_request_shot_upscale`（可传 shotIds 和 model，seedvr2 或 animevideo），能力通过工作台技能开放给 Agent。引擎的 request_upscale 默认处理所有 AI 镜头，指定 master 为 true 才处理未发布母版。混合项目自动跳过代码镜头。

每次运行 upscale_shot 处理一段，结果存放在 assets/upscale/镜头编号/ 并登记来源、模型、哈希和尺寸。制作中先清除硬字幕，再超分、补帧和总合成。已发布项目只生成独立素材，保留 released 状态和原交付文件。如果要用新素材重新剪辑，请单独建立新的交付版本。

## 环境管理

工作台打开时只读取 Agent 已提交的报告，页面不提供核查或安装按钮。需要核查时，在对话中让 Agent 查找实际程序、配置、启动脚本、服务和模型，并用 `mvw_record_environment` 逐功能回填；页面会自动静默刷新，点击右上角「环境」即可在悬空卡片中只读查看。已绑定项目与其他项目分别存储，未核实的工具不进入安装计划。本机 Agent 可在引擎配置旁的 `config/.env.agent-findings.json` 保存共用的脱敏环境记录。报告记录的是检查时状态，不代表服务持续在线。

下列诊断 API 和 CLI 仅供主动排查与安装复检。PATH 查询失败时仍需 Agent 核查便携版或其他解释器。仅找到适配器时，实际执行脚本仍为待核实。

工作台的「环境」悬空卡片、`mvw doctor` 系列 CLI 命令和托管 MCP 只读工具共用同一套检测与批准记录（`miniapp/node/env-doctor.mjs`、`miniapp/node/env-install.mjs`），纯 Node ESM 实现，不依赖编译后的引擎，因此引擎未构建时也能给出完整诊断。

- **只读检测**：按功能汇总工具、服务、节点、权重和资源状态（`workbench`、`engine`、`base_tools`、`media`、`code_video`、`minimax_cloud`、`local_music`、`vsr`、`upscale`、`interpolate`、`resources`），每个检查项带状态（`ok` / `reusable` / `missing` / `incompatible` / `path_error` / `service_offline` / `unknown` / `unchecked`）、路径或版本、影响说明与下一步动作。检测不下载模型、不启动服务、不触发付费生成；凭据只显示是否已配置和环境变量名，不输出凭据值。
- **缺项汇总与复用**：一次检测列出全部缺项及影响范围。配置路径错误但 PATH 或共享模型目录已有可用安装时标为 `reusable` 并给出候选，可生成配置更新项指向已有安装，不重复下载。仅缺失且被用户指定的功能才会生成安装项，未请求的可选增强不会自动安装或启用。
- **可审阅安装计划**：`POST /api/env/plan` / `mvw_environment_plan` / `mvw install-plan` 只生成计划（目标路径、来源与校验值、大小、磁盘可用空间、写入范围、权限、手动步骤、校验方式）。计划生成不下载软件、不写配置；没有可信下载目录时，缺失项只产出人工步骤，不猜测下载来源。
- **明确授权绑定**：批准记录（对话中的 `mvw_request_approval` + `mvw_apply_approval`，或 `POST /api/env/approve` / `mvw install-plan --approve`）绑定 `planId`、计划哈希、每个获批项目的指纹（版本、来源、目标、写入范围与权限）、安装位置、范围（`global` / `project` 与项目目录）和有效期（对话审批 15 分钟，API/CLI 30 分钟）。批准记录中的项目指纹按用户展示并批准的内容重新计算，计划内容变化、位置变化、范围或项目不匹配、过期或已取消的批准都会被拒绝（`PLAN_CHANGED`、`APPROVAL_PLAN_CHANGED`、`APPROVAL_LOCATION_MISMATCH`、`APPROVAL_SCOPE_MISMATCH`、`APPROVAL_EXPIRED`、`APPROVAL_CANCELLED`）；未获批项目保持 `not_approved`。批准可在页面或 `POST /api/env/cancel` 中取消。
- **受控执行与回滚**：`POST /api/env/install` / `mvw install --plan --approval` 只执行获批且内容未变化的项目；同一项目并发点击共享同一任务（`duplicate: true`），已完成的同指纹项目复用不再下载。下载先写临时文件并校验大小与 SHA-256，通过后原子移动到目标；目标已存在且未批准替换时拒绝覆盖。配置更新先备份到 `dataDir/env/backups/`，写入失败恢复原配置；任何单项失败不影响其他项，之后可只重试未完成项。安装记录保存在 `dataDir/env/installs.json`，脱敏日志保存在 `dataDir/env/install-log.jsonl`。
- **复检四层**：`POST /api/env/verify` / `mvw verify` / `mvw_environment_verify` 区分 `path`（工具/文件）、`service`（本地服务与节点）、`model`（权重）与 `execution`（真实执行）四层。`dry-run` 通过只标记 `dry_run_passed`，不算模型就绪、不算完全验证，也绝不触发付费调用；`ready` 与 `fullyVerified` 分开显示。项目范围的复检返回 `resume` 信息：回到原制作步骤，`requiresNewRequest: false`、`autoRequested: false`、`autoEnabledOtherEnhancements: false`、`paidCalls: 0`，不写项目目录。
- **任务隔离**：环境安装在独立后台任务中运行，记录所属工作区与原项目。切换工作区或项目不会把任务结果写进新项目；其他工作区按任务 ID 读取返回 `WORKSPACE_CHANGED`（409），任务列表只显示当前工作区的任务。
- **脱敏**：报告、导出诊断、计划和日志都会移除凭据值、`Authorization` 头、`sk-` 令牌和带密钥的 URL 参数。诊断导出与日志可通过 `GET /api/env/report?export=1` / `GET /api/env/logs` 或 `mvw` CLI 获取，页面只读展示核查结果。

### 自动安装范围

工作台会列出以下可选项。生成计划不会自动勾选。选择项目后，批准与工作区、项目和引擎配置位置绑定。执行前会再次核对，安装完成后按受影响的功能分别显示复检结果。

| 缺项 | 处理方式 |
|---|---|
| FFmpeg 或 ffprobe | Windows 检出 WinGet 时合并成一个 Gyan.FFmpeg 8.0.1 用户级安装项，不自动升级。若宿主尚未刷新 PATH，重启后复检。 |
| HyperFrames | 通过 npm 将 0.10.46 安装到工作台数据目录下的独立工具目录，禁用生命周期脚本。按复检提示将 MVW_HYPERFRAMES_BIN 绑定到 bin/hyperframes.mjs，浏览器和真实渲染另行验证。 |
| SeedVR2 3B FP16 | 将 MVW_SEEDVR2_DIR 设为实际节点使用的绝对模型目录。模型和 VAE 可分别批准下载，按固定版本核对大小和 SHA-256，已有文件不会被覆盖。 |
| VSR、ComfyUI 自定义节点及其他权重 | 计划提供来源与手动步骤。先确认已有实例、显卡、模型版本和安装目录，按需处理后重新检测。 |

### CLI

```bash
mvw doctor [--feature <id>] [--format json|text] [--repo dir] [--config path]
mvw install-plan [--feature <id>] [--scope global|project] [--project-dir dir] [--output plan.json] [--approve id1,id2]
mvw install --plan plan.json --approval <approvalId> [--data-dir dir]
mvw verify [--feature <id>] [--project-dir dir] [--dry-run] [--repo dir] [--config path] [--data-dir dir]
```

`--data-dir` 默认是 `~/.minimax-video-workbench`，也可用 `MVW_DATA_DIR` 指定；`--repo` 优先于 `MVW_ENGINE_DIR`。环境命令不依赖引擎构建，退出码：`0` 成功，`1` 业务拒绝或安装失败，`2` 用法错误。

### 托管 MCP

`mvw_environment_report`、`mvw_environment_plan`、`mvw_environment_verify`、`mvw_environment_job` 为只读工具，引擎未构建时也可用。安装执行不在 MCP 中直接暴露：Agent 先用 `mvw_request_approval`（`type=install_environment`，传 `planId`、`planHash` 与所选 `itemIds`）生成清单，在对话中贴出清单并用原生 `ask_user` 取得用户明确确认后，再用 `mvw_apply_approval` 启动受控后台安装；也可继续通过 `mvw install` CLI 执行。一次安装许可只覆盖本次环境准备，不替代付费生成、硬字幕消除、超分、补帧或最终发布的原有授权。

## 首次运行检查

**默认使用宿主模式，工作台无需配置 MiniMax API Key。** 在已登录的 MiniMax Code 对话中引用此工作台。H3、定妆图、旁白、配乐和转写可通过 `host_media` 工单，由宿主会话使用实际已授权的工具，再把产物交回工作流。缺少工具时，可提交已有素材。配置了本机 ComfyUI 等配乐工具时，也能直接在工作台启动本地配乐。宿主的套餐、能力和工具授权按当前账号为准。

工作台 Skill 会按当前工单加载制作、工具选择或验收规程。优先核对 MiniMax Code 中已挂载的官方 MiniMax 工具与模型。宿主音乐能力缺失时，可显式启用本机 MiniMax-Music3 备选；配乐的三段 Caption、`lyrics`/`is_instrumental` 规则与验收清单见[音乐生成指南](skills/minimax-video-workbench/references/music-generation-guide.md)。剧本创作按 `context.scriptGuide` 写前提、冲突与台词，本镜意图写进 `dramatic_intent`；规则与审稿指令见[剧本创作与审稿指南](skills/minimax-video-workbench/references/script-craft-guide.md)。详见[能力与选择规则](skills/minimax-video-workbench/references/minimax-capabilities.md)。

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
pnpm test
```

插件测试（`node --test`）覆盖工作区隔离与切换（W01–W03）、审批失效、后台任务归属、环境检测与授权安装（E01–E13，含对话审批、服务端接口与 CLI 路径）、只读剧本版本接口与恢复审批、素材汇总去重与实时音频派生、审阅帧清理；引擎测试（`pnpm test`）覆盖代码/AI 视频分流审核（R01–R03）和补帧、独立倍率、后期顺序与素材失效（P01–P06）。测试全部使用 mock 引擎、注入的环境依赖或零付费操作，不触发任何付费 MiniMax HTTP/CLI 调用。

## 打包

```bash
node scripts/build-miniapp.mjs
```

产物为 `miniapps/dist/minimax-video-workbench/` 与同目录下的 `minimax-video-workbench-<版本>.zip`。
