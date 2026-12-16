import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestHandler } from '../miniapp/node/server.mjs';
import { appendEnvironmentLog } from '../miniapp/node/env-install.mjs';

const here = fileURLToPath(new URL('..', import.meta.url));
const GOOD = Buffer.from('GOOD-RIFE-WEIGHTS-CONTENT');
const GOOD_SHA = createHash('sha256').update(GOOD).digest('hex');
const SECRET = 'sk-live-ENVSERVER-SECRET-9876543210';

function configText(options = {}) {
  return `generationMode: host
minimax:
  baseUrl: ${options.baseUrl ?? 'https://api.minimax.io'}
  apiKeyEnv: MINIMAX_API_KEY
  mmxExecutable: '{{env.MVW_MMX_EXE}}'
  music:
    mode: ${options.musicMode ?? 'api'}
tools:
  ffmpeg: ${options.ffmpeg ?? 'ffmpeg'}
  ffprobe: ${options.ffprobe ?? 'ffprobe'}
  hyperframes:
    executable: '{{node}}'
    args:
      - '{{packageDir}}/scripts/adapters/hyperframes-render.mjs'
      - --hyperframes-bin
      - '{{env.MVW_HYPERFRAMES_BIN}}'
      - --role
      - '{{role}}'
  vsr:
    executable: '{{node}}'
    args:
      - '{{packageDir}}/scripts/adapters/vsr.mjs'
      - --executable
      - '{{env.MVW_VSR_EXECUTABLE}}'
      - --input
      - '{{input}}'
      - --output
      - '{{output}}'
  upscale:
    executable: '{{node}}'
    args:
      - '{{packageDir}}/scripts/adapters/comfyui-upscale.mjs'
      - --python
      - '{{env.MVW_COMFYUI_PYTHON}}'
      - --script
      - '{{env.MVW_COMFYUI_UPSCALE_SCRIPT}}'
      - --input
      - '{{input}}'
      - --output
      - '{{output}}'
      - --model
      - '{{model}}'
  interpolate:
    executable: '{{node}}'
    args:
      - '{{packageDir}}/scripts/adapters/comfyui-interpolate.mjs'
      - --input
      - '{{input}}'
      - --output
      - '{{output}}'
      - --server
      - 'http://127.0.0.1:8191'
      - --multiplier
      - '{{multiplier}}'
  local_comfyui:
    executable: '{{node}}'
    args:
      - '{{packageDir}}/scripts/adapters/comfyui-music3.mjs'
      - --server
      - 'http://127.0.0.1:8192'
      - --workflow
      - '{{packageDir}}/config/comfyui-music3.api.json'
      - --prompt
      - '{{prompt}}'
`;
}

async function makeEnvFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mvw-envserver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'repo');
  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin');
  await mkdir(join(repoRoot, 'config'), { recursive: true });
  await mkdir(join(repoRoot, 'scripts', 'adapters'), { recursive: true });
  await mkdir(join(repoRoot, 'node_modules'), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(repoRoot, 'package.json'), JSON.stringify({ name: 'minimax-video-workflow', version: '0.1.0' }));
  await writeFile(join(repoRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  await writeFile(join(repoRoot, 'config', 'comfyui-music3.api.json'), '{}');
  for (const file of ['hyperframes-render.mjs', 'comfyui-interpolate.mjs', 'comfyui-upscale.mjs', 'vsr.mjs', 'diffusers-music3.py']) {
    await writeFile(join(repoRoot, 'scripts', 'adapters', file), '// stub\n');
  }
  if (options.engineBuild !== false) {
    await mkdir(join(repoRoot, 'dist'), { recursive: true });
    await writeFile(join(repoRoot, 'dist', 'index.js'), 'export class Orchestrator {}\n');
  }
  const configPath = join(repoRoot, 'config', 'providers.yaml');
  await writeFile(configPath, configText(options.configOptions ?? {}), 'utf8');
  const ffmpegPath = join(binDir, 'ffmpeg.exe');
  const ffprobePath = join(binDir, 'ffprobe.exe');
  const pythonPath = join(binDir, 'python.exe');
  for (const file of [ffmpegPath, ffprobePath, pythonPath]) await writeFile(file, 'stub');
  const whichMap = { ffmpeg: ffmpegPath, ffprobe: ffprobePath };
  const env = {
    PATH: binDir,
    MINIMAX_API_KEY: options.secret ? SECRET : '',
    MVW_MMX_EXE: '',
    MVW_HYPERFRAMES_BIN: '',
    MVW_VSR_EXECUTABLE: '',
    MVW_COMFYUI_PYTHON: pythonPath,
    MVW_COMFYUI_UPSCALE_SCRIPT: '',
  };
  const modelPath = join(dataDir, 'env', 'models', 'rife49.pth');
  const probe = options.probe ?? { nodeInstalled: true, modelPresent: false };
  const deps = {
    which: command => whichMap[command] ?? null,
    runVersion: async executable => (executable ? { ok: true, output: 'version 1.0.0' } : { ok: false, output: 'missing' }),
    importEngine: async () => options.engineLoadable ?? true,
    probeComfy: async () => {
      if (options.probeComfy) return options.probeComfy();
      const serviceOffline = options.serviceOffline === true;
      if (serviceOffline) return { reachable: false, timeout: false, nodeInstalled: null, modelPresent: null };
      return { reachable: true, timeout: false, nodeInstalled: probe.nodeInstalled, modelPresent: existsSync(modelPath) ? true : probe.modelPresent };
    },
    diskFree: async () => options.diskFree ?? 100 * 1024 * 1024 * 1024,
    canWrite: async () => options.canWrite ?? true,
    sharedModel: async () => null,
  };
  return { root, repoRoot, dataDir, binDir, configPath, env, deps, modelPath };
}

async function bootServer(t, fx, options = {}) {
  const context = { pluginRoot: here, dataDir: fx.dataDir, listen: { host: '127.0.0.1', port: 0 }, signal: new AbortController().signal, logger: { info() {} } };
  const deps = {
    env: fx.env,
    envDeps: options.envDeps ?? fx.deps,
    envCatalog: options.envCatalog,
    download: options.download,
    dryRunAdapter: options.dryRunAdapter,
    repoRoot: fx.repoRoot,
    configPath: fx.configPath,
    hostVersion: '3.2.0',
    hostCapabilities: { workspace: true },
    loadEngine: options.loadEngine ?? (async () => { throw Object.assign(new Error('缺少引擎构建'), { code: 'ENGINE_NOT_FOUND' }); }),
  };
  const app = createRequestHandler(context, deps);
  await app.init();
  const server = createServer((request, response) => { void app.handle(request, response); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const close = () => new Promise(resolve => server.close(resolve));
  t.after(close);
  return { base, dataDir: fx.dataDir, deps };
}

const wsHeaders = key => ({ 'x-mvw-workspace': key });
const call = async (base, path, body, headers = wsHeaders('ephemeral:env-test')) => {
  const response = await fetch(base + path, body === undefined ? { headers } : {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text, headers: response.headers };
};
async function callMcp(base, message) {
  return call(base, '/mcp/video-workbench', { jsonrpc: '2.0', id: 1, ...message });
}
async function callMcpTool(base, name, args) {
  const response = await callMcp(base, { method: 'tools/call', params: { name, arguments: args } });
  const result = response.body.result;
  const parsed = JSON.parse(result.content[0].text);
  return { isError: result.isError === true, ...parsed };
}
function catalogEntry(overrides = {}) {
  return {
    id: 'interpolate.rife-weights', feature: 'interpolate', checkId: 'interpolate_nodes', kind: 'download',
    title: '安装 RIFE 权重 rife49.pth', description: '测试用 RIFE 权重文件', version: '4.9',
    source: { publisher: 'test-publisher', url: 'https://example.invalid/rife49.pth', sha256: GOOD_SHA },
    size: { downloadBytes: GOOD.length, installBytes: 0 },
    target: null, writes: { paths: [] }, permissions: { license: 'MIT' },
    verify: { sha256: GOOD_SHA, minBytes: GOOD.length },
    ...overrides,
  };
}
function mockDownloader(calls, options = {}) {
  return async (url, tempPath, info) => {
    calls.push({ url, tempPath, itemId: info?.item?.id });
    if (options.delayMs) await new Promise(resolve => setTimeout(resolve, options.delayMs));
    if (options.before) await options.before(url, tempPath, info);
    await writeFile(tempPath, options.bytes ?? GOOD);
    return { bytes: (options.bytes ?? GOOD).length };
  };
}
async function waitForEnvJob(base, jobId, headers) {
  let job = null;
  for (let attempt = 0; attempt < 150; attempt++) {
    job = (await call(base, '/api/env/job?jobId=' + encodeURIComponent(jobId), undefined, headers)).body;
    if (job && job.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return job;
}
async function writeValidProject(dir, projectId, stage = 'script_author') {
  await mkdir(join(dir, 'ledger'), { recursive: true });
  await writeFile(join(dir, 'project.yaml'), 'project_id: ' + projectId + '\ntitle: ' + projectId + '\n', 'utf8');
  await writeFile(join(dir, 'ledger', 'state.json'), JSON.stringify({ stage, index: 0, shots: {}, explicitRequests: {} }), 'utf8');
  return dir;
}

test('Agent findings are scoped, redacted, and displayed without a workbench scan', async t => {
  const fx = await makeEnvFixture(t);
  let scans = 0;
  fx.deps.which = () => { scans++; return null; };
  const { base } = await bootServer(t, fx);
  const a = wsHeaders('ephemeral:agent-a'), b = wsHeaders('ephemeral:agent-b');
  const first = await call(base, '/api/env/findings', undefined, a);
  assert.equal(first.body.features.length, 0);
  const contextId = first.body.contextId;
  const feature = { id: 'upscale', checks: [
    { id: 'upscale_python', label: '解释器', status: 'ok', path: 'D:/runtime/python.exe', detail: '已验证 --version Bearer abcdefghijk' },
    { id: 'upscale_script', label: '实际脚本', status: 'unknown', detail: '仅找到适配器' },
  ] };
  const saved = await callMcpTool(base, 'mvw_record_environment', { contextId, features: [feature] });
  assert.equal(saved.ok, true);
  const report = await call(base, '/api/env/findings', undefined, a);
  assert.equal(report.body.features[0].checks[0].path, 'D:/runtime/python.exe');
  assert.equal(report.body.features[0].status, 'unknown');
  assert.ok(!report.text.includes('abcdefghijk'));
  assert.equal((await call(base, '/api/env/findings', undefined, b)).body.features.length, 0);
  const plan = await call(base, '/api/env/plan', { contextId }, a);
  assert.equal(plan.body.plan.items.length, 0);
  assert.equal(scans, 0);
  assert.equal((await call(base, '/api/env/plan', { contextId }, b)).status, 409);
});

test('E01 (server): environment report, page and MCP environment tools work without an engine build', async t => {
  const fx = await makeEnvFixture(t, { engineBuild: false });
  fx.deps.importEngine = async () => false;
  const { base } = await bootServer(t, fx);

  const page = await fetch(base + '/workbench');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /视频制作工作台/);
  assert.match(html, /id="envTab"/);
  assert.match(html, /id="projectPicker"/);

  const settings = await call(base, '/api/settings');
  assert.equal(settings.status, 200);
  assert.equal(settings.body.engineReady, false);
  assert.equal(settings.body.engineError.code, 'ENGINE_NOT_FOUND');

  const report = await call(base, '/api/env/report');
  assert.equal(report.status, 200);
  assert.equal(report.body.ok, true);
  assert.equal(report.body.summary.overall, 'blocked');
  const engineFeature = report.body.features.find(item => item.id === 'engine');
  assert.equal(engineFeature.status, 'missing');
  assert.equal(engineFeature.checks.find(item => item.id === 'build_output').status, 'missing');
  assert.equal(report.body.features.find(item => item.id === 'workbench').status, 'ok');
  assert.ok(report.body.nextActions.length > 0);

  const filtered = await call(base, '/api/env/report?feature=upscale');
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.body.features.map(item => item.id).sort(), ['base_tools', 'media', 'resources', 'upscale']);

  const list = await callMcp(base, { method: 'tools/list' });
  const names = list.body.result.tools.map(tool => tool.name);
  assert.ok(names.includes('mvw_configure_engine'));
  assert.ok(names.includes('mvw_environment_report'));
  assert.ok(names.includes('mvw_environment_plan'));
  assert.ok(names.includes('mvw_environment_verify'));
  assert.ok(!names.some(name => /install|approve_environment|cancel_environment/.test(name)));
  for (const tool of list.body.result.tools.filter(item => item.name.startsWith('mvw_environment_'))) {
    assert.equal(tool.annotations?.readOnlyHint, true);
  }

  const viaMcp = await callMcpTool(base, 'mvw_environment_report', {});
  assert.equal(viaMcp.ok, true);
  assert.equal(viaMcp.report.summary.overall, 'blocked');
  const viaMcpVerify = await callMcpTool(base, 'mvw_environment_verify', { feature: 'engine' });
  assert.equal(viaMcpVerify.ok, true);
  assert.equal(viaMcpVerify.feature, 'engine');
  assert.equal(viaMcpVerify.levels.execution.status, 'not_run');
  assert.equal(viaMcpVerify.fullyVerified, false);
  // read-only MCP plan generation never executes installs
  const viaMcpPlan = await callMcpTool(base, 'mvw_environment_plan', { feature: 'engine' });
  assert.equal(viaMcpPlan.ok, true);
  assert.equal(viaMcpPlan.plan.approval.required, true);
  assert.ok(Array.isArray(viaMcpPlan.plan.items));
  assert.ok(viaMcpPlan.plan.items.every(item => item.approved === false));
});

test('E06 (server): approvals bind plan hash, items, scope and can be cancelled', async t => {
  const fx = await makeEnvFixture(t);
  const catalog = [catalogEntry({ target: fx.modelPath })];
  const downloads = [];
  const { base } = await bootServer(t, fx, { envCatalog: catalog, download: mockDownloader(downloads) });

  // Without a catalog, missing items become manual steps instead of guessed downloads.
  const manualFx = await makeEnvFixture(t);
  const manualServer = await bootServer(t, manualFx, { envCatalog: [] });
  const manualPlan = await call(manualServer.base, '/api/env/plan', { feature: 'interpolate', scope: 'global' }, wsHeaders('ephemeral:env-manual'));
  assert.equal(manualPlan.status, 200);
  assert.equal(manualPlan.body.plan.summary.automatic, 0);
  assert.equal(manualPlan.body.plan.summary.manual, manualPlan.body.plan.items.length);
  assert.ok(manualPlan.body.plan.items.length > 0);
  assert.ok(manualPlan.body.plan.items.every(item => item.kind === 'manual' && item.canAutoInstall === false));
  assert.ok(manualPlan.body.plan.items.every(item => item.approved === false && item.selected === false));

  const headers = wsHeaders('ephemeral:env-e06');
  const planned = await call(base, '/api/env/plan', { feature: 'interpolate', scope: 'global' }, headers);
  assert.equal(planned.status, 200);
  const plan = planned.body.plan;
  const item = plan.items.find(entry => entry.id === 'interpolate.rife-weights');
  assert.ok(item, 'expected the catalog item in the plan');
  assert.equal(item.kind, 'download');
  assert.equal(item.canAutoInstall, true);
  assert.equal(item.disk.sufficient, true);
  assert.equal(plan.approval.required, true);

  const unknownPlan = await call(base, '/api/env/approve', { planId: 'nope', planHash: plan.planHash, itemIds: [item.id] }, headers);
  assert.equal(unknownPlan.status, 409);
  assert.equal(unknownPlan.body.error.code, 'PLAN_NOT_FOUND');
  const wrongHash = await call(base, '/api/env/approve', { planId: plan.planId, planHash: 'deadbeef', itemIds: [item.id] }, headers);
  assert.equal(wrongHash.status, 409);
  assert.equal(wrongHash.body.error.code, 'PLAN_CHANGED');
  const emptyItems = await call(base, '/api/env/approve', { planId: plan.planId, planHash: plan.planHash, itemIds: [] }, headers);
  assert.equal(emptyItems.status, 400);
  assert.equal(emptyItems.body.error.code, 'INVALID_INPUT');
  const outsideItem = await call(base, '/api/env/approve', { planId: plan.planId, planHash: plan.planHash, itemIds: ['not-in-plan'] }, headers);
  assert.equal(outsideItem.status, 400);
  const wrongScope = await call(base, '/api/env/approve', { planId: plan.planId, planHash: plan.planHash, itemIds: [item.id], scope: 'project' }, headers);
  assert.equal(wrongScope.status, 409);
  assert.equal(wrongScope.body.error.code, 'APPROVAL_SCOPE_MISMATCH');

  const approved = await call(base, '/api/env/approve', { planId: plan.planId, planHash: plan.planHash, itemIds: [item.id] }, headers);
  assert.equal(approved.status, 200);
  const approval = approved.body.approval;
  assert.equal(approval.planId, plan.planId);
  assert.equal(approval.planHash, plan.planHash);
  assert.deepEqual(approval.itemIds, [item.id]);
  assert.equal(approval.itemFingerprints[item.id], item.fingerprint);
  assert.equal(approval.scope, 'global');
  assert.ok(new Date(approval.expiresAt).getTime() > Date.now());

  // Installation requires an approval id; unknown ids and cancelled approvals are refused.
  const noApproval = await call(base, '/api/env/install', { planId: plan.planId }, headers);
  assert.equal(noApproval.status, 409);
  assert.equal(noApproval.body.error.code, 'APPROVAL_REQUIRED');
  const unknownApproval = await call(base, '/api/env/install', { planId: plan.planId, approvalId: 'missing' }, headers);
  assert.equal(unknownApproval.status, 409);
  assert.equal(unknownApproval.body.error.code, 'APPROVAL_REQUIRED');

  const cancelled = await call(base, '/api/env/cancel', { approvalId: approval.approvalId }, headers);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.approval.status, 'cancelled');
  assert.equal(cancelled.body.approval.approvalId, approval.approvalId);
  const cancelledInstall = await call(base, '/api/env/install', { planId: plan.planId, approvalId: approval.approvalId }, headers);
  assert.equal(cancelledInstall.status, 409);
  assert.equal(cancelledInstall.body.error.code, 'APPROVAL_CANCELLED');

  // A changed plan item needs a new confirmation instead of running with the old approval.
  const approvedTwo = await call(base, '/api/env/approve', { planId: plan.planId, planHash: plan.planHash, itemIds: [item.id] }, headers);
  const approvalTwo = approvedTwo.body.approval;
  const changedCatalog = [catalogEntry({ target: fx.modelPath, source: { publisher: 'test-publisher', url: 'https://example.invalid/rife49-new.pth', sha256: 'f'.repeat(64) } })];
  catalog.splice(0, catalog.length, ...changedCatalog);
  const plannedAgain = await call(base, '/api/env/plan', { feature: 'interpolate', scope: 'global' }, headers);
  assert.notEqual(plannedAgain.body.plan.planId, plan.planId);
  const changedInstall = await call(base, '/api/env/install', { planId: plannedAgain.body.plan.planId, approvalId: approvalTwo.approvalId }, headers);
  assert.equal(changedInstall.status, 409);
  assert.equal(changedInstall.body.error.code, 'APPROVAL_PLAN_CHANGED');
  assert.deepEqual(downloads, []);
  const jobs = await call(base, '/api/env/job', undefined, headers);
  assert.equal(jobs.body, null);

  const approvals = await call(base, '/api/env/approvals', undefined, headers);
  assert.equal(approvals.status, 200);
  assert.ok(approvals.body.approvals.length >= 2);
});

test('installation refuses a changed config location after approval', async t => {
  const fx = await makeEnvFixture(t);
  const downloads = [];
  const { base, deps } = await bootServer(t, fx, { envCatalog: [catalogEntry({ target: fx.modelPath })], download: mockDownloader(downloads) });
  const { plan } = (await call(base, '/api/env/plan', { feature: 'interpolate' })).body;
  const { approval } = (await call(base, '/api/env/approve', { planId: plan.planId, itemIds: ['interpolate.rife-weights'] })).body;
  deps.configPath = join(fx.dataDir, 'other.yaml');
  const rejected = await call(base, '/api/env/install', { planId: plan.planId, approvalId: approval.approvalId });
  assert.equal(rejected.body.error.code, 'APPROVAL_LOCATION_MISMATCH');
  assert.equal(downloads.length, 0);
});

test('installation verifies every completed feature even when the page sends only the first feature', async t => {
  const fx = await makeEnvFixture(t);
  const catalog = [catalogEntry({ target: fx.modelPath }), catalogEntry({
    id: 'vsr.fixture', feature: 'vsr', checkId: 'vsr_executable', target: join(fx.dataDir, 'vsr.fixture'),
  })];
  const downloads = [];
  const { base } = await bootServer(t, fx, { envCatalog: catalog, download: mockDownloader(downloads) });
  const headers = wsHeaders('ephemeral:multi');
  const { plan } = (await call(base, '/api/env/plan', {}, headers)).body;
  const itemIds = plan.items.filter(i => i.kind === 'download').map(i => i.id);
  assert.equal(itemIds.length, 2);
  const { approval } = (await call(base, '/api/env/approve', { planId: plan.planId, itemIds }, headers)).body;
  const started = await call(base, '/api/env/install', { planId: plan.planId, approvalId: approval.approvalId, feature: 'interpolate' }, headers);
  const job = await waitForEnvJob(base, started.body.job.id, headers);
  assert.deepEqual(job.result.verifications.map(v => v.feature).sort(), ['interpolate', 'vsr']);
});

test('E08 (server): repeated install requests share one job and only approved items are downloaded once', async t => {
  const fx = await makeEnvFixture(t);
  const catalog = [catalogEntry({ target: fx.modelPath })];
  const downloads = [];
  const { base } = await bootServer(t, fx, { envCatalog: catalog, download: mockDownloader(downloads, { delayMs: 120 }) });
  const headers = wsHeaders('ephemeral:env-e08');

  const planned = await call(base, '/api/env/plan', { feature: 'interpolate', scope: 'global' }, headers);
  const plan = planned.body.plan;
  const item = plan.items.find(entry => entry.id === 'interpolate.rife-weights');
  assert.ok(item);
  const approved = await call(base, '/api/env/approve', { planId: plan.planId, planHash: plan.planHash, itemIds: [item.id] }, headers);
  const approval = approved.body.approval;

  const first = await call(base, '/api/env/install', { planId: plan.planId, approvalId: approval.approvalId, feature: 'interpolate' }, headers);
  assert.equal(first.status, 202);
  const jobId = first.body.job.id;
  assert.equal(first.body.job.status, 'running');
  assert.equal(first.body.job.kind, 'env-install');
  assert.equal(first.body.job.approvalId, approval.approvalId);
  assert.equal(first.body.duplicate, undefined);

  const second = await call(base, '/api/env/install', { planId: plan.planId, approvalId: approval.approvalId, feature: 'interpolate' }, headers);
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);
  assert.equal(second.body.job.id, jobId);

  const job = await waitForEnvJob(base, jobId, headers);
  assert.equal(job.status, 'finished', JSON.stringify(job.error));
  assert.equal(downloads.length, 1);
  assert.equal(existsSync(fx.modelPath), true);
  const results = job.result.results;
  assert.equal(results.find(entry => entry.itemId === item.id).status, 'completed');
  assert.ok(results.filter(entry => entry.itemId !== item.id).every(entry => entry.status === 'not_approved'));
  assert.equal(job.result.counts.completed, 1);
  assert.equal(job.result.counts.failed, 0);
  const verification = job.result.verification;
  assert.equal(verification.feature, 'interpolate');
  assert.equal(verification.levels.path.ok, true);
  assert.equal(verification.levels.service.ok, true);
  assert.equal(verification.levels.model.ok, true);
  assert.equal(verification.levels.execution.status, 'not_run');
  assert.equal(verification.levels.execution.ok, false);
  assert.equal(verification.levels.execution.proven, false);
  assert.equal(verification.ready, true);
  assert.equal(verification.fullyVerified, false);
  assert.equal(verification.resume, null);

  const verify = await call(base, '/api/env/verify', { feature: 'interpolate' }, headers);
  assert.equal(verify.status, 200);
  assert.equal(verify.body.ready, true);
  assert.equal(verify.body.levels.execution.status, 'not_run');
  assert.equal(verify.body.fullyVerified, false);
  assert.equal((await call(base, '/api/env/job?jobId=missing', undefined, headers)).status, 404);
});

test('E09 (server): environment jobs are visible only to the workspace that started them', async t => {
  const fx = await makeEnvFixture(t);
  const catalog = [catalogEntry({ target: fx.modelPath })];
  const downloads = [];
  const { base } = await bootServer(t, fx, { envCatalog: catalog, download: mockDownloader(downloads, { delayMs: 150 }) });

  const wsA = await mkdtemp(join(tmpdir(), 'mvw-envjob-a-'));
  const wsB = await mkdtemp(join(tmpdir(), 'mvw-envjob-b-'));
  t.after(async () => { await rm(wsA, { recursive: true, force: true }); await rm(wsB, { recursive: true, force: true }); });
  const projectA = await writeValidProject(join(wsA, 'alpha'), 'envjob-alpha');
  const projectA2 = await writeValidProject(join(wsA, 'alpha-next'), 'envjob-alpha-next');
  const projectB = await writeValidProject(join(wsB, 'beta'), 'envjob-beta');
  const headersA = wsHeaders(wsA);
  const headersB = wsHeaders(wsB);
  assert.equal((await call(base, '/api/settings', { projectDir: projectA }, headersA)).status, 200);
  assert.equal((await call(base, '/api/settings', { projectDir: projectB }, headersB)).status, 200);
  const stateB = await readFile(join(projectB, 'ledger', 'state.json'), 'utf8');
  const stateA = await readFile(join(projectA, 'ledger', 'state.json'), 'utf8');

  const planned = await call(base, '/api/env/plan', { feature: 'interpolate', scope: 'project' }, headersA);
  assert.equal(planned.status, 200);
  const plan = planned.body.plan;
  assert.equal(plan.scope, 'project');
  assert.equal(plan.projectDir, projectA);
  const item = plan.items.find(entry => entry.id === 'interpolate.rife-weights');
  const approved = await call(base, '/api/env/approve', { planId: plan.planId, planHash: plan.planHash, itemIds: [item.id] }, headersA);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.approval.projectDir, projectA);

  // A project-scoped plan generated for one project cannot be approved after switching to another project.
  const switchedPlan = await call(base, '/api/env/plan', { feature: 'interpolate', scope: 'project' }, headersA);
  assert.equal(switchedPlan.status, 200);
  assert.equal((await call(base, '/api/settings', { projectDir: projectA2 }, headersA)).status, 200);
  const mismatchedApproval = await call(base, '/api/env/approve', { planId: switchedPlan.body.plan.planId, planHash: switchedPlan.body.plan.planHash, itemIds: [item.id] }, headersA);
  assert.equal(mismatchedApproval.status, 409);
  assert.equal(mismatchedApproval.body.error.code, 'APPROVAL_SCOPE_MISMATCH');

  const request = { planId: plan.planId, approvalId: approved.body.approval.approvalId };
  for (const headers of [headersA, headersB]) {
    const rejected = await call(base, '/api/env/install', request, headers);
    assert.equal(rejected.body.error.code, 'APPROVAL_SCOPE_MISMATCH');
  }
  assert.equal(downloads.length, 0);
  assert.equal((await call(base, '/api/settings', { projectDir: projectA }, headersA)).status, 200);
  const started = await call(base, '/api/env/install', { planId: plan.planId, approvalId: approved.body.approval.approvalId, feature: 'interpolate' }, headersA);
  assert.equal(started.status, 202);
  const jobId = started.body.job.id;
  assert.equal(started.body.job.workspace, wsA.toLowerCase());
  assert.equal(started.body.job.projectDir, projectA);

  // Another workspace can neither read the job by id nor see it in its own job list.
  const foreign = await call(base, '/api/env/job?jobId=' + encodeURIComponent(jobId), undefined, headersB);
  assert.equal(foreign.status, 409);
  assert.equal(foreign.body.error.code, 'WORKSPACE_CHANGED');
  const listB = await call(base, '/api/env/job', undefined, headersB);
  assert.equal(listB.status, 200);
  assert.equal(listB.body, null);
  const own = await call(base, '/api/env/job?jobId=' + encodeURIComponent(jobId), undefined, headersA);
  assert.equal(own.status, 200);
  assert.equal(own.body.projectDir, projectA);

  const job = await waitForEnvJob(base, jobId, headersA);
  assert.equal(job.status, 'finished', JSON.stringify(job.error));
  assert.equal(job.projectDir, projectA);
  assert.equal(job.result.verification.resume.projectDir, projectA);
  assert.equal(downloads.length, 1);
  assert.equal(await readFile(join(projectA, 'ledger', 'state.json'), 'utf8'), stateA);
  assert.equal(await readFile(join(projectB, 'ledger', 'state.json'), 'utf8'), stateB);
  assert.deepEqual((await readdir(projectB)).sort(), ['ledger', 'project.yaml']);
  assert.equal((await call(base, '/api/env/job', undefined, headersB)).body, null);
});

test('E11 (server): reports, exports and logs redact credentials, headers and keyed URLs', async t => {
  const fx = await makeEnvFixture(t, { secret: true });
  const { base } = await bootServer(t, fx);
  const headers = wsHeaders('ephemeral:env-e11');
  await appendEnvironmentLog(fx.dataDir, {
    event: 'test-redaction',
    message: 'failed with ' + SECRET + ' and Authorization: Bearer abc.def.ghi',
    url: 'https://example.invalid/file?api_key=' + SECRET + '&token=other-secret-value',
  }, fx.env);

  const report = await call(base, '/api/env/report', undefined, headers);
  assert.equal(report.status, 200);
  const exportResponse = await call(base, '/api/env/report?export=1', undefined, headers);
  assert.equal(exportResponse.status, 200);
  assert.ok(exportResponse.body.report);
  assert.ok(Array.isArray(exportResponse.body.logs));
  assert.ok(exportResponse.body.exportedAt);
  const logs = await call(base, '/api/env/logs', undefined, headers);
  assert.equal(logs.status, 200);
  assert.ok(logs.body.logs.some(entry => entry.event === 'test-redaction'));

  // Credential status is reported as configured without the value.
  const cloud = report.body.features.find(item => item.id === 'minimax_cloud');
  assert.ok(cloud);
  assert.equal(cloud.checks.some(item => JSON.stringify(item).includes(SECRET)), false);

  for (const response of [report, exportResponse, logs]) {
    assert.equal(response.text.includes(SECRET), false, 'secret leaked in ' + response.text.slice(0, 200));
    assert.equal(response.text.includes('abc.def.ghi'), false);
    assert.equal(response.text.includes('other-secret-value'), false);
  }
  assert.match(JSON.stringify(logs.body.logs), /\*\*\*|\[redacted\]/);
  assert.match(logs.body.logs.find(entry => entry.event === 'test-redaction').message, /\*\*\*|\[redacted\]/);
  const rawReport = JSON.stringify(report.body);
  assert.equal(rawReport.includes(fx.env.MINIMAX_API_KEY), false);

  // Exported reports never include the secret even when logs are attached.
  const exportBody = JSON.stringify(exportResponse.body);
  assert.equal(exportBody.includes(SECRET), false);
  assert.equal(exportBody.includes('api_key=' + SECRET), false);
});

test('E12 (server): project-scoped install resumes the original project without new requests or paid calls', async t => {
  const fx = await makeEnvFixture(t);
  const catalog = [catalogEntry({ target: fx.modelPath })];
  const downloads = [];
  let dryRunCalls = 0;
  const dryRunAdapter = async () => { dryRunCalls += 1; return { ok: true }; };
  const { base } = await bootServer(t, fx, { envCatalog: catalog, download: mockDownloader(downloads), dryRunAdapter });

  const ws = await mkdtemp(join(tmpdir(), 'mvw-envresume-'));
  t.after(() => rm(ws, { recursive: true, force: true }));
  const project = await writeValidProject(join(ws, 'film'), 'envresume-film', 'references_author');
  const stateBefore = await readFile(join(project, 'ledger', 'state.json'), 'utf8');
  const filesBefore = (await readdir(project)).sort();
  const headers = wsHeaders(ws);
  assert.equal((await call(base, '/api/settings', { projectDir: project }, headers)).status, 200);
  const settingsBefore = await call(base, '/api/settings', undefined, headers);
  assert.equal(settingsBefore.body.projectDir, project);
  const epochBefore = settingsBefore.body.resolution.epoch;

  const planned = await call(base, '/api/env/plan', { feature: 'interpolate', scope: 'project' }, headers);
  assert.equal(planned.status, 200);
  const plan = planned.body.plan;
  assert.equal(plan.projectDir, project);
  const item = plan.items.find(entry => entry.id === 'interpolate.rife-weights');
  assert.ok(item);
  const other = plan.items.find(entry => entry.id !== item.id);
  assert.ok(other);

  const approved = await call(base, '/api/env/approve', { planId: plan.planId, planHash: plan.planHash, itemIds: [item.id], scope: 'project' }, headers);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.approval.scope, 'project');
  assert.equal(approved.body.approval.projectDir, project);

  const started = await call(base, '/api/env/install', { planId: plan.planId, approvalId: approved.body.approval.approvalId, feature: 'interpolate' }, headers);
  assert.equal(started.status, 202);
  const job = await waitForEnvJob(base, started.body.job.id, headers);
  assert.equal(job.status, 'finished', JSON.stringify(job.error));
  assert.equal(job.result.results.find(entry => entry.itemId === item.id).status, 'completed');
  assert.ok(job.result.results.filter(entry => entry.itemId !== item.id).every(entry => entry.status === 'not_approved'));

  const verification = job.result.verification;
  assert.equal(verification.feature, 'interpolate');
  assert.equal(verification.ready, true);
  assert.equal(verification.fullyVerified, false);
  assert.equal(verification.levels.execution.status, 'not_run');
  assert.equal(verification.resume.projectDir, project);
  assert.equal(verification.resume.feature, 'interpolate');
  assert.equal(verification.resume.returnTo, 'interpolate');
  assert.equal(verification.resume.ready, true);
  assert.equal(verification.resume.requiresNewRequest, false);
  assert.equal(verification.resume.autoRequested, false);
  assert.equal(verification.resume.autoEnabledOtherEnhancements, false);
  assert.equal(verification.resume.paidCalls, 0);
  assert.match(verification.resume.note, /环境已就绪/);

  // Verification over HTTP keeps execution separate and dry-run is not proof of model readiness.
  const verify = await call(base, '/api/env/verify', { feature: 'interpolate' }, headers);
  assert.equal(verify.status, 200);
  assert.equal(verify.body.ready, true);
  assert.equal(verify.body.fullyVerified, false);
  assert.equal(verify.body.resume.projectDir, project);
  assert.equal(verify.body.resume.paidCalls, 0);
  assert.equal(verify.body.resume.requiresNewRequest, false);
  const dryRun = await call(base, '/api/env/verify', { feature: 'interpolate', dryRun: true }, headers);
  assert.equal(dryRun.status, 200);
  assert.equal(dryRunCalls, 1);
  assert.equal(dryRun.body.levels.execution.status, 'dry_run_passed');
  assert.equal(dryRun.body.levels.execution.ok, false);
  assert.equal(dryRun.body.levels.execution.proven, false);
  assert.equal(dryRun.body.levels.execution.dryRunOnly, true);
  assert.equal(dryRun.body.fullyVerified, false);
  assert.match(dryRun.body.levels.execution.detail, /不代表模型权重/);
  assert.equal(dryRun.body.resume.paidCalls, 0);

  const viaMcp = await callMcpTool(base, 'mvw_environment_verify', { feature: 'interpolate', projectDir: project });
  assert.equal(viaMcp.ok, true);
  assert.equal(viaMcp.resume.requiresNewRequest, false);
  assert.equal(viaMcp.resume.autoEnabledOtherEnhancements, false);
  assert.equal(viaMcp.resume.paidCalls, 0);
  assert.equal(viaMcp.levels.execution.status, 'not_run');

  // The project was not touched, no request was recorded and no other enhancement was enabled.
  assert.equal(await readFile(join(project, 'ledger', 'state.json'), 'utf8'), stateBefore);
  assert.deepEqual((await readdir(project)).sort(), filesBefore);
  const settingsAfter = await call(base, '/api/settings', undefined, headers);
  assert.equal(settingsAfter.body.projectDir, project);
  assert.equal(settingsAfter.body.resolution.epoch, epochBefore);
  assert.equal(downloads.length, 1);
  assert.ok(downloads.every(entry => entry.itemId === item.id));

  // A mismatched projectDir is refused instead of verifying another project.
  const conflict = await call(base, '/api/env/verify', { feature: 'interpolate', projectDir: join(ws, 'elsewhere') }, headers);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'PROJECT_CONFLICT');
});

async function waitForMcpEnvJob(base, jobId) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await callMcpTool(base, 'mvw_environment_job', { jobId });
    if (result.job && result.job.status !== 'running') return result.job;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return null;
}

test('E13 (server): environment install is prepared and confirmed through chat approval tools', async t => {
  const fx = await makeEnvFixture(t);
  const catalog = [catalogEntry({ target: fx.modelPath })];
  const downloads = [];
  const { base } = await bootServer(t, fx, { envCatalog: catalog, download: mockDownloader(downloads) });
  const headers = wsHeaders('ephemeral:env-chat');

  const planned = await callMcpTool(base, 'mvw_environment_plan', { feature: 'interpolate', scope: 'global' });
  assert.equal(planned.ok, true);
  const plan = planned.plan;
  const item = plan.items.find(entry => entry.id === 'interpolate.rife-weights');
  assert.ok(item, 'expected the catalog item in the plan');

  assert.equal((await callMcpTool(base, 'mvw_request_approval', { type: 'install_environment', planId: 'missing', itemIds: [item.id] })).error.code, 'PLAN_NOT_FOUND');
  assert.equal((await callMcpTool(base, 'mvw_request_approval', { type: 'install_environment', planId: plan.planId, itemIds: [] })).error.code, 'INVALID_INPUT');
  assert.equal((await callMcpTool(base, 'mvw_request_approval', { type: 'install_environment', planId: plan.planId, itemIds: ['not-in-plan'] })).error.code, 'INVALID_INPUT');
  assert.equal((await callMcpTool(base, 'mvw_request_approval', { type: 'install_environment', planId: plan.planId, planHash: 'deadbeef', itemIds: [item.id] })).error.code, 'PLAN_CHANGED');
  assert.equal(downloads.length, 0);

  const proposed = await callMcpTool(base, 'mvw_request_approval', { type: 'install_environment', planId: plan.planId, planHash: plan.planHash, itemIds: [item.id] });
  assert.equal(proposed.status, 'pending');
  assert.equal(proposed.decision.type, 'install_environment');
  assert.equal(proposed.decision.planId, plan.planId);
  assert.deepEqual(proposed.decision.itemIds, [item.id]);
  assert.match(proposed.reviewMarkdown, /环境安装确认/);
  assert.match(proposed.reviewMarkdown, /rife49/);
  assert.match(proposed.message, /ask_user/);
  assert.equal(proposed.environmentPlan.planId, plan.planId);
  const repeated = await callMcpTool(base, 'mvw_request_approval', { type: 'install_environment', planId: plan.planId, planHash: plan.planHash, itemIds: [item.id] });
  assert.equal(repeated.requestId, proposed.requestId);
  assert.equal(downloads.length, 0);
  assert.equal((await call(base, '/api/env/approvals', undefined, headers)).body.approvals.length, 0);

  const rejected = await callMcpTool(base, 'mvw_apply_approval', { requestId: proposed.requestId, response: 'reject' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(downloads.length, 0);
  assert.equal((await call(base, '/api/env/approvals', undefined, headers)).body.approvals.length, 0);

  const confirmed = await callMcpTool(base, 'mvw_request_approval', { type: 'install_environment', planId: plan.planId, planHash: plan.planHash, itemIds: [item.id], feature: 'interpolate' });
  const applied = await callMcpTool(base, 'mvw_apply_approval', { requestId: confirmed.requestId, response: 'approve' });
  assert.equal(applied.status, 'approved');
  assert.equal(applied.result.planId, plan.planId);
  assert.deepEqual(applied.result.itemIds, [item.id]);
  assert.match(applied.result.jobId, /[0-9a-f-]{36}/);
  const job = await waitForMcpEnvJob(base, applied.result.jobId);
  assert.equal(job.status, 'finished', JSON.stringify(job.error));
  assert.equal(job.result.ok, true);
  assert.equal(job.result.verification.feature, 'interpolate');
  assert.equal(downloads.length, 1);
  const viaJob = await callMcpTool(base, 'mvw_environment_job', { jobId: applied.result.jobId });
  assert.equal(viaJob.ok, true);
  assert.equal(viaJob.job.id, applied.result.jobId);
  assert.equal((await callMcpTool(base, 'mvw_environment_job', {})).job.id, applied.result.jobId);
  const approvals = await call(base, '/api/env/approvals', undefined, headers);
  assert.equal(approvals.body.approvals.length, 1);
  assert.equal(approvals.body.approvals[0].planId, plan.planId);
  assert.equal(downloads.length, 1);
  const repeatedApply = await callMcpTool(base, 'mvw_apply_approval', { requestId: confirmed.requestId, response: 'approve' });
  assert.equal(repeatedApply.error.code, 'APPROVAL_STALE');
  assert.equal(downloads.length, 1);
});
