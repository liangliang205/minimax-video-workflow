import { z } from 'zod';
import type { Orchestrator } from '../engine/orchestrator.js';
import { compactLevelSchema } from '../engine/project-compact.js';
import { decisionSchema, workerSchema } from '../engine/workflow-state.js';
import { initModeSchema, scriptSchema } from '../schemas/script.js';
import { projectSchema } from '../schemas/project.js';
import { zodJson } from '../schemas/json-schema.js';
import { WorkflowError } from '../storage/fs-store.js';

const projectDir = z.string().trim().min(1);
const base = z.object({ projectDir }).strict();
function op<S extends z.AnyZodObject>(
  command: string, description: string, schema: S, run: (orchestrator: Orchestrator, args: z.output<S>) => unknown,
) {
  return {
    name: 'mvw_' + command.replaceAll('-', '_'), command, description, schema,
    invoke: (orchestrator: Orchestrator, raw: unknown) => run(orchestrator, schema.parse(raw)),
  };
}

export const operations = [
  op('project-init', 'Create a video project and optionally import revision 1 of an external script. budgetCap and resolution are optional; AI video resolution is chosen per shot at the video_prompt stage.', base.extend({
    project: projectSchema.extend({ initMode: initModeSchema.optional() }),
    sourceBrief: z.string().optional(), script: scriptSchema.optional(), initMode: initModeSchema.optional(),
  }), (engine, a) => engine.projectInit(a.projectDir, a.project, a.sourceBrief, a.script, a.initMode)),
  op('status', 'Report stage, active shot, blockers, assets and estimated spend.', base, (engine, a) => engine.status(a.projectDir)),
  op('next', 'Return the only legal next ticket, worker, or human checkpoint.', base, (engine, a) => engine.next(a.projectDir)),
  op('submit', 'Validate and submit the current ticket result.', base.extend({
    ticketId: z.string().uuid(), result: z.record(z.unknown()),
  }), (engine, a) => engine.submit(a.projectDir, a.ticketId, a.result)),
  op('run-workers', 'Run only the currently eligible deterministic worker.', base.extend({
    operation: workerSchema.optional(),
  }), (engine, a) => engine.runWorkers(a.projectDir, a.operation)),
  op('human-decide', 'Record a human decision at a checkpoint or an explicit authorized action.', base.extend({
    decision: decisionSchema,
    expectedSerial: z.number().int().nonnegative().optional(),
  }), (engine, a) => engine.humanDecide(a.projectDir, a.decision, a.expectedSerial)),
  op('import-script', 'Import an external canonical YAML or JSON script during the initial stage.', base.extend({
    script: scriptSchema.optional(), scriptPath: z.string().min(1).optional(),
  }), (engine, a) => {
    if ((a.script === undefined) === (a.scriptPath === undefined)) {
      throw new WorkflowError('INVALID_INPUT', 'Supply exactly one of script or scriptPath');
    }
    return engine.importScript(a.projectDir, a.script, a.scriptPath);
  }),
  op('script-versions', 'List read-only script version history from this project own Git repository (never reads the workflow source repo, never writes).', base.extend({
    query: z.string().trim().max(120).optional(),
    cursor: z.string().trim().max(32).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }), (engine, a) => engine.scriptVersions(a.projectDir, {
    ...(a.query === undefined ? {} : { query: a.query }),
    ...(a.cursor === undefined ? {} : { cursor: a.cursor }),
    ...(a.limit === undefined ? {} : { limit: a.limit }),
  })),
  op('script-version', 'Read one historical script version with its director markdown (read-only).', base.extend({
    commit: z.string().trim().regex(/^[0-9a-fA-F]{7,64}$/),
  }), (engine, a) => engine.scriptVersion(a.projectDir, a.commit)),
  op('script-diff', 'Compare two historical script versions structurally and as line text (read-only).', base.extend({
    from: z.string().trim().regex(/^[0-9a-fA-F]{7,64}$/),
    to: z.string().trim().regex(/^[0-9a-fA-F]{7,64}$/),
  }), (engine, a) => engine.scriptDiff(a.projectDir, a.from, a.to)),
  op('script-restore-preview', 'Prepare a read-only restore preview and short-lived plan for restoring a historical script version as the next revision. Never writes the project; present the preview to the user and obtain explicit confirmation through the workbench approval flow.', base.extend({
    targetCommit: z.string().trim().regex(/^[0-9a-fA-F]{7,64}$/),
    note: z.string().trim().max(500).optional(),
  }), (engine, a) => engine.scriptRestorePreview(a.projectDir, {
    targetCommit: a.targetCommit, ...(a.note === undefined ? {} : { note: a.note }),
  })),
  op('script-restore', 'Apply a script restore plan prepared by a fresh preview. Only the workbench approval flow may call this after the user explicitly confirms; never expose it as a direct agent tool.', base.extend({
    planId: z.string().trim().min(1).max(80),
    planHash: z.string().trim().regex(/^[a-f0-9]{64}$/i),
    targetCommit: z.string().trim().regex(/^[0-9a-fA-F]{7,64}$/),
    note: z.string().trim().max(500).optional(),
    expiresAt: z.number().int().positive(),
    expectedSerial: z.number().int().nonnegative(),
    expectedRevision: z.number().int().nonnegative(),
    expectedHead: z.string().trim().regex(/^[0-9a-fA-F]{40}$/).nullable(),
  }), (engine, a) => engine.scriptRestore(a.projectDir, {
    planId: a.planId, planHash: a.planHash, targetCommit: a.targetCommit,
    ...(a.note === undefined ? {} : { note: a.note }),
    expiresAtMs: a.expiresAt, expectedSerial: a.expectedSerial, expectedRevision: a.expectedRevision,
    expectedHead: a.expectedHead ? a.expectedHead.toLowerCase() : null,
  })),
  op('project-compact', 'Inspect or compact intermediate project artifacts (l1 lossless dedup, l2 archive compaction, l3 cold archive). Defaults to dryRun: true; always preview with dryRun: true and confirm with the user before setting dryRun: false.', base.extend({
    level: compactLevelSchema.default('l2'),
    dryRun: z.boolean().default(true),
    keepShotHistory: z.number().int().min(0).max(20).optional(),
    allowUnreleased: z.boolean().optional(),
  }), (engine, a) => engine.projectCompact(a.projectDir, {
    level: a.level,
    dryRun: a.dryRun,
    ...(a.keepShotHistory === undefined ? {} : { keepShotHistory: a.keepShotHistory }),
    ...(a.allowUnreleased === undefined ? {} : { allowUnreleased: a.allowUnreleased }),
  })),
];

export function toolDefinitions() {
  return operations.map(({ name, description, schema }) => ({ name, description, inputSchema: zodJson(schema) }));
}

export function errorResult(error: unknown) {
  return {
    code: error instanceof WorkflowError ? error.code : error instanceof z.ZodError ? 'INVALID_INPUT' : 'WORKFLOW_ERROR',
    message: error instanceof Error ? error.message : String(error),
  };
}

