import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Orchestrator } from '../src/engine/orchestrator.js';
import type { Executor } from '../src/cli/exec-runner.js';
import { providersSchema } from '../src/schemas/providers.js';
import { readJson, readYaml } from '../src/storage/fs-store.js';
import { runCli } from '../src/cli/mvw.js';
import { fileURLToPath } from 'node:url';

const roots: string[] = [];
function newRoot() {
  const root = mkdtempSync(join(tmpdir(), 'mvw-workflow-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function put(root: string, path: string, value: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
  return file;
}

const project = { project_id: 'demo', resolution: '768P', aspectRatio: '16:9', budgetCap: 50 };
const h3 = {
  shot_id: 'first', engine: 'h3_video', timing: { duration_sec: 4 },
  video_route: { mode: 't2va' }, continuity: { mode: 'chain_start' },
  audio: { mode: 'silent' }, beats: [{ beat_id: 'beat', action: '树影缓缓移动' }],
  acceptance: ['光线稳定'],
};
const code = {
  shot_id: 'chart', engine: 'hyperframes_code', timing: { duration_sec: 4 },
  code_video_spec: { visual_type: 'chart', data_payload: { labels: ['甲', '乙'], values: [2, 3] } },
  continuity: { mode: 'hard_cut' }, audio: { mode: 'silent' },
  beats: [{ beat_id: 'beat', action: '柱状图绘制完成' }], acceptance: ['数值正确'],
};
const tail = {
  ...h3, shot_id: 'tail', video_route: { mode: 'i2va_first' },
  continuity: { mode: 'tail_frame', from_shot_id: 'first' },
};
const script = (shots: Record<string, unknown>[] = [h3, code]) => ({
  schema_version: 1, project_id: 'demo', revision: 1, source: { init_mode: 'external_script' },
  global: { title: '演示', style_bible: '自然光', audio_strategy: 'hybrid' }, shots,
});

function setup(opts: { bgm?: string; ambiguous?: 'video' | 'image'; host?: boolean } = {}) {
  const root = newRoot();
  const calls: { path: string; body: unknown }[] = [];
  const commands: { name: string; argv: string[] }[] = [];
  let submitted = 0;
  const mediaDuration = new Map<string, number>();
  const interpolated = new Set<string>();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(['mock.minimax.invalid', 'mock.results.invalid']).toContain(url.hostname);
    const path = url.pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    calls.push({ path, body });
    if (path === '/v1/files/upload') return Response.json({ file: { file_id: 'ref-' + calls.length } });
    if (path === '/v2/video_generation') {
      submitted++;
      if (opts.ambiguous === 'video' && submitted === 1) throw new TypeError('mock disconnect');
      return Response.json({ task_id: 'v' + submitted });
    }
    if (path.startsWith('/v2/query/video_generation/')) {
      return Response.json({ status: 'Success', video_url: 'https://mock.results.invalid/video.mp4' });
    }
    if (path === '/v1/images/generations') {
      if (opts.ambiguous === 'image') throw new TypeError('mock disconnect');
      return Response.json({ data: { image_urls: ['https://mock.results.invalid/anchor.png'] } });
    }
    if (path === '/v1/t2a_v2') return Response.json({ data: { audio: '0102', subtitle_file: [{ text: '树影', start_ms: 0, end_ms: 500 }] } });
    if (path === '/v1/music_generation') {
      return opts.bgm ? Response.json({}, { status: 403 }) : Response.json({ data: { audio: '0102' } });
    }
    if (path === '/v1/speech_to_text') return Response.json({ segments: [{ speaker: 'S1', text: '树影' }] });
    if (url.hostname === 'mock.results.invalid') return new Response(Buffer.from('mock bytes'));
    throw new Error('Unexpected network call: ' + path);
  };

  const executor: Executor = async (name, argv) => {
    commands.push({ name, argv });
    const file = argv.at(-1)!;
    let stdout = '';
    if (name === 'mock-probe') {
      if (argv.includes('-show_frames')) stdout = JSON.stringify({ frames: [0, 1, 2, 3].map(n => ({ best_effort_timestamp_time: n })) });
      else {
        const audioOnly = file.endsWith('.wav');
        const png = file.endsWith('.png');
        const duration = mediaDuration.get(file) ?? (file.includes('master') ? 8 : 4);
        stdout = JSON.stringify({
          format: { duration: String(duration) },
          streams: [
            ...(audioOnly ? [] : [{ codec_type: 'video', codec_name: png ? 'png' : 'h264', width: 1366, height: 768, avg_frame_rate: interpolated.has(file) ? '48/1' : '24/1' }]),
            ...(png ? [] : [{ codec_type: 'audio', codec_name: 'aac', sample_rate: '16000', channels: 1 }]),
          ],
        });
      }
    } else if (['mock-ffmpeg', 'mock-hyperframes', 'mock-vsr', 'mock-upscale', 'mock-interpolate'].includes(name)) {
      const output = name === 'mock-hyperframes' || name === 'mock-interpolate' ? argv[1] : file;
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, 'mock output for ' + name);
      if (name === 'mock-hyperframes') mediaDuration.set(output, Number(argv[2]));
      else if (name === 'mock-interpolate') {
        interpolated.add(output);
        mediaDuration.set(output, mediaDuration.get(argv[0]) ?? (output.includes('master') ? 8 : 4));
      } else if (argv.includes('-i')) mediaDuration.set(output, mediaDuration.get(argv[argv.indexOf('-i') + 1]) ?? (output.includes('master') ? 8 : 4));
    } else throw new Error('Unexpected executable ' + name);
    return { stdout, stderr: '' };
  };
  const config = providersSchema.parse({
    ...(opts.host ? {} : { generationMode: 'platform' }),
    minimax: {
      baseUrl: 'https://mock.minimax.invalid', apiKeyEnv: 'MOCK_MVW_KEY', defaultTransport: 'http',
      video: { defaultModel: 'MiniMax-H3', defaultResolution: '768P', estimatedCostPerSec: 1 },
      image: { defaultModel: 'MiniMax-H3-Image', timeoutMs: 600000, maxRetries: 0, estimatedCost: 1 },
      speech: { defaultModel: 'speech-2.8-hd' }, asr: { model: 'asr-1.0' },
      music: { mode: 'api', model: 'music-3.0', ...(opts.bgm ? { fallbackMode: 'local_file', localFile: opts.bgm } : {}) },
    },
    tools: {
      ffmpeg: 'mock-ffmpeg', ffprobe: 'mock-probe',
      hyperframes: { executable: 'mock-hyperframes', args: ['{{input}}', '{{output}}', '{{duration}}'] },
      vsr: { executable: 'mock-vsr', args: ['{{input}}', '{{output}}'] },
      upscale: { executable: 'mock-upscale', args: ['{{input}}', '{{output}}'] },
      interpolate: { executable: 'mock-interpolate', args: ['{{input}}', '{{output}}', '{{multiplier}}'] },
    },
  });
  let credentialAvailable = true;
  const setCredentialAvailable = (available: boolean) => { credentialAvailable = available; };
  const engine = new Orchestrator(config, { fetch: fetcher, exec: executor, key: () => credentialAvailable ? 'mock-token' : undefined });
  return { root, calls, commands, engine, setCredentialAvailable };
}

async function ticket(engine: Orchestrator, root: string, role: string, result: unknown) {
  const next = await engine.next(root);
  expect(next.ticket?.role).toBe(role);
  expect(next.ticket?.aim).toBeTruthy();
  expect(next.ticket?.stepsSnapshot.length).toBeGreaterThan(0);
  return engine.submit(root, next.ticket!.ticketId, result);
}

async function plan(engine: Orchestrator, root: string, rawScript = script(), autoApprove = false) {
  await engine.projectInit(root, { ...project, autoApprove }, undefined, rawScript);
  if (!autoApprove) await engine.humanDecide(root, { type: 'approve_script' });
  await ticket(engine, root, 'references_author', {});
  if (!autoApprove) await engine.humanDecide(root, { type: 'approve_references' });
}

const review = { summary: '画面如稿', videoReviewed: true, framesReviewed: true, issues: [] };
async function videoToReview(engine: Orchestrator, root: string) {
  await ticket(engine, root, 'video_prompt', { prompt: '树影在静谧庭院中缓缓移动。' });
  for (const worker of ['video_submit', 'video_poll', 'media_qa'] as const) await engine.runWorkers(root, worker);
}

describe('workflow integration with injected MiniMax and tool mocks', () => {
  it('imports YAML through mvw, detects edits before either entry point and synchronizes revision', async () => {
    const { root, engine, calls } = setup();
    await engine.projectInit(root, project);
    const cfg = fileURLToPath(new URL('../config/providers.example.yaml', import.meta.url));
    const source = put(newRoot(), 'external.yaml', JSON.stringify(script()));
    const output: string[] = [];
    expect(await runCli(['import-script', '--config', cfg, '--project-dir', root, '--input-file', source], value => output.push(value))).toBe(0);
    expect(JSON.parse(output[0]).result.stage).toBe('script_checkpoint');
    expect(readYaml<{ initMode: string }>(join(root, 'project.yaml')).initMode).toBe('external_script');
    await engine.renderDoc(root, 'html');
    expect(readFileSync(join(root, 'script.preview.html'), 'utf8')).toContain('演示');
    const human = readFileSync(join(root, 'script.md'), 'utf8') + '\n<!-- 修改意见：改成清晨 -->\n';
    put(root, 'script.md', human);
    const next = await engine.next(root);
    expect(next).toMatchObject({ code: 'HUMAN_DOC_EDIT_DETECTED', ticket: { role: 'script_sync_from_md' } });
    expect(next.diff).toContain('+<!-- 修改意见：改成清晨 -->');
    expect(await engine.runWorkers(root)).toMatchObject({ code: 'HUMAN_DOC_EDIT_DETECTED' });
    await expect(engine.renderDoc(root)).rejects.toMatchObject({ code: 'HUMAN_DOC_EDIT_DETECTED' });
    expect(readFileSync(join(root, 'script.md'), 'utf8')).toBe(human);
    const revised = script();
    revised.revision = 2;
    revised.shots[0] = { ...h3, beats: [{ beat_id: 'beat', action: '清晨树影缓缓移动' }] };
    await engine.submit(root, next.ticket!.ticketId, { script: revised });
    expect(readFileSync(join(root, 'script.md'), 'utf8')).toContain('清晨树影缓缓移动');
    expect(readJson(join(root, 'ledger/plan-audit.json'))).toMatchObject({ passed: true, scriptRevision: 2 });
    expect(calls).toHaveLength(0);
  });

  it('runs H3 then HyperFrames in serial, shares review, keeps release manual, and gates both post-processors', async () => {
    const { root, engine, calls, commands, setCredentialAvailable } = setup();
    await plan(engine, root, script(), true);
    await expect(engine.runWorkers(root, 'vsr')).rejects.toMatchObject({ code: 'EXPLICIT_USER_REQUEST_REQUIRED' });
    await expect(engine.runWorkers(root, 'upscale')).rejects.toMatchObject({ code: 'EXPLICIT_USER_REQUEST_REQUIRED' });
    await videoToReview(engine, root);
    expect((await engine.next(root)).ticket?.context.video).toMatch(/^mm_file:\/\//);
    await ticket(engine, root, 'shot_review', review);
    expect((await engine.next(root)).ticket?.shotId).toBe('chart');
    expect(commands.some(x => x.argv.at(-1)?.endsWith('tail.png'))).toBe(false);
    put(root, 'shots/chart/code/index.html', '<html></html>');
    await ticket(engine, root, 'code_video_author', { entryHtml: 'shots/chart/code/index.html' });
    await engine.runWorkers(root, 'code_render');
    const callsBeforeQa = calls.length;
    setCredentialAvailable(false);
    await engine.runWorkers(root, 'media_qa');
    const localReview = (await engine.next(root)).ticket?.context;
    expect(calls).toHaveLength(callsBeforeQa);
    expect(localReview).toMatchObject({ reviewSource: 'local', localVideoPath: expect.stringMatching(/shot-chart-1\.mp4$/) });
    expect(localReview?.video).toBeUndefined();
    expect(localReview?.localFramePaths).toHaveLength(5);
    setCredentialAvailable(true);
    await ticket(engine, root, 'shot_review', { ...review, issues: [{ severity: 'minor', description: '边缘模糊' }] });
    expect(await engine.next(root)).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'human_checkpoint' });
    const shotFiles = (await engine.status(root)).reviewFiles;
    expect(shotFiles[0]).toEqual({ label: '待审镜头 chart', localPath: 'assets/shots/history/shot-chart-1.mp4' });
    expect(shotFiles.slice(1)).toHaveLength(5);
    await engine.humanDecide(root, { type: 'approve_shot', shotId: 'chart', in: 0, out: 4 });
    for (const operation of ['tts', 'bgm', 'asr'] as const) await engine.runWorkers(root, operation);
    put(root, 'composition/master.html', '<html></html>');
    await ticket(engine, root, 'master_composition', { entryHtml: 'composition/master.html' });
    await engine.runWorkers(root, 'master_render');
    expect(await engine.next(root)).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'release_checkpoint' });
    const releaseStatus = await engine.status(root);
    expect(releaseStatus.master).toBe('exports/master.mp4');
    expect(releaseStatus.reviewFiles).toEqual([{ label: '待发布成片', localPath: 'exports/master.mp4' }]);
    await expect(Promise.resolve().then(() => engine.humanDecide(root, { type: 'release' }, releaseStatus.serial - 1)))
      .rejects.toMatchObject({ code: 'APPROVAL_STALE' });
    expect(await engine.humanDecide(root, { type: 'release' }, releaseStatus.serial))
      .toMatchObject({ code: 'RELEASED', output: 'exports/master.mp4' });
    expect(calls.filter(call => call.path === '/v1/files/upload')).toHaveLength(1);
    expect(commands.filter(call => call.name === 'mock-hyperframes')).toHaveLength(2);
  });

  it('interpolates approved shots and the master only after explicit requests', async () => {
    const { root, engine, commands } = setup();
    await plan(engine, root, script());
    await expect(engine.runWorkers(root, 'interpolate')).rejects.toMatchObject({ code: 'EXPLICIT_USER_REQUEST_REQUIRED' });
    await expect(engine.runWorkers(root, 'interpolate_master')).rejects.toMatchObject({ code: 'EXPLICIT_USER_REQUEST_REQUIRED' });
    await videoToReview(engine, root);
    await ticket(engine, root, 'shot_review', review);
    await engine.humanDecide(root, { type: 'approve_shot', in: 0, out: 4 });
    put(root, 'shots/chart/code/index.html', '<html></html>');
    await ticket(engine, root, 'code_video_author', { entryHtml: 'shots/chart/code/index.html' });
    await engine.runWorkers(root, 'code_render');
    await engine.runWorkers(root, 'media_qa');
    await ticket(engine, root, 'shot_review', review);
    await engine.humanDecide(root, { type: 'approve_shot', in: 0, out: 4 });
    expect(await engine.next(root)).toMatchObject({ operation: 'tts' });
    await expect(engine.humanDecide(root, { type: 'request_interpolate' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await engine.humanDecide(root, { type: 'request_interpolate', shotIds: ['first'] });
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate' });
    await engine.runWorkers(root, 'interpolate');
    expect(commands.filter(entry => entry.name === 'mock-interpolate')).toHaveLength(1);
    expect(await engine.next(root)).toMatchObject({ operation: 'tts' });
    for (const operation of ['tts', 'bgm', 'asr'] as const) await engine.runWorkers(root, operation);
    put(root, 'composition/master.html', '<html></html>');
    await ticket(engine, root, 'master_composition', { entryHtml: 'composition/master.html' });
    await engine.runWorkers(root, 'master_render');
    expect((await engine.status(root)).stage).toBe('release_checkpoint');
    await engine.humanDecide(root, { type: 'request_interpolate', master: true, multiplier: 2 });
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate_master' });
    await engine.runWorkers(root, 'interpolate_master');
    const status = await engine.status(root);
    expect(status.output).toBe('exports/master.x2.mp4');
    expect(status.reviewFiles).toEqual([{ label: '待发布成片', localPath: 'exports/master.x2.mp4' }]);
    expect(commands.filter(entry => entry.name === 'mock-interpolate')).toHaveLength(2);
  });

  it('fills interpolation fields for ledgers written before the feature existed', async () => {
    const { root, engine } = setup();
    await plan(engine, root, script([h3]));
    const file = join(root, 'ledger/state.json');
    const legacy = JSON.parse(readFileSync(file, 'utf8'));
    legacy.explicitRequests = { vsrShots: [], upscale2k: false };
    writeFileSync(file, JSON.stringify(legacy));
    expect((await engine.status(root)).explicitRequests).toMatchObject({
      vsrShots: [], upscale2k: false, interpolateShots: [], interpolateMaster: false, interpolateMultiplier: 2,
    });
    await videoToReview(engine, root);
    await ticket(engine, root, 'shot_review', review);
    await engine.humanDecide(root, { type: 'approve_shot', in: 0, out: 4 });
    expect(await engine.next(root)).toMatchObject({ operation: 'tts' });
    await engine.humanDecide(root, { type: 'request_interpolate', shotIds: ['first'] });
    expect(await engine.next(root)).toMatchObject({ operation: 'interpolate' });
  });

  it('extracts the selected previous frame only when a subsequent shot requests it', async () => {
    const { root, engine, commands, calls } = setup();
    await plan(engine, root, script([h3, tail]));
    await videoToReview(engine, root);
    await ticket(engine, root, 'shot_review', review);
    await engine.humanDecide(root, { type: 'approve_shot', in: 0, out: 2.5 });
    expect(await engine.next(root)).toMatchObject({ operation: 'tail' });
    await engine.runWorkers(root, 'tail');
    expect(commands.find(entry => entry.argv.at(-1)?.endsWith('-tail.png') || /assets[\\/]tails/.test(entry.argv.at(-1) ?? ''))?.argv).toContain('select=eq(n\\,2)');
    expect((await engine.next(root)).ticket?.context.tailFrame).toMatch(/assets\/tails/);
    await ticket(engine, root, 'video_prompt', { prompt: '树影穿过门廊' });
    await engine.runWorkers(root, 'video_submit');
    const last = calls.filter(call => call.path === '/v2/video_generation').at(-1);
    expect(last?.body).toMatchObject({ ratio: 'adaptive', content: [{ type: 'text' }, { type: 'image_url', role: 'first_frame' }] });
  });

  it('requires feedback that changes action to be synchronized before another paid job', async () => {
    const { root, engine, calls } = setup();
    await plan(engine, root, script());
    await videoToReview(engine, root);
    await ticket(engine, root, 'shot_review', review);
    await engine.humanDecide(root, { type: 'reject_shot', feedback: '修改动作，树影从左到右移动' });
    expect((await engine.runWorkers(root)).ticket?.role).toBe('script_sync');
    const revised = script();
    revised.revision = 2;
    revised.shots[0] = { ...h3, beats: [{ beat_id: 'beat', action: '树影从左到右移动' }] };
    await ticket(engine, root, 'script_sync', { script: revised });
    expect((await engine.next(root)).ticket?.role).toBe('video_prompt');
    expect(calls.filter(call => call.path === '/v2/video_generation')).toHaveLength(1);
  });

  it('locks an ambiguous paid video even with auto-approve, then resumes a verified remote task', async () => {
    const { root, engine, calls } = setup({ ambiguous: 'video' });
    await plan(engine, root, script(), true);
    await ticket(engine, root, 'video_prompt', { prompt: '树影移动' });
    await expect(engine.runWorkers(root)).rejects.toMatchObject({ code: 'UNKNOWN' });
    const status = await engine.status(root);
    expect(await engine.runWorkers(root)).toMatchObject({ code: 'UNKNOWN_JOB_LOCKED' });
    expect(calls.filter(call => call.path === '/v2/video_generation')).toHaveLength(1);
    await engine.humanDecide(root, { type: 'resolve_unknown', jobId: status.unknownJobs[0].jobId, taskId: 'verified', evidence: 'mock task history' });
    expect(await engine.next(root)).toMatchObject({ operation: 'video_poll' });
    await engine.runWorkers(root);
    expect(calls.at(-1)?.path).toBe('/video.mp4');
    expect(calls.some(call => call.path === '/v2/query/video_generation/verified')).toBe(true);
  });

  it('rejects conflicting narrator bindings before the first shot and accepts the corrected binding', async () => {
    const { root, engine, calls } = setup({ host: true });
    const ids = ['opening', 'ending'];
    const raw = {
      ...script(ids.map(id => ({
        ...h3, shot_id: id, anchor_refs: [id], audio: { mode: 'tts_voiceover', speaker_voice_anchor_id: id },
        beats: [{ beat_id: 'b1', action: '树影移动', dialogue: [{ speaker: '旁白', text: '树影' }] }],
      }))),
      anchors: { entities: ids.map(anchor_id => ({ anchor_id, kind: 'voice', name: anchor_id, description: '同一旁白' })) },
    };
    await engine.projectInit(root, { ...project, autoApprove: true }, undefined, raw);
    const bind = (end: string) => ticket(engine, root, 'references_author', {
      voices: [{ anchorId: 'opening', voiceId: 'voice-a' }, { anchorId: 'ending', voiceId: end }],
    });
    await expect(bind('voice-b')).rejects.toMatchObject({ code: 'NARRATION_VOICE_MISMATCH' });
    expect((await bind('voice-a')).ticket?.role).toBe('video_prompt');
    expect(calls).toEqual([]);
  });

  it('runs TTS, cloud BGM with a local fallback, then ASR in that order', async () => {
    const bgm = put(newRoot(), 'manual.wav', 'synthetic local audio');
    const { root, engine, calls } = setup({ bgm });
    const ownScript = {
      ...script([{
        ...h3, anchor_refs: ['voice'], audio: { mode: 'tts_voiceover', speaker_voice_anchor_id: 'voice' },
        beats: [{ beat_id: 'beat', action: '树影移动', dialogue: [{ speaker: '旁白', text: '树影' }] }],
      }]),
      anchors: { entities: [{ anchor_id: 'voice', kind: 'voice', name: '旁白', description: '自然口吻', voice_spec: { voice_id: 'mock-voice' } }] },
      post_production: { audio_tracks: [{ kind: 'bgm', track_id: 'music', description: '舒缓弦乐' }] },
    };
    await plan(engine, root, ownScript, true);
    await videoToReview(engine, root);
    await ticket(engine, root, 'shot_review', review);
    for (const operation of ['tts', 'bgm', 'asr'] as const) await engine.runWorkers(root, operation);
    const audioCalls = calls.filter(call => ['/v1/t2a_v2', '/v1/music_generation', '/v1/speech_to_text'].includes(call.path));
    expect(audioCalls.map(call => call.path)).toEqual(['/v1/t2a_v2', '/v1/music_generation', '/v1/speech_to_text']);
    expect(audioCalls[0].body).toMatchObject({ subtitle_enable: true, subtitle_type: 'word', voice_setting: { voice_id: 'mock-voice' } });
    expect((audioCalls[2].body as FormData).get('timestamp_level')).toBe('word');
    expect(readFileSync(join(root, 'assets/audio/r1/bgm.wav'), 'utf8')).toBe('synthetic local audio');
  });

  it('defers resolution to the AI video prompt stage and lets projects omit budgetCap', async () => {
    const { root, engine, calls } = setup();
    await engine.projectInit(root, { project_id: 'demo', aspectRatio: '16:9', autoApprove: true }, undefined, script());
    await ticket(engine, root, 'references_author', {});
    const promptTicket = await engine.next(root);
    expect(promptTicket.ticket?.role).toBe('video_prompt');
    expect(promptTicket.ticket?.context).toMatchObject({
      model: 'MiniMax-H3', allowedResolutions: ['480P', '768P', '2K'], resolutionRequired: true,
    });
    await expect(ticket(engine, root, 'video_prompt', { prompt: '树影在静谧庭院中缓缓移动。' }))
      .rejects.toMatchObject({ code: 'RESOLUTION_REQUIRED' });
    await ticket(engine, root, 'video_prompt', { prompt: '树影在静谧庭院中缓缓移动。', resolution: '480P' });
    await engine.runWorkers(root, 'video_submit');
    const last = calls.filter(call => call.path === '/v2/video_generation').at(-1);
    expect(last?.body).toMatchObject({ model: 'MiniMax-H3', resolution: '480P' });
  });

  it('host video work uses the shot resolution chosen at the video prompt stage and has no budget cap by default', async () => {
    const { root, engine, calls } = setup({ host: true });
    await engine.projectInit(root, { project_id: 'demo', aspectRatio: '16:9', videoModel: 'MiniMax-H3-MG', autoApprove: true }, undefined, script([h3]));
    await ticket(engine, root, 'references_author', {});
    const promptTicket = await engine.next(root);
    expect(promptTicket.ticket?.role).toBe('video_prompt');
    expect(promptTicket.ticket?.context).toMatchObject({
      model: 'MiniMax-H3-MG', allowedResolutions: ['768P', '2K'], resolutionRequired: true,
    });
    await expect(ticket(engine, root, 'video_prompt', { prompt: '树影在静谧庭院中缓缓移动。' }))
      .rejects.toMatchObject({ code: 'RESOLUTION_REQUIRED' });
    await expect(ticket(engine, root, 'video_prompt', { prompt: '树影在静谧庭院中缓缓移动。', resolution: '480P' }))
      .rejects.toThrow(/not supported/);
    await ticket(engine, root, 'video_prompt', { prompt: '树影在静谧庭院中缓缓移动。', resolution: '768P' });
    const next = await engine.next(root);
    expect(next.code).toBe('TICKET_READY');
    expect(next.ticket?.role).toBe('host_media');
    expect(next.ticket?.context).toMatchObject({
      kind: 'video', outputs: ['first'], budgetCap: null,
      request: { model: 'MiniMax-H3-MG', resolution: '768P' },
    });
    expect(calls).toEqual([]);
  });

  it('uses host media tickets by default and completes the media pipeline with no key or platform calls', async () => {
    const bgm = put(newRoot(), 'existing-bgm.wav', 'mock local fallback');
    const { root, engine, calls, setCredentialAvailable } = setup({ host: true, bgm });
    setCredentialAvailable(false);
    const ownScript = {
      ...script([{
        ...h3, anchor_refs: ['voice', 'portrait'], audio: { mode: 'tts_voiceover', speaker_voice_anchor_id: 'voice' },
        beats: [{ beat_id: 'beat', action: '树影移动', dialogue: [{ speaker: '旁白', text: '树影' }, { speaker: '解说', text: '移动' }] }],
      }]),
      anchors: { entities: [
        { anchor_id: 'voice', kind: 'voice', name: '旁白', description: '自然口吻', voice_spec: { voice_id: 'mock-voice' } },
        { anchor_id: 'portrait', kind: 'character', name: '演员', description: '浅灰外套' },
      ] },
      post_production: { audio_tracks: [{ kind: 'bgm', track_id: 'music', description: '舒缓弦乐' }] },
    };
    await engine.projectInit(root, { ...project, autoApprove: true }, undefined, ownScript);
    await ticket(engine, root, 'references_author', {
      images: [{ anchorId: 'portrait', request: { prompt: '浅灰外套角色的自然光肖像', area: '2K' } }],
    });
    expect((await engine.next(root)).ticket?.context).toMatchObject({ kind: 'image', outputs: ['portrait'] });
    await ticket(engine, root, 'host_media', { assets: [{ id: 'portrait', localPath: put(root, 'imports/portrait.png', 'mock image') }] });
    await ticket(engine, root, 'video_prompt', { prompt: '浅灰外套的演员站在庭院中，树影缓慢移动' });
    const video = await engine.runWorkers(root, 'video_submit');
    expect(video.ticket?.context).toMatchObject({ kind: 'video', outputs: ['first'], claimed: false });
    const id = video.ticket!.ticketId;
    await expect(engine.submit(root, id, { claim: true, provider: 'other', tool: 'other_tool' })).rejects.toThrow();
    const claim = { claim: true, provider: 'minimax', tool: 'native_h3_fixture' };
    await engine.submit(root, id, claim);
    expect((await engine.next(root)).ticket?.context).toMatchObject({ claimed: true, claimedTool: 'native_h3_fixture', providerPolicy: 'minimax_only' });
    await expect(engine.submit(root, id, claim)).rejects.toMatchObject({ code: 'HOST_WORK_ALREADY_CLAIMED' });
    await engine.submit(root, id, { assets: [{ id: 'first', localPath: put(root, 'imports/first.mp4', 'mock video') }] });
    await engine.runWorkers(root, 'media_qa');
    expect((await engine.next(root)).ticket?.context).toMatchObject({ reviewSource: 'local' });
    await ticket(engine, root, 'shot_review', review);
    expect((await engine.next(root)).ticket?.context).toMatchObject({
      kind: 'speech', outputs: ['tts-first-1', 'tts-first-2'],
      request: { lines: [1, 2].map(() => ({ narration: true, voice_setting: { voice_id: 'mock-voice' } })) },
    });
    const first = { id: 'tts-first-1', localPath: put(root, 'imports/voice.wav', 'mock voice'), voiceId: 'mock-voice' };
    const last = { id: 'tts-first-2', localPath: put(root, 'imports/end.wav', 'mock end') };
    await expect(ticket(engine, root, 'host_media', { assets: [first, last] }))
      .rejects.toMatchObject({ code: 'NARRATION_VOICE_REQUIRED' });
    await expect(ticket(engine, root, 'host_media', { assets: [first, { ...last, voiceId: 'other' }] }))
      .rejects.toMatchObject({ code: 'NARRATION_VOICE_MISMATCH' });
    expect(existsSync(join(root, 'assets/audio/r1/tts-first-1.wav'))).toBe(false);
    await ticket(engine, root, 'host_media', { assets: [first, { ...last, voiceId: 'mock-voice' }] });
    expect((await engine.runWorkers(root)).ticket?.context).toMatchObject({ kind: 'music', outputs: ['bgm'], localWorker: 'bgm' });
    expect(existsSync(join(root, 'assets/audio/r1/bgm.wav'))).toBe(false);
    await ticket(engine, root, 'host_media', { assets: [{ id: 'bgm', localPath: put(root, 'imports/bgm.wav', 'mock music') }] });
    const subtitle = put(root, 'imports/transcript.json', JSON.stringify({ segments: [{ start_sec: 0, end_sec: 1, text: '树影' }] }));
    await ticket(engine, root, 'host_media', { assets: [{ id: 'subtitles', localPath: subtitle }] });
    expect((await engine.next(root)).ticket?.role).toBe('master_composition');
    expect(calls).toEqual([]);
  });
});


it('keeps ambiguous image generation locked until the director records verified files', async () => {
  const { root, engine, calls } = setup({ ambiguous: 'image' });
  const withAnchor = {
    ...script(),
    anchors: { entities: [{ anchor_id: 'portrait', kind: 'character', name: '演员', description: '身穿浅灰外套' }] },
  };
  await engine.projectInit(root, { ...project, autoApprove: true }, undefined, withAnchor);
  await ticket(engine, root, 'references_author', {
    images: [{ anchorId: 'portrait', request: { prompt: '浅灰外套角色的自然光肖像', area: '2K' } }],
  });
  await expect(engine.runWorkers(root, 'images')).rejects.toMatchObject({ code: 'UNKNOWN' });
  expect(await engine.runWorkers(root)).toMatchObject({ code: 'UNKNOWN_JOB_LOCKED' });
  expect(calls.filter(call => call.path === '/v1/images/generations')).toHaveLength(1);
  const pending = (await engine.status(root)).unknownJobs[0];
  put(root, 'assets/recovered.png', 'mock returned portrait');
  await engine.humanDecide(root, {
    type: 'resolve_unknown', jobId: pending.jobId, taskId: 'verified-image', evidence: 'mock account history',
    resultPaths: ['assets/recovered.png'],
  });
  expect((await engine.next(root)).ticket?.role).toBe('video_prompt');
  expect(calls.filter(call => call.path === '/v1/images/generations')).toHaveLength(1);
});

it('syncs a dirty director draft while an accepted video remains recoverable', async () => {
  const { root, engine, calls } = setup();
  await plan(engine, root, script(), true);
  await ticket(engine, root, 'video_prompt', { prompt: '树影在庭院移动' });
  await engine.runWorkers(root, 'video_submit');
  const original = readFileSync(join(root, 'script.md'), 'utf8');
  put(root, 'script.md', original + '\n晨间色温\n');
  expect(await engine.runWorkers(root, 'video_poll')).toMatchObject({ code: 'HUMAN_DOC_EDIT_DETECTED' });
  expect(calls.some(call => call.path.startsWith('/v2/query'))).toBe(false);
  const revised = script();
  revised.revision = 2;
  revised.shots[0] = { ...h3, beats: [{ beat_id: 'beat', action: '清晨的树影移动' }] };
  await ticket(engine, root, 'script_sync_from_md', { script: revised });
  expect(await engine.next(root)).toMatchObject({ operation: 'video_poll', revision: 2 });
  await engine.runWorkers(root, 'video_poll');
  expect((await engine.next(root)).ticket?.role).toBe('video_prompt');
  expect(calls.filter(call => call.path === '/v2/video_generation')).toHaveLength(1);
  expect(calls.filter(call => call.path === '/video.mp4')).toHaveLength(1);
});

