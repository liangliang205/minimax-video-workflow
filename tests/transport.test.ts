import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MiniMaxHttp, filesTtlMs, type VideoContent, type VideoPayload } from '../src/minimax/http-client.js';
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
    expect(calls[6].body).toMatchObject({ model: 'MiniMax-H3-Image', disable_prompt_enhanced: true });
    expect(calls[7].body).toMatchObject({ reference_image: ['mm_file://ref'] });
    expect(calls[7].body).not.toHaveProperty('disable_prompt_enhanced');
    expect(calls[8].body).toMatchObject({ model: 'speech-2.8-hd', subtitle_enable: true, subtitle_type: 'word' });
    expect(calls[9].body).toMatchObject({ model: 'music-3.0', is_instrumental: true, audio_setting: { sample_rate: 44100, format: 'wav' } });
    expect(() => http.video({
      ...payload, content: [...payload.content,
        { type: 'image_url', role: 'first_frame', image_url: { url: 'mm_file://a' } },
        { type: 'audio_url', role: 'reference_audio', audio_url: { url: 'mm_file://b' } }],
    })).toThrow(/INVALID_VIDEO_PAYLOAD/);
    const text: VideoContent = { type: 'text', text: 'Soft light across a quiet room' };
    const nineImages: VideoContent[] = Array.from({ length: 9 }, (_, index) => ({
      type: 'image_url', role: 'reference_image', image_url: { url: 'mm_file://img-' + index },
    }));
    const threeAudio: VideoContent[] = Array.from({ length: 3 }, (_, index) => ({
      type: 'audio_url', role: 'reference_audio', audio_url: { url: 'mm_file://audio-' + index },
    }));
    const oneVideo: VideoContent = { type: 'video_url', role: 'reference_video', video_url: { url: 'mm_file://video' } };
    expect(() => http.video({ ...payload, content: [text, ...nineImages, ...threeAudio, oneVideo] })).toThrow(/INVALID_VIDEO_PAYLOAD.*max 12/);
    expect(() => http.video({ ...payload, content: [text, ...threeAudio] })).toThrow(/INVALID_VIDEO_PAYLOAD.*paired/);
    expect(fetcher).toHaveBeenCalledTimes(10);
  });

  it('honours configured speech subtitle defaults and per-call overrides', async () => {
    const calls: Record<string, unknown>[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      calls.push(typeof init?.body === 'string' ? JSON.parse(init.body) : {});
      return Response.json({ base_resp: { status_code: 0 } });
    });
    const sentence = new MiniMaxHttp({
      ...base.minimax,
      speech: { defaultModel: 'speech-2.8-hd', subtitleEnable: true, subtitleType: 'sentence' },
    }, fetcher, Date.now, () => 'mock');
    await sentence.speech({ text: 'Hello', voice_setting: { voice_id: 'mock' } });
    expect(calls[0]).toMatchObject({ subtitle_enable: true, subtitle_type: 'sentence' });
    const disabled = new MiniMaxHttp({
      ...base.minimax,
      speech: { defaultModel: 'speech-2.8-hd', subtitleEnable: false, subtitleType: 'word' },
    }, fetcher, Date.now, () => 'mock');
    await disabled.speech({ text: 'Hello', voice_setting: { voice_id: 'mock' } });
    expect(calls[1]).toMatchObject({ subtitle_enable: false });
    expect(calls[1]).not.toHaveProperty('subtitle_type');
    await sentence.speech({ text: 'Hello', voice_setting: { voice_id: 'mock' }, subtitle_enable: false, subtitle_type: 'word' });
    expect(calls[2]).toMatchObject({ subtitle_enable: false });
    expect(calls[2]).not.toHaveProperty('subtitle_type');
  });

  it('sends vocal music lyrics and configured audio settings, and rejects invalid requests', async () => {
    const calls: Record<string, unknown>[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      calls.push(typeof init?.body === 'string' ? JSON.parse(init.body) : {});
      return Response.json({ data: { audio: '0102' } });
    });
    const http = new MiniMaxHttp({
      ...base.minimax,
      music: { ...base.minimax.music, isInstrumental: false, sampleRate: 32000 },
    }, fetcher, Date.now, () => 'mock');
    await http.music({ prompt: 'Warm ballad', lyrics: '[Verse]\nHello' });
    expect(calls[0]).toMatchObject({
      model: 'music-3.0', is_instrumental: false, lyrics: '[Verse]\nHello',
      audio_setting: { sample_rate: 32000, bitrate: 256000, format: 'wav' },
    });
    await http.music({ prompt: 'Warm ballad', lyrics: '[Verse]\nHello', is_instrumental: true, audio_setting: { bitrate: 128000 } });
    expect(calls[1]).toMatchObject({
      is_instrumental: true, audio_setting: { sample_rate: 32000, bitrate: 128000, format: 'wav' },
    });
    expect(calls[1]).not.toHaveProperty('lyrics');
    expect(() => http.music({ prompt: 'Warm ballad' })).toThrow(/INVALID_MUSIC_REQUEST.*lyrics/);
    expect(() => http.music({ prompt: 'x'.repeat(2001), is_instrumental: true })).toThrow(/INVALID_MUSIC_REQUEST.*2000/);
    const instrumental = new MiniMaxHttp(base.minimax, fetcher, Date.now, () => 'mock');
    expect(() => instrumental.music({ prompt: ' ', is_instrumental: true })).toThrow(/INVALID_MUSIC_REQUEST.*prompt is required/);
  });

  it('keeps explicit H3-Image enhancement switches while edits never send one', async () => {
    const calls: { path: string; body: Record<string, unknown> | undefined }[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push({ path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      return Response.json({ task_id: 'mock' });
    });
    const http = new MiniMaxHttp(base.minimax, fetcher, Date.now, () => 'never-real');
    await http.image({ model: 'MiniMax-H3-Image', prompt: 'A quiet room', area: '2K', disable_prompt_enhanced: false });
    await http.image({ model: 'MiniMax-H3-Image', prompt: 'Keep the jacket', reference_image: 'mm_file://ref', disable_prompt_enhanced: false });
    expect(calls.map(call => call.path)).toEqual(['/v1/images/generations', '/v1/images/edits']);
    expect(calls[0].body?.disable_prompt_enhanced).toBe(false);
    expect(calls[1].body).not.toHaveProperty('disable_prompt_enhanced');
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
    const cliTools = JSON.parse(lines.pop()!).result as { name: string }[];
    // The unconfirmed restore write tool exists for the workbench approval flow only; MCP must never expose it.
    expect(tools).toEqual(cliTools.filter(tool => tool.name !== 'mvw_script_restore'));
    expect(cliTools.map(tool => tool.name)).toContain('mvw_script_restore');
    expect(tools.map(tool => tool.name)).not.toContain('mvw_script_restore');
    expect(await runCli(['guide'], value => lines.push(value))).toBe(0);
    expect(client.getInstructions()).toBe(lines.pop());
    const blocked = await client.callTool({ name: 'mvw_script_restore', arguments: { projectDir: root() } });
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).toContain('HUMAN_CONFIRMATION_REQUIRED');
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
  const submissions: any[] = [];
  const server = createHttpServer(async (req, res) => {
    const path = new URL(req.url!, 'http://localhost');
    calls.push(path.pathname);
    if (req.method === 'POST' && path.pathname === '/prompt') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      submissions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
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
    const wrapped = submissions[0].prompt['13'].inputs;
    expect(wrapped.caption).toContain('Global Metadata');
    expect(wrapped.caption).toContain('Warm piano under dialogue');
    expect(wrapped.caption).toContain('Entirely instrumental');
    expect(wrapped.max_duration).toBe(12);
    expect(submissions[0].prompt['6'].inputs.unet_name).toContain('int8_convrot');
    expect(readFileSync(output).toString('ascii', 8, 12)).toBe('WAVE');

    const caption = '### Global Metadata\nWarm\n\n### Vocal Details\nSung\n\n### Arrangement\nSoft ending';
    const vocalOut = join(dir, 'bgm-vocal.wav');
    const common = argv.slice(0, argv.indexOf('--prompt'));
    await execute(process.execPath, [
      ...common, '--prompt', caption, '--lyrics', '[Verse]\nHello', '--duration', '12', '--output', vocalOut,
    ]);
    const sung = submissions[1].prompt['13'].inputs;
    expect(sung.caption).toBe(caption);
    expect(sung.lyrics).toBe('[Verse]\nHello');
    expect(sung.max_duration).toBe(12);
    expect(calls).toEqual(['/prompt', '/history/test-bgm', '/view', '/prompt', '/history/test-bgm', '/view']);
    expect(readFileSync(vocalOut).toString('ascii', 8, 12)).toBe('WAVE');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
  }
});

