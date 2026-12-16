// Zero-paid connectivity check: plugin backend + real engine (no paid provider calls).
import { createRequestHandler } from '../miniapps/minimax-video-workbench/miniapp/node/server.mjs';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dataDir = await mkdtemp(join(tmpdir(), 'mvw-real-'));
const context = { pluginRoot: join(root, 'miniapps/minimax-video-workbench'), dataDir, signal: new AbortController().signal, logger: { info() {} } };
const app = createRequestHandler(context);
await app.init();
const server = createServer((request, response) => { void app.handle(request, response); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const workspace = dataDir;
const ws = { 'x-mvw-workspace': workspace };
const post = async (path, body) => (await fetch(base + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...ws }, body: JSON.stringify(body),
})).json();

const settings = await (await fetch(base + '/api/settings', { headers: ws })).json();
const tools = await (await fetch(base + '/mcp/video-workbench', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
})).json();
const projectDir = join(dataDir, 'real-demo');
const init = await post('/api/operation', {
  command: 'project-init',
  args: { projectDir, project: { project_id: 'real_demo', resolution: '768P', aspectRatio: '16:9', budgetCap: 50, initMode: 'm4_default' },
    sourceBrief: '零付费连通性验证' },
});
const status = await post('/api/operation', { command: 'status' });
const next = await post('/api/operation', { command: 'next' });
console.log(JSON.stringify({
  engineReady: settings.engineReady, engineDir: settings.engineDir,
  mcpTools: tools.result.tools.map(tool => tool.name),
  initStage: init.result?.stage ?? init.error, statusStage: status.result?.stage ?? status.error,
  nextCode: next.result?.code ?? next.error,
}, null, 2));
server.close();
