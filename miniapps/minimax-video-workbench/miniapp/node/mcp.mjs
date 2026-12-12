import { MCP_COMMANDS, errorPayload, runOperation } from './engine.mjs';

const PROTOCOL = '2025-06-18';

/** Managed MCP: ticket tools only. Human approval is never exposed to the Agent. */
export function mcpTools(module) {
  const allowed = new Set(module.operations.filter(operation => MCP_COMMANDS.includes(operation.command)).map(item => item.name));
  return module.toolDefinitions()
    .filter(tool => allowed.has(tool.name))
    .map(tool => ({ ...tool, description: tool.description + '（工作台托管 MCP）' }));
}

export function createMcpHandler({ getEngine, getSettings, saveSettings }) {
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
      parts.push(part);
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
          serverInfo: { name: 'video-workbench', version: '0.1.0' } });
      case 'ping': return ok({});
      case 'tools/list': {
        const engine = await getEngine().catch(() => null);
        return ok({ tools: engine ? mcpTools(engine.module) : [] });
      }
      case 'tools/call': {
        const name = message.params?.name;
        try {
          const engine = await getEngine();
          const operation = engine.module.operations.find(item => item.name === name);
          if (!operation || !MCP_COMMANDS.includes(operation.command)) throw new Error('未知或未授权的工具：' + name);
          const args = { ...(message.params?.arguments ?? {}) };
          if (typeof args.projectDir !== 'string' || !args.projectDir.trim()) args.projectDir = getSettings().projectDir ?? '';
          if (!args.projectDir) throw new Error('尚未选择项目目录');
          const result = await runOperation(engine, operation.command, args, MCP_COMMANDS);
          if (operation.command === 'project-init') await saveSettings({ projectDir: args.projectDir });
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
