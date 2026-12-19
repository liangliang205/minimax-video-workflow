import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestHandler } from '../miniapp/node/server.mjs';
import { parseRange, resolveInside } from '../miniapp/node/paths.mjs';
import { renderMarkdown } from '../miniapp/client/markdown.mjs';
import { splitDirectorScript, reviewSectionForStage } from '../miniapp/client/director-review.mjs';
import { DEFAULT_ENGINE_DIR, loadEngine } from '../miniapp/node/engine.mjs';
import { classifyAsset, groupAssets, organizeAssets } from '../miniapp/client/media-groups.mjs';
import { buildProgressTimeline, buildShotOrderTimeline, shotIndexRowText } from '../miniapp/client/progress-timeline.mjs';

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
    { name: 'mvw_script_versions', command: 'script-versions' },
    { name: 'mvw_script_version', command: 'script-version' },
    { name: 'mvw_script_diff', command: 'script-diff' },
    { name: 'mvw_script_restore_preview', command: 'script-restore-preview' },
    { name: 'mvw_script_restore', command: 'script-restore' },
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
      projects.set(dir, { stage: 'script_author', revision: 0, decisions: [], restores: [] });
      await mkdir(join(dir, 'ledger'), { recursive: true });
      await mkdir(join(dir, 'source'), { recursive: true });
      await writeFile(join(dir, 'project.yaml'), 'project_id: ' + args.project.project_id + '\ntitle: ' + (args.project.title ?? args.project.project_id) + '\n', 'utf8');
      await writeFile(join(dir, 'ledger', 'state.json'), JSON.stringify({ stage: 'script_author', index: 0, shots: {}, explicitRequests: {} }), 'utf8');
      return status(dir);
    }
    if (!projects.has(dir)) { const error = new Error('no project'); error.code = 'NOT_FOUND'; throw error; }
    const project = projects.get(dir);
    if (command === 'status') return status(dir);
    if (command === 'next') return { code: 'TICKET_READY', ticket: { ticketId: 'ticket-1', role: project.stage } };
    if (command === 'import-script') { project.stage = 'script_checkpoint'; project.revision++; return { code: 'BLOCKED_BY_HUMAN_CHECKPOINT', ...status(dir) }; }
    if (command === 'script-versions') {
      const entries = options.versionEntries ?? [{
        commit: 'b'.repeat(40), shortCommit: 'bbbbbbb', committedAt: '2026-01-02T03:04:05.000Z', author: 'tester',
        subject: 'Update canonical script to revision 2', body: '', summary: '修订剧本 V2', changeSummary: '分镜 1 → 1 · 修改 1',
        revision: 2, scriptSha256: '2'.repeat(64), shotCount: 1, changedShotIds: ['s01'], conflict: false, current: true, published: false,
      }];
      const query = args.query ?? '';
      const filtered = query ? entries.filter(entry => JSON.stringify(entry).includes(query)) : entries;
      return { available: true, currentRevision: project.revision || 2, currentCommit: entries[0]?.commit ?? null,
        current: { revision: project.revision || 2, scriptSha256: null, docSha256: null, dirty: Boolean(options.dirty), dirtyDiff: options.dirtyDiff ?? '', stage: project.stage },
        published: { present: false, known: false, hint: '尚未发布' }, entries: filtered, total: filtered.length, limit: 30, query, nextCursor: null };
    }
    if (command === 'script-version') {
      return { available: true, commit: args.commit, shortCommit: args.commit.slice(0, 7), revision: 1, committedAt: '2026-01-01T00:00:00.000Z',
        author: 'tester', subject: 'Update canonical script to revision 1', body: '', summary: '修订剧本 V1', changeSummary: '', current: false, published: false,
        conflict: false, restorable: true, script: { shots: [] }, shotCount: 1, markdown: '# V1 历史导演稿', markdownSource: 'stored', scriptSha256: '1'.repeat(64), changedShotIds: [] };
    }
    if (command === 'script-diff') {
      return { ok: true, from: { commit: args.from, shortCommit: args.from.slice(0, 7), revision: 1, committedAt: '', author: '', subject: '', body: '', summary: '' },
        to: { commit: args.to, shortCommit: args.to.slice(0, 7), revision: 2, committedAt: '', author: '', subject: '', body: '', summary: '' },
        comparable: true, notes: [], stats: { shotsBefore: 1, shotsAfter: 1, durationBefore: 5, durationAfter: 6, modified: 1, added: 0, removed: 0, moved: 0 },
        overview: { fields: [] }, anchors: { items: [], exclusions: [] }, shots: { items: [], orderBefore: ['s01'], orderAfter: ['s01'] }, post: [], metadata: { fields: [] },
        relatedFiles: [], relatedNote: '', textDiff: '--- V1\n+++ V2\n-旧\n+新', yamlDiff: '-revision: 1\n+revision: 2', text: { before: '', after: '', sourceBefore: '', sourceAfter: '' } };
    }
    if (command === 'script-restore-preview') {
      const expiresAtMs = Date.now() + 600000;
      if (args.targetCommit === 'deadbee') {
        return { planId: 'plan-blocked', planHash: 'e'.repeat(64), expiresAt: new Date(expiresAtMs).toISOString(), expiresAtMs,
          restorable: false, blocks: [{ code: 'RESTORE_TARGET_NOT_FOUND', message: '找不到该历史版本' }], warnings: [], reviewMarkdown: '## 无法恢复' };
      }
      const commit = (args.targetCommit + '0'.repeat(40)).slice(0, 40);
      return { planId: 'plan-restore-1', planHash: 'f'.repeat(64), expiresAt: new Date(expiresAtMs).toISOString(), expiresAtMs,
        generatedAt: new Date().toISOString(), restorable: true, sameAsCurrent: false, project: { id: 'demo', title: 'demo' },
        current: { revision: project.revision, commit: 'c'.repeat(40), shortCommit: 'ccccccc', head: 'c'.repeat(40), scriptSha256: null, docSha256: null, serial: project.revision, dirty: false, stage: project.stage },
        target: { commit, shortCommit: commit.slice(0, 7), revision: 1, committedAt: '2026-01-01T00:00:00.000Z', subject: 'Update canonical script to revision 1', summary: '修订剧本 V1' },
        newRevision: project.revision + 1, ...(args.note ? { note: args.note } : {}),
        release: { present: false, known: false, revision: null, commit: null, shortCommit: null, outputPath: null, archivePath: null, sha256: null, action: 'none', summary: '尚未发布' },
        summary: { restore: ['恢复'], preserve: [], needsReview: [], reusable: [], pendingReview: [] },
        counts: { shots: 1, totalDurationSec: 5, targetShots: 1, targetDurationSec: 5, modified: 0, added: 0, removed: 0, moved: 0, redo: 0, review: 0, reusable: 0, pendingReview: 0 },
        shots: [], resume: { mode: 'notes', stage: 'script_checkpoint', index: 0, resetShots: [], reusableShots: [], reviewShotIds: [], recheckShotIds: [] },
        blocks: [], warnings: [], reviewMarkdown: '## 恢复预览\n\n- 将恢复 V1' };
    }
    if (command === 'script-restore') {
      if (args.expectedSerial !== project.revision) { const error = new Error('计划已过期'); error.code = 'RESTORE_PLAN_STALE'; throw error; }
      project.revision++;
      project.restores.push(args);
      project.stage = 'script_checkpoint';
      return { ok: true, duplicate: false, planId: args.planId, revision: project.revision, commit: 'd'.repeat(40), fromRevision: project.revision - 1, targetRevision: 1, restoredFromCommit: args.targetCommit, release: null, message: '已恢复为 V1', stage: 'script_checkpoint', requiresConfirmation: true };
    }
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
  const app = createRequestHandler(context, { ...(options.deps ?? {}), engineModule, loadEngine: options.loadEngine ?? (async () => ({ module: engineModule, orchestrator: {} })) });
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

test('page and static assets are served by the plugin backend', async t => {
  const { base, close } = await boot(mockEngine().module);
  t.after(close);
  const page = await fetch(base + '/workbench');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /视频制作工作台/);
  assert.match(html, /role="tablist"/);
  assert.doesNotMatch(html, /approveRequest|rejectRequest|data-decision/);
  assert.doesNotMatch(html, /projectSettings|newDir|scriptText|interpolateShots|engineDir|本地插帧|项目与引擎/);
  assert.match(html, /id="projectPath"/);
  assert.match(html, /id="workspaceState"/);
  assert.match(html, /id="switchProject"/);
  assert.match(html, /id="projectPicker"/);
  assert.match(html, /新建项目/);
  assert.match(html, /导入剧本/);
  assert.match(html, /打开已有项目/);
  assert.match(html, /id="envTab"/);
  assert.match(html, /id="env"/);
  assert.match(html, /id="envSummaryCard"/);
  assert.match(html, /id="versionChip"/);
  assert.match(html, /id="historyLayout"/);
  assert.match(html, /id="historyList"/);
  assert.doesNotMatch(html, /id="shotUpscaleCard"|id="askUpscale"|id="runWorkers"|id="reviewNow"|id="toChat"|id="pickerNew"|id="pickerImport"|id="pickerOpen"/);
  assert.doesNotMatch(html, /id="envRefresh"|id="envRecheck"|id="envPlanAll"|id="envExport"|id="envLogsToggle"|id="envReportRaw"|id="envPlanWrap"|id="envApprovalWrap"|id="envJob"|id="envInstall"/);
  assert.match(html, /id="progressBar"/);
  assert.match(html, /id="progressFill"/);
  assert.match(html, /id="allSteps" class="progress-details"/);
  assert.match(html, /id="helpTab"/);
  assert.match(html, /id="help"/);
  assert.match(html, /id="viewerMain"/);
  assert.match(html, /id="viewerStage"/);
  assert.match(html, /id="inspectorCard"/);
  assert.match(html, /id="filmTimelineWrap"/);
  assert.match(html, /id="timelineTrack"/);
  assert.match(html, /id="dockTabs"/);
  assert.match(html, /id="filmstrip"/);
  assert.match(html, /id="media"/);
  assert.match(html, /id="corkboardOverlay"/);
  assert.match(html, /id="historyRestoreCopy"/);
  assert.match(html, /id="copyToast"/);
  assert.match(html, /id="starterCard"/);
  assert.match(html, /data-back-to-viewer="true"/);
  assert.match(html, /分辨率/);
  assert.match(html, /预算上限/);
  assert.equal((await fetch(base + '/app.js')).status, 200);
  assert.equal((await fetch(base + '/markdown.mjs')).status, 200);
  assert.equal((await fetch(base + '/director-review.mjs')).status, 200);
  assert.equal((await fetch(base + '/media-groups.mjs')).status, 200);
  assert.equal((await fetch(base + '/progress-timeline.mjs')).status, 200);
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
  assert.ok(names.includes('mvw_request_shot_upscale'));
  assert.ok(names.includes('mvw_configure_engine'));
  assert.ok(names.includes('mvw_environment_job'));
  assert.ok(names.includes('mvw_script_versions') && names.includes('mvw_script_version'));
  assert.ok(names.includes('mvw_script_diff') && names.includes('mvw_script_restore_preview'));
  assert.ok(!names.includes('mvw_script_restore'));

  const restoreViaMcp = await callMcpTool(base, 'mvw_script_restore', { projectDir: 'x', planId: 'p', planHash: 'f'.repeat(64), targetCommit: '1234567', expiresAt: Date.now() + 1000, expectedSerial: 0, expectedRevision: 0, expectedHead: null });
  assert.equal(restoreViaMcp.ok, false);
  assert.equal(restoreViaMcp.error.code, 'WORKFLOW_ERROR');
  assert.match(restoreViaMcp.error.message, /未授权/);

  const blocked = await call(base, '/mcp/video-workbench', {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mvw_human_decide', arguments: { decision: { type: 'release' } } },
  });
  assert.equal(blocked.body.result.isError, true);

  const approval = list.body.result.tools.find(tool => tool.name === 'mvw_request_approval');
  assert.deepEqual(approval.inputSchema.required, ['type']);
  assert.ok(approval.inputSchema.properties.type.enum.includes('restore_script'));
  assert.ok(approval.inputSchema.properties.type.enum.includes('install_environment'));
  assert.ok(approval.inputSchema.properties.targetCommit && approval.inputSchema.properties.planId && approval.inputSchema.properties.itemIds);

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
  const upscaled = await callMcpTool(base, 'mvw_request_shot_upscale', { projectDir, shotIds: ['shot_01'], model: 'seedvr2' });
  assert.equal(upscaled.ok, true);
  assert.deepEqual(engine.projects.get(projectDir).decisions.at(-1), { type: 'request_upscale', shotIds: ['shot_01'], model: 'seedvr2' });
  assert.equal(classifyAsset({ kind: 'upscaled', id: 'shot-2k-shot_01-seedvr2', localPath: 'assets/upscale/shot_01/example.mp4' }).stage, 'shots');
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
  assert.deepEqual(classifyAsset({ kind: 'other', id: 'mix-r5', localPath: 'assets/audio/r5/mix.wav' }), { stage: 'audio', type: 'audio' });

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

test('organizeAssets summarises current material, folds history and hides agent review frames', () => {
  const assets = [
    { id: 'anchor-a-r1', kind: 'anchor', localPath: 'assets/anchors/a.png', metadata: {} },
    { id: 'anchor-a-r2', kind: 'anchor', localPath: 'assets/anchors/a.png', metadata: {} },
    { id: 'anchor-b-r1', kind: 'anchor', localPath: 'assets/anchors/b.png', metadata: {} },
    { id: 'shot-s01-1', kind: 'shot', localPath: 'assets/shots/history/shot-s01-1.mp4', metadata: { duration: 5, width: 1920, height: 1080 } },
    { id: 'shot-s01-2', kind: 'shot', localPath: 'assets/shots/history/shot-s01-2.mp4', metadata: {} },
    { id: 'shot-s01-1-frame-1', kind: 'keyframe', derivedFrom: 'shot-s01-1', localPath: 'assets/review/shot-s01-1/frame-1.png' },
    { id: 'shot-s01-2-frame-1', kind: 'keyframe', derivedFrom: 'shot-s01-2', localPath: 'assets/review/shot-s01-2/frame-1.png' },
    { id: 'shot-s02-1', kind: 'shot', localPath: 'assets/shots/history/shot-s02-1.mp4', metadata: {} },
    { id: 'shot-s02-1-frame-1', kind: 'keyframe', derivedFrom: 'shot-s02-1', localPath: 'assets/review/shot-s02-1/frame-1.png' },
    { id: 'tts-s01-1-r5', kind: 'voiceover', localPath: 'assets/audio/r5/tts-s01-1.wav' },
    { id: 'tts-s01-1-subtitles-r5', kind: 'subtitle', localPath: 'assets/audio/r5/tts-s01-1.subtitles.json' },
    { id: 'bgm-r5', kind: 'music', localPath: 'assets/audio/r5/bgm.wav' },
    { id: 'mix-r5', kind: 'other', localPath: 'assets/audio/r5/mix.wav' },
    { id: 'subtitles-r5', kind: 'subtitle', localPath: 'assets/audio/r5/subtitles.json' },
    { id: 'live-tts-s01-1', kind: 'voiceover', localPath: 'assets/audio/r7/tts-s01-1.wav', metadata: { current: true, role: 'tts' } },
    { id: 'live-tts-s01-1-subtitles', kind: 'subtitle', localPath: 'assets/audio/r7/tts-s01-1.subtitles.json', metadata: { current: true, role: 'tts-subtitles' } },
    { id: 'live-dialogue', kind: 'voiceover', localPath: 'assets/audio/r7/dialogue.wav', metadata: { current: true, role: 'dialogue' } },
    { id: 'live-bgm', kind: 'music', localPath: 'assets/audio/r7/bgm.wav', metadata: { current: true, role: 'music' } },
    { id: 'live-mix', kind: 'other', localPath: 'assets/audio/r7/mix.wav', metadata: { current: true, role: 'mix' } },
    { id: 'live-subtitles', kind: 'subtitle', localPath: 'assets/audio/r7/subtitles.json', metadata: { current: true, role: 'subtitles' } },
    { id: 'master-r1', kind: 'master', localPath: 'exports/history/master-r1.mp4', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'master-r2', kind: 'master', localPath: 'exports/history/master-r2.mp4', createdAt: '2026-01-02T00:00:00.000Z' },
    { id: 'notes', kind: 'other', localPath: 'notes/readme.txt' },
  ];
  const context = {
    stage: 'released', revision: 2,
    shots: { s01: 'assets/shots/history/shot-s01-2.mp4' },
    anchors: { a: 'assets/anchors/a.png' },
    master: 'exports/master.mp4',
    masterAssetId: 'master-r2',
  };
  const view = organizeAssets(assets, context);
  assert.equal(view.totalRegistered, assets.length);
  const stage = id => view.stages.find(item => item.id === id);

  const references = stage('references');
  assert.equal(references.count, 2);
  assert.equal(references.groups[0].items.length, 2);
  assert.match(references.note, /已合并 1 条重复登记/);
  assert.deepEqual(references.groups[0].items.map(item => item.asset.id).sort(), ['anchor-a-r2', 'anchor-b-r1']);

  const shots = stage('shots');
  assert.equal(shots.count, 1);
  assert.equal(shots.countLabel, '1 个当前镜头');
  const current = shots.groups[0].items[0];
  assert.equal(current.asset.id, 'shot-s01-2');
  assert.equal(current.frames, undefined);
  assert.equal(shots.history.count, 2);
  assert.deepEqual(shots.history.items.map(item => item.renderId), ['shot-s01-1', 'shot-s02-1']);
  assert.match(shots.history.label, /历史渲染（2 个）/);
  assert.doesNotMatch(shots.note + shots.history.label, /审阅帧/);
  assert.equal(JSON.stringify(view).includes('frame-1.png'), false);
  assert.equal(JSON.stringify(view).includes('审阅帧'), false);

  const audio = stage('audio');
  assert.equal(audio.count, 5);
  assert.equal(audio.countLabel, '5 件');
  const voices = audio.groups.find(group => group.id === 'voices');
  assert.equal(voices.items.length, 2);
  const tts = voices.items.find(item => item.asset.id === 'live-tts-s01-1');
  assert.equal(tts.subtitle.id, 'live-tts-s01-1-subtitles');
  assert.equal(audio.groups.find(group => group.id === 'music').items.length, 2);
  assert.equal(audio.groups.find(group => group.id === 'subtitles').items.length, 1);
  assert.equal(audio.history.count, 5);
  assert.match(audio.note, /字幕已合并到对应配音 1 份/);
  assert.match(audio.note, /历史音频登记 5 条已折叠/);

  const masters = stage('masters');
  assert.equal(masters.count, 1);
  assert.equal(masters.groups[0].items[0].asset.id, 'master-r2');
  assert.equal(masters.groups[0].items[0].publishPath, 'exports/master.mp4');
  assert.equal(masters.history.count, 1);
  assert.equal(masters.history.items[0].asset.id, 'master-r1');

  assert.equal(stage('other').count, 1);
  assert.equal(stage('other').groups[0].items[0].asset.id, 'notes');
});

test('organizeAssets falls back to the newest attempt per shot without project context', () => {
  const assets = [
    { id: 'shot-s01-1', kind: 'shot', localPath: 'assets/shots/history/shot-s01-1.mp4' },
    { id: 'shot-s01-2', kind: 'shot', localPath: 'assets/shots/history/shot-s01-2.mp4' },
    { id: 'shot-s02-1', kind: 'shot', localPath: 'assets/shots/history/shot-s02-1.mp4' },
    { id: 'shot-s01-2-frame-1', kind: 'keyframe', localPath: 'assets/review/shot-s01-2/frame-1.png' },
  ];
  const view = organizeAssets(assets, {});
  const shots = view.stages.find(stage => stage.id === 'shots');
  assert.equal(shots.count, 2);
  assert.deepEqual(shots.groups[0].items.map(item => item.asset.id), ['shot-s01-2', 'shot-s02-1']);
  assert.equal(shots.groups[0].items[0].frames, undefined);
  assert.equal(shots.history.count, 1);
  assert.equal(JSON.stringify(view).includes('frame-1.png'), false);
  assert.equal(shots.history.items[0].renderId, 'shot-s01-1');
});

test('organizeAssets orders shots by the delivered composition timeline and builds proportional segments', () => {
  const assets = [
    { id: 'shot-s01-1', kind: 'shot', localPath: 'assets/shots/history/shot-s01-1.mp4', metadata: { duration: 99, width: 1920, height: 1080 } },
    { id: 'shot-s02-1', kind: 'shot', localPath: 'assets/shots/history/shot-s02-1.mp4', metadata: { duration: 99 } },
    { id: 'shot-s03-1', kind: 'shot', localPath: 'assets/shots/history/shot-s03-1.mp4', metadata: { duration: 99 } },
    { id: 'shot-s04-1', kind: 'shot', localPath: 'assets/shots/history/shot-s04-1.mp4', metadata: { duration: 99 } },
  ];
  const context = {
    shots: {
      s01: 'assets/shots/history/shot-s01-1.mp4',
      s02: 'assets/shots/history/shot-s02-1.mp4',
      s03: 'assets/shots/history/shot-s03-1.mp4',
      s04: 'assets/shots/history/shot-s04-1.mp4',
    },
    timeline: [
      { shotId: 's01', startSec: 0, durationSec: 9 },
      { shotId: 's03', startSec: 9, durationSec: 7 },
      { shotId: 's02', startSec: 16, durationSec: 8 },
    ],
  };
  const view = organizeAssets(assets, context);
  const group = view.stages.find(stage => stage.id === 'shots').groups[0];
  assert.deepEqual(group.items.map(item => item.shotId), ['s01', 's03', 's02', 's04']);
  assert.deepEqual(group.timeline.segments, [
    { shotId: 's01', startSec: 0, endSec: 9, durationSec: 9, filmOrdered: true },
    { shotId: 's03', startSec: 9, endSec: 16, durationSec: 7, filmOrdered: true },
    { shotId: 's02', startSec: 16, endSec: 24, durationSec: 8, filmOrdered: true },
    { shotId: 's04', startSec: 24, endSec: 123, durationSec: 99, filmOrdered: false },
  ]);
  assert.equal(group.timeline.totalSec, 123);
});

test('organizeAssets timeline keeps declared film length and appends shots missing from the composition', () => {
  const assets = [
    { id: 'shot-b-1', kind: 'shot', localPath: 'assets/shots/history/shot-b-1.mp4', metadata: { duration: 4 } },
    { id: 'shot-a-1', kind: 'shot', localPath: 'assets/shots/history/shot-a-1.mp4', metadata: { duration: 5 } },
  ];
  const view = organizeAssets(assets, {
    timeline: [{ shotId: 'b', startSec: 10, durationSec: 6 }],
  });
  const group = view.stages.find(stage => stage.id === 'shots').groups[0];
  assert.deepEqual(group.items.map(item => item.shotId), ['b', 'a']);
  assert.deepEqual(group.timeline.segments, [
    { shotId: 'b', startSec: 10, endSec: 16, durationSec: 6, filmOrdered: true },
    { shotId: 'a', startSec: 16, endSec: 21, durationSec: 5, filmOrdered: false },
  ]);
  assert.equal(group.timeline.totalSec, 21);

  const fallback = organizeAssets(assets, { shots: { b: 'assets/shots/history/shot-b-1.mp4', a: 'assets/shots/history/shot-a-1.mp4' } });
  const fallbackGroup = fallback.stages.find(stage => stage.id === 'shots').groups[0];
  assert.deepEqual(fallbackGroup.timeline.segments, [
    { shotId: 'b', startSec: 0, endSec: 4, durationSec: 4, filmOrdered: false },
    { shotId: 'a', startSec: 4, endSec: 9, durationSec: 5, filmOrdered: false },
  ]);
  assert.equal(fallbackGroup.timeline.totalSec, 9);
});

test('progress timeline lays the shot steps out along the delivered film and keeps process steps separate', () => {
  const labels = { pending: '待开始', in_progress: '进行中', done: '已完成', blocked: '待处理' };
  const shotSteps = [
    { title: '镜头 s03', stage: 'shot', shotId: 's03', status: 'done' },
    { title: '镜头 s01', stage: 'shot', shotId: 's01', status: 'done' },
    { title: '镜头 s02', stage: 'shot', shotId: 's02', status: 'in_progress' },
  ];
  const media = {
    totalSec: 24,
    segments: [
      { shotId: 's01', startSec: 0, endSec: 9, durationSec: 9 },
      { shotId: 's03', startSec: 9, endSec: 16, durationSec: 7 },
      { shotId: 's02', startSec: 16, endSec: 24, durationSec: 8 },
    ],
  };
  const along = buildProgressTimeline(shotSteps, media, labels);
  assert.deepEqual(along.segments.map(segment => segment.shotId), ['s01', 's03', 's02']);
  assert.deepEqual(along.segments.map(segment => segment.status), ['done', 'done', 'in_progress']);
  assert.deepEqual(along.segments.map(segment => segment.statusLabel), ['已完成', '已完成', '进行中']);
  assert.equal(along.totalSec, 24);
  assert.equal(along.segments[0].title, '镜头 s01');

  const fallback = buildProgressTimeline(shotSteps, null, labels);
  assert.deepEqual(fallback.segments.map(segment => [segment.shotId, segment.startSec, segment.endSec, segment.durationSec]), [
    ['s03', 0, 1, 1], ['s01', 1,2, 1], ['s02', 2, 3, 1],
  ]);
  assert.equal(fallback.totalSec, 3);
});

test('shot order timeline uses delivery order and readable index rows', () => {
  const shots = [
    { id: 's01', label: '开场', duration: 6 },
    { id: 's02', label: '冲突', duration: 4 },
    { id: 's03', label: '结尾', duration: 5 },
  ];
  const media = {
    totalSec: 20,
    segments: [
      { shotId: 's02', startSec: 0, endSec: 4, durationSec: 4 },
      { shotId: 's01', startSec: 4, endSec: 10, durationSec: 6 },
      { shotId: 's03', startSec: 10, endSec: 15, durationSec: 5 },
    ],
  };
  const along = buildShotOrderTimeline(shots, media);
  assert.deepEqual(along.segments.map(segment => segment.shotId), ['s02', 's01', 's03']);
  assert.deepEqual(along.segments.map(segment => segment.title), ['冲突', '开场', '结尾']);
  assert.equal(along.totalSec, 20);
  const clock = value => Math.floor(value / 60) + ':' + String(Math.floor(value % 60)).padStart(2, '0');
  assert.equal(shotIndexRowText(shots[0], along.segments[1], clock), '开场 · 镜头 s01 · 0:04–0:10');

  const fallback = buildShotOrderTimeline(shots, null);
  assert.deepEqual(fallback.segments.map(segment => [segment.shotId, segment.startSec, segment.endSec]), [
    ['s01', 0, 6], ['s02', 6, 10], ['s03', 10, 15],
  ]);
  assert.equal(fallback.totalSec, 15);
});

test('assets endpoint adds project context and live state audio candidates', async () => {
  const { base, dataDir, close } = await boot(mockEngine().module);
  const projectDir = join(dataDir, 'live-audio-demo');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir, project: { project_id: 'live-audio-demo' } } });
  const workspace = '&workspace=' + encodeURIComponent(WS_A);
  await mkdir(join(projectDir, 'assets', 'audio', 'r7'), { recursive: true });
  await mkdir(join(projectDir, 'ledger'), { recursive: true });
  await writeFile(join(projectDir, 'assets', 'audio', 'r7', 'tts-s01-1.wav'), 'wav-live');
  await writeFile(join(projectDir, 'assets', 'audio', 'r7', 'tts-s01-1.subtitles.json'), '{}');
  await writeFile(join(projectDir, 'assets', 'audio', 'r7', 'dialogue.wav'), 'dialogue');
  await writeFile(join(projectDir, 'assets', 'audio', 'r7', 'bgm.wav'), 'bgm');
  await writeFile(join(projectDir, 'assets', 'audio', 'r7', 'mix.wav'), 'mix');
  await writeFile(join(projectDir, 'assets', 'audio', 'r7', 'subtitles.json'), '{}');
  await writeFile(join(projectDir, 'assets', 'manifest.json'), JSON.stringify({ assets: {
    'tts-s01-1-r5': { id: 'tts-s01-1-r5', kind: 'voiceover', localPath: 'assets/audio/r5/tts-s01-1.wav' },
  } }));
  await writeFile(join(projectDir, 'ledger', 'state.json'), JSON.stringify({
    revision: 7, stage: 'released', index: 24,
    shots: { s01: { file: 'assets/shots/history/shot-s01-4.mp4' } },
    anchors: { char: 'assets/anchors/char.jpg' },
    master: 'exports/master.mp4', masterAssetId: 'master-r7',
    audio: {
      dialogue: 'assets/audio/r7/dialogue.wav', bgm: 'assets/audio/r7/bgm.wav', mix: 'assets/audio/r7/mix.wav',
      subtitles: 'assets/audio/r7/subtitles.json',
      ttsSubtitles: ['assets/audio/r7/tts-s01-1.subtitles.json', '../escape.subtitles.json'],
    },
  }));
  const listed = await call(base, '/api/assets');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.context.revision, 7);
  assert.equal(listed.body.context.stage, 'released');
  assert.equal(listed.body.context.shots.s01, 'assets/shots/history/shot-s01-4.mp4');
  assert.equal(listed.body.context.audio.dialogue, 'assets/audio/r7/dialogue.wav');
  assert.deepEqual(listed.body.context.audio.ttsSubtitles, ['assets/audio/r7/tts-s01-1.subtitles.json']);
  const ids = listed.body.assets.map(asset => asset.id);
  for (const id of ['tts-s01-1-r5', 'live-tts-s01-1', 'live-tts-s01-1-subtitles', 'live-dialogue', 'live-bgm', 'live-mix', 'live-subtitles']) {
    assert.ok(ids.includes(id), 'missing asset ' + id);
  }
  assert.ok(!ids.some(id => id.includes('escape')));
  const liveVoice = listed.body.assets.find(asset => asset.id === 'live-tts-s01-1');
  assert.equal(liveVoice.metadata.current, true);
  assert.equal(liveVoice.bytes, 8);
  const media = await fetch(base + '/api/media?assetId=live-tts-s01-1' + workspace);
  assert.equal(media.status, 200);
  assert.equal(media.headers.get('content-type'), 'audio/wav');
  assert.equal(Buffer.from(await media.arrayBuffer()).toString(), 'wav-live');
  assert.equal((await fetch(base + '/api/media?assetId=live-missing' + workspace)).status, 404);
  await mkdir(join(projectDir, 'composition'), { recursive: true });
  await writeFile(join(projectDir, 'composition', 'master.html'), '<video id="m-s02" src="s02.mp4" data-start="9" data-duration="7"></video><video id="m-s01" src="s01.mp4" data-start="0" data-duration="9"></video>');
  await writeFile(join(projectDir, 'ledger', 'state.json'), JSON.stringify({
    revision: 8, stage: 'released', index: 24,
    shots: { s01: { file: 'assets/shots/history/shot-s01-4.mp4' }, s02: { file: 'assets/shots/history/shot-s02-1.mp4' } },
    composition: { entryHtml: 'composition/master.html' },
  }));
  const timelineListed = await call(base, '/api/assets');
  assert.deepEqual(timelineListed.body.context.timeline, [
    { shotId: 's02', startSec: 9, durationSec: 7 },
    { shotId: 's01', startSec: 0, durationSec: 9 },
  ]);
  await writeFile(join(projectDir, 'ledger', 'state.json'), JSON.stringify({
    revision: 8, stage: 'released', index: 24, shots: {}, anchors: {}, composition: { entryHtml: '../outside.html' },
  }));
  const guarded = await call(base, '/api/assets');
  assert.equal(guarded.status, 200, JSON.stringify(guarded.body));
  assert.deepEqual(guarded.body.context.timeline, []);
  await writeFile(join(projectDir, 'ledger', 'state.json'), JSON.stringify({ revision: 8, stage: 'released' }));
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
  const unknown = await call(base, '/api/settings', undefined, wsHeaders('default'));
  assert.equal(unknown.body.workspace.persistent, false);
  assert.equal(unknown.body.projectDir, null);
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
  await call(base, '/api/operation', { command: 'import-script', args: { projectDir: projectB, script: { shots: [] } } }, wsHeaders(WS_B));

  const a = await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script', projectDir: projectA });
  const b = await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script', projectDir: projectB });
  assert.equal(a.status, 'pending', JSON.stringify(a));
  assert.equal(b.status, 'pending', JSON.stringify(b));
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

async function writeValidProject(dir, projectId, title = projectId) {
  await mkdir(join(dir, 'ledger'), { recursive: true });
  await writeFile(join(dir, 'project.yaml'), 'project_id: ' + projectId + '\ntitle: ' + title + '\n', 'utf8');
  await writeFile(join(dir, 'ledger', 'state.json'), JSON.stringify({ stage: 'script_author', index: 0, shots: {}, explicitRequests: {} }), 'utf8');
  return dir;
}

test('W01: workspace A -> empty workspace B -> back to A keeps A bound without cross-workspace fallback', async t => {
  const engine = mockEngine();
  const { base, dataDir, close } = await boot(engine.module);
  const wsA = await mkdtemp(join(tmpdir(), 'mvw-ws-a-'));
  const wsB = await mkdtemp(join(tmpdir(), 'mvw-ws-b-'));
  t.after(async () => { await close(); await rm(wsA, { recursive: true, force: true }); await rm(wsB, { recursive: true, force: true }); });

  const projectA = join(wsA, 'project-a');
  const created = await call(base, '/api/operation', { command: 'project-init', args: { projectDir: projectA, project: { project_id: 'w01-a' } } }, wsHeaders(wsA));
  assert.equal(created.status, 200);

  const first = await call(base, '/api/settings', undefined, wsHeaders(wsA));
  assert.equal(first.body.projectDir, projectA);
  assert.equal(first.body.resolution.state, 'binding');
  assert.equal(first.body.project.projectId, 'w01-a');
  const epochA = first.body.resolution.epoch;

  const emptyB = await call(base, '/api/settings', undefined, wsHeaders(wsB));
  assert.equal(emptyB.body.projectDir, null);
  assert.equal(emptyB.body.resolution.state, 'none');
  assert.deepEqual(emptyB.body.resolution.candidates, []);
  assert.equal((await call(base, '/api/operation', { command: 'status' }, wsHeaders(wsB))).body.error.code, 'NO_PROJECT');
  assert.equal((await call(base, '/api/assets', undefined, wsHeaders(wsB))).status, 400);
  assert.deepEqual(await readdir(wsB), []);

  const back = await call(base, '/api/settings', undefined, wsHeaders(wsA));
  assert.equal(back.body.projectDir, projectA);
  assert.equal(back.body.resolution.state, 'binding');
  assert.equal(back.body.resolution.epoch, epochA);
  assert.equal((await call(base, '/api/operation', { command: 'status' }, wsHeaders(wsA))).body.result.stage, 'script_author');

  const stored = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(stored.projects[wsA.toLowerCase()], projectA);
  assert.ok(!Object.keys(stored.projects).some(key => key.includes(wsB.toLowerCase())));
});

test('W02a: multiple projects in one workspace become candidates instead of being picked silently', async t => {
  const engine = mockEngine();
  const { base, close } = await boot(engine.module);
  const ws = await mkdtemp(join(tmpdir(), 'mvw-ws-multi-'));
  const outside = await mkdtemp(join(tmpdir(), 'mvw-outside-'));
  t.after(async () => { await close(); for (const dir of [ws, outside]) await rm(dir, { recursive: true, force: true }); });
  const p1 = await writeValidProject(join(ws, 'projects', 'one'), 'w02-one');
  const p2 = await writeValidProject(join(ws, 'projects', 'two'), 'w02-two');
  const other = await writeValidProject(join(outside, 'outside'), 'w02-outside');

  const ambiguous = await call(base, '/api/settings', undefined, wsHeaders(ws));
  assert.equal(ambiguous.body.projectDir, null);
  assert.equal(ambiguous.body.resolution.state, 'ambiguous');
  assert.deepEqual(ambiguous.body.resolution.candidates.map(item => item.dir).sort(), [p1, p2].sort());
  assert.equal((await call(base, '/api/operation', { command: 'status' }, wsHeaders(ws))).body.error.code, 'NO_PROJECT');
  assert.equal((await fetch(base + '/api/script', { headers: wsHeaders(ws) })).status, 400);

  const listed = await call(base, '/api/projects', undefined, wsHeaders(ws));
  assert.equal(listed.body.state, 'ambiguous');
  assert.equal(listed.body.candidates.length, 2);

  const outsideAttempt = await call(base, '/api/settings', { projectDir: other }, wsHeaders(ws));
  assert.equal(outsideAttempt.status, 403);
  assert.equal(outsideAttempt.body.error.code, 'PROJECT_OUTSIDE_WORKSPACE');
  const missing = await call(base, '/api/settings', { projectDir: join(ws, 'not-a-project') }, wsHeaders(ws));
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, 'INVALID_PROJECT');

  const chosen = await call(base, '/api/settings', { projectDir: p1 }, wsHeaders(ws));
  assert.equal(chosen.status, 200);
  assert.equal(chosen.body.selection.projectDir, p1);
  const after = await call(base, '/api/settings', undefined, wsHeaders(ws));
  assert.equal(after.body.projectDir, p1);
  assert.equal(after.body.resolution.state, 'binding');
  assert.equal(after.body.project.projectId, 'w02-one');
});

test('W02b: deleting a bound project drops the binding, invalidates its approvals and rediscovers the rest', async t => {
  const engine = mockEngine();
  const { base, close } = await boot(engine.module);
  const ws = await mkdtemp(join(tmpdir(), 'mvw-ws-delete-'));
  t.after(async () => { await close(); await rm(ws, { recursive: true, force: true }); });
  const p1 = join(ws, 'first');
  const p2 = join(ws, 'second');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir: p1, project: { project_id: 'w02-first' } } }, wsHeaders(ws));
  await call(base, '/api/operation', { command: 'import-script', args: { script: { shots: [] } } }, wsHeaders(ws));
  await writeFile(join(p1, 'script.md'), '# first');
  const proposed = await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script', projectDir: p1 });
  assert.equal(proposed.status, 'pending', JSON.stringify(proposed));

  await writeValidProject(p2, 'w02-second');
  const beforeEpoch = (await call(base, '/api/settings', undefined, wsHeaders(ws))).body.resolution.epoch;
  await rm(p1, { recursive: true, force: true });
  const after = await call(base, '/api/settings', undefined, wsHeaders(ws));
  assert.equal(after.body.projectDir, p2);
  assert.equal(after.body.resolution.state, 'discovered');
  assert.ok(after.body.resolution.epoch > beforeEpoch);
  const stale = await callMcpTool(base, 'mvw_apply_approval', { requestId: proposed.requestId, response: 'approve' });
  assert.equal(stale.error.code, 'APPROVAL_STALE');
  assert.deepEqual(engine.projects.get(p1).decisions, []);
});

test('W02c: a corrupt root project is reported as diagnostics and never replaced by a child project', async t => {
  const engine = mockEngine();
  const { base, close } = await boot(engine.module);
  const ws = await mkdtemp(join(tmpdir(), 'mvw-ws-corrupt-'));
  const boundWs = await mkdtemp(join(tmpdir(), 'mvw-ws-corrupt-bound-'));
  t.after(async () => { await close(); for (const dir of [ws, boundWs]) await rm(dir, { recursive: true, force: true }); });
  await writeValidProject(join(ws, 'child'), 'w02-child');
  await writeFile(join(ws, 'project.yaml'), 'title: missing id\n');
  await mkdir(join(ws, 'ledger'), { recursive: true });
  await writeFile(join(ws, 'ledger', 'state.json'), '{}');
  const settings = await call(base, '/api/settings', undefined, wsHeaders(ws));
  assert.equal(settings.body.projectDir, null);
  assert.equal(settings.body.resolution.state, 'diagnostics');
  assert.equal(settings.body.resolution.diagnostics[0].code, 'PROJECT_FILE_CORRUPT');
  assert.deepEqual(settings.body.resolution.candidates, []);
  const select = await call(base, '/api/settings', { projectDir: ws }, wsHeaders(ws));
  assert.equal(select.status, 409);
  assert.equal(select.body.error.code, 'PROJECT_CORRUPT');

  const bound = join(boundWs, 'bound');
  await writeValidProject(bound, 'w02-bound');
  assert.equal((await call(base, '/api/settings', { projectDir: bound }, wsHeaders(boundWs))).status, 200);
  await writeFile(join(bound, 'ledger', 'state.json'), '{not json');
  const broken = await call(base, '/api/settings', undefined, wsHeaders(boundWs));
  assert.equal(broken.body.projectDir, null);
  assert.equal(broken.body.resolution.state, 'diagnostics');
  assert.equal(broken.body.resolution.diagnostics[0].code, 'STATE_CORRUPT');
});

test('W02d: legacy global project path is only a hint and unknown/default workspaces never fall back', async t => {
  const engine = mockEngine();
  const legacyDir = await mkdtemp(join(tmpdir(), 'mvw-legacy-'));
  await writeValidProject(legacyDir, 'legacy');
  const { base, close } = await boot(engine.module, { settings: { engineDir: 'D:/engine', projectDir: legacyDir, projects: { default: legacyDir } } });
  const ws = await mkdtemp(join(tmpdir(), 'mvw-ws-empty-'));
  t.after(async () => { await close(); for (const dir of [ws, legacyDir]) await rm(dir, { recursive: true, force: true }); });

  const inWorkspace = await call(base, '/api/settings', undefined, wsHeaders(ws));
  assert.equal(inWorkspace.body.projectDir, null);
  assert.equal(inWorkspace.body.resolution.state, 'none');
  assert.equal(inWorkspace.body.legacyHint.path, legacyDir);
  assert.match(inWorkspace.body.legacyHint.message, /停用/);
  assert.equal((await call(base, '/api/operation', { command: 'status' }, wsHeaders(ws))).body.error.code, 'NO_PROJECT');

  const fallback = await call(base, '/api/settings', undefined, wsHeaders('default'));
  assert.equal(fallback.body.projectDir, null);
  assert.equal(fallback.body.resolution.state, 'unknown');
  assert.equal(fallback.body.workspace.persistent, false);
  assert.equal(fallback.body.workspace.label, '未识别工作区');
  assert.equal((await call(base, '/api/operation', { command: 'status' }, wsHeaders('ephemeral:unknown-1'))).body.error.code, 'NO_PROJECT');
});

test('W03a: after switching projects, stale epoch/project writes are refused and previews follow the new binding', async t => {
  const engine = mockEngine();
  const { base, close } = await boot(engine.module);
  const ws = await mkdtemp(join(tmpdir(), 'mvw-ws-switch-'));
  t.after(async () => { await close(); await rm(ws, { recursive: true, force: true }); });
  const projectB = join(ws, 'beta');
  const projectA = join(ws, 'alpha');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir: projectB, project: { project_id: 'w03-beta' } } }, wsHeaders(ws));
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir: projectA, project: { project_id: 'w03-alpha' } } }, wsHeaders(ws));
  await writeFile(join(projectA, 'script.md'), '# alpha script');
  await mkdir(join(projectA, 'assets'), { recursive: true });
  await writeFile(join(projectA, 'assets', 'manifest.json'), JSON.stringify({ assets: { a: { id: 'asset-alpha', kind: 'video', localPath: 'shots/a.mp4' } } }));
  await writeFile(join(projectB, 'script.md'), '# beta script');
  await mkdir(join(projectB, 'assets'), { recursive: true });
  await writeFile(join(projectB, 'assets', 'manifest.json'), JSON.stringify({ assets: { b: { id: 'asset-beta', kind: 'video', localPath: 'shots/b.mp4' } } }));

  const before = await call(base, '/api/settings', undefined, wsHeaders(ws));
  assert.equal(before.body.projectDir, projectA);
  const epoch = before.body.resolution.epoch;
  assert.equal(await (await fetch(base + '/api/script', { headers: wsHeaders(ws) })).text(), '# alpha script');
  assert.equal((await call(base, '/api/assets', undefined, wsHeaders(ws))).body.assets[0].id, 'asset-alpha');

  const selected = await call(base, '/api/settings', { projectDir: projectB }, wsHeaders(ws));
  assert.equal(selected.status, 200);
  assert.ok(selected.body.workspaceEpoch > epoch);
  assert.equal(await (await fetch(base + '/api/script', { headers: wsHeaders(ws) })).text(), '# beta script');
  assert.equal((await call(base, '/api/assets', undefined, wsHeaders(ws))).body.assets[0].id, 'asset-beta');

  const staleOperation = await call(base, '/api/operation', { command: 'status', expectedEpoch: epoch }, wsHeaders(ws));
  assert.equal(staleOperation.status, 409);
  assert.equal(staleOperation.body.error.code, 'WORKSPACE_CHANGED');
  const oldProjectWrite = await call(base, '/api/operation', { command: 'import-script', args: { projectDir: projectA, script: { shots: [] } } }, wsHeaders(ws));
  assert.equal(oldProjectWrite.status, 409);
  assert.equal(oldProjectWrite.body.error.code, 'PROJECT_CONFLICT');
  const oldWorkers = await call(base, '/api/run-workers', { expectedEpoch: epoch, projectDir: projectA }, wsHeaders(ws));
  assert.equal(oldWorkers.status, 409);
  const oldExplicit = await call(base, '/api/explicit-request', { decision: { type: 'request_interpolate', master: true, multiplier: 2 }, projectDir: projectA, expectedEpoch: epoch }, wsHeaders(ws));
  assert.equal(oldExplicit.status, 409);
  assert.deepEqual(engine.projects.get(projectA).decisions, []);
  const ok = await call(base, '/api/operation', { command: 'status', expectedEpoch: selected.body.workspaceEpoch }, wsHeaders(ws));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.result.stage, 'script_author');
});

test('W03b: switching a workspace invalidates only the previous project approvals and leaves other workspaces untouched', async t => {
  const engine = mockEngine();
  const { base, close } = await boot(engine.module);
  const wsA = await mkdtemp(join(tmpdir(), 'mvw-ws-a2-'));
  const wsB = await mkdtemp(join(tmpdir(), 'mvw-ws-b2-'));
  t.after(async () => { await close(); for (const dir of [wsA, wsB]) await rm(dir, { recursive: true, force: true }); });
  const a1 = join(wsA, 'one');
  const a2 = join(wsA, 'two');
  const b1 = join(wsB, 'one');
  for (const [dir, id, headers] of [[a1, 'w03b-a1', wsA], [a2, 'w03b-a2', wsA], [b1, 'w03b-b1', wsB]]) {
    await call(base, '/api/operation', { command: 'project-init', args: { projectDir: dir, project: { project_id: id } } }, wsHeaders(headers));
    assert.equal((await call(base, '/api/operation', { command: 'import-script', args: { script: { shots: [] } } }, wsHeaders(headers))).status, 200);
    await writeFile(join(dir, 'script.md'), '# ' + id);
  }
  assert.equal((await call(base, '/api/settings', { projectDir: a1 }, wsHeaders(wsA))).status, 200);
  assert.equal((await call(base, '/api/settings', { projectDir: b1 }, wsHeaders(wsB))).status, 200);
  const pendingA = await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script', projectDir: a1 });
  const pendingB = await callMcpTool(base, 'mvw_request_approval', { type: 'approve_script', projectDir: b1 });
  assert.equal(pendingA.status, 'pending', JSON.stringify(pendingA));
  assert.equal(pendingB.status, 'pending', JSON.stringify(pendingB));

  const switched = await call(base, '/api/settings', { projectDir: a2 }, wsHeaders(wsA));
  assert.equal(switched.status, 200);
  assert.equal(switched.body.selection.projectDir, a2);

  const staleA = await callMcpTool(base, 'mvw_apply_approval', { requestId: pendingA.requestId, response: 'approve' });
  assert.equal(staleA.error.code, 'APPROVAL_STALE');
  assert.deepEqual(engine.projects.get(a1).decisions, []);
  assert.equal((await call(base, '/api/settings', undefined, wsHeaders(wsB))).body.projectDir, b1);
  const approvedB = await callMcpTool(base, 'mvw_apply_approval', { requestId: pendingB.requestId, response: 'approve' });
  assert.equal(approvedB.status, 'approved');
  assert.deepEqual(engine.projects.get(b1).decisions, [{ type: 'approve_script' }]);
  assert.deepEqual(engine.projects.get(a2).decisions, []);
  assert.equal((await call(base, '/api/settings', undefined, wsHeaders(wsA))).body.projectDir, a2);
});

test('W03c: a background job stays with its original project when the workspace switches away', async t => {
  const engine = mockEngine({ runWorkersDelayMs: 100 });
  const { base, close } = await boot(engine.module);
  const ws = await mkdtemp(join(tmpdir(), 'mvw-ws-job-'));
  t.after(async () => { await close(); await rm(ws, { recursive: true, force: true }); });
  const projectB = join(ws, 'beta');
  const projectA = join(ws, 'alpha');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir: projectB, project: { project_id: 'w03c-beta' } } }, wsHeaders(ws));
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir: projectA, project: { project_id: 'w03c-alpha' } } }, wsHeaders(ws));
  const started = await call(base, '/api/run-workers', {}, wsHeaders(ws));
  assert.equal(started.status, 202);
  assert.equal(started.body.job.projectDir, projectA);

  const switched = await call(base, '/api/settings', { projectDir: projectB }, wsHeaders(ws));
  assert.equal(switched.status, 200);
  const current = await call(base, '/api/job', undefined, wsHeaders(ws));
  assert.equal(current.body, null);
  const betaStarted = await call(base, '/api/run-workers', {}, wsHeaders(ws));
  assert.equal(betaStarted.status, 202);
  assert.equal(betaStarted.body.job.projectDir, projectB);

  let alphaStage = null;
  let betaStage = null;
  let betaJob = null;
  for (let attempt = 0; attempt < 100; attempt++) {
    betaJob = (await call(base, '/api/job', undefined, wsHeaders(ws))).body;
    alphaStage = engine.projects.get(projectA).stage;
    betaStage = engine.projects.get(projectB).stage;
    if (betaJob.status === 'finished' && alphaStage === 'tts' && betaStage === 'tts') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(alphaStage, 'tts');
  assert.equal(betaStage, 'tts');
  assert.equal(betaJob.status, 'finished');
  assert.equal(betaJob.projectDir, projectB);
  await call(base, '/api/settings', { projectDir: projectA }, wsHeaders(ws));
  const back = await call(base, '/api/job', undefined, wsHeaders(ws));
  assert.equal(back.body.status, 'finished');
  assert.equal(back.body.projectDir, projectA);
  assert.equal(back.body.result.stage, 'tts');
});

test('package directory and zip contain every declared artifact', async () => {
  const dist = join(repo, 'miniapps', 'dist', 'minimax-video-workbench');
  const sourceManifest = JSON.parse(await readFile(join(here, '.minimax-plugin/plugin.json'), 'utf8'));
  const zip = join(repo, 'miniapps', 'dist', sourceManifest.name + '-' + sourceManifest.version + '.zip');
  if (!existsSync(zip)) return; // run `node scripts/build-miniapp.mjs` first
  for (const file of ['.minimax-plugin/plugin.json', 'package.json', 'servers.mcp.json', 'miniapp/miniapp.json',
    'miniapp/client/index.html', 'miniapp/client/app.js', 'miniapp/client/markdown.mjs', 'miniapp/client/director-review.mjs', 'miniapp/client/media-groups.mjs', 'miniapp/client/progress-timeline.mjs',
    'miniapp/node/server.mjs', 'miniapp/node/mcp.mjs', 'miniapp/node/approvals.mjs', 'miniapp/node/env-doctor.mjs', 'miniapp/node/env-install.mjs', 'miniapp/node/env-catalog.mjs', 'miniapp/node/agent-findings.mjs',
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
    'miniapp/node/server.mjs', 'miniapp/node/env-doctor.mjs', 'miniapp/node/env-install.mjs', 'miniapp/node/env-catalog.mjs', 'miniapp/node/agent-findings.mjs', 'servers.mcp.json', 'skills/minimax-video-workbench/SKILL.md']) {
    assert.match(listing.stdout.replace(/\\/g, '/'), new RegExp(entry.replace(/[./]/g, '\\$&')));
  }
});

test('workbench auto-discovers the latest project inside the workspace and binds MCP-created projects', async t => {
  const engine = mockEngine();
  const { base, close } = await boot(engine.module);
  const workspace = await mkdtemp(join(tmpdir(), 'mvw-workspace-'));
  t.after(async () => { await rm(workspace, { recursive: true, force: true }); await close(); });
  await mkdir(join(workspace, 'projects', 'demo', 'ledger'), { recursive: true });
  await writeFile(join(workspace, 'projects', 'demo', 'project.yaml'), 'project_id: demo\n');
  await writeFile(join(workspace, 'projects', 'demo', 'ledger', 'state.json'), JSON.stringify({ stage: 'script_author', index: 0, shots: {}, explicitRequests: {} }));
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

test('read-only script history endpoints serve versions, details and diffs without changing the project', async () => {
  const engine = mockEngine({ dirty: true, dirtyDiff: '--- a/script.md\n+++ b/script.md\n-旧\n+新' });
  const { base, dataDir, close } = await boot(engine.module);
  const headers = wsHeaders('ephemeral:versions');
  const projectDir = join(dataDir, 'versions-demo');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir, project: { project_id: 'versions-demo' } } }, headers);
  await call(base, '/api/operation', { command: 'import-script', args: { script: { shots: [] } } }, headers);
  const versions = await call(base, '/api/script/versions', undefined, headers);
  assert.equal(versions.status, 200);
  assert.equal(versions.body.ok, true);
  assert.equal(versions.body.result.available, true);
  assert.equal(versions.body.result.entries.length, 1);
  assert.equal(versions.body.result.current.dirty, true);
  assert.match(versions.body.result.current.dirtyDiff, /\+新/);
  const filtered = await call(base, '/api/script/versions?query=nothing-matches', undefined, headers);
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.result.entries.length, 0);
  const badLimit = await call(base, '/api/script/versions?limit=abc', undefined, headers);
  assert.equal(badLimit.status, 400);
  assert.equal(badLimit.body.error.code, 'INVALID_INPUT');

  const commit = versions.body.result.entries[0].commit;
  const detail = await call(base, '/api/script/version?commit=' + commit, undefined, headers);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.result.commit, commit);
  assert.equal(detail.body.result.markdown, '# V1 历史导演稿');
  assert.equal((await call(base, '/api/script/version?commit=bad%20hash', undefined, headers)).status, 400);

  const diff = await call(base, '/api/script/diff?from=' + 'a'.repeat(40) + '&to=' + 'b'.repeat(40), undefined, headers);
  assert.equal(diff.status, 200);
  assert.equal(diff.body.result.comparable, true);
  assert.match(diff.body.result.textDiff, /\+新/);
  assert.equal((await call(base, '/api/script/diff?from=' + 'a'.repeat(40), undefined, headers)).status, 400);

  const noProject = await call(base, '/api/script/versions', undefined, wsHeaders('ephemeral:versions-empty'));
  assert.equal(noProject.status, 400);
  assert.equal(noProject.body.error.code, 'NO_PROJECT');
  assert.equal(engine.projects.get(projectDir).decisions.length, 0);
  assert.equal(engine.projects.get(projectDir).restores.length, 0);
  await close();
});

test('script restore is prepared in chat, requires explicit approval and refuses stale plans', async () => {
  const engine = mockEngine();
  const { base, dataDir, close } = await boot(engine.module);
  const headers = wsHeaders('ephemeral:restore');
  const projectDir = join(dataDir, 'restore-demo');
  await call(base, '/api/operation', { command: 'project-init', args: { projectDir, project: { project_id: 'restore-demo' } } }, headers);
  await call(base, '/api/operation', { command: 'import-script', args: { script: { shots: [] } } }, headers);

  assert.equal((await callMcpTool(base, 'mvw_request_approval', { type: 'restore_script', targetCommit: '1234567' })).error.code, 'NO_PROJECT');
  assert.equal((await callMcpTool(base, 'mvw_request_approval', { type: 'restore_script', projectDir })).error.code, 'INVALID_INPUT');
  const blocked = await callMcpTool(base, 'mvw_request_approval', { type: 'restore_script', projectDir, targetCommit: 'deadbee' });
  assert.equal(blocked.error.code, 'RESTORE_TARGET_NOT_FOUND');
  assert.equal(engine.projects.get(projectDir).restores.length, 0);

  const proposed = await callMcpTool(base, 'mvw_request_approval', { type: 'restore_script', projectDir, targetCommit: '1234567', note: '回退风格' });
  assert.equal(proposed.status, 'pending');
  assert.equal(proposed.decision.type, 'restore_script');
  assert.equal(proposed.decision.planId, 'plan-restore-1');
  assert.match(proposed.reviewMarkdown, /恢复预览/);
  assert.match(proposed.message, /ask_user/);
  assert.equal(proposed.restorePreview.target.revision, 1);
  assert.equal(proposed.restorePreview.current.head, 'c'.repeat(40));
  assert.equal(engine.projects.get(projectDir).revision, 1);

  const rejected = await callMcpTool(base, 'mvw_apply_approval', { requestId: proposed.requestId, response: 'reject' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(engine.projects.get(projectDir).restores.length, 0);
  assert.equal(engine.projects.get(projectDir).revision, 1);

  const confirmed = await callMcpTool(base, 'mvw_request_approval', { type: 'restore_script', projectDir, targetCommit: '1234567', note: '回退风格' });
  const applied = await callMcpTool(base, 'mvw_apply_approval', { requestId: confirmed.requestId, response: 'approve' });
  assert.equal(applied.status, 'approved');
  assert.equal(applied.result.ok, true);
  assert.equal(applied.result.planId, 'plan-restore-1');
  assert.equal(applied.result.revision, 2);
  const project = engine.projects.get(projectDir);
  assert.equal(project.revision, 2);
  assert.equal(project.restores.length, 1);
  assert.equal(project.restores[0].note, '回退风格');
  assert.equal(project.restores[0].expectedSerial, 1);
  assert.equal(project.restores[0].expectedRevision, 1);
  assert.equal(project.restores[0].expectedHead, 'c'.repeat(40));
  assert.equal((await callMcpTool(base, 'mvw_apply_approval', { requestId: confirmed.requestId, response: 'approve' })).error.code, 'APPROVAL_STALE');

  const staleRequest = await callMcpTool(base, 'mvw_request_approval', { type: 'restore_script', projectDir, targetCommit: '1234567' });
  assert.equal(staleRequest.status, 'pending');
  await call(base, '/api/operation', { command: 'import-script', args: { script: { shots: [] } } }, headers);
  const stale = await callMcpTool(base, 'mvw_apply_approval', { requestId: staleRequest.requestId, response: 'approve' });
  assert.equal(stale.error.code, 'RESTORE_PLAN_STALE');
  assert.equal(engine.projects.get(projectDir).restores.length, 1);
  await close();
});

test('tracks endpoint serves per-shot dialogue audio, bgm/mix refs and time-aligned shot subtitles without altering shot MP4s', async () => {
  const engine = mockEngine();
  const { base, dataDir, close } = await boot(engine.module);
  try {
    const projectDir = join(dataDir, 'tracks-demo');
    await mkdir(join(projectDir, 'ledger'), { recursive: true });
    await mkdir(join(projectDir, 'assets/audio/r3'), { recursive: true });
    await mkdir(join(projectDir, 'assets/shots/history'), { recursive: true });
    await writeFile(join(projectDir, 'project.yaml'), 'project_id: tracks-demo\ntitle: 多轨测试\n');
    await writeFile(join(projectDir, 'assets/shots/history/shot-s01-1.mp4'), 'clean-mp4');
    await writeFile(join(projectDir, 'assets/audio/r3/dialogue-s01.wav'), 'wav-s01');
    await writeFile(join(projectDir, 'assets/audio/r3/dialogue.wav'), 'wav-all');
    await writeFile(join(projectDir, 'assets/audio/r3/bgm.wav'), 'wav-bgm');
    await writeFile(join(projectDir, 'assets/audio/r3/mix.wav'), 'wav-mix');
    await writeFile(join(projectDir, 'assets/audio/r3/tts-s01-1.subtitles.json'), JSON.stringify({
      type: 'sentence',
      subtitles: [
        { text: '第一句测试字幕。', time_begin: 0, time_end: 1800 },
        { text: '第二句测试字幕。', time_begin: 1800, time_end: 4000 },
      ],
    }));
    await writeFile(join(projectDir, 'assets/audio/r3/subtitles.json'), JSON.stringify({
      format: 'tts_timestamps',
      tracks: [
        { localPath: 'assets/audio/r3/tts-s01-1.subtitles.json', offset: 2, start: 0, end: 8, shotId: 's01', text: '第一句测试字幕。第二句测试字幕。' },
      ],
    }));
    await writeFile(join(projectDir, 'ledger/state.json'), JSON.stringify({
      stage: 'released',
      revision: 3,
      index: 1,
      shots: { s01: { file: 'assets/shots/history/shot-s01-1.mp4', range: { in: 0, out: 8 } } },
      audio: {
        dialogue: 'assets/audio/r3/dialogue.wav',
        bgm: 'assets/audio/r3/bgm.wav',
        mix: 'assets/audio/r3/mix.wav',
        subtitles: 'assets/audio/r3/subtitles.json',
      },
    }));
    const headers = wsHeaders(projectDir);
    const res = await call(base, '/api/tracks', undefined, headers);
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.audio.dialogueAssetId, 'live-dialogue');
    assert.equal(res.body.audio.bgmAssetId, 'live-bgm');
    assert.equal(res.body.audio.mixAssetId, 'live-mix');
    assert.equal(res.body.audio.byShot.s01.dialogueAssetId, 'live-dialogue-s01');
    assert.equal(res.body.hasSubtitles, true);
    assert.deepEqual(res.body.subtitlesByShot.s01, [
      { startSec: 2, endSec: 3.8, text: '第一句测试字幕。' },
      { startSec: 3.8, endSec: 6, text: '第二句测试字幕。' },
    ]);

    const mediaRes = await fetch(base + '/api/media?assetId=' + encodeURIComponent('live-dialogue-s01') + '&workspace=' + encodeURIComponent(projectDir));
    assert.equal(mediaRes.status, 200);
    assert.equal(await mediaRes.text(), 'wav-s01');
  } finally {
    await close();
  }
});
