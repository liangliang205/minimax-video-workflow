// Lightweight environment detection for the video workbench.
// Pure Node ESM with no dependency on the compiled workflow engine, no model downloads, no service starts and no paid calls.
import { hyperEntry, seedFiles } from './env-catalog.mjs';
import { access, readFile, readdir, stat, statfs } from 'node:fs/promises';
import { constants as fsConstants, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

export const CHECK_STATUSES = ['ok', 'reusable', 'missing', 'incompatible', 'path_error', 'service_offline', 'unknown', 'unchecked'];
export const FEATURE_IDS = ['workbench', 'engine', 'base_tools', 'media', 'code_video', 'minimax_cloud', 'local_music', 'vsr', 'upscale', 'interpolate', 'resources'];
const FEATURE_DEPS = {
  workbench: [],
  engine: ['base_tools'],
  base_tools: [],
  media: ['base_tools'],
  code_video: ['base_tools', 'media'],
  minimax_cloud: [],
  local_music: ['base_tools', 'media', 'resources'],
  vsr: ['base_tools', 'media', 'resources'],
  upscale: ['base_tools', 'media', 'resources'],
  interpolate: ['base_tools', 'media', 'resources'],
  resources: [],
};
export const FEATURE_LABELS = {
  workbench: '工作台与宿主', engine: '引擎与构建', base_tools: '基础工具', media: '媒体处理',
  code_video: '代码视频与母版', minimax_cloud: 'MiniMax 云端', local_music: '本地配乐', vsr: '字幕消除',
  upscale: '超分', interpolate: '补帧', resources: '本地推理资源',
};
export const IMPACTS = {
  workbench: '影响页面能力与审批交互',
  engine: '缺少引擎时只能查看环境诊断，无法推进工单',
  base_tools: '影响安装依赖、构建引擎或版本管理',
  media: '影响媒体探测、抽帧、音频和成片处理',
  code_video: '仅影响代码镜头与母版渲染',
  minimax_cloud: '仅影响独立 CLI/MCP 直连平台；宿主模式仍可继续',
  local_music: '仅影响本地配乐备选',
  vsr: '仅影响硬字幕清理',
  upscale: '仅影响 2K 超分',
  interpolate: '仅影响镜头或母版补帧',
  resources: '仅影响本地渲染、超分、补帧与本地配乐的机内资源',
};
const STATUS_WEIGHT = { ok: 0, reusable: 1, unchecked: 2, unknown: 3, service_offline: 4, missing: 5, path_error: 6, incompatible: 7 };

function worst(statuses) {
  let result = 'ok';
  for (const status of statuses) if ((STATUS_WEIGHT[status] ?? 0) > (STATUS_WEIGHT[result] ?? 0)) result = status;
  return result;
}

/** Strip comments that are outside quotes. */
function stripComment(text) {
  let quote = null;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) { if (char === quote) quote = null; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '#' && (index === 0 || /\s/.test(text[index - 1]))) return text.slice(0, index);
  }
  return text;
}

function splitFlowItems(inner) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index];
    if (quote) { current += char; if (char === quote) quote = null; continue; }
    if (char === '"' || char === "'") { quote = char; current += char; continue; }
    if (char === ',') { parts.push(current.trim()); current = ''; continue; }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseScalar(raw) {
  const text = raw.trim();
  if (!text) return '';
  if (text.startsWith('[') && text.endsWith(']')) return splitFlowItems(text.slice(1, -1)).map(item => parseScalar(item));
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) return text.slice(1, -1);
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null' || text === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

/** Small YAML subset parser sufficient for providers.yaml (nested maps, scalar lists, quoted scalars). */
export function parseSimpleYaml(text) {
  const lines = [];
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.match(/^ */)[0].length;
    const content = stripComment(raw.slice(indent)).trimEnd();
    if (content) lines.push({ indent, content });
  }
  function parseBlock(start, indent) {
    const isList = lines[start].content.startsWith('- ') || lines[start].content === '-';
    if (isList) {
      const list = [];
      let index = start;
      while (index < lines.length && lines[index].indent === indent && lines[index].content.startsWith('-')) {
        const rest = lines[index].content.slice(1).trim();
        if (!rest) {
          index++;
          if (index < lines.length && lines[index].indent > indent) {
            const [value, next] = parseBlock(index, lines[index].indent);
            list.push(value); index = next;
          } else list.push(null);
        } else {
          const pair = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(rest);
          if (pair && !rest.startsWith('{{')) {
            const item = { [pair[1]]: parseScalar(pair[2]) };
            index++;
            while (index < lines.length && lines[index].indent > indent) {
              const sub = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(lines[index].content);
              if (sub) { item[sub[1]] = parseScalar(sub[2]); index++; } else break;
            }
            list.push(item);
          } else {
            list.push(parseScalar(rest)); index++;
            if (index < lines.length && lines[index].indent > indent) {
              const [, next] = parseBlock(index, lines[index].indent);
              index = next;
            }
          }
        }
      }
      return [list, index];
    }
    const object = {};
    let index = start;
    while (index < lines.length && lines[index].indent === indent && !lines[index].content.startsWith('-')) {
      const match = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(lines[index].content);
      if (!match) { index++; continue; }
      if (!match[2]) {
        index++;
        if (index < lines.length && lines[index].indent > indent) {
          const [child, next] = parseBlock(index, lines[index].indent);
          object[match[1]] = child; index = next;
        } else object[match[1]] = {};
      } else {
        object[match[1]] = parseScalar(match[2]); index++;
      }
    }
    return [object, index];
  }
  if (!lines.length) return {};
  return parseBlock(0, lines[0].indent)[0];
}

function resolveTemplate(value, ctx) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, token) => {
    if (token === 'node') return ctx.nodeExecutable;
    if (token === 'packageDir') return ctx.repoRoot ?? '';
    if (token.startsWith('env.')) return ctx.env[token.slice(4)] ?? '';
    return '';
  });
}

function toolProfile(config, role) {
  const profile = config?.tools?.[role];
  if (!profile) return { executable: null, args: [] };
  const args = Array.isArray(profile.args) ? profile.args.map(String) : typeof profile.args === 'string' ? profile.args.split(/\s+/).filter(Boolean) : [];
  return { executable: typeof profile.executable === 'string' ? profile.executable : null, args };
}

function argValue(profile, flag) {
  const index = profile.args.indexOf(flag);
  if (index < 0) return null;
  const value = profile.args[index + 1];
  return value === undefined ? null : String(value);
}

function semanticVersion(text) {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text ?? ''));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

function compareVersion(left, right) {
  for (let index = 0; index < 3; index++) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) - (right[index] ?? 0);
  }
  return 0;
}

/** Real, side-effect free helpers. Tests replace them through options.deps. */
export const defaultDeps = {
  which(command, env = process.env) {
    const value = typeof command === 'string' ? command.trim().replace(/^['"]|['"]$/g, '') : '';
    if (!value) return null;
    if (isAbsolute(value) || /[\\/]/.test(value)) return existsSync(value) ? value : null;
    const dirs = String(env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
    const extensions = process.platform === 'win32'
      ? ['', ...String(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
      : [''];
    for (const dir of dirs) {
      for (const ext of extensions) {
        const candidate = join(dir, value + ext);
        if (existsSync(candidate)) return candidate;
      }
    }
    return null;
  },
  async runVersion(executable, args = ['--version'], timeoutMs = 4000) {
    return await new Promise(resolvePromise => {
      execFile(executable, args, { timeout: timeoutMs, windowsHide: true, shell: false, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) resolvePromise({ ok: false, output: String(stderr || stdout || error.message || '') });
        else resolvePromise({ ok: true, output: String(stdout || stderr || '') });
      });
    });
  },
  async statPath(path) {
    try { const info = await stat(path); return { exists: true, isDirectory: info.isDirectory(), isFile: info.isFile(), size: info.size }; }
    catch { return { exists: false, isDirectory: false, isFile: false, size: 0 }; }
  },
  async readFileText(path) { try { return await readFile(path, 'utf8'); } catch { return null; } },
  async listDir(path) { try { return await readdir(path); } catch { return null; } },
  async diskFree(path) {
    try { const info = await statfs(path); return Number(info.bavail) * Number(info.bsize); } catch { return null; }
  },
  async canWrite(path) {
    let current = resolve(path);
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const info = await stat(current);
        if (info.isDirectory()) { await access(current, fsConstants.W_OK); return true; }
        current = dirname(current);
      } catch {
        const parent = dirname(current);
        if (parent === current) return false;
        current = parent;
      }
    }
    return false;
  },
  async probeService(url, { timeoutMs = 1500 } = {}) {
    if (!url) return { reachable: false, timeout: false, error: 'NO_URL' };
    try {
      const response = await fetch(String(url).replace(/\/+$/, '') + '/system_stats', { signal: AbortSignal.timeout(timeoutMs) });
      return { reachable: response.ok || response.status < 500, status: response.status, timeout: false };
    } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timeout|aborted/i.test(String(error?.message ?? ''));
      return { reachable: false, timeout, error: timeout ? 'TIMEOUT' : (error?.cause?.code || error?.code || 'UNREACHABLE') };
    }
  },
  async probeComfy(url, { node, timeoutMs = 2500 } = {}) {
    const base = await this.probeService(url, { timeoutMs });
    if (!base.reachable) return { reachable: false, timeout: base.timeout, error: base.error, nodeInstalled: null, modelPresent: null };
    let info = null;
    try {
      const response = await fetch(String(url).replace(/\/+$/, '') + '/object_info', { signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) info = await response.json();
    } catch { info = null; }
    if (!info || typeof info !== 'object') return { reachable: true, timeout: false, nodeInstalled: null, modelPresent: null };
    if (!node) return { reachable: true, timeout: false, nodeInstalled: null, modelPresent: null };
    const nodeInfo = info[node] ?? (node === 'SeedVR2' ? info.SeedVR2VideoUpscaler : node === 'AnimeVideo' ? info.AnimeVideoHD : null);
    if (!nodeInfo) return { reachable: true, timeout: false, nodeInstalled: false, modelPresent: null };
    return { reachable: true, timeout: false, nodeInstalled: true, modelPresent: null };
  },
  async importEngine(entry) {
    try {
      const module = await import(pathToFileURL(entry).href);
      return typeof module.Orchestrator === 'function' || typeof module.loadConfig === 'function';
    } catch { return false; }
  },
  async sharedModel(name, env = process.env) {
    const dirs = String(env.MVW_MODEL_DIRS ?? '').split(delimiter).map(item => item.trim()).filter(Boolean);
    for (const dir of dirs) {
      if (existsSync(join(dir, name))) return join(dir, name);
    }
    return null;
  },
  gpu: null,
  now: () => new Date(),
};

export function defaultDataDir(env = process.env) {
  return env.MVW_DATA_DIR?.trim() || join(homedir(), '.minimax-video-workbench');
}

function check(id, label, status, extra = {}) {
  return { id, label, status, required: extra.required !== false, ...extra };
}

function isStatus(status) { return CHECK_STATUSES.includes(status); }

export async function detectEnvironment(options = {}) {
  const env = options.env ?? process.env;
  const deps = { ...defaultDeps, ...(options.deps ?? {}) };
  const platform = options.platform ?? process.platform;
  const now = deps.now ? deps.now() : new Date();
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  const nodeExecutable = process.execPath;
  const nodeVersion = process.version;
  const repoRoot = options.repoRoot?.trim() || env.MVW_ENGINE_DIR?.trim() || null;
  const dataDir = options.dataDir?.trim() || defaultDataDir(env);
  const featureFilter = typeof options.feature === 'string' && FEATURE_IDS.includes(options.feature) ? options.feature : null;
  const selected = featureFilter ? [featureFilter, ...FEATURE_DEPS[featureFilter]] : FEATURE_IDS;

  // Locate and parse config/providers.yaml without treating its absence as a fatal error.
  let configPath = options.configPath || env.MVW_PROVIDER_CONFIG || null;
  let configText = null;
  if (!configPath && repoRoot) {
    for (const name of ['providers.yaml', 'providers.example.yaml']) {
      const candidate = join(repoRoot, 'config', name);
      const info = await deps.statPath(candidate);
      if (info.exists) { configPath = candidate; break; }
    }
  }
  if (configPath) configText = await deps.readFileText(configPath);
  let config = {};
  let configError = null;
  if (configText) {
    try { config = parseSimpleYaml(configText); } catch (error) { configError = String(error?.message ?? error); config = {}; }
  }
  const ctx = { options, env, deps, platform, config, configPath, repoRoot, dataDir, nodeExecutable, nodeVersion, nowIso };

  async function locateExecutable(configured, fallbackCommand, label) {
    const raw = typeof configured === 'string' ? configured.trim() : '';
    if (raw) {
      const target = resolveTemplate(raw, ctx);
      const looksLikePath = /[\\/]/.test(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('{{');
      if (!looksLikePath && target) {
        const found = await deps.which(target, env);
        if (found) return { status: 'ok', path: found, configured: raw, source: 'path' };
        return { status: 'missing', configured: raw, detail: '未在 PATH 中找到 ' + target, action: '安装 ' + label + ' 或手动指定已有路径' };
      }
      if (!target) {
        const candidate = await deps.which(fallbackCommand, env);
        return candidate ? { status: 'reusable', path: candidate, configured: raw, detail: '配置的环境变量未设置，但 PATH 中已找到可用程序', candidates: [candidate], action: '使用已有安装并更新配置' }
          : { status: 'missing', configured: raw, detail: '配置指向的环境变量未设置，PATH 中也未找到 ' + fallbackCommand, action: '安装 ' + label + ' 或指定已有路径' };
      }
      const info = await deps.statPath(target);
      if (info.exists && info.isFile) return { status: 'ok', path: target, configured: raw, source: raw === fallbackCommand ? 'path' : 'config' };
      const candidate = await deps.which(fallbackCommand, env);
      if (candidate) return { status: 'reusable', path: candidate, configured: raw, detail: '配置的路径不存在：' + target + '；已在其他位置找到可用安装', candidates: [candidate], action: '使用已有安装并更新配置' };
      return { status: 'path_error', path: target, configured: raw, detail: '配置的路径不存在：' + target, action: '重新选择 ' + label + ' 的实际路径' };
    }
    const candidate = await deps.which(fallbackCommand, env);
    if (candidate) return { status: 'ok', path: candidate, source: 'path' };
    return { status: 'missing', detail: '未在 PATH 中找到 ' + fallbackCommand, action: '安装 ' + label + ' 或手动指定已有路径' };
  }

  async function sharedModelFor(names) {
    const finder = options.deps?.sharedModel ?? deps.sharedModel;
    if (typeof finder !== 'function') return null;
    for (const name of names) {
      try {
        const found = await finder(name, env);
        if (found) return found;
      } catch { /* ignore lookup failure */ }
    }
    return null;
  }

  async function versionOf(executable, args = ['--version']) {
    if (!executable) return null;
    try {
      const result = await deps.runVersion(executable, args, 4000);
      if (!result?.ok) return null;
      const first = String(result.output ?? '').split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
      return first.slice(0, 160) || null;
    } catch { return null; }
  }

  const features = [];

  // 1. Workbench & host
  if (selected.includes('workbench')) {
    const checks = [];
    const manifestPath = options.pluginRoot ? join(options.pluginRoot, '.minimax-plugin', 'plugin.json') : null;
    let pluginVersion = options.pluginVersion ?? null;
    if (!pluginVersion && manifestPath) {
      const text = await deps.readFileText(manifestPath);
      if (text) { try { pluginVersion = JSON.parse(text).version ?? null; } catch { pluginVersion = null; } }
    }
    checks.push(check('plugin_manifest', '工作台插件', pluginVersion ? 'ok' : 'unknown',
      { version: pluginVersion ?? undefined, detail: pluginVersion ? '视频工作台插件 ' + pluginVersion : '未读取到插件版本，请在插件管理中确认工作台已启用', action: pluginVersion ? undefined : '在 MiniMax Code 插件管理中启用视频制作工作台' }));
    const hostVersion = options.hostVersion ?? env.MVW_HOST_VERSION ?? null;
    const hostParsed = semanticVersion(hostVersion);
    if (!hostParsed) {
      checks.push(check('host_version', 'MiniMax Code 版本', 'unknown', { required: false, detail: '宿主版本未知；插件声明最低 3.1.20，请在关于页面确认', action: '确认 MiniMax Code 版本 ≥ 3.1.20' }));
    } else if (compareVersion(hostParsed, [3, 1, 20]) < 0) {
      checks.push(check('host_version', 'MiniMax Code 版本', 'incompatible', { required: false, version: String(hostVersion), detail: '当前宿主版本低于插件最低要求 3.1.20', action: '升级 MiniMax Code 桌面端' }));
    } else {
      checks.push(check('host_version', 'MiniMax Code 版本', 'ok', { required: false, version: String(hostVersion) }));
    }
    const caps = options.hostCapabilities ?? null;
    checks.push(check('host_capabilities', '宿主能力（工作区路径、会话读取、问卷）', caps ? (caps.workspace === false ? 'unknown' : 'ok') : 'unknown',
      { required: false, detail: caps ? '已按当前对话提供的能力确认' : '宿主能力需在会话中确认；无法读取工作区路径时页面会停在项目选择页', action: caps ? undefined : '在 MiniMax Code 对话中打开工作台并确认会话授权' }));
    features.push({ id: 'workbench', label: FEATURE_LABELS.workbench, optional: false, core: true, impact: IMPACTS.workbench, checks });
  }

  // 2. Engine & build
  if (selected.includes('engine')) {
    const checks = [];
    if (!repoRoot) {
      checks.push(check('repo_source', '工作流仓库位置', 'missing', { detail: '尚未配置工作流引擎目录（MVW_ENGINE_DIR 或 settings.engineDir）', action: '在对话中让 Agent 调用 mvw_configure_engine 指向工作流仓库' }));
      checks.push(check('lockfile', '依赖锁文件 pnpm-lock.yaml', 'unchecked', { detail: '缺少仓库位置', required: false }));
      checks.push(check('dependencies', '依赖 node_modules', 'unchecked', { detail: '缺少仓库位置', required: false }));
      checks.push(check('build_output', '构建产物 dist/index.js', 'unchecked', { detail: '缺少仓库位置', required: false }));
      checks.push(check('engine_loadable', '引擎可加载性', 'unchecked', { detail: '缺少仓库位置', required: false }));
    } else {
      const packageInfo = await deps.statPath(join(repoRoot, 'package.json'));
      if (!packageInfo.exists) {
        checks.push(check('repo_source', '工作流仓库位置', 'path_error', { path: repoRoot, detail: '目录缺少 package.json，可能不是工作流仓库', action: '选择正确的工作流仓库目录或重新克隆源码' }));
      } else {
        const packageText = await deps.readFileText(join(repoRoot, 'package.json'));
        let packageName = null;
        try { packageName = JSON.parse(packageText ?? '{}').name ?? null; } catch { packageName = null; }
        checks.push(check('repo_source', '工作流仓库位置', packageName === 'minimax-video-workflow' ? 'ok' : 'unknown',
          { path: repoRoot, version: packageName ?? undefined, detail: packageName === 'minimax-video-workflow' ? '已找到工作流仓库' : 'package.json 名称不是 minimax-video-workflow，请确认仓库', action: packageName === 'minimax-video-workflow' ? undefined : '确认仓库位置或重新克隆源码' }));
      }
      const lock = await deps.statPath(join(repoRoot, 'pnpm-lock.yaml'));
      checks.push(check('lockfile', '依赖锁文件 pnpm-lock.yaml', lock.exists ? 'ok' : 'missing', { path: lock.exists ? join(repoRoot, 'pnpm-lock.yaml') : undefined, detail: lock.exists ? undefined : '缺少锁文件，无法按锁定版本安装依赖', action: lock.exists ? undefined : '获取完整仓库源码或运行 pnpm install 生成锁文件' }));
      const modules = await deps.statPath(join(repoRoot, 'node_modules'));
      checks.push(check('dependencies', '依赖 node_modules', modules.exists && modules.isDirectory ? 'ok' : 'missing', { path: modules.exists ? join(repoRoot, 'node_modules') : undefined, detail: modules.exists ? undefined : '尚未安装依赖', action: modules.exists ? undefined : '在仓库根目录运行 pnpm install --frozen-lockfile' }));
      const entry = join(repoRoot, 'dist', 'index.js');
      const built = await deps.statPath(entry);
      if (!built.exists) {
        checks.push(check('build_output', '构建产物 dist/index.js', 'missing', { path: entry, detail: '尚未构建引擎（缺少 dist/index.js）', action: '在仓库根目录运行 pnpm build' }));
        checks.push(check('engine_loadable', '引擎可加载性', 'unchecked', { detail: '缺少构建产物', action: '先完成 pnpm build', required: false }));
      } else {
        checks.push(check('build_output', '构建产物 dist/index.js', 'ok', { path: entry }));
        let loadable;
        if (typeof options.engineLoadable === 'boolean') loadable = options.engineLoadable;
        else if (typeof deps.importEngine === 'function') loadable = await deps.importEngine(entry);
        else loadable = true;
        checks.push(check('engine_loadable', '引擎可加载性', loadable ? 'ok' : 'incompatible',
          { path: entry, detail: loadable ? '引擎入口可以加载' : 'dist/index.js 无法加载，可能构建不完整或依赖缺失', action: loadable ? undefined : '重新运行 pnpm install 与 pnpm build' }));
      }
    }
    features.push({ id: 'engine', label: FEATURE_LABELS.engine, optional: false, core: true, impact: IMPACTS.engine, checks });
  }

  // 3. Base tools
  if (selected.includes('base_tools') || selected.includes('engine')) {
    const checks = [];
    const nodeParsed = semanticVersion(nodeVersion);
    const extractedNode = options.nodeVersion ? semanticVersion(options.nodeVersion) : nodeParsed;
    checks.push(check('node', 'Node.js ≥ 22', extractedNode && compareVersion(extractedNode, [22, 0, 0]) >= 0 ? 'ok' : 'incompatible',
      { version: options.nodeVersion ?? nodeVersion, path: options.nodeExecutable ?? nodeExecutable,
        detail: extractedNode && compareVersion(extractedNode, [22, 0, 0]) >= 0 ? undefined : '需要 Node.js 22 或更高版本', action: extractedNode && compareVersion(extractedNode, [22, 0, 0]) >= 0 ? undefined : '安装 Node.js 22 或更高版本' }));
    const pnpmLocated = await locateExecutable(null, 'pnpm', 'pnpm');
    const pnpmVersion = pnpmLocated.path ? await versionOf(pnpmLocated.path, ['--version']) : null;
    checks.push(check('pnpm', 'pnpm', pnpmLocated.status === 'ok' ? 'ok' : pnpmLocated.status,
      { path: pnpmLocated.path, version: pnpmVersion ?? undefined, detail: pnpmLocated.detail ?? (pnpmLocated.status === 'ok' ? '安装依赖与构建引擎时需要' : undefined), action: pnpmLocated.action ?? (pnpmLocated.status === 'ok' ? undefined : '安装 pnpm（或启用 corepack）'), required: false }));
    const gitLocated = await locateExecutable(null, 'git', 'Git');
    const gitVersion = gitLocated.path ? await versionOf(gitLocated.path) : null;
    checks.push(check('git', 'Git', gitLocated.status === 'ok' ? 'ok' : gitLocated.status,
      { path: gitLocated.path, version: gitVersion ?? undefined, detail: gitLocated.detail ?? (gitLocated.status === 'ok' ? '克隆仓库与项目版本管理时需要' : undefined), action: gitLocated.action ?? (gitLocated.status === 'ok' ? undefined : '安装 Git（仅克隆源码或使用版本管理时需要）'), required: false }));
    features.push({ id: 'base_tools', label: FEATURE_LABELS.base_tools, optional: false, core: true, impact: IMPACTS.base_tools, checks });
  }

  // 4. Media tools
  if (selected.includes('media')) {
    const checks = [];
    for (const tool of ['ffmpeg', 'ffprobe']) {
      const configured = config?.tools?.[tool];
      const located = await locateExecutable(configured, tool, tool);
      const version = located.path ? await versionOf(located.path, tool === 'ffmpeg' ? ['-version'] : ['-version']) : null;
      // Installed but version could not be read: keep the install reusable and ask the user to verify it manually.
      const noVersion = located.status === 'ok' && !version;
      const status = noVersion ? 'reusable' : located.status;
      const detail = noVersion ? '已找到程序，但无法读取版本，可能缺少执行权限' : located.detail ?? (located.status === 'ok' ? undefined : '缺少媒体处理工具');
      const action = noVersion ? '确认程序可执行或在配置中指定有效路径'
        : located.action ?? (located.status === 'ok' ? undefined : '安装 FFmpeg（包含 ffprobe）或配置已有路径');
      checks.push(check(tool, tool, status, { path: located.path, version: version ?? undefined, detail, action,
        candidates: located.candidates, configured: located.configured }));
    }
    features.push({ id: 'media', label: FEATURE_LABELS.media, optional: false, core: true, impact: IMPACTS.media, checks });
  }

  // 5. Code video & master rendering
  if (selected.includes('code_video')) {
    const checks = [];
    const profile = toolProfile(config, 'hyperframes');
    const configuredBin = argValue(profile, '--hyperframes-bin') ?? env.MVW_HYPERFRAMES_BIN ?? null;
    let located = await locateExecutable(configuredBin, 'hyperframes', 'HyperFrames CLI');
    const managed = hyperEntry(dataDir);
    if (located.status !== 'ok' && (await deps.statPath(managed)).isFile) {
      located = { status: 'reusable', path: managed, candidates: [managed],
        detail: '已安装到工作台目录，请绑定入口', action: '设置 MVW_HYPERFRAMES_BIN 为 ' + managed };
    }
    const version = located.path ? await versionOf(located.path, ['--version']) : null;
    checks.push(check('hyperframes_cli', 'HyperFrames CLI', located.status,
      { path: located.path, version: version ?? undefined, detail: located.detail ?? (located.status === 'ok' ? undefined : '缺少 HyperFrames CLI，影响代码镜头与母版渲染'),
        action: located.action ?? (located.status === 'ok' ? undefined : '安装 HyperFrames CLI 或通过 MVW_HYPERFRAMES_BIN / mvw_configure_engine 指定已有入口'), candidates: located.candidates }));
    const adapterPath = repoRoot ? join(repoRoot, 'scripts', 'adapters', 'hyperframes-render.mjs') : null;
    const adapterInfo = adapterPath ? await deps.statPath(adapterPath) : { exists: false };
    checks.push(check('render_adapter', '渲染适配器', adapterInfo.exists ? 'ok' : (repoRoot ? 'missing' : 'unchecked'),
      { path: adapterPath ?? undefined, detail: adapterInfo.exists ? undefined : (repoRoot ? '工作流仓库中缺少 scripts/adapters/hyperframes-render.mjs' : '尚未配置工作流仓库'),
        action: adapterInfo.exists ? undefined : '确认工作流仓库完整（scripts/adapters）' }));
    features.push({ id: 'code_video', label: FEATURE_LABELS.code_video, optional: true, core: false, impact: IMPACTS.code_video, checks });
  }

  // 6. MiniMax cloud
  if (selected.includes('minimax_cloud')) {
    const checks = [];
    const apiKeyEnv = typeof config?.minimax?.apiKeyEnv === 'string' && config.minimax.apiKeyEnv.trim() ? config.minimax.apiKeyEnv.trim() : 'MINIMAX_API_KEY';
    const configuredKey = Boolean(env[apiKeyEnv] && String(env[apiKeyEnv]).trim());
    const baseUrl = typeof config?.minimax?.baseUrl === 'string' ? config.minimax.baseUrl : null;
    checks.push(check('http_channel', 'HTTP 通道（区域与凭据）', configuredKey ? 'ok' : 'missing',
      { detail: configuredKey ? '已通过环境变量 ' + apiKeyEnv + ' 配置凭据（值不显示）；区域：' + (baseUrl ?? '未配置 baseUrl') : '未检测到凭据环境变量 ' + apiKeyEnv + '（值不读取、不显示）',
        action: configuredKey ? undefined : '需要直连平台时，通过宿主或环境变量配置凭据；检测程序不会自动申请密钥', required: false, envVarName: apiKeyEnv, configured: configuredKey }));
    const mmxProfile = toolProfile(config, 'minimax');
    const mmxTemplate = config?.minimax?.mmxExecutable;
    const mmxConfigured = typeof mmxTemplate === 'string' ? resolveTemplate(mmxTemplate, ctx) : '';
    const mmxLocated = await locateExecutable(mmxConfigured || null, 'mmx', 'MMX CLI');
    const mmxVersion = mmxLocated.path ? await versionOf(mmxLocated.path, ['--version']) : null;
    checks.push(check('mmx_channel', 'MMX 通道（本地命令）', mmxLocated.status,
      { path: mmxLocated.path, version: mmxVersion ?? undefined, detail: mmxLocated.detail ?? (mmxLocated.status === 'ok' ? '已配置本地 MMX 命令' : undefined),
        action: mmxLocated.action ?? (mmxLocated.status === 'ok' ? undefined : '仅在选择 MMX 直连通道时需要安装或配置路径'), required: false, candidates: mmxLocated.candidates }));
    const channelReady = configuredKey || mmxLocated.status === 'ok';
    checks.push(check('cloud_ready', '可用云端通道（HTTP 或 MMX 任一）', channelReady ? 'ok' : 'missing',
      { required: true, detail: channelReady ? '至少一个直连通道可用；宿主模式无需配置' : '两个直连通道均未配置；宿主模式仍可继续制作', action: channelReady ? undefined : '仅在使用独立 CLI/MCP 直连平台时配置凭据或本地 MMX 命令' }));
    features.push({ id: 'minimax_cloud', label: FEATURE_LABELS.minimax_cloud, optional: true, core: false, impact: IMPACTS.minimax_cloud, checks });
  }

  // 7. Local music
  if (selected.includes('local_music')) {
    const checks = [];
    const mode = typeof config?.minimax?.music?.mode === 'string' ? config.minimax.music.mode : 'api';
    const isLocalComfy = mode === 'local_comfyui';
    const isLocalDiffusers = mode === 'local_diffusers';
    checks.push(check('music_mode', '配乐方式', 'ok',
      { detail: isLocalComfy || isLocalDiffusers ? '当前选用本地配乐：' + mode : '当前未选用本地配乐（' + mode + '），宿主模式或云端配乐不受影响', required: false }));
    checks.push(check('music_selection', '本地配乐是否启用', 'ok',
      { required: true, detail: isLocalComfy || isLocalDiffusers ? '已选用本地配乐：' + mode : '未启用本地配乐；本地配乐组件不会被自动安装' }));
    if (isLocalComfy) {
      const profile = toolProfile(config, 'local_comfyui');
      const server = resolveTemplate(argValue(profile, '--server') ?? '', ctx) || 'http://127.0.0.1:8192';
      const workflowPath = resolveTemplate(argValue(profile, '--workflow') ?? '', ctx) || null;
      const workflowInfo = workflowPath ? await deps.statPath(workflowPath) : { exists: false };
      const probe = await deps.probeComfy(server, { node: 'MiniMaxMusic3', timeoutMs: 2500 });
      checks.push(check('local_workflow', 'Music3 工作流', workflowInfo.exists ? 'ok' : 'missing', { path: workflowPath ?? undefined, detail: workflowInfo.exists ? undefined : '缺少 Music3 工作流文件', action: workflowInfo.exists ? undefined : '确认工作流仓库包含 config/comfyui-music3.api.json' }));
      checks.push(check('local_service', 'ComfyUI 配乐服务', probe.reachable ? 'ok' : (probe.timeout ? 'unknown' : 'service_offline'),
        { detail: probe.reachable ? '服务可连接：' + server : (probe.timeout ? '访问超时：' + server : '服务未启动或无法连接：' + server), action: probe.reachable ? undefined : (probe.timeout ? '重试或检查地址与端口' : '确认是否需要启动 ComfyUI 服务，或更改配置地址') }));
      checks.push(check('local_nodes', 'Music3 节点与模型', probe.nodeInstalled === false ? 'missing' : (probe.nodeInstalled ? (probe.modelPresent === false ? 'missing' : 'ok') : 'unknown'),
        { detail: probe.nodeInstalled === false ? 'ComfyUI 缺少 Music3 节点' : (probe.nodeInstalled ? (probe.modelPresent === false ? '缺少 MiniMax-Music3 模型权重' : '节点已安装；模型权重需进一步确认') : '无法判断节点与模型状态（服务未返回节点信息）'),
          action: probe.nodeInstalled === false ? '安装 Music3 自定义节点' : (probe.modelPresent === false ? '只补充 MiniMax-Music3 权重或选择已有共享模型目录' : '可在 ComfyUI 中确认模型可用') }));
    } else if (isLocalDiffusers) {
      const profile = toolProfile(config, 'local_diffusers');
      const python = profile.executable && !profile.executable.includes('{{') ? profile.executable : (profile.executable ? resolveTemplate(profile.executable, ctx) : env.MVW_DIFFUSERS_PYTHON ?? '');
      const located = await locateExecutable(python || null, platform === 'win32' ? 'python' : 'python3', 'Python');
      checks.push(check('diffusers_python', 'Python 与 Diffusers 环境', located.status, { path: located.path, detail: located.detail ?? (located.status === 'ok' ? undefined : '未找到 Diffusers 运行环境'), action: located.action ?? (located.status === 'ok' ? undefined : '安装 Python 3 与 Diffusers 依赖，或选择已有环境'), candidates: located.candidates }));
      const adapterPath = repoRoot ? join(repoRoot, 'scripts', 'adapters', 'diffusers-music3.py') : null;
      const adapterInfo = adapterPath ? await deps.statPath(adapterPath) : { exists: false };
      checks.push(check('diffusers_adapter', '本地配乐适配器', adapterInfo.exists ? 'ok' : (repoRoot ? 'missing' : 'unchecked'), { path: adapterPath ?? undefined, detail: adapterInfo.exists ? undefined : '缺少 scripts/adapters/diffusers-music3.py', action: adapterInfo.exists ? undefined : '确认工作流仓库完整' }));
      const model = typeof config?.minimax?.music?.localModel === 'string' ? config.minimax.music.localModel : null;
      checks.push(check('diffusers_model', '本地配乐模型权重', 'unknown', { detail: model ? '模型 ' + model + ' 的本地权重位置需在安装前确认' : '未配置本地模型', action: '在本地模型目录或共享目录中确认权重文件' }));
    }
    features.push({ id: 'local_music', label: FEATURE_LABELS.local_music, optional: true, core: false, impact: IMPACTS.local_music, checks });
  }

  // 8. VSR
  if (selected.includes('vsr')) {
    const checks = [];
    const profile = toolProfile(config, 'vsr');
    const configured = argValue(profile, '--executable') ?? env.MVW_VSR_EXECUTABLE ?? null;
    const located = await locateExecutable(configured, 'vsr', 'VSR 字幕消除程序');
    const vsrVersion = located.path ? await versionOf(located.path, ['--version']) : null;
    checks.push(check('vsr_executable', 'VSR 入口程序', located.status,
      { path: located.path, version: vsrVersion ?? undefined, detail: located.detail ?? (located.status === 'ok' ? undefined : '缺少 VSR 执行入口'), action: located.action ?? (located.status === 'ok' ? undefined : '安装 VSR 工具并通过 MVW_VSR_EXECUTABLE 或 config/providers.yaml 指定入口'), candidates: located.candidates }));
    const adapterPath = repoRoot ? join(repoRoot, 'scripts', 'adapters', 'vsr.mjs') : null;
    const adapterInfo = adapterPath ? await deps.statPath(adapterPath) : { exists: false };
    checks.push(check('vsr_adapter', 'VSR 适配器', adapterInfo.exists ? 'ok' : (repoRoot ? 'missing' : 'unchecked'), { path: adapterPath ?? undefined, detail: adapterInfo.exists ? undefined : '缺少 scripts/adapters/vsr.mjs', action: adapterInfo.exists ? undefined : '确认工作流仓库完整' }));
    const weights = env.MVW_VSR_WEIGHTS || env.MVW_VSR_MODEL_DIR || null;
    const weightsInfo = weights ? await deps.statPath(weights) : { exists: false };
    checks.push(check('vsr_weights', 'VSR 权重与运行环境', weights ? (weightsInfo.exists ? 'ok' : 'path_error') : 'unknown',
      { path: weights ?? undefined, detail: weightsInfo.exists ? undefined : (weights ? '配置的权重目录不存在：' + weights : '未检测到 VSR 权重目录配置，请在安装前确认模型权重位置'), action: weightsInfo.exists ? undefined : '指定已有的 VSR 权重目录，或只补充缺失权重' }));
    features.push({ id: 'vsr', label: FEATURE_LABELS.vsr, optional: true, core: false, impact: IMPACTS.vsr, checks });
  }

  // 9. Upscale
  if (selected.includes('upscale')) {
    const checks = [];
    const profile = toolProfile(config, 'upscale');
    const pythonConfigured = argValue(profile, '--python') ?? env.MVW_COMFYUI_PYTHON ?? null;
    const pythonLocated = await locateExecutable(pythonConfigured, platform === 'win32' ? 'python' : 'python3', 'Python');
    const pythonVersion = pythonLocated.path ? await versionOf(pythonLocated.path, ['--version']) : null;
    const uncertainPython = pythonLocated.status === 'missing' && !pythonLocated.path;
    checks.push(check('upscale_python', '超分运行环境（Python）', uncertainPython ? 'unknown' : pythonLocated.status,
      { path: pythonLocated.path, version: pythonVersion ?? undefined, detail: uncertainPython ? '未从 PATH 确认，请 Agent 核查启动器、便携版和独立环境' : pythonLocated.detail, action: uncertainPython ? '让 Agent 定位解释器后回填' : pythonLocated.action ?? (pythonLocated.status === 'ok' ? undefined : '安装 Python 或指定已有解释器路径（MVW_COMFYUI_PYTHON）'), candidates: pythonLocated.candidates }));
    const scriptConfigured = argValue(profile, '--script') ?? env.MVW_COMFYUI_UPSCALE_SCRIPT ?? null;
    const scriptResolved = scriptConfigured ? resolveTemplate(scriptConfigured, ctx) : '';
    const adapter = repoRoot ? join(repoRoot, 'scripts', 'adapters', 'comfyui-upscale.mjs') : null;
    const scriptInfo = scriptResolved && await deps.statPath(scriptResolved);
    const actual = scriptInfo && scriptInfo.isFile && !scriptResolved.endsWith('comfyui-upscale.mjs');
    checks.push(check('upscale_script', '超分执行脚本', actual ? 'ok' : scriptResolved ? 'path_error' : 'unknown',
      { path: scriptResolved || undefined, action: actual ? undefined : '请 Agent 核对真实执行脚本，适配器不能替代脚本' }));
    checks.push(check('upscale_adapter', '超分适配器', adapter && (await deps.statPath(adapter)).exists ? 'ok' : 'unchecked',
      { path: adapter ?? undefined, required: false }));
    const port = Number(argValue(profile, '--port'));
    const server = options.upscaleServer ?? (Number.isInteger(port) && port > 0 && port <= 65535
      ? 'http://127.0.0.1:' + port : env.MVW_COMFYUI_SERVER ?? null);
    if (server) {
      const model = options.upscaleModel ?? config?.minimax?.tools?.upscaleModel ?? 'seedvr2';
      const node = model === 'animevideo' ? 'AnimeVideo' : 'SeedVR2';
      const probe = await deps.probeComfy(server, { node, timeoutMs: 2500 });
      if (!probe.reachable && probe.timeout) {
        checks.push(check('upscale_service', 'ComfyUI 超分服务', 'unknown', { detail: '访问超时：' + server, action: '重试、检查地址端口与防火墙，或更改配置地址' }));
      } else if (!probe.reachable) {
        checks.push(check('upscale_service', 'ComfyUI 超分服务', 'service_offline', { detail: '服务未启动或无法连接：' + server, action: '确认是否需要启动 ComfyUI 服务，或更改配置地址' }));
      } else {
        checks.push(check('upscale_service', 'ComfyUI 超分服务', 'ok', { detail: '服务可连接：' + server }));
        if (probe.nodeInstalled === false) {
          checks.push(check('upscale_nodes', '超分节点（' + node + '）', 'missing', { detail: 'ComfyUI 已连接，但缺少节点 ' + node, action: '安装对应的 ComfyUI 自定义节点' }));
        } else if (probe.nodeInstalled === true && probe.modelPresent === false) {
          const shared = await sharedModelFor(['seedvr2', 'SeedVR2', 'animevideo', 'AnimeVideo', node]);
          checks.push(check('upscale_nodes', '超分节点与权重（' + node + '）', shared ? 'reusable' : 'missing',
            { detail: shared ? '节点已安装，权重位于共享目录：' + shared : '节点已安装，缺少所选模型的权重',
              candidates: shared ? [shared] : undefined,
              action: shared ? '复用共享目录权重，不重复下载' : '只补对应模型权重，或选择已有共享模型目录' }));
        } else {
          checks.push(check('upscale_nodes', '超分节点与权重（' + node + '）', probe.nodeInstalled && probe.modelPresent ? 'ok' : 'unknown',
            { detail: probe.nodeInstalled ? '节点已安装；模型权重需进一步确认，dry-run 成功不代表模型已就绪' : '无法判断节点与权重状态', action: probe.nodeInstalled ? '在 ComfyUI 中确认所选模型的权重可用' : '在 ComfyUI 中确认节点与权重' }));
        }
      }
    } else {
      checks.push(check('upscale_service', 'ComfyUI 超分服务', 'unchecked', { detail: '未检测到可探测的服务地址；超分脚本连接的 ComfyUI 地址由脚本配置决定', action: '请 Agent 核对超分脚本实际连接的实例' }));
    }
    if (env.MVW_SEEDVR2_DIR && isAbsolute(env.MVW_SEEDVR2_DIR) &&
        (options.upscaleModel ?? config?.minimax?.tools?.upscaleModel ?? 'seedvr2') === 'seedvr2') {
      const missing = [], invalid = [];
      for (const [name, bytes] of seedFiles) {
        const file = await deps.statPath(join(env.MVW_SEEDVR2_DIR, name));
        if (!file.exists) missing.push(name);
        else if (!file.isFile || file.size !== bytes) invalid.push(name);
      }
      checks.push(check('seedvr2_weights', 'SeedVR2 3B FP16 与 VAE', missing.length ? 'missing' : invalid.length ? 'path_error' : 'ok',
        { path: env.MVW_SEEDVR2_DIR, meta: { missing, invalid },
          detail: ['缺少 ' + missing.join(', '), '大小异常 ' + invalid.join(', ')].filter((_, i) => i ? invalid.length : missing.length).join('，') || '已核对文件大小',
          action: invalid.length ? '请核对已有文件，安装器不会覆盖它们' : missing.length ? '仅补齐缺失的权重' : undefined }));
    }
    checks.push(check('upscale_adapter_fallback', '真实推理', 'unchecked', { required: false, detail: '适配器 dry-run 通过只说明试运行参数可用，不代表模型权重已就绪；本检测不会触发真实推理或付费调用' }));
    features.push({ id: 'upscale', label: FEATURE_LABELS.upscale, optional: true, core: false, impact: IMPACTS.upscale, checks });
  }

  // 10. Interpolate
  if (selected.includes('interpolate')) {
    const checks = [];
    const profile = toolProfile(config, 'interpolate');
    const adapterPath = repoRoot ? join(repoRoot, 'scripts', 'adapters', 'comfyui-interpolate.mjs') : null;
    const adapterInfo = adapterPath ? await deps.statPath(adapterPath) : { exists: false };
    checks.push(check('interpolate_adapter', '补帧适配器', adapterInfo.exists ? 'ok' : (repoRoot ? 'missing' : 'unchecked'), { path: adapterPath ?? undefined, detail: adapterInfo.exists ? undefined : '缺少 scripts/adapters/comfyui-interpolate.mjs', action: adapterInfo.exists ? undefined : '确认工作流仓库完整' }));
    const server = resolveTemplate(argValue(profile, '--server') ?? '', ctx) || options.interpolateServer || 'http://127.0.0.1:8191';
    const probe = await deps.probeComfy(server, { node: 'RIFE_VFI', timeoutMs: 2500 });
    if (!probe.reachable && probe.timeout) {
      checks.push(check('interpolate_service', 'ComfyUI 补帧服务', 'unknown', { service: 'comfyui', url: server, detail: '访问超时：' + server, action: '重试、检查地址端口与防火墙，或更改配置地址' }));
    } else if (!probe.reachable) {
      checks.push(check('interpolate_service', 'ComfyUI 补帧服务', 'service_offline', { service: 'comfyui', url: server, detail: '服务未启动或无法连接：' + server, action: '确认是否需要启动 ComfyUI 服务，或更改配置地址' }));
    } else {
      checks.push(check('interpolate_service', 'ComfyUI 补帧服务', 'ok', { service: 'comfyui', url: server, detail: '服务可连接：' + server }));
      if (probe.nodeInstalled === false) {
        checks.push(check('interpolate_nodes', 'RIFE 节点', 'missing', { detail: 'ComfyUI 已连接，但缺少 RIFE_VFI 节点（或 VHS 视频节点）', action: '安装 RIFE / VideoHelperSuite 自定义节点' }));
      } else if (probe.nodeInstalled === true && probe.modelPresent === false) {
        const shared = await sharedModelFor(['rife49.pth', 'rife49', 'rife']);
        checks.push(check('interpolate_nodes', 'RIFE 节点与权重', shared ? 'reusable' : 'missing',
          { detail: shared ? '节点已安装，权重位于共享目录：' + shared : '节点已安装，缺少 RIFE 权重文件',
            candidates: shared ? [shared] : undefined,
            action: shared ? '复用共享目录权重，不重复下载' : '只补对应权重文件' }));
      } else {
        checks.push(check('interpolate_nodes', 'RIFE 节点与权重', probe.nodeInstalled ? 'ok' : 'unknown',
          { detail: probe.nodeInstalled ? '节点已安装；权重文件需进一步确认' : '无法判断节点与权重状态', action: probe.nodeInstalled ? '确认 RIFE 权重文件存在' : '在 ComfyUI 中确认 RIFE_VFI 节点与权重' }));
      }
    }
    checks.push(check('interpolate_multipliers', '倍率支持（×2/×3/×4）', 'ok', { required: false, detail: '适配器支持 ×2、×3、×4；非整数目标帧率模式暂不支持' }));
    features.push({ id: 'interpolate', label: FEATURE_LABELS.interpolate, optional: true, core: false, impact: IMPACTS.interpolate, checks });
  }

  // 11. Local inference resources
  if (selected.includes('resources')) {
    const checks = [];
    const targetPaths = [dataDir, repoRoot].filter(Boolean);
    let free = null;
    let diskPath = null;
    for (const target of targetPaths) {
      free = await deps.diskFree(target);
      if (free !== null && free !== undefined) { diskPath = target; break; }
    }
    const requiredDiskBytes = Number(options.requiredDiskBytes ?? 2 * 1024 * 1024 * 1024);
    if (free === null || free === undefined) {
      checks.push(check('disk_space', '可用磁盘空间', 'unknown', { required: false, detail: '无法读取磁盘可用空间', action: '手动确认目标磁盘剩余空间' }));
    } else if (free < requiredDiskBytes) {
      checks.push(check('disk_space', '可用磁盘空间', 'missing', { path: diskPath, detail: '可用空间不足：' + Math.floor(free / 1024 / 1024) + ' MB，低于建议的 ' + Math.floor(requiredDiskBytes / 1024 / 1024) + ' MB', action: '清理磁盘或指定其他安装目录', meta: { freeBytes: free, requiredBytes: requiredDiskBytes } }));
    } else {
      checks.push(check('disk_space', '可用磁盘空间', 'ok', { path: diskPath, detail: '可用 ' + Math.floor(free / 1024 / 1024) + ' MB', meta: { freeBytes: free, requiredBytes: requiredDiskBytes } }));
    }
    const writableTargets = [configPath ? dirname(configPath) : null, repoRoot, dataDir].filter(Boolean);
    const writeChecks = await Promise.all(writableTargets.map(async target => ({ target, ok: await deps.canWrite(target) })));
    const blocked = writeChecks.filter(item => !item.ok);
    checks.push(check('write_permission', '配置与工作目录写入权限', blocked.length === 0 ? 'ok' : 'path_error',
      { detail: blocked.length === 0 ? '配置与数据目录可写' : '以下目录不可写：' + blocked.map(item => item.target).join('、'), action: blocked.length === 0 ? undefined : '调整目录权限，或指定可写的安装目录（需要管理员权限时由用户手动授权）', required: false }));
    const gpu = options.gpu ?? deps.gpu ?? null;
    if (!gpu) {
      checks.push(check('gpu', 'GPU / 显存 / 驱动', 'unknown', { required: false, detail: '无法判断：未获取到 GPU 信息（不影响云端步骤；本地推理前需确认驱动、显存与模型需求）', action: '在启动本地渲染或推理前用 nvidia-smi 或系统工具确认' }));
    } else if (gpu.available === false) {
      checks.push(check('gpu', 'GPU / 显存 / 驱动', 'missing', { required: false, detail: gpu.detail || '未检测到可用 GPU', action: '本地推理需要可用 GPU；或改用云端/宿主生成' }));
    } else if (Number.isFinite(gpu.vramGb) && Number.isFinite(options.requiredVramGb) && gpu.vramGb < options.requiredVramGb) {
      checks.push(check('gpu', 'GPU / 显存 / 驱动', 'missing', { required: false, detail: '显存不足：检测到 ' + gpu.vramGb + ' GB，需要 ' + options.requiredVramGb + ' GB', action: '降低模型配置或改用其他设备' }));
    } else {
      checks.push(check('gpu', 'GPU / 显存 / 驱动', 'ok', { required: false, detail: [gpu.name, Number.isFinite(gpu.vramGb) ? gpu.vramGb + ' GB' : null, gpu.driver].filter(Boolean).join(' · ') }));
    }
    features.push({ id: 'resources', label: FEATURE_LABELS.resources, optional: true, core: false, impact: IMPACTS.resources, checks });
  }

  for (const item of features) {
    for (const entry of item.checks) entry.lastCheckedAt = nowIso;
    const requiredChecks = item.checks.filter(entry => entry.required !== false);
    item.status = requiredChecks.length ? worst(requiredChecks.map(entry => isStatus(entry.status) ? entry.status : 'unknown')) : 'unchecked';
    const issues = item.checks.filter(entry => !['ok'].includes(entry.status));
    item.summary = item.status === 'ok'
      ? '就绪'
      : issues.length ? issues.map(entry => entry.label + '：' + entry.status).join('；') : '未检查';
  }

  const coreFeatures = features.filter(item => item.core);
  const optionalFeatures = features.filter(item => !item.core);
  const coreStatuses = coreFeatures.length ? coreFeatures.map(item => item.status) : features.map(item => item.status);
  const coreWorst = worst(coreStatuses);
  const blocked = ['missing', 'incompatible', 'path_error', 'service_offline'].includes(coreWorst);
  const unknownOnly = coreWorst === 'unknown';
  const optionalMissing = optionalFeatures.filter(item => item.checks.some(entry => ['missing', 'path_error', 'incompatible', 'service_offline'].includes(entry.status)));
  const overall = blocked ? 'blocked' : unknownOnly ? 'unknown' : optionalMissing.length ? 'partial' : 'ready';
  const counts = Object.fromEntries(CHECK_STATUSES.map(status => [status, 0]));
  for (const item of features) for (const entry of item.checks) counts[entry.status] = (counts[entry.status] ?? 0) + 1;
  const headline = overall === 'ready'
    ? '基础环境就绪'
    : blocked ? '基础环境存在缺项，可按计划修复或查看手动步骤'
    : unknownOnly ? '部分环境项目无法判断，请按提示确认'
    : '基础环境就绪；部分可选组件尚未安装或未启用';
  const nextActions = [];
  for (const item of features) {
    for (const entry of item.checks) {
      if (['missing', 'path_error', 'incompatible', 'service_offline', 'reusable', 'unknown'].includes(entry.status) && entry.action) {
        nextActions.push({ feature: item.id, checkId: entry.id, status: entry.status, label: entry.action, optional: item.optional });
      }
    }
  }
  const report = {
    schemaVersion: 1,
    generatedAt: nowIso,
    feature: featureFilter,
    summary: { overall, coreStatus: coreWorst, headline, counts,
      blockedFeatures: coreFeatures.filter(item => !['ok', 'reusable'].includes(item.status)).map(item => item.id),
      optionalMissing: optionalMissing.map(item => item.id) },
    features,
    nextActions,
    redaction: { applied: true, note: '凭据仅报告配置状态与变量名，不包含值、授权头或带密钥的地址' },
  };
  return sanitizeReport(report, env);
}

const SECRET_KEY_PATTERN = /(key|token|secret|password|credential|auth)/i;

function knownSecrets(env = process.env) {
  const values = [];
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!SECRET_KEY_PATTERN.test(key) || typeof value !== 'string') continue;
    if (value.trim().length >= 4 && !/^\d+$/.test(value)) values.push(value.trim());
  }
  return values;
}

/** Remove credential values, authorization headers and keyed query strings from free text. */
export function sanitizeText(text, env = process.env) {
  if (typeof text !== 'string') return text;
  let result = text;
  for (const secret of knownSecrets(env)) result = result.split(secret).join('***');
  result = result.replace(/Bearer\s+[A-Za-z0-9._~+-]{4,}/gi, 'Bearer ***');
  result = result.replace(/\bsk-[A-Za-z0-9_-]{4,}/g, 'sk-***');
  result = result.replace(/([?&](?:api[_-]?key|key|token|access_token|auth|authorization|signature|sig)=)[^&\s"'<>]+/gi, '$1***');
  result = result.replace(/\b(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*(?!\*\*\*)[^\s,;"']+/gi, match => {
    const index = match.search(/[:=]/);
    return match.slice(0, index + 1) + ' ***';
  });
  result = result.replace(/\b(https?:\/\/)[^/@\s]+@/gi, '$1***@');
  return result;
}

/** Deep-sanitize an arbitrary report/log payload before returning or exporting it. */
export function sanitizeReport(value, env = process.env) {
  if (typeof value === 'string') return sanitizeText(value, env);
  if (Array.isArray(value)) return value.map(item => sanitizeReport(item, env));
  if (value && typeof value === 'object') {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY_PATTERN.test(key) && /^(value|secret|token|password|authorization|header)$/i.test(key)) continue;
      output[key] = sanitizeReport(item, env);
    }
    return output;
  }
  return value;
}
