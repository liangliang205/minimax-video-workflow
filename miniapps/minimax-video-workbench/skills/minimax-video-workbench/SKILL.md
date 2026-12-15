---
name: minimax-video-workbench
description: 当用户要创建或继续视频项目、使用 MiniMax 生成媒体、处理工单、审阅镜头或审批交付时使用。先定位当前工单，再按需加载制作、工具选择和验收规则。
---

# 视频制作工作台

## 开始

1. 确认当前项目。首次安装或引擎未就绪时，先按 [README](../../README.md) 检查本机依赖。缺项时列明下载来源、所需权限和用途，获得用户批准后安装。
2. 每次调用工具都显式传 `projectDir`（`mvw_request_approval` 同样如此）。工作台不会回退到上一次的项目目录。项目目录以工作台页面在当前工作区显示的为准；不确定时先问用户，不要猜测，也不要沿用其他对话或其他工作区的项目。以引擎返回的状态和工单为准，每次只推进当前合法步骤。
3. 仅加载这一步需要的规程。

| 当前任务 | 读取 |
| --- | --- |
| 学习宿主能做什么，选择模型或核对额度 | [MiniMax 能力与选择规则](references/minimax-capabilities.md) |
| 新建项目、同步剧本、生成媒体、运行本地工序 | [制作与工单](references/production.md) |
| 镜头质检、用户审批、交付或恢复未知任务 | [审阅、审批与验收](references/review.md) |

## 每轮的约束

- 优先使用当前 MiniMax Code 会话实际提供的 MiniMax 原生能力，并核对模型、任务模式、输入参数和授权。有合适的 MiniMax 能力时选它。宿主工具缺失或无权调用时，按规程核对可用的 MiniMax 备选或请用户提供素材。
- 使用当前 `ticketId`、工单输出结构和真实本地文件。需要扣费或外部写入时先请用户明确确认。审批使用 MiniMax Code 原生对话，依照工作台要求先贴出审阅文件。
- 不同工作区的项目互不相干：不要跨项目读写文件，不要复用其他项目的审批 `requestId`。
- 工作台页面只负责展示进度、导演稿和素材，并提供「帮助」页签说明页面能力和使用方式；页面不提供建项、导入剧本、插帧申请或引擎目录表单。这些能力由你通过托管 MCP 完成：`mvw_project_init`（新项目默认放在 `<工作区>/projects/<project_id>`，便于页面自动绑定）、`mvw_import_script`、`mvw_configure_engine`；`mvw_request_interpolate` 仅在用户明确要求本地插帧时调用。
- 创建项目时 `resolution` 与 `budgetCap` 均可省略。未设置预算上限时不拦截花费，但付费前仍须说明预估费用并取得用户确认。AI 视频镜头在 `video_prompt` 工单中按镜头选择分辨率：先看 `context.model`、`allowedResolutions` 和 `resolutionRequired`，需要时在提交结果中带上受模型支持的 `resolution`；`video_route.resolution_override` 优先于提示词阶段的选择。
- 用实际工单状态、已登记产物或检查结果作为完成证据。素材不全、权限未授权或结果未知时，报告具体阻塞，维持当前检查点。
