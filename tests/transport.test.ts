import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MiniMaxHttp, filesTtlMs, type VideoPayload } from '../src/minimax/http-client.js';
import { HybridProvider } from '../src/minimax/hybrid-provider.js';
import { createServer } from '../src/mcp/server.js';
import { Orchestrator } from '../src/engine/orchestrator.js';
import { runCli } from '../src/cli/mvw.js';
import { loadConfig } from '../src/config/resolve-config.js';
import { execute } from '../src/cli/exec-runner.js';

const base = loadConfig(fileURLToPath(new URL('../config/providers.example.yaml', import.meta.url)));
const roots: string[] = [];
function root() {
  const value = mkdtempSync(join(tmpdir(), 'mvw-transport-'));
  roots.push(value);
  return value;
}
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

const payload: VideoPayload = {
  model: 'MiniMax-H3', duration: 4, resolution: '768P', ratio: '16:9',
  content: [{ type: 'text', text: 'Soft light across a quiet room' }],
};

describe('MiniMax requests with an injected fetch', () => {
  it('uploads as multipart, caches by content/purpose, then expires entries at six days', async () => {
    const dir = root();
    const image = join(dir, 'reference.png');
    const same = join(dir, 'same.png');
    const cache = join(dir, 'cache.json');
    writeFileSync(image, 'mock image');
    writeFileSync(same, 'mock image');
    let now = 100;
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      expect(init?.body).toBeInstanceOf(FormData);
      expect((init?.body as FormData).get('file')).toBeInstanceOf(Blob);
      return Response.json({ file: { file_id: 'f' + fetcher.mock.calls.length } });
    });
    const http = new MiniMaxHttp(base.minimax, fetcher, () => now, () => 'mock');
    expect(await http.upload(image, 'video_generation_input', cache)).toBe('mm_file://f1');
    now += filesTtlMs - 1;
    expect(await http.upload(same, 'video_generation_input', cache)).toBe('mm_file://f1');
    expect(await http.upload(same, 'image_generation_input', cache)).toBe('mm_file://f2');
    now++;
    expect(await http.upload(image, 'video_generation_input', cache)).toBe('mm_file://f3');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('sends the H3, context, regeneration, image, speech and music contracts without retry', async () => {
    const calls: { path: string; method?: string; body: Record<string, unknown> | undefined }[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push({ path, method: init?.method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      if (path === '/v1/images/edits') throw new TypeError('mock connection loss');
      return Response.json({ task_id: 'mock', base_resp: { status_code: 0 } });
    });
    const http = new MiniMaxHttp(base.minimax, fetcher, Date.now, () => 'never-real');
    await http.video(payload);
    await http.queryVideo('mock/task');
    await http.listVideos({ status: 'Success' });
    await http.contextIR({ model: payload.model, content: payload.content });
    await http.regenerate({ source_task_id: 'mock' });
    await http.regenerate({ base_video: 'mm_file://existing' });
    await http.image({ model: 'MiniMax-H3-Image', prompt: 'A quiet room', area: '2K', n: 1 });
    await expect(http.image({
      model: 'MiniMax-H3-Image', prompt: 'Change the lighting', reference_image: 'mm_file://ref', disable_prompt_enhanced: true,
    })).rejects.toThrow('mock connection loss');
    await http.speech({ text: 'Hello', voice_setting: { voice_id: 'mock' } });
    await http.music({ prompt: 'Gentle instrumental textures' });
    expect(calls.map(call => call.path)).toEqual([
      '/v2/video_generation', '/v2/query/video_generation/mock%2Ftask', '/v2/list/video_generation',
      '/v2/h3_context_ir', '/v2/video_regeneration', '/v2/video_regeneration', '/v1/images/generations',
      '/v1/images/edits', '/v1/t2a_v2', '/v1/music_generation',
    ]);
    expect(calls[0].body).toMatchObject({ generate_audio: true, ratio: '16:9' });
    expect(calls[7].body).toMatchObject({ reference_image: ['mm_file://ref'] });
    expect(calls[7].body).not.toHaveProperty('disable_prompt_enhanced');
    expect(calls[8].body).toMatchObject({ model: 'speech-2.8-hd', subtitle_enable: true, subtitle_type: 'word' });
    expect(calls[9].body).toMatchObject({ model: 'music-3.0', is_instrumental: true, audio_setting: { sample_rate: 44100, format: 'wav' } });
    expect(() => http.video({
      ...payload, content: [...payload.content,
        { type: 'image_url', role: 'first_frame', image_url: { url: 'mm_file://a' } },
        { type: 'audio_url', role: 'reference_audio', audio_url: { url: 'mm_file://b' } }],
    })).toThrow(/INVALID_VIDEO_PAYLOAD/);
    expect(fetcher).toHaveBeenCalledTimes(10);
  });

  it('uses the mocked CLI for configured simple video and HTTP for full V2 references', async () => {
    const fakeExec = vi.fn(async () => ({ stdout: JSON.stringify({ task_id: 'from-mock-cli' }), stderr: '' }));
    const fakeFetch = vi.fn<typeof fetch>(async () => Response.json({ task_id: 'from-mock-fetch' }));
    const hybrid = new HybridProvider({
      ...base.minimax,
      mmxExecutable: 'mock-mmx',
      mmxCommands: { video: ['video', '{{prompt}}'], queryVideo: ['query', '{{taskId}}'] },
    }, { exec: fakeExec, fetch: fakeFetch, key: () => 'mock' });
    const simple = hybrid.video(payload);
    expect(simple.transport).toBe('mmx_cli');
    expect(await simple.result).toMatchObject({ task_id: 'from-mock-cli' });
    const r2va = hybrid.video({ ...payload, content: [...payload.content, {
      type: 'image_url', role: 'reference_image', image_url: { url: 'mm_file://mock' },
    }] });
    expect(r2va.transport).toBe('http');
    expect(await r2va.result).toMatchObject({ task_id: 'from-mock-fetch' });
    expect(fakeExec).toHaveBeenCalledExactlyOnceWith('mock-mmx', ['video', 'Soft light across a quiet room'], { timeout: 120000 });
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });
});

it('publishes identical operation schemas and driving instructions through MCP and CLI', async () => {
  const fakeFetch = vi.fn<typeof fetch>(async () => { throw new Error('network use was unexpected'); });
  const engine = new Orchestrator(base, { fetch: fakeFetch });
  const server = createServer(engine);
  const client = new Client({ name: 'test-client', version: '1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  try {
    await client.connect(clientTransport);
    const lines: string[] = [];
    expect(await runCli(['tools'], value => lines.push(value))).toBe(0);
    const { tools } = await client.listTools();
    expect(tools).toEqual(JSON.parse(lines.pop()!).result);
    expect(tools).toHaveLength(7);
    expect(await runCli(['guide'], value => lines.push(value))).toBe(0);
    expect(client.getInstructions()).toBe(lines.pop());
    const result = await client.callTool({ name: 'mvw_status', arguments: { projectDir: root() } });
    expect(result.isError).toBe(true);
    expect(fakeFetch).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
  }
});

it('runs all adapter dry-runs with failing stand-ins that must never be started', async () => {
  const dir = root();
  const input = join(dir, 'fixture.html');
  const stub = join(dir, 'fixture.mjs');
  const workflows = join(dir, 'workflow.json');
  const output = join(dir, 'out.mp4');
  writeFileSync(input, '<!doctype html><title>Fixture</title>');
  writeFileSync(stub, 'throw new Error("must not start");');
  writeFileSync(workflows, '{}');
  const path = (file: string) => fileURLToPath(new URL('../scripts/adapters/' + file, import.meta.url));
  const commands = [
    [process.execPath, path('hyperframes-render.mjs'), '--input', input, '--output', output, '--hyperframes-bin', stub],
    [process.execPath, path('vsr.mjs'), '--input', input, '--output', output, '--executable', process.execPath, '--script', stub],
    [process.execPath, path('comfyui-upscale.mjs'), '--input', input, '--output', output, '--python', process.execPath, '--script', stub],
    [process.execPath, path('comfyui-music3.mjs'), '--prompt', 'Mock', '--output', output, '--executable', process.execPath, '--workflow', workflows],
    [...(process.platform === 'win32' ? ['py', '-3'] : ['python3']), path('diffusers-music3.py'),
      '--model', 'mock-model', '--prompt', 'Mock', '--output', output],
  ];
  const results = await Promise.all(commands.map(([command, ...argv]) => execute(command, [...argv, '--dry-run'])));
  for (const result of results) expect(JSON.parse(result.stdout)).toMatchObject({ dryRun: true, output });
});


it('submits the MiniMax Music3 graph to a loopback ComfyUI and saves a WAV', async () => {
  const { createServer: createHttpServer } = await import('node:http');
  const { readFileSync } = await import('node:fs');
  const dir = root();
  const original = join(dir, 'fixture.flac');
  const output = join(dir, 'bgm.wav');
  await execute('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '0.1', '-y', original]);
  const calls: string[] = [];
  let submitted: any;
  const server = createHttpServer(async (req, res) => {
    const path = new URL(req.url!, 'http://localhost');
    calls.push(path.pathname);
    if (req.method === 'POST' && path.pathname === '/prompt') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      submitted = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ prompt_id: 'test-bgm' }));
    } else if (path.pathname === '/history/test-bgm') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        'test-bgm': { status: { status_str: 'success' },
          outputs: { '35': { audio: [{ filename: 'fixture.flac', subfolder: 'audio', type: 'output' }] } } },
      }));
    } else if (path.pathname === '/view' && path.searchParams.get('type') === 'output') {
      res.end(readFileSync(original));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  try {
    const address = server.address() as { port: number };
    const argv = [
      fileURLToPath(new URL('../scripts/adapters/comfyui-music3.mjs', import.meta.url)), '--server', 'http://127.0.0.1:' + address.port,
      '--workflow', fileURLToPath(new URL('../config/comfyui-music3.api.json', import.meta.url)),
      '--prompt', 'Warm piano under dialogue', '--duration', '12', '--output', output,
    ];
    expect(JSON.parse((await execute(process.execPath, [...argv, '--dry-run'])).stdout)).toMatchObject({ dryRun: true, duration: 12 });
    expect(calls).toHaveLength(0);
    expect(JSON.parse((await execute(process.execPath, argv)).stdout)).toEqual({ output, promptId: 'test-bgm' });
    expect(calls).toEqual(['/prompt', '/history/test-bgm', '/view']);
    expect(submitted.prompt['13'].inputs.caption).toContain('Warm piano under dialogue');
    expect(submitted.prompt['13'].inputs.max_duration).toBe(12);
    expect(submitted.prompt['6'].inputs.unet_name).toContain('int8_convrot');
    expect(readFileSync(output).toString('ascii', 8, 12)).toBe('WAVE');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
  }
});

