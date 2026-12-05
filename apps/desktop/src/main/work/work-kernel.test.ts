/**
 * Phase 2 Tests — WorkKernel (DAG, leases, maxParallel, maxDepth, cancel kill-switch,
 * tainted blackboard) & Integer BudgetLedger (append-only reserve/settle/release,
 * parallel overspend race protection, 5-axis circuit breaker, legacy migration).
 *
 * @module main/work/work-kernel.test
 */
import { describe, expect, it } from 'vitest';
import { createNodeSqliteDatabase } from './test-support';
import { WorkDb } from './work-sqlite';
import {
  WorkKernel,
  WorkKernelConflictError,
  WorkKernelValidationError,
} from './work-kernel';
import {
  BudgetLedger,
  usdToMicroUsd,
} from './budget-ledger';
import { BudgetService } from '../budget/budget-service';
import { ManagementLedger } from '../finance/management-ledger';

function createHarness() {
  const { db, close } = createNodeSqliteDatabase();
  const workDb = new WorkDb(db);
  const kernel = new WorkKernel(workDb);
  const ledger = new BudgetLedger(workDb);
  return { workDb, kernel, ledger, close };
}

describe('WorkKernel — Unified Durable Execution Engine', () => {
  it('enforces DAG topological order, rejects cycles, unknown deps, and unknown roles', () => {
    const { kernel, close } = createHarness();
    try {
      // Cycle rejected
      expect(() =>
        kernel.createRun({
          kind: 'orchestrator',
          goal: 'Cycle test',
          steps: [
            { id: 'a', roleId: 'orchestrator', kind: 'plan', dependsOn: ['b'] },
            { id: 'b', roleId: 'builder', kind: 'code', dependsOn: ['a'] },
          ],
        }),
      ).toThrow(WorkKernelValidationError);

      // Unknown role rejected fail-closed
      expect(() =>
        kernel.createRun({
          kind: 'orchestrator',
          goal: 'Bad role',
          steps: [{ id: 'a', roleId: 'evil-unknown-role', kind: 'plan' }],
        }),
      ).toThrow(WorkKernelValidationError);

      // Valid DAG executes strictly in dependency order
      const now = 1_700_000_000_000;
      const run = kernel.createRun({
        id: 'run-dag-1',
        kind: 'orchestrator',
        goal: 'Ship campaign',
        steps: [
          { id: 'plan', roleId: 'orchestrator', kind: 'plan' },
          { id: 'build', roleId: 'builder', kind: 'implement', dependsOn: ['plan'] },
        ],
        nowMs: now,
      });

      const first = kernel.claimNextStep(run.id, { workerId: 'w1', nowMs: now });
      expect(first?.step.id).toBe('plan');
      // Dependent step cannot be claimed until 'plan' completes
      expect(kernel.claimNextStep(run.id, { workerId: 'w2', nowMs: now })).toBeNull();

      const completedPlan = kernel.completeStep(run.id, 'plan', first!.leaseToken, {
        output: { ok: true },
        provider: 'izzi-managed',
        model: 'gpt-5.4',
        modelSource: 'managed',
        nowMs: now + 100,
      });
      expect(completedPlan.status).toBe('completed');
      expect(completedPlan.receiptDigest).toMatch(/^[a-f0-9]{64}$/);

      const second = kernel.claimNextStep(run.id, { workerId: 'w2', nowMs: now + 200 });
      expect(second?.step.id).toBe('build');
      kernel.completeStep(run.id, 'build', second!.leaseToken, {
        output: { built: true },
        nowMs: now + 300,
      });

      expect(kernel.getRun(run.id)?.status).toBe('completed');
      expect(kernel.listEvents(run.id).map((e) => e.runSeq)).toEqual([1, 2, 3, 4, 5]);
    } finally {
      close();
    }
  });

  it('enforces maxParallel=2, maxDepth=2, and lease expiry recovery with blocked cascade', () => {
    const { kernel, close } = createHarness();
    try {
      const now = 1_700_000_000_000;
      const run = kernel.createRun({
        id: 'run-bounds',
        kind: 'orchestrator',
        goal: 'Parallel & depth bounds',
        maxParallel: 2,
        maxDepth: 2,
        steps: [
          { id: 'p1', roleId: 'grower', kind: 'research', maxAttempts: 1 },
          { id: 'p2', roleId: 'accountant', kind: 'ledger', maxAttempts: 2 },
          { id: 'p3', roleId: 'saler', kind: 'crm', maxAttempts: 1 },
          { id: 'final', roleId: 'orchestrator', kind: 'merge', dependsOn: ['p1'] },
        ],
        nowMs: now,
      });

      // maxParallel=2: claims p1 and p2, refuses 3rd concurrent claim
      const c1 = kernel.claimNextStep(run.id, { workerId: 'w1', leaseMs: 1_000, nowMs: now });
      const c2 = kernel.claimNextStep(run.id, { workerId: 'w2', leaseMs: 1_000, nowMs: now });
      const c3 = kernel.claimNextStep(run.id, { workerId: 'w3', leaseMs: 1_000, nowMs: now });
      expect(c1?.step.id).toBe('p1');
      expect(c2?.step.id).toBe('p2');
      expect(c3).toBeNull();

      // Depth enforcement: 0 -> 1 -> 2 allowed, depth 3 rejected
      const d1 = kernel.addChildStep(run.id, 'p2', { id: 'child-d1', roleId: 'builder', kind: 'sub', idempotencyKey: 'idem-d1' }, now);
      expect(d1.depth).toBe(1);
      // Idempotency key returns existing step cleanly
      expect(kernel.addChildStep(run.id, 'p2', { id: 'child-d1-dup', roleId: 'builder', kind: 'sub', idempotencyKey: 'idem-d1' }, now).id).toBe('child-d1');

      const d2 = kernel.addChildStep(run.id, 'child-d1', { id: 'child-d2', roleId: 'socrates', kind: 'verify' }, now);
      expect(d2.depth).toBe(2);
      expect(() =>
        kernel.addChildStep(run.id, 'child-d2', { id: 'child-d3', roleId: 'builder', kind: 'too-deep' }, now),
      ).toThrow(WorkKernelValidationError);

      // Lease expiry recovery: p1 (maxAttempts=1) fails & blocks 'final'; p2 (maxAttempts=2) schedules retry
      const recovered = kernel.recoverStaleLeases(run.id, now + 2_000);
      expect(recovered).toBe(2);
      const steps = new Map(kernel.getSteps(run.id).map((s) => [s.id, s]));
      expect(steps.get('p1')?.status).toBe('failed');
      expect(steps.get('final')?.status).toBe('blocked');
      expect(steps.get('p2')?.status).toBe('retry_scheduled');
    } finally {
      close();
    }
  });

  it('Run Cancel / Kill Switch clears leases and rejects late worker completion', () => {
    const { kernel, close } = createHarness();
    try {
      const now = 1_700_000_000_000;
      const run = kernel.createRun({
        id: 'run-kill',
        kind: 'orchestrator',
        goal: 'Kill switch test',
        steps: [
          { id: 's1', roleId: 'builder', kind: 'work' },
          { id: 's2', roleId: 'socrates', kind: 'verify', dependsOn: ['s1'] },
        ],
        nowMs: now,
      });

      const claimed = kernel.claimNextStep(run.id, { workerId: 'w1', nowMs: now })!;
      const cancelled = kernel.cancelRun(run.id, 'operator_emergency_stop', now + 100);
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.cancelReason).toBe('operator_emergency_stop');

      // Late worker completion MUST fail closed
      expect(() =>
        kernel.completeStep(run.id, 's1', claimed.leaseToken, { output: { late: true }, nowMs: now + 200 }),
      ).toThrow(WorkKernelConflictError);

      // Next claim returns null
      expect(kernel.claimNextStep(run.id, { workerId: 'w2', nowMs: now + 300 })).toBeNull();
    } finally {
      close();
    }
  });

  it('propagates sticky taint from WorkBlackboard to run and all downstream claimed steps', () => {
    const { kernel, close } = createHarness();
    try {
      const now = 1_700_000_000_000;
      const run = kernel.createRun({
        id: 'run-bb-taint',
        kind: 'orchestrator',
        goal: 'Taint propagation',
        steps: [
          { id: 's1', roleId: 'grower', kind: 'fetch' },
          { id: 's2', roleId: 'builder', kind: 'act', dependsOn: ['s1'] },
        ],
        nowMs: now,
      });

      expect(kernel.getRun(run.id)?.tainted).toBe(false);
      const c1 = kernel.claimNextStep(run.id, { workerId: 'w1', nowMs: now })!;
      expect(c1.runTainted).toBe(false);

      const bb = kernel.writeBlackboard({
        runId: run.id,
        stepId: 's1',
        key: 'web-lead',
        authorRole: 'grower',
        kind: 'evidence',
        content: { raw: 'untrusted external web text' },
        tainted: true,
        sourceLabel: 'external-web',
      }, now + 50);
      expect(bb.tainted).toBe(true);
      expect(kernel.getRun(run.id)?.tainted).toBe(true);

      kernel.completeStep(run.id, 's1', c1.leaseToken, { output: { done: true }, nowMs: now + 100 });
      const c2 = kernel.claimNextStep(run.id, { workerId: 'w2', nowMs: now + 200 })!;
      expect(c2.runTainted).toBe(true);
      expect(c2.step.taintedInput).toBe(true);
    } finally {
      close();
    }
  });
});

describe('BudgetLedger — Integer micro-USD Reserve/Settle & 5-Axis Circuit Breaker', () => {
  it('prevents parallel overspend via atomic reserve/settle/release with exact integer micro-USD', () => {
    const { ledger, close } = createHarness();
    try {
      const now = 1_700_000_000_000;
      const policy = {
        maxRunMicroUsd: 100_000, // $0.10
        maxDailyMicroUsd: 500_000,
        maxMonthlyMicroUsd: 5_000_000,
        maxRunTokens: 50_000,
        maxRunSteps: 10,
        maxRunWallMs: 60_000,
        maxRunLoops: 2,
      };

      // Worker 1 reserves $0.06
      const r1 = ledger.reserve({
        runId: 'run-race',
        stepId: 's1',
        agentId: 'builder',
        department: 'engineering',
        provider: 'izzi-managed',
        model: 'gpt-5.4',
        estimatedMicroUsd: 60_000,
        estimatedInputTokens: 2_000,
        estimatedOutputTokens: 1_000,
        currentRunSteps: 0,
        elapsedWallMs: 100,
        currentLoops: 0,
        policy,
        nowMs: now,
      });
      expect(r1.ok).toBe(true);
      if (!r1.ok) throw new Error('expected r1 ok');

      // Worker 2 tries to reserve $0.06 concurrently -> DENIED (60k + 60k > 100k)!
      const r2 = ledger.reserve({
        runId: 'run-race',
        stepId: 's2',
        agentId: 'grower',
        department: 'growth',
        provider: 'izzi-managed',
        model: 'gemini-2.5-pro',
        estimatedMicroUsd: 60_000,
        estimatedInputTokens: 2_000,
        estimatedOutputTokens: 1_000,
        currentRunSteps: 0,
        elapsedWallMs: 100,
        currentLoops: 0,
        policy,
        nowMs: now,
      });
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.reason).toBe('budget_run_usd_exceeded');

      // Settle Worker 1 at actual $0.025 -> frees $0.035 cleanly!
      const settled = ledger.settle(r1.reservationId, {
        actualMicroUsd: 25_000,
        actualInputTokens: 1_200,
        actualOutputTokens: 400,
        nowMs: now + 500,
      });
      expect(settled.netMicroUsd).toBe(25_000);
      expect(settled.openReservations).toBe(0);
      expect(settled.netTotalTokens).toBe(1_600);

      // Double-settle throws
      expect(() =>
        ledger.settle(r1.reservationId, {
          actualMicroUsd: 25_000,
          actualInputTokens: 1_200,
          actualOutputTokens: 400,
          nowMs: now + 600,
        }),
      ).toThrow();

      // Now Worker 2 can reserve $0.06 (25k + 60k = 85k <= 100k), then release refunds to 25k
      const r2Retry = ledger.reserve({
        runId: 'run-race',
        stepId: 's2',
        agentId: 'grower',
        department: 'growth',
        provider: 'izzi-managed',
        model: 'gemini-2.5-pro',
        estimatedMicroUsd: 60_000,
        estimatedInputTokens: 2_000,
        estimatedOutputTokens: 1_000,
        currentRunSteps: 1,
        elapsedWallMs: 600,
        currentLoops: 0,
        policy,
        nowMs: now + 600,
      });
      expect(r2Retry.ok).toBe(true);
      if (!r2Retry.ok) throw new Error('expected r2Retry ok');
      const released = ledger.release(r2Retry.reservationId, now + 700);
      expect(released.netMicroUsd).toBe(25_000);
      expect(released.openReservations).toBe(0);
    } finally {
      close();
    }
  });

  it('halts $0 subscription/local models via Token, Step, Wall-Clock, and Loop circuit breakers', () => {
    const { ledger, close } = createHarness();
    try {
      const base = {
        runId: 'run-zero-usd',
        stepId: 's1',
        agentId: 'builder',
        department: 'engineering',
        provider: 'local-ollama',
        model: 'llama3.3',
        estimatedMicroUsd: 0,
        estimatedInputTokens: 1_000,
        estimatedOutputTokens: 500,
        currentRunSteps: 0,
        elapsedWallMs: 100,
        currentLoops: 0,
      };

      const tokDeny = ledger.reserve({ ...base, policy: { maxRunTokens: 1_000 } });
      expect(tokDeny.ok).toBe(false);
      if (!tokDeny.ok) expect(tokDeny.reason).toBe('budget_tokens_exceeded');

      const stepDeny = ledger.reserve({ ...base, currentRunSteps: 5, policy: { maxRunSteps: 5 } });
      expect(stepDeny.ok).toBe(false);
      if (!stepDeny.ok) expect(stepDeny.reason).toBe('budget_steps_exceeded');

      const wallDeny = ledger.reserve({ ...base, elapsedWallMs: 61_000, policy: { maxRunWallMs: 60_000 } });
      expect(wallDeny.ok).toBe(false);
      if (!wallDeny.ok) expect(wallDeny.reason).toBe('budget_wall_clock_exceeded');

      const loopDeny = ledger.reserve({ ...base, currentLoops: 3, policy: { maxRunLoops: 2 } });
      expect(loopDeny.ok).toBe(false);
      if (!loopDeny.ok) expect(loopDeny.reason).toBe('budget_loops_exceeded');

      // NaN / negative rejected fail-closed
      expect(() => usdToMicroUsd(Number.NaN)).toThrow(RangeError);
      expect(() => usdToMicroUsd(-1)).toThrow(RangeError);
    } finally {
      close();
    }
  });

  it('migrates legacy budget_entry records idempotently once onto the same WorkDb', () => {
    const { ledger, close } = createHarness();
    try {
      const legacy = [
        { id: 'leg-1', model: 'gpt-5.4', costUSD: 0.123456, timestamp: '2026-12-01T00:00:00.000Z' },
        { id: 'leg-2', model: 'claude-4-sonnet', costUSD: 0.25, timestamp: '2026-12-02T00:00:00.000Z' },
        { id: 'leg-bad', model: 'bad', costUSD: Number.NaN, timestamp: '2026-12-02T00:00:00.000Z' },
      ];
      const first = ledger.migrateLegacyBudgetEntries(legacy);
      expect(first).toEqual({ imported: 2, skipped: 1 });

      // Re-running migration is 100% idempotent
      const second = ledger.migrateLegacyBudgetEntries(legacy);
      expect(second).toEqual({ imported: 0, skipped: 3 });
      expect(ledger.getRunSnapshot('legacy').netMicroUsd).toBe(373_456);
    } finally {
      close();
    }
  });

  it('wires BudgetService.listEntries() -> BudgetLedger.migrateLegacyBudgetEntries() -> ManagementLedger.computeTrueUnitEconomics() idempotently', () => {
    const { workDb, ledger, close } = createHarness();
    try {
      const settings = new Map<string, string>();
      const rows = new Map<string, { type: string; value: unknown }>();
      const budgetService = new BudgetService({
        getSetting: (k) => settings.get(k) ?? null,
        setSetting: (k, v) => { settings.set(k, v); },
        getUserData: (type) => [...rows.values()].filter((r) => r.type === type).map((r) => r.value),
        cacheUserData: (id, type, value) => { rows.set(id, { type, value }); },
        deleteUserData: (id) => { rows.delete(id); },
      });
      budgetService.recordUsage({ model: 'gpt-5.4', costUSD: 2.0, timestamp: '2026-12-04T12:00:00.000Z' });
      budgetService.recordUsage({ model: 'claude-4-sonnet', costUSD: 0.5, timestamp: '2026-12-04T13:00:00.000Z' });

      const listed = budgetService.listEntries();
      expect(listed).toHaveLength(2);
      expect(ledger.migrateLegacyBudgetEntries(listed)).toEqual({ imported: 2, skipped: 0 });
      // Simulating a second app boot must NOT double-import legacy spend or mutate legacy storage:
      expect(ledger.migrateLegacyBudgetEntries(budgetService.listEntries())).toEqual({ imported: 0, skipped: 2 });
      expect(rows.size).toBe(2);
      expect(ledger.getRunSnapshot('legacy').netMicroUsd).toBe(2_500_000);

      // Verify ManagementLedger.computeTrueUnitEconomics() reads migrated legacy AI spend cleanly on the same WorkDb:
      const mgmt = new ManagementLedger(workDb, {
        confirmOwnerAction: async () => ({ approved: false, reviewerId: '' }),
      });
      const pnl = mgmt.computeTrueUnitEconomics({
        fromDate: '2026-12-04',
        toDate: '2026-12-04',
        fx: { fxRateVndPerUsd: 25_000, fxRateSource: 'owner_manual', fxRateDate: '2026-12-04' },
      });
      expect(pnl.aiOpsSpendMicroUsd).toBe(2_500_000);
      expect(pnl.aiOpsSpendVnd).toBe(62_500);
    } finally {
      close();
    }
  });

  it('does not grant phantom negative daily headroom when releasing an older (>24h) reservation', () => {
    const { ledger, close } = createHarness();
    try {
      const tOld = Date.parse('2026-12-01T00:00:00.000Z');
      const tNow = Date.parse('2026-12-03T00:00:00.000Z'); // 48h later
      const oldRes = ledger.reserve({
        runId: 'run-old',
        stepId: 's1',
        agentId: 'builder',
        department: 'engineering',
        provider: 'izzi-managed',
        model: 'gpt-5.4',
        estimatedMicroUsd: 500_000,
        estimatedInputTokens: 1_000,
        estimatedOutputTokens: 500,
        currentRunSteps: 0,
        elapsedWallMs: 100,
        currentLoops: 0,
        nowMs: tOld,
      });
      expect(oldRes.ok).toBe(true);
      if (!oldRes.ok) throw new Error('expected oldRes ok');

      const released = ledger.release(oldRes.reservationId, tNow);
      expect(released.netMicroUsd).toBe(0);
      expect(released.dailyNetMicroUsd).toBe(0);
    } finally {
      close();
    }
  });

  it('boots cleanly alongside pre-existing legacy work-v0 tables (work_runs/work_steps/work_events) without collision', () => {
    const { db, close } = createNodeSqliteDatabase();
    try {
      const workDb = new WorkDb(db);
      // Simulate real upgraded desktop user profile DB (beta.17..beta.157) with legacy work-v0 tables BEFORE WorkKernel boots!
      workDb.exec(`
        CREATE TABLE workspaces (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          kind TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE work_runs (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          title TEXT NOT NULL,
          brief TEXT NOT NULL,
          state TEXT NOT NULL,
          origin TEXT NOT NULL,
          plan_hash TEXT NOT NULL,
          root_run_id TEXT NOT NULL,
          lineage_kind TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE work_steps (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES work_runs(id),
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          seq INTEGER NOT NULL,
          key TEXT NOT NULL,
          kind TEXT NOT NULL,
          label TEXT NOT NULL,
          status TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE work_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          run_id TEXT NOT NULL REFERENCES work_runs(id),
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          run_seq INTEGER NOT NULL,
          type TEXT NOT NULL,
          payload_version INTEGER NOT NULL,
          payload TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO workspaces (id, name, kind, schema_version, created_at, updated_at)
        VALUES ('ws-legacy', 'Legacy', 'personal', 1, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z');
      `);

      // Initializing WorkKernel on a DB containing legacy work_runs/work_steps/work_events MUST succeed!
      const upgradedKernel = new WorkKernel(workDb);
      const run = upgradedKernel.createRun({
        kind: 'workflow',
        goal: 'Upgrade regression check',
        department: 'ops',
        steps: [{ id: 's1', roleId: 'orchestrator', kind: 'agent_step', idempotencyKey: 'idem-1' }],
      });
      expect(run.id).toBeTruthy();
      expect(upgradedKernel.getRun(run.id)?.goal).toBe('Upgrade regression check');

      // Legacy workspaces row remains completely untouched
      const legacyWs = workDb.get<{ id: string }>('SELECT id FROM workspaces WHERE id = ?', 'ws-legacy');
      expect(legacyWs?.id).toBe('ws-legacy');
    } finally {
      close();
    }
  });
});
