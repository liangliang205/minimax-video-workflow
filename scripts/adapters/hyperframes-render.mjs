import { dirname, resolve } from 'node:path';
import { flags, input, invoke, main, required } from './cli.mjs';

await main(async () => {
  const values = flags(['input', 'output', 'hyperframes-bin', 'role', 'quality', 'timeline', 'materials', 'duration', 'aspect-ratio', 'resolution']);
  const html = await input(values.input, 'input');
  const bin = await input(values['hyperframes-bin'] ?? process.env.MVW_HYPERFRAMES_BIN, 'hyperframes-bin');
  const output = resolve(required(values.output, 'output'));
  const quality = values.quality ?? 'delivery';
  const role = values.role ?? 'shot';
  const timeline = JSON.parse(values.timeline ?? '[]');
  const materials = JSON.parse(values.materials ?? '[]');
  if (!['draft', 'delivery'].includes(quality) || !['shot', 'master'].includes(role) || !Array.isArray(timeline) || !Array.isArray(materials)) {
    throw new Error('Invalid HyperFrames quality, role or timeline/materials arrays');
  }
  for (const clip of timeline) {
    if (!Number.isFinite(clip.in) || !Number.isFinite(clip.out) || !(clip.out > clip.in)) throw new Error('Invalid timeline range');
    await input(clip.localPath, 'timeline.localPath');
  }
  for (const material of materials) await input(material, 'material');
  const env = {
    ...process.env, MVW_RENDER_ROLE: role,
    MVW_RENDER_TIMELINE: JSON.stringify(timeline), MVW_RENDER_MATERIALS: JSON.stringify(materials),
    MVW_RENDER_DURATION: values.duration ?? '', MVW_RENDER_ASPECT_RATIO: values['aspect-ratio'] ?? '',
    MVW_RENDER_RESOLUTION: values.resolution ?? '',
  };
  return invoke(process.execPath, [bin, 'render', '-c', html, '-o', output, '-q', quality], output, values['dry-run'], { cwd: dirname(html), env });
});

