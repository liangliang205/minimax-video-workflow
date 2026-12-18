import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { relative, sep } from 'node:path';
import {
  assetKindSchema,
  assetManifestSchema,
  type Asset,
  type AssetKind,
  type AssetManifest,
  type AssetPruneLevel,
} from '../schemas/asset-manifest.js';
import { identifier } from '../schemas/script.js';
import { isInsideProject, readJson, WorkflowError, writeJson } from './fs-store.js';

export const MANIFEST_RELATIVE = 'assets/manifest.json';

export function digestFile(path: string): { sha256: string; bytes: number } {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buffer = Buffer.allocUnsafe(1 << 20);
  let bytes = 0;
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
      bytes += read;
    }
  } finally {
    closeSync(fd);
  }
  return { sha256: hash.digest('hex'), bytes };
}

/** Read `assets/manifest.json`; an absent file yields an empty manifest. */
export function readManifest(root: string): AssetManifest {
  const file = isInsideProject(root, MANIFEST_RELATIVE);
  if (!existsSync(file)) return assetManifestSchema.parse({ assets: {} });
  return assetManifestSchema.parse(readJson(file));
}

/** Resolve a manifest asset ID to a verified absolute path (escape + hash checked). */
export function resolveAsset(root: string, id: string): { asset: Asset; path: string } {
  const asset = readManifest(root).assets[id];
  if (!asset) throw new WorkflowError('ASSET_NOT_FOUND', id);
  if (asset.prunedAt) throw new WorkflowError('ASSET_PRUNED', `${id} was compacted (${asset.prunedLevel ?? 'archived'}) at ${asset.prunedAt}`);
  const actual = realpathSync(isInsideProject(root, asset.localPath));
  if (!statSync(actual).isFile()) throw new WorkflowError('ASSET_NOT_A_FILE', asset.localPath);
  const digest = digestFile(actual);
  if (digest.sha256 !== asset.sha256 || digest.bytes !== asset.bytes) throw new WorkflowError('ASSET_HASH_MISMATCH', id);
  return { asset, path: actual };
}

export interface RegisterAssetInput {
  id: string;
  localPath: string;
  kind: string;
  derivedFrom?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Register an asset in `assets/manifest.json`. The file must already exist inside
 * the project (symlinks resolving outside are refused). Re-registering the same
 * ID with identical content is idempotent; different content is a hard conflict.
 */
export function registerAsset(root: string, input: RegisterAssetInput): Asset {
  if (!identifier.safeParse(input.id).success) throw new WorkflowError('ASSET_INVALID_ID', input.id);
  if (!assetKindSchema.safeParse(input.kind).success) throw new WorkflowError('ASSET_INVALID_KIND', input.kind);
  if (input.derivedFrom !== undefined && !identifier.safeParse(input.derivedFrom).success) {
    throw new WorkflowError('ASSET_INVALID_ID', input.derivedFrom);
  }
  const requested = isInsideProject(root, input.localPath);
  const actual = realpathSync(requested);
  if (!isInsideProject(root, actual)) throw new WorkflowError('ASSET_OUTSIDE_PROJECT', input.localPath);
  const info = lstatSync(actual);
  if (info.isSymbolicLink() || !info.isFile()) throw new WorkflowError('ASSET_NOT_A_FILE', input.localPath);
  const digest = digestFile(actual);
  if (!digest.bytes) throw new WorkflowError('ASSET_EMPTY', input.localPath);

  const manifest = readManifest(root);
  const previous = manifest.assets[input.id];
  if (previous) {
    if (previous.sha256 !== digest.sha256) {
      throw new WorkflowError('ASSET_ID_CONFLICT', `${input.id} is already registered with different content`);
    }
    return previous;
  }
  if (input.derivedFrom !== undefined && !manifest.assets[input.derivedFrom]) {
    throw new WorkflowError('ASSET_LINEAGE_UNKNOWN', `${input.id} derives from unregistered ${input.derivedFrom}`);
  }
  const asset: Asset = {
    id: input.id,
    localPath: relative(realpathSync(root), actual).split(sep).join('/'),
    kind: input.kind as AssetKind,
    ...(input.derivedFrom !== undefined ? { derivedFrom: input.derivedFrom } : {}),
    sha256: digest.sha256,
    bytes: digest.bytes,
    metadata: input.metadata ?? {},
    createdAt: new Date().toISOString(),
  };
  manifest.assets[input.id] = asset;
  writeJson(isInsideProject(root, MANIFEST_RELATIVE), assetManifestSchema.parse(manifest));
  return asset;
}

/** Remove manifest entries by ID and return them. Files on disk are left untouched. */
export function unregisterAssets(root: string, ids: Iterable<string>): Asset[] {
  const manifest = readManifest(root);
  const removed: Asset[] = [];
  for (const id of ids) {
    const asset = manifest.assets[id];
    if (!asset) continue;
    delete manifest.assets[id];
    removed.push(asset);
  }
  if (removed.length) writeJson(isInsideProject(root, MANIFEST_RELATIVE), assetManifestSchema.parse(manifest));
  return removed;
}

/**
 * Soft-mark compacted assets in `assets/manifest.json` while keeping their metadata and lineage intact.
 * Returns the IDs that transitioned from live to pruned.
 */
export function markAssetsPruned(root: string, ids: Iterable<string>, level: AssetPruneLevel, prunedAt = new Date().toISOString()): string[] {
  const manifest = readManifest(root);
  const updated: string[] = [];
  for (const id of ids) {
    const asset = manifest.assets[id];
    if (!asset || asset.prunedAt) continue;
    asset.prunedAt = prunedAt;
    asset.prunedLevel = level;
    updated.push(id);
  }
  if (updated.length) writeJson(isInsideProject(root, MANIFEST_RELATIVE), assetManifestSchema.parse(manifest));
  return updated;
}
