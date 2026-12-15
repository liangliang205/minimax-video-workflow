import { existsSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { H3_MODEL_MATRIX, validateVideoSpec, type Shot } from '../schemas/script.js';
import { registerAsset } from '../storage/asset-manifest.js';
import { WorkflowError } from '../storage/fs-store.js';
import { SpendGuard } from '../guards/spend-guard.js';
import { validatePrompt } from '../guards/prompt-gate.js';
import { buildDialogue, buildMusic, dialogueRequests, alignSubtitles, canRunLocalMusic, musicPrompt, needsTranscription } from './audio-workers.js';
import { relativeFile, videoPromptFrames, type WorkerContext } from './video-workers.js';
import type { ShotRuntime } from './workflow-state.js';

type HostKind = 'image' | 'video' | 'speech' | 'music' | 'transcription' | 'recover_video';
type HostWork = {
  kind: HostKind;
  outputs: string[];
  request: unknown;
  estimate: number;
  localWorker?: 'bgm';
};
type HostAsset = { id: string; localPath: string; subtitlesPath?: string; voiceId?: string };

export function hostWork(ctx: WorkerContext): HostWork | undefined {
  if (ctx.config.generationMode !== 'host') return undefined;
  const { stage, index } = ctx.state;
  const shot = ctx.script.shots[index];
  const runtime = shot && ctx.state.shots[shot.shot_id];
  const pathFor = (path: string) => ctx.store.path(Object.hasOwn(ctx.state.anchors, path) ? ctx.state.anchors[path] : path);
  switch (stage) {
    case 'images': {
      const item = ctx.state.imageQueue[0];
      if (!item) return;
      const { reference_image, ...params } = item.request;
      validatePrompt(String(params.prompt), ctx.script, { asset: 'image' });
      const references = typeof reference_image === 'string' ? [reference_image] : Array.isArray(reference_image) ? reference_image : [];
      return {
        kind: 'image', outputs: [item.anchorId], estimate: ctx.config.minimax.image.estimatedCost,
        request: { ...params, model: params.model ?? ctx.config.minimax.image.defaultModel, referenceImages: references.map(pathFor) },
      };
    }
    case 'video_submit': {
      if (!runtime?.prompt || runtime.revision !== ctx.state.revision) {
        throw new WorkflowError('SCRIPT_REVISION_MISMATCH', 'The host shot needs a prompt for the current script revision');
      }
      validatePrompt(runtime.prompt.prompt, ctx.script, { shotId: shot.shot_id });
      const route = shot.video_route!;
      const model = route.model_override ?? ctx.project.videoModel ?? ctx.config.minimax.video.defaultModel;
      const resolution = route.resolution_override ?? ctx.project.resolution;
      const ratio = route.mode.startsWith('i2va_') ? 'adaptive' : route.ratio ??
        (route.mode === 'r2va' && H3_MODEL_MATRIX[model].supportsAdaptive ? 'adaptive' : ctx.project.aspectRatio);
      const duration = shot.timing.duration_sec;
      validateVideoSpec({ model, resolution, ratio, duration, mode: route.mode });
      const frames = videoPromptFrames(ctx, shot, runtime.prompt);
      const prior = shot.continuity.from_shot_id ? ctx.state.shots[shot.continuity.from_shot_id] : undefined;
      if (shot.continuity.mode === 'video_extend' && (!prior?.file || !prior.range)) {
        throw new WorkflowError('PREVIOUS_SHOT_REQUIRED', shot.shot_id);
      }
      const references = (['reference_image', 'reference_video', 'reference_audio'] as const).flatMap(role =>
        (route.r2va_refs?.[role] ?? []).map(ref => ({ role, path: pathFor(typeof ref === 'string' ? ref : ref.path) })));
      return {
        kind: 'video', outputs: [shot.shot_id], estimate: duration * ctx.config.minimax.video.estimatedCostPerSec,
        request: {
          prompt: runtime.prompt.prompt, model, resolution, ratio, duration, mode: route.mode,
          generateAudio: route.generate_audio ?? ['native_speech', 'ambient_only'].includes(shot.audio.mode),
          firstFrame: frames.first ? pathFor(frames.first) : undefined, lastFrame: frames.last ? pathFor(frames.last) : undefined,
          references, useContextIR: route.use_context_ir && ctx.config.minimax.video.enableContextIR,
          previousExcerpt: shot.continuity.mode === 'video_extend' ? { path: pathFor(prior!.file!), ...prior!.range } : undefined,
        },
      };
    }
    case 'video_regeneration':
      return {
        kind: 'video', outputs: [shot.shot_id], estimate: shot.timing.duration_sec * ctx.config.minimax.video.estimatedCostPerSec,
        request: { sourceVideo: pathFor(runtime.file!), resolution: '2K', duration: shot.timing.duration_sec, mode: 'regeneration' },
      };
    case 'video_poll': {
      const previous = ctx.state.drainingVideo;
      const candidate = previous?.runtime ?? runtime;
      return {
        kind: 'recover_video', outputs: [previous?.shot.shot_id ?? shot.shot_id], estimate: 0,
        request: { taskId: candidate?.taskId, message: 'Recover the existing task result. Do not start another generation.' },
      };
    }
    case 'tts': {
      const lines = dialogueRequests(ctx);
      if (lines.length) return {
        kind: 'speech', outputs: lines.map(line => line.id), request: {
          model: ctx.config.minimax.speech.defaultModel, lines,
          narrationRule: '全片旁白使用同一 voice_setting.voice_id。多句旁白须为每个 narration=true 的音频回传实际 voiceId。',
        },
        estimate: lines.length * (ctx.config.minimax.speech.estimatedCost ?? 0),
      };
      return;
    }
    case 'bgm': {
      const prompt = musicPrompt(ctx);
      if (prompt) return {
        kind: 'music', outputs: ['bgm'], estimate: 0,
        request: { model: ctx.config.minimax.music.model, prompt, instrumental: true, duration: ctx.script.shots.reduce((sum, item) => {
          const range = ctx.state.shots[item.shot_id].range!;
          return sum + range.out - range.in;
        }, 0) },
        localWorker: canRunLocalMusic(ctx) ? 'bgm' : undefined,
      };
      return;
    }
    case 'asr':
      if (needsTranscription(ctx)) return {
        kind: 'transcription', outputs: ['subtitles'], estimate: 0,
        request: { model: ctx.config.minimax.asr.model, audio: pathFor(ctx.state.audio.dialogue!),
          format: { segments: [{ start_sec: 0, end_sec: 1, text: '…' }] }, timestampLevel: ctx.config.minimax.asr.timestampLevel },
      };
  }
}

function file(ctx: WorkerContext, path: string, extensions: string[]) {
  const absolute = ctx.store.path(path);
  if (!extensions.includes(extname(absolute).toLowerCase()) || !existsSync(absolute) ||
      !statSync(absolute).isFile() || statSync(absolute).size === 0) {
    throw new WorkflowError('INVALID_INPUT_FILE', path);
  }
  return relativeFile(ctx.store, absolute);
}

export async function importHostWork(ctx: WorkerContext, work: HostWork, submitted: HostAsset[]) {
  const assets = new Map(submitted.map(asset => [asset.id, asset]));
  if (submitted.length !== work.outputs.length || !work.outputs.every(id => assets.has(id))) {
    throw new WorkflowError('INVALID_INPUT', 'Supply exactly one artifact per requested output ID');
  }
  const mediaExtensions = work.kind === 'image' ? ['.png', '.jpg', '.jpeg', '.webp'] :
    work.kind === 'video' || work.kind === 'recover_video' ? ['.mp4'] :
      work.kind === 'transcription' ? ['.json'] : ['.wav', '.mp3', '.m4a', '.flac'];
  const inputs = new Map(work.outputs.map(id => {
    const asset = assets.get(id)!;
    return [id, {
      localPath: file(ctx, asset.localPath, mediaExtensions),
      voiceId: asset.voiceId,
      subtitlesPath: asset.subtitlesPath && work.kind === 'speech' ? file(ctx, asset.subtitlesPath, ['.json']) : undefined,
    }];
  }));
  const input = inputs.get(work.outputs[0])!.localPath;
  switch (work.kind) {
    case 'image': {
      const id = work.outputs[0];
      await ctx.media.validateReference(ctx.store.path(input), 'reference_image');
      const asset = registerAsset(ctx.store.root, { id: 'anchor-' + id + '-r' + ctx.state.revision, localPath: input, kind: 'anchor' });
      Object.defineProperty(ctx.state.anchors, id, { value: asset.localPath, enumerable: true, configurable: true, writable: true });
      ctx.state.imageQueue.shift();
      if (!ctx.state.imageQueue.length) ctx.state.stage = 'references_checkpoint';
      break;
    }
    case 'video':
    case 'recover_video': {
      const draining = ctx.state.drainingVideo;
      const shot = draining?.shot ?? ctx.script.shots[ctx.state.index];
      const runtime: ShotRuntime = draining?.runtime ?? ctx.state.shots[shot.shot_id];
      const spec = await ctx.media.probe(ctx.store.path(input));
      if (!spec.width || !spec.height || !(spec.fps > 0) ||
          !(Math.abs(spec.duration - shot.timing.duration_sec) <= Math.max(.15, 2 / spec.fps)) ||
          (shot.audio.mode === 'native_speech' && !spec.hasAudio) ||
          (ctx.state.stage === 'video_regeneration' && Math.max(spec.width, spec.height) < 2048)) {
        throw new WorkflowError('INVALID_MEDIA', 'Host video does not meet the required picture, duration or audio');
      }
      if (work.kind === 'recover_video') {
        if (runtime.pendingJobId) new SpendGuard(ctx.store.root).recordSuccess(runtime.pendingJobId, { taskId: runtime.taskId, file: input });
      }
      if (draining) {
        registerAsset(ctx.store.root, { id: 'shot-' + shot.shot_id + '-' + runtime.attempt + '-superseded', localPath: input, kind: 'candidate' });
        ctx.state.stage = draining.resumeStage;
        ctx.state.drainingVideo = undefined;
        break;
      }
      if (ctx.state.stage === 'video_regeneration') {
        runtime.attempt++;
        runtime.regenerated = true;
        runtime.review = undefined;
        runtime.range = undefined;
      }
      runtime.file = input;
      runtime.videoRef = undefined;
      runtime.pendingJobId = undefined;
      runtime.taskId = undefined;
      ctx.state.stage = 'media_qa';
      break;
    }
    case 'speech': await buildDialogue(ctx, inputs); break;
    case 'music': await buildMusic(ctx, input); break;
    case 'transcription': await alignSubtitles(ctx, input); break;
  }
}
