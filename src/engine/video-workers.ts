import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { dirname, extname, relative, resolve, sep } from 'node:path';
import type { Script, Shot } from '../schemas/script.js';
import { H3_MODEL_MATRIX, validateVideoSpec, imageRequestSchema, r2vaReferenceIssues, type H3Model } from '../schemas/script.js';
import type { Project } from '../schemas/project.js';
import type { Providers } from '../schemas/providers.js';
import { registerAsset } from '../storage/asset-manifest.js';
import { WorkflowError } from '../storage/fs-store.js';
import { SpendGuard, deterministicJobId, readJobs } from '../guards/spend-guard.js';
import { validatePrompt } from '../guards/prompt-gate.js';
import { fileSha256, record, requiredString, type VideoContent, type VideoPayload, type VideoRole } from '../minimax/http-client.js';
import type { HybridProvider } from '../minimax/hybrid-provider.js';
import type { MediaTools } from './media.js';
import type { ProjectStore } from './project-store.js';
import type { Probe, ShotRuntime, WorkflowState } from './workflow-state.js';
import { adoptShot, styleKey } from './stage-flow.js';
import { discardReviewFrames } from './review-frames.js';

const videoStatus = ['pending', 'processing', 'submitted', 'preparing', 'queueing', 'running', 'queued', 'in_progress'];

export function relativeFile(store: ProjectStore, path: string) {
  return relative(store.root, path).split(sep).join('/');
}

export function shotAssetId(shot: Shot, runtime: ShotRuntime) {
  return 'shot-' + shot.shot_id + '-' + runtime.attempt;
}

function taskId(body: Record<string, unknown>) {
  return requiredString(body.task_id ?? body.taskId ?? (body.data && record(body.data).task_id), 'task_id');
}

export interface WorkerContext {
  store: ProjectStore;
  state: WorkflowState;
  project: Project;
  script: Script;
  provider: HybridProvider;
  media: MediaTools;
  config: Providers;
}

/** Effective H3 model for a shot: route override > project default > provider default. */
export function shotVideoModel(shot: Shot, project: Project, config: Providers): H3Model {
  return shot.video_route?.model_override ?? project.videoModel ?? config.minimax.video.defaultModel;
}

/** Effective ratio for a shot, matching the generation payload. */
export function shotVideoRatio(shot: Shot, project: Project, model: H3Model): string {
  const route = shot.video_route!;
  return route.mode.startsWith('i2va_') ? 'adaptive' : route.ratio ??
    (route.mode === 'r2va' && H3_MODEL_MATRIX[model].supportsAdaptive ? 'adaptive' : project.aspectRatio);
}

/** Resolution chosen for an H3 shot: script override > prompt-stage choice > optional project default. */
export function shotResolution(shot: Shot, runtime: ShotRuntime | undefined, project: Project) {
  return shot.video_route?.resolution_override ?? runtime?.prompt?.resolution ?? project.resolution;
}

/** Render resolution for HyperFrames code shots and the master; falls back to the configured provider default. */
export function renderResolution(ctx: Pick<WorkerContext, 'project' | 'config'>) {
  return ctx.project.resolution ?? ctx.config.minimax.video.defaultResolution;
}

function checkFresh(ctx: WorkerContext) {
  if (ctx.store.dirty(ctx.state).dirty) throw new WorkflowError('HUMAN_DOC_EDIT_DETECTED', 'Sync script.md before submitting a paid job');
  const actual = ctx.store.script(ctx.state)?.revision;
  if (actual !== ctx.script.revision) throw new WorkflowError('SCRIPT_REVISION_MISMATCH', 'Canonical script changed before submit');
}

type PaidKind = 'image' | 'video';
async function paid<T>(ctx: WorkerContext, targetId: string, kind: PaidKind, payload: unknown, paths: string[],
  estimatedCost: number, callback: () => Promise<T>, owner: number | string = ctx.state.serial): Promise<{ jobId: string; result: T }> {
  const guard = new SpendGuard(ctx.store.root);
  const request = {
    targetId, kind, revision: ctx.script.revision, currentRevision: ctx.store.script(ctx.state)!.revision,
    profile: ctx.project.profiles[kind] ?? kind, payload, referencePaths: paths,
    estimatedCost, budgetCap: ctx.project.budgetCap,
  };
  checkFresh(ctx);
  // The provider result is persisted before local downloads and stage transitions.
  // Replaying the same stage after a disk or download failure reuses that result.
  try {
    if (kind === 'video') {
      const outcome = await guard.run({ ...request, asyncJob: true }, async () => {
        const result = await callback();
        return { ...record(result), owner };
      });
      return { jobId: outcome.jobId, result: outcome.result as T };
    }
    const outcome = await guard.run(request, async () => ({ result: await callback(), owner }));
    return { jobId: outcome.jobId, result: outcome.result.result };
  } catch (error) {
    const recoverable = error instanceof WorkflowError && /DUPLICATE|ALREADY_SUBMITTED/.test(error.code);
    if (!recoverable) throw error;
    const signature = deterministicJobId(request.profile, payload, await Promise.all(paths.map(fileSha256)));
    const job = readJobs(ctx.store.root).find(entry => entry.jobId === signature && entry.targetId === targetId &&
      entry.revision === ctx.script.revision);
    if (job?.result && job.status !== 'failed') {
      const saved = record(job.result);
      if (saved.owner !== owner) throw error;
      return { jobId: job.jobId, result: (kind === 'video' ? saved : saved.result) as T };
    }
    throw error;
  }
}

function refPath(ctx: WorkerContext, reference: string) {
  return ctx.store.path(Object.hasOwn(ctx.state.anchors, reference) ? ctx.state.anchors[reference] : reference);
}

export function videoPromptFrames(ctx: Pick<WorkerContext, 'state' | 'store'>, shot: Shot, prompt: NonNullable<ShotRuntime['prompt']>) {
  const route = shot.video_route!;
  const firstRequired = route.mode === 'i2va_first' || route.mode === 'i2va_first_last';
  const lastRequired = route.mode === 'i2va_last' || route.mode === 'i2va_first_last';
  const tail = shot.continuity.mode === 'tail_frame' ? ctx.state.shots[shot.continuity.from_shot_id!]?.tail : undefined;
  if (shot.continuity.mode === 'tail_frame' && !tail) throw new WorkflowError('TAIL_FRAME_REQUIRED', shot.shot_id);
  if (tail && prompt.firstFrame && ctx.store.path(prompt.firstFrame) !== ctx.store.path(tail)) {
    throw new WorkflowError('TAIL_FRAME_MISMATCH', 'Use the exact approved tail frame');
  }
  const first = tail ?? prompt.firstFrame ?? route.first_frame;
  const last = prompt.lastFrame ?? route.last_frame;
  if (Boolean(first) !== firstRequired || Boolean(last) !== lastRequired) {
    throw new WorkflowError('VIDEO_MODE_MISMATCH', 'Frame inputs do not match video route ' + route.mode);
  }
  if (first && last && ctx.store.path(ctx.state.anchors[first] ?? first) === ctx.store.path(ctx.state.anchors[last] ?? last)) {
    throw new WorkflowError('VIDEO_MODE_MISMATCH', 'First and last frames must differ');
  }
  return { first, last };
}

export async function submitVideo(ctx: WorkerContext, shot: Shot, runtime: ShotRuntime) {
  const prompt = runtime.prompt!;
  const route = shot.video_route!;
  if (runtime.revision !== ctx.state.revision) throw new WorkflowError('SCRIPT_REVISION_MISMATCH', 'Prompt requires a current script revision');
  validatePrompt(prompt.prompt, ctx.script, { shotId: shot.shot_id });
  const model = shotVideoModel(shot, ctx.project, ctx.config);
  const resolution = shotResolution(shot, runtime, ctx.project);
  if (!resolution) throw new WorkflowError('RESOLUTION_REQUIRED', 'Choose a resolution for shot ' + shot.shot_id + ' at the video prompt stage');
  const ratio = shotVideoRatio(shot, ctx.project, model);
  validateVideoSpec({ model, resolution, ratio, duration: shot.timing.duration_sec, mode: route.mode });
  const frames = videoPromptFrames(ctx, shot, prompt);
  const refs: { role: VideoRole; path: string }[] = [];
  if (frames.first) refs.push({ role: 'first_frame', path: refPath(ctx, frames.first) });
  if (frames.last) refs.push({ role: 'last_frame', path: refPath(ctx, frames.last) });
  for (const role of ['reference_image', 'reference_video', 'reference_audio'] as const) {
    for (const ref of route.r2va_refs?.[role] ?? []) {
      refs.push({ role, path: refPath(ctx, typeof ref === 'string' ? ref : ref.path) });
    }
  }
  if (shot.continuity.mode === 'video_extend') {
    if (route.mode !== 'r2va') throw new WorkflowError('VIDEO_MODE_MISMATCH', 'video_extend requires r2va');
    const prior = ctx.state.shots[shot.continuity.from_shot_id!];
    if (!prior?.file || !prior.range) throw new WorkflowError('PREVIOUS_SHOT_REQUIRED', shot.shot_id);
    const output = ctx.store.path('assets/references/extension-' + shot.shot_id + '-' + runtime.attempt + '.mp4');
    if (!existsSync(output)) await ctx.media.trim(ctx.store.path(prior.file), prior.range.in, prior.range.out, output);
    refs.unshift({ role: 'reference_video', path: output });
  }
  const sums = { reference_video: 0, reference_audio: 0 };
  for (const ref of refs) {
    const spec = await ctx.media.validateReference(ref.path, ref.role);
    if (ref.role === 'reference_audio' || ref.role === 'reference_video') sums[ref.role] += spec.duration;
  }
  const refCounts = {
    image: refs.filter(ref => ref.role === 'reference_image').length,
    video: refs.filter(ref => ref.role === 'reference_video').length,
    audio: refs.filter(ref => ref.role === 'reference_audio').length,
  };
  if (refCounts.video > 3 || sums.reference_video > 15 || sums.reference_audio > 15) {
    throw new WorkflowError('INVALID_MEDIA', 'Reference video and audio are each limited to 3 files and 15 seconds total');
  }
  const refIssues = r2vaReferenceIssues(refCounts);
  if (refIssues.length) throw new WorkflowError('INVALID_MEDIA', refIssues.join('; '));
  const base: Omit<VideoPayload, 'content'> = {
    model, resolution, ratio, duration: shot.timing.duration_sec,
    generate_audio: route.generate_audio ?? ['native_speech', 'ambient_only'].includes(shot.audio.mode),
  };
  const semanticRefs = await Promise.all(refs.map(async ref => ({ role: ref.role, sha256: await fileSha256(ref.path) })));
  const enrich = route.use_context_ir && ctx.config.minimax.video.enableContextIR;
  // Upload and enrichment are completed before the non-idempotent operation is reserved.
  checkFresh(ctx);
  const content: VideoContent[] = [{ type: 'text', text: prompt.prompt }];
  for (const ref of refs) {
    const url = await ctx.provider.http.upload(ref.path, 'video_generation_input', ctx.store.path('ledger/files-cache.json'));
    if (ref.role === 'reference_video') content.push({ type: 'video_url', role: ref.role, video_url: { url } });
    else if (ref.role === 'reference_audio') content.push({ type: 'audio_url', role: ref.role, audio_url: { url } });
    else content.push({ type: 'image_url', role: ref.role, image_url: { url } });
  }
  if (enrich) {
    const result = await ctx.provider.http.contextIR({ model, content });
    const body = result.data ? record(result.data) : result;
    const text = requiredString(body.integrated_multimodal_description, 'integrated_multimodal_description');
    validatePrompt(text, ctx.script, { shotId: shot.shot_id, skipStructure: true });
    content[0] = { type: 'text', text };
  }
  const { result, jobId } = await paid(ctx, shot.shot_id, 'video', { ...base, prompt: prompt.prompt, refs: semanticRefs, enrich },
    refs.map(ref => ref.path), base.duration * ctx.config.minimax.video.estimatedCostPerSec, async () => {
      const call = ctx.provider.video({ ...base, content });
      return { taskId: taskId(await call.result), transport: call.transport };
    }, runtime.attempt);
  runtime.pendingJobId = jobId;
  runtime.taskId = result.taskId;
  runtime.transport = result.transport;
  ctx.state.stage = 'video_poll';
}

export type PollVideoOutcome = 'pending' | 'failed' | 'succeeded';

export async function pollVideo(
  ctx: WorkerContext, shot: Shot, runtime: ShotRuntime, destination?: string, options: { background?: boolean } = {},
): Promise<PollVideoOutcome> {
  const body = await ctx.provider.queryVideo(runtime.taskId!, runtime.transport);
  const data = body.data ? record(body.data) : body;
  const status = requiredString(data.status ?? data.task_status, 'status').toLowerCase();
  if (videoStatus.includes(status)) return 'pending';
  if (['failed', 'fail', 'error', 'cancelled', 'canceled'].includes(status)) {
    if (runtime.pendingJobId) new SpendGuard(ctx.store.root).recordFailure(runtime.pendingJobId, status);
    runtime.pendingJobId = undefined;
    runtime.taskId = undefined;
    runtime.attempt++;
    if (!options.background) ctx.state.stage = 'video_prompt';
    return 'failed';
  }
  if (!['success', 'succeeded', 'completed', 'finished'].includes(status)) {
    throw new WorkflowError('PROVIDER_STATUS_UNKNOWN', 'Unrecognized MiniMax query status: ' + status);
  }
  const output = ctx.store.path(destination ?? 'assets/shots/' + shot.shot_id + '.mp4');
  mkdirSync(dirname(output), { recursive: true });
  const result = data.output ? record(data.output) : data;
  const url = requiredString(result.video_url ?? result.download_url ?? result.file_url ?? result.url, 'video_url');
  await ctx.provider.http.download(url, output);
  if (runtime.pendingJobId) new SpendGuard(ctx.store.root).recordSuccess(runtime.pendingJobId, { taskId: runtime.taskId, file: relativeFile(ctx.store, output) });
  runtime.file = relativeFile(ctx.store, output);
  if (!options.background) ctx.state.stage = 'media_qa';
  return 'succeeded';
}

export async function renderCode(ctx: WorkerContext, shot: Shot, runtime: ShotRuntime) {
  const output = 'assets/shots/' + shot.shot_id + '.mp4';
  await ctx.media.adapter('hyperframes', {
    role: 'shot', input: ctx.store.path(runtime.code!.entryHtml), output: ctx.store.path(output),
    duration: String(shot.timing.duration_sec), aspectRatio: ctx.project.aspectRatio, resolution: renderResolution(ctx),
    quality: runtime.code!.quality, timeline: '[]', materials: '[]',
  }, ctx.store.root);
  runtime.file = output;
  ctx.state.stage = 'media_qa';
}

/** Consecutive code-shot failures accepted before pausing at the code_qa_failed checkpoint. */
export const CODE_MAX_REPAIR_FAILURES = 2;

/** Record a code render/QA failure, preserve history under the failed attempt, and retry or pause. */
export function recordCodeFailure(ctx: WorkerContext, shot: Shot, runtime: ShotRuntime, stage: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof WorkflowError ? error.code : 'CODE_RENDER_FAILED';
  const failures = runtime.codeFailures ?? (runtime.codeFailures = []);
  failures.push({ at: new Date().toISOString(), stage, code, message });
  runtime.codeFeedback = `[${stage}] ${code}: ${message}`;
  runtime.review = undefined;
  if (stage === 'code_render') {
    runtime.file = undefined;
    runtime.probe = undefined;
    runtime.frames = undefined;
    runtime.videoRef = undefined;
  }
  runtime.attempt++;
  ctx.state.stage = failures.length >= CODE_MAX_REPAIR_FAILURES ? 'code_qa_failed' : 'code_video_author';
}

function isInsideRoot(root: string, target: string) {
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith('/') && !rel.startsWith('\\') && !/^[A-Za-z]:/u.test(rel);
}

/** Deterministic static checks for HyperFrames entry files: entry, local assets and fonts. */
function codeEntryIssues(ctx: WorkerContext, runtime: ShotRuntime): string[] {
  const entry = runtime.code?.entryHtml;
  if (!entry) return ['code_video_author 尚未提交 entryHtml'];
  const absolute = ctx.store.path(entry);
  if (!existsSync(absolute)) return ['入口文件不存在: ' + entry];
  const html = readFileSync(absolute, 'utf8');
  if (!html.trim()) return ['入口文件为空: ' + entry];
  const refs = new Set<string>();
  for (const match of html.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/giu)) refs.add(match[1]);
  for (const match of html.matchAll(/url\(\s*['"]?([^'")]+?)['"]?\s*\)/giu)) refs.add(match[1]);
  const baseDir = dirname(absolute);
  const issues: string[] = [];
  for (const raw of refs) {
    const ref = raw.trim();
    if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|data:|blob:|javascript:|about:)/iu.test(ref) || ref.includes('{{')) continue;
    const clean = ref.split(/[?#]/u)[0];
    if (!clean) continue;
    const candidates = [resolve(baseDir, clean)];
    if (clean.startsWith('/')) candidates.push(resolve(ctx.store.root, clean.slice(1)));
    const found = candidates.some(candidate => isInsideRoot(ctx.store.root, candidate) && existsSync(candidate));
    if (!found) issues.push('缺少本地素材或字体: ' + ref);
  }
  return issues;
}

function codeProbeIssues(ctx: WorkerContext, probe: Probe): string[] {
  const issues: string[] = [];
  const ratio = ctx.project.aspectRatio.split(':').map(Number);
  if (ratio.length === 2 && ratio[0]! > 0 && ratio[1]! > 0 && probe.width > 0 && probe.height > 0) {
    const expected = ratio[0]! / ratio[1]!;
    const actual = probe.width / probe.height;
    if (Math.abs(actual - expected) / expected > 0.03) {
      issues.push(`画面比例不符: ${probe.width}x${probe.height} 与 ${ctx.project.aspectRatio} 不一致`);
    }
  }
  return issues;
}

async function prepareCodeReview(ctx: WorkerContext, shot: Shot, runtime: ShotRuntime) {
  const input = ctx.store.path(runtime.file!);
  const id = shotAssetId(shot, runtime);
  let probe: Probe;
  try {
    ctx.media.assertOutput(input);
    probe = await ctx.media.probe(input);
    if (!probe.width || !probe.height || !Number.isFinite(probe.duration) || probe.duration <= 0 || !probe.fps) {
      throw new WorkflowError('INVALID_MEDIA', 'Rendered shot does not contain a valid video stream');
    }
    if (Math.abs(probe.duration - shot.timing.duration_sec) > Math.max(0.15, 2 / probe.fps) ||
        (shot.audio.mode === 'native_speech' && !probe.hasAudio)) {
      throw new WorkflowError('INVALID_MEDIA', 'Rendered shot duration or audio does not match the approved script');
    }
  } catch (error) {
    recordCodeFailure(ctx, shot, runtime, 'media_qa', error);
    return;
  }
  const archived = ctx.store.path('assets/shots/history/' + id + '.mp4');
  mkdirSync(dirname(archived), { recursive: true });
  const { copyFileSync } = await import('node:fs');
  if (!existsSync(archived)) copyFileSync(input, archived);
  discardReviewFrames(ctx.store.root, ctx.state);
  registerAsset(ctx.store.root, { id, localPath: archived, kind: 'shot', metadata: { ...probe } });
  const frames = await ctx.media.extractReviewFrames(archived, ctx.store.path('assets/review/' + id));
  runtime.frames = frames.map((frame, index) => registerAsset(ctx.store.root, {
    id: id + '-frame-' + (index + 1), kind: 'keyframe', localPath: frame, derivedFrom: id,
  }).localPath);
  runtime.file = relativeFile(ctx.store, archived);
  runtime.probe = probe;
  runtime.videoRef = ctx.config.generationMode === 'platform' && ctx.provider.http.hasCredentials()
    ? await ctx.provider.http.upload(archived, 'video_understanding', ctx.store.path('ledger/files-cache.json'))
    : undefined;
  const issues = [...codeEntryIssues(ctx, runtime), ...codeProbeIssues(ctx, probe)];
  if (issues.length) {
    recordCodeFailure(ctx, shot, runtime, 'media_qa', new WorkflowError('CODE_QA_FAILED', issues.join('; ')));
    return;
  }
  runtime.codeFailures = undefined;
  runtime.codeFeedback = undefined;
  runtime.styleKey = styleKey(ctx.script);
  runtime.plannedRange = { in: 0, out: probe.duration };
  runtime.review = undefined;
  // Every code shot MUST go through M4 visual shot_review before style_checkpoint or auto-adopt.
  ctx.state.stage = 'shot_review';
}

export async function prepareReview(ctx: WorkerContext, shot: Shot, runtime: ShotRuntime) {
  if (shot.engine === 'hyperframes_code') return prepareCodeReview(ctx, shot, runtime);
  const input = ctx.store.path(runtime.file!);
  ctx.media.assertOutput(input);
  const probe = await ctx.media.probe(input);
  if (!probe.width || !probe.height || !Number.isFinite(probe.duration) || probe.duration <= 0 || !probe.fps) {
    throw new WorkflowError('INVALID_MEDIA', 'Rendered shot does not contain a valid video stream');
  }
  if (Math.abs(probe.duration - shot.timing.duration_sec) > Math.max(0.15, 2 / probe.fps) ||
      (shot.audio.mode === 'native_speech' && !probe.hasAudio)) {
    throw new WorkflowError('INVALID_MEDIA', 'Rendered shot duration or audio does not match the approved script');
  }
  const id = shotAssetId(shot, runtime);
  // Keep each manifest entry immutable while exposing the documented current-shot path.
  const archived = ctx.store.path('assets/shots/history/' + id + '.mp4');
  mkdirSync(dirname(archived), { recursive: true });
  const { copyFileSync } = await import('node:fs');
  if (!existsSync(archived)) copyFileSync(input, archived);
  discardReviewFrames(ctx.store.root, ctx.state);
  registerAsset(ctx.store.root, { id, localPath: archived, kind: 'shot', metadata: { ...probe } });
  const frames = await ctx.media.extractReviewFrames(archived, ctx.store.path('assets/review/' + id));
  runtime.frames = frames.map((frame, index) => registerAsset(ctx.store.root, {
    id: id + '-frame-' + (index + 1), kind: 'keyframe', localPath: frame, derivedFrom: id,
  }).localPath);
  runtime.videoRef = ctx.config.generationMode === 'platform' && ctx.provider.http.hasCredentials()
    ? await ctx.provider.http.upload(archived, 'video_understanding', ctx.store.path('ledger/files-cache.json'))
    : undefined;
  runtime.file = relativeFile(ctx.store, archived);
  runtime.probe = probe;
  ctx.state.stage = 'shot_review';
}

/** Prepare lightweight FFmpeg audition MP4s for voice samples and route to M4 references_review whenever visual anchors or voice samples exist. */
export async function enterReferencesReview(ctx: WorkerContext) {
  const hasAnchors = Object.keys(ctx.state.anchors).length > 0;
  const voiceSamples = ctx.state.voiceSamples ?? {};
  const sampleEntries = Object.entries(voiceSamples);
  if (!hasAnchors && !sampleEntries.length) {
    ctx.state.stage = 'references_checkpoint';
    return;
  }
  const firstVisualRel = Object.values(ctx.state.anchors)[0];
  const firstVisualAbs = firstVisualRel ? ctx.store.path(firstVisualRel) : undefined;
  const auditions: Record<string, { videoPath: string; videoRef?: string }> = {};
  for (const [anchorId, sampleRel] of sampleEntries) {
    const sampleAbs = ctx.store.path(sampleRel);
    if (!existsSync(sampleAbs)) continue;
    const outRel = 'assets/auditions/audition-' + anchorId + '-r' + ctx.state.revision + '-s' + ctx.state.serial + '.mp4';
    const outAbs = ctx.store.path(outRel);
    // Pair with matching character visual anchor if present, else first visual anchor or dark slate.
    const entity = ctx.script.anchors.entities.find(e => e.anchor_id === anchorId);
    const matchingVisual = ctx.script.anchors.entities.find(
      e => e.kind === 'character' && ctx.state.anchors[e.anchor_id] && entity && (e.name === entity.name || entity.name.includes(e.name)),
    );
    const visualAbs = matchingVisual ? ctx.store.path(ctx.state.anchors[matchingVisual.anchor_id]!) : firstVisualAbs;
    await ctx.media.buildAuditionClip(sampleAbs, outAbs, visualAbs);
    const videoRef = ctx.config.generationMode === 'platform' && ctx.provider.http.hasCredentials()
      ? await ctx.provider.http.upload(outAbs, 'video_understanding', ctx.store.path('ledger/files-cache.json'))
      : undefined;
    auditions[anchorId] = { videoPath: outRel, ...(videoRef ? { videoRef } : {}) };
  }
  ctx.state.voiceAuditions = Object.keys(auditions).length ? auditions : undefined;
  ctx.state.referencesReview = undefined;
  ctx.state.stage = 'references_review';
}

type ImageRunResult = { urls: string[]; revisedPrompts: (string | undefined)[] };

function revisedPromptOf(value: Record<string, unknown>): string | undefined {
  for (const key of ['revised_prompt', 'expanded_prompt']) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function imageResponseFailure(result: Record<string, unknown>, data: Record<string, unknown>): string | undefined {
  const rawCount = data.failed_count ?? result.failed_count;
  const failedCount = rawCount === undefined ? 0 : Number(rawCount);
  const rawFailures = data.failures ?? result.failures;
  const failures = Array.isArray(rawFailures) ? rawFailures : rawFailures === undefined || rawFailures === null ? [] : [rawFailures];
  if ((Number.isFinite(failedCount) && failedCount > 0) || failures.length) {
    const detail = failures.length ? ' failures=' + JSON.stringify(failures).slice(0, 300) : '';
    return `MiniMax H3-Image reported failed_count=${Number.isFinite(failedCount) ? failedCount : String(rawCount)}${detail}; verify account history before retrying`;
  }
  return undefined;
}

export async function generateImage(ctx: WorkerContext) {
  const item = ctx.state.imageQueue[0];
  if (!item) throw new WorkflowError('WORKER_NOT_READY', 'No pending image');
  const request = imageRequestSchema.parse({ model: ctx.config.minimax.image.defaultModel, ...item.request });
  const refs = request.reference_image ? [request.reference_image].flat().map(ref => refPath(ctx, ref)) : [];
  validatePrompt(request.prompt, ctx.script, { asset: 'image', referenceCount: refs.length });
  const hashes: string[] = [];
  const uploaded: string[] = [];
  for (const file of refs) {
    await ctx.media.validateReference(file, 'image_edit');
    hashes.push(await fileSha256(file));
    uploaded.push(await ctx.provider.http.upload(file, 'image_generation_input', ctx.store.path('ledger/files-cache.json')));
  }
  const payload = { ...request, reference_image: refs.length ? uploaded : undefined };
  if (refs.length) delete payload.disable_prompt_enhanced;
  else if (payload.disable_prompt_enhanced === undefined) payload.disable_prompt_enhanced = true;
  const expected = Number(request.n ?? 1);
  const { result } = await paid(ctx, item.anchorId, 'image', { ...request, reference_image: hashes }, refs,
    ctx.config.minimax.image.estimatedCost * expected, async () => {
      const result = await ctx.provider.image(payload);
      const data = result.data ? record(result.data) : result;
      const failure = imageResponseFailure(result, data);
      if (failure) throw new WorkflowError('IMAGE_GENERATION_FAILED', failure);
      const raw = data.image_urls ?? data.image_url ?? data.images;
      const entries: unknown[] = Array.isArray(raw) ? raw : [raw];
      if (!entries.length || (entries.length === 1 && entries[0] === undefined)) {
        throw new WorkflowError('IMAGE_GENERATION_FAILED', 'MiniMax did not report any generated image');
      }
      if (entries.length < expected) {
        throw new WorkflowError('IMAGE_GENERATION_FAILED', `MiniMax returned ${entries.length} of ${expected} requested image(s) without failed_count; verify account history before retrying`);
      }
      const topRevised = revisedPromptOf(data) ?? revisedPromptOf(result);
      const urls: string[] = [];
      const revisedPrompts: (string | undefined)[] = [];
      for (const entry of entries) {
        const itemRecord = typeof entry === 'object' && entry ? record(entry) : undefined;
        const url = requiredString(itemRecord ? itemRecord.url : entry, 'image_urls');
        if (!['https:', 'http:'].includes(new URL(url).protocol)) throw new Error('Invalid image URL');
        urls.push(url);
        revisedPrompts.push(itemRecord ? revisedPromptOf(itemRecord) : undefined);
      }
      if (entries.length === 1 && !revisedPrompts[0]) revisedPrompts[0] = topRevised;
      return { urls, revisedPrompts } satisfies ImageRunResult;
    });
  const stored = result as unknown;
  const urls = Array.isArray(stored) ? stored as string[] : (stored as ImageRunResult).urls;
  const revisedPrompts = Array.isArray(stored) ? [] : (stored as ImageRunResult).revisedPrompts ?? [];
  for (const [index, url] of urls.entries()) {
    const id = 'anchor-' + item.anchorId + '-r' + ctx.state.revision + '-' + (index + 1);
    const ext = extname(new URL(url).pathname).toLowerCase();
    const path = ctx.store.path('assets/anchors/' + id + (['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'].includes(ext) ? ext : '.png'));
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) await ctx.provider.http.download(url, path);
    const revised = revisedPrompts[index];
    const registered = registerAsset(ctx.store.root, { id, localPath: path, kind: 'anchor', ...(revised ? { metadata: { revised_prompt: revised } } : {}) });
    if (!index) ctx.state.anchors[item.anchorId] = registered.localPath;
  }
  ctx.state.imageQueue.shift();
  if (!ctx.state.imageQueue.length) await enterReferencesReview(ctx);
}

export async function regenerateVideo(ctx: WorkerContext, shot: Shot, runtime: ShotRuntime) {
  const source = runtime.taskId ? { source_task_id: runtime.taskId } as const : { base_video: await ctx.provider.http.upload(
    ctx.store.path(runtime.file!), 'video_generation_input', ctx.store.path('ledger/files-cache.json'),
  ) } as const;
  const { result, jobId } = await paid(ctx, shot.shot_id + '-regen', 'video', source, [ctx.store.path(runtime.file!)],
    shot.timing.duration_sec * ctx.config.minimax.video.estimatedCostPerSec, async () => ({
      taskId: taskId(await ctx.provider.http.regenerate(source)),
      transport: 'http' as const,
    }), runtime.attempt);
  runtime.pendingJobId = jobId;
  runtime.taskId = result.taskId;
  runtime.transport = result.transport;
  runtime.attempt++;
  runtime.regenerated = true;
  runtime.review = undefined;
  runtime.range = undefined;
  ctx.state.stage = 'video_poll';
}

