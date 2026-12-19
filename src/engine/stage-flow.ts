import type { Script, Shot } from '../schemas/script.js';
import { WorkflowError, sha256 } from '../storage/fs-store.js';
import type { ArtifactRecord, InterpolationTarget, ShotRuntime, Stage, WorkflowState } from './workflow-state.js';

export const startShot = (shot: Shot): Stage => shot.engine === 'h3_video' ? 'video_prompt' : 'code_video_author';

/** Foreground shot index: points to the active lookahead code shot when present, else the sequential frontier. */
export function activeShotIndex(state: WorkflowState, script?: Script): number {
  if (state.lookaheadShotId && script) {
    const idx = script.shots.findIndex(shot => shot.shot_id === state.lookaheadShotId);
    if (idx >= 0) return idx;
  }
  return state.index;
}

/** Foreground shot currently being authored, rendered, QA'd or reviewed. */
export function activeShot(state: WorkflowState, script?: Script): Shot | undefined {
  if (!script) return undefined;
  return script.shots[activeShotIndex(state, script)];
}

/** Whether a subsequent code shot has no unresolved dependencies and can be produced ahead of a generating AI shot. */
export function isCodeShotEligibleForLookahead(state: WorkflowState, shot: Shot, shotIndex: number): boolean {
  if (shotIndex <= state.index) return false;
  if (shot.engine !== 'hyperframes_code') return false;
  const runtime = state.shots[shot.shot_id];
  if (runtime?.lookaheadCompleted || runtime?.resumeReady || runtime?.range) return false;
  if (shot.continuity.mode === 'tail_frame') {
    const from = shot.continuity.from_shot_id;
    if (!from || !state.shots[from]?.tail) return false;
  } else if (shot.continuity.mode === 'video_extend') {
    const from = shot.continuity.from_shot_id;
    const prior = from ? state.shots[from] : undefined;
    if (!prior?.file || !prior.range) return false;
  }
  return true;
}

/** All upcoming code shots eligible for lookahead production in script order. */
export function eligibleLookaheadCodeShots(state: WorkflowState, script?: Script): Shot[] {
  if (!script) return [];
  return script.shots.filter((shot, idx) => isCodeShotEligibleForLookahead(state, shot, idx));
}

/** Next upcoming code shot eligible for lookahead production while the frontier AI shot is generating. */
export function findNextLookaheadCodeShot(state: WorkflowState, script?: Script): Shot | undefined {
  return eligibleLookaheadCodeShots(state, script)[0];
}

/** Return foreground execution to the frontier AI video shot that was running in the background. */
export function resumeFromBackgroundVideo(state: WorkflowState) {
  const bg = state.backgroundVideo;
  delete state.lookaheadShotId;
  delete state.backgroundVideo;
  if (!bg) return;
  if (bg.readyForQa) state.stage = 'media_qa';
  else if (bg.failedStatus) state.stage = 'video_prompt';
  else state.stage = bg.returnStage;
}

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
  if (state.lookaheadShotId) {
    delete state.lookaheadShotId;
    if (state.backgroundVideo) {
      if (state.backgroundVideo.readyForQa || state.backgroundVideo.failedStatus) {
        resumeFromBackgroundVideo(state);
        return;
      }
      const nextCode = findNextLookaheadCodeShot(state, script);
      if (nextCode) {
        state.lookaheadShotId = nextCode.shot_id;
        state.stage = 'code_video_author';
        return;
      }
      resumeFromBackgroundVideo(state);
      return;
    }
    const frontier = script.shots[state.index];
    state.stage = frontier ? startShot(frontier) : postShotStage(state);
    return;
  }
  let next: Shot | undefined;
  for (;;) {
    next = script.shots[++state.index];
    if (!next) break;
    const runtime = state.shots[next.shot_id];
    if (runtime?.resumeReady) { delete runtime.resumeReady; continue; }
    if (runtime?.lookaheadCompleted) { delete runtime.lookaheadCompleted; continue; }
    break;
  }
  state.stage = next ? startShot(next) : postShotStage(state);
}

/** Adopt an approved [in, out] range for the current foreground shot and move to tail extraction or the next shot. */
export function adoptShot(state: WorkflowState, script: Script, range: { in: number; out: number }, autoReason?: string) {
  const shot = activeShot(state, script);
  if (!shot) throw new WorkflowError('STAGE_MISMATCH', 'No active shot');
  const runtime = runtimeFor(state, shot.shot_id);
  if (!runtime.probe) throw new WorkflowError('REVIEW_INCOMPLETE', 'Shot media has not passed technical QA');
  if (!(range.in >= 0 && range.in < range.out && range.out <= runtime.probe.duration)) {
    throw new WorkflowError('INVALID_TRIM', 'Require 0 <= in < out <= measured duration');
  }
  runtime.range = { in: range.in, out: range.out };
  if (autoReason) runtime.autoApproved = { reason: autoReason, at: new Date().toISOString() };
  if (state.lookaheadShotId && shot.shot_id === state.lookaheadShotId) runtime.lookaheadCompleted = true;
  if (script.shots.some(next => next.shot_id !== shot.shot_id && next.continuity.mode === 'tail_frame' &&
      next.continuity.from_shot_id === shot.shot_id)) state.stage = 'tail';
  else advance(state, script);
}

export function approveShot(state: WorkflowState, script: Script, range: { in: number; out: number }) {
  const shot = activeShot(state, script);
  if (!shot) throw new WorkflowError('STAGE_MISMATCH', 'No active shot');
  const runtime = runtimeFor(state, shot.shot_id);
  if (!runtime.review?.videoReviewed || !runtime.review.framesReviewed || !runtime.probe) {
    throw new WorkflowError('REVIEW_INCOMPLETE', 'Both video and frames need review');
  }
  adoptShot(state, script, range);
}

/** Advance from references_checkpoint to the first incomplete shot (skipping preserved resumeReady shots) or post-shot stage. */
export function resumeFromReferences(state: WorkflowState, script: Script) {
  let idx = Math.max(0, state.index);
  while (idx < script.shots.length) {
    const runtime = state.shots[script.shots[idx]!.shot_id];
    if (runtime?.resumeReady) { delete runtime.resumeReady; idx++; continue; }
    if (runtime?.lookaheadCompleted) { delete runtime.lookaheadCompleted; idx++; continue; }
    break;
  }
  state.index = idx;
  state.stage = idx < script.shots.length ? startShot(script.shots[idx]!) : postShotStage(state);
}

/** Resolve automatic confirmations after a script change, worker, or decision. Explicit final release is never automatic. */
export function autoAdvance(state: WorkflowState, script?: Script) {
  if (!script) return;
  if (state.autoApprove) {
    if (state.stage === 'script_checkpoint' && !state.pendingRestoreConfirmation) state.stage = 'references_author';
    else if (state.stage === 'references_checkpoint') resumeFromReferences(state, script);
  }
  if (state.stage === 'human_checkpoint') {
    const shot = activeShot(state, script);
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
    const shot = activeShot(state, script);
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
