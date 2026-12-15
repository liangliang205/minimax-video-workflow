import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Prefilled engine directory for this machine; overridable from the page and by MVW_ENGINE_DIR. */
export const DEFAULT_ENGINE_DIR = process.env.MVW_ENGINE_DIR ?? 'D:/minimax_video_workflow';

const cache = new Map();

/** Load the workflow engine from `<engineDir>/dist` and build an orchestrator with the local provider config. */
export async function loadEngine(engineDir, injected) {
  const dir = resolve(engineDir || DEFAULT_ENGINE_DIR);
  if (cache.has(dir)) return cache.get(dir);
  const entry = join(dir, 'dist', 'index.js');
  if (!injected && !existsSync(entry)) {
    const error = new Error('未找到工作流引擎 dist/index.js：' + entry);
    error.code = 'ENGINE_NOT_FOUND';
    throw error;
  }
  const module = injected ?? await import(pathToFileURL(entry).href);
  const local = join(dir, 'config', 'providers.yaml');
  const example = join(dir, 'config', 'providers.example.yaml');
  const configured = process.env.MVW_PROVIDER_CONFIG ?? (existsSync(local) ? local : existsSync(example) ? example : undefined);
  const config = module.loadConfig(configured);
  const engine = { module, orchestrator: new module.Orchestrator({ ...config, generationMode: 'host' }), dir, configPath: configured };
  cache.set(dir, engine);
  return engine;
}

export function clearEngineCache() { cache.clear(); }

export const PAGE_COMMANDS = ['project-init', 'import-script', 'status', 'next'];
export const MCP_COMMANDS = ['project-init', 'import-script', 'status', 'next', 'submit', 'run-workers'];

/** Run one workflow operation through the engine's own operation table. */
export async function runOperation(engine, command, args, allowed) {
  if (!allowed.includes(command)) {
    const error = new Error('该入口不允许此操作：' + command);
    error.code = 'COMMAND_NOT_ALLOWED';
    throw error;
  }
  const operation = engine.module.operations.find(item => item.command === command);
  if (!operation) {
    const error = new Error('未知工作流操作：' + command);
    error.code = 'TOOL_NOT_FOUND';
    throw error;
  }
  return await operation.invoke(engine.orchestrator, args);
}

export function errorPayload(error) {
  return { code: error?.code ?? 'WORKFLOW_ERROR', message: error instanceof Error ? error.message : String(error) };
}
