import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite, WorkflowError } from './fs-store.js';

const DEFAULT_GITIGNORE = [
  '# Binary media assets (tracked via assets/manifest.json instead)',
  '*.mp4', '*.mov', '*.webm', '*.mkv', '*.avi',
  '*.wav', '*.mp3', '*.m4a', '*.flac',
  '*.png', '*.jpg', '*.jpeg', '*.webp', '*.heic', '*.heif',
  '# Runtime safety files',
  '.lock.*', '*.tmp', '.env', '.env.*',
  '',
].join('\n');

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

function git(root: string, args: string[]): string {
  return gitRaw(root, args).trim();
}

function gitRaw(root: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: root, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...GIT_ENV },
  });
}

/** Ensure `root` is a git repository and seed the default media `.gitignore`. Idempotent. */
export function gitInit(root: string): void {
  if (!existsSync(join(root, '.git'))) git(root, ['init']);
  const ignorePath = join(root, '.gitignore');
  if (!existsSync(ignorePath)) atomicWrite(ignorePath, DEFAULT_GITIGNORE);
}

/** Stage everything and commit synchronously. Returns the HEAD commit hash (unchanged if there is nothing to commit). */
export function gitCommit(root: string, message: string): string {
  if (!existsSync(join(root, '.git'))) gitInit(root);
  git(root, ['add', '-A', '--', '.']);
  const staged = git(root, ['diff', '--cached', '--name-only']);
  if (staged) {
    git(root, [
      '-c', 'user.name=MiniMax Video Workflow',
      '-c', 'user.email=mvw@localhost',
      'commit', '--no-gpg-sign', '--no-verify', '-m', message,
    ]);
  }
  return git(root, ['rev-parse', 'HEAD']);
}

export function gitCurrentCommit(root: string): string {
  return git(root, ['rev-parse', 'HEAD']);
}

export interface GitCommitInfo {
  commit: string;
  shortCommit: string;
  committedAt: string;
  author: string;
  subject: string;
  body: string;
}

const COMMIT_RE = /^[0-9a-f]{7,64}$/i;

/** Only accept hexadecimal commit references; never arbitrary revisions, options or paths. */
export function safeGitCommit(ref: string): string {
  const value = String(ref ?? '').trim();
  if (!COMMIT_RE.test(value)) throw new WorkflowError('INVALID_INPUT', 'Invalid commit reference');
  return value.toLowerCase();
}

/** Project-relative POSIX path without traversal or absolute prefixes. */
export function safeGitPath(path: string): string {
  const value = String(path ?? '').replace(/\\/g, '/');
  if (!value || value.startsWith('/') || /^[a-zA-Z]:/.test(value) || value.includes('\0') || value.split('/').includes('..')) {
    throw new WorkflowError('INVALID_INPUT', 'Invalid repository path');
  }
  return value;
}

/** True when git is available and the repository root is exactly `root` (never a parent or another repo). */
export function gitIsRepository(root: string): boolean {
  try {
    const top = git(root, ['rev-parse', '--show-toplevel']);
    const a = realpathSync(top);
    const b = realpathSync(root);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

export function gitHead(root: string): string | null {
  try {
    const head = git(root, ['rev-parse', 'HEAD']);
    return /^[0-9a-f]{40}$/i.test(head) ? head.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Commits reachable from HEAD that touched `relPath`, newest first. Read-only; fixed format and path. */
export function gitListFileHistory(root: string, relPath: string): GitCommitInfo[] {
  const path = safeGitPath(relPath);
  let raw = '';
  try {
    raw = gitRaw(root, ['log', 'HEAD', '--format=%H%x1f%cI%x1f%an%x1f%s%x1f%b%x1e', '--', path]);
  } catch {
    return [];
  }
  const result: GitCommitInfo[] = [];
  for (const chunk of raw.split('\x1e')) {
    const record = chunk.replace(/^\r?\n/u, '');
    if (!record.trim()) continue;
    const [commit, committedAt, author, subject, ...rest] = record.split('\x1f');
    const hash = (commit ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(hash)) continue;
    result.push({
      commit: hash, shortCommit: hash.slice(0, 7), committedAt: (committedAt ?? '').trim(),
      author: (author ?? '').trim(), subject: (subject ?? '').trim(), body: rest.join('\x1f').trim(),
    });
  }
  return result;
}

/** Read one file from one committed tree. Returns null when absent or unreadable. */
export function gitShowFile(root: string, ref: string, relPath: string): string | null {
  const commit = safeGitCommit(ref);
  const path = safeGitPath(relPath);
  try {
    return gitRaw(root, ['show', commit + ':' + path]);
  } catch {
    return null;
  }
}

/** File names changed between two commits (symmetrical, no working tree access). */
export function gitDiffNames(root: string, from: string, to: string): string[] {
  const a = safeGitCommit(from);
  const b = safeGitCommit(to);
  try {
    return gitRaw(root, ['diff', '--name-only', a, b, '--', '.'])
      .split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export interface GitWorkingChange { status: string; path: string }

/** Working-tree / index status, read-only. */
export function gitStatusPorcelain(root: string): GitWorkingChange[] {
  let raw = '';
  try {
    raw = gitRaw(root, ['status', '--porcelain=v1', '--untracked-files=all']);
  } catch {
    return [];
  }
  const changes: GitWorkingChange[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    if (line.length < 4) continue;
    let path = line.slice(3).trim();
    if (path.startsWith('"') && path.endsWith('"')) {
      try { path = JSON.parse(path) as string; } catch { path = path.slice(1, -1); }
    }
    if (path.includes(' -> ')) path = path.split(' -> ').pop()!.trim();
    changes.push({ status: line.slice(0, 2), path: path.replace(/\\/g, '/') });
  }
  return changes;
}

/**
 * Commit only the listed repository paths, leaving all other staged or unstaged changes untouched.
 * Returns the new HEAD commit (or the unchanged HEAD when nothing on those paths changed).
 */
export function gitCommitPaths(root: string, paths: string[], message: string): string {
  if (!existsSync(join(root, '.git'))) gitInit(root);
  const clean = [...new Set(paths.map(safeGitPath))];
  if (!clean.length) throw new WorkflowError('INVALID_INPUT', 'No paths to commit');
  git(root, ['add', '--', ...clean]);
  const staged = git(root, ['diff', '--cached', '--name-only', '--', ...clean]);
  if (staged.trim()) {
    git(root, [
      '-c', 'user.name=MiniMax Video Workflow',
      '-c', 'user.email=mvw@localhost',
      'commit', '--no-gpg-sign', '--no-verify', '-m', message, '--', ...clean,
    ]);
  }
  return git(root, ['rev-parse', 'HEAD']);
}
