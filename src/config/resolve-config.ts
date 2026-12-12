import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { providersSchema } from '../schemas/providers.js';
import { readYaml } from '../storage/fs-store.js';

export const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
export function loadConfig(path?: string) {
  return providersSchema.parse(readYaml(resolve(path ?? process.env.MVW_PROVIDER_CONFIG ?? resolve(packageRoot, 'config/providers.yaml'))));
}

