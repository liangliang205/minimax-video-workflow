# Codex Implementation Spec — `minimax_video_workflow` (Phase 1–4)

## 0. Target Repository & Authority
- **Repository**: `D:\minimax_video_workflow` (TypeScript ESM, Node.js >= 22, pnpm, Zod, YAML, Vitest, `@modelcontextprotocol/sdk`)
- **Authoritative Design Docs** (read all four before coding):
  - `docs/architecture.md` — 四层架构、Server-Driven Ticket 状态机、混合镜头流水线、7+1 操作面
  - `docs/init-stage-spec.md` — **视频制作初始阶段**：外部剧本导入 + M4 默认生成、人机双视图（`script.yaml` + `script.md` + `sha256` 脏检查同步）、五维核对
  - `docs/minimax-capabilities-spec.md` — MiniMax 官方 OpenAPI 3.1 参数契约（M4 / H3 Video V2 / H3-Context-IR / H3 768P→2K Regeneration / H3-Image / TTS `speech-2.8` / BGM `music-3.0` + 本地 `MiniMax-Music3` 次选 / ASR `asr-1.0` / Files `mm_file://`）
  - `docs/tools-integration-spec.md` — HyperFrames（代码视频 + 总剪辑双角色）、FFmpeg/ffprobe、VSR、ComfyUI 零硬编码薄适配器与显式门禁
- **Reference Implementation (read-only inspiration, do NOT modify)**: `D:\video_agent_orchestrator`
- **Keep dependencies minimal**: `@modelcontextprotocol/sdk`, `zod`, `yaml`, `typescript`, `tsx`, `vitest`, `@types/node`. Do NOT add databases, ORMs, or heavy HTTP frameworks (use Node 22 native `fetch` + `FormData`).

---

## 1. Non-Negotiable Engineering Invariants

1. **Zero Hardcoding**: Never hardcode API keys, machine paths, or fixed vendor URLs inside `src/`. All MiniMax endpoints/models/CLI paths and local tool paths live in gitignored `config/providers.yaml` (with a git-tracked `config/providers.example.yaml`).
2. **Init Stage Dual Entry + Twin-View Sync (`script.yaml` + `script.md`)**:
   - Support both `initMode: 'external_script'` (pre-authored script imported via `mvw_project_init` or `mvw_import_script`) and `initMode: 'm4_default'`.
   - Every write to `script.yaml` MUST pass Zod + deterministic **5-dimension Plan Audit** (`ledger/plan-audit.json`), then atomically render human-readable `script.md` and record `humanDocSha256` in `ledger/state.json`, followed by `git commit`.
   - Before every `mvw_next` and `mvw_run_workers`, compute current `sha256(script.md)`. If `script.md` differs from `humanDocSha256`, **NEVER overwrite it and NEVER proceed to paid generation**; immediately return a `script_sync_from_md` ticket (error/status `HUMAN_DOC_EDIT_DETECTED`) carrying a unified diff so M4 syncs human edits back into `script.yaml` (incrementing `revision`).
   - Also provide `mvw render-doc [--format md|html]` (refuses to overwrite dirty `script.md` unless explicitly synced).
3. **Hybrid Shot Routing (`h3_video` vs `hyperframes_code`)**:
   - `shot.engine === 'h3_video'`: route to MiniMax H3 Video V2 (`t2va | i2va_first | i2va_last | i2va_first_last | r2va`).
   - `shot.engine === 'hyperframes_code'`: dispatch `code_video_author` ticket for M4 to author a local HyperFrames HTML/CSS/SVG/Canvas project under `shots/<shot_id>/code/`, then render via HyperFrames adapter into `assets/shots/<shot_id>.mp4`.
   - Both engines converge into the **exact same QA + Human Review checkpoint** (`ffprobe` + keyframe screenshots + M4 multimodal check).
4. **Exact MiniMax Official OpenAPI Enforcement**:
   - **H3 Video V2 (`/v2/video_generation`)**:
     - Models: `MiniMax-H3` (`480P/768P/2K`, `4–15s`), `MiniMax-H3-Highspeed` (`480P/768P`, `4–15s`), `MiniMax-H3-Lite` (`480P/768P`, `4–15s`, no `adaptive`), `MiniMax-H3-Max` (`480P/768P`, `5–15s`), `MiniMax-H3-Max-Turbo` (`480P/768P`, `5–15s`), `MiniMax-H3-MG` (`768P/2K`, `4–15s`), `MiniMax-H3-NC` (`480P/768P`, `4–15s`, no `adaptive`).
     - **Strict mutual exclusion**: `first_frame / last_frame` MUST NEVER be mixed with `reference_image / reference_video / reference_audio`.
     - `t2va` forbids `ratio: 'adaptive'`.
     - `r2va` caps: `reference_image <= 9`, `reference_video <= 3` (each `2–15s`, total `<= 15s`), `reference_audio <= 3` (each `2–15s`, total `<= 15s`), **12 items in total**; `reference_audio` requires at least one image or video reference. Every injected `video_extend` clip counts toward the video and total caps.
     - `generate_audio` boolean supported natively (default `true`).
     - Optional `/v2/h3_context_ir` prompt enrichment and `/v2/video_regeneration` (`768P -> 2K` via `source_task_id` or `base_video`).
   - **H3-Image (`/v1/images/generations` & `/v1/images/edits`)**:
     - `MiniMax-H3-Image` / `MiniMax-H3-Image-Highspeed`, 1–16 reference images for edits, `size` (`WIDTHxHEIGHT`) mutually exclusive with `aspect_ratio`/`area` (`1K|2K|4K`).
     - **Non-idempotent spend guard**: client timeout `>= 600s`, **`maxRetries = 0`**, protected by single-flight lock + `UNKNOWN` fuse (identical to video spend guard).
   - **Platform Files (`/v1/files/upload`)**:
     - Upload local assets to obtain `mm_file://{file_id}` (`video_generation_input`, `image_generation_input`, `video_understanding`, `voice_clone`, `prompt_audio`). Cache by `sha256` with 6-day local TTL (server expires at 7 days). No external public relay required.
   - **Audio Loop (Strict Order)**:
     1. **TTS (`POST /v1/t2a_v2`, `speech-2.8-hd/turbo`)**: send `subtitle_enable` / `subtitle_type` from `speech.subtitleEnable` / `speech.subtitleType` (defaults `true` / `word`, `sentence` for whole-sentence captions; per-call body overrides win) to capture millisecond timestamps directly. AI lines send `speech_text` when present and keep `text` as the display copy.
     2. **BGM**: host official music tool first; **Platform API = `POST /v1/music_generation`** (`music-3.0`; China mainland docs note no new users since 2026-08-20, historical paid accounts only, free tier stopped); **Local = `MiniMaxAI/MiniMax-Music3`** (`local_comfyui | local_diffusers | local_sglang | local_file`). Requests carry a three-section `prompt` (≤2000), `lyrics` for vocal tracks (≤3500, required when `is_instrumental` is false; Speech pause/tone tags rejected), effective `is_instrumental`, and configured `audio_setting.sample_rate`; `bgm-request.json` fingerprint invalidates stale audio on any request change.
     3. **ASR (`POST /v1/speech_to_text`, `asr-1.0`)**: FFmpeg pre-converts dialogue track to 16kHz mono (`<= 500s`, `<= 50MB`), outputs `verbose_json` with `timestamp_level: 'word'` and speaker diarization (`S1/S2`).
5. **5-Layer Paid Spend Guard + `UNKNOWN` Hard Stop**:
   - Applies to H3 Video AND H3 Image (non-idempotent): (1) `script.yaml` revision lock, (2) deterministic `jobId = sha256(profile + canonicalPayload + sortedRefSha256s)` dedup against `ledger/jobs.jsonl`, (3) exclusive single-flight lock `ledger/.lock.<targetId>`, (4) `budgetCap` check against `ledger/costs.jsonl` (skipped when the project leaves `budgetCap` unset), (5) local input file existence & spec validation.
   - On timeout/disconnect/ambiguous submission: mark `status: UNKNOWN` and hard-lock until human verifies (e.g. via `/v2/list/video_generation`) and explicitly resolves via `mvw_human_decide`.
6. **Strict Post-Processing Hard Gates**:
   - **VSR** (`request_vsr`) and **ComfyUI 2K Upscale** (`request_upscale`) are OFF by default, throw `EXPLICIT_USER_REQUEST_REQUIRED` if unapproved, and are NEVER bypassed by Safe Auto-Approve.
7. **Single Operation Registry (`src/api/operations.ts`)**:
   - MCP Server (`src/mcp/server.ts`) and JSON CLI (`src/cli/mvw.ts`) MUST derive all 7 operations + Zod schemas from the single registry, and share the same driving protocol from `agent-kit/skills/minimax-video-workflow/SKILL.md`.

---

## 2. Repository Structure & Phased Deliverables

```text
D:\minimax_video_workflow\
├─ package.json
├─ tsconfig.json
├─ vitest.config.ts
├─ .gitignore
├─ config/
│  └─ providers.example.yaml
├─ templates/
│  └─ external-script-prompt.md      # Ready-to-paste prompt for external creative models (Claude/GPT/Gemini)
├─ agent-kit/
│  ├─ AGENTS.snippet.md
│  └─ skills/minimax-video-workflow/SKILL.md
├─ scripts/
│  ├─ adapters/
│  │  ├─ hyperframes-render.mjs      # Role A (code shot) + Role B (master composition)
│  │  ├─ comfyui-upscale.mjs         # 2K upscale (explicit gate)
│  │  ├─ comfyui-music3.mjs          # Local MiniMax-Music3 BGM fallback (ComfyUI)
│  │  └─ diffusers-music3.py         # Local MiniMax-Music3 BGM fallback (Diffusers 8–24GB VRAM)
│  ├─ print-host-config.mjs          # Prints MiniMax Code MCP / skill registration snippet
│  └─ smoke-local-config.mjs         # Zero-spend local verifier (adapters --dry-run + synthetic FFmpeg test)
├─ src/
│  ├─ schemas/                       # project.ts, script.ts, providers.ts, asset-manifest.ts, ledger.ts
│  ├─ init-stage/                    # plan-audit.ts (5-dim audit), doc-renderer.ts (script.md + preview.html), dirty-check.ts
│  ├─ storage/                       # fs-store.ts, git.ts, asset-manifest.ts, knowledge-base.ts
│  ├─ guards/                        # spend-guard.ts, prompt-gate.ts, explicit-gate.ts, feedback-sync.ts
│  ├─ minimax/                       # http-client.ts (Files/H3/H3-Image/T2A/Music/ASR), mmx-runner.ts, hybrid-provider.ts
│  ├─ cli/                           # exec-runner.ts (argv-only, shell:false), mvw.ts (JSON CLI + render-doc)
│  ├─ engine/                        # orchestrator.ts (strict serial state machine + dual-track routing + auto-approve)
│  ├─ api/                           # operations.ts (single registry for MCP + CLI)
│  ├─ mcp/                           # server.ts (stdio MCP + instructions)
│  └─ index.ts
└─ tests/                            # Vitest unit & integration suites (100% zero paid API calls)
```

### Phase 1 — Scaffold, Schemas & Init Stage Twin-View
- Initialize `package.json` (`type: "module"`, scripts: `build`, `typecheck`, `test`, `host-config`), `tsconfig.json`, `vitest.config.ts`, `.gitignore`.
- Implement `src/schemas/*` covering full MiniMax H3 7-model capability matrix, `h3_video` vs `hyperframes_code` dual-track shots, `providers.yaml` schema, ledger & ticket (`aim` + `stepsSnapshot`).
- Implement `src/init-stage/plan-audit.ts` (5-dimension audit), `doc-renderer.ts` (human-friendly Chinese `script.md` + `script.preview.html`), and `dirty-check.ts` (`sha256` comparison + diff generation).
- Implement `src/storage/*` (`fs-store.ts`, `git.ts`, `asset-manifest.ts`, `knowledge-base.ts`) and `templates/external-script-prompt.md`.

### Phase 2 — Guards, MiniMax Hybrid Runner & Serial Orchestrator
- Implement `src/guards/*` (5-layer spend guard for both H3 Video & non-idempotent H3 Image, prompt static gate, VSR/ComfyUI explicit gates, Feedback-to-Script sync gate, speech pause/billing guards, music caption/lyrics request guards and request fingerprints).
- Implement `src/minimax/*`:
  - `http-client.ts`: zero-dep Node `fetch` client for `/v1/files/upload`, `/v2/video_generation`, `/v2/query/video_generation/{task_id}`, `/v2/list/video_generation`, `/v2/h3_context_ir`, `/v2/video_regeneration`, `/v1/images/generations`, `/v1/images/edits`, `/v1/t2a_v2`, `/v1/music_generation`, `/v1/speech_to_text` (all injectable/mockable for tests; `maxRetries = 0` on non-idempotent endpoints).
  - `mmx-runner.ts` & `hybrid-provider.ts`: prefers `mmx` CLI where configured, routes full V2/r2va/Files/ASR/Context-IR/Regeneration to official HTTP API.
- Implement `src/engine/orchestrator.ts`: all 7 operations (`mvw_project_init`, `mvw_status`, `mvw_next`, `mvw_submit`, `mvw_run_workers`, `mvw_human_decide`, `mvw_import_script`), strict serial shot unlocking, `HUMAN_DOC_EDIT_DETECTED` dirty-check gate, dual-track shot routing (`h3_video` + `hyperframes_code`), M4 multimodal review ticket (`video_understanding` file ref + FFmpeg keyframes), audio loop (`TTS -> BGM(host official tool / platform API / local fallback, with request fingerprints) -> ASR`), `musicGuide` in script and master tickets, `scriptGuide` in script tickets (script tickets also expose `shots[].dramatic_intent`; H3 beats with identical `start_state` and `end_state` get the `PLAN_AUDIT_BEAT_STATIC_STATE` warning without rejection), Safe Auto-Approve (OFF by default).

### Phase 3 — Local Tool Adapters & Smoke Verifier
- Implement zero-dep ESM adapters under `scripts/adapters/` (`hyperframes-render.mjs`, `comfyui-upscale.mjs`, `comfyui-music3.mjs`, `diffusers-music3.py`), all supporting `--dry-run` and `shell: false`.
- Create `config/providers.example.yaml` (zero secrets, zero personal machine paths).
- Create `scripts/smoke-local-config.mjs` (validates schema, runs `--dry-run` on adapters, generates a 1s synthetic MP4 via FFmpeg to verify `probe`, `extractTail`, `extractReviewFrames`, `prepForAsr`).

### Phase 4 — Single-Registry MCP Server, `mvw` CLI & Agent Kit
- Implement `src/api/operations.ts`, `src/mcp/server.ts`, `src/cli/mvw.ts` (including `mvw render-doc`, `mvw tools`, `mvw guide`, `--input-file`, `--input -`, `--project-dir`).
- Author `agent-kit/skills/minimax-video-workflow/SKILL.md`, `agent-kit/AGENTS.snippet.md`, and `scripts/print-host-config.mjs` (outputs MiniMax Code MCP & skill setup).

---

## 3. Mandatory Test Coverage & Zero-Spend Verification

**NEVER trigger any real paid MiniMax API call during testing.** All MiniMax HTTP/CLI calls MUST use mocked executors/fetch handlers in Vitest.

Required test suites under `tests/`:
1. **Schemas & H3 Matrix**: validates all 7 H3 models (`4–15s` vs `5–15s`, `2K` support, `adaptive` restrictions, `i2va` vs `r2va` mutual exclusion, `r2va` media limits, `H3-Image` `size` vs `aspect_ratio/area` mutual exclusion).
2. **Init Stage & Twin-View Sync**: `external_script` import via `mvw_import_script`, 5-dimension Plan Audit pass/reject, `script.md` & `script.preview.html` rendering, modifying `script.md` triggers `HUMAN_DOC_EDIT_DETECTED` + `script_sync_from_md` ticket with diff without overwriting human edits.
3. **Dual-Track Serial Orchestrator**: shot 1 (`h3_video`) + shot 2 (`hyperframes_code`) strict serial unlocking, tail-frame extraction only when `continuity.mode === 'tail_frame'`, `Feedback-to-Script Sync` gate, Safe Auto-Approve boundary (never bypasses QA issues, `UNKNOWN`, release, VSR, or ComfyUI upscale).
4. **Spend Guard & `UNKNOWN` Fuse**: revision mismatch, deterministic `jobId` dedup, single-flight lock, optional budget cap (skipped when unset), `UNKNOWN` hard stop & explicit unlock for both H3 Video and non-idempotent H3 Image (`maxRetries = 0`).
5. **MiniMax HTTP Client & Files Cache**: mocked `fetch` tests for `/v1/files/upload` (`mm_file://` + 6-day TTL cache), `/v2/video_generation`, `/v2/h3_context_ir`, `/v2/video_regeneration`, `/v1/t2a_v2` (word subtitles), `/v1/music_generation` (cloud primary + local fallback), `/v1/speech_to_text` (`asr-1.0`).
6. **Adapters & Single-Registry MCP/CLI**: `--dry-run` tests for all adapters; assertion that MCP tools and `mvw` CLI share identical schemas and `instructions === mvw guide`.

**Mandatory exit-0 verification commands before reporting done**:
```bash
pnpm typecheck
pnpm test
pnpm build
node scripts/smoke-local-config.mjs
```
