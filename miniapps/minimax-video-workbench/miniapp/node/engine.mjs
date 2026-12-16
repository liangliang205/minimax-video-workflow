import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Optional prefilled engine directory from the environment; a directory saved from the page takes precedence. */
export const DEFAULT_ENGINE_DIR = process.env.MVW_ENGINE_DIR?.trim() ?? '';

const cache = new Map();

/** Load the workflow engine from `<engineDir>/dist` and build an orchestrator with the local provider config. */
export async function loadEngine(engineDir, injected) {
  const raw = (engineDir || DEFAULT_ENGINE_DIR || '').trim();
  if (!raw && !injected) {
    const error = new Error('尚未配置工作流引擎目录：请在 MiniMax Code 对话中让 Agent 调用 mvw_configure_engine 配置工作流仓库目录，或设置 MVW_ENGINE_DIR');
    error.code = 'ENGINE_NOT_FOUND';
    throw error;
  }
  const dir = raw ? resolve(raw) : resolve('.');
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
  // The workbench only drives host tickets. Keep that explicit and tell the page when providers.yaml asked for platform mode.
  const configuredGenerationMode = config.generationMode ?? 'host';
  const engine = {
    module,
    orchestrator: new module.Orchestrator({ ...config, generationMode: 'host' }),
    dir, configPath: configured, generationMode: 'host', configuredGenerationMode,
  };
  cache.set(dir, engine);
  return engine;
}

export function clearEngineCache() { cache.clear(); }

export const PAGE_COMMANDS = ['project-init', 'import-script', 'status', 'next'];
export const MCP_COMMANDS = ['project-init', 'import-script', 'status', 'next', 'submit', 'run-workers',
  'script-versions', 'script-version', 'script-diff', 'script-restore-preview'];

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
