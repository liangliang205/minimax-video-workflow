import { z } from 'zod';
import { h3ResolutionSchema, scriptSchema, type Shot } from '../schemas/script.js';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const path = z.string().trim().min(1);
const nonempty = z.string().trim().min(1);
const checkpoint = [
  'script_checkpoint', 'references_checkpoint', 'human_checkpoint', 'release_checkpoint',
] as const;
export const humanStages: ReadonlySet<string> = new Set(checkpoint);
export const submitSchemas = {
  script_author: z.object({ script: scriptSchema }).strict(),
  script_sync: z.object({ script: scriptSchema }).strict(),
  script_sync_from_md: z.object({ script: scriptSchema }).strict(),
  references_author: z.object({
    assets: z.array(z.object({ anchorId: id, localPath: path }).strict()).default([]),
    voices: z.array(z.object({ anchorId: id, voiceId: nonempty }).strict()).default([]),
    images: z.array(z.object({ anchorId: id, request: z.record(z.unknown()) }).strict()).default([]),
  }).strict(),
  video_prompt: z.object({ prompt: nonempty, firstFrame: path.optional(), lastFrame: path.optional(), resolution: h3ResolutionSchema.optional() }).strict(),
  host_media: z.union([
    z.object({ claim: z.literal(true), provider: z.literal('minimax'), tool: nonempty.max(200) }).strict(),
    z.object({ assets: z.array(z.object({ id, localPath: path, subtitlesPath: path.optional(), voiceId: nonempty.optional() }).strict()).min(1) }).strict(),
  ]),
  code_video_author: z.object({ entryHtml: path, quality: z.enum(['draft', 'delivery']).default('delivery') }).strict(),
  shot_review: z.object({
    summary: nonempty, videoReviewed: z.boolean(), framesReviewed: z.boolean(),
    issues: z.array(z.object({ severity: z.enum(['minor', 'severe']), description: nonempty }).strict()),
  }).strict(),
  master_composition: z.object({ entryHtml: path, materials: z.array(path).default([]) }).strict(),
};
export type TicketStage = keyof typeof submitSchemas;
export const workerStages = [
  'images', 'video_submit', 'video_poll', 'code_render', 'media_qa', 'tail', 'vsr', 'interpolate', 'tts', 'bgm', 'asr',
  'master_render', 'upscale', 'interpolate_master', 'video_regeneration',
] as const;
export const workerSchema = z.enum(workerStages);
export type WorkerStage = z.infer<typeof workerSchema>;
export type Stage = TicketStage | WorkerStage | typeof checkpoint[number] | 'released';
export const workerSet: ReadonlySet<string> = new Set(workerStages);

export const decisionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('approve_script') }).strict(),
  z.object({ type: z.literal('approve_references') }).strict(),
  z.object({ type: z.literal('approve_anchors') }).strict(),
  z.object({ type: z.literal('approve_shot'), shotId: id.optional(), in: z.number().finite().nonnegative(),
    out: z.number().finite().positive(), enableAutoApprove: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('reject_shot'), shotId: id.optional(), feedback: nonempty }).strict(),
  z.object({ type: z.literal('set_auto_approve'), enabled: z.boolean() }).strict(),
  z.object({ type: z.literal('request_vsr'), shotIds: z.array(id).min(1) }).strict(),
  z.object({ type: z.literal('request_upscale'), requested: z.literal(true).default(true), model: z.enum(['animevideo', 'seedvr2']).optional() }).strict(),
  z.object({ type: z.literal('request_interpolate'), shotIds: z.array(id).default([]), master: z.boolean().default(false),
    multiplier: z.number().int().min(2).max(4).default(2) }).strict(),
  z.object({ type: z.literal('request_regeneration'), shotId: id }).strict(),
  z.object({ type: z.literal('release') }).strict(),
  z.object({ type: z.literal('resolve_unknown'), jobId: nonempty, evidence: nonempty,
    taskId: nonempty.optional(), confirmedAbsent: z.boolean().optional(), resultPaths: z.array(path).min(1).optional() }).strict(),
]);
export type Decision = z.infer<typeof decisionSchema>;
export type Review = z.infer<typeof submitSchemas.shot_review>;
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
  shots: Record<string, ShotRuntime>;
  anchors: Record<string, string>;
  voices: Record<string, string>;
  imageQueue: { anchorId: string; request: Record<string, unknown> }[];
  feedback?: string;
  composition?: Composition;
  audio: { dialogue?: string; bgm?: string; mix?: string; subtitles?: string; ttsSubtitles?: string[] };
  hostClaim?: { ticketId: string; tool?: string };
  hostEstimatedSpend?: number;
  explicitRequests: {
    vsrShots: string[];
    upscale2k: boolean;
    upscaleModel?: 'animevideo' | 'seedvr2';
    interpolateShots: string[];
    interpolateMaster: boolean;
    interpolateMultiplier: number;
  };
  drainingVideo?: { shot: Shot; runtime: ShotRuntime; resumeStage: Stage };
  master?: string;
  output?: string;
}

