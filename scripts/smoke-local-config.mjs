import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MediaTools } from '../dist/engine/media.js';
import { loadConfig, packageRoot } from '../dist/config/resolve-config.js';
import { execute, interpolate } from '../dist/cli/exec-runner.js';

const dir = await mkdtemp(join(tmpdir(), 'mvw-smoke-'));
try {
  const local = process.argv[2] ?? process.env.MVW_PROVIDER_CONFIG ?? resolve(packageRoot, 'config/providers.yaml');
  const useLocal = existsSync(local);
  if (!useLocal && (process.argv[2] || process.env.MVW_PROVIDER_CONFIG)) throw new Error('Configured providers file does not exist');
  const config = loadConfig(useLocal ? local : resolve(packageRoot, 'config/providers.example.yaml'));
  const media = new MediaTools(config.tools);
  const video = join(dir, 'source.mp4');
  await media.ffmpegOutput([
    '-f', 'lavfi', '-i', 'color=c=blue:s=384x288:r=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '1', '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p',
  ], video);
  const spec = await media.probe(video);
  if (spec.width !== 384 || spec.height !== 288 || Math.abs(spec.duration - 1) > 0.05 || !spec.hasAudio) {
    throw new Error('Synthetic video probe failed');
  }
  await media.extractTail(video, join(dir, 'tail.png'), 1);
  const frames = await media.extractReviewFrames(video, join(dir, 'review'));
  if (frames.length !== 5 || frames.some(frame => !existsSync(frame))) throw new Error('Review frame check failed');
  const asr = await media.prepForAsr(video, join(dir, 'asr.wav'));
  const audio = await media.probe(asr);
  if (!audio.hasAudio || audio.sampleRate !== 16000 || audio.channels !== 1) throw new Error('ASR media check failed');

  const html = join(dir, 'fixture.html');
  const stub = join(dir, 'fixture.mjs');
  const workflow = join(dir, 'workflow.json');
  await writeFile(html, '<!doctype html><title>Smoke</title>');
  await writeFile(stub, 'throw new Error("A smoke dry-run must never start this executable");');
  await writeFile(workflow, '{}');
  const adapters = resolve(packageRoot, 'scripts/adapters');
  const output = join(dir, 'contrast.mp4');
  const python = process.platform === 'win32' ? 'py' : 'python3';
  const pythonPrefix = process.platform === 'win32' ? ['-3'] : [];
  const cases = [
    [process.execPath, [join(adapters, 'hyperframes-render.mjs'), '--hyperframes-bin', stub, '--role', 'shot', '--input', html, '--output', output]],
    [process.execPath, [join(adapters, 'hyperframes-render.mjs'), '--hyperframes-bin', stub, '--role', 'master', '--input', html,
      '--output', output, '--timeline', JSON.stringify([{ localPath: video, in: 0, out: 1 }]), '--materials', JSON.stringify([asr])]],
    [process.execPath, [join(adapters, 'vsr.mjs'), '--executable', process.execPath, '--script', stub, '--input', video, '--output', output]],
    [process.execPath, [join(adapters, 'comfyui-upscale.mjs'), '--python', process.execPath, '--script', stub,
      '--input', video, '--output', output, '--model', 'seedvr2']],
    [process.execPath, [join(adapters, 'comfyui-interpolate.mjs'), '--input', video, '--output', output,
      '--server', 'http://127.0.0.1:8191', '--multiplier', '2']],
    [process.execPath, [join(adapters, 'comfyui-music3.mjs'), '--executable', process.execPath, '--workflow', workflow,
      '--prompt', 'Smoke only', '--lyrics', '[Instrumental]', '--output', join(dir, 'bgm.wav')]],
    [python, [...pythonPrefix, join(adapters, 'diffusers-music3.py'), '--model', 'smoke-only', '--prompt', 'Smoke only',
      '--lyrics', '[Instrumental]', '--output', join(dir, 'bgm.wav')]],
  ];
  for (const [exe, argv] of cases) {
    const { stdout } = await execute(exe, [...argv, '--dry-run'], { timeout: 30000 });
    if (JSON.parse(stdout).dryRun !== true) throw new Error('Adapter did not confirm dry-run: ' + argv[0]);
  }
  if (useLocal) {
    for (const role of ['hyperframes', 'vsr', 'upscale', 'interpolate', 'local_comfyui', 'local_diffusers']) {
      const profile = config.tools[role];
      if (!profile) continue;
      const fields = {
        node: process.execPath, packageDir: packageRoot, projectDir: dir, input: role === 'hyperframes' ? html : video,
        output: join(dir, role + (role.startsWith('local_') ? '.wav' : '.mp4')),
        role: 'shot', quality: 'draft', timeline: '[]', materials: '[]', duration: '1', aspectRatio: '4:3', multiplier: '2',
        resolution: '480P', model: role === 'upscale' ? 'seedvr2' : config.minimax.music.localModel,
        prompt: 'Smoke only', lyrics: '[Instrumental]', vramProfile: 'auto', ffmpeg: interpolate(config.tools.ffmpeg, {}),
      };
      const { stdout } = await execute(interpolate(profile.executable, fields),
        [...profile.args.map(arg => interpolate(arg, fields)), '--dry-run'], { cwd: dir, timeout: 30000 });
      if (JSON.parse(stdout).dryRun !== true) throw new Error('Configured adapter did not confirm dry-run: ' + role);
    }
  }
  console.log(JSON.stringify({
    config: useLocal ? 'local' : 'example', miniMaxCalls: 0, adapterDryRuns: cases.length,
    probe: true, extractTail: true, extractReviewFrames: frames.length, prepForAsr: true,
  }));
} finally {
  await rm(dir, { recursive: true, force: true });
}

