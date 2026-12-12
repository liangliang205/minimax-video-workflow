import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { flags, input, locate, main, required } from './cli.mjs';

const run = promisify(execFile);

async function probe(file, ffprobe) {
  const { stdout } = await run(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=avg_frame_rate,width,height:format=duration', '-of', 'json', file,
  ], { shell: false, windowsHide: true, timeout: 120000 });
  const spec = JSON.parse(stdout);
  const stream = spec.streams?.[0];
  const [numerator, denominator = 1] = String(stream?.avg_frame_rate ?? '0/1').split('/').map(Number);
  return {
    fps: denominator ? numerator / denominator : 0,
    width: stream?.width ?? 0,
    height: stream?.height ?? 0,
    duration: Number(spec.format?.duration ?? 0),
  };
}

async function callJson(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  if (!response.ok) throw new Error(url + ' -> ' + response.status + ' ' + text.slice(0, 500));
  return text ? JSON.parse(text) : null;
}

/**
 * ComfyUI frame interpolation (RIFE_VFI) for one video.
 * Loads the source with VideoHelperSuite, interpolates with RIFE and writes an H.264 MP4
 * that keeps size, duration and the original audio while multiplying the frame rate.
 */
await main(async () => {
  const values = flags(['input', 'output', 'server', 'multiplier', 'ckpt', 'ffprobe', 'timeout']);
  const source = await input(values.input, 'input');
  const output = resolve(required(values.output, 'output'));
  if (source === output) throw new Error('Use a separate output file');
  const server = required(values.server ?? 'http://127.0.0.1:8191', 'server').replace(/\/+$/u, '');
  const multiplier = Number(values.multiplier ?? 2);
  if (!Number.isInteger(multiplier) || multiplier < 2 || multiplier > 4) throw new Error('multiplier must be an integer from 2 to 4');
  const ckpt = values.ckpt ?? 'rife49.pth';
  const ffprobe = await locate(values.ffprobe ?? process.env.MVW_FFPROBE ?? 'ffprobe');
  const before = await probe(source, ffprobe);
  if (!before.width || !before.fps || !(before.duration > 0)) throw new Error('Cannot read the source video stream');
  if (values['dry-run']) return { dryRun: true, server, input: source, output, multiplier, ckpt, before };

  const name = 'mvw-interp-' + randomUUID().slice(0, 8) + '-' + basename(source).replace(/[^\w.-]/gu, '_');
  const form = new FormData();
  form.append('image', new Blob([await readFile(source)], { type: 'video/mp4' }), name);
  form.append('type', 'input');
  form.append('overwrite', 'true');
  const uploaded = await callJson(server + '/upload/image', { method: 'POST', body: form });
  const video = uploaded?.subfolder ? uploaded.subfolder + '/' + uploaded.name : uploaded?.name ?? name;

  const workflow = {
    '1': { class_type: 'VHS_LoadVideo', inputs: { video, force_rate: 0, custom_width: 0, custom_height: 0, frame_load_cap: 0, skip_first_frames: 0, select_every_nth: 1 } },
    '2': { class_type: 'RIFE_VFI', inputs: { ckpt_name: ckpt, frames: ['1', 0], clear_cache_after_n_frames: 10, multiplier, fast_mode: true, ensemble: true, scale_factor: 1.0, dtype: 'float16', torch_compile: false, batch_size: 1 } },
    '3': { class_type: 'VHS_VideoCombine', inputs: { images: ['2', 0], frame_rate: Math.round(before.fps * multiplier), loop_count: 0, filename_prefix: 'mvw-interp-' + randomUUID().slice(0, 8), format: 'video/h264-mp4', pingpong: false, save_output: true, audio: ['1', 2] } },
  };
  const submitted = await callJson(server + '/prompt', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: workflow, client_id: randomUUID() }),
  });
  const id = submitted?.prompt_id;
  if (!id) throw new Error('ComfyUI did not return a prompt id');

  const deadline = Date.now() + Number(values.timeout ?? 3600) * 1000;
  let entry;
  while (Date.now() < deadline) {
    entry = (await callJson(server + '/history/' + id))?.[id];
    if (entry?.status?.status_str === 'error') {
      throw new Error('ComfyUI failed: ' + JSON.stringify(entry.status.messages ?? []).slice(0, 1000));
    }
    if (entry?.status?.completed && entry.outputs) break;
    await new Promise(done => setTimeout(done, 3000));
  }
  const files = Object.values(entry?.outputs ?? {}).flatMap(node => node.gifs ?? node.videos ?? node.images ?? []);
  if (!files.length) throw new Error('ComfyUI produced no output file');
  const file = files[0];
  const download = await fetch(server + '/view?filename=' + encodeURIComponent(file.filename) +
    '&subfolder=' + encodeURIComponent(file.subfolder ?? '') + '&type=' + encodeURIComponent(file.type ?? 'output'));
  if (!download.ok) throw new Error('ComfyUI download failed: ' + download.status);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, Buffer.from(await download.arrayBuffer()));
  if (!(await stat(output)).size) throw new Error('Adapter produced an empty output');

  const after = await probe(output, ffprobe);
  if (after.width !== before.width || after.height !== before.height ||
      Math.abs(after.duration - before.duration) > Math.max(0.1, 2 / after.fps) ||
      Math.abs(after.fps - before.fps * multiplier) > 0.5) {
    throw new Error('Interpolation changed size or duration, or did not multiply the frame rate');
  }
  return { output, server, multiplier, ckpt, before, after, comfyFile: file.filename };
});
