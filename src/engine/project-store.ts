import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { stringify } from 'yaml';
import { type Project, projectSchema } from '../schemas/project.js';
import { scriptSchema, type Script } from '../schemas/script.js';
import type { Providers } from '../schemas/providers.js';
import { auditPlan } from '../init-stage/plan-audit.js';
import { renderHtml, renderMarkdown } from '../init-stage/doc-renderer.js';
import { checkDirty } from '../init-stage/dirty-check.js';
import { gitInit, gitCommit, gitCommitPaths } from '../storage/git.js';
import { atomicWrite, hasCode, readJson, readYaml, sha256, WorkflowError, writeJson, writeYaml, isInsideProject } from '../storage/fs-store.js';
import type { WorkflowState } from './workflow-state.js';
import { pendingMasterInterpolation, pendingShotInterpolationIds } from './stage-flow.js';

const statePath = 'ledger/state.json';
const journalPath = 'ledger/script-transaction.json';
const briefPath = 'source/brief.md';
const baselinePath = 'script.baseline.md';

interface Transaction {
  writes: [string, string][];
  expectedDocHash?: string;
  resultingDocHash: string;
  message: string;
  /** When present, recovery commits only these paths and leaves unrelated staged/unstaged changes untouched. */
  ownedPaths?: string[];
}

export interface WriteScriptOptions {
  message?: string;
  ownedPaths?: string[];
  extraWrites?: [string, string][];
  /** Default true. Script restore keeps the current project.yaml untouched. */
  includeProject?: boolean;
}

/**
 * Fill interpolation requests/completions for ledgers written before per-target interpolation existed.
 * Legacy completions are marked `unverified`: they are re-checked against the media before reuse, never trusted blindly.
 */
function migrateInterpolation(state: WorkflowState, legacyMultiplier: number) {
  const interpolation = state.interpolation ?? (state.interpolation = { shots: {} });
  interpolation.shots ??= {};
  const multiplierOf = (path: string | undefined, fallback?: number) => {
    const match = path ? /[.-]x(\d+)/.exec(path) : null;
    return match ? Number(match[1]) : fallback;
  };
  const legacyAt = new Date(0).toISOString();
  for (const shotId of state.explicitRequests.interpolateShots) {
    if (!interpolation.shots[shotId]) {
      interpolation.shots[shotId] = { multiplier: legacyMultiplier, requestedAt: legacyAt };
    }
  }
  for (const [shotId, runtime] of Object.entries(state.shots ?? {})) {
    if (!runtime.interpolated) continue;
    const target = interpolation.shots[shotId] ?? (interpolation.shots[shotId] = {
      multiplier: multiplierOf(runtime.interpolated, legacyMultiplier)!, requestedAt: legacyAt,
    });
    if (!target.completed) {
      target.completed = {
        status: 'unverified', multiplier: multiplierOf(runtime.interpolated, legacyMultiplier)!, sourcePath: '',
        outputPath: runtime.interpolated, createdAt: legacyAt,
      };
    }
  }
  for (const shotId of Object.keys(interpolation.shots)) {
    if (!state.explicitRequests.interpolateShots.includes(shotId)) state.explicitRequests.interpolateShots.push(shotId);
  }
  if (state.explicitRequests.interpolateMaster && !interpolation.master) {
    interpolation.master = { multiplier: legacyMultiplier, requestedAt: legacyAt };
  }
  if (interpolation.master && !interpolation.master.completed && state.output?.includes('master.x')) {
    const outputMultiplier = multiplierOf(state.output);
    // Only treat the current output pointer as a legacy completion when it matches the requested multiplier.
    if (outputMultiplier !== undefined && outputMultiplier === interpolation.master.multiplier) {
      interpolation.master.completed = {
        status: 'unverified', multiplier: outputMultiplier, sourcePath: '', outputPath: state.output, createdAt: legacyAt,
      };
    }
  }
}

export class ProjectStore {
  readonly root: string;
  constructor(root: string, private readonly config: Providers) {
    this.root = resolve(root);
  }

  path(file: string) { return isInsideProject(this.root, file); }

  private acquireProjectLock(lock: string): number {
    try {
      return openSync(lock, 'wx');
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
    const busy = new WorkflowError('PROJECT_BUSY', 'A workflow operation holds the project lock');
    const recovery = lock + '.recovery';
    let recoveryFd: number;
    try {
      recoveryFd = openSync(recovery, 'wx');
    } catch (error) {
      if (hasCode(error, 'EEXIST')) throw busy;
      throw error;
    }
    try {
      if (existsSync(lock)) {
        let pid: number;
        try {
          pid = readJson<{ pid: number }>(lock).pid;
        } catch {
          throw busy;
        }
        if (!Number.isSafeInteger(pid) || pid <= 0) throw busy;
        let dead = false;
        try {
          process.kill(pid, 0);
        } catch (error) {
          dead = hasCode(error, 'ESRCH');
        }
        if (!dead) throw busy;
        rmSync(lock);
      }
      try {
        return openSync(lock, 'wx');
      } catch (error) {
        if (hasCode(error, 'EEXIST')) throw busy;
        throw error;
      }
    } finally {
      closeSync(recoveryFd);
      rmSync(recovery, { force: true });
    }
  }

  async lock<T>(operation: () => T | Promise<T>): Promise<T> {
    if (!existsSync(this.path(statePath))) throw new WorkflowError('PROJECT_NOT_FOUND', this.root);
    const lock = this.path('ledger/.workflow.lock');
    const fd = this.acquireProjectLock(lock);
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
      this.recoverScript();
      return await operation();
    } finally {
      closeSync(fd);
      rmSync(lock, { force: true });
    }
  }

  project() { return projectSchema.parse(readYaml(this.path('project.yaml'))); }
  state(): WorkflowState {
    const state = readJson<WorkflowState>(this.path(statePath));
    // Ledgers written before frame interpolation existed carry no interpolation fields.
    const requests = state.explicitRequests ?? ({} as WorkflowState['explicitRequests']);
    state.explicitRequests = {
      vsrShots: requests.vsrShots ?? [],
      upscale2k: requests.upscale2k ?? false,
      ...(requests.upscaleModel === undefined ? {} : { upscaleModel: requests.upscaleModel }),
      interpolateShots: requests.interpolateShots ?? [],
      interpolateMaster: requests.interpolateMaster ?? false,
      interpolateMultiplier: requests.interpolateMultiplier ?? 2,
    };
    // Review policy defaults: code video confirms each style once; AI video keeps per-shot review.
    state.reviewPolicy = {
      codeVideo: state.reviewPolicy?.codeVideo ?? 'style_once',
      aiVideo: state.reviewPolicy?.aiVideo ?? 'per_shot',
    };
    state.styleGroups ??= {};
    migrateInterpolation(state, state.explicitRequests.interpolateMultiplier ?? 2);
    // Resume pending post-processing that older ledgers left behind without a matching stage.
    if (state.stage === 'tts' && pendingShotInterpolationIds(state).length) state.stage = 'interpolate';
    if (state.stage === 'release_checkpoint' && pendingMasterInterpolation(state)) state.stage = 'interpolate_master';
    return state;
  }

  script(state: WorkflowState): Script | undefined {
    if (!state.revision) return undefined;
    const raw = readFileSync(this.path('script.yaml'), 'utf8');
    if (state.scriptSha256 && sha256(raw) !== state.scriptSha256) {
      throw new WorkflowError('CANONICAL_SCRIPT_CHANGED', 'Use an import or script sync ticket to change script.yaml');
    }
    const script = scriptSchema.parse(readYaml(this.path('script.yaml')));
    if (script.revision !== state.revision) throw new WorkflowError('SCRIPT_REVISION_MISMATCH', 'Canonical revision does not match state');
    return script;
  }

  brief(state: WorkflowState): string | undefined {
    if (!state.briefSha256) return undefined;
    const raw = readFileSync(this.path(briefPath), 'utf8');
    if (sha256(raw) !== state.briefSha256) throw new WorkflowError('SOURCE_BRIEF_CHANGED', 'Restore the immutable source/brief.md');
    return raw;
  }

  validate(raw: unknown, project: Project, state: WorkflowState, brief: string | undefined) {
    const script = scriptSchema.parse(raw);
    if (script.project_id !== project.project_id) throw new WorkflowError('SCRIPT_PROJECT_MISMATCH', 'Script project_id must match project.yaml');
    if (script.revision !== state.revision + 1) throw new WorkflowError('SCRIPT_REVISION_MISMATCH', 'Expected script revision ' + (state.revision + 1));
    if (script.source.init_mode !== state.initMode) throw new WorkflowError('SCRIPT_INIT_MODE_MISMATCH', 'Script init_mode must match the project');
    if (brief !== undefined) {
      if ((script.source.brief_path && script.source.brief_path !== briefPath) ||
          (script.source.brief_sha256 && script.source.brief_sha256 !== state.briefSha256)) {
        throw new WorkflowError('SOURCE_BRIEF_CHANGED', 'Script source must reference the original brief');
      }
      script.source.brief_path = briefPath;
      script.source.brief_sha256 = state.briefSha256;
    } else if (script.source.brief_path || script.source.brief_sha256) {
      throw new WorkflowError('SOURCE_BRIEF_MISSING', 'Script references a source brief that was not provided');
    }
    const audit = auditPlan(script, project, { brief, model: project.videoModel ?? this.config.minimax.video.defaultModel });
    if (!audit.passed) throw new WorkflowError('PLAN_AUDIT_FAILED', JSON.stringify(audit.issues));
    return { script, audit };
  }

  init(project: Project, state: WorkflowState, brief: string | undefined, rawScript?: unknown) {
    const validated = rawScript === undefined ? undefined : this.validate(rawScript, project, state, brief);
    mkdirSync(this.root, { recursive: true });
    if (readdirSync(this.root).length) throw new WorkflowError('PROJECT_DIR_NOT_EMPTY', this.root);
    gitInit(this.root);
    atomicWrite(this.path('.gitignore'), [
      'ledger/.lock*', 'ledger/.workflow.lock*', journalPath, 'ledger/files-cache.json',
      '*.tmp', '*.mp4', '*.mov', '*.mp3', '*.wav', '*.m4a', '*.png', '*.jpg', '*.jpeg', '*.webp', '*.heic', '*.heif', '',
    ].join('\n'));
    writeYaml(this.path('project.yaml'), project);
    if (brief !== undefined) atomicWrite(this.path(briefPath), brief);
    writeJson(this.path('assets/manifest.json'), { schema_version: 1, assets: {} });
    this.save(state);
    if (validated) this.writeScript(project, state, validated);
    else gitCommit(this.root, 'Initialize video project');
  }

  dirty(state: WorkflowState) {
    const dirty = checkDirty(this.root, state.humanDocSha256);
    this.brief(state);
    return dirty;
  }

  writeScript(project: Project, state: WorkflowState, validated: ReturnType<ProjectStore['validate']>, expected?: string, options: WriteScriptOptions = {}) {
    const { script, audit } = validated;
    const markdown = renderMarkdown(script, project);
    const raw = stringify(script);
    state.humanDocSha256 = sha256(markdown);
    state.revision = script.revision;
    state.scriptSha256 = sha256(raw);
    const writes: Transaction['writes'] = [['script.yaml', raw]];
    if (options.includeProject !== false) writes.push(['project.yaml', stringify(project)]);
    writes.push(
      ['ledger/plan-audit.json', JSON.stringify(audit, null, 2) + '\n'],
      [baselinePath, markdown],
      [statePath, JSON.stringify(state, null, 2) + '\n'],
    );
    if (existsSync(this.path('script.preview.html'))) writes.push(['script.preview.html', renderHtml(script, project)]);
    for (const [file, content] of options.extraWrites ?? []) writes.push([file, content]);
    const transaction: Transaction = {
      writes,
      expectedDocHash: expected,
      resultingDocHash: state.humanDocSha256,
      message: options.message ?? 'Update canonical script to revision ' + script.revision,
      ...(options.ownedPaths?.length ? { ownedPaths: options.ownedPaths } : {}),
    };
    writes.unshift(['script.md', markdown]);
    writeJson(this.path(journalPath), transaction);
    this.recoverScript();
  }

  private recoverScript() {
    if (!existsSync(this.path(journalPath))) return;
    const plan = readJson<Transaction>(this.path(journalPath));
    const doc = this.path('script.md');
    const current = existsSync(doc) ? sha256(readFileSync(doc)) : undefined;
    if (current !== plan.expectedDocHash && current !== plan.resultingDocHash) {
      throw new WorkflowError('HUMAN_DOC_EDIT_DETECTED', 'script.md changed during a script transaction. Preserve the edit before recovering.');
    }
    for (const [file, content] of plan.writes) {
      if (file === 'script.md' && current === plan.resultingDocHash) continue;
      atomicWrite(this.path(file), content);
    }
    if (plan.ownedPaths?.length) {
      const existing = plan.ownedPaths.filter(file => existsSync(this.path(file)));
      if (existing.length) gitCommitPaths(this.root, existing, plan.message);
      else gitCommit(this.root, plan.message);
    } else {
      gitCommit(this.root, plan.message);
    }
    rmSync(this.path(journalPath), { force: true });
  }

  save(state: WorkflowState, message?: string) {
    writeJson(this.path(statePath), state);
    if (message) gitCommit(this.root, message);
  }
}

