import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { Orchestrator } from '../src/engine/orchestrator.js';
import { ProjectStore } from '../src/engine/project-store.js';
import { analyzeScriptDiff, readReleaseRecords } from '../src/engine/script-history.js';
import { scriptSchema } from '../src/schemas/script.js';
import type { Executor } from '../src/cli/exec-runner.js';
import { providersSchema } from '../src/schemas/providers.js';
import { gitCommitPaths, gitHead } from '../src/storage/git.js';
import { readJson } from '../src/storage/fs-store.js';

const roots: string[] = [];
function newRoot() {
  const root = mkdtempSync(join(tmpdir(), 'mvw-improve-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});
function put(root: string, path: string, value: string | Buffer) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
  return file;
}
interface MediaMeta { duration: number; width: number; height: number; fps: number; hasAudio: boolean; kind?: string; multiplier?: number; model?: string }
function writeMeta(file: string, meta: MediaMeta) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(meta));
}
function readMeta(file: string): MediaMeta | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<MediaMeta>;
    if (typeof parsed !== 'object' || parsed === null || typeof parsed.fps !== 'number') return undefined;
    return parsed as MediaMeta;
  } catch {
    return undefined;
  }
}

const codeShot = (id = 'c1', extra: Record<string, unknown> = {}) => ({
  shot_id: id, engine: 'hyperframes_code', timing: { duration_sec: 4 },
  code_video_spec: { visual_type: 'chart', data_payload: { labels: ['甲', '乙'], values: [2, 3] } },
  continuity: { mode: 'hard_cut' }, audio: { mode: 'silent' },
  beats: [{ beat_id: 'b1', action: '绘制柱状图' }], acceptance: ['数值正确'], ...extra,
});
const aiShot = (id = 'a1', extra: Record<string, unknown> = {}) => ({
  shot_id: id, engine: 'h3_video', timing: { duration_sec: 4 },
  video_route: { mode: 't2va' }, continuity: { mode: 'hard_cut' }, audio: { mode: 'silent' },
  beats: [{ beat_id: 'b1', action: '树影缓缓移动' }], acceptance: ['光线稳定'], ...extra,
});
function makeScript(shots: Record<string, unknown>[], styleBible = '自然光', revision = 1) {
  return {
    schema_version: 1, project_id: 'demo', revision, source: { init_mode: 'external_script' },
    global: { title: '演示', style_bible: styleBible, audio_strategy: 'hybrid' }, shots,
  };
}
const projectBase = { project_id: 'demo', resolution: '768P', aspectRatio: '16:9', budgetCap: 50 };

function setup() {
  const root = newRoot();
  const calls: { path: string; body: unknown }[] = [];
  const commands: { name: string; argv: string[] }[] = [];
  const controls = { failHyperframes: 0, failInterpolate: 0, failUpscale: 0 };
  const counters = { hyperframes: 0, interpolate: 0, upscale: 0, vsr: 0 };
  let submitted = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(['mock.minimax.invalid', 'mock.results.invalid']).toContain(url.hostname);
    const path = url.pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    calls.push({ path, body });
    if (path === '/v1/files/upload') return Response.json({ file: { file_id: 'ref-' + calls.length } });
    if (path === '/v2/video_generation') { submitted++; return Response.json({ task_id: 'v' + submitted }); }
    if (path.startsWith('/v2/query/video_generation/')) return Response.json({ status: 'Success', video_url: 'https://mock.results.invalid/video.mp4' });
    if (url.hostname === 'mock.results.invalid') return new Response(Buffer.from('mock video bytes'));
    throw new Error('Unexpected network call: ' + path);
  };
  const executor: Executor = async (name, argv) => {
    commands.push({ name, argv });
    const last = argv.at(-1)!;
    if (name === 'mock-probe') {
      if (argv.includes('-show_frames')) return { stdout: JSON.stringify({ frames: [0, 1, 2, 3].map(n => ({ best_effort_timestamp_time: n })) }), stderr: '' };
      const file = last;
      let meta = readMeta(file);
      if (!meta) {
        if (file.endsWith('.png')) meta = { duration: 0, width: 1366, height: 768, fps: 0, hasAudio: false };
        else if (file.endsWith('.wav')) meta = { duration: 4, width: 0, height: 0, fps: 0, hasAudio: true };
        else meta = { duration: file.includes('master') ? 8 : 4, width: 1366, height: 768, fps: 24, hasAudio: true };
      }
      return {
        stdout: JSON.stringify({
          format: { duration: String(meta.duration) },
          streams: [
            ...(meta.width ? [{ codec_type: 'video', codec_name: 'h264', width: meta.width, height: meta.height, avg_frame_rate: Math.round(meta.fps) + '/1' }] : []),
            ...(meta.hasAudio ? [{ codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 }] : []),
          ],
        }), stderr: '',
      };
    }
    if (name === 'mock-hyperframes') {
      counters.hyperframes++;
      if (controls.failHyperframes > 0) { controls.failHyperframes--; throw new Error('mock hyperframes failed'); }
      const output = argv[1];
      const role = argv[4] ?? 'shot';
      writeMeta(output, { duration: Number(argv[2]), width: 1366, height: 768, fps: 24, hasAudio: true, kind: role });
      return { stdout: '', stderr: '' };
    }
    if (name === 'mock-interpolate') {
      counters.interpolate++;
      if (controls.failInterpolate > 0) { controls.failInterpolate--; throw new Error('mock interpolate failed'); }
      const input = argv[0]; const output = argv[1]; const multiplier = Number(argv[2]);
      const source = readMeta(input) ?? { duration: output.includes('master') ? 8 : 4, width: 1366, height: 768, fps: 24, hasAudio: true };
      writeMeta(output, { ...source, fps: source.fps * multiplier, kind: 'interpolated', multiplier });
      return { stdout: '', stderr: '' };
    }
    if (name === 'mock-upscale') {
      counters.upscale++;
      if (controls.failUpscale > 0) { controls.failUpscale--; throw new Error('mock upscale failed'); }
      const input = argv[0]; const output = argv[1];
      const source = readMeta(input) ?? { duration: input.includes('master') ? 8 : 4, width: 1366, height: 768, fps: 24, hasAudio: true };
      writeMeta(output, { ...source, width: 2732, height: 1536, kind: 'upscaled', model: argv[2] });
      return { stdout: '', stderr: '' };
    }
    if (name === 'mock-vsr') {
      counters.vsr++;
      const input = argv[0]; const output = argv[1];
      const source = readMeta(input) ?? { duration: 4, width: 1366, height: 768, fps: 24, hasAudio: true };
      writeMeta(output, { ...source, kind: 'vsr' });
      return { stdout: '', stderr: '' };
    }
    if (name === 'mock-ffmpeg') {
      const inputIndex = argv.indexOf('-i');
      const input = inputIndex >= 0 ? argv[inputIndex + 1] : undefined;
      const output = last;
      if (output.endsWith('.wav')) {
        const tIndex = argv.indexOf('-t');
        const source = input ? readMeta(input) : undefined;
        const duration = source?.duration ?? (tIndex >= 0 ? Number(argv[tIndex + 1]) : 4);
        writeMeta(output, { duration, width: 0, height: 0, fps: 0, hasAudio: true });
      } else if (output.endsWith('.png')) {
        writeFileSync(output, 'mock-png');
      } else {
        const source = (input ? readMeta(input) : undefined) ?? { duration: output.includes('master') ? 8 : 4, width: 1366, height: 768, fps: 24, hasAudio: true };
        writeMeta(output, source);
      }
      return { stdout: '', stderr: '' };
    }
    throw new Error('Unexpected executable ' + name);
  };
  const config = providersSchema.parse({
    generationMode: 'platform',
    minimax: {
      baseUrl: 'https://mock.minimax.invalid', apiKeyEnv: 'MOCK_MVW_KEY', defaultTransport: 'http',
      video: { defaultModel: 'MiniMax-H3', defaultResolution: '768P', estimatedCostPerSec: 1 },
      image: { defaultModel: 'MiniMax-H3-Image', timeoutMs: 600000, maxRetries: 0, estimatedCost: 1 },
      speech: { defaultModel: 'speech-2.8-hd' }, asr: { model: 'asr-1.0' },
      music: { mode: 'api', model: 'music-3.0' },
    },
    tools: {
      ffmpeg: 'mock-ffmpeg', ffprobe: 'mock-probe',
      hyperframes: { executable: 'mock-hyperframes', args: ['{{input}}', '{{output}}', '{{duration}}', '{{timeline}}', '{{role}}'] },
      vsr: { executable: 'mock-vsr', args: ['{{input}}', '{{output}}'] },
      upscale: { executable: 'mock-upscale', args: ['{{input}}', '{{output}}', '{{model}}'] },
      interpolate: { executable: 'mock-interpolate', args: ['{{input}}', '{{output}}', '{{multiplier}}'] },
    },
  });
  const makeEngine = () => new Orchestrator(config, { fetch: fetcher, exec: executor, key: () => 'mock-token' });
  const engine = makeEngine();
  return { root, calls, commands, controls, counters, engine, makeEngine, config };
}

async function ticket(engine: Orchestrator, root: string, role: string, result: unknown) {
  const next = await engine.next(root);
  expect(next.ticket?.role).toBe(role);
  return engine.submit(root, next.ticket!.ticketId, result);
}
async function start(engine: Orchestrator, root: string, rawScript: unknown, reviewPolicy?: Record<string, string>) {
  await engine.projectInit(root, { ...projectBase, ...(reviewPolicy ? { reviewPolicy } : {}) }, undefined, rawScript);
  await engine.humanDecide(root, { type: 'approve_script' });
  await ticket(engine, root, 'references_author', {});
  await engine.humanDecide(root, { type: 'approve_references' });
}
async function authorCode(engine: Orchestrator, root: string, shotId: string, html = '<html><body>ok</body></html>') {
  put(root, 'shots/' + shotId + '/code/index.html', html);
  const next = await engine.next(root);
  expect(next.ticket?.role).toBe('code_video_author');
  await engine.submit(root, next.ticket!.ticketId, { entryHtml: 'shots/' + shotId + '/code/index.html' });
}
const review = {
  summary: '画面如稿',
  videoReviewed: true,
  framesReviewed: true,
  inspectionMethod: 'm4_video_native' as const,
  observedTimeline: [
    { atSec: 0.5, visual: '首段画面清晰' },
    { atSec: 3.5, visual: '尾段画面完整无崩解' },
  ],
  issues: [],
};
const okPostReview = {
  summary: '后处理画面清晰无伪影',
  videoReviewed: true,
  framesReviewed: true,
  inspectionMethod: 'm4_video_native' as const,
  observedTimeline: [
    { atSec: 0.5, visual: '首段无涂抹或果冻效应' },
    { atSec: 3.5, visual: '尾段锐利平滑' },
  ],
  issues: [],
};
const okAudioReview = {
  summary: '音频与字幕复查通过',
  audioReviewed: true,
  subtitlesReviewed: true,
  inspectionMethod: 'm4_video_native' as const,
  observedTimeline: [{ atSec: 0.5, audio: '音轨电平正常' }],
  issues: [],
};
const okMasterReview = {
  summary: '最终成片音画同步无异常',
  videoReviewed: true,
  framesReviewed: true,
  audioReviewed: true,
  inspectionMethod: 'm4_video_native' as const,
  observedTimeline: [
    { atSec: 0.5, visual: '开场清晰正常' },
    { atSec: 3.5, visual: '尾段平滑收束' },
  ],
  issues: [],
};
async function passPostReview(engine: Orchestrator, root: string) {
  const next = await engine.next(root);
  if (next.ticket?.role === 'post_review') return engine.submit(root, next.ticket.ticketId, okPostReview);
  return next;
}
async function passMasterReview(engine: Orchestrator, root: string) {
  const next = await engine.next(root);
  if (next.ticket?.role === 'master_review') return engine.submit(root, next.ticket.ticketId, okMasterReview);
  return next;
}
async function renderCodeShot(engine: Orchestrator, root: string, shotId: string, html?: string) {
  await authorCode(engine, root, shotId, html);
  await engine.runWorkers(root, 'code_render');
  const qa = await engine.runWorkers(root, 'media_qa');
  if (qa.ticket?.role === 'shot_review') {
    return engine.submit(root, qa.ticket.ticketId, review);
  }
  return engine.next(root);
}
async function videoToReview(engine: Orchestrator, root: string) {
  await ticket(engine, root, 'video_prompt', { prompt: '树影在静谧庭院中缓缓移动。' });
  for (const worker of ['video_submit', 'video_poll', 'media_qa'] as const) await engine.runWorkers(root, worker);
}
async function finishAudioAndMaster(engine: Orchestrator, root: string) {
  for (const operation of ['tts', 'bgm', 'asr'] as const) await engine.runWorkers(root, operation);
  if ((await engine.next(root)).ticket?.role === 'audio_review') await ticket(engine, root, 'audio_review', okAudioReview);
  put(root, 'composition/master.html', '<html><body>master</body></html>');
  await ticket(engine, root, 'master_composition', { entryHtml: 'composition/master.html' });
  await engine.runWorkers(root, 'master_render');
  await passMasterReview(engine, root);
}
const ledger = (root: string) => readJson<Record<string, any>>(join(root, 'ledger/state.json'));

describe('review policy, frame interpolation and invalidation regressions', () => {
  it('R01/R03: confirms a code style once across 10 shots and after a restart, and pauses unfinished styles', async () => {
    const { root, engine, makeEngine } = setup();
    const shots = Array.from({ length: 10 }, (_, i) => codeShot('c' + (i + 1)));
    await start(engine, root, makeScript(shots));
    let styleConfirmations = 0;
    let current = engine;
    for (let i = 0; i < 10; i++) {
      if (i === 5) current = makeEngine();
      const nextShot = await renderCodeShot(current, root, 'c' + (i + 1));
      if (i === 0) {
        expect(nextShot).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'style_checkpoint' });
        expect(nextShot.style).toMatchObject({ approved: false });
        const status = await current.status(root);
        expect(status.reviewFiles[0].localPath).toMatch(/assets\/shots\/history\/shot-c1-1\.mp4$/);
        await current.humanDecide(root, { type: 'approve_style' });
        styleConfirmations++;
        expect(existsSync(join(root, 'assets/review'))).toBe(false);
        const manifestAfterStyle = readJson<{ assets: Record<string, { kind: string }> }>(join(root, 'assets/manifest.json'));
        expect(Object.values(manifestAfterStyle.assets).some(asset => asset.kind === 'keyframe')).toBe(false);
        expect((await current.next(root)).ticket?.role).toBe('code_video_author');
      } else if (i < 9) {
        expect(nextShot.ticket?.role).toBe('code_video_author');
      } else {
        expect(nextShot).toMatchObject({ code: 'WORKER_REQUIRED', operation: 'tts' });
      }
    }
    expect(styleConfirmations).toBe(1);
    const state = readJson<{ styleGroups: Record<string, unknown>; shots: Record<string, { autoApproved?: { reason: string }; range?: unknown }> }>(join(root, 'ledger/state.json'));
    expect(Object.keys(state.styleGroups)).toHaveLength(1);
    for (let i = 1; i <= 10; i++) {
      expect(state.shots['c' + i].autoApproved?.reason).toBe('style_approved');
      expect(state.shots['c' + i].range).toEqual({ in: 0, out: 4 });
    }
    // A global style change (through director draft sync) needs a fresh confirmation.
    const revised = makeScript(shots, '赛博霓虹', 2);
    const md = readFileSync(join(root, 'script.md'), 'utf8') + '\n<!-- 风格改为赛博霓虹 -->\n';
    put(root, 'script.md', md);
    const dirty = await current.next(root);
    expect(dirty.ticket?.role).toBe('script_sync_from_md');
    await current.submit(root, dirty.ticket!.ticketId, { script: revised });
    const newStyleNext = await renderCodeShot(current, root, 'c1');
    expect(newStyleNext).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'style_checkpoint' });
  });

  it('R03: auto-repairs code render/QA failures twice, then pauses at code_qa_failed until rejection', async () => {
    const { root, engine, controls } = setup();
    await start(engine, root, makeScript([codeShot('c1')]));
    // Two render failures: first retries automatically, second pauses for the director.
    controls.failHyperframes = 2;
    await authorCode(engine, root, 'c1');
    await engine.runWorkers(root, 'code_render');
    let next = await engine.next(root);
    expect(next.ticket?.role).toBe('code_video_author');
    expect(next.ticket?.context.codeFailures).toHaveLength(1);
    expect(next.ticket?.context.codeFeedback).toContain('mock hyperframes failed');
    await engine.submit(root, next.ticket!.ticketId, { entryHtml: 'shots/c1/code/index.html' });
    await engine.runWorkers(root, 'code_render');
    next = await engine.next(root);
    expect(next).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'code_qa_failed' });
    expect(next.codeFailures).toHaveLength(2);
    await engine.humanDecide(root, { type: 'reject_shot', shotId: 'c1', feedback: '画面模糊，入口资源缺失' });
    expect((await engine.next(root)).ticket?.role).toBe('code_video_author');
    // QA failure: a local asset reference is missing.
    await authorCode(engine, root, 'c1', '<html><body><img src="missing.png"></body></html>');
    await engine.runWorkers(root, 'code_render');
    await engine.runWorkers(root, 'media_qa');
    next = await engine.next(root);
    expect(next.ticket?.role).toBe('code_video_author');
    expect(next.ticket?.context.codeFeedback).toContain('缺少本地素材或字体');
    expect(next.ticket?.context.codeFailures).toHaveLength(1);
    // Fixing the asset lets the shot pass and reach the style confirmation.
    put(root, 'shots/c1/code/missing.png', 'png');
    await engine.submit(root, next.ticket!.ticketId, { entryHtml: 'shots/c1/code/index.html' });
    await engine.runWorkers(root, 'code_render');
    await engine.runWorkers(root, 'media_qa');
    await ticket(engine, root, 'shot_review', review);
    expect(await engine.next(root)).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'style_checkpoint' });
    await engine.humanDecide(root, { type: 'approve_style' });
    expect(await engine.next(root)).toMatchObject({ code: 'WORKER_REQUIRED', operation: 'tts' });
  });

  it('creates reusable AI-only 2K assets after release without replacing the master', async () => {
    const { engine, root, counters } = setup();
    await start(engine, root, makeScript([aiShot('a1'), codeShot('chart')]), { codeVideo: 'full_auto' });
    await videoToReview(engine, root);
    await ticket(engine, root, 'shot_review', review);
    await engine.humanDecide(root, { type: 'approve_shot', shotId: 'a1', in: 0, out: 4 });
    await renderCodeShot(engine, root, 'chart');
    await finishAudioAndMaster(engine, root);
    await engine.humanDecide(root, { type: 'release' });
    const output = ledger(root).output;
    const original = readFileSync(join(root, output));
    await expect(engine.humanDecide(root, { type: 'request_upscale', shotIds: ['chart'] })).rejects.toMatchObject({ code: 'SHOT_MISMATCH' });
    await engine.humanDecide(root, { type: 'request_upscale' });
    expect(await engine.next(root)).toMatchObject({ operation: 'upscale_shot', stage: 'released' });
    await engine.runWorkers(root, 'upscale_shot');
    expect(ledger(root)).toMatchObject({ output, stage: 'released' });
    expect(readFileSync(join(root, output))).toEqual(original);
    const first = ledger(root).shotUpscales.a1.completed;
    expect(first.outputPath).toMatch(/^assets\/upscale\/a1\//);
    expect(existsSync(join(root, first.outputPath))).toBe(true);
    await engine.humanDecide(root, { type: 'request_upscale', shotIds: ['a1'] });
    expect(await engine.next(root)).toMatchObject({ code: 'RELEASED' });
    expect(counters.upscale).toBe(1);
    await engine.humanDecide(root, { type: 'request_upscale', model: 'animevideo' });
    await engine.runWorkers(root, 'upscale_shot');
    await engine.humanDecide(root, { type: 'request_upscale', model: 'seedvr2' });
    await engine.runWorkers(root, 'upscale_shot');
    expect(ledger(root).shotUpscales.a1.completed.outputPath).toBe(first.outputPath);
    expect(counters.upscale).toBe(2);
  });

  it('cleans subtitles before individually upscaling and interpolating an AI shot', async () => {
    const { engine, root } = setup();
    await start(engine, root, makeScript([aiShot('a1')]));
    await engine.humanDecide(root, { type: 'request_upscale', shotIds: ['a1'] });
    await engine.humanDecide(root, { type: 'request_vsr', shotIds: ['a1'] });
    await engine.humanDecide(root, { type: 'request_interpolate', shotIds: ['a1'] });
    await videoToReview(engine, root);
    await ticket(engine, root, 'shot_review', review);
    await engine.humanDecide(root, { type: 'approve_shot', shotId: 'a1', in: 0, out: 4 });
    for (const op of ['vsr', 'upscale_shot', 'interpolate'] as const) {
      expect(await engine.next(root)).toMatchObject({ operation: op });
      await engine.runWorkers(root, op);
      await passPostReview(engine, root);
    }
    const state = ledger(root);
    expect(state.shotUpscales.a1.completed.sourcePath).toBe(state.shots.a1.vsr);
    expect(state.interpolation.shots.a1.completed.sourcePath).toBe(state.shotUpscales.a1.completed.outputPath);
    expect(state.stage).toBe('tts');
  });

  it('R02: AI shots still pause per shot by default, aiVideo auto_approve is opt-in, and release stays manual', async () => {
    const { root, engine } = setup();
    await start(engine, root, makeScript([codeShot('c1'), aiShot('a1'), codeShot('c2')]));
    expect(await renderCodeShot(engine, root, 'c1')).toMatchObject({ stage: 'style_checkpoint' });
    await engine.humanDecide(root, { type: 'approve_style' });
    expect((await engine.next(root)).ticket?.role).toBe('video_prompt');
    await videoToReview(engine, root);
    expect((await engine.next(root)).ticket?.role).toBe('shot_review');
    await ticket(engine, root, 'shot_review', review);
    await engine.humanDecide(root, { type: 'approve_shot', shotId: 'a1', in: 0, out: 4 });
    // c2 is auto-approved after QA and continues directly to audio.
    expect(await renderCodeShot(engine, root, 'c2')).toMatchObject({ operation: 'tts' });
    await finishAudioAndMaster(engine, root);
    expect(await engine.next(root)).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'release_checkpoint' });
    await engine.humanDecide(root, { type: 'release' });
    expect((await engine.status(root)).stage).toBe('released');
  });

  it('R02: explicit aiVideo auto_approve skips only clean AI human checkpoints', async () => {
    const { root, engine } = setup();
    await start(engine, root, makeScript([aiShot('a1')]));
    await engine.humanDecide(root, { type: 'set_review_policy', aiVideo: 'auto_approve' });
    await videoToReview(engine, root);
    await ticket(engine, root, 'shot_review', review);
    expect(await engine.next(root)).toMatchObject({ code: 'WORKER_REQUIRED', operation: 'tts' });
    // Severe issues still pause for the director even with auto_approve.
    const second = setup();
    await start(second.engine, second.root, makeScript([aiShot('a1')]));
    await second.engine.humanDecide(second.root, { type: 'set_review_policy', aiVideo: 'auto_approve' });
    await videoToReview(second.engine, second.root);
    await ticket(second.engine, second.root, 'shot_review', { ...review, issues: [{ severity: 'severe', description: '人物变形' }] });
    expect(await second.engine.next(second.root)).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'human_checkpoint' });
  });

  it('requires stacking consent even when master was requested first', async () => {
    const { root, engine } = setup();
    await start(engine, root, makeScript([codeShot('a')]), { codeVideo: 'full_auto' });
    await renderCodeShot(engine, root, 'a');
    await engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 2 });
    const shot = { type: 'request_interpolate', shotIds: ['a'], multiplier: 2 };
    await expect(engine.humanDecide(root, shot)).rejects.toMatchObject({ code: 'INTERPOLATION_STACK_RISK' });
    await engine.humanDecide(root, { ...shot, allowStacking: true });
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate' });
  });

  it('rechecks the source when the master is replaced in place', async () => {
    const { root, engine, counters } = setup();
    await start(engine, root, makeScript([codeShot('a')]), { codeVideo: 'full_auto' });
    await renderCodeShot(engine, root, 'a');
    await finishAudioAndMaster(engine, root);
    const request = { type: 'request_interpolate', master: true, multiplier: 2 };
    await engine.humanDecide(root, request);
    await engine.runWorkers(root, 'interpolate_master');
    await passMasterReview(engine, root);
    writeFileSync(join(root, 'exports/master.mp4'), 'changed source');
    await expect(engine.humanDecide(root, { type: 'release' })).rejects.toMatchObject({ code: 'INTERPOLATION_STALE' });
    await engine.humanDecide(root, request);
    expect((await engine.status(root)).stage).toBe('interpolate_master');
    await engine.runWorkers(root, 'interpolate_master');
    await passMasterReview(engine, root);
    expect(counters.interpolate).toBe(2);
  });

  it('P01/P02: deduplicates master interpolation, reuses cached multipliers and never overwrites history', async () => {
    const { root, engine, counters, commands } = setup();
    await start(engine, root, makeScript([codeShot('c1')]), { codeVideo: 'full_auto' });
    expect(await renderCodeShot(engine, root, 'c1')).toMatchObject({ operation: 'tts' });
    await finishAudioAndMaster(engine, root);
    expect((await engine.status(root)).stage).toBe('release_checkpoint');
    // Concurrent duplicate requests before the worker runs.
    await Promise.all([
      engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 2 }),
      engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 2 }),
    ]);
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate_master' });
    // Concurrent worker run and duplicate request: the adapter runs once.
    const [afterWork] = await Promise.all([
      engine.runWorkers(root, 'interpolate_master'),
      engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 2 }),
    ]);
    expect(counters.interpolate).toBe(1);
    expect(afterWork.ticket?.role).toBe('master_review');
    await passMasterReview(engine, root);
    const status2 = await engine.status(root);
    expect(status2.output).toBe('exports/master.x2.mp4');
    expect((await engine.media.probe(join(root, 'exports/master.x2.mp4'))).fps).toBeCloseTo(48, 2);
    const firstHistory = status2.interpolation!.master!.completed!.outputPath!;
    const firstSha = readFileSync(join(root, firstHistory));
    expect(existsSync(join(root, firstHistory))).toBe(true);
    // Duplicate request after completion: artifact is reused, not re-rendered or overwritten.
    await engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 2 });
    expect(await engine.next(root)).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'release_checkpoint' });
    expect(await engine.runWorkers(root, 'interpolate_master')).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'release_checkpoint' });
    expect(counters.interpolate).toBe(1);
    expect(readFileSync(join(root, firstHistory)).equals(firstSha)).toBe(true);
    // ×4 computes a new artifact from the base master (96 FPS), then switching back ×2 reuses the 48 FPS artifact.
    await engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 4 });
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate_master' });
    await engine.runWorkers(root, 'interpolate_master');
    await passMasterReview(engine, root);
    expect(counters.interpolate).toBe(2);
    expect((await engine.media.probe(join(root, 'exports/master.x4.mp4'))).fps).toBeCloseTo(96, 2);
    const x4History = (await engine.status(root)).interpolation!.master!.completed!.outputPath!;
    expect(x4History).not.toBe(firstHistory);
    await engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 2 });
    await engine.runWorkers(root, 'interpolate_master');
    await passMasterReview(engine, root);
    expect(counters.interpolate).toBe(2); // ×2 reused from history without executing the adapter again
    const reused = await engine.status(root);
    expect(reused.output).toBe('exports/master.x2.mp4');
    expect(reused.interpolation!.master!.completed!.outputPath).toBe(firstHistory);
    expect(existsSync(join(root, x4History))).toBe(true);
    expect((await engine.media.probe(join(root, 'exports/master.x2.mp4'))).fps).toBeCloseTo(48, 2);
    const interpolationCommands = commands.filter(entry => entry.name === 'mock-interpolate');
    expect(interpolationCommands).toHaveLength(2);
    expect(interpolationCommands.every(entry => !String(entry.argv[0]).includes('.x2') && !String(entry.argv[0]).includes('history/master-x'))).toBe(true);
  });

  it('P03: independent per-shot multipliers, master stacking risk and isolated artifacts', async () => {
    const { root, engine, counters } = setup();
    await start(engine, root, makeScript([codeShot('a'), codeShot('b')]), { codeVideo: 'full_auto' });
    expect(await renderCodeShot(engine, root, 'a')).toMatchObject({ ticket: { role: 'code_video_author' } });
    expect(await renderCodeShot(engine, root, 'b')).toMatchObject({ operation: 'tts' });
    await engine.humanDecide(root, { type: 'request_interpolate', shotIds: ['a', 'b'], multiplier: 2, shotMultipliers: { b: 4 } });
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate' });
    await engine.runWorkers(root, 'interpolate');
    await passPostReview(engine, root);
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate' });
    await engine.runWorkers(root, 'interpolate');
    await passPostReview(engine, root);
    expect(await engine.next(root)).toMatchObject({ operation: 'tts' });
    expect(counters.interpolate).toBe(2);
    let status = await engine.status(root);
    const shotA = status.interpolation!.shots.a.completed!;
    const shotB = status.interpolation!.shots.b.completed!;
    expect(shotA.multiplier).toBe(2);
    expect(shotB.multiplier).toBe(4);
    expect(shotA.outputPath).not.toBe(shotB.outputPath);
    expect(shotA.outputFps).toBeCloseTo(48, 2);
    expect(shotB.outputFps).toBeCloseTo(96, 2);
    const shotBPath = shotB.outputPath!;
    const shotBSha = readFileSync(join(root, shotBPath));
    // Changing shot A to ×4 only recomputes A; B's artifact is untouched.
    await engine.humanDecide(root, { type: 'request_interpolate', shotIds: ['a'], multiplier: 4 });
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate' });
    await engine.runWorkers(root, 'interpolate');
    await passPostReview(engine, root);
    expect(counters.interpolate).toBe(3);
    status = await engine.status(root);
    expect(status.interpolation!.shots.a.completed!.multiplier).toBe(4);
    expect(status.interpolation!.shots.a.completed!.outputFps).toBeCloseTo(96, 2);
    expect(status.interpolation!.shots.a.completed!.outputPath).not.toBe(shotA.outputPath);
    expect(status.interpolation!.shots.a.previous?.[0].multiplier).toBe(2);
    expect(status.interpolation!.shots.b.completed!.outputPath).toBe(shotBPath);
    expect(readFileSync(join(root, shotBPath)).equals(shotBSha)).toBe(true);
    await finishAudioAndMaster(engine, root);
    // Master interpolation stacked on interpolated shots requires explicit confirmation.
    await expect(Promise.resolve().then(() => engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 3 })))
      .rejects.toMatchObject({ code: 'INTERPOLATION_STACK_RISK' });
    await engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 3, allowStacking: true });
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate_master' });
    await engine.runWorkers(root, 'interpolate_master');
    await passMasterReview(engine, root);
    status = await engine.status(root);
    expect(status.output).toBe('exports/master.x3.mp4');
    const master = status.interpolation!.master!.completed!;
    expect(master.multiplier).toBe(3);
    expect(master.outputPath).not.toBe(shotA.outputPath);
    expect(master.outputPath).not.toBe(shotBPath);
    expect(status.interpolation!.shots.a.completed!.outputPath).not.toBe(master.outputPath);
    expect((await engine.media.probe(join(root, 'exports/master.x3.mp4'))).fps).toBeCloseTo(72, 2);
  });

  it('P04/P05: VSR invalidates shot interpolation, rebuilds dependencies in order, and untouched features do not run', async () => {
    const { root, engine, counters, commands } = setup();
    await start(engine, root, makeScript([codeShot('c1')]), { codeVideo: 'full_auto' });
    expect(await renderCodeShot(engine, root, 'c1')).toMatchObject({ operation: 'tts' });
    await engine.humanDecide(root, { type: 'request_interpolate', shotIds: ['c1'], multiplier: 2 });
    for (let i = 0; i < 3 && (await engine.next(root)).operation === 'interpolate'; i++) {
      await engine.runWorkers(root, 'interpolate');
      await passPostReview(engine, root);
    }
    expect(counters.interpolate).toBe(1);
    let status = await engine.status(root);
    const oldInterpolated = ledger(root).shots.c1.interpolated!;
    expect(oldInterpolated).toContain('assets/interpolate/history/');
    await finishAudioAndMaster(engine, root);
    expect(counters.vsr).toBe(0);
    expect(counters.upscale).toBe(0);
    // No enhancement requested: master renders directly to release_checkpoint.
    expect((await engine.status(root)).stage).toBe('release_checkpoint');
    // Request VSR after interpolating: old interpolation becomes stale history and is rebuilt after cleaning.
    await engine.humanDecide(root, { type: 'request_vsr', shotIds: ['c1'] });
    expect(await engine.next(root)).toMatchObject({ operation: 'vsr' });
    status = await engine.status(root);
    expect(status.interpolation!.shots.c1.completed).toBeUndefined();
    expect(status.interpolation!.shots.c1.previous?.[0]).toMatchObject({ stale: true, staleReason: 'vsr_requested' });
    expect(ledger(root).shots.c1.interpolated).toBeUndefined();
    expect(status.master).toBeUndefined();
    await engine.runWorkers(root, 'vsr');
    await passPostReview(engine, root);
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate' });
    await engine.runWorkers(root, 'interpolate');
    await passPostReview(engine, root);
    expect(counters.vsr).toBe(1);
    expect(counters.interpolate).toBe(2);
    status = await engine.status(root);
    const rebuilt = status.interpolation!.shots.c1.completed!;
    expect(ledger(root).shots.c1.interpolated).toBe(rebuilt.outputPath);
    expect(rebuilt.outputPath).not.toBe(oldInterpolated);
    expect(rebuilt.sourcePath).toBe(ledger(root).shots.c1.vsr);
    const lastInterpolate = commands.filter(entry => entry.name === 'mock-interpolate').at(-1)!;
    expect(lastInterpolate.argv[0].replace(/\\/g, '/')).toContain('assets/vsr/');
    // Rebuild audio/master composition, then request both upscale and master interpolation together.
    await finishAudioAndMaster(engine, root);
    expect((await engine.status(root)).stage).toBe('release_checkpoint');
    await engine.humanDecide(root, { type: 'request_upscale', master: true, model: 'seedvr2' });
    await engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 2, allowStacking: true });
    expect(await engine.next(root)).toMatchObject({ operation: 'upscale' });
    await engine.runWorkers(root, 'upscale');
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate_master' });
    await engine.runWorkers(root, 'interpolate_master');
    await passMasterReview(engine, root);
    expect(counters.upscale).toBe(1);
    status = await engine.status(root);
    expect(status.stage).toBe('release_checkpoint');
    expect(status.output).toBe('exports/master.x2.mp4');
    const upscaled = status.upscale!;
    const masterInterp = status.interpolation!.master!.completed!;
    expect(upscaled.outputPath).not.toBe(masterInterp.outputPath);
    expect(masterInterp.sourcePath).toBe(upscaled.outputPath);
    const upscaleCall = commands.filter(entry => entry.name === 'mock-upscale').at(-1)!;
    const masterInterpCall = commands.filter(entry => entry.name === 'mock-interpolate').at(-1)!;
    expect(commands.indexOf(upscaleCall)).toBeLessThan(commands.indexOf(masterInterpCall));
    expect(masterInterpCall.argv[0]).toContain('master-2k');
    expect(masterInterpCall.argv[0]).not.toContain('master-x');
    const spec = await engine.media.probe(join(root, 'exports/master.x2.mp4'));
    expect(spec.width).toBe(2732);
    expect(spec.fps).toBeCloseTo(48, 2);
    // Replace the source via a new cleaning: upscale and master interpolation are invalidated and rebuilt.
    const oldMasterPath = status.master!;
    const oldUpscalePath = upscaled.outputPath;
    const oldMasterInterp = masterInterp.outputPath!;
    await engine.humanDecide(root, { type: 'request_vsr', shotIds: ['c1'] });
    expect(await engine.next(root)).toMatchObject({ operation: 'vsr' });
    status = await engine.status(root);
    expect(status.master).toBeUndefined();
    expect(status.upscale).toBeNull();
    expect(status.output).toBeUndefined();
    expect(status.interpolation!.master!.previous?.some(item => item.outputPath === oldMasterInterp && item.stale)).toBe(true);
    await engine.runWorkers(root, 'vsr');
    await passPostReview(engine, root);
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate' });
    await engine.runWorkers(root, 'interpolate');
    await passPostReview(engine, root);
    for (const operation of ['tts', 'bgm', 'asr'] as const) await engine.runWorkers(root, operation);
    if ((await engine.next(root)).ticket?.role === 'audio_review') await ticket(engine, root, 'audio_review', okAudioReview);
    await ticket(engine, root, 'master_composition', { entryHtml: 'composition/master.html' });
    await engine.runWorkers(root, 'master_render');
    expect(await engine.next(root)).toMatchObject({ operation: 'upscale' });
    await engine.runWorkers(root, 'upscale');
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate_master' });
    await engine.runWorkers(root, 'interpolate_master');
    await passMasterReview(engine, root);
    status = await engine.status(root);
    expect(counters.upscale).toBe(2);
    expect(status.upscale!.outputPath).not.toBe(oldUpscalePath);
    expect(status.interpolation!.master!.completed!.outputPath).not.toBe(oldMasterInterp);
    expect(status.interpolation!.master!.completed!.sourcePath).toBe(status.upscale!.outputPath);
    expect(status.master).toBe(oldMasterPath);
    expect(existsSync(join(root, oldUpscalePath))).toBe(true);
    expect(existsSync(join(root, oldMasterInterp))).toBe(true);
  });

  it('P06: verifies legacy interpolation artifacts, keeps history, and retries failures without repeating work', async () => {
    const { root, engine, counters, controls } = setup();
    await start(engine, root, makeScript([codeShot('c1')]), { codeVideo: 'full_auto' });
    expect(await renderCodeShot(engine, root, 'c1')).toMatchObject({ operation: 'tts' });
    // Legacy ledger with a shared multiplier and an interpolated pointer.
    const statePath = join(root, 'ledger/state.json');
    const legacy = readJson<Record<string, any>>(statePath);
    legacy.explicitRequests = { vsrShots: [], upscale2k: false, interpolateShots: ['c1'], interpolateMaster: false, interpolateMultiplier: 2 };
    legacy.interpolation = undefined;
    const legacySource = readMeta(join(root, legacy.shots.c1.file!))!;
    writeMeta(join(root, 'assets/interpolate/legacy-x2.mp4'), { ...legacySource, fps: 48, multiplier: 2 });
    legacy.shots.c1.interpolated = 'assets/interpolate/legacy-x2.mp4';
    writeFileSync(statePath, JSON.stringify(legacy, null, 2));
    let status = await engine.status(root);
    expect(status.interpolation!.shots.c1.completed).toMatchObject({ status: 'unverified', outputPath: 'assets/interpolate/legacy-x2.mp4' });
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate' });
    await engine.runWorkers(root, 'interpolate');
    await passPostReview(engine, root);
    expect(counters.interpolate).toBe(0); // verified media is reused, never automatically reprocessed
    status = await engine.status(root);
    expect(status.interpolation!.shots.c1.completed).toMatchObject({ status: 'completed', multiplier: 2, outputPath: 'assets/interpolate/legacy-x2.mp4' });
    // A corrupt legacy artifact is kept as staler history and requires an explicit new request.
    const legacy2 = readJson<Record<string, any>>(statePath);
    legacy2.stage = 'interpolate';
    legacy2.interpolation = { shots: { c1: { multiplier: 2, requestedAt: new Date(0).toISOString(), completed: { status: 'unverified', multiplier: 2, sourcePath: '', outputPath: 'assets/interpolate/corrupt-x2.mp4', createdAt: new Date(0).toISOString() } } } };
    legacy2.shots.c1.interpolated = 'assets/interpolate/corrupt-x2.mp4';
    writeFileSync(join(root, 'assets/interpolate/corrupt-x2.mp4'), 'corrupt-data');
    writeFileSync(statePath, JSON.stringify(legacy2, null, 2));
    await expect(engine.runWorkers(root, 'interpolate')).rejects.toMatchObject({ code: 'INTERPOLATION_UNVERIFIED' });
    expect(counters.interpolate).toBe(0);
    status = await engine.status(root);
    expect(ledger(root).shots.c1.interpolated).toBeUndefined();
    expect(existsSync(join(root, 'assets/interpolate/corrupt-x2.mp4'))).toBe(true);
    expect(status.interpolation!.shots.c1.previous?.some(item => item.outputPath === 'assets/interpolate/corrupt-x2.mp4' && item.stale)).toBe(true);
    await engine.humanDecide(root, { type: 'request_interpolate', shotIds: ['c1'], multiplier: 2 });
    await engine.runWorkers(root, 'interpolate');
    await passPostReview(engine, root);
    expect(counters.interpolate).toBe(1);
    expect((await engine.status(root)).interpolation!.shots.c1.completed!.status).toBe('completed');
    // Master recompute failure preserves the previous valid artifact and does not repeat the failed call.
    await finishAudioAndMaster(engine, root);
    await engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 2, allowStacking: true });
    await engine.runWorkers(root, 'interpolate_master');
    await passMasterReview(engine, root);
    expect(counters.interpolate).toBe(2);
    const validPath = (await engine.status(root)).interpolation!.master!.completed!.outputPath!;
    const validSha = readFileSync(join(root, validPath));
    controls.failInterpolate = 1;
    await engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 4, allowStacking: true });
    await expect(engine.runWorkers(root, 'interpolate_master')).rejects.toMatchObject({ code: 'INTERPOLATION_FAILED' });
    expect(counters.interpolate).toBe(3);
    status = await engine.status(root);
    expect(status.interpolation!.master!.multiplier).toBe(4);
    expect(status.interpolation!.master!.completed).toBeUndefined();
    expect(status.interpolation!.master!.failed?.multiplier).toBe(4);
    expect(status.output).toBe('exports/master.x2.mp4');
    expect(existsSync(join(root, 'exports/master.x2.mp4'))).toBe(true);
    // Repeating the worker without a new request reuses the recorded failure and does not invoke the adapter.
    await expect(engine.runWorkers(root, 'interpolate_master')).rejects.toMatchObject({ code: 'INTERPOLATION_FAILED' });
    expect(counters.interpolate).toBe(3);
    await engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 4, allowStacking: true });
    await engine.runWorkers(root, 'interpolate_master');
    await passMasterReview(engine, root);
    expect(counters.interpolate).toBe(4);
    status = await engine.status(root);
    expect(status.interpolation!.master!.completed!.multiplier).toBe(4);
    expect(status.output).toBe('exports/master.x4.mp4');
    expect(status.interpolation!.master!.previous?.some(item => item.outputPath === validPath)).toBe(true);
    expect(readFileSync(join(root, validPath)).equals(validSha)).toBe(true);
    // Corrupting a completed artifact triggers recomputation on the next explicit request, keeping old history.
    const completedPath = status.interpolation!.master!.completed!.outputPath!;
    writeFileSync(join(root, completedPath), 'corrupted-later');
    await engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 4, allowStacking: true });
    status = await engine.status(root);
    expect(status.interpolation!.master!.completed).toBeUndefined();
    expect(status.interpolation!.master!.previous?.some(item => item.outputPath === completedPath && item.staleReason === 'artifact_invalid')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Script version history and restore (V01-V13)
// ---------------------------------------------------------------------------

function hashFile(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function addRevision(root: string, config: any, mutate: (script: Record<string, any>) => void) {
  const store = new ProjectStore(root, config);
  return store.lock(() => {
    const state = store.state();
    const project = store.project();
    const script = parse(readFileSync(join(root, 'script.yaml'), 'utf8')) as Record<string, any>;
    script.revision = state.revision + 1;
    mutate(script);
    const validated = store.validate(script, project, state, state.briefSha256 ? store.brief(state) : undefined);
    const docSha = existsSync(join(root, 'script.md'))
      ? createHash('sha256').update(readFileSync(join(root, 'script.md'))).digest('hex')
      : undefined;
    store.writeScript(project, state, validated, docSha);
    return validated.script.revision;
  });
}

async function releaseSingleCodeShot(engine: Orchestrator, root: string) {
  expect(await renderCodeShot(engine, root, 'c1')).toMatchObject({ stage: 'style_checkpoint' });
  await engine.humanDecide(root, { type: 'approve_style' });
  await finishAudioAndMaster(engine, root);
  expect(await engine.next(root)).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'release_checkpoint' });
  await engine.humanDecide(root, { type: 'release' });
  expect((await engine.status(root)).stage).toBe('released');
}

describe('script version history and restore', () => {
  it('V04: distinguishes added, moved and modified shots without marking all later shots as rewritten', () => {
    const s1 = scriptSchema.parse(makeScript([codeShot('c1'), codeShot('c2'), codeShot('c3')]));
    const inserted = scriptSchema.parse(makeScript([codeShot('c1'), codeShot('cx'), codeShot('c2'), codeShot('c3')], '自然光', 2));
    const analysis = analyzeScriptDiff(s1, inserted);
    expect(analysis.stats).toMatchObject({ added: 1, removed: 0, moved: 0, modified: 0 });
    expect(analysis.shots.items.find(item => item.shotId === 'cx')?.change).toBe('added');
    expect(analysis.shots.items.find(item => item.shotId === 'c2')?.change).toBe('unchanged');
    expect(analysis.shots.items.find(item => item.shotId === 'c3')?.change).toBe('unchanged');
    const reordered = scriptSchema.parse(makeScript([codeShot('c1'), codeShot('c3'), codeShot('c2')], '自然光', 3));
    const moveAnalysis = analyzeScriptDiff(inserted, reordered);
    expect(moveAnalysis.stats.moved).toBeGreaterThanOrEqual(1);
    expect(moveAnalysis.stats.modified).toBe(0);
    expect(moveAnalysis.shots.items.find(item => item.shotId === 'c1')?.change).toBe('unchanged');
  });

  it('V01/V02/V03: lists only script revisions, reads history read-only and reports structural plus related-file changes', async () => {
    const { root, engine, config } = setup();
    await start(engine, root, makeScript([codeShot('c1')]));
    await releaseSingleCodeShot(engine, root);
    await addRevision(root, config, script => { script.shots[0].beats[0].action = '绘制柱状图并标注'; });
    put(root, 'shots/c1/code/index.html', '<html><body>v2 code</body></html>');
    gitCommitPaths(root, ['shots/c1/code/index.html'], 'Fix code for c1');
    await addRevision(root, config, script => { script.shots[0].beats[0].action = '绘制柱状图并标注数值'; });

    const versions = await engine.scriptVersions(root);
    expect(versions.available).toBe(true);
    expect(versions.entries.map(entry => entry.revision)).toEqual([3, 2, 1]);
    expect(versions.total).toBe(3);
    expect(versions.entries[0]).toMatchObject({ revision: 3, current: true, conflict: false, shotCount: 1 });
    expect(versions.entries[2]).toMatchObject({ revision: 1, published: true });
    expect(versions.published).toMatchObject({ present: true, known: true, revision: 1 });

    const headBefore = gitHead(root);
    const stateBefore = readFileSync(join(root, 'ledger/state.json'), 'utf8');
    const docBefore = readFileSync(join(root, 'script.md'), 'utf8');
    const v1 = versions.entries[2]!.commit;
    const v3 = versions.entries[0]!.commit;
    const detail = await engine.scriptVersion(root, v1);
    expect(detail).toMatchObject({ revision: 1, markdownSource: 'stored', restorable: true });
    expect(detail.markdown).toContain('绘制柱状图');
    const diff = await engine.scriptDiff(root, v1, v3);
    expect(diff.comparable).toBe(true);
    expect(diff.stats).toMatchObject({ added: 0, removed: 0, moved: 0, modified: 1 });
    const shotDiff = diff.shots.items.find(item => item.shotId === 'c1')!;
    expect(shotDiff.change).toBe('modified');
    expect(shotDiff.fields.some(field => field.change === 'modified' && field.after.includes('数值'))).toBe(true);
    expect(diff.relatedFiles.map(file => file.path)).toContain('shots/c1/code/index.html');
    expect(diff.relatedFiles.find(file => file.path === 'shots/c1/code/index.html')?.category).toBe('code');
    expect(diff.relatedNote).toContain('c1 的场景代码有变化');
    expect(diff.relatedNote).toContain('恢复剧本不会覆盖场景代码');
    expect(diff.textDiff).toContain('绘制柱状图');
    // Read-only calls never mutate HEAD, state or the director doc.
    expect(gitHead(root)).toBe(headBefore);
    expect(readFileSync(join(root, 'ledger/state.json'), 'utf8')).toBe(stateBefore);
    expect(readFileSync(join(root, 'script.md'), 'utf8')).toBe(docBefore);
    await expect(engine.scriptVersion(root, 'HEAD~1')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('V05/V06/V07/V10/V11: restores a released project as a new revision, archives the old film, is idempotent and preserves unrelated changes', async () => {
    const { root, engine, config, calls } = setup();
    await start(engine, root, makeScript([codeShot('c1')]));
    await releaseSingleCodeShot(engine, root);
    const releaseRecord = readReleaseRecords(root)[0]!;
    expect(releaseRecord.revision).toBe(1);
    expect(releaseRecord.archive_path).toBeTruthy();
    const archiveAbs = join(root, releaseRecord.archive_path!);
    expect(existsSync(archiveAbs)).toBe(true);
    const archiveSha = hashFile(archiveAbs);
    expect(archiveSha).toBe(releaseRecord.sha256);
    const deliverablePath = releaseRecord.output_path!;
    const deliverableSha = hashFile(join(root, deliverablePath));

    await addRevision(root, config, script => { script.shots[0].beats[0].action = '绘制柱状图 V2'; });
    await addRevision(root, config, script => { script.shots[0].title = '只改标题'; });
    expect((await engine.status(root)).revision).toBe(3);
    await engine.humanDecide(root, { type: 'set_auto_approve', enabled: true });
    const paidBefore = calls.length;
    const serialBefore = (await engine.status(root)).serial;

    // V11: unrelated tracked edit (unstaged), unrelated staged file and unrelated untracked file.
    put(root, 'notes/tracked.txt', 'base');
    gitCommitPaths(root, ['notes/tracked.txt'], 'Add unrelated note');
    put(root, 'notes/tracked.txt', 'unstaged edit');
    put(root, 'notes/staged.txt', 'staged content');
    execFileSync('git', ['add', '--', 'notes/staged.txt'], { cwd: root });
    put(root, 'notes/untracked.txt', 'untracked');

    const v1 = (await engine.scriptVersions(root)).entries.find(entry => entry.revision === 1)!.commit;
    const headBefore = gitHead(root);
    const stateBefore = readFileSync(join(root, 'ledger/state.json'), 'utf8');
    const preview = await engine.scriptRestorePreview(root, { targetCommit: v1, note: '恢复测试' });
    expect(preview.blocks).toEqual([]);
    expect(preview).toMatchObject({ restorable: true, sameAsCurrent: false, newRevision: 4 });
    expect(preview.current).toMatchObject({ revision: 3, serial: serialBefore, head: headBefore });
    expect(preview.target).toMatchObject({ revision: 1, commit: v1 });
    expect(preview.release).toMatchObject({ present: true, known: true, revision: 1, action: 'reuse' });
    expect(preview.release.summary).toContain('V1 成片保留');
    expect(preview.release.summary).toContain('V4 将进入剧本确认');
    expect(preview.resume).toMatchObject({ mode: 'shots', stage: 'code_video_author', index: 0, resetShots: ['c1'] });
    expect(preview.reviewMarkdown).toContain('V1 → V4');
    expect(preview.reviewMarkdown).toContain('本次仅创建新剧本版本，不启动生成、超分或发布');
    // Preview is read-only.
    expect(gitHead(root)).toBe(headBefore);
    expect(readFileSync(join(root, 'ledger/state.json'), 'utf8')).toBe(stateBefore);

    const input = {
      planId: preview.planId, planHash: preview.planHash, targetCommit: v1, note: '恢复测试',
      expiresAtMs: preview.expiresAtMs, expectedSerial: preview.current.serial,
      expectedRevision: preview.current.revision, expectedHead: preview.current.head,
    };
    const applied = await engine.scriptRestore(root, input);
    expect(applied).toMatchObject({
      ok: true, duplicate: false, revision: 4, fromRevision: 3, targetRevision: 1,
      restoredFromCommit: v1, stage: 'script_checkpoint', requiresConfirmation: true,
    });
    expect(applied.message).toBe('已创建 V4，内容来自 V1。原成片已保留。');

    const statusAfter = await engine.status(root);
    expect(statusAfter.stage).toBe('script_checkpoint');
    expect(statusAfter.autoApprove).toBe(true);
    expect(statusAfter.restoredFrom).toMatchObject({ revision: 1, fromRevision: 3, planId: preview.planId, note: '恢复测试' });
    expect(statusAfter.pendingRestoreConfirmation).toMatchObject({
      targetRevision: 1, newRevision: 4, mode: 'shots', resumeStage: 'code_video_author', resumeIndex: 0,
    });
    expect(calls.length).toBe(paidBefore);
    expect(statusAfter.publishedRelease).toMatchObject({ present: true, known: true, revision: 1 });

    // New revision content comes from V1; commit is tightly scoped and records the plan.
    const newScript = parse(readFileSync(join(root, 'script.yaml'), 'utf8')) as Record<string, any>;
    expect(newScript.revision).toBe(4);
    expect(newScript.shots[0].beats[0].action).toBe('绘制柱状图');
    const headAfter = gitHead(root)!;
    const log = execFileSync('git', ['log', '-1', '--format=%s%n%b', headAfter], { cwd: root, encoding: 'utf8' });
    expect(log).toContain('Restore script V1 as V4');
    expect(log).toContain('MVW-Restore-Plan: ' + preview.planId);
    const files = execFileSync('git', ['show', '--name-only', '--format=', headAfter], { cwd: root, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    expect(files).toContain('script.yaml');
    expect(files).toContain('ledger/script-restores.json');
    expect(files).not.toContain('notes/tracked.txt');
    expect(files).not.toContain('notes/staged.txt');
    expect(files).not.toContain('notes/untracked.txt');
    const porcelain = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
    expect(porcelain).toMatch(/ M notes\/tracked\.txt/);
    expect(porcelain).toMatch(/A  notes\/staged\.txt/);
    expect(porcelain).toContain('?? notes/untracked.txt');

    // Old film stays readable with unchanged hash, both archive and original deliverable.
    expect(hashFile(archiveAbs)).toBe(archiveSha);
    expect(hashFile(join(root, deliverablePath))).toBe(deliverableSha);

    // Duplicate retry with the same plan id returns the same version and writes nothing new.
    const headBeforeRetry = gitHead(root);
    const stateBeforeRetry = readFileSync(join(root, 'ledger/state.json'), 'utf8');
    const retry = await engine.scriptRestore(root, input);
    expect(retry).toMatchObject({ ok: true, duplicate: true, revision: 4, commit: headAfter });
    expect(gitHead(root)).toBe(headBeforeRetry);
    expect(readFileSync(join(root, 'ledger/state.json'), 'utf8')).toBe(stateBeforeRetry);
    const versionsAfter = await engine.scriptVersions(root);
    expect(versionsAfter.entries.map(entry => entry.revision)).toEqual([4, 3, 2, 1]);
    expect(versionsAfter.entries[0]).toMatchObject({ revision: 4, current: true, restoredFrom: { revision: 1 } });
    expect(versionsAfter.entries[0]!.summary).toContain('从 V1 恢复');

    const ticketAtRestore = await engine.next(root);
    expect(ticketAtRestore.code).toBe('BLOCKED_BY_HUMAN_CHECKPOINT');
    expect(ticketAtRestore.pendingRestoreConfirmation).toMatchObject({ targetRevision: 1, newRevision: 4 });
    expect(ticketAtRestore.restoredFrom).toMatchObject({ revision: 1 });
    // A second restore is blocked while confirmation is pending.
    const pendingPreview = await engine.scriptRestorePreview(root, { targetCommit: v1 });
    expect(pendingPreview.blocks.map(block => block.code)).toContain('RESTORE_CONFIRMATION_PENDING');

    // Auto approve never bypasses the restored draft confirmation; confirming resumes at the first needed stage.
    await engine.humanDecide(root, { type: 'approve_script' });
    const resumed = await engine.status(root);
    expect(resumed.stage).toBe('code_video_author');
    expect(resumed.pendingRestoreConfirmation).toBeNull();
    expect(resumed.restoredFrom).not.toBeNull();
    expect(calls.length).toBe(paidBefore);
  });

  it('V09: notes-only restore reuses media, keeps ledgers and resumes at release confirmation', async () => {
    const { root, engine, config, calls } = setup();
    await start(engine, root, makeScript([codeShot('c1')]));
    await releaseSingleCodeShot(engine, root);
    const stateBefore = ledger(root);
    await addRevision(root, config, script => { script.shots[0].dramatic_intent = '只改意图备注'; });
    const v1 = (await engine.scriptVersions(root)).entries.find(entry => entry.revision === 1)!.commit;
    const paidBefore = calls.length;
    const preview = await engine.scriptRestorePreview(root, { targetCommit: v1 });
    expect(preview.blocks).toEqual([]);
    expect(preview.resume).toMatchObject({ mode: 'notes', stage: 'release_checkpoint', index: 1, resetShots: [] });
    expect(preview.resume.reusableShots).toEqual(['c1']);
    expect(preview.counts.redo).toBe(0);
    expect(preview.summary.needsReview).toEqual([]);
    expect(preview.reviewMarkdown).toContain('无需重做或重新审片');
    const applied = await engine.scriptRestore(root, {
      planId: preview.planId, planHash: preview.planHash, targetCommit: v1, expiresAtMs: preview.expiresAtMs,
      expectedSerial: preview.current.serial, expectedRevision: preview.current.revision, expectedHead: preview.current.head,
    });
    expect(applied.revision).toBe(3);
    const stateAfter = ledger(root);
    expect(stateAfter.master).toBe(stateBefore.master);
    expect(stateAfter.output).toBe(stateBefore.output);
    expect(stateAfter.audio).toEqual(stateBefore.audio);
    expect(existsSync(join(root, stateBefore.master!))).toBe(true);
    expect(existsSync(join(root, stateBefore.output!))).toBe(true);
    expect(calls.length).toBe(paidBefore);
    expect(stateAfter.pendingRestoreConfirmation).toMatchObject({ mode: 'notes', resumeStage: 'release_checkpoint', resumeIndex: 1 });
    await engine.humanDecide(root, { type: 'approve_script' });
    expect((await engine.status(root)).stage).toBe('release_checkpoint');
    expect(calls.length).toBe(paidBefore);
  });

  it('V09: narration-only change keeps an approved AI video reusable and redoes only audio', async () => {
    const { root, engine, config, calls } = setup();
    const voiceAnchor = { anchor_id: 'narrator', kind: 'voice', name: '旁白', description: '旁白音色', voice_spec: { voice_id: 'v1' } };
    await start(engine, root, {
      ...makeScript([aiShot('a1', {
        anchor_refs: ['narrator'],
        audio: { mode: 'tts_voiceover', speaker_voice_anchor_id: 'narrator' },
        beats: [{ beat_id: 'b1', action: '窗边讲述', dialogue: [{ speaker: '旁白', text: '旧的旁白', role: 'narration', speaker_anchor_id: 'narrator' }] }],
      })]),
      anchors: { entities: [voiceAnchor], exclusions: [] },
    });
    put(root, 'exports/fake-a1.mp4', 'mock video');
    const store = new ProjectStore(root, config);
    await store.lock(() => {
      const state = store.state();
      state.shots.a1 = {
        attempt: 1, file: 'exports/fake-a1.mp4',
        probe: { width: 1366, height: 768, duration: 4, fps: 24, hasAudio: true },
        range: { in: 0, out: 4 },
        review: { summary: 'ok', videoReviewed: true, framesReviewed: true, issues: [] },
      };
      store.save(state);
    });
    await addRevision(root, config, script => { script.shots[0].beats[0].dialogue[0].text = '新的旁白'; });
    const v1 = (await engine.scriptVersions(root)).entries.find(entry => entry.revision === 1)!.commit;
    const preview = await engine.scriptRestorePreview(root, { targetCommit: v1 });
    expect(preview.blocks).toEqual([]);
    const impact = preview.shots.find(item => item.shotId === 'a1')!;
    expect(impact).toMatchObject({ action: 'review-audio', reusable: true, redo: false });
    expect(preview.resume).toMatchObject({ mode: 'audio', stage: 'tts', index: 1, resetShots: [], reusableShots: ['a1'] });
    expect(preview.summary.needsReview.some(text => text.includes('仅旁白/台词变化'))).toBe(true);
    expect(preview.summary.reusable.some(text => text.includes('a1'))).toBe(true);
    const paidBefore = calls.length;
    await engine.scriptRestore(root, {
      planId: preview.planId, planHash: preview.planHash, targetCommit: v1, expiresAtMs: preview.expiresAtMs,
      expectedSerial: preview.current.serial, expectedRevision: preview.current.revision, expectedHead: preview.current.head,
    });
    const stateAfter = ledger(root);
    expect(stateAfter.stage).toBe('script_checkpoint');
    expect(stateAfter.pendingRestoreConfirmation).toMatchObject({ mode: 'audio', resumeStage: 'tts', resumeIndex: 1 });
    expect(stateAfter.shots.a1).toMatchObject({ file: 'exports/fake-a1.mp4', range: { in: 0, out: 4 } });
    expect(existsSync(join(root, 'exports/fake-a1.mp4'))).toBe(true);
    expect(calls.length).toBe(paidBefore);
    await engine.humanDecide(root, { type: 'approve_script' });
    expect((await engine.status(root)).stage).toBe('tts');
    expect(calls.length).toBe(paidBefore);
  });

  it('V08/V12: refuses restore with UNKNOWN jobs or missing release archive and leaves project untouched', async () => {
    const { root, engine, config } = setup();
    await start(engine, root, makeScript([codeShot('c1')]));
    await releaseSingleCodeShot(engine, root);
    await addRevision(root, config, script => { script.shots[0].beats[0].action = 'V2 改动'; });
    const v1 = (await engine.scriptVersions(root)).entries.find(entry => entry.revision === 1)!.commit;
    const headBefore = gitHead(root);
    const stateBefore = readFileSync(join(root, 'ledger/state.json'), 'utf8');
    const now = new Date().toISOString();
    const job = {
      jobId: 'a'.repeat(64), attemptId: 't1', targetId: 'c1', kind: 'video', revision: 1, providerProfile: 'mock',
      estimatedCost: 1, payloadSha256: 'b'.repeat(64), referencePaths: [], status: 'unknown', createdAt: now, updatedAt: now,
    };
    writeFileSync(join(root, 'ledger/jobs.jsonl'), JSON.stringify(job) + '\n');
    const blocked = await engine.scriptRestorePreview(root, { targetCommit: v1 });
    expect(blocked.restorable).toBe(false);
    expect(blocked.blocks.map(block => block.code)).toContain('RESTORE_TASK_PENDING');
    expect(blocked.reviewMarkdown).toContain('当前无法恢复');
    await expect(engine.scriptRestore(root, {
      planId: blocked.planId, planHash: blocked.planHash, targetCommit: v1, expiresAtMs: blocked.expiresAtMs,
      expectedSerial: blocked.current.serial, expectedRevision: blocked.current.revision, expectedHead: blocked.current.head,
    })).rejects.toMatchObject({ code: 'RESTORE_TASK_PENDING' });
    expect(gitHead(root)).toBe(headBefore);
    expect(readFileSync(join(root, 'ledger/state.json'), 'utf8')).toBe(stateBefore);
    rmSync(join(root, 'ledger/jobs.jsonl'), { force: true });

    // A stale plan is rejected after the project changes.
    const preview = await engine.scriptRestorePreview(root, { targetCommit: v1 });
    expect(preview.restorable).toBe(true);
    await addRevision(root, config, script => { script.shots[0].beats[0].action = 'V3 改动'; });
    await expect(engine.scriptRestore(root, {
      planId: preview.planId, planHash: preview.planHash, targetCommit: v1, expiresAtMs: preview.expiresAtMs,
      expectedSerial: preview.current.serial, expectedRevision: preview.current.revision, expectedHead: preview.current.head,
    })).rejects.toMatchObject({ code: 'RESTORE_PLAN_STALE' });
    const revisionAfterStale = (await engine.status(root)).revision;
    expect(revisionAfterStale).toBe(3);

    // Missing archived and delivered files block restore before any write.
    const record = readReleaseRecords(root)[0]!;
    rmSync(join(root, record.archive_path!), { force: true });
    rmSync(join(root, record.output_path!), { force: true });
    const missing = await engine.scriptRestorePreview(root, { targetCommit: v1 });
    expect(missing.restorable).toBe(false);
    expect(missing.blocks.map(block => block.code)).toContain('RESTORE_RELEASE_FILE_MISSING');
  });

  it('V13: degrades safely for no git, missing markdown, old-format or conflicting versions', async () => {
    const { root, engine, config } = setup();
    const noGit = newRoot();
    const noGitList = await engine.scriptVersions(noGit);
    expect(noGitList).toMatchObject({ available: false, reason: 'NO_GIT', entries: [] });
    expect(existsSync(join(noGit, '.git'))).toBe(false);
    await expect(engine.scriptVersion(noGit, 'abcdef1')).rejects.toMatchObject({ code: 'VERSION_NOT_FOUND' });

    await start(engine, root, makeScript([codeShot('c1')]));
    await releaseSingleCodeShot(engine, root);
    const v1 = (await engine.scriptVersions(root)).entries[0]!.commit;

    // Old-format script without a committed director markdown.
    put(root, 'script.yaml', 'project_id: demo\nrevision: 90\nlegacy_field: true\n');
    put(root, 'script.md', '# 旧版导演稿\n手写内容\n');
    gitCommitPaths(root, ['script.yaml', 'script.md'], 'Legacy script format');
    const legacyCommit = gitHead(root)!;
    const legacy = await engine.scriptVersion(root, legacyCommit);
    expect(legacy.parseError).toBeTruthy();
    expect(legacy.restorable).toBe(false);
    expect(legacy.markdownSource).toBe('stored');
    expect(legacy.markdown).toContain('旧版导演稿');
    const legacyPreview = await engine.scriptRestorePreview(root, { targetCommit: legacyCommit });
    expect(legacyPreview.restorable).toBe(false);
    expect(legacyPreview.blocks.map(block => block.code)).toContain('RESTORE_TARGET_INCOMPATIBLE');
    const legacyDiff = await engine.scriptDiff(root, v1, legacyCommit);
    expect(legacyDiff.comparable).toBe(false);
    expect(legacyDiff.textDiff.length).toBeGreaterThan(0);

    // Valid script without script.md is rebuilt and flagged in the preview.
    const rebuiltScript = scriptSchema.parse(makeScript([codeShot('c1', { beats: [{ beat_id: 'b1', action: '无导演稿版本' }] })], '自然光', 91));
    put(root, 'script.yaml', stringify(rebuiltScript));
    rmSync(join(root, 'script.md'), { force: true });
    gitCommitPaths(root, ['script.yaml', 'script.md'], 'Script without markdown');
    const rebuiltCommit = gitHead(root)!;
    const rebuilt = await engine.scriptVersion(root, rebuiltCommit);
    expect(rebuilt.parseError).toBeUndefined();
    expect(rebuilt.markdownSource).toBe('rebuilt');
    expect(rebuilt.markdown).toContain('无导演稿版本');
    const rebuiltPreview = await engine.scriptRestorePreview(root, { targetCommit: rebuiltCommit });
    expect(rebuiltPreview.historicalMarkdownSource).toBe('rebuilt');
    expect(rebuiltPreview.historicalMarkdownNote).toContain('重建导演稿');

    // Cross-project historical script is blocked.
    const foreign = scriptSchema.parse({ ...makeScript([codeShot('c1')], '自然光', 92), project_id: 'other' });
    put(root, 'script.yaml', stringify(foreign));
    put(root, 'script.md', '# 其他项目\n');
    gitCommitPaths(root, ['script.yaml', 'script.md'], 'Foreign project script');
    const foreignCommit = gitHead(root)!;
    const foreignPreview = await engine.scriptRestorePreview(root, { targetCommit: foreignCommit });
    expect(foreignPreview.restorable).toBe(false);
    expect(foreignPreview.blocks.map(block => block.code)).toContain('RESTORE_PROJECT_MISMATCH');

    // Restore the real working script and state after history experiments.
    put(root, 'script.yaml', readFileSync(join(root, 'script.yaml'), 'utf8'));

    // Same revision with different content is flagged as a conflict and blocks restore.
    const originalRaw = execFileSync('git', ['show', v1 + ':script.yaml'], { cwd: root, encoding: 'utf8' });
    writeFileSync(join(root, 'script.yaml'), originalRaw);
    const store = new ProjectStore(root, config);
    await store.lock(() => {
      const state = store.state();
      state.scriptSha256 = createHash('sha256').update(originalRaw).digest('hex');
      state.revision = 1;
      state.stage = 'released';
      store.save(state);
    });
    const conflictRaw = originalRaw.replace('绘制柱状图', '冲突版本内容');
    writeFileSync(join(root, 'script.yaml'), conflictRaw);
    gitCommitPaths(root, ['script.yaml'], 'Conflicting same revision');
    writeFileSync(join(root, 'script.yaml'), originalRaw);
    const list = await engine.scriptVersions(root);
    expect(list.available).toBe(true);
    expect(list.entries.some(entry => entry.parseError)).toBe(true);
    expect(list.entries.some(entry => entry.conflict)).toBe(true);
  });
});
