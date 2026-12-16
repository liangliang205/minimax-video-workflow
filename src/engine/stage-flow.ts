import type { Script, Shot } from '../schemas/script.js';
import { WorkflowError, sha256 } from '../storage/fs-store.js';
import type { ArtifactRecord, InterpolationTarget, ShotRuntime, Stage, WorkflowState } from './workflow-state.js';

export const startShot = (shot: Shot): Stage => shot.engine === 'h3_video' ? 'video_prompt' : 'code_video_author';

export function runtimeFor(state: WorkflowState, id: string): ShotRuntime {
  if (!Object.hasOwn(state.shots, id)) Object.defineProperty(state.shots, id, {
    value: { attempt: 1 }, enumerable: true, writable: true, configurable: true,
  });
  return state.shots[id];
}

/** Style group key: global style bible + subtitle style theme. A global style change produces a new key. */
export function styleKey(script: Script): string {
  return sha256(JSON.stringify({
    styleBible: script.global.style_bible,
    subtitleTheme: script.post_production?.subtitles?.style_theme ?? '',
  })).slice(0, 16);
}

/** AI shots skip the human confirmation only when explicitly enabled per policy (or legacy project autoApprove). */
export function aiAutoApproves(state: WorkflowState): boolean {
  return state.reviewPolicy?.aiVideo === 'auto_approve' || state.autoApprove;
}

export function shotInterpolationSatisfied(state: WorkflowState, shotId: string): boolean {
  const target = state.interpolation?.shots?.[shotId];
  if (!target) return true;
  const completed = target.completed;
  return Boolean(completed && completed.status === 'completed' && completed.multiplier === target.multiplier &&
    state.shots[shotId]?.interpolated === completed.outputPath);
}

export function pendingShotInterpolationIds(state: WorkflowState): string[] {
  return Object.keys(state.interpolation?.shots ?? {}).filter(id => !shotInterpolationSatisfied(state, id));
}

export function pendingMasterInterpolation(state: WorkflowState): boolean {
  const target = state.interpolation?.master;
  if (!target) return false;
  const completed = target.completed;
  return !(completed && completed.status === 'completed' && completed.multiplier === target.multiplier &&
    Boolean(state.output && state.output.includes('master.x')));
}

/** Select one requested AI shot at a time. Subtitle removal precedes upscaling and interpolation. */
export function pendingUpscale(state: WorkflowState) {
  return Object.keys(state.shotUpscales ?? {}).find(id => !state.shotUpscales![id].completed);
}

export function postShotStage(state: WorkflowState): Stage {
  if (state.explicitRequests.vsrShots.some(id => !state.shots[id]?.vsr)) return 'vsr';
  if (pendingUpscale(state)) return 'upscale_shot';
  if (pendingShotInterpolationIds(state).length) return 'interpolate';
  if (state.resumeAfterShots) {
    const resume = state.resumeAfterShots;
    delete state.resumeAfterShots;
    return resume;
  }
  return 'tts';
}

export function advance(state: WorkflowState, script: Script) {
  let next: Shot | undefined;
  for (;;) {
    next = script.shots[++state.index];
    if (!next) break;
    const runtime = state.shots[next.shot_id];
    if (runtime?.resumeReady) { delete runtime.resumeReady; continue; }
    break;
  }
  state.stage = next ? startShot(next) : postShotStage(state);
}

/** Adopt an approved [in, out] range for the current shot and move to tail extraction or the next shot. */
export function adoptShot(state: WorkflowState, script: Script, range: { in: number; out: number }, autoReason?: string) {
  const shot = script.shots[state.index];
  if (!shot) throw new WorkflowError('STAGE_MISMATCH', 'No active shot');
  const runtime = runtimeFor(state, shot.shot_id);
  if (!runtime.probe) throw new WorkflowError('REVIEW_INCOMPLETE', 'Shot media has not passed technical QA');
  if (!(range.in >= 0 && range.in < range.out && range.out <= runtime.probe.duration)) {
    throw new WorkflowError('INVALID_TRIM', 'Require 0 <= in < out <= measured duration');
  }
  runtime.range = { in: range.in, out: range.out };
  if (autoReason) runtime.autoApproved = { reason: autoReason, at: new Date().toISOString() };
  if (script.shots.slice(state.index + 1).some(next => next.continuity.mode === 'tail_frame' &&
      next.continuity.from_shot_id === shot.shot_id)) state.stage = 'tail';
  else advance(state, script);
}

export function approveShot(state: WorkflowState, script: Script, range: { in: number; out: number }) {
  const shot = script.shots[state.index];
  const runtime = runtimeFor(state, shot.shot_id);
  if (!runtime.review?.videoReviewed || !runtime.review.framesReviewed || !runtime.probe) {
    throw new WorkflowError('REVIEW_INCOMPLETE', 'Both video and frames need review');
  }
  adoptShot(state, script, range);
}

/** Resolve automatic confirmations after a script change, worker, or decision. Explicit final release is never automatic. */
export function autoAdvance(state: WorkflowState, script?: Script) {
  if (!script) return;
  if (state.autoApprove) {
    if (state.stage === 'script_checkpoint' && !state.pendingRestoreConfirmation) state.stage = 'references_author';
    else if (state.stage === 'references_checkpoint') state.stage = startShot(script.shots[0]);
  }
  if (state.stage === 'human_checkpoint') {
    const shot = script.shots[state.index];
    const candidate = shot && runtimeFor(state, shot.shot_id);
    if (!shot || !candidate?.review?.videoReviewed || !candidate.review.framesReviewed || !candidate.probe) return;
    const hasSevere = candidate.review.issues.some(issue => issue.severity === 'severe');
    const legacyOk = state.autoApprove && !candidate.review.issues.length;
    const policyOk = shot.engine === 'h3_video' && state.reviewPolicy?.aiVideo === 'auto_approve' && !hasSevere;
    if (legacyOk || policyOk) {
      try {
        adoptShot(state, script, { in: 0, out: candidate.probe.duration }, policyOk ? 'ai_auto_approve' : 'auto_approve');
      } catch {
        // Invalid trim or missing probe keeps the shot at the human checkpoint.
      }
    }
  }
  if (state.stage === 'style_checkpoint' && state.reviewPolicy?.codeVideo === 'full_auto') {
    const shot = script.shots[state.index];
    const candidate = shot && runtimeFor(state, shot.shot_id);
    if (shot?.engine === 'hyperframes_code' && candidate?.probe && candidate.plannedRange) {
      adoptShot(state, script, candidate.plannedRange, 'full_auto');
    }
  }
}

/** Move a previous completion into the history list; a reason marks it stale for the current source. */
export function pushPrevious(target: InterpolationTarget, record: ArtifactRecord | undefined, reason?: string) {
  if (!record) return;
  const archived: ArtifactRecord = {
    ...record,
    ...(reason ? { stale: true, staleReason: reason } : {}),
  };
  target.previous = [
    ...(target.previous ?? []).filter(item => !(item.outputPath === archived.outputPath &&
      item.multiplier === archived.multiplier && item.sourceSha256 === archived.sourceSha256)),
    archived,
  ];
}

/** Invalidate the master render and every artifact derived from it (upscale, master interpolation, output pointer). */
export function invalidateMasterDerived(state: WorkflowState, reason: string, options: { keepMaster?: boolean } = {}) {
  const target = state.interpolation?.master;
  if (target?.completed) {
    pushPrevious(target, target.completed, reason);
    target.completed = undefined;
  }
  if (target) target.failed = undefined;
  state.upscale = undefined;
  if (!options.keepMaster) {
    state.master = undefined;
    state.masterAssetId = undefined;
  }
  state.output = undefined;
}

/** Invalidate one shot's post-processing and everything downstream that depends on it. */
export function invalidateShotDerived(
  state: WorkflowState, shotId: string, reason: string, options: { vsr?: boolean; keepMaster?: boolean } = {},
) {
  const runtime = state.shots[shotId];
  const upscale = state.shotUpscales?.[shotId];
  if (options.vsr && upscale?.completed) {
    upscale.history.push(upscale.completed);
    delete upscale.completed;
  }
  const target = state.interpolation?.shots?.[shotId];
  if (target?.completed) {
    pushPrevious(target, target.completed, reason);
    target.completed = undefined;
  }
  if (target) target.failed = undefined;
  if (runtime) {
    runtime.interpolated = undefined;
    if (options.vsr) runtime.vsr = undefined;
  }
  invalidateMasterDerived(state, reason, { keepMaster: options.keepMaster });
}
