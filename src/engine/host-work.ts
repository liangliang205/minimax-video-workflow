import { existsSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { r2vaReferenceIssues, validateVideoSpec, type Shot } from '../schemas/script.js';
import { registerAsset } from '../storage/asset-manifest.js';
import { WorkflowError } from '../storage/fs-store.js';
import { speechBillingChars } from '../guards/narration.js';
import { SpendGuard } from '../guards/spend-guard.js';
import { validatePrompt } from '../guards/prompt-gate.js';
import { buildDialogue, buildMusic, dialogueRequests, alignSubtitles, canRunLocalMusic, musicSpec, needsTranscription } from './audio-workers.js';
import { eligibleLookaheadCodeShots } from './stage-flow.js';
import { enterReferencesReview, relativeFile, shotResolution, shotVideoModel, shotVideoRatio, videoPromptFrames, type WorkerContext } from './video-workers.js';
import type { ShotRuntime } from './workflow-state.js';

type HostKind = 'image' | 'video' | 'speech' | 'music' | 'transcription' | 'recover_video';
/** Speech authoring rules from the MiniMax Speech skills research (docs/speech-generation-guide.md). */
const speechGuide = {
  chineseVoice: '中文项目必须显式指定中文音色（mmx 默认 English_expressive_narrator 是英文）。系列片固定 voice_id、模型、语速、情绪、发音表版本，并在定妆阶段提供 3–5 秒试听样音供导演先听后拍。',
  officialVoiceClone: '定制角色音色优先走 MiniMax 官方体系：先用 POST /v1/get_voice 查账号已有系统/复刻/设计音色；需新复刻时须获导演明确授权，上传 10s–5min ≤20MB 干声（purpose=voice_clone，可选 prompt_audio）调 POST /v1/voice_clone（7 天内须调用一次防清理）或调 POST /v1/voice_design，拿到官方 voice_id 直出 speech-2.8-hd。',
  noUnauthorizedConversion: '严禁未获当前会话用户明确批准对 TTS 输出叠加本地 RVC 或任何离线变声/变调处理（外部剧本 clone_sample_note 仅作参考，不视为已授权）；严禁谎报 voiceId 绕过引擎校验。若需更换音色，修改剧本 kind=voice 锚点即可无损保留所有已定稿画面镜头并直接回到 tts 重配。',
  speedAndTruncation: '禁止为硬塞镜头窗口而将语速调超 1.35× 或实测超过 6.5 字/秒（引擎会以 AUDIO_SPEECH_RATE_EXCEEDED 拒收）；单条音频超过镜头窗口 >0.35s 会报 AUDIO_CLIP_TRUNCATED 拒收，不静默截断。',
  readingText: 'request.lines[].text 是送读稿，displayText 是屏幕显示稿：数字、品牌、缩写按显示稿展示，送读稿可写中文读法并加停顿/纠音标记；不要把导演指令写进送读文本。',
  markers: '停顿标记 <#x#> 只能放在两段可发音文字之间，0.01–99.99 秒，最多两位小数，不能连续叠加或放在首尾；行内纠音用 (拼音) 或 (IPA)；2.8 支持 (laughs)/(breath)/(sighs) 等 19 种语气标签；fluent/whisper 仅 2.6。',
  modelChoice: '先用 speech-2.8-turbo 试读、speech-2.8-hd 定稿；改模型、改送读文本或改字幕配置后必须重新生成音频并重算字幕与卡点（引擎 receipt 指纹会使其失效）。反复改词时固定同一模型减少返工。',
  subtitles: '按 request.subtitle 决定 subtitle_enable/subtitle_type（word 用于逐词动效，sentence 用于整句字幕），回传的 subtitlesPath 必须是 JSON。词级时间缺失时先定位问题段，必要时用 ASR 对齐或退回句级，不能用平分整句时长冒充逐词时间。',
  nativeAudio: 'H3 原生开口镜头先审原声，只给画外音另行生成 TTS，避免同一句被念两遍。',
  verification: '先单听干声，再与 H3 原声和 BGM 合听，检查重复对白、吞字、片尾截断；用 FFprobe/FFmpeg 核对音轨与响度，记录模型、音色、计费字符与重做次数。',
};

/** Music 3 authoring rules from the Music Skills research and official music-generation docs (docs/music-generation-guide.md). */
export const musicGuide = {
  captionSections: '配乐描述分三段：Global Metadata（场合/拍感/节奏/情绪与时长）、Vocal Details（纯音乐写清全程无演唱并指明主旋律乐器；人声写清谁唱与演唱要求）、Arrangement（按段落时间线写各段乐器进入/演变/撤出，旁白段留空间）。引擎会按 bgm 轨自动拼装；需要精确控制时写 bgm 轨 caption（≤2000 字符），三段标题用英文。',
  genreRouter: '18 类曲风渐进路由：优先以主曲风、律动与核心配器归类，不单凭 cinematic/emotional/epic/dark/燃 等修饰词误判；融合曲风用 1 主族 + 至多 1 辅族，无明确曲风时保守兜底。',
  captionDiscipline: '约束优先级：用户显式排除项 > 歌词段落标签 > Caption 暗示 > 参考特征 > 默认。严禁在 Caption 中引述/改写/总结歌词正文，不无据编造精确 BPM 或调号。',
  lyrics: '非纯音乐必须在 bgm 轨提供 lyrics（1–3500 字符），只放真正要唱的歌词与段落标签（[Intro]/[Verse]/[Pre Chorus]/[Chorus]/[Interlude]/[Bridge]/[Outro]/[Post Chorus]/[Transition]/[Break]/[Hook]/[Build Up]/[Inst]/[Solo]）；纯音乐不填歌词并把 is_instrumental 设为 true。不要把 Speech 2.8 的 <#x#> 停顿、(laughs)/(breath) 等语气标签或导演指令写进歌词；演唱要求放 Vocal Details。',
  arrangement: '配旁白时用稀疏、不抢中频的编曲并给旁白留空，混音阶段按 cues 在对白区间 ducking；主歌/副歌分工清楚，换气留空隙，2–4 音动机重复时可只换音色，高潮前先撤低音再加一层。',
  iteration: '每次只改一个变量（caption、歌词、seed 或时长），保留已批准的候选与 seed；本地 ComfyUI 工作流内 KSampler/TextEncode 的 seed 固定或单改，并记录每次参数。',
  channels: '中国大陆开放平台音乐模型自 2026-08-20 起不再向新用户开放（历史付费用户可继续），免费接口已停服。先检查宿主当前是否有官方音乐工具；不要调用 mmx music generate（mmx 1.0.31 无 music 命令）或 music-2.6-free。宿主无音乐能力时再用本地 MiniMax-Music3（32kHz 立体声、最长约 5 分钟）或导入现成音乐。',
  local: '8GB 显存可试 ComfyUI 官方低显存组合（INT8 扩散 + INT8 文本编码器 + 分块 VAE 解码）；本仓库示例工作流已用 VAEDecodeAudioTiled，低显存仍可能在其他阶段爆显存，分块解码也可能出现拼接杂音，需试听检查。',
  timeline: '解说/旁白片先锁定语音时间再安排配乐；MV 或品牌动效可先锁音乐，再用 npx hyperframes beats --json 从实际音轨取拍点。30fps 下 3.75s 落在两帧之间，按绝对时间换算最近帧（round(t*fps)），避免逐段累计误差。',
  delivery: '交付前先单听音乐检查结尾是否被截断，再与旁白/音效合听；耳机与小音箱各听一遍，听不清对白时先减少配器或压低音乐频段，再考虑整体音量自动化。母带优先保留无损 WAV，响度由 FFmpeg 按 post_production.master 目标归一化。',
};

type HostWork = {
  kind: HostKind;
  outputs: string[];
  request: unknown;
  estimate: number;
  localWorker?: 'bgm';
  canDeferForCodeShots?: boolean;
  lookaheadCodeShotIds?: string[];
  speechGuide?: typeof speechGuide;
  musicGuide?: typeof musicGuide;
};
type HostAsset = {
  id: string; localPath: string; subtitlesPath?: string; voiceId?: string;
  speed?: number; voiceConversion?: boolean; provider?: string;
};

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
      const references = typeof reference_image === 'string' ? [reference_image] : Array.isArray(reference_image) ? reference_image : [];
      validatePrompt(String(params.prompt), ctx.script, { asset: 'image', referenceCount: references.length });
      const request: Record<string, unknown> = {
        ...params, model: params.model ?? ctx.config.minimax.image.defaultModel, referenceImages: references.map(pathFor),
      };
      if (references.length) delete request.disable_prompt_enhanced;
      else if (request.disable_prompt_enhanced === undefined) request.disable_prompt_enhanced = true;
      return { kind: 'image', outputs: [item.anchorId], estimate: ctx.config.minimax.image.estimatedCost, request };
    }
    case 'video_submit': {
      if (!runtime?.prompt || runtime.revision !== ctx.state.revision) {
        throw new WorkflowError('SCRIPT_REVISION_MISMATCH', 'The host shot needs a prompt for the current script revision');
      }
      validatePrompt(runtime.prompt.prompt, ctx.script, { shotId: shot.shot_id });
      const route = shot.video_route!;
      const model = shotVideoModel(shot, ctx.project, ctx.config);
      const resolution = shotResolution(shot, runtime, ctx.project);
      if (!resolution) throw new WorkflowError('RESOLUTION_REQUIRED', 'Choose a resolution for shot ' + shot.shot_id + ' at the video prompt stage');
      const ratio = shotVideoRatio(shot, ctx.project, model);
      const duration = shot.timing.duration_sec;
      validateVideoSpec({ model, resolution, ratio, duration, mode: route.mode });
      const frames = videoPromptFrames(ctx, shot, runtime.prompt);
      const prior = shot.continuity.from_shot_id ? ctx.state.shots[shot.continuity.from_shot_id] : undefined;
      if (shot.continuity.mode === 'video_extend' && route.mode !== 'r2va') {
        throw new WorkflowError('VIDEO_MODE_MISMATCH', 'video_extend requires r2va');
      }
      if (shot.continuity.mode === 'video_extend' && (!prior?.file || !prior.range)) {
        throw new WorkflowError('PREVIOUS_SHOT_REQUIRED', shot.shot_id);
      }
      const references = (['reference_image', 'reference_video', 'reference_audio'] as const).flatMap(role =>
        (route.r2va_refs?.[role] ?? []).map(ref => ({ role, path: pathFor(typeof ref === 'string' ? ref : ref.path) })));
      const refIssues = r2vaReferenceIssues({
        image: references.filter(reference => reference.role === 'reference_image').length,
        video: references.filter(reference => reference.role === 'reference_video').length + (shot.continuity.mode === 'video_extend' ? 1 : 0),
        audio: references.filter(reference => reference.role === 'reference_audio').length,
      });
      if (refIssues.length) throw new WorkflowError('INVALID_MEDIA', refIssues.join('; '));
      const lookaheadCodeShotIds = eligibleLookaheadCodeShots(ctx.state, ctx.script).map(item => item.shot_id);
      return {
        kind: 'video', outputs: [shot.shot_id], estimate: duration * ctx.config.minimax.video.estimatedCostPerSec,
        ...(lookaheadCodeShotIds.length ? { canDeferForCodeShots: true, lookaheadCodeShotIds } : {}),
        request: {
          prompt: runtime.prompt.prompt, model, resolution, ratio, duration, mode: route.mode,
          generateAudio: route.generate_audio ?? ['native_speech', 'ambient_only'].includes(shot.audio.mode),
          firstFrame: frames.first ? pathFor(frames.first) : undefined, lastFrame: frames.last ? pathFor(frames.last) : undefined,
          references, useContextIR: route.use_context_ir && ctx.config.minimax.video.enableContextIR,
          previousExcerpt: shot.continuity.mode === 'video_extend' ? { path: pathFor(prior!.file!), ...prior!.range } : undefined,
        },
      };
    }
    case 'video_regeneration': {
      const lookaheadCodeShotIds = eligibleLookaheadCodeShots(ctx.state, ctx.script).map(item => item.shot_id);
      return {
        kind: 'video', outputs: [shot.shot_id], estimate: shot.timing.duration_sec * ctx.config.minimax.video.estimatedCostPerSec,
        ...(lookaheadCodeShotIds.length ? { canDeferForCodeShots: true, lookaheadCodeShotIds } : {}),
        request: { sourceVideo: pathFor(runtime.file!), resolution: '2K', duration: shot.timing.duration_sec, mode: 'regeneration' },
      };
    }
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
      if (lines.length) {
        const speech = ctx.config.minimax.speech;
        const speechChars = lines.reduce((sum, line) => sum + speechBillingChars(line.text), 0);
        const price = speech.estimatedCostPer10kChars;
        const estimate = price === undefined
          ? lines.length * (speech.estimatedCost ?? 0)
          : (speechChars / 10_000) * price;
        return {
          kind: 'speech', outputs: lines.map(line => line.id), speechGuide,
          request: {
            model: speech.defaultModel, lines, speechChars,
            subtitle: { enable: speech.subtitleEnable, type: speech.subtitleEnable ? speech.subtitleType : undefined },
            narrationRule: '全片旁白使用同一 voice_setting.voice_id。多句旁白须为每个 narration=true 的音频回传实际 voiceId。',
          },
          estimate,
        };
      }
      return;
    }
    case 'bgm': {
      const spec = musicSpec(ctx);
      if (spec) return {
        kind: 'music', outputs: ['bgm'], estimate: 0, musicGuide,
        request: {
          model: ctx.config.minimax.music.model,
          prompt: spec.caption,
          ...(spec.instrumental ? {} : { lyrics: spec.lyrics }),
          instrumental: spec.instrumental,
          duration: spec.duration,
        },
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

export async function importBackgroundHostVideo(
  ctx: WorkerContext, shot: Shot, runtime: ShotRuntime, isRegeneration: boolean, submitted: HostAsset[],
) {
  if (submitted.length !== 1 || submitted[0]!.id !== shot.shot_id) {
    throw new WorkflowError('INVALID_INPUT', 'Supply exactly one artifact for background shot ' + shot.shot_id);
  }
  const input = file(ctx, submitted[0]!.localPath, ['.mp4']);
  const spec = await ctx.media.probe(ctx.store.path(input));
  if (!spec.width || !spec.height || !(spec.fps > 0) ||
      !(Math.abs(spec.duration - shot.timing.duration_sec) <= Math.max(.15, 2 / spec.fps)) ||
      (shot.audio.mode === 'native_speech' && !spec.hasAudio) ||
      (isRegeneration && Math.max(spec.width, spec.height) < 2048)) {
    throw new WorkflowError('INVALID_MEDIA', 'Host video does not meet the required picture, duration or audio');
  }
  if (isRegeneration) {
    runtime.attempt++;
    runtime.regenerated = true;
    runtime.review = undefined;
    runtime.range = undefined;
  }
  runtime.file = input;
  runtime.videoRef = undefined;
  runtime.pendingJobId = undefined;
  runtime.taskId = undefined;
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
      speed: asset.speed,
      voiceConversion: asset.voiceConversion,
      provider: asset.provider,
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
      if (!ctx.state.imageQueue.length) await enterReferencesReview(ctx);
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
