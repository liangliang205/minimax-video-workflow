// Reviewable installation plans, explicit approval records, guarded execution and verification.
// Pure Node ESM shared by the workbench server, MCP helpers and the mvw CLI. No dependency on the compiled engine.
import { productionItems, runPackage } from './env-catalog.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { defaultDataDir, defaultDeps, detectEnvironment, sanitizeReport, sanitizeText } from './env-doctor.mjs';

const APPROVAL_TTL_MS = 30 * 60 * 1000;
const inflight = new Map();

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function sha256Text(text) { return createHash('sha256').update(text).digest('hex'); }

async function fileSha256(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/** Stable JSON with sorted object keys; undefined fields are omitted. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item === undefined ? null : item)).join(',') + ']';
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

/** Fingerprint of one plan item: binds version, source, target, writes and permissions. */
export function itemFingerprint(item) {
  return sha256Text(canonicalJson({
    id: item.id, kind: item.kind, feature: item.feature ?? null, checkId: item.checkId ?? null,
    title: item.title, version: item.version ?? null, target: item.target ?? null,
    source: item.source ?? null, configPatch: item.configPatch ?? null, manualSteps: item.manualSteps ?? [],
    writes: item.writes ?? null, permissions: item.permissions ?? null, size: item.size ?? null, verify: item.verify ?? null,
  })).slice(0, 32);
}

export function computePlanHash(plan) {
  return sha256Text(canonicalJson({
    schemaVersion: 1, scope: plan.scope ?? 'global', projectDir: plan.projectDir ?? null,
    location: plan.location ?? null,
    items: (plan.items ?? []).map(item => ({ id: item.id, fingerprint: itemFingerprint(item) })),
  })).slice(0, 32);
}

function normalizeLocation(location = {}) {
  return {
    dataDir: location.dataDir ? resolve(location.dataDir) : null,
    repoRoot: location.repoRoot ? resolve(location.repoRoot) : null,
    configPath: location.configPath ? resolve(location.configPath) : null,
  };
}

function sameLocation(left, right) {
  return left.dataDir === right.dataDir && left.repoRoot === right.repoRoot && left.configPath === right.configPath;
}

function formatYamlScalar(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./\\-]+$/.test(text)) return text;
  return "'" + text.replaceAll("'", "''") + "'";
}

function applyYamlScalar(text, keyPath, value) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let start = 0;
  let end = lines.length;
  let indent = 0;
  for (let depth = 0; depth < keyPath.length - 1; depth++) {
    const key = keyPath[depth];
    const pattern = new RegExp('^' + ' '.repeat(indent) + escapeRegExp(key) + ':\\s*(#.*)?$');
    let found = -1;
    for (let index = start; index < end; index++) if (pattern.test(lines[index])) { found = index; break; }
    if (found < 0) return null;
    let childStart = found + 1;
    let childEnd = found + 1;
    while (childEnd < lines.length) {
      const line = lines[childEnd];
      if (!line.trim() || line.trim().startsWith('#')) { childEnd++; continue; }
      const lineIndent = line.match(/^ */)[0].length;
      if (lineIndent <= indent) break;
      childEnd++;
    }
    const firstContent = lines.slice(childStart, childEnd).find(line => line.trim() && !line.trim().startsWith('#'));
    if (!firstContent) return null;
    indent = firstContent.match(/^ */)[0].length;
    start = childStart;
    end = childEnd;
  }
  const leaf = keyPath[keyPath.length - 1];
  const leafPattern = new RegExp('^' + ' '.repeat(indent) + escapeRegExp(leaf) + ':\\s*(.*)$');
  for (let index = start; index < end; index++) {
    if (leafPattern.test(lines[index])) {
      lines[index] = ' '.repeat(indent) + leaf + ': ' + formatYamlScalar(value);
      return lines.join('\n');
    }
  }
  let insertAt = end;
  while (insertAt > start && !lines[insertAt - 1].trim()) insertAt--;
  lines.splice(insertAt, 0, ' '.repeat(indent) + leaf + ': ' + formatYamlScalar(value));
  return lines.join('\n');
}

function escapeRegExp(text) { return String(text).replace(/[.*+?^${}()|[]\\]/g, '\\$&'); }

function checkConfigPatch(fileText, patch) {
  if (!patch) return true;
  if (patch.kind === 'yaml_scalar') {
    const leaf = patch.path[patch.path.length - 1];
    return new RegExp('^\\s*' + escapeRegExp(leaf) + ':\\s*(.+)$', 'm').test(fileText);
  }
  if (patch.kind === 'replace_template') return fileText.includes(String(patch.value));
  return true;
}

function applyConfigPatch(text, patch) {
  if (!patch) return text;
  if (patch.kind === 'yaml_scalar') {
    const next = applyYamlScalar(text, patch.path, patch.value);
    if (next === null) throw fail('CONFIG_PATH_NOT_FOUND', '配置文件中未找到要修改的配置项：' + patch.path.join('.'));
    return next;
  }
  if (patch.kind === 'replace_template') {
    if (!text.includes(patch.token)) throw fail('CONFIG_TEMPLATE_NOT_FOUND', '配置文件中未找到占位符：' + patch.token);
    return text.split(patch.token).join(String(patch.value));
  }
  if (patch.kind === 'env_note') return text;
  throw fail('UNSUPPORTED_CONFIG_PATCH', '不支持的配置修改类型：' + patch.kind);
}

function reusePatchFor(feature, check) {
  const candidate = check.candidates?.[0];
  if (!candidate) return null;
  if (check.id === 'ffmpeg') return { kind: 'yaml_scalar', path: ['tools', 'ffmpeg'], value: candidate };
  if (check.id === 'ffprobe') return { kind: 'yaml_scalar', path: ['tools', 'ffprobe'], value: candidate };
  if (check.id === 'hyperframes_cli') return { kind: 'replace_template', token: '{{env.MVW_HYPERFRAMES_BIN}}', value: candidate };
  if (check.id === 'vsr_executable') return { kind: 'replace_template', token: '{{env.MVW_VSR_EXECUTABLE}}', value: candidate };
  if (check.id === 'upscale_python') return { kind: 'replace_template', token: '{{env.MVW_COMFYUI_PYTHON}}', value: candidate };
  if (check.id === 'upscale_script') return { kind: 'replace_template', token: '{{env.MVW_COMFYUI_UPSCALE_SCRIPT}}', value: candidate };
  return null;
}

function catalogDescriptors(catalog, featureId, checkId) {
  if (!catalog) return [];
  const matchEntry = entry => {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.feature && entry.feature !== featureId) return false;
    if (entry.checkId && entry.checkId !== checkId) return false;
    return Boolean(entry.feature || entry.checkId);
  };
  if (Array.isArray(catalog)) return catalog.filter(matchEntry);
  const found = [];
  for (const key of [featureId + '.' + checkId, checkId, featureId]) {
    const entry = catalog[key];
    if (!entry) continue;
    const list = Array.isArray(entry) ? entry : [entry];
    for (const descriptor of list) if (descriptor && typeof descriptor === 'object') found.push({ feature: featureId, checkId, ...descriptor });
  }
  return found;
}

function manualStepsFor(feature, check) {
  const steps = [];
  if (check.action) steps.push(check.action);
  if (check.detail) steps.push('当前情况：' + check.detail);
  if (check.status === 'service_offline') steps.push('确认服务是否需要启动；本检测不会自动启动服务。');
  if (check.candidates?.length) steps.push('已找到可用位置：' + check.candidates.join('、'));
  steps.push('完成后点击「重新检测」复查。');
  return steps;
}

function normalizeDescriptorItem(descriptor, feature, check, context) {
  const id = descriptor.id ?? (feature.id + '.' + check.id + ':' + (descriptor.kind ?? 'item'));
  const kind = descriptor.kind ?? 'manual';
  const sourceInput = descriptor.source ?? {};
  const publisher = sourceInput.publisher ?? descriptor.publisher ?? null;
  const url = sourceInput.url ?? descriptor.url ?? null;
  const sha256 = sourceInput.sha256 ?? descriptor.sha256 ?? null;
  const sizeInput = descriptor.size ?? {};
  const downloadBytes = Number.isFinite(sizeInput.downloadBytes) ? sizeInput.downloadBytes
    : (Number.isFinite(sourceInput.sizeBytes) ? sourceInput.sizeBytes : null);
  const installBytes = Number.isFinite(sizeInput.installBytes) ? sizeInput.installBytes : (Number.isFinite(descriptor.installBytes) ? descriptor.installBytes : downloadBytes);
  const target = descriptor.target ?? null;
  const writesInput = descriptor.writes ?? {};
  const writePaths = Array.isArray(writesInput.paths) ? writesInput.paths.slice()
    : target ? [target] : (descriptor.configPatch ? [context.configPath].filter(Boolean) : []);
  const permissionsInput = descriptor.permissions ?? {};
  const manualSteps = Array.isArray(descriptor.manualSteps) ? descriptor.manualSteps.slice()
    : kind === 'manual' ? manualStepsFor(feature, check) : [];
  const canAutoInstall = descriptor.canAutoInstall !== false && kind !== 'manual' && !(kind === 'download' && (!url || !/^https?:\/\//i.test(url))) && !(kind === 'config_update' && !descriptor.configPatch);
  return {
    id, feature: feature.id, checkId: check.id, kind, canAutoInstall,
    title: descriptor.title ?? (kind === 'manual' ? '手动处理：' + check.label : '安装 ' + check.label),
    description: descriptor.description ?? (check.detail || ('用于 ' + feature.label)),
    version: descriptor.version ?? null,
    target,
    source: {
      publisher, url, repository: sourceInput.repository ?? descriptor.repository ?? null,
      sha256: sha256 ?? null, checksum: sha256 ? 'sha256:' + sha256 : null,
    },
    size: { downloadBytes, installBytes, known: downloadBytes !== null || kind === 'config_update' || kind === 'manual' },
    writes: {
      paths: writePaths, configFiles: descriptor.configPatch ? [context.configPath].filter(Boolean) : [],
      replacesExisting: Boolean(writesInput.replacesExisting), pullsDependencies: Boolean(writesInput.pullsDependencies),
    },
    permissions: {
      admin: Boolean(permissionsInput.admin), modifiesPath: Boolean(permissionsInput.modifiesPath),
      restartsService: Boolean(permissionsInput.restartsService), license: permissionsInput.license ?? null,
      affectsOtherProjects: Boolean(permissionsInput.affectsOtherProjects),
    },
    configPatch: descriptor.configPatch ?? null,
    verify: descriptor.verify ?? null,
    manualSteps,
    automatic: canAutoInstall,
  };
}

/**
 * Build a reviewable installation plan from an environment report. Pure: no downloads, no config writes.
 * Tests can provide options.catalog with explicit download descriptors; without a catalog, missing items
 * become manual steps instead of guessing untrusted sources.
 */
export async function generateInstallPlan(report, options = {}) {
  const deps = { ...defaultDeps, ...(options.deps ?? {}) };
  const env = options.env ?? process.env;
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  const scope = options.scope ?? (options.projectDir ? 'project' : 'global');
  const projectDir = scope === 'project' ? (options.projectDir ? resolve(options.projectDir) : null) : null;
  if (scope === 'project' && !projectDir) throw fail('INVALID_INPUT', '项目范围的环境计划需要 projectDir');
  const location = normalizeLocation({ dataDir: options.dataDir ?? defaultDataDir(env), repoRoot: options.repoRoot, configPath: options.configPath });
  const items = [];
  const features = report?.features ?? [];
  for (const feature of features) {
    for (const check of feature.checks ?? []) {
      if (!['missing', 'path_error', 'incompatible', 'service_offline', 'reusable'].includes(check.status)) continue;
      let added = false;
      // Reuse an existing installation: config-only item, never a download.
      if (check.status === 'reusable' && check.candidates?.length) {
        const patch = reusePatchFor(feature.id, check);
        const fileName = location.configPath ?? 'config/providers.yaml';
        if (patch && location.configPath) {
          const descriptor = {
            id: 'reuse:' + feature.id + '.' + check.id, kind: 'config_update', title: '使用已有安装：' + check.label,
            description: '将配置指向已找到的现有安装 ' + check.candidates[0] + '，不重复下载',
            target: location.configPath, configPatch: patch, source: { publisher: '本机已有安装' },
            size: { downloadBytes: 0, installBytes: 0 }, verify: { kind: 'config_value', path: location.configPath },
          };
          const item = normalizeDescriptorItem(descriptor, feature, check, { configPath: location.configPath });
          items.push(item); added = true;
        } else {
          const descriptor = {
            id: 'reuse:' + feature.id + '.' + check.id, kind: 'manual', title: '使用已有安装：' + check.label,
            description: '已找到现有安装，请在环境或配置中指定该路径，不重复下载：' + check.candidates.join('、'),
            manualSteps: ['将配置或环境变量指向已有路径：' + check.candidates.join('、'), '完成后点击「重新检测」复查。'],
          };
          items.push(normalizeDescriptorItem(descriptor, feature, check, { configPath: location.configPath })); added = true;
        }
      }
      const descriptors = options.catalog !== undefined ? catalogDescriptors(options.catalog, feature.id, check.id)
        : added ? [] : await productionItems(feature, check, { env, deps, dataDir: location.dataDir, platform: options.platform ?? process.platform });
      for (const descriptor of descriptors) {
        added = true;
        if (descriptor.id && items.some(item => item.id === descriptor.id)) continue;
        items.push(normalizeDescriptorItem({ ...descriptor, id: descriptor.id ?? (feature.id + '.' + check.id + '.' + kindOf(descriptor)) }, feature, check, { configPath: location.configPath }));
      }
      if (!added && ['missing', 'path_error', 'incompatible', 'service_offline'].includes(check.status)) {
        const descriptor = { id: 'manual:' + feature.id + '.' + check.id, kind: 'manual', title: '手动处理：' + check.label,
          description: check.detail ?? check.label, manualSteps: manualStepsFor(feature, check) };
        items.push(normalizeDescriptorItem(descriptor, feature, check, { configPath: location.configPath }));
      }
    }
  }
  // Fill disk data per download target (read-only).
  for (const item of items) {
    const diskPath = item.target ? dirname(resolve(item.target)) : (location.dataDir ?? location.repoRoot ?? null);
    let freeBytes = null;
    if (diskPath) {
      try { freeBytes = await deps.diskFree(diskPath); } catch { freeBytes = null; }
    }
    const required = Number.isFinite(item.size.downloadBytes) ? (item.size.downloadBytes ?? 0) + (item.size.installBytes ?? 0) : null;
    item.disk = {
      path: diskPath,
      freeBytes: freeBytes ?? null,
      requiredBytes: required,
      sufficient: required === null || freeBytes === null || freeBytes === undefined ? null : freeBytes >= required,
    };
    item.fingerprint = itemFingerprint(item);
    item.approved = false;
    item.selected = false;
    delete item.automatic;
  }
  const plan = {
    schemaVersion: 1,
    planId: randomUUID(),
    generatedAt: now.toISOString(),
    scope,
    projectDir,
    location,
    items,
    summary: {
      total: items.length,
      automatic: items.filter(item => item.canAutoInstall).length,
      manual: items.filter(item => !item.canAutoInstall).length,
      downloadBytes: items.reduce((total, item) => total + (item.kind === 'download' && Number.isFinite(item.size.downloadBytes) ? item.size.downloadBytes : 0), 0),
      unknownSizes: items.filter(item => !item.size.known).length,
      report: report?.summary ?? null,
    },
    approval: {
      required: true,
      note: '生成计划不会下载软件或写入配置；执行前必须由用户明确批准所选项目。',
      options: ['使用已有路径', '批准所选项', '跳过', '取消'],
    },
    manualSteps: items.filter(item => !item.canAutoInstall).flatMap(item => item.manualSteps.map(step => ({ itemId: item.id, step }))),
    redaction: { applied: true, note: '计划与日志不包含凭据值、授权头或带密钥的地址' },
  };
  plan.planHash = computePlanHash(plan);
  return sanitizeReport(plan, env);
}

function kindOf(descriptor) { return descriptor.kind ?? 'item'; }

export function approvalStoreFile(dataDir) { return join(dataDir, 'env', 'approvals.json'); }
export function installStateFile(dataDir) { return join(dataDir, 'env', 'installs.json'); }
export function envLogFile(dataDir) { return join(dataDir, 'env', 'install-log.jsonl'); }

async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  try { await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 }); await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}

async function readJsonFile(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return fallback; }
}

export async function appendEnvironmentLog(dataDir, entry, env = process.env) {
  await mkdir(dirname(envLogFile(dataDir)), { recursive: true });
  const safe = sanitizeReport({ at: new Date().toISOString(), ...entry }, env);
  await writeFile(envLogFile(dataDir), JSON.stringify(safe) + '\n', { encoding: 'utf8', flag: 'a', mode: 0o600 });
  return safe;
}

export async function readEnvironmentLogs(dataDir, env = process.env, limit = 100) {
  try {
    const text = await readFile(envLogFile(dataDir), 'utf8');
    return text.split(/\r?\n/).filter(Boolean).slice(-limit).map(line => {
      try { return sanitizeReport(JSON.parse(line), env); } catch { return { raw: sanitizeText(line, env) }; }
    });
  } catch { return []; }
}

export async function readApprovals(dataDir) {
  const data = await readJsonFile(approvalStoreFile(dataDir), []);
  return Array.isArray(data) ? data : [];
}

/** Record an explicit user approval bound to plan content, item fingerprints, location and scope. */
export async function createApproval(plan, input = {}) {
  const dataDir = input.dataDir ?? plan.location?.dataDir;
  if (!dataDir) throw fail('INVALID_INPUT', '缺少数据目录，无法保存批准记录');
  const itemIds = Array.isArray(input.itemIds) ? [...new Set(input.itemIds.filter(id => typeof id === 'string' && id.trim()))] : [];
  if (!itemIds.length) throw fail('INVALID_INPUT', '请至少选择一项需要安装或修改的内容');
  const itemsById = new Map((plan.items ?? []).map(item => [item.id, item]));
  const unknown = itemIds.filter(id => !itemsById.has(id));
  if (unknown.length) throw fail('INVALID_INPUT', '计划中不存在所选项：' + unknown.join(', '));
  const scope = input.scope ?? plan.scope ?? 'global';
  const projectDir = scope === 'project' ? resolve(input.projectDir ?? plan.projectDir ?? '') : null;
  if (scope === 'project' && (!projectDir || projectDir === resolve('.'))) throw fail('INVALID_INPUT', '项目范围批准需要有效的 projectDir');
  if (scope !== plan.scope) throw fail('APPROVAL_SCOPE_MISMATCH', '批准范围与计划范围不一致，请重新确认计划');
  if (scope === 'project' && plan.projectDir && projectDir !== plan.projectDir) {
    throw fail('APPROVAL_LOCATION_MISMATCH', '批准的项目位置与计划不一致');
  }
  const now = input.now instanceof Date ? input.now : new Date(input.now ?? Date.now());
  const itemFingerprints = {};
  for (const id of itemIds) itemFingerprints[id] = itemFingerprint(itemsById.get(id));
  const record = {
    approvalId: randomUUID(),
    planId: plan.planId,
    planHash: plan.planHash ?? computePlanHash(plan),
    scope,
    projectDir,
    location: normalizeLocation(plan.location ?? { dataDir }),
    itemIds,
    itemFingerprints,
    approvedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS).toISOString(),
    status: 'approved',
  };
  const records = await readApprovals(dataDir);
  records.push(record);
  await writeJsonAtomic(approvalStoreFile(dataDir), records);
  return record;
}

export async function cancelApproval(dataDir, approvalId) {
  const records = await readApprovals(dataDir);
  const record = records.find(item => item.approvalId === approvalId);
  if (!record) throw fail('APPROVAL_NOT_FOUND', '未找到该批准记录');
  record.status = 'cancelled';
  record.cancelledAt = new Date().toISOString();
  await writeJsonAtomic(approvalStoreFile(dataDir), records);
  return record;
}

export async function getApproval(dataDir, approvalId) {
  const records = await readApprovals(dataDir);
  return records.find(item => item.approvalId === approvalId) ?? null;
}

/** Validate an approval against the current plan and execution location; reports only changed parts as needing reconfirmation. */
export function validateApproval(plan, approval, options = {}) {
  if (!approval) return { valid: false, code: 'APPROVAL_REQUIRED', reason: '需要先获得对本次计划的明确批准', usableItemIds: [], changedItemIds: [] };
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  if (approval.status === 'cancelled') return { valid: false, code: 'APPROVAL_CANCELLED', reason: '该批准已取消，未执行任何写入', usableItemIds: [], changedItemIds: [] };
  if (approval.status !== 'approved') return { valid: false, code: 'APPROVAL_INVALID', reason: '批准记录无效', usableItemIds: [], changedItemIds: [] };
  if (approval.expiresAt && new Date(approval.expiresAt).getTime() <= now.getTime()) {
    return { valid: false, code: 'APPROVAL_EXPIRED', reason: '批准已过期，请重新确认计划', usableItemIds: [], changedItemIds: [] };
  }
  const planLocation = normalizeLocation(plan.location ?? {});
  const approvalLocation = normalizeLocation(approval.location ?? {});
  if (!sameLocation(planLocation, approvalLocation)) {
    return { valid: false, code: 'APPROVAL_LOCATION_MISMATCH', reason: '执行位置与批准记录不一致，请重新确认', usableItemIds: [], changedItemIds: [] };
  }
  if ((plan.scope ?? 'global') !== approval.scope) {
    return { valid: false, code: 'APPROVAL_SCOPE_MISMATCH', reason: '计划范围与批准范围不一致，请重新确认', usableItemIds: [], changedItemIds: [] };
  }
  if (approval.scope === 'project' && (plan.projectDir ?? null) !== (approval.projectDir ?? null)) {
    return { valid: false, code: 'APPROVAL_SCOPE_MISMATCH', reason: '项目绑定与批准记录不一致，请重新确认', usableItemIds: [], changedItemIds: [] };
  }
  const itemsById = new Map((plan.items ?? []).map(item => [item.id, item]));
  const usableItemIds = [];
  const changedItemIds = [];
  const missingItemIds = [];
  for (const id of approval.itemIds ?? []) {
    const item = itemsById.get(id);
    if (!item) { missingItemIds.push(id); continue; }
    const fingerprint = itemFingerprint(item);
    if (approval.itemFingerprints?.[id] === fingerprint) usableItemIds.push(id);
    else changedItemIds.push(id);
  }
  const planMatches = plan.planId === approval.planId && plan.planHash === approval.planHash;
  if (!usableItemIds.length) {
    if (changedItemIds.length) {
      return { valid: false, code: 'APPROVAL_PLAN_CHANGED', reason: '计划内容已变化，变更部分需要重新确认：' + changedItemIds.join(', '), usableItemIds, changedItemIds, missingItemIds, planMatches };
    }
    return { valid: false, code: 'APPROVAL_STALE', reason: '计划中已没有获批项目，请重新生成计划并确认', usableItemIds, changedItemIds, missingItemIds, planMatches };
  }
  return {
    valid: true, code: 'APPROVAL_OK',
    reason: changedItemIds.length ? '计划中部分项目已变化，仅执行未变化且已获批的项目；变更部分需重新确认' : undefined,
    usableItemIds, changedItemIds, missingItemIds, planMatches,
  };
}

async function defaultDownload(url, tempPath, options = {}) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(options.timeoutMs ?? 30 * 60 * 1000) });
  if (!response.ok || !response.body) throw fail('DOWNLOAD_FAILED', '下载失败：HTTP ' + response.status);
  const declared = Number(response.headers.get('content-length'));
  await mkdir(dirname(tempPath), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), createWriteStream(tempPath));
  const info = await stat(tempPath);
  if (Number.isFinite(declared) && declared > 0 && info.size !== declared) {
    await rm(tempPath, { force: true });
    throw fail('DOWNLOAD_INTERRUPTED', '下载中断：期望 ' + declared + ' 字节，实际 ' + info.size + ' 字节');
  }
  return { bytes: info.size, url: response.url };
}

async function ensureDir(dir, deps) {
  if (typeof deps.ensureDir === 'function') return deps.ensureDir(dir);
  try { await stat(dir); return; } catch { /* create below */ }
  await mkdir(dir, { recursive: true });
}

async function readInstallRecords(dataDir) {
  const data = await readJsonFile(installStateFile(dataDir), {});
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

async function writeInstallRecords(dataDir, records) {
  await writeJsonAtomic(installStateFile(dataDir), records);
}

async function verifyItem(item, context) {
  const { deps, env } = context;
  if (typeof deps.verifyItem === 'function') {
    const result = await deps.verifyItem(item, context);
    if (result === true) return { ok: true };
    if (result === false) return { ok: false, message: '安装后校验未通过' };
    if (result && typeof result === 'object') return { ok: Boolean(result.ok), message: result.message };
  }
  if (item.kind === 'package') {
    try { await runPackage(item, context, true); return { ok: true }; }
    catch { return { ok: false }; }
  }
  if (item.kind === 'manual') return { ok: true };
  if (item.kind === 'download') {
    if (!item.target) return { ok: false, message: '计划项目缺少目标路径' };
    const info = await deps.statPath(item.target).catch(() => ({ exists: false }));
    if (!info.exists) return { ok: false, message: '安装后的文件不存在：' + item.target };
    const minBytes = Number(item.verify?.minBytes ?? 0);
    if (Number.isFinite(minBytes) && minBytes > 0 && info.size < minBytes) return { ok: false, message: '安装后的文件大小不足' };
    if (item.source?.sha256 && item.target === context.installedPath &&
        await fileSha256(item.target) !== item.source.sha256) return { ok: false, message: '已安装文件校验失败' };
    if (item.verify?.sha256) {
      const actual = await fileSha256(item.target);
      if (actual !== item.verify.sha256) return { ok: false, message: '安装后的文件校验值不匹配' };
    }
    if (item.verify?.kind === 'command' && item.verify.executable) {
      const result = await deps.runVersion(item.verify.executable, item.verify.args ?? ['--version'], 4000);
      if (!result?.ok) return { ok: false, message: '无法运行安装后的程序：' + item.verify.executable };
    }
    return { ok: true };
  }
  if (item.kind === 'config_update') {
    const configPath = item.target;
    const text = await deps.readFileText(configPath);
    if (text === null) return { ok: false, message: '配置文件不存在：' + configPath };
    if (item.configPatch?.kind === 'yaml_scalar') {
      const leaf = item.configPatch.path[item.configPatch.path.length - 1];
      const line = text.split(/\r?\n/).find(entry => new RegExp('^\\s*' + escapeRegExp(leaf) + ':').test(entry));
      if (!line || !line.includes(String(item.configPatch.value))) return { ok: false, message: '配置未写入预期值' };
      return { ok: true };
    }
    if (item.configPatch?.kind === 'replace_template') {
      if (!text.includes(String(item.configPatch.value))) return { ok: false, message: '配置占位符未更新' };
      return { ok: true };
    }
    return { ok: checkConfigPatch(text, item.configPatch) };
  }
  return { ok: true };
}

async function applyConfigItem(item, context) {
  const { dataDir, deps, env } = context;
  const configPath = item.target;
  if (!configPath) throw fail('INVALID_INPUT', '配置修改项缺少目标文件');
  const before = await deps.readFileText(configPath);
  if (before === null || before === undefined) throw fail('CONFIG_NOT_FOUND', '配置文件不存在：' + configPath);
  const backupDir = join(dataDir, 'env', 'backups');
  await mkdir(backupDir, { recursive: true });
  const backupPath = join(backupDir, dirname(configPath).split(/[\\/]/).filter(Boolean).slice(-1)[0] + '-' + Date.now() + '-' + randomUUID().slice(0, 6) + '.bak');
  await writeFile(backupPath, before, 'utf8');
  const next = applyConfigPatch(before, item.configPatch);
  const temp = configPath + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, next, 'utf8');
    await rename(temp, configPath);
  } finally { await rm(temp, { force: true }); }
  return { backupPath, previous: before, configPath, externalChanges: [] };
}

async function restoreConfig(change, deps) {
  if (!change) return;
  const temp = change.configPath + '.' + randomUUID() + '.restore';
  try { await writeFile(temp, change.previous, 'utf8'); await rename(temp, change.configPath); }
  catch { await writeFile(change.configPath, change.previous, 'utf8'); }
  finally { await rm(temp, { force: true }); }
}

async function executeItem(item, approval, context) {
  const { dataDir, deps, env, now, download } = context;
  const resolvedTarget = item.target ? resolve(item.target) : null;
  const result = { itemId: item.id, kind: item.kind, title: item.title, status: 'failed', error: null };
  if (item.kind === 'manual' || !item.canAutoInstall) {
    result.status = 'manual_required';
    result.manualSteps = item.manualSteps ?? [];
    return result;
  }
  const records = await readInstallRecords(dataDir);
  const fingerprint = itemFingerprint(item);
  const existing = records[item.id];
  if (existing && existing.fingerprint === fingerprint && existing.status === 'completed') {
    const checked = await verifyItem(item, { ...context, installedPath: resolvedTarget });
    if (checked.ok) {
      result.status = 'reused';
      result.reused = true;
      result.path = existing.path ?? resolvedTarget ?? undefined;
      result.version = existing.version ?? item.version ?? undefined;
      result.sha256 = existing.sha256 ?? undefined;
      return result;
    }
  }
  // Preflight: disk space and write permission before any download.
  if (item.kind === 'download') {
    if (!resolvedTarget) { result.error = { code: 'INVALID_INPUT', message: '下载项缺少目标路径' }; return result; }
    if (!item.source?.url) { result.error = { code: 'INVALID_SOURCE', message: '缺少可核对的下载来源' }; return result; }
    const required = (item.size?.downloadBytes ?? 0) + (item.size?.installBytes ?? 0);
    if (item.disk?.freeBytes !== null && item.disk?.freeBytes !== undefined && required > 0 && item.disk.freeBytes < required) {
      result.error = { code: 'DISK_INSUFFICIENT', message: '磁盘空间不足：需要 ' + required + ' 字节，可用 ' + item.disk.freeBytes + ' 字节' };
      return result;
    }
    const freeNow = await deps.diskFree(dirname(resolvedTarget)).catch(() => null);
    if (Number.isFinite(required) && required > 0 && freeNow !== null && freeNow !== undefined && freeNow < required) {
      result.error = { code: 'DISK_INSUFFICIENT', message: '磁盘空间不足：需要 ' + required + ' 字节，当前可用 ' + freeNow + ' 字节' };
      return result;
    }
    const writable = await deps.canWrite(resolvedTarget);
    if (!writable) { result.error = { code: 'PERMISSION_DENIED', message: '目标目录不可写：' + dirname(resolvedTarget) }; return result; }
  }
  if (item.kind === 'config_update') {
    if (!resolvedTarget) { result.error = { code: 'INVALID_INPUT', message: '配置修改缺少目标文件' }; return result; }
    const info = await deps.statPath(resolvedTarget);
    if (!info.exists) { result.error = { code: 'CONFIG_NOT_FOUND', message: '配置文件不存在：' + resolvedTarget }; return result; }
    const writable = await deps.canWrite(resolvedTarget);
    if (!writable) { result.error = { code: 'PERMISSION_DENIED', message: '配置文件不可写：' + resolvedTarget }; return result; }
  }
  let configChange = null;
  let tempPath = null;
  try {
    if (item.kind === 'package') {
      await runPackage(item, context);
      records[item.id] = { fingerprint, planId: approval.planId, status: 'completed', version: item.version, completedAt: now.toISOString() };
      await writeInstallRecords(dataDir, records);
      return { ...result, status: 'completed', version: item.version, path: item.target };
    }
    if (item.kind === 'download') {
      const exists = await deps.statPath(resolvedTarget);
      if (exists.exists) {
        if (item.writes?.replacesExisting) { /* approved replacement */ }
        else if (item.source?.sha256) {
          const actual = await fileSha256(resolvedTarget);
          if (actual === item.source.sha256) {
            result.status = 'reused'; result.reused = true; result.path = resolvedTarget; result.sha256 = actual;
            records[item.id] = { fingerprint, planId: approval.planId, status: 'completed', path: resolvedTarget, version: item.version ?? null, sha256: actual, completedAt: now.toISOString() };
            await writeInstallRecords(dataDir, records);
            return result;
          }
          result.error = { code: 'TARGET_EXISTS', message: '目标位置已有不同文件，未经批准不会覆盖：' + resolvedTarget };
          return result;
        } else {
          result.error = { code: 'TARGET_EXISTS', message: '目标位置已有文件，未经批准不会覆盖：' + resolvedTarget };
          return result;
        }
      }
      const tempDir = join(dataDir, 'env', 'tmp');
      await mkdir(tempDir, { recursive: true });
      tempPath = join(tempDir, randomUUID() + '-' + resolvedTarget.split(/[\\/]/).pop());
      const downloader = download ?? deps.download ?? defaultDownload;
      let downloaded;
      try {
        downloaded = await downloader(item.source.url, tempPath, { sizeBytes: item.size?.downloadBytes, onProgress: context.onProgress, item });
      } catch (error) {
        await rm(tempPath, { force: true });
        const code = error?.code && typeof error.code === 'string' ? error.code : 'DOWNLOAD_INTERRUPTED';
        result.error = { code, message: '下载失败或中断：' + (error?.message ?? error) };
        return result;
      }
      const info = await stat(tempPath).catch(() => null);
      if (!info) { result.error = { code: 'DOWNLOAD_INTERRUPTED', message: '下载未生成临时文件' }; return result; }
      const expectedBytes = Number.isFinite(item.size?.downloadBytes) ? item.size.downloadBytes : null;
      if (expectedBytes !== null && info.size !== expectedBytes) {
        await rm(tempPath, { force: true });
        result.error = { code: 'DOWNLOAD_INTERRUPTED', message: '下载大小与计划不一致：期望 ' + expectedBytes + ' 字节，实际 ' + info.size + ' 字节' };
        return result;
      }
      let actualSha = null;
      if (item.source?.sha256) {
        actualSha = await fileSha256(tempPath);
        if (actualSha !== item.source.sha256) {
          await rm(tempPath, { force: true });
          result.error = { code: 'CHECKSUM_MISMATCH', message: '文件校验失败，已停止使用并清理临时文件' };
          return result;
        }
      }
      const verifiedTemp = await verifyItem({ ...item, kind: 'download', target: tempPath }, context);
      if (!verifiedTemp.ok) {
        await rm(tempPath, { force: true });
        result.error = { code: 'VERIFY_FAILED', message: verifiedTemp.message ?? '临时文件校验失败' };
        return result;
      }
      await ensureDir(dirname(resolvedTarget), deps);
      const targetExists = await deps.statPath(resolvedTarget);
      if (targetExists.exists && !item.writes?.replacesExisting) {
        await rm(tempPath, { force: true });
        result.error = { code: 'TARGET_EXISTS', message: '目标位置已有文件，未经批准不会覆盖：' + resolvedTarget };
        return result;
      }
      try { await rename(tempPath, resolvedTarget); }
      catch (error) {
        if (error?.code === 'EXDEV') { await copyFile(tempPath, resolvedTarget); await unlink(tempPath); }
        else throw error;
      }
      tempPath = null;
      result.path = resolvedTarget;
      result.sha256 = actualSha ?? undefined;
      if (item.configPatch) {
        const configItem = { ...item, kind: 'config_update', target: item.configPatch.file ?? context.configPath ?? null, fingerprint };
        configChange = await applyConfigItem(configItem, context);
        const verifiedConfig = await verifyItem(configItem, context);
        if (!verifiedConfig.ok) {
          await restoreConfig(configChange, deps);
          configChange = null;
          result.error = { code: 'VERIFY_FAILED', message: '配置更新后复检失败，已恢复原配置：' + (verifiedConfig.message ?? '') };
          result.externalChanges = [{ kind: 'file', path: resolvedTarget, note: '已下载的文件保留在目标位置，可手动删除' }];
          return result;
        }
      }
      const finalCheck = await verifyItem(item, context);
      if (!finalCheck.ok) {
        if (configChange) { await restoreConfig(configChange, deps); configChange = null; }
        result.error = { code: 'VERIFY_FAILED', message: finalCheck.message ?? '安装后校验未通过' };
        return result;
      }
      result.status = 'completed';
      result.version = item.version ?? undefined;
      records[item.id] = { fingerprint, planId: approval.planId, status: 'completed', path: resolvedTarget, version: item.version ?? null, sha256: actualSha, completedAt: now.toISOString() };
      await writeInstallRecords(dataDir, records);
      return result;
    }
    if (item.kind === 'config_update') {
      configChange = await applyConfigItem(item, context);
      const checked = await verifyItem(item, context);
      if (!checked.ok) {
        await restoreConfig(configChange, deps);
        configChange = null;
        result.error = { code: 'VERIFY_FAILED', message: '配置写入后复检失败，已恢复原配置：' + (checked.message ?? '') };
        return result;
      }
      result.status = 'completed';
      result.path = resolvedTarget;
      result.backupPath = configChange.backupPath;
      records[item.id] = { fingerprint, planId: approval.planId, status: 'completed', path: resolvedTarget, version: item.version ?? null, backupPath: configChange.backupPath, completedAt: now.toISOString() };
      await writeInstallRecords(dataDir, records);
      return result;
    }
    result.status = 'manual_required';
    result.manualSteps = item.manualSteps ?? [];
    return result;
  } catch (error) {
    if (tempPath) await rm(tempPath, { force: true });
    if (configChange) { await restoreConfig(configChange, deps); configChange = null; }
    result.status = 'failed';
    result.error = { code: error?.code ?? 'INSTALL_FAILED', message: sanitizeText(error?.message ?? String(error), env) };
    return result;
  }
}

/**
 * Execute only explicitly approved plan items. Sequential per item with an in-flight lock so concurrent clicks
 * never download the same item twice; completed items are reused after verification; failures are retried alone.
 */
export async function installPlan(plan, approval, options = {}) {
  const deps = { ...defaultDeps, ...(options.deps ?? {}) };
  const env = options.env ?? process.env;
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  const dataDir = options.dataDir ?? plan.location?.dataDir ?? approval?.location?.dataDir;
  if (!dataDir) throw fail('INVALID_INPUT', '缺少数据目录');
  const context = { dataDir, deps, env, now, onProgress: options.onProgress, download: options.download,
    configPath: plan.location?.configPath ?? null };
  // Always validate against the stored record so a cancelled/expired/replaced approval cannot be replayed with a stale object.
  const storedApproval = await getApproval(dataDir, approval.approvalId);
  const effectiveApproval = storedApproval ?? approval;
  const validation = validateApproval(plan, effectiveApproval, { now });
  if (!validation.valid) throw fail(validation.code, validation.reason, { changedItemIds: validation.changedItemIds ?? [] });
  const approved = new Set(effectiveApproval.itemIds ?? []);
  const usable = new Set(validation.usableItemIds);
  const changed = new Set(validation.changedItemIds ?? []);
  const results = [];
  const startedAt = new Date().toISOString();
  for (const item of plan.items ?? []) {
    if (!approved.has(item.id)) {
      results.push({ itemId: item.id, kind: item.kind, title: item.title, status: 'not_approved' });
      continue;
    }
    if (!usable.has(item.id)) {
      results.push({ itemId: item.id, kind: item.kind, title: item.title, status: 'needs_reapproval' });
      continue;
    }
    const lockKey = resolve(dataDir) + ':' + item.id;
    let execution = inflight.get(lockKey);
    if (!execution) {
      execution = executeItem(item, approval, context).finally(() => { inflight.delete(lockKey); });
      inflight.set(lockKey, execution);
    }
    const outcome = await execution;
    results.push(outcome);
    await appendEnvironmentLog(dataDir, {
      event: 'install-item', approvalId: approval.approvalId, planId: plan.planId, itemId: item.id,
      status: outcome.status, path: outcome.path ?? null,
      error: outcome.error ? { code: outcome.error.code, message: sanitizeText(outcome.error.message, env) } : undefined,
    }, env);
  }
  const failed = results.filter(item => item.status === 'failed');
  const completed = results.filter(item => ['completed', 'reused'].includes(item.status));
  const summary = {
    ok: failed.length === 0,
    planId: plan.planId,
    planHash: plan.planHash,
    approvalId: approval.approvalId,
    startedAt,
    finishedAt: new Date().toISOString(),
    results,
    counts: {
      completed: completed.length, failed: failed.length,
      manualRequired: results.filter(item => item.status === 'manual_required').length,
      notApproved: results.filter(item => item.status === 'not_approved').length,
      needsReapproval: results.filter(item => item.status === 'needs_reapproval').length,
    },
    changedItemIds: validation.changedItemIds ?? [],
    requiresReapproval: (validation.changedItemIds ?? []).length > 0,
    note: '仅执行获批且内容未变化的项目；未获批项目保持待处理，失败后可只重试未完成项。',
  };
  return sanitizeReport(summary, env);
}

function categorize(feature) {
  const serviceChecks = [];
  const modelChecks = [];
  const pathChecks = [];
  for (const check of feature?.checks ?? []) {
    const id = check.id ?? '';
    if (check.service === 'comfyui' || id.includes('service')) serviceChecks.push(check);
    else if (id.includes('model') || id.includes('weights') || id.includes('nodes') || id === 'gpu') modelChecks.push(check);
    else pathChecks.push(check);
  }
  return { serviceChecks, modelChecks, pathChecks };
}

function levelFrom(checks, fallbackStatus = 'not_applicable') {
  if (!checks.length) return { status: fallbackStatus, ok: true, detail: '该功能不需要此层检查' };
  const required = checks.filter(item => item.required !== false);
  const pool = required.length ? required : checks;
  const status = pool.reduce((acc, item) => {
    const order = { ok: 0, reusable: 1, unchecked: 2, unknown: 3, service_offline: 4, missing: 5, path_error: 6, incompatible: 7 };
    return (order[item.status] ?? 0) > (order[acc] ?? 0) ? item.status : acc;
  }, 'ok');
  return {
    status, ok: ['ok', 'reusable'].includes(status),
    detail: pool.filter(item => !['ok', 'reusable'].includes(item.status)).map(item => item.label + '：' + item.status).join('；') || undefined,
    checks: pool.map(item => ({ id: item.id, label: item.label, status: item.status, path: item.path ?? undefined, version: item.version ?? undefined, detail: item.detail })),
  };
}

/**
 * Re-check one feature after install/configuration. Keeps four levels distinct: path/tool, service, model weights and
 * real execution. Dry-run success never marks the model level ready and never triggers a paid call.
 */
export async function verifyEnvironment(options = {}) {
  const env = options.env ?? process.env;
  const deps = { ...defaultDeps, ...(options.deps ?? {}) };
  const feature = typeof options.feature === 'string' ? options.feature : null;
  const report = await detectEnvironment({ ...options, feature, env });
  const target = feature ? report.features.find(item => item.id === feature) ?? null : report.features[0] ?? null;
  const { serviceChecks, modelChecks, pathChecks } = categorize(target);
  const path = levelFrom(pathChecks);
  const service = levelFrom(serviceChecks);
  const model = levelFrom(modelChecks);
  let execution = { level: 'execution', status: 'not_run', ok: false, proven: false, detail: '未执行真实模型推理或渲染；真实执行需另行明确授权，本复检不会触发付费调用。' };
  if (options.dryRun === true) {
    if (typeof deps.dryRunAdapter === 'function') {
      try {
        const result = await deps.dryRunAdapter(feature ?? target?.id ?? null, report);
        const passed = result === true || Boolean(result?.ok);
        execution = {
          level: 'execution', status: passed ? 'dry_run_passed' : 'dry_run_failed', ok: false, proven: false, dryRunOnly: true,
          detail: passed ? '适配器 dry-run 通过只说明试运行参数可用，不代表模型权重或服务已就绪，也未触发真实推理或付费调用。'
            : '适配器 dry-run 失败：' + (result?.message ?? '未知错误'),
        };
      } catch (error) {
        execution = { level: 'execution', status: 'dry_run_failed', ok: false, proven: false, dryRunOnly: true, detail: '适配器 dry-run 失败：' + sanitizeText(String(error?.message ?? error), env) };
      }
    } else {
      execution = { level: 'execution', status: 'dry_run_unavailable', ok: false, proven: false, dryRunOnly: true, detail: '当前入口没有可用的 dry-run 适配器；未执行真实调用。' };
    }
  }
  const ready = Boolean(target) && path.ok && service.ok && model.ok && target.status !== 'blocked';
  const fullyVerified = ready && execution.proven === true;
  const resume = options.projectDir && feature ? {
    projectDir: options.projectDir,
    feature,
    returnTo: feature === 'interpolate' ? 'interpolate' : feature === 'upscale' ? 'upscale' : feature,
    ready,
    requiresNewRequest: false,
    autoRequested: false,
    autoEnabledOtherEnhancements: false,
    paidCalls: 0,
    note: ready ? '环境已就绪，可回到原制作步骤继续；不会自动重发付费生成或额外开启其他增强。'
      : '仍有缺项，请按复检结果处理后再回到原任务。',
  } : null;
  const logs = await readEnvironmentLogs(options.dataDir ?? defaultDataDir(env), env);
  return sanitizeReport({
    schemaVersion: 1,
    verifiedAt: new Date().toISOString(),
    feature: feature ?? target?.id ?? null,
    ready,
    fullyVerified,
    levels: { path, service, model, execution },
    reportSummary: report.summary,
    features: report.features,
    resume,
    logs,
  }, env);
}
