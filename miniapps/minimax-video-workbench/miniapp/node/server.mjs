import { createServer } from 'node:http';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DEFAULT_ENGINE_DIR, PAGE_COMMANDS, clearEngineCache, errorPayload, loadEngine, runOperation } from './engine.mjs';
import { createMcpHandler } from './mcp.mjs';
import { createApprovals } from './approvals.mjs';
import { PathError, mediaType, resolveInside, sendFile } from './paths.mjs';

const MANIFEST = 'assets/manifest.json';
const SCRIPT_DOC = 'script.md';
/** Decisions the page may record as an explicit human request (never reachable through the page operation whitelist). */
const EXPLICIT_DECISIONS = ['request_interpolate'];

async function readJsonBody(request, limit = 4 * 1024 * 1024) {
  let bytes = 0;
  const parts = [];
  for await (const part of request) {
    bytes += part.length;
    if (bytes > limit) { const error = new Error('请求体过大'); error.code = 'PAYLOAD_TOO_LARGE'; throw error; }
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString()); }
  catch { const error = new Error('无效的 JSON 请求'); error.code = 'INVALID_INPUT'; throw error; }
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

/** Build the HTTP handler. `deps.loadEngine` lets tests inject a mock engine. */
export function createRequestHandler(context, deps = {}) {
  const load = deps.loadEngine ?? loadEngine;
  const settingsFile = join(context.dataDir, 'settings.json');
  let settings = { engineDir: DEFAULT_ENGINE_DIR, projectDir: null };
  let job = null;

  async function init() {
    await mkdir(context.dataDir, { recursive: true });
    try { settings = { ...settings, ...JSON.parse(await readFile(settingsFile, 'utf8')) }; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  async function saveSettings(patch) {
    settings = { ...settings, ...patch };
    const temp = join(context.dataDir, randomUUID() + '.tmp');
    try { await writeFile(temp, JSON.stringify(settings, null, 2), { mode: 0o600 }); await rename(temp, settingsFile); }
    finally { await rm(temp, { force: true }); }
    return settings;
  }
  const getEngine = () => load(settings.engineDir, deps.engineModule);
  async function requireProject() {
    if (!settings.projectDir) { const error = new Error('尚未选择项目目录'); error.code = 'NO_PROJECT'; throw error; }
    return settings.projectDir;
  }

  const approvals = createApprovals(() => settings, getEngine);
  const handleMcp = createMcpHandler({ getEngine, getSettings: () => settings, saveSettings, approvals });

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
    if (request.method === 'GET' && ['/app.js', '/markdown.mjs', '/director-review.mjs'].includes(path)) {
      response.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      response.end(await readFile(join(context.pluginRoot, 'miniapp/client', path.slice(1))));
      return;
    }
    if (request.method === 'GET' && path === '/api/settings') {
      let engineReady = false;
      let engineError = null;
      try { await getEngine(); engineReady = true; } catch (error) { engineError = errorPayload(error); }
      return json(response, 200, { ...settings, engineReady, engineError });
    }
    if (request.method === 'POST' && path === '/api/settings') {
      const body = await readJsonBody(request);
      const patch = {};
      if (typeof body.engineDir === 'string' && body.engineDir.trim()) { patch.engineDir = body.engineDir.trim(); clearEngineCache(); }
      if (body.projectDir === null || typeof body.projectDir === 'string') patch.projectDir = body.projectDir?.trim() || null;
      if (patch.engineDir && !deps.engineModule) {
        try { await load(patch.engineDir); } catch (error) { return json(response, 400, { ok: false, error: errorPayload(error) }); }
      }
      return json(response, 200, { ok: true, settings: await saveSettings(patch) });
    }
    if (request.method === 'GET' && path === '/api/job') return json(response, 200, job);

    if (request.method === 'POST' && path === '/api/operation') {
      const body = await readJsonBody(request);
      const command = body?.command;
      const args = { ...(body?.args ?? {}) };
      if (command !== 'project-init' && typeof args.projectDir !== 'string') args.projectDir = await requireProject();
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
      if (command === 'project-init') await saveSettings({ projectDir: args.projectDir });
      return json(response, 200, { ok: true, result });
      } finally { if (temporary) await rm(temporary, { force: true }); }
    }

    if (request.method === 'POST' && path === '/api/explicit-request') {
      const body = await readJsonBody(request);
      const decision = body?.decision;
      if (!decision || typeof decision.type !== 'string' || !EXPLICIT_DECISIONS.includes(decision.type)) {
        const error = new Error('不支持的显式申请'); error.code = 'INVALID_INPUT'; throw error;
      }
      const projectDir = await requireProject();
      const args = { projectDir, decision };
      if (Number.isSafeInteger(body?.expectedSerial)) args.expectedSerial = body.expectedSerial;
      const engine = await getEngine();
      const result = await runOperation(engine, 'human-decide', args, ['human-decide']);
      return json(response, 200, { ok: true, result });
    }

    if (request.method === 'POST' && path === '/api/run-workers') {
      if (job?.status === 'running') return json(response, 409, { ok: false, error: { code: 'JOB_RUNNING', message: '已有后台步骤在运行' } });
      const projectDir = await requireProject();
      const current = { id: randomUUID(), status: 'running', started: Date.now(), finished: null, result: null, error: null };
      job = current;
      void (async () => {
        try {
          const engine = await getEngine();
          current.result = await runOperation(engine, 'run-workers', { projectDir }, ['run-workers']);
          current.status = 'finished';
        } catch (error) { current.status = 'error'; current.error = errorPayload(error); }
        current.finished = Date.now();
      })();
      return json(response, 202, { ok: true, job: current });
    }

    if (request.method === 'GET' && path === '/api/assets') {
      const projectDir = await requireProject();
      const file = await resolveInside(projectDir, MANIFEST).catch(() => null);
      if (!file) return json(response, 200, { assets: [] });
      const manifest = JSON.parse(await readFile(file.path, 'utf8'));
      const assets = Object.values(manifest.assets ?? {}).map(({ id, kind, localPath, bytes, createdAt, metadata }) =>
        ({ id, kind, localPath, bytes, createdAt, metadata }));
      return json(response, 200, { assets });
    }
    if (request.method === 'GET' && path === '/api/script') {
      const projectDir = await requireProject();
      const file = await resolveInside(projectDir, SCRIPT_DOC);
      response.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      response.end(await readFile(file.path, 'utf8'));
      return;
    }
    if (request.method === 'GET' && path === '/api/media') {
      const projectDir = await requireProject();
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
  }, init, getSettings: () => settings };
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
