import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Orchestrator } from '../src/engine/orchestrator.js';
import type { Executor } from '../src/cli/exec-runner.js';
import { providersSchema } from '../src/schemas/providers.js';
import { readJson } from '../src/storage/fs-store.js';

const roots: string[] = [];
function newRoot() {
  const root = mkdtempSync(join(tmpdir(), 'mvw-review-gates-'));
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

const okShotReview = {
  summary: 'M4 完整观看视频与关键帧，画面与文字清晰无硬伤',
  videoReviewed: true,
  framesReviewed: true,
  inspectionMethod: 'm4_video_native' as const,
  observedTimeline: [
    { atSec: 0.5, visual: '片头主标题清晰入场，无黑边或白屏' },
    { atSec: 3.5, visual: '数据卡片完整呈现，无文字重叠与尾部崩解' },
  ],
  issues: [],
};

const okMasterReview = {
  summary: 'M4 完整观看并试听成片，音画同步、字幕无遮挡、无闪白截断',
  videoReviewed: true,
  framesReviewed: true,
  audioReviewed: true,
  inspectionMethod: 'm4_video_native' as const,
  observedTimeline: [
    { atSec: 0.5, visual: '首镜画面正常，字幕居中在安全区内', audio: '女声旁白清晰自然' },
    { atSec: 7.5, visual: '片尾平滑收尾无黑屏截断', audio: '配音完整结束，BGM 轻压' },
  ],
  issues: [],
};

function setup() {
  const root = newRoot();
  const executor: Executor = async (name, argv) => {
    const last = argv.at(-1)!;
    if (name === 'mock-probe') {
      if (argv.includes('-show_frames')) {
        return { stdout: JSON.stringify({ frames: [0, 1, 2, 3].map(n => ({ best_effort_timestamp_time: n })) }), stderr: '' };
      }
      const isWav = /\.wav$/i.test(last);
      const isMaster = last.includes('master');
      return {
        stdout: JSON.stringify({
          format: { duration: isWav ? '3' : isMaster ? '8' : '4' },
          streams: [
            ...(isWav ? [] : [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30/1' }]),
            { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 },
          ],
        }),
        stderr: '',
      };
    }
    if (['mock-hyperframes', 'mock-vsr', 'mock-upscale', 'mock-interpolate'].includes(name)) {
      const out = ['mock-hyperframes', 'mock-interpolate'].includes(name) ? argv[1]! : last;
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, 'mock ' + name);
      return { stdout: '', stderr: '' };
    }
    if (name === 'mock-ffmpeg') {
      mkdirSync(dirname(last), { recursive: true });
      writeFileSync(last, 'mock ffmpeg');
      return { stdout: '', stderr: '' };
    }
    throw new Error('Unexpected exec: ' + name);
  };
  const config = providersSchema.parse({
    generationMode: 'host',
    minimax: {
      baseUrl: 'https://mock.minimax.invalid', apiKeyEnv: 'MOCK_KEY', defaultTransport: 'http',
      video: { defaultModel: 'MiniMax-H3', defaultResolution: '768P', estimatedCostPerSec: 1 },
      image: { defaultModel: 'MiniMax-H3-Image', timeoutMs: 600000, maxRetries: 0, estimatedCost: 1 },
      speech: { defaultModel: 'speech-2.8-hd' }, asr: { model: 'asr-1.0' },
      music: { mode: 'api', model: 'music-3.0' },
    },
    tools: {
      ffmpeg: 'mock-ffmpeg', ffprobe: 'mock-probe',
      hyperframes: { executable: 'mock-hyperframes', args: ['{{input}}', '{{output}}', '{{duration}}'] },
      vsr: { executable: 'mock-vsr', args: ['{{input}}', '{{output}}'] },
    },
  });
  return { root, engine: new Orchestrator(config, { exec: executor }) };
}

const makeScript = () => ({
  schema_version: 1,
  project_id: 'demo',
  revision: 1,
  source: { init_mode: 'external_script' },
  global: { title: '全链路 M4 审核测试', style_bible: '浅色液态玻璃', audio_strategy: 'tts_voiceover' },
  post_production: { subtitles: { enabled: true, engine: 'tts_timestamps' } },
  anchors: {
    entities: [
      { anchor_id: 'char_host', kind: 'character', name: '大章鱼', description: '红发二次元少女', required_for_generation: true },
      { anchor_id: 'voice_host', kind: 'voice', name: '大章鱼旁白', description: '清亮女声', voice_spec: { voice_id: 'clone_v1' }, required_for_generation: true },
    ],
    exclusions: [],
  },
  shots: [
    {
      shot_id: 'c1', engine: 'hyperframes_code', timing: { duration_sec: 4 },
      code_video_spec: { visual_type: 'diagram', data_payload: { title: 'c1' } },
      continuity: { mode: 'hard_cut' }, anchor_refs: ['voice_host'],
      audio: { mode: 'tts_voiceover', speaker_voice_anchor_id: 'voice_host' },
      beats: [{ beat_id: 'b1', action: '开场卡片', dialogue: [{ speaker: '大章鱼', role: 'narration', text: '欢迎来到幕序。' }] }],
      acceptance: ['无白屏'],
    },
    {
      shot_id: 'c2', engine: 'hyperframes_code', timing: { duration_sec: 4 },
      code_video_spec: { visual_type: 'chart', data_payload: { title: 'c2' } },
      continuity: { mode: 'hard_cut' }, anchor_refs: [],
      audio: { mode: 'silent' },
      beats: [{ beat_id: 'b1', action: '第二镜数据图表' }],
      acceptance: ['图表完整'],
    },
  ],
});

describe('end-to-end M4 multimodal pre-review gates', () => {
  it('enforces references_review with FFmpeg audition MP4, bounces severe voice mismatch, and gates every code shot + audio + master', async () => {
    const { root, engine } = setup();
    await engine.projectInit(root, { project_id: 'demo', aspectRatio: '16:9', resolution: '768P', autoApprove: false }, '需求', makeScript());
    await engine.humanDecide(root, { type: 'approve_script' });

    // 1. references_author with visual anchor + voice sample -> builds audition MP4 and enters references_review
    const refT = (await engine.next(root)).ticket!;
    put(root, 'assets/anchors/char_host.png', 'png');
    put(root, 'assets/audio/voice_sample.wav', 'wav');
    const afterRefAuthor = await engine.submit(root, refT.ticketId, {
      assets: [{ anchorId: 'char_host', localPath: 'assets/anchors/char_host.png' }],
      voices: [{ anchorId: 'voice_host', voiceId: 'clone_v1', samplePath: 'assets/audio/voice_sample.wav' }],
      images: [],
    });
    expect(afterRefAuthor.code).toBe('TICKET_READY');
    expect(afterRefAuthor.ticket?.role).toBe('references_review');
    const refVoices = (afterRefAuthor.ticket!.context as { voices: Array<{ auditionVideo?: string }> }).voices;
    expect(refVoices[0]?.auditionVideo).toMatch(/^assets\/auditions\/audition-voice_host-/);
    expect(existsSync(join(root, refVoices[0]!.auditionVideo!))).toBe(true);

    // 1a. Refuses incomplete review (voicesReviewed: false)
    await expect(engine.submit(root, afterRefAuthor.ticket!.ticketId, {
      summary: '只看了图没听声',
      anchorsReviewed: true,
      voicesReviewed: false,
      observations: [{ targetId: 'char_host', mediaChecked: 'assets/anchors/char_host.png', finding: '红发正常' }],
      issues: [],
    })).rejects.toMatchObject({ code: 'REVIEW_INCOMPLETE' });

    // 1b. Severe voice defect bounces back to references_author without bothering human!
    const bouncedRef = await engine.submit(root, afterRefAuthor.ticket!.ticketId, {
      summary: '试音卡女角色音色错配成低沉男声',
      anchorsReviewed: true,
      voicesReviewed: true,
      observations: [
        { targetId: 'char_host', mediaChecked: 'assets/anchors/char_host.png', finding: '红发少女造型符合设定' },
        { targetId: 'voice_host', mediaChecked: refVoices[0]!.auditionVideo!, finding: '音轨听起来是低沉男声，与女角色严重不符' },
      ],
      issues: [{ severity: 'severe', targetId: 'voice_host', description: '女角色音色错配为男声' }],
    });
    expect(bouncedRef.ticket?.role).toBe('references_author');

    // Re-submit fixed voice sample -> passes references_review -> references_checkpoint
    put(root, 'assets/audio/voice_sample_fixed.wav', 'wav-fixed');
    const afterFixedRef = await engine.submit(root, bouncedRef.ticket!.ticketId, {
      assets: [],
      voices: [{ anchorId: 'voice_host', voiceId: 'clone_v2', samplePath: 'assets/audio/voice_sample_fixed.wav' }],
      images: [],
    });
    expect(afterFixedRef.ticket?.role).toBe('references_review');
    const toHumanRef = await engine.submit(root, afterFixedRef.ticket!.ticketId, {
      summary: '定妆图与修正后的试音卡均通过复查',
      anchorsReviewed: true,
      voicesReviewed: true,
      observations: [
        { targetId: 'char_host', mediaChecked: 'assets/anchors/char_host.png', finding: '红发少女造型清晰一致' },
        { targetId: 'voice_host', mediaChecked: 'assets/auditions/audition-voice_host', finding: '清亮自然女声，无失真' },
      ],
      issues: [],
    });
    expect(toHumanRef).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'references_checkpoint' });
    await engine.humanDecide(root, { type: 'approve_references' });

    // 2. Code shot c1 MUST go through shot_review before style_checkpoint!
    const c1Author = (await engine.next(root)).ticket!;
    put(root, 'shots/c1/code/index.html', '<html><body>c1</body></html>');
    await engine.submit(root, c1Author.ticketId, { entryHtml: 'shots/c1/code/index.html' });
    await engine.runWorkers(root, 'code_render');
    const c1ReviewT = await engine.runWorkers(root, 'media_qa');
    expect(c1ReviewT.ticket?.role).toBe('shot_review');
    expect(c1ReviewT.ticket?.shotId).toBe('c1');

    // 2a. Rejects rubber-stamped duplicate timestamp evidence & out-of-range timestamps
    await expect(engine.submit(root, c1ReviewT.ticket!.ticketId, {
      ...okShotReview,
      observedTimeline: [
        { atSec: 1.0, visual: '同一时间点' },
        { atSec: 1.0, visual: '同一时间点' },
      ],
    })).rejects.toMatchObject({ code: 'REVIEW_EVIDENCE_REQUIRED' });
    await expect(engine.submit(root, c1ReviewT.ticket!.ticketId, {
      ...okShotReview,
      observedTimeline: [
        { atSec: 0.5, visual: '开头' },
        { atSec: 50, visual: '编造的超长时间戳' },
      ],
    })).rejects.toMatchObject({ code: 'REVIEW_EVIDENCE_INVALID' });

    // 2b. Clean shot_review on c1 -> style_checkpoint (human approves style once)
    const c1Style = await engine.submit(root, c1ReviewT.ticket!.ticketId, okShotReview);
    expect(c1Style).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'style_checkpoint' });
    await engine.humanDecide(root, { type: 'approve_style' });

    // 3. Code shot c2 (even with style already approved!) MUST STILL go through M4 shot_review!
    const c2Author = (await engine.next(root)).ticket!;
    expect(c2Author.shotId).toBe('c2');
    put(root, 'shots/c2/code/index.html', '<html><body>c2 broken</body></html>');
    await engine.submit(root, c2Author.ticketId, { entryHtml: 'shots/c2/code/index.html' });
    await engine.runWorkers(root, 'code_render');
    const c2Review = await engine.runWorkers(root, 'media_qa');
    expect(c2Review.ticket?.role).toBe('shot_review');

    // 3a. Severe visual defect on c2 auto-bounces back to code_video_author (NEVER auto-adopts broken code shot!)
    const c2Bounced = await engine.submit(root, c2Review.ticket!.ticketId, {
      ...okShotReview,
      summary: '第 2 镜图表白屏且标题溢出遮挡',
      issues: [{ severity: 'severe', description: '图表区域白屏且文字重叠' }],
    });
    expect(c2Bounced.ticket?.role).toBe('code_video_author');
    expect(c2Bounced.ticket?.shotId).toBe('c2');
    expect(String((c2Bounced.ticket!.context as { codeFeedback?: string }).codeFeedback)).toContain('图表区域白屏');

    // 3b. Fix c2 -> clean shot_review -> auto-adopts cleanly without bothering human!
    put(root, 'shots/c2/code/index.html', '<html><body>c2 fixed</body></html>');
    await engine.submit(root, c2Bounced.ticket!.ticketId, { entryHtml: 'shots/c2/code/index.html' });
    await engine.runWorkers(root, 'code_render');
    const c2Review2 = await engine.runWorkers(root, 'media_qa');
    const afterC2 = await engine.submit(root, c2Review2.ticket!.ticketId, okShotReview);
    expect(afterC2.ticket?.role).toBe('host_media');
    expect((afterC2.ticket!.context as { kind?: string }).kind).toBe('speech');

    // 4. Audio & subtitles -> audio_review -> severe defect bounces to tts (0 visual shots touched!) -> clean advances to master_composition
    put(root, 'assets/audio/c1.wav', 'wav');
    put(root, 'assets/audio/c1.subtitles.json', JSON.stringify([{ text: '欢迎来到幕序。', start_ms: 0, end_ms: 2800 }]));
    await engine.submit(root, afterC2.ticket!.ticketId, {
      assets: [{ id: 'tts-c1-1', localPath: 'assets/audio/c1.wav', voiceId: 'clone_v2', subtitlesPath: 'assets/audio/c1.subtitles.json' }],
    });
    await engine.runWorkers(root, 'bgm');
    const audioRevStep = await engine.runWorkers(root, 'asr');
    expect(audioRevStep.ticket?.role).toBe('audio_review');
    const audioRevVideo = (audioRevStep.ticket!.context as { reviewVideo?: string }).reviewVideo;
    expect(audioRevVideo).toMatch(/^assets\/auditions\/audio-review-/);
    expect(existsSync(join(root, audioRevVideo!))).toBe(true);

    // 4a. Severe audio defect bounces back to tts while keeping c1 & c2 intact!
    const bouncedAudio = await engine.submit(root, audioRevStep.ticket!.ticketId, {
      summary: '旁白多音字读错',
      audioReviewed: true,
      subtitlesReviewed: true,
      inspectionMethod: 'm4_video_native',
      observedTimeline: [{ atSec: 1.0, audio: '“幕序”发音含糊', subtitle: '欢迎来到幕序。' }],
      issues: [{ severity: 'severe', target: 'tts', description: '旁白多音字发音错误' }],
    });
    expect(bouncedAudio.ticket?.role).toBe('host_media');
    expect((bouncedAudio.ticket!.context as { kind?: string }).kind).toBe('speech');
    const stMid = readJson<{ shots: Record<string, { file?: string }> }>(join(root, 'ledger/state.json'));
    expect(stMid.shots.c1.file).toBeTruthy();
    expect(stMid.shots.c2.file).toBeTruthy();

    // 4b. Re-submit audio -> clean audio_review -> master_composition
    await engine.submit(root, bouncedAudio.ticket!.ticketId, {
      assets: [{ id: 'tts-c1-1', localPath: 'assets/audio/c1.wav', voiceId: 'clone_v2', subtitlesPath: 'assets/audio/c1.subtitles.json' }],
    });
    await engine.runWorkers(root, 'bgm');
    const audioRevStep2 = await engine.runWorkers(root, 'asr');
    const toMasterComp = await engine.submit(root, audioRevStep2.ticket!.ticketId, {
      summary: '发音清晰、字幕对齐',
      audioReviewed: true,
      subtitlesReviewed: true,
      inspectionMethod: 'm4_video_native',
      observedTimeline: [{ atSec: 1.0, audio: '女声清晰准确', subtitle: '欢迎来到幕序。' }],
      issues: [],
    });
    expect(toMasterComp.ticket?.role).toBe('master_composition');

    // 5. Master render -> master_review -> severe defect bounces to master_composition -> clean reaches release_checkpoint!
    put(root, 'composition/master.html', '<html><body>master v1</body></html>');
    await engine.submit(root, toMasterComp.ticket!.ticketId, { entryHtml: 'composition/master.html' });
    const masterRev = await engine.runWorkers(root, 'master_render');
    expect(masterRev.ticket?.role).toBe('master_review');
    expect((masterRev.ticket!.context as { localFramePaths?: string[] }).localFramePaths?.length).toBeGreaterThan(0);

    // 5a. Severe master defect bounces back to master_composition (never bothers human at release_checkpoint!)
    const bouncedMaster = await engine.submit(root, masterRev.ticket!.ticketId, {
      ...okMasterReview,
      summary: 'c1→c2 转场出现闪白且字幕遮挡底部图表',
      issues: [{ severity: 'severe', returnTo: 'master_composition', description: '转场闪白且字幕挡住图表标题' }],
    });
    expect(bouncedMaster.ticket?.role).toBe('master_composition');

    // 5b. Fix master -> clean master_review -> release_checkpoint!
    put(root, 'composition/master.html', '<html><body>master v2 fixed</body></html>');
    await engine.submit(root, bouncedMaster.ticket!.ticketId, { entryHtml: 'composition/master.html' });
    const masterRev2 = await engine.runWorkers(root, 'master_render');
    expect(masterRev2.ticket?.role).toBe('master_review');
    const toRelease = await engine.submit(root, masterRev2.ticket!.ticketId, okMasterReview);
    expect(toRelease).toMatchObject({ code: 'BLOCKED_BY_HUMAN_CHECKPOINT', stage: 'release_checkpoint' });
  });

  it('enforces post_review on VSR and rejects severe artifact before moving to audio, then passes clean VSR', async () => {
    const { root, engine } = setup();
    const s = makeScript();
    s.anchors.entities = [];
    s.shots = [
      {
        shot_id: 'c1', engine: 'hyperframes_code', timing: { duration_sec: 4 },
        code_video_spec: { visual_type: 'diagram', data_payload: { title: 'c1' } },
        continuity: { mode: 'hard_cut' }, anchor_refs: [],
        audio: { mode: 'silent' },
        beats: [{ beat_id: 'b1', action: '静态卡片' }],
        acceptance: ['无伪影'],
      },
    ];
    await engine.projectInit(root, {
      project_id: 'demo', aspectRatio: '16:9', resolution: '768P', autoApprove: false,
      reviewPolicy: { codeVideo: 'full_auto', aiVideo: 'per_shot' },
    }, '需求', s);
    await engine.humanDecide(root, { type: 'approve_script' });
    const refT = (await engine.next(root)).ticket!;
    await engine.submit(root, refT.ticketId, {});
    await engine.humanDecide(root, { type: 'approve_references' });

    const c1T = (await engine.next(root)).ticket!;
    put(root, 'shots/c1/code/index.html', '<html><body>c1</body></html>');
    await engine.submit(root, c1T.ticketId, { entryHtml: 'shots/c1/code/index.html' });
    await engine.runWorkers(root, 'code_render');
    const c1Rev = await engine.runWorkers(root, 'media_qa');
    await engine.submit(root, c1Rev.ticket!.ticketId, okShotReview);

    // Request VSR -> runs VSR worker -> pauses at post_review!
    await engine.humanDecide(root, { type: 'request_vsr', shotIds: ['c1'] });
    const postRev1 = await engine.runWorkers(root, 'vsr');
    expect(postRev1.ticket?.role).toBe('post_review');
    expect(postRev1.ticket?.context).toMatchObject({ kind: 'vsr', shotId: 'c1' });
    expect((postRev1.ticket!.context as { localFramePaths?: string[] }).localFramePaths?.length).toBeGreaterThan(0);

    // Severe VSR defect rolls back runtime.vsr & removes from explicitRequests.vsrShots so bad VSR does NOT poison master!
    await engine.submit(root, postRev1.ticket!.ticketId, {
      summary: 'VSR 擦除字幕后把前景人物脸部擦糊',
      videoReviewed: true,
      framesReviewed: true,
      inspectionMethod: 'm4_video_native',
      observedTimeline: [
        { atSec: 0.5, visual: '字幕区域出现明显涂抹重影' },
        { atSec: 3.0, visual: '前景人物下巴被擦糊变形' },
      ],
      issues: [{ severity: 'severe', description: '去字幕擦糊前景主体' }],
    });
    const stRejected = readJson<{ shots: Record<string, { vsr?: string }>; explicitRequests: { vsrShots: string[] } }>(join(root, 'ledger/state.json'));
    expect(stRejected.shots.c1.vsr).toBeUndefined();
    expect(stRejected.explicitRequests.vsrShots).toEqual([]);

    // Re-request VSR -> clean post_review keeps runtime.vsr intact!
    await engine.humanDecide(root, { type: 'request_vsr', shotIds: ['c1'] });
    const postRev2 = await engine.runWorkers(root, 'vsr');
    expect(postRev2.ticket?.role).toBe('post_review');
    await engine.submit(root, postRev2.ticket!.ticketId, {
      summary: 'VSR 清理干净，前景无糊边',
      videoReviewed: true,
      framesReviewed: true,
      inspectionMethod: 'm4_video_native',
      observedTimeline: [
        { atSec: 0.5, visual: '底部字幕痕迹清理干净，背景纹理自然' },
        { atSec: 3.0, visual: '前景边缘锐利无伪影' },
      ],
      issues: [],
    });
    const stAccepted = readJson<{ shots: Record<string, { vsr?: string }> }>(join(root, 'ledger/state.json'));
    expect(stAccepted.shots.c1.vsr).toMatch(/^assets\/vsr\//);
  });
});
