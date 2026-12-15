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
import { DEFAULT_ENGINE_DIR, loadEngine } from '../miniapp/node/engine.mjs';
import { classifyAsset, groupAssets } from '../miniapp/client/media-groups.mjs';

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
function mockEngine(options = {}) {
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
      if (args.expectedSerial !== undefined && args.expectedSerial !== project.revision) throw Object.assign(new Error('changed checkpoint'), { code: 'APPROVAL_STALE' });
      project.decisions.push(args.decision);
      project.stage = 'references_author';
      return status(dir);
    }
    if (command === 'submit') return { ok: true };
    if (command === 'run-workers') {
      if (options.runWorkersDelayMs) await new Promise(resolve => setTimeout(resolve, options.runWorkersDelayMs));
      project.stage = 'tts';
      return status(dir);
    }
    throw new Error('unknown command ' + command);
  };
  module.operations = operations.map(item => ({ ...item, invoke: (_orchestrator, args) => runner(item.command, args) }));
  return { module, projects };
}

async function boot(engineModule, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mvw-workbench-'));
  if (options.settings) await writeFile(join(dataDir, 'settings.json'), JSON.stringify(options.settings), 'utf8');
  const context = { pluginRoot: here, dataDir, listen: { host: '127.0.0.1', port: 0 }, signal: new AbortController().signal, logger: { info() {} } };
  const app = createRequestHandler(context, { engineModule, loadEngine: options.loadEngine ?? (async () => ({ module: engineModule, orchestrator: {} })) });
  await app.init();
  const server = createServer((request, response) => { void app.handle(request, response); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  return { base, dataDir, close: () => new Promise(resolve => server.close(resolve)) };
}

const WS_A = 'D:/workspaces/alpha';
const WS_B = 'D:/workspaces/beta';
const wsHeaders = key => ({ 'x-mvw-workspace': key });

const call = async (base, path, body, headers = wsHeaders(WS_A)) => {
  const response = await fetch(base + path, body === undefined ? { headers } : {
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
  assert.doesNotMatch(html, /projectSettings|newDir|scriptText|interpolateShots|engineDir|本地插帧|新建项目|导入剧本|项目与引擎/);
  assert.match(html, /id="progressBar"/);
  assert.match(html, /id="progressFill"/);
  assert.match(html, /id="allSteps" class="progress-details"/);
  assert.match(html, /id="helpTab"/);
  assert.match(html, /id="help"/);
  assert.match(html, /分辨率/);
  assert.match(html, /预算上限/);
  assert.equal((await fetch(base + '/app.js')).status, 200);
  assert.equal((await fetch(base + '/markdown.mjs')).status, 200);
  assert.equal((await fetch(base + '/director-review.mjs')).status, 200);
  assert.equal((await fetch(base + '/media-groups.mjs')).status, 200);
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

  const proposed = await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script', projectDir });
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
  assert.ok(names.includes('mvw_request_interpolate'));
  assert.ok(names.includes('mvw_configure_engine'));

  const blocked = await call(base, '/mcp/video-workbench', {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mvw_human_decide', arguments: { decision: { type: 'release' } } },
  });
  assert.equal(blocked.body.result.isError, true);

  const approval = list.body.result.tools.find(tool => tool.name === 'mvw_request_approval');
  assert.deepEqual(approval.inputSchema.required, ['type', 'projectDir']);

  const missing = await callMcpTool(base, 'mvw_status', {});
  assert.equal(missing.error.code, 'NO_PROJECT');
  const status = await call(base, '/mcp/video-workbench', {
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mvw_status', arguments: { projectDir } },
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
    const request = await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script', projectDir });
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

test('explicit interpolation requests are recorded from the page and refuse other decisions', async t => {
  const engine = mockEngine();
  const { base, dataDir, close } = await boot(engine.module);
  t.after(close);
  const projectDir = join(dataDir, 'interp-demo');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir, project: { project_id: 'interp-demo' } } });
  assert.doesNotMatch(await (await fetch(base + '/workbench')).text(), /本地插帧/);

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

  const viaMcp = await callMcpTool(base, 'mvw_request_interpolate', { projectDir, shotIds: ['shot_01'], master: true, multiplier: 3 });
  assert.equal(viaMcp.status, 'requested');
  assert.deepEqual(engine.projects.get(projectDir).decisions.at(-1), { type: 'request_interpolate', shotIds: ['shot_01'], master: true, multiplier: 3 });
  const empty = await callMcpTool(base, 'mvw_request_interpolate', { projectDir });
  assert.equal(empty.error.code, 'INVALID_INPUT');
  await close();
});

test('assets are grouped by production stage and then by media type', () => {
  const assets = [
    { id: 'anchor-hero-r1', kind: 'anchor', localPath: 'assets/anchors/hero.png' },
    { id: 'shot-shot_01-1', kind: 'shot', localPath: 'assets/shots/shot_01.mp4' },
    { id: 'shot-shot_01-1-frame-1', kind: 'keyframe', localPath: 'assets/shots/f1.png' },
    { id: 'narration-r1', kind: 'voiceover', localPath: 'assets/audio/voice.wav' },
    { id: 'bgm-r1', kind: 'music', localPath: 'assets/audio/bgm.wav' },
    { id: 'subtitles-r1', kind: 'subtitle', localPath: 'assets/audio/subtitles.json' },
    { id: 'master-r1', kind: 'master', localPath: 'exports/master.mp4' },
    { id: 'master-r1-x2', kind: 'interpolated', derivedFrom: 'master-r1', localPath: 'exports/history/master-x2-r1.mp4' },
    { id: 'misc', kind: 'other', localPath: 'notes/readme.txt' },
  ];
  assert.deepEqual(classifyAsset(assets[0]), { stage: 'references', type: 'image' });
  assert.deepEqual(classifyAsset(assets[1]), { stage: 'shots', type: 'video' });
  assert.deepEqual(classifyAsset(assets[7]), { stage: 'masters', type: 'video' });
  const stages = groupAssets(assets).filter(stage => stage.count);
  assert.deepEqual(stages.map(stage => [stage.id, stage.count]), [['references', 1], ['shots', 2], ['audio', 3], ['masters', 2], ['other', 1]]);
  const audio = stages.find(stage => stage.id === 'audio');
  assert.deepEqual(audio.types.get('audio').map(asset => asset.id), ['narration-r1', 'bgm-r1', 'subtitles-r1']);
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

  const workspace = '&workspace=' + encodeURIComponent(WS_A);
  const full = await fetch(base + '/api/media?assetId=clip' + workspace);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(Buffer.from(await full.arrayBuffer()).toString(), payload.toString());

  const ranged = await fetch(base + '/api/media?assetId=clip' + workspace, { headers: { Range: 'bytes=4-9' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), 'bytes 4-9/20');
  assert.equal(Buffer.from(await ranged.arrayBuffer()).toString(), '456789');

  await writeFile(join(projectDir, 'shots', 'composition.html'), '<html>Composition</html>');
  await writeFile(join(projectDir, 'assets', 'manifest.json'), JSON.stringify({ assets: {
    composition: { localPath: 'shots/composition.html' }, outside: { localPath: '../secret.txt' },
  } }));
  assert.equal((await fetch(base + '/api/media?assetId=composition' + workspace)).status, 415);
  assert.equal((await fetch(base + '/api/media?assetId=outside' + workspace)).status, 403);
  assert.equal((await fetch(base + '/api/project-file?path=shots/composition.html' + workspace)).status, 404);
  const missing = await fetch(base + '/api/media?assetId=nope' + workspace);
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

test('each workspace keeps its own project binding and the legacy global binding is dropped', async () => {
  const engine = mockEngine();
  const { base, dataDir, close } = await boot(engine.module, { settings: { engineDir: 'D:/engine', projectDir: 'D:/legacy/project' } });
  const alpha = await call(base, '/api/settings');
  assert.equal(alpha.status, 200);
  assert.equal(alpha.body.projectDir, null);
  const stored = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(stored.projectDir, undefined);
  assert.deepEqual(stored.projects, {});

  const projectA = join(dataDir, 'alpha-project');
  const projectB = join(dataDir, 'beta-project');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir: projectA, project: { project_id: 'alpha' } } });
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir: projectB, project: { project_id: 'beta' } } }, wsHeaders(WS_B));
  assert.equal((await call(base, '/api/settings')).body.projectDir, projectA);
  assert.equal((await call(base, '/api/settings', undefined, wsHeaders(WS_B))).body.projectDir, projectB);

  const gamma = await call(base, '/api/settings', undefined, wsHeaders('D:/workspaces/gamma'));
  assert.equal(gamma.body.projectDir, null);
  const refused = await call(base, '/api/operation', { command: 'status' }, wsHeaders('D:/workspaces/gamma'));
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, 'NO_PROJECT');

  const other = join(dataDir, 'alpha-other');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir: other, project: { project_id: 'alpha-other' } } });
  assert.equal((await call(base, '/api/settings')).body.projectDir, other);
  assert.equal((await call(base, '/api/settings', undefined, wsHeaders(WS_B))).body.projectDir, projectB);

  await call(base, '/api/settings', { projectDir: null });
  assert.equal((await call(base, '/api/settings')).body.projectDir, null);
  assert.equal((await call(base, '/api/settings', undefined, wsHeaders(WS_B))).body.projectDir, projectB);

  assert.equal((await fetch(base + '/api/settings')).status, 400);
  await close();
});

test('an unidentified workspace is never written to disk', async () => {
  const engine = mockEngine();
  const { base, dataDir, close } = await boot(engine.module);
  const projectDir = join(dataDir, 'ephemeral-project');
  const created = await call(base, '/api/operation', { command: 'project-init', args: { projectDir, project: { project_id: 'ephemeral-demo' } } }, wsHeaders('ephemeral:test-1'));
  assert.equal(created.status, 200);
  const settings = await call(base, '/api/settings', undefined, wsHeaders('ephemeral:test-1'));
  assert.equal(settings.body.projectDir, projectDir);
  assert.equal(settings.body.workspace.persistent, false);
  const stored = await readFile(join(dataDir, 'settings.json'), 'utf8').catch(() => '{}');
  assert.deepEqual(JSON.parse(stored).projects ?? {}, {});
  assert.equal((await call(base, '/api/settings', undefined, wsHeaders('ephemeral:test-2'))).body.projectDir, null);
  await close();
});

test('approvals and background jobs are kept per project', async () => {
  const engine = mockEngine({ runWorkersDelayMs: 80 });
  const { base, dataDir, close } = await boot(engine.module);
  const projectA = join(dataDir, 'project-a');
  const projectB = join(dataDir, 'project-b');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir: projectA, project: { project_id: 'project-a' } } });
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir: projectB, project: { project_id: 'project-b' } } }, wsHeaders(WS_B));
  await call(base, '/api/operation', { command: 'import-script', args: { projectDir: projectA, script: { shots: [] } } });
  await call(base, '/api/operation', { command: 'import-script', args: { projectDir: projectB, script: { shots: [] } } });

  const a = await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script', projectDir: projectA });
  const b = await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script', projectDir: projectB });
  assert.equal(a.status, 'pending');
  assert.equal(b.status, 'pending');
  assert.notEqual(a.requestId, b.requestId);
  assert.equal((await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script' })).error.code, 'NO_PROJECT');

  const decidedA = await callMcpTool(base, 'mvw_apply_approval', { requestId: a.requestId, response: 'approve' });
  assert.equal(decidedA.status, 'approved');
  assert.deepEqual(engine.projects.get(projectB).decisions, []);
  const decidedB = await callMcpTool(base, 'mvw_apply_approval', { requestId: b.requestId, response: 'approve' });
  assert.equal(decidedB.status, 'approved');
  assert.equal((await callMcpTool(base, 'mvw_apply_approval', { requestId: a.requestId, response: 'approve' })).error.code, 'APPROVAL_STALE');

  const startedA = await call(base, '/api/run-workers', {});
  assert.equal(startedA.status, 202);
  const startedB = await call(base, '/api/run-workers', {}, wsHeaders(WS_B));
  assert.equal(startedB.status, 202);
  const againA = await call(base, '/api/run-workers', {});
  assert.equal(againA.status, 409);
  assert.equal(againA.body.error.code, 'JOB_RUNNING');
  for (const headers of [wsHeaders(WS_A), wsHeaders(WS_B)]) {
    let job = null;
    for (let attempt = 0; attempt < 100; attempt++) {
      job = (await call(base, '/api/job', undefined, headers)).body;
      if (job?.status !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(job.status, 'finished');
  }
  await close();
});

test('package directory and zip contain every declared artifact', async () => {
  const dist = join(repo, 'miniapps', 'dist', 'minimax-video-workbench');
  const sourceManifest = JSON.parse(await readFile(join(here, '.minimax-plugin/plugin.json'), 'utf8'));
  const zip = join(repo, 'miniapps', 'dist', sourceManifest.name + '-' + sourceManifest.version + '.zip');
  if (!existsSync(zip)) return; // run `node scripts/build-miniapp.mjs` first
  for (const file of ['.minimax-plugin/plugin.json', 'package.json', 'servers.mcp.json', 'miniapp/miniapp.json',
    'miniapp/client/index.html', 'miniapp/client/app.js', 'miniapp/client/markdown.mjs', 'miniapp/client/director-review.mjs', 'miniapp/client/media-groups.mjs',
    'miniapp/node/server.mjs', 'miniapp/node/mcp.mjs', 'miniapp/node/approvals.mjs',
    'skills/minimax-video-workbench/SKILL.md', 'skills/minimax-video-workbench/references/minimax-capabilities.md',
    'skills/minimax-video-workbench/references/production.md', 'skills/minimax-video-workbench/references/review.md', 'icon.png']) {
    assert.ok(existsSync(join(dist, file)), 'missing in directory: ' + file);
  }
  const manifest = JSON.parse(await readFile(join(dist, '.minimax-plugin/plugin.json'), 'utf8'));
  const declaration = JSON.parse(await readFile(join(dist, 'miniapp/miniapp.json'), 'utf8'));
  assert.equal(declaration.runtime.entry, './miniapp/node/server.mjs');
  assert.deepEqual(declaration.mcpEndpoints, [{ server: 'video-workbench', path: '/mcp/video-workbench' }]);
  assert.deepEqual(manifest.mcpServers, ['servers.mcp.json']);
  assert.equal(declaration.engines.mcode, '>=3.1.20');
  assert.deepEqual(declaration.permissions, { session: ['read'] });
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

test('workbench auto-discovers the latest project inside the workspace and binds MCP-created projects', async t => {
  const engine = mockEngine();
  const { base, close } = await boot(engine.module);
  const workspace = await mkdtemp(join(tmpdir(), 'mvw-workspace-'));
  t.after(async () => { await rm(workspace, { recursive: true, force: true }); await close(); });
  await mkdir(join(workspace, 'projects', 'demo'), { recursive: true });
  await writeFile(join(workspace, 'projects', 'demo', 'project.yaml'), 'project_id: demo\n');
  const headers = wsHeaders(workspace);
  const settings = await call(base, '/api/settings', undefined, headers);
  assert.equal(settings.body.projectDir, join(workspace, 'projects', 'demo'));

  const other = join(workspace, 'projects', 'second');
  const created = await callMcpTool(base, 'mvw_project_init', {
    projectDir: other, project: { project_id: 'second', resolution: '768P', aspectRatio: '16:9', budgetCap: 20, initMode: 'm4_default' },
  });
  assert.equal(created.ok, true);
  assert.equal((await call(base, '/api/settings', undefined, headers)).body.projectDir, other);
  await rm(workspace, { recursive: true, force: true });
  await close();
});

test('the Agent can configure the engine directory over MCP without a page form', async () => {
  const engine = mockEngine();
  const { base, close } = await boot(engine.module);
  const list = await call(base, '/mcp/video-workbench', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(list.body.result.tools.some(tool => tool.name === 'mvw_configure_engine'));
  const configured = await callMcpTool(base, 'mvw_configure_engine', { engineDir: 'D:/engine' });
  assert.equal(configured.status, 'configured');
  assert.equal(configured.engineDir, 'D:/engine');
  assert.equal((await call(base, '/api/settings')).body.engineDir, 'D:/engine');
  await close();
});

test('engine directory is never hardcoded and missing configuration is reported', async t => {
  if (DEFAULT_ENGINE_DIR) { t.skip('MVW_ENGINE_DIR is set in this environment'); return; }
  await assert.rejects(() => loadEngine(''), error => error.code === 'ENGINE_NOT_FOUND' && /引擎目录/.test(error.message));
});

test('settings tell the page when providers.yaml platform mode is overridden by the workbench', async () => {
  const engine = mockEngine();
  const overridden = await boot(engine.module, {
    loadEngine: async () => ({ module: engine.module, orchestrator: {}, generationMode: 'host', configuredGenerationMode: 'platform' }),
  });
  const settings = await call(overridden.base, '/api/settings');
  assert.equal(settings.body.generationMode, 'host');
  assert.equal(settings.body.configuredGenerationMode, 'platform');
  assert.equal(settings.body.generationModeOverridden, true);
  await overridden.close();

  const plain = await boot(engine.module);
  const defaults = await call(plain.base, '/api/settings');
  assert.equal(defaults.body.generationModeOverridden, false);
  await plain.close();
});
