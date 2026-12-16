import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { openAsBlob } from 'node:fs';
import { basename, extname } from 'node:path';
import { stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { readJson, writeJson, WorkflowError } from '../storage/fs-store.js';
import type { Providers } from '../schemas/providers.js';
import { imageRequestSchema, r2vaReferenceIssues, validateVideoSpec } from '../schemas/script.js';
import { musicRequestIssues } from '../guards/music.js';

export type FilePurpose = 'video_generation_input' | 'image_generation_input' | 'video_understanding' | 'voice_clone' | 'prompt_audio';
type Json = Record<string, unknown>;
export type Fetcher = typeof fetch;
export type VideoRole = 'first_frame' | 'last_frame' | 'reference_image' | 'reference_video' | 'reference_audio';
export type VideoContent = { type: 'text'; text: string } | {
  type: 'image_url' | 'video_url' | 'audio_url';
  role: VideoRole;
  image_url?: { url: string };
  video_url?: { url: string };
  audio_url?: { url: string };
};
export interface VideoPayload {
  model: string; duration: number; resolution: string; ratio?: string;
  content: VideoContent[]; generate_audio?: boolean;
  extra?: { prompt_expansion_mode?: 'disabled' | 'balanced' | 'quality' };
}

const mb = 1024 * 1024;
const images = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'];
const videos = ['.mp4', '.mov'];
const audio = ['.wav', '.mp3'];
export const filesTtlMs = 6 * 24 * 60 * 60 * 1000;
type CachedFile = { id: string; uploadedAt: number };
type Cache = Record<string, CachedFile>;

export async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function record(value: unknown): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a JSON object from MiniMax');
  }
  return value as Json;
}

export function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Missing MiniMax result field: ' + field);
  return value;
}

export class MiniMaxHttp {
  constructor(
    readonly config: Providers['minimax'],
    private readonly fetcher: Fetcher = fetch,
    private readonly now: () => number = Date.now,
    private readonly key: () => string | undefined = () => process.env[config.apiKeyEnv],
  ) {}

  hasCredentials(): boolean {
    return Boolean(this.key()?.trim());
  }

  private async request(path: string, body?: Json | FormData, timeout = 120000): Promise<Json> {
    const key = this.key();
    if (!key) throw new WorkflowError('PROVIDER_REJECTED', 'Missing MiniMax credential in ' + this.config.apiKeyEnv);
    const response = await this.fetcher(this.config.baseUrl.replace(/\/+$/, '') + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        ...(body !== undefined && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
      body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const code = [400, 401, 403, 404, 413, 415, 422, 429].includes(response.status) ? 'PROVIDER_REJECTED' : 'PROVIDER_AMBIGUOUS';
      throw new WorkflowError(code, 'MiniMax HTTP ' + response.status + ' for ' + path);
    }
    const result = record(await response.json());
    const base = result.base_resp === undefined ? undefined : record(result.base_resp);
    if (base?.status_code !== undefined && Number(base.status_code) !== 0) {
      const code = [1001, 1002, 1039, 1042].includes(Number(base.status_code)) ? 'PROVIDER_AMBIGUOUS' : 'PROVIDER_REJECTED';
      throw new WorkflowError(code, 'MiniMax status ' + String(base.status_code) + ' ' + String(base.status_msg ?? ''));
    }
    return result;
  }

  async upload(path: string, purpose: FilePurpose, cachePath?: string): Promise<string> {
    const extension = extname(path).toLowerCase();
    let limit = 0;
    if (purpose === 'video_generation_input') {
      limit = images.includes(extension) ? 30 : videos.includes(extension) ? 50 : audio.includes(extension) ? 15 : 0;
    } else if (purpose === 'image_generation_input') {
      limit = images.includes(extension) ? 64 : 0;
    } else if (purpose === 'video_understanding') {
      limit = ['.mp4', '.avi', '.mov', '.mkv'].includes(extension) ? 512 : 0;
    } else {
      limit = ['.mp3', '.m4a', '.wav'].includes(extension) ? 512 : 0;
    }
    const info = await stat(path);
    if (!info.isFile() || info.size <= 0 || info.size > limit * mb) {
      throw new WorkflowError('INVALID_MEDIA', 'Invalid file for ' + purpose + ': ' + basename(path));
    }
    const scope = createHash('sha256').update(this.config.baseUrl + '\n' + (this.key() ?? '')).digest('hex');
    const cacheKey = scope + ':' + purpose + ':' + await fileSha256(path);
    const cache = cachePath && existsSync(cachePath) ? readJson<Cache>(cachePath) : {};
    const cached = cache[cacheKey];
    if (cached && this.now() >= cached.uploadedAt && this.now() - cached.uploadedAt < filesTtlMs) {
      return 'mm_file://' + cached.id;
    }
    const form = new FormData();
    form.set('purpose', purpose);
    form.set('file', await openAsBlob(path), basename(path));
    const body = await this.request('/v1/files/upload', form);
    const id = body.file_id ?? (body.file ? record(body.file).file_id : undefined);
    if (!(typeof id === 'number' && Number.isSafeInteger(id)) && !(typeof id === 'string' && /^[\w-]+$/.test(id))) {
      throw new Error('Invalid MiniMax file ID');
    }
    if (cachePath) {
      const current = existsSync(cachePath) ? readJson<Cache>(cachePath) : {};
      current[cacheKey] = { id: String(id), uploadedAt: this.now() };
      writeJson(cachePath, current);
    }
    return 'mm_file://' + id;
  }

  video(input: VideoPayload) {
    const content = input.content;
    const counts = new Map<VideoRole, number>();
    let texts = 0;
    const expectedTypes: Record<VideoRole, 'image_url' | 'video_url' | 'audio_url'> = {
      first_frame: 'image_url', last_frame: 'image_url', reference_image: 'image_url',
      reference_video: 'video_url', reference_audio: 'audio_url',
    };
    const invalid = (message: string) => new WorkflowError('INVALID_VIDEO_PAYLOAD', message);
    for (const item of content) {
      if (item.type === 'text') {
        if (typeof item.text !== 'string' || !item.text.trim()) throw invalid('Text content is empty');
        texts++;
      } else {
        const expected = expectedTypes[item.role];
        const url = expected && item[expected]?.url;
        if (item.type !== expected || typeof url !== 'string' || !/^(https?:\/\/|mm_file:\/\/|data:)/i.test(url)) throw invalid('Invalid reference content');
        counts.set(item.role, (counts.get(item.role) ?? 0) + 1);
      }
    }
    const first = counts.get('first_frame') ?? 0;
    const last = counts.get('last_frame') ?? 0;
    const hasFrames = first > 0 || last > 0;
    const hasRefs = [...counts.keys()].some(role => role.startsWith('reference_'));
    const refIssues = r2vaReferenceIssues({
      image: counts.get('reference_image') ?? 0,
      video: counts.get('reference_video') ?? 0,
      audio: counts.get('reference_audio') ?? 0,
    });
    const issues: string[] = [];
    if (texts !== 1) issues.push('exactly one non-empty text item is required');
    if (first > 1 || last > 1) issues.push('at most one first_frame and one last_frame are allowed');
    if (hasFrames && hasRefs) issues.push('first/last frames must never be mixed with reference_* media');
    if (input.generate_audio !== undefined && typeof input.generate_audio !== 'boolean') issues.push('generate_audio must be a boolean');
    issues.push(...refIssues);
    if (issues.length) throw invalid(issues.join('; '));
    const mode = hasRefs ? 'r2va' : first && last ? 'i2va_first_last' : first ? 'i2va_first' : last ? 'i2va_last' : 't2va';
    const ratio = input.ratio ?? (mode === 't2va' ? undefined : 'adaptive');
    if (!ratio || (hasFrames && ratio !== 'adaptive')) throw invalid('Select an explicit t2va ratio or adaptive for first/last frames');
    validateVideoSpec({ ...input, ratio, mode });
    const payload = { generate_audio: true, ...input, ratio };
    if (Buffer.byteLength(JSON.stringify(payload)) > 64 * mb) throw invalid('Request exceeds 64 MiB');
    return this.request('/v2/video_generation', payload);
  }

  queryVideo(taskId: string) {
    return this.request('/v2/query/video_generation/' + encodeURIComponent(taskId));
  }

  listVideos(query: Record<string, string> = {}) {
    const params = new URLSearchParams(query);
    return this.request('/v2/list/video_generation' + (params.size ? '?' + params : ''));
  }

  contextIR(input: Json) {
    return this.request('/v2/h3_context_ir', input);
  }

  regenerate(input: { source_task_id: string; base_video?: never } | { base_video: string; source_task_id?: never }) {
    if (Boolean(input.source_task_id) === Boolean(input.base_video)) {
      throw new WorkflowError('INVALID_INPUT', 'Provide one source_task_id or base_video');
    }
    return this.request('/v2/video_regeneration', input);
  }

  image(input: Json) {
    const parsed = imageRequestSchema.parse(input);
    const references = parsed.reference_image ? [parsed.reference_image].flat() : [];
    if (!references.length) {
      // Official H3 Image text-to-image runs with prompt expansion disabled unless explicitly enabled.
      return this.request('/v1/images/generations', { ...parsed, disable_prompt_enhanced: parsed.disable_prompt_enhanced ?? true }, this.config.image.timeoutMs);
    }
    // Cloud image edits always expand prompts; the switch is not sent.
    const { disable_prompt_enhanced: _enhancement, ...edit } = parsed;
    return this.request('/v1/images/edits', { ...edit, reference_image: references }, this.config.image.timeoutMs);
  }

  imageContextIR(input: Json) {
    return this.request('/v1/images/context_ir', input);
  }

  speech(input: Json) {
    const subtitleEnable = typeof input.subtitle_enable === 'boolean' ? input.subtitle_enable : this.config.speech.subtitleEnable;
    const subtitleType = typeof input.subtitle_type === 'string' ? input.subtitle_type : this.config.speech.subtitleType;
    const payload: Json = {
      model: this.config.speech.defaultModel,
      stream: false,
      output_format: 'hex',
      ...input,
      subtitle_enable: subtitleEnable,
    };
    if (subtitleEnable) payload.subtitle_type = subtitleType;
    else delete payload.subtitle_type;
    return this.request('/v1/t2a_v2', payload);
  }

  music(input: Json) {
    const instrumental = typeof input.is_instrumental === 'boolean' ? input.is_instrumental : this.config.music.isInstrumental;
    const overrides = input.audio_setting && typeof input.audio_setting === 'object' && !Array.isArray(input.audio_setting)
      ? input.audio_setting as Json : {};
    const payload: Json = {
      model: this.config.music.model,
      output_format: 'hex',
      ...input,
      is_instrumental: instrumental,
      audio_setting: {
        sample_rate: this.config.music.sampleRate,
        bitrate: 256000,
        format: 'wav',
        ...overrides,
      },
    };
    // Official default is false; this workflow defaults to instrumental and always sends the effective flag.
    if (instrumental) delete payload.lyrics;
    const issues = musicRequestIssues({
      model: typeof payload.model === 'string' ? payload.model : undefined,
      prompt: typeof payload.prompt === 'string' ? payload.prompt : undefined,
      lyrics: typeof payload.lyrics === 'string' ? payload.lyrics : undefined,
      instrumental,
    });
    if (issues.length) throw new WorkflowError('INVALID_MUSIC_REQUEST', issues.join('; '));
    return this.request('/v1/music_generation', payload);
  }

  async asr(path: string) {
    const info = await stat(path);
    if (!info.isFile() || !info.size || info.size > 50 * mb || !audio.includes(extname(path).toLowerCase())) {
      throw new WorkflowError('INVALID_MEDIA', 'ASR needs a nonempty WAV or MP3 up to 50 MiB');
    }
    const form = new FormData();
    form.set('file', await openAsBlob(path), basename(path));
    form.set('model', this.config.asr.model);
    form.set('response_format', 'verbose_json');
    form.set('timestamp_level', 'word');
    form.set('diarization', 'true');
    return this.request('/v1/speech_to_text', form, 600000);
  }

  async download(url: string, output: string): Promise<void> {
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('Invalid MiniMax download URL');
    const response = await this.fetcher(url, { signal: AbortSignal.timeout(240000) });
    if (!response.ok || !response.body) throw new Error('MiniMax download failed: ' + response.status);
    const { Readable } = await import('node:stream');
    const { pipeline } = await import('node:stream/promises');
    const { createWriteStream } = await import('node:fs');
    const { rename, rm } = await import('node:fs/promises');
    const { randomUUID } = await import('node:crypto');
    const temporary = output + '.' + randomUUID() + '.tmp';
    try {
      await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(temporary, { flags: 'wx' }));
      if (!(await stat(temporary)).size) throw new Error('Empty MiniMax download');
      await rename(temporary, output);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async saveAudio(result: Json, output: string): Promise<void> {
    const data = result.data ? record(result.data) : result;
    const audioValue = requiredString(data.audio ?? data.audio_url, 'audio');
    if (/^https?:\/\//i.test(audioValue)) return this.download(audioValue, output);
    if (!/^(?:[\da-f]{2})+$/i.test(audioValue)) throw new Error('Invalid MiniMax audio hex');
    await writeFile(output, Buffer.from(audioValue, 'hex'));
  }
}

