import type { Providers } from '../schemas/providers.js';
import type { Executor } from '../cli/exec-runner.js';
import { MiniMaxHttp, type Fetcher, type VideoPayload } from './http-client.js';
import { MmxRunner } from './mmx-runner.js';
import { WorkflowError } from '../storage/fs-store.js';

export class HybridProvider {
  readonly http: MiniMaxHttp;
  readonly mmx: MmxRunner;

  constructor(readonly config: Providers['minimax'], dependencies: { fetch?: Fetcher; exec?: Executor; now?: () => number; key?: () => string | undefined } = {}) {
    this.http = new MiniMaxHttp(config, dependencies.fetch, dependencies.now, dependencies.key);
    this.mmx = new MmxRunner(config, dependencies.exec);
  }

  transport(operation: string, requiresHttp = false): 'http' | 'mmx_cli' {
    if (requiresHttp || this.config.defaultTransport === 'http') return 'http';
    if (this.mmx.supports(operation)) return 'mmx_cli';
    if (this.config.defaultTransport === 'mmx_cli') {
      throw new WorkflowError('PROVIDER_REJECTED', 'Missing MMX command: ' + operation);
    }
    return 'http';
  }

  video(payload: VideoPayload) {
    const requiresHttp = payload.content.length !== 1 || !this.mmx.supports('queryVideo');
    const text = payload.content.find(item => item.type === 'text');
    const transport = this.transport('video', requiresHttp);
    const result = transport === 'http' ? this.http.video(payload) : this.mmx.run('video', { ...payload, prompt: text?.text });
    return { transport, result };
  }

  queryVideo(taskId: string, transport: 'http' | 'mmx_cli' = 'http') {
    return transport === 'http' ? this.http.queryVideo(taskId) : this.mmx.run('queryVideo', { taskId });
  }

  image(payload: Record<string, unknown>) {
    return this.transport('image', payload.reference_image !== undefined) === 'http'
      ? this.http.image(payload)
      : this.mmx.run('image', payload, this.config.image.timeoutMs);
  }

  speech(payload: Record<string, unknown>) {
    const subtitleEnable = typeof payload.subtitle_enable === 'boolean' ? payload.subtitle_enable : this.config.speech.subtitleEnable;
    const subtitleType = typeof payload.subtitle_type === 'string' ? payload.subtitle_type : this.config.speech.subtitleType;
    const request: Record<string, unknown> = { model: this.config.speech.defaultModel, ...payload, subtitle_enable: subtitleEnable };
    if (subtitleEnable) request.subtitle_type = subtitleType;
    else delete request.subtitle_type;
    return this.transport('speech') === 'http' ? this.http.speech(request) : this.mmx.run('speech', request);
  }
}

