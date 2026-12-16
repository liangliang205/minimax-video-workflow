#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import { errorResult, operations, toolDefinitions } from '../api/operations.js';
import { getGuide } from '../agent/guide.js';
import { loadConfig } from '../config/resolve-config.js';
import { Orchestrator } from '../engine/orchestrator.js';
import { WorkflowError } from '../storage/fs-store.js';

const flags = new Set([
  '--config', '--input', '--input-file', '--project-dir', '--format',
  '--feature', '--repo', '--output', '--plan', '--approval', '--approve', '--scope', '--data-dir',
]);
const booleanFlags = new Set(['--dry-run']);
const usage = [
  'mvw <command> [--config path] [--input json|--input-file path|--input -] [--project-dir dir]',
  '  mvw doctor [--feature <id>] [--format json|text] [--repo dir] [--config path]',
  '  mvw install-plan [--feature <id>] [--scope global|project] [--project-dir dir] [--output plan.json] [--approve id1,id2]',
  '  mvw install --plan plan.json --approval <approvalId> [--data-dir dir]',
  '  mvw verify [--feature <id>] [--project-dir dir] [--dry-run] [--repo dir] [--config path] [--data-dir dir]',
].join('\n');

const CLI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Environment modules live in the standalone workbench plugin so detection never needs a compiled engine. */
async function loadEnvironmentModules() {
  const moduleUrl = new URL('../../miniapps/minimax-video-workbench/miniapp/node/', import.meta.url);
  try {
    const [doctor, installer] = await Promise.all([
      import(/* @vite-ignore */ moduleUrl.href + 'env-doctor.mjs'),
      import(/* @vite-ignore */ moduleUrl.href + 'env-install.mjs'),
    ]);
    return { doctor, installer };
  } catch (error) {
    throw new WorkflowError('ENV_MODULE_NOT_FOUND', '无法加载独立环境检测模块：请确认仓库包含 miniapps/minimax-video-workbench/miniapp/node/（' + String((error as Error)?.message ?? error) + '）');
  }
}

function resolveRepoRoot(options: Map<string, string>): string | null {
  const explicit = options.get('--repo')?.trim() || process.env.MVW_ENGINE_DIR?.trim();
  if (explicit) return resolve(explicit);
  return existsSync(resolve(CLI_ROOT, 'package.json')) ? CLI_ROOT : null;
}

function resolvePluginRoot(): string | undefined {
  const candidate = resolve(CLI_ROOT, 'miniapps', 'minimax-video-workbench');
  return existsSync(resolve(candidate, '.minimax-plugin', 'plugin.json')) ? candidate : undefined;
}

function resolveDataDir(options: Map<string, string>, env: NodeJS.ProcessEnv): string | null {
  const explicit = options.get('--data-dir')?.trim() || env.MVW_DATA_DIR?.trim();
  return explicit ? resolve(explicit) : null;
}

function envError(error: unknown): { code: string; message: string } {
  const code = (error as { code?: unknown })?.code;
  return { code: typeof code === 'string' ? code : 'WORKFLOW_ERROR', message: error instanceof Error ? error.message : String(error) };
}

async function runEnvironmentCommand(command: string, options: Map<string, string>, write: (text: string) => void): Promise<number> {
  const env = process.env;
  const { doctor, installer } = await loadEnvironmentModules();
  const dataDir = resolveDataDir(options, env) ?? doctor.defaultDataDir(env);
  const repoRoot = resolveRepoRoot(options);
  const configPath = options.get('--config') ?? env.MVW_PROVIDER_CONFIG ?? undefined;
  const feature = options.get('--feature')?.trim() || undefined;
  if (command === 'doctor') {
    if (feature && !doctor.FEATURE_IDS.includes(feature)) throw new WorkflowError('USAGE', 'Unknown feature ' + feature);
    const format = options.get('--format') ?? 'json';
    if (format !== 'json' && format !== 'text') throw new WorkflowError('USAGE', 'Format must be json or text');
    const report = await doctor.detectEnvironment({ feature, repoRoot: repoRoot ?? undefined, configPath, dataDir, env, pluginRoot: resolvePluginRoot() });
    if (format === 'text') {
      const lines = [report.summary.headline, '总体状态：' + report.summary.overall + '（' + report.summary.coreStatus + '）'];
      for (const item of report.features) {
        lines.push('', '[' + item.status + '] ' + item.label + ' — ' + item.summary + (item.optional ? '（可选）' : ''));
        for (const check of item.checks) {
          const location = [check.path, check.version].filter(Boolean).join(' · ');
          lines.push('  - ' + check.label + '：' + check.status + (location ? '（' + location + '）' : '') + (check.detail ? ' — ' + check.detail : ''));
          if (check.action) lines.push('    下一步：' + check.action);
        }
      }
      if (report.nextActions.length) {
        lines.push('', '推荐动作：');
        for (const action of report.nextActions) lines.push('  - [' + action.feature + '] ' + action.label);
      }
      write(lines.join('\n'));
    } else write(JSON.stringify({ ok: true, result: report }));
    return 0;
  }
  if (command === 'install-plan') {
    const scopeInput = options.get('--scope') ?? 'global';
    if (scopeInput !== 'global' && scopeInput !== 'project') throw new WorkflowError('USAGE', 'Scope must be global or project');
    const projectDirInput = options.get('--project-dir');
    const scope = scopeInput as 'global' | 'project';
    if (scope === 'project' && !projectDirInput) throw new WorkflowError('USAGE', 'Project scope requires --project-dir');
    if (feature && !doctor.FEATURE_IDS.includes(feature)) throw new WorkflowError('USAGE', 'Unknown feature ' + feature);
    const report = await doctor.detectEnvironment({ feature, repoRoot: repoRoot ?? undefined, configPath, dataDir, env, pluginRoot: resolvePluginRoot() });
    const plan = await installer.generateInstallPlan(report, {
      feature, scope, projectDir: scope === 'project' ? resolve(projectDirInput!) : null,
      repoRoot: repoRoot ?? undefined, configPath, dataDir, env,
    });
    const outputPath = options.get('--output');
    let approval = null;
    if (outputPath) writeFileSync(resolve(outputPath), JSON.stringify(plan, null, 2), 'utf8');
    const approveItems = options.get('--approve');
    if (approveItems !== undefined) {
      const itemIds = approveItems.split(',').map(item => item.trim()).filter(Boolean);
      approval = await installer.createApproval(plan, {
        itemIds, scope, projectDir: scope === 'project' ? resolve(projectDirInput!) : null, dataDir: resolve(dataDir), now: new Date(),
      });
    }
    write(JSON.stringify({ ok: true, result: { plan, approval,
      message: approveItems === undefined ? '计划不会下载软件或写入配置；确认所选项目后使用 mvw install-plan --approve 或工作台环境管理页批准。' : undefined } }));
    return 0;
  }
  if (command === 'install') {
    const planPath = options.get('--plan');
    if (!planPath) throw new WorkflowError('USAGE', 'install requires --plan <file>');
    const approvalId = options.get('--approval');
    if (!approvalId) throw new WorkflowError('USAGE', 'install requires --approval <approvalId>');
    const plan = JSON.parse(readFileSync(resolve(planPath), 'utf8'));
    let approval: unknown = null;
    const approvalPath = resolve(approvalId);
    if (approvalId.endsWith('.json') && existsSync(approvalPath)) approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
    else approval = await installer.getApproval(resolve(dataDir), approvalId);
    if (!approval) {
      const error = new WorkflowError('APPROVAL_REQUIRED', '未找到有效的批准记录，请先在计划中明确批准所选项目');
      const payload = errorResult(error);
      write(JSON.stringify({ ok: false, error: payload }));
      return 1;
    }
    const result = await installer.installPlan(plan, approval, { dataDir: resolve(dataDir), env, now: new Date() });
    if (!result.ok) {
      const failed = result.results.filter((item: { status: string }) => item.status === 'failed');
      write(JSON.stringify({ ok: false, error: { code: 'INSTALL_FAILED', message: failed.map((item: { itemId: string; error?: { message?: string } }) => item.itemId + ': ' + (item.error?.message ?? '失败')).join('; ') }, result }));
      return 1;
    }
    write(JSON.stringify({ ok: true, result }));
    return 0;
  }
  if (command === 'verify') {
    if (feature && !doctor.FEATURE_IDS.includes(feature)) throw new WorkflowError('USAGE', 'Unknown feature ' + feature);
    const verification = await installer.verifyEnvironment({
      feature, projectDir: options.get('--project-dir') ? resolve(options.get('--project-dir')!) : undefined,
      repoRoot: repoRoot ?? undefined, configPath, dataDir, env, pluginRoot: resolvePluginRoot(), dryRun: options.has('--dry-run'),
    });
    write(JSON.stringify({ ok: true, result: verification }));
    return 0;
  }
  throw new WorkflowError('USAGE', 'Unknown command ' + command);
}

export async function runCli(argv: string[], write: (text: string) => void, readStdin = () => readFileSync(0, 'utf8')) {
  const [command, ...rest] = argv;
  const options = new Map<string, string>();
  try {
    if (!command || command === '--help' || command === 'help') { write(usage); return 0; }
    for (let index = 0; index < rest.length;) {
      const flag = rest[index];
      if (!flags.has(flag) && !booleanFlags.has(flag)) throw new WorkflowError('USAGE', 'Invalid option ' + flag);
      if (options.has(flag)) throw new WorkflowError('USAGE', 'Duplicate option ' + flag);
      if (booleanFlags.has(flag)) { options.set(flag, 'true'); index += 1; continue; }
      const value = rest[index + 1];
      if (value === undefined) throw new WorkflowError('USAGE', 'Invalid option ' + flag);
      options.set(flag, value);
      index += 2;
    }
    if (['doctor', 'install-plan', 'install', 'verify'].includes(command)) {
      try { return await runEnvironmentCommand(command, options, write); }
      catch (error) {
        const payload = error instanceof WorkflowError ? errorResult(error) : envError(error);
        write(JSON.stringify({ ok: false, error: payload }));
        return payload.code === 'USAGE' ? 2 : 1;
      }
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
