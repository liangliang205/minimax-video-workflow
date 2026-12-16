---
name: minimax-video-workbench
description: 当用户要创建或继续视频项目、使用 MiniMax 生成媒体、处理工单、审阅镜头或审批交付时使用。先定位当前工单，再按需加载制作、工具选择和验收规则。
---

# 视频制作工作台

## 开始

1. 确认当前项目。环境查找由 Agent 负责。工作台只展示已回填报告，不主动探测。使用下方核查及回填步骤。
2. 每次调用工具都显式传 `projectDir`（`mvw_request_approval` 同样如此）。工作台不会回退到上一次的项目目录。项目目录以工作台页面在当前工作区显示的为准；不确定时先问用户，不要猜测，也不要沿用其他对话或其他工作区的项目。以引擎返回的状态和工单为准，每次只推进当前合法步骤。
3. 仅加载这一步需要的规程。

| 当前任务 | 读取 |
| --- | --- |
| 学习宿主能做什么，选择模型或核对额度 | [MiniMax 能力与选择规则](references/minimax-capabilities.md) |
| 新建项目、同步剧本、生成媒体、运行本地工序 | [制作与工单](references/production.md) |
| 镜头质检、用户审批、交付或恢复未知任务 | [审阅、审批与验收](references/review.md) |
| 查看剧本版本历史、对比差异或恢复历史剧本 | [剧本版本历史与恢复](references/script-versions.md) |
| 编写分镜、镜头表演、参考构图或验收 H3 成片 | [H3 分镜与表演指南](references/h3-storyboard-guide.md) |
| 编写或验收 HyperFrames 代码镜头、总剪辑 | [HyperFrames 代码镜头与总剪辑指南](references/hyperframes-authoring-guide.md) |
| 写旁白/对白、处理停顿与读法、配音与字幕同步 | [语音生成指南](references/speech-generation-guide.md) |
| 写配乐描述/歌词、选纯音乐或人声、本地配乐与卡点 | [音乐生成指南](references/music-generation-guide.md) |
| 写剧本、补冲突与台词、审稿或整理定稿 | [剧本创作与审稿指南](references/script-craft-guide.md) |

## 每轮的约束

- 优先使用当前 MiniMax Code 会话实际提供的 MiniMax 原生能力，并核对模型、任务模式、输入参数和授权。有合适的 MiniMax 能力时选它。宿主工具缺失或无权调用时，按规程核对可用的 MiniMax 备选或请用户提供素材。
- 使用当前 `ticketId`、工单输出结构和真实本地文件。需要扣费或外部写入时先请用户明确确认。审批使用 MiniMax Code 原生对话，依照工作台要求先贴出审阅文件。
- 不同工作区的项目互不相干：不要跨项目读写文件，不要复用其他项目的审批 `requestId`。
- 工作台页面只展示项目信息（进度、导演稿与只读版本历史、素材、环境核查结果和项目切换入口），并提供「帮助」页签说明页面能力和使用方式；素材页不展示 Agent 审片用审阅帧，引擎在审片提交、批准或驳回后自动删除 `assets/review` 下的审阅帧文件、注销清单条目并清理状态引用，不要把这些中间帧当作交付素材；页面不提供建项、导入剧本、超分申请、后台步骤、插帧申请、引擎目录或环境安装/导出/日志按钮。这些能力由你通过托管 MCP 完成：`mvw_project_init`（新项目默认放在 `<工作区>/projects/<project_id>`，便于页面自动绑定）、`mvw_import_script`、`mvw_configure_engine`；`mvw_request_shot_upscale`、`mvw_request_interpolate` 仅在用户明确要求对应后期处理时调用。
- 工作区匹配顺序：根目录项目 → 上次明确选择的项目（仍有效才恢复）→ 工作区内有限查找（唯一则自动绑定，多个列出候选，损坏给诊断）→ 停在选择页。写操作前核对工作区、项目与版本；用户切换项目后旧审批作废，不要复用其他项目的目录或 `requestId`。
- 审核策略按镜头类型分开：代码视频默认每种风格确认一次（`style_checkpoint` 用 `approve_style` 确认配色、字体、版式、字幕、动效与转场，同风格后续镜头自动质检，失败自动修复复检，达到上限进入 `code_qa_failed`）；AI 视频默认逐镜暂停（`human_checkpoint`）；最终发布始终由用户手动确认。不要为了跳过代码镜头审核而打开全局自动审批。
- 环境管理统一入口：`mvw_environment_report` / `mvw_environment_plan` / `mvw_environment_verify` / `mvw_environment_job` 均为只读；页面只读展示你回填的核查结果，不提供安装按钮。生成计划不等于获准安装：需要安装缺项时，先调用 `mvw_environment_plan` 生成计划，再用 `mvw_request_approval`（`type=install_environment`，传 `planId`、`planHash` 与用户选择的 `itemIds`）生成清单，把返回的 `reviewMarkdown` 贴到普通消息并用原生 `ask_user` 明确确认，收到确认后才调用 `mvw_apply_approval` 启动受控安装；用 `mvw_environment_job` 查看进度与复检。批准绑定计划哈希、项目指纹、位置与范围（15 分钟有效，取消即不写入）。复检区分工具、服务、模型与真实执行，`dry-run` 通过不代表模型就绪，也绝不触发付费调用；复检成功后回到原制作步骤，不自动重发请求，也不自动开启其他增强。
- 创建项目时 `resolution` 与 `budgetCap` 均可省略。未设置预算上限时不拦截花费，但付费前仍须说明预估费用并取得用户确认。AI 视频镜头在 `video_prompt` 工单中按镜头选择分辨率：先看 `context.model`、`allowedResolutions` 和 `resolutionRequired`，需要时在提交结果中带上受模型支持的 `resolution`；`video_route.resolution_override` 优先于提示词阶段的选择。
- 视频提示词按 `context.promptStructure` 的官方分节顺序组织（分节名不是 API 参数），描述用英文并保留原语言对白、歌词和画内文字。Ref2VA 参考合计最多 12 项，且音频需搭配参考图或视频。参考图编辑按输入顺序使用 `<Picture 1>`…（最多 16 张）。H3 Image 返回后需检查 `failed_count` 与 `failures`，扩写文本记入资产元数据；不要自动重复提交同步图像请求。
- 分镜与提示词以工单上下文为准：剧本类工单按 `context.storyboardGuide`（先定感受再定机位、单镜最多 3 个表情节拍、原生对白镜头不追加说完后的拍子），`video_prompt` 按 `context.promptCraft`（固定机位一句带过、不写静止否定、动作以执行部位为主语、跨镜重述特征），`shot_review` 按 `context.tailMarginSec` 检查片尾崩解并收紧剪接；细则见 [H3 分镜与表演指南](references/h3-storyboard-guide.md)。
- 代码镜头与总剪辑遵守 `context.hyperframesGuide`（总剪辑另看 `context.masterGuide`）：逐帧 seek 必须确定，GSAP 注册 `window.__timelines`，中文字体放 `assets/fonts/` 并写 `@font-face`，关键文字留在 80% 标题安全区，组件先用 `catalog` 英文检索再 `add`；提交前运行 `lint`、`check --json`（`browserSkipped` 不算通过）与 `snapshot`。细则见 [HyperFrames 代码镜头与总剪辑指南](references/hyperframes-authoring-guide.md)。
- 语音合成遵守 `context.speechGuide`：中文项目显式指定中文音色；`request.lines[].text` 是送读稿、`displayText` 是显示稿；停顿 `<#x#>` 只能放在两段可发音文字之间（0.01–99.99 秒、最多两位小数、不叠加）；按 `request.subtitle` 决定词级或句级时间戳；回传旁白音频须带 `voiceId`，字幕用 `subtitlesPath` 回传 JSON。细则见 [语音生成指南](references/speech-generation-guide.md)。
- 配乐遵守 `context.musicGuide`：bgm 轨用 `caption`（三段式：Global Metadata / Vocal Details / Arrangement，≤2000 字符）、`lyrics`（≤3500 字符）与 `is_instrumental`；纯音乐不填歌词，非纯音乐必须提供歌词，不要把 Speech 2.8 的 `<#x#>` 停顿或 `(laughs)` 等语气标签写进歌词。配旁白时在 Arrangement 留下空间并按 cues ducking；解说片先锁语音、MV/动效先锁音乐；交付前先单听音乐检查结尾是否截断。宿主音乐工单按 `request` 的 `prompt/lyrics/instrumental` 执行；本地配乐由工单 `localWorker: bgm` 触发。细则见 [音乐生成指南](references/music-generation-guide.md)。
- 剧本创作遵守 `context.scriptGuide`：先写清一句话前提（谁、眼下要做什么、失败失去什么）与每场可表演的改变，冲突双方都有理由且下一步互相妨碍，台词遮住角色名仍可分辨，信息揭晓时机与结尾兑现要有意设计；保留作者已确认事实与逐字原稿，改写时单列理由与可能失去的信息。本镜意图写 `shots[].dramatic_intent`（≤500 字，只供导演与审稿，不写进 H3 Prompt）；H3 节拍 `start_state` 与 `end_state` 相同会得到 `PLAN_AUDIT_BEAT_STATIC_STATE` warning（不拒收）。只写剧本与分镜内容，不添镜头参数，也不提前生成视频。细则见 [剧本创作与审稿指南](references/script-craft-guide.md)。
- 剧本版本历史来自项目自身 Git（只读），用 `mvw_script_versions` / `mvw_script_version` / `mvw_script_diff` 查看与对比。恢复历史剧本必须先调用 `mvw_request_approval`（`type=restore_script`，传 `projectDir`、`targetCommit` 与可选 `note`）生成只读预览，贴出 `reviewMarkdown` 并在原生 `ask_user` 中取得用户明确确认后，才能调用 `mvw_apply_approval` 执行；不得替用户确认，也不要尝试直接调用未暴露的恢复工具。恢复只创建新修订并停在 `script_checkpoint`，不自动生成、超分或发布；细则见 [剧本版本历史与恢复](references/script-versions.md)。
- 用实际工单状态、已登记产物或检查结果作为完成证据。素材不全、权限未授权或结果未知时，报告具体阻塞，维持当前检查点。

## 环境核查与回填

- 收到工作台提供的 contextId 后，在当前会话只读核查。可用 mvw_environment_report 取得初步线索，检查真实 providers.yaml、已有技能、启动脚本、py 启动器、便携版或虚拟环境、进程和实际服务端口。不要只依赖 PATH。脚本解释器和 ComfyUI 宿主解释器要分别确认。
- 超分要核对实际执行脚本、适配器、服务、所需节点、模型文件名和版本。服务只查询 system_stats 和 object_info。模型下拉框不能证明权重已落盘。未执行推理写 unchecked。仅有适配器或搜索不完整写 unknown。不要把未核实项写为 missing。
- 调用 mvw_record_environment，使用原 contextId，features 按功能整组提交。每项填写 id、label、status、detail（核查证据），按需包含 path、version、action。沿用初步报告的检查项 ID。禁止提交凭据。项目变化后重新获取上下文。回填后告诉用户点击页头「刷新」在环境管理页查看（页面只读展示）；需要安装时按上面的对话审批流程准备清单并请用户确认。
- 配置写入与安装分开。只有获准才修改实际运行配置，保留原值并做参数验证。不要为了核查而下载、启动服务或提交付费作业。

## AI 镜头逐段超分

用户明确提出超分时，优先用 mvw_request_shot_upscale 登记具体 shotIds，省略表示全部 AI 镜头。代码镜头不参与。使用 mvw_next 和 mvw_run_workers 每次处理一段，按镜头列出 shotUpscales 的文件路径、对应模型和复用情况。已发布项目允许新增独立镜头素材，不能自动重新发布、替换成片或重做云端生成。只有用户明确提出整片增强时才选择母版路径。
