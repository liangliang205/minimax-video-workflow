import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  continuesFromShot,
  H3_MODEL_MATRIX,
  h3ModelSchema,
  h3RatioSchema,
  h3ResolutionSchema,
  R2VA_REF_LIMITS,
  validateVideoSpec,
  type H3Model,
  type Script,
  type Shot,
} from '../schemas/script.js';
import type { Project } from '../schemas/project.js';
import { sourceBriefMetadataSchema, type SourceBriefMetadata } from '../schemas/ledger.js';
import { SOURCE_BRIEF_METADATA_RELATIVE } from './dirty-check.js';
import { speechPauseSeconds, speechPlan, speechReadingText, speechUnits, stripSpeechMarkers } from '../guards/narration.js';
import { isInsideProject, readJson, sha256, WorkflowError } from '../storage/fs-store.js';

export const PLAN_AUDIT_RELATIVE = 'ledger/plan-audit.json';

export interface AuditIssue {
  dimension: AuditDimension;
  severity: 'error' | 'warning';
  code: string;
  message: string;
  path?: string;
}

export const AUDIT_DIMENSIONS = [
  'verbatim_coverage',
  'timing_and_spec',
  'anchor_and_mode',
  'continuity_topology',
  'boundary_and_redline',
] as const;
export type AuditDimension = (typeof AUDIT_DIMENSIONS)[number];

export interface PlanAuditResult {
  passed: boolean;
  issues: AuditIssue[];
  warnings: AuditIssue[];
  /** `issues` + `warnings`, in check order. */
  findings: AuditIssue[];
  checks: Record<AuditDimension, { status: 'passed' | 'failed' | 'skipped'; errors: AuditIssue[]; warnings: AuditIssue[] }>;
  scriptRevision: number;
  scriptFingerprint: string;
  /** Execution-time model defaults, so overrides are visible in the report. */
  effectiveDefaults: { model: string; resolution?: string; aspectRatio: string };
}

export interface AuditPlanOptions {
  /** Raw/decoded content of `source/brief.md` — avoids file lookups. */
  brief?: string;
  /** Effective default H3 model for this audit (overrides the project default). */
  model?: H3Model;
  /** Machine-agnostic brief metadata; falls back to `ledger/source-brief.json` when `brief` is given. */
  sourceBrief?: SourceBriefMetadata;
  projectRoot?: string;
}

interface Context {
  script: Script;
  project: Project;
  model: H3Model;
  resolution?: string;
  aspectRatio: string;
  brief?: string;
  projectRoot?: string;
  issues: AuditIssue[];
  warnings: AuditIssue[];
}

/**
 * Effective default model: `options.model` override > project.videoModel > the
 * H3 model declared per shot (most used override) > first model in the official
 * matrix. Per-shot `model_override` still wins for that shot.
 */
function effectiveModel(script: Script, project: Project, override?: H3Model): H3Model {
  if (override) return override;
  if (project.videoModel) return project.videoModel;
  const usage = new Map<H3Model, number>();
  for (const shot of script.shots) {
    const model = shot.video_route?.model_override;
    if (model) usage.set(model, (usage.get(model) ?? 0) + 1);
  }
  const ranked = [...usage.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  return ranked[0]?.[0] ?? (h3ModelSchema.options[0] as H3Model);
}

function stripWhitespace(value: string): string {
  return value.replace(/\s+/gu, '');
}

function briefText(root: string, path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    const absolute = isInsideProject(root, path);
    return existsSync(absolute) ? readFileSync(absolute, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

function resolveBrief(context: Context, options: AuditPlanOptions): { text?: string; recorded?: SourceBriefMetadata } {
  const source = context.script.source;
  let recorded = options.sourceBrief;
  if (!recorded && options.brief !== undefined && context.projectRoot && existsSync(isInsideProject(context.projectRoot, SOURCE_BRIEF_METADATA_RELATIVE))) {
    recorded = sourceBriefMetadataSchema.parse(readJson(isInsideProject(context.projectRoot, SOURCE_BRIEF_METADATA_RELATIVE)));
  }
  let text = options.brief;
  if (text === undefined && context.projectRoot) text = briefText(context.projectRoot, recorded?.path ?? source.brief_path);
  return { text, recorded };
}

// --- 1. Verbatim coverage ---------------------------------------------------

function checkCoverage(context: Context, options: AuditPlanOptions, record: AuditRecorder) {
  const { script } = context;
  const { text, recorded } = resolveBrief(context, options);
  const source = script.source;
  if (recorded) {
    if (text === undefined) record({ severity: 'error', code: 'SOURCE_BRIEF_MISSING', message: `Cannot read the immutable brief at ${recorded.path}`, path: recorded.path });
    else if (sha256(text) !== recorded.sha256) record({ severity: 'error', code: 'SOURCE_BRIEF_CHANGED', message: 'source/brief.md was modified after it was snapshotted', path: recorded.path });
  }
  if (source.brief_sha256) {
    if (text === undefined) {
      record({ severity: 'error', code: 'SOURCE_BRIEF_MISSING', message: `source.brief_path ${source.brief_path ?? '(unset)'} does not resolve to a readable brief`, path: 'source.brief_path' });
    } else if (sha256(text) !== source.brief_sha256) {
      record({ severity: 'error', code: 'SOURCE_SHA256_MISMATCH', message: 'The brief content does not match source.brief_sha256', path: 'source.brief_sha256' });
    }
  }
  if (source.verbatim_coverage === 'none') return 'skipped' as const;
  const baseline = source.canonical_text ?? text;
  if (baseline === undefined) {
    record({ severity: 'error', code: 'COVERAGE_BASELINE_MISSING', message: 'Verbatim coverage needs the brief content or source.canonical_text', path: 'source' });
    return 'failed' as const;
  }
  const shots = script.shots;
  if (source.verbatim_coverage === 'exact') {
    const joined = shots.map((shot: Shot) => shot.source_excerpt ?? '').join('');
    if (shots.some(shot => !shot.source_excerpt)) {
      record({ severity: 'error', code: 'COVERAGE_EXCERPT_MISSING', message: 'Every shot needs source_excerpt for exact coverage', path: 'shots' });
    } else if (stripWhitespace(joined) !== stripWhitespace(baseline)) {
      record({ severity: 'error', code: 'PLAN_AUDIT_COVERAGE_MISMATCH', message: 'Shot excerpts do not reproduce the brief exactly and in order', path: 'shots' });
    }
    return undefined;
  }
  if (source.verbatim_coverage === 'ordered_excerpts') {
    let cursor = 0;
    shots.forEach((shot, index) => {
      if (!shot.source_excerpt) return;
      const at = baseline.indexOf(shot.source_excerpt, cursor);
      if (at === -1) {
        record({ severity: 'error', code: 'PLAN_AUDIT_EXCERPT_NOT_FOUND_OR_OUT_OF_ORDER', message: `Excerpt "${shot.source_excerpt.slice(0, 40)}…" is absent or out of order`, path: `shots.${index}.source_excerpt` });
      } else {
        cursor = at + shot.source_excerpt.length;
      }
    });
  }
  return undefined;
}

// --- 2. Timing & specs --------------------------------------------------------

function effectiveShotRatio(shot: Shot, context: Context): string | undefined {
  const route = shot.video_route;
  if (!route) return context.aspectRatio;
  if (route.mode === 't2va') return route.ratio ?? context.aspectRatio;
  const model = route.model_override ?? context.model;
  if (route.mode === 'r2va') return route.ratio ?? (H3_MODEL_MATRIX[model].supportsAdaptive ? 'adaptive' : context.aspectRatio);
  return 'adaptive';
}

/** Hard and soft speech-rate limits (effective spoken units per second, docs/speech-generation-guide.md §3). */
export const SPEECH_RATE_WARN_UPS = 5.5;
export const SPEECH_RATE_ERROR_UPS = 6.5;
export const SPEECH_RATE_MIN_UNITS = 12;

function dialogueWindowSec(timing: Shot['beats'][number]['dialogue'][number]['timing']): number | undefined {
  if (!timing) return undefined;
  if (typeof timing === 'object') return timing.end_sec > timing.start_sec ? timing.end_sec - timing.start_sec : undefined;
  const match = timing.match(/^\s*(\d+(?:\.\d+)?)\s*(?:-|–|~|to)\s*(\d+(?:\.\d+)?)/u);
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? end - start : undefined;
}

/** Validate speech duration and speaking rate across ALL engines (h3_video and hyperframes_code) and per-beat windows. */
function checkShotSpeechTiming(shot: Shot, path: string, record: AuditRecorder, warn: AuditRecorder) {
  const pause = shot.timing.action_pause_sec ?? 0;
  let totalSpeechSec = 0;
  let totalUnits = 0;
  let hasRateError = false;
  let hasRateWarn = false;

  shot.beats.forEach((beat, beatIndex) => {
    if (!beat.dialogue.length) return;
    let beatUnboundedUnits = 0;
    beat.dialogue.forEach((line, lineIndex) => {
      const reading = speechReadingText(line);
      const clean = stripSpeechMarkers(reading);
      const linePause = speechPauseSeconds(reading);
      const units = speechUnits(reading);
      totalUnits += units;
      totalSpeechSec += countSpeech(clean) + linePause;
      const lineWindow = dialogueWindowSec(line.timing);
      if (lineWindow !== undefined) {
        const rate = units / lineWindow;
        if (units >= SPEECH_RATE_MIN_UNITS && rate > SPEECH_RATE_ERROR_UPS) {
          hasRateError = true;
          record({
            severity: 'error', code: 'PLAN_AUDIT_SPEECH_RATE_EXCEEDED',
            message: `镜头 ${shot.shot_id} 节拍 ${beat.beat_id} 台词在 ${lineWindow.toFixed(1)}s 窗口内约 ${Math.round(units)} 有效字（${rate.toFixed(1)} 字/秒 > ${SPEECH_RATE_ERROR_UPS}），正常语速无法念完；请精简台词或拉长窗口`,
            path: `${path}.beats.${beatIndex}.dialogue.${lineIndex}`,
          });
        } else if (units >= SPEECH_RATE_MIN_UNITS && rate > SPEECH_RATE_WARN_UPS) {
          hasRateWarn = true;
          warn({
            severity: 'warning', code: 'PLAN_AUDIT_SPEECH_RATE_TOO_HIGH',
            message: `镜头 ${shot.shot_id} 节拍 ${beat.beat_id} 台词在 ${lineWindow.toFixed(1)}s 窗口内约 ${Math.round(units)} 有效字（${rate.toFixed(1)} 字/秒），语速偏赶`,
            path: `${path}.beats.${beatIndex}.dialogue.${lineIndex}`,
          });
        }
      } else {
        beatUnboundedUnits += units;
      }
    });
    if (beatUnboundedUnits >= SPEECH_RATE_MIN_UNITS && beat.start_sec !== undefined && beat.end_sec !== undefined && beat.end_sec > beat.start_sec) {
      const beatWindow = beat.end_sec - beat.start_sec;
      const rate = beatUnboundedUnits / beatWindow;
      if (rate > SPEECH_RATE_ERROR_UPS) {
        hasRateError = true;
        record({
          severity: 'error', code: 'PLAN_AUDIT_SPEECH_RATE_EXCEEDED',
          message: `镜头 ${shot.shot_id} 节拍 ${beat.beat_id}（${beat.start_sec}–${beat.end_sec}s，窗口 ${beatWindow.toFixed(1)}s）塞入约 ${Math.round(beatUnboundedUnits)} 有效字（${rate.toFixed(1)} 字/秒 > ${SPEECH_RATE_ERROR_UPS}），会逼迫配音暴力加速或被截断；请精简台词、提前入词或拉长镜头`,
          path: `${path}.beats.${beatIndex}`,
        });
      } else if (rate > SPEECH_RATE_WARN_UPS) {
        hasRateWarn = true;
        warn({
          severity: 'warning', code: 'PLAN_AUDIT_SPEECH_RATE_TOO_HIGH',
          message: `镜头 ${shot.shot_id} 节拍 ${beat.beat_id}（${beatWindow.toFixed(1)}s）约 ${Math.round(beatUnboundedUnits)} 有效字（${rate.toFixed(1)} 字/秒），语速偏赶`,
          path: `${path}.beats.${beatIndex}`,
        });
      }
    }
  });

  const speechEstimate = Math.max(shot.timing.speech_sec ?? 0, totalSpeechSec);
  if (speechEstimate + pause > shot.timing.duration_sec + 0.5) {
    warn({
      severity: 'warning', code: 'PLAN_AUDIT_SPEECH_OVERFLOW',
      message: `Speech/pauses need ~${(speechEstimate + pause).toFixed(1)}s inside a ${shot.timing.duration_sec}s shot`,
      path: `${path}.timing`,
    });
  }
  const speakingSec = shot.timing.speech_sec && totalUnits ? shot.timing.speech_sec : shot.timing.duration_sec;
  if (totalUnits >= SPEECH_RATE_MIN_UNITS && speakingSec > 0) {
    const wholeRate = totalUnits / speakingSec;
    if (wholeRate > SPEECH_RATE_ERROR_UPS && !hasRateError) {
      record({
        severity: 'error', code: 'PLAN_AUDIT_SPEECH_RATE_EXCEEDED',
        message: `镜头 ${shot.shot_id} 全镜 ${speakingSec}s 约 ${Math.round(totalUnits)} 有效字（${wholeRate.toFixed(1)} 字/秒 > ${SPEECH_RATE_ERROR_UPS}），正常语速无法念完；请精简台词或拉长镜头`,
        path: `${path}.beats`,
      });
    } else if (wholeRate > SPEECH_RATE_WARN_UPS && !hasRateError && !hasRateWarn) {
      warn({
        severity: 'warning', code: 'PLAN_AUDIT_SPEECH_RATE_TOO_HIGH',
        message: `镜头 ${shot.shot_id} 全镜 ${speakingSec}s 约 ${Math.round(totalUnits)} 有效字（${wholeRate.toFixed(1)} 字/秒），语速偏赶`,
        path: `${path}.beats`,
      });
    }
  }
}

/** H3 duration: 4–15s (5–15s for Max / Max-Turbo), integer seconds, honouring the model override. */
function checkShotH3(shot: Shot, context: Context, path: string, record: AuditRecorder, warn: AuditRecorder) {
  const route = shot.video_route!;
  const model = route.model_override ?? context.model;
  const resolution = route.resolution_override ?? context.resolution;
  const ratio = effectiveShotRatio(shot, context);
  try {
    validateVideoSpec({ model, resolution, duration: shot.timing.duration_sec, ratio, mode: route.mode });
  } catch (error) {
    record({ severity: 'error', code: 'PLAN_AUDIT_VIDEO_SPEC_INVALID', message: (error as Error).message, path });
  }
  if (!Number.isInteger(shot.timing.duration_sec)) {
    record({ severity: 'error', code: 'PLAN_AUDIT_NON_INTEGER_DURATION', message: `H3 shots require integer seconds; got ${shot.timing.duration_sec}s`, path: `${path}.timing.duration_sec` });
  }
  // h3-storyboard (docs/h3-storyboard-guide.md): dense expression beats get averaged out, and a post-speech beat
  // inside the same native-speech clip makes lip movement fill the frame. Warnings only — they never reject a plan.
  if (shot.beats.length > 3) {
    warn({ severity: 'warning', code: 'PLAN_AUDIT_BEAT_DENSITY', message: `H3 shot has ${shot.beats.length} beats; more than 3 expression beats in one clip are usually averaged out — split the shot, keep one main beat, or use larger body actions`, path: `${path}.beats` });
  }
  let lastDialogueBeat = -1;
  shot.beats.forEach((beat, index) => { if (beat.dialogue.length > 0) lastDialogueBeat = index; });
  if (shot.audio.mode === 'native_speech' && lastDialogueBeat >= 0 && lastDialogueBeat < shot.beats.length - 1) {
    const trailing = shot.beats.slice(lastDialogueBeat + 1).map(beat => beat.beat_id).join(', ');
    warn({ severity: 'warning', code: 'PLAN_AUDIT_SPEECH_BEAT_CONFLICT', message: `Dialogue ends at ${shot.beats[lastDialogueBeat]!.beat_id} but beat(s) ${trailing} follow in the same clip; move post-speech beats to the next shot`, path: `${path}.beats.${lastDialogueBeat + 1}` });
  }
}

function countSpeech(text: string): number {
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/gu) ?? []).length;
  const words = (text.replace(/[\u3400-\u9fff\uf900-\ufaff]/gu, ' ').match(/[A-Za-z0-9]+/gu) ?? []).length;
  return cjk / 4.67 + words / 2.5;
}

type AuditRecorder = (issue: Omit<AuditIssue, 'dimension'>) => void;

function checkTiming(context: Context, record: AuditRecorder, warn: AuditRecorder) {
  const { script } = context;
  const { global: spec } = script;
  const total = script.shots.reduce((sum, shot) => sum + shot.timing.duration_sec, 0);
  if (spec.target_duration_sec !== undefined) {
    const tolerance = spec.duration_tolerance_sec ?? Math.max(2, spec.target_duration_sec * 0.05);
    if (Math.abs(total - spec.target_duration_sec) > tolerance) {
      record({ severity: 'error', code: 'PLAN_AUDIT_TOTAL_DURATION_MISMATCH', message: `Shots total ${total}s vs target ${spec.target_duration_sec}s ± ${tolerance}s`, path: 'global.target_duration_sec' });
    }
  }
  script.shots.forEach((shot, index) => {
    const path = `shots.${index}`;
    checkShotSpeechTiming(shot, path, record, warn);
    if (shot.engine === 'h3_video') {
      checkShotH3(shot, context, path, record, warn);
      const max = H3_MODEL_MATRIX[(shot.video_route?.model_override ?? context.model) as H3Model].maxDurationSec;
      const next = script.shots[index + 1];
      if (next?.engine === 'h3_video' && shot.scene_group !== undefined && next.scene_group === shot.scene_group &&
          next.continuity.mode !== 'hard_cut' && next.continuity.from_shot_id !== shot.shot_id &&
          next.anchor_refs.length === 0 && shot.timing.duration_sec + next.timing.duration_sec <= max) {
        warn({ severity: 'warning', code: 'PLAN_AUDIT_POSSIBLE_FRAGMENTATION', message: `Adjacent shots ${shot.shot_id} and ${next.shot_id} could fit one H3 clip (≤ ${max}s)`, path });
      }
    }
    if (shot.audio.mode === 'native_speech' && shot.video_route && shot.video_route.generate_audio === false) {
      record({ severity: 'error', code: 'PLAN_AUDIT_NATIVE_AUDIO_DISABLED', message: 'native_speech shots must set video_route.generate_audio: true', path: `${path}.video_route.generate_audio` });
    }
    let previousEnd = 0;
    shot.beats.forEach((beat, beatIndex) => {
      const start = beat.start_sec ?? previousEnd;
      if (beat.start_sec !== undefined && beat.start_sec < previousEnd - 1e-9) {
        record({ severity: 'error', code: 'PLAN_AUDIT_BEAT_TIME_OVERLAP', message: `Beat ${beat.beat_id} overlaps or precedes the previous beat`, path: `${path}.beats.${beatIndex}` });
      }
      previousEnd = Math.max(previousEnd, start, beat.end_sec ?? start);
      if (previousEnd > shot.timing.duration_sec + 1e-9) {
        record({ severity: 'error', code: 'PLAN_AUDIT_BEAT_EXCEEDS_SHOT', message: `Beat ${beat.beat_id} ends at ${previousEnd}s beyond the ${shot.timing.duration_sec}s shot`, path: `${path}.beats.${beatIndex}` });
      }
      // Script-craft nudge (docs/script-craft-guide.md): a beat that starts and ends in the same state shows no change.
      if (shot.engine === 'h3_video' && beat.start_state && beat.end_state && stripWhitespace(beat.start_state) === stripWhitespace(beat.end_state)) {
        warn({ severity: 'warning', code: 'PLAN_AUDIT_BEAT_STATIC_STATE', message: `Beat ${beat.beat_id} repeats the same start_state and end_state; describe the visible change or keep only one`, path: `${path}.beats.${beatIndex}` });
      }
    });
  });
}

// --- 3. Anchors, mode exclusivity, reference capacity --------------------------

function refDuration(value: string | { path: string; duration_sec: number }): number | undefined {
  return typeof value === 'string' ? undefined : value.duration_sec;
}

function checkAnchors(context: Context, record: AuditRecorder, warn: AuditRecorder) {
  const { script } = context;
  for (const issue of speechPlan(script).issues) record({ severity: 'error', ...issue });
  const entities = new Map(script.anchors.entities.map(entity => [entity.anchor_id, entity]));
  const referenced = new Set<string>();
  script.anchors.entities.forEach((entity, index) => {
    const visited = new Set([entity.anchor_id]);
    for (let parent = entity.parent_anchor_id; parent; parent = entities.get(parent)?.parent_anchor_id) {
      if (!entities.has(parent) || visited.has(parent)) {
        record({ severity: 'error', code: 'PLAN_AUDIT_INVALID_ANCHOR_PARENT', message: `Anchor parent chain broken at ${parent}`, path: `anchors.entities.${index}.parent_anchor_id` });
        break;
      }
      visited.add(parent);
    }
    if (entity.kind === 'voice' && !entity.voice_spec && !entity.description) {
      warn({ severity: 'warning', code: 'PLAN_AUDIT_VOICE_ANCHOR_UNDESCRIBED', message: `Voice anchor ${entity.anchor_id} has no voice_spec`, path: `anchors.entities.${index}` });
    }
    if (entity.kind !== 'voice' && entity.voice_spec) {
      warn({ severity: 'warning', code: 'PLAN_AUDIT_VOICE_SPEC_ON_VISUAL', message: `voice_spec on non-voice anchor ${entity.anchor_id} is ignored`, path: `anchors.entities.${index}` });
    }
  });
  script.anchors.exclusions.forEach((exclusion, index) => {
    if (exclusion.merged_into_anchor_id && !entities.has(exclusion.merged_into_anchor_id)) {
      record({ severity: 'error', code: 'PLAN_AUDIT_INVALID_EXCLUSION_TARGET', message: `Unknown merged anchor ${exclusion.merged_into_anchor_id}`, path: `anchors.exclusions.${index}` });
    }
  });

  script.shots.forEach((shot, index) => {
    const path = `shots.${index}`;
    shot.anchor_refs.forEach((id, refIndex) => {
      if (!entities.has(id)) {
        record({ severity: 'error', code: 'PLAN_AUDIT_UNKNOWN_ANCHOR_REF', message: `Shot references undefined anchor ${id}`, path: `${path}.anchor_refs.${refIndex}` });
      }
      for (let anchor: string | undefined = id; anchor && !referenced.has(anchor); anchor = entities.get(anchor)?.parent_anchor_id) referenced.add(anchor);
    });
    const voiceId = shot.audio.speaker_voice_anchor_id;
    if (voiceId) {
      const voice = entities.get(voiceId);
      if (!voice) record({ severity: 'error', code: 'PLAN_AUDIT_UNKNOWN_VOICE_ANCHOR', message: `Unknown speaker voice anchor ${voiceId}`, path: `${path}.audio.speaker_voice_anchor_id` });
      else if (voice.kind !== 'voice') record({ severity: 'error', code: 'PLAN_AUDIT_VOICE_ANCHOR_KIND', message: `${voiceId} is a ${voice.kind} anchor, not voice`, path: `${path}.audio.speaker_voice_anchor_id` });
    }
    shot.beats.forEach((beat, beatIndex) => beat.dialogue.forEach((line, lineIndex) => {
      if (!line.speaker_anchor_id) return;
      const linePath = `${path}.beats.${beatIndex}.dialogue.${lineIndex}.speaker_anchor_id`;
      const speaker = entities.get(line.speaker_anchor_id);
      if (!speaker) record({ severity: 'error', code: 'PLAN_AUDIT_UNKNOWN_SPEAKER_ANCHOR', message: `Unknown speaker anchor ${line.speaker_anchor_id}`, path: linePath });
      else if (speaker.kind === 'character' && !shot.anchor_refs.includes(speaker.anchor_id)) {
        warn({ severity: 'warning', code: 'PLAN_AUDIT_SPEAKER_NOT_IN_SHOT_REFS', message: `Speaker ${speaker.anchor_id} missing from anchor_refs`, path: linePath });
      }
    }));
    const route = shot.video_route;
    if (!route) return;
    // H3 mutual exclusion (schema guarantees it too; re-checked for imported logs).
    const refs = route.r2va_refs;
    const hasRefs = Boolean(refs && (refs.reference_image.length + refs.reference_video.length + refs.reference_audio.length > 0));
    const hasFrames = route.first_frame !== undefined || route.last_frame !== undefined;
    if (route.mode === 'r2va' && hasFrames) {
      record({ severity: 'error', code: 'PLAN_AUDIT_MODE_CONFLICT', message: 'r2va references must never be mixed with first_frame/last_frame', path: `${path}.video_route` });
    }
    if (route.mode !== 'r2va' && hasRefs) {
      record({ severity: 'error', code: 'PLAN_AUDIT_MODE_CONFLICT', message: `r2va_refs are not allowed in ${route.mode}`, path: `${path}.video_route.r2va_refs` });
    }
    if (route.mode === 'r2va' && refs) {
      const extensionClip = shot.continuity.mode === 'video_extend' ? 1 : 0;
      const media: [keyof typeof refs, number, number, number][] = [
        ['reference_image', 9, 1, Infinity],
        ['reference_video', 3, 2, 15],
        ['reference_audio', 3, 2, 15],
      ];
      for (const [key, cap, perMin, totalMax] of media) {
        const values = refs[key];
        const effectiveCount = values.length + (key === 'reference_video' ? extensionClip : 0);
        if (effectiveCount > cap) {
          const detail = key === 'reference_video' && extensionClip
            ? `${key} has ${values.length} entries plus ${extensionClip} extension clip; max ${cap}`
            : `${key} has ${values.length} entries; max ${cap}`;
          record({ severity: 'error', code: 'PLAN_AUDIT_R2VA_CAPACITY', message: detail, path: `${path}.video_route.r2va_refs.${key}` });
        }
        let total = 0;
        let unknown = 0;
        values.forEach((value, valueIndex) => {
          const duration = refDuration(value);
          if (duration === undefined) {
            unknown += 1;
            return;
          }
          if (duration < perMin || duration > 15) {
            record({ severity: 'error', code: 'PLAN_AUDIT_R2VA_DURATION', message: `${key}[${valueIndex}] ${duration}s outside 2..15s`, path: `${path}.video_route.r2va_refs.${key}.${valueIndex}` });
          }
          total += duration;
        });
        if (total > totalMax) {
          record({ severity: 'error', code: 'PLAN_AUDIT_R2VA_TOTAL_DURATION', message: `${key} totals ${total}s; max ${totalMax}s`, path: `${path}.video_route.r2va_refs.${key}` });
        } else if (totalMax !== Infinity && unknown > 0) {
          warn({ severity: 'warning', code: 'PLAN_AUDIT_R2VA_DURATION_UNVERIFIED', message: `${key} entries without duration_sec cannot be probed at plan time; total must stay ≤ ${totalMax}s`, path: `${path}.video_route.r2va_refs.${key}` });
        }
      }
      const totalRefs = refs.reference_image.length + refs.reference_video.length + refs.reference_audio.length + extensionClip;
      if (totalRefs > R2VA_REF_LIMITS.total) {
        record({ severity: 'error', code: 'PLAN_AUDIT_R2VA_TOTAL_COUNT', message: `r2va references total ${totalRefs}${extensionClip ? ' including 1 extension clip' : ''}; max ${R2VA_REF_LIMITS.total}`, path: `${path}.video_route.r2va_refs` });
      }
      const visualRefs = refs.reference_image.length + refs.reference_video.length + extensionClip;
      if (refs.reference_audio.length > 0 && visualRefs === 0) {
        record({ severity: 'error', code: 'PLAN_AUDIT_R2VA_AUDIO_NEEDS_VISUAL', message: 'reference_audio must be paired with at least one reference_image or reference_video', path: `${path}.video_route.r2va_refs.reference_audio` });
      }
      for (const frame of [['first_frame', route.first_frame], ['last_frame', route.last_frame]] as const) {
        if (frame[1] && entities.has(frame[1])) {
          record({ severity: 'error', code: 'PLAN_AUDIT_MODE_CONFLICT', message: `${frame[0]}=${frame[1]} is an anchor ID; r2va must reference it via reference_image`, path: `${path}.video_route.${frame[0]}` });
        }
      }
    }
    for (const frame of [['first_frame', route.first_frame], ['last_frame', route.last_frame]] as const) {
      const value = frame[1];
      if (!value) continue;
      if (entities.has(value) && entities.get(value)!.kind === 'voice') {
        record({ severity: 'error', code: 'PLAN_AUDIT_FRAME_ANCHOR_INVALID', message: `${frame[0]} cannot be a voice anchor`, path: `${path}.video_route.${frame[0]}` });
      }
    }
  });
  script.anchors.entities.forEach((entity, index) => {
    if (!referenced.has(entity.anchor_id)) warn({ severity: 'warning', code: 'PLAN_AUDIT_UNUSED_ANCHOR', message: `Anchor ${entity.anchor_id} is never referenced`, path: `anchors.entities.${index}` });
  });
}

// --- 4. Continuity topology ---------------------------------------------------

function checkContinuity(context: Context, record: AuditRecorder, warn: AuditRecorder) {
  const { script } = context;
  const positions = new Map(script.shots.map((shot, index) => [shot.shot_id, index]));
  script.shots.forEach((shot, index) => {
    const path = `shots.${index}.continuity`;
    const from = shot.continuity.from_shot_id;
    if (continuesFromShot(shot.continuity)) {
      if (index === 0) record({ severity: 'error', code: 'PLAN_AUDIT_FIRST_SHOT_CANNOT_CONTINUE', message: 'The first shot cannot inherit continuity', path });
      if (!from) record({ severity: 'error', code: 'PLAN_AUDIT_MISSING_CONTINUITY_SOURCE', message: `${shot.continuity.mode} requires from_shot_id`, path });
      else {
        const sourceIndex = positions.get(from);
        if (sourceIndex === undefined) record({ severity: 'error', code: 'PLAN_AUDIT_UNKNOWN_CONTINUITY_SOURCE', message: `Unknown source shot ${from}`, path });
        else if (sourceIndex >= index) record({ severity: 'error', code: 'PLAN_AUDIT_CONTINUITY_ORDER_INVALID', message: `${from} must precede ${shot.shot_id} (no cycles)`, path });
      }
      if (shot.continuity.mode === 'tail_frame' && shot.video_route?.first_frame !== from) {
        warn({ severity: 'warning', code: 'PLAN_AUDIT_TAIL_FRAME_NOT_WIRED', message: `tail_frame continuity should set video_route.first_frame: ${from}`, path: `${path}` });
      }
    } else if (from) {
      record({ severity: 'error', code: 'PLAN_AUDIT_UNEXPECTED_CONTINUITY_SOURCE', message: `${shot.continuity.mode} must not reference another shot`, path });
    }
    const previous = script.shots[index - 1];
    if (previous && previous.engine !== shot.engine && shot.continuity.mode !== 'hard_cut' && !shot.continuity.transition_note) {
      record({ severity: 'error', code: 'PLAN_AUDIT_ENGINE_BOUNDARY_UNDECLARED', message: `Boundary ${previous.shot_id} (${previous.engine}) → ${shot.shot_id} (${shot.engine}) needs hard_cut or a transition_note`, path });
    }
    if (previous && previous.engine === shot.engine && shot.continuity.mode !== 'hard_cut' && from === undefined) {
      warn({ severity: 'warning', code: 'PLAN_AUDIT_CONTINUITY_UNANCHORED', message: `${shot.shot_id} continues without from_shot_id`, path });
    }
  });
}

// --- 5. Front/back-office boundary & red lines --------------------------------

const POST_PRODUCTION_INSTRUCTION =
  /(?:自)?(?:加|叠加|叠|压|添|插|烧)(?:上)?(?:字幕|大字|标题|角标|水印|BGM|背景音乐|配乐|浮层)|(?:配|铺)(?:上)?(?:BGM|背景音乐|配乐)|(?:add|overlay|burn|insert)\s+(?:subtitles?|captions?|titles?|text\s+overlays?|watermarks?|bgm|music)|(?:adds?|overlays?|burns?|inserts?)\b[^.\n]{0,30}\b(?:subtitles?|captions?|text\s+overlays?|watermarks?)\b|\bBGM\b|背景音乐/iu;

function checkBoundaries(context: Context, record: AuditRecorder) {
  const { script } = context;
  const shots = new Map(script.shots.map(shot => [shot.shot_id, shot]));
  const terms = (scope: 'all' | 'dialogue' | 'prompt' | 'post_production', shotId?: string) => {
    const local = shots.get(shotId ?? '')?.constraints ?? [];
    return [...script.global.constraints, ...local]
      .filter(constraint => constraint.kind === 'forbidden_term' && (constraint.scope === 'all' || constraint.scope === scope))
      .flatMap(constraint => constraint.terms ?? []);
  };
  const scan = (value: string | undefined, forbidden: string[], code: string, path: string) => {
    if (!value) return;
    const lowered = value.toLowerCase();
    for (const term of forbidden) if (lowered.includes(term.toLowerCase())) record({ severity: 'error', code, message: `Forbidden term "${term}"`, path });
  };
  const globalTerms = terms('all');
  scan(script.global.title, globalTerms, 'PLAN_AUDIT_FORBIDDEN_TERM', 'global.title');
  scan(script.global.style_bible, globalTerms, 'PLAN_AUDIT_FORBIDDEN_TERM', 'global.style_bible');

  script.shots.forEach((shot, index) => {
    const path = `shots.${index}`;
    const promptTerms = terms('prompt', shot.shot_id);
    const dialogueTerms = terms('dialogue', shot.shot_id);
    shot.beats.forEach((beat, beatIndex) => {
      const beatPath = `${path}.beats.${beatIndex}`;
      if (shot.engine === 'h3_video' && POST_PRODUCTION_INSTRUCTION.test(beat.action)) {
        record({ severity: 'error', code: 'PLAN_AUDIT_POST_PRODUCTION_IN_BEAT', message: 'Overlay/subtitle/BGM instructions belong in post_production, not the shot action', path: `${beatPath}.action` });
      }
      scan(beat.action, promptTerms, 'PLAN_AUDIT_FORBIDDEN_TERM_IN_BEAT', `${beatPath}.action`);
      scan(beat.camera, promptTerms, 'PLAN_AUDIT_FORBIDDEN_TERM_IN_BEAT', `${beatPath}.camera`);
      beat.dialogue.forEach((line, lineIndex) => scan(line.text, dialogueTerms, 'PLAN_AUDIT_FORBIDDEN_TERM_IN_DIALOGUE', `${beatPath}.dialogue.${lineIndex}.text`));
    });
    scan(shot.title, globalTerms, 'PLAN_AUDIT_FORBIDDEN_TERM', `${path}.title`);
    scan(shot.dramatic_intent, globalTerms, 'PLAN_AUDIT_FORBIDDEN_TERM', `${path}.dramatic_intent`);
  });

  const requireShot = (shotId: string, beatId: string | undefined, path: string) => {
    const shot = shots.get(shotId);
    if (!shot || (beatId !== undefined && !shot.beats.some(beat => beat.beat_id === beatId))) {
      record({ severity: 'error', code: 'PLAN_AUDIT_UNKNOWN_POST_PRODUCTION_REF', message: `Unknown shot/beat ${[shotId, beatId].filter(Boolean).join('/')}`, path });
    }
    return shot;
  };
  script.post_production.audio_tracks.forEach((track, trackIndex) => {
    const trackPath = `post_production.audio_tracks.${trackIndex}`;
    const postTerms = terms('post_production');
    scan(track.description, postTerms, 'PLAN_AUDIT_FORBIDDEN_TERM_IN_OVERLAY', `${trackPath}.description`);
    if (track.caption) scan(track.caption, postTerms, 'PLAN_AUDIT_FORBIDDEN_TERM_IN_OVERLAY', `${trackPath}.caption`);
    if (track.lyrics) scan(track.lyrics, postTerms, 'PLAN_AUDIT_FORBIDDEN_TERM_IN_OVERLAY', `${trackPath}.lyrics`);
    track.cues.forEach((cue, cueIndex) => requireShot(cue.shot_id, cue.beat_id, `${trackPath}.cues.${cueIndex}`));
  });
  script.post_production.overlays.forEach((overlay, index) => {
    const path = `post_production.overlays.${index}`;
    const shot = requireShot(overlay.shot_id, overlay.beat_id, path);
    scan(overlay.content, terms('post_production', shot?.shot_id), 'PLAN_AUDIT_FORBIDDEN_TERM_IN_OVERLAY', `${path}.content`);
  });
  script.post_production.transitions.forEach((transition, index) => {
    if (Array.isArray(transition.between)) transition.between.forEach((shotId, endpoint) => requireShot(shotId, undefined, `post_production.transitions.${index}.between.${endpoint}`));
  });
}

// --- Entry point --------------------------------------------------------------

export function scriptFingerprint(script: Script): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, inner]) => [key, stable(inner)]));
    }
    return value;
  };
  return createHash('sha256').update(JSON.stringify(stable(script))).digest('hex');
}

/** Deterministic five-dimension Plan Audit (docs/init-stage-spec.md §4) — pure, no I/O except optional brief reads. */
export function auditPlan(script: Script, project: Project, options: AuditPlanOptions = {}): PlanAuditResult {
  if (options.model !== undefined && !h3ModelSchema.safeParse(options.model).success) {
    throw new WorkflowError('PLAN_AUDIT_INVALID_MODEL', options.model);
  }
  if (!h3RatioSchema.safeParse(project.aspectRatio).success) {
    throw new WorkflowError('PLAN_AUDIT_INVALID_ASPECT_RATIO', project.aspectRatio);
  }
  if (project.resolution !== undefined && project.resolution !== '480P' && project.resolution !== '768P' && !h3ResolutionSchema.safeParse(project.resolution).success) {
    throw new WorkflowError('PLAN_AUDIT_INVALID_RESOLUTION', project.resolution);
  }
  const model = effectiveModel(script, project, options.model);
  const resolution = project.resolution;
  const context: Context = { script, project, model, resolution, aspectRatio: project.aspectRatio, brief: options.brief, projectRoot: options.projectRoot, issues: [], warnings: [] };
  const record = (issue: Omit<AuditIssue, 'dimension'>) => context.issues.push({ ...issue, dimension: currentDimension });
  const warn = (issue: Omit<AuditIssue, 'dimension'>) => context.warnings.push({ ...issue, dimension: currentDimension });
  const checks = {} as PlanAuditResult['checks'];
  const run = (dimension: AuditDimension, check: () => 'skipped' | 'failed' | undefined) => {
    currentDimension = dimension;
    const beforeErrors = context.issues.length;
    const beforeWarnings = context.warnings.length;
    const skipped = check();
    const errors = context.issues.slice(beforeErrors);
    const warns = context.warnings.slice(beforeWarnings);
    checks[dimension] = { status: errors.length ? 'failed' : skipped ?? 'passed', errors, warnings: warns };
  };
  let currentDimension: AuditDimension = 'verbatim_coverage';
  run('verbatim_coverage', () => checkCoverage(context, options, record));
  run('timing_and_spec', () => {
    checkTiming(context, record, warn);
    return undefined;
  });
  run('anchor_and_mode', () => {
    checkAnchors(context, record, warn);
    return undefined;
  });
  run('continuity_topology', () => {
    checkContinuity(context, record, warn);
    return undefined;
  });
  run('boundary_and_redline', () => {
    checkBoundaries(context, record);
    return undefined;
  });
  return {
    passed: context.issues.length === 0,
    issues: context.issues,
    warnings: context.warnings,
    findings: [...context.issues, ...context.warnings],
    checks,
    scriptRevision: script.revision,
    scriptFingerprint: scriptFingerprint(script),
    effectiveDefaults: { model, resolution, aspectRatio: project.aspectRatio },
  };
}

