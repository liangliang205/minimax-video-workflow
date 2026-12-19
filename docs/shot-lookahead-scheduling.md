# AI 视频等待期前瞻制作代码镜头（Lookahead Scheduling）设计规范

> 版本：v0.1（Doc-First）  
> 关联文档：[architecture.md](./architecture.md) · [workbench-ux-spec.md](./workbench-ux-spec.md)

---

## 1. 背景与目标

在混合视频项目（AI 视频镜头 `h3_video` + 代码动效镜头 `hyperframes_code`）中，一条 AI 视频云端生成通常耗时 1–5 分钟，而后续往往紧跟若干独立的代码镜头（数据卡片、标题卡、流程图、UI 演示等）。

此前状态机按 `script.shots[0..N-1]` 严格串行推进，导致 AI 视频在云端排队/渲染期间，Agent 只能空等轮询，无法利用等待窗口制作后续无依赖的代码镜头。

**优化目标**：当某个 AI 视频镜头已提交并进入等待期时，在不破坏付费防重、尾帧连戏、风格首镜确认与成片时间线顺序的前提下，自动/显式将前台切换至后续符合条件的代码镜头先行制作、渲染与质检；待 AI 视频就绪后回到该 AI 镜头完成质检与审片，并自动跳过已提前完成的代码镜头。

---

## 2. 触发机制（双模式统一）

| 运行模式 | 触发时机 | 后台任务交回 / 回收方式 |
|---|---|---|
| **Platform 模式**（HTTP / MMX CLI） | `runWorkers('video_poll')` 查询远端返回进行中（`pending/processing/queueing/running/...`），且存在后续符合条件的代码镜头时，自动转入前瞻制作 | ① 每完成一个前瞻代码镜头（`media_qa`/`tail` 后的干净边界），`runWorkers` 自动附带一次非破坏性轮询；② Agent 随时可显式调用 `runWorkers('video_poll')` 查询；③ 全部可用代码镜头完成后自动切回 `video_poll` |
| **Host 模式**（MiniMax Code 默认） | `host_media` 视频工单领取后，支持：① 一步提交 `{ claim: true, provider: 'minimax', tool, defer: true, taskId? }`；② 先 `claim: true` 再提交 `{ defer: true, taskId? }`。存在后续可用代码镜头时立即转入前瞻制作 | ① `status()` 与前瞻工单 `context.backgroundVideo.submitTicketId` 暴露原视频工单 ID，宿主工具完成后可随时通过 `submit(submitTicketId, { assets: [...] })` 交回成片；② 若全部可用代码镜头先完成，前台自动切回该 AI 镜头的已领取 `host_media` 工单（`claimed: true`） |

> 兼容保证：在 Platform 模式下，若首次 `video_poll` 即返回 `Success`，仍直接进入该 AI 镜头的 `media_qa`，与既有快速单测和串行流完全兼容。

---

## 3. 前瞻代码镜头准入规则

扫描 `script.shots` 中索引严格大于 `state.index` 的镜头，取最早满足以下全部条件的镜头：

1. **引擎类型**：`shot.engine === 'hyperframes_code'`（绝不越序发起新的付费 `h3_video` 任务）。
2. **未完成**：该镜头尚未标记 `lookaheadCompleted`、`resumeReady`，且不存在已核准的 `runtime.range`。
3. **无未就绪连戏依赖**：
   - 若 `continuity.mode === 'tail_frame'`，所引用的 `from_shot_id` 必须已产出 `tail`；
   - 若 `continuity.mode === 'video_extend'`，所引用的 `from_shot_id` 必须已产出 `file` 且已核准 `range`。
4. **允许跨过中间 AI 镜头**：例如 `[s01(AI), s02(AI), s03(Code)]` 中，等待 `s01` 时可直接前瞻制作无依赖的 `s03`。

---

## 4. 状态机模型与不变量

### 4.1 持久化字段（`WorkflowState` / `ShotRuntime`）

- `state.index`：**始终保持为顺序前沿（最早尚未定稿的镜头下标）**。`index < state.index` 始终代表已定稿；不会因前瞻而倒退或跳过未完成的 AI 镜头。
- `state.lookaheadShotId?: string`：当前前台正在前瞻制作的代码镜头 ID；缺省时前台即为 `script.shots[state.index]`。
- `state.backgroundVideo?: BackgroundVideoState`：记录正在后台等待的 AI 镜头（`shotId`, `shotIndex`, `kind: 'platform' | 'host'`, `returnStage`, `hostTicketId?`, `tool?`, `taskId?`, `startedAt`, `lastPolledAt?`, `readyForQa?`, `failedStatus?`）。
- `ShotRuntime.lookaheadCompleted?: boolean`：代码镜头在前瞻期间通过 `adoptShot` 定稿后置 `true`；当 `state.index` 后续推进经过该镜头时，`advance()` 自动跳过并清除该标记。

### 4.2 关键边界行为

1. **风格首镜确认（`style_checkpoint`）与人工审批**：
   - 若 `reviewPolicy.codeVideo === 'style_once'` 且当前风格组尚未确认，前瞻首镜仍正常停在 `style_checkpoint`（`active_shot_id` 指向该代码镜头，`backgroundVideo` 持续展示后台 AI 镜头状态）。
   - 若后台 AI 镜头在代码镜头停留在人工关口期间完成（显式 `video_poll` 或宿主提前交回），引擎仅落盘视频并标记 `readyForQa = true`，**不打断当前人工关口**；待导演拍板当前代码镜头后立即切回 AI 镜头 `media_qa`。
   - 若后台 AI 镜头在干净边界（当前前台处于尚未提交的 `code_video_author`）完成，则立即切回 AI 镜头 `media_qa`（或失败时切回 `video_prompt`）。
2. **退回修改（`reject_shot`）**：
   - 无需改剧本的局部代码退回，保留 `lookaheadShotId` 与 `backgroundVideo`，原地重做当前代码镜头。
   - 触发 `script_sync` 或 `script_sync_from_md` 时，`revise()` 照常将后台已提交的 Platform `taskId` 收入 `drainingVideo` 安全排空，清空 `lookaheadShotId` 与 `backgroundVideo`。
3. **版本恢复（`scriptRestorePreview`）**：
   - 当 `state.backgroundVideo` 存在时，与 `drainingVideo` / `hostClaim` / `video_poll` 一致，返回 `RESTORE_TASK_PENDING` 阻止恢复，绝不清锁。
4. **质检帧清理（`discardReviewFrames`）**：
   - 后台 AI 镜头在回到前台前尚未进入 `media_qa`，没有抽帧产物，因此前瞻代码镜头定稿时清理 `assets/review/` 不会误删后台 AI 镜头数据。
5. **时间线组装（`timeline()`）**：
   - 最终母版合成仍严格按 `script.shots` 原始顺序读取各镜头 `runtime.range`，前瞻执行顺序不影响成片镜头顺序。

---

## 5. 幕序（Actria）工作台与 Agent 协同展示

- `stepsSnapshot`：同时将后台生成中的 AI 镜头与前台前瞻中的代码镜头标为 `in_progress`（若前台在人工关口则前台为 `blocked`、后台仍为 `in_progress`），提前完成的代码镜头标为 `done`。
- `status()` / `next()`：新增 `backgroundVideo` 字段，展示后台镜头 ID、模式、状态与（Host 模式下）`submitTicketId`。
- 幕序制作看板：当 `status.backgroundVideo` 存在时，在「镜头」阶段摘要中额外提示 `后台生成中 · <shotId>`（或 `后台已就绪 · <shotId>`）。
