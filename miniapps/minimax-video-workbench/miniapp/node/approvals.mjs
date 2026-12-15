import { randomUUID } from 'node:crypto';
import { runOperation } from './engine.mjs';
import { resolveInside } from './paths.mjs';

const actions = {
  approve_script: 'script_checkpoint',
  approve_references: 'references_checkpoint',
  approve_shot: 'human_checkpoint',
  reject_shot: 'human_checkpoint',
  release: 'release_checkpoint',
};

export const approvalTool = {
  name: 'mvw_request_approval',
  description: 'Prepare a checkpoint decision for one explicit project. First post its reviewMarkdown file links as a visible chat message, then use the native ask_user questionnaire with Approve and Reject choices. This tool does not execute the decision.',
  inputSchema: {
    type: 'object', required: ['type', 'projectDir'], additionalProperties: false,
    properties: {
      type: { enum: Object.keys(actions) },
      projectDir: { type: 'string', minLength: 1 },
      shotId: { type: 'string' },
      in: { type: 'number', minimum: 0 },
      out: { type: 'number', exclusiveMinimum: 0 },
      feedback: { type: 'string', maxLength: 4000 },
    },
  },
};

export const applyApprovalTool = {
  name: 'mvw_apply_approval',
  description: 'Apply or discard a prepared checkpoint decision. Call with approve only after the user selects Approve in the native MiniMax Code questionnaire for this exact request. Select reject if the user rejects. Never treat a tool call, lack of a reply, or general consent as approval.',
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
  if (status.stage !== actions[type] || status.blocker !== 'BLOCKED_BY_HUMAN_CHECKPOINT') {
    fail('APPROVAL_STALE', '当前项目不在此审批检查点');
  }
  if (status.stage !== 'human_checkpoint') return { type };
  const shotId = status.active_shot_id;
  if (!shotId || (input.shotId !== undefined && input.shotId !== shotId)) {
    fail('APPROVAL_STALE', '待审镜头已变化，请刷新项目');
  }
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
    status.stage === 'script_checkpoint' || status.stage === 'references_checkpoint'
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
export function createApprovals({ getEngine, getEngineDir }) {
  const pending = new Map();
  let resolving = false;

  function current(projectDir) {
    const request = pending.get(projectDir);
    if (request && (request.expiresAt <= Date.now() || request.engineDir !== getEngineDir())) pending.delete(projectDir);
    return pending.get(projectDir) ?? null;
  }

  async function propose(input) {
    const projectDir = typeof input?.projectDir === 'string' ? input.projectDir.trim() : '';
    if (!projectDir) fail('NO_PROJECT', '必须显式提供 projectDir');
    const engineDir = getEngineDir();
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
      decision, ...review, expiresAt: Date.now() + 15 * 60 * 1000,
    };
    pending.set(projectDir, request);
    return request;
  }

  async function resolve(id, response) {
    if (response !== 'approve' && response !== 'reject') fail('INVALID_INPUT', '无效的审批结果');
    let projectDir = null;
    for (const [dir, request] of pending) { if (request.id === id) { projectDir = dir; break; } }
    const request = projectDir === null ? null : current(projectDir);
    if (resolving || !request || request.id !== id) fail('APPROVAL_STALE', '审批已过期或已处理');
    if (response === 'reject') { pending.delete(projectDir); return { status: 'rejected' }; }
    resolving = true;
    try {
      const engine = await getEngine();
      if (current(projectDir) !== request) fail('APPROVAL_STALE', '审批已过期或引擎已切换');
      const result = await runOperation(engine, 'human-decide', {
        projectDir: request.projectDir, decision: request.decision, expectedSerial: request.serial,
      }, ['human-decide']);
      return { status: 'approved', result };
    } finally {
      pending.delete(projectDir);
      resolving = false;
    }
  }

  return { propose, resolve };
}
