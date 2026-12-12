import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import type { z } from 'zod';
export function zodJson(schema: z.AnyZodObject) {
  return toJsonSchemaCompat(schema, { strictUnions: true, pipeStrategy: 'input' });
}
