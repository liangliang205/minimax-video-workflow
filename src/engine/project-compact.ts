import {
  existsSync,
  linkSync,
  lstatSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { digestFile, markAssetsPruned, readManifest } from '../storage/asset-manifest.js';
import { isInsideProject, WorkflowError } from '../storage/fs-store.js';
import type { ProjectStore } from './project-store.js';
import { readReleaseRecords } from './script-history.js';
import type { WorkflowState } from './workflow-state.js';

export const compactLevelSchema = z.enum(['l1', 'l2', 'l3']);
export type CompactLevel = z.infer<typeof compactLevelSchema>;

export type CompactActionKind = 'delete' | 'dedupe';
export type CompactCategory =
  | 'rendered_temp'
  | 'duplicate_fonts'
  | 'duplicate_copies'
  | 'draft_masters'
  | 'shot_history'
  | 'audio_history'
  | 'interpolate_history'
  | 'composition_staging'
  | 'current_shots';

export interface CompactAction {
  kind: CompactActionKind;
  category: CompactCategory;
  path: string;
  targetPath?: string;
  bytes: number;
  assetId?: string;
}

export interface CompactCategorySummary {
  category: CompactCategory;
  label: string;
  files: number;
  bytes: number;
}

export interface CompactLevelEstimate {
  level: CompactLevel;
  files: number;
  deduped: number;
  reclaimableBytes: number;
  afterBytes: number;
  categories: CompactCategorySummary[];
}

export interface ProjectCompactResult {
  projectDir: string;
  stage: string;
  level: CompactLevel;
  dryRun: boolean;
  totalBytes: number;
  reclaimableBytes: number;
  reclaimedBytes: number;
  afterBytes: number;
  deletedFiles: number;
  dedupedFiles: number;
  prunedAssets: number;
  skippedFiles: number;
  categories: CompactCategorySummary[];
  levels: Record<CompactLevel, CompactLevelEstimate>;
  samplePaths: string[];
}

export interface ProjectCompactOptions {
  level?: CompactLevel;
  dryRun?: boolean;
  keepShotHistory?: number;
  allowUnreleased?: boolean;
}

const CATEGORY_LABELS: Record<CompactCategory, string> = {
  rendered_temp: '归一化前临时成片',
  duplicate_fonts: '代码镜头重复字体',
  duplicate_copies: '重复成片与素材拷贝',
  draft_masters: '未发布历史成片',
  shot_history: '历史分镜渲染',
  audio_history: '旧轮次配音与音频',
  interpolate_history: '历史补帧缓存',
  composition_staging: '合成暂存副本',
  current_shots: '单镜成片（冷归档）',
};

const FONT_EXTENSIONS = new Set(['.otf', '.ttf', '.woff', '.woff2']);

function toPosixRel(root: string, absPath: string): string {
  return relative(root, absPath).split(sep).join('/');
}

function normalizeRel(value: string | null | undefined): string | null {
  if (!value || typeof value !== 'string') return null;
  const cleaned = value.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.split('/').includes('..')) return null;
  return cleaned;
}

interface ScannedFile {
  rel: string;
  abs: string;
  bytes: number;
  mtimeMs: number;
  inodeKey: string | null;
}

function scanFilesUnder(root: string, subRel = ''): ScannedFile[] {
  const start = subRel ? isInsideProject(root, subRel) : root;
  if (!existsSync(start)) return [];
  const results: ScannedFile[] = [];
  const stack: string[] = [start];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(abs);
      } else if (entry.isFile()) {
        try {
          const info = lstatSync(abs);
          const inodeKey = info.ino ? `${info.dev}:${info.ino}` : null;
          results.push({
            rel: toPosixRel(root, abs),
            abs,
            bytes: info.size,
            mtimeMs: info.mtimeMs,
            inodeKey,
          });
        } catch { /* ignore unreadable transient file */ }
      }
    }
  }
  return results;
}

function uniquePhysicalBytes(files: Iterable<ScannedFile>): number {
  const seen = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (file.inodeKey) {
      if (seen.has(file.inodeKey)) continue;
      seen.add(file.inodeKey);
    }
    total += file.bytes;
  }
  return total;
}

function collectProtectedPaths(root: string, state: WorkflowState | null, level: CompactLevel): Set<string> {
  const keep = new Set<string>();
  const add = (p: string | null | undefined) => {
    const rel = normalizeRel(p);
    if (rel) keep.add(rel);
  };

  // Published releases are ALWAYS protected across every compaction level.
  for (const rec of readReleaseRecords(root)) {
    add(rec.output_path);
    add(rec.archive_path);
  }

  // Final delivered master and active output are ALWAYS protected.
  if (state) {
    add(state.output);
    add(state.master);
    if (state.masterAssetId) {
      const manifest = readManifest(root);
      add(manifest.assets[state.masterAssetId]?.localPath);
    }
    add(state.audio?.mix);
    add(state.audio?.subtitles);
    add(state.audio?.bgm);
    add(state.audio?.dialogue);
    for (const sub of state.audio?.ttsSubtitles ?? []) add(sub);
    for (const anchorPath of Object.values(state.anchors ?? {})) add(anchorPath);
    for (const voicePath of Object.values(state.voices ?? {})) add(voicePath);
    if (state.composition?.entryHtml) add(state.composition.entryHtml);
    if (state.upscale?.outputPath) add(state.upscale.outputPath);
    if (state.interpolation?.master?.completed?.outputPath) add(state.interpolation.master.completed.outputPath);
  }
  if (existsSync(join(root, 'exports/master.mp4'))) add('exports/master.mp4');

  // L1 & L2 preserve all currently selected shots, dialogue/bgm, and active shot enhancements
  // so any individual shot can still be tweaked and re-composed without re-generating the film.
  if (state && level !== 'l3') {
    for (const runtime of Object.values(state.shots ?? {})) {
      add(runtime?.file);
      add(runtime?.vsr);
      add(runtime?.interpolated);
    }
    for (const plan of Object.values(state.shotUpscales ?? {})) {
      add(plan?.completed?.outputPath);
    }
    for (const target of Object.values(state.interpolation?.shots ?? {})) {
      add(target?.completed?.outputPath);
    }
    for (const mat of state.composition?.materials ?? []) add(mat);
  }

  return keep;
}

function inferShotIdFromHistoryRel(rel: string, assetMeta?: Record<string, unknown>): string {
  if (typeof assetMeta?.shotId === 'string' && assetMeta.shotId.trim()) return assetMeta.shotId.trim();
  const base = rel.split('/').pop() ?? rel;
  // Parse attempt number from the right so hyphenated shot IDs (e.g. shot-scene-01-2.mp4, shot-hero-close-1.mp4) group accurately.
  const shotMatch = /^shot-(.+)-(\d+)(?:-[a-z0-9]+)?\.mp4$/i.exec(base);
  if (shotMatch?.[1]) return shotMatch[1];
  const revMatch = /^(.+?)(?:_r\d+|-\d+)\.mp4$/i.exec(base);
  if (revMatch?.[1]) return revMatch[1];
  return base;
}

function buildCompactionPlan(
  root: string,
  state: WorkflowState | null,
  level: CompactLevel,
  keepShotHistory: number,
  allFiles: ScannedFile[],
): CompactAction[] {
  const protectedPaths = collectProtectedPaths(root, state, level);
  const manifest = readManifest(root);
  const assetByPath = new Map<string, string>();
  for (const [id, asset] of Object.entries(manifest.assets)) {
    const rel = normalizeRel(asset.localPath);
    if (rel && !asset.prunedAt) assetByPath.set(rel, id);
  }

  const actions: CompactAction[] = [];
  const plannedPaths = new Set<string>();
  const shaCache = new Map<string, string>();
  const fileSha = (file: ScannedFile): string => {
    let sha = shaCache.get(file.abs);
    if (!sha) {
      sha = digestFile(file.abs).sha256;
      shaCache.set(file.abs, sha);
    }
    return sha;
  };

  const addDelete = (file: ScannedFile, category: CompactCategory) => {
    if (plannedPaths.has(file.rel)) return;
    plannedPaths.add(file.rel);
    actions.push({
      kind: 'delete',
      category,
      path: file.rel,
      bytes: file.bytes,
      assetId: assetByPath.get(file.rel),
    });
  };

  const addDedupe = (dup: ScannedFile, canonical: ScannedFile, category: CompactCategory) => {
    if (plannedPaths.has(dup.rel) || dup.rel === canonical.rel) return;
    if (dup.inodeKey && canonical.inodeKey && dup.inodeKey === canonical.inodeKey) return;
    plannedPaths.add(dup.rel);
    actions.push({
      kind: 'dedupe',
      category,
      path: dup.rel,
      targetPath: canonical.rel,
      bytes: dup.bytes,
    });
  };

  const byRel = new Map(allFiles.map(f => [f.rel, f]));

  // ---------------- L1: Lossless deduplication & unreferenced rendered temp ----------------
  // 1a. exports/master.rendered.mp4 is the pre-loudness intermediate before exports/master.mp4
  const renderedTemp = byRel.get('exports/master.rendered.mp4');
  if (renderedTemp && !protectedPaths.has(renderedTemp.rel) && (byRel.has('exports/master.mp4') || Boolean(state?.master))) {
    addDelete(renderedTemp, 'rendered_temp');
  }

  // 1b. Duplicate font files copied across shots/*/code/assets/fonts/ and composition/assets/fonts/
  const fontFiles = allFiles
    .filter(f => {
      if (f.bytes < 128 * 1024) return false;
      const dot = f.rel.lastIndexOf('.');
      const ext = dot >= 0 ? f.rel.slice(dot).toLowerCase() : '';
      return FONT_EXTENSIONS.has(ext) && (f.rel.startsWith('shots/') || f.rel.startsWith('composition/') || f.rel.startsWith('assets/fonts/'));
    })
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const fontsBySize = new Map<number, ScannedFile[]>();
  for (const f of fontFiles) {
    const list = fontsBySize.get(f.bytes) ?? [];
    list.push(f);
    fontsBySize.set(f.bytes, list);
  }
  for (const group of fontsBySize.values()) {
    if (group.length < 2) continue;
    const byHash = new Map<string, ScannedFile>();
    for (const f of group) {
      const sha = fileSha(f);
      const canonical = byHash.get(sha);
      if (!canonical) byHash.set(sha, f);
      else addDedupe(f, canonical, 'duplicate_fonts');
    }
  }

  // 1c. Never hard-link mutable pointer files (exports/master.mp4) against immutable history archives (exports/history/*.mp4),
  // so subsequent re-renders can never mutate archived history via a shared inode.

  // 1d. For L1 only: hard-link duplicate staging files under composition/assets/ that match assets/
  if (level === 'l1') {
    const assetBySize = new Map<number, ScannedFile[]>();
    for (const f of allFiles) {
      if (!f.rel.startsWith('assets/') || f.bytes < 64 * 1024) continue;
      const list = assetBySize.get(f.bytes) ?? [];
      list.push(f);
      assetBySize.set(f.bytes, list);
    }
    for (const f of allFiles) {
      if (!f.rel.startsWith('composition/assets/') || f.bytes < 64 * 1024 || plannedPaths.has(f.rel)) continue;
      const candidates = assetBySize.get(f.bytes);
      if (!candidates?.length) continue;
      const sha = fileSha(f);
      const match = candidates.find(c => fileSha(c) === sha);
      if (match) addDedupe(f, match, 'duplicate_copies');
    }
  }

  if (level === 'l1') return actions;

  // ---------------- L2: Post-delivery archive compaction (keeps full re-editability) ----------------
  // 2a. Unpublished draft masters in exports/history/
  for (const f of allFiles) {
    if (!f.rel.startsWith('exports/history/')) continue;
    if (protectedPaths.has(f.rel)) continue;
    // Even if L1 planned a dedupe for a non-protected history copy, L2 deletes it cleanly if non-protected.
    if (plannedPaths.has(f.rel)) continue;
    addDelete(f, 'draft_masters');
  }

  // 2b. Unselected historical shot renders in assets/shots/history/
  const shotHistoryGroups = new Map<string, ScannedFile[]>();
  for (const f of allFiles) {
    if (!f.rel.startsWith('assets/shots/history/')) continue;
    if (protectedPaths.has(f.rel)) continue;
    const assetId = assetByPath.get(f.rel);
    const assetMeta = assetId ? manifest.assets[assetId]?.metadata : undefined;
    const shotKey = inferShotIdFromHistoryRel(f.rel, assetMeta);
    const list = shotHistoryGroups.get(shotKey) ?? [];
    list.push(f);
    shotHistoryGroups.set(shotKey, list);
  }
  for (const group of shotHistoryGroups.values()) {
    group.sort((a, b) => b.mtimeMs - a.mtimeMs || b.rel.localeCompare(a.rel));
    for (const f of group.slice(Math.max(0, keepShotHistory))) {
      addDelete(f, 'shot_history');
    }
  }

  // 2c. Old audio rounds (assets/audio/r*/) & superseded audio takes not referenced by state.audio
  const hasStateAudio = Boolean(
    state?.audio?.mix ||
    state?.audio?.bgm ||
    state?.audio?.dialogue ||
    state?.audio?.subtitles,
  );
  for (const f of allFiles) {
    if (!f.rel.startsWith('assets/audio/')) continue;
    if (protectedPaths.has(f.rel)) continue;
    const isOldRoundDir = /^assets\/audio\/r\d+\//.test(f.rel);
    if (isOldRoundDir || (hasStateAudio && /\.(wav|mp3|m4a|flac|ogg|opus)$/i.test(f.rel))) {
      addDelete(f, 'audio_history');
    }
  }

  // 2d. Historical interpolation outputs not currently referenced
  for (const f of allFiles) {
    if (!f.rel.startsWith('assets/interpolate/history/')) continue;
    if (protectedPaths.has(f.rel)) continue;
    addDelete(f, 'interpolate_history');
  }

  // 2e. Rebuildable staging copies in composition/assets/ (excluding fonts already deduped & protected materials)
  for (const f of allFiles) {
    if (!f.rel.startsWith('composition/assets/')) continue;
    if (f.rel.startsWith('composition/assets/fonts/')) continue;
    if (protectedPaths.has(f.rel)) continue;
    addDelete(f, 'composition_staging');
  }

  if (level === 'l2') return actions;

  // ---------------- L3: Cold archive (keep final film, covers, anchors, script/Git, code sources) ----------------
  for (const f of allFiles) {
    if (protectedPaths.has(f.rel) || plannedPaths.has(f.rel)) continue;
    if (f.rel.startsWith('assets/shots/') && /\.(mp4|mov|webm|mkv)$/i.test(f.rel)) {
      addDelete(f, 'current_shots');
    } else if (f.rel.startsWith('composition/assets/') && !f.rel.startsWith('composition/assets/fonts/')) {
      addDelete(f, 'composition_staging');
    }
  }

  return actions;
}

function summarizePlan(totalBytes: number, actions: CompactAction[], allFiles: ScannedFile[]) {
  // Compute accurate physical reclaimable bytes without double counting hard links.
  const byRel = new Map(allFiles.map(f => [f.rel, f]));
  const deletedInodes = new Map<string, number>();
  const totalByInode = new Map<string, number>();
  for (const f of allFiles) {
    if (f.inodeKey) totalByInode.set(f.inodeKey, (totalByInode.get(f.inodeKey) ?? 0) + 1);
  }
  const catMap = new Map<CompactCategory, CompactCategorySummary>();
  let reclaimable = 0;
  let deleteCount = 0;
  let dedupeCount = 0;

  for (const action of actions) {
    const file = byRel.get(action.path);
    let savedBytes = action.bytes;
    if (action.kind === 'delete' && file?.inodeKey) {
      const seenDeleted = (deletedInodes.get(file.inodeKey) ?? 0) + 1;
      deletedInodes.set(file.inodeKey, seenDeleted);
      // Only reclaim physical blocks when every link to that inode is deleted.
      if (seenDeleted < (totalByInode.get(file.inodeKey) ?? 1)) savedBytes = 0;
    }
    reclaimable += savedBytes;
    if (action.kind === 'delete') deleteCount++;
    else dedupeCount++;
    const entry = catMap.get(action.category) ?? {
      category: action.category,
      label: CATEGORY_LABELS[action.category],
      files: 0,
      bytes: 0,
    };
    entry.files++;
    entry.bytes += savedBytes;
    catMap.set(action.category, entry);
  }

  const categories = [...catMap.values()].sort((a, b) => b.bytes - a.bytes);
  return {
    reclaimableBytes: reclaimable,
    afterBytes: Math.max(0, totalBytes - reclaimable),
    deleteCount,
    dedupeCount,
    categories,
  };
}

function removeEmptyParentDirs(root: string, parents: Iterable<string>) {
  const stopDirs = new Set([
    root,
    join(root, 'assets'),
    join(root, 'exports'),
    join(root, 'composition'),
    join(root, 'shots'),
  ]);
  const sorted = [...new Set(parents)].sort((a, b) => b.length - a.length);
  for (const start of sorted) {
    let cur = start;
    while (cur && !stopDirs.has(cur) && cur.startsWith(root + sep)) {
      try {
        rmdirSync(cur);
      } catch {
        break;
      }
      cur = dirname(cur);
    }
  }
}

function replaceWithHardLink(dupAbs: string, canonAbs: string): boolean {
  const suffix = process.pid + '-' + Date.now();
  const tmpAbs = dupAbs + '.dedup-' + suffix + '.tmp';
  const bakAbs = dupAbs + '.dedup-' + suffix + '.bak';
  try {
    rmSync(tmpAbs, { force: true });
    linkSync(canonAbs, tmpAbs);
    try {
      renameSync(tmpAbs, dupAbs);
      return true;
    } catch {
      // Windows NTFS can reject rename over an existing file; move original to backup first so any failure rolls back safely.
      renameSync(dupAbs, bakAbs);
      try {
        renameSync(tmpAbs, dupAbs);
        rmSync(bakAbs, { force: true });
        return true;
      } catch {
        try { renameSync(bakAbs, dupAbs); } catch { /* best-effort rollback */ }
        rmSync(tmpAbs, { force: true });
        return false;
      }
    }
  } catch {
    rmSync(tmpAbs, { force: true });
    return false;
  }
}

export function compactProject(
  store: ProjectStore,
  state: WorkflowState | null,
  options: ProjectCompactOptions = {},
): ProjectCompactResult {
  const level: CompactLevel = options.level ?? 'l2';
  const dryRun = options.dryRun !== false;
  const keepShotHistory = Math.max(0, Math.min(20, Math.floor(options.keepShotHistory ?? 0)));

  if (!dryRun && level !== 'l1' && state?.stage !== 'released' && !options.allowUnreleased) {
    throw new WorkflowError(
      'COMPACT_NOT_RELEASED',
      `项目当前处于 ${state?.stage ?? 'unknown'} 阶段，尚未交付。L2/L3 清理仅建议在交付后执行（如需强制执行请传 allowUnreleased: true，或先使用 dryRun: true 预演）。`,
    );
  }

  const allFiles = scanFilesUnder(store.root);
  const totalBytes = uniquePhysicalBytes(allFiles);

  const levels = {} as Record<CompactLevel, CompactLevelEstimate>;
  let selectedActions: CompactAction[] = [];
  let selectedSummary = summarizePlan(totalBytes, [], allFiles);

  for (const lv of ['l1', 'l2', 'l3'] as const) {
    const plan = buildCompactionPlan(store.root, state, lv, keepShotHistory, allFiles);
    const sum = summarizePlan(totalBytes, plan, allFiles);
    levels[lv] = {
      level: lv,
      files: sum.deleteCount,
      deduped: sum.dedupeCount,
      reclaimableBytes: sum.reclaimableBytes,
      afterBytes: sum.afterBytes,
      categories: sum.categories,
    };
    if (lv === level) {
      selectedActions = plan;
      selectedSummary = sum;
    }
  }

  if (dryRun) {
    return {
      projectDir: store.root,
      stage: state?.stage ?? 'unknown',
      level,
      dryRun: true,
      totalBytes,
      reclaimableBytes: selectedSummary.reclaimableBytes,
      reclaimedBytes: 0,
      afterBytes: selectedSummary.afterBytes,
      deletedFiles: selectedSummary.deleteCount,
      dedupedFiles: selectedSummary.dedupeCount,
      prunedAssets: selectedActions.filter(a => a.kind === 'delete' && a.assetId).length,
      skippedFiles: 0,
      categories: selectedSummary.categories,
      levels,
      samplePaths: selectedActions.slice(0, 20).map(a => a.path),
    };
  }

  let deletedFiles = 0;
  let dedupedFiles = 0;
  let skippedFiles = 0;
  const prunedAssetIds: string[] = [];
  const touchedParents = new Set<string>();

  for (const action of selectedActions) {
    let abs: string;
    try { abs = isInsideProject(store.root, action.path); } catch { skippedFiles++; continue; }
    if (!existsSync(abs)) { skippedFiles++; continue; }
    if (action.kind === 'delete') {
      try {
        rmSync(abs, { force: true });
        deletedFiles++;
        touchedParents.add(dirname(abs));
        if (action.assetId) prunedAssetIds.push(action.assetId);
      } catch {
        skippedFiles++;
      }
    } else if (action.kind === 'dedupe' && action.targetPath) {
      let canonAbs: string;
      try { canonAbs = isInsideProject(store.root, action.targetPath); } catch { skippedFiles++; continue; }
      if (!existsSync(canonAbs)) { skippedFiles++; continue; }
      if (replaceWithHardLink(abs, canonAbs)) dedupedFiles++;
      else skippedFiles++;
    }
  }

  removeEmptyParentDirs(store.root, touchedParents);
  const prunedAssets = prunedAssetIds.length
    ? markAssetsPruned(store.root, prunedAssetIds, level).length
    : 0;

  const afterFiles = scanFilesUnder(store.root);
  const afterBytes = uniquePhysicalBytes(afterFiles);
  const reclaimedBytes = Math.max(0, totalBytes - afterBytes);

  return {
    projectDir: store.root,
    stage: state?.stage ?? 'unknown',
    level,
    dryRun: false,
    totalBytes,
    reclaimableBytes: selectedSummary.reclaimableBytes,
    reclaimedBytes,
    afterBytes,
    deletedFiles,
    dedupedFiles,
    prunedAssets,
    skippedFiles,
    categories: selectedSummary.categories,
    levels,
    samplePaths: selectedActions.slice(0, 20).map(a => a.path),
  };
}

/**
 * Rolling draft retention called right after `renderMaster()`:
 * keeps the latest `keepUnpublished` unpublished draft masters in `exports/history/`
 * while protecting every published release (`releases.json`) and the current `masterAssetId`.
 */
export function pruneRollingDraftMasters(
  store: ProjectStore,
  state: WorkflowState,
  keepUnpublished = 2,
): { files: number; bytes: number; assets: number } {
  const historyFiles = scanFilesUnder(store.root, 'exports/history')
    .filter(f => /^exports\/history\/master-r\d+(?:-\d+)?\.mp4$/i.test(f.rel));
  if (historyFiles.length <= keepUnpublished) return { files: 0, bytes: 0, assets: 0 };

  const protectedPaths = new Set<string>();
  for (const rec of readReleaseRecords(store.root)) {
    const out = normalizeRel(rec.output_path);
    const arc = normalizeRel(rec.archive_path);
    if (out) protectedPaths.add(out);
    if (arc) protectedPaths.add(arc);
  }
  const manifest = readManifest(store.root);
  if (state.masterAssetId) {
    const cur = normalizeRel(manifest.assets[state.masterAssetId]?.localPath);
    if (cur) protectedPaths.add(cur);
  }
  const stateMaster = normalizeRel(state.master);
  const stateOutput = normalizeRel(state.output);
  if (stateMaster) protectedPaths.add(stateMaster);
  if (stateOutput) protectedPaths.add(stateOutput);

  const assetByPath = new Map<string, string>();
  for (const [id, asset] of Object.entries(manifest.assets)) {
    const rel = normalizeRel(asset.localPath);
    if (rel && !asset.prunedAt) assetByPath.set(rel, id);
  }

  const unpublished = historyFiles
    .filter(f => !protectedPaths.has(f.rel))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.rel.localeCompare(a.rel));

  const victims = unpublished.slice(Math.max(0, keepUnpublished));
  let files = 0;
  let bytes = 0;
  const prunedIds: string[] = [];
  for (const victim of victims) {
    try {
      const info = statSync(victim.abs);
      rmSync(victim.abs, { force: true });
      files++;
      bytes += info.size;
      const assetId = assetByPath.get(victim.rel);
      if (assetId) prunedIds.push(assetId);
    } catch { /* ignore */ }
  }
  const assets = prunedIds.length ? markAssetsPruned(store.root, prunedIds, 'rolling').length : 0;
  return { files, bytes, assets };
}
