import { z } from 'zod';
import { h3ResolutionSchema, scriptSchema, type Shot } from '../schemas/script.js';
import type { ReviewPolicy } from '../schemas/project.js';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const path = z.string().trim().min(1);
const nonempty = z.string().trim().min(1);
const checkpoint = [
  'script_checkpoint', 'references_checkpoint', 'style_checkpoint', 'human_checkpoint', 'code_qa_failed', 'release_checkpoint',
] as const;
export const humanStages: ReadonlySet<string> = new Set(checkpoint);
const reviewIssue = z.object({
  severity: z.enum(['minor', 'severe']),
  targetId: nonempty.optional(),
  description: nonempty,
}).strict();
const timelineObservation = z.object({
  atSec: z.number().finite().nonnegative(),
  visual: nonempty,
  audio: nonempty.optional(),
}).strict();
const inspectionMethodSchema = z.enum(['m4_video_native', 'mm_file_video_understanding', 'frames_and_video']);

export const submitSchemas = {
  script_author: z.object({ script: scriptSchema }).strict(),
  script_sync: z.object({ script: scriptSchema }).strict(),
  script_sync_from_md: z.object({ script: scriptSchema }).strict(),
  references_author: z.object({
    assets: z.array(z.object({ anchorId: id, localPath: path }).strict()).default([]),
    voices: z.array(z.object({ anchorId: id, voiceId: nonempty, samplePath: path.optional() }).strict()).default([]),
    images: z.array(z.object({ anchorId: id, request: z.record(z.unknown()) }).strict()).default([]),
  }).strict(),
  references_review: z.object({
    summary: nonempty,
    anchorsReviewed: z.boolean(),
    voicesReviewed: z.boolean(),
    observations: z.array(z.object({ targetId: nonempty, mediaChecked: nonempty, finding: nonempty }).strict()).min(1),
    issues: z.array(reviewIssue),
  }).strict(),
  video_prompt: z.object({ prompt: nonempty, firstFrame: path.optional(), lastFrame: path.optional(), resolution: h3ResolutionSchema.optional() }).strict(),
  host_media: z.union([
    z.object({
      claim: z.literal(true), provider: z.literal('minimax'), tool: nonempty.max(200),
      defer: z.boolean().optional(), taskId: nonempty.max(200).optional(),
    }).strict(),
    z.object({ defer: z.literal(true), taskId: nonempty.max(200).optional() }).strict(),
    z.object({
      assets: z.array(z.object({
        id, localPath: path, subtitlesPath: path.optional(), voiceId: nonempty.optional(),
        speed: z.number().finite().positive().optional(),
        voiceConversion: z.boolean().optional(),
        provider: nonempty.optional(),
      }).strict()).min(1),
    }).strict(),
  ]),
  code_video_author: z.object({ entryHtml: path, quality: z.enum(['draft', 'delivery']).default('delivery') }).strict(),
  shot_review: z.object({
    summary: nonempty,
    videoReviewed: z.boolean(),
    framesReviewed: z.boolean(),
    inspectionMethod: inspectionMethodSchema,
    observedTimeline: z.array(timelineObservation).min(2),
    issues: z.array(reviewIssue),
  }).strict(),
  post_review: z.object({
    summary: nonempty,
    videoReviewed: z.boolean(),
    framesReviewed: z.boolean(),
    inspectionMethod: inspectionMethodSchema,
    observedTimeline: z.array(timelineObservation).min(2),
    issues: z.array(reviewIssue),
  }).strict(),
  audio_review: z.object({
    summary: nonempty,
    audioReviewed: z.boolean(),
    subtitlesReviewed: z.boolean(),
    inspectionMethod: z.enum(['m4_video_native', 'mm_file_video_understanding', 'audio_and_subtitles']),
    observedTimeline: z.array(z.object({
      atSec: z.number().finite().nonnegative(),
      audio: nonempty,
      subtitle: nonempty.optional(),
    }).strict()).min(1),
    issues: z.array(z.object({
      severity: z.enum(['minor', 'severe']),
      target: z.enum(['tts', 'bgm', 'asr']).optional(),
      description: nonempty,
    }).strict()),
  }).strict(),
  master_composition: z.object({ entryHtml: path, materials: z.array(path).default([]) }).strict(),
  master_review: z.object({
    summary: nonempty,
    videoReviewed: z.boolean(),
    framesReviewed: z.boolean(),
    audioReviewed: z.boolean(),
    inspectionMethod: inspectionMethodSchema,
    observedTimeline: z.array(timelineObservation).min(2),
    issues: z.array(z.object({
      severity: z.enum(['minor', 'severe']),
      returnTo: z.enum(['master_composition', 'tts', 'bgm', 'asr', 'upscale', 'interpolate_master']).optional(),
      description: nonempty,
    }).strict()),
  }).strict(),
};
export type TicketStage = keyof typeof submitSchemas;
export const workerStages = [
  'images', 'video_submit', 'video_poll', 'code_render', 'media_qa', 'tail', 'vsr', 'upscale_shot', 'interpolate', 'tts', 'bgm', 'asr',
  'master_render', 'upscale', 'interpolate_master', 'video_regeneration',
] as const;
export const workerSchema = z.enum(workerStages);
export type WorkerStage = z.infer<typeof workerSchema>;
export type Stage = TicketStage | WorkerStage | typeof checkpoint[number] | 'released';
export const workerSet: ReadonlySet<string> = new Set(workerStages);

export const decisionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('approve_script') }).strict(),
  z.object({ type: z.literal('approve_references') }).strict(),
  z.object({ type: z.literal('approve_style') }).strict(),
  z.object({ type: z.literal('set_review_policy'), codeVideo: z.enum(['style_once', 'per_shot', 'full_auto']).optional(),
    aiVideo: z.enum(['per_shot', 'auto_approve']).optional() }).strict(),
  z.object({ type: z.literal('approve_anchors') }).strict(),
  z.object({ type: z.literal('approve_shot'), shotId: id.optional(), in: z.number().finite().nonnegative(),
    out: z.number().finite().positive(), enableAutoApprove: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('reject_shot'), shotId: id.optional(), feedback: nonempty }).strict(),
  z.object({ type: z.literal('set_auto_approve'), enabled: z.boolean() }).strict(),
  z.object({ type: z.literal('request_vsr'), shotIds: z.array(id).min(1) }).strict(),
  z.object({ type: z.literal('request_upscale'), shotIds: z.array(id).min(1).optional(), master: z.boolean().optional(), requested: z.literal(true).default(true), model: z.enum(['animevideo', 'seedvr2']).optional() }).strict(),
  z.object({ type: z.literal('request_interpolate'), shotIds: z.array(id).default([]), master: z.boolean().default(false),
    multiplier: z.number().int().min(2).max(4).default(2),
    shotMultipliers: z.record(id, z.number().int().min(2).max(4)).optional(), allowStacking: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('request_regeneration'), shotId: id }).strict(),
  z.object({ type: z.literal('release') }).strict(),
  z.object({ type: z.literal('resolve_unknown'), jobId: nonempty, evidence: nonempty,
    taskId: nonempty.optional(), confirmedAbsent: z.boolean().optional(), resultPaths: z.array(path).min(1).optional() }).strict(),
]);
export type Decision = z.infer<typeof decisionSchema>;
export type Review = z.infer<typeof submitSchemas.shot_review>;
export type ReferencesReview = z.infer<typeof submitSchemas.references_review>;
export type PostReview = z.infer<typeof submitSchemas.post_review>;
export type AudioReview = z.infer<typeof submitSchemas.audio_review>;
export type MasterReview = z.infer<typeof submitSchemas.master_review>;
export type Prompt = z.infer<typeof submitSchemas.video_prompt>;
export type Code = z.infer<typeof submitSchemas.code_video_author>;
export type Composition = z.infer<typeof submitSchemas.master_composition>;
export interface Probe {
  width: number; height: number; duration: number; fps: number; hasAudio: boolean;
}
export interface ShotRuntime {
  attempt: number;
  revision?: number;
  pendingJobId?: string;
  prompt?: Prompt;
  code?: Code;
  taskId?: string;
  transport?: 'http' | 'mmx_cli';
  file?: string;
  probe?: Probe;
  videoRef?: string;
  frames?: string[];
  review?: Review;
  range?: { in: number; out: number };
  tail?: string;
  vsr?: string;
  interpolated?: string;
  regenerated?: boolean;
  styleKey?: string;
  plannedRange?: { in: number; out: number };
  autoApproved?: { reason: string; at: string };
  codeFailures?: { at: string; stage: string; code: string; message: string }[];
  codeFeedback?: string;
  /** Set by a script restore so stage-flow skips a verified reusable shot after the director confirms the new draft. */
  resumeReady?: boolean;
  /** Set when a code shot is completed via lookahead while an earlier AI shot is generating in the background. */
  lookaheadCompleted?: boolean;
}
export interface BackgroundVideoState {
  shotId: string;
  shotIndex: number;
  kind: 'platform' | 'host';
  returnStage: 'video_poll' | 'video_submit' | 'video_regeneration';
  startedAt: string;
  lastPolledAt?: string;
  hostTicketId?: string;
  tool?: string;
  taskId?: string;
  readyForQa?: boolean;
  failedStatus?: string;
}
export interface ArtifactRecord {
  status: 'completed' | 'failed' | 'unverified';
  multiplier: number;
  sourcePath: string;
  sourceSha256?: string;
  outputPath?: string;
  outputSha256?: string;
  model?: string;
  version?: string;
  inputFps?: number;
  outputFps?: number;
  createdAt: string;
  error?: string;
  stale?: boolean;
  staleReason?: string;
}
export interface InterpolationTarget {
  multiplier: number;
  allowStacking?: boolean;
  requestedAt: string;
  completed?: ArtifactRecord;
  previous?: ArtifactRecord[];
  failed?: { multiplier: number; sourceSha256?: string; model?: string; error: string; at: string };
}
export interface UpscaleRecord {
  model: string;
  version: string;
  sourcePath: string;
  sourceSha256: string;
  outputPath: string;
  outputSha256: string;
  assetId?: string;
  spec?: Probe;
  createdAt: string;
  stale?: boolean;
  staleReason?: string;
}
export interface StyleGroupRecord {
  key: string;
  styleBible: string;
  specVersion: number;
  confirmedRevision: number;
  confirmedAt: string;
  sampleShotId: string;
  sampleVideo?: string;
  sampleFrames?: string[];
  approvedBy: 'director';
}
export interface CloudUsageState {
  videoCalls: number;
  videoSec: number;
  videoByRes: Record<string, { calls: number; sec: number }>;
  imageCalls: number;
  imageCount: number;
  speechCalls: number;
  speechChars: number;
  musicCalls: number;
  asrCalls: number;
}
export interface WorkflowState {
  stage: Stage;
  initMode: 'external_script' | 'm4_default';
  index: number;
  revision: number;
  serial: number;
  humanDocSha256?: string;
  scriptSha256?: string;
  briefSha256?: string;
  autoApprove: boolean;
  reviewPolicy?: ReviewPolicy;
  styleGroups?: Record<string, StyleGroupRecord>;
  interpolation?: { shots: Record<string, InterpolationTarget>; master?: InterpolationTarget };
  upscale?: UpscaleRecord;
  shotUpscales?: Record<string, { model: 'seedvr2' | 'animevideo'; completed?: UpscaleRecord; history: UpscaleRecord[] }>;
  resumeAfterShots?: 'bgm' | 'asr' | 'master_composition';
  shots: Record<string, ShotRuntime>;
  anchors: Record<string, string>;
  voices: Record<string, string>;
  /** Optional 3-5s preview audio samples per voice anchor for director sign-off at references_checkpoint. */
  voiceSamples?: Record<string, string>;
  /** Lightweight FFmpeg MP4 audition clips (anchor image or color slate + voice sample) for M4 multimodal references_review. */
  voiceAuditions?: Record<string, { videoPath: string; videoRef?: string }>;
  referencesReview?: ReferencesReview;
  audioReview?: AudioReview;
  audioReviewMedia?: { videoPath?: string; videoRef?: string };
  pendingPostReview?: {
    kind: 'vsr' | 'upscale_shot' | 'interpolate';
    shotId: string;
    sourceFile: string;
    file: string;
    frames: string[];
    videoRef?: string;
    returnStage: Stage;
  };
  masterReview?: MasterReview;
  masterReviewMedia?: { file: string; frames: string[]; videoRef?: string };
  imageQueue: { anchorId: string; request: Record<string, unknown> }[];
  feedback?: string;
  composition?: Composition;
  audio: { dialogue?: string; bgm?: string; mix?: string; subtitles?: string; ttsSubtitles?: string[] };
  hostClaim?: { ticketId: string; tool?: string };
  hostEstimatedSpend?: number;
  /** Real cloud-generation usage counters (video seconds/calls, images, speech chars, music/ASR) independent of currency estimates. */
  cloudUsage?: CloudUsageState;
  explicitRequests: {
    vsrShots: string[];
    upscale2k: boolean;
    upscaleModel?: 'animevideo' | 'seedvr2';
    interpolateShots: string[];
    interpolateMaster: boolean;
    interpolateMultiplier: number;
  };
  drainingVideo?: { shot: Shot; runtime: ShotRuntime; resumeStage: Stage };
  /** Active lookahead code shot authored/rendered while an earlier AI video shot is generating. */
  lookaheadShotId?: string;
  /** Earlier AI video shot currently generating in the background during code-shot lookahead. */
  backgroundVideo?: BackgroundVideoState;
  master?: string;
  masterAssetId?: string;
  output?: string;
  /** Set when the current draft was produced by restoring a historical script version. */
  restoredFrom?: {
    revision: number; commit: string; fromRevision: number; planId: string; note?: string; at: string;
  };
  /** Present while a restored draft still needs an explicit director confirmation at script_checkpoint. */
  pendingRestoreConfirmation?: {
    planId: string; targetCommit: string; targetRevision: number; fromRevision: number; newRevision: number;
    note?: string; mode: 'anchors' | 'shots' | 'audio' | 'post' | 'notes';
    resumeStage: Stage; resumeIndex: number; createdAt: string;
  };
}

