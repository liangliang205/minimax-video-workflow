import { existsSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { dirname, sep } from 'node:path';
import { readManifest, unregisterAssets } from '../storage/asset-manifest.js';
import { isInsideProject } from '../storage/fs-store.js';
import type { WorkflowState } from './workflow-state.js';

const REVIEW_PREFIX = 'assets/review/';

export interface ReviewFrameCleanup {
  assets: number;
  files: number;
  bytes: number;
  dirs: number;
  references: number;
}

function underReview(relativePath: string): boolean {
  return relativePath.startsWith(REVIEW_PREFIX) && !relativePath.split('/').includes('..');
}

/**
 * Review frames (keyframes extracted for the agent's shot review) are intermediate files.
 * Delete the registered files under assets/review and drop their manifest entries and state
 * references so reviewed frames do not accumulate. When paths is omitted every review frame is
 * swept; otherwise only the given paths are cleaned.
 */
export function discardReviewFrames(root: string, state: WorkflowState, paths?: Iterable<string>): ReviewFrameCleanup {
  const result: ReviewFrameCleanup = { assets: 0, files: 0, bytes: 0, dirs: 0, references: 0 };
  const scoped = paths === undefined ? null : new Set(Array.from(paths).filter(path => typeof path === 'string' && underReview(path)));
  if (scoped && !scoped.size) return result;
  const manifest = readManifest(root);
  const removeIds: string[] = [];
  const removePaths = new Set<string>(scoped ? scoped : []);
  for (const asset of Object.values(manifest.assets)) {
    if (asset.kind !== 'keyframe' || !underReview(asset.localPath)) continue;
    if (scoped && !scoped.has(asset.localPath)) continue;
    removeIds.push(asset.id);
    removePaths.add(asset.localPath);
  }
  const parents = new Set<string>();
  for (const relativePath of removePaths) {
    let absolute: string;
    try { absolute = isInsideProject(root, relativePath); } catch { continue; }
    if (!existsSync(absolute)) continue;
    try {
      const info = statSync(absolute);
      if (!info.isFile()) continue;
      result.bytes += info.size;
      rmSync(absolute, { force: true });
      result.files++;
      parents.add(dirname(absolute));
    } catch { /* already gone or unreadable */ }
  }
  let reviewRoot: string | null = null;
  try { reviewRoot = isInsideProject(root, 'assets/review'); } catch { reviewRoot = null; }
  if (reviewRoot) {
    for (const parent of parents) {
      let current = parent;
      while (current !== reviewRoot && current.startsWith(reviewRoot + sep)) {
        try { rmdirSync(current); result.dirs++; } catch { break; }
        current = dirname(current);
      }
    }
    try { rmdirSync(reviewRoot); result.dirs++; } catch { /* not empty or absent */ }
  }
  if (removeIds.length) result.assets = unregisterAssets(root, removeIds).length;
  const gone = (path: string) => removePaths.has(path) || (!scoped && underReview(path));
  for (const runtime of Object.values(state.shots ?? {})) {
    if (!Array.isArray(runtime.frames)) continue;
    const kept = runtime.frames.filter(path => !gone(path));
    if (kept.length === runtime.frames.length) continue;
    result.references += runtime.frames.length - kept.length;
    if (kept.length) runtime.frames = kept;
    else delete runtime.frames;
  }
  for (const group of Object.values(state.styleGroups ?? {})) {
    if (!Array.isArray(group.sampleFrames)) continue;
    const kept = group.sampleFrames.filter(path => !gone(path));
    if (kept.length === group.sampleFrames.length) continue;
    result.references += group.sampleFrames.length - kept.length;
    if (kept.length) group.sampleFrames = kept;
    else delete group.sampleFrames;
  }
  return result;
}
