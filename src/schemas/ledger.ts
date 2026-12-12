import { z } from 'zod';
import { identifier, sha256Hex } from './script.js';

export const jobStatusSchema = z.enum(['submitting', 'submitted', 'succeeded', 'unknown', 'confirmed_absent', 'rejected', 'failed']);
export type JobStatus = z.infer<typeof jobStatusSchema>;

/**
 * One line of `ledger/jobs.jsonl`. Append-only event log; the latest record per
 * `jobId` is the authoritative owner state exposed via `readJobs(root)`.
 */
export const jobRecordSchema = z
  .object({
    jobId: sha256Hex,
    attemptId: identifier,
    targetId: identifier,
    kind: z.enum(['image', 'video', 'speech', 'music', 'asr']),
    /** Script revision the job was derived from. */
    revision: z.number().int().positive().safe(),
    providerProfile: identifier,
    estimatedCost: z.number().finite().nonnegative(),
    payloadSha256: sha256Hex,
    referencePaths: z.array(z.string()).default([]),
    status: jobStatusSchema,
    /** Remote provider task ID (recoverable owner state). */
    taskId: z.string().min(1).optional(),
    /** Successful result value, when the submit function returned one. */
    result: z.unknown().optional(),
    detail: z.string().optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict();
export type JobRecord = z.infer<typeof jobRecordSchema>;

export const costKindSchema = z.enum(['reservation', 'credit']);
export type CostKind = z.infer<typeof costKindSchema>;

/** One line of `ledger/costs.jsonl`. Reservations are written BEFORE submission; credits reverse them. */
export const costEntrySchema = z
  .object({
    jobId: sha256Hex,
    attemptId: identifier,
    kind: costKindSchema,
    amount: z.number().finite().nonnegative(),
    note: z.string().optional(),
    createdAt: z.string().min(1),
  })
  .strict();
export type CostEntry = z.infer<typeof costEntrySchema>;

export const eventEntrySchema = z
  .object({
    type: z.string().min(1),
    createdAt: z.string().min(1),
    detail: z.unknown().optional(),
  })
  .strict();

/**
 * Runtime state `ledger/state.json` (engine-owned). Only the twin-view related
 * fields are modelled here; engines may carry additional fields.
 */
export const ledgerStateSchema = z
  .object({
    /** sha256(script.md) after the last engine render. */
    humanDocSha256: sha256Hex.optional(),
    /** sha256(script.yaml) the human doc was rendered from. */
    scriptSha256: sha256Hex.optional(),
    scriptRevision: z.number().int().positive().optional(),
    explicitRequests: z
      .object({
        vsrShots: z.array(identifier).default([]),
        upscale2k: z.boolean().default(false),
      })
      .strict()
      .default({ vsrShots: [], upscale2k: false }),
  })
  .passthrough()
  .default({});
export type LedgerState = z.infer<typeof ledgerStateSchema>;

/**
 * Machine-agnostic description of the expected `source/brief.md`. Optionally
 * persisted at `ledger/source-brief.json` so the Plan Audit can verify the
 * immutable brief snapshot.
 */
export const sourceBriefMetadataSchema = z
  .object({
    path: z.string().trim().min(1),
    sha256: sha256Hex,
  })
  .strict();
export type SourceBriefMetadata = z.infer<typeof sourceBriefMetadataSchema>;
