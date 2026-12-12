import { resolve } from 'node:path';
import { flags, input, invoke, main, required } from './cli.mjs';

await main(async () => {
  const values = flags(['input', 'output', 'python', 'script', 'model', 'min-mbps', 'ffprobe']);
  const source = await input(values.input, 'input');
  const output = resolve(required(values.output, 'output'));
  if (source === output) throw new Error('Use a separate output file');
  const script = await input(values.script ?? process.env.MVW_COMFYUI_UPSCALE_SCRIPT, 'script');
  const executable = required(values.python ?? process.env.MVW_COMFYUI_PYTHON, 'python');
  const model = values.model ?? 'seedvr2';
  const mbps = Number(values['min-mbps'] ?? 0);
  if (!['animevideo', 'seedvr2'].includes(model) || !Number.isFinite(mbps) || mbps < 0) throw new Error('Invalid model or min-mbps');
  const args = [...(executable === 'py' ? ['-3'] : []), '-X', 'utf8', '-u', script, source, '--output', output, '--model', model, '--min-mbps', String(mbps)];
  const result = await invoke(executable, args, output, values['dry-run']);
  if (!values['dry-run']) {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { locate } = await import('./cli.mjs');
    const ffprobe = await locate(values.ffprobe ?? process.env.MVW_FFPROBE ?? 'ffprobe');
    const { stdout } = await promisify(execFile)(ffprobe, [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=bit_rate', '-of', 'json', output,
    ], { shell: false, windowsHide: true, timeout: 30000 });
    const spec = JSON.parse(stdout);
    const stream = spec.streams[0];
    if (!stream || Math.max(stream.width, stream.height) < 2048 || (mbps > 0 && !(Number(spec.format.bit_rate) / 1e6 >= mbps))) {
      throw new Error('Upscale output did not reach the requested 2K resolution or bitrate');
    }
  }
  return result;
});

