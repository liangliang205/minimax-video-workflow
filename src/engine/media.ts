import { mkdirSync, statSync, existsSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { execute, interpolate, type Executor } from '../cli/exec-runner.js';
import type { Providers } from '../schemas/providers.js';
import { packageRoot } from '../config/resolve-config.js';
import { WorkflowError } from '../storage/fs-store.js';
import type { VideoRole } from '../minimax/http-client.js';

interface Stream {
  codec_type: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
  duration?: string;
}

const mib = 1024 * 1024;

export class MediaTools {
  constructor(private readonly tools: Providers['tools'], private readonly exec: Executor = execute) {}

  private command(name: 'ffmpeg' | 'ffprobe', args: string[]) {
    return this.exec(interpolate(this.tools[name], {}), args, { timeout: 300000 });
  }

  async probe(path: string) {
    const { stdout } = await this.command('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path]);
    const { format, streams } = JSON.parse(stdout) as { format?: { duration?: string }; streams: Stream[] };
    const video = streams.find(stream => stream.codec_type === 'video');
    const audio = streams.find(stream => stream.codec_type === 'audio');
    const [fpsNumerator, fpsDenominator = 1] = (video?.avg_frame_rate ?? video?.r_frame_rate ?? '0').split('/').map(Number);
    return {
      duration: Number(format?.duration ?? video?.duration ?? audio?.duration ?? 0),
      width: video?.width ?? 0,
      height: video?.height ?? 0,
      fps: fpsDenominator ? fpsNumerator / fpsDenominator : 0,
      codec: video?.codec_name,
      hasAudio: Boolean(audio),
      audioCodec: audio?.codec_name,
      sampleRate: Number(audio?.sample_rate ?? 0),
      channels: audio?.channels ?? 0,
    };
  }

  async probeFrames(path: string): Promise<number[]> {
    const { stdout } = await this.command('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-show_frames',
      '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', path,
    ]);
    const { frames } = JSON.parse(stdout) as { frames: { best_effort_timestamp_time?: string }[] };
    const times = frames.map(frame => Number(frame.best_effort_timestamp_time));
    if (!times.length || times.some(time => !Number.isFinite(time))) {
      throw new WorkflowError('INVALID_MEDIA', 'Video has no complete frame timestamps');
    }
    return times.map(time => time - times[0]);
  }

  private async extractFrame(path: string, index: number, output: string) {
    mkdirSync(dirname(output), { recursive: true });
    await this.command('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', path,
      '-vf', 'select=eq(n\\,' + index + ')', '-frames:v', '1', '-threads', '1', '-update', '1', output]);
    this.assertOutput(output);
  }

  async extractTail(path: string, output: string, out?: number, start = 0) {
    const times = await this.probeFrames(path);
    const index = out === undefined ? times.length - 1 : times.findLastIndex(time => time < out);
    if (index < 0 || times[index] < start) throw new WorkflowError('INVALID_MEDIA', 'Approved range has no decoded frame');
    await this.extractFrame(path, index, output);
    return output;
  }

  async extractReviewFrames(path: string, outputDir: string): Promise<string[]> {
    const times = await this.probeFrames(path);
    const end = times.at(-1)!;
    const outputs: string[] = [];
    for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
      const index = times.findLastIndex(time => time <= end * fraction);
      const output = join(outputDir, 'frame-' + (outputs.length + 1) + '.png');
      await this.extractFrame(path, index, output);
      outputs.push(output);
    }
    return outputs;
  }

  async prepForAsr(path: string, output: string) {
    const probe = await this.probe(path);
    if (!probe.hasAudio || probe.duration <= 0 || probe.duration > 500) {
      throw new WorkflowError('INVALID_MEDIA', 'ASR needs a dialogue track longer than 0s and at most 500s');
    }
    await this.ffmpegOutput(['-i', path, '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le'], output);
    if (statSync(output).size > 50 * mib) throw new WorkflowError('INVALID_MEDIA', 'ASR file exceeds 50 MiB');
    return output;
  }

  extractAudio(path: string, output: string, start = 0, end?: number) {
    return this.ffmpegOutput(['-ss', String(start), '-i', path, ...(end === undefined ? [] : ['-t', String(end - start)]),
      '-vn', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le'], output);
  }

  silence(seconds: number, output: string) {
    return this.ffmpegOutput(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', String(seconds)], output);
  }

  trim(path: string, start: number, end: number, output: string) {
    return this.ffmpegOutput(['-ss', String(start), '-i', path, '-t', String(end - start),
      '-c:v', 'libx264', '-c:a', 'aac', '-movflags', '+faststart'], output);
  }

  /** Build a lightweight MP4 audition/review wrapper (anchor image or dark slate + audio track) for M4 multimodal audio+visual inspection. */
  buildAuditionClip(audioPath: string, output: string, imagePath?: string) {
    if (imagePath && existsSync(imagePath)) {
      return this.ffmpegOutput([
        '-loop', '1', '-i', imagePath, '-i', audioPath,
        '-vf', 'scale=640:-2:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2',
        '-c:v', 'libx264', '-tune', 'stillimage', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart',
      ], output);
    }
    return this.ffmpegOutput([
      '-f', 'lavfi', '-i', 'color=c=0x161b26:s=640x360:r=4', '-i', audioPath,
      '-c:v', 'libx264', '-tune', 'stillimage', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart',
    ], output);
  }

  concatenateAudio(paths: string[], output: string) {
    const filters = paths.map((_, index) =>
      '[' + index + ':a]aresample=48000,aformat=channel_layouts=stereo[a' + index + ']');
    const chain = paths.map((_, index) => '[a' + index + ']').join('') + 'concat=n=' + paths.length + ':v=0:a=1[out]';
    return this.ffmpegOutput([...paths.flatMap(path => ['-i', path]), '-filter_complex', [...filters, chain].join(';'), '-map', '[out]'], output);
  }

  fitAudio(path: string, seconds: number, output: string) {
    return this.ffmpegOutput(['-i', path, '-af', 'apad', '-t', String(seconds), '-ar', '48000', '-ac', '2'], output);
  }

  mixAudio(voice: string, music: string, output: string, lufs = -14,
    cues: { action: 'enter' | 'duck' | 'mute' | 'swell' | 'exit'; start: number; end: number }[] = []) {
    const envelopes = cues.map(({ action, start, end }) => {
      const window = ":enable='between(t," + start + "," + end + ")'";
      if (action === 'enter') return 'afade=t=in:st=' + start + ':d=' + (end - start);
      if (action === 'exit') return 'afade=t=out:st=' + start + ':d=' + Math.min(1, end - start);
      return 'volume=' + (action === 'duck' ? '0.25' : action === 'mute' ? '0' : '1.5') + window;
    });
    const musicFilters = ['aformat=channel_layouts=stereo', 'volume=0.25', ...envelopes].join(',');
    return this.ffmpegOutput(['-i', voice, '-stream_loop', '-1', '-i', music, '-filter_complex',
      '[0:a]asplit[dialogue][key];[1:a]' + musicFilters + '[bed];[bed][key]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=300[duck];' +
      '[dialogue][duck]amix=inputs=2:duration=first:normalize=0,loudnorm=I=' + lufs + ':TP=-1.5:LRA=11[out]',
      '-map', '[out]', '-ar', '48000'], output);
  }

  async normalizeMaster(input: string, output: string, lufs: number) {
    const probe = await this.probe(input);
    const args = ['-i', input, '-c:v', 'copy', '-movflags', '+faststart'];
    if (probe.hasAudio) args.push('-af', 'loudnorm=I=' + lufs + ':TP=-1.5:LRA=11', '-c:a', 'aac', '-ar', '48000');
    return this.ffmpegOutput(args, output);
  }

  async ffmpegOutput(args: string[], output: string) {
    mkdirSync(dirname(output), { recursive: true });
    await this.command('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, output]);
    this.assertOutput(output);
    return output;
  }

  assertOutput(path: string) {
    if (!existsSync(path) || !statSync(path).isFile() || !statSync(path).size) {
      throw new WorkflowError('INVALID_MEDIA', 'Expected a nonempty output file: ' + path);
    }
  }

  async adapter(name: 'hyperframes' | 'vsr' | 'upscale' | 'interpolate' | 'local_comfyui' | 'local_diffusers', values: Record<string, string>, cwd: string) {
    const profile = this.tools[name];
    if (!profile) throw new WorkflowError('TOOL_NOT_CONFIGURED', 'Missing local tool configuration: ' + name);
    const fields = { ...values, projectDir: cwd, packageDir: packageRoot, node: process.execPath };
    mkdirSync(dirname(values.output), { recursive: true });
    await this.exec(interpolate(profile.executable, fields), profile.args.map(arg => interpolate(arg, fields)), { cwd, timeout: 3600000 });
    this.assertOutput(values.output);
  }

  async validateReference(path: string, role: VideoRole | 'image_edit') {
    this.assertOutput(path);
    const extension = extname(path).toLowerCase();
    const size = statSync(path).size;
    const image = ['first_frame', 'last_frame', 'reference_image', 'image_edit'].includes(role);
    const video = role === 'reference_video';
    const extensions = image ? ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'] : video ? ['.mp4', '.mov'] : ['.mp3', '.wav'];
    const limit = role === 'image_edit' ? 64 : image ? 30 : video ? 50 : 15;
    const invalid = () => new WorkflowError('INVALID_MEDIA', 'Reference violates MiniMax limits for ' + role + ': ' + path);
    if (!extensions.includes(extension) || size > limit * mib) throw invalid();
    const spec = await this.probe(path);
    if (image) {
      const min = role === 'image_edit' ? 128 : 256;
      const max = role === 'image_edit' ? 8192 : 5760;
      const ratio = role === 'image_edit' ? 4 : 2.5;
      if (Math.min(spec.width, spec.height) < min || Math.max(spec.width, spec.height) > max ||
          Math.max(spec.width / spec.height, spec.height / spec.width) > ratio) throw invalid();
    } else {
      if (spec.duration < 2 || spec.duration > 15) throw invalid();
      if (video && (!['h264', 'hevc'].includes(spec.codec ?? '') || spec.fps < 23.975 || spec.fps > 60 ||
          (spec.hasAudio && !['aac', 'mp3'].includes(spec.audioCodec ?? '')))) throw invalid();
      if (!video && !spec.hasAudio) throw invalid();
    }
    return spec;
  }
}

export function localInput(project: string, value: string): string {
  return resolve(project, value);
}

