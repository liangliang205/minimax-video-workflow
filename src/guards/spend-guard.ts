import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { costEntrySchema, jobRecordSchema, type CostEntry, type JobRecord } from '../schemas/ledger.js';
import { identifier, sha256Hex } from '../schemas/script.js';
import { appendJsonl, hasCode, isInsideProject, readJsonl, readYaml, sha256, WorkflowError } from '../storage/fs-store.js';

export type { JobRecord, JobStatus } from '../schemas/ledger.js';

export const JOBS_RELATIVE = 'ledger/jobs.jsonl';
export const COSTS_RELATIVE = 'ledger/costs.jsonl';
export const SCRIPT_RELATIVE = 'script.yaml';

/** Ambiguous states: never auto-resubmitted, hard-locked until `resolve()`. */
const AMBIGUOUS = new Set<JobRecord['status']>(['unknown']);
/** Written before the provider call; `unknown` only when we can no longer prove our ownership. */
const PRE_SUBMIT = new Set<JobRecord['status']>(['submitting']);
const IN_FLIGHT = new Set<JobRecord['status']>(['submitting', 'unknown']);
/** States proving a (possibly paid) remote call exists for that jobId. */
const OCCUPIED = new Set<JobRecord['status']>(['submitting', 'submitted', 'succeeded', 'unknown', 'failed']);

export interface SpendInput {
  targetId: string;
  /** `image` covers the non-idempotent H3 Image path. */
  kind: 'image' | 'video';
  /** Script revision this request was built from. */
  revision: number;
  /** Canonical `script.yaml` revision at call time (the revision lock). */
  currentRevision: number;
  /** Provider/transport profile name. */
  profile: string;
  /** Canonical request payload, hashed into the deterministic jobId. */
  payload: unknown;
  /** Project-relative local inputs; all must exist (layer 5). */
  referencePaths?: string[];
  /** Estimated cost in budget units (>= 0). */
  estimatedCost: number;
  asyncJob?: boolean;
  /** Absolute spend cap. `spent + estimatedCost > budgetCap` is refused; omitted/null means no cap. */
  budgetCap?: number | null;
}

export interface SpendResult<T> {
  jobId: string;
  result: T;
}

export interface ResolveInput {
  jobId: string;
  /** Remote task ID: the job was accepted; it becomes recoverable (`submitted`). */
  taskId?: string;
  /** Explicit human confirmation that no remote task exists; credits the reservation. */
  confirmedAbsent?: boolean;
  /** Human evidence (e.g. list endpoint output summary). Required. */
  evidence: string;
}

/** Stable JSON with sorted object keys and defined entries only (used for hashing). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (Array.isArray(inner)) return inner.map(entry => (entry === undefined || typeof entry === 'function' ? null : entry));
    if (inner && typeof inner === 'object' && !(inner instanceof Date)) {
      return Object.fromEntries(
        Object.entries(inner as Record<string, unknown>)
          .filter(([, entry]) => entry !== undefined && typeof entry !== 'function')
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
      );
    }
    return inner;
  }) ?? 'null';
}

/** Deterministic job ID: sha256(profile + canonical payload + sorted reference hashes). */
export function deterministicJobId(profile: string, payload: unknown, referenceHashes: string[] = []): string {
  return sha256(canonicalJson([profile, canonicalJson(payload), [...referenceHashes].map(hash => hash.toLowerCase()).sort()]));
}

/** Latest record per jobId (append-only log folded by ID) — the owner state read by the engine. */
export function readJobs(root: string): JobRecord[] {
  const latest = new Map<string, JobRecord>();
  for (const event of readJsonl(isInsideProject(root, JOBS_RELATIVE))) latest.set((event as JobRecord).jobId, event as JobRecord);
  return [...latest.values()];
}

export function findJob(root: string, jobId: string): JobRecord | undefined {
  return readJobs(root).find(job => job.jobId === jobId);
}

export function readCosts(root: string): CostEntry[] {
  return readJsonl(isInsideProject(root, COSTS_RELATIVE));
}

/** Net spend: reservations minus credits, each attempt credited at most once for budget purposes. */
export function totalSpent(root: string): number {
  const credits = new Set(readCosts(root).filter(cost => cost.kind === 'credit').map(cost => cost.attemptId));
  return readCosts(root).reduce((sum, cost) => {
    if (cost.kind === 'reservation' && !credits.has(cost.attemptId)) return sum + cost.amount;
    return sum;
  }, 0);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasCode(error, 'ESRCH');
  }
}

/**
 * Five-layer paid spend guard for H3 Video AND the non-idempotent H3 Image:
 * (1) revision lock, (2) deterministic jobId dedup, (3) single-flight lock,
 * (4) budget cap, (5) reference existence + containment.
 */
export class SpendGuard {
  constructor(readonly root: string) {}

  private lockPath(targetId: string): string {
    if (!identifier.safeParse(targetId).success) throw new WorkflowError('INVALID_TARGET_ID', targetId);
    return isInsideProject(this.root, `ledger/.lock.${targetId}`);
  }

  private appendJob(record: JobRecord): JobRecord {
    const valid = jobRecordSchema.parse(record);
    appendJsonl(isInsideProject(this.root, JOBS_RELATIVE), valid);
    return valid;
  }

  private appendCost(entry: Omit<CostEntry, 'createdAt'>): void {
    appendJsonl(isInsideProject(this.root, COSTS_RELATIVE), costEntrySchema.parse({ ...entry, createdAt: new Date().toISOString() }));
  }

  jobs(): JobRecord[] {
    return readJobs(this.root);
  }

  spent(): number {
    return totalSpent(this.root);
  }

  /** Layer 1 — the request must target the current canonical revision. */
  private assertRevision(input: SpendInput): void {
    if (!Number.isSafeInteger(input.revision) || input.revision <= 0) throw new WorkflowError('SCRIPT_REVISION_MISMATCH', `Invalid revision ${input.revision}`);
    if (input.revision !== input.currentRevision) {
      throw new WorkflowError('SCRIPT_REVISION_MISMATCH', `Request targets revision ${input.revision}; canonical script is at ${input.currentRevision}`);
    }
    const scriptPath = isInsideProject(this.root, SCRIPT_RELATIVE);
    if (!existsSync(scriptPath)) throw new WorkflowError('SCRIPT_MISSING', SCRIPT_RELATIVE);
    let revision: unknown;
    try {
      revision = readYaml<{ revision?: unknown }>(scriptPath)?.revision;
    } catch {
      revision = undefined;
    }
    if (revision !== input.revision) {
      throw new WorkflowError('SCRIPT_REVISION_MISMATCH', `script.yaml revision is ${String(revision)}; request targets ${input.revision}`);
    }
  }

  /** Layer 5 — local inputs exist, stay inside the project, and yield sorted content hashes. */
  private assertReferences(input: SpendInput): string[] {
    const hashes: string[] = [];
    for (const path of input.referencePaths ?? []) {
      let absolute: string;
      try {
        absolute = isInsideProject(this.root, path);
      } catch (error) {
        if (error instanceof WorkflowError) throw new WorkflowError('REFERENCE_OUTSIDE_PROJECT', path);
        throw error;
      }
      if (!existsSync(absolute)) throw new WorkflowError('REFERENCE_MISSING', path);
      const real = realpathSync(absolute);
      const rel = relative(realpathSync(this.root), real);
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new WorkflowError('REFERENCE_OUTSIDE_PROJECT', path);
      const data = readFileSync(real);
      if (!data.length) throw new WorkflowError('REFERENCE_EMPTY', path);
      hashes.push(sha256(data));
    }
    return hashes;
  }

  /**
   * A `submitting` job still holds the single-flight lock. If no live lock exists
   * for it, its owner died mid-call: escalate it to UNKNOWN (pessimistic — the
   * provider may have accepted it) so it can only be cleared via `resolve()`.
   */
  private reconcileInterrupted(jobs: JobRecord[], targetId: string): JobRecord[] {
    // The current caller acquired a new lock, so any older submitting record has lost its owner.
    let reconciled = jobs;
    for (const job of jobs) {
      if (job.targetId !== targetId || !PRE_SUBMIT.has(job.status)) continue;
      const updated = this.appendJob({ ...job, status: 'unknown', detail: job.detail ?? 'Owner process ended while submitting; outcome unverified', updatedAt: new Date().toISOString() });
      reconciled = reconciled.map(entry => (entry.jobId === updated.jobId ? updated : entry));
    }
    return reconciled;
  }

  /** Layer 2 — UNKNOWN hard lock per target + deterministic dedup per signature. */
  private assertNoDuplicate(jobs: JobRecord[], targetId: string, jobId: string): void {
    const locked = jobs.find(job => job.targetId === targetId && IN_FLIGHT.has(job.status));
    if (locked) {
      throw new WorkflowError(locked.status === 'unknown' ? 'UNKNOWN_JOB_LOCKED' : 'JOB_IN_FLIGHT', `${targetId} has unresolved job ${locked.jobId} (${locked.status}); resolve it with evidence before any retry`);
    }
    const duplicate = jobs.find(job => job.jobId === jobId && OCCUPIED.has(job.status));
    if (duplicate) {
      throw new WorkflowError(duplicate.kind === 'image' ? 'DUPLICATE_IMAGE_JOB' : 'DUPLICATE_PAID_JOB', `${duplicate.kind} job ${jobId} already ${duplicate.status}`);
    }
  }

  /** Layer 4 — budget cap against `ledger/costs.jsonl`. */
  private assertBudget(input: SpendInput): void {
    if (!Number.isFinite(input.estimatedCost) || input.estimatedCost < 0) throw new WorkflowError('INVALID_ESTIMATED_COST', String(input.estimatedCost));
    const cap = input.budgetCap;
    if (cap === undefined || cap === null) return;
    if (!Number.isFinite(cap) || cap <= 0) throw new WorkflowError('INVALID_BUDGET_CAP', String(cap));
    const spent = totalSpent(this.root);
    if (spent + input.estimatedCost > cap) {
      throw new WorkflowError('BUDGET_EXCEEDED', `spent ${spent.toFixed(2)} + estimated ${input.estimatedCost.toFixed(2)} > budgetCap ${cap.toFixed(2)}`);
    }
  }

  /** Layer 3 — exclusive single-flight lock (`wx` create); stale locks of dead processes are reclaimed. */
  private acquireLock(targetId: string): { owned: boolean; release: () => void } {
    const lock = this.lockPath(targetId);
    mkdirSync(dirname(lock), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        writeFileSync(lock, `${process.pid}\n${new Date().toISOString()}\n`, { flag: 'wx' });
        // Only the owner removes the lock, and only while it still carries our PID
        // (a reclaimer may have replaced a lock we no longer own).
        return {
          owned: true,
          release: () => {
            try {
              if (readFileSync(lock, 'utf8').split('\n')[0] === String(process.pid)) rmSync(lock, { force: true });
            } catch {
              // already gone
            }
          },
        };
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw new WorkflowError('SINGLE_FLIGHT_ACTIVE', `Cannot create the spend lock (${error instanceof Error ? error.message : String(error)})`);
        const pid = Number.parseInt(readFileSync(lock, 'utf8').split('\n')[0] ?? '', 10);
        if (Number.isSafeInteger(pid) && pid > 0 && !isProcessAlive(pid)) {
          // Stale lock of a dead process. Never delete somebody else's live lock.
          try {
            rmSync(lock, { force: true });
          } catch {
            // raced with another reclaimer; the next attempt re-evaluates
          }
          continue;
        }
        throw new WorkflowError('SINGLE_FLIGHT_ACTIVE', `${targetId} already has an active spend lock (pid ${Number.isNaN(pid) ? '?' : pid})`);
      }
    }
    throw new WorkflowError('SINGLE_FLIGHT_ACTIVE', `${targetId} could not acquire the spend lock`);
  }

  /**
   * Run one paid submission through all five layers.
   * - `PROVIDER_REJECTED` (WorkflowError) = explicit known failure: released + credited, rethrown as-is.
   * - Any other error = ambiguous: hard-locked as `UNKNOWN`, reservation kept, throws `UNKNOWN`.
   */
  async run<T>(input: SpendInput, submit: (jobId: string) => Promise<T>): Promise<SpendResult<T>> {
    if (!identifier.safeParse(input.targetId).success) throw new WorkflowError('INVALID_TARGET_ID', input.targetId);
    if (!identifier.safeParse(input.profile).success) throw new WorkflowError('INVALID_PROFILE', input.profile);
    this.assertRevision(input);
    const referenceHashes = this.assertReferences(input);
    const payloadSha256 = sha256(canonicalJson(input.payload ?? null));
    const jobId = deterministicJobId(input.profile, input.payload, referenceHashes);

    let lock: ReturnType<SpendGuard['acquireLock']>;
    try {
      lock = this.acquireLock(input.targetId);
    } catch (error) {
      if (hasCode(error, 'SINGLE_FLIGHT_ACTIVE') && this.jobs().some(job => job.targetId === input.targetId && PRE_SUBMIT.has(job.status))) {
        throw new WorkflowError('JOB_IN_FLIGHT', input.targetId);
      }
      throw error;
    }
    if (!lock.owned) throw new WorkflowError('SINGLE_FLIGHT_ACTIVE', `${input.targetId} lock was not acquired`);
    const release = lock.release;
    try {
      this.assertRevision(input);
      this.assertNoDuplicate(this.reconcileInterrupted(this.jobs(), input.targetId), input.targetId, jobId);
      this.assertBudget(input);
      const attemptId = randomUUID();
      const createdAt = new Date().toISOString();
      const base = {
        jobId, attemptId, targetId: input.targetId, kind: input.kind, revision: input.revision, providerProfile: input.profile,
        estimatedCost: input.estimatedCost, payloadSha256, referencePaths: input.referencePaths ?? [], createdAt,
      } as const;
      // Reserve first: a crash can never leave a potentially accepted job unbudgeted.
      this.appendCost({ jobId, attemptId, kind: 'reservation', amount: input.estimatedCost, note: `${input.kind}:${input.targetId}` });
      this.appendJob({ ...base, status: 'submitting', updatedAt: createdAt });
      try {
        const result = await submit(jobId);
        const remoteId = input.asyncJob && typeof result === 'object' && result && 'taskId' in result ? result.taskId : undefined;
        const taskId = typeof remoteId === 'string' ? remoteId : undefined;
        if (input.asyncJob && !taskId) throw new Error('Remote submission did not supply the task ID');
        this.appendJob({ ...base, taskId, status: taskId ? 'submitted' : 'succeeded', result, updatedAt: new Date().toISOString() });
        return { jobId, result };
      } catch (error) {
        if (error instanceof WorkflowError && error.code === 'PROVIDER_REJECTED') {
          this.appendCost({ jobId, attemptId, kind: 'credit', amount: input.estimatedCost, note: 'explicit provider rejection' });
          this.appendJob({ ...base, status: 'rejected', detail: error.message, updatedAt: new Date().toISOString() });
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        this.appendJob({ ...base, status: 'unknown', detail: `Ambiguous submission: ${detail}`, updatedAt: new Date().toISOString() });
        throw new WorkflowError('UNKNOWN', `${input.kind} job ${jobId} for ${input.targetId} may have been accepted (${detail}); hard-locked until resolve() with evidence`);
      }
    } finally {
      release();
    }
  }

  /**
   * Explicit unlock of an UNKNOWN/submitting job. Requires evidence. A known
   * `taskId` keeps the reservation and makes the job recoverable; an explicit
   * `confirmedAbsent` reverses the reservation. Never automatic.
   */
  resolve(input: ResolveInput): JobRecord {
    if (!sha256Hex.safeParse(input.jobId).success) throw new WorkflowError('JOB_NOT_FOUND', input.jobId);
    if (typeof input.evidence !== 'string' || !input.evidence.trim()) throw new WorkflowError('EVIDENCE_REQUIRED', input.jobId);
    if (input.confirmedAbsent && input.taskId) throw new WorkflowError('AMBIGUOUS_RESOLUTION', 'Provide taskId (accepted) or confirmedAbsent (absent), not both');
    const job = this.jobs().find(entry => entry.jobId === input.jobId);
    if (!job) throw new WorkflowError('JOB_NOT_FOUND', input.jobId);
    if (!AMBIGUOUS.has(job.status) && !PRE_SUBMIT.has(job.status)) throw new WorkflowError('JOB_NOT_UNKNOWN', `${input.jobId} is ${job.status}`);
    if (input.confirmedAbsent) {
      const credited = readCosts(this.root).some(cost => cost.jobId === job.jobId && cost.attemptId === job.attemptId && cost.kind === 'credit');
      if (!credited) this.appendCost({ jobId: job.jobId, attemptId: job.attemptId, kind: 'credit', amount: job.estimatedCost, note: `confirmed absent: ${input.evidence.trim()}` });
      return this.appendJob({ ...job, status: 'confirmed_absent', detail: input.evidence.trim(), updatedAt: new Date().toISOString() });
    }
    const accepted = input.taskId?.trim();
    if (!accepted) throw new WorkflowError('TASK_ID_REQUIRED', input.jobId);
    return this.appendJob({ ...job, status: 'submitted', taskId: accepted, detail: input.evidence.trim(), updatedAt: new Date().toISOString() });
  }

  /** Record a successful result for a job (also used after polling a resolved taskId). */
  recordSuccess(jobId: string, result: unknown, detail?: string): JobRecord {
    const job = this.jobs().find(entry => entry.jobId === jobId);
    if (!job) throw new WorkflowError('JOB_NOT_FOUND', jobId);
    if (job.status === 'succeeded') return job;
    if (job.status === 'confirmed_absent') throw new WorkflowError('JOB_NOT_RESUMABLE', `${jobId} was confirmed absent`);
    return this.appendJob({ ...job, status: 'succeeded', result, detail: detail ?? job.detail, updatedAt: new Date().toISOString() });
  }

  recordFailure(jobId: string, detail: string): void {
    const job = this.jobs().find(entry => entry.jobId === jobId);
    if (job?.status === 'submitted') this.appendJob({ ...job, status: 'failed', detail, updatedAt: new Date().toISOString() });
  }

  /** Record a task ID discovered while resolving/polling (e.g. after an UNKNOWN). */
  recordTaskId(jobId: string, taskId: string): JobRecord {
    const job = this.jobs().find(entry => entry.jobId === jobId);
    if (!job) throw new WorkflowError('JOB_NOT_FOUND', jobId);
    if (!taskId.trim()) throw new WorkflowError('TASK_ID_REQUIRED', jobId);
    return this.appendJob({ ...job, taskId: taskId.trim(), updatedAt: new Date().toISOString() });
  }
}
