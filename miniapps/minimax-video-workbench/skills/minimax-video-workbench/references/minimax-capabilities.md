# MiniMax 能力与选择规则

口径为 2026-12-12。以当前会话显示的模型、工具输入结构、插件启用状态、用户授权和账户报价为执行依据。平台目录用来判断模型适用性，宿主的实际工具清单决定当前会话可以调用什么。

## MiniMax Code 的能力边界

| 入口 | 本项目怎么用 |
| --- | --- |
| Coding、Work、项目上下文、文件和终端、代码审阅 | 理解需求和原始素材，编写导演稿、代码镜头和母版工程，运行仓库已有命令。Coding 适合实现，Work 适合策划和素材整理。 |
| 内置浏览器、Chrome 扩展、Computer Use、无限画布 | 优先用内置浏览器验收工程页面和公开资料。需要登录态或桌面操作时，再按用户授权使用宿主 Chrome 扩展或 Computer Use。画布和文件侧栏用于比对真实素材和审片。 |
| Skills、记忆、插件市场、MCP、Mini Apps、插件扩展 | Skill 负责路由和规程。插件和 MCP 提供工具。工作台与引擎负责状态、审批、进度和资产。Mini App Node 的 `context.tool` 只涵盖已挂载的 MCP 和 Connector，Agent 自己的文件、终端和浏览器能力在宿主会话中使用。 |
| Agent Team、Advisor、自定义 Agent、Goal、调度、远控和消息集成 | 分别支持任务协作、专项咨询、长期目标、定时和远程操作。生产工单仍按工作流依赖推进。用户要求派发、调度或跨应用发送时再启用相应入口。 |
| H3/H3 Max、模型配置、订阅与额度 | 使用已登录宿主的官方视频生成插件。工具是否能提供指定参考模式、分辨率、时长、音轨、任务状态、付费确认与本地文件，按实际插件验证。 |

[MiniMax Code 官方总览](https://code.minimax.io/docs/code/welcome) · [H3 与 H3 Max](https://code.minimax.io/docs/code/agents/h3-max) · [Mini App 统一工具入口](https://code.minimax.io/docs/miniapp/authors/data)

## 官方模型目录与本项目用途

| 类别 | 查到的模型或产品 | 优先选择 |
| --- | --- | --- |
| 语言与多模态推理 | 当前主要为 MiniMax-M4、MiniMax-M3.1-Flash。价格页同时列 MiniMax-M3 的标准和 Priority 旧档 | 剧本、导演决策、跨镜一致性和完整质检优先 M4。工单整理、短改写和格式转换可用 M3.1-Flash，选择以当前会话模型为准。 |
| 视频 | MiniMax-H3、H3-Highspeed、H3-Lite；H3-Max、Max-Turbo、MG、NC、RH；旧款 Hailuo-2.3、Hailuo-2.3-Fast、Hailuo-02 | 定稿优先工单要求的 H3，草稿按批准的质量与成本用 Highspeed/Lite。H3 Max 可通过官方宿主插件使用。平台部分扩展款标注第三方供给方，当前项目默认使用 MiniMax 官方宿主和官方通道。H3-RH 发布页按 H3 480P 请求，不拼接模型 ID。 |
| 视频再生与提示增强 | H3 Regeneration、H3 Context-IR | 再生针对符合条件的 H3 768P 源，按需生成 2K。Context-IR 独立计费。只有工单要求且实际工具支持时启用。 |
| 图像 | MiniMax-H3-Image、H3-Image-Highspeed、H3-Image-Context-IR；旧款 image-01、image-01-live | 定妆、首尾帧和参考图默认使用 H3 Image。确认真实工具支持所需参考图数量与尺寸。 |
| 配音与音色 | speech-2.8-hd、speech-2.8-turbo，旧款 speech-2.6-hd、speech-2.6-turbo、speech-02-hd、speech-02-turbo；另有音色设计和快速克隆 | 优先保留导演已经确认的 MiniMax 音色和工单指定版本。短旁白用同步能力，长稿视工具支持选择异步。音色设计或克隆另行确认，并使用有权处理的声音素材。 |
| 转写与视觉工具 | Speech-to-Text（ASR）、API-vlm、服务端 web_search | ASR 负责真实对白和时间戳，优先宿主 MiniMax 转写或已有 MiniMax TTS 时间戳。视觉理解优先用宿主 MiniMax 模型；公开资料检索优先使用 MiniMax Code 当前提供的检索能力。 |
| 音乐 | MiniMax-Music3 官方开源权重；平台曾提供 Music 3.0 | 先检查宿主当前是否有官方音乐工具。官方 Token Plan 已说明音乐服务调整，旧模型名无需自动验证或试调用。宿主缺项时，优先已配置的本机 `MiniMaxAI/MiniMax-Music3`。ComfyUI 在这条路线上负责运行 MiniMax 权重。 |

[MiniMax 官方模型与计费目录](https://platform.minimax.io/docs/pricing/overview) · [Token Plan 音乐服务说明](https://platform.minimax.io/subscribe/token-plan) · [MiniMax-Music3 官方模型](https://huggingface.co/MiniMaxAI/MiniMax-Music3)

## 工单选型检查

1. 确认媒体类型、模型、操作模式、输出规格、参考输入以及时序。如果宿主只支持不同模型或模式，在派发前把差异交给用户确认，保持 MiniMax 路线。
2. 查会话里实际可见的工具及输入结构，核对官方来源、权限、账号额度和结果交付方式。使用宿主提供的工具名。价格页上的 API 型号、订阅账户与宿主工具是不同的入口。
3. 有合适的官方 MiniMax 宿主工具就使用它。若其所需能力缺失、拒绝授权或额度不足，向用户说明原因，核对可用的 MiniMax 备选。已配置的本机 MiniMax-Music3 和用户提供的已有素材可以继续使用。其他模型、外部供应商或独立平台凭据需要用户另外明确选择。
4. FFmpeg、FFprobe、HyperFrames 与本机已有的擦除、补帧、超分工具用于确定性编解码、质检、排版渲染和显式后处理。只有具有同等契约且经验证的 MiniMax 能力才接手对应步骤。涉及分辨率、构图、音轨或时长变化时回到工单核验。
