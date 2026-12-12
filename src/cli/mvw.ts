#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import { errorResult, operations, toolDefinitions } from '../api/operations.js';
import { getGuide } from '../agent/guide.js';
import { loadConfig } from '../config/resolve-config.js';
import { Orchestrator } from '../engine/orchestrator.js';
import { WorkflowError } from '../storage/fs-store.js';

const flags = new Set(['--config', '--input', '--input-file', '--project-dir', '--format']);
const usage = 'mvw <command> [--config path] [--input json|--input-file path|--input -] [--project-dir dir]';

export async function runCli(argv: string[], write: (text: string) => void, readStdin = () => readFileSync(0, 'utf8')) {
  const [command, ...rest] = argv;
  const options = new Map<string, string>();
  try {
    if (!command || command === '--help' || command === 'help') { write(usage); return 0; }
    for (let index = 0; index < rest.length; index += 2) {
      const flag = rest[index];
      const value = rest[index + 1];
      if (!flags.has(flag) || value === undefined || options.has(flag)) throw new WorkflowError('USAGE', 'Invalid option ' + flag);
      options.set(flag, value);
    }
    if (command === 'guide') { write(getGuide()); return 0; }
    if (command === 'tools') { write(JSON.stringify({ ok: true, result: toolDefinitions() })); return 0; }
    const operation = operations.find(item => item.command === command || item.name === command);
    if (!operation && command !== 'render-doc') throw new WorkflowError('USAGE', 'Unknown command ' + command);
    const input = options.get('--input');
    const inputFile = options.get('--input-file');
    if (input !== undefined && inputFile !== undefined) throw new WorkflowError('USAGE', 'Choose one input source');
    const raw = inputFile ? readFileSync(inputFile, 'utf8') : input === '-' ? readStdin() : input;
    let decoded: Record<string, unknown> = raw === undefined ? {} : z.record(z.unknown()).parse(parse(raw));
    if (operation?.command === 'import-script' && Object.hasOwn(decoded, 'schema_version')) decoded = { script: decoded };
    const dir = options.get('--project-dir');
    if (dir !== undefined && decoded.projectDir !== undefined && decoded.projectDir !== dir) {
      throw new WorkflowError('USAGE', 'Conflicting project directory values');
    }
    if (dir !== undefined) decoded.projectDir = dir;
    const engine = new Orchestrator(loadConfig(options.get('--config')));
    const result = operation ? await operation.invoke(engine, decoded) : await engine.renderDoc(
      z.string().min(1).parse(decoded.projectDir), z.enum(['md', 'html']).parse(options.get('--format') ?? 'md'),
    );
    write(JSON.stringify({ ok: true, result }));
    return 0;
  } catch (error) {
    const payload = errorResult(error);
    write(JSON.stringify({ ok: false, error: payload }));
    return payload.code === 'USAGE' ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli(process.argv.slice(2), text => process.stdout.write(text + '\n'));
}

