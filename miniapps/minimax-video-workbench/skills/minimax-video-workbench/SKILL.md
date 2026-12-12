---
name: minimax-video-workbench
description: 使用视频制作工作台（Mini App）查看并推进本机 MiniMax 视频工作流项目。当用户要看当前视频项目进度、预算、镜头与配乐，或要领取/提交工单、推进后台步骤时使用。人工审批只能在工作台页面点击。
---

# 视频制作工作台

工作台页面与托管 MCP 共用同一个 Node 服务，状态来自本机 `minimax_video_workflow` 引擎。

## 读取当前项目

1. 调用托管 MCP 工具 `mvw_status`（无需参数时自动使用工作台当前项目目录）。
2. 需要下一步时调用 `mvw_next`，它返回唯一合法动作：`TICKET_READY`、`WORKER_REQUIRED`、`BLOCKED_BY_HUMAN_CHECKPOINT`、`UNKNOWN_JOB_LOCKED` 或 `HUMAN_DOC_EDIT_DETECTED`。

## 领取与提交工单

1. `mvw_next` 返回 `ticket` 时，按 `ticket.role`、`ticket.aim`、`ticket.context` 和 `ticket.outputSchema` 完成工作。
2. 用 `mvw_submit` 提交，`ticketId` 必须是刚领取的那一张；过期工单会被拒绝。

## 推进后台步骤

仅当 `mvw_next` 返回 `WORKER_REQUIRED` 时调用 `mvw_run_workers`。付费生成由本地引擎的预检与熔断把关。

## 人工审批

托管 MCP **不提供**审批入口。剧本批准、定妆确认、镜头核准或退回、发布交付，必须由用户在页面「审核与发布」区域点击完成。遇到 `BLOCKED_BY_HUMAN_CHECKPOINT` 时，请提示用户到页面操作，不要尝试绕过。

## 边界

- 页面只与插件自己的后端通信；媒体按素材 ID 读取，路径限制在当前项目目录内。
- 工作流配置和供应商凭据由本地引擎读取，不要在对话或包里写入密钥。
- 项目目录可在页面切换；切换后 MCP 默认作用于新项目。
