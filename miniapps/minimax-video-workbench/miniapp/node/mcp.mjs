import { MCP_COMMANDS, errorPayload, runOperation } from './engine.mjs';
import { approvalTool, applyApprovalTool } from './approvals.mjs';
import { FEATURE_IDS } from './env-doctor.mjs';

const PROTOCOL = '2025-06-18';

/** Always-available tool so the Agent can configure the engine directory without a page form. */
export const engineTool = {
  name: 'mvw_configure_engine',
  description: 'Validate and save the local workflow engine directory (the folder containing dist/index.js) for the video workbench. Use when the workbench reports the engine is not ready or the user asks to change the workflow repository path.',
  inputSchema: {
    type: 'object', required: ['engineDir'], additionalProperties: false,
    properties: { engineDir: { type: 'string', minLength: 1 } },
  },
};

/** Explicit local post-processing gate, exposed to the Agent instead of a page form. */
export const upscaleTool = {
  name: 'mvw_request_shot_upscale',
  description: '只在用户明确要求时登记 AI 镜头逐段 2K 超分。省略 shotIds 表示全部 AI 镜头。已发布项目只增加可复用素材。用 next 和 run-workers 逐段执行。',
  inputSchema: { type: 'object', required: ['projectDir'], additionalProperties: false, properties: {
    projectDir: { type: 'string', minLength: 1 },
    shotIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
    model: { type: 'string', enum: ['seedvr2','animevideo'] },
  } },
};

export const interpolationTool = {
  name: 'mvw_request_interpolate',
  description: 'Record an explicit user request to frame-interpolate specific shots and/or the master with local ComfyUI RIFE. Call only after the user explicitly asks for frame interpolation in this conversation. This records the request and unlocks the gated interpolate stage; it does not run the worker immediately.',
  inputSchema: {
    type: 'object', required: ['projectDir'], additionalProperties: false,
    properties: {
      projectDir: { type: 'string', minLength: 1 },
      shotIds: { type: 'array', items: { type: 'string', minLength: 1 }, default: [] },
      master: { type: 'boolean', default: false },
      multiplier: { type: 'integer', enum: [2, 3, 4], default: 2 },
      shotMultipliers: { type: 'object', additionalProperties: { type: 'integer', enum: [2, 3, 4] } },
      allowStacking: { type: 'boolean', default: false },
    },
  },
};

const featureSchema = { type: 'string', enum: FEATURE_IDS };

/** Read-only environment report; available even when the engine build is missing. */
export const envReportTool = {
  name: 'mvw_environment_report',
  description: 'Return the structured, redacted environment report (tools, services, nodes, weights and feature impact). Read-only: no downloads, no service starts and no paid calls. Available even when the engine is not built.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { feature: featureSchema, exportLogs: { type: 'boolean', default: false } },
  },
};

/** Read-only installation plan generation. Approval and execution go through mvw_request_approval, native ask_user and mvw_apply_approval. */
export const envPlanTool = {
  name: 'mvw_environment_plan',
  description: 'Generate a reviewable installation plan for missing environment items. Generating a plan does not download software or write configuration. After presenting the plan, call mvw_request_approval with type=install_environment, this planId, planHash and the selected itemIds; post its reviewMarkdown, confirm through the native ask_user questionnaire, then call mvw_apply_approval.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { feature: featureSchema, scope: { type: 'string', enum: ['global', 'project'] }, projectDir: { type: 'string' } },
  },
};

/** Read-only verification: keeps path, service, model and real execution levels distinct. */
export const envVerifyTool = {
  name: 'mvw_environment_verify',
  description: 'Re-check one feature after installation or configuration. Distinguishes path/tool, service, model weights and real execution. Never triggers paid calls or enables other enhancements.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { feature: featureSchema, projectDir: { type: 'string' } },
  },
};

/** Read-only installation progress for the latest or a named environment job. */
export const envJobTool = {
  name: 'mvw_environment_job',
  description: 'Read the status, per-item results and post-install verification of an environment installation job started by mvw_apply_approval. Read-only; never starts or cancels a job.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { jobId: { type: 'string', minLength: 1, maxLength: 80 } },
  },
};

/** Managed MCP: ticket tools plus explicit requests. Human approvals stay behind the prepared request flow. */
export function mcpTools(module) {
  const allowed = new Set(module.operations.filter(operation => MCP_COMMANDS.includes(operation.command)).map(item => item.name));
  return module.toolDefinitions()
    .filter(tool => allowed.has(tool.name))
    .map(tool => ({ ...tool, description: tool.description + '（工作台托管 MCP；必须显式传 projectDir）' }));
}

function requireProjectDir(args) {
  const projectDir = typeof args?.projectDir === 'string' ? args.projectDir.trim() : '';
  if (!projectDir) {
    const error = new Error('必须显式提供 projectDir：工作台不再按对话回退到上一次的项目目录');
    error.code = 'NO_PROJECT';
    throw error;
  }
  return projectDir;
}

import { findingsTool } from './agent-findings.mjs';

export function createMcpHandler({ getEngine, recordEnvironment, approvals, getVersion, configureEngine, onProjectCreated,
  environmentReport, environmentPlan, environmentVerify, environmentJob }) {
  return async function handleMcp(request, response) {
    const send = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (request.headers.origin && request.headers.origin !== 'http://' + request.headers.host) return send(403);
    if (request.method !== 'POST') return send(405);
    if (!request.headers['content-type']?.startsWith('application/json')) return send(415);
    let bytes = 0;
    const parts = [];
    for await (const part of request) {
      bytes += part.length;
      if (bytes > 10 * 1024 * 1024) return send(413);
      parts.push(Buffer.from(part));
    }
    let message;
    try { message = JSON.parse(Buffer.concat(parts).toString()); }
    catch { return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return send(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
    }
    if (message.id === undefined) return send(202);
    const ok = result => send(200, { jsonrpc: '2.0', id: message.id, result });
    switch (message.method) {
      case 'initialize':
        return ok({ protocolVersion: PROTOCOL, capabilities: { tools: {} },
          serverInfo: { name: 'video-workbench', version: getVersion?.() ?? '0.0.0' } });
      case 'ping': return ok({});
      case 'tools/list': {
        const engine = await getEngine().catch(() => null);
        const environmentTools = [findingsTool, envReportTool, envPlanTool, envVerifyTool, envJobTool];
        const tools = engine
          ? [...mcpTools(engine.module), approvalTool, applyApprovalTool, interpolationTool, upscaleTool, engineTool, ...environmentTools]
          : [engineTool, ...environmentTools];
        return ok({ tools });
      }
      case 'tools/call': {
        const name = message.params?.name;
        try {
          const args = { ...(message.params?.arguments ?? {}) };
          if (name === engineTool.name) {
            if (typeof configureEngine !== 'function') {
              const error = new Error('当前工作台不支持从对话配置引擎'); error.code = 'COMMAND_NOT_ALLOWED'; throw error;
            }
            const engineDir = typeof args.engineDir === 'string' ? args.engineDir.trim() : '';
            if (!engineDir) { const error = new Error('engineDir 不能为空'); error.code = 'INVALID_INPUT'; throw error; }
            const result = await configureEngine(engineDir);
            return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'configured', ...result,
              message: '工作流引擎已配置并验证，重新获取工具列表后即可使用工单工具。' }) }] });
          }
          if (name === approvalTool.name) {
            const request = await approvals.propose(args);
            const kind = request.decision?.type;
            const message = kind === 'restore_script'
              ? '先在当前 MiniMax Code 对话的普通消息中贴出 reviewMarkdown 的恢复预览摘要（目标版本、保留与复核内容、发布归档），再使用原生 ask_user 问卷确认恢复或取消。仅收到明确确认后才调用 mvw_apply_approval。项目尚未变更。'
              : kind === 'install_environment'
                ? '先在当前 MiniMax Code 对话的普通消息中贴出 reviewMarkdown 的安装清单（项目、版本、来源、下载大小、写入位置与权限），再使用原生 ask_user 问卷明确确认安装或取消。仅收到明确确认后才调用 mvw_apply_approval。尚未下载或写入任何内容。'
                : '先在当前 MiniMax Code 对话的普通消息中贴出 reviewMarkdown 里的本地文件链接，再使用原生 ask_user 问卷。仅收到问卷答案后才调用 mvw_apply_approval。项目尚未变更。';
            return ok({ content: [{ type: 'text', text: JSON.stringify({
              ok: true, status: 'pending', requestId: request.id, projectDir: request.projectDir,
              revision: request.revision, decision: request.decision, output: request.output,
              restorePreview: request.restorePreview, environmentPlan: request.environmentPlan,
              expiresAt: request.expiresAt,
              reviewFiles: request.reviewFiles, reviewMarkdown: request.reviewMarkdown, missingReviewFiles: request.missingReviewFiles,
              message,
            }) }] });
          }
          if (name === applyApprovalTool.name) {
            const { requestId, response } = args;
            const result = await approvals.resolve(requestId, response);
            return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result }) }] });
          }
          if (name === findingsTool.name) {
            return ok({ content: [{ type: 'text', text: JSON.stringify(await recordEnvironment(args)) }] });
          }
          if (name === envReportTool.name) {
            if (typeof environmentReport !== 'function') throw new Error('环境报告当前不可用');
            const report = await environmentReport({ feature: typeof args.feature === 'string' ? args.feature : undefined, exportLogs: args.exportLogs === true });
            return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: true, report }) }] });
          }
          if (name === envPlanTool.name) {
            if (typeof environmentPlan !== 'function') throw new Error('环境计划当前不可用');
            const result = await environmentPlan({
              feature: typeof args.feature === 'string' ? args.feature : undefined,
              scope: args.scope, projectDir: typeof args.projectDir === 'string' ? args.projectDir : undefined,
            });
            return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result,
              message: '计划不会下载软件或写入配置。请向用户列出计划项，调用 mvw_request_approval（type=install_environment，传入 planId、planHash 与用户选择的 itemIds），贴出返回的 reviewMarkdown，并用原生 ask_user 明确确认后再调用 mvw_apply_approval。' }) }] });
          }
          if (name === envJobTool.name) {
            if (typeof environmentJob !== 'function') throw new Error('环境任务查询当前不可用');
            const job = await environmentJob({ jobId: typeof args.jobId === 'string' ? args.jobId : undefined });
            return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: true, job }) }] });
          }
          if (name === envVerifyTool.name) {
            if (typeof environmentVerify !== 'function') throw new Error('环境复检当前不可用');
            const verification = await environmentVerify({
              feature: typeof args.feature === 'string' ? args.feature : undefined,
              projectDir: typeof args.projectDir === 'string' ? args.projectDir : undefined,
            });
            return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: true, ...verification }) }] });
          }
          const engine = await getEngine();
          if (name === upscaleTool.name) {
            const projectDir = requireProjectDir(args);
            const decision = { type: 'request_upscale', shotIds: args.shotIds, model: args.model };
            const result = await runOperation(engine, 'human-decide', { projectDir, decision }, ['human-decide']);
            return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: true, result }) }] });
          }
          if (name === interpolationTool.name) {
            const projectDir = requireProjectDir(args);
            const shotIds = Array.isArray(args.shotIds)
              ? args.shotIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()) : [];
            const master = args.master === true;
            const multiplier = args.multiplier ?? 2;
            if (!shotIds.length && !master) {
              const error = new Error('请至少指定一个镜头或选择成片母版'); error.code = 'INVALID_INPUT'; throw error;
            }
            if (![2, 3, 4].includes(multiplier)) {
              const error = new Error('插帧倍率仅支持 2、3 或 4'); error.code = 'INVALID_INPUT'; throw error;
            }
            const shotMultipliers = {};
            if (args.shotMultipliers && typeof args.shotMultipliers === 'object' && !Array.isArray(args.shotMultipliers)) {
              for (const [id, value] of Object.entries(args.shotMultipliers)) {
                if (!shotIds.includes(id)) {
                  const error = new Error('shotMultipliers 只能指定本次请求的镜头'); error.code = 'INVALID_INPUT'; throw error;
                }
                if (![2, 3, 4].includes(value)) {
                  const error = new Error('插帧倍率仅支持 2、3 或 4'); error.code = 'INVALID_INPUT'; throw error;
                }
                shotMultipliers[id] = value;
              }
            }
            const decision = { type: 'request_interpolate', shotIds, master, multiplier,
              ...(Object.keys(shotMultipliers).length ? { shotMultipliers } : {}),
              ...(args.allowStacking === true ? { allowStacking: true } : {}) };
            const result = await runOperation(engine, 'human-decide', { projectDir, decision }, ['human-decide']);
            return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'requested', result }) }] });
          }
          const operation = engine.module.operations.find(item => item.name === name);
          if (!operation || !MCP_COMMANDS.includes(operation.command)) throw new Error('未知或未授权的工具：' + name);
          args.projectDir = requireProjectDir(args);
          const result = await runOperation(engine, operation.command, args, MCP_COMMANDS);
          if (operation.command === 'project-init' && typeof onProjectCreated === 'function') {
            try { await onProjectCreated(args.projectDir); } catch { /* binding an open workbench is best effort */ }
          }
          return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: true, result }) }] });
        } catch (error) {
          return ok({ isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: errorPayload(error) }) }] });
        }
      }
      default:
        return send(200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Unknown method' } });
    }
  };
}
