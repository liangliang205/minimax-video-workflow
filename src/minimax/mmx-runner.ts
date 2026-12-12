import type { Providers } from '../schemas/providers.js';
import { execute, interpolate, type Executor } from '../cli/exec-runner.js';
import { record } from './http-client.js';
import { WorkflowError } from '../storage/fs-store.js';

export class MmxRunner {
  constructor(private readonly cfg: Providers['minimax'], private readonly exec: Executor = execute) {}

  supports(operation: string): boolean {
    return Boolean(this.cfg.mmxExecutable && this.cfg.mmxCommands?.[operation]);
  }

  async run(operation: string, payload: Record<string, unknown>, timeout?: number) {
    const template = this.cfg.mmxCommands?.[operation];
    if (!this.cfg.mmxExecutable || !template) throw new WorkflowError('PROVIDER_REJECTED', 'MMX operation is not configured: ' + operation);
    const fields: Record<string, string> = { json: JSON.stringify(payload) };
    for (const [key, value] of Object.entries(payload)) {
      if (value !== undefined) fields[key] = typeof value === 'string' ? value : JSON.stringify(value);
    }
    let executable: string;
    let args: string[];
    try {
      executable = interpolate(this.cfg.mmxExecutable, fields);
      args = template.map(value => interpolate(value, fields));
    } catch (error) {
      throw new WorkflowError('PROVIDER_REJECTED', String(error));
    }
    let result: { stdout: string };
    try {
      result = await this.exec(executable, args, { timeout: timeout ?? 120000 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new WorkflowError('PROVIDER_REJECTED', 'MMX executable was not found');
      }
      throw new WorkflowError('PROVIDER_AMBIGUOUS', 'MMX process failed without a confirmed outcome');
    }
    const body = record(JSON.parse(result.stdout));
    if (body.base_resp) {
      const status = record(body.base_resp).status_code;
      if (status !== undefined && Number(status) !== 0) {
        throw new WorkflowError('PROVIDER_AMBIGUOUS', 'Nonzero status from MMX: ' + String(status));
      }
    }
    return body;
  }
}

