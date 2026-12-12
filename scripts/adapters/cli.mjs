import { execFile } from 'node:child_process';
import { access, mkdir, stat } from 'node:fs/promises';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export function flags(allowed) {
  const output = {};
  const argv = process.argv.slice(2);
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const name = flag.slice(2);
    if (!flag.startsWith('--') || Object.hasOwn(output, name) || (name !== 'dry-run' && !allowed.includes(name))) {
      throw new Error('Invalid option ' + flag);
    }
    if (name === 'dry-run') output[name] = true;
    else {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('Missing value for ' + flag);
      output[name] = argv[++index];
    }
  }
  return output;
}

export function required(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Set ' + name);
  return value;
}

export async function input(value, name) {
  const path = resolve(required(value, name));
  if (!(await stat(path)).isFile()) throw new Error(name + ' must be a file');
  return path;
}

export async function locate(program) {
  if (isAbsolute(program) || /[\\/]/.test(program)) {
    await access(program);
    if (!(await stat(program)).isFile()) throw new Error('Invalid executable path ' + program);
    return resolve(program);
  }
  const extensions = process.platform === 'win32' && !extname(program) ? ['.exe', '.com'] : [''];
  for (const folder of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(folder, program + extension);
      try {
        if ((await stat(candidate)).isFile()) return candidate;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
    }
  }
  throw new Error('Executable not found: ' + program);
}

export async function invoke(executable, argv, output, dryRun, options = {}) {
  const resolved = await locate(executable);
  if (dryRun) return { dryRun: true, executable: resolved, argv, output };
  await mkdir(dirname(output), { recursive: true });
  await exec(resolved, argv, { ...options, shell: false, windowsHide: true, timeout: 3600000, maxBuffer: 16 * 1024 * 1024 });
  if (!(await stat(output)).size) throw new Error('Adapter produced an empty output');
  return { output };
}

export async function main(action) {
  try {
    process.stdout.write(JSON.stringify(await action()) + '\n');
  } catch (error) {
    process.stderr.write(String(error.message ?? error) + '\n');
    process.exitCode = 1;
  }
}

