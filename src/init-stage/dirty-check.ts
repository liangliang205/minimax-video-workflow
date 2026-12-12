import { existsSync, readFileSync } from 'node:fs';
import type { Project } from '../schemas/project.js';
import { ledgerStateSchema } from '../schemas/ledger.js';
import { scriptSchema, type Script } from '../schemas/script.js';
import { isInsideProject, readJson, readYaml, sha256 } from '../storage/fs-store.js';
import { renderMarkdown } from './doc-renderer.js';
import { PLAN_AUDIT_RELATIVE } from './plan-audit.js';

export const SCRIPT_YAML_RELATIVE = 'script.yaml';
export const SCRIPT_MD_RELATIVE = 'script.md';
export const SCRIPT_BASELINE_RELATIVE = 'script.baseline.md';
export const SCRIPT_PREVIEW_RELATIVE = 'script.preview.html';
export const LEDGER_STATE_RELATIVE = 'ledger/state.json';
export const SOURCE_BRIEF_METADATA_RELATIVE = 'ledger/source-brief.json';
export const PROJECT_YAML_RELATIVE = 'project.yaml';

/**
 * Where the render baseline comes from, in order:
 * 1. `expectedHash` passed by the caller / engine (normally `ledger/state.json#humanDocSha256`);
 * 2. `script.baseline.md` on disk — the engine-owned snapshot of the last clean render.
 */
export type BaselineSource = 'expected' | 'baseline' | 'none';

export interface DirtyCheckResult {
  dirty: boolean;
  /** Current sha256 of script.md (equal to the expected hash when not dirty). */
  sha256: string;
  /** Unified diff baseline → current script.md ("" when clean). */
  diff: string;
  /** Current script.md content ("" when absent). */
  markdown: string;
  baselineSource: BaselineSource;
  baselineSha256?: string;
  exists: boolean;
}

export interface CheckDirtyOptions {
  /** Project record used to re-render the clean baseline when no baseline file exists (defaults to `project.yaml`). */
  project?: Project;
}

export function ledgerStatePath(root: string): string {
  return isInsideProject(root, LEDGER_STATE_RELATIVE);
}

/** `ledger/state.json#humanDocSha256` (undefined when absent). */
export function readHumanDocSha256(root: string): string | undefined {
  const path = ledgerStatePath(root);
  if (!existsSync(path)) return undefined;
  return ledgerStateSchema.parse(readJson(path)).humanDocSha256;
}

function readOrEmpty(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

/** Unified diff (3 lines of context, `---`/`+++` headers) via a deterministic LCS. */
export function unifiedDiff(before: string, after: string, beforeLabel = 'a/script.md', afterLabel = 'b/script.md', context = 3): string {
  if (before === after) return '';
  // Trailing newline does not create a phantom empty line in the hunk counts.
  const a = before.replace(/\n$/u, '').split('\n');
  const b = after.replace(/\n$/u, '').split('\n');
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  type Op = { type: ' ' | '-' | '+'; line: string; a: number; b: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: ' ', line: a[i]!, a: i, b: j });
      i += 1;
      j += 1;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      ops.push({ type: '-', line: a[i]!, a: i, b: j });
      i += 1;
    } else {
      ops.push({ type: '+', line: b[j]!, a: i, b: j });
      j += 1;
    }
  }
  while (i < n) ops.push({ type: '-', line: a[i]!, a: i, b: j }), (i += 1);
  while (j < m) ops.push({ type: '+', line: b[j]!, a: i, b: j }), (j += 1);

  const changed = ops.map((op, index) => (op.type === ' ' ? -1 : index)).filter(index => index >= 0);
  if (!changed.length) return '';
  if (!before) {
    // No known baseline: present the whole current document as one added hunk (bounded context).
    const header = `--- ${beforeLabel}\n+++ ${afterLabel}\n@@ -0,0 +1,${b.length} @@`;
    return `${header}\n${b.map(line => `+${line}`).join('\n')}\n`;
  }
  const hunks: { start: number; end: number }[] = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length - 1, index + context);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else hunks.push({ start, end });
  }
  const lines = [`--- ${beforeLabel}`, `+++ ${afterLabel}`];
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const aStart = (slice.find(op => op.type !== '+')?.a ?? slice[0]!.a) + 1;
    const bStart = (slice.find(op => op.type !== '-')?.b ?? slice[0]!.b) + 1;
    const aCount = slice.filter(op => op.type !== '+').length;
    const bCount = slice.filter(op => op.type !== '-').length;
    lines.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of slice) lines.push(`${op.type}${op.line}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Twin-view dirty check: compares the CURRENT `script.md` with the hash of the
 * last clean render. Never writes anything — a dirty doc must not be silently
 * overwritten nor may the pipeline proceed to paid generation.
 */
export function checkDirty(root: string, expectedHash: string | undefined, options: CheckDirtyOptions = {}): DirtyCheckResult {
  const mdPath = isInsideProject(root, SCRIPT_MD_RELATIVE);
  const markdown = readOrEmpty(mdPath);
  if (markdown === undefined) {
    const baseline = expectedHash ? readOrEmpty(isInsideProject(root, SCRIPT_BASELINE_RELATIVE)) : undefined;
    return {
      dirty: Boolean(expectedHash), sha256: sha256(''), diff: baseline ? unifiedDiff(baseline, '') : '',
      markdown: '', baselineSource: baseline ? 'baseline' : 'none',
      ...(expectedHash ? { baselineSha256: expectedHash } : {}), exists: false,
    };
  }
  const current = sha256(markdown);
  let baseline = expectedHash;
  let baselineSource: BaselineSource = baseline ? 'expected' : 'none';
  if (!baseline) {
    const onDisk = readOrEmpty(isInsideProject(root, SCRIPT_BASELINE_RELATIVE));
    if (onDisk !== undefined) {
      baseline = sha256(onDisk);
      baselineSource = 'baseline';
    }
  }
  if (baseline !== undefined && current === baseline) {
    return { dirty: false, sha256: current, diff: '', markdown, baselineSource, baselineSha256: baseline, exists: true };
  }
  let clean = baseline !== undefined ? readOrEmpty(isInsideProject(root, SCRIPT_BASELINE_RELATIVE)) : undefined;
  if (clean === undefined) {
    const projectPath = isInsideProject(root, PROJECT_YAML_RELATIVE);
    const project = options.project ?? (existsSync(projectPath) ? (readYaml(projectPath) as Project) : undefined);
    if (project) {
      try {
        const script = scriptSchema.parse(readYaml(isInsideProject(root, SCRIPT_YAML_RELATIVE)));
        clean = renderMarkdown(script, project);
      } catch {
        clean = undefined;
      }
    }
  }
  if (baseline === undefined && clean !== undefined) {
    baseline = sha256(clean);
    baselineSource = 'baseline';
  }
  if (baseline !== undefined && current === baseline) {
    return { dirty: false, sha256: current, diff: '', markdown, baselineSource, baselineSha256: baseline, exists: true };
  }
  return {
    dirty: true,
    sha256: current,
    diff: unifiedDiff(clean ?? '', markdown),
    markdown,
    baselineSource,
    ...(baseline !== undefined ? { baselineSha256: baseline } : {}),
    exists: true,
  };
}

export function planAuditPath(root: string): string {
  return isInsideProject(root, PLAN_AUDIT_RELATIVE);
}
