import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestHandler } from '../miniapp/node/server.mjs';
import { parseRange, resolveInside } from '../miniapp/node/paths.mjs';

const here = fileURLToPath(new URL('..', import.meta.url));
const repo = join(here, '..', '..');

// Loopback calls to the plugin's own backend are allowed; anything else fails the suite,
// so no test can reach a paid MiniMax HTTP endpoint.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    throw new Error('outbound network disabled in workbench tests: ' + url.href);
  }
  return realFetch(input, init);
};

/** In-memory stand-in for the workflow engine: no HTTP, no CLI, no spend. */
function mockEngine() {
  const projects = new Map();
  const operations = [
    { name: 'mvw_project_init', command: 'project-init' },
    { name: 'mvw_status', command: 'status' },
    { name: 'mvw_next', command: 'next' },
    { name: 'mvw_submit', command: 'submit' },
    { name: 'mvw_run_workers', command: 'run-workers' },
    { name: 'mvw_human_decide', command: 'human-decide' },
    { name: 'mvw_import_script', command: 'import-script' },
  ];
  const status = dir => ({
    stage: projects.get(dir).stage, revision: projects.get(dir).revision, estimatedCost: 0, budgetCap: 50,
    assetCount: 0, blocker: projects.get(dir).stage.endsWith('checkpoint') ? 'BLOCKED_BY_HUMAN_CHECKPOINT' : undefined,
    stepsSnapshot: [{ title: '剧本', stage: 'script', status: 'done' }],
  });
  const module = {
    operations,
    toolDefinitions: () => operations.map(({ name, command }) => ({
      name, description: command, inputSchema: { type: 'object', properties: { projectDir: { type: 'string' } }, required: ['projectDir'] },
    })),
    loadConfig: () => ({}),
    Orchestrator: class {},
  };
  const runner = async (command, args) => {
    const dir = args.projectDir;
    if (!dir) { const error = new Error('projectDir required'); error.code = 'INVALID_INPUT'; throw error; }
    if (command === 'project-init') {
      if (!args.project?.project_id) { const error = new Error('project_id required'); error.code = 'INVALID_INPUT'; throw error; }
      projects.set(dir, { stage: 'script_author', revision: 0, decisions: [] });
      return status(dir);
    }
    if (!projects.has(dir)) { const error = new Error('no project'); error.code = 'NOT_FOUND'; throw error; }
    const project = projects.get(dir);
    if (command === 'status') return status(dir);
    if (command === 'next') return { code: 'TICKET_READY', ticket: { ticketId: 'ticket-1', role: project.stage } };
    if (command === 'import-script') { project.stage = 'script_checkpoint'; project.revision++; return { code: 'BLOCKED_BY_HUMAN_CHECKPOINT', ...status(dir) }; }
    if (command === 'human-decide') { project.decisions.push(args.decision); project.stage = 'references_author'; return status(dir); }
    if (command === 'submit') return { ok: true };
    if (command === 'run-workers') { project.stage = 'tts'; return status(dir); }
    throw new Error('unknown command ' + command);
  };
  module.operations = operations.map(item => ({ ...item, invoke: (_orchestrator, args) => runner(item.command, args) }));
  return { module, projects };
}

async function boot(engineModule) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mvw-workbench-'));
  const context = { pluginRoot: here, dataDir, listen: { host: '127.0.0.1', port: 0 }, signal: new AbortController().signal, logger: { info() {} } };
  const app = createRequestHandler(context, { engineModule, loadEngine: async () => ({ module: engineModule, orchestrator: {} }) });
  await app.init();
  const server = createServer((request, response) => { void app.handle(request, response); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  return { base, dataDir, close: () => new Promise(resolve => server.close(resolve)) };
}

const call = async (base, path, body) => {
  const response = await fetch(base + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, headers: response.headers };
};

test('page and static assets are served by the plugin backend', async () => {
  const { base, close } = await boot(mockEngine().module);
  const page = await fetch(base + '/workbench');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /视频制作工作台/);
  assert.equal((await fetch(base + '/app.js')).status, 200);
  await close();
});

test('end to end: create project, import script, read status, human decision', async () => {
  const engine = mockEngine();
  const { base, dataDir, close } = await boot(engine.module);
  const projectDir = join(dataDir, 'demo');

  const created = await call(base, '/api/operation', {
    command: 'project-init',
    args: { projectDir, project: { project_id: 'demo', resolution: '768P', aspectRatio: '16:9', budgetCap: 50, initMode: 'm4_default' } },
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.result.stage, 'script_author');

  const imported = await call(base, '/api/operation', { command: 'import-script', args: { script: { shots: [] } } });
  assert.equal(imported.body.result.stage, 'script_checkpoint');

  const status = await call(base, '/api/operation', { command: 'status' });
  assert.equal(status.body.result.blocker, 'BLOCKED_BY_HUMAN_CHECKPOINT');

  const decided = await call(base, '/api/operation', { command: 'human-decide', args: { decision: { type: 'approve_script' } } });
  assert.equal(decided.body.result.stage, 'references_author');
  assert.deepEqual(engine.projects.get(projectDir).decisions, [{ type: 'approve_script' }]);

  const settings = await call(base, '/api/settings');
  assert.equal(settings.body.projectDir, projectDir);
  await close();
});

test('managed MCP exposes ticket tools but never human approval', async () => {
  const { base, dataDir, close } = await boot(mockEngine().module);
  const projectDir = join(dataDir, 'mcp-demo');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir, project: { project_id: 'mcp-demo' } } });

  const list = await call(base, '/mcp/video-workbench', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = list.body.result.tools.map(tool => tool.name);
  assert.ok(names.includes('mvw_next') && names.includes('mvw_submit') && names.includes('mvw_run_workers'));
  assert.ok(!names.includes('mvw_human_decide'));

  const blocked = await call(base, '/mcp/video-workbench', {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mvw_human_decide', arguments: { decision: { type: 'release' } } },
  });
  assert.equal(blocked.body.result.isError, true);

  const status = await call(base, '/mcp/video-workbench', {
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mvw_status', arguments: {} },
  });
  assert.equal(JSON.parse(status.body.result.content[0].text).result.stage, 'script_author');
  await close();
});

test('media is read by asset id, confined to the project, with HTTP range support', async () => {
  const { base, dataDir, close } = await boot(mockEngine().module);
  const projectDir = join(dataDir, 'media-demo');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir, project: { project_id: 'media-demo' } } });
  await mkdir(join(projectDir, 'assets'), { recursive: true });
  await mkdir(join(projectDir, 'shots'), { recursive: true });
  const payload = Buffer.from('0123456789abcdefghij');
  await writeFile(join(projectDir, 'shots', 'clip.mp4'), payload);
  const { createHash } = await import('node:crypto');
  await writeFile(join(projectDir, 'assets', 'manifest.json'), JSON.stringify({ assets: {
    clip: { id: 'clip', kind: 'video', localPath: 'shots/clip.mp4', sha256: createHash('sha256').update(payload).digest('hex'), bytes: payload.length, metadata: {}, createdAt: new Date().toISOString() },
  } }));

  const listed = await call(base, '/api/assets');
  assert.equal(listed.body.assets.length, 1);

  const full = await fetch(base + '/api/media?assetId=clip');
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(Buffer.from(await full.arrayBuffer()).toString(), payload.toString());

  const ranged = await fetch(base + '/api/media?assetId=clip', { headers: { Range: 'bytes=4-9' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), 'bytes 4-9/20');
  assert.equal(Buffer.from(await ranged.arrayBuffer()).toString(), '456789');

  await writeFile(join(projectDir, 'shots', 'composition.html'), '<html>Composition</html>');
  await writeFile(join(projectDir, 'assets', 'manifest.json'), JSON.stringify({ assets: {
    composition: { localPath: 'shots/composition.html' }, outside: { localPath: '../secret.txt' },
  } }));
  assert.equal((await fetch(base + '/api/media?assetId=composition')).status, 415);
  assert.equal((await fetch(base + '/api/media?assetId=outside')).status, 403);
  assert.equal((await fetch(base + '/api/project-file?path=shots/composition.html')).status, 404);
  const missing = await fetch(base + '/api/media?assetId=nope');
  assert.equal(missing.status, 404);
  await close();
});

test('path guard and range parser reject escapes and bad ranges', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mvw-guard-'));
  await writeFile(join(root, 'ok.txt'), 'ok');
  assert.equal((await resolveInside(root, 'ok.txt')).size, 2);
  await assert.rejects(() => resolveInside(root, '../ok.txt'), error => error.code === 'PATH_OUTSIDE_PROJECT');
  await assert.rejects(() => resolveInside(root, 'D:/Windows/win.ini'), error => error.code === 'PATH_OUTSIDE_PROJECT');
  assert.deepEqual(parseRange('bytes=0-4', 10), { start: 0, end: 4 });
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 });
  assert.throws(() => parseRange('bytes=20-30', 10), error => error.code === 'RANGE_NOT_SATISFIABLE');
  await rm(root, { recursive: true, force: true });
});

test('run-workers runs in the background and is reported by the job endpoint', async () => {
  const { base, dataDir, close } = await boot(mockEngine().module);
  const projectDir = join(dataDir, 'job-demo');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir, project: { project_id: 'job-demo' } } });
  const started = await call(base, '/api/run-workers', {});
  assert.equal(started.status, 202);
  let job;
  for (let attempt = 0; attempt < 50; attempt++) {
    job = (await call(base, '/api/job')).body;
    if (job.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(job.status, 'finished');
  assert.equal(job.result.stage, 'tts');
  const refused = await call(base, '/api/operation', { command: 'submit', args: { ticketId: 'x', result: {} } });
  assert.equal(refused.status, 400);
  await close();
});

test('package directory and zip contain every declared artifact', async () => {
  const dist = join(repo, 'miniapps', 'dist', 'minimax-video-workbench');
  const zip = join(repo, 'miniapps', 'dist', 'minimax-video-workbench-0.1.0.zip');
  if (!existsSync(zip)) return; // run `node scripts/build-miniapp.mjs` first
  for (const file of ['.minimax-plugin/plugin.json', 'package.json', 'servers.mcp.json', 'miniapp/miniapp.json',
    'miniapp/client/index.html', 'miniapp/client/app.js', 'miniapp/node/server.mjs', 'miniapp/node/mcp.mjs',
    'skills/minimax-video-workbench/SKILL.md', 'icon.png']) {
    assert.ok(existsSync(join(dist, file)), 'missing in directory: ' + file);
  }
  const manifest = JSON.parse(await readFile(join(dist, '.minimax-plugin/plugin.json'), 'utf8'));
  const declaration = JSON.parse(await readFile(join(dist, 'miniapp/miniapp.json'), 'utf8'));
  assert.equal(declaration.runtime.entry, './miniapp/node/server.mjs');
  assert.deepEqual(declaration.mcpEndpoints, [{ server: 'video-workbench', path: '/mcp/video-workbench' }]);
  assert.deepEqual(manifest.mcpServers, ['servers.mcp.json']);
  assert.equal(declaration.engines.mcode, '>=3.1.20');
  assert.ok(!existsSync(join(dist, 'miniapp', 'node', 'node_modules')));
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const listing = await promisify(execFile)('powershell', ['-NoProfile', '-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::OpenRead('${zip}').Entries | ForEach-Object { $_.FullName } | Out-String`]);
  for (const entry of ['.minimax-plugin/plugin.json', 'miniapp/miniapp.json', 'miniapp/client/index.html',
    'miniapp/node/server.mjs', 'servers.mcp.json', 'skills/minimax-video-workbench/SKILL.md']) {
    assert.match(listing.stdout.replace(/\\/g, '/'), new RegExp(entry.replace(/[./]/g, '\\$&')));
  }
});
