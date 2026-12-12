import { readFileSync } from 'node:fs';
export function getGuide() {
  return readFileSync(new URL('../../agent-kit/skills/minimax-video-workflow/SKILL.md', import.meta.url), 'utf8')
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
}

