import { z } from 'zod';
import type { Orchestrator } from '../engine/orchestrator.js';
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

