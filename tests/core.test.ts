import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditPlan, type PlanAuditResult } from '../src/init-stage/plan-audit.js';
import { checkDirty, SCRIPT_BASELINE_RELATIVE, SCRIPT_MD_RELATIVE, unifiedDiff } from '../src/init-stage/dirty-check.js';
import { renderHtml, renderMarkdown } from '../src/init-stage/doc-renderer.js';
import { requireExplicit, requireExplicitOperation } from '../src/guards/explicit-gate.js';
import { requiresScriptSync } from '../src/guards/feedback-sync.js';
import { checkedSpeechLines } from '../src/guards/narration.js';
import { validatePrompt } from '../src/guards/prompt-gate.js';
import { deterministicJobId, SpendGuard, readJobs, totalSpent } from '../src/guards/spend-guard.js';
import { projectSchema, type Project } from '../src/schemas/project.js';
import { providersSchema, renderCommandTemplate } from '../src/schemas/providers.js';
import {
  H3_MODELS,
  H3_MODEL_MATRIX,
  imageRequestSchema,
  scriptSchema,
  validateVideoSpec,
  type H3Model,
  type Script,
} from '../src/schemas/script.js';
import { registerAsset, readManifest } from '../src/storage/asset-manifest.js';
import { WorkflowError, projectPath, readJson, sha256, writeJson, writeYaml } from '../src/storage/fs-store.js';
import { gitCommit, gitInit } from '../src/storage/git.js';
import { appendLesson, findLessons } from '../src/storage/knowledge-base.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const project: Project = projectSchema.parse({
  project_id: 'demo_project',
  initMode: 'external_script',
  resolution: '768P',
  aspectRatio: '16:9',
  budgetCap: 50,
  videoModel: 'MiniMax-H3',
});

function h3Shot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    shot_id: 'shot_01',
    title: '开场',
    engine: 'h3_video',
    video_route: { mode: 't2va', ratio: '16:9' },
    anchor_refs: ['char_host', 'voice_narrator'],
    continuity: { mode: 'chain_start' },
    timing: { duration_sec: 5 },
    audio: { mode: 'tts_voiceover', speaker_voice_anchor_id: 'voice_narrator' },
    beats: [{ beat_id: 'b1', start_sec: 0, end_sec: 3, action: 'char_host 抬头看向镜头', dialogue: [{ speaker: '主持人', text: '你好，欢迎收看。' }] }],
    acceptance: ['人物与锚点一致'],
    ...overrides,
  };
}

function codeShot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    shot_id: 'shot_02',
    title: '数据卡片',
    engine: 'hyperframes_code',
    code_video_spec: { visual_type: 'chart', data_payload: { values: [1, 2, 3] } },
    continuity: { mode: 'hard_cut' },
    timing: { duration_sec: 6 },
    audio: { mode: 'silent' },
    beats: [{ beat_id: 'b1', action: '柱状图依次升起' }],
    acceptance: ['数字清晰可读'],
    ...overrides,
  };
}

function makeScript(shots: Record<string, unknown>[] = [h3Shot(), codeShot()], overrides: Record<string, unknown> = {}): Script {
  return scriptSchema.parse({
    project_id: 'demo_project',
    schema_version: 1,
    revision: 1,
    source: { init_mode: 'external_script' },
    global: { title: '演示短视频', style_bible: '干净现代、暖色自然光', audio_strategy: 'hybrid', target_duration_sec: 11, duration_tolerance_sec: 2 },
    anchors: {
      entities: [
        { anchor_id: 'char_host', kind: 'character', name: '主持人', description: '短发，米色针织衫' },
        { anchor_id: 'voice_narrator', kind: 'voice', name: '旁白', description: '沉稳女声', voice_spec: { voice_id: 'female-shaonv', emotion: 'calm', speed: 1 } },
      ],
    },
    shots,
    ...overrides,
  });
}

function errorCodes(result: PlanAuditResult): string[] {
  return result.issues.map(issue => issue.code);
}

describe('one narrator per video', () => {
  function twoShots() {
    const script = makeScript([h3Shot(), codeShot({
      anchor_refs: ['voice_end'], audio: { mode: 'tts_voiceover', speaker_voice_anchor_id: 'voice_end' },
      beats: [{ beat_id: 'b2', action: '图表', dialogue: [{ speaker: '旁白', text: '结尾。' }] }],
    })]);
    script.anchors.entities.push({ ...script.anchors.entities[1], anchor_id: 'voice_end',
      name: '结尾音色', voice_spec: { voice_id: 'other' } });
    return script;
  }

  it('rejects a different closing voice across engines even if the narrator display name matches an anchor', () => {
    const script = twoShots();
    expect(auditPlan(script, project).issues).toContainEqual(expect.objectContaining({
      code: 'NARRATION_VOICE_MISMATCH', path: 'shots.1.beats.0.dialogue.0',
    }));
    script.anchors.entities[2].voice_spec = { voice_id: 'female-shaonv', speed: 0.9 };
    expect(auditPlan(script, project).passed).toBe(true);
    expect(() => checkedSpeechLines(script, { voice_narrator: 'same', voice_end: 'changed' }))
      .toThrow(/shot_02.*shot_01/);
    const lines = checkedSpeechLines(script, { voice_narrator: 'same', voice_end: 'same' });
    expect(lines.map(line => line.voice_setting.voice_id)).toEqual(['same', 'same']);
  });

  it('allows character dialogue but checks explicit narrator bindings within the same shot', () => {
    const script = twoShots();
    const beat = script.shots[0].beats[0];
    script.shots[1].beats[0].dialogue = [];
    beat.dialogue.push({ speaker: '来宾', speaker_anchor_id: 'voice_end', role: 'dialogue', text: '对白' });
    expect(auditPlan(script, project).passed).toBe(true);
    const lines = checkedSpeechLines(script, { voice_narrator: 'one', voice_end: 'two' });
    expect(lines.map(line => line.voice_setting.voice_id)).toEqual(['one', 'two']);
    beat.dialogue[1].role = 'narration';
    expect(errorCodes(auditPlan(script, project))).toContain('NARRATION_VOICE_MISMATCH');
  });

  it('rejects uncontrolled native narration and keeps native character speech', () => {
    const script = makeScript();
    script.shots[0].audio.mode = 'native_speech';
    expect(auditPlan(script, project).passed).toBe(true);
    script.shots[0].beats[0].dialogue[0].speaker = '旁白';
    expect(errorCodes(auditPlan(script, project))).toContain('NARRATION_REQUIRES_TTS');
  });
});

// ---------------------------------------------------------------------------

function specError(input: Parameters<typeof validateVideoSpec>[0]): string | undefined {
  try {
    validateVideoSpec(input);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

describe('H3 video model matrix', () => {
  it('validates every legal model / resolution / duration combination', () => {
    for (const model of H3_MODELS) {
      const caps = H3_MODEL_MATRIX[model];
      for (const resolution of caps.resolutions) {
        for (const duration of [caps.minDurationSec, caps.maxDurationSec]) {
          const violations: string[] = [];
          try {
            validateVideoSpec({ model, resolution, duration, ratio: '16:9', mode: 't2va' });
          } catch (error) {
            violations.push(String(error));
          }
          expect(violations).toEqual([]);
        }
      }
    }
  });

  it('enforces 4–15s vs 5–15s integer seconds', () => {
    expect(specError({ model: 'MiniMax-H3', duration: 4 })).toBeUndefined();
    expect(specError({ model: 'MiniMax-H3', duration: 3 })).toMatch(/4\.\.15/);
    expect(specError({ model: 'MiniMax-H3', duration: 16 })).toMatch(/4\.\.15/);
    expect(specError({ model: 'MiniMax-H3', duration: 5.5 })).toMatch(/integer/);
    expect(specError({ model: 'MiniMax-H3-Max', duration: 4 })).toMatch(/5\.\.15/);
    expect(specError({ model: 'MiniMax-H3-Max-Turbo', duration: 5 })).toBeUndefined();
    expect(specError({ model: 'MiniMax-H3-Highspeed', duration: 5.5 })).toMatch(/integer/);
  });

  it('enforces resolution support per model (2K only on H3 / MG, 480P forbidden on MG)', () => {
    expect(specError({ model: 'MiniMax-H3', resolution: '2K' })).toBeUndefined();
    expect(specError({ model: 'MiniMax-H3-MG', resolution: '2K' })).toBeUndefined();
    expect(specError({ model: 'MiniMax-H3-MG', resolution: '480P' })).toMatch(/not supported/);
    for (const model of ['MiniMax-H3-Highspeed', 'MiniMax-H3-Lite', 'MiniMax-H3-Max', 'MiniMax-H3-Max-Turbo', 'MiniMax-H3-NC'] as H3Model[]) {
      expect(specError({ model, resolution: '2K' })).toBeDefined();
    }
  });

  it('forbids adaptive for t2va and for Lite/NC r2va', () => {
    expect(specError({ model: 'MiniMax-H3', mode: 't2va', ratio: 'adaptive' })).toMatch(/t2va/);
    expect(specError({ model: 'MiniMax-H3', mode: 'i2va_first', ratio: 'adaptive' })).toBeUndefined();
    expect(specError({ model: 'MiniMax-H3-Lite', mode: 't2va', ratio: '16:9' })).toBeUndefined();
    expect(specError({ model: 'MiniMax-H3-Lite', mode: 'r2va', ratio: 'adaptive' })).toMatch(/adaptive/);
    expect(specError({ model: 'MiniMax-H3-NC', mode: 'i2va_last', ratio: 'adaptive' })).toMatch(/adaptive/);
    expect(specError({ model: 'Unknown-Model' })).toMatch(/Unknown H3 model/);
  });

  it('rejects mixing i2va frames with r2va references and r2va cap overflows', () => {
    const mixed = () => scriptSchema.parse({
      ...makeScript([h3Shot()]),
      shots: [h3Shot({ video_route: { mode: 'i2va_first', first_frame: 'assets/a.png', r2va_refs: { reference_image: ['assets/b.png'] } } })],
    });
    expect(mixed).toThrow();
    const tooManyImages = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => `assets/img_${n}.png`);
    expect(() => scriptSchema.parse({ ...makeScript(), shots: [h3Shot({ video_route: { mode: 'r2va', r2va_refs: { reference_image: tooManyImages } } })] })).toThrow();
    expect(() => scriptSchema.parse({ ...makeScript(), shots: [h3Shot({ video_route: { mode: 't2va', r2va_refs: { reference_image: ['a.png'] } } })] })).toThrow();
  });

  it('supports first_frame / last_frame as paths or anchor ids and r2va string-or-object values', () => {
    const script = scriptSchema.parse({
      ...makeScript(),
      shots: [
        h3Shot({ video_route: { mode: 'i2va_first', first_frame: 'shot_00' } }),
        h3Shot({
          shot_id: 'shot_02',
          continuity: { mode: 'hard_cut' },
          video_route: {
            mode: 'r2va',
            r2va_refs: {
              reference_image: ['assets/anchors/char_host.png'],
              reference_video: [{ path: 'assets/refs/run.mp4', duration_sec: 5 }],
              reference_audio: ['assets/refs/voice.wav'],
            },
          },
        }),
      ],
    });
    expect(script.shots[0]!.video_route?.first_frame).toBe('shot_00');
    expect(script.shots[1]!.video_route?.r2va_refs?.reference_video[0]).toEqual({ path: 'assets/refs/run.mp4', duration_sec: 5 });
  });

  it('accepts documented dialogue objects and optional timing', () => {
    const script = scriptSchema.parse(makeScript());
    expect(script.shots[0]!.beats[0]!.dialogue[0]).toMatchObject({ speaker: '主持人', text: '你好，欢迎收看。' });
    const timed = scriptSchema.parse({
      ...makeScript(),
      shots: [h3Shot({ beats: [{ beat_id: 'b1', action: '走路', dialogue: [{ speaker: 'A', text: '嗯', timing: '0-1' }] }] })],
    });
    expect(timed.shots[0]!.beats[0]!.dialogue[0]!.timing).toBe('0-1');
  });

  it('applies project defaults (profiles {}, autoApprove false, initMode required) and leaves budget/resolution optional', () => {
    expect(project.profiles).toEqual({});
    expect(project.autoApprove).toBe(false);
    const minimal = projectSchema.parse({ project_id: 'p', initMode: 'm4_default', aspectRatio: '16:9' });
    expect(minimal.resolution).toBeUndefined();
    expect(minimal.budgetCap).toBeUndefined();
    expect(() => projectSchema.parse({ resolution: '768P', aspectRatio: '16:9', budgetCap: 1 })).toThrow(/project_id/);
    expect(() => projectSchema.parse({ project_id: 'p', aspectRatio: '16:9', budgetCap: 1 })).toThrow(/initMode/);
  });

  it('enforces H3-Image size xor aspect_ratio/area and n <= 10', () => {
    expect(imageRequestSchema.parse({ model: 'MiniMax-H3-Image', prompt: '猫', aspect_ratio: '16:9', area: '2K' }).area).toBe('2K');
    expect(() => imageRequestSchema.parse({ model: 'MiniMax-H3-Image', prompt: '猫', size: '2048x1152', aspect_ratio: '16:9' })).toThrow();
    expect(imageRequestSchema.parse({ model: 'MiniMax-H3-Image', prompt: '猫', size: '1152x2048', disable_prompt_enhanced: true }).n).toBeUndefined();
    expect(() => imageRequestSchema.parse({ model: 'MiniMax-H3-Image', prompt: '猫', n: 11 })).toThrow();
    expect(() => imageRequestSchema.parse({ model: 'MiniMax-H3-Image', prompt: '猫', size: '100x100' })).toThrow();
  });

  it('validates providers.yaml shape and {{var}} templates', () => {
    const providers = providersSchema.parse({
      minimax: {
        baseUrl: 'https://api.minimax.io',
        apiKeyEnv: 'MINIMAX_API_KEY',
        defaultTransport: 'hybrid',
        mmxExecutable: 'mmx',
        mmxCommands: { 'video.generate': ['mmx', 'video', 'generate', '--model', '{{model}}', '--duration', '{{duration}}'] },
        video: { defaultModel: 'MiniMax-H3', defaultResolution: '768P', estimatedCostPerSec: 1 },
        image: { defaultModel: 'MiniMax-H3-Image', timeoutMs: 650000, maxRetries: 0, estimatedCost: 0.1 },
        speech: { defaultModel: 'speech-2.8-hd' },
        asr: { model: 'asr-1.0' },
        music: { mode: 'api', model: 'music-3.0', fallbackMode: 'local_comfyui', localFile: 'assets/bgm.mp3', sglangUrl: 'http://127.0.0.1:8000' },
      },
      tools: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', hyperframes: { executable: 'node', args: ['hf.mjs'] } },
    });
    expect(providers.minimax.defaultTransport).toBe('hybrid');
    expect(providers.minimax.image.maxRetries).toBe(0);
    expect(renderCommandTemplate(providers.minimax.mmxCommands!['video.generate']!, { model: 'MiniMax-H3', duration: 5 }))
      .toEqual(['mmx', 'video', 'generate', '--model', 'MiniMax-H3', '--duration', '5']);
    expect(() => providersSchema.parse({ minimax: { baseUrl: 'https://x', apiKeyEnv: 'K', defaultTransport: 'http', video: { defaultModel: 'MiniMax-H3', defaultResolution: '768P', estimatedCostPerSec: 1 }, image: { defaultModel: 'i', timeoutMs: 600000, maxRetries: 1, estimatedCost: 1 }, speech: { defaultModel: 's' }, asr: { model: 'a' }, music: { mode: 'api', model: 'm' } }, tools: { ffmpeg: 'f', ffprobe: 'p' } })).toThrow();
  });
});

describe('five-dimension Plan Audit', () => {
  it('passes a clean script with defaults', () => {
    const result = auditPlan(makeScript(), project);
    expect(result.issues).toEqual([]);
    expect(result.passed).toBe(true);
    expect(Object.keys(result.checks)).toEqual(['verbatim_coverage', 'timing_and_spec', 'anchor_and_mode', 'continuity_topology', 'boundary_and_redline']);
    expect(result.effectiveDefaults).toMatchObject({ model: 'MiniMax-H3', resolution: '768P', aspectRatio: '16:9' });
  });

  it('honours a model override (Max rejects 4s shots) and per-shot overrides', () => {
    const shooting4s = makeScript([h3Shot({ timing: { duration_sec: 4 } }), codeShot({ timing: { duration_sec: 7 } })]);
    expect(auditPlan(shooting4s, project).passed).toBe(true);
    const maxResult = auditPlan(shooting4s, project, { model: 'MiniMax-H3-Max' });
    expect(maxResult.passed).toBe(false);
    expect(errorCodes(maxResult)).toContain('PLAN_AUDIT_VIDEO_SPEC_INVALID');
    expect(maxResult.effectiveDefaults.model).toBe('MiniMax-H3-Max');
    const overrideShot = makeScript([h3Shot({ video_route: { mode: 't2va', ratio: '16:9', model_override: 'MiniMax-H3-Max' }, timing: { duration_sec: 4 } }), codeShot({ timing: { duration_sec: 7 } })]);
    expect(auditPlan(overrideShot, project, { model: 'MiniMax-H3' }).passed).toBe(false);
  });

  it('defers resolution and budget when the project omits them', () => {
    const minimal = projectSchema.parse({ project_id: 'demo_project', initMode: 'external_script', aspectRatio: '16:9' });
    const result = auditPlan(makeScript(), minimal);
    expect(result.passed).toBe(true);
    expect(result.effectiveDefaults.resolution).toBeUndefined();
    const md = renderMarkdown(makeScript(), minimal);
    expect(md).toContain('生成时选择');
    expect(md).toContain('未设置');
  });

  it('uses project resolution/aspectRatio defaults for t2va', () => {
    const noRatio = makeScript([h3Shot({ video_route: { mode: 't2va' } }), codeShot({ timing: { duration_sec: 6 } })]);
    expect(auditPlan(noRatio, project).passed).toBe(true);
    const lite = makeScript([h3Shot({ video_route: { mode: 't2va', model_override: 'MiniMax-H3-Lite' } }), codeShot({ timing: { duration_sec: 6 } })]);
    // Lite cannot do adaptive, but the project's explicit ratio is used, so this passes.
    expect(auditPlan(lite, project).passed).toBe(true);
    const mg = makeScript([h3Shot({ video_route: { mode: 't2va', model_override: 'MiniMax-H3-MG' } }), codeShot({ timing: { duration_sec: 6 } })]);
    expect(auditPlan(mg, project).passed).toBe(true);
    const mg480 = auditPlan(mg, { ...project, resolution: '480P' });
    expect(errorCodes(mg480)).toContain('PLAN_AUDIT_VIDEO_SPEC_INVALID');
    const liteAdaptive = makeScript([h3Shot({ video_route: { mode: 'i2va_last', last_frame: 'assets/end.png', model_override: 'MiniMax-H3-Lite' } })]);
    expect(errorCodes(auditPlan(liteAdaptive, project))).toContain('PLAN_AUDIT_VIDEO_SPEC_INVALID');
  });

  it('rejects total duration drift, unknown anchors, r2va caps and continuity cycles', () => {
    const long = makeScript([h3Shot({ timing: { duration_sec: 15 } }), codeShot()]);
    expect(errorCodes(auditPlan(long, project))).toContain('PLAN_AUDIT_TOTAL_DURATION_MISMATCH');
    const unknownAnchor = makeScript([h3Shot({ anchor_refs: ['char_host', 'voice_narrator', 'ghost'] })]);
    expect(errorCodes(auditPlan(unknownAnchor, project))).toContain('PLAN_AUDIT_UNKNOWN_ANCHOR_REF');
    const r2vaTotal = makeScript([h3Shot({ video_route: { mode: 'r2va', r2va_refs: { reference_video: [{ path: 'a.mp4', duration_sec: 10 }, { path: 'b.mp4', duration_sec: 10 }] } } })]);
    expect(errorCodes(auditPlan(r2vaTotal, project))).toContain('PLAN_AUDIT_R2VA_TOTAL_DURATION');
    const cycle = makeScript([h3Shot({ continuity: { mode: 'hard_cut', from_shot_id: 'shot_02' } }), codeShot()]);
    expect(errorCodes(auditPlan(cycle, project))).toContain('PLAN_AUDIT_UNEXPECTED_CONTINUITY_SOURCE');
    const backRef = makeScript([
      h3Shot({ continuity: { mode: 'chain_start' } }),
      h3Shot({ shot_id: 'shot_02', continuity: { mode: 'tail_frame', from_shot_id: 'shot_03' }, video_route: { mode: 'i2va_first', first_frame: 'shot_03' } }),
      h3Shot({ shot_id: 'shot_03', continuity: { mode: 'tail_frame', from_shot_id: 'shot_02' }, video_route: { mode: 'i2va_first', first_frame: 'shot_02' } }),
    ]);
    expect(errorCodes(auditPlan(backRef, project))).toContain('PLAN_AUDIT_CONTINUITY_ORDER_INVALID');
  });

  it('rejects post-production instructions inside shot actions and forbidden terms', () => {
    const leak = makeScript([h3Shot({ beats: [{ beat_id: 'b1', action: '人物说完后叠加字幕' }] })]);
    expect(errorCodes(auditPlan(leak, project))).toContain('PLAN_AUDIT_POST_PRODUCTION_IN_BEAT');
    const banned = makeScript([h3Shot()], {
      global: { title: '演示', style_bible: '干净', audio_strategy: 'hybrid', constraints: [{ id: 'no_x', kind: 'forbidden_term', description: 'no', terms: ['竞品A'] }] },
    });
    const withTerm = scriptSchema.parse({ ...banned, global: { ...banned.global, style_bible: '干净，不出现竞品A风格' } });
    expect(errorCodes(auditPlan(withTerm, project))).toContain('PLAN_AUDIT_FORBIDDEN_TERM');
  });

  it('checks verbatim coverage against the brief', () => {
    const script = scriptSchema.parse({
      ...makeScript([h3Shot({ source_excerpt: '第一句。', beats: [{ beat_id: 'b1', action: 'A' }] }), codeShot({ source_excerpt: '第二句。' })]),
      source: { init_mode: 'external_script', verbatim_coverage: 'exact', brief_path: 'source/brief.md', brief_sha256: sha256('第一句。第二句。') },
    });
    expect(auditPlan(script, project).checks.verbatim_coverage.status).toBe('failed');
    expect(auditPlan(script, project, { brief: '第一句。第二句。' }).passed).toBe(true);
    expect(errorCodes(auditPlan(script, project, { brief: '被改过的文案' }))).toContain('SOURCE_SHA256_MISMATCH');
    const ordered = scriptSchema.parse({ ...script, source: { ...script.source, verbatim_coverage: 'ordered_excerpts', brief_sha256: undefined } });
    expect(auditPlan(ordered, project, { brief: '前言。第二句。第一句。' }).passed).toBe(false);
  });

  it('requires declared engine boundaries', () => {
    const undeclared = makeScript([h3Shot(), codeShot({ continuity: { mode: 'chain_start' } })]);
    expect(errorCodes(auditPlan(undeclared, project))).toContain('PLAN_AUDIT_ENGINE_BOUNDARY_UNDECLARED');
    const declared = makeScript([h3Shot(), codeShot({ continuity: { mode: 'chain_start', transition_note: '淡入代码卡片' } })]);
    expect(auditPlan(declared, project).issues).toEqual([]);
  });
});

describe('twin-view rendering', () => {
  it('renders the 5-section human director script deterministically', () => {
    const md = renderMarkdown(makeScript(), project);
    for (const heading of ['## 一、项目概览', '## 二、视觉与音频总纲', '## 三、实体锚点一览', '## 四、分镜脚本', '## 五、后期音画']) {
      expect(md).toContain(heading);
    }
    expect(md).toContain('revision 1');
    expect(md).toContain('H3视频');
    expect(md).toContain('HyperFrames代码');
    expect(md).toContain('- [ ] 人物与锚点一致');
    expect(renderMarkdown(makeScript(), project)).toBe(md);
  });

  it('renders a self-contained HTML preview', () => {
    const html = renderHtml(makeScript(), project);
    expect(/^<!doctype html>/.test(html)).toBe(true);
    expect(html).toContain('审稿预览');
    expect(html).toContain('shot_01');
    expect(/src=["']https?:/.test(html)).toBe(false);
  });
});

describe('twin-view dirty check', () => {
  let root: string;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'mvw-dirty-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('detects a clean doc against the expected ledger hash', () => {
    const md = renderMarkdown(makeScript(), project);
    writeFileSync(join(root, SCRIPT_MD_RELATIVE), md);
    const result = checkDirty(root, sha256(md));
    expect(result.dirty).toBe(false);
    expect(result.diff).toBe('');
    expect(result.sha256).toBe(sha256(md));
  });

  it('flags human edits with a diff and never rewrites the file', () => {
    const baseline = renderMarkdown(makeScript(), project);
    const edited = baseline.replace('你好，欢迎收看。', '各位好，欢迎收看！');
    writeFileSync(join(root, SCRIPT_MD_RELATIVE), edited);
    writeFileSync(join(root, SCRIPT_BASELINE_RELATIVE), baseline);
    const result = checkDirty(root, sha256(baseline));
    expect(result.dirty).toBe(true);
    expect(result.diff).toContain('-');
    expect(result.diff.split('\n').includes('+| 0–3s | — | char_host 抬头看向镜头 | **主持人**：各位好，欢迎收看！ |')).toBe(true);
    expect(result.diff).toMatch(/^--- a\/script\.md$/m);
    expect(readFileSync(join(root, SCRIPT_MD_RELATIVE), 'utf8')).toBe(edited);
  });

  it('falls back to script.baseline.md when no expected hash is supplied', () => {
    const baseline = renderMarkdown(makeScript(), project);
    writeFileSync(join(root, SCRIPT_MD_RELATIVE), baseline);
    writeFileSync(join(root, SCRIPT_BASELINE_RELATIVE), baseline);
    expect(checkDirty(root, undefined).dirty).toBe(false);
    writeFileSync(join(root, SCRIPT_MD_RELATIVE), `${baseline}\n人工批注\n`);
    const dirty = checkDirty(root, undefined);
    expect(dirty.dirty).toBe(true);
    expect(dirty.baselineSource).toBe('baseline');
  });

  it('produces unified diffs with hunk headers', () => {
    const diff = unifiedDiff('a\nb\nc\n', 'a\nB\nc\n');
    expect(diff).toContain('@@ -1,3 +1,3 @@');
    expect(diff).toContain('-b');
    expect(diff).toContain('+B');
  });
});

describe('storage', () => {
  let root: string;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'mvw-store-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('writes and reads JSON/YAML atomically and hashes', () => {
    writeJson(join(root, 'a', 'b.json'), { x: 1 });
    writeYaml(join(root, 'c.yaml'), { hello: '世界' });
    expect(readJson<{ x: number }>(join(root, 'a', 'b.json'))).toEqual({ x: 1 });
    expect(readFileSync(join(root, 'c.yaml'), 'utf8')).toContain('世界');
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('prevents path escapes including existing symlinks', () => {
    expect(() => projectPath(root, '../outside.txt')).toThrow(WorkflowError);
    expect(() => projectPath(root, 'a/../../outside.txt')).toThrow(WorkflowError);
    const outside = mkdtempSync(join(tmpdir(), 'mvw-outside-'));
    try {
      symlinkSync(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
      expect(() => projectPath(root, 'link/evil.txt')).toThrow(/PROJECT_PATH_ESCAPE/);
      expect(projectPath(root, 'assets/ok.mp4')).toBe(join(root, 'assets', 'ok.mp4'));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('registers assets with relative paths and rejects escapes', () => {
    mkdirSync(join(root, 'assets', 'shots'), { recursive: true });
    writeFileSync(join(root, 'assets', 'shots', 's1.mp4'), 'video-bytes');
    const asset = registerAsset(root, { id: 'shot_01', localPath: 'assets/shots/s1.mp4', kind: 'shot' });
    expect(asset.localPath).toBe('assets/shots/s1.mp4');
    expect(readManifest(root).assets.shot_01?.sha256).toBe(sha256('video-bytes'));
    expect(registerAsset(root, { id: 'shot_01', localPath: 'assets/shots/s1.mp4', kind: 'shot' }).localPath).toBe('assets/shots/s1.mp4');
    writeFileSync(join(root, 'assets', 'shots', 's2.mp4'), 'other');
    expect(() => registerAsset(root, { id: 'shot_01', localPath: 'assets/shots/s2.mp4', kind: 'shot' })).toThrow(/ASSET_ID_CONFLICT/);
    expect(() => registerAsset(root, { id: 'escape', localPath: '../escape.mp4', kind: 'other' })).toThrow(/PROJECT_PATH_ESCAPE/);
  });

  it('appends and queries lessons', () => {
    appendLesson(root, { shotId: 'shot_01', feedback: { text: '角色服装漂移，需固定锚点', tags: ['consistency'] } });
    appendLesson(root, { shotId: 'shot_02', feedback: { text: '渲染出现闪烁', tags: ['rendering'] } });
    expect(findLessons(root, { shotId: 'shot_01' })).toHaveLength(1);
    expect(findLessons(root, { text: '漂移' })[0]?.shotId).toBe('shot_01');
    expect(findLessons(root, { tags: ['rendering'] })[0]?.shotId).toBe('shot_02');
    expect(readFileSync(join(root, 'kb', 'lessons.md'), 'utf8')).toContain('shot_01');
  });

  it('initialises git and commits synchronously', () => {
    writeFileSync(join(root, 'project.yaml'), 'project_id: p\n');
    gitInit(root);
    expect(existsSync(join(root, '.git'))).toBe(true);
    const commit = gitCommit(root, 'init project');
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(commit).toBe(gitCommit(root, 'no changes'));
    expect(execFileSync('git', ['log', '--oneline'], { cwd: root, encoding: 'utf8' }).trim().split('\n')).toHaveLength(1);
  });
});

describe('guards', () => {
  it('prompt gate rejects technical parameters and post-production leakage', () => {
    const script = makeScript();
    const promptError = (prompt: string) => {
      try {
        validatePrompt(prompt, script);
        return undefined;
      } catch (error) {
        return (error as WorkflowError).code;
      }
    };
    expect(promptError('char_host 在 768P 暖光中抬头，旁白 voice_narrator 开始说话')).toBe('PROMPT_TECHNICAL_PARAMETER');
    expect(promptError('char_host 抬头，叠加字幕：你好')).toBe('PROMPT_POST_PRODUCTION_LEAK');
    expect(promptError('一个人在走路')).toBe('PROMPT_ANCHOR_UNBOUND');
    expect(promptError('char_host 与 voice_narrator 在窗边交谈')).toBeUndefined();
  });

  it('explicit gate refuses default-off operations', () => {
    const gate = (fn: () => void) => {
      try {
        fn();
        return undefined;
      } catch (error) {
        return (error as WorkflowError).code;
      }
    };
    expect(gate(() => requireExplicit(false))).toBe('EXPLICIT_USER_REQUEST_REQUIRED');
    expect(gate(() => requireExplicit(true))).toBeUndefined();
    expect(gate(() => requireExplicitOperation(undefined, { type: 'upscale' }))).toBe('EXPLICIT_USER_REQUEST_REQUIRED');
    expect(gate(() => requireExplicitOperation({ vsrShots: [], upscale2k: true }, { type: 'vsr', shotId: 'shot_01' }))).toBe('EXPLICIT_USER_REQUEST_REQUIRED');
    expect(gate(() => requireExplicitOperation({ vsrShots: ['shot_01'], upscale2k: false }, { type: 'vsr', shotId: 'shot_01' }))).toBeUndefined();
  });

  it('feedback sync gate separates creative from rendering-only feedback', () => {
    expect(requiresScriptSync('把台词改成更口语化一点')).toBe(true);
    expect(requiresScriptSync('镜头时间太长，缩短到 4 秒')).toBe(true);
    expect(requiresScriptSync('画面出现闪烁和压缩伪影')).toBe(false);
    expect(requiresScriptSync('frames flicker')).toBe(false);
    expect(requiresScriptSync('')).toBe(true);
  });
});

/** PID of a process that is alive and is NOT the current one (ppid may be a reparented host in some sandboxes). */
function otherLivePid(): number {
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const candidates = [process.ppid, 1, process.pid === 1 ? process.ppid + 1 : 1];
  const found = candidates.find(pid => pid !== process.pid && isAlive(pid));
  if (found === undefined) throw new Error('No live foreign PID available for the single-flight test');
  return found;
}

describe('spend guard (mocked providers only)', () => {
  let root: string;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'mvw-spend-'));
    writeYaml(join(root, 'script.yaml'), { revision: 3 });
    mkdirSync(join(root, 'assets', 'anchors'), { recursive: true });
    writeFileSync(join(root, 'assets', 'anchors', 'char.png'), 'png-bytes');
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const input = (overrides: Record<string, unknown> = {}) => ({
    targetId: 'shot_01', kind: 'video' as const, revision: 3, currentRevision: 3, profile: 'minimax_http',
    payload: { model: 'MiniMax-H3', prompt: 'hello', duration: 5 }, referencePaths: ['assets/anchors/char.png'],
    estimatedCost: 5, budgetCap: 20, ...overrides,
  });

  it('runs a mocked submission and records owner state', async () => {
    const guard = new SpendGuard(root);
    const submit = vi.fn(async () => ({ taskId: 'task-1' }));
    const result = await guard.run(input(), submit);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(result.result).toEqual({ taskId: 'task-1' });
    const jobs = readJobs(root);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ jobId: result.jobId, status: 'succeeded', targetId: 'shot_01', revision: 3 });
    expect(totalSpent(root)).toBe(5);
  });

  it('refuses stale revisions before spending', async () => {
    const guard = new SpendGuard(root);
    const submit = vi.fn(async () => 'ok');
    await expect(guard.run(input({ revision: 2 }), submit)).rejects.toMatchObject({ code: 'SCRIPT_REVISION_MISMATCH' });
    expect(submit.mock.calls).toHaveLength(0);
    expect(readJobs(root)).toHaveLength(0);
  });

  it('deduplicates the deterministic jobId', async () => {
    const guard = new SpendGuard(root);
    await guard.run(input(), async () => 'first');
    const submit = vi.fn(async () => 'second');
    await expect(guard.run(input(), submit)).rejects.toMatchObject({ code: 'DUPLICATE_PAID_JOB' });
    expect(submit.mock.calls).toHaveLength(0);
    expect(deterministicJobId('p', { a: 1, b: 2 }, ['x', 'y'])).toBe(deterministicJobId('p', { b: 2, a: 1 }, ['y', 'x']));
  });

  it('enforces the budget cap against the ledger', async () => {
    const guard = new SpendGuard(root);
    await guard.run(input({ payload: { n: 1 }, estimatedCost: 12 }), async () => 'ok');
    await expect(guard.run(input({ payload: { n: 2 }, estimatedCost: 12 }), async () => 'ok')).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
  });

  it('does not enforce a budget cap when the project leaves it unset', async () => {
    const guard = new SpendGuard(root);
    await guard.run(input({ payload: { n: 1 }, estimatedCost: 30, budgetCap: undefined }), async () => 'ok');
    await guard.run(input({ payload: { n: 2 }, estimatedCost: 30, budgetCap: undefined }), async () => 'ok');
    expect(totalSpent(root)).toBe(60);
  });

  it('refuses a live foreign single-flight lock and never removes it', async () => {
    const guard = new SpendGuard(root);
    mkdirSync(join(root, 'ledger'), { recursive: true });
    const livePid = otherLivePid();
    writeFileSync(join(root, 'ledger', '.lock.shot_01'), `${livePid}\n`);
    const submit = vi.fn(async () => 'ok');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(guard.run(input(), submit)).rejects.toMatchObject({ code: 'SINGLE_FLIGHT_ACTIVE' });
    }
    expect(readFileSync(join(root, 'ledger', '.lock.shot_01'), 'utf8')).toBe(`${livePid}\n`);
    expect(submit.mock.calls).toHaveLength(0);
    expect(readJobs(root)).toHaveLength(0);
  });

  it('refuses a second submission for a target that is still in flight', async () => {
    const guard = new SpendGuard(root);
    let release: () => void = () => undefined;
    const slow = guard.run(input({ payload: { n: 9 } }), () => new Promise<string>(resolve => { release = () => resolve('ok'); }));
    for (;;) {
      if (readJobs(root).some(job => job.status === 'submitting')) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const second = vi.fn(async () => 'ok');
    await expect(guard.run(input({ payload: { n: 10 } }), second)).rejects.toMatchObject({ code: 'JOB_IN_FLIGHT' });
    expect(second.mock.calls).toHaveLength(0);
    release();
    await slow;
    expect(readJobs(root).map(job => job.status)).toEqual(['succeeded']);
  });

  it('escalates a submission interrupted by a dead owner to UNKNOWN, then recovers via resolve()', async () => {
    const guard = new SpendGuard(root);
    mkdirSync(join(root, 'ledger'), { recursive: true });
    writeFileSync(join(root, 'ledger', '.lock.shot_01'), '2147483646\n');
    const abandoned = vi.fn(() => new Promise(() => undefined)); // provider call never settles
    void guard.run(input(), abandoned);
    for (;;) {
      if (readJobs(root).some(job => job.status === 'submitting')) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    rmSync(join(root, 'ledger', '.lock.shot_01'), { force: true });
    expect(readJobs(root)[0]?.status).toBe('submitting');
    await expect(guard.run(input({ payload: { n: 2 } }), async () => 'ok')).rejects.toMatchObject({ code: 'UNKNOWN_JOB_LOCKED' });
    expect(readJobs(root)[0]?.status).toBe('unknown');
    const job = readJobs(root)[0]!;
    expect(guard.resolve({ jobId: job.jobId, confirmedAbsent: true, evidence: 'no task listed; owner died before submit' }).status).toBe('confirmed_absent');
    expect(totalSpent(root)).toBe(0);
  });

  it('reclaims a lock left behind by a dead process', async () => {
    const guard = new SpendGuard(root);
    mkdirSync(join(root, 'ledger'), { recursive: true });
    writeFileSync(join(root, 'ledger', '.lock.shot_01'), '2147483646\n');
    const result = await guard.run(input(), async () => 'ok');
    expect(result.result).toBe('ok');
  });

  it('checks reference existence for images and videos', async () => {
    const guard = new SpendGuard(root);
    await expect(guard.run(input({ referencePaths: ['assets/anchors/missing.png'] }), async () => 'ok')).rejects.toMatchObject({ code: 'REFERENCE_MISSING' });
    await expect(guard.run(input({ kind: 'image', targetId: 'anchor_char', referencePaths: ['../outside.png'] }), async () => 'ok')).rejects.toMatchObject({ code: 'REFERENCE_OUTSIDE_PROJECT' });
  });

  it('hard-locks ambiguous submissions as UNKNOWN until explicitly resolved', async () => {
    const guard = new SpendGuard(root);
    const failure = await guard.run(input(), async () => {
      throw new Error('socket hang up');
    }).catch(error => error as WorkflowError);
    expect(failure).toBeInstanceOf(WorkflowError);
    expect(failure.code).toBe('UNKNOWN');
    const [job] = readJobs(root);
    expect(job?.status).toBe('unknown');
    expect(totalSpent(root)).toBe(5);
    // UNKNOWN hard lock: no automatic resubmission, even with a different payload.
    await expect(guard.run(input({ payload: { retry: true } }), async () => 'ok')).rejects.toMatchObject({ code: 'UNKNOWN_JOB_LOCKED' });
    // ...and the submit function never runs again.
    const resubmit = vi.fn(async () => 'ok');
    await guard.run(input({ payload: { retry: true } }), resubmit).catch(() => undefined);
    expect(resubmit.mock.calls).toHaveLength(0);
    // Unlock with evidence + recovered taskId.
    const resolved = guard.resolve({ jobId: job!.jobId, taskId: 'task-abc', evidence: 'list/video_generation shows task-abc' });
    expect(resolved).toMatchObject({ status: 'submitted', taskId: 'task-abc' });
    expect(readJobs(root).find(entry => entry.jobId === job!.jobId)).toMatchObject({ taskId: 'task-abc' });
    // Same signature is still deduplicated after recovery.
    await expect(guard.run(input(), async () => 'ok')).rejects.toMatchObject({ code: 'DUPLICATE_PAID_JOB' });
  });

  it('releases and credits explicit provider rejections', async () => {
    const guard = new SpendGuard(root);
    await expect(guard.run(input(), async () => {
      throw new WorkflowError('PROVIDER_REJECTED', '400 invalid prompt');
    })).rejects.toMatchObject({ code: 'PROVIDER_REJECTED' });
    const [job] = readJobs(root);
    expect(job?.status).toBe('rejected');
    expect(totalSpent(root)).toBe(0);
    // A rejected (definitively unpaid) signature may be retried.
    await expect(guard.run(input(), async () => 'ok')).resolves.toMatchObject({ jobId: job!.jobId });
  });

  it('credits confirmed-absent resolutions', async () => {
    const guard = new SpendGuard(root);
    await guard.run(input(), async () => {
      throw new Error('timeout');
    }).catch(() => undefined);
    const [job] = readJobs(root);
    expect(() => guard.resolve({ jobId: job!.jobId, evidence: '' })).toThrow(/EVIDENCE_REQUIRED/);
    const resolved = guard.resolve({ jobId: job!.jobId, confirmedAbsent: true, evidence: 'not listed remotely' });
    expect(resolved.status).toBe('confirmed_absent');
    expect(totalSpent(root)).toBe(0);
    expect(() => guard.resolve({ jobId: job!.jobId, confirmedAbsent: true, evidence: 'again' })).toThrow(/JOB_NOT_UNKNOWN/);
  });

  it('applies the same guard to non-idempotent H3 Image', async () => {
    const guard = new SpendGuard(root);
    const image = input({ targetId: 'anchor_char', kind: 'image', profile: 'minimax_http', payload: { model: 'MiniMax-H3-Image', n: 1 }, estimatedCost: 1 });
    await guard.run(image, async () => ({ url: 'mm_file://abc' }));
    await expect(guard.run(image, async () => undefined)).rejects.toMatchObject({ code: 'DUPLICATE_IMAGE_JOB' });
  });
});
