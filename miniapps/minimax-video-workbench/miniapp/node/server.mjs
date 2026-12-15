import { createServer } from 'node:http';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DEFAULT_ENGINE_DIR, PAGE_COMMANDS, clearEngineCache, errorPayload, loadEngine, runOperation } from './engine.mjs';
import { createMcpHandler } from './mcp.mjs';
import { createApprovals } from './approvals.mjs';
import { PathError, mediaType, resolveInside, sendFile } from './paths.mjs';

const MANIFEST = 'assets/manifest.json';
const SCRIPT_DOC = 'script.md';
/** Decisions the page may record as an explicit human request (never reachable through the page operation whitelist). */
const EXPLICIT_DECISIONS = ['request_interpolate'];
/** Every page request names the workspace it belongs to; bindings are stored per workspace. */
const WORKSPACE_HEADER = 'x-mvw-workspace';
/** Bindings of an unidentified workspace live in memory only and are never written to disk. */
const EPHEMERAL_PREFIX = 'ephemeral:';
const DEFAULT_WORKSPACE = 'default';
const DISCOVERY_SKIP = new Set(['node_modules', '.git', 'assets', 'shots', 'ledger', 'exports', 'source']);

/** Find the most recently modified video project (a directory holding project.yaml) inside a workspace. */
export async function discoverWorkspaceProject(rootDir) {
  const found = [];
  async function visit(dir, depth) {
    let info;
    try { info = await stat(dir); } catch { return; }
    if (!info.isDirectory()) return;
    try {
      const projectFile = await stat(join(dir, 'project.yaml'));
      if (projectFile.isFile()) found.push({ dir: resolve(dir), mtime: projectFile.mtimeMs });
    } catch { /* no project.yaml here */ }
    if (depth >= 2) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || DISCOVERY_SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
      await visit(join(dir, entry.name), depth + 1);
    }
  }
  await visit(rootDir, 0);
  found.sort((left, right) => right.mtime - left.mtime);
  if (!found[0]) return null;
  try { return await realpath(found[0].dir); } catch { return found[0].dir; }
}

async function readJsonBody(request, limit = 4 * 1024 * 1024) {
  let bytes = 0;
  const parts = [];
  for await (const part of request) {
    bytes += part.length;
    if (bytes > limit) { const error = new Error('请求体过大'); error.code = 'PAYLOAD_TOO_LARGE'; throw error; }
    parts.push(Buffer.from(part));
  }
  try { return JSON.parse(Buffer.concat(parts).toString()); }
  catch { const error = new Error('无效的 JSON 请求'); error.code = 'INVALID_INPUT'; throw error; }
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

/** Normalize a workspace directory into a stable key; returns null when the value cannot be used. */
export function workspaceKey(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.startsWith(EPHEMERAL_PREFIX)) return value;
  return value.replace(/[\\/]+$/, '').toLowerCase() || DEFAULT_WORKSPACE;
}

/** Header values are ISO-8859-1 only; the page percent-encodes workspace directories that may hold other characters. */
function decodeWorkspaceHeader(raw) {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || !value.startsWith('v1:')) return value;
  try { return decodeURIComponent(value.slice(3)); } catch { return value; }
}

/** Build the HTTP handler. `deps.loadEngine` lets tests inject a mock engine. */
export function createRequestHandler(context, deps = {}) {
  const load = deps.loadEngine ?? loadEngine;
  const settingsFile = join(context.dataDir, 'settings.json');
  let settings = { engineDir: DEFAULT_ENGINE_DIR, projects: {} };
  let version = '0.0.0';
  /** projectDir -> background job; one job per project, never shared between projects. */
  const jobs = new Map();
  /** Workspace bindings that must not outlive this process. */
  const memoryProjects = new Map();
  /** Workspaces that have opened the workbench in this process; used to bind projects created through MCP. */
  const knownWorkspaces = new Set();

  async function init() {
    await mkdir(context.dataDir, { recursive: true });
    let stored = null;
    try { stored = JSON.parse(await readFile(settingsFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stored && typeof stored === 'object') {
      if (typeof stored.engineDir === 'string' && stored.engineDir.trim()) settings.engineDir = stored.engineDir.trim();
      const projects = stored.projects;
      if (projects && typeof projects === 'object' && !Array.isArray(projects)) {
        for (const [key, value] of Object.entries(projects)) {
          const normalized = workspaceKey(key);
          if (normalized && !normalized.startsWith(EPHEMERAL_PREFIX) && typeof value === 'string' && value.trim()) {
            settings.projects[normalized] = value.trim();
          }
        }
      }
      // The former single global projectDir was shared by every conversation: drop it instead of migrating it.
      if (stored.projectDir !== undefined) await persist();
    }
    try {
      const manifest = JSON.parse(await readFile(join(context.pluginRoot, '.minimax-plugin/plugin.json'), 'utf8'));
      if (typeof manifest.version === 'string') version = manifest.version;
    } catch { /* the manifest is optional for tests */ }
  }

  async function persist() {
    const temp = join(context.dataDir, randomUUID() + '.tmp');
    try { await writeFile(temp, JSON.stringify(settings, null, 2), { mode: 0o600 }); await rename(temp, settingsFile); }
    finally { await rm(temp, { force: true }); }
  }

  const projectFor = key => memoryProjects.get(key) ?? settings.projects[key] ?? null;
  async function bindProject(key, projectDir) {
    if (key.startsWith(EPHEMERAL_PREFIX)) { memoryProjects.set(key, projectDir); return; }
    settings.projects[key] = projectDir;
    await persist();
  }
  async function unbindProject(key) {
    memoryProjects.delete(key);
    if (key in settings.projects) { delete settings.projects[key]; await persist(); }
  }

  const getEngine = () => load(settings.engineDir, deps.engineModule);
  async function requireProject(key) {
    const projectDir = projectFor(key);
    if (!projectDir) { const error = new Error('当前工作区尚未选择项目目录'); error.code = 'NO_PROJECT'; throw error; }
    return projectDir;
  }

  /** Persist an engine directory picked by the Agent through MCP (the page exposes no form for it). */
  async function configureEngine(engineDir) {
    const next = typeof engineDir === 'string' ? engineDir.trim() : '';
    if (!next) { const error = new Error('引擎目录不能为空'); error.code = 'INVALID_INPUT'; throw error; }
    if (!deps.engineModule) await load(next);
    settings.engineDir = next;
    clearEngineCache();
    await persist();
    return { engineDir: next };
  }

  /** Bind a project created through MCP to a workspace that has the workbench open. */
  async function bindKnownWorkspaceFor(projectDir) {
    const target = resolve(projectDir);
    for (const key of knownWorkspaces) {
      if (key.startsWith(EPHEMERAL_PREFIX)) continue;
      const rel = relative(resolve(key), target);
      if (!rel.startsWith('..') && !isAbsolute(rel)) { await bindProject(key, projectDir); return; }
    }
    const unbound = [...knownWorkspaces].filter(key => !key.startsWith(EPHEMERAL_PREFIX) && !projectFor(key));
    if (unbound.length === 1) await bindProject(unbound[0], projectDir);
  }

  const approvals = createApprovals({ getEngine, getEngineDir: () => settings.engineDir });
  const handleMcp = createMcpHandler({
    getEngine, approvals, getVersion: () => version,
    configureEngine, onProjectCreated: bindKnownWorkspaceFor,
  });

  function pageWorkspace(request, url) {
    const header = request.headers[WORKSPACE_HEADER];
    const key = workspaceKey(decodeWorkspaceHeader(header) ?? url.searchParams.get('workspace'));
    if (!key) { const error = new Error('缺少工作区标识'); error.code = 'INVALID_INPUT'; throw error; }
    knownWorkspaces.add(key);
    return key;
  }

  async function handle(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    const url = new URL(request.url ?? '/', 'http://miniapp.local');
    const path = url.pathname;

    if (path === '/mcp/video-workbench') return handleMcp(request, response);
    if (request.method === 'GET' && (path === '/workbench' || path === '/')) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(await readFile(join(context.pluginRoot, 'miniapp/client/index.html')));
      return;
    }
    if (request.method === 'GET' && ['/app.js', '/markdown.mjs', '/director-review.mjs', '/media-groups.mjs'].includes(path)) {
      response.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      response.end(await readFile(join(context.pluginRoot, 'miniapp/client', path.slice(1))));
      return;
    }

    if (!path.startsWith('/api/')) { json(response, 404, { error: 'not_found' }); return; }
    const workspace = pageWorkspace(request, url);

    if (request.method === 'GET' && path === '/api/settings') {
      let engineReady = false;
      let engineError = null;
      let engine = null;
      try { engine = await getEngine(); engineReady = true; } catch (error) { engineError = errorPayload(error); }
      const generationMode = engine?.generationMode ?? null;
      const configuredGenerationMode = engine?.configuredGenerationMode ?? null;
      let projectDir = projectFor(workspace);
      if (!projectDir && !workspace.startsWith(EPHEMERAL_PREFIX)) {
        const discovered = await discoverWorkspaceProject(workspace);
        if (discovered) { await bindProject(workspace, discovered); projectDir = discovered; }
      }
      return json(response, 200, {
        engineDir: settings.engineDir, projectDir,
        workspace: { key: workspace, persistent: !workspace.startsWith(EPHEMERAL_PREFIX) },
        engineReady, engineError, generationMode, configuredGenerationMode,
        generationModeOverridden: Boolean(engineReady && generationMode && configuredGenerationMode && configuredGenerationMode !== generationMode),
      });
    }
    if (request.method === 'POST' && path === '/api/settings') {
      const body = await readJsonBody(request);
      if (typeof body.engineDir === 'string' && body.engineDir.trim()) {
        const engineDir = body.engineDir.trim();
        if (!deps.engineModule) {
          try { await load(engineDir); } catch (error) { return json(response, 400, { ok: false, error: errorPayload(error) }); }
        }
        settings.engineDir = engineDir;
        clearEngineCache();
        await persist();
      }
      if (body.projectDir === null) await unbindProject(workspace);
      else if (typeof body.projectDir === 'string') {
        if (!body.projectDir.trim()) { const error = new Error('项目目录不能为空'); error.code = 'INVALID_INPUT'; throw error; }
        await bindProject(workspace, body.projectDir.trim());
      }
      return json(response, 200, { ok: true, settings: { engineDir: settings.engineDir, projectDir: projectFor(workspace) } });
    }
    if (request.method === 'GET' && path === '/api/job') {
      const projectDir = projectFor(workspace);
      return json(response, 200, projectDir ? jobs.get(projectDir) ?? null : null);
    }

    if (request.method === 'POST' && path === '/api/operation') {
      const body = await readJsonBody(request);
      const command = body?.command;
      const args = { ...(body?.args ?? {}) };
      if (command !== 'project-init' && typeof args.projectDir !== 'string') args.projectDir = await requireProject(workspace);
      let temporary = null;
      if (command === 'import-script' && typeof args.script === 'string') {
        temporary = join(context.dataDir, 'import-' + randomUUID() + '.yaml');
        await writeFile(temporary, args.script, { mode: 0o600 });
        delete args.script;
        args.scriptPath = temporary;
      }
      try {
        const engine = await getEngine();
        const result = await runOperation(engine, command, args, PAGE_COMMANDS);
        if (command === 'project-init') await bindProject(workspace, args.projectDir);
        return json(response, 200, { ok: true, result });
      } finally { if (temporary) await rm(temporary, { force: true }); }
    }

    if (request.method === 'POST' && path === '/api/explicit-request') {
      const body = await readJsonBody(request);
      const decision = body?.decision;
      if (!decision || typeof decision.type !== 'string' || !EXPLICIT_DECISIONS.includes(decision.type)) {
        const error = new Error('不支持的显式申请'); error.code = 'INVALID_INPUT'; throw error;
      }
      const projectDir = await requireProject(workspace);
      const args = { projectDir, decision };
      if (Number.isSafeInteger(body?.expectedSerial)) args.expectedSerial = body.expectedSerial;
      const engine = await getEngine();
      const result = await runOperation(engine, 'human-decide', args, ['human-decide']);
      return json(response, 200, { ok: true, result });
    }

    if (request.method === 'POST' && path === '/api/run-workers') {
      const projectDir = await requireProject(workspace);
      if (jobs.get(projectDir)?.status === 'running') return json(response, 409, { ok: false, error: { code: 'JOB_RUNNING', message: '该项目已有后台步骤在运行' } });
      const { operation } = await readJsonBody(request);
      if (operation !== undefined && operation !== 'bgm') {
        return json(response, 400, { ok: false, error: { code: 'INVALID_INPUT', message: '页面仅能显式选择本机配乐备选' } });
      }
      const current = { id: randomUUID(), status: 'running', started: Date.now(), finished: null, result: null, error: null };
      jobs.set(projectDir, current);
      void (async () => {
        try {
          const engine = await getEngine();
          current.result = await runOperation(engine, 'run-workers', { projectDir, operation }, ['run-workers']);
          current.status = 'finished';
        } catch (error) { current.status = 'error'; current.error = errorPayload(error); }
        current.finished = Date.now();
      })();
      return json(response, 202, { ok: true, job: current });
    }

    if (request.method === 'GET' && path === '/api/assets') {
      const projectDir = await requireProject(workspace);
      const file = await resolveInside(projectDir, MANIFEST).catch(() => null);
      if (!file) return json(response, 200, { assets: [] });
      const manifest = JSON.parse(await readFile(file.path, 'utf8'));
      const assets = Object.values(manifest.assets ?? {}).map(({ id, kind, localPath, derivedFrom, bytes, createdAt, metadata }) =>
        ({ id, kind, localPath, derivedFrom, bytes, createdAt, metadata }));
      return json(response, 200, { assets });
    }
    if (request.method === 'GET' && path === '/api/script') {
      const projectDir = await requireProject(workspace);
      const file = await resolveInside(projectDir, SCRIPT_DOC);
      response.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      response.end(await readFile(file.path, 'utf8'));
      return;
    }
    if (request.method === 'GET' && path === '/api/media') {
      const projectDir = await requireProject(workspace);
      const assetId = url.searchParams.get('assetId');
      if (!assetId) throw new PathError('INVALID_INPUT', 'assetId is required');
      const manifestFile = await resolveInside(projectDir, MANIFEST);
      const manifest = JSON.parse(await readFile(manifestFile.path, 'utf8'));
      const asset = manifest.assets?.[assetId];
      if (!asset) throw new PathError('ASSET_NOT_FOUND', assetId);
      const file = await resolveInside(projectDir, asset.localPath);
      const contentType = mediaType(file.path);
      if (!contentType) return json(response, 415, { error: 'unsupported_media' });
      return sendFile(request, response, file.path, file.size, contentType);
    }
    json(response, 404, { error: 'not_found' });
  }

  return { handle: async (request, response) => {
    try { await handle(request, response); }
    catch (error) {
      const status = error instanceof PathError ? (error.code === 'PATH_OUTSIDE_PROJECT' ? 403 : 404)
        : error?.code === 'NO_PROJECT' || error?.code === 'ENGINE_NOT_FOUND' || error?.code === 'COMMAND_NOT_ALLOWED' ? 400
        : error?.code === 'INVALID_INPUT' || error?.code === 'PAYLOAD_TOO_LARGE' ? 400 : 409;
      if (!response.headersSent) json(response, status, { ok: false, error: errorPayload(error) });
      else response.end();
    }
  }, init, getSettings: () => ({ engineDir: settings.engineDir, projects: { ...settings.projects } }) };
}

/** MiniMax Code Node entry. */
export async function start(context) {
  const app = createRequestHandler(context);
  await app.init();
  const server = createServer((request, response) => { void app.handle(request, response); });
  await new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once('error', onError);
    server.listen(context.listen.port, context.listen.host, () => { server.off('error', onError); resolve(); });
  });
  context.logger?.info?.('miniapp.runtime.listening');

  let disposal;
  const dispose = () => {
    if (disposal) return disposal;
    context.signal?.removeEventListener?.('abort', onAbort);
    disposal = new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    return disposal;
  };
  const onAbort = () => { void dispose().catch(() => undefined); };
  context.signal?.addEventListener?.('abort', onAbort, { once: true });
  if (context.signal?.aborted) await dispose();
  return { dispose };
}
