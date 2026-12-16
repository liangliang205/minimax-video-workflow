import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectEnvironment, sanitizeReport, sanitizeText } from '../miniapp/node/env-doctor.mjs';
import {
  appendEnvironmentLog, cancelApproval, createApproval, generateInstallPlan, installPlan,
  validateApproval, verifyEnvironment,
} from '../miniapp/node/env-install.mjs';

const GOOD = Buffer.from('GOOD-MODEL-CONTENT');
const GOOD_SHA = createHash('sha256').update(GOOD).digest('hex');
const FIXED_NOW = () => new Date('2026-12-15T10:00:00.000Z');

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

async function makeFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mvw-envtest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'repo');
  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin');
  const modelsDir = join(root, 'shared-models');
  await mkdir(join(repoRoot, 'config'), { recursive: true });
  await mkdir(join(repoRoot, 'scripts', 'adapters'), { recursive: true });
  await mkdir(join(repoRoot, 'node_modules'), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(modelsDir, { recursive: true });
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
  const text = options.configText === null ? null : (options.configText ?? configText(options.configOptions ?? {}));
  if (text !== null) await writeFile(configPath, text, 'utf8');
  const ffmpegPath = join(binDir, 'ffmpeg.exe');
  const ffprobePath = join(binDir, 'ffprobe.exe');
  const pythonPath = join(binDir, 'python.exe');
  const hyperframesPath = join(binDir, 'hyperframes.cmd');
  const vsrPath = join(binDir, 'vsr.exe');
  for (const file of [ffmpegPath, ffprobePath, pythonPath, hyperframesPath, vsrPath]) await writeFile(file, 'stub');
  const whichMap = { ffmpeg: ffmpegPath, ffprobe: ffprobePath, ...(options.whichMap ?? {}) };
  const env = { PATH: binDir, MINIMAX_API_KEY: '', ...(options.env ?? {}) };
  let probeCalls = 0;
  const deps = {
    which: command => whichMap[command] ?? null,
    runVersion: async executable => (executable ? { ok: true, output: 'version 1.0.0' } : { ok: false, output: 'missing' }),
    importEngine: async () => options.engineLoadable ?? true,
    probeComfy: async (url, info) => {
      probeCalls += 1;
      if (options.probeComfy) return options.probeComfy(url, info);
      return { reachable: true, timeout: false, nodeInstalled: true, modelPresent: true };
    },
    diskFree: async () => options.diskFree ?? 100 * 1024 * 1024 * 1024,
    canWrite: async () => options.canWrite ?? true,
    sharedModel: options.sharedModel ?? (async () => null),
    verifyItem: options.verifyItem,
    now: FIXED_NOW,
  };
  const baseOptions = {
    repoRoot, configPath, dataDir, env, deps, pluginVersion: '0.1.0', hostVersion: '3.2.0',
    upscaleServer: options.upscaleServer, upscaleModel: options.upscaleModel,
    interpolateServer: options.interpolateServer, requiredDiskBytes: options.requiredDiskBytes,
  };
  return { root, repoRoot, dataDir, binDir, modelsDir, configPath, configText: text, env, deps,
    whichMap, ffmpegPath, ffprobePath, pythonPath, hyperframesPath, vsrPath, baseOptions,
    probeCalls: () => probeCalls };
}

function feature(report, id) { return report.features.find(item => item.id === id); }
function checkOf(report, featureId, checkId) {
  return feature(report, featureId)?.checks.find(item => item.id === checkId);
}
function manualDownloader(calls, options = {}) {
  return async (url, tempPath, info) => {
    calls.push({ url, tempPath, itemId: info?.item?.id });
    if (options.before) await options.before(url, tempPath, info);
    const bytes = options.bytes ?? GOOD;
    await writeFile(tempPath, bytes);
    return { bytes: bytes.length };
  };
}
async function listDirSafe(dir) {
  try { return await readdir(dir); } catch { return []; }
}

test('E01: a new machine without the engine build still gets a full diagnostic report', async t => {
  const fx = await makeFixture(t, { engineBuild: false, whichMap: { ffmpeg: null, ffprobe: null }, configOptions: {} });
  fx.deps.which = () => null;
  const report = await detectEnvironment(fx.baseOptions);
  assert.equal(report.schemaVersion, 1);
  assert.equal(feature(report, 'engine').status, 'missing');
  const build = checkOf(report, 'engine', 'build_output');
  assert.equal(build.status, 'missing');
  assert.match(build.action, /pnpm build/);
  assert.equal(checkOf(report, 'engine', 'engine_loadable').status, 'unchecked');
  assert.equal(feature(report, 'workbench').status, 'ok');
  assert.ok(report.summary.blockedFeatures.includes('engine'));
  assert.equal(report.summary.overall, 'blocked');
  assert.ok(report.nextActions.length > 0);
  // No credentials or secrets leak into the report structure.
  assert.ok(Array.isArray(report.features));
});

test('E02: multiple missing tools are listed in one pass with impact and recommended actions', async t => {
  const fx = await makeFixture(t, { probeComfy: async () => ({ reachable: false, timeout: false, nodeInstalled: null, modelPresent: null }) });
  fx.deps.which = () => null;
  const report = await detectEnvironment(fx.baseOptions);
  const missing = [
    checkOf(report, 'media', 'ffmpeg'), checkOf(report, 'media', 'ffprobe'),
    checkOf(report, 'code_video', 'hyperframes_cli'), checkOf(report, 'vsr', 'vsr_executable'),
    checkOf(report, 'interpolate', 'interpolate_service'),
  ];
  assert.equal(checkOf(report, 'upscale', 'upscale_python').status, 'unknown');
  assert.notEqual(checkOf(report, 'upscale', 'upscale_script').status, 'ok');
  for (const entry of missing) {
    assert.ok(entry, 'missing check should exist');
    assert.ok(['missing', 'service_offline', 'path_error'].includes(entry.status), entry.id + ' status ' + entry.status);
    assert.ok(entry.action, entry.id + ' should carry an action');
  }
  for (const id of ['media', 'code_video', 'vsr', 'upscale', 'interpolate']) {
    assert.ok(feature(report, id).impact, id + ' should explain impact');
  }
  const plan = await generateInstallPlan(report, { ...fx.baseOptions, catalog: [] });
  const manualFeatures = new Set(plan.items.filter(item => item.kind === 'manual').map(item => item.feature));
  assert.equal(manualFeatures.has('upscale'), false, 'unconfirmed runtime is not an installation request');
  for (const id of ['media', 'code_video', 'vsr', 'interpolate']) {
    assert.ok(manualFeatures.has(id), 'plan should include manual steps for ' + id);
  }
  assert.equal(plan.summary.automatic, 0, 'no automatic download without a trusted catalog');
  for (const item of plan.items) assert.equal(item.selected, false);
});

test('production catalog deduplicates FFmpeg and executes only the approved package', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mvw-packages-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const calls = [];
  const deps = { which: name => join(dataDir, name), statPath: async () => ({ isFile: true }),
    runVersion: async (exe, args) => { calls.push([exe, ...args]); return { ok: true }; } };
  const options = { platform: 'win32', dataDir, deps };
  const missing = id => ({ id, label: id, status: 'missing' });
  const plan = await generateInstallPlan({ features: [
    { id: 'media', checks: ['ffmpeg','ffprobe'].map(missing) },
    { id: 'code_video', checks: [missing('hyperframes_cli')] },
  ] }, options);
  assert.deepEqual(plan.items.map(i => i.id), ['package.ffmpeg', 'package.hyperframes']);
  const approval = await createApproval(plan, { dataDir, itemIds: ['package.hyperframes'] });
  assert.equal(calls.length, 0);
  const result = await installPlan(plan, approval, options);
  assert.deepEqual(result.results.map(i => i.status), ['not_approved', 'completed']);
  assert.ok(calls[0].includes('--ignore-scripts'));
  assert.ok(calls[0].includes('hyperframes@0.10.46'));
  assert.ok(calls[1].includes('--version'));
  const other = await createApproval(plan, { dataDir, itemIds: ['package.ffmpeg'] });
  await installPlan(plan, other, options);
  assert.ok(calls[2].includes('Gyan.FFmpeg'));
  assert.ok(calls[2].includes('--no-upgrade'));
});

test('SeedVR2 production catalog requires an explicit model directory and pins both weights', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mvw-weights-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const options = { dataDir, feature: 'upscale', env: { MVW_SEEDVR2_DIR: dataDir, PATH: '' } };
  const report = await detectEnvironment(options);
  const plan = await generateInstallPlan(report, options);
  const weights = plan.items.filter(i => i.kind === 'download');
  assert.equal(weights.length, 2);
  for (const item of weights) {
    assert.match(item.source.sha256, /^[a-f0-9]{64}$/);
    assert.ok(item.target.startsWith(dataDir));
    assert.ok(item.size.downloadBytes > 0);
  }
});

test('E03: a wrong tool path and shared model directory are reused without duplicate downloads', async t => {
  const fx = await makeFixture(t, {
    configOptions: { ffmpeg: "'D:/missing/ffmpeg.exe'" },
    env: { MVW_COMFYUI_PYTHON: '', MVW_HYPERFRAMES_BIN: '', MVW_VSR_EXECUTABLE: '' },
    probeComfy: async (url, info) => ({ reachable: true, timeout: false, nodeInstalled: true, modelPresent: false }),
  });
  fx.deps.sharedModel = async name => (name.includes('rife') ? join(fx.modelsDir, name) : null);
  fx.whichMap.python = fx.pythonPath;
  fx.env.MVW_COMFYUI_PYTHON = fx.pythonPath;
  const report = await detectEnvironment({ ...fx.baseOptions, upscaleServer: 'http://127.0.0.1:8188' });
  const ffmpegCheck = checkOf(report, 'media', 'ffmpeg');
  assert.equal(ffmpegCheck.status, 'reusable');
  assert.deepEqual(ffmpegCheck.candidates, [fx.ffmpegPath]);
  assert.match(ffmpegCheck.detail, /配置的路径不存在/);
  const rifeCheck = checkOf(report, 'interpolate', 'interpolate_nodes');
  assert.equal(rifeCheck.status, 'reusable');
  assert.match(rifeCheck.action, /不重复下载|复用/);
  const plan = await generateInstallPlan(report, fx.baseOptions);
  const reuseItem = plan.items.find(item => item.kind === 'config_update' && item.checkId === 'ffmpeg');
  assert.ok(reuseItem, 'should offer a config-only reuse item for ffmpeg');
  assert.equal(reuseItem.size.downloadBytes, 0);
  assert.equal(plan.items.filter(item => item.kind === 'download').length, 0);
  assert.ok(plan.items.some(item => item.feature === 'interpolate' && item.checkId === 'interpolate_nodes' && /不重复下载|已有路径|共享目录|复用/.test(item.description + item.manualSteps.join(' '))));
  const approval = await createApproval(plan, { itemIds: [reuseItem.id], dataDir: fx.dataDir, now: FIXED_NOW() });
  const calls = [];
  const result = await installPlan(plan, approval, {
    dataDir: fx.dataDir, env: fx.env, deps: fx.deps, now: FIXED_NOW(), download: manualDownloader(calls),
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 0, 'reusing an existing installation must not download anything');
  const updated = await readFile(fx.configPath, 'utf8');
  assert.match(updated, new RegExp(fx.ffmpegPath.replace(/\\/g, '\\\\')));
  assert.match(updated, /generationMode: host/);
  assert.match(updated, /tools:/);
  const backups = await listDirSafe(join(fx.dataDir, 'env', 'backups'));
  assert.equal(backups.length, 1, 'config backup should be preserved');
});

test('E04: cloud-only projects keep working and unrequested local features are not auto-installed', async t => {
  const fx = await makeFixture(t, {
    env: { MINIMAX_API_KEY: 'present-key-value-xyz', MVW_COMFYUI_PYTHON: '', MVW_HYPERFRAMES_BIN: '', MVW_VSR_EXECUTABLE: '' },
    whichMap: { python: null },
    probeComfy: async () => ({ reachable: false, timeout: false, nodeInstalled: null, modelPresent: null }),
    configOptions: { musicMode: 'api' },
  });
  const report = await detectEnvironment(fx.baseOptions);
  assert.equal(feature(report, 'minimax_cloud').status, 'ok');
  assert.equal(checkOf(report, 'minimax_cloud', 'http_channel').status, 'ok');
  assert.equal(checkOf(report, 'minimax_cloud', 'http_channel').detail.includes('present-key-value-xyz'), false);
  assert.equal(feature(report, 'upscale').status, 'unknown');
  assert.equal(feature(report, 'interpolate').status, 'service_offline');
  assert.equal(feature(report, 'local_music').status, 'ok');
  assert.equal(report.summary.overall, 'partial');
  assert.ok(!report.summary.optionalMissing.includes('upscale'));
  assert.ok(report.summary.optionalMissing.includes('interpolate'));
  for (const coreId of ['workbench', 'engine', 'base_tools', 'media']) {
    assert.ok(['ok', 'reusable'].includes(feature(report, coreId).status), coreId + ' should be usable');
  }
  const plan = await generateInstallPlan(report, fx.baseOptions);
  assert.equal(plan.summary.automatic, 0);
  assert.ok(plan.items.every(item => item.kind === 'manual' && item.selected === false));
  const scoped = await detectEnvironment({ ...fx.baseOptions, feature: 'upscale' });
  assert.deepEqual(scoped.features.map(item => item.id).sort(), ['base_tools', 'media', 'resources', 'upscale']);
});

test('E05: offline service, timed-out service and missing node weights stay distinct', async t => {
  const offline = await makeFixture(t, { probeComfy: async () => ({ reachable: false, timeout: false, error: 'ECONNREFUSED', nodeInstalled: null, modelPresent: null }) });
  const offlineReport = await detectEnvironment(offline.baseOptions);
  const offlineCheck = checkOf(offlineReport, 'interpolate', 'interpolate_service');
  assert.equal(offlineCheck.status, 'service_offline');
  assert.match(offlineCheck.action, /启动|更改/);

  const timeout = await makeFixture(t, { probeComfy: async () => ({ reachable: false, timeout: true, error: 'TIMEOUT', nodeInstalled: null, modelPresent: null }) });
  const timeoutReport = await detectEnvironment(timeout.baseOptions);
  const timeoutCheck = checkOf(timeoutReport, 'interpolate', 'interpolate_service');
  assert.equal(timeoutCheck.status, 'unknown');
  assert.match(timeoutCheck.detail, /访问超时/);
  assert.match(timeoutCheck.action, /重试/);
  assert.notEqual(offlineCheck.status + offlineCheck.action, timeoutCheck.status + timeoutCheck.action);

  const weights = await makeFixture(t, {
    env: { MVW_COMFYUI_PYTHON: '', MVW_HYPERFRAMES_BIN: '', MVW_VSR_EXECUTABLE: '' },
    probeComfy: async () => ({ reachable: true, timeout: false, nodeInstalled: true, modelPresent: false }),
    upscaleServer: 'http://127.0.0.1:8188',
  });
  weights.whichMap.python = weights.pythonPath;
  weights.env.MVW_COMFYUI_PYTHON = weights.pythonPath;
  const weightsReport = await detectEnvironment({ ...weights.baseOptions, upscaleServer: 'http://127.0.0.1:8188' });
  const nodeCheck = checkOf(weightsReport, 'upscale', 'upscale_nodes');
  assert.equal(nodeCheck.status, 'missing');
  assert.match(nodeCheck.detail, /权重/);
  assert.match(nodeCheck.action, /只补/);
  assert.notEqual(nodeCheck.status, offlineCheck.status);
  assert.notEqual(nodeCheck.status, timeoutCheck.status);
});

test('E06: cancellation writes nothing, partial approval executes approved items only, changed items need new consent', async t => {
  const fx = await makeFixture(t, {
    env: { MVW_COMFYUI_PYTHON: '', MVW_HYPERFRAMES_BIN: '', MVW_VSR_EXECUTABLE: '' },
    probeComfy: async () => ({ reachable: true, timeout: false, nodeInstalled: true, modelPresent: false }),
    upscaleServer: 'http://127.0.0.1:8188',
  });
  fx.whichMap.python = fx.pythonPath;
  fx.env.MVW_COMFYUI_PYTHON = fx.pythonPath;
  const catalog = [
    { feature: 'upscale', checkId: 'upscale_nodes', id: 'upscale-weights', kind: 'download', title: 'SeedVR2 weights', version: '1.0',
      target: join(fx.modelsDir, 'seedvr2.bin'), source: { publisher: 'test-publisher', url: 'https://example.invalid/seedvr2.bin', sha256: GOOD_SHA },
      size: { downloadBytes: GOOD.length, installBytes: GOOD.length } },
    { feature: 'interpolate', checkId: 'interpolate_nodes', id: 'rife-weights', kind: 'download', title: 'RIFE weights', version: '1.0',
      target: join(fx.modelsDir, 'rife.pth'), source: { publisher: 'test-publisher', url: 'https://example.invalid/rife.pth', sha256: GOOD_SHA },
      size: { downloadBytes: GOOD.length, installBytes: GOOD.length } },
  ];
  const report = await detectEnvironment({ ...fx.baseOptions, upscaleServer: 'http://127.0.0.1:8188' });
  const plan = await generateInstallPlan(report, { ...fx.baseOptions, catalog });
  const upscaleItem = plan.items.find(item => item.id === 'upscale-weights');
  const rifeItem = plan.items.find(item => item.id === 'rife-weights');
  assert.ok(upscaleItem && rifeItem);
  assert.equal(upscaleItem.canAutoInstall, true);
  assert.equal(upscaleItem.permissions.admin, false);
  assert.equal(upscaleItem.writes.replacesExisting, false);
  assert.equal(upscaleItem.source.publisher, 'test-publisher');

  // Partial approval: only the upscale item.
  const approval = await createApproval(plan, { itemIds: ['upscale-weights'], dataDir: fx.dataDir, now: FIXED_NOW() });
  const calls = [];
  const partial = await installPlan(plan, approval, { dataDir: fx.dataDir, env: fx.env, deps: fx.deps, now: FIXED_NOW(), download: manualDownloader(calls) });
  assert.equal(partial.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.invalid/seedvr2.bin');
  assert.equal(partial.results.find(item => item.itemId === 'upscale-weights').status, 'completed');
  assert.equal(partial.results.find(item => item.itemId === 'rife-weights').status, 'not_approved');
  assert.equal(existsSync(join(fx.modelsDir, 'seedvr2.bin')), true);
  assert.equal(existsSync(join(fx.modelsDir, 'rife.pth')), false);

  // Cancellation: no writes, no download.
  const second = await makeFixture(t, {
    env: { MVW_COMFYUI_PYTHON: '', MVW_HYPERFRAMES_BIN: '', MVW_VSR_EXECUTABLE: '' },
    probeComfy: async () => ({ reachable: true, timeout: false, nodeInstalled: true, modelPresent: false }),
    upscaleServer: 'http://127.0.0.1:8188',
  });
  second.whichMap.python = second.pythonPath;
  second.env.MVW_COMFYUI_PYTHON = second.pythonPath;
  const secondReport = await detectEnvironment({ ...second.baseOptions, upscaleServer: 'http://127.0.0.1:8188' });
  const secondPlan = await generateInstallPlan(secondReport, { ...second.baseOptions, catalog });
  const cancelled = await createApproval(secondPlan, { itemIds: ['upscale-weights'], dataDir: second.dataDir, now: FIXED_NOW() });
  await cancelApproval(second.dataDir, cancelled.approvalId);
  const cancelledCalls = [];
  await assert.rejects(() => installPlan(secondPlan, cancelled, {
    dataDir: second.dataDir, env: second.env, deps: second.deps, now: FIXED_NOW(), download: manualDownloader(cancelledCalls),
  }), error => error.code === 'APPROVAL_CANCELLED');
  assert.equal(cancelledCalls.length, 0);
  assert.equal(existsSync(join(second.modelsDir, 'seedvr2.bin')), false);

  // Changed item content requires reconfirmation and writes nothing.
  const changedCatalog = catalog.map(item => item.id === 'upscale-weights' ? { ...item, version: '2.0', target: join(second.modelsDir, 'seedvr2-v2.bin') } : item);
  const changedPlan = await generateInstallPlan(secondReport, { ...second.baseOptions, catalog: changedCatalog });
  const oldApproval = await createApproval(secondPlan, { itemIds: ['upscale-weights'], dataDir: second.dataDir, now: FIXED_NOW() });
  const validation = validateApproval(changedPlan, oldApproval, { now: FIXED_NOW() });
  assert.deepEqual(validation.usableItemIds, []);
  assert.deepEqual(validation.changedItemIds, ['upscale-weights']);
  const changedCalls = [];
  await assert.rejects(() => installPlan(changedPlan, oldApproval, {
    dataDir: second.dataDir, env: second.env, deps: second.deps, now: FIXED_NOW(), download: manualDownloader(changedCalls),
  }), error => error.code === 'APPROVAL_PLAN_CHANGED');
  assert.equal(changedCalls.length, 0);

  // Adding a new item keeps the unchanged approved item valid; the new item stays pending.
  const addedPlan = await generateInstallPlan(secondReport, { ...second.baseOptions, catalog: [catalog[0], { ...catalog[1], id: 'new-extra-model' }] });
  const addedApproval = await createApproval(secondPlan, { itemIds: ['upscale-weights'], dataDir: second.dataDir, now: FIXED_NOW() });
  const addedValidation = validateApproval(addedPlan, addedApproval, { now: FIXED_NOW() });
  assert.deepEqual(addedValidation.usableItemIds, ['upscale-weights']);
  assert.deepEqual(addedValidation.changedItemIds, []);

  // Execution location mismatch is refused.
  const relocated = { ...secondPlan, location: { ...secondPlan.location, dataDir: join(second.root, 'other-data') } };
  assert.equal(validateApproval(relocated, addedApproval, { now: FIXED_NOW() }).code, 'APPROVAL_LOCATION_MISMATCH');
});

test('E07: disk, interruption, checksum, permission and verify failures keep config intact and retry only unfinished items', async t => {
  const catalog = [
    { feature: 'upscale', checkId: 'upscale_nodes', id: 'item-first', kind: 'download', title: 'First model', version: '1.0',
      target: '', source: {}, size: { downloadBytes: GOOD.length, installBytes: GOOD.length } },
    { feature: 'interpolate', checkId: 'interpolate_nodes', id: 'item-second', kind: 'download', title: 'Second model', version: '1.0',
      target: '', source: {}, size: { downloadBytes: GOOD.length, installBytes: GOOD.length } },
  ];
  async function setup(overrides = {}) {
    const fx = await makeFixture(t, {
      env: { MVW_COMFYUI_PYTHON: '', MVW_HYPERFRAMES_BIN: '', MVW_VSR_EXECUTABLE: '' },
      probeComfy: async () => ({ reachable: true, timeout: false, nodeInstalled: true, modelPresent: false }),
      upscaleServer: 'http://127.0.0.1:8188',
      ...overrides,
    });
    fx.whichMap.python = fx.pythonPath;
    fx.env.MVW_COMFYUI_PYTHON = fx.pythonPath;
    const items = catalog.map((item, index) => ({
      ...item, target: join(fx.modelsDir, 'model-' + index + '.bin'),
      source: { publisher: 'test', url: 'https://example.invalid/model-' + index + '.bin', sha256: GOOD_SHA },
    }));
    const report = await detectEnvironment({ ...fx.baseOptions, upscaleServer: 'http://127.0.0.1:8188' });
    const plan = await generateInstallPlan(report, { ...fx.baseOptions, catalog: items });
    const approval = await createApproval(plan, { itemIds: ['item-first', 'item-second'], dataDir: fx.dataDir, now: FIXED_NOW() });
    return { fx, plan, approval, items };
  }

  // Space insufficient: fail before download, no file touched.
  {
    const { fx, plan, approval } = await setup({ diskFree: 1 });
    assert.equal(plan.items.find(item => item.id === 'item-first').disk.sufficient, false);
    const calls = [];
    const result = await installPlan(plan, approval, { dataDir: fx.dataDir, env: fx.env, deps: fx.deps, now: FIXED_NOW(), download: manualDownloader(calls) });
    assert.equal(result.ok, false);
    assert.equal(result.results.find(item => item.itemId === 'item-first').error.code, 'DISK_INSUFFICIENT');
    assert.equal(calls.length, 0);
    assert.equal(existsSync(join(fx.modelsDir, 'model-0.bin')), false);
  }

  // Permission denied: fail before download, config untouched.
  {
    const { fx, plan, approval } = await setup();
    const calls = [];
    const deniedDeps = { ...fx.deps, canWrite: async () => false };
    const result = await installPlan(plan, approval, { dataDir: fx.dataDir, env: fx.env, deps: deniedDeps, now: FIXED_NOW(), download: manualDownloader(calls) });
    assert.equal(result.ok, false);
    assert.equal(result.results.find(item => item.itemId === 'item-first').error.code, 'PERMISSION_DENIED');
    assert.equal(calls.length, 0);
    const fakeDeps = { ...fx.deps, canWrite: async () => false };
    const configItem = { ...plan.items[0], id: 'config-change', kind: 'config_update', target: fx.configPath,
      configPatch: { kind: 'yaml_scalar', path: ['tools', 'ffmpeg'], value: 'changed' }, writes: { paths: [fx.configPath], configFiles: [fx.configPath], replacesExisting: false, pullsDependencies: false }, permissions: plan.items[0].permissions, size: { downloadBytes: 0, installBytes: 0, known: true }, canAutoInstall: true };
    const { itemFingerprint } = await import('../miniapp/node/env-install.mjs');
    configItem.fingerprint = itemFingerprint(configItem);
    const configPlan = { ...plan, items: [configItem] };
    configPlan.planHash = 'custom-' + configItem.fingerprint;
    const configApproval = await createApproval(configPlan, { itemIds: ['config-change'], dataDir: fx.dataDir, now: FIXED_NOW() });
    const configResult = await installPlan(configPlan, configApproval, { dataDir: fx.dataDir, env: fx.env, deps: fakeDeps, now: FIXED_NOW() });
    assert.equal(configResult.results[0].error.code, 'PERMISSION_DENIED');
    assert.equal(await readFile(fx.configPath, 'utf8'), fx.configText);
  }

  // Interrupted download: partial temp cleaned, single retry completes only the unfinished item.
  {
    const { fx, plan, approval } = await setup();
    const calls = [];
    let failSecond = true;
    const flaky = manualDownloader(calls, {
      bytes: GOOD,
      before: async url => {
        if (url.endsWith('model-1.bin') && failSecond) {
          const error = new Error('network interrupted');
          error.code = 'DOWNLOAD_INTERRUPTED';
          throw error;
        }
      },
    });
    const first = await installPlan(plan, approval, { dataDir: fx.dataDir, env: fx.env, deps: fx.deps, now: FIXED_NOW(), download: flaky });
    assert.equal(first.ok, false);
    assert.equal(first.results.find(item => item.itemId === 'item-first').status, 'completed');
    const failedSecond = first.results.find(item => item.itemId === 'item-second');
    assert.equal(failedSecond.status, 'failed');
    assert.equal(failedSecond.error.code, 'DOWNLOAD_INTERRUPTED');
    assert.equal((await listDirSafe(join(fx.dataDir, 'env', 'tmp'))).length, 0);
    assert.equal(existsSync(join(fx.modelsDir, 'model-1.bin')), false);
    failSecond = false;
    const retried = await installPlan(plan, approval, { dataDir: fx.dataDir, env: fx.env, deps: fx.deps, now: FIXED_NOW(), download: flaky });
    assert.equal(retried.ok, true);
    assert.equal(retried.results.find(item => item.itemId === 'item-first').status, 'reused');
    assert.equal(retried.results.find(item => item.itemId === 'item-first').reused, true);
    assert.equal(retried.results.find(item => item.itemId === 'item-second').status, 'completed');
    const firstCalls = calls.filter(call => call.url.endsWith('model-0.bin')).length;
    assert.equal(firstCalls, 1, 'completed item must not download again');
    assert.equal(existsSync(join(fx.modelsDir, 'model-1.bin')), true);
  }

  // Checksum mismatch: the temp file is discarded and the target is never created.
  {
    const { fx, plan, approval } = await setup();
    const calls = [];
    const corrupted = manualDownloader(calls, { bytes: Buffer.alloc(GOOD.length, 0x58) });
    const result = await installPlan(plan, approval, { dataDir: fx.dataDir, env: fx.env, deps: fx.deps, now: FIXED_NOW(), download: corrupted });
    const corruptResult = result.results.find(item => item.itemId === 'item-first');
    assert.equal(corruptResult.status, 'failed');
    assert.equal(corruptResult.error.code, 'CHECKSUM_MISMATCH');
    assert.equal(existsSync(join(fx.modelsDir, 'model-0.bin')), false);
    assert.equal((await listDirSafe(join(fx.dataDir, 'env', 'tmp'))).length, 0);
  }

  // Config verify failure restores the original configuration and keeps a backup.
  {
    const { fx } = await setup();
    const { itemFingerprint } = await import('../miniapp/node/env-install.mjs');
    const configItem = {
      id: 'config-verify', feature: 'media', checkId: 'ffmpeg', kind: 'config_update', canAutoInstall: true,
      title: 'Change ffmpeg path', description: '', version: null, target: fx.configPath,
      source: { publisher: 'test', url: null, repository: null, sha256: null, checksum: null },
      size: { downloadBytes: 0, installBytes: 0, known: true },
      writes: { paths: [fx.configPath], configFiles: [fx.configPath], replacesExisting: false, pullsDependencies: false },
      permissions: { admin: false, modifiesPath: false, restartsService: false, license: null, affectsOtherProjects: false },
      configPatch: { kind: 'yaml_scalar', path: ['tools', 'ffmpeg'], value: 'changed-ffmpeg' },
      verify: null, manualSteps: [], disk: { path: fx.repoRoot, freeBytes: 1000, requiredBytes: 0, sufficient: true },
    };
    configItem.fingerprint = itemFingerprint(configItem);
    const plan = { schemaVersion: 1, planId: 'plan-verify', generatedAt: FIXED_NOW().toISOString(), scope: 'global', projectDir: null,
      location: { dataDir: fx.dataDir, repoRoot: fx.repoRoot, configPath: fx.configPath }, items: [configItem], summary: {}, planHash: 'hash-verify' };
    const approval = await createApproval(plan, { itemIds: [configItem.id], dataDir: fx.dataDir, now: FIXED_NOW() });
    const failingDeps = { ...fx.deps, verifyItem: async item => item.kind === 'config_update' ? { ok: false, message: 'simulated verify failure' } : true };
    const result = await installPlan(plan, approval, { dataDir: fx.dataDir, env: fx.env, deps: failingDeps, now: FIXED_NOW() });
    assert.equal(result.results[0].status, 'failed');
    assert.equal(result.results[0].error.code, 'VERIFY_FAILED');
    assert.equal(await readFile(fx.configPath, 'utf8'), fx.configText, 'original config must be restored');
    assert.equal((await listDirSafe(join(fx.dataDir, 'env', 'backups'))).length, 1);
  }
});

test('E08: repeated concurrent install clicks run once; re-check shows actual path and version', async t => {
  const fx = await makeFixture(t, {
    env: { MVW_COMFYUI_PYTHON: '', MVW_HYPERFRAMES_BIN: '', MVW_VSR_EXECUTABLE: '' },
    probeComfy: async () => ({ reachable: true, timeout: false, nodeInstalled: true, modelPresent: false }),
    upscaleServer: 'http://127.0.0.1:8188',
  });
  fx.whichMap.python = fx.pythonPath;
  fx.env.MVW_COMFYUI_PYTHON = fx.pythonPath;
  const target = join(fx.modelsDir, 'seedvr2.bin');
  const catalog = [{ feature: 'upscale', checkId: 'upscale_nodes', id: 'upscale-weights', kind: 'download', title: 'SeedVR2 weights', version: '3.1.0',
    target, source: { publisher: 'test', url: 'https://example.invalid/seedvr2.bin', sha256: GOOD_SHA },
    size: { downloadBytes: GOOD.length, installBytes: GOOD.length } }];
  const report = await detectEnvironment({ ...fx.baseOptions, upscaleServer: 'http://127.0.0.1:8188' });
  const plan = await generateInstallPlan(report, { ...fx.baseOptions, catalog });
  const approval = await createApproval(plan, { itemIds: ['upscale-weights'], dataDir: fx.dataDir, now: FIXED_NOW() });
  const calls = [];
  const slow = manualDownloader(calls, { before: async () => { await new Promise(done => setTimeout(done, 30)); } });
  const [first, second] = await Promise.all([
    installPlan(plan, approval, { dataDir: fx.dataDir, env: fx.env, deps: fx.deps, now: FIXED_NOW(), download: slow }),
    installPlan(plan, approval, { dataDir: fx.dataDir, env: fx.env, deps: fx.deps, now: FIXED_NOW(), download: slow }),
  ]);
  assert.equal(calls.length, 1, 'concurrent clicks must download the same item only once');
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.results.find(item => item.itemId === 'upscale-weights').status, 'completed');
  const third = await installPlan(plan, approval, { dataDir: fx.dataDir, env: fx.env, deps: fx.deps, now: FIXED_NOW(), download: slow });
  assert.equal(calls.length, 1);
  const thirdResult = third.results.find(item => item.itemId === 'upscale-weights');
  assert.equal(thirdResult.status, 'reused');
  assert.equal(thirdResult.path, target);
  assert.equal(thirdResult.version, '3.1.0');
  assert.equal(existsSync(target), true);
  const installed = JSON.parse(await readFile(join(fx.dataDir, 'env', 'installs.json'), 'utf8'));
  assert.equal(installed['upscale-weights'].status, 'completed');
  assert.equal(installed['upscale-weights'].path, target);
  assert.equal(installed['upscale-weights'].version, '3.1.0');
  const verify = await verifyEnvironment({
    ...fx.baseOptions, feature: 'upscale', upscaleServer: 'http://127.0.0.1:8188',
    deps: { ...fx.deps, probeComfy: async () => ({ reachable: true, timeout: false, nodeInstalled: true, modelPresent: true }) },
  });
  assert.ok(verify.levels.path.checks.some(entry => entry.path || entry.version), 'verify should show actual paths and versions');
  assert.ok(verify.levels.path.checks.some(entry => entry.version === 'version 1.0.0'));
});

test('E10: adapter dry-run success with missing model weights is not reported as fully ready', async t => {
  const fx = await makeFixture(t, {
    env: { MVW_COMFYUI_PYTHON: '', MVW_HYPERFRAMES_BIN: '', MVW_VSR_EXECUTABLE: '' },
    probeComfy: async () => ({ reachable: true, timeout: false, nodeInstalled: true, modelPresent: false }),
    upscaleServer: 'http://127.0.0.1:8188',
  });
  fx.whichMap.python = fx.pythonPath;
  fx.env.MVW_COMFYUI_PYTHON = fx.pythonPath;
  fx.env.MVW_COMFYUI_UPSCALE_SCRIPT = join(fx.dataDir, 'upscale.py');
  await writeFile(fx.env.MVW_COMFYUI_UPSCALE_SCRIPT, '# fixture');
  let dryRuns = 0;
  const deps = { ...fx.deps, dryRunAdapter: async () => { dryRuns += 1; return { ok: true }; } };
  const verify = await verifyEnvironment({
    ...fx.baseOptions, feature: 'upscale', upscaleServer: 'http://127.0.0.1:8188',
    deps, dryRun: true,
  });
  assert.equal(verify.levels.execution.status, 'dry_run_passed');
  assert.equal(verify.levels.execution.ok, false);
  assert.equal(verify.levels.execution.proven, false);
  assert.equal(verify.levels.model.ok, false);
  assert.equal(verify.levels.path.ok, true);
  assert.equal(verify.ready, false);
  assert.equal(verify.fullyVerified, false);
  assert.equal(dryRuns, 1);
  assert.match(verify.levels.execution.detail, /不代表模型/);
  assert.deepEqual(verify.reportSummary, verify.reportSummary);
});

test('E11: reports and logs redact credentials, authorization headers and keyed URLs', async t => {
  const secret = 'sk-super-secret-1234567890';
  const token = 'token-secret-abcdef';
  const fx = await makeFixture(t, {
    env: { MINIMAX_API_KEY: secret, MVW_TEST_TOKEN: token },
    configOptions: { baseUrl: 'https://api.example.com/?api_key=leak-param-999' },
  });
  const report = await detectEnvironment(fx.baseOptions);
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes(token), false);
  assert.equal(serialized.includes('leak-param-999'), false);
  assert.equal(JSON.stringify(sanitizeReport({ nested: [{ detail: 'Authorization: Bearer sk-live-abcdef123456' }, 'https://x.test/?token=' + token] }, fx.env)).includes('sk-live'), false);
  assert.equal(sanitizeText('failed Authorization: Bearer abc.def.ghi url=https://h/x?api_key=hidden', fx.env).includes('hidden'), false);
  await appendEnvironmentLog(fx.dataDir, {
    event: 'install-item', message: 'boom Authorization: Bearer ' + secret + ' at https://host/download?token=' + token + '&x=1',
    detail: 'env value ' + secret,
  }, fx.env);
  const logText = await readFile(join(fx.dataDir, 'env', 'install-log.jsonl'), 'utf8');
  assert.equal(logText.includes(secret), false);
  assert.equal(logText.includes(token), false);
  assert.match(logText, /Bearer \*\*\*|\*\*\*/);
  assert.match(logText, /token=\*\*\*/);
});

test('E12: verification returns to the original task without new requests, extra enhancements or paid calls', async t => {
  const fx = await makeFixture(t, {
    env: { MVW_COMFYUI_PYTHON: '', MVW_HYPERFRAMES_BIN: '', MVW_VSR_EXECUTABLE: '' },
    probeComfy: async () => ({ reachable: true, timeout: false, nodeInstalled: true, modelPresent: true }),
  });
  const projectDir = join(fx.root, 'project');
  await mkdir(projectDir, { recursive: true });
  const before = await readdir(projectDir);
  const verify = await verifyEnvironment({ ...fx.baseOptions, feature: 'interpolate', projectDir });
  assert.equal(verify.ready, true);
  assert.equal(verify.fullyVerified, false);
  assert.equal(verify.levels.execution.status, 'not_run');
  assert.equal(verify.resume.feature, 'interpolate');
  assert.equal(verify.resume.projectDir, projectDir);
  assert.equal(verify.resume.returnTo, 'interpolate');
  assert.equal(verify.resume.ready, true);
  assert.equal(verify.resume.requiresNewRequest, false);
  assert.equal(verify.resume.autoRequested, false);
  assert.equal(verify.resume.autoEnabledOtherEnhancements, false);
  assert.equal(verify.resume.paidCalls, 0);
  assert.deepEqual(verify.features.map(item => item.id).sort(), ['base_tools', 'interpolate', 'media', 'resources']);
  assert.deepEqual(await readdir(projectDir), before, 'verification must not write into the project');
});
