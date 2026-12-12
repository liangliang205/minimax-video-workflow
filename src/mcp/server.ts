import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { getGuide } from '../agent/guide.js';
import { errorResult, operations, toolDefinitions } from '../api/operations.js';
import { loadConfig } from '../config/resolve-config.js';
import { Orchestrator } from '../engine/orchestrator.js';
import { WorkflowError } from '../storage/fs-store.js';

export function createServer(engine: Orchestrator) {
  const server = new Server({ name: 'minimax-video-workflow', version: '0.1.0' }, {
    capabilities: { tools: {} }, instructions: getGuide(),
  });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolDefinitions() }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const operation = operations.find(item => item.name === params.name);
      if (!operation) throw new WorkflowError('TOOL_NOT_FOUND', params.name);
      const result = await operation.invoke(engine, params.arguments ?? {});
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, result }) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: errorResult(error) }) }] };
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  try {
    await createServer(new Orchestrator(loadConfig(args[0] === '--config' ? args[1] : args[0]))).connect(new StdioServerTransport());
  } catch (error) {
    process.stderr.write(JSON.stringify(errorResult(error)) + '\n');
    process.exitCode = 1;
  }
}

