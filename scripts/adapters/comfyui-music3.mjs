import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { flags, input, invoke, locate, main, required } from './cli.mjs';

function loopback(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Set --server to a ComfyUI loopback origin, such as http://127.0.0.1:8192');
  }
  return url.origin;
}

async function request(url, options = {}) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000), ...options });
  if (!response.ok) throw new Error('ComfyUI returned HTTP ' + response.status + ': ' + (await response.text()).slice(0, 800));
  return response;
}

async function waitForAudio(server, id, saverId) {
  const expires = Date.now() + 55 * 60_000;
  while (Date.now() < expires) {
    const history = await (await request(server + '/history/' + encodeURIComponent(id))).json();
    const job = history[id];
    if (job) {
      if (job.status?.status_str !== 'success') {
        const detail = job.status?.messages?.find(([name]) => name === 'execution_error')?.[1]?.exception_message;
        throw new Error('ComfyUI music generation failed' + (detail ? ': ' + detail : ''));
      }
      const audio = job.outputs?.[saverId]?.audio?.[0];
      if (!audio || typeof audio.filename !== 'string' || basename(audio.filename) !== audio.filename ||
          !['.flac', '.wav'].includes(extname(audio.filename).toLowerCase()) || audio.type !== 'output') {
        throw new Error('ComfyUI did not return a lossless audio output');
      }
      return audio;
    }
    await delay(2000);
  }
  throw new Error('ComfyUI music generation timed out for prompt ' + id);
}

function findNode(graph, type) {
  const nodes = Object.entries(graph).filter(([, node]) => node?.class_type === type && node.inputs);
  if (nodes.length !== 1) throw new Error('Expected one ' + type + ' node in the ComfyUI API workflow');
  return nodes[0];
}

function hasCaptionSections(text) {
  return ['Global Metadata', 'Vocal Details', 'Arrangement'].every(label =>
    new RegExp('(?:^|\\r?\\n)\\s*(?:#{1,6}\\s*)?' + label.replace(/\s+/gu, '\\s+') + '\\b', 'u').test(text));
}

async function renderWithServer(server, values, workflow, output, description) {
  const graph = JSON.parse(await readFile(workflow, 'utf8'));
  const [, textEncoder] = findNode(graph, 'MiniMaxMusic3TextEncode');
  const [saverId, saver] = findNode(graph, 'SaveAudio');
  const duration = Number(values.duration ?? textEncoder.inputs.max_duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('--duration must be positive seconds');
  const maxDuration = Math.min(300, Math.max(0.04, duration));
  textEncoder.inputs.max_duration = maxDuration;
  const instrumental = !values.lyrics || values.lyrics.trim() === '[Instrumental]';
  textEncoder.inputs.caption = hasCaptionSections(description) ? description : [
    'Global Metadata: Music for a video soundtrack. ' + description,
    instrumental
      ? 'Vocal Details: Entirely instrumental. No vocals, spoken words, humming, or vocal samples.'
      : 'Vocal Details: Sung lead vocal following the provided lyrics; section tags mark the song structure.',
    'Arrangement: Keep room for narration, with an unobtrusive lead and a smooth opening and ending.',
  ].join('\n\n');
  if (values.lyrics) textEncoder.inputs.lyrics = values.lyrics;
  if (extname(output).toLowerCase() !== '.wav') throw new Error('ComfyUI BGM output must use the .wav extension');
  const ffmpeg = await locate(values.ffmpeg ?? 'ffmpeg');
  if (values['dry-run']) return { dryRun: true, server, workflow, output, duration: maxDuration };

  const clientId = randomUUID();
  saver.inputs.filename_prefix = 'audio/mvw-bgm-' + clientId;
  const submitted = await (await request(server + '/prompt', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, prompt: graph }),
  })).json();
  const id = required(submitted.prompt_id, 'ComfyUI prompt_id');
  const audio = await waitForAudio(server, id, saverId);
  const query = new URLSearchParams({ filename: audio.filename, subfolder: audio.subfolder ?? '', type: audio.type });
  const file = await request(server + '/view?' + query);
  await mkdir(dirname(output), { recursive: true });
  const scratch = await mkdtemp(join(dirname(output), '.comfy-music3-'));
  try {
    const raw = join(scratch, 'generated' + extname(audio.filename));
    const wave = join(scratch, 'bgm.wav');
    await writeFile(raw, Buffer.from(await file.arrayBuffer()), { flag: 'wx' });
    await invoke(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', raw, '-map', '0:a:0', '-c:a', 'pcm_s24le', wave], wave, false);
    await rename(wave, output);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return { output, promptId: id };
}

await main(async () => {
  const values = flags(['prompt', 'lyrics', 'output', 'script', 'executable', 'workflow', 'model', 'server', 'duration', 'ffmpeg']);
  const workflow = await input(values.workflow ?? process.env.MVW_COMFYUI_MUSIC_WORKFLOW, 'workflow');
  const output = resolve(required(values.output, 'output'));
  const description = required(values.prompt, 'prompt');
  const server = values.server ?? (values.executable ? undefined : process.env.MVW_COMFYUI_MUSIC_SERVER);
  if (server) return renderWithServer(loopback(server), values, workflow, output, description);

  const executable = required(values.executable ?? process.env.MVW_COMFYUI_MUSIC_EXECUTABLE, 'executable');
  const script = values.script ?? process.env.MVW_COMFYUI_MUSIC_SCRIPT;
  const args = script ? [await input(script, 'script')] : [];
  args.push('--workflow', workflow, '--prompt', description, '--output', output);
  if (values.lyrics) args.push('--lyrics', values.lyrics);
  if (values.model) args.push('--model', values.model);
  return invoke(executable, args, output, values['dry-run']);
});

