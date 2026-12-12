import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export type Executor = (executable: string, args: string[], options?: { cwd?: string; timeout?: number }) => Promise<{ stdout: string; stderr: string }>;
export const execute: Executor = (executable, args, options) =>
  exec(executable, args, { ...options, shell: false, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });

export function interpolate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{([\w.]+)\}\}/g, (_, key: string) => {
    const value = key.startsWith('env.') ? process.env[key.slice(4)] : values[key];
    if (value === undefined) throw new Error('Missing command template value: ' + key);
    return value;
  });
}

