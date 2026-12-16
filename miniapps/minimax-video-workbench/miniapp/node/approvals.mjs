import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { runOperation } from './engine.mjs';
import { resolveInside } from './paths.mjs';

const actions = {
  approve_script: ['script_checkpoint'],
  approve_references: ['references_checkpoint'],
  approve_style: ['style_checkpoint'],
  approve_shot: ['human_checkpoint', 'code_qa_failed'],
  reject_shot: ['human_checkpoint', 'style_checkpoint', 'code_qa_failed'],
  release: ['release_checkpoint'],
};
const shotStages = new Set(['human_checkpoint', 'style_checkpoint', 'code_qa_failed']);
const EXTRA_TYPES = ['restore_script', 'install_environment'];
const APPROVAL_TYPES = [...Object.keys(actions), ...EXTRA_TYPES];
const ENVIRONMENT_KEY = '__environment__';
const PENDING_TTL_MS = 15 * 60 * 1000;

export const approvalTool = {
  name: 'mvw_request_approval',
  description: 'Prepare a checkpoint decision for one explicit project, a script restore, or a selected environment installation. First post its reviewMarkdown as a visible chat message, then use the native ask_user questionnaire with confirm and cancel choices. This tool does not execute the decision.',
  inputSchema: {
    type: 'object', required: ['type'], additionalProperties: false,
    properties: {
      type: { enum: APPROVAL_TYPES },
      projectDir: { type: 'string', minLength: 1 },
      shotId: { type: 'string' },
      in: { type: 'number', minimum: 0 },
      out: { type: 'number', exclusiveMinimum: 0 },
      feedback: { type: 'string', maxLength: 4000 },
      targetCommit: { type: 'string', pattern: '^[0-9a-fA-F]{7,64}$' },
      note: { type: 'string', maxLength: 500 },
      planId: { type: 'string', minLength: 1, maxLength: 80 },
      planHash: { type: 'string', maxLength: 64 },
      itemIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
      feature: { type: 'string' },
    },
  },
};

export const applyApprovalTool = {
  name: 'mvw_apply_approval',
  description: 'Apply or discard a prepared checkpoint decision, script restore, or environment installation. Call with approve only after the user selects Approve in the native MiniMax Code questionnaire for this exact request. Select reject if the user rejects. Never treat a tool call, a lack of a reply, or general consent as approval.',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object', required: ['requestId', 'response'], additionalProperties: false,
    properties: { requestId: { type: 'string' }, response: { enum: ['approve', 'reject'] } },
  },
};

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function approvalDecision(input, status) {
  const type = input?.type;
  if (!Object.hasOwn(actions, type)) fail('INVALID_INPUT', '不支持该审批操作');
  if (!actions[type].includes(status.stage) || status.blocker !== 'BLOCKED_BY_HUMAN_CHECKPOINT') {
    fail('APPROVAL_STALE', '当前项目不在此审批检查点');
  }
  if (!shotStages.has(status.stage)) {
    if (type === 'approve_script' || type === 'approve_references' || type === 'release') return { type };
    fail('APPROVAL_STALE', '当前检查点不支持该操作');
  }
  const shotId = status.active_shot_id;
  if (!shotId || (input.shotId !== undefined && input.shotId !== shotId)) {
    fail('APPROVAL_STALE', '待审镜头已变化，请刷新项目');
  }
  if (type === 'approve_style') return { type };
  if (type === 'approve_shot') {
    if (!Number.isFinite(input.in) || !Number.isFinite(input.out) || input.in < 0 || input.out <= input.in) {
      fail('INVALID_INPUT', '请提供有效的剪辑入点和出点');
    }
    return { type, shotId, in: input.in, out: input.out };
  }
  const feedback = typeof input.feedback === 'string' ? input.feedback.trim() : '';
  if (!feedback || feedback.length > 4000) fail('INVALID_INPUT', '请输入退回理由（最多 4000 字符）');
  return { type, shotId, feedback };
}

async function findReviewFiles(projectDir, status) {
  const targets = status.reviewFiles ?? (
    status.stage === 'script_checkpoint' || status.stage === 'references_checkpoint' || status.stage === 'style_checkpoint'
      ? [{ label: '导演稿', localPath: 'script.md' }]
      : status.stage === 'release_checkpoint' && (status.output ?? status.master)
        ? [{ label: '待发布成片', localPath: status.output ?? status.master }] : []
  );
  const results = await Promise.all(targets.map(async ({ label, localPath }) => {
    try {
      const file = await resolveInside(projectDir, localPath);
      const path = file.path.replaceAll('\\', '/');
      const title = label.replace(/[\[\]\r\n]/g, ' ');
      const target = path.replace(/[%#?<>\r\n]/g, encodeURIComponent);
      return { label: title, path, markdown: '[' + title + '](<' + target + '>)' };
    } catch {
      return { label, unavailable: true };
    }
  }));
  const reviewFiles = results.filter(file => !file.unavailable);
  const missingReviewFiles = results.filter(file => file.unavailable).map(file => file.label);
  return {
    reviewFiles, missingReviewFiles,
    reviewMarkdown: reviewFiles.map(file => '- ' + file.markdown).join('\n'),
  };
}

/** One pending request per project directory; projects never see each other's requests. */
export function createApprovals({ getEngine, getEngineDir, environment }) {
  const pending = new Map();
  let resolving = false;

  function current(key) {
    const request = pending.get(key);
    if (request && (request.expiresAt <= Date.now() || request.engineDir !== getEngineDir())) pending.delete(key);
    return pending.get(key) ?? null;
  }

  /** Drop a pending request when its project is switched away or invalidated. */
  function invalidate(projectDir) {
    if (typeof projectDir !== 'string' || !projectDir) return false;
    let removed = pending.delete(projectDir);
    const env = pending.get(ENVIRONMENT_KEY);
    const bound = env?.decision?.projectDir;
    if (env && typeof bound === 'string' && bound) {
      try {
        if (resolve(bound) === resolve(projectDir)) removed = pending.delete(ENVIRONMENT_KEY) || removed;
      } catch { /* keep the pending request when the path cannot be compared */ }
    }
    return removed;
  }

  async function proposeRestore(input, projectDir, engineDir) {
    const engine = await getEngine();
    const targetCommit = typeof input.targetCommit === 'string' ? input.targetCommit.trim() : '';
    if (!/^[0-9a-fA-F]{7,64}$/.test(targetCommit)) {
      fail('INVALID_INPUT', '请提供有效的历史版本提交哈希 targetCommit（7-64 位十六进制）');
    }
    const note = typeof input.note === 'string' ? input.note.trim() : '';
    if (note.length > 500) fail('INVALID_INPUT', '恢复备注最多 500 字符');
    const status = await runOperation(engine, 'status', { projectDir }, ['status']);
    if (!Number.isSafeInteger(status.serial)) fail('ENGINE_UPDATE_REQUIRED', '请更新并重新构建工作流引擎');
    const preview = await runOperation(engine, 'script-restore-preview', {
      projectDir, targetCommit, ...(note ? { note } : {}),
    }, ['script-restore-preview']);
    if (getEngineDir() !== engineDir) fail('APPROVAL_STALE', '引擎目录已切换');
    const blocks = Array.isArray(preview?.blocks) ? preview.blocks : [];
    if (blocks.length) {
      const first = blocks[0];
      const suffix = blocks.length > 1 ? '（另有 ' + (blocks.length - 1) + ' 项阻止恢复）' : '';
      fail(first.code ?? 'RESTORE_BLOCKED', (first.message ?? '当前无法恢复该历史版本') + suffix);
    }
    if (!preview?.restorable) fail('RESTORE_BLOCKED', '当前无法恢复该历史版本');
    const decision = {
      type: 'restore_script', targetCommit: preview.target?.commit ?? targetCommit,
      planId: preview.planId, planHash: preview.planHash, expiresAtMs: preview.expiresAtMs,
      ...(preview.note ? { note: preview.note } : {}),
    };
    const existing = current(projectDir);
    if (resolving) fail('APPROVAL_PENDING', '另一项审批正在提交');
    if (existing && existing.serial > status.serial) fail('APPROVAL_STALE', '已为更新的项目状态发起审批');
    if (existing && existing.serial === status.serial) {
      if (JSON.stringify(existing.decision) === JSON.stringify(decision)) return existing;
      fail('APPROVAL_PENDING', '请先在 MiniMax Code 中处理该项目已有的审批请求');
    }
    const request = {
      id: randomUUID(), projectDir, engineDir, stage: status.stage, serial: status.serial,
      revision: status.revision, decision, reviewFiles: [], missingReviewFiles: [],
      reviewMarkdown: preview.reviewMarkdown ?? '', restorePreview: preview,
      expiresAt: Math.min(Date.now() + PENDING_TTL_MS, Number.isFinite(preview.expiresAtMs) ? preview.expiresAtMs : Infinity),
    };
    pending.set(projectDir, request);
    return request;
  }

  async function proposeEnvironment(input, engineDir) {
    if (typeof environment?.prepareInstall !== 'function') {
      fail('COMMAND_NOT_ALLOWED', '当前工作台不支持环境安装确认');
    }
    const prepared = await environment.prepareInstall({
      planId: input.planId, planHash: input.planHash, itemIds: input.itemIds, feature: input.feature,
    });
    if (getEngineDir() !== engineDir) fail('APPROVAL_STALE', '引擎目录已切换');
    const decision = {
      type: 'install_environment', planId: prepared.planId, planHash: prepared.planHash,
      itemIds: prepared.itemIds, feature: prepared.feature ?? null, scope: prepared.scope,
      projectDir: prepared.projectDir ?? null,
    };
    if (resolving) fail('APPROVAL_PENDING', '另一项审批正在提交');
    const existing = current(ENVIRONMENT_KEY);
    if (existing) {
      if (JSON.stringify(existing.decision) === JSON.stringify(decision)) return existing;
      fail('APPROVAL_PENDING', '已有待确认的环境安装请求，请先在对话中确认或取消');
    }
    const request = {
      id: randomUUID(), projectDir: prepared.projectDir ?? null, engineDir, stage: 'environment',
      serial: 0, revision: null, decision, reviewFiles: [], missingReviewFiles: [],
      reviewMarkdown: prepared.reviewMarkdown ?? '', environmentPlan: prepared.preview ?? null,
      expiresAt: Date.now() + PENDING_TTL_MS,
    };
    pending.set(ENVIRONMENT_KEY, request);
    return request;
  }

  async function propose(input) {
    const type = input?.type;
    if (!APPROVAL_TYPES.includes(type)) fail('INVALID_INPUT', '不支持该审批操作');
    const projectDir = typeof input?.projectDir === 'string' ? input.projectDir.trim() : '';
    const engineDir = getEngineDir();
    if (type === 'install_environment') return await proposeEnvironment(input, engineDir);
    if (!projectDir) fail('NO_PROJECT', '必须显式提供 projectDir');
    if (type === 'restore_script') return await proposeRestore(input, projectDir, engineDir);
    const engine = await getEngine();
    const status = await runOperation(engine, 'status', { projectDir }, ['status']);
    if (!Number.isSafeInteger(status.serial)) fail('ENGINE_UPDATE_REQUIRED', '请更新并重新构建工作流引擎');
    const decision = approvalDecision(input, status);
    const review = await findReviewFiles(projectDir, status);
    if (getEngineDir() !== engineDir) fail('APPROVAL_STALE', '引擎目录已切换');
    const existing = current(projectDir);
    if (resolving) fail('APPROVAL_PENDING', '另一项审批正在提交');
    if (existing && existing.serial > status.serial) fail('APPROVAL_STALE', '已为更新的项目状态发起审批');
    if (existing && existing.serial === status.serial) {
      if (JSON.stringify(existing.decision) === JSON.stringify(decision)) return Object.assign(existing, review);
      fail('APPROVAL_PENDING', '请先在 MiniMax Code 中处理该项目已有的审批请求');
    }
    const request = {
      id: randomUUID(), projectDir, engineDir, stage: status.stage, serial: status.serial,
      revision: status.revision, output: decision.type === 'release' ? status.output ?? status.master : undefined,
      decision, ...review, expiresAt: Date.now() + PENDING_TTL_MS,
    };
    pending.set(projectDir, request);
    return request;
  }

  async function resolve(id, response) {
    if (response !== 'approve' && response !== 'reject') fail('INVALID_INPUT', '无效的审批结果');
    let key = null;
    for (const [entry, request] of pending) { if (request.id === id) { key = entry; break; } }
    const request = key === null ? null : current(key);
    if (resolving || !request || request.id !== id) fail('APPROVAL_STALE', '审批已过期、已作废或已处理');
    if (response === 'reject') { pending.delete(key); return { status: 'rejected' }; }
    resolving = true;
    try {
      if (getEngineDir() !== request.engineDir) fail('APPROVAL_STALE', '审批已过期、已作废或引擎已切换');
      if (current(key) !== request) fail('APPROVAL_STALE', '审批已过期、已作废或引擎已切换');
      if (request.decision.type === 'install_environment') {
        if (typeof environment?.applyInstall !== 'function') fail('COMMAND_NOT_ALLOWED', '当前工作台不支持环境安装执行');
        const result = await environment.applyInstall({ ...request.decision });
        return { status: 'approved', result };
      }
      const engine = await getEngine();
      if (request.decision.type === 'restore_script') {
        const preview = request.restorePreview;
        const args = {
          projectDir: request.projectDir, planId: preview.planId, planHash: preview.planHash,
          targetCommit: preview.target.commit, expiresAt: preview.expiresAtMs,
          expectedSerial: request.serial, expectedRevision: request.revision,
          expectedHead: preview.current?.head ?? null,
          ...(preview.note ? { note: preview.note } : {}),
        };
        const result = await runOperation(engine, 'script-restore', args, ['script-restore']);
        return { status: 'approved', result };
      }
      const result = await runOperation(engine, 'human-decide', {
        projectDir: request.projectDir, decision: request.decision, expectedSerial: request.serial,
      }, ['human-decide']);
      return { status: 'approved', result };
    } finally {
      pending.delete(key);
      resolving = false;
    }
  }

  return { propose, resolve, invalidate };
}
