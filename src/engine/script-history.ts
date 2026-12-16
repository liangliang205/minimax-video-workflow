import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parse } from 'yaml';
import { scriptSchema, totalDurationSec, type Script, type Shot } from '../schemas/script.js';
import type { Project } from '../schemas/project.js';
import { renderMarkdown } from '../init-stage/doc-renderer.js';
import { unifiedDiff } from '../init-stage/dirty-check.js';
import { sha256, WorkflowError } from '../storage/fs-store.js';
import { gitDiffNames, gitHead, gitIsRepository, gitListFileHistory, gitShowFile, safeGitCommit } from '../storage/git.js';
import { fileSha256 } from '../minimax/http-client.js';
import type { ProjectStore } from './project-store.js';
import type { WorkflowState } from './workflow-state.js';

export const SCRIPT_YAML = 'script.yaml';
export const SCRIPT_MD = 'script.md';
export const RELEASE_LOG = 'ledger/releases.jsonl';
export const RESTORE_LOG = 'ledger/script-restores.json';
export const RELEASES_DIR = 'releases';
export const RESTORE_PLAN_TTL_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).filter(key => obj[key] !== undefined).sort()
      .map(key => JSON.stringify(key) + ':' + canonicalJson(obj[key])).join(',') + '}';
  }
  return JSON.stringify(value === undefined ? null : value);
}

export function parseScriptText(raw: string): { script?: Script; error?: string } {
  try {
    const script = scriptSchema.parse(parse(raw));
    return { script };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: message.slice(0, 500) };
  }
}

export function readStateSafe(store: ProjectStore): WorkflowState | null {
  try { return store.state(); } catch { return null; }
}

export function readProjectSafe(store: ProjectStore): Project | null {
  try { return store.project(); } catch { return null; }
}

function readProjectForRender(store: ProjectStore): Project | null {
  return readProjectSafe(store);
}

export function renderHistoricalMarkdown(script: Script | undefined, project: Project | null): string | null {
  if (!script || !project) return null;
  try { return renderMarkdown(script, project); } catch { return null; }
}

function shortenError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 400 ? message.slice(0, 400) + '...' : message;
}

// ---------------------------------------------------------------------------
// Restore commit metadata
// ---------------------------------------------------------------------------

export interface RestoreSourceInfo {
  revision: number | null;
  commit?: string;
  planId?: string;
  note?: string;
}

export function parseRestoreMetadata(subject: string, body: string): RestoreSourceInfo | undefined {
  const head = /^Restore script V(\d+) as V(\d+)/i.exec(subject);
  const fromLine = /MVW-Restore-From:\s*([0-9a-f]{7,64})/i.exec(body);
  const revLine = /MVW-Restore-Revision:\s*(\d+)/i.exec(body);
  const planLine = /MVW-Restore-Plan:\s*([0-9a-zA-Z-]+)/i.exec(body);
  const noteLine = /MVW-Restore-Note:\s*(.+)/i.exec(body);
  if (!head && !fromLine && !revLine) return undefined;
  const revision = head ? Number(head[1]) : revLine ? Number(revLine[1]) : null;
  return {
    revision: Number.isFinite(revision) ? revision : null,
    ...(fromLine ? { commit: fromLine[1]!.toLowerCase() } : {}),
    ...(planLine ? { planId: planLine[1] } : {}),
    ...(noteLine ? { note: noteLine[1]!.trim() } : {}),
  };
}

// ---------------------------------------------------------------------------
// Release records
// ---------------------------------------------------------------------------

export interface ReleaseRecord {
  schema_version: 1;
  release_id: string;
  revision: number | null;
  script_commit: string | null;
  script_sha256: string | null;
  output_path: string | null;
  archive_path: string | null;
  sha256: string | null;
  bytes: number | null;
  published_at: string | null;
  recorded_at: string;
  source: 'release' | 'restore-backfill' | 'restore-archive';
  trim?: Record<string, { in: number; out: number }>;
  asset_ids?: string[];
}

export interface PublishedReleaseSummary {
  present: boolean;
  known: boolean;
  revision: number | null;
  commit: string | null;
  shortCommit: string | null;
  outputPath: string | null;
  archivePath: string | null;
  sha256: string | null;
  bytes: number | null;
  publishedAt: string | null;
  source: string | null;
  hint: string;
}

export function readReleaseRecords(root: string): ReleaseRecord[] {
  const path = join(root, RELEASE_LOG);
  if (!existsSync(path)) return [];
  const records: ReleaseRecord[] = [];
  let raw = '';
  try { raw = readFileSync(path, 'utf8'); } catch { return []; }
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as ReleaseRecord;
      if (parsed && typeof parsed === 'object' && typeof parsed.release_id === 'string') records.push(parsed);
    } catch { /* ignore malformed line, keep other records readable */ }
  }
  return records;
}

export function serializeReleaseRecords(records: ReleaseRecord[]): string {
  return records.map(record => JSON.stringify(record)).join('\n') + (records.length ? '\n' : '');
}

export function latestReleaseSummary(store: ProjectStore, state: WorkflowState | null): PublishedReleaseSummary {
  const records = readReleaseRecords(store.root);
  const latest = records.length ? records[records.length - 1]! : null;
  const legacyReleased = Boolean(state && state.stage === 'released');
  if (!latest) {
    if (legacyReleased) {
      return {
        present: true, known: false, revision: null, commit: null, shortCommit: null,
        outputPath: state?.output ?? state?.master ?? null, archivePath: null, sha256: null, bytes: null,
        publishedAt: null, source: null, hint: '已有成片 · 对应版本待核实',
      };
    }
    return {
      present: false, known: false, revision: null, commit: null, shortCommit: null,
      outputPath: null, archivePath: null, sha256: null, bytes: null, publishedAt: null, source: null, hint: '尚未发布',
    };
  }
  const known = latest.revision != null && Boolean(latest.script_sha256 || latest.script_commit);
  return {
    present: true, known,
    revision: latest.revision ?? null,
    commit: latest.script_commit ?? null,
    shortCommit: latest.script_commit ? latest.script_commit.slice(0, 7) : null,
    outputPath: latest.output_path ?? null,
    archivePath: latest.archive_path ?? null,
    sha256: latest.sha256 ?? null,
    bytes: latest.bytes ?? null,
    publishedAt: latest.published_at ?? null,
    source: latest.source ?? null,
    hint: known ? '已发布 V' + latest.revision : '已有成片 · 对应版本待核实',
  };
}

function trimRanges(state: WorkflowState, script: Script | undefined): Record<string, { in: number; out: number }> {
  const trim: Record<string, { in: number; out: number }> = {};
  if (!script) return trim;
  for (const shot of script.shots) {
    const range = state.shots[shot.shot_id]?.range;
    if (range) trim[shot.shot_id] = { in: range.in, out: range.out };
  }
  return trim;
}

function collectAssetIds(state: WorkflowState): string[] {
  const ids = new Set<string>();
  const add = (value: string | undefined) => { if (value) ids.add(value); };
  add(state.masterAssetId);
  add(state.upscale?.assetId);
  for (const plan of Object.values(state.shotUpscales ?? {})) add(plan.completed?.assetId);
  return [...ids];
}

function findScriptCommit(root: string, scriptSha: string | null, revision: number | null): string | null {
  if (!gitIsRepository(root)) return null;
  try {
    for (const commit of gitListFileHistory(root, SCRIPT_YAML)) {
      const raw = gitShowFile(root, commit.commit, SCRIPT_YAML);
      if (raw === null) continue;
      if (scriptSha && sha256(raw) === scriptSha) return commit.commit;
      if (!scriptSha && revision != null) {
        const parsed = parseScriptText(raw);
        if (parsed.script?.revision === revision) return commit.commit;
      }
    }
  } catch { /* best effort */ }
  return null;
}

export interface EnsureReleaseOptions {
  source: 'release' | 'restore-backfill' | 'restore-archive';
  publishedAt?: string | null;
  /** Restore reuses or repairs this exact record instead of creating a record for the current working draft. */
  existingRecord?: ReleaseRecord | null;
}

export interface EnsureReleaseResult {
  record: ReleaseRecord;
  records: ReleaseRecord[];
  changed: boolean;
  createdArchive: boolean;
}

function archivePathFor(revision: number | null, commit: string | null, outputRel: string): string {
  return RELEASES_DIR + '/v' + (revision ?? 0) + '-' + (commit ? commit.slice(0, 8) : 'unknown') + '/' + basename(outputRel);
}

async function verifyArchiveFile(store: ProjectStore, archiveRel: string | null | undefined, expectedSha: string | null | undefined): Promise<boolean> {
  if (!archiveRel || !expectedSha) return false;
  try {
    const abs = store.path(archiveRel);
    if (!existsSync(abs) || !statSync(abs).isFile()) return false;
    return (await fileSha256(abs)) === expectedSha;
  } catch { return false; }
}

async function copyVerified(store: ProjectStore, sourceRel: string, targetRel: string, expectedSha: string): Promise<void> {
  const sourceAbs = store.path(sourceRel);
  const targetAbs = store.path(targetRel);
  mkdirSync(dirname(targetAbs), { recursive: true });
  const tmp = targetAbs + '.' + randomUUID() + '.tmp';
  try {
    copyFileSync(sourceAbs, tmp);
    const copied = await fileSha256(tmp);
    if (copied !== expectedSha) throw new WorkflowError('RESTORE_ARCHIVE_FAILED', '归档文件哈希校验失败：' + targetRel);
    if (existsSync(targetAbs)) {
      const existing = await fileSha256(targetAbs);
      if (existing === expectedSha) { rmSync(tmp, { force: true }); return; }
      throw new WorkflowError('RESTORE_ARCHIVE_FAILED', '归档目标已存在且内容不同：' + targetRel);
    }
    renameSync(tmp, targetAbs);
  } catch (error) {
    rmSync(tmp, { force: true });
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError('RESTORE_ARCHIVE_FAILED', '无法归档已发布成片（可能是磁盘空间或权限问题）：' + shortenError(error));
  }
}

/**
 * Verify or create an immutable archive of the delivered master and produce/update the release record.
 * Never changes the working state; the caller decides how to persist the returned release log.
 */
export async function ensurePublishedRelease(
  store: ProjectStore, state: WorkflowState, _project: Project | null, script: Script | undefined, options: EnsureReleaseOptions,
): Promise<EnsureReleaseResult> {
  const outputRel = options.existingRecord?.output_path ?? state.output ?? state.master;
  if (!outputRel) throw new WorkflowError('RESTORE_ARCHIVE_FAILED', '没有可归档的已发布成片路径');
  const outputAbs = store.path(outputRel);
  if (!existsSync(outputAbs) || !statSync(outputAbs).isFile()) {
    throw new WorkflowError('RESTORE_ARCHIVE_FAILED', '已发布成片文件缺失：' + outputRel);
  }
  const outputSha = await fileSha256(outputAbs);
  const bytes = statSync(outputAbs).size;
  const records = readReleaseRecords(store.root);
  const scriptRaw = existsSync(store.path(SCRIPT_YAML)) ? readFileSync(store.path(SCRIPT_YAML), 'utf8') : null;
  const scriptSha = scriptRaw ? sha256(scriptRaw) : state.scriptSha256 ?? null;
  const revision = script?.revision ?? state.revision ?? null;
  const scriptCommit = findScriptCommit(store.root, scriptSha, revision);

  const existing = options.existingRecord
    ? [...records].reverse().find(record => record.release_id === options.existingRecord!.release_id) ?? options.existingRecord
    : [...records].reverse().find(record => (
      (scriptSha && record.script_sha256 === scriptSha) ||
      (revision != null && record.revision === revision && record.output_path === outputRel && record.sha256 === outputSha)
    ));

  if (existing) {
    if (await verifyArchiveFile(store, existing.archive_path, existing.sha256)) {
      return { record: existing, records, changed: false, createdArchive: false };
    }
    if (existing.sha256 !== outputSha) {
      throw new WorkflowError('RESTORE_ARCHIVE_FAILED', '已发布成片文件哈希与发布记录不一致：' + outputRel);
    }
    let archiveRel = existing.archive_path || archivePathFor(existing.revision ?? revision, existing.script_commit ?? scriptCommit, outputRel);
    if (existsSync(store.path(archiveRel))) {
      const hashed = await fileSha256(store.path(archiveRel));
      if (hashed !== outputSha) archiveRel = archiveRel.replace(/(\.[^./]+)?$/, '-' + outputSha.slice(0, 8) + '$1');
    }
    await copyVerified(store, outputRel, archiveRel, outputSha);
    const updated: ReleaseRecord = { ...existing, archive_path: archiveRel };
    const next = records.map(record => record.release_id === updated.release_id ? updated : record);
    return { record: updated, records: next, changed: true, createdArchive: true };
  }

  const releaseId = 'rel-' + (revision ?? 0) + '-' + (scriptSha ? scriptSha.slice(0, 8) : 'nohash') + '-' + outputSha.slice(0, 10);
  let archiveRel = archivePathFor(revision, scriptCommit, outputRel);
  if (existsSync(store.path(archiveRel))) {
    const hashed = await fileSha256(store.path(archiveRel));
    if (hashed !== outputSha) archiveRel = archiveRel.replace(/(\.[^./]+)?$/, '-' + outputSha.slice(0, 8) + '$1');
  }
  await copyVerified(store, outputRel, archiveRel, outputSha);
  const record: ReleaseRecord = {
    schema_version: 1,
    release_id: releaseId,
    revision,
    script_commit: scriptCommit,
    script_sha256: scriptSha,
    output_path: outputRel,
    archive_path: archiveRel,
    sha256: outputSha,
    bytes,
    published_at: options.source === 'release' ? (options.publishedAt ?? new Date().toISOString()) : null,
    recorded_at: new Date().toISOString(),
    source: options.source,
    trim: trimRanges(state, script),
    asset_ids: collectAssetIds(state),
  };
  return { record, records: [...records, record], changed: true, createdArchive: true };
}

// ---------------------------------------------------------------------------
// Structural diff
// ---------------------------------------------------------------------------

export interface InlineToken { text: string; changed: boolean }
export interface FieldDiff {
  key: string;
  label: string;
  before: string;
  after: string;
  change: 'modified' | 'added' | 'removed' | 'unchanged';
  inline?: { before: InlineToken[]; after: InlineToken[] };
}
export interface AnchorDiffItem {
  id: string;
  name: string;
  kind: string;
  change: 'added' | 'removed' | 'modified';
  fields: FieldDiff[];
  referencedBy: string[];
  summary: string;
}
export interface ExclusionDiffItem {
  id: string;
  change: 'added' | 'removed' | 'modified';
  fields: FieldDiff[];
}
export interface ShotDiffItem {
  shotId: string;
  indexBefore: number | null;
  indexAfter: number | null;
  change: 'added' | 'removed' | 'modified' | 'moved' | 'moved-modified' | 'unchanged';
  moved: boolean;
  modified: boolean;
  engineBefore?: string;
  engineAfter?: string;
  titleBefore?: string;
  titleAfter?: string;
  summary: string;
  fields: FieldDiff[];
  unchangedFields: string[];
}
export interface PostDiffGroup {
  key: string;
  label: string;
  fields: FieldDiff[];
}
export interface DiffStats {
  shotsBefore: number;
  shotsAfter: number;
  durationBefore: number;
  durationAfter: number;
  modified: number;
  added: number;
  removed: number;
  moved: number;
}
export interface ScriptDiffAnalysis {
  comparable: boolean;
  stats: DiffStats;
  overview: { fields: FieldDiff[] };
  anchors: { items: AnchorDiffItem[]; exclusions: ExclusionDiffItem[] };
  shots: { items: ShotDiffItem[]; orderBefore: string[]; orderAfter: string[] };
  post: PostDiffGroup[];
  metadata: { fields: FieldDiff[] };
}

export interface RelatedFile {
  path: string;
  category: 'code' | 'composition' | 'other';
  kind: string;
  shotId?: string;
}
export interface VersionMeta {
  commit: string;
  shortCommit: string;
  revision: number | null;
  committedAt: string;
  author: string;
  subject: string;
  body: string;
  summary: string;
  restoredFrom?: RestoreSourceInfo;
}
export interface ScriptDiffResult {
  ok: true;
  from: VersionMeta;
  to: VersionMeta;
  comparable: boolean;
  notes: string[];
  stats: DiffStats;
  overview: { fields: FieldDiff[] };
  anchors: { items: AnchorDiffItem[]; exclusions: ExclusionDiffItem[] };
  shots: { items: ShotDiffItem[]; orderBefore: string[]; orderAfter: string[] };
  post: PostDiffGroup[];
  metadata: { fields: FieldDiff[] };
  relatedFiles: RelatedFile[];
  relatedNote: string;
  textDiff: string;
  yamlDiff: string;
  text: { before: string; after: string; sourceBefore: string; sourceAfter: string };
}

const FIELD_LABELS: Record<string, string> = {
  title: '标题', genre: '类型', style_bible: '风格设定', audio_strategy: '声音策略', target_duration_sec: '目标时长',
  duration_tolerance_sec: '时长容差', pacing_note: '节奏说明', constraints: '约束',
  revision: '修订号', schema_version: '结构版本', project_id: '项目 ID', source: '来源',
  init_mode: '来源模式', author_model: '作者模型', brief_path: '原始需求路径', brief_sha256: '原始需求哈希',
  verbatim_coverage: '逐字覆盖', canonical_text: '原始正文', clarifications: '澄清记录', notes: '备注',
  shot_id: '镜头编号', scene_group: '场次', source_excerpt: '原稿摘录', dramatic_intent: '戏剧意图', engine: '引擎',
  video_route: '视频路线', code_video_spec: '代码镜头参数', anchor_refs: '参考锚点', continuity: '衔接关系',
  timing: '时间', audio: '声音', beats: '节拍', acceptance: '验收条件',
  mode: '方式', model_override: '模型', resolution_override: '分辨率', ratio: '画幅', generate_audio: '生成音频',
  use_context_ir: '上下文参考', first_frame: '首帧', last_frame: '尾帧', r2va_refs: '参考素材',
  reference_image: '参考图片', reference_video: '参考视频', reference_audio: '参考音频',
  visual_type: '画面类型', data_payload: '数据内容', registry_hints: '组件提示',
  from_shot_id: '衔接来源', transition_note: '转场说明',
  duration_sec: '时长（秒）', speech_sec: '台词时长', action_pause_sec: '动作停顿', rationale: '依据', budget_source: '预算来源',
  speaker_voice_anchor_id: '旁白音色', forbid_bgm_in_generation: '禁止生成配乐', require_native_audio: '需要原生音频',
  beat_id: '节拍编号', camera: '机位', start_state: '起始状态', action: '动作', dialogue: '台词', end_state: '结束状态',
  start_sec: '开始时间', end_sec: '结束时间', speaker: '说话人', text: '台词文本', speech_text: '朗读文本', role: '角色',
  delivery: '表演提示',
  anchor_id: '标识', name: '名称', kind: '类型', description: '描述', parent_anchor_id: '上级锚点',
  variant_label: '变体', required_for_generation: '需要生成', voice_spec: '音色',
  voice_id: '音色 ID', speed: '语速', emotion: '情绪', clone_sample_note: '克隆样本说明', locale: '语言',
  subject: '对象', reason: '原因', handled_by: '处理方式', merged_into_anchor_id: '合并至锚点',
  entities: '角色与场景', exclusions: '排除项',
  post_production: '后期', subtitles: '字幕', enabled: '启用', style_theme: '字幕样式', safe_area: '安全区',
  audio_tracks: '配音与音乐', track_id: '音轨编号', caption: '配乐描述', lyrics: '歌词', is_instrumental: '纯音乐', cues: '音效节点',
  overlay_id: '浮层编号', overlay_kind: '浮层类型', shot_ref: '所属镜头', content: '内容', offset_sec: '偏移', style_note: '样式说明',
  between: '衔接位置', note: '说明',
  master: '交付与剪辑', loudness_target_lufs: '目标响度', transition_strategy: '转场策略',
  opening_note: '开场说明', closing_note: '结尾说明',
};

function labelFor(key: string): string { return FIELD_LABELS[key] ?? key; }

function primitiveText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

interface LeafPair { key: string; label: string; value: string }

function flattenValue(prefix: string, label: string, value: unknown, out: LeafPair[]): void {
  if (value === undefined) return;
  if (value === null || typeof value !== 'object') {
    out.push({ key: prefix || 'value', label: label || '值', value: primitiveText(value) });
    return;
  }
  if (Array.isArray(value)) {
    if (!value.length) { out.push({ key: prefix || 'value', label: label || '值', value: '（无）' }); return; }
    const hasObjects = value.some(item => item !== null && typeof item === 'object' && !Array.isArray(item));
    if (!hasObjects) {
      out.push({ key: prefix || 'value', label: label || '值', value: value.map(primitiveText).join('、') });
      return;
    }
    value.forEach((item, index) => {
      const itemPrefix = prefix ? prefix + '.' + index : String(index);
      const itemLabel = label ? label + ' ' + (index + 1) : String(index + 1);
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) flattenValue(itemPrefix, itemLabel, item, out);
      else out.push({ key: itemPrefix, label: itemLabel, value: primitiveText(item) });
    });
    return;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(key => obj[key] !== undefined);
  if (!keys.length) { out.push({ key: prefix || 'value', label: label || '值', value: '（无）' }); return; }
  for (const key of keys) {
    const nextPrefix = prefix ? prefix + '.' + key : key;
    const nextLabel = label ? label + ' · ' + labelFor(key) : labelFor(key);
    if (key === 'data_payload') {
      out.push({ key: nextPrefix, label: nextLabel, value: primitiveText(obj[key]) });
      continue;
    }
    flattenValue(nextPrefix, nextLabel, obj[key], out);
  }
}

function tokenizeText(text: string): string[] {
  return text.match(/[\u4e00-\u9fff]|[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_\u4e00-\u9fff]/g) ?? [];
}

function pushToken(list: InlineToken[], token: InlineToken): void {
  const last = list[list.length - 1];
  if (last && last.changed === token.changed) last.text += token.text;
  else list.push({ ...token });
}

function prefixSuffixInline(before: string, after: string): { before: InlineToken[]; after: InlineToken[] } | undefined {
  const a = Array.from(before);
  const b = Array.from(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const beforeTokens: InlineToken[] = [];
  const afterTokens: InlineToken[] = [];
  const beforeHead = a.slice(0, prefix).join('');
  const beforeMid = a.slice(prefix, a.length - suffix).join('');
  const beforeTail = suffix ? a.slice(a.length - suffix).join('') : '';
  const afterHead = b.slice(0, prefix).join('');
  const afterMid = b.slice(prefix, b.length - suffix).join('');
  const afterTail = suffix ? b.slice(b.length - suffix).join('') : '';
  if (beforeHead) { beforeTokens.push({ text: beforeHead, changed: false }); afterTokens.push({ text: afterHead, changed: false }); }
  if (beforeMid || afterMid) {
    if (beforeMid) beforeTokens.push({ text: beforeMid, changed: true });
    if (afterMid) afterTokens.push({ text: afterMid, changed: true });
  }
  if (beforeTail) { beforeTokens.push({ text: beforeTail, changed: false }); afterTokens.push({ text: afterTail, changed: false }); }
  return beforeTokens.length || afterTokens.length ? { before: beforeTokens, after: afterTokens } : undefined;
}

export function inlineDiff(before: string, after: string): { before: InlineToken[]; after: InlineToken[] } | undefined {
  if (!before || !after || before === after) return undefined;
  if (before.includes('\n') || after.includes('\n') || before.length > 500 || after.length > 500) return undefined;
  const a = tokenizeText(before);
  const b = tokenizeText(after);
  if (a.length > 350 || b.length > 350 || a.length * b.length > 90000) return prefixSuffixInline(before, after);
  const n = a.length;
  const m = b.length;
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const beforeTokens: InlineToken[] = [];
  const afterTokens: InlineToken[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pushToken(beforeTokens, { text: a[i]!, changed: false });
      pushToken(afterTokens, { text: b[j]!, changed: false });
      i++; j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      pushToken(beforeTokens, { text: a[i]!, changed: true });
      i++;
    } else {
      pushToken(afterTokens, { text: b[j]!, changed: true });
      j++;
    }
  }
  while (i < n) pushToken(beforeTokens, { text: a[i++]!, changed: true });
  while (j < m) pushToken(afterTokens, { text: b[j++]!, changed: true });
  return { before: beforeTokens, after: afterTokens };
}

function compareLeaves(before: LeafPair[], after: LeafPair[], includeUnchanged: boolean): FieldDiff[] {
  const beforeMap = new Map(before.map(item => [item.key, item]));
  const afterMap = new Map(after.map(item => [item.key, item]));
  const keys: string[] = [];
  for (const item of before) if (!keys.includes(item.key)) keys.push(item.key);
  for (const item of after) if (!keys.includes(item.key)) keys.push(item.key);
  const result: FieldDiff[] = [];
  for (const key of keys) {
    const a = beforeMap.get(key);
    const b = afterMap.get(key);
    if (a && b && a.value === b.value) {
      if (includeUnchanged) result.push({ key, label: b.label || a.label, before: a.value, after: b.value, change: 'unchanged' });
      continue;
    }
    if (a && b) {
      const field: FieldDiff = { key, label: b.label || a.label, before: a.value, after: b.value, change: 'modified' };
      if (a.value && b.value) {
        const inline = inlineDiff(a.value, b.value);
        if (inline) field.inline = inline;
      }
      result.push(field);
    } else if (b) {
      result.push({ key, label: b.label, before: '', after: b.value, change: 'added' });
    } else if (a) {
      result.push({ key, label: a.label, before: a.value, after: '', change: 'removed' });
    }
  }
  return result;
}

function compareValues(beforeVal: unknown, afterVal: unknown, baseLabel: string, includeUnchanged = false): FieldDiff[] {
  const beforeLeaves: LeafPair[] = [];
  const afterLeaves: LeafPair[] = [];
  flattenValue('', baseLabel, beforeVal === undefined ? {} : beforeVal, beforeLeaves);
  flattenValue('', baseLabel, afterVal === undefined ? {} : afterVal, afterLeaves);
  return compareLeaves(beforeLeaves, afterLeaves, includeUnchanged);
}

function lcsIds(a: string[], b: string[]): Set<string> {
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const common = new Set<string>();
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { common.add(a[i]!); i++; j++; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return common;
}

function anchorReferences(script: Script | undefined, anchorId: string): string[] {
  if (!script) return [];
  const ids: string[] = [];
  for (const shot of script.shots) {
    let hit = shot.anchor_refs.includes(anchorId);
    if (!hit && shot.video_route) {
      if (shot.video_route.first_frame === anchorId || shot.video_route.last_frame === anchorId) hit = true;
    }
    if (!hit && shot.audio.speaker_voice_anchor_id === anchorId) hit = true;
    if (!hit) {
      for (const beat of shot.beats) {
        if (beat.dialogue.some(line => line.speaker_anchor_id === anchorId)) { hit = true; break; }
      }
    }
    if (hit) ids.push(shot.shot_id);
  }
  return ids;
}

const ANCHOR_KIND_LABELS: Record<string, string> = {
  character: '角色', scene: '场景', prop: '道具', layout: '布局', voice: '声音',
};

function summarizeFields(fields: FieldDiff[]): string {
  const labels = fields.filter(field => field.change !== 'unchanged').map(field => field.label);
  if (!labels.length) return '';
  return labels.slice(0, 3).join('、') + (labels.length > 3 ? ' 等' : '');
}

function globalOverviewValue(script: Script): Record<string, unknown> {
  return {
    title: script.global.title,
    genre: script.global.genre,
    style_bible: script.global.style_bible,
    audio_strategy: script.global.audio_strategy,
    target_duration_sec: script.global.target_duration_sec,
    duration_tolerance_sec: script.global.duration_tolerance_sec,
    pacing_note: script.global.pacing_note,
    constraints: script.global.constraints,
  };
}

function metadataValue(script: Script): Record<string, unknown> {
  return {
    revision: script.revision,
    schema_version: script.schema_version,
    project_id: script.project_id,
    source: script.source,
  };
}

const POST_GROUPS: { key: string; label: string; pick: (script: Script) => unknown }[] = [
  { key: 'subtitles', label: '字幕', pick: script => script.post_production.subtitles },
  { key: 'audio_tracks', label: '配音与音乐', pick: script => script.post_production.audio_tracks },
  { key: 'overlays', label: '浮层', pick: script => script.post_production.overlays },
  { key: 'transitions', label: '转场', pick: script => script.post_production.transitions },
  { key: 'master', label: '交付与剪辑', pick: script => script.post_production.master },
];

export function analyzeScriptDiff(before: Script, after: Script): ScriptDiffAnalysis {
  const overviewFields = compareValues(globalOverviewValue(before), globalOverviewValue(after), '');
  const metadataFields = compareValues(metadataValue(before), metadataValue(after), '');

  // Anchors: match by stable anchor_id.
  const beforeEntities = new Map(before.anchors.entities.map(entity => [entity.anchor_id, entity]));
  const afterEntities = new Map(after.anchors.entities.map(entity => [entity.anchor_id, entity]));
  const anchorItems: AnchorDiffItem[] = [];
  for (const entity of after.anchors.entities) {
    const old = beforeEntities.get(entity.anchor_id);
    if (!old) {
      anchorItems.push({
        id: entity.anchor_id, name: entity.name, kind: ANCHOR_KIND_LABELS[entity.kind] ?? entity.kind,
        change: 'added', fields: compareValues({}, entity, ''), referencedBy: anchorReferences(after, entity.anchor_id), summary: '新增' + (ANCHOR_KIND_LABELS[entity.kind] ?? entity.kind),
      });
      continue;
    }
    const fields = compareValues(old, entity, '').filter(field => field.change !== 'unchanged');
    if (fields.length) {
      anchorItems.push({
        id: entity.anchor_id, name: entity.name, kind: ANCHOR_KIND_LABELS[entity.kind] ?? entity.kind,
        change: 'modified', fields, referencedBy: anchorReferences(after, entity.anchor_id),
        summary: '修改：' + summarizeFields(fields),
      });
    }
  }
  for (const entity of before.anchors.entities) {
    if (afterEntities.has(entity.anchor_id)) continue;
    anchorItems.push({
      id: entity.anchor_id, name: entity.name, kind: ANCHOR_KIND_LABELS[entity.kind] ?? entity.kind,
      change: 'removed', fields: compareValues(entity, {}, ''), referencedBy: anchorReferences(before, entity.anchor_id), summary: '删除',
    });
  }
  const beforeExclusions = new Map(before.anchors.exclusions.map(item => [item.subject, item]));
  const afterExclusions = new Map(after.anchors.exclusions.map(item => [item.subject, item]));
  const exclusionItems: ExclusionDiffItem[] = [];
  for (const [subject, item] of afterExclusions) {
    const old = beforeExclusions.get(subject);
    if (!old) exclusionItems.push({ id: subject, change: 'added', fields: compareValues({}, item, '') });
    else {
      const fields = compareValues(old, item, '').filter(field => field.change !== 'unchanged');
      if (fields.length) exclusionItems.push({ id: subject, change: 'modified', fields });
    }
  }
  for (const [subject, item] of beforeExclusions) {
    if (!afterExclusions.has(subject)) exclusionItems.push({ id: subject, change: 'removed', fields: compareValues(item, {}, '') });
  }

  // Shots: match by shot_id; move detection via LCS so an insertion does not mark every later shot as moved.
  const orderBefore = before.shots.map(shot => shot.shot_id);
  const orderAfter = after.shots.map(shot => shot.shot_id);
  const commonIds = lcsIds(orderBefore, orderAfter);
  const beforeShots = new Map(before.shots.map((shot, index) => [shot.shot_id, { shot, index }]));
  const afterShots = new Map(after.shots.map((shot, index) => [shot.shot_id, { shot, index }]));
  const shotItems: ShotDiffItem[] = [];
  let added = 0;
  let removed = 0;
  let modified = 0;
  let moved = 0;

  for (const shot of after.shots) {
    const old = beforeShots.get(shot.shot_id);
    const indexAfter = afterShots.get(shot.shot_id)!.index;
    if (!old) {
      added++;
      shotItems.push({
        shotId: shot.shot_id, indexBefore: null, indexAfter, change: 'added', moved: false, modified: true,
        engineBefore: undefined, engineAfter: shot.engine,
        titleBefore: undefined, titleAfter: shot.title,
        fields: compareValues({}, shot, ''), unchangedFields: [], summary: '新增镜头',
      });
      continue;
    }
    const fields = compareValues(old.shot, shot, '', true);
    const changed = fields.filter(field => field.change !== 'unchanged');
    const unchangedFields = fields.filter(field => field.change === 'unchanged').map(field => field.label);
    const isModified = changed.length > 0;
    const isMoved = !commonIds.has(shot.shot_id);
    if (isModified) modified++;
    if (isMoved) moved++;
    let change: ShotDiffItem['change'] = 'unchanged';
    if (isMoved && isModified) change = 'moved-modified';
    else if (isMoved) change = 'moved';
    else if (isModified) change = 'modified';
    const parts: string[] = [];
    if (isMoved) parts.push('位置移动');
    if (old.shot.engine !== shot.engine) parts.push('引擎 ' + old.shot.engine + ' → ' + shot.engine);
    else if (isModified) parts.push('修改：' + summarizeFields(changed));
    shotItems.push({
      shotId: shot.shot_id, indexBefore: old.index, indexAfter, change,
      moved: isMoved, modified: isModified,
      engineBefore: old.shot.engine, engineAfter: shot.engine,
      titleBefore: old.shot.title, titleAfter: shot.title,
      fields, unchangedFields, summary: parts.join('；') || '无变化',
    });
  }
  for (const shot of before.shots) {
    if (afterShots.has(shot.shot_id)) continue;
    removed++;
    const indexBefore = beforeShots.get(shot.shot_id)!.index;
    shotItems.push({
      shotId: shot.shot_id, indexBefore, indexAfter: null, change: 'removed', moved: false, modified: true,
      engineBefore: shot.engine, engineAfter: undefined,
      titleBefore: shot.title, titleAfter: undefined,
      fields: compareValues(shot, {}, ''), unchangedFields: [], summary: '删除镜头',
    });
  }

  const post = POST_GROUPS.map(group => ({
    key: group.key, label: group.label,
    fields: compareValues(group.pick(before), group.pick(after), group.label).filter(field => field.change !== 'unchanged'),
  }));

  return {
    comparable: true,
    stats: {
      shotsBefore: before.shots.length, shotsAfter: after.shots.length,
      durationBefore: totalDurationSec(before), durationAfter: totalDurationSec(after),
      modified, added, removed, moved,
    },
    overview: { fields: overviewFields.filter(field => field.change !== 'unchanged') },
    anchors: { items: anchorItems, exclusions: exclusionItems },
    shots: { items: shotItems, orderBefore, orderAfter },
    post,
    metadata: { fields: metadataFields.filter(field => field.change !== 'unchanged') },
  };
}

export function summarizeDiffStats(analysis: ScriptDiffAnalysis): string {
  const parts: string[] = [];
  if (analysis.stats.added) parts.push('新增 ' + analysis.stats.added + ' 镜');
  if (analysis.stats.removed) parts.push('删除 ' + analysis.stats.removed + ' 镜');
  const changedShots = analysis.shots.items
    .filter(item => item.change === 'modified' || item.change === 'moved-modified')
    .map(item => item.shotId);
  if (changedShots.length) parts.push('修改 ' + changedShots.length + ' 镜（' + changedShots.slice(0, 4).join('、') + (changedShots.length > 4 ? ' 等' : '') + '）');
  if (analysis.stats.moved) parts.push('移动 ' + analysis.stats.moved + ' 镜');
  if (analysis.anchors.items.length || analysis.anchors.exclusions.length) parts.push('角色/场景变化');
  if (analysis.overview.fields.length) parts.push('概览变化');
  if (analysis.post.some(group => group.fields.length)) parts.push('后期变化');
  if (!parts.length) parts.push('仅元数据或备注变化');
  return parts.join('，');
}

function classifyRelated(path: string): RelatedFile | null {
  const clean = path.replace(/\\/g, '/');
  if (/^(ledger|exports|releases|assets|source|kb|\.git|\.tmp|node_modules)\//.test(clean)) return null;
  if (clean.includes('/.hyperframes/') || clean.startsWith('.hyperframes/')) return null;
  if (['script.yaml', 'script.md', 'script.baseline.md', 'script.preview.html', 'project.yaml', '.gitignore'].includes(clean)) return null;
  const code = /^shots\/([^/]+)\/code\//.exec(clean);
  if (code) return { path: clean, category: 'code', kind: '镜头代码', shotId: code[1]! };
  if (clean.startsWith('composition/')) return { path: clean, category: 'composition', kind: '合成脚本' };
  if (clean.startsWith('shots/')) return { path: clean, category: 'other', kind: '镜头文件' };
  return { path: clean, category: 'other', kind: '其他文件' };
}

export function relatedSummary(files: RelatedFile[]): string {
  const parts: string[] = [];
  const codeShots = [...new Set(files.filter(file => file.category === 'code' && file.shotId).map(file => file.shotId!))];
  if (codeShots.length) parts.push(codeShots.join('、') + ' 的场景代码有变化。恢复剧本不会覆盖场景代码。');
  if (files.some(file => file.category === 'composition')) parts.push('总剪辑合成脚本有变化。恢复剧本不会覆盖合成脚本。');
  const others = files.filter(file => file.category === 'other').map(file => file.path);
  if (others.length) parts.push('另有文件变化：' + others.slice(0, 4).join('、') + (others.length > 4 ? ' 等' : '') + '。仅提示，不参与恢复。');
  return parts.join(' ');
}

export function relatedFilesBetween(root: string, from: string, to: string): RelatedFile[] {
  const paths = gitDiffNames(root, from, to);
  const files: RelatedFile[] = [];
  for (const path of paths) {
    const file = classifyRelated(path);
    if (file) files.push(file);
  }
  return files;
}

// ---------------------------------------------------------------------------
// History listing
// ---------------------------------------------------------------------------

export interface ScriptVersionEntry {
  commit: string;
  shortCommit: string;
  committedAt: string;
  author: string;
  subject: string;
  body: string;
  summary: string;
  changeSummary: string;
  revision: number | null;
  scriptSha256: string | null;
  shotCount: number | null;
  changedShotIds: string[];
  parseError?: string;
  conflict: boolean;
  current: boolean;
  published: boolean | null;
  restoredFrom?: RestoreSourceInfo;
}

export interface ScriptCurrentSummary {
  revision: number;
  scriptSha256: string | null;
  docSha256: string | null;
  dirty: boolean;
  dirtyDiff: string;
  stage: string;
}

export interface ScriptVersionsResult {
  available: boolean;
  reason?: string;
  message?: string;
  currentRevision: number;
  currentCommit: string | null;
  current: ScriptCurrentSummary | null;
  published: PublishedReleaseSummary;
  entries: ScriptVersionEntry[];
  total: number;
  limit: number;
  query: string;
  nextCursor: string | null;
}

const BASE_SUMMARY_RE = /^Update canonical script to revision/i;
const RENDER_SUMMARY_RE = /^Render (md|html) director view/i;

function versionSummary(subject: string, revision: number | null, restoredFrom: RestoreSourceInfo | undefined): string {
  if (restoredFrom) {
    const from = restoredFrom.revision != null ? 'V' + restoredFrom.revision : '历史版本';
    return '从 ' + from + ' 恢复' + (restoredFrom.note ? '：' + restoredFrom.note : '');
  }
  if (BASE_SUMMARY_RE.test(subject)) return '修订剧本' + (revision != null ? ' V' + revision : '');
  if (RENDER_SUMMARY_RE.test(subject)) return '更新导演稿渲染';
  return subject;
}

interface RawHistoryCommit {
  commit: string;
  shortCommit: string;
  committedAt: string;
  author: string;
  subject: string;
  body: string;
}

function rawHistory(root: string): { available: boolean; reason?: string; head: string | null; commits: RawHistoryCommit[] } {
  if (!gitIsRepository(root)) return { available: false, reason: 'NO_GIT', head: null, commits: [] };
  const head = gitHead(root);
  if (!head) return { available: false, reason: 'NO_COMMITS', head: null, commits: [] };
  const commits = gitListFileHistory(root, SCRIPT_YAML).map(item => ({
    commit: item.commit, shortCommit: item.shortCommit, committedAt: item.committedAt,
    author: item.author, subject: item.subject, body: item.body,
  }));
  return { available: true, head, commits };
}

function readCurrentSummary(store: ProjectStore, state: WorkflowState | null, project: Project | null): ScriptCurrentSummary | null {
  if (!state) return null;
  const docPath = store.path(SCRIPT_MD);
  const docSha = existsSync(docPath) ? sha256(readFileSync(docPath, 'utf8')) : null;
  let dirty = false;
  let dirtyDiff = '';
  try {
    const result = store.dirty(state);
    dirty = result.dirty;
    dirtyDiff = result.diff;
  } catch { dirty = false; }
  return {
    revision: state.revision,
    scriptSha256: state.scriptSha256 ?? null,
    docSha256: docSha,
    dirty,
    dirtyDiff,
    stage: state.stage,
  };
}

interface ParsedHistory {
  raw: string | null;
  script?: Script;
  error?: string;
  sha: string | null;
}

function parseHistoryCommit(root: string, commit: string): ParsedHistory {
  const raw = gitShowFile(root, commit, SCRIPT_YAML);
  if (raw === null) return { raw: null, sha: null, error: 'script.yaml 无法从该提交读取' };
  const parsed = parseScriptText(raw);
  return { raw, sha: sha256(raw), ...(parsed.script ? { script: parsed.script } : { error: parsed.error }) };
}

export function listScriptVersions(store: ProjectStore, options: { query?: string; cursor?: string; limit?: number } = {}): ScriptVersionsResult {
  const root = store.root;
  const state = readStateSafe(store);
  const project = readProjectSafe(store);
  const published = latestReleaseSummary(store, state);
  const current = readCurrentSummary(store, state, project);
  const query = (options.query ?? '').trim();
  const limitRaw = Number.isFinite(options.limit) ? Number(options.limit) : 30;
  const limit = Math.max(1, Math.min(100, Math.trunc(limitRaw)));
  const history = rawHistory(root);
  if (!history.available) {
    return {
      available: false,
      reason: history.reason,
      message: history.reason === 'NO_GIT' ? '暂无可用版本历史' : '项目历史还没有任何提交',
      currentRevision: state?.revision ?? 0,
      currentCommit: null,
      current,
      published,
      entries: [],
      total: 0,
      limit,
      query,
      nextCursor: null,
    };
  }

  const commits = history.commits;
  const parsedList = commits.map(item => parseHistoryCommit(root, item.commit));
  const workingRaw = existsSync(store.path(SCRIPT_YAML)) ? readFileSync(store.path(SCRIPT_YAML), 'utf8') : null;
  const workingSha = workingRaw ? sha256(workingRaw) : state?.scriptSha256 ?? null;

  const revisionHashes = new Map<number, Set<string>>();
  for (const parsed of parsedList) {
    if (!parsed.script || !parsed.sha) continue;
    const bucket = revisionHashes.get(parsed.script.revision) ?? new Set<string>();
    bucket.add(parsed.sha);
    revisionHashes.set(parsed.script.revision, bucket);
  }
  const conflictRevisions = new Set<number>();
  for (const [revision, hashes] of revisionHashes) if (hashes.size > 1) conflictRevisions.add(revision);

  const entries: ScriptVersionEntry[] = [];
  let currentAssigned = false;
  const releaseRecords = readReleaseRecords(root);
  const latestRecord = releaseRecords.length ? releaseRecords[releaseRecords.length - 1]! : null;
  for (let index = 0; index < commits.length; index++) {
    const meta = commits[index]!;
    const parsed = parsedList[index]!;
    const older = index + 1 < parsedList.length ? parsedList[index + 1] : undefined;
    const revision = parsed.script?.revision ?? null;
    const restoredFrom = parseRestoreMetadata(meta.subject, meta.body);
    let changeSummary = '初始版本';
    let changedShotIds: string[] = [];
    if (older?.script) {
      if (parsed.script) {
        const analysis = analyzeScriptDiff(older.script, parsed.script);
        changeSummary = summarizeDiffStats(analysis);
        changedShotIds = analysis.shots.items
          .filter(item => item.change !== 'unchanged')
          .map(item => item.shotId);
      } else {
        changeSummary = '历史版本无法解析';
      }
    } else if (parsed.script) {
      changedShotIds = parsed.script.shots.map(shot => shot.shot_id);
    }
    const isCurrent = !currentAssigned && workingSha !== null && parsed.sha === workingSha &&
      revision !== null && revision === (state?.revision ?? revision);
    if (isCurrent) currentAssigned = true;
    let isPublished: boolean | null = null;
    if (revision !== null && parsed.sha) {
      if (latestRecord) {
        const matched = (latestRecord.script_sha256 ? latestRecord.script_sha256 === parsed.sha : false) ||
          (latestRecord.revision === revision && !latestRecord.script_sha256);
        isPublished = matched ? true : false;
      } else if (published.present) {
        isPublished = null;
      } else {
        isPublished = false;
      }
    }
    entries.push({
      commit: meta.commit, shortCommit: meta.shortCommit, committedAt: meta.committedAt,
      author: meta.author, subject: meta.subject, body: meta.body,
      summary: versionSummary(meta.subject, revision, restoredFrom),
      changeSummary,
      revision,
      scriptSha256: parsed.sha,
      shotCount: parsed.script?.shots.length ?? null,
      changedShotIds,
      ...(parsed.error ? { parseError: parsed.error } : {}),
      conflict: revision !== null && conflictRevisions.has(revision),
      current: isCurrent,
      published: isPublished,
      ...(restoredFrom ? { restoredFrom } : {}),
    });
  }

  let filtered = entries;
  if (query) {
    const needle = query.toLowerCase();
    const numeric = /^v?(\d+)$/i.exec(needle);
    filtered = entries.filter(entry => {
      if (numeric && entry.revision === Number(numeric[1])) return true;
      if ('v' + (entry.revision ?? '') === needle) return true;
      if (entry.subject.toLowerCase().includes(needle) || entry.body.toLowerCase().includes(needle)) return true;
      if (entry.summary.toLowerCase().includes(needle) || entry.changeSummary.toLowerCase().includes(needle)) return true;
      if (entry.changedShotIds.some(id => id.toLowerCase().includes(needle))) return true;
      if (entry.restoredFrom?.commit?.toLowerCase().startsWith(needle)) return true;
      return false;
    });
  }
  const offsetRaw = Number.isFinite(Number(options.cursor)) ? Math.max(0, Math.trunc(Number(options.cursor))) : 0;
  const page = filtered.slice(offsetRaw, offsetRaw + limit);
  const next = offsetRaw + page.length < filtered.length ? String(offsetRaw + page.length) : null;
  const currentEntry = entries.find(entry => entry.current) ?? entries[0] ?? null;
  return {
    available: true,
    currentRevision: state?.revision ?? 0,
    currentCommit: currentEntry?.commit ?? null,
    current,
    published,
    entries: page,
    total: filtered.length,
    limit,
    query,
    nextCursor: next,
  };
}

export interface ScriptVersionDetail {
  available: boolean;
  commit: string;
  shortCommit: string;
  revision: number | null;
  committedAt: string;
  author: string;
  subject: string;
  body: string;
  summary: string;
  changeSummary: string;
  current: boolean;
  published: boolean | null;
  conflict: boolean;
  restorable: boolean;
  restorableReason?: string;
  parseError?: string;
  script?: Script;
  shotCount: number | null;
  markdown: string;
  markdownSource: 'stored' | 'rebuilt' | 'raw' | 'none';
  markdownNote?: string;
  markdownExtra?: string;
  scriptSha256: string | null;
  changedShotIds: string[];
  restoredFrom?: RestoreSourceInfo;
}

function markdownExtraLines(stored: string, rebuilt: string): string | undefined {
  const rebuiltSet = new Set(rebuilt.split(/\r?\n/).map(line => line.trim()));
  const extra = stored.split(/\r?\n/).filter(line => line.trim() && !rebuiltSet.has(line.trim()));
  if (!extra.length) return undefined;
  const text = extra.join('\n');
  return text.length > 4000 ? text.slice(0, 4000) + '\n...' : text;
}

export function getScriptVersion(store: ProjectStore, ref: string): ScriptVersionDetail {
  const commit = safeGitCommit(ref);
  const root = store.root;
  const state = readStateSafe(store);
  const project = readProjectForRender(store);
  const published = latestReleaseSummary(store, state);
  // Find the requested commit in full history (not the paginated slice).
  const all = rawHistory(root);
  if (!all.available) throw new WorkflowError('VERSION_NOT_FOUND', '当前项目没有可用的版本历史');
  const index = all.commits.findIndex(item => item.commit === commit);
  if (index < 0) throw new WorkflowError('VERSION_NOT_FOUND', '该提交不属于当前项目的剧本版本历史');
  const meta = all.commits[index]!;
  const parsed = parseHistoryCommit(root, commit);
  const storedMd = gitShowFile(root, commit, SCRIPT_MD);
  const rebuilt = renderHistoricalMarkdown(parsed.script, project);
  let markdown = '';
  let markdownSource: ScriptVersionDetail['markdownSource'] = 'none';
  let markdownNote: string | undefined;
  let markdownExtra: string | undefined;
  if (storedMd !== null) {
    markdown = storedMd;
    markdownSource = 'stored';
    if (rebuilt !== null) {
      markdownExtra = markdownExtraLines(storedMd, rebuilt);
      if (markdownExtra) markdownNote = '旧导演稿含未进入 YAML 的手写文字，下面单列；恢复不会自动写入这些文字。';
    }
  } else if (rebuilt !== null) {
    markdown = rebuilt;
    markdownSource = 'rebuilt';
    markdownNote = '历史提交中没有 script.md，已按该版 YAML 重建导演稿。';
  } else if (parsed.raw !== null) {
    markdown = '! ' + '无法按当前结构解析该版本，仅显示原始 script.yaml 文本。\n\n' + parsed.raw;
    markdownSource = 'raw';
  }
  const revisionHashes = new Map<number, Set<string>>();
  for (const item of all.commits) {
    const parsedItem = parseHistoryCommit(root, item.commit);
    if (!parsedItem.script || !parsedItem.sha) continue;
    const bucket = revisionHashes.get(parsedItem.script.revision) ?? new Set<string>();
    bucket.add(parsedItem.sha);
    revisionHashes.set(parsedItem.script.revision, bucket);
  }
  const workingRaw = existsSync(store.path(SCRIPT_YAML)) ? readFileSync(store.path(SCRIPT_YAML), 'utf8') : null;
  const workingSha = workingRaw ? sha256(workingRaw) : state?.scriptSha256 ?? null;
  const newerHasSame = all.commits.slice(0, index).some(item => parseHistoryCommit(root, item.commit).sha === parsed.sha);
  const owned = {
    current: Boolean(!newerHasSame && workingSha && parsed.sha === workingSha && parsed.script && parsed.script.revision === state?.revision),
    conflict: Boolean(parsed.script && parsed.sha && (revisionHashes.get(parsed.script.revision)?.size ?? 0) > 1),
  };
  let restorable = Boolean(parsed.script);
  let restorableReason: string | undefined;
  if (!parsed.script) {
    restorableReason = '该历史版本无法按当前结构解析（旧格式或字段不兼容），只能查看原文';
  } else if (!project) {
    restorable = false;
    restorableReason = '当前项目配置 project.yaml 无法读取';
  } else if (parsed.script.project_id !== project.project_id) {
    restorable = false;
    restorableReason = '历史版本的项目 ID 与当前项目不一致';
  } else if (state && parsed.script.source.init_mode !== state.initMode) {
    restorable = false;
    restorableReason = '历史版本的来源模式与当前项目不一致';
  }
  let isPublished: boolean | null = null;
  const records = readReleaseRecords(root);
  const latestRecord = records.length ? records[records.length - 1]! : null;
  if (parsed.sha && parsed.script) {
    if (latestRecord) {
      isPublished = (latestRecord.script_sha256 ? latestRecord.script_sha256 === parsed.sha : false) ||
        (latestRecord.revision === parsed.script.revision && !latestRecord.script_sha256) ? true : false;
    } else if (published.present) isPublished = null;
    else isPublished = false;
  }
  const revision = parsed.script?.revision ?? null;
  const restoredFrom = parseRestoreMetadata(meta.subject, meta.body);
  let changeSummary = '初始版本';
  let changedShotIds: string[] = [];
  if (index + 1 < all.commits.length) {
    const older = parseHistoryCommit(root, all.commits[index + 1]!.commit);
    if (older.script && parsed.script) {
      const analysis = analyzeScriptDiff(older.script, parsed.script);
      changeSummary = summarizeDiffStats(analysis);
      changedShotIds = analysis.shots.items.filter(item => item.change !== 'unchanged').map(item => item.shotId);
    } else changeSummary = '历史版本无法解析';
  } else if (parsed.script) {
    changedShotIds = parsed.script.shots.map(shot => shot.shot_id);
  }
  return {
    available: true,
    commit, shortCommit: meta.shortCommit, revision, committedAt: meta.committedAt,
    author: meta.author, subject: meta.subject, body: meta.body,
    summary: versionSummary(meta.subject, revision, restoredFrom),
    changeSummary,
    current: Boolean(owned?.current),
    published: isPublished,
    conflict: Boolean(owned?.conflict),
    restorable,
    ...(restorableReason ? { restorableReason } : {}),
    ...(parsed.error ? { parseError: parsed.error } : {}),
    ...(parsed.script ? { script: parsed.script } : {}),
    shotCount: parsed.script?.shots.length ?? null,
    markdown, markdownSource,
    ...(markdownNote ? { markdownNote } : {}),
    ...(markdownExtra ? { markdownExtra } : {}),
    scriptSha256: parsed.sha,
    changedShotIds,
    ...(restoredFrom ? { restoredFrom } : {}),
  };
}

function metaForCommit(root: string, commit: string): VersionMeta {
  const all = rawHistory(root);
  const found = all.commits.find(item => item.commit === commit);
  if (!found) throw new WorkflowError('VERSION_NOT_FOUND', '该提交不属于当前项目的剧本版本历史');
  const parsed = parseHistoryCommit(root, commit);
  const revision = parsed.script?.revision ?? null;
  const restoredFrom = parseRestoreMetadata(found.subject, found.body);
  return {
    commit: found.commit, shortCommit: found.shortCommit, revision, committedAt: found.committedAt,
    author: found.author, subject: found.subject, body: found.body,
    summary: versionSummary(found.subject, revision, restoredFrom),
    ...(restoredFrom ? { restoredFrom } : {}),
  };
}

export function diffScriptVersions(store: ProjectStore, fromRef: string, toRef: string): ScriptDiffResult {
  const from = safeGitCommit(fromRef);
  const to = safeGitCommit(toRef);
  const root = store.root;
  if (!gitIsRepository(root)) throw new WorkflowError('VERSION_NOT_FOUND', '当前项目没有可用的版本历史');
  const fromMeta = metaForCommit(root, from);
  const toMeta = metaForCommit(root, to);
  const before = parseHistoryCommit(root, from);
  const after = parseHistoryCommit(root, to);
  const project = readProjectForRender(store);
  const beforeMdStored = gitShowFile(root, from, SCRIPT_MD);
  const afterMdStored = gitShowFile(root, to, SCRIPT_MD);
  const beforeRebuilt = renderHistoricalMarkdown(before.script, project);
  const afterRebuilt = renderHistoricalMarkdown(after.script, project);
  const beforeMd = beforeMdStored ?? beforeRebuilt ?? before.raw ?? '';
  const afterMd = afterMdStored ?? afterRebuilt ?? after.raw ?? '';
  const sourceBefore = beforeMdStored !== null ? 'stored' : beforeRebuilt !== null ? 'rebuilt' : before.raw !== null ? 'raw' : 'none';
  const sourceAfter = afterMdStored !== null ? 'stored' : afterRebuilt !== null ? 'rebuilt' : after.raw !== null ? 'raw' : 'none';
  const notes: string[] = [];
  if (sourceBefore === 'rebuilt') notes.push('V' + (fromMeta.revision ?? '?') + ' 没有提交 script.md，已按该版 YAML 重建导演稿用于对比。');
  if (sourceAfter === 'rebuilt') notes.push('V' + (toMeta.revision ?? '?') + ' 没有提交 script.md，已按该版 YAML 重建导演稿用于对比。');
  const relatedFiles = relatedFilesBetween(root, from, to);
  const relatedNote = relatedSummary(relatedFiles);
  const textDiff = unifiedDiff(beforeMd, afterMd, 'v' + (fromMeta.revision ?? fromMeta.shortCommit) + '/script.md', 'v' + (toMeta.revision ?? toMeta.shortCommit) + '/script.md');
  const yamlDiff = unifiedDiff(before.raw ?? '', after.raw ?? '', 'v' + (fromMeta.revision ?? fromMeta.shortCommit) + '/script.yaml', 'v' + (toMeta.revision ?? toMeta.shortCommit) + '/script.yaml');
  const text = { before: beforeMd, after: afterMd, sourceBefore, sourceAfter };
  if (!before.script || !after.script) {
    const who = !before.script ? 'V' + (fromMeta.revision ?? fromMeta.shortCommit) : 'V' + (toMeta.revision ?? toMeta.shortCommit);
    notes.push(who + ' 无法按当前结构解析，仅提供逐行文本对比，不能直接恢复。');
    return {
      ok: true, from: fromMeta, to: toMeta, comparable: false, notes,
      stats: { shotsBefore: before.script?.shots.length ?? 0, shotsAfter: after.script?.shots.length ?? 0,
        durationBefore: before.script ? totalDurationSec(before.script) : 0, durationAfter: after.script ? totalDurationSec(after.script) : 0,
        modified: 0, added: 0, removed: 0, moved: 0 },
      overview: { fields: [] }, anchors: { items: [], exclusions: [] },
      shots: { items: [], orderBefore: before.script?.shots.map(shot => shot.shot_id) ?? [], orderAfter: after.script?.shots.map(shot => shot.shot_id) ?? [] },
      post: POST_GROUPS.map(group => ({ key: group.key, label: group.label, fields: [] })),
      metadata: { fields: [] }, relatedFiles, relatedNote, textDiff, yamlDiff, text,
    };
  }
  const analysis = analyzeScriptDiff(before.script, after.script);
  return {
    ok: true, from: fromMeta, to: toMeta, comparable: true, notes,
    stats: analysis.stats, overview: analysis.overview, anchors: analysis.anchors,
    shots: analysis.shots, post: analysis.post, metadata: analysis.metadata,
    relatedFiles, relatedNote, textDiff, yamlDiff, text,
  };
}
