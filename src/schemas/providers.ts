import { z } from 'zod';
import { h3ModelSchema, h3ResolutionSchema, imageModelSchema } from './script.js';

/** `{{var}}` placeholders are substituted by the exec runner; every var must be provided there. */
const placeholder = /\{\{\s*[A-Za-z_][A-Za-z0-9_.]*\s*\}\}/gu;
const envRef = /^(?:\{\{env\.[A-Za-z_][A-Za-z0-9_]*\}\}|[A-Za-z_][A-Za-z0-9_]*)$/u;

export const transportSchema = z.enum(['http', 'mmx_cli', 'hybrid']);
export type Transport = z.infer<typeof transportSchema>;

const commandTemplateSchema = z
  .array(z.string())
  .min(1, 'Command templates need at least the executable/argv head');
const commandMapSchema = z.record(z.string().min(1), commandTemplateSchema);

export const localToolSchema = z
  .object({
    executable: z.string().trim().min(1),
    args: z.array(z.string()).default([]),
  })
  .strict();
export type LocalTool = z.infer<typeof localToolSchema>;

export const minimaxSchema = z
  .object({
    baseUrl: z.string().url(),
    apiKeyEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u, 'apiKeyEnv must be an environment variable name'),
    defaultTransport: transportSchema,
    mmxExecutable: z.string().trim().min(1).optional(),
    /** argv templates per logical MMX command, with `{{var}}` placeholders. */
    mmxCommands: commandMapSchema.optional(),
    video: z
      .object({
        defaultModel: h3ModelSchema,
        draftModel: h3ModelSchema.optional(),
        defaultResolution: h3ResolutionSchema,
        enableContextIR: z.boolean().default(true),
        estimatedCostPerSec: z.number().finite().nonnegative(),
      })
      .strict(),
    image: z
      .object({
        defaultModel: imageModelSchema,
        /** Official requirement: >= 600s (H3-Image is non-idempotent). */
        timeoutMs: z.number().int().min(600_000),
        maxRetries: z.literal(0),
        estimatedCost: z.number().finite().nonnegative(),
      })
      .strict(),
    speech: z
      .object({
        defaultModel: z.string().trim().min(1),
        subtitleEnable: z.boolean().default(true),
        subtitleType: z.enum(['word', 'sentence']).default('word'),
        /** Legacy per-line estimate, used only when estimatedCostPer10kChars is absent. */
        estimatedCost: z.number().finite().nonnegative().optional(),
        /** Cost per 10,000 billed characters (CJK = 2, everything else = 1; official mainland pricing). */
        estimatedCostPer10kChars: z.number().finite().nonnegative().optional(),
      })
      .strict(),
    asr: z
      .object({
        model: z.string().trim().min(1),
        responseFormat: z.enum(['json', 'verbose_json', 'srt', 'vtt']).default('verbose_json'),
        timestampLevel: z.enum(['word', 'sentence']).default('word'),
      })
      .strict(),
    music: z
      .object({
        localModel: z.string().min(1).optional(),
        mode: z.enum(['api', 'local_comfyui', 'local_diffusers', 'local_sglang', 'local_file']),
        model: z.string().trim().min(1),
        fallbackMode: z.enum(['local_comfyui', 'local_diffusers', 'local_sglang', 'local_file']).optional(),
        localFile: z.string().trim().min(1).optional(),
        sglangUrl: z.string().url().optional(),
        vramProfile: z.enum(['auto', 'full_24g', 'cpu_offload_22g', 'stream_8g']).default('auto'),
        isInstrumental: z.boolean().default(true),
        sampleRate: z.union([z.literal(16000), z.literal(24000), z.literal(32000), z.literal(44100)]).default(44100),
      })
      .strict(),
    files: z
      .object({
        cacheTtlDays: z.literal(6).default(6),
      })
      .strict()
      .default({}),
  })
  .strict()
  .superRefine((minimax, context) => {
    const issue = (path: (string | number)[], message: string) =>
      context.addIssue({ code: z.ZodIssueCode.custom, path, message });
    if (minimax.defaultTransport !== 'http' && !minimax.mmxExecutable && !minimax.mmxCommands) {
      issue(['mmxExecutable'], `${minimax.defaultTransport} transport requires mmxExecutable or mmxCommands`);
    }
    for (const [name, argv] of Object.entries(minimax.mmxCommands ?? {})) {
      argv.forEach((arg, index) => {
        if (/[\r\n\0]/u.test(arg)) issue(['mmxCommands', name, index], 'command arguments must not contain newlines or NUL');
      });
    }
  });

export const providersSchema = z
  .object({
    generationMode: z.enum(['host', 'platform']).default('host'),
    minimax: minimaxSchema,
    tools: z
      .object({
        ffmpeg: z.string().trim().min(1),
        ffprobe: z.string().trim().min(1),
        hyperframes: localToolSchema.optional(),
        vsr: localToolSchema.optional(),
        upscale: localToolSchema.optional(),
        interpolate: localToolSchema.optional(),
        local_comfyui: localToolSchema.optional(),
        local_diffusers: localToolSchema.optional(),
      })
      .strict(),
    /** Free-form selection-by-name profiles (used by `project.yaml#profiles`). */
    profiles: z.record(z.string().min(1), z.unknown()).default({}),
  })
  .strict();

export type Providers = z.infer<typeof providersSchema>;
export type MinimaxConfig = Providers['minimax'];

export function commandPlaceholders(argv: string[]): string[] {
  return argv.flatMap(arg => [...arg.matchAll(placeholder)].map(match => match[0].slice(2, -2).trim()));
}

export function isEnvReference(value: string): boolean {
  return envRef.test(value.trim());
}

/** Substitute `{{var}}` tokens. Unknown vars throw so a misconfigured template can never send `{{x}}` to a CLI. */
export function renderCommandTemplate(argv: string[], vars: Record<string, string | number | boolean>): string[] {
  return argv.map(arg =>
    arg.replace(placeholder, (token: string) => {
      const name = token.slice(2, -2).trim();
      if (!Object.hasOwn(vars, name)) throw new Error(`Missing command template variable: ${name}`);
      return String(vars[name]);
    }),
  );
}
