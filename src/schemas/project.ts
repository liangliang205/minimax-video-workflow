import { z } from 'zod';
import { h3ModelSchema, h3ResolutionSchema, identifier, initModeSchema } from './script.js';

/** Project aspect ratio: `W:H` such as `16:9` or `9:16` (H3 ratios are the usual choices). */
/** Review policy per shot engine. Code video defaults to one confirmation per style group; AI video still pauses on every shot. */
export const reviewPolicySchema = z
  .object({
    codeVideo: z.enum(['style_once', 'per_shot', 'full_auto']).default('style_once'),
    aiVideo: z.enum(['per_shot', 'auto_approve']).default('per_shot'),
  })
  .strict();
export type ReviewPolicy = z.infer<typeof reviewPolicySchema>;

export const aspectRatioSchema = z
  .string()
  .regex(/^[1-9]\d*:[1-9]\d*$/u, 'aspectRatio must look like W:H, e.g. 16:9')
  .refine(value => value !== 'adaptive', 'aspectRatio must be an explicit W:H ratio (adaptive is per-shot only)');

export const projectSchema = z
  .object({
    project_id: identifier,
    title: z.string().trim().min(1).optional(),
    /** Project-level creative brief (also snapshotted to source/brief.md). */
    brief: z.string().optional(),
    /** Canonical project docs are Chinese by default. */
    language: z.string().trim().min(1).default('zh-CN'),
    initMode: initModeSchema,
    /** Per-engine review policy; omitted means code video confirms each style once and AI video reviews every shot. */
    reviewPolicy: reviewPolicySchema.optional(),
    /** Optional project default resolution; shot resolution is chosen at the AI video prompt stage when omitted. */
    resolution: h3ResolutionSchema.optional(),
    aspectRatio: aspectRatioSchema,
    /** Optional total spend cap in the configured currency unit; no cap is enforced when omitted. */
    budgetCap: z.number().finite().positive().optional(),
    /** Safe auto-approve for QA-passing shots ONLY; never bypasses VSR/upscale/UNKNOWN. OFF by default. */
    autoApprove: z.boolean().default(false),
    /** Optional per-project default H3 video model (overrides providers.video.defaultModel). */
    videoModel: h3ModelSchema.optional(),
    /** Profile names resolved against providers.yaml sections. */
    profiles: z.record(identifier, z.string().min(1)).default({}),
    created_at: z.string().min(1).optional(),
  })
  .strict();

export type Project = z.infer<typeof projectSchema>;
