import { z } from 'zod';
import { identifier, sha256Hex } from './script.js';

/** Server-driven ticket roles for the MiniMax hybrid pipeline. */
export const roles = [
  'script',
  'script_sync',
  'script_sync_from_md',
  'anchors',
  'prompt',
  'payload_audit',
  'image_review',
  'code_video_author',
  'master_composition',
  'unknown_resolution',
] as const;
export type Role = (typeof roles)[number];

export const stepStatusSchema = z.enum(['done', 'in_progress', 'pending', 'blocked']);
export const stepsSnapshotSchema = z.array(
  z.object({
    title: z.string().min(1),
    status: stepStatusSchema,
    stage: z.string().min(1).optional(),
    shotId: identifier.optional(),
  }).strict(),
);
export type StepsSnapshot = z.infer<typeof stepsSnapshotSchema>;

export const issueSeveritySchema = z.enum(['minor', 'severe']);
export const issueSchema = z
  .object({
    severity: issueSeveritySchema,
    description: z.string().trim().min(1),
  })
  .strict();
export type ReviewIssue = z.infer<typeof issueSchema>;

/**
 * Server-driven ticket: the ONLY legal next action. `aim` states the goal,
 * `stepsSnapshot` the plan position, `context` the minimal context slice and
 * `outputSchema` the JSON Schema the M4 submission must satisfy.
 */
export const ticketSchema = z
  .object({
    ticketId: z.string().uuid(),
    role: z.enum(roles),
    aim: z.string().trim().min(1),
    stepsSnapshot: stepsSnapshotSchema,
    context: z.record(z.unknown()).default({}),
    outputSchema: z.record(z.unknown()).default({}),
    scriptRevision: z.number().int().positive().optional(),
    shotId: identifier.optional(),
  })
  .strict();
export type Ticket = z.infer<typeof ticketSchema>;

/** Ticket returned when `script.md` was edited outside the engine. */
export const scriptSyncTicketSchema = z
  .object({
    code: z.literal('HUMAN_DOC_EDIT_DETECTED'),
    diff: z.string(),
    markdown: z.string(),
    humanDocSha256: sha256Hex.optional(),
    currentSha256: sha256Hex,
  })
  .strict();
export type ScriptSyncTicket = z.infer<typeof scriptSyncTicketSchema>;

/** Feedback-to-script sync requirement attached to a shot rejection. */
export const scriptSyncRequirementSchema = z
  .object({
    code: z.enum(['SCRIPT_SYNC_REQUIRED', 'FEEDBACK_RENDER_ONLY']),
    requiresSync: z.boolean(),
    feedback: z.string().min(1),
  })
  .strict();
export type ScriptSyncRequirement = z.infer<typeof scriptSyncRequirementSchema>;

/** Resolution of an `UNKNOWN` paid task after explicit human verification. */
export const unknownEvidenceSchema = z
  .object({
    jobId: sha256Hex,
    taskId: z.string().trim().min(1).optional(),
    confirmedAbsent: z.boolean().optional(),
    evidence: z.string().trim().min(1),
  })
  .strict();

export const humanDecisionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('approve_script') }).strict(),
  z.object({ type: z.literal('approve_anchors') }).strict(),
  z.object({ type: z.literal('approve_shot'), shotId: identifier, in: z.number().finite().nonnegative(), out: z.number().finite().positive() }).strict(),
  z.object({ type: z.literal('reject_shot'), shotId: identifier, feedback: z.string().trim().min(1) }).strict(),
  z.object({ type: z.literal('set_auto_approve'), enabled: z.boolean(), reason: z.string().trim().min(1).optional() }).strict(),
  z
    .object({
      type: z.literal('resolve_unknown'),
      shotId: identifier.optional(),
      jobId: unknownEvidenceSchema.shape.jobId,
      taskId: unknownEvidenceSchema.shape.taskId.optional(),
      confirmedAbsent: unknownEvidenceSchema.shape.confirmedAbsent.optional(),
      evidence: unknownEvidenceSchema.shape.evidence,
    })
    .strict(),
  z.object({ type: z.literal('request_vsr'), shotIds: z.array(identifier).min(1) }).strict(),
  z.object({ type: z.literal('request_upscale') }).strict(),
  z.object({ type: z.literal('release') }).strict(),
]);
export type HumanDecision = z.infer<typeof humanDecisionSchema>;
