import { MCP_COMMANDS, errorPayload, runOperation } from './engine.mjs';
import { approvalTool, applyApprovalTool } from './approvals.mjs';

const PROTOCOL = '2025-06-18';

/** Managed MCP: ticket tools only. Human approval is never exposed to the Agent. */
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

export function createMcpHandler({ getEngine, approvals, getVersion }) {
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
        return ok({ tools: engine ? [...mcpTools(engine.module), approvalTool, applyApprovalTool] : [] });
      }
      case 'tools/call': {
        const name = message.params?.name;
        try {
          const args = { ...(message.params?.arguments ?? {}) };
          if (name === approvalTool.name) {
            const request = await approvals.propose(args);
            return ok({ content: [{ type: 'text', text: JSON.stringify({
              ok: true, status: 'pending', requestId: request.id, projectDir: request.projectDir,
              revision: request.revision, decision: request.decision, output: request.output,
              reviewFiles: request.reviewFiles, reviewMarkdown: request.reviewMarkdown, missingReviewFiles: request.missingReviewFiles,
              message: '先在当前 MiniMax Code 对话的普通消息中贴出 reviewMarkdown 里的本地文件链接，再使用原生 ask_user 问卷。仅收到问卷答案后才调用 mvw_apply_approval。项目尚未变更。',
            }) }] });
          }
          if (name === applyApprovalTool.name) {
            const { requestId, response } = args;
            const result = await approvals.resolve(requestId, response);
            return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result }) }] });
          }
          const engine = await getEngine();
          const operation = engine.module.operations.find(item => item.name === name);
          if (!operation || !MCP_COMMANDS.includes(operation.command)) throw new Error('未知或未授权的工具：' + name);
          args.projectDir = requireProjectDir(args);
          const result = await runOperation(engine, operation.command, args, MCP_COMMANDS);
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
