import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Orchestrator } from '../src/engine/orchestrator.js';
import type { Executor } from '../src/cli/exec-runner.js';
import { providersSchema } from '../src/schemas/providers.js';
import { readJson } from '../src/storage/fs-store.js';

const roots: string[] = [];
function newRoot() {
  const root = mkdtempSync(join(tmpdir(), 'mvw-lookahead-'));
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

const aiShot = (id: string, extra: Record<string, unknown> = {}) => ({
  shot_id: id, engine: 'h3_video', timing: { duration_sec: 4 },
  video_route: { mode: 't2va' }, continuity: { mode: 'hard_cut' }, audio: { mode: 'silent' },
  beats: [{ beat_id: 'b1', action: '树影缓缓移动' }], acceptance: ['光线稳定'], ...extra,
});

const codeShot = (id: string, extra: Record<string, unknown> = {}) => ({
  shot_id: id, engine: 'hyperframes_code', timing: { duration_sec: 4 },
  code_video_spec: { visual_type: 'chart', data_payload: { labels: ['甲', '乙'], values: [2, 3] } },
  continuity: { mode: 'hard_cut' }, audio: { mode: 'silent' },
  beats: [{ beat_id: 'b1', action: '绘制柱状图' }], acceptance: ['数值正确'], ...extra,
});

const makeScript = (shots: Record<string, unknown>[], revision = 1) => ({
  schema_version: 1, project_id: 'demo', revision, source: { init_mode: 'external_script' },
  global: { title: '演示', style_bible: '自然光', audio_strategy: 'hybrid' }, shots,
});

function setup(opts: { host?: boolean } = {}) {
  const root = newRoot();
  let submitted = 0;
  let queryStatus: 'Processing' | 'Success' | 'Failed' = 'Processing';
  const queryCalls: string[] = [];

  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (path === '/v1/files/upload') return Response.json({ file: { file_id: 'ref-1' } });
    if (path === '/v2/video_generation') {
      submitted++;
      return Response.json({ task_id: 'v' + submitted });
    }
    if (path.startsWith('/v2/query/video_generation/')) {
      queryCalls.push(path);
      if (queryStatus === 'Processing') return Response.json({ status: 'Processing' });
      if (queryStatus === 'Failed') return Response.json({ status: 'Failed' });
      return Response.json({ status: 'Success', video_url: 'https://mock.results.invalid/video.mp4' });
    }
    if (url.hostname === 'mock.results.invalid') return new Response(Buffer.from('mock mp4 bytes'));
    throw new Error('Unexpected fetch: ' + path);
  };

  const executor: Executor = async (name, argv) => {
    const last = argv.at(-1)!;
    if (name === 'mock-probe') {
      if (argv.includes('-show_frames')) {
        return { stdout: JSON.stringify({ frames: [0, 1, 2, 3].map(n => ({ best_effort_timestamp_time: n })) }), stderr: '' };
      }
      return {
        stdout: JSON.stringify({
          format: { duration: '4' },
          streams: [
            { codec_type: 'video', codec_name: 'h264', width: 1366, height: 768, avg_frame_rate: '24/1' },
            { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 },
          ],
        }),
        stderr: '',
      };
    }
    if (name === 'mock-hyperframes') {
      put(root, argv[1].replace(root, '').replace(/^[\\/]+/, ''), 'mock code mp4');
      return { stdout: '', stderr: '' };
    }
    if (name === 'mock-ffmpeg') {
      mkdirSync(dirname(last), { recursive: true });
      writeFileSync(last, 'mock frame');
      return { stdout: '', stderr: '' };
    }
    throw new Error('Unexpected exec: ' + name);
  };

  const config = providersSchema.parse({
    ...(opts.host ? { generationMode: 'host' } : { generationMode: 'platform' }),
    minimax: {
      baseUrl: 'https://mock.minimax.invalid', apiKeyEnv: 'MOCK_MVW_KEY', defaultTransport: 'http',
      video: { defaultModel: 'MiniMax-H3', defaultResolution: '768P', estimatedCostPerSec: 1 },
      image: { defaultModel: 'MiniMax-H3-Image', timeoutMs: 600000, maxRetries: 0, estimatedCost: 1 },
      speech: { defaultModel: 'speech-2.8-hd' }, asr: { model: 'asr-1.0' },
      music: { mode: 'api', model: 'music-3.0' },
    },
    tools: {
      ffmpeg: 'mock-ffmpeg', ffprobe: 'mock-probe',
      hyperframes: { executable: 'mock-hyperframes', args: ['{{input}}', '{{output}}', '{{duration}}'] },
    },
  });
  const engine = new Orchestrator(config, { fetch: fetcher, exec: executor, key: () => 'mock-token' });
  return {
    root, engine, queryCalls,
    setQueryStatus: (status: 'Processing' | 'Success' | 'Failed') => { queryStatus = status; },
  };
}

async function start(
  engine: Orchestrator, root: string, shots: Record<string, unknown>[],
  reviewPolicy: Record<string, string> = { codeVideo: 'style_once', aiVideo: 'per_shot' },
) {
  await engine.projectInit(root, { project_id: 'demo', resolution: '768P', aspectRatio: '16:9', budgetCap: 50, reviewPolicy }, undefined, makeScript(shots));
  await engine.humanDecide(root, { type: 'approve_script' });
  const refTicket = await engine.next(root);
  await engine.submit(root, refTicket.ticket!.ticketId, {});
  await engine.humanDecide(root, { type: 'approve_references' });
}

const reviewOk = {
  summary: '画面如稿',
  videoReviewed: true,
  framesReviewed: true,
  inspectionMethod: 'm4_video_native' as const,
  observedTimeline: [
    { atSec: 0.5, visual: '首段构图与配色清晰稳定' },
    { atSec: 3.5, visual: '尾段画面完整无伪影' },
  ],
  issues: [],
};

async function authorAndRenderCode(engine: Orchestrator, root: string, shotId: string) {
  put(root, `shots/${shotId}/code/index.html`, `<html><body>${shotId}</body></html>`);
  const t = await engine.next(root);
  expect(t.ticket?.role).toBe('code_video_author');
  expect(t.ticket?.shotId).toBe(shotId);
  await engine.submit(root, t.ticket!.ticketId, { entryHtml: `shots/${shotId}/code/index.html` });
  await engine.runWorkers(root, 'code_render');
  const qa = await engine.runWorkers(root, 'media_qa');
  expect(qa.ticket?.role).toBe('shot_review');
  return engine.submit(root, qa.ticket!.ticketId, reviewOk);
}

describe('AI wait-time lookahead scheduling for hyperframes_code shots', () => {
  it('platform mode: parks pending AI video, produces subsequent code shots, opportunistically polls, and skips completed code shots', async () => {
    const { root, engine, setQueryStatus, queryCalls } = setup();
    await start(engine, root, [aiShot('s01'), codeShot('s02'), codeShot('s03'), aiShot('s04')]);

    // Submit s01 prompt and start remote generation
    const p1 = await engine.next(root);
    expect(p1.ticket?.role).toBe('video_prompt');
    expect(p1.ticket?.shotId).toBe('s01');
    await engine.submit(root, p1.ticket!.ticketId, { prompt: '树影缓缓移动' });
    await engine.runWorkers(root, 'video_submit');

    // First video_poll sees Processing -> automatically pivots to s02 code_video_author
    const afterPoll = await engine.runWorkers(root, 'video_poll');
    expect(afterPoll.code).toBe('TICKET_READY');
    expect(afterPoll.ticket?.role).toBe('code_video_author');
    expect(afterPoll.ticket?.shotId).toBe('s02');
    expect(afterPoll.ticket?.context.backgroundVideo).toMatchObject({ shotId: 's01', kind: 'platform', status: 'generating' });

    const midStatus = await engine.status(root);
    expect(midStatus.active_shot_id).toBe('s02');
    expect(midStatus.backgroundVideo).toMatchObject({ shotId: 's01', status: 'generating' });
    const stepStatus = (id: string) => midStatus.stepsSnapshot.find(s => s.shotId === id)?.status;
    expect(stepStatus('s01')).toBe('in_progress');
    expect(stepStatus('s02')).toBe('in_progress');
    expect(stepStatus('s03')).toBe('pending');

    // Author, render & QA s02 -> hits style_checkpoint while s01 stays in_progress
    const s02Qa = await authorAndRenderCode(engine, root, 's02');
    expect(s02Qa).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'style_checkpoint', active_shot_id: 's02' });
    expect(s02Qa.stepsSnapshot.find(s => s.shotId === 's01')?.status).toBe('in_progress');
    expect(s02Qa.stepsSnapshot.find(s => s.shotId === 's02')?.status).toBe('blocked');

    // Approve style on s02 -> moves to s03
    const afterStyle = await engine.humanDecide(root, { type: 'approve_style' });
    expect(afterStyle.code).toBe('TICKET_READY');
    expect(afterStyle.ticket?.role).toBe('code_video_author');
    expect(afterStyle.ticket?.shotId).toBe('s03');
    expect(afterStyle.stepsSnapshot.find(s => s.shotId === 's02')?.status).toBe('done');

    // Now remote s01 finishes while Agent works on s03!
    setQueryStatus('Success');
    const pollsBefore = queryCalls.length;
    const s03Qa = await authorAndRenderCode(engine, root, 's03');
    // s03 auto-approved via confirmed style group AND opportunistic poll reaped s01 -> back to s01 media_qa!
    expect(queryCalls.length).toBeGreaterThan(pollsBefore);
    expect(s03Qa).toMatchObject({ code: 'WORKER_REQUIRED', operation: 'media_qa', active_shot_id: 's01' });
    expect(s03Qa.backgroundVideo).toBeNull();

    // Finish s01 media_qa -> shot_review -> approve_shot -> advance skips s02 & s03 directly to s04!
    await engine.runWorkers(root, 'media_qa');
    const revTicket = await engine.next(root);
    expect(revTicket.ticket?.role).toBe('shot_review');
    expect(revTicket.ticket?.shotId).toBe('s01');
    await engine.submit(root, revTicket.ticket!.ticketId, reviewOk);
    const afterApprove = await engine.humanDecide(root, { type: 'approve_shot', shotId: 's01', in: 0, out: 4 });
    expect(afterApprove.code).toBe('TICKET_READY');
    expect(afterApprove.ticket?.role).toBe('video_prompt');
    expect(afterApprove.ticket?.shotId).toBe('s04');

    const state = readJson<Record<string, any>>(join(root, 'ledger/state.json'));
    expect(state.index).toBe(3);
    expect(state.shots.s02.range).toEqual({ in: 0, out: 4 });
    expect(state.shots.s03.range).toEqual({ in: 0, out: 4 });
    expect(state.shots.s02.lookaheadCompleted).toBeUndefined();
    expect(state.shots.s03.lookaheadCompleted).toBeUndefined();
  });

  it('platform mode: explicit video_poll during checkpoint preserves checkpoint and resumes AI shot once approved; handles remote failure cleanly', async () => {
    const { root, engine, setQueryStatus } = setup();
    await start(engine, root, [aiShot('s01'), codeShot('s02'), codeShot('s03')]);

    const p1 = await engine.next(root);
    await engine.submit(root, p1.ticket!.ticketId, { prompt: '树影缓缓移动' });
    await engine.runWorkers(root, 'video_submit');
    await engine.runWorkers(root, 'video_poll');
    await authorAndRenderCode(engine, root, 's02');
    expect((await engine.next(root)).stage).toBe('style_checkpoint');

    // Explicit poll while paused at style_checkpoint downloads s01 without interrupting style_checkpoint
    setQueryStatus('Success');
    const polled = await engine.runWorkers(root, 'video_poll');
    expect(polled).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'style_checkpoint', active_shot_id: 's02' });
    expect(polled.backgroundVideo).toMatchObject({ shotId: 's01', status: 'ready_for_qa' });

    // Approving s02 immediately routes to s01 media_qa (not s03)
    const afterApprove = await engine.humanDecide(root, { type: 'approve_style' });
    expect(afterApprove).toMatchObject({ code: 'WORKER_REQUIRED', operation: 'media_qa', active_shot_id: 's01' });

    // Separate test for remote failure during lookahead
    const failEnv = setup();
    await start(failEnv.engine, failEnv.root, [aiShot('s01'), codeShot('s02'), codeShot('s03')], { codeVideo: 'full_auto', aiVideo: 'per_shot' });
    const fp = await failEnv.engine.next(failEnv.root);
    await failEnv.engine.submit(failEnv.root, fp.ticket!.ticketId, { prompt: '树影缓缓移动' });
    await failEnv.engine.runWorkers(failEnv.root, 'video_submit');
    await failEnv.engine.runWorkers(failEnv.root, 'video_poll');
    failEnv.setQueryStatus('Failed');
    const afterS02 = await authorAndRenderCode(failEnv.engine, failEnv.root, 's02');
    expect(afterS02.code).toBe('TICKET_READY');
    expect(afterS02.ticket?.role).toBe('video_prompt');
    expect(afterS02.ticket?.shotId).toBe('s01');
    const st = readJson<Record<string, any>>(join(failEnv.root, 'ledger/state.json'));
    expect(st.shots.s01.attempt).toBe(2);
    expect(st.shots.s02.lookaheadCompleted).toBe(true);
    expect(st.shots.s02.range).toEqual({ in: 0, out: 4 });
  });

  it('skips intermediate AI shots and respects unresolved tail_frame dependencies before returning to video_poll', async () => {
    const { root, engine } = setup();
    await start(
      engine, root,
      [
        aiShot('s01'),
        aiShot('s02'),
        codeShot('s03', { continuity: { mode: 'tail_frame', from_shot_id: 's01', transition_note: '尾帧承接' } }),
        codeShot('s04'),
      ],
      { codeVideo: 'full_auto', aiVideo: 'per_shot' },
    );

    const p1 = await engine.next(root);
    await engine.submit(root, p1.ticket!.ticketId, { prompt: '树影缓缓移动' });
    await engine.runWorkers(root, 'video_submit');
    // s02 is AI, s03 depends on s01's tail_frame -> engine jumps to s04!
    const afterPoll = await engine.runWorkers(root, 'video_poll');
    expect(afterPoll.ticket?.role).toBe('code_video_author');
    expect(afterPoll.ticket?.shotId).toBe('s04');

    // After s04 finishes, no more eligible code shots -> returns cleanly to s01 video_poll
    const afterS04 = await authorAndRenderCode(engine, root, 's04');
    expect(afterS04).toMatchObject({ code: 'WORKER_REQUIRED', operation: 'video_poll', active_shot_id: 's01' });
  });

  it('host mode: supports 1-step defer + early background delivery and 2-step defer + automatic return to claimed host ticket', async () => {
    // Case A: 1-step claim+defer and early delivery via backgroundVideo.submitTicketId
    const envA = setup({ host: true });
    await start(envA.engine, envA.root, [aiShot('s01'), codeShot('s02'), codeShot('s03')], { codeVideo: 'full_auto', aiVideo: 'per_shot' });
    const p1 = await envA.engine.next(envA.root);
    await envA.engine.submit(envA.root, p1.ticket!.ticketId, { prompt: '树影缓缓移动' });

    const hostTicket = await envA.engine.next(envA.root);
    expect(hostTicket.ticket?.role).toBe('host_media');
    expect(hostTicket.ticket?.context.canDeferForCodeShots).toBe(true);
    expect(hostTicket.ticket?.context.lookaheadCodeShotIds).toEqual(['s02', 's03']);

    const deferred = await envA.engine.submit(envA.root, hostTicket.ticket!.ticketId, {
      claim: true, provider: 'minimax', tool: 'minimax_h3', defer: true, taskId: 'host-task-1',
    });
    expect(deferred.ticket?.role).toBe('code_video_author');
    expect(deferred.ticket?.shotId).toBe('s02');
    expect(deferred.ticket?.context.backgroundVideo).toMatchObject({
      shotId: 's01', kind: 'host', status: 'generating', taskId: 'host-task-1', submitTicketId: hostTicket.ticket!.ticketId,
    });

    // Finish s02 -> moves to s03
    const afterS02 = await authorAndRenderCode(envA.engine, envA.root, 's02');
    expect(afterS02.ticket?.role).toBe('code_video_author');
    expect(afterS02.ticket?.shotId).toBe('s03');

    // Host video for s01 completes while foreground is at clean code_video_author boundary for s03
    put(envA.root, 'assets/host-s01.mp4', 'host mp4 bytes');
    const delivered = await envA.engine.submit(envA.root, hostTicket.ticket!.ticketId, {
      assets: [{ id: 's01', localPath: 'assets/host-s01.mp4' }],
    });
    expect(delivered).toMatchObject({ code: 'WORKER_REQUIRED', operation: 'media_qa', active_shot_id: 's01' });

    // Case B: 2-step claim then defer; code shots exhaust before host video returns -> foreground resumes claimed host ticket
    const envB = setup({ host: true });
    await start(envB.engine, envB.root, [aiShot('s01'), codeShot('s02')], { codeVideo: 'full_auto', aiVideo: 'per_shot' });
    const bp1 = await envB.engine.next(envB.root);
    await envB.engine.submit(envB.root, bp1.ticket!.ticketId, { prompt: '树影缓缓移动' });
    const bHost = await envB.engine.next(envB.root);
    await envB.engine.submit(envB.root, bHost.ticket!.ticketId, { claim: true, provider: 'minimax', tool: 'minimax_h3' });
    const bDeferred = await envB.engine.submit(envB.root, bHost.ticket!.ticketId, { defer: true, taskId: 'host-task-2' });
    expect(bDeferred.ticket?.shotId).toBe('s02');

    // Complete s02 -> no more code shots -> automatically resumes s01 host_media with claimed: true!
    const resumed = await authorAndRenderCode(envB.engine, envB.root, 's02');
    expect(resumed.code).toBe('TICKET_READY');
    expect(resumed.ticket?.role).toBe('host_media');
    expect(resumed.ticket?.shotId).toBe('s01');
    expect(resumed.ticket?.context.claimed).toBe(true);

    put(envB.root, 'assets/host-s01-b.mp4', 'host mp4 bytes');
    await envB.engine.submit(envB.root, resumed.ticket!.ticketId, {
      assets: [{ id: 's01', localPath: 'assets/host-s01-b.mp4' }],
    });
    await envB.engine.runWorkers(envB.root, 'media_qa');
    const bRev = await envB.engine.next(envB.root);
    await envB.engine.submit(envB.root, bRev.ticket!.ticketId, reviewOk);
    const doneAll = await envB.engine.humanDecide(envB.root, { type: 'approve_shot', shotId: 's01', in: 0, out: 4 });
    // s02 was already completed -> advances past s02 directly to tts!
    expect(doneAll).toMatchObject({ code: 'WORKER_REQUIRED', operation: 'tts' });
  });

  it('safety invariants: blocks script restore and drains background platform video on script revision', async () => {
    const { root, engine, setQueryStatus } = setup();
    await start(engine, root, [aiShot('s01'), codeShot('s02')]);

    const p1 = await engine.next(root);
    await engine.submit(root, p1.ticket!.ticketId, { prompt: '树影缓缓移动' });
    await engine.runWorkers(root, 'video_submit');
    await engine.runWorkers(root, 'video_poll');

    // Restore preview must block with RESTORE_TASK_PENDING while backgroundVideo is active
    const versions = await engine.scriptVersions(root);
    const preview = await engine.scriptRestorePreview(root, { targetCommit: versions.entries[0].commit });
    expect(preview.restorable).toBe(false);
    expect(preview.blocks.some(b => b.code === 'RESTORE_TASK_PENDING')).toBe(true);

    // Editing script.md while backgroundVideo is active safely moves s01 into drainingVideo
    const md = readFileSync(join(root, 'script.md'), 'utf8') + '\n<!-- 修改意见：s01 改成清晨光线 -->\n';
    put(root, 'script.md', md);
    const syncTicket = await engine.next(root);
    expect(syncTicket).toMatchObject({ code: 'HUMAN_DOC_EDIT_DETECTED', ticket: { role: 'script_sync_from_md' } });
    const revised = makeScript([aiShot('s01', { beats: [{ beat_id: 'b1', action: '清晨树影缓缓移动' }] }), codeShot('s02')], 2);
    const afterSync = await engine.submit(root, syncTicket.ticket!.ticketId, { script: revised });
    expect(afterSync).toMatchObject({ code: 'WORKER_REQUIRED', operation: 'video_poll' });
    const st = readJson<Record<string, any>>(join(root, 'ledger/state.json'));
    expect(st.backgroundVideo).toBeUndefined();
    expect(st.lookaheadShotId).toBeUndefined();
    expect(st.drainingVideo?.shot.shot_id).toBe('s01');

    // Draining completes cleanly
    setQueryStatus('Success');
    const afterDrain = await engine.runWorkers(root, 'video_poll');
    expect(afterDrain.ticket?.role).toBe('video_prompt');
    expect(afterDrain.ticket?.shotId).toBe('s01');
  });

  it('tracks real cloud usage in quota mode without currency estimates and keeps budget mode when budgetCap is set', async () => {
    const { root, engine } = setup({ host: true });
    await engine.projectInit(root, { project_id: 'demo', resolution: '768P', aspectRatio: '16:9' }, undefined, makeScript([aiShot('s01'), codeShot('s02')]));
    await engine.humanDecide(root, { type: 'approve_script' });
    const refT = await engine.next(root);
    await engine.submit(root, refT.ticket!.ticketId, {});
    await engine.humanDecide(root, { type: 'approve_references' });

    const beforeStatus = await engine.status(root);
    expect(beforeStatus.billingMode).toBe('quota');
    expect(beforeStatus.usageSummary).toMatchObject({ videoCalls: 0, videoSec: 0, imageCount: 0, codeShots: 1 });

    const p1 = await engine.next(root);
    await engine.submit(root, p1.ticket!.ticketId, { prompt: '树影缓缓移动' });
    const hostT = await engine.next(root);
    await engine.submit(root, hostT.ticket!.ticketId, { claim: true, provider: 'minimax', tool: 'minimax_h3' });

    const afterClaim = await engine.status(root);
    expect(afterClaim.billingMode).toBe('quota');
    expect(afterClaim.usageSummary).toMatchObject({
      source: 'ledger', videoCalls: 1, videoSec: 4, imageCount: 0, codeShots: 1,
      videoByRes: { '768P': { calls: 1, sec: 4 } },
    });

    // When budgetCap is explicitly set, billingMode switches to budget
    const capped = setup({ host: true });
    await start(capped.engine, capped.root, [aiShot('s01'), codeShot('s02')]);
    const cappedStatus = await capped.engine.status(capped.root);
    expect(cappedStatus.billingMode).toBe('budget');
  });
});
