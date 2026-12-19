import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditPlan } from '../src/init-stage/plan-audit.js';
import { Orchestrator } from '../src/engine/orchestrator.js';
import type { Executor } from '../src/cli/exec-runner.js';
import { projectSchema } from '../src/schemas/project.js';
import { providersSchema } from '../src/schemas/providers.js';
import { scriptSchema } from '../src/schemas/script.js';
import { readJson } from '../src/storage/fs-store.js';

const roots: string[] = [];
function newRoot() {
  const root = mkdtempSync(join(tmpdir(), 'mvw-audio-guards-'));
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

const baseProject = () => projectSchema.parse({
  project_id: 'demo',
  initMode: 'external_script',
  aspectRatio: '16:9',
  resolution: '768P',
  autoApprove: false,
});

const baseScript = (shots: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
  schema_version: 1,
  project_id: 'demo',
  revision: 1,
  source: { init_mode: 'external_script' },
  global: { title: '演示', style_bible: '自然光', audio_strategy: 'tts_voiceover' },
  anchors: {
    entities: [
      { anchor_id: 'char_host', kind: 'character', name: '大章鱼', description: '红发角色', required_for_generation: true },
      { anchor_id: 'voice_host', kind: 'voice', name: '大章鱼旁白', description: '清亮自然女声旁白', voice_spec: { voice_id: 'clone_octopus_v1' }, required_for_generation: true },
    ],
    exclusions: [],
  },
  shots,
  ...extra,
});

const codeShot = (id: string, durationSec: number, beats: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
  shot_id: id,
  engine: 'hyperframes_code',
  timing: { duration_sec: durationSec },
  code_video_spec: { visual_type: 'diagram', data_payload: { title: 'demo' } },
  continuity: { mode: 'hard_cut' },
  anchor_refs: ['voice_host'],
  audio: { mode: 'tts_voiceover', speaker_voice_anchor_id: 'voice_host' },
  beats,
  acceptance: ['画面清晰'],
  ...extra,
});

const aiShot = (id: string, durationSec: number, beats: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
  shot_id: id,
  engine: 'h3_video',
  timing: { duration_sec: durationSec },
  video_route: { mode: 't2va' },
  continuity: { mode: 'hard_cut' },
  anchor_refs: ['voice_host'],
  audio: { mode: 'tts_voiceover', speaker_voice_anchor_id: 'voice_host' },
  beats,
  acceptance: ['画面自然'],
  ...extra,
});

describe('plan-audit full-engine speech-rate hard gates', () => {
  it('blocks hyperframes_code shots whose whole-shot speech rate exceeds 6.5 units/s', () => {
    // 78 CJK chars in 8s => 9.75 units/s (reproduces s15 incident)
    const denseText = '一二三四五六七八九十'.repeat(7) + '一二三四五六七八';
    const script = scriptSchema.parse(baseScript([
      codeShot('s15', 8, [{ beat_id: 'b1', action: '收尾卡片', dialogue: [{ speaker: '大章鱼', role: 'narration', text: denseText }] }]),
    ]));
    const audit = auditPlan(script, baseProject());
    expect(audit.passed).toBe(false);
    expect(audit.issues.some(e => e.code === 'PLAN_AUDIT_SPEECH_RATE_EXCEEDED' && e.path?.includes('shots.0'))).toBe(true);
  });

  it('blocks per-beat local window overflow even when full shot duration looks safe', () => {
    // 47 CJK chars crammed into 0-5s beat inside a 10s H3 shot => 9.4 units/s (reproduces s01 incident)
    const beatText = '一二三四五六七八九十'.repeat(4) + '一二三四五六七';
    const script = scriptSchema.parse(baseScript([
      aiShot('s01', 10, [
        { beat_id: 'b1', start_sec: 0, end_sec: 5, action: '深夜书房开场', dialogue: [{ speaker: '大章鱼', role: 'narration', text: beatText }] },
        { beat_id: 'b2', start_sec: 5, end_sec: 10, action: '回头看屏幕' },
      ]),
    ]));
    const audit = auditPlan(script, baseProject());
    expect(audit.passed).toBe(false);
    expect(audit.issues.some(e => e.code === 'PLAN_AUDIT_SPEECH_RATE_EXCEEDED' && e.path?.includes('beats.0'))).toBe(true);
  });

  it('sums speech across multiple beats and across mixed CJK + English words', () => {
    // Two beats in an 8s code shot: each ~28 CJK + 4 English words => total ~68 units in 8s = 8.5 units/s
    const lineA = '这套系统支持全自动分镜与剪辑工作流同步推进效果稳定可靠 MiniMax Actria Engine Flow';
    const lineB = '而且每个镜头都有独立验收与回溯版本控制记录清晰完整 HyperFrames Speech Audio Sync';
    const script = scriptSchema.parse(baseScript([
      codeShot('s09', 8, [
        { beat_id: 'b1', action: '面板展示', dialogue: [{ speaker: '大章鱼', role: 'narration', text: lineA }] },
        { beat_id: 'b2', action: '对比展示', dialogue: [{ speaker: '大章鱼', role: 'narration', text: lineB }] },
      ]),
    ]));
    const audit = auditPlan(script, baseProject());
    expect(audit.passed).toBe(false);
    expect(audit.issues.some(e => e.code === 'PLAN_AUDIT_SPEECH_RATE_EXCEEDED')).toBe(true);
  });

  it('warns between 5.5 and 6.5 units/s and passes comfortably around 4.5 units/s', () => {
    // 60 chars in 10s => 6.0 units/s (warning, not error)
    const fastText = '一二三四五六七八九十'.repeat(6);
    // 45 chars in 10s => 4.5 units/s (clean pass)
    const normalText = '一二三四五六七八九十'.repeat(4) + '一二三四五';
    const warnAudit = auditPlan(scriptSchema.parse(baseScript([
      codeShot('s01', 10, [{ beat_id: 'b1', action: '讲解', dialogue: [{ speaker: '大章鱼', role: 'narration', text: fastText }] }]),
    ])), baseProject());
    expect(warnAudit.passed).toBe(true);
    expect(warnAudit.warnings.some(w => w.code === 'PLAN_AUDIT_SPEECH_RATE_TOO_HIGH')).toBe(true);

    const cleanAudit = auditPlan(scriptSchema.parse(baseScript([
      codeShot('s01', 10, [{ beat_id: 'b1', action: '讲解', dialogue: [{ speaker: '大章鱼', role: 'narration', text: normalText }] }]),
    ])), baseProject());
    expect(cleanAudit.passed).toBe(true);
    expect(cleanAudit.warnings.some(w => w.code === 'PLAN_AUDIT_SPEECH_RATE_TOO_HIGH')).toBe(false);
  });
});

function setupHostOrchestrator(audioDurationSec: () => number) {
  const root = newRoot();
  const executor: Executor = async (name, argv) => {
    const last = argv.at(-1)!;
    if (name === 'mock-probe') {
      if (argv.includes('-show_frames')) {
        return { stdout: JSON.stringify({ frames: [0, 1, 2, 3].map(n => ({ best_effort_timestamp_time: n })) }), stderr: '' };
      }
      if (/\.(wav|mp3|m4a|flac)$/i.test(last)) {
        return {
          stdout: JSON.stringify({
            format: { duration: String(audioDurationSec()) },
            streams: [{ codec_type: 'audio', codec_name: 'pcm_s16le', sample_rate: '48000', channels: 2 }],
          }),
          stderr: '',
        };
      }
      return {
        stdout: JSON.stringify({
          format: { duration: '8' },
          streams: [
            { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30/1' },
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
      if (last.includes('%02d')) {
        for (const n of ['01', '02', '03', '04']) put(root, last.replace(root, '').replace(/^[\\/]+/, '').replace('%02d', n), 'png');
      } else if (last !== '-') {
        put(root, last.replace(root, '').replace(/^[\\/]+/, ''), 'ffmpeg out');
      }
      return { stdout: '', stderr: '' };
    }
    throw new Error('Unexpected exec: ' + name + ' ' + argv.join(' '));
  };

  const config = providersSchema.parse({
    generationMode: 'host',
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
  return { root, orchestrator: new Orchestrator(config, { exec: executor }) };
}

const okRefReview = {
  summary: 'M4 已复查全部定妆图与音色试音卡',
  anchorsReviewed: true,
  voicesReviewed: true,
  observations: [{ targetId: 'char_host', mediaChecked: 'assets/anchors/char_host.png', finding: '定妆清晰符合设定' }],
  issues: [],
};

const okShotReview = {
  summary: 'M4 已完整审看镜头视频与关键帧',
  videoReviewed: true,
  framesReviewed: true,
  inspectionMethod: 'm4_video_native' as const,
  observedTimeline: [
    { atSec: 0.5, visual: '开场画面清晰无白屏' },
    { atSec: 7.0, visual: '收尾画面完整无溢出' },
  ],
  issues: [],
};

const okAudioReview = {
  summary: 'M4 已听审混音试听 MP4 并核对字幕',
  audioReviewed: true,
  subtitlesReviewed: true,
  inspectionMethod: 'm4_video_native' as const,
  observedTimeline: [{ atSec: 1.0, audio: '旁白发音准确', subtitle: '字幕对齐' }],
  issues: [],
};

async function advanceToTts(orchestrator: Orchestrator, root: string, script: Record<string, unknown>, opts: { samplePath?: string } = {}) {
  await orchestrator.projectInit(root, { project_id: 'demo', aspectRatio: '16:9', resolution: '768P', autoApprove: false }, '需求', script);
  await orchestrator.humanDecide(root, { type: 'approve_script' });

  const refTicket = (await orchestrator.next(root)).ticket!;
  expect(refTicket.role).toBe('references_author');
  expect((refTicket.context as { voiceGuide?: { noUnauthorizedConversion?: string } }).voiceGuide?.noUnauthorizedConversion).toContain('RVC');

  put(root, 'assets/anchors/char_host.png', 'png');
  if (opts.samplePath) put(root, opts.samplePath, 'wav');

  const afterRef = await orchestrator.submit(root, refTicket.ticketId, {
    assets: [{ anchorId: 'char_host', localPath: 'assets/anchors/char_host.png' }],
    voices: [{ anchorId: 'voice_host', voiceId: 'clone_octopus_v1', ...(opts.samplePath ? { samplePath: opts.samplePath } : {}) }],
    images: [],
  });
  if (afterRef.ticket?.role === 'references_review') {
    await orchestrator.submit(root, afterRef.ticket.ticketId, okRefReview);
  }

  const refCheckpoint = await orchestrator.next(root);
  expect(refCheckpoint.code).toBe('BLOCKED_BY_HUMAN_CHECKPOINT');
  if (opts.samplePath) {
    const reviewFiles = (refCheckpoint as { reviewFiles?: Array<{ label: string; localPath: string }> }).reviewFiles ?? [];
    expect(reviewFiles.some(f => f.label === '音色试听 voice_host' && f.localPath === opts.samplePath)).toBe(true);
  }
  await orchestrator.humanDecide(root, { type: 'approve_references' });

  // Complete the single code shot
  const codeTicket = (await orchestrator.next(root)).ticket!;
  expect(codeTicket.role).toBe('code_video_author');
  put(root, 'shots/s01/code/index.html', '<html></html>');
  await orchestrator.submit(root, codeTicket.ticketId, { entryHtml: 'shots/s01/code/index.html' });
  await orchestrator.runWorkers(root, 'code_render');
  const qaStep = await orchestrator.runWorkers(root, 'media_qa');
  expect(qaStep.ticket?.role).toBe('shot_review');
  await orchestrator.submit(root, qaStep.ticket!.ticketId, okShotReview);
  await orchestrator.humanDecide(root, { type: 'approve_style' });
  const ttsStep = await orchestrator.next(root);
  expect(ttsStep.code).toBe('TICKET_READY');
  expect(ttsStep.ticket!.role).toBe('host_media');
  return ttsStep.ticket!;
}

describe('voice sample preview, audio hard gates & lossless voice-only re-dubbing', () => {
  it('registers voice sample preview at references_author and rejects non-audio samplePath', async () => {
    const { root, orchestrator } = setupHostOrchestrator(() => 7.0);
    const script = baseScript([
      codeShot('s01', 8, [{ beat_id: 'b1', action: '开场展示', dialogue: [{ speaker: '大章鱼', role: 'narration', text: '欢迎来到幕序视频工作台，今天我们一起看新能力。' }] }]),
    ]);
    await orchestrator.projectInit(root, { project_id: 'demo', aspectRatio: '16:9', resolution: '768P', autoApprove: false }, '需求', script);
    await orchestrator.humanDecide(root, { type: 'approve_script' });
    const refTicket = (await orchestrator.next(root)).ticket!;
    put(root, 'assets/anchors/char_host.png', 'png');
    put(root, 'assets/audio/not-audio.txt', 'hello');
    await expect(orchestrator.submit(root, refTicket.ticketId, {
      assets: [{ anchorId: 'char_host', localPath: 'assets/anchors/char_host.png' }],
      voices: [{ anchorId: 'voice_host', voiceId: 'clone_octopus_v1', samplePath: 'assets/audio/not-audio.txt' }],
      images: [],
    })).rejects.toMatchObject({ code: 'INVALID_INPUT_FILE' });

    put(root, 'assets/audio/voice_host_sample.wav', 'wav');
    const refRev = await orchestrator.submit(root, refTicket.ticketId, {
      assets: [{ anchorId: 'char_host', localPath: 'assets/anchors/char_host.png' }],
      voices: [{ anchorId: 'voice_host', voiceId: 'clone_octopus_v1', samplePath: 'assets/audio/voice_host_sample.wav' }],
      images: [],
    });
    expect(refRev.ticket?.role).toBe('references_review');
    await orchestrator.submit(root, refRev.ticket!.ticketId, okRefReview);
    const status = await orchestrator.next(root);
    expect(status.code).toBe('BLOCKED_BY_HUMAN_CHECKPOINT');
    const files = (status as { reviewFiles?: Array<{ label: string; localPath: string }> }).reviewFiles ?? [];
    expect(files).toContainEqual({ label: '音色试听 voice_host', localPath: 'assets/audio/voice_host_sample.wav' });
  });

  it('rejects unauthorized voice conversion, speed > 1.35, measured rate > 6.5 units/s, and truncated overflow', async () => {
    let probedAudioSec = 7.0;
    const { root, orchestrator } = setupHostOrchestrator(() => probedAudioSec);
    // 32 CJK chars in an 8s shot (4.0 units/s at 8s, passes plan-audit cleanly)
    const text = '欢迎来到幕序视频工作台，今天我们一起验收配音门禁与自动检测。';
    const script = baseScript([
      codeShot('s01', 8, [{ beat_id: 'b1', action: '开场展示', dialogue: [{ speaker: '大章鱼', role: 'narration', text }] }]),
    ]);
    const ttsTicket = await advanceToTts(orchestrator, root, script, { samplePath: 'assets/audio/sample.wav' });
    put(root, 'assets/audio/s01.wav', 'mock wav');

    // 1. Unauthorized RVC / voiceConversion
    await expect(orchestrator.submit(root, ttsTicket.ticketId, {
      assets: [{ id: 'tts-s01-1', localPath: 'assets/audio/s01.wav', voiceId: 'clone_octopus_v1', voiceConversion: true }],
    })).rejects.toMatchObject({ code: 'VOICE_CONVERSION_NOT_AUTHORIZED' });

    // 2. Declared speed > 1.35
    await expect(orchestrator.submit(root, ttsTicket.ticketId, {
      assets: [{ id: 'tts-s01-1', localPath: 'assets/audio/s01.wav', voiceId: 'clone_octopus_v1', speed: 1.65 }],
    })).rejects.toMatchObject({ code: 'AUDIO_SPEECH_RATE_EXCEEDED' });

    // 3. Measured speech rate > 6.5 units/s (30 CJK units crammed into 3.5s => 8.57 units/s)
    probedAudioSec = 3.5;
    await expect(orchestrator.submit(root, ttsTicket.ticketId, {
      assets: [{ id: 'tts-s01-1', localPath: 'assets/audio/s01.wav', voiceId: 'clone_octopus_v1', speed: 1.0 }],
    })).rejects.toMatchObject({ code: 'AUDIO_SPEECH_RATE_EXCEEDED' });

    // 4. Truncated overflow (probed audio 9.2s vs 8.0s shot => +1.2s > 0.35s tolerance)
    probedAudioSec = 9.2;
    await expect(orchestrator.submit(root, ttsTicket.ticketId, {
      assets: [{ id: 'tts-s01-1', localPath: 'assets/audio/s01.wav', voiceId: 'clone_octopus_v1', speed: 1.0 }],
    })).rejects.toMatchObject({ code: 'AUDIO_CLIP_TRUNCATED' });

    // 5. Healthy duration & speed succeeds cleanly
    probedAudioSec = 7.2;
    const afterTts = await orchestrator.submit(root, ttsTicket.ticketId, {
      assets: [{ id: 'tts-s01-1', localPath: 'assets/audio/s01.wav', voiceId: 'clone_octopus_v1', speed: 1.05 }],
    });
    expect(afterTts.stage).not.toBe('tts');
  });

  it('preserves visual anchors and all completed shots when revising only a voice anchor', async () => {
    const { root, orchestrator } = setupHostOrchestrator(() => 7.0);
    const text = '欢迎来到幕序视频工作台，今天我们验证无损换音色重配流程。';
    const script = baseScript([
      codeShot('s01', 8, [{ beat_id: 'b1', action: '开场展示', dialogue: [{ speaker: '大章鱼', role: 'narration', text }] }]),
    ]);
    await advanceToTts(orchestrator, root, script, { samplePath: 'assets/audio/sample.wav' });

    const beforeState = readJson<{ anchors: Record<string, string>; voices: Record<string, string>; shots: Record<string, { file?: string; attempt: number; range?: { in: number; out: number } }> }>(
      join(root, 'ledger/state.json'),
    );
    expect(beforeState.anchors.char_host).toBe('assets/anchors/char_host.png');
    expect(beforeState.shots.s01.file).toBeTruthy();
    expect(beforeState.shots.s01.range).toEqual({ in: 0, out: 8 });
    const oldAttempt = beforeState.shots.s01.attempt;

    // Simulate director editing script.md to switch voice_host to a newly cloned voice_id
    const mdPath = join(root, 'script.md');
    writeFileSync(mdPath, readFileSync(mdPath, 'utf8').replace('clone_octopus_v1', 'clone_octopus_v2'));
    const dirty = await orchestrator.next(root);
    expect(dirty.code).toBe('HUMAN_DOC_EDIT_DETECTED');

    const revised = baseScript([
      codeShot('s01', 8, [{ beat_id: 'b1', action: '开场展示', dialogue: [{ speaker: '大章鱼', role: 'narration', text }] }]),
    ], {
      revision: 2,
      anchors: {
        entities: [
          { anchor_id: 'char_host', kind: 'character', name: '大章鱼', description: '红发角色', required_for_generation: true },
          { anchor_id: 'voice_host', kind: 'voice', name: '大章鱼旁白', description: '清亮自然女声旁白', voice_spec: { voice_id: 'clone_octopus_v2' }, required_for_generation: true },
        ],
        exclusions: [],
      },
    });
    const afterSync = await orchestrator.submit(root, dirty.ticket!.ticketId, { script: revised });
    expect(afterSync.code).toBe('TICKET_READY');
    expect(afterSync.ticket!.role).toBe('host_media');
    expect((afterSync.ticket!.context as { kind?: string }).kind).toBe('speech');

    const afterState = readJson<{ stage: string; anchors: Record<string, string>; voices: Record<string, string>; shots: Record<string, { file?: string; attempt: number; range?: { in: number; out: number } }> }>(
      join(root, 'ledger/state.json'),
    );
    expect(afterState.stage).toBe('tts');
    expect(afterState.anchors.char_host).toBe('assets/anchors/char_host.png');
    expect(afterState.voices.voice_host).toBe('clone_octopus_v2');
    expect(afterState.shots.s01.file).toBe(beforeState.shots.s01.file);
    expect(afterState.shots.s01.range).toEqual({ in: 0, out: 8 });
    expect(afterState.shots.s01.attempt).toBe(oldAttempt);

    // Contrast: editing a visual character anchor DOES still reset to references_author,
    // while keeping unreferenced completed shots intact (resumeReady)
    writeFileSync(mdPath, readFileSync(mdPath, 'utf8').replace('红发角色', '蓝发角色'));
    const dirtyVisual = await orchestrator.next(root);
    expect(dirtyVisual.code).toBe('HUMAN_DOC_EDIT_DETECTED');
    const revisedVisual = structuredClone(revised);
    revisedVisual.revision = 3;
    revisedVisual.anchors.entities[0].description = '蓝发角色';
    const afterVisual = await orchestrator.submit(root, dirtyVisual.ticket!.ticketId, { script: revisedVisual });
    expect(afterVisual.code).toBe('TICKET_READY');
    expect(afterVisual.ticket!.role).toBe('references_author');
    const afterVisualState = readJson<{ shots: Record<string, { file?: string; resumeReady?: boolean }> }>(
      join(root, 'ledger/state.json'),
    );
    // s01 does NOT reference char_host, so s01 stays intact and marked resumeReady!
    expect(afterVisualState.shots.s01.file).toBe(beforeState.shots.s01.file);
    expect(afterVisualState.shots.s01.resumeReady).toBe(true);
  });
});

describe('precision invalidation: no domino wipes on single-shot, anchor, narration, notes or post edits', () => {
  async function buildThreeCodeShots(
    orchestrator: Orchestrator,
    root: string,
    shots: Record<string, unknown>[],
    entities: Record<string, unknown>[],
  ) {
    const script = baseScript(shots, { anchors: { entities, exclusions: [] } });
    await orchestrator.projectInit(root, {
      project_id: 'demo', aspectRatio: '16:9', resolution: '768P', autoApprove: false,
      reviewPolicy: { codeVideo: 'full_auto', aiVideo: 'per_shot' },
    }, '需求', script);
    await orchestrator.humanDecide(root, { type: 'approve_script' });
    const refT = (await orchestrator.next(root)).ticket!;
    const visualAssets = entities
      .filter(e => e.kind !== 'voice')
      .map(e => {
        const p = `assets/anchors/${e.anchor_id}.png`;
        put(root, p, 'png-' + String(e.anchor_id));
        return { anchorId: String(e.anchor_id), localPath: p };
      });
    const voiceBindings = entities
      .filter(e => e.kind === 'voice')
      .map(e => ({ anchorId: String(e.anchor_id), voiceId: String((e.voice_spec as { voice_id: string }).voice_id) }));
    const afterRef = await orchestrator.submit(root, refT.ticketId, { assets: visualAssets, voices: voiceBindings, images: [] });
    if (afterRef.ticket?.role === 'references_review') {
      await orchestrator.submit(root, afterRef.ticket.ticketId, okRefReview);
    }
    await orchestrator.humanDecide(root, { type: 'approve_references' });

    for (const s of shots) {
      const id = String(s.shot_id);
      const t = (await orchestrator.next(root)).ticket!;
      expect(t.role).toBe('code_video_author');
      expect(t.shotId).toBe(id);
      put(root, `shots/${id}/code/index.html`, `<html><body>${id}</body></html>`);
      await orchestrator.submit(root, t.ticketId, { entryHtml: `shots/${id}/code/index.html` });
      await orchestrator.runWorkers(root, 'code_render');
      const qa = await orchestrator.runWorkers(root, 'media_qa');
      expect(qa.ticket?.role).toBe('shot_review');
      await orchestrator.submit(root, qa.ticket!.ticketId, okShotReview);
    }
    const atTts = await orchestrator.next(root);
    expect(atTts.code).toBe('TICKET_READY');
    expect((atTts.ticket!.context as { kind?: string }).kind).toBe('speech');
    return script;
  }

  it('editing shot s01 only invalidates s01 (and explicit tail_frame dependents), preserving independent shots and skipping them on advance', async () => {
    const { root, orchestrator } = setupHostOrchestrator(() => 6.0);
    const entities = [
      { anchor_id: 'voice_host', kind: 'voice', name: '旁白', description: '自然女声', voice_spec: { voice_id: 'v1' }, required_for_generation: true },
    ];
    const shots = [
      codeShot('s01', 8, [{ beat_id: 'b1', action: '展示第一页数据', dialogue: [{ speaker: '旁白', role: 'narration', text: '第一镜测试台词。' }] }]),
      codeShot('s02', 8, [{ beat_id: 'b1', action: '展示第二页数据' }], { audio: { mode: 'silent' }, anchor_refs: [] }),
      codeShot('s03', 8, [{ beat_id: 'b1', action: '展示第三页数据' }], { audio: { mode: 'silent' }, anchor_refs: [] }),
    ];
    const orig = await buildThreeCodeShots(orchestrator, root, shots, entities);
    const before = readJson<{ shots: Record<string, { file?: string; attempt: number; range?: { in: number; out: number } }> }>(join(root, 'ledger/state.json'));

    // Edit ONLY s01 visual action via script.md
    const mdPath = join(root, 'script.md');
    writeFileSync(mdPath, readFileSync(mdPath, 'utf8').replace('展示第一页数据', '展示全新第一页数据'));
    const dirty = await orchestrator.next(root);
    expect(dirty.code).toBe('HUMAN_DOC_EDIT_DETECTED');
    const rev2 = structuredClone(orig);
    rev2.revision = 2;
    (rev2.shots[0] as { beats: Array<{ action: string }> }).beats[0].action = '展示全新第一页数据';
    const afterSync = await orchestrator.submit(root, dirty.ticket!.ticketId, { script: rev2 });
    expect(afterSync.ticket?.role).toBe('code_video_author');
    expect(afterSync.ticket?.shotId).toBe('s01');

    const mid = readJson<{ shots: Record<string, { file?: string; attempt: number; resumeReady?: boolean; range?: { in: number; out: number } }> }>(join(root, 'ledger/state.json'));
    // s01 reset; s02 & s03 preserved intact with resumeReady: true!
    expect(mid.shots.s01.file).toBeUndefined();
    expect(mid.shots.s01.attempt).toBe(before.shots.s01.attempt + 1);
    expect(mid.shots.s02.file).toBe(before.shots.s02.file);
    expect(mid.shots.s02.attempt).toBe(before.shots.s02.attempt);
    expect(mid.shots.s02.resumeReady).toBe(true);
    expect(mid.shots.s03.file).toBe(before.shots.s03.file);
    expect(mid.shots.s03.attempt).toBe(before.shots.s03.attempt);
    expect(mid.shots.s03.resumeReady).toBe(true);

    // Re-complete ONLY s01 -> engine skips s02 & s03 directly to tts!
    await orchestrator.submit(root, afterSync.ticket!.ticketId, { entryHtml: 'shots/s01/code/index.html' });
    await orchestrator.runWorkers(root, 'code_render');
    const s01Rev = await orchestrator.runWorkers(root, 'media_qa');
    expect(s01Rev.ticket?.role).toBe('shot_review');
    const afterQa = await orchestrator.submit(root, s01Rev.ticket!.ticketId, okShotReview);
    expect(afterQa.code).toBe('TICKET_READY');
    expect((afterQa.ticket!.context as { kind?: string }).kind).toBe('speech');
  });

  it('editing narration text, notes/title, or post-production overlays preserves all completed visual shots (and audio when unaffected)', async () => {
    const { root, orchestrator } = setupHostOrchestrator(() => 5.0);
    const entities = [
      { anchor_id: 'voice_host', kind: 'voice', name: '旁白', description: '自然女声', voice_spec: { voice_id: 'v1' }, required_for_generation: true },
    ];
    const shots = [
      codeShot('s01', 8, [{ beat_id: 'b1', action: '展示第一页数据', dialogue: [{ speaker: '旁白', role: 'narration', text: '旧旁白内容。' }] }]),
      codeShot('s02', 8, [{ beat_id: 'b1', action: '展示第二页数据' }], { audio: { mode: 'silent' }, anchor_refs: [] }),
    ];
    const orig = await buildThreeCodeShots(orchestrator, root, shots, entities);
    const before = readJson<{ shots: Record<string, { file?: string; attempt: number }> }>(join(root, 'ledger/state.json'));
    const mdPath = join(root, 'script.md');

    // 1. Narration-only edit on hyperframes_code shot s01 -> 0 visual shots wiped, straight to tts
    writeFileSync(mdPath, readFileSync(mdPath, 'utf8').replace('旧旁白内容。', '新旁白内容。'));
    const d1 = await orchestrator.next(root);
    const rev2 = structuredClone(orig);
    rev2.revision = 2;
    (rev2.shots[0] as { beats: Array<{ dialogue: Array<{ text: string }> }> }).beats[0].dialogue[0].text = '新旁白内容。';
    const afterNarr = await orchestrator.submit(root, d1.ticket!.ticketId, { script: rev2 });
    expect((afterNarr.ticket!.context as { kind?: string }).kind).toBe('speech');
    const st2 = readJson<{ shots: Record<string, { file?: string; attempt: number }> }>(join(root, 'ledger/state.json'));
    expect(st2.shots.s01.file).toBe(before.shots.s01.file);
    expect(st2.shots.s02.file).toBe(before.shots.s02.file);

    // Complete TTS (with subtitle JSON) -> reaches master_composition
    put(root, 'assets/audio/s01.wav', 'wav');
    put(root, 'assets/audio/s01.subtitles.json', JSON.stringify([{ text: '新旁白内容。', start_ms: 0, end_ms: 4800 }]));
    await orchestrator.submit(root, afterNarr.ticket!.ticketId, {
      assets: [{ id: 'tts-s01-1', localPath: 'assets/audio/s01.wav', voiceId: 'v1', subtitlesPath: 'assets/audio/s01.subtitles.json' }],
    });
    let step = await orchestrator.next(root);
    while (step.code === 'WORKER_REQUIRED' && ['bgm', 'asr'].includes(step.operation!)) {
      step = await orchestrator.runWorkers(root, step.operation as 'bgm' | 'asr');
    }
    if (step.code === 'TICKET_READY' && step.ticket?.role === 'host_media' && (step.ticket.context as { kind?: string }).kind === 'transcription') {
      const outId = (step.ticket.context as { outputs: string[] }).outputs[0]!;
      put(root, 'assets/audio/asr.json', JSON.stringify({ segments: [{ start_sec: 0, end_sec: 4.8, text: '新旁白内容。' }] }));
      step = await orchestrator.submit(root, step.ticket.ticketId, {
        assets: [{ id: outId, localPath: 'assets/audio/asr.json' }],
      });
    }
    let atMaster = await orchestrator.next(root);
    if (atMaster.ticket?.role === 'audio_review') {
      atMaster = await orchestrator.submit(root, atMaster.ticket.ticketId, okAudioReview);
    }
    expect(atMaster.ticket?.role).toBe('master_composition');
    const beforePost = readJson<{ audio: Record<string, unknown>; shots: Record<string, { file?: string }> }>(join(root, 'ledger/state.json'));
    expect(beforePost.audio.dialogue).toBeTruthy();

    // 2. Post-production overlay-only edit -> preserves ALL shots AND ALL audio, stays at master_composition!
    writeFileSync(mdPath, readFileSync(mdPath, 'utf8') + '\n<!-- overlay update -->\n');
    const d2 = await orchestrator.next(root);
    const rev3 = structuredClone(rev2);
    rev3.revision = 3;
    (rev3 as Record<string, unknown>).post_production = {
      audio_tracks: [],
      overlays: [{ overlay_id: 'ov1', kind: 'badge', shot_id: 's01', content: '幕序演示' }],
      transitions: [],
    };
    const afterPost = await orchestrator.submit(root, d2.ticket!.ticketId, { script: rev3 });
    expect(afterPost.ticket?.role).toBe('master_composition');
    const st3 = readJson<{ audio: Record<string, unknown>; shots: Record<string, { file?: string }> }>(join(root, 'ledger/state.json'));
    expect(st3.audio.dialogue).toEqual(beforePost.audio.dialogue);
    expect(st3.shots.s01.file).toBe(before.shots.s01.file);
    expect(st3.shots.s02.file).toBe(before.shots.s02.file);

    // 3. Global title / notes-only edit -> preserves ALL shots AND ALL audio, stays at master_composition!
    writeFileSync(mdPath, readFileSync(mdPath, 'utf8').replace('演示', '新标题演示'));
    const d3 = await orchestrator.next(root);
    const rev4 = structuredClone(rev3);
    rev4.revision = 4;
    (rev4.global as { title: string }).title = '新标题演示';
    const afterTitle = await orchestrator.submit(root, d3.ticket!.ticketId, { script: rev4 });
    expect(afterTitle.ticket?.role).toBe('master_composition');
    const st4 = readJson<{ audio: Record<string, unknown>; shots: Record<string, { file?: string }> }>(join(root, 'ledger/state.json'));
    expect(st4.audio.dialogue).toEqual(beforePost.audio.dialogue);
    expect(st4.shots.s01.file).toBe(before.shots.s01.file);
  });

  it('editing one visual anchor preserves other anchor bindings and unreferenced shots, and approve_references skips straight to affected shot', async () => {
    const { root, orchestrator } = setupHostOrchestrator(() => 5.0);
    const entities = [
      { anchor_id: 'char_a', kind: 'character', name: '角色A', description: '穿红衣', required_for_generation: true },
      { anchor_id: 'char_b', kind: 'character', name: '角色B', description: '穿蓝衣', required_for_generation: true },
      { anchor_id: 'voice_host', kind: 'voice', name: '旁白', description: '自然女声', voice_spec: { voice_id: 'v1' }, required_for_generation: true },
    ];
    const shots = [
      codeShot('s01', 8, [{ beat_id: 'b1', action: '角色A出场', dialogue: [{ speaker: '旁白', role: 'narration', text: '角色A开场说明。' }] }], { anchor_refs: ['char_a', 'voice_host'] }),
      codeShot('s02', 8, [{ beat_id: 'b1', action: '角色B出场' }], { anchor_refs: ['char_b'], audio: { mode: 'silent' } }),
      codeShot('s03', 8, [{ beat_id: 'b1', action: '角色A总结' }], { anchor_refs: ['char_a'], audio: { mode: 'silent' } }),
    ];
    const orig = await buildThreeCodeShots(orchestrator, root, shots, entities);
    const before = readJson<{ anchors: Record<string, string>; shots: Record<string, { file?: string; attempt: number }> }>(join(root, 'ledger/state.json'));

    // Edit ONLY char_b description (only s02 references char_b!)
    const mdPath = join(root, 'script.md');
    writeFileSync(mdPath, readFileSync(mdPath, 'utf8').replace('穿蓝衣', '穿绿衣'));
    const dirty = await orchestrator.next(root);
    const rev2 = structuredClone(orig);
    rev2.revision = 2;
    (rev2.anchors as { entities: Array<{ description: string }> }).entities[1].description = '穿绿衣';
    const afterSync = await orchestrator.submit(root, dirty.ticket!.ticketId, { script: rev2 });
    expect(afterSync.ticket?.role).toBe('references_author');

    const mid = readJson<{ anchors: Record<string, string>; shots: Record<string, { file?: string; resumeReady?: boolean }> }>(join(root, 'ledger/state.json'));
    // char_a binding preserved; char_b cleared; s01 & s03 preserved with resumeReady; ONLY s02 cleared!
    expect(mid.anchors.char_a).toBe(before.anchors.char_a);
    expect(mid.anchors.char_b).toBeUndefined();
    expect(mid.shots.s01.file).toBe(before.shots.s01.file);
    expect(mid.shots.s01.resumeReady).toBe(true);
    expect(mid.shots.s02.file).toBeUndefined();
    expect(mid.shots.s03.file).toBe(before.shots.s03.file);
    expect(mid.shots.s03.resumeReady).toBe(true);

    // Submit ONLY the updated char_b asset (char_a & voice_host carry forward automatically!)
    put(root, 'assets/anchors/char_b_v2.png', 'png-char_b-v2');
    const refRev2 = await orchestrator.submit(root, afterSync.ticket!.ticketId, {
      assets: [{ anchorId: 'char_b', localPath: 'assets/anchors/char_b_v2.png' }],
      voices: [],
      images: [],
    });
    if (refRev2.ticket?.role === 'references_review') {
      await orchestrator.submit(root, refRev2.ticket.ticketId, okRefReview);
    }
    // Approving references skips s01 directly to s02!
    const afterApprove = await orchestrator.humanDecide(root, { type: 'approve_references' });
    expect(afterApprove.ticket?.role).toBe('code_video_author');
    expect(afterApprove.ticket?.shotId).toBe('s02');

    // Re-completing s02 skips s03 directly to tts!
    await orchestrator.submit(root, afterApprove.ticket!.ticketId, { entryHtml: 'shots/s02/code/index.html' });
    await orchestrator.runWorkers(root, 'code_render');
    const s02Rev = await orchestrator.runWorkers(root, 'media_qa');
    expect(s02Rev.ticket?.role).toBe('shot_review');
    const doneS02 = await orchestrator.submit(root, s02Rev.ticket!.ticketId, okShotReview);
    expect(doneS02.code).toBe('TICKET_READY');
    expect((doneS02.ticket!.context as { kind?: string }).kind).toBe('speech');
  });
});
