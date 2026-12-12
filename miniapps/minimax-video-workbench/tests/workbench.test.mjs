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
import { renderMarkdown } from '../miniapp/client/markdown.mjs';
import { splitDirectorScript, reviewSectionForStage } from '../miniapp/client/director-review.mjs';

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
    stage: projects.get(dir).stage, revision: projects.get(dir).revision, serial: projects.get(dir).revision, estimatedCost: 0, budgetCap: 50,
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
    if (command === 'human-decide') {
      if (args.expectedSerial !== project.revision) throw Object.assign(new Error('changed checkpoint'), { code: 'APPROVAL_STALE' });
      project.decisions.push(args.decision);
      project.stage = 'references_author';
      return status(dir);
    }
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

const call = async (base, path, body, headers = {}) => {
  const response = await fetch(base + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, headers: response.headers };
};

async function callMcpTool(base, name, args) {
  const response = await call(base, '/mcp/video-workbench', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });
  return JSON.parse(response.body.result.content[0].text);
}

test('page and static assets are served by the plugin backend', async () => {
  const { base, close } = await boot(mockEngine().module);
  const page = await fetch(base + '/workbench');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /视频制作工作台/);
  assert.match(html, /role="tablist"/);
  assert.doesNotMatch(html, /approveRequest|rejectRequest|data-decision/);
  assert.equal((await fetch(base + '/app.js')).status, 200);
  assert.equal((await fetch(base + '/markdown.mjs')).status, 200);
  assert.equal((await fetch(base + '/director-review.mjs')).status, 200);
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

  const proposed = await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script' });
  const decided = await callMcpTool(base, 'mvw_apply_approval', { requestId: proposed.requestId, response: 'approve' });
  assert.equal(decided.result.stage, 'references_author');
  assert.deepEqual(engine.projects.get(projectDir).decisions, [{ type: 'approve_script' }]);

  const settings = await call(base, '/api/settings');
  assert.equal(settings.body.projectDir, projectDir);
  await close();
});

test('managed MCP exposes prepared approvals without the unrestricted decision tool', async () => {
  const { base, dataDir, close } = await boot(mockEngine().module);
  const projectDir = join(dataDir, 'mcp-demo');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir, project: { project_id: 'mcp-demo' } } });

  const list = await call(base, '/mcp/video-workbench', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = list.body.result.tools.map(tool => tool.name);
  assert.ok(names.includes('mvw_next') && names.includes('mvw_submit') && names.includes('mvw_run_workers'));
  assert.ok(!names.includes('mvw_human_decide'));
  assert.ok(names.includes('mvw_request_approval'));
  assert.ok(names.includes('mvw_apply_approval'));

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

test('prepared chat approvals support cancellation and reject stale or repeated decisions', async t => {
  const engine = mockEngine();
  const { base, dataDir, close } = await boot(engine.module);
  t.after(close);
  const projectDir = join(dataDir, '审批 # demo');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, 'script.md'), '# 待审剧本');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir, project: { project_id: 'approval-demo' } } });
  const importScript = () => call(base, '/api/operation', { command: 'import-script', args: { script: { shots: [] } } });
  await importScript();
  const propose = async () => {
    const request = await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script' });
    assert.equal(request.status, 'pending');
    assert.match(request.message, /ask_user/);
    assert.match(request.reviewFiles[0].path, /审批 # demo\/script\.md$/);
    assert.match(request.reviewMarkdown, /^- \[导演稿\]\(<.*审批 %23 demo\/script\.md>\)$/);
    assert.deepEqual(request.missingReviewFiles, []);
    return request.requestId;
  };
  const resolveRequest = (requestId, response) => callMcpTool(base, 'mvw_apply_approval', { requestId, response });
  const first = await propose();
  assert.equal(await propose(), first);
  assert.equal((await call(base, '/api/approval', { id: first, response: 'approve' })).status, 404);
  assert.equal((await resolveRequest('wrong-id', 'approve')).error.code, 'APPROVAL_STALE');
  assert.equal((await resolveRequest(first, 'reject')).status, 'rejected');
  assert.equal(engine.projects.get(projectDir).decisions.length, 0);
  const stale = await propose();
  await importScript();
  assert.equal((await resolveRequest(stale, 'approve')).error.code, 'APPROVAL_STALE');
  const accepted = await propose();
  assert.equal((await resolveRequest(accepted, 'approve')).status, 'approved');
  assert.equal((await resolveRequest(accepted, 'approve')).error.code, 'APPROVAL_STALE');
  assert.deepEqual(engine.projects.get(projectDir).decisions, [{ type: 'approve_script' }]);
});

test('explicit interpolation requests are recorded from the page and refuse other decisions', async () => {
  const engine = mockEngine();
  const { base, dataDir, close } = await boot(engine.module);
  const projectDir = join(dataDir, 'interp-demo');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir, project: { project_id: 'interp-demo' } } });
  assert.match(await (await fetch(base + '/workbench')).text(), /本地插帧/);

  const refused = await call(base, '/api/explicit-request', { decision: { type: 'approve_script' } });
  assert.equal(refused.status, 400);

  const status = await call(base, '/api/operation', { command: 'status' });
  const decision = { type: 'request_interpolate', shotIds: ['shot_01'], master: true, multiplier: 2 };
  const accepted = await call(base, '/api/explicit-request', { decision, expectedSerial: status.body.result.serial });
  assert.equal(accepted.status, 200);
  assert.deepEqual(engine.projects.get(projectDir).decisions, [decision]);

  const stale = await call(base, '/api/explicit-request', { decision, expectedSerial: status.body.result.serial + 5 });
  assert.equal(stale.status, 409);
  assert.deepEqual(engine.projects.get(projectDir).decisions, [decision]);
  await close();
});

test('director Markdown renders tables and checklists and treats raw markup as text', () => {
  const html = renderMarkdown([
    '<!-- generated -->', '# 导演稿', '> revision 1', '| 标题 | 台词 |', '|---|---|',
    '| 片名 | **你好**<br>世界 |', '- [x] 验收', '<img src=x onerror=alert(1)>',
  ].join('\n'));
  assert.match(html, /<h1>导演稿<\/h1>/);
  assert.match(html, /<td><strong>你好<\/strong><br>世界<\/td>/);
  assert.match(html, /<li>☑ 验收<\/li>/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img|generated/);
});

test('director review separates shots, production details and stage-specific chapters', () => {
  const markdown = [
    '# 测试项目', '## 一、项目概览', '| 画幅 | 16:9 |', '## 二、视觉与音频总纲', '冷色调',
    '## 三、实体锚点一览', '人物参考', '## 四、分镜脚本',
    '### 镜 1 · shot_01 · 楼梯', '**头部标签**：[shot_01] · 引擎：H3 · 时长：3s · 承接：开场',
    '**生成参数**：参考素材', '#### 镜内节拍', '角色上楼', '#### 音频', '脚步音', '#### 验收清单', '- [ ] 轮廓清晰',
    '### 镜 2 · shot_02', '#### 镜内节拍', '窗边停步',
    '~~~md', '## 五、后期音画', '### 镜 3 · accidental', '~~~',
    '<!--', '## 五、后期音画', '-->',
    '## 五、后期音画', '只在后期处理字幕', '## 修改意见', '- 节奏放慢',
  ].join('\r\n');
  const document = splitDirectorScript(markdown);
  assert.equal(document.full, markdown);
  assert.deepEqual(document.shots.map(shot => shot.id), ['shot_01', 'shot_02']);
  const first = document.shots[0];
  assert.equal(first.label, '1 · 楼梯 · 3 秒');
  assert.match(first.review, /角色上楼[\s\S]*轮廓清晰/);
  assert.doesNotMatch(first.review, /生成参数|脚步音|窗边停步/);
  assert.match(first.details, /生成参数[\s\S]*脚步音/);
  assert.match(document.chapters.post, /只在后期处理字幕/);
  assert.equal(reviewSectionForStage('script_checkpoint', null, document), 'summary');
  assert.equal(reviewSectionForStage('references_checkpoint', null, document), 'visual');
  assert.equal(reviewSectionForStage('human_checkpoint', null, document), 'shots');
  assert.equal(reviewSectionForStage('release_checkpoint', null, document), 'post');
  assert.equal(reviewSectionForStage('human_checkpoint', 'HUMAN_DOC_EDIT_DETECTED', document), 'notes');
  assert.deepEqual(splitDirectorScript('# 手写稿\n暂无章节').chapters, {});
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
  const sourceManifest = JSON.parse(await readFile(join(here, '.minimax-plugin/plugin.json'), 'utf8'));
  const zip = join(repo, 'miniapps', 'dist', sourceManifest.name + '-' + sourceManifest.version + '.zip');
  if (!existsSync(zip)) return; // run `node scripts/build-miniapp.mjs` first
  for (const file of ['.minimax-plugin/plugin.json', 'package.json', 'servers.mcp.json', 'miniapp/miniapp.json',
    'miniapp/client/index.html', 'miniapp/client/app.js', 'miniapp/client/markdown.mjs', 'miniapp/client/director-review.mjs',
    'miniapp/node/server.mjs', 'miniapp/node/mcp.mjs', 'miniapp/node/approvals.mjs',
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
