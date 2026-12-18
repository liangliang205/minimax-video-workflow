import { z } from 'zod';
import { identifier, sha256Hex } from './script.js';

/** Asset kinds registered in `assets/manifest.json`. */
export const assetKindSchema = z.enum([
  'anchor', //定妆图 for characters/scenes/props
  'reference',
  'candidate', // generated video awaiting approval
  'shot', // approved shot render (h3_video or hyperframes_code)
  'keyframe',
  'tail', // extracted tail frame for tail-frame chaining
  'postprocessed', // VSR output
  'upscaled', // ComfyUI 2K output
  'interpolated', // ComfyUI RIFE frame interpolation output
  'master', // final composition
  'voiceover',
  'music',
  'subtitle',
  'video_review', // uploaded to /v1/files/upload for M4 review
  'other',
]);
export type AssetKind = z.infer<typeof assetKindSchema>;

export const assetPruneLevelSchema = z.enum(['l1', 'l2', 'l3', 'rolling']);
export type AssetPruneLevel = z.infer<typeof assetPruneLevelSchema>;

export const assetSchema = z
  .object({
    id: identifier,
    /** Project-relative POSIX path (never absolute). */
    localPath: z.string().trim().min(1),
    kind: assetKindSchema,
    /** Lineage: ID of the asset this one was derived from (e.g. VSR/upscale/thumbnail). */
    derivedFrom: identifier.optional(),
    sha256: sha256Hex,
    bytes: z.number().int().nonnegative(),
    metadata: z.record(z.unknown()).default({}),
    createdAt: z.string().min(1),
    /** Soft-prune marker set when intermediate files are compacted after delivery or rolling retention. */
    prunedAt: z.string().min(1).optional(),
    prunedLevel: assetPruneLevelSchema.optional(),
  })
  .strict();
export type Asset = z.infer<typeof assetSchema>;

export const assetManifestSchema = z
  .object({
    schema_version: z.literal(1).default(1),
    /** Keyed by asset ID (`assets: record keyed by id`). */
    assets: z.record(identifier, assetSchema).default({}),
  })
  .strict();
export type AssetManifest = z.infer<typeof assetManifestSchema>;
