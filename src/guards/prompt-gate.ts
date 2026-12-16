import { h3PromptSections, type Script, type Shot, type VideoMode } from '../schemas/script.js';
import { WorkflowError } from '../storage/fs-store.js';

/**
 * Static prompt gate: structured settings (resolution, duration, ratio) must
 * never leak into free-text prompts, anchors must be bound, native audio must be
 * respected, overlays/subtitles/BGM must stay out of generation prompts, and
 * forbidden terms are refused before any paid call.
 */

const resolutionPattern =
  /(?:\b(?:\d{3,4}\s*[pP]|[24]\s*[kK])\b|\b\d{3,5}\s*[x×]\s*\d{3,5}\b|分辨率|画幅|resolution\s*[:=]|--(?:resolution|size)\b)/u;
const durationPattern =
  /(?:\b(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen)\s*[-–~]?\s*(?:s|sec(?:ond)?s?|minutes?)\b|(?:duration|length)\s*[:=]\s*\d+|--duration\b|(?:[0-9]+(?:\.[0-9]+)?|[一二两三四五六七八九十]+)\s*(?:秒|分钟)|\b\d{1,2}:\d\d(?::\d\d)?(?:\.\d+)?\b)/iu;
const backOfficePattern =
  /(?:加|添加|叠加|叠|压|烧录|插入)(?:上)?(?:字幕|大字|标题|角标|水印|BGM|背景音乐)|(?:add|overlay|burn|insert)\s+(?:subtitles?|captions?|titles?|text\s+overlays?|watermarks?|background\s+music|bgm)\b|\b(?:subtitle|caption)s?\b[^.\n]{0,20}\b(?:add|overlay|burn)\b|(?:配|添加|混入)\s*(?:BGM|背景音乐|配乐)/iu;

function forbiddenTerms(script: Script): string[] {
  return script.global.constraints
    .filter(constraint => constraint.kind === 'forbidden_term' && (constraint.scope === 'all' || constraint.scope === 'prompt'))
    .flatMap(constraint => constraint.terms ?? []);
}

export interface ValidatePromptOptions {
  /** Shot the prompt is for; defaults to the first `h3_video` shot. */
  shotId?: string;
  asset?: 'image';
  /** Number of input reference images, used to validate `<Picture N>` labels. */
  referenceCount?: number;
  /** Skip official structured-section validation (e.g. provider-produced Context-IR text). */
  skipStructure?: boolean;
}

const pictureLabelPattern = /<\s*Picture\s+(\d+)\s*>/giu;
const structureLinePattern = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:#{1,6}\s*)?(?:\*\*|__)?\s*(integrated_multimodal_description|subject_definitions|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music)\s*(?:\*\*|__)?\s*(?:[:：]|\s*$)/giu;

function validatePictureLabels(prompt: string, referenceCount: number | undefined): void {
  if (referenceCount === undefined) return;
  const labels = [...prompt.matchAll(pictureLabelPattern)].map(match => Number(match[1]));
  if (labels.some(index => !Number.isSafeInteger(index) || index < 1 || index > referenceCount)) {
    throw new WorkflowError('PROMPT_PICTURE_LABEL_INVALID', `Use <Picture 1>..<Picture ${referenceCount}> in input order`);
  }
  if (!labels.length || referenceCount === 0) return;
  const missing = Array.from({ length: referenceCount }, (_, index) => index + 1).filter(index => !labels.includes(index));
  if (missing.length) {
    throw new WorkflowError('PROMPT_PICTURE_LABEL_MISSING', `Describe every input image with <Picture N>; missing ${missing.map(index => '<Picture ' + index + '>').join(', ')}`);
  }
}

function validateStructuredSections(prompt: string, mode: VideoMode): void {
  const found: string[] = [];
  for (const line of prompt.split(/\r?\n/u)) {
    structureLinePattern.lastIndex = 0;
    const match = structureLinePattern.exec(line);
    if (match) found.push(match[1]!.toLowerCase());
  }
  // Only treat a prompt as structured when it uses an unambiguous official section key.
  if (!found.some(key => key !== 'summary')) return;
  const expected = [...h3PromptSections(mode)];
  const foreign = found.find(key => !expected.includes(key));
  if (foreign) {
    throw new WorkflowError('PROMPT_STRUCTURE_INVALID', `Prompt section "${foreign}" does not match video mode ${mode}; use ${expected.join(', ')}`);
  }
  const duplicate = found.find((key, index) => found.indexOf(key) !== index);
  if (duplicate) throw new WorkflowError('PROMPT_STRUCTURE_INVALID', `Prompt section "${duplicate}" appears more than once`);
  const missing = expected.filter(key => !found.includes(key));
  if (missing.length) {
    throw new WorkflowError('PROMPT_STRUCTURE_INVALID', `Missing prompt section(s): ${missing.join(', ')}; require ${expected.join(' → ')}`);
  }
  const positions = found.map(key => expected.indexOf(key));
  if (positions.some((position, index) => index > 0 && position < positions[index - 1]!)) {
    throw new WorkflowError('PROMPT_STRUCTURE_INVALID', `Prompt sections must follow the official order: ${expected.join(' → ')}`);
  }
}

/**
 * Throw `WorkflowError` when `prompt` violates the script contract.
 * Codes: PROMPT_TECHNICAL_PARAMETER, PROMPT_POST_PRODUCTION_LEAK, PROMPT_FORBIDDEN_TERM,
 * PROMPT_ANCHOR_UNBOUND, PROMPT_NATIVE_AUDIO_REQUIRED, PROMPT_OFF_DIALOGUE.
 */
export function validatePrompt(prompt: string, script: Script, options: ValidatePromptOptions = {}): void {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new WorkflowError('PROMPT_EMPTY', 'Prompt text is required');
  const value = prompt.trim();
  if (resolutionPattern.test(value)) {
    throw new WorkflowError('PROMPT_TECHNICAL_PARAMETER', 'Resolution/ratio must be set via video_route/resolution_override, not in the prompt');
  }
  if (durationPattern.test(value)) {
    throw new WorkflowError('PROMPT_TECHNICAL_PARAMETER', 'Clip duration must be set via timing.duration_sec, not in the prompt');
  }
  if (backOfficePattern.test(value)) {
    throw new WorkflowError('PROMPT_POST_PRODUCTION_LEAK', 'Subtitles/overlays/BGM belong to post_production, never to the generation prompt');
  }
  const lowered = value.toLowerCase();
  for (const term of forbiddenTerms(script)) {
    if (lowered.includes(term.toLowerCase())) throw new WorkflowError('PROMPT_FORBIDDEN_TERM', `Forbidden term "${term}"`);
  }
  if (options.shotId !== undefined && !script.shots.some(candidate => candidate.shot_id === options.shotId)) {
    throw new WorkflowError('PROMPT_UNKNOWN_SHOT', options.shotId);
  }
  validatePictureLabels(value, options.referenceCount);
  const shot: Shot | undefined = options.shotId
    ? script.shots.find(candidate => candidate.shot_id === options.shotId)
    : script.shots.find(candidate => candidate.engine === 'h3_video');
  if (!shot) return;
  const anchors = new Map(script.anchors.entities.map(entity => [entity.anchor_id, entity]));
  if (options.asset === 'image') return;
  if (!options.skipStructure) validateStructuredSections(value, shot.video_route?.mode ?? 't2va');
  for (const constraint of shot.constraints) {
    if (constraint.kind !== 'forbidden_term' || !['all', 'prompt'].includes(constraint.scope)) continue;
    for (const term of constraint.terms ?? []) {
      if (lowered.includes(term.toLowerCase())) throw new WorkflowError('PROMPT_FORBIDDEN_TERM', term);
    }
  }
  const missing = shot.anchor_refs.filter(id => anchors.get(id)?.kind !== 'voice' && !lowered.includes(id.toLowerCase()) && !(anchors.get(id) ? lowered.includes(anchors.get(id)!.name.toLowerCase()) : false));
  if (missing.length) throw new WorkflowError('PROMPT_ANCHOR_UNBOUND', `Prompt must reference anchors: ${missing.join(', ')}`);
  if (shot.audio.mode === 'native_speech' && shot.video_route?.generate_audio === false) {
    throw new WorkflowError('PROMPT_NATIVE_AUDIO_REQUIRED', 'native_speech shots require generate_audio: true');
  }
  if ((shot.audio.mode === 'silent' || shot.audio.mode === 'ambient_only') &&
      /(?:\b(?:says?|speaks?|talks?|narrat(?:es?|or))\b|说|讲|念|旁白|台词)/iu.test(value)) {
    throw new WorkflowError('PROMPT_OFF_DIALOGUE', `${shot.audio.mode} shots must not contain speech`);
  }
}
