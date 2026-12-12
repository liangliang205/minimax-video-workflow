import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from './fs-store.js';

const DEFAULT_GITIGNORE = [
  '# Binary media assets (tracked via assets/manifest.json instead)',
  '*.mp4', '*.mov', '*.webm', '*.mkv', '*.avi',
  '*.wav', '*.mp3', '*.m4a', '*.flac',
  '*.png', '*.jpg', '*.jpeg', '*.webp', '*.heic', '*.heif',
  '# Runtime safety files',
  '.lock.*', '*.tmp', '.env', '.env.*',
  '',
].join('\n');

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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
