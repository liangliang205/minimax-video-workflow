import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const config = resolve(process.argv[2] ?? resolve(root, 'config/providers.yaml'));
const skill = resolve(root, 'agent-kit/skills/minimax-video-workflow/SKILL.md');
process.stdout.write(JSON.stringify({
  mcpServers: {
    'minimax-video-workflow': {
      command: process.execPath,
      args: [resolve(root, 'dist/mcp/server.js'), '--config', config],
    },
  },
}, null, 2) + '\n');
process.stderr.write('MiniMax Code skill: ' + skill + '\n');

