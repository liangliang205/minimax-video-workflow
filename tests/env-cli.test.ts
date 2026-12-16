import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from '../src/cli/mvw.js';

const roots: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ code: number; text: string; json: any }> {
  const output: string[] = [];
  const code = await runCli(args, text => output.push(text));
  const text = output.join('\n');
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { code, text, json };
}

function fakeRepo(): string {
  const repo = tempDir('mvw-cli-repo-');
  mkdirSync(join(repo, 'config'), { recursive: true });
  mkdirSync(join(repo, 'node_modules'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'minimax-video-workflow', version: '0.1.0' }));
  writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  return repo;
}

describe('mvw CLI environment commands', () => {
  it('doctor reports structured JSON, text and validates usage without network or paid calls', async () => {
    const repo = fakeRepo();
    const dataDir = tempDir('mvw-cli-data-');

    const json = await run(['doctor', '--feature', 'base_tools', '--format', 'json', '--repo', repo, '--data-dir', dataDir]);
    expect(json.code).toBe(0);
    expect(json.json.ok).toBe(true);
    expect(json.json.result.schemaVersion).toBe(1);
    expect(json.json.result.features.map((item: any) => item.id)).toEqual(['base_tools']);
    expect(typeof json.json.result.summary.overall).toBe('string');
    expect(Array.isArray(json.json.result.nextActions)).toBe(true);

    const workbench = await run(['doctor', '--feature', 'workbench', '--repo', repo, '--data-dir', dataDir]);
    expect(workbench.code).toBe(0);
    const workbenchFeature = workbench.json.result.features.find((item: any) => item.id === 'workbench');
    expect(workbenchFeature.checks.some((check: any) => check.id === 'plugin_manifest' && check.status === 'ok')).toBe(true);
    expect(workbenchFeature.checks.find((check: any) => check.id === 'plugin_manifest').version).toMatch(/^\d+\.\d+\.\d+/);

    const text = await run(['doctor', '--feature', 'workbench', '--format', 'text', '--repo', repo, '--data-dir', dataDir]);
    expect(text.code).toBe(0);
    expect(text.text).toContain('总体状态');
    expect(text.text).toContain('工作台与宿主');
    expect(text.json).toBeNull();

    const upscale = await run(['doctor', '--feature', 'upscale', '--repo', repo, '--data-dir', dataDir]);
    expect(upscale.code).toBe(0);
    expect(upscale.json.result.features.map((item: any) => item.id).sort()).toEqual(['base_tools', 'media', 'resources', 'upscale']);

    expect((await run(['doctor', '--feature', 'nope', '--repo', repo])).code).toBe(2);
    expect((await run(['doctor', '--format', 'xml', '--repo', repo])).code).toBe(2);
    expect((await run(['doctor', '--bogus', 'value'])).code).toBe(2);
    expect((await run(['doctor', '--format'])).code).toBe(2);
  });

  it('install-plan only produces a plan until the user approves specific items', async () => {
    const repo = fakeRepo();
    const dataDir = tempDir('mvw-cli-data-');
    const planFile = join(dataDir, 'plan.json');

    const planned = await run(['install-plan', '--feature', 'interpolate', '--repo', repo, '--data-dir', dataDir, '--output', planFile]);
    expect(planned.code).toBe(0);
    expect(planned.json.ok).toBe(true);
    const plan = planned.json.result.plan;
    expect(plan.approval.required).toBe(true);
    expect(plan.summary.automatic).toBe(0);
    expect(plan.items.length).toBeGreaterThan(0);
    expect(plan.items.every((item: any) => item.kind === 'manual' && item.approved === false && item.selected === false)).toBe(true);
    expect(planned.json.result.approval).toBeNull();
    expect(existsSync(planFile)).toBe(true);
    expect(JSON.parse(readFileSync(planFile, 'utf8')).planId).toBe(plan.planId);
    expect(existsSync(join(dataDir, 'env', 'approvals.json'))).toBe(false);

    const itemId = plan.items[0].id;
    const approved = await run(['install-plan', '--feature', 'interpolate', '--repo', repo, '--data-dir', dataDir, '--output', planFile, '--approve', itemId]);
    expect(approved.code).toBe(0);
    const approval = approved.json.result.approval;
    expect(approval.planId).toBe(approved.json.result.plan.planId);
    expect(approval.planHash).toBe(approved.json.result.plan.planHash);
    expect(approval.scope).toBe('global');
    expect(approval.itemIds).toEqual([itemId]);
    expect(typeof approval.itemFingerprints[itemId]).toBe('string');
    expect(existsSync(join(dataDir, 'env', 'approvals.json'))).toBe(true);

    const badApproval = await run(['install-plan', '--feature', 'interpolate', '--repo', repo, '--data-dir', dataDir, '--approve', 'not-in-plan']);
    expect(badApproval.code).toBe(1);
    expect(badApproval.json.ok).toBe(false);
    expect(badApproval.json.error.code).toBe('INVALID_INPUT');

    expect((await run(['install-plan', '--scope', 'project', '--repo', repo])).code).toBe(2);
    expect((await run(['install-plan', '--scope', 'weird', '--repo', repo])).code).toBe(2);

    const projectDir = tempDir('mvw-cli-project-');
    const projectPlan = await run(['install-plan', '--feature', 'interpolate', '--scope', 'project', '--project-dir', projectDir, '--repo', repo, '--data-dir', dataDir, '--approve', itemId]);
    expect(projectPlan.code).toBe(0);
    expect(projectPlan.json.result.plan.scope).toBe('project');
    expect(projectPlan.json.result.plan.projectDir).toBe(resolve(projectDir));
    expect(projectPlan.json.result.approval.scope).toBe('project');
    expect(projectPlan.json.result.approval.projectDir).toBe(resolve(projectDir));
  });

  it('install refuses missing, unknown, cancelled and changed approvals and runs only approved items', async () => {
    const repo = fakeRepo();
    const dataDir = tempDir('mvw-cli-data-');
    const projectDir = tempDir('mvw-cli-project-');
    const planFile = join(dataDir, 'plan.json');

    expect((await run(['install', '--plan', planFile])).code).toBe(2);
    expect((await run(['install', '--approval', 'x'])).code).toBe(2);

    const planned = await run(['install-plan', '--feature', 'interpolate', '--repo', repo, '--data-dir', dataDir, '--output', planFile]);
    expect(planned.code).toBe(0);
    const itemId = planned.json.result.plan.items[0].id;
    const approved = await run(['install-plan', '--feature', 'interpolate', '--repo', repo, '--data-dir', dataDir, '--output', planFile, '--approve', itemId]);
    expect(approved.code).toBe(0);
    const plan = approved.json.result.plan;
    const approval = approved.json.result.approval;

    const missing = await run(['install', '--plan', planFile, '--approval', 'missing-approval', '--data-dir', dataDir]);
    expect(missing.code).toBe(1);
    expect(missing.json.ok).toBe(false);
    expect(missing.json.error.code).toBe('APPROVAL_REQUIRED');

    // Manual items report manual_required; unapproved items are never touched.
    const installed = await run(['install', '--plan', planFile, '--approval', approval.approvalId, '--data-dir', dataDir]);
    expect(installed.code).toBe(0);
    expect(installed.json.ok).toBe(true);
    const results = installed.json.result.results;
    expect(results.find((entry: any) => entry.itemId === itemId).status).toBe('manual_required');
    expect(results.filter((entry: any) => entry.itemId !== itemId).every((entry: any) => entry.status === 'not_approved')).toBe(true);
    expect(installed.json.result.counts.manualRequired).toBe(1);
    expect(installed.json.result.counts.notApproved).toBe(plan.items.length - 1);
    expect(installed.json.result.counts.failed).toBe(0);

    // A plan edited after approval needs a fresh confirmation.
    const tampered = JSON.parse(JSON.stringify(plan));
    tampered.items[0].manualSteps = [...(tampered.items[0].manualSteps ?? []), 'tampered step'];
    const tamperedFile = join(dataDir, 'plan-tampered.json');
    writeFileSync(tamperedFile, JSON.stringify(tampered), 'utf8');
    const changed = await run(['install', '--plan', tamperedFile, '--approval', approval.approvalId, '--data-dir', dataDir]);
    expect(changed.code).toBe(1);
    expect(changed.json.ok).toBe(false);
    expect(changed.json.error.code).toBe('APPROVAL_PLAN_CHANGED');

    // An approval file placed next to the plan is still validated against the stored record and plan content.
    const approvalFile = join(dataDir, 'approval.json');
    writeFileSync(approvalFile, JSON.stringify(approval), 'utf8');
    const replayed = await run(['install', '--plan', tamperedFile, '--approval', approvalFile, '--data-dir', dataDir]);
    expect(replayed.code).toBe(1);
    expect(replayed.json.error.code).toBe('APPROVAL_PLAN_CHANGED');

    // verify distinguishes execution from path/service/model and never triggers paid calls.
    const verified = await run(['verify', '--feature', 'base_tools', '--project-dir', projectDir, '--repo', repo, '--data-dir', dataDir]);
    expect(verified.code).toBe(0);
    expect(verified.json.ok).toBe(true);
    expect(verified.json.result.feature).toBe('base_tools');
    expect(verified.json.result.levels.execution.status).toBe('not_run');
    expect(verified.json.result.levels.execution.proven).toBe(false);
    expect(verified.json.result.fullyVerified).toBe(false);
    expect(verified.json.result.resume.projectDir).toBe(resolve(projectDir));
    expect(verified.json.result.resume.requiresNewRequest).toBe(false);
    expect(verified.json.result.resume.autoRequested).toBe(false);
    expect(verified.json.result.resume.autoEnabledOtherEnhancements).toBe(false);
    expect(verified.json.result.resume.paidCalls).toBe(0);

    const dryRun = await run(['verify', '--feature', 'interpolate', '--project-dir', projectDir, '--dry-run', '--repo', repo, '--data-dir', dataDir]);
    expect(dryRun.code).toBe(0);
    expect(dryRun.json.result.levels.execution.status).toBe('dry_run_unavailable');
    expect(dryRun.json.result.levels.execution.ok).toBe(false);
    expect(dryRun.json.result.levels.execution.proven).toBe(false);
    expect(dryRun.json.result.levels.execution.dryRunOnly).toBe(true);
    expect(dryRun.json.result.fullyVerified).toBe(false);
    expect(dryRun.json.result.resume.paidCalls).toBe(0);
    expect((await run(['verify', '--feature', 'nope', '--repo', repo])).code).toBe(2);
  });
});
