---
name: minimax-video-workflow
description: Drive an initialized short-video production project using MiniMax Video Workflow tickets over MCP or the mvw JSON CLI.
---

# MiniMax Video Workflow

Use the seven MCP operations or the corresponding `mvw` commands. Run `mvw tools` to inspect operation input schemas. Each call takes `projectDir`.

1. Initialize a dedicated empty directory with `project-init`. Import an external revision 1 script during initialization or via `import-script`. With `m4_default`, author the script from the initial ticket. Preserve the original source brief.
2. Call `next`. Mirror the ticket's `aim` and `stepsSnapshot` in the host's planning UI. Produce only the requested result and submit it with the current `ticketId`. Follow the ticket's `outputSchema`.
3. On `WORKER_REQUIRED`, call `run-workers` for the indicated operation. Poll a submitted video in separate calls, respecting the provider's interval. The engine alone initiates generation. Never call a provider directly to bypass a blocked stage.
4. On `HUMAN_DOC_EDIT_DETECTED`, read the unified diff and updated director's draft. Submit the changes as the next canonical revision through that ticket. Keep all uninvolved script details intact.
5. On `BLOCKED_BY_HUMAN_CHECKPOINT`, show the artifacts and wait for the director. Record only the director's actual decision through `human-decide`, including the approved in/out points. Safe Auto-Approve is off by default and never replaces a release or explicit post-processing decision.
6. For shot review, inspect the full video via its `mm_file://` reference and the FFmpeg keyframes. Report any QA issue with severity and description. If either visual input is unavailable, report the blocker and leave the ticket pending.
7. On `UNKNOWN_JOB_LOCKED` or an ambiguous paid response, verify the remote task history. Wait for the human to confirm the recovered task ID or confirm absence with evidence. Use `resolve_unknown`. For recovered image results, supply verified files inside the project. Retrying a potentially accepted task is forbidden.
8. Write code video inside the ticket's `shots/<id>/code/` directory. Write the master at `composition/master.html` using the approved timeline and generated audio and subtitle assets. Only record VSR, regeneration, or 2K upscale requests after the director requests them. Release after the final human checkpoint.

