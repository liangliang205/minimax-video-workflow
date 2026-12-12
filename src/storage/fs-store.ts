import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parse, stringify } from 'yaml';

/**
 * Structured workflow error. Codes are stable machine-readable identifiers
 * (e.g. `PROVIDER_REJECTED`, `UNKNOWN_JOB_LOCKED`, `EXPLICIT_USER_REQUEST_REQUIRED`).
 */
export class WorkflowError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'WorkflowError';
  }
}

export function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === code;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

/** Realpath of the deepest existing ancestor followed by the missing remainder. */
function realpathLoose(path: string): string {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    try {
      return resolve(realpathSync.native(current), ...missing);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.unshift(current.slice(parent.length).replace(/^[\\/]+/u, ''));
      current = parent;
    }
  }
}

/**
 * Like {@link projectPath}, but also refuses `.git` internals. Used by every
 * storage helper that turns a project-relative path into an absolute one.
 */
export function isInsideProject(root: string, relativePath: string): string {
  const absolute = projectPath(root, relativePath);
  const segments = relative(resolve(root), absolute).split(sep);
  if (segments.includes('.git')) throw new WorkflowError('PROJECT_PATH_ESCAPE', `${relativePath} targets .git`);
  return absolute;
}

/**
 * Resolve `relative` under `root` and refuse any path that escapes it, including
 * via `..` segments or symlinks that already exist under the root.
 */
export function projectPath(root: string, relativePath: string): string {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw new WorkflowError('PROJECT_PATH_INVALID', 'Empty project-relative path');
  }
  if (relativePath.includes('\0')) throw new WorkflowError('PROJECT_PATH_INVALID', 'NUL byte in path');
  const absoluteRoot = resolve(root);
  const target = resolve(absoluteRoot, relativePath);
  if (target === absoluteRoot) throw new WorkflowError('PROJECT_PATH_ESCAPE', `${relativePath} resolves to the project root`);
  const realRoot = realpathLoose(absoluteRoot);
  const realTarget = realpathLoose(target);
  if (!isInside(absoluteRoot, target) || !isInside(realRoot, realTarget)) {
    throw new WorkflowError('PROJECT_PATH_ESCAPE', `${relativePath} escapes the project root`);
  }
  return target;
}

function writeAll(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, data, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Atomic text write (temp file + fsync + rename). Always UTF-8. */
export function atomicWrite(path: string, data: string | Uint8Array | Buffer): void {
  if (typeof data === 'string') writeAll(path, data);
  else writeAll(path, Buffer.from(data).toString('utf8'));
}

export function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

export function readJson<T = unknown>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function writeJson(path: string, value: unknown): void {
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function readYaml<T = unknown>(path: string): T {
  return parse(readFileSync(path, 'utf8')) as T;
}

export function writeYaml(path: string, value: unknown): void {
  atomicWrite(path, stringify(value));
}

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function readJsonl<T = unknown>(path: string, parseLine: (entry: unknown) => T = entry => entry as T): T[] {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  }
  return content.split('\n').filter(line => line.trim()).map(line => parseLine(JSON.parse(line) as unknown));
}

export function appendJsonl(path: string, entry: unknown): void {
  let existing = '';
  try {
    existing = readFileSync(path, 'utf8');
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  atomicWrite(path, `${existing}${JSON.stringify(entry)}\n`);
}
