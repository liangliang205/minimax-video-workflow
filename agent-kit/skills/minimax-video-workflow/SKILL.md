---
name: minimax-video-workflow
description: Drive an initialized short-video production project using MiniMax Video Workflow tickets over MCP or the mvw JSON CLI.
---

# MiniMax Video Workflow

Use the seven MCP operations or the corresponding `mvw` commands. Run `mvw tools` to inspect operation input schemas. Each call takes `projectDir`.

Keep one narrator voice throughout each video, including pickups. Mark narration with `role: narration` and use `tts_voiceover` with the same voice anchor and `voice_id`. Mark character lines with `role: dialogue` so they can have distinct voices. For host speech, return the actual `voiceId` on each narration asset. Verify the voice by listening across cuts before release.

1. Initialize a dedicated empty directory with `project-init`. Import an external revision 1 script during initialization or via `import-script`. With `m4_default`, author the script from the initial ticket. Preserve the original source brief.
2. Call `next`. Mirror the ticket's `aim` and `stepsSnapshot` in the host's planning UI. Produce only the requested result and submit it with the current `ticketId`. Follow the ticket's `outputSchema`.
3. In default host mode, `host_media` tickets specify the model, media and output IDs. Verify that the logged-in MiniMax Code session has the official MiniMax tool that matches the request, or import existing media from the project. Obtain native user confirmation for paid work, then submit `{ "claim": true, "provider": "minimax", "tool": "<actual tool name>" }`. An already-claimed ticket is only for recovering its result. Submit actual files as `{ "assets": [{ "id": "...", "localPath": "..." }] }`. If the configured local music fallback is needed, run `run-workers` with `operation: "bgm"` explicitly. On `WORKER_REQUIRED`, run the indicated worker. Use direct platform calls only in explicit platform mode. Never bypass a blocked stage.
4. On `HUMAN_DOC_EDIT_DETECTED`, read the unified diff and updated director's draft. Submit the changes as the next canonical revision through that ticket. Keep all uninvolved script details intact.
5. On `BLOCKED_BY_HUMAN_CHECKPOINT`, show the artifacts and wait for the director. Record only the director's actual decision through `human-decide`, including the approved in/out points. Safe Auto-Approve is off by default and never replaces a release or explicit post-processing decision.
6. For shot review, inspect the full local video and FFmpeg keyframes supplied in the ticket. Platform mode may also supply an `mm_file://` reference. Report QA issues with severity and description. If either input cannot be reviewed, leave the ticket pending.
7. On `UNKNOWN_JOB_LOCKED` or an ambiguous paid response, verify the remote task history. Wait for the human to confirm the recovered task ID or confirm absence with evidence. Use `resolve_unknown`. For recovered image results, supply verified files inside the project. Retrying a potentially accepted task is forbidden.
8. Write code video inside the ticket's `shots/<id>/code/` directory. Write the master at `composition/master.html` using the approved timeline and generated audio and subtitle assets. Only record VSR, regeneration, or 2K upscale requests after the director requests them. Release after the final human checkpoint.

