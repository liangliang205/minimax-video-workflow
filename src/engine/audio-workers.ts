import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { interpolate } from '../cli/exec-runner.js';
import type { Shot } from '../schemas/script.js';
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

export async function buildDialogue(ctx: WorkerContext) {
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
        const voiceMatch = ctx.script.anchors.entities.find(item => item.kind === 'voice' &&
          (item.anchor_id === line.speaker_anchor_id || item.name === line.speaker));
        const anchor = voiceMatch?.anchor_id ?? shot.audio.speaker_voice_anchor_id ?? line.speaker;
        const voice = ctx.state.voices[anchor];
        if (!voice) throw new WorkflowError('VOICE_ANCHOR_REQUIRED', anchor + ' in ' + shot.shot_id);
        const voiceSpec = ctx.script.anchors.entities.find(item => item.anchor_id === anchor)?.voice_spec;
        const prefix = 'tts-' + shot.shot_id + '-' + (index + 1);
        const output = ctx.store.path(relativeAudio(ctx, prefix + '.wav'));
        const receipt = ctx.store.path(relativeAudio(ctx, prefix + '.json'));
        if (!existsSync(receipt)) {
          if (ctx.store.dirty(ctx.state).dirty) throw new WorkflowError('HUMAN_DOC_EDIT_DETECTED', 'Sync script.md before speech synthesis');
          const result = await ctx.provider.speech({
            text: line.text,
            voice_setting: { voice_id: voice, speed: voiceSpec?.speed ?? 1, emotion: voiceSpec?.emotion },
            audio_setting: { format: 'wav', sample_rate: 32000, channel: 1 },
          });
          const data = result.data ? record(result.data) : result;
          mkdirSync(dirname(receipt), { recursive: true });
          writeJson(receipt, data);
        }
        const data = readJson<Record<string, unknown>>(receipt);
        if (!existsSync(output)) await ctx.provider.http.saveAudio(data, output);
        register(ctx, prefix, output, 'voiceover');
        const clip = await ctx.media.probe(output);
        const timing = typeof line.timing === 'object' ? line.timing.start_sec :
          typeof line.timing === 'string' ? Number(line.timing.match(/^[\s]*([\d.]+)/)?.[1]) : undefined;
        const offset = Math.max(nextOffset, timing ?? beat.start_sec ?? 0);
        nextOffset = offset + clip.duration;
        clips.push({ path: output, offset });
        const subtitle = data.subtitle_file ?? data.subtitles;
        if (subtitle !== undefined) {
          const subtitlePath = ctx.store.path(relativeAudio(ctx, prefix + '.subtitles.json'));
          if (typeof subtitle === 'string' && /^https?:\/\//i.test(subtitle)) {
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

export async function buildMusic(ctx: WorkerContext) {
  const tracks = ctx.script.post_production.audio_tracks.filter(track => track.kind === 'bgm');
  if (tracks.length || ctx.script.global.audio_strategy === 'music_only') {
    const config = ctx.config.minimax.music;
    const prompt = tracks.map(track => [track.style, track.description].filter(Boolean).join(' ')).join('\n') ||
      'Instrumental score for ' + ctx.script.global.title + '. ' + ctx.script.global.style_bible;
    const output = ctx.store.path(relativeAudio(ctx, 'bgm.wav'));
    mkdirSync(dirname(output), { recursive: true });
    if (!existsSync(output)) {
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

export async function alignSubtitles(ctx: WorkerContext) {
  const subtitles = ctx.script.post_production.subtitles;
  const hasDialogue = ctx.script.shots.some(shot => shot.audio.mode === 'native_speech' || dialogue(shot).length);
  if (subtitles.enabled && subtitles.engine !== 'none' && hasDialogue) {
    const output = ctx.store.path(relativeAudio(ctx, 'subtitles.json'));
    if (subtitles.engine === 'tts_timestamps' && ctx.state.audio.ttsSubtitles?.length &&
        ctx.script.shots.every(shot => shot.audio.mode !== 'native_speech')) {
      writeJson(output, {
        format: 'tts_timestamps',
        tracks: readJson(ctx.store.path(relativeAudio(ctx, 'tts-timeline.json'))),
      });
    } else if (!existsSync(output)) {
      const prepared = ctx.store.path(relativeAudio(ctx, 'asr-input.wav'));
      await ctx.media.prepForAsr(ctx.store.path(ctx.state.audio.dialogue!), prepared);
      if (ctx.store.dirty(ctx.state).dirty) throw new WorkflowError('HUMAN_DOC_EDIT_DETECTED', 'Sync script.md before transcription');
      writeJson(output, await ctx.provider.http.asr(prepared));
    }
    ctx.state.audio.subtitles = register(ctx, 'subtitles', output, 'subtitle');
  }
  ctx.state.stage = 'master_composition';
}

