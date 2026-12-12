/**
 * Feedback-to-Script Sync gate. Any review feedback that changes what happens
 * on screen (dialogue, action, camera, duration, props, acceptance criteria)
 * MUST go through `script_sync` first; pure rendering defects can be retried
 * with the same script.
 */

import { WorkflowError } from '../storage/fs-store.js';

const scriptChanging =
  /\b(?:action|dialog(?:ue)?|lines?|pacing|tempo|speed|camera|angles?|framing|shot\s+list|props?|story|plot|characters?|acceptance|criteria|timing|duration|longer|shorter|say|says|said|speak|speaks|pan|zoom|dolly|tilt|wardrobe|costume|outfit|lighting|rewrite|replace|recut|restage|re-?shoot|add|remove|drop|switch|change|make\s+(?:him|her|them|it))\b|动作|台词|对话|口播|旁白|节奏|机位|运镜|景别|时长|道具|剧情|故事|人设|角色|设定|验收|灯光|服装|换成|改成|替换|加上|去掉|删除|改为|重写|补拍/iu;
const renderingOnly =
  /\b(?:flicker(?:ing)?|artifact(?:s|ing)?|noise|blurry|blur(?:ry|red)?|compression|glitch(?:es|ing)?|banding|pixelation|jitter|warp(?:ed|ing)?|distort(?:ed|ion)?|extra\s+fingers?|missing\s+fingers?|deformed\s+(?:fingers|hands)|frozen|stutter|frame\s+drop)\b|闪烁|伪影|噪点|模糊|压缩|花屏|跳帧|卡顿|变形|多指|手指畸形/iu;

/**
 * True when the feedback must be written back into `script.yaml` (raising
 * `revision` and re-running the Plan Audit) before any regeneration.
 */
export function requiresScriptSync(feedback: string): boolean {
  if (typeof feedback !== 'string' || !feedback.trim()) return true;
  const text = feedback.replace(/<!--[\s\S]*?-->/gu, ' ');
  if (scriptChanging.test(text)) return true;
  if (renderingOnly.test(text)) return false;
  // Unknown / ambiguous feedback is treated as creative to fail safe.
  return true;
}

/** Throws `WorkflowError('SCRIPT_SYNC_REQUIRED')` when the feedback must be synced back to the script first. */
export function assertFeedbackSync(feedback: string): void {
  if (requiresScriptSync(feedback)) {
    throw new WorkflowError('SCRIPT_SYNC_REQUIRED', 'Creative feedback must be synced into script.yaml before regeneration');
  }
}
