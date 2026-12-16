import { z } from 'zod';

/** Stable identifier: letters/digits/underscore/dash, must start with a letter or digit. */
export const identifier = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u, 'Must match ^[a-zA-Z0-9][a-zA-Z0-9_-]*$');
export const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/u, 'Expected lowercase hex SHA-256');
const text = z.string().trim().min(1);
const optionalText = z.string().trim().min(1).optional();
const nonnegative = z.number().finite().nonnegative();
const positive = z.number().finite().positive();

// ---------------------------------------------------------------------------
// H3 Video V2 capability matrix (official MiniMax OpenAPI, see
// docs/minimax-capabilities-spec.md §2)
// ---------------------------------------------------------------------------

export const H3_MODELS = [
  'MiniMax-H3',
  'MiniMax-H3-Highspeed',
  'MiniMax-H3-Lite',
  'MiniMax-H3-Max',
  'MiniMax-H3-Max-Turbo',
  'MiniMax-H3-MG',
  'MiniMax-H3-NC',
] as const;
export const h3ModelSchema = z.enum(H3_MODELS);
export type H3Model = z.infer<typeof h3ModelSchema>;

export const h3ResolutionSchema = z.enum(['480P', '768P', '2K']);
export type H3Resolution = z.infer<typeof h3ResolutionSchema>;

export const H3_RATIOS = ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'] as const;
export const h3RatioSchema = z.enum(H3_RATIOS);
export type H3Ratio = z.infer<typeof h3RatioSchema>;

export const VIDEO_MODES = ['t2va', 'i2va_first', 'i2va_last', 'i2va_first_last', 'r2va'] as const;
export const videoModeSchema = z.enum(VIDEO_MODES);
export type VideoMode = z.infer<typeof videoModeSchema>;

/** Official H3 prompt-writing section order (prompt text structure, never API parameters). */
export const H3_PROMPT_SECTIONS = {
  standard: ['integrated_multimodal_description', 'overall_soundscape', 'non_diegetic_music'],
  r2va: ['subject_definitions', 'summary', 'retention_analysis', 'detailed_description', 'overall_soundscape', 'non_diegetic_music'],
} as const;

export function h3PromptSections(mode: VideoMode): readonly string[] {
  return mode === 'r2va' ? H3_PROMPT_SECTIONS.r2va : H3_PROMPT_SECTIONS.standard;
}

export interface H3ModelCapabilities {
  resolutions: readonly H3Resolution[];
  minDurationSec: number;
  maxDurationSec: number;
  /** False: an explicit ratio is mandatory and `adaptive` is rejected (Lite/NC). */
  supportsAdaptive: boolean;
}

/** Per-model H3 capability matrix (never hardcode these in src outside this table). */
export const H3_MODEL_MATRIX: Readonly<Record<H3Model, H3ModelCapabilities>> = {
  'MiniMax-H3': { resolutions: ['480P', '768P', '2K'], minDurationSec: 4, maxDurationSec: 15, supportsAdaptive: true },
  'MiniMax-H3-Highspeed': { resolutions: ['480P', '768P'], minDurationSec: 4, maxDurationSec: 15, supportsAdaptive: true },
  'MiniMax-H3-Lite': { resolutions: ['480P', '768P'], minDurationSec: 4, maxDurationSec: 15, supportsAdaptive: false },
  'MiniMax-H3-Max': { resolutions: ['480P', '768P'], minDurationSec: 5, maxDurationSec: 15, supportsAdaptive: true },
  'MiniMax-H3-Max-Turbo': { resolutions: ['480P', '768P'], minDurationSec: 5, maxDurationSec: 15, supportsAdaptive: true },
  'MiniMax-H3-MG': { resolutions: ['768P', '2K'], minDurationSec: 4, maxDurationSec: 15, supportsAdaptive: true },
  'MiniMax-H3-NC': { resolutions: ['480P', '768P'], minDurationSec: 4, maxDurationSec: 15, supportsAdaptive: false },
};

export interface VideoSpecInput {
  model: string;
  resolution?: string;
  /** Duration in seconds; H3 requires an integer step. */
  duration?: number;
  ratio?: string;
  mode?: string;
}

/**
 * Validate a (model, resolution, duration, ratio, mode) combination against the
 * official H3 matrix and the five-mode mutual-exclusion rules. Throws
 * `WorkflowError('VIDEO_SPEC_INVALID')` listing every violation found.
 */
export function validateVideoSpec(input: VideoSpecInput): void {
  const issues: string[] = [];
  if (!h3ModelSchema.safeParse(input.model).success) {
    throw new Error(`VIDEO_SPEC_INVALID: Unknown H3 model "${input.model}" (expected one of ${H3_MODELS.join(', ')})`);
  }
  const caps = H3_MODEL_MATRIX[input.model as H3Model];
  if (input.resolution !== undefined) {
    if (!h3ResolutionSchema.safeParse(input.resolution).success) issues.push(`resolution "${input.resolution}" must be one of 480P/768P/2K`);
    else if (!caps.resolutions.includes(input.resolution as H3Resolution)) {
      issues.push(`resolution ${input.resolution} is not supported by ${input.model} (supports ${caps.resolutions.join('/')})`);
    }
  }
  if (input.duration !== undefined) {
    if (!Number.isFinite(input.duration) || !Number.isInteger(input.duration)) issues.push(`duration ${input.duration} must be an integer number of seconds`);
    else if (input.duration < caps.minDurationSec || input.duration > caps.maxDurationSec) {
      issues.push(`duration ${input.duration}s is outside ${input.model} range ${caps.minDurationSec}..${caps.maxDurationSec}s`);
    }
  }
  if (input.ratio !== undefined) {
    if (!h3RatioSchema.safeParse(input.ratio).success) issues.push(`ratio "${input.ratio}" must be one of ${H3_RATIOS.join('/')}`);
    else if (input.ratio === 'adaptive' && !caps.supportsAdaptive) {
      issues.push(`ratio adaptive is not supported by ${input.model}; specify an explicit ratio`);
    }
  }
  if (input.mode !== undefined) {
    if (!videoModeSchema.safeParse(input.mode).success) issues.push(`mode "${input.mode}" must be one of ${VIDEO_MODES.join('/')}`);
    else if (input.mode === 't2va' && input.ratio === 'adaptive') {
      issues.push('t2va forbids ratio adaptive; an explicit ratio is required');
    } else if (input.mode === 'r2va' && input.ratio === 'adaptive' && !caps.supportsAdaptive) {
      issues.push(`r2va default ratio adaptive is not supported by ${input.model}; an explicit ratio is required`);
    }
  }
  if (issues.length) throw new Error(`VIDEO_SPEC_INVALID: ${issues.join('; ')}`);
}

/** Effective (model, resolution) for one shot: overrides win over the project defaults. */
export function effectiveVideoSpec(args: {
  model?: string | undefined;
  defaultModel: string;
  resolution?: string | undefined;
  defaultResolution?: string | undefined;
}): { model: H3Model; resolution: H3Resolution | undefined } {
  const model = (args.model ?? args.defaultModel) as H3Model;
  const resolution = (args.resolution ?? args.defaultResolution) as H3Resolution | undefined;
  return { model, resolution };
}

export function maxDurationFor(model: H3Model): number {
  return H3_MODEL_MATRIX[model].maxDurationSec;
}

export function minDurationFor(model: H3Model): number {
  return H3_MODEL_MATRIX[model].minDurationSec;
}

// ---------------------------------------------------------------------------
// H3-Image request (official /v1/images/generations & /v1/images/edits)
// ---------------------------------------------------------------------------

export const IMAGE_AREAS = ['1K', '2K', '4K'] as const;
export const IMAGE_MAX_REFERENCE_IMAGES = 16;
/** Recommended working point for H3 Image (~16 MP); the API accepts up to 20 MP. */
export const IMAGE_RECOMMENDED_AREA_PX = 16_000_000;
export const IMAGE_MAX_AREA_PX = 20_000_000;
export const imageAreaSchema = z.enum(IMAGE_AREAS);
export type ImageArea = z.infer<typeof imageAreaSchema>;

export const imageModelSchema = z.enum(['MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed']);
export type ImageModel = z.infer<typeof imageModelSchema>;

export const imageRequestSchema = z
  .object({
    model: imageModelSchema,
    prompt: text,
    n: z.union([z.number().int().min(1).max(10), z.string().regex(/^([1-9]|10)$/u)]).optional(),
    /** Exact "WIDTHxHEIGHT" (mutually exclusive with aspect_ratio/area) or "auto". */
    size: z.string().regex(/^(?:auto|[1-9]\d{2,4}x[1-9]\d{2,4})$/u, 'size must be WIDTHxHEIGHT or auto').optional(),
    aspect_ratio: z.string().regex(/^[1-9]\d*:[1-9]\d*$/u, 'aspect_ratio must look like W:H').optional(),
    area: imageAreaSchema.optional(),
    /** Single reference image for edits (string path / mm_file:// id, or array). */
    reference_image: z.union([text, z.array(text).min(1).max(IMAGE_MAX_REFERENCE_IMAGES)]).optional(),
    disable_prompt_enhanced: z.boolean().optional(),
  })
  .strict()
  .superRefine((request, context) => {
    const issue = (path: (string | number)[], message: string) =>
      context.addIssue({ code: z.ZodIssueCode.custom, path, message });
    if (request.size && request.size !== 'auto' && (request.aspect_ratio || request.area)) {
      issue(['size'], 'size is mutually exclusive with aspect_ratio/area');
    }
    if (request.size && request.size !== 'auto') {
      const [width, height] = request.size.split('x').map(Number) as [number, number];
      if (width < 128 || height < 128 || width > 8192 || height > 8192) issue(['size'], 'size must be within 128..8192 px per side');
      if (width * height < 655_360 || width * height > IMAGE_MAX_AREA_PX) issue(['size'], 'size area must be within 655,360..' + IMAGE_MAX_AREA_PX + ' px');
      const ratio = width / height;
      if (ratio < 1 / 3 || ratio > 3) issue(['size'], 'size aspect ratio must be within 1:3..3:1');
    }
  });
export type ImageRequest = z.infer<typeof imageRequestSchema>;

// ---------------------------------------------------------------------------
// Canonical script.yaml (docs/init-stage-spec.md §3)
// ---------------------------------------------------------------------------

export const initModeSchema = z.enum(['external_script', 'm4_default']);
export const verbatimCoverageSchema = z.enum(['exact', 'ordered_excerpts', 'none']);

export const sourceSchema = z
  .object({
    init_mode: initModeSchema,
    author_model: optionalText,
    brief_path: optionalText,
    brief_sha256: sha256Hex.optional(),
    verbatim_coverage: verbatimCoverageSchema.default('none'),
    canonical_text: optionalText,
    clarifications: z.array(z.object({ topic: text, decision: text }).strict()).default([]),
    notes: optionalText,
  })
  .strict();
export type Source = z.infer<typeof sourceSchema>;

export const constraintKindSchema = z.enum(['forbidden_term', 'required_fact', 'compliance', 'content_rule']);
export const constraintScopeSchema = z.enum(['all', 'dialogue', 'prompt', 'post_production']);
export const constraintSchema = z
  .object({
    id: identifier,
    kind: constraintKindSchema,
    description: text,
    terms: z.array(text).optional(),
    scope: constraintScopeSchema.default('all'),
  })
  .strict()
  .superRefine((constraint, context) => {
    if (constraint.kind === 'forbidden_term' && !constraint.terms?.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['terms'], message: 'forbidden_term constraints require at least one term' });
    }
  });
export type Constraint = z.infer<typeof constraintSchema>;

export const audioStrategySchema = z.enum(['tts_voiceover', 'native_video_audio', 'hybrid', 'music_only']);

export const globalSpecSchema = z
  .object({
    title: text,
    genre: optionalText,
    style_bible: text,
    audio_strategy: audioStrategySchema,
    target_duration_sec: positive.optional(),
    duration_tolerance_sec: nonnegative.optional(),
    pacing_note: optionalText,
    constraints: z.array(constraintSchema).default([]),
  })
  .strict();
export type GlobalSpec = z.infer<typeof globalSpecSchema>;

export const anchorKindSchema = z.enum(['character', 'scene', 'prop', 'layout', 'voice']);

export const voiceSpecSchema = z
  .object({
    voice_id: optionalText,
    speed: z.number().finite().positive().optional(),
    emotion: optionalText,
    clone_sample_note: optionalText,
    locale: optionalText,
  })
  .partial()
  .passthrough();
export type VoiceSpec = z.infer<typeof voiceSpecSchema>;

export const anchorEntitySchema = z
  .object({
    anchor_id: identifier,
    kind: anchorKindSchema,
    name: text,
    description: text,
    parent_anchor_id: identifier.optional(),
    variant_label: optionalText,
    required_for_generation: z.boolean().default(true),
    voice_spec: voiceSpecSchema.optional(),
  })
  .strict();
export type AnchorEntity = z.infer<typeof anchorEntitySchema>;
export type AnchorKind = z.infer<typeof anchorKindSchema>;

export const anchorExclusionSchema = z
  .object({
    subject: text,
    reason: text,
    handled_by: z.enum(['merged_into_anchor', 'post_production', 'background_detail', 'out_of_scope']),
    merged_into_anchor_id: identifier.optional(),
  })
  .strict();

export const anchorsSectionSchema = z
  .object({
    entities: z.array(anchorEntitySchema).default([]),
    exclusions: z.array(anchorExclusionSchema).default([]),
  })
  .strict();

// --- Dialogue / timing -----------------------------------------------------

/** Timing may be provided as an object or as the documented `start–end` string. */
export const dialogueTimingSchema = z.union([
  z.object({ start_sec: nonnegative, end_sec: positive }).strict(),
  z.string().regex(/^\s*\d+(?:\.\d+)?\s*(?:-|–|~|to)\s*\d+(?:\.\d+)?\s*(?:s|sec)?\s*$/u, 'timing must be "start-end" seconds'),
]);

export const dialogueLineSchema = z
  .object({
    speaker: text,
    /** Display text: captions, on-screen copy and the director script. */
    text: text,
    /** Optional reading text sent to TTS (pauses, pronunciation marks, tone tags); display stays in text. */
    speech_text: optionalText,
    role: z.enum(['narration', 'dialogue']).optional(),
    /** Optional: voice anchor ID, delivery note, and/or start–end timing. */
    speaker_anchor_id: identifier.optional(),
    delivery: optionalText,
    timing: dialogueTimingSchema.optional(),
  })
  .strict();
export type DialogueLine = z.infer<typeof dialogueLineSchema>;

export const dialogueSchema = dialogueLineSchema;
export type Dialogue = DialogueLine;

export const beatSchema = z
  .object({
    beat_id: identifier,
    start_sec: nonnegative.optional(),
    end_sec: positive.optional(),
    camera: optionalText,
    start_state: optionalText,
    action: text,
    dialogue: z.array(dialogueLineSchema).default([]),
    end_state: optionalText,
  })
  .strict();
export type Beat = z.infer<typeof beatSchema>;

export const shotTimingSchema = z
  .object({
    duration_sec: positive,
    speech_sec: nonnegative.optional(),
    action_pause_sec: nonnegative.optional(),
    rationale: optionalText,
    budget_source: z.enum(['user_fixed', 'estimated']).default('estimated'),
  })
  .strict();
export type ShotTiming = z.infer<typeof shotTimingSchema>;

export const shotAudioSchema = z
  .object({
    mode: z.enum(['tts_voiceover', 'native_speech', 'ambient_only', 'silent']),
    speaker_voice_anchor_id: identifier.optional(),
    forbid_bgm_in_generation: z.boolean().default(true),
    require_native_audio: z.boolean().optional(),
  })
  .strict();
export type ShotAudio = z.infer<typeof shotAudioSchema>;

export const continuitySchema = z
  .object({
    mode: z.enum(['chain_start', 'tail_frame', 'video_extend', 'hard_cut']),
    from_shot_id: identifier.optional(),
    transition_note: optionalText,
  })
  .strict();
export type Continuity = z.infer<typeof continuitySchema>;

// --- Hybrid routing --------------------------------------------------------

/** A reference media value: project-relative path / mm_file:// / https URL, or an explicit duration in seconds. */
export const r2vaRefValueSchema = z.union([
  text,
  z.object({ path: text, duration_sec: positive }).strict(),
]);
export type R2vaRefValue = z.infer<typeof r2vaRefValueSchema>;

export const R2VA_REF_LIMITS = { image: 9, video: 3, audio: 3, total: 12 } as const;

export interface R2vaRefCounts {
  image: number;
  video: number;
  audio: number;
}

/**
 * Cloud H3 Ref2VA limits: at most 9 images, 3 videos and 3 audio clips, 12 items
 * in total, and audio must accompany at least one image or video reference.
 * Shared by script validation, HTTP payload checks, workers, host tickets and audit.
 */
export function r2vaReferenceIssues(counts: R2vaRefCounts): string[] {
  const issues: string[] = [];
  if (counts.image > R2VA_REF_LIMITS.image) issues.push(`reference_image has ${counts.image} entries; max ${R2VA_REF_LIMITS.image}`);
  if (counts.video > R2VA_REF_LIMITS.video) issues.push(`reference_video has ${counts.video} entries; max ${R2VA_REF_LIMITS.video}`);
  if (counts.audio > R2VA_REF_LIMITS.audio) issues.push(`reference_audio has ${counts.audio} entries; max ${R2VA_REF_LIMITS.audio}`);
  const total = counts.image + counts.video + counts.audio;
  if (total > R2VA_REF_LIMITS.total) {
    issues.push(`r2va references total ${total}; max ${R2VA_REF_LIMITS.total} (images ${R2VA_REF_LIMITS.image}, videos ${R2VA_REF_LIMITS.video}, audio ${R2VA_REF_LIMITS.audio})`);
  }
  if (counts.audio > 0 && counts.image + counts.video === 0) {
    issues.push('reference_audio must be paired with at least one reference_image or reference_video');
  }
  return issues;
}

export const r2vaRefsSchema = z
  .object({
    reference_image: z.array(r2vaRefValueSchema).max(9).default([]),
    reference_video: z.array(r2vaRefValueSchema).max(3).default([]),
    reference_audio: z.array(r2vaRefValueSchema).max(3).default([]),
  })
  .strict()
  .superRefine((refs, context) => {
    const total = refs.reference_image.length + refs.reference_video.length + refs.reference_audio.length;
    if (total > R2VA_REF_LIMITS.total) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [], message: `r2va references total ${total}; max ${R2VA_REF_LIMITS.total}` });
    }
    if (refs.reference_audio.length > 0 && refs.reference_image.length === 0 && refs.reference_video.length === 0) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['reference_audio'], message: 'reference_audio must be paired with at least one reference_image or reference_video' });
    }
  });
export type R2vaRefs = z.infer<typeof r2vaRefsSchema>;

export const videoRouteSchema = z
  .object({
    mode: videoModeSchema,
    model_override: h3ModelSchema.optional(),
    resolution_override: h3ResolutionSchema.optional(),
    /** Optional explicit ratio; absent means the H3 default (`adaptive` for i2va/r2va). */
    ratio: h3RatioSchema.optional(),
    generate_audio: z.boolean().optional(),
    use_context_ir: z.boolean().default(false),
    /** First/last frame references (path or anchor ID). Only for i2va_* modes. */
    first_frame: z.union([text, identifier]).optional(),
    last_frame: z.union([text, identifier]).optional(),
    r2va_refs: r2vaRefsSchema.optional(),
  })
  .strict();
export type VideoRoute = z.infer<typeof videoRouteSchema>;

export const codeVideoSpecSchema = z
  .object({
    visual_type: z.enum(['chart', 'ui_demo', 'kinetic_type', 'title_card', 'diagram', 'custom']),
    data_payload: z.unknown(),
    registry_hints: z.array(text).default([]),
  })
  .strict();
export type CodeVideoSpec = z.infer<typeof codeVideoSpecSchema>;

export const shotSchema = z
  .object({
    shot_id: identifier,
    title: optionalText,
    scene_group: optionalText,
    source_excerpt: optionalText,
    /** Director/reviewer intent for this shot (<= 500 chars); not sent as an H3 API parameter. */
    dramatic_intent: z.string().trim().min(1).max(500).optional(),
    engine: z.enum(['h3_video', 'hyperframes_code']),
    video_route: videoRouteSchema.optional(),
    code_video_spec: codeVideoSpecSchema.optional(),
    anchor_refs: z.array(identifier).default([]),
    continuity: continuitySchema.default({ mode: 'hard_cut' }),
    timing: shotTimingSchema,
    audio: shotAudioSchema,
    beats: z.array(beatSchema).min(1),
    acceptance: z.array(text).default([]),
    constraints: z.array(constraintSchema).default([]),
  })
  .strict()
  .superRefine((shot, context) => {
    const issue = (path: (string | number)[], message: string) => context.addIssue({ code: z.ZodIssueCode.custom, path, message });
    if (shot.engine === 'h3_video') {
      const route = shot.video_route;
      if (shot.code_video_spec) issue(['code_video_spec'], 'Code video specs are only allowed for hyperframes_code');
      if (!route) {
        issue(['video_route'], 'h3_video shots require video_route');
        return;
      }
      const refs = route.r2va_refs;
      const hasReferenceRefs = Boolean(refs && (refs.reference_image.length || refs.reference_video.length || refs.reference_audio.length));
      const hasFrames = route.first_frame !== undefined || route.last_frame !== undefined;
      if (route.mode === 'r2va' && hasFrames) {
        issue(['video_route'], 'first_frame/last_frame must never be mixed with r2va reference_* media');
      }
      if (route.mode !== 'r2va' && hasReferenceRefs) {
        issue(['video_route', 'r2va_refs'], 'r2va_refs are only allowed when mode is r2va');
      }
      if (route.mode === 't2va' && hasFrames) issue(['video_route'], 't2va forbids first_frame/last_frame');
      if (route.mode === 'r2va' && !hasReferenceRefs) issue(['video_route', 'r2va_refs'], 'r2va requires at least one reference_* entry');
      if (route.last_frame !== undefined && (route.mode === 'i2va_first' || route.mode === 't2va')) {
        issue(['video_route', 'last_frame'], `mode ${route.mode} cannot carry a last_frame`);
      }
      if (route.first_frame !== undefined && route.mode === 'i2va_last') {
        issue(['video_route', 'first_frame'], 'mode i2va_last cannot carry a first_frame');
      }
      if (shot.continuity.mode === 'tail_frame' && route.mode !== 'i2va_first' && route.mode !== 'i2va_first_last') {
        issue(['continuity', 'mode'], 'tail_frame continuity requires video_route.mode i2va_first or i2va_first_last');
      }
      const frames = [route.first_frame, route.last_frame].filter((value): value is string => value !== undefined);
      if (new Set(frames).size !== frames.length) issue(['video_route'], 'first_frame and last_frame must be different images');
    } else {
      if (!shot.code_video_spec) issue(['code_video_spec'], 'hyperframes_code shots require code_video_spec');
      if (shot.video_route) issue(['video_route'], 'Video routes are only allowed for h3_video');
    }
    if (shot.audio.mode !== 'native_speech' && shot.audio.require_native_audio === true) {
      issue(['audio', 'require_native_audio'], 'tts_voiceover shots cannot require native audio');
    }
    if ((shot.audio.mode === 'silent' || shot.audio.mode === 'ambient_only') && shot.beats.some(beat => beat.dialogue.length)) {
      issue(['audio', 'mode'], `${shot.audio.mode} shots cannot carry spoken dialogue`);
    }
    if (shot.audio.speaker_voice_anchor_id && !shot.anchor_refs.includes(shot.audio.speaker_voice_anchor_id)) {
      issue(['audio', 'speaker_voice_anchor_id'], 'speaker voice anchor must also appear in anchor_refs');
    }
    shot.beats.forEach((beat, index) => {
      if (beat.start_sec !== undefined && beat.end_sec !== undefined &&
          (beat.start_sec >= beat.end_sec || beat.end_sec > shot.timing.duration_sec)) {
        issue(['beats', index, 'end_sec'], 'beat must end after it starts and within the shot duration');
      }
    });
  });
export type Shot = z.infer<typeof shotSchema>;

// --- Post production -------------------------------------------------------

export const audioCueSchema = z
  .object({
    shot_id: identifier,
    beat_id: identifier.optional(),
    offset_sec: nonnegative.optional(),
    action: z.enum(['enter', 'duck', 'mute', 'swell', 'hit', 'exit']),
    duration_sec: positive.optional(),
    note: optionalText,
  })
  .strict();

export const audioTrackSpecSchema = z
  .object({
    track_id: identifier,
    kind: z.enum(['voiceover', 'bgm', 'sfx']),
    description: text,
    style: optionalText,
    /** Explicit three-section Music 3 caption (<= 2000 chars); overrides the generated caption. */
    caption: z.string().trim().min(1).max(2000).optional(),
    /** Sung lyrics (<= 3500 chars), required when is_instrumental is false. */
    lyrics: z.string().trim().min(1).max(3500).optional(),
    /** Explicit Music 3 mode; omitted means instrumental unless lyrics are present. */
    is_instrumental: z.boolean().optional(),
    cues: z.array(audioCueSchema).default([]),
  })
  .strict()
  .superRefine((track, context) => {
    const issue = (path: (string | number)[], message: string) =>
      context.addIssue({ code: z.ZodIssueCode.custom, path, message });
    if (track.kind !== 'bgm') {
      for (const field of ['caption', 'lyrics', 'is_instrumental'] as const) {
        if (track[field] !== undefined) issue([field], field + ' is only valid on bgm tracks');
      }
      return;
    }
    if (track.is_instrumental === false && !track.lyrics) {
      issue(['lyrics'], 'non-instrumental bgm tracks require lyrics');
    }
    if (track.is_instrumental === true && track.lyrics) {
      issue(['lyrics'], 'instrumental bgm tracks must not include lyrics');
    }
  });

export const subtitlesSchema = z
  .object({
    enabled: z.boolean().default(true),
    engine: z.enum(['minimax_asr', 'tts_timestamps', 'none']).default('minimax_asr'),
    style_theme: optionalText,
    safe_area: optionalText,
  })
  .strict();

export const overlaySpecSchema = z
  .object({
    overlay_id: identifier,
    kind: z.enum(['title', 'subtitle', 'callout', 'card', 'badge', 'disclaimer', 'custom']),
    shot_id: identifier,
    beat_id: identifier.optional(),
    offset_sec: nonnegative.optional(),
    duration_sec: positive.optional(),
    content: text,
    style_note: optionalText,
  })
  .strict();

export const transitionSpecSchema = z
  .object({
    between: z.union([z.array(identifier).length(2), z.literal('opening'), z.literal('closing')]),
    kind: z.enum(['hard_cut', 'fade_to_black', 'crossfade', 'custom']),
    duration_sec: nonnegative.optional(),
    note: optionalText,
  })
  .strict();

export const masterSchema = z
  .object({
    loudness_target_lufs: z.number().finite().max(0).default(-14),
    transition_strategy: optionalText,
    opening_note: optionalText,
    closing_note: optionalText,
  })
  .strict();

export const postProductionSchema = z
  .object({
    audio_tracks: z.array(audioTrackSpecSchema).default([]),
    subtitles: subtitlesSchema.default({}),
    overlays: z.array(overlaySpecSchema).default([]),
    transitions: z.array(transitionSpecSchema).default([]),
    master: masterSchema.default({}),
  })
  .strict();
export type PostProduction = z.infer<typeof postProductionSchema>;
export type AudioTrackSpec = z.infer<typeof audioTrackSpecSchema>;
export type AudioCue = z.infer<typeof audioCueSchema>;
export type OverlaySpec = z.infer<typeof overlaySpecSchema>;

// --- Script root -----------------------------------------------------------

export const scriptSchema = z
  .object({
    project_id: identifier,
    schema_version: z.literal(1),
    revision: z.number().int().positive().safe(),
    source: sourceSchema,
    global: globalSpecSchema,
    anchors: anchorsSectionSchema.default({ entities: [], exclusions: [] }),
    shots: z.array(shotSchema).min(1),
    post_production: postProductionSchema.default({}),
  })
  .strict()
  .superRefine((script, context) => {
    const issue = (path: (string | number)[], message: string) => context.addIssue({ code: z.ZodIssueCode.custom, path, message });
    const unique = (values: string[], path: (string | number)[], label: string) => {
      const seen = new Set<string>();
      values.forEach((value, index) => {
        if (seen.has(value)) issue([...path, index, label], `Duplicate identifier ${value}`);
        seen.add(value);
      });
    };
    unique(script.shots.map(shot => shot.shot_id), ['shots'], 'shot_id');
    unique(script.anchors.entities.map(entity => entity.anchor_id), ['anchors', 'entities'], 'anchor_id');
    unique(script.global.constraints.map(constraint => constraint.id), ['global', 'constraints'], 'id');
    unique(script.post_production.audio_tracks.map(track => track.track_id), ['post_production', 'audio_tracks'], 'track_id');
    unique(script.post_production.overlays.map(overlay => overlay.overlay_id), ['post_production', 'overlays'], 'overlay_id');
    script.shots.forEach((shot, shotIndex) => {
      unique(shot.beats.map(beat => beat.beat_id), ['shots', shotIndex, 'beats'], 'beat_id');
    });
    script.anchors.exclusions.forEach((exclusion, index) => {
      if (exclusion.handled_by === 'merged_into_anchor' && !exclusion.merged_into_anchor_id) {
        issue(['anchors', 'exclusions', index, 'merged_into_anchor_id'], 'merged exclusions require merged_into_anchor_id');
      }
    });
  });
export type Script = z.infer<typeof scriptSchema>;
export type AnchorsSection = z.infer<typeof anchorsSectionSchema>;
export type AnchorExclusion = z.infer<typeof anchorExclusionSchema>;
export type AudioStrategy = z.infer<typeof audioStrategySchema>;
export type InitMode = z.infer<typeof initModeSchema>;

// --- Helpers ---------------------------------------------------------------

export function continuesFromShot(continuity: Continuity): boolean {
  return continuity.mode === 'tail_frame' || continuity.mode === 'video_extend';
}

/** Effective `generate_audio`: explicit route value, else derived from the shot audio mode. */
export function shotGenerateAudio(shot: Shot): boolean {
  if (shot.video_route?.generate_audio !== undefined) return shot.video_route.generate_audio;
  return shot.audio.mode === 'native_speech';
}

/** Total timeline duration of the script's shots in seconds. */
export function totalDurationSec(script: Script): number {
  return script.shots.reduce((sum, shot) => sum + shot.timing.duration_sec, 0);
}

/**
 * Resolve a first/last frame or anchor reference to a media value. When the value
 * is an anchor ID that matches a shot anchor we keep the ID (the engine maps it
 * to the generated anchoring image); otherwise it is treated as a path.
 */
export function frameReferenceRole(value: string | undefined): 'anchor' | 'path' | undefined {
  if (value === undefined) return undefined;
  return /^mm_file:\/\//u.test(value) || /[\\/.]/u.test(value) ? 'path' : 'anchor';
}

/** Union of voice anchor IDs referenced by dialogue `speaker` names is resolved by the engine; here we collect declared voice anchors. */
export function voiceAnchorIds(script: Script): string[] {
  return script.anchors.entities.filter(entity => entity.kind === 'voice').map(entity => entity.anchor_id);
}
