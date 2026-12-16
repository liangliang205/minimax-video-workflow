import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CHECK_STATUSES, FEATURE_IDS, FEATURE_LABELS, IMPACTS, sanitizeReport } from './env-doctor.mjs';

export const findingsTool = {
  name: 'mvw_record_environment',
  description: '回填当前工作台的环境调查。先实际检查工具、嵌入式运行时、节点、模型和配置，逐项提供证据。同一功能整组替换。不得写入密钥。仅保存报告，不执行命令或安装。',
  inputSchema: { type: 'object', additionalProperties: false, required: ['contextId','features'], properties: {
    contextId: { type: 'string' },
    features: { type: 'array', minItems: 1, items: { type: 'object', required: ['id','checks'], properties: {
      id: { type: 'string', enum: FEATURE_IDS },
      checks: { type: 'array', minItems: 1, items: { type: 'object', required: ['id','label','status','detail'], properties: {
        id: { type: 'string' }, label: { type: 'string' }, status: { type: 'string', enum: CHECK_STATUSES },
        detail: { type: 'string', description: '核查方法与证据。PATH 未命中只能标记 unknown。' },
        path: { type: 'string' }, version: { type: 'string' }, action: { type: 'string' },
        missingWeights: { type: 'array', items: { type: 'string' } },
      } } },
    } } },
  } },
};

export function agentFindings(dataDir, resolveScope, env) {
  const dir = join(dataDir, 'environment-reports');
  const sessions = new Map();
  const keyFor = async workspace => createHash('sha256').update(JSON.stringify(await resolveScope(workspace))).digest('hex');
  const invalid = message => Object.assign(new Error(message), { code: 'INVALID_INPUT' });
  async function read(workspace) {
    const contextId = await keyFor(workspace);
    sessions.set(contextId, workspace);
    let features = [];
    try { features = JSON.parse(await readFile(join(dir, contextId + '.json'), 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    const [, , , location] = await resolveScope(workspace);
    if (location?.configPath) {
      try {
        const local = JSON.parse(await readFile(join(dirname(location.configPath), '.env.agent-findings.json'), 'utf8'));
        for (const group of local.features ?? []) {
          if (!FEATURE_IDS.includes(group.id) || !Array.isArray(group.checks) || !CHECK_STATUSES.includes(group.status)) continue;
          if (!features.some(f => f.id === group.id)) features.push({ ...sanitizeReport(group, env()), local: true });
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const issues = features.filter(f => f.status !== 'ok');
    return { contextId, features, generatedAt: features.map(f => f.updatedAt).sort().at(-1),
      summary: { overall: !features.length ? 'unknown' : issues.length ? 'partial' : 'ready',
        headline: features.length ? 'Agent 已核查 ' + features.length + ' 项功能，' + issues.length + ' 项待处理。其余功能尚未核查。' : '等待 Agent 核查环境。未核查的工具不会被判定为缺失。',
        optionalMissing: issues.filter(f => f.status === 'missing').map(f => f.id) } };
  }
  let queue = Promise.resolve();
  async function submit({ contextId, features }) {
    const workspace = sessions.get(contextId);
    if (!workspace || await keyFor(workspace) !== contextId) throw invalid('项目或配置已切换，请从工作台重新发起核查');
    const report = await read(workspace);
    if (report.contextId !== contextId) throw invalid('工作区已变化');
    const groups = new Map(report.features.filter(f => !f.local).map(f => [f.id, f]));
    if (!Array.isArray(features) || !features.length || features.length > FEATURE_IDS.length) throw invalid('请逐项提交功能核查结果');
    const updatedAt = new Date().toISOString();
    for (const feature of features) {
      const id = feature?.id;
      if (!FEATURE_IDS.includes(id) || !Array.isArray(feature.checks) || !feature.checks.length || feature.checks.length > 60) throw invalid('功能或检查项不完整');
      const checks = feature.checks.map(row => {
        if (!row || typeof row.id !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(row.id) ||
            !CHECK_STATUSES.includes(row.status) || !row.label?.trim() || !row.detail?.trim()) throw invalid('每项需要标识、名称、状态和核查证据');
        const result = { id: row.id, status: row.status, lastCheckedAt: updatedAt };
        for (const field of ['label','detail','path','version','action']) {
          if (typeof row[field] === 'string') result[field] = row[field].trim().slice(0, 1500);
        }
        if (row.id === 'seedvr2_weights' && Array.isArray(row.missingWeights)) {
          result.meta = { missing: row.missingWeights.filter(v => typeof v === 'string').slice(0, 2) };
        }
        return sanitizeReport(result, env());
      });
      const status = ['missing','path_error','incompatible','service_offline','unknown','unchecked','reusable','ok']
        .find(s => checks.some(item => item.status === s));
      groups.set(id, { id, label: FEATURE_LABELS[id], impact: IMPACTS[id], status, updatedAt, checks,
        summary: 'Agent 核查 · ' + checks.length + ' 项' });
    }
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, randomUUID() + '.tmp');
    try {
      await writeFile(tmp, JSON.stringify([...groups.values()]), { mode: 0o600 });
      if (await keyFor(workspace) !== contextId) throw invalid('项目已切换');
      await rename(tmp, join(dir, contextId + '.json'));
    } finally { await rm(tmp, { force: true }); }
    return { ok: true, recorded: features.map(f => f.id), updatedAt };
  }
  return { read, record(args) {
    const task = queue.then(() => submit(args));
    queue = task.catch(() => {});
    return task;
  } };
}
