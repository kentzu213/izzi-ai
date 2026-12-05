/**
 * WorkKernel — Unified Durable Execution Kernel on `WorkDb` (Phase 2).
 *
 * Single execution substrate shared by multi-agent orchestration (Phase 2),
 * visual workflows (Phase 3), and scheduled playbooks — eliminating duplicate
 * orchestration engines.
 *
 * Core invariants (fail-closed):
 *  - All state transitions execute synchronously inside `WorkDb.transaction()`
 *    (`BEGIN IMMEDIATE` / `SAVEPOINT`) on the single WAL SQLite connection.
 *  - DAG integrity validated up front (no unknown deps, no cycles, no unknown
 *    canonical roles, no depth > `maxDepth`).
 *  - Bounded concurrency (`maxParallel <= 2` default/hard cap in Phase 2),
 *    bounded recursion (`maxDepth <= 2`), bounded steps (`<= 50`), and wall-clock
 *    limits enforced transactionally at step claim time.
 *  - Sticky taint provenance: tainted blackboard entries or tainted step outputs
 *    irrevocably taint the run and every subsequent claimed step.
 *  - Run Cancel / Kill Switch atomically clears active leases and blocks any
 *    in-flight worker from committing late results.
 *
 * @module main/work/work-kernel
 */
import { randomUUID } from 'node:crypto';
import { getAgentRoleContract, normalizeAgentRoleId } from '../../shared/agent-role-contracts';
import {
  maxDataSensitivity,
  normalizeDataSensitivity,
  type DataSensitivityClass,
} from '../agent/provider-resolver';
import { sha256CanonicalJson } from '../security/canonical-hash';
import type { WorkDb } from './work-sqlite';

export const TERMINAL_WORK_RUN_STATUSES: ReadonlySet<WorkRunStatus> = new Set<WorkRunStatus>([
  'completed',
  'failed',
  'cancelled',
  'blocked',
]);

export type WorkRunKind = 'orchestrator' | 'workflow' | 'marketing' | 'playbook';
export type WorkRunStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'blocked';

export type WorkStepStatus =
  | 'pending'
  | 'running'
  | 'retry_scheduled'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'blocked';

export type WorkBlackboardKind =
  | 'plan'
  | 'finding'
  | 'artifact'
  | 'verdict'
  | 'handoff'
  | 'evidence';

export const DEFAULT_WORK_MAX_DEPTH = 2;
export const HARD_WORK_MAX_DEPTH = 2;
export const DEFAULT_WORK_MAX_PARALLEL = 2;
export const HARD_WORK_MAX_PARALLEL = 2;
export const DEFAULT_WORK_MAX_STEPS = 20;
export const HARD_WORK_MAX_STEPS = 50;
export const DEFAULT_WORK_MAX_WALL_MS = 10 * 60_000;
export const HARD_WORK_MAX_WALL_MS = 30 * 60_000;
export const DEFAULT_WORK_MAX_LOOPS = 2;
export const HARD_WORK_MAX_LOOPS = 2;
export const DEFAULT_WORK_LEASE_MS = 60_000;
export const DEFAULT_WORK_MAX_ATTEMPTS = 3;
export const DEFAULT_WORK_RETRY_BASE_MS = 1_000;
export const MAX_WORK_RETRY_DELAY_MS = 5 * 60_000;

export interface WorkRunRecord {
  id: string;
  kind: WorkRunKind;
  goal: string;
  department: string;
  status: WorkRunStatus;
  tainted: boolean;
  /** Sticky maximum data sensitivity across the run and all blackboard entries (P1-3). */
  sensitivity: DataSensitivityClass;
  maxDepth: number;
  maxParallel: number;
  maxSteps: number;
  maxWallMs: number;
  maxLoops: number;
  stepCount: number;
  cancelReason: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface WorkStepRecord {
  id: string;
  runId: string;
  parentStepId: string | null;
  depth: number;
  roleId: string;
  kind: string;
  dependsOn: string[];
  idempotencyKey: string | null;
  status: WorkStepStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  leaseToken: string | null;
  leaseWorkerId: string | null;
  leaseExpiresAt: string | null;
  provider: string | null;
  model: string | null;
  modelSource: string | null;
  taintedInput: boolean;
  taintedOutput: boolean;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
  pausedOutput: Record<string, unknown> | null;
  pausedArtifactDigest: string | null;
  approvalGranted: boolean;
  receiptDigest: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface WorkEventRecord {
  runId: string;
  runSeq: number;
  stepId: string | null;
  eventType: string;
  actorRole: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface WorkBlackboardEntry {
  id: string;
  runId: string;
  stepId: string | null;
  key: string;
  authorRole: string;
  kind: WorkBlackboardKind;
  content: Record<string, unknown>;
  tainted: boolean;
  sensitivity: DataSensitivityClass;
  sourceLabel: string;
  digestSha256: string;
  createdAt: string;
}

export interface CreateWorkStepInput {
  id: string;
  roleId: string;
  kind: string;
  dependsOn?: readonly string[];
  idempotencyKey?: string;
  maxAttempts?: number;
  input?: Record<string, unknown>;
}

export interface CreateWorkRunInput {
  id?: string;
  kind: WorkRunKind;
  goal: string;
  department?: string;
  initiallyTainted?: boolean;
  initialSensitivity?: DataSensitivityClass;
  maxDepth?: number;
  maxParallel?: number;
  maxSteps?: number;
  maxWallMs?: number;
  maxLoops?: number;
  metadata?: Record<string, unknown>;
  steps: readonly CreateWorkStepInput[];
  nowMs?: number;
}

export interface ClaimWorkStepInput {
  workerId: string;
  leaseMs?: number;
  nowMs?: number;
}

export interface ClaimedWorkStep {
  step: WorkStepRecord;
  leaseToken: string;
  runTainted: boolean;
  runSensitivity: DataSensitivityClass;
}

export interface CompleteWorkStepInput {
  output: Record<string, unknown>;
  taintedOutput?: boolean;
  provider?: string;
  model?: string;
  modelSource?: string;
  nowMs?: number;
}

export interface FailWorkStepInput {
  error: string;
  retryDelayMs?: number;
  noRetry?: boolean;
  nowMs?: number;
}

export interface WriteBlackboardInput {
  runId: string;
  stepId?: string | null;
  key: string;
  authorRole: string;
  kind: WorkBlackboardKind;
  content: Record<string, unknown>;
  tainted?: boolean;
  sensitivity?: DataSensitivityClass;
  sourceLabel?: string;
  nowMs?: number;
}

export class WorkKernelValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkKernelValidationError';
  }
}

export class WorkKernelConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkKernelConflictError';
  }
}

const VALID_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Step IDs capped at 100 chars so derived blackboard keys (`${stepId}:socrates:r99`) stay <= 128 chars (R2 P1-2). */
const VALID_STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

function assertId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !VALID_ID_RE.test(value.trim())) {
    throw new WorkKernelValidationError(`${label} is invalid`);
  }
  return value.trim();
}

function assertStepId(value: unknown, label = 'Step id'): string {
  if (typeof value !== 'string' || !VALID_STEP_ID_RE.test(value.trim())) {
    throw new WorkKernelValidationError(`${label} is invalid or exceeds 100 characters`);
  }
  return value.trim();
}

function clampBound(value: unknown, fallback: number, hardMax: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new WorkKernelValidationError(`${label} must be a positive safe integer`);
  }
  if (value > hardMax) {
    throw new WorkKernelValidationError(`${label} exceeds hard cap (${hardMax})`);
  }
  return value;
}

function isoNow(nowMs?: number): string {
  const ts = nowMs ?? Date.now();
  if (!Number.isFinite(ts)) throw new WorkKernelValidationError('Invalid timestamp');
  return new Date(ts).toISOString();
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Verify DAG is acyclic and every dependency exists. */
function assertAcyclicDag(nodes: ReadonlyArray<{ id: string; dependsOn: readonly string[] }>): void {
  const idSet = new Set(nodes.map((n) => n.id));
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    children.set(n.id, []);
  }
  for (const n of nodes) {
    for (const dep of n.dependsOn) {
      if (dep === n.id) {
        throw new WorkKernelValidationError(`Step "${n.id}" cannot depend on itself`);
      }
      if (!idSet.has(dep)) {
        throw new WorkKernelValidationError(`Step "${n.id}" depends on unknown step "${dep}"`);
      }
      children.get(dep)!.push(n.id);
      inDegree.set(n.id, (inDegree.get(n.id) ?? 0) + 1);
    }
  }
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited += 1;
    for (const next of children.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }
  if (visited !== nodes.length) {
    throw new WorkKernelValidationError('Work step DAG contains a cycle');
  }
}

function ensureColumn(
  db: WorkDb,
  table: 'work_kernel_runs' | 'work_kernel_steps' | 'work_kernel_blackboard',
  column: string,
  ddl: string,
): void {
  const rows = db.all<{ name: string }>('SELECT name FROM pragma_table_info(?)', table);
  if (!rows.some((r) => r.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

/** Initialize WorkKernel tables and indexes on the shared `WorkDb`. Idempotent. */
export function ensureWorkKernelSchema(db: WorkDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_kernel_runs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      goal TEXT NOT NULL,
      department TEXT NOT NULL DEFAULT 'executive',
      status TEXT NOT NULL,
      tainted INTEGER NOT NULL DEFAULT 0,
      sensitivity TEXT NOT NULL DEFAULT 'general',
      max_depth INTEGER NOT NULL,
      max_parallel INTEGER NOT NULL,
      max_steps INTEGER NOT NULL,
      max_wall_ms INTEGER NOT NULL,
      max_loops INTEGER NOT NULL,
      step_count INTEGER NOT NULL DEFAULT 0,
      cancel_reason TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      ended_at TEXT
    );

    CREATE TABLE IF NOT EXISTS work_kernel_steps (
      id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      parent_step_id TEXT,
      depth INTEGER NOT NULL DEFAULT 0,
      role_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      depends_on_json TEXT NOT NULL DEFAULT '[]',
      idempotency_key TEXT,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      next_attempt_at TEXT,
      lease_token TEXT,
      lease_worker_id TEXT,
      lease_expires_at TEXT,
      provider TEXT,
      model TEXT,
      model_source TEXT,
      tainted_input INTEGER NOT NULL DEFAULT 0,
      tainted_output INTEGER NOT NULL DEFAULT 0,
      input_json TEXT NOT NULL DEFAULT '{}',
      output_json TEXT,
      paused_output_json TEXT,
      paused_artifact_digest TEXT,
      approval_granted INTEGER NOT NULL DEFAULT 0,
      receipt_digest TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY (run_id, id),
      FOREIGN KEY (run_id) REFERENCES work_kernel_runs(id) ON DELETE CASCADE
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_work_kernel_steps_idempotency
      ON work_kernel_steps(run_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_work_kernel_steps_run_status
      ON work_kernel_steps(run_id, status, created_at ASC);

    CREATE TABLE IF NOT EXISTS work_kernel_events (
      run_id TEXT NOT NULL,
      run_seq INTEGER NOT NULL,
      step_id TEXT,
      event_type TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, run_seq),
      FOREIGN KEY (run_id) REFERENCES work_kernel_runs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS work_kernel_blackboard (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      step_id TEXT,
      key TEXT NOT NULL,
      author_role TEXT NOT NULL,
      kind TEXT NOT NULL,
      content_json TEXT NOT NULL,
      tainted INTEGER NOT NULL DEFAULT 0,
      sensitivity TEXT NOT NULL DEFAULT 'general',
      source_label TEXT NOT NULL DEFAULT '',
      digest_sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES work_kernel_runs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_work_kernel_blackboard_run
      ON work_kernel_blackboard(run_id, created_at ASC, id ASC);
  `);

  // Safe idempotent migrations for databases created prior to sensitivity & pause-digest columns.
  ensureColumn(db, 'work_kernel_runs', 'sensitivity', `sensitivity TEXT NOT NULL DEFAULT 'general'`);
  ensureColumn(db, 'work_kernel_blackboard', 'sensitivity', `sensitivity TEXT NOT NULL DEFAULT 'general'`);
  ensureColumn(db, 'work_kernel_steps', 'paused_output_json', `paused_output_json TEXT`);
  ensureColumn(db, 'work_kernel_steps', 'paused_artifact_digest', `paused_artifact_digest TEXT`);
  ensureColumn(db, 'work_kernel_steps', 'approval_granted', `approval_granted INTEGER NOT NULL DEFAULT 0`);
}

interface RawRunRow {
  id: string;
  kind: string;
  goal: string;
  department: string;
  status: string;
  tainted: number;
  sensitivity?: string;
  max_depth: number;
  max_parallel: number;
  max_steps: number;
  max_wall_ms: number;
  max_loops: number;
  step_count: number;
  cancel_reason: string | null;
  metadata_json: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  ended_at: string | null;
}

interface RawStepRow {
  id: string;
  run_id: string;
  parent_step_id: string | null;
  depth: number;
  role_id: string;
  kind: string;
  depends_on_json: string;
  idempotency_key: string | null;
  status: string;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string | null;
  lease_token: string | null;
  lease_worker_id: string | null;
  lease_expires_at: string | null;
  provider: string | null;
  model: string | null;
  model_source: string | null;
  tainted_input: number;
  tainted_output: number;
  input_json: string;
  output_json: string | null;
  paused_output_json?: string | null;
  paused_artifact_digest?: string | null;
  approval_granted?: number;
  receipt_digest: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface RawEventRow {
  run_id: string;
  run_seq: number;
  step_id: string | null;
  event_type: string;
  actor_role: string;
  payload_json: string;
  created_at: string;
}

interface RawBlackboardRow {
  id: string;
  run_id: string;
  step_id: string | null;
  key: string;
  author_role: string;
  kind: string;
  content_json: string;
  tainted: number;
  sensitivity?: string;
  source_label: string;
  digest_sha256: string;
  created_at: string;
}

function mapRun(row: RawRunRow): WorkRunRecord {
  return {
    id: row.id,
    kind: row.kind as WorkRunKind,
    goal: row.goal,
    department: row.department,
    status: row.status as WorkRunStatus,
    tainted: row.tainted === 1,
    sensitivity: normalizeDataSensitivity(row.sensitivity),
    maxDepth: row.max_depth,
    maxParallel: row.max_parallel,
    maxSteps: row.max_steps,
    maxWallMs: row.max_wall_ms,
    maxLoops: row.max_loops,
    stepCount: row.step_count,
    cancelReason: row.cancel_reason,
    metadata: parseJsonObject(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

function mapStep(row: RawStepRow): WorkStepRecord {
  return {
    id: row.id,
    runId: row.run_id,
    parentStepId: row.parent_step_id,
    depth: row.depth,
    roleId: row.role_id,
    kind: row.kind,
    dependsOn: parseJsonStringArray(row.depends_on_json),
    idempotencyKey: row.idempotency_key,
    status: row.status as WorkStepStatus,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    nextAttemptAt: row.next_attempt_at,
    leaseToken: row.lease_token,
    leaseWorkerId: row.lease_worker_id,
    leaseExpiresAt: row.lease_expires_at,
    provider: row.provider,
    model: row.model,
    modelSource: row.model_source,
    taintedInput: row.tainted_input === 1,
    taintedOutput: row.tainted_output === 1,
    input: parseJsonObject(row.input_json),
    output: row.output_json ? parseJsonObject(row.output_json) : null,
    pausedOutput: row.paused_output_json ? parseJsonObject(row.paused_output_json) : null,
    pausedArtifactDigest: row.paused_artifact_digest ?? null,
    approvalGranted: row.approval_granted === 1,
    receiptDigest: row.receipt_digest,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function mapEvent(row: RawEventRow): WorkEventRecord {
  return {
    runId: row.run_id,
    runSeq: row.run_seq,
    stepId: row.step_id,
    eventType: row.event_type,
    actorRole: row.actor_role,
    payload: parseJsonObject(row.payload_json),
    createdAt: row.created_at,
  };
}

function mapBlackboard(row: RawBlackboardRow): WorkBlackboardEntry {
  return {
    id: row.id,
    runId: row.run_id,
    stepId: row.step_id,
    key: row.key,
    authorRole: row.author_role,
    kind: row.kind as WorkBlackboardKind,
    content: parseJsonObject(row.content_json),
    tainted: row.tainted === 1,
    sensitivity: normalizeDataSensitivity(row.sensitivity),
    sourceLabel: row.source_label,
    digestSha256: row.digest_sha256,
    createdAt: row.created_at,
  };
}

export class WorkKernel {
  constructor(private readonly db: WorkDb) {
    ensureWorkKernelSchema(db);
  }

  createRun(input: CreateWorkRunInput): WorkRunRecord {
    const runId = input.id ? assertId(input.id, 'Run id') : `run-${randomUUID()}`;
    const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
    if (!goal) throw new WorkKernelValidationError('Run goal is empty');
    if (!Array.isArray(input.steps) || input.steps.length === 0) {
      throw new WorkKernelValidationError('Run must declare at least one step');
    }

    const maxDepth = clampBound(input.maxDepth, DEFAULT_WORK_MAX_DEPTH, HARD_WORK_MAX_DEPTH, 'maxDepth');
    const maxParallel = clampBound(input.maxParallel, DEFAULT_WORK_MAX_PARALLEL, HARD_WORK_MAX_PARALLEL, 'maxParallel');
    const maxSteps = clampBound(input.maxSteps, DEFAULT_WORK_MAX_STEPS, HARD_WORK_MAX_STEPS, 'maxSteps');
    const maxWallMs = clampBound(input.maxWallMs, DEFAULT_WORK_MAX_WALL_MS, HARD_WORK_MAX_WALL_MS, 'maxWallMs');
    const maxLoops = clampBound(input.maxLoops, DEFAULT_WORK_MAX_LOOPS, HARD_WORK_MAX_LOOPS, 'maxLoops');

    if (input.steps.length > maxSteps) {
      throw new WorkKernelValidationError(`Initial step count (${input.steps.length}) exceeds maxSteps (${maxSteps})`);
    }

    const seenStepIds = new Set<string>();
    const seenIdem = new Set<string>();
    const normalizedSteps = input.steps.map((s) => {
      const id = assertStepId(s.id, 'Step id');
      if (seenStepIds.has(id)) throw new WorkKernelValidationError(`Duplicate step id "${id}"`);
      seenStepIds.add(id);

      const roleContract = getAgentRoleContract(s.roleId);
      if (!roleContract) {
        throw new WorkKernelValidationError(`Unknown roleId "${String(s.roleId)}" on step "${id}"`);
      }

      const kind = typeof s.kind === 'string' && s.kind.trim() ? s.kind.trim().slice(0, 64) : '';
      if (!kind) throw new WorkKernelValidationError(`Step "${id}" kind is empty`);

      const dependsOn = Array.isArray(s.dependsOn)
        ? s.dependsOn.map((d: string) => assertId(d, 'dependsOn'))
        : [];
      const idem = s.idempotencyKey ? assertId(s.idempotencyKey, 'idempotencyKey') : null;
      if (idem) {
        if (seenIdem.has(idem)) throw new WorkKernelValidationError(`Duplicate idempotencyKey "${idem}"`);
        seenIdem.add(idem);
      }

      const maxAttempts = clampBound(s.maxAttempts, DEFAULT_WORK_MAX_ATTEMPTS, 5, 'maxAttempts');
      return {
        id,
        roleId: roleContract.id,
        kind,
        dependsOn,
        idempotencyKey: idem,
        maxAttempts,
        input: s.input && typeof s.input === 'object' && !Array.isArray(s.input) ? s.input : {},
      };
    });

    assertAcyclicDag(normalizedSteps);

    const timestamp = isoNow(input.nowMs);
    const department =
      typeof input.department === 'string' && input.department.trim()
        ? input.department.trim().slice(0, 64)
        : 'executive';
    const tainted = input.initiallyTainted ? 1 : 0;
    const initialSensitivity = normalizeDataSensitivity(input.initialSensitivity);
    const metadataJson = JSON.stringify(
      input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
        ? input.metadata
        : {},
    );

    return this.db.transaction(() => {
      const existing = this.db.get<{ id: string }>('SELECT id FROM work_kernel_runs WHERE id = ?', runId);
      if (existing) {
        throw new WorkKernelConflictError(`Run "${runId}" already exists`);
      }
      this.db.run(
        `INSERT INTO work_kernel_runs (
          id, kind, goal, department, status, tainted, sensitivity,
          max_depth, max_parallel, max_steps, max_wall_ms, max_loops,
          step_count, cancel_reason, metadata_json, created_at, updated_at, started_at, ended_at
        ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, NULL, NULL)`,
        runId,
        input.kind,
        goal.slice(0, 500),
        department,
        tainted,
        initialSensitivity,
        maxDepth,
        maxParallel,
        maxSteps,
        maxWallMs,
        maxLoops,
        metadataJson,
        timestamp,
        timestamp,
      );

      for (const s of normalizedSteps) {
        this.db.run(
          `INSERT INTO work_kernel_steps (
            id, run_id, parent_step_id, depth, role_id, kind, depends_on_json, idempotency_key,
            status, attempts, max_attempts, next_attempt_at, lease_token, lease_worker_id, lease_expires_at,
            provider, model, model_source, tainted_input, tainted_output, input_json, output_json,
            paused_output_json, paused_artifact_digest, receipt_digest, last_error, created_at, updated_at, completed_at
          ) VALUES (?, ?, NULL, 0, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, 0, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
          s.id,
          runId,
          s.roleId,
          s.kind,
          JSON.stringify(s.dependsOn),
          s.idempotencyKey,
          s.maxAttempts,
          tainted,
          JSON.stringify(s.input),
          timestamp,
          timestamp,
        );
      }

      this.appendEventInTx(runId, null, 'run.created', 'orchestrator', {
        kind: input.kind,
        stepCount: normalizedSteps.length,
        tainted: tainted === 1,
        sensitivity: initialSensitivity,
      }, timestamp);

      return this.requireRunInTx(runId);
    });
  }

  /** Dynamically add a child step with strict `depth <= maxDepth` & acyclic DAG enforcement. */
  addChildStep(
    runId: string,
    parentStepId: string,
    step: CreateWorkStepInput,
    nowMs?: number,
  ): WorkStepRecord {
    const cleanRunId = assertId(runId, 'Run id');
    const cleanParentId = assertStepId(parentStepId, 'Parent step id');
    const stepId = assertStepId(step.id, 'Step id');
    const roleContract = getAgentRoleContract(step.roleId);
    if (!roleContract) {
      throw new WorkKernelValidationError(`Unknown roleId "${String(step.roleId)}"`);
    }
    const kind = typeof step.kind === 'string' && step.kind.trim() ? step.kind.trim().slice(0, 64) : '';
    if (!kind) throw new WorkKernelValidationError('Child step kind is empty');
    const maxAttempts = clampBound(step.maxAttempts, DEFAULT_WORK_MAX_ATTEMPTS, 5, 'maxAttempts');
    const dependsOn = Array.isArray(step.dependsOn) ? step.dependsOn.map((d) => assertId(d, 'dependsOn')) : [];
    const idem = step.idempotencyKey ? assertId(step.idempotencyKey, 'idempotencyKey') : null;
    const timestamp = isoNow(nowMs);

    return this.db.transaction(() => {
      const run = this.requireRunInTx(cleanRunId);
      this.assertNonTerminalRun(run, 'addChildStep');
      const parent = this.requireStepInTx(cleanRunId, cleanParentId);
      const childDepth = parent.depth + 1;
      if (childDepth > run.maxDepth) {
        throw new WorkKernelValidationError(
          `Delegation depth ${childDepth} exceeds maxDepth (${run.maxDepth})`,
        );
      }

      const allSteps = this.getStepsInTx(cleanRunId);
      if (allSteps.length >= run.maxSteps) {
        throw new WorkKernelValidationError(`Step count exceeds maxSteps (${run.maxSteps})`);
      }
      if (allSteps.some((s) => s.id === stepId)) {
        throw new WorkKernelConflictError(`Step "${stepId}" already exists in run "${cleanRunId}"`);
      }
      if (idem) {
        const existingIdem = allSteps.find((s) => s.idempotencyKey === idem);
        if (existingIdem) return existingIdem;
      }

      assertAcyclicDag([
        ...allSteps.map((s) => ({ id: s.id, dependsOn: s.dependsOn })),
        { id: stepId, dependsOn },
      ]);

      const taintedInput = run.tainted || parent.taintedOutput || parent.taintedInput ? 1 : 0;
      this.db.run(
        `INSERT INTO work_kernel_steps (
          id, run_id, parent_step_id, depth, role_id, kind, depends_on_json, idempotency_key,
          status, attempts, max_attempts, next_attempt_at, lease_token, lease_worker_id, lease_expires_at,
          provider, model, model_source, tainted_input, tainted_output, input_json, output_json,
          paused_output_json, paused_artifact_digest, receipt_digest, last_error, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, 0, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
        stepId,
        cleanRunId,
        cleanParentId,
        childDepth,
        roleContract.id,
        kind,
        JSON.stringify(dependsOn),
        idem,
        maxAttempts,
        taintedInput,
        JSON.stringify(step.input && typeof step.input === 'object' && !Array.isArray(step.input) ? step.input : {}),
        timestamp,
        timestamp,
      );

      this.appendEventInTx(cleanRunId, stepId, 'step.delegated', parent.roleId, {
        parentStepId: cleanParentId,
        depth: childDepth,
        targetRole: roleContract.id,
      }, timestamp);

      return this.requireStepInTx(cleanRunId, stepId);
    });
  }

  claimNextStep(runId: string, input: ClaimWorkStepInput): ClaimedWorkStep | null {
    const cleanRunId = assertId(runId, 'Run id');
    const workerId = assertId(input.workerId, 'workerId');
    const leaseMs = clampBound(input.leaseMs, DEFAULT_WORK_LEASE_MS, 10 * 60_000, 'leaseMs');
    const nowMs = input.nowMs ?? Date.now();
    const timestamp = isoNow(nowMs);

    return this.db.transaction(() => {
      // Reap expired leases on this run first so maxParallel stays exact (P1-1).
      this.recoverStaleLeasesInTx(cleanRunId, nowMs, timestamp);

      const run = this.requireRunInTx(cleanRunId);
      if (TERMINAL_WORK_RUN_STATUSES.has(run.status)) {
        return null;
      }

      if (run.startedAt && nowMs - Date.parse(run.startedAt) > run.maxWallMs) {
        this.terminateRunBreakerInTx(cleanRunId, 'wall_clock_exceeded', { maxWallMs: run.maxWallMs }, timestamp);
        return null;
      }

      if (run.stepCount >= run.maxSteps) {
        this.terminateRunBreakerInTx(cleanRunId, 'max_steps_exceeded', { maxSteps: run.maxSteps }, timestamp);
        return null;
      }

      const steps = this.getStepsInTx(cleanRunId);
      const stepById = new Map(steps.map((s) => [s.id, s]));

      const activeRunning = steps.filter((s) => s.status === 'running').length;
      if (activeRunning >= run.maxParallel) {
        return null;
      }

      const candidate = steps.find((s) => {
        if (s.status !== 'pending' && s.status !== 'retry_scheduled') return false;
        if (s.attempts >= s.maxAttempts) return false;
        if (s.nextAttemptAt && Date.parse(s.nextAttemptAt) > nowMs) return false;
        return s.dependsOn.every((depId) => stepById.get(depId)?.status === 'completed');
      });
      if (!candidate) return null;

      // Sticky taint & sensitivity propagation across run, dependencies, and blackboard (P1-3).
      const bbRows = this.db.all<{ tainted: number; sensitivity: string }>(
        'SELECT tainted, sensitivity FROM work_kernel_blackboard WHERE run_id = ?',
        cleanRunId,
      );
      const anyBbTainted = bbRows.some((r) => r.tainted === 1);
      const maxBbSens = bbRows.reduce<DataSensitivityClass>(
        (acc, r) => maxDataSensitivity(acc, normalizeDataSensitivity(r.sensitivity)),
        'general',
      );
      const runSensitivity = maxDataSensitivity(run.sensitivity, maxBbSens);
      const depTainted = candidate.dependsOn.some((depId) => stepById.get(depId)?.taintedOutput === true);
      const stepTaintedInput = run.tainted || candidate.taintedInput || depTainted || anyBbTainted;

      const leaseToken = randomUUID();
      const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
      const startedAt = run.startedAt ?? timestamp;

      this.db.run(
        `UPDATE work_kernel_steps
         SET status = 'running',
             attempts = attempts + 1,
             next_attempt_at = NULL,
             lease_token = ?,
             lease_worker_id = ?,
             lease_expires_at = ?,
             tainted_input = ?,
             updated_at = ?
         WHERE run_id = ? AND id = ?`,
        leaseToken,
        workerId,
        leaseExpiresAt,
        stepTaintedInput ? 1 : 0,
        timestamp,
        cleanRunId,
        candidate.id,
      );

      this.db.run(
        `UPDATE work_kernel_runs
         SET status = 'running',
             tainted = CASE WHEN ? = 1 THEN 1 ELSE tainted END,
             sensitivity = ?,
             step_count = step_count + 1,
             started_at = ?,
             updated_at = ?
         WHERE id = ?`,
        stepTaintedInput ? 1 : 0,
        runSensitivity,
        startedAt,
        timestamp,
        cleanRunId,
      );

      this.appendEventInTx(cleanRunId, candidate.id, 'step.claimed', candidate.roleId, {
        workerId,
        attempt: candidate.attempts + 1,
        taintedInput: stepTaintedInput,
        sensitivity: runSensitivity,
      }, timestamp);

      const claimed = this.requireStepInTx(cleanRunId, candidate.id);
      return {
        step: claimed,
        leaseToken,
        runTainted: stepTaintedInput,
        runSensitivity,
      };
    });
  }

  completeStep(
    runId: string,
    stepId: string,
    leaseToken: string,
    input: CompleteWorkStepInput,
  ): WorkStepRecord {
    const cleanRunId = assertId(runId, 'Run id');
    const cleanStepId = assertId(stepId, 'Step id');
    const nowMs = input.nowMs ?? Date.now();
    const timestamp = isoNow(nowMs);
    const output = input.output && typeof input.output === 'object' && !Array.isArray(input.output)
      ? input.output
      : {};

    return this.db.transaction(() => {
      const run = this.requireRunInTx(cleanRunId);
      this.assertNonTerminalRun(run, 'completeStep');
      const step = this.requireStepInTx(cleanRunId, cleanStepId);
      this.assertActiveLease(step, leaseToken, nowMs);

      const taintedOut = Boolean(input.taintedOutput || step.taintedInput || run.tainted);
      const receiptDigest = sha256CanonicalJson({
        runId: cleanRunId,
        stepId: cleanStepId,
        attempts: step.attempts,
        output,
        provider: input.provider ?? '',
        model: input.model ?? '',
        modelSource: input.modelSource ?? '',
        taintedOutput: taintedOut,
      });

      this.db.run(
        `UPDATE work_kernel_steps
         SET status = 'completed',
             lease_token = NULL,
             lease_worker_id = NULL,
             lease_expires_at = NULL,
             provider = ?,
             model = ?,
             model_source = ?,
             tainted_output = ?,
             output_json = ?,
             receipt_digest = ?,
             last_error = NULL,
             updated_at = ?,
             completed_at = ?
         WHERE run_id = ? AND id = ?`,
        input.provider ?? null,
        input.model ?? null,
        input.modelSource ?? null,
        taintedOut ? 1 : 0,
        JSON.stringify(output),
        receiptDigest,
        timestamp,
        timestamp,
        cleanRunId,
        cleanStepId,
      );

      if (taintedOut) {
        this.db.run('UPDATE work_kernel_runs SET tainted = 1, updated_at = ? WHERE id = ?', timestamp, cleanRunId);
      }

      this.appendEventInTx(cleanRunId, cleanStepId, 'step.completed', step.roleId, {
        provider: input.provider ?? null,
        model: input.model ?? null,
        modelSource: input.modelSource ?? null,
        taintedOutput: taintedOut,
        receiptDigest,
      }, timestamp);

      this.recomputeRunStatusInTx(cleanRunId, timestamp);
      return this.requireStepInTx(cleanRunId, cleanStepId);
    });
  }

  failStep(
    runId: string,
    stepId: string,
    leaseToken: string,
    input: FailWorkStepInput,
  ): WorkStepRecord {
    const cleanRunId = assertId(runId, 'Run id');
    const cleanStepId = assertId(stepId, 'Step id');
    const errMsg = typeof input.error === 'string' && input.error.trim()
      ? input.error.trim().slice(0, 500)
      : 'step_failed';
    const nowMs = input.nowMs ?? Date.now();
    const timestamp = isoNow(nowMs);

    return this.db.transaction(() => {
      const run = this.requireRunInTx(cleanRunId);
      this.assertNonTerminalRun(run, 'failStep');
      const step = this.requireStepInTx(cleanRunId, cleanStepId);
      this.assertActiveLease(step, leaseToken, nowMs);

      const exhausted = Boolean(input.noRetry) || step.attempts >= step.maxAttempts;
      if (exhausted) {
        this.db.run(
          `UPDATE work_kernel_steps
           SET status = 'failed',
               lease_token = NULL,
               lease_worker_id = NULL,
               lease_expires_at = NULL,
               last_error = ?,
               updated_at = ?
           WHERE run_id = ? AND id = ?`,
          errMsg,
          timestamp,
          cleanRunId,
          cleanStepId,
        );
        this.cascadeBlockDependentsInTx(cleanRunId, cleanStepId, `Blocked by failed dependency "${cleanStepId}"`, timestamp);
      } else {
        const delayMs =
          typeof input.retryDelayMs === 'number' && Number.isSafeInteger(input.retryDelayMs) && input.retryDelayMs >= 0
            ? Math.min(input.retryDelayMs, MAX_WORK_RETRY_DELAY_MS)
            : Math.min(DEFAULT_WORK_RETRY_BASE_MS * 2 ** (step.attempts - 1), MAX_WORK_RETRY_DELAY_MS);
        const nextAt = new Date(nowMs + delayMs).toISOString();
        this.db.run(
          `UPDATE work_kernel_steps
           SET status = 'retry_scheduled',
               next_attempt_at = ?,
               lease_token = NULL,
               lease_worker_id = NULL,
               lease_expires_at = NULL,
               last_error = ?,
               updated_at = ?
           WHERE run_id = ? AND id = ?`,
          nextAt,
          errMsg,
          timestamp,
          cleanRunId,
          cleanStepId,
        );
      }

      this.appendEventInTx(cleanRunId, cleanStepId, 'step.failed', step.roleId, {
        error: errMsg,
        exhausted,
        attempts: step.attempts,
      }, timestamp);

      this.recomputeRunStatusInTx(cleanRunId, timestamp);
      return this.requireStepInTx(cleanRunId, cleanStepId);
    });
  }

  /** Extend an active step lease (e.g. heartbeat during long execution or across Socrates send-back rounds). */
  renewLease(
    runId: string,
    stepId: string,
    leaseToken: string,
    leaseMs = DEFAULT_WORK_LEASE_MS,
    nowMs = Date.now(),
  ): WorkStepRecord {
    const cleanRunId = assertId(runId, 'Run id');
    const cleanStepId = assertId(stepId, 'Step id');
    const boundedLeaseMs = clampBound(leaseMs, DEFAULT_WORK_LEASE_MS, 10 * 60_000, 'leaseMs');
    const timestamp = isoNow(nowMs);
    const nextExpiry = new Date(nowMs + boundedLeaseMs).toISOString();

    return this.db.transaction(() => {
      const run = this.requireRunInTx(cleanRunId);
      this.assertNonTerminalRun(run, 'renewLease');
      const step = this.requireStepInTx(cleanRunId, cleanStepId);
      this.assertActiveLease(step, leaseToken, nowMs);

      this.db.run(
        `UPDATE work_kernel_steps SET lease_expires_at = ?, updated_at = ? WHERE run_id = ? AND id = ?`,
        nextExpiry,
        timestamp,
        cleanRunId,
        cleanStepId,
      );
      return this.requireStepInTx(cleanRunId, cleanStepId);
    });
  }

  /**
   * Pause a claimed step to await human approval without releasing completion authority.
   * Persists the reviewed `pendingOutput` and its RFC 8785 canonical digest so human approval
   * is cryptographically bound to the exact artifact (P2-6).
   */
  pauseStepForApproval(
    runId: string,
    stepId: string,
    leaseToken: string,
    reason: string,
    nowMs?: number,
    pendingOutput?: Record<string, unknown>,
  ): WorkStepRecord {
    const cleanRunId = assertId(runId, 'Run id');
    const cleanStepId = assertId(stepId, 'Step id');
    const tsMs = nowMs ?? Date.now();
    const timestamp = isoNow(tsMs);
    const hasPending = Boolean(
      pendingOutput && typeof pendingOutput === 'object' && !Array.isArray(pendingOutput),
    );
    const pausedOutputJson = hasPending ? JSON.stringify(pendingOutput) : null;
    const pausedDigest = hasPending ? sha256CanonicalJson(pendingOutput) : null;

    return this.db.transaction(() => {
      const run = this.requireRunInTx(cleanRunId);
      this.assertNonTerminalRun(run, 'pauseStepForApproval');
      const step = this.requireStepInTx(cleanRunId, cleanStepId);
      this.assertActiveLease(step, leaseToken, tsMs);

      this.db.run(
        `UPDATE work_kernel_steps
         SET status = 'awaiting_approval',
             lease_token = NULL,
             lease_worker_id = NULL,
             lease_expires_at = NULL,
             paused_output_json = COALESCE(?, paused_output_json),
             paused_artifact_digest = COALESCE(?, paused_artifact_digest),
             last_error = ?,
             updated_at = ?
         WHERE run_id = ? AND id = ?`,
        pausedOutputJson,
        pausedDigest,
        reason.slice(0, 300),
        timestamp,
        cleanRunId,
        cleanStepId,
      );
      this.appendEventInTx(cleanRunId, cleanStepId, 'step.awaiting_approval', step.roleId, {
        reason: reason.slice(0, 300),
        pausedArtifactDigest: pausedDigest,
      }, timestamp);
      this.recomputeRunStatusInTx(cleanRunId, timestamp);
      return this.requireStepInTx(cleanRunId, cleanStepId);
    });
  }

  /**
   * Resolve a step paused in `awaiting_approval` after an explicit human decision (P2-6).
   * - Validates `expectedArtifactDigest` against the persisted `pausedArtifactDigest` when supplied.
   * - Approved (`completeDirectly: true`): promotes `pausedOutput` into `output_json` with a real
   *   RFC 8785 `receipt_digest` bound to the approved digest and `approvalId`.
   * - Approved (`completeDirectly: false`): requeues as `pending` and ensures `max_attempts`
   *   permits claiming the approved retry even when initial `maxAttempts === 1`.
   * - Denied -> marks step `failed` and cascades `blocked` to downstream dependents.
   */
  resolveApprovalPause(
    runId: string,
    stepId: string,
    input: {
      approved: boolean;
      completeDirectly?: boolean;
      expectedArtifactDigest?: string;
      approvalId?: string;
      reviewerNote?: string;
      nowMs?: number;
    },
  ): WorkStepRecord {
    const cleanRunId = assertId(runId, 'Run id');
    const cleanStepId = assertId(stepId, 'Step id');
    const timestamp = isoNow(input.nowMs);
    const note = typeof input.reviewerNote === 'string' ? input.reviewerNote.trim().slice(0, 300) : '';

    return this.db.transaction(() => {
      const run = this.requireRunInTx(cleanRunId);
      this.assertNonTerminalRun(run, 'resolveApprovalPause');
      const step = this.requireStepInTx(cleanRunId, cleanStepId);
      if (step.status !== 'awaiting_approval') {
        throw new WorkKernelConflictError(`Step "${cleanStepId}" is not awaiting approval`);
      }
      // When a paused artifact digest exists, human approval MUST explicitly bind to it (R2 P2).
      if (input.approved && step.pausedArtifactDigest !== null) {
        if (!input.expectedArtifactDigest || step.pausedArtifactDigest !== input.expectedArtifactDigest) {
          throw new WorkKernelConflictError(
            `Approval artifact digest required or mismatched for step "${cleanStepId}"`,
          );
        }
      } else if (
        input.expectedArtifactDigest !== undefined &&
        step.pausedArtifactDigest !== input.expectedArtifactDigest
      ) {
        throw new WorkKernelConflictError(
          `Approval artifact digest mismatch for step "${cleanStepId}"`,
        );
      }
      if (input.approved) {
        if (input.completeDirectly) {
          const committedOutput = step.pausedOutput ?? step.output ?? {};
          const receiptDigest = sha256CanonicalJson({
            runId: cleanRunId,
            stepId: cleanStepId,
            attempts: step.attempts,
            output: committedOutput,
            pausedArtifactDigest: step.pausedArtifactDigest ?? '',
            approvalId: input.approvalId ?? '',
            reviewerNote: note,
            approved: true,
          });
          this.db.run(
            `UPDATE work_kernel_steps
             SET status = 'completed',
                 approval_granted = 1,
                 output_json = ?,
                 receipt_digest = ?,
                 last_error = NULL,
                 updated_at = ?,
                 completed_at = ?
             WHERE run_id = ? AND id = ?`,
            JSON.stringify(committedOutput),
            receiptDigest,
            timestamp,
            timestamp,
            cleanRunId,
            cleanStepId,
          );
        } else {
          // Guard hard attempt ceiling so resume never stalls in unclaimable `pending` (R2 P2).
          if (step.attempts >= 10) {
            throw new WorkKernelConflictError(
              `Step "${cleanStepId}" reached maximum approval resume attempts (10)`,
            );
          }
          const nextMaxAttempts = Math.min(10, Math.max(step.maxAttempts, step.attempts + 1));
          this.db.run(
            `UPDATE work_kernel_steps
             SET status = 'pending',
                 approval_granted = 1,
                 max_attempts = ?,
                 last_error = NULL,
                 updated_at = ?
             WHERE run_id = ? AND id = ?`,
            nextMaxAttempts,
            timestamp,
            cleanRunId,
            cleanStepId,
          );
        }
        // Re-anchor active wall-clock start on human-approved resume so waiting hours/days
        // in `awaiting_approval` (or across app restarts) never trips `wall_clock_exceeded` (G1 P1-A)!
        this.db.run(
          `UPDATE work_kernel_runs SET started_at = ?, updated_at = ? WHERE id = ?`,
          timestamp,
          timestamp,
          cleanRunId,
        );
      } else {
        const reason = note || 'approval_denied_by_human';
        this.db.run(
          `UPDATE work_kernel_steps SET status = 'failed', last_error = ?, updated_at = ? WHERE run_id = ? AND id = ?`,
          reason,
          timestamp,
          cleanRunId,
          cleanStepId,
        );
        this.cascadeBlockDependentsInTx(cleanRunId, cleanStepId, `Blocked by denied step "${cleanStepId}"`, timestamp);
      }
      this.appendEventInTx(cleanRunId, cleanStepId, 'step.approval_resolved', 'human', {
        approved: input.approved,
        completeDirectly: Boolean(input.completeDirectly),
        approvalId: input.approvalId ?? null,
        artifactDigest: step.pausedArtifactDigest ?? null,
        note,
      }, timestamp);
      this.recomputeRunStatusInTx(cleanRunId, timestamp);
      return this.requireStepInTx(cleanRunId, cleanStepId);
    });
  }

  /**
   * Reconcile a connector step whose external outcome entered `in_doubt` (after explicit
   * main-process owner reconciliation in `UnifiedActionGate`):
   *  - `confirmed_applied`: marks the step `completed` with its reconciled receipt digest,
   *    unblocks downstream steps that were blocked solely because of this step, and re-opens
   *    non-cancelled `failed`/`blocked` runs so downstream work or clean completion proceeds.
   *  - `confirmed_not_applied`: records explicit `reconciled_not_applied` error on the step,
   *    cascades `blocked` to dependents, and keeps the run terminal (`failed` or `cancelled`).
   */
  reconcileInDoubtStep(
    runId: string,
    stepId: string,
    input: {
      outcome: 'confirmed_applied' | 'confirmed_not_applied';
      reconciliationMarker: string;
      receiptDigest?: string | null;
      output?: Record<string, unknown>;
      nowMs?: number;
    },
  ): WorkStepRecord {
    const cleanRunId = assertId(runId, 'Run id');
    const cleanStepId = assertId(stepId, 'Step id');
    const marker = typeof input.reconciliationMarker === 'string'
      ? input.reconciliationMarker.trim().slice(0, 200)
      : '';
    if (!marker) {
      throw new WorkKernelValidationError('Reconciliation marker is required');
    }
    const timestamp = isoNow(input.nowMs);

    return this.db.transaction(() => {
      const run = this.requireRunInTx(cleanRunId);
      const step = this.requireStepInTx(cleanRunId, cleanStepId);
      if (step.status === 'completed') {
        throw new WorkKernelConflictError(`Step "${cleanStepId}" is already completed`);
      }

      if (input.outcome === 'confirmed_applied') {
        const committedOutput =
          input.output && typeof input.output === 'object' && !Array.isArray(input.output)
            ? input.output
            : { reconciledApplied: true, reconciliationMarker: marker };
        const receiptDigest =
          input.receiptDigest?.trim() ||
          sha256CanonicalJson({
            runId: cleanRunId,
            stepId: cleanStepId,
            reconciledApplied: true,
            reconciliationMarker: marker,
            output: committedOutput,
          });
        this.db.run(
          `UPDATE work_kernel_steps
           SET status = 'completed',
               lease_token = NULL,
               lease_worker_id = NULL,
               lease_expires_at = NULL,
               output_json = ?,
               receipt_digest = ?,
               last_error = NULL,
               updated_at = ?,
               completed_at = ?
           WHERE run_id = ? AND id = ?`,
          JSON.stringify(committedOutput),
          receiptDigest,
          timestamp,
          timestamp,
          cleanRunId,
          cleanStepId,
        );

        // Preserve operator cancellation if the run was explicitly cancelled; otherwise unblock
        // dependents blocked strictly by this step (fixed-point check for diamond DAGs) and re-compute run status cleanly.
        if (run.status !== 'cancelled') {
          const allSteps = this.getStepsInTx(cleanRunId);
          const unblockedReasons = new Set([
            `Blocked by failed dependency "${cleanStepId}"`,
            `Blocked by expired step "${cleanStepId}"`,
          ]);
          const stillBlockedOrFailed = new Set<string>(
            allSteps
              .filter(
                (s) =>
                  s.id !== cleanStepId &&
                  (s.status === 'failed' ||
                    (s.status === 'blocked' && (!s.lastError || !unblockedReasons.has(s.lastError)))),
              )
              .map((s) => s.id),
          );
          let propagated = true;
          while (propagated) {
            propagated = false;
            for (const s of allSteps) {
              if (s.id === cleanStepId || stillBlockedOrFailed.has(s.id)) continue;
              if (s.status !== 'blocked') continue;
              if (s.dependsOn.some((dep) => stillBlockedOrFailed.has(dep))) {
                stillBlockedOrFailed.add(s.id);
                propagated = true;
              }
            }
          }
          for (const s of allSteps) {
            if (s.status !== 'blocked' || stillBlockedOrFailed.has(s.id)) continue;
            if (!s.lastError || !unblockedReasons.has(s.lastError)) continue;
            this.db.run(
              `UPDATE work_kernel_steps
               SET status = 'pending', last_error = NULL, updated_at = ?
               WHERE run_id = ? AND id = ? AND status = 'blocked'`,
              timestamp,
              cleanRunId,
              s.id,
            );
          }

          if (run.status === 'failed' || run.status === 'blocked' || run.status === 'running') {
            // Re-anchor active wall-clock start on human-confirmed resume so waiting in `in_doubt`
            // never trips `wall_clock_exceeded` when unblocked downstream steps resume (G1 P1-A)!
            this.db.run(
              `UPDATE work_kernel_runs
               SET status = 'running', started_at = ?, ended_at = NULL, updated_at = ?
               WHERE id = ?`,
              timestamp,
              timestamp,
              cleanRunId,
            );
          }
          this.recomputeRunStatusInTx(cleanRunId, timestamp);
        }

        this.appendEventInTx(cleanRunId, cleanStepId, 'step.in_doubt_reconciled', 'human', {
          outcome: 'confirmed_applied',
          reconciliationMarker: marker,
          receiptDigest,
        }, timestamp);
      } else {
        const errMsg = `reconciled_not_applied:${marker}`.slice(0, 500);
        this.db.run(
          `UPDATE work_kernel_steps
           SET status = 'failed',
               lease_token = NULL,
               lease_worker_id = NULL,
               lease_expires_at = NULL,
               last_error = ?,
               updated_at = ?
           WHERE run_id = ? AND id = ?`,
          errMsg,
          timestamp,
          cleanRunId,
          cleanStepId,
        );
        if (run.status !== 'cancelled') {
          this.cascadeBlockDependentsInTx(
            cleanRunId,
            cleanStepId,
            `Blocked by failed dependency "${cleanStepId}"`,
            timestamp,
          );
          this.recomputeRunStatusInTx(cleanRunId, timestamp);
        }
        this.appendEventInTx(cleanRunId, cleanStepId, 'step.in_doubt_reconciled', 'human', {
          outcome: 'confirmed_not_applied',
          reconciliationMarker: marker,
        }, timestamp);
      }

      return this.requireStepInTx(cleanRunId, cleanStepId);
    });
  }

  /**
   * Crash-recovery helper called on boot when `UnifiedActionGate` sweeps an interrupted `reserved`
   * grant into `in_doubt` or `failed`. Marks the owning step terminally `failed` (NO `retry_scheduled`!)
   * and cascades `blocked` to dependents so neither a re-claim nor a stalled `running` run can occur (G1 P2-B).
   */
  markStepInterruptedAfterCrash(
    runId: string,
    stepId: string,
    reason: string,
    nowMs?: number,
  ): WorkStepRecord | null {
    const cleanRunId = assertId(runId, 'Run id');
    const cleanStepId = assertId(stepId, 'Step id');
    const errMsg = typeof reason === 'string' && reason.trim()
      ? reason.trim().slice(0, 500)
      : 'process_crashed_during_reserve';
    const timestamp = isoNow(nowMs);

    return this.db.transaction(() => {
      const runRow = this.db.get<RawRunRow>('SELECT * FROM work_kernel_runs WHERE id = ?', cleanRunId);
      if (!runRow) return null;
      const stepRow = this.db.get<RawStepRow>(
        'SELECT * FROM work_kernel_steps WHERE run_id = ? AND id = ?',
        cleanRunId,
        cleanStepId,
      );
      if (!stepRow) return null;
      const step = mapStep(stepRow);
      if (step.status === 'completed' || step.status === 'cancelled') {
        return step;
      }

      this.db.run(
        `UPDATE work_kernel_steps
         SET status = 'failed',
             lease_token = NULL,
             lease_worker_id = NULL,
             lease_expires_at = NULL,
             next_attempt_at = NULL,
             last_error = ?,
             updated_at = ?
         WHERE run_id = ? AND id = ?`,
        errMsg,
        timestamp,
        cleanRunId,
        cleanStepId,
      );
      if (runRow.status !== 'cancelled') {
        this.cascadeBlockDependentsInTx(
          cleanRunId,
          cleanStepId,
          `Blocked by failed dependency "${cleanStepId}"`,
          timestamp,
        );
        this.recomputeRunStatusInTx(cleanRunId, timestamp);
      }
      this.appendEventInTx(cleanRunId, cleanStepId, 'step.crash_recovered', 'orchestrator', {
        reason: errMsg,
      }, timestamp);
      return this.requireStepInTx(cleanRunId, cleanStepId);
    });
  }

  /** Reclaim expired leases on running steps (crash recovery). */
  recoverStaleLeases(runId?: string, nowMs = Date.now()): number {
    const cleanRunId = runId ? assertId(runId, 'Run id') : undefined;
    const timestamp = isoNow(nowMs);
    return this.db.transaction(() => this.recoverStaleLeasesInTx(cleanRunId, nowMs, timestamp));
  }

  private recoverStaleLeasesInTx(runId: string | undefined, nowMs: number, timestamp: string): number {
    const rows = runId
      ? this.db.all<RawStepRow>(
          `SELECT * FROM work_kernel_steps WHERE run_id = ? AND status = 'running'`,
          runId,
        )
      : this.db.all<RawStepRow>(`SELECT * FROM work_kernel_steps WHERE status = 'running'`);

    let recovered = 0;
    const touchedRuns = new Set<string>();
    for (const raw of rows) {
      if (!raw.lease_expires_at || Date.parse(raw.lease_expires_at) > nowMs) continue;
      recovered += 1;
      touchedRuns.add(raw.run_id);
      if (raw.attempts >= raw.max_attempts) {
        this.db.run(
          `UPDATE work_kernel_steps
           SET status = 'failed', lease_token = NULL, lease_worker_id = NULL, lease_expires_at = NULL,
               last_error = 'lease_expired', updated_at = ?
           WHERE run_id = ? AND id = ?`,
          timestamp,
          raw.run_id,
          raw.id,
        );
        this.cascadeBlockDependentsInTx(raw.run_id, raw.id, `Blocked by expired step "${raw.id}"`, timestamp);
      } else {
        const delayMs = Math.min(DEFAULT_WORK_RETRY_BASE_MS * 2 ** Math.max(0, raw.attempts - 1), MAX_WORK_RETRY_DELAY_MS);
        this.db.run(
          `UPDATE work_kernel_steps
           SET status = 'retry_scheduled', next_attempt_at = ?, lease_token = NULL, lease_worker_id = NULL,
               lease_expires_at = NULL, last_error = 'lease_expired', updated_at = ?
           WHERE run_id = ? AND id = ?`,
          new Date(nowMs + delayMs).toISOString(),
          timestamp,
          raw.run_id,
          raw.id,
        );
      }
      this.appendEventInTx(raw.run_id, raw.id, 'step.lease_recovered', 'orchestrator', {
        attempts: raw.attempts,
      }, timestamp);
    }

    for (const rId of touchedRuns) {
      this.recomputeRunStatusInTx(rId, timestamp);
    }
    return recovered;
  }

  /** Run Cancel / Kill Switch: atomically cancels the run & clears all active leases. */
  cancelRun(runId: string, reason = 'cancelled_by_operator', nowMs?: number): WorkRunRecord {
    const cleanRunId = assertId(runId, 'Run id');
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 300) : 'cancelled';
    const timestamp = isoNow(nowMs);

    return this.db.transaction(() => {
      const run = this.requireRunInTx(cleanRunId);
      if (run.status === 'completed' || run.status === 'cancelled') {
        return run;
      }
      this.db.run(
        `UPDATE work_kernel_steps
         SET status = 'cancelled',
             lease_token = NULL,
             lease_worker_id = NULL,
             lease_expires_at = NULL,
             last_error = ?,
             updated_at = ?
         WHERE run_id = ? AND status IN ('pending', 'running', 'retry_scheduled', 'awaiting_approval')`,
        cleanReason,
        timestamp,
        cleanRunId,
      );
      this.db.run(
        `UPDATE work_kernel_runs
         SET status = 'cancelled',
             cancel_reason = ?,
             updated_at = ?,
             ended_at = ?
         WHERE id = ?`,
        cleanReason,
        timestamp,
        timestamp,
        cleanRunId,
      );
      this.appendEventInTx(cleanRunId, null, 'run.cancelled', 'orchestrator', { reason: cleanReason }, timestamp);
      return this.requireRunInTx(cleanRunId);
    });
  }

  /** Append an entry to the run's durable tainted blackboard. */
  writeBlackboard(input: WriteBlackboardInput, nowMs?: number): WorkBlackboardEntry {
    const cleanRunId = assertId(input.runId, 'Run id');
    const key = assertId(input.key, 'Blackboard key');
    const roleContract = getAgentRoleContract(input.authorRole);
    if (!roleContract) {
      throw new WorkKernelValidationError(`Unknown blackboard authorRole "${String(input.authorRole)}"`);
    }
    const content =
      input.content && typeof input.content === 'object' && !Array.isArray(input.content)
        ? input.content
        : {};
    const digestSha256 = sha256CanonicalJson(content);
    const timestamp = isoNow(nowMs);
    const entryId = `bb-${randomUUID()}`;
    const sourceLabel = typeof input.sourceLabel === 'string' ? input.sourceLabel.trim().slice(0, 120) : '';

    return this.db.transaction(() => {
      const run = this.requireRunInTx(cleanRunId);
      this.assertNonTerminalRun(run, 'writeBlackboard');
      const isTainted = Boolean(input.tainted || run.tainted);
      const effectiveSensitivity = maxDataSensitivity(run.sensitivity, input.sensitivity);

      this.db.run(
        `INSERT INTO work_kernel_blackboard (
          id, run_id, step_id, key, author_role, kind, content_json, tainted, sensitivity, source_label, digest_sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        entryId,
        cleanRunId,
        input.stepId ?? null,
        key,
        roleContract.id,
        input.kind,
        JSON.stringify(content),
        isTainted ? 1 : 0,
        effectiveSensitivity,
        sourceLabel,
        digestSha256,
        timestamp,
      );

      // Sticky taint & sensitivity propagation: writing ANY tainted/sensitive entry irrevocably upgrades the run (P1-3).
      if ((isTainted && !run.tainted) || effectiveSensitivity !== run.sensitivity) {
        this.db.run(
          `UPDATE work_kernel_runs
           SET tainted = CASE WHEN ? = 1 THEN 1 ELSE tainted END,
               sensitivity = ?,
               updated_at = ?
           WHERE id = ?`,
          isTainted ? 1 : 0,
          effectiveSensitivity,
          timestamp,
          cleanRunId,
        );
      }

      this.appendEventInTx(cleanRunId, input.stepId ?? null, 'blackboard.written', roleContract.id, {
        key,
        kind: input.kind,
        tainted: isTainted,
        sensitivity: effectiveSensitivity,
        digestSha256,
      }, timestamp);

      const row = this.db.get<RawBlackboardRow>('SELECT * FROM work_kernel_blackboard WHERE id = ?', entryId);
      return mapBlackboard(row!);
    });
  }

  readBlackboard(runId: string, opts?: { key?: string; kind?: WorkBlackboardKind }): WorkBlackboardEntry[] {
    const cleanRunId = assertId(runId, 'Run id');
    if (opts?.key) {
      return this.db
        .all<RawBlackboardRow>(
          'SELECT * FROM work_kernel_blackboard WHERE run_id = ? AND key = ? ORDER BY created_at ASC, id ASC',
          cleanRunId,
          opts.key,
        )
        .map(mapBlackboard);
    }
    if (opts?.kind) {
      return this.db
        .all<RawBlackboardRow>(
          'SELECT * FROM work_kernel_blackboard WHERE run_id = ? AND kind = ? ORDER BY created_at ASC, id ASC',
          cleanRunId,
          opts.kind,
        )
        .map(mapBlackboard);
    }
    return this.db
      .all<RawBlackboardRow>(
        'SELECT * FROM work_kernel_blackboard WHERE run_id = ? ORDER BY created_at ASC, id ASC',
        cleanRunId,
      )
      .map(mapBlackboard);
  }

  getRun(runId: string): WorkRunRecord | null {
    const row = this.db.get<RawRunRow>('SELECT * FROM work_kernel_runs WHERE id = ?', assertId(runId, 'Run id'));
    return row ? mapRun(row) : null;
  }

  getSteps(runId: string): WorkStepRecord[] {
    return this.getStepsInTx(assertId(runId, 'Run id'));
  }

  listEvents(runId: string): WorkEventRecord[] {
    return this.db
      .all<RawEventRow>(
        'SELECT * FROM work_kernel_events WHERE run_id = ? ORDER BY run_seq ASC',
        assertId(runId, 'Run id'),
      )
      .map(mapEvent);
  }

  // ── Private transactional helpers ──

  private requireRunInTx(runId: string): WorkRunRecord {
    const row = this.db.get<RawRunRow>('SELECT * FROM work_kernel_runs WHERE id = ?', runId);
    if (!row) throw new WorkKernelConflictError(`Run "${runId}" not found`);
    return mapRun(row);
  }

  private requireStepInTx(runId: string, stepId: string): WorkStepRecord {
    const row = this.db.get<RawStepRow>(
      'SELECT * FROM work_kernel_steps WHERE run_id = ? AND id = ?',
      runId,
      stepId,
    );
    if (!row) throw new WorkKernelConflictError(`Step "${stepId}" not found in run "${runId}"`);
    return mapStep(row);
  }

  private getStepsInTx(runId: string): WorkStepRecord[] {
    return this.db
      .all<RawStepRow>(
        'SELECT * FROM work_kernel_steps WHERE run_id = ? ORDER BY created_at ASC, id ASC',
        runId,
      )
      .map(mapStep);
  }

  private assertActiveLease(step: WorkStepRecord, leaseToken: string, nowMs: number): void {
    if (step.status !== 'running' || !step.leaseToken || step.leaseToken !== leaseToken) {
      throw new WorkKernelConflictError(`Invalid or missing lease for step "${step.id}"`);
    }
    if (!step.leaseExpiresAt || Date.parse(step.leaseExpiresAt) <= nowMs) {
      throw new WorkKernelConflictError(`Lease expired for step "${step.id}"`);
    }
  }

  private appendEventInTx(
    runId: string,
    stepId: string | null,
    eventType: string,
    actorRole: string,
    payload: Record<string, unknown>,
    timestamp: string,
  ): void {
    const maxRow = this.db.get<{ max_seq: number | null }>(
      'SELECT MAX(run_seq) AS max_seq FROM work_kernel_events WHERE run_id = ?',
      runId,
    );
    const nextSeq = (maxRow?.max_seq ?? 0) + 1;
    this.db.run(
      `INSERT INTO work_kernel_events (run_id, run_seq, step_id, event_type, actor_role, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      runId,
      nextSeq,
      stepId,
      eventType,
      normalizeAgentRoleId(actorRole) || 'system',
      JSON.stringify(payload),
      timestamp,
    );
  }

  private cascadeBlockDependentsInTx(
    runId: string,
    failedStepId: string,
    reason: string,
    timestamp: string,
  ): void {
    const steps = this.getStepsInTx(runId);
    const blockedIds = new Set<string>([failedStepId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of steps) {
        if (blockedIds.has(s.id)) continue;
        if (s.status === 'completed' || s.status === 'cancelled' || s.status === 'failed' || s.status === 'blocked') {
          continue;
        }
        if (s.dependsOn.some((dep) => blockedIds.has(dep))) {
          blockedIds.add(s.id);
          changed = true;
          this.db.run(
            `UPDATE work_kernel_steps SET status = 'blocked', last_error = ?, updated_at = ? WHERE run_id = ? AND id = ?`,
            reason,
            timestamp,
            runId,
            s.id,
          );
        }
      }
    }
  }

  private assertNonTerminalRun(run: WorkRunRecord, operation: string): void {
    if (TERMINAL_WORK_RUN_STATUSES.has(run.status)) {
      throw new WorkKernelConflictError(
        `Run "${run.id}" is terminal (${run.status}); rejecting ${operation}`,
      );
    }
  }

  /** Atomically fail a run on circuit breaker breach and clear all active leases (P2-4). */
  private terminateRunBreakerInTx(
    runId: string,
    reason: 'wall_clock_exceeded' | 'max_steps_exceeded',
    payload: Record<string, unknown>,
    timestamp: string,
  ): void {
    this.db.run(
      `UPDATE work_kernel_steps
       SET status = 'failed',
           lease_token = NULL,
           lease_worker_id = NULL,
           lease_expires_at = NULL,
           last_error = ?,
           updated_at = ?
       WHERE run_id = ? AND status IN ('pending', 'running', 'retry_scheduled', 'awaiting_approval')`,
      reason,
      timestamp,
      runId,
    );
    this.db.run(
      `UPDATE work_kernel_runs SET status = 'failed', cancel_reason = ?, updated_at = ?, ended_at = ? WHERE id = ?`,
      reason,
      timestamp,
      timestamp,
      runId,
    );
    this.appendEventInTx(runId, null, `run.${reason}`, 'orchestrator', payload, timestamp);
  }

  private recomputeRunStatusInTx(runId: string, timestamp: string): void {
    const run = this.requireRunInTx(runId);
    if (TERMINAL_WORK_RUN_STATUSES.has(run.status)) return;
    const steps = this.getStepsInTx(runId);

    const allCompleted = steps.every((s) => s.status === 'completed');
    const anyRunning = steps.some((s) => s.status === 'running');
    const anyAwaiting = steps.some((s) => s.status === 'awaiting_approval');
    const anyPendingOrRetry = steps.some((s) => s.status === 'pending' || s.status === 'retry_scheduled');
    const anyFailed = steps.some((s) => s.status === 'failed');

    let nextStatus: WorkRunStatus = run.status;
    let endedAt: string | null = null;
    if (allCompleted) {
      nextStatus = 'completed';
      endedAt = timestamp;
    } else if (anyRunning) {
      nextStatus = 'running';
    } else if (anyAwaiting) {
      nextStatus = 'awaiting_approval';
    } else if (anyPendingOrRetry) {
      nextStatus = 'running';
    } else if (anyFailed) {
      nextStatus = 'failed';
      endedAt = timestamp;
    } else {
      nextStatus = 'blocked';
      endedAt = timestamp;
    }

    this.db.run(
      `UPDATE work_kernel_runs SET status = ?, updated_at = ?, ended_at = COALESCE(?, ended_at) WHERE id = ?`,
      nextStatus,
      timestamp,
      endedAt,
      runId,
    );
  }
}
