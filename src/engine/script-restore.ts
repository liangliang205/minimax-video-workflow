import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import type { Project } from '../schemas/project.js';
import type { Script, Shot } from '../schemas/script.js';
import { totalDurationSec } from '../schemas/script.js';
import { readJobs } from '../guards/spend-guard.js';
import { sha256, WorkflowError } from '../storage/fs-store.js';
import {
  gitHead, gitIsRepository, gitListFileHistory, gitShowFile, safeGitCommit,
} from '../storage/git.js';
import type { ProjectStore } from './project-store.js';
import { invalidateMasterDerived, invalidateShotDerived, startShot } from './stage-flow.js';
import type { Stage, WorkflowState } from './workflow-state.js';
import {
  analyzeScriptDiff, canonicalJson, ensurePublishedRelease, latestReleaseSummary, parseRestoreMetadata, parseScriptText,
  readProjectSafe, readReleaseRecords, RELEASE_LOG, renderHistoricalMarkdown, RESTORE_LOG, RESTORE_PLAN_TTL_MS,
  serializeReleaseRecords, SCRIPT_MD, SCRIPT_YAML,
  type EnsureReleaseResult, type RestoreSourceInfo,
} from './script-history.js';

const RESTORE_TITLE = 'Restore script ';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RestoreInput {
  targetCommit: string;
  note?: string;
}

export interface RestoreBlock {
  code: string;
  message: string;
  action?: string;
  detail?: string;
}

export interface RestoreShotImpact {
  shotId: string;
  title?: string;
  index: number | null;
  change: 'added' | 'removed' | 'modified' | 'moved' | 'moved-modified' | 'unchanged';
  action: 'keep' | 'review' | 'review-audio' | 'redo-code' | 'redo-video' | 'new' | 'removed';
  redo: boolean;
  reusable: boolean;
  moved: boolean;
  engine?: string;
  changedFields: string[];
  reasons: string[];
  range?: { in: number; out: number };
}

export interface RestoreResume {
  mode: 'anchors' | 'shots' | 'audio' | 'post' | 'notes';
  stage: Stage;
  index: number;
  resetShots: string[];
  reusableShots: string[];
  reviewShotIds: string[];
  recheckShotIds: string[];
}

export interface RestoreReleaseInfo {
  present: boolean;
  known: boolean;
  revision: number | null;
  commit: string | null;
  shortCommit: string | null;
  outputPath: string | null;
  archivePath: string | null;
  sha256: string | null;
  action: 'none' | 'reuse' | 'archive' | 'missing';
  summary: string;
}

export interface RestorePreview {
  planId: string;
  planHash: string;
  expiresAt: string;
  expiresAtMs: number;
  generatedAt: string;
  restorable: boolean;
  sameAsCurrent: boolean;
  project: { id: string; title: string };
  current: {
    revision: number; commit: string | null; shortCommit: string | null; head: string | null;
    scriptSha256: string | null; docSha256: string | null; serial: number; dirty: boolean; stage: string;
  };
  target: {
    commit: string; shortCommit: string; revision: number | null;
    committedAt: string; subject: string; summary: string; restoreFrom?: RestoreSourceInfo;
  };
  newRevision: number;
  note?: string;
  release: RestoreReleaseInfo;
  summary: { restore: string[]; preserve: string[]; needsReview: string[]; reusable: string[]; pendingReview: string[] };
  counts: {
    shots: number; totalDurationSec: number; targetShots: number; targetDurationSec: number;
    modified: number; added: number; removed: number; moved: number;
    redo: number; review: number; reusable: number; pendingReview: number;
  };
  shots: RestoreShotImpact[];
  resume: RestoreResume;
  blocks: RestoreBlock[];
  warnings: string[];
  historicalMarkdownExtra?: string;
  historicalMarkdownSource?: string;
  historicalMarkdownNote?: string;
  reviewMarkdown: string;
}

export interface RestoreReleaseSnapshot {
  present: boolean;
  known: boolean;
  revision: number | null;
  outputPath: string | null;
  archivePath: string | null;
  sha256: string | null;
  action: string;
}

export interface RestoreApplyInput {
  targetCommit: string;
  note?: string;
  planId: string;
  planHash: string;
  expiresAtMs: number;
  expectedSerial: number;
  expectedRevision: number;
  expectedHead: string | null;
}

export interface RestoreApplyResult {
  ok: true;
  duplicate: boolean;
  planId: string;
  revision: number;
  commit: string;
  fromRevision: number;
  targetRevision: number;
  restoredFromCommit: string;
  release: RestoreReleaseSnapshot | null;
  message: string;
  stage: 'script_checkpoint';
  requiresConfirmation: true;
}

export interface RestoreLogRecord {
  plan_id: string;
  status: 'committed';
  target_commit: string;
  target_revision: number | null;
  from_revision: number;
  new_revision: number;
  note?: string;
  release: RestoreReleaseSnapshot | null;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function shortenError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 400 ? message.slice(0, 400) + '...' : message;
}

function lockActive(store: ProjectStore): boolean {
  try {
    const lock = store.path('ledger/.workflow.lock');
    if (!existsSync(lock)) return false;
    let pid: unknown;
    try { pid = (JSON.parse(readFileSync(lock, 'utf8')) as { pid?: unknown }).pid; } catch { return true; }
    if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return true;
    try { process.kill(pid as number, 0); return true; } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: string }).code : undefined;
      return code !== 'ESRCH';
    }
  } catch { return false; }
}

function buildRestoreCandidate(target: Script, project: Project, state: WorkflowState): Script {
  const source: Record<string, unknown> = { ...target.source, init_mode: state.initMode };
  if (state.briefSha256) {
    source.brief_path = 'source/brief.md';
    source.brief_sha256 = state.briefSha256;
  } else {
    delete source.brief_path;
    delete source.brief_sha256;
  }
  return { ...target, project_id: project.project_id, revision: state.revision + 1, source: source as unknown as Script['source'] };
}

function contentFingerprint(script: Script): string {
  const clone = JSON.parse(JSON.stringify(script)) as Record<string, unknown>;
  delete clone.revision;
  const source = { ...((clone.source as Record<string, unknown>) ?? {}) };
  delete source.brief_path;
  delete source.brief_sha256;
  clone.source = source;
  return canonicalJson(clone);
}

function markdownExtraLines(stored: string, rebuilt: string): string | undefined {
  const rebuiltSet = new Set(rebuilt.split(/\r?\n/).map(line => line.trim()));
  const extra = stored.split(/\r?\n/).filter(line => line.trim() && !rebuiltSet.has(line.trim()));
  if (!extra.length) return undefined;
  const text = extra.join('\n');
  return text.length > 4000 ? text.slice(0, 4000) + '\n...' : text;
}

type ShotFieldClass = 'note' | 'acceptance' | 'audio' | 'media';

function classifyShotField(key: string, targetShot: Shot): ShotFieldClass {
  if (key === 'title' || key === 'scene_group' || key === 'source_excerpt' || key === 'dramatic_intent') return 'note';
  if (key === 'acceptance' || key === 'constraints') return 'acceptance';
  if (key === 'timing.speech_sec' || key === 'timing.action_pause_sec' || key === 'timing.rationale' || key === 'timing.budget_source') return 'audio';
  if (key === 'audio.speaker_voice_anchor_id' && targetShot.audio.mode === 'tts_voiceover') return 'audio';
  if (key.startsWith('beats.') && key.includes('.dialogue') && targetShot.audio.mode === 'tts_voiceover') return 'audio';
  return 'media';
}

function readTextAt(root: string, commit: string, relPath: string): string | null {
  try { return gitShowFile(root, commit, relPath); } catch { return null; }
}

function parseCommitScript(root: string, commit: string): { raw: string | null; script?: Script; error?: string; sha: string | null } {
  const raw = readTextAt(root, commit, SCRIPT_YAML);
  if (raw === null) return { raw: null, sha: null, error: 'script.yaml missing' };
  const parsed = parseScriptText(raw);
  return { raw, sha: sha256(raw), ...(parsed.script ? { script: parsed.script } : { error: parsed.error }) };
}

function versionSummary(subject: string, restoredFrom: RestoreSourceInfo | undefined): string {
  if (restoredFrom) {
    const from = restoredFrom.revision != null ? 'V' + restoredFrom.revision : '历史版本';
    return '从 ' + from + ' 恢复' + (restoredFrom.note ? '：' + restoredFrom.note : '');
  }
  if (/^Update canonical script to revision/i.test(subject)) return '更新剧本';
  return subject;
}

async function archiveMatches(store: ProjectStore, rel: string | null | undefined, expected: string | null | undefined): Promise<boolean> {
  if (!rel || !expected) return false;
  try {
    const abs = store.path(rel);
    if (!existsSync(abs)) return false;
    return (await fileSha256Abs(abs)) === expected;
  } catch { return false; }
}

async function fileSha256Abs(abs: string): Promise<string> {
  const { fileSha256 } = await import('../minimax/http-client.js');
  return fileSha256(abs);
}

export function readRestoreLog(root: string): RestoreLogRecord[] {
  const path = joinPath(root, RESTORE_LOG);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' && Array.isArray((parsed as { restores?: unknown }).restores)
      ? (parsed as { restores: unknown[] }).restores : [];
    return list.filter((item): item is RestoreLogRecord => Boolean(item && typeof item === 'object' && typeof (item as RestoreLogRecord).plan_id === 'string'));
  } catch { return []; }
}

function joinPath(root: string, rel: string): string {
  return root.replace(/[\\/]+$/, '') + '/' + rel.replace(/^[\\/]+/, '');
}

function findRestoreCommit(root: string, planId: string): string | null {
  if (!gitIsRepository(root)) return null;
  try {
    for (const commit of gitListFileHistory(root, SCRIPT_YAML)) {
      const meta = parseRestoreMetadata(commit.subject, commit.body);
      if (meta?.planId === planId) return commit.commit;
    }
  } catch { /* best effort */ }
  return null;
}

function commitBodyField(body: string, field: string): string | null {
  const match = new RegExp(field + ':\\s*(.+)', 'i').exec(body);
  return match ? match[1]!.trim() : null;
}

// ---------------------------------------------------------------------------
// Preview (read-only)
// ---------------------------------------------------------------------------

export async function buildRestorePreview(
  store: ProjectStore, state: WorkflowState, input: RestoreInput, options: { ignoreLock?: boolean } = {},
): Promise<RestorePreview> {
  const root = store.root;
  const blocks: RestoreBlock[] = [];
  const warnings: string[] = [];
  const addBlock = (code: string, message: string, action?: string, detail?: string) => {
    if (blocks.some(item => item.code === code)) return;
    blocks.push({ code, message, ...(action ? { action } : {}), ...(detail ? { detail } : {}) });
  };
  const targetCommit = safeGitCommit(input.targetCommit);
  const note = input.note?.trim() || undefined;
  const nowMs = Date.now();
  const newRevision = state.revision + 1;

  // Git repository and history.
  const repoOk = gitIsRepository(root);
  const head = repoOk ? gitHead(root) : null;
  if (!repoOk) addBlock('RESTORE_NO_GIT', '当前项目不是独立 Git 仓库，无法读取版本历史', '确认项目目录完整，或在 Git 仓库中打开项目');
  else if (!head) addBlock('RESTORE_NO_GIT', '当前项目还没有任何 Git 提交', '先完成一次项目写入后再恢复');

  let project: Project | null = null;
  try { project = store.project(); } catch (error) { addBlock('PROJECT_INVALID', 'project.yaml 无法读取：' + shortenError(error)); }

  const currentRawPath = store.path(SCRIPT_YAML);
  const currentRaw = existsSync(currentRawPath) ? readFileSync(currentRawPath, 'utf8') : null;
  const currentSha = currentRaw ? sha256(currentRaw) : null;
  let currentScript: Script | undefined;
  if (!currentRaw || state.revision <= 0) {
    addBlock('STATE_UNAVAILABLE', '当前项目还没有已确定的剧本版本，无法恢复');
  } else {
    if (state.scriptSha256 && currentSha !== state.scriptSha256) {
      addBlock('CANONICAL_SCRIPT_CHANGED', '当前 script.yaml 与账本哈希不一致，请先处理外部修改', '先让 Agent 核对并同步 script.yaml，再重新预览');
    }
    try {
      currentScript = store.script(state);
    } catch (error) {
      const code = error instanceof WorkflowError ? error.code : 'STATE_UNAVAILABLE';
      addBlock(code === 'CANONICAL_SCRIPT_CHANGED' ? 'CANONICAL_SCRIPT_CHANGED' : 'STATE_UNAVAILABLE', '当前剧本无法按账本读取：' + shortenError(error));
    }
  }

  // Immutable brief and unsynced director markdown.
  let briefText: string | undefined;
  if (state.briefSha256) {
    try { briefText = store.brief(state); }
    catch { addBlock('SOURCE_BRIEF_CHANGED', '原始需求 source/brief.md 与项目记录不一致，恢复已停止', '恢复原始 source/brief.md 后再试'); }
  }
  let dirty = false;
  let docSha: string | null = null;
  const docPath = store.path(SCRIPT_MD);
  if (existsSync(docPath)) docSha = sha256(readFileSync(docPath, 'utf8'));
  if (!blocks.some(item => item.code === 'SOURCE_BRIEF_CHANGED')) {
    try {
      const result = store.dirty(state);
      dirty = result.dirty;
      if (result.dirty) addBlock('HUMAN_DOC_EDIT_DETECTED', '导演稿有未同步修改，允许浏览比较但不能恢复', '请先在对话中让 Agent 同步导演稿，或保留人工修改后再恢复');
    } catch (error) {
      const code = error instanceof WorkflowError ? error.code : 'HUMAN_DOC_EDIT_DETECTED';
      addBlock(code === 'SOURCE_BRIEF_CHANGED' ? 'SOURCE_BRIEF_CHANGED' : 'HUMAN_DOC_EDIT_DETECTED', '无法确认导演稿与账本一致：' + shortenError(error));
    }
  }

  // Pending confirmation and running / pending tasks. Restore never clears these locks.
  if (state.pendingRestoreConfirmation) {
    addBlock('RESTORE_CONFIRMATION_PENDING', '已有 V' + state.pendingRestoreConfirmation.newRevision + ' 等待剧本确认，请先确认或处理后再发起新的恢复');
  }
  if (lockActive(store) && !options.ignoreLock) {
    addBlock('PROJECT_BUSY', '有工作流操作正在使用项目，请稍后再试', '稍后重试预览');
  }
  const pendingJobs = readJobs(root).filter(job => ['submitting', 'submitted', 'unknown'].includes(job.status));
  if (pendingJobs.length) {
    const hasUnknown = pendingJobs.some(job => job.status === 'unknown');
    addBlock('RESTORE_TASK_PENDING',
      (hasUnknown ? '存在待确认的付费任务（UNKNOWN）：' : '存在已提交未完成的任务：') +
      pendingJobs.map(job => job.jobId.slice(0, 8) + '（' + job.status + '）').join('、'),
      '先在对话中让 Agent 处理这些任务；恢复不会清除任务锁');
  }
  if (state.drainingVideo) addBlock('RESTORE_TASK_PENDING', '存在进行中的视频任务，请先完成或处理该任务');
  if (state.backgroundVideo) addBlock('RESTORE_TASK_PENDING', '存在后台进行中的视频生成任务，请先完成或处理该任务');
  if (state.hostClaim) addBlock('RESTORE_TASK_PENDING', '存在待完成的宿主生成任务，请先完成或取消该任务');
  if (state.stage === 'video_poll' || state.stage === 'video_regeneration') {
    addBlock('RESTORE_TASK_PENDING', '当前有进行中的视频生成或轮询任务，请先完成或处理该任务');
  }

  // Target version.
  const commitList = repoOk ? gitListFileHistory(root, SCRIPT_YAML) : [];
  const targetEntry = commitList.find(item => item.commit === targetCommit);
  const targetParsed = targetEntry ? parseCommitScript(root, targetCommit) : { raw: null, script: undefined, error: 'not found', sha: null };
  if (!targetEntry || targetParsed.raw === null) {
    addBlock('RESTORE_TARGET_NOT_FOUND', '找不到该历史版本，请刷新版本历史后重试', '刷新版本历史');
  } else if (!targetParsed.script) {
    addBlock('RESTORE_TARGET_INCOMPATIBLE', '目标历史版本无法按当前结构解析（旧格式或字段不兼容），只能查看原文，不能直接恢复', '选择其他版本或查看原文', targetParsed.error);
  }
  const targetScript = targetParsed.script;

  if (targetScript && project) {
    if (targetScript.project_id !== project.project_id) {
      addBlock('RESTORE_PROJECT_MISMATCH', '目标版本属于其他项目（' + targetScript.project_id + '），已拒绝恢复');
    }
    if (targetScript.source.init_mode !== state.initMode) {
      addBlock('RESTORE_INIT_MODE_MISMATCH', '目标版本的来源模式（' + targetScript.source.init_mode + '）与当前项目（' + state.initMode + '）不一致');
    }
    if (state.briefSha256) {
      if (targetScript.source.brief_sha256 && targetScript.source.brief_sha256 !== state.briefSha256) {
        addBlock('SOURCE_BRIEF_CHANGED', '目标版本引用的原始需求哈希与当前项目不一致');
      }
      if (targetScript.source.brief_path && targetScript.source.brief_path !== 'source/brief.md') {
        addBlock('SOURCE_BRIEF_CHANGED', '目标版本引用的原始需求路径与当前项目不一致');
      }
    } else if (targetScript.source.brief_path || targetScript.source.brief_sha256) {
      addBlock('SOURCE_BRIEF_CHANGED', '目标版本引用了原始需求，但当前项目没有绑定原始需求');
    }
  }

  // Same revision with different content is ambiguous at the current version.
  if (repoOk && state.revision > 0) {
    const currentRevisionHashes = new Set<string>();
    for (const item of commitList) {
      const parsed = item.commit === targetCommit && targetParsed.sha ? targetParsed : parseCommitScript(root, item.commit);
      if (parsed.script?.revision === state.revision && parsed.sha) currentRevisionHashes.add(parsed.sha);
    }
    if (currentRevisionHashes.size > 1) {
      addBlock('RESTORE_VERSION_CONFLICT', '当前版本 V' + state.revision + ' 存在多个内容不同的历史提交，请先处理版本歧义后再恢复');
    }
  }

  const sameAsCurrent = Boolean(targetScript && currentScript && contentFingerprint(targetScript) === contentFingerprint(currentScript));
  if (sameAsCurrent) addBlock('RESTORE_IDENTICAL', '内容已相同（除修订号外与当前工作稿一致），不会创建空版本');

  // Validate the restored script under the current schema and project.
  let validatedScript: Script | undefined;
  if (targetScript && project) {
    const candidate = buildRestoreCandidate(targetScript, project, state);
    try {
      const validated = store.validate(candidate, project, state, briefText);
      validatedScript = validated.script;
    } catch (error) {
      const code = error instanceof WorkflowError ? error.code : 'RESTORE_VALIDATION_FAILED';
      addBlock(code === 'PLAN_AUDIT_FAILED' ? 'PLAN_AUDIT_FAILED' : code === 'SOURCE_BRIEF_CHANGED' ? 'SOURCE_BRIEF_CHANGED' : 'RESTORE_VALIDATION_FAILED',
        '恢复后的剧本未通过当前校验：' + shortenError(error), '检查目标版本内容或当前项目设置');
    }
  }

  // Published release protection.
  const records = readReleaseRecords(root);
  const latestRecord = records.length ? records[records.length - 1]! : null;
  const released = state.stage === 'released' || records.length > 0;
  let releaseAction: RestoreReleaseInfo['action'] = 'none';
  let releaseKnown = false;
  let releaseRevision: number | null = null;
  let releaseCommit: string | null = null;
  let releaseOutput: string | null = null;
  let releaseArchive: string | null = null;
  let releaseSha: string | null = null;
  if (released) {
    if (latestRecord) {
      releaseKnown = latestRecord.revision != null && Boolean(latestRecord.script_sha256 || latestRecord.script_commit);
      releaseRevision = latestRecord.revision ?? null;
      releaseCommit = latestRecord.script_commit ?? null;
      releaseOutput = latestRecord.output_path ?? state.output ?? state.master ?? null;
      releaseArchive = latestRecord.archive_path ?? null;
      releaseSha = latestRecord.sha256 ?? null;
      if (await archiveMatches(store, releaseArchive, latestRecord.sha256)) {
        releaseAction = 'reuse';
      } else {
        const candidateOutput = latestRecord.output_path ?? state.output ?? state.master;
        if (candidateOutput && existsSync(store.path(candidateOutput))) {
          let actualSha: string | null = null;
          try { actualSha = await fileSha256Abs(store.path(candidateOutput)); } catch { actualSha = null; }
          if (latestRecord.sha256 && actualSha && actualSha !== latestRecord.sha256) {
            releaseAction = 'missing';
            addBlock('RESTORE_RELEASE_FILE_MISSING', '已发布成片与发布记录哈希不一致，无法确认归档，恢复已停止', '核对发布成片文件后再试');
          } else {
            releaseAction = 'archive';
            releaseOutput = candidateOutput;
            releaseSha = latestRecord.sha256 ?? actualSha;
          }
        } else {
          releaseAction = 'missing';
          addBlock('RESTORE_RELEASE_FILE_MISSING', '已发布成片文件缺失（归档与原始交付文件都不可用），无法保证旧成片可访问', '先找回已发布成片文件再恢复');
        }
      }
    } else {
      const delivery = state.output ?? state.master ?? null;
      releaseKnown = false;
      releaseRevision = null;
      releaseOutput = delivery;
      if (delivery && existsSync(store.path(delivery))) releaseAction = 'archive';
      else {
        releaseAction = 'missing';
        addBlock('RESTORE_RELEASE_FILE_MISSING', '项目已发布但找不到成片文件，无法归档旧成片', '先找回已发布成片文件再恢复');
      }
    }
  }
  const releaseSummary = !released
    ? '当前没有已发布成片；V' + newRevision + ' 将进入剧本确认'
    : releaseKnown
      ? 'V' + releaseRevision + ' 成片保留，V' + newRevision + ' 将进入剧本确认'
      : '已有成片（对应版本待核实）保留，V' + newRevision + ' 将进入剧本确认';
  if (released && !latestRecord) {
    warnings.push('该项目此前没有发布记录；恢复时会按当前成片补建归档并校验，发布时间将标记为未知。');
  }
  if (state.autoApprove) {
    warnings.push('项目启用了自动审批；恢复后的新稿仍会停在剧本确认，必须由你明确确认后才继续。');
  }
  const release: RestoreReleaseInfo = {
    present: released, known: releaseKnown, revision: releaseRevision,
    commit: releaseCommit, shortCommit: releaseCommit ? releaseCommit.slice(0, 7) : null,
    outputPath: releaseOutput, archivePath: releaseArchive, sha256: releaseSha,
    action: releaseAction, summary: releaseSummary,
  };

  // Historical director markdown notes (read-only preview).
  let historicalMarkdownExtra: string | undefined;
  let historicalMarkdownSource: string | undefined;
  let historicalMarkdownNote: string | undefined;
  if (targetEntry) {
    const storedMd = readTextAt(root, targetCommit, SCRIPT_MD);
    if (storedMd !== null) {
      historicalMarkdownSource = 'stored';
      if (targetScript) {
        const rebuilt = renderHistoricalMarkdown(targetScript, project);
        if (rebuilt !== null) {
          historicalMarkdownExtra = markdownExtraLines(storedMd, rebuilt);
          if (historicalMarkdownExtra) historicalMarkdownNote = '旧导演稿含未进入 YAML 的手写文字，下面单列；恢复不会自动写入这些文字。';
        }
      }
    } else {
      const rebuilt = renderHistoricalMarkdown(targetScript, project);
      if (rebuilt !== null) {
        historicalMarkdownSource = 'rebuilt';
        historicalMarkdownNote = '历史提交中没有 script.md，已按该版 YAML 重建导演稿。';
      }
    }
  }

  // Impact analysis: current working script -> target historical script.
  const impacts: RestoreShotImpact[] = [];
  let resume: RestoreResume = { mode: 'notes', stage: 'references_author', index: 0, resetShots: [], reusableShots: [], reviewShotIds: [], recheckShotIds: [] };
  const needsReview: string[] = [];
  const reusableList: string[] = [];
  const pendingReviewList: string[] = [];
  const counts = {
    shots: currentScript?.shots.length ?? 0,
    totalDurationSec: currentScript ? totalDurationSec(currentScript) : 0,
    targetShots: targetScript?.shots.length ?? 0,
    targetDurationSec: targetScript ? totalDurationSec(targetScript) : 0,
    modified: 0, added: 0, removed: 0, moved: 0, redo: 0, review: 0, reusable: 0, pendingReview: 0,
  };
  let visualAnchorsChanged = false;
  let voiceAnchorsChanged = false;
  let needsAnchorsWorkflow = false;
  let styleChanged = false;
  let audioStrategyChanged = false;
  let audioTracksChanged = false;
  let subtitlesChanged = false;
  let overlaysChanged = false;
  let transitionsChanged = false;
  let masterChanged = false;
  let targetDurationChanged = false;
  let timelineChanged = false;

  if (targetScript && currentScript && !sameAsCurrent) {
    const analysis = analyzeScriptDiff(currentScript, targetScript);
    counts.modified = analysis.stats.modified;
    counts.added = analysis.stats.added;
    counts.removed = analysis.stats.removed;
    counts.moved = analysis.stats.moved;
    timelineChanged = analysis.stats.added > 0 || analysis.stats.removed > 0 || analysis.stats.moved > 0;

    const currentVisualMap = new Map(currentScript.anchors.entities.filter(e => e.kind !== 'voice').map(e => [e.anchor_id, e]));
    const targetVisualMap = new Map(targetScript.anchors.entities.filter(e => e.kind !== 'voice').map(e => [e.anchor_id, e]));
    const currentVoiceMap = new Map(currentScript.anchors.entities.filter(e => e.kind === 'voice').map(e => [e.anchor_id, e]));
    const targetVoiceMap = new Map(targetScript.anchors.entities.filter(e => e.kind === 'voice').map(e => [e.anchor_id, e]));
    const allVoiceIds = new Set([...currentVoiceMap.keys(), ...targetVoiceMap.keys()]);
    const changedVisualAnchorIds = new Set<string>();
    for (const [id, entity] of targetVisualMap) {
      const prev = currentVisualMap.get(id);
      if (!prev || canonicalJson(prev) !== canonicalJson(entity)) changedVisualAnchorIds.add(id);
    }
    for (const id of currentVisualMap.keys()) {
      if (!targetVisualMap.has(id)) changedVisualAnchorIds.add(id);
    }
    const exclusionsChanged = canonicalJson([...currentScript.anchors.exclusions].sort((a, b) => a.subject.localeCompare(b.subject))) !==
      canonicalJson([...targetScript.anchors.exclusions].sort((a, b) => a.subject.localeCompare(b.subject)));
    visualAnchorsChanged = changedVisualAnchorIds.size > 0 || exclusionsChanged;
    voiceAnchorsChanged = canonicalJson([...currentVoiceMap.values()].sort((a, b) => a.anchor_id.localeCompare(b.anchor_id))) !==
      canonicalJson([...targetVoiceMap.values()].sort((a, b) => a.anchor_id.localeCompare(b.anchor_id)));
    const voiceNeedsAuth = [...targetVoiceMap.values()].some(entity => {
      const prev = currentVoiceMap.get(entity.anchor_id);
      const hadExplicit = Boolean(prev?.voice_spec?.voice_id);
      const resolvedId = entity.voice_spec?.voice_id ?? (hadExplicit ? undefined : state.voices[entity.anchor_id]);
      return !resolvedId && entity.required_for_generation;
    });
    const visualNeedsAuth = [...targetVisualMap.values()].some(
      entity => entity.required_for_generation && (changedVisualAnchorIds.has(entity.anchor_id) || !state.anchors[entity.anchor_id]),
    );
    needsAnchorsWorkflow = visualNeedsAuth || voiceNeedsAuth;

    styleChanged = currentScript.global.style_bible !== targetScript.global.style_bible;
    audioStrategyChanged = currentScript.global.audio_strategy !== targetScript.global.audio_strategy;
    targetDurationChanged = currentScript.global.target_duration_sec !== targetScript.global.target_duration_sec ||
      currentScript.global.duration_tolerance_sec !== targetScript.global.duration_tolerance_sec;
    audioTracksChanged = canonicalJson(currentScript.post_production.audio_tracks) !== canonicalJson(targetScript.post_production.audio_tracks);
    subtitlesChanged = canonicalJson(currentScript.post_production.subtitles) !== canonicalJson(targetScript.post_production.subtitles);
    overlaysChanged = canonicalJson(currentScript.post_production.overlays) !== canonicalJson(targetScript.post_production.overlays);
    transitionsChanged = canonicalJson(currentScript.post_production.transitions) !== canonicalJson(targetScript.post_production.transitions);
    masterChanged = canonicalJson(currentScript.post_production.master) !== canonicalJson(targetScript.post_production.master);

    const currentShotMap = new Map(currentScript.shots.map(shot => [shot.shot_id, shot]));
    const targetShotMap = new Map(targetScript.shots.map(shot => [shot.shot_id, shot]));

    for (const item of analysis.shots.items) {
      const shot = targetShotMap.get(item.shotId);
      if (!shot) {
        // Removed shot.
        impacts.push({
          shotId: item.shotId, title: item.titleBefore, index: null, change: 'removed', action: 'removed',
          redo: false, reusable: false, moved: false, engine: item.engineBefore,
          changedFields: [], reasons: ['已删除：素材保留，已从新时间线移除，音频与字幕需要重排'],
        });
        continue;
      }
      const changedFields = item.fields.filter(field => field.change !== 'unchanged');
      if (item.change === 'added' || !currentShotMap.has(item.shotId)) {
        impacts.push({
          shotId: item.shotId, title: shot.title, index: item.indexAfter, change: 'added', action: 'new',
          redo: true, reusable: false, moved: false, engine: shot.engine,
          changedFields: changedFields.map(field => field.label), reasons: ['新增镜头，待制作'],
        });
        continue;
      }
      const prevShot = currentShotMap.get(item.shotId)!;
      const classes = changedFields.map(field => {
        if (field.key === 'anchor_refs' && shot.audio.mode === 'tts_voiceover') {
          const prevVisualRefs = prevShot.anchor_refs.filter(id => !allVoiceIds.has(id));
          const nextVisualRefs = shot.anchor_refs.filter(id => !allVoiceIds.has(id));
          if (JSON.stringify(prevVisualRefs) === JSON.stringify(nextVisualRefs)) return 'audio' as const;
        }
        return classifyShotField(field.key, shot);
      });
      const hitVisualAnchor = shot.anchor_refs.some(id => changedVisualAnchorIds.has(id)) || (exclusionsChanged && shot.engine === 'h3_video');
      const hasMedia = classes.includes('media') || hitVisualAnchor;
      const hasAudio = classes.includes('audio');
      const hasAcceptance = classes.includes('acceptance');
      const labels = [...new Set(changedFields.map(field => field.label))];
      let action: RestoreShotImpact['action'] = 'keep';
      let redo = false;
      let reusable = false;
      const reasons: string[] = [];
      if (hasMedia) {
        redo = true;
        action = shot.engine === 'hyperframes_code' ? 'redo-code' : 'redo-video';
        if (hitVisualAnchor && !classes.includes('media')) {
          reasons.push('引用的角色/场景/道具视觉锚点变化，需要重做本镜');
        } else if (action === 'redo-code') {
          reasons.push('代码镜头内容变化，需要按新文案复核并重做渲染（恢复不会覆盖 shots/' + shot.shot_id + '/code/ 现有代码）');
        } else {
          reasons.push('制作内容变化（' + (labels.slice(0, 4).join('、') || '镜头参数') + '），需要重做视频');
        }
      } else if (hasAudio) {
        action = 'review-audio';
        reasons.push('仅旁白/台词变化，视频可复用，需复核音频、字幕与混音');
      } else if (hasAcceptance) {
        action = 'review';
        reasons.push('验收条件/约束变化，需复核审片记录');
      } else if (changedFields.length) {
        reasons.push('仅备注/说明变化，不重做媒体');
      }
      if (item.moved) reasons.push('位置移动：时间线与音频/字幕需要重排');

      if (styleChanged) {
        redo = true;
        action = shot.engine === 'hyperframes_code' ? 'redo-code' : 'redo-video';
        if (!reasons.some(text => text.includes('风格设定'))) reasons.push('风格设定变化，需要按新风格重做');
      } else if (action !== 'redo-code' && action !== 'redo-video') {
        const runtime = state.shots[shot.shot_id];
        const fileOk = Boolean(runtime?.file && existsSync(store.path(runtime.file)));
        const valid = Boolean(runtime && runtime.probe && runtime.range && fileOk);
        if (valid) {
          reusable = true;
        } else {
          redo = true;
          action = shot.engine === 'hyperframes_code' ? 'redo-code' : 'redo-video';
          reasons.push('当前项目没有完整可复用的审片素材（未生成或文件缺失），需要重新制作');
        }
      }
      impacts.push({
        shotId: shot.shot_id, title: shot.title, index: item.indexAfter, change: item.change,
        action, redo, reusable, moved: item.moved, engine: shot.engine,
        changedFields: labels, reasons,
        ...(reusable && state.shots[shot.shot_id]?.range ? { range: state.shots[shot.shot_id]!.range } : {}),
      });
    }

    // Tail-frame / video-extend dependencies propagate redo to dependent shots.
    for (let pass = 0; pass < targetScript.shots.length + 2; pass++) {
      let changed = false;
      const byId = new Map(impacts.map(impact => [impact.shotId, impact]));
      for (const shot of targetScript.shots) {
        const continuity = shot.continuity;
        if (continuity.mode !== 'tail_frame' && continuity.mode !== 'video_extend') continue;
        const fromId = continuity.from_shot_id;
        if (!fromId || fromId === shot.shot_id) continue;
        const source = byId.get(fromId);
        if (!source || !source.redo) continue;
        const dependent = byId.get(shot.shot_id);
        if (!dependent || dependent.redo) continue;
        dependent.redo = true;
        dependent.reusable = false;
        dependent.action = shot.engine === 'hyperframes_code' ? 'redo-code' : 'redo-video';
        dependent.reasons.push('依赖镜头 ' + fromId + ' 需要重做（尾帧/延续衔接）');
        changed = true;
      }
      if (!changed) break;
    }

    // Summary lists.
    if (visualAnchorsChanged) needsReview.push('视觉锚点变化：需要重新确认受影响的定妆参考，并仅重做引用它的镜头');
    if (voiceAnchorsChanged) needsReview.push('音色锚点变化：保留已定稿画面镜头，重做配音与混音');
    if (styleChanged) needsReview.push('风格设定变化：全部镜头需要按新风格重做或复核');
    if (audioStrategyChanged) needsReview.push('声音策略变化：需要重做配音、字幕与混音');
    if (audioTracksChanged) needsReview.push('配音与音乐设置变化：需要重做音频');
    if (subtitlesChanged) needsReview.push('字幕设置变化：需要重新生成字幕');
    if (overlaysChanged || transitionsChanged || masterChanged) needsReview.push('后期浮层/转场/交付参数变化：需要重做总剪辑');
    if (targetDurationChanged) needsReview.push('目标时长或容差变化：需复核总时长与镜头节奏');

    const bulkRedo = styleChanged;
    for (const impact of impacts) {
      if (impact.action === 'removed') {
        needsReview.push('已删除镜头 ' + impact.shotId + '：素材保留，已从新时间线移除，音频与字幕需要重排');
        continue;
      }
      if (impact.action === 'new') {
        needsReview.push(impact.shotId + '：新增镜头，待制作');
        continue;
      }
      if (bulkRedo && (impact.action === 'redo-code' || impact.action === 'redo-video')) {
        // Covered by the global anchors/style note.
      } else if (impact.action === 'redo-code' || impact.action === 'redo-video') {
        needsReview.push(impact.shotId + '：' + impact.reasons.join('；'));
      } else if (impact.action === 'review-audio') {
        needsReview.push(impact.shotId + '：仅旁白/台词变化，视频可复用，需复核音频、字幕与混音');
      } else if (impact.action === 'review') {
        needsReview.push(impact.shotId + '：验收条件/约束变化，需复核审片记录');
      } else if (impact.moved) {
        needsReview.push(impact.shotId + '：位置移动，素材可复用，时间线与音频/字幕需要重排');
      }
    }

    for (const impact of impacts) {
      if (impact.index === null) continue;
      if (impact.reusable) {
        const range = impact.range;
        reusableList.push(impact.shotId + '：已通过审片的成片可复用' + (range ? '（' + range.in.toFixed(2) + '–' + range.out.toFixed(2) + ' 秒）' : ''));
      }
      const shot = targetShotMap.get(impact.shotId);
      if (shot?.engine === 'hyperframes_code' && impact.changedFields.length && impact.action !== 'new') {
        pendingReviewList.push(impact.shotId + '：镜头代码目录 shots/' + impact.shotId + '/code/ 不受恢复影响，请核对源代码是否与新文案一致');
      }
      if (impact.reasons.some(reason => reason.includes('没有完整可复用'))) {
        pendingReviewList.push(impact.shotId + '：当前项目缺少完整的已审片素材或文件，旧素材仍保留可查看');
      }
    }
    if (historicalMarkdownExtra) pendingReviewList.push('旧导演稿含未进入 YAML 的手写文字，不会自动写入新剧本。');
    if (released && latestRecord && releaseAction === 'archive') pendingReviewList.push('发布记录存在但归档文件缺失，恢复时会先从现有成片补建归档并校验。');
    if (released && !latestRecord) pendingReviewList.push('该项目此前没有发布记录，恢复时会按当前成片补建归档，发布时间未知。');

    // Resume plan.
    const reviewShotIds = impacts.filter(impact => impact.index !== null && (impact.action === 'review' || impact.action === 'review-audio')).map(impact => impact.shotId);
    const recheckShotIds = impacts.filter(impact => impact.index !== null && (impact.redo || impact.action === 'review' || impact.action === 'review-audio')).map(impact => impact.shotId);
    const audioDirty = timelineChanged || voiceAnchorsChanged || audioStrategyChanged || audioTracksChanged || subtitlesChanged || impacts.some(impact => impact.index !== null && impact.action === 'review-audio');
    const postDirty = overlaysChanged || transitionsChanged || masterChanged;
    const anyRedo = impacts.some(impact => impact.index !== null && impact.redo);
    let mode: RestoreResume['mode'];
    if (needsAnchorsWorkflow) mode = 'anchors';
    else if (anyRedo) mode = 'shots';
    else if (audioDirty) mode = 'audio';
    else if (postDirty) mode = 'post';
    else mode = 'notes';
    let resumeStage: Stage;
    let resumeIndex: number;
    let resetShots: string[] = [];
    if (mode === 'anchors') {
      resumeStage = 'references_author';
      resumeIndex = 0;
      resetShots = targetScript.shots.filter(shot => impacts.some(impact => impact.shotId === shot.shot_id && impact.redo)).map(shot => shot.shot_id);
    } else if (mode === 'shots') {
      const first = impacts.find(impact => impact.index !== null && impact.redo);
      resumeIndex = first?.index ?? 0;
      resumeStage = startShot(targetScript.shots[resumeIndex]!);
      resetShots = targetScript.shots.filter(shot => impacts.some(impact => impact.shotId === shot.shot_id && impact.redo)).map(shot => shot.shot_id);
    } else if (mode === 'audio') {
      resumeStage = 'tts';
      resumeIndex = targetScript.shots.length;
    } else if (mode === 'post') {
      resumeStage = 'master_composition';
      resumeIndex = targetScript.shots.length;
    } else if (state.stage === 'script_checkpoint') {
      resumeStage = 'references_author';
      resumeIndex = 0;
    } else if (state.stage === 'released') {
      resumeStage = 'release_checkpoint';
      resumeIndex = targetScript.shots.length;
    } else {
      resumeStage = state.stage;
      resumeIndex = state.index;
    }
    const reusableShots = targetScript.shots.filter(shot =>
      impacts.some(impact => impact.shotId === shot.shot_id && impact.reusable)).map(shot => shot.shot_id);
    resume = {
      mode, stage: resumeStage, index: resumeIndex,
      resetShots, reusableShots, reviewShotIds, recheckShotIds,
    };
    counts.redo = styleChanged
      ? targetScript.shots.length
      : impacts.filter(impact => impact.index !== null && impact.redo).length;
    counts.review = reviewShotIds.length;
    counts.reusable = reusableShots.length;
  } else if (targetScript && currentScript && sameAsCurrent) {
    resume = { mode: 'notes', stage: state.stage === 'released' ? 'release_checkpoint' : 'references_author', index: state.stage === 'released' ? targetScript.shots.length : 0, resetShots: [], reusableShots: [], reviewShotIds: [], recheckShotIds: [] };
  }
  counts.pendingReview = pendingReviewList.length;

  const summary = {
    restore: ['剧本、分镜、台词、制作参数', '导演稿（script.md 与同步基准将从新剧本重新生成）'],
    preserve: [
      '镜头代码、原始素材、旧成片、生成记录与费用账本',
      '项目设置 project.yaml、原始需求 source/brief.md 与当前审核偏好',
      '已发布成片的交付记录（未重新发布前不切换默认交付）',
    ],
    needsReview, reusable: reusableList, pendingReview: pendingReviewList,
  };

  // Stable plan binding (no planId, no timestamps).
  const binding = {
    v: 1,
    root: process.platform === 'win32' ? root.toLowerCase() : root,
    projectId: project?.project_id ?? null,
    targetCommit,
    targetScriptSha: targetParsed.sha,
    currentRevision: state.revision,
    serial: state.serial,
    head,
    scriptSha: currentSha,
    docSha,
    dirty,
    newRevision,
    note: note ?? '',
    pendingPlan: state.pendingRestoreConfirmation?.planId ?? null,
    resume: {
      mode: resume.mode, stage: resume.stage, index: resume.index,
      resetShots: resume.resetShots, reusableShots: resume.reusableShots,
    },
    release: {
      action: releaseAction, revision: releaseRevision, sha256: releaseSha,
      outputPath: releaseOutput, archivePath: releaseArchive,
    },
    blocks: blocks.map(block => block.code).sort(),
    impacts: impacts.map(impact => ({ id: impact.shotId, index: impact.index, action: impact.action, redo: impact.redo, reusable: impact.reusable })),
    counts,
  };
  const planHash = sha256(canonicalJson(binding));
  const planId = randomUUID();
  const expiresAtMs = nowMs + RESTORE_PLAN_TTL_MS;

  const targetRevision = targetScript?.revision ?? null;
  const targetRestoredFrom = targetEntry ? parseRestoreMetadata(targetEntry.subject, targetEntry.body) : undefined;
  const currentCommitEntry = currentSha ? commitList.find(item => {
    const parsed = parseCommitScript(root, item.commit);
    return parsed.sha === currentSha && parsed.script?.revision === state.revision;
  }) : undefined;
  const currentCommit = currentCommitEntry?.commit ?? head;
  const projectTitle = project?.title ?? '';
  const restorable = blocks.length === 0 && Boolean(targetScript) && Boolean(validatedScript) && !sameAsCurrent;

  const preview: RestorePreview = {
    planId, planHash,
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
    generatedAt: new Date(nowMs).toISOString(),
    restorable,
    sameAsCurrent,
    project: { id: project?.project_id ?? '', title: projectTitle },
    current: {
      revision: state.revision,
      commit: currentCommit,
      shortCommit: currentCommit ? currentCommit.slice(0, 7) : null,
      head,
      scriptSha256: currentSha,
      docSha256: docSha,
      serial: state.serial,
      dirty,
      stage: state.stage,
    },
    target: {
      commit: targetCommit,
      shortCommit: targetEntry?.shortCommit ?? targetCommit.slice(0, 7),
      revision: targetRevision,
      committedAt: targetEntry?.committedAt ?? '',
      subject: targetEntry?.subject ?? '',
      summary: targetEntry ? versionSummary(targetEntry.subject, targetRestoredFrom) : '',
      ...(targetRestoredFrom ? { restoreFrom: targetRestoredFrom } : {}),
    },
    newRevision,
    ...(note ? { note } : {}),
    release,
    summary,
    counts,
    shots: impacts,
    resume,
    blocks,
    warnings,
    ...(historicalMarkdownExtra ? { historicalMarkdownExtra } : {}),
    ...(historicalMarkdownSource ? { historicalMarkdownSource } : {}),
    ...(historicalMarkdownNote ? { historicalMarkdownNote } : {}),
    reviewMarkdown: '',
  };
  preview.reviewMarkdown = buildReviewMarkdown(preview);
  return preview;
}

function buildReviewMarkdown(preview: RestorePreview): string {
  const lines: string[] = [];
  const targetRev = preview.target.revision != null ? 'V' + preview.target.revision : preview.target.shortCommit;
  lines.push('# 恢复剧本预览：' + targetRev + ' → V' + preview.newRevision);
  lines.push('');
  lines.push('- 项目：' + preview.project.id + (preview.project.title ? '（' + preview.project.title + '）' : ''));
  lines.push('- 当前工作稿：V' + preview.current.revision + (preview.current.shortCommit ? ' · ' + preview.current.shortCommit : ''));
  lines.push('- 恢复来源：' + targetRev + ' · ' + preview.target.shortCommit + (preview.target.restoreFrom ? '（本身为恢复版本）' : ''));
  lines.push('- 发布记录：' + preview.release.summary);
  lines.push('');
  if (preview.blocks.length) {
    lines.push('## 当前无法恢复');
    for (const block of preview.blocks) {
      lines.push('- [' + block.code + '] ' + block.message + (block.action ? '（建议：' + block.action + '）' : ''));
    }
    lines.push('');
    lines.push('本次不会修改任何项目文件。');
    return lines.join('\n');
  }
  if (preview.sameAsCurrent) return lines.join('\n') + '目标版本与当前工作稿内容相同，不会创建空版本。';
  lines.push('## 将恢复');
  for (const item of preview.summary.restore) lines.push('- ' + item);
  lines.push('');
  lines.push('## 将保留');
  for (const item of preview.summary.preserve) lines.push('- ' + item);
  lines.push('');
  lines.push('## 需复核');
  if (preview.summary.needsReview.length) for (const item of preview.summary.needsReview) lines.push('- ' + item);
  else lines.push('- 无需重做或重新审片');
  lines.push('');
  lines.push('## 可复用');
  if (preview.summary.reusable.length) for (const item of preview.summary.reusable) lines.push('- ' + item);
  else lines.push('- 无可直接复用的成片');
  lines.push('');
  if (preview.summary.pendingReview.length) {
    lines.push('## 待核实');
    for (const item of preview.summary.pendingReview) lines.push('- ' + item);
    lines.push('');
  }
  if (preview.historicalMarkdownExtra) {
    lines.push('## 仅存在于旧导演稿的手写文字（不会自动写入新剧本）');
    lines.push('');
    lines.push('~~~text');
    lines.push(preview.historicalMarkdownExtra);
    lines.push('~~~');
    lines.push('');
  }
  if (preview.warnings.length) {
    lines.push('## 注意');
    for (const item of preview.warnings) lines.push('- ' + item);
    lines.push('');
  }
  lines.push('本次仅创建新剧本版本，不启动生成、超分或发布。');
  lines.push('确认后新稿停在剧本确认，必须由导演明确确认才会继续制作。');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Apply (called inside store.lock and the engine queue)
// ---------------------------------------------------------------------------

function duplicateResult(root: string, planId: string, record: RestoreLogRecord): RestoreApplyResult {
  const commit = findRestoreCommit(root, planId) ?? gitHead(root) ?? '';
  const restoredMessage = '已存在 V' + record.new_revision + '（内容来自 V' + (record.target_revision ?? '?') + '），本次未重复提交。' +
    (record.release?.present ? '原成片已保留。' : '');
  return {
    ok: true, duplicate: true, planId,
    revision: record.new_revision,
    commit,
    fromRevision: record.from_revision,
    targetRevision: record.target_revision ?? 0,
    restoredFromCommit: record.target_commit,
    release: record.release ?? null,
    message: restoredMessage,
    stage: 'script_checkpoint',
    requiresConfirmation: true,
  };
}

function applyRestoreState(
  store: ProjectStore, state: WorkflowState, currentScript: Script, validatedScript: Script, preview: RestorePreview,
  meta: { planId: string; targetCommit: string; note?: string },
): void {
  const targetShots = validatedScript.shots;
  const targetIds = new Set(targetShots.map(shot => shot.shot_id));
  const at = new Date().toISOString();
  const mode = preview.resume.mode;
  const resetShots = new Set(preview.resume.resetShots);

  state.explicitRequests.vsrShots = state.explicitRequests.vsrShots.filter(id => targetIds.has(id));
  state.explicitRequests.interpolateShots = state.explicitRequests.interpolateShots.filter(id => targetIds.has(id));
  for (const id of Object.keys(state.shotUpscales ?? {})) if (!targetIds.has(id)) delete state.shotUpscales![id];
  for (const id of Object.keys(state.interpolation?.shots ?? {})) if (!targetIds.has(id)) delete state.interpolation!.shots[id];
  state.feedback = undefined;
  for (const shot of targetShots) {
    const runtime = state.shots[shot.shot_id];
    if (runtime && runtime.resumeReady !== undefined) delete runtime.resumeReady;
  }

  // Keep unchanged visual anchors & voices; update voice bindings for target script.
  const curVisual = new Map(currentScript.anchors.entities.filter(e => e.kind !== 'voice').map(e => [e.anchor_id, e]));
  const nextVisual = new Map(validatedScript.anchors.entities.filter(e => e.kind !== 'voice').map(e => [e.anchor_id, e]));
  for (const id of Object.keys(state.anchors)) {
    const prev = curVisual.get(id);
    const next = nextVisual.get(id);
    if (!next || !prev || canonicalJson(prev) !== canonicalJson(next)) delete state.anchors[id];
  }
  const curVoice = new Map(currentScript.anchors.entities.filter(e => e.kind === 'voice').map(e => [e.anchor_id, e]));
  const nextVoices: Record<string, string> = {};
  for (const entity of validatedScript.anchors.entities.filter(e => e.kind === 'voice')) {
    const prev = curVoice.get(entity.anchor_id);
    const changed = !prev || canonicalJson(prev) !== canonicalJson(entity);
    const hadExplicit = Boolean(prev?.voice_spec?.voice_id);
    const resolvedId = entity.voice_spec?.voice_id ?? (hadExplicit ? undefined : state.voices[entity.anchor_id]);
    if (resolvedId) {
      Object.defineProperty(nextVoices, entity.anchor_id, { value: resolvedId, enumerable: true, configurable: true, writable: true });
      if (changed && state.voiceSamples) delete state.voiceSamples[entity.anchor_id];
    }
  }
  state.voices = nextVoices;

  if (mode === 'anchors') {
    state.imageQueue = [];
    for (const shot of targetShots) {
      if (!resetShots.has(shot.shot_id)) {
        const runtime = state.shots[shot.shot_id];
        if (runtime?.file && runtime.probe && runtime.range) runtime.resumeReady = true;
        continue;
      }
      const previous = state.shots[shot.shot_id];
      invalidateShotDerived(state, shot.shot_id, 'script_restored', { vsr: true, keepMaster: true });
      state.shots[shot.shot_id] = { attempt: (previous?.attempt ?? 0) + 1 };
    }
    invalidateMasterDerived(state, 'script_restored', { keepMaster: false });
    state.upscale = undefined;
    state.audio = {};
    state.composition = undefined;
    state.resumeAfterShots = undefined;
  } else if (mode === 'shots') {
    for (const shot of targetShots) {
      if (!resetShots.has(shot.shot_id)) continue;
      const previous = state.shots[shot.shot_id];
      invalidateShotDerived(state, shot.shot_id, 'script_restored', { vsr: true, keepMaster: true });
      state.shots[shot.shot_id] = { attempt: (previous?.attempt ?? 0) + 1 };
    }
    for (let index = preview.resume.index; index < targetShots.length; index++) {
      const id = targetShots[index]!.shot_id;
      if (resetShots.has(id)) continue;
      const runtime = state.shots[id];
      if (runtime) runtime.resumeReady = true;
    }
    invalidateMasterDerived(state, 'script_restored', { keepMaster: false });
    state.upscale = undefined;
    state.audio = {};
    state.composition = undefined;
    state.resumeAfterShots = undefined;
  } else if (mode === 'audio') {
    invalidateMasterDerived(state, 'script_restored', { keepMaster: false });
    state.upscale = undefined;
    state.audio = {};
    state.composition = undefined;
    state.resumeAfterShots = undefined;
  } else if (mode === 'post') {
    invalidateMasterDerived(state, 'script_restored', { keepMaster: false });
    state.upscale = undefined;
    state.composition = undefined;
    state.resumeAfterShots = undefined;
  }

  state.stage = 'script_checkpoint';
  state.index = 0;
  state.serial++;
  state.restoredFrom = {
    revision: preview.target.revision ?? 0,
    commit: meta.targetCommit,
    fromRevision: preview.current.revision,
    planId: meta.planId,
    ...(meta.note ? { note: meta.note } : {}),
    at,
  };
  state.pendingRestoreConfirmation = {
    planId: meta.planId,
    targetCommit: meta.targetCommit,
    targetRevision: preview.target.revision ?? 0,
    fromRevision: preview.current.revision,
    newRevision: validatedScript.revision,
    ...(meta.note ? { note: meta.note } : {}),
    mode,
    resumeStage: preview.resume.stage,
    resumeIndex: preview.resume.index,
    createdAt: at,
  };
  void store;
}

export async function applyScriptRestore(store: ProjectStore, input: RestoreApplyInput): Promise<RestoreApplyResult> {
  const root = store.root;
  const targetCommit = safeGitCommit(input.targetCommit);
  const planId = String(input.planId ?? '').trim();
  const planHash = String(input.planHash ?? '').trim().toLowerCase();
  if (!planId || planId.length > 80) throw new WorkflowError('INVALID_INPUT', 'A valid restore planId is required');
  if (!/^[a-f0-9]{64}$/.test(planHash)) throw new WorkflowError('INVALID_INPUT', 'A valid restore planHash is required');
  if (!Number.isFinite(input.expiresAtMs)) throw new WorkflowError('INVALID_INPUT', 'A valid expiresAt is required');
  const note = input.note?.trim() || undefined;

  // Idempotency first: a committed plan id always returns the same new version, even after expiry.
  const priorLog = readRestoreLog(root);
  const priorRecord = priorLog.find(record => record.plan_id === planId);
  if (priorRecord) return duplicateResult(root, planId, priorRecord);
  const markerCommit = findRestoreCommit(root, planId);
  if (markerCommit) {
    const commits = gitListFileHistory(root, SCRIPT_YAML);
    const marker = commits.find(item => item.commit === markerCommit);
    if (marker) {
      const meta = parseRestoreMetadata(marker.subject, marker.body);
      const parsed = parseCommitScript(root, markerCommit);
      const fromRev = Number(commitBodyField(marker.body, 'MVW-Restore-From-Revision') ?? '0');
      const releaseSummary = latestReleaseSummary(store, null);
      return {
        ok: true, duplicate: true, planId,
        revision: parsed.script?.revision ?? 0,
        commit: markerCommit,
        fromRevision: Number.isFinite(fromRev) ? fromRev : 0,
        targetRevision: meta?.revision ?? 0,
        restoredFromCommit: meta?.commit ?? '',
        release: releaseSummary.present
          ? { present: true, known: releaseSummary.known, revision: releaseSummary.revision, outputPath: releaseSummary.outputPath, archivePath: releaseSummary.archivePath, sha256: releaseSummary.sha256, action: 'reuse' }
          : null,
        message: '已存在 V' + (parsed.script?.revision ?? '?') + '（内容来自 V' + (meta?.revision ?? '?') + '），本次未重复提交。',
        stage: 'script_checkpoint', requiresConfirmation: true,
      };
    }
  }

  if (Date.now() > input.expiresAtMs) {
    throw new WorkflowError('RESTORE_PLAN_EXPIRED', '恢复预览已超过 15 分钟有效期，请重新生成预览并确认');
  }

  const state = store.state();
  const preview = await buildRestorePreview(store, state, { targetCommit, ...(note ? { note } : {}) }, { ignoreLock: true });
  const headNow = gitIsRepository(root) ? gitHead(root) : null;
  if (preview.planHash !== planHash) {
    throw new WorkflowError('RESTORE_PLAN_STALE', '项目状态或目标版本已变化，恢复预览已失效，请重新预览并确认');
  }
  if (state.serial !== input.expectedSerial || state.revision !== input.expectedRevision || headNow !== input.expectedHead) {
    throw new WorkflowError('RESTORE_PLAN_STALE', '项目修订、序列号或提交已变化，恢复预览已失效，请重新预览并确认');
  }
  if (preview.blocks.length) {
    const first = preview.blocks[0]!;
    throw new WorkflowError(first.code, preview.blocks.map(block => block.message).join('；'));
  }
  if (preview.sameAsCurrent) throw new WorkflowError('RESTORE_IDENTICAL', '内容已相同，不创建空版本');
  if (!preview.restorable) throw new WorkflowError('RESTORE_BLOCKED', '恢复预览未通过校验，请重新预览');

  const project = store.project();
  let briefText: string | undefined;
  if (state.briefSha256) {
    try { briefText = store.brief(state); }
    catch { throw new WorkflowError('SOURCE_BRIEF_CHANGED', '原始需求 source/brief.md 与项目记录不一致，恢复已停止'); }
  }
  const targetParsed = parseCommitScript(root, targetCommit);
  if (!targetParsed.script) throw new WorkflowError('RESTORE_TARGET_INCOMPATIBLE', '目标历史版本无法按当前结构解析');
  const currentScript = store.script(state);
  if (!currentScript) throw new WorkflowError('STATE_UNAVAILABLE', '当前项目还没有已确定的剧本版本');
  if (currentScript.revision !== preview.current.revision) {
    throw new WorkflowError('RESTORE_PLAN_STALE', '当前修订已变化，请重新预览');
  }

  const validated = store.validate(buildRestoreCandidate(targetParsed.script, project, state), project, state, briefText);

  // Archive the published delivery before any script write (stop on failure).
  let releaseSnapshot: RestoreReleaseSnapshot | null = null;
  let releaseEnsure: EnsureReleaseResult | null = null;
  if (preview.release.present) {
    const existingRecords = readReleaseRecords(root);
    const latestExisting = existingRecords.length ? existingRecords[existingRecords.length - 1]! : null;
    try {
      // Reuse or repair the release record that belongs to the delivered film; never create a record for the current draft.
      releaseEnsure = await ensurePublishedRelease(store, state, project, currentScript, {
        source: preview.release.known ? 'restore-archive' : 'restore-backfill',
        publishedAt: null,
        existingRecord: latestExisting,
      });
    } catch (error) {
      if (error instanceof WorkflowError && error.code === 'RESTORE_ARCHIVE_FAILED') throw error;
      throw new WorkflowError('RESTORE_ARCHIVE_FAILED', '无法归档已发布成片：' + shortenError(error));
    }
    const record = releaseEnsure.record;
    releaseSnapshot = {
      present: true,
      known: preview.release.known || record.revision != null,
      revision: record.revision ?? preview.release.revision,
      outputPath: record.output_path ?? preview.release.outputPath,
      archivePath: record.archive_path ?? preview.release.archivePath,
      sha256: record.sha256 ?? preview.release.sha256,
      action: preview.release.action,
    };
  }

  const fromRevision = state.revision;
  const targetRevision = preview.target.revision ?? 0;
  applyRestoreState(store, state, currentScript, validated.script, preview, { planId, targetCommit, ...(note ? { note } : {}) });

  const newRecord: RestoreLogRecord = {
    plan_id: planId,
    status: 'committed',
    target_commit: targetCommit,
    target_revision: preview.target.revision,
    from_revision: fromRevision,
    new_revision: validated.script.revision,
    ...(note ? { note } : {}),
    release: releaseSnapshot,
    created_at: new Date().toISOString(),
  };
  const restores = [...priorLog.filter(record => record.plan_id !== planId), newRecord];
  const extraWrites: [string, string][] = [
    [RESTORE_LOG, JSON.stringify({ schema_version: 1, restores }, null, 2) + '\n'],
  ];
  if (releaseEnsure && releaseEnsure.changed) {
    extraWrites.push([RELEASE_LOG, serializeReleaseRecords(releaseEnsure.records)]);
  }

  const title = RESTORE_TITLE + 'V' + targetRevision + ' as V' + validated.script.revision;
  const bodyLines = [
    'MVW-Restore-From: ' + targetCommit,
    'MVW-Restore-Revision: ' + targetRevision,
    'MVW-Restore-Plan: ' + planId,
    'MVW-Restore-From-Revision: ' + fromRevision,
  ];
  if (note) bodyLines.push('MVW-Restore-Note: ' + note.replace(/\r?\n/g, ' ').slice(0, 400));
  const message = title + '\n\n' + bodyLines.join('\n');

  const ownedPaths = [SCRIPT_YAML, SCRIPT_MD, 'script.baseline.md', 'ledger/plan-audit.json', 'ledger/state.json', RESTORE_LOG];
  if (releaseEnsure && releaseEnsure.changed) ownedPaths.push(RELEASE_LOG);
  if (existsSync(store.path('script.preview.html'))) ownedPaths.push('script.preview.html');

  store.writeScript(project, state, validated, preview.current.docSha256 ?? undefined, {
    message, ownedPaths, extraWrites, includeProject: false,
  });
  const commit = gitHead(root) ?? '';
  const successMessage = '已创建 V' + validated.script.revision + '，内容来自 V' + targetRevision + '。' + (preview.release.present ? '原成片已保留。' : '');
  return {
    ok: true, duplicate: false, planId,
    revision: validated.script.revision,
    commit,
    fromRevision,
    targetRevision,
    restoredFromCommit: targetCommit,
    release: releaseSnapshot,
    message: successMessage,
    stage: 'script_checkpoint',
    requiresConfirmation: true,
  };
}
