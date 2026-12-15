import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { interpolate } from '../cli/exec-runner.js';
import type { Shot } from '../schemas/script.js';
import { checkedSpeechLines } from '../guards/narration.js';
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

export async function buildDialogue(ctx: WorkerContext, imported?: Map<string, { localPath: string; subtitlesPath?: string; voiceId?: string }>) {
  const requests = dialogueRequests(ctx);
  if (ctx.config.generationMode === 'host') {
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
  const subtitleTimeline: { localPath: string; offset: number; start: number; end: number }[] = [];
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
        if (ctx.config.generationMode === 'host') {
          const source = imported?.get(prefix);
          if (!source) throw new WorkflowError('HOST_MEDIA_REQUIRED', prefix);
          const sourcePath = ctx.store.path(source.localPath);
          if (sourcePath !== output) await ctx.media.ffmpegOutput(['-i', sourcePath, '-vn', '-ar', '32000', '-ac', '1'], output);
          if (source.subtitlesPath) subtitle = readJson(ctx.store.path(source.subtitlesPath));
        } else {
          if (!existsSync(receipt)) {
            if (ctx.store.dirty(ctx.state).dirty) throw new WorkflowError('HUMAN_DOC_EDIT_DETECTED', 'Sync script.md before speech synthesis');
            const { text, voice_setting } = byId.get(prefix)!;
            const result = await ctx.provider.speech({
              text, voice_setting,
              audio_setting: { format: 'wav', sample_rate: 32000, channel: 1 },
            });
            const data = result.data ? record(result.data) : result;
            mkdirSync(dirname(receipt), { recursive: true });
            writeJson(receipt, data);
          }
          const data = readJson<Record<string, unknown>>(receipt);
          if (!existsSync(output)) await ctx.provider.http.saveAudio(data, output);
          subtitle = data.subtitle_file ?? data.subtitles;
        }
        const clip = await ctx.media.probe(output);
        if (!clip.hasAudio || !(clip.duration > 0)) throw new WorkflowError('INVALID_MEDIA', prefix);
        register(ctx, prefix, output, 'voiceover');
        const timing = typeof line.timing === 'object' ? line.timing.start_sec :
          typeof line.timing === 'string' ? Number(line.timing.match(/^[\s]*([\d.]+)/)?.[1]) : undefined;
        const offset = Math.max(nextOffset, timing ?? beat.start_sec ?? 0);
        nextOffset = offset + clip.duration;
        clips.push({ path: output, offset });
        if (subtitle !== undefined) {
          const subtitlePath = ctx.store.path(relativeAudio(ctx, prefix + '.subtitles.json'));
          if (ctx.config.generationMode === 'platform' && typeof subtitle === 'string' && /^https?:\/\//i.test(subtitle)) {
            if (!existsSync(subtitlePath)) await ctx.provider.http.download(subtitle, subtitlePath);
          } else {
            writeJson(subtitlePath, subtitle);
          }
          const registered = register(ctx, prefix + '-subtitles', subtitlePath, 'subtitle');
          subtitlePaths.push(registered);
          subtitleTimeline.push({ localPath: registered, offset: timelineOffset + offset - range.in, start: timelineOffset, end: timelineOffset + duration });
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

export async function renderMusic(ctx: WorkerContext, mode: MusicMode, prompt: string, output: string) {
  const params = ctx.config.minimax.music;
  if (mode === 'local_file') {
    if (!params.localFile) throw new WorkflowError('TOOL_NOT_CONFIGURED', 'Set minimax.music.localFile');
    copyFileSync(interpolate(params.localFile, {}), output);
    return;
  }
  if (mode === 'local_comfyui' || mode === 'local_diffusers') {
    const fields = { prompt, output, model: params.localModel ?? params.model, vramProfile: params.vramProfile };
    const comfyFields: Record<string, string> = mode === 'local_comfyui' ? {
      duration: String(ctx.script.shots.reduce((total, shot) => {
        const range = ctx.state.shots[shot.shot_id].range!;
        return total + range.out - range.in;
      }, 0)),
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
      body: JSON.stringify({ model: params.localModel ?? params.model, input: prompt, response_format: 'wav' }),
      redirect: 'error', signal: AbortSignal.timeout(600000),
    });
    if (!response.ok) throw new Error('SGLang music HTTP ' + response.status);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(output, Buffer.from(await response.arrayBuffer()));
    return;
  }
  if (ctx.store.dirty(ctx.state).dirty) throw new WorkflowError('HUMAN_DOC_EDIT_DETECTED', 'Sync script.md before music generation');
  const receipt = ctx.store.path(relativeAudio(ctx, 'bgm-receipt.json'));
  if (!existsSync(receipt)) writeJson(receipt, await ctx.provider.http.music({ prompt }));
  await ctx.provider.http.saveAudio(readJson(receipt), output);
}

export function musicPrompt(ctx: WorkerContext) {
  const tracks = ctx.script.post_production.audio_tracks.filter(track => track.kind === 'bgm');
  if (!tracks.length && ctx.script.global.audio_strategy !== 'music_only') return undefined;
  return tracks.map(track => [track.style, track.description].filter(Boolean).join(' ')).join('\n') ||
    'Instrumental score for ' + ctx.script.global.title + '. ' + ctx.script.global.style_bible;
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
  const prompt = musicPrompt(ctx);
  if (prompt) {
    const config = ctx.config.minimax.music;
    const output = ctx.store.path(relativeAudio(ctx, 'bgm.wav'));
    mkdirSync(dirname(output), { recursive: true });
    if (imported) {
      const source = ctx.store.path(imported);
      if (source !== output) await ctx.media.ffmpegOutput(['-i', source, '-vn', '-ar', '48000'], output);
      if (!(await ctx.media.probe(output)).hasAudio) throw new WorkflowError('INVALID_MEDIA', imported);
    } else if (!existsSync(output) && ctx.config.generationMode === 'host') {
      const mode = localMusicMode(ctx);
      if (!mode) throw new WorkflowError('HOST_MEDIA_REQUIRED', 'Import a music track or configure a local provider');
      await renderMusic(ctx, mode, prompt, output);
    } else if (!existsSync(output)) {
      try {
        await renderMusic(ctx, config.mode, prompt, output);
      } catch (error) {
        if (config.mode !== 'api' || !config.fallbackMode ||
            (error instanceof WorkflowError && error.code === 'HUMAN_DOC_EDIT_DETECTED')) throw error;
        await renderMusic(ctx, config.fallbackMode, prompt, output);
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
  ctx.state.stage = 'master_composition';
}

