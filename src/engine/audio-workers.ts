import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { interpolate } from '../cli/exec-runner.js';
import type { Shot } from '../schemas/script.js';
import { checkedSpeechLines, speechBillingChars, speechRequestFingerprint, speechUnits } from '../guards/narration.js';
import { buildMusicCaption, MUSIC_INSTRUMENTAL_PLACEHOLDER, musicRequestFingerprint, musicRequestIssues } from '../guards/music.js';
import { registerAsset } from '../storage/asset-manifest.js';
import { WorkflowError, readJson, writeJson } from '../storage/fs-store.js';
import { record } from '../minimax/http-client.js';
import type { WorkerContext } from './video-workers.js';

function dialogue(shot: Shot) {
  return shot.beats.flatMap(beat => beat.dialogue.map(line => ({ beat, line })));
}

function relativeAudio(ctx: WorkerContext, name: string) {
  return 'assets/audio/r' + ctx.state.revision + '/' + name;
}

function register(ctx: WorkerContext, name: string, path: string, kind: 'voiceover' | 'music' | 'subtitle' | 'other') {
  return registerAsset(ctx.store.root, { id: name + '-r' + ctx.state.revision, localPath: path, kind }).localPath;
}

export function dialogueRequests(ctx: WorkerContext) {
  return checkedSpeechLines(ctx.script, ctx.state.voices);
}

export const MAX_SPEECH_SPEED = 1.35;
export const MAX_MEASURED_SPEECH_UPS = 6.5;
export const MAX_SPEECH_OVERFLOW_SEC = 0.35;
export const MIN_UNITS_FOR_RATE_GATE = 12;

export async function buildDialogue(
  ctx: WorkerContext,
  imported?: Map<string, { localPath: string; subtitlesPath?: string; voiceId?: string; speed?: number; voiceConversion?: boolean; provider?: string }>,
) {
  const requests = dialogueRequests(ctx);
  if (ctx.config.generationMode === 'host') {
    for (const line of requests) {
      const entry = imported?.get(line.id);
      if (entry?.voiceConversion) {
        throw new WorkflowError('VOICE_CONVERSION_NOT_AUTHORIZED', `音频 ${line.id} 申报了离线变声/变调（voiceConversion）；未获导演显式授权严禁对 TTS 二次变声，请改用 MiniMax 官方音色或 /v1/voice_clone 复刻音色。`);
      }
      if (entry?.speed !== undefined && entry.speed > MAX_SPEECH_SPEED) {
        throw new WorkflowError('AUDIO_SPEECH_RATE_EXCEEDED', `音频 ${line.id} 的合成语速为 ${entry.speed}×（上限 ${MAX_SPEECH_SPEED}×），高倍速易引发变调与花栗鼠失真；请精简台词或拉长镜头，不要暴力提速。`);
      }
    }
    const narration = requests.filter(line => line.narration);
    for (const line of narration) {
      const voice = imported?.get(line.id)?.voiceId;
      if (narration.length > 1 && !voice) {
        throw new WorkflowError('NARRATION_VOICE_REQUIRED', `请为旁白 ${line.id} 回传实际使用的 voiceId。`);
      }
      if (voice && voice !== line.voice_setting.voice_id) {
        throw new WorkflowError('NARRATION_VOICE_MISMATCH', `旁白 ${line.id} 应使用音色 ${line.voice_setting.voice_id}，收到 ${voice}。`);
      }
    }
  }
  const byId = new Map(requests.map(request => [request.id, request]));
  const segments: string[] = [];
  const subtitlePaths: string[] = [];
  const subtitleTimeline: {
    localPath: string; offset: number; start: number; end: number;
    shotId: string; lineId: string; text: string; speechText: string;
  }[] = [];
  let timelineOffset = 0;
  for (const shot of ctx.script.shots) {
    const runtime = ctx.state.shots[shot.shot_id];
    const range = runtime.range!;
    const duration = range.out - range.in;
    const segment = ctx.store.path(relativeAudio(ctx, 'dialogue-' + shot.shot_id + '.wav'));
    const inputs = dialogue(shot);
    if (shot.audio.mode === 'tts_voiceover' && inputs.length) {
      const clips: { path: string; offset: number }[] = [];
      let nextOffset = 0;
      for (const [index, { beat, line }] of inputs.entries()) {
        const prefix = 'tts-' + shot.shot_id + '-' + (index + 1);
        const output = ctx.store.path(relativeAudio(ctx, prefix + '.wav'));
        const receipt = ctx.store.path(relativeAudio(ctx, prefix + '.json'));
        let subtitle: unknown;
        let fresh = false;
        if (ctx.config.generationMode === 'host') {
          const source = imported?.get(prefix);
          if (!source) throw new WorkflowError('HOST_MEDIA_REQUIRED', prefix);
          const sourcePath = ctx.store.path(source.localPath);
          if (sourcePath !== output) await ctx.media.ffmpegOutput(['-i', sourcePath, '-vn', '-ar', '32000', '-ac', '1'], output);
          if (source.subtitlesPath) subtitle = readJson(ctx.store.path(source.subtitlesPath));
        } else {
          const requestLine = byId.get(prefix)!;
          const speech = ctx.config.minimax.speech;
          const audioSetting = { format: 'wav', sample_rate: 32000, channel: 1 };
          const subtitleType = speech.subtitleEnable ? speech.subtitleType : undefined;
          const fingerprint = speechRequestFingerprint({
            model: speech.defaultModel, text: requestLine.text, voice_setting: requestLine.voice_setting,
            audio_setting: audioSetting, subtitle_enable: speech.subtitleEnable, subtitle_type: subtitleType,
          });
          const metaPath = ctx.store.path(relativeAudio(ctx, prefix + '.request.json'));
          const meta = existsSync(metaPath) ? readJson<Record<string, unknown>>(metaPath) : undefined;
          // A changed sentence, model, voice or subtitle configuration must regenerate audio and timestamps.
          fresh = !existsSync(receipt) || (typeof meta?.fingerprint === 'string' && meta.fingerprint !== fingerprint);
          const metaRecord = {
            fingerprint, model: speech.defaultModel, subtitle_enable: speech.subtitleEnable,
            subtitle_type: subtitleType ?? null, billingCharacters: speechBillingChars(requestLine.text),
          };
          if (fresh) {
            if (ctx.store.dirty(ctx.state).dirty) throw new WorkflowError('HUMAN_DOC_EDIT_DETECTED', 'Sync script.md before speech synthesis');
            const result = await ctx.provider.speech({ text: requestLine.text, voice_setting: requestLine.voice_setting, audio_setting: audioSetting });
            const data = result.data ? record(result.data) : result;
            mkdirSync(dirname(receipt), { recursive: true });
            writeJson(receipt, data);
            const extra = data.extra_info && typeof data.extra_info === 'object' ? record(data.extra_info) : undefined;
            const usage = extra?.usage_characters;
            writeJson(metaPath, { ...metaRecord, ...(typeof usage === 'number' ? { usageCharacters: usage } : {}) });
          } else if (!meta) {
            // Legacy receipt from before request fingerprints: reuse the audio and backfill its metadata.
            writeJson(metaPath, metaRecord);
          }
          const data = readJson<Record<string, unknown>>(receipt);
          if (fresh || !existsSync(output)) await ctx.provider.http.saveAudio(data, output);
          subtitle = data.subtitle_file ?? data.subtitles;
        }
        const clip = await ctx.media.probe(output);
        if (!clip.hasAudio || !(clip.duration > 0)) throw new WorkflowError('INVALID_MEDIA', prefix);
        const readingText = byId.get(prefix)!.text;
        const units = speechUnits(readingText);
        if (units >= MIN_UNITS_FOR_RATE_GATE && units / clip.duration > MAX_MEASURED_SPEECH_UPS) {
          throw new WorkflowError(
            'AUDIO_SPEECH_RATE_EXCEEDED',
            `镜头 ${shot.shot_id} 的配音 ${prefix} 实测仅 ${clip.duration.toFixed(2)}s，含约 ${Math.round(units)} 有效字（${(units / clip.duration).toFixed(1)} 字/秒 > ${MAX_MEASURED_SPEECH_UPS}），存在过度加速或花栗鼠失真风险；请调回自然语速并精简台词或拉长镜头。`,
          );
        }
        const timing = typeof line.timing === 'object' ? line.timing.start_sec :
          typeof line.timing === 'string' ? Number(line.timing.match(/^[\s]*([\d.]+)/)?.[1]) : undefined;
        const offset = Math.max(nextOffset, timing ?? beat.start_sec ?? 0);
        if (offset + clip.duration > duration + MAX_SPEECH_OVERFLOW_SEC) {
          throw new WorkflowError(
            'AUDIO_CLIP_TRUNCATED',
            `镜头 ${shot.shot_id} 的配音 ${prefix} 结束于 ${(offset + clip.duration).toFixed(2)}s，超出镜头时长 ${duration.toFixed(2)}s（将截断 ${(offset + clip.duration - duration).toFixed(2)}s 尾字）；请精简台词、提前入词或拉长镜头，禁止强行加速硬塞。`,
          );
        }
        register(ctx, prefix, output, 'voiceover');
        nextOffset = offset + clip.duration;
        clips.push({ path: output, offset });
        if (subtitle !== undefined) {
          const subtitlePath = ctx.store.path(relativeAudio(ctx, prefix + '.subtitles.json'));
          if (ctx.config.generationMode === 'platform' && typeof subtitle === 'string' && /^https?:\/\//i.test(subtitle)) {
            if (fresh) rmSync(subtitlePath, { force: true });
            if (!existsSync(subtitlePath)) await ctx.provider.http.download(subtitle, subtitlePath);
          } else {
            writeJson(subtitlePath, subtitle);
          }
          const registered = register(ctx, prefix + '-subtitles', subtitlePath, 'subtitle');
          subtitlePaths.push(registered);
          subtitleTimeline.push({
            localPath: registered, offset: timelineOffset + offset - range.in, start: timelineOffset, end: timelineOffset + duration,
            shotId: shot.shot_id, lineId: prefix, text: line.text, speechText: byId.get(prefix)!.text,
          });
        }
      }
      const mixed = ctx.store.path(relativeAudio(ctx, 'tts-' + shot.shot_id + '-aligned.wav'));
      const filters = clips.map((clip, index) =>
        '[' + index + ':a]aresample=48000,aformat=channel_layouts=stereo,adelay=' + Math.round(clip.offset * 1000) + ':all=1[a' + index + ']');
      const combine = clips.map((_, index) => '[a' + index + ']').join('') + 'amix=inputs=' + clips.length + ':normalize=0[out]';
      await ctx.media.ffmpegOutput([
        ...clips.flatMap(clip => ['-i', clip.path]), '-filter_complex', [...filters, combine].join(';'), '-map', '[out]',
      ], mixed);
      await ctx.media.ffmpegOutput(['-ss', String(range.in), '-i', mixed, '-af', 'apad', '-t', String(duration)], segment);
    } else if (['native_speech', 'ambient_only'].includes(shot.audio.mode) && runtime.probe?.hasAudio) {
      await ctx.media.extractAudio(ctx.store.path(runtime.vsr ?? runtime.file!), segment, range.in, range.out);
    } else {
      await ctx.media.silence(duration, segment);
    }
    segments.push(segment);
    timelineOffset += duration;
  }
  const output = ctx.store.path(relativeAudio(ctx, 'dialogue.wav'));
  await ctx.media.concatenateAudio(segments, output);
  ctx.state.audio.dialogue = register(ctx, 'dialogue', output, 'voiceover');
  ctx.state.audio.ttsSubtitles = subtitlePaths;
  if (subtitleTimeline.length) writeJson(ctx.store.path(relativeAudio(ctx, 'tts-timeline.json')), subtitleTimeline);
  ctx.state.stage = 'bgm';
}

export type MusicMode = WorkerContext['config']['minimax']['music']['mode'];

export interface MusicSpec {
  trackIds: string[];
  caption: string;
  lyrics?: string;
  instrumental: boolean;
  duration: number;
}

function shotDurations(ctx: WorkerContext) {
  return ctx.script.shots.map(shot => {
    const range = ctx.state.shots[shot.shot_id]?.range;
    const start = range?.in ?? 0;
    const end = range?.out ?? shot.timing.duration_sec;
    return { duration: Math.max(0, end - start) };
  });
}

/**
 * Resolve the single BGM request for the whole cut: merged bgm tracks, explicit or generated
 * three-section caption, merged lyrics and the effective instrumental mode.
 */
export function musicSpec(ctx: WorkerContext): MusicSpec | undefined {
  const tracks = ctx.script.post_production.audio_tracks.filter(track => track.kind === 'bgm');
  if (!tracks.length && ctx.script.global.audio_strategy !== 'music_only') return undefined;
  const explicitMode = new Set(tracks.map(track => track.is_instrumental).filter((value): value is boolean => value !== undefined));
  if (explicitMode.size > 1) {
    throw new WorkflowError('MUSIC_INSTRUMENTAL_CONFLICT', 'bgm 轨道对 is_instrumental 的取值不一致，请统一为 true 或 false。');
  }
  const lyrics = tracks.map(track => track.lyrics?.trim()).filter(Boolean).join('\n\n') || undefined;
  const instrumental = explicitMode.size === 1 ? [...explicitMode][0]! : lyrics ? false : ctx.config.minimax.music.isInstrumental;
  if (instrumental && lyrics) {
    throw new WorkflowError('MUSIC_LYRICS_CONFLICT', '纯音乐（is_instrumental: true）不能同时提供 lyrics；请移除歌词或把 is_instrumental 设为 false。');
  }
  if (!instrumental && !lyrics) {
    throw new WorkflowError('MUSIC_LYRICS_REQUIRED', '非纯音乐配乐需要通过 bgm 轨道的 lyrics 提供歌词（1-3500 字符），或将 is_instrumental 设为 true。');
  }
  const duration = shotDurations(ctx).reduce((total, item) => total + item.duration, 0);
  const hasDialogue = ctx.script.shots.some(shot => shot.audio.mode === 'native_speech' ||
    shot.beats.some(beat => beat.dialogue.length > 0));
  const explicitCaption = tracks.map(track => track.caption?.trim()).filter(Boolean).join('\n\n') || undefined;
  const fallbackTrack = { description: 'Instrumental score for ' + ctx.script.global.title + '. ' + ctx.script.global.style_bible };
  const caption = buildMusicCaption({
    title: ctx.script.global.title,
    styleBible: ctx.script.global.style_bible,
    tracks: tracks.length ? tracks : [fallbackTrack],
    durationSec: duration,
    hasDialogue,
    instrumental,
    caption: explicitCaption,
  });
  const issues = musicRequestIssues({ model: ctx.config.minimax.music.model, prompt: caption, lyrics, instrumental });
  if (issues.length) throw new WorkflowError('INVALID_MUSIC_REQUEST', issues.join('; '));
  return { trackIds: tracks.map(track => track.track_id), caption, lyrics, instrumental, duration };
}

export function musicPrompt(ctx: WorkerContext) {
  return musicSpec(ctx)?.caption;
}

function musicMeta(ctx: WorkerContext, spec: MusicSpec, fingerprint: string) {
  const params = ctx.config.minimax.music;
  return {
    fingerprint,
    mode: params.mode,
    fallbackMode: params.fallbackMode ?? null,
    model: params.mode === 'api' ? params.model : params.localModel ?? params.model,
    prompt: spec.caption,
    lyrics: spec.lyrics ?? null,
    instrumental: spec.instrumental,
    durationSec: Number(spec.duration.toFixed(3)),
    audioSetting: { sample_rate: params.sampleRate, bitrate: 256000, format: 'wav' },
    localModel: params.localModel ?? null,
    vramProfile: params.vramProfile,
  };
}

function musicFingerprint(ctx: WorkerContext, spec: MusicSpec) {
  const params = ctx.config.minimax.music;
  let localFile: string | undefined;
  let localFileStamp: string | undefined;
  if (params.localFile) {
    localFile = interpolate(params.localFile, {});
    try {
      const info = statSync(localFile);
      localFileStamp = info.size + ':' + info.mtimeMs;
    } catch {
      // A missing localFile fails later in renderMusic with the existing tool/config error.
    }
  }
  return musicRequestFingerprint({
    mode: params.mode,
    fallbackMode: params.fallbackMode ?? null,
    model: params.model,
    localModel: params.localModel ?? null,
    vramProfile: params.vramProfile,
    sampleRate: params.sampleRate,
    localFile: localFile ?? null,
    localFileStamp: localFileStamp ?? null,
    prompt: spec.caption,
    lyrics: spec.lyrics ?? null,
    instrumental: spec.instrumental,
    durationSec: Number(spec.duration.toFixed(3)),
  });
}

export async function renderMusic(
  ctx: WorkerContext, mode: MusicMode, spec: MusicSpec, output: string, options: { fresh?: boolean } = {},
) {
  const params = ctx.config.minimax.music;
  if (mode === 'local_file') {
    if (!params.localFile) throw new WorkflowError('TOOL_NOT_CONFIGURED', 'Set minimax.music.localFile');
    copyFileSync(interpolate(params.localFile, {}), output);
    return;
  }
  if (mode === 'local_comfyui' || mode === 'local_diffusers') {
    const fields = {
      prompt: spec.caption,
      // Local adapters require a non-empty flag value; the bundled ComfyUI workflow uses this placeholder.
      lyrics: spec.lyrics ?? MUSIC_INSTRUMENTAL_PLACEHOLDER,
      output,
      model: params.localModel ?? params.model,
      vramProfile: params.vramProfile,
    };
    const comfyFields: Record<string, string> = mode === 'local_comfyui' ? {
      duration: String(spec.duration),
      ffmpeg: interpolate(ctx.config.tools.ffmpeg, {}),
    } : {};
    await ctx.media.adapter(mode, { ...fields, ...comfyFields }, ctx.store.root);
    return;
  }
  if (mode === 'local_sglang') {
    if (!params.sglangUrl) throw new WorkflowError('TOOL_NOT_CONFIGURED', 'Set minimax.music.sglangUrl');
    const url = new URL(params.sglangUrl);
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
      throw new WorkflowError('INVALID_CONFIG', 'Local SGLang music URL must target loopback');
    }
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: params.localModel ?? params.model, input: spec.caption, response_format: 'wav' }),
      redirect: 'error', signal: AbortSignal.timeout(600000),
    });
    if (!response.ok) throw new Error('SGLang music HTTP ' + response.status);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(output, Buffer.from(await response.arrayBuffer()));
    return;
  }
  if (ctx.store.dirty(ctx.state).dirty) throw new WorkflowError('HUMAN_DOC_EDIT_DETECTED', 'Sync script.md before music generation');
  const receipt = ctx.store.path(relativeAudio(ctx, 'bgm-receipt.json'));
  if (options.fresh || !existsSync(receipt)) {
    rmSync(receipt, { force: true });
    writeJson(receipt, await ctx.provider.http.music({
      prompt: spec.caption,
      ...(spec.instrumental ? {} : { lyrics: spec.lyrics }),
      is_instrumental: spec.instrumental,
    }));
  }
  await ctx.provider.http.saveAudio(readJson(receipt), output);
}

export function localMusicMode(ctx: WorkerContext) {
  const { mode, fallbackMode, localModel } = ctx.config.minimax.music;
  const local = mode === 'api' ? fallbackMode : mode;
  if (ctx.config.generationMode === 'host' && local && local !== 'local_file' &&
      localModel?.toLowerCase() !== 'minimaxai/minimax-music3') return undefined;
  if (local === 'local_comfyui' || local === 'local_diffusers') return ctx.config.tools[local] ? local : undefined;
  return local;
}

export function canRunLocalMusic(ctx: WorkerContext) {
  return Boolean(localMusicMode(ctx)) || existsSync(ctx.store.path(relativeAudio(ctx, 'bgm.wav')));
}

export async function buildMusic(ctx: WorkerContext, imported?: string) {
  const tracks = ctx.script.post_production.audio_tracks.filter(track => track.kind === 'bgm');
  const spec = musicSpec(ctx);
  if (spec) {
    const config = ctx.config.minimax.music;
    const output = ctx.store.path(relativeAudio(ctx, 'bgm.wav'));
    const metaPath = ctx.store.path(relativeAudio(ctx, 'bgm-request.json'));
    mkdirSync(dirname(output), { recursive: true });
    if (imported) {
      const source = ctx.store.path(imported);
      if (source !== output) await ctx.media.ffmpegOutput(['-i', source, '-vn', '-ar', '48000'], output);
      if (!(await ctx.media.probe(output)).hasAudio) throw new WorkflowError('INVALID_MEDIA', imported);
      // An external import is not the output of the current request fingerprint.
      if (existsSync(metaPath)) rmSync(metaPath, { force: true });
    } else {
      const meta = existsSync(metaPath) ? readJson<Record<string, unknown>>(metaPath) : undefined;
      const fingerprint = musicFingerprint(ctx, spec);
      const stale = existsSync(output) && typeof meta?.fingerprint === 'string' && meta.fingerprint !== fingerprint;
      if (!existsSync(output) || stale) {
        if (ctx.config.generationMode === 'host') {
          const mode = localMusicMode(ctx);
          if (!mode) throw new WorkflowError('HOST_MEDIA_REQUIRED', 'Import a music track or configure a local provider');
          await renderMusic(ctx, mode, spec, output, { fresh: stale });
        } else {
          try {
            await renderMusic(ctx, config.mode, spec, output, { fresh: stale });
          } catch (error) {
            if (config.mode !== 'api' || !config.fallbackMode ||
                (error instanceof WorkflowError && error.code === 'HUMAN_DOC_EDIT_DETECTED')) throw error;
            await renderMusic(ctx, config.fallbackMode, spec, output, { fresh: stale });
          }
        }
        writeJson(metaPath, musicMeta(ctx, spec, fingerprint));
      } else if (!meta || typeof meta.fingerprint !== 'string') {
        // Legacy bgm.wav without a request sidecar: reuse the audio and backfill its fingerprint.
        writeJson(metaPath, musicMeta(ctx, spec, fingerprint));
      }
    }
    ctx.media.assertOutput(output);
    ctx.state.audio.bgm = register(ctx, 'bgm', output, 'music');
    const mix = ctx.store.path(relativeAudio(ctx, 'mix.wav'));
    type Cue = (typeof tracks)[number]['cues'][number];
    let offset = 0;
    const timeline = new Map(ctx.script.shots.map(shot => {
      const range = ctx.state.shots[shot.shot_id].range!;
      const value = { shot, range, offset };
      offset += range.out - range.in;
      return [shot.shot_id, value] as const;
    }));
    const cues = tracks.flatMap(track => track.cues.flatMap((cue: Cue) => {
      const clip = timeline.get(cue.shot_id);
      if (!clip || cue.action === 'hit') return [];
      const beat = clip.shot.beats.find(item => item.beat_id === cue.beat_id);
      const start = Math.max(clip.offset + (beat?.start_sec ?? 0) + (cue.offset_sec ?? 0) - clip.range.in, clip.offset);
      const end = Math.min(offset, start + (cue.duration_sec ?? (cue.action === 'exit' ? offset : 1)));
      return end > start ? [{ action: cue.action, start, end }] : [];
    }));
    await ctx.media.mixAudio(ctx.store.path(ctx.state.audio.dialogue!), output, mix,
      ctx.script.post_production.master.loudness_target_lufs, cues);
    ctx.state.audio.mix = register(ctx, 'mix', mix, 'other');
  } else {
    ctx.state.audio.mix = ctx.state.audio.dialogue;
  }
  ctx.state.stage = 'asr';
}

function subtitleModes(ctx: WorkerContext) {
  const subtitles = ctx.script.post_production.subtitles;
  const hasDialogue = ctx.script.shots.some(shot => shot.audio.mode === 'native_speech' || dialogue(shot).length);
  const active = subtitles.enabled && subtitles.engine !== 'none' && hasDialogue;
  const useTts = subtitles.engine === 'tts_timestamps' && Boolean(ctx.state.audio.ttsSubtitles?.length) &&
    ctx.script.shots.every(shot => shot.audio.mode !== 'native_speech');
  return { active, useTts };
}

export function needsTranscription(ctx: WorkerContext) {
  const { active, useTts } = subtitleModes(ctx);
  return active && !useTts && !existsSync(ctx.store.path(relativeAudio(ctx, 'subtitles.json')));
}

const timedTranscript = z.object({
  segments: z.array(z.object({
    start_sec: z.number().finite().nonnegative(),
    end_sec: z.number().finite().positive(),
    text: z.string().trim().min(1),
  }).passthrough().refine(segment => segment.end_sec > segment.start_sec, 'Subtitle end must follow its start')).min(1),
}).passthrough();

export async function alignSubtitles(ctx: WorkerContext, imported?: string) {
  const { active, useTts } = subtitleModes(ctx);
  if (active) {
    const output = ctx.store.path(relativeAudio(ctx, 'subtitles.json'));
    if (useTts) {
      writeJson(output, {
        format: 'tts_timestamps',
        tracks: readJson(ctx.store.path(relativeAudio(ctx, 'tts-timeline.json'))),
      });
    } else if (imported) {
      const data = timedTranscript.safeParse(readJson(ctx.store.path(imported)));
      if (!data.success) throw new WorkflowError('INVALID_MEDIA', 'Supply timed JSON segments with start_sec, end_sec and text');
      writeJson(output, data.data);
    } else if (!existsSync(output)) {
      if (ctx.config.generationMode === 'host') throw new WorkflowError('HOST_MEDIA_REQUIRED', 'Import a timed transcript');
      const prepared = ctx.store.path(relativeAudio(ctx, 'asr-input.wav'));
      await ctx.media.prepForAsr(ctx.store.path(ctx.state.audio.dialogue!), prepared);
      if (ctx.store.dirty(ctx.state).dirty) throw new WorkflowError('HUMAN_DOC_EDIT_DETECTED', 'Sync script.md before transcription');
      writeJson(output, await ctx.provider.http.asr(prepared));
    }
    ctx.state.audio.subtitles = register(ctx, 'subtitles', output, 'subtitle');
  }
  const audioRel = ctx.state.audio.mix ?? ctx.state.audio.dialogue;
  const hasAudioReviewable = Boolean(audioRel || ctx.state.audio.subtitles);
  if (hasAudioReviewable) {
    let videoPath: string | undefined;
    let videoRef: string | undefined;
    if (audioRel && existsSync(ctx.store.path(audioRel))) {
      const outRel = 'assets/auditions/audio-review-r' + ctx.state.revision + '-s' + ctx.state.serial + '.mp4';
      const outAbs = ctx.store.path(outRel);
      await ctx.media.buildAuditionClip(ctx.store.path(audioRel), outAbs);
      videoPath = outRel;
      if (ctx.config.generationMode === 'platform' && ctx.provider.http.hasCredentials()) {
        videoRef = await ctx.provider.http.upload(outAbs, 'video_understanding', ctx.store.path('ledger/files-cache.json'));
      }
    }
    ctx.state.audioReviewMedia = { ...(videoPath ? { videoPath } : {}), ...(videoRef ? { videoRef } : {}) };
    ctx.state.audioReview = undefined;
    ctx.state.stage = 'audio_review';
  } else {
    ctx.state.audioReviewMedia = undefined;
    ctx.state.stage = 'master_composition';
  }
}

