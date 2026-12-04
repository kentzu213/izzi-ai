/**
 * BudgetLedger — Append-Only Integer micro-USD Reserve/Settle Ledger &
 * 5-Axis Circuit Breaker on `WorkDb` (Phase 2).
 *
 * Security & correctness invariants (fail-closed):
 *  - Every monetary value is stored strictly as a safe integer in `micro-USD`
 *    (`1 USD = 1_000_000 micro-USD`). ZERO floating-point accumulation drift.
 *  - Append-only SQLite table (`budget_ledger`) — rows are NEVER updated or
 *    deleted; `settle()` appends the exact signed delta `(actual - reserved)`
 *    and `release()` appends `-reserved`, enforced by `UNIQUE(reservation_id, entry_kind)`.
 *  - Atomic `BEGIN IMMEDIATE` write lock on `reserve()` eliminates parallel
 *    worker overspend races!
 *  - 5-Axis Circuit Breaker (`USD` + `Tokens` + `Steps` + `Wall-Clock` + `Loops`)
 *    ensures `$0` subscription or local models can NEVER run away infinitely.
 *  - Idempotent one-time migration helper imports legacy `user_data`
 *    `budget_entry` records onto the same SQLite connection.
 *
 * @module main/work/budget-ledger
 */
import { randomUUID } from 'node:crypto';
import type { WorkDb } from './work-sqlite';

export const MICRO_USD_PER_USD = 1_000_000;

export type BudgetLedgerEntryKind = 'reserve' | 'settle' | 'release' | 'legacy_import';

export type BudgetDenialReason =
  | 'budget_run_usd_exceeded'
  | 'budget_daily_usd_exceeded'
  | 'budget_monthly_usd_exceeded'
  | 'budget_tokens_exceeded'
  | 'budget_steps_exceeded'
  | 'budget_wall_clock_exceeded'
  | 'budget_loops_exceeded';

export interface BudgetLimitsPolicy {
  /** Maximum micro-USD allowed for a single run (committed + open reserved). */
  maxRunMicroUsd: number;
  /** Maximum micro-USD allowed globally across the rolling 24h window. */
  maxDailyMicroUsd: number;
  /** Maximum micro-USD allowed globally across the rolling 30d window. */
  maxMonthlyMicroUsd: number;
  /** Maximum total tokens (input + output + reserved) for a single run. */
  maxRunTokens: number;
  /** Maximum steps allowed for a single run. */
  maxRunSteps: number;
  /** Maximum wall-clock duration (ms) for a single run. */
  maxRunWallMs: number;
  /** Maximum verification/retry loops allowed for a single run. */
  maxRunLoops: number;
}

export const DEFAULT_BUDGET_LIMITS_POLICY: Readonly<BudgetLimitsPolicy> = Object.freeze({
  maxRunMicroUsd: 500_000, // $0.50 per run
  maxDailyMicroUsd: 2_000_000, // $2.00 per day
  maxMonthlyMicroUsd: 20_000_000, // $20.00 per month
  maxRunTokens: 200_000,
  maxRunSteps: 20,
  maxRunWallMs: 10 * 60_000,
  maxRunLoops: 2,
});

/**
 * Owner-level hard budget ceilings (P1-4). Per-run policy overrides can ONLY
 * tighten limits (`min(override, ceiling)`), NEVER inflate them above owner caps.
 */
export const DEFAULT_OWNER_BUDGET_CEILINGS: Readonly<BudgetLimitsPolicy> = Object.freeze({
  maxRunMicroUsd: 5_000_000, // $5.00 hard ceiling per run
  maxDailyMicroUsd: 20_000_000, // $20.00 hard ceiling per 24h
  maxMonthlyMicroUsd: 200_000_000, // $200.00 hard ceiling per 30d
  maxRunTokens: 1_000_000,
  maxRunSteps: 50,
  maxRunWallMs: 30 * 60_000,
  maxRunLoops: 5,
});

export interface ReserveBudgetInput {
  reservationId?: string;
  runId: string;
  stepId?: string | null;
  agentId: string;
  department: string;
  provider: string;
  model: string;
  estimatedMicroUsd: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  /** Current run step index/count (1-based or completed+active count before this call). */
  currentRunSteps: number;
  /** Current run elapsed wall-clock ms. */
  elapsedWallMs: number;
  /** Current run send-back/retry loop count. */
  currentLoops: number;
  policy?: Partial<BudgetLimitsPolicy>;
  nowMs?: number;
}

export interface SettleBudgetInput {
  actualMicroUsd: number;
  actualInputTokens: number;
  actualOutputTokens: number;
  nowMs?: number;
}

export interface RunBudgetSnapshot {
  runId: string;
  netMicroUsd: number;
  netInputTokens: number;
  netOutputTokens: number;
  netTotalTokens: number;
  dailyNetMicroUsd: number;
  monthlyNetMicroUsd: number;
  openReservations: number;
  /** Total non-released reservations recorded for this run (atomic step counter). */
  committedAndOpenSteps: number;
}

export type ReserveBudgetResult =
  | { ok: true; reservationId: string; snapshot: RunBudgetSnapshot }
  | { ok: false; reason: BudgetDenialReason; snapshot: RunBudgetSnapshot };

export interface LegacyBudgetEntryInput {
  id: string;
  model: string;
  costUSD: number;
  timestamp: string;
}

export function assertNonNegativeSafeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer (got ${String(value)})`);
  }
  return value;
}

/** Convert a non-negative finite USD float to integer micro-USD (fail-closed on NaN/negative/Infinity). */
export function usdToMicroUsd(usd: number): number {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) {
    throw new RangeError(`Invalid USD amount: ${String(usd)}`);
  }
  const micro = Math.round(usd * MICRO_USD_PER_USD);
  return assertNonNegativeSafeInt(micro, 'microUsd');
}

export function ensureBudgetLedgerSchema(db: WorkDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS budget_ledger (
      id TEXT PRIMARY KEY,
      entry_kind TEXT NOT NULL CHECK (entry_kind IN ('reserve', 'settle', 'release', 'legacy_import')),
      reservation_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      step_id TEXT,
      agent_id TEXT NOT NULL,
      department TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      amount_micro_usd INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE (reservation_id, entry_kind)
    );

    CREATE TABLE IF NOT EXISTS budget_policy_ceilings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      max_run_micro_usd INTEGER NOT NULL,
      max_daily_micro_usd INTEGER NOT NULL,
      max_monthly_micro_usd INTEGER NOT NULL,
      max_run_tokens INTEGER NOT NULL,
      max_run_steps INTEGER NOT NULL,
      max_run_wall_ms INTEGER NOT NULL,
      max_run_loops INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_budget_ledger_run ON budget_ledger(run_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_budget_ledger_created ON budget_ledger(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_budget_ledger_department ON budget_ledger(department, created_at DESC);
  `);
}

function validatePolicyValues(p: BudgetLimitsPolicy): BudgetLimitsPolicy {
  assertNonNegativeSafeInt(p.maxRunMicroUsd, 'maxRunMicroUsd');
  assertNonNegativeSafeInt(p.maxDailyMicroUsd, 'maxDailyMicroUsd');
  assertNonNegativeSafeInt(p.maxMonthlyMicroUsd, 'maxMonthlyMicroUsd');
  assertNonNegativeSafeInt(p.maxRunTokens, 'maxRunTokens');
  assertNonNegativeSafeInt(p.maxRunSteps, 'maxRunSteps');
  assertNonNegativeSafeInt(p.maxRunWallMs, 'maxRunWallMs');
  assertNonNegativeSafeInt(p.maxRunLoops, 'maxRunLoops');
  return p;
}

/**
 * Clamp caller overrides against persisted owner ceilings (P1-4):
 * per-run policy can ONLY tighten limits (`min(requested, ceiling)`), NEVER inflate them.
 */
function mergePolicyWithCeilings(
  overrides: Partial<BudgetLimitsPolicy> | undefined,
  ceilings: BudgetLimitsPolicy,
): BudgetLimitsPolicy {
  const requested = validatePolicyValues({
    maxRunMicroUsd: overrides?.maxRunMicroUsd ?? DEFAULT_BUDGET_LIMITS_POLICY.maxRunMicroUsd,
    maxDailyMicroUsd: overrides?.maxDailyMicroUsd ?? DEFAULT_BUDGET_LIMITS_POLICY.maxDailyMicroUsd,
    maxMonthlyMicroUsd: overrides?.maxMonthlyMicroUsd ?? DEFAULT_BUDGET_LIMITS_POLICY.maxMonthlyMicroUsd,
    maxRunTokens: overrides?.maxRunTokens ?? DEFAULT_BUDGET_LIMITS_POLICY.maxRunTokens,
    maxRunSteps: overrides?.maxRunSteps ?? DEFAULT_BUDGET_LIMITS_POLICY.maxRunSteps,
    maxRunWallMs: overrides?.maxRunWallMs ?? DEFAULT_BUDGET_LIMITS_POLICY.maxRunWallMs,
    maxRunLoops: overrides?.maxRunLoops ?? DEFAULT_BUDGET_LIMITS_POLICY.maxRunLoops,
  });
  return {
    maxRunMicroUsd: Math.min(requested.maxRunMicroUsd, ceilings.maxRunMicroUsd),
    maxDailyMicroUsd: Math.min(requested.maxDailyMicroUsd, ceilings.maxDailyMicroUsd),
    maxMonthlyMicroUsd: Math.min(requested.maxMonthlyMicroUsd, ceilings.maxMonthlyMicroUsd),
    maxRunTokens: Math.min(requested.maxRunTokens, ceilings.maxRunTokens),
    maxRunSteps: Math.min(requested.maxRunSteps, ceilings.maxRunSteps),
    maxRunWallMs: Math.min(requested.maxRunWallMs, ceilings.maxRunWallMs),
    maxRunLoops: Math.min(requested.maxRunLoops, ceilings.maxRunLoops),
  };
}

interface RawCeilingsRow {
  max_run_micro_usd: number;
  max_daily_micro_usd: number;
  max_monthly_micro_usd: number;
  max_run_tokens: number;
  max_run_steps: number;
  max_run_wall_ms: number;
  max_run_loops: number;
}

interface RawLedgerRow {
  id: string;
  entry_kind: BudgetLedgerEntryKind;
  reservation_id: string;
  run_id: string;
  step_id: string | null;
  agent_id: string;
  department: string;
  provider: string;
  model: string;
  amount_micro_usd: number;
  input_tokens: number;
  output_tokens: number;
  created_at: string;
}

export class BudgetLedger {
  constructor(
    private readonly db: WorkDb,
    initialOwnerCeilings?: Partial<BudgetLimitsPolicy>,
  ) {
    ensureBudgetLedgerSchema(db);
    // Only initialize ceilings when the singleton row does not exist yet so subsequent
    // instantiations cannot silently overwrite persisted owner ceilings (P2).
    const existing = this.db.get<{ id: number }>('SELECT id FROM budget_policy_ceilings WHERE id = 1');
    if (!existing) {
      this.setOwnerCeilings(initialOwnerCeilings ?? DEFAULT_OWNER_BUDGET_CEILINGS, {
        ownerAuthorized: true,
      });
    }
  }

  /** Read the persisted owner-level hard budget ceilings (P1-4). */
  getOwnerCeilings(): BudgetLimitsPolicy {
    const row = this.db.get<RawCeilingsRow>('SELECT * FROM budget_policy_ceilings WHERE id = 1');
    if (!row) return { ...DEFAULT_OWNER_BUDGET_CEILINGS };
    return {
      maxRunMicroUsd: Number(row.max_run_micro_usd),
      maxDailyMicroUsd: Number(row.max_daily_micro_usd),
      maxMonthlyMicroUsd: Number(row.max_monthly_micro_usd),
      maxRunTokens: Number(row.max_run_tokens),
      maxRunSteps: Number(row.max_run_steps),
      maxRunWallMs: Number(row.max_run_wall_ms),
      maxRunLoops: Number(row.max_run_loops),
    };
  }

  /**
   * Explicitly update owner-level hard budget ceilings (persisted in `WorkDb`).
   * Requires explicit `ownerAuthorized: true` to prevent accidental/unprivileged mutations (P2).
   */
  setOwnerCeilings(
    next: Partial<BudgetLimitsPolicy>,
    opts: { ownerAuthorized: true; nowMs?: number },
  ): BudgetLimitsPolicy {
    if (!opts || opts.ownerAuthorized !== true) {
      throw new Error('Owner authorization required to modify budget ceilings');
    }
    const nowMs = opts.nowMs ?? Date.now();
    if (!Number.isFinite(nowMs)) throw new RangeError('Invalid nowMs');
    const timestamp = new Date(nowMs).toISOString();
    return this.db.transaction(() => {
      const current = this.getOwnerCeilings();
      const merged = validatePolicyValues({
        maxRunMicroUsd: next.maxRunMicroUsd ?? current.maxRunMicroUsd,
        maxDailyMicroUsd: next.maxDailyMicroUsd ?? current.maxDailyMicroUsd,
        maxMonthlyMicroUsd: next.maxMonthlyMicroUsd ?? current.maxMonthlyMicroUsd,
        maxRunTokens: next.maxRunTokens ?? current.maxRunTokens,
        maxRunSteps: next.maxRunSteps ?? current.maxRunSteps,
        maxRunWallMs: next.maxRunWallMs ?? current.maxRunWallMs,
        maxRunLoops: next.maxRunLoops ?? current.maxRunLoops,
      });
      this.db.run(
        `INSERT INTO budget_policy_ceilings (
          id, max_run_micro_usd, max_daily_micro_usd, max_monthly_micro_usd,
          max_run_tokens, max_run_steps, max_run_wall_ms, max_run_loops, updated_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          max_run_micro_usd = excluded.max_run_micro_usd,
          max_daily_micro_usd = excluded.max_daily_micro_usd,
          max_monthly_micro_usd = excluded.max_monthly_micro_usd,
          max_run_tokens = excluded.max_run_tokens,
          max_run_steps = excluded.max_run_steps,
          max_run_wall_ms = excluded.max_run_wall_ms,
          max_run_loops = excluded.max_run_loops,
          updated_at = excluded.updated_at`,
        merged.maxRunMicroUsd,
        merged.maxDailyMicroUsd,
        merged.maxMonthlyMicroUsd,
        merged.maxRunTokens,
        merged.maxRunSteps,
        merged.maxRunWallMs,
        merged.maxRunLoops,
        timestamp,
      );
      return merged;
    });
  }

  /**
   * Atomically verify all 5 circuit-breaker axes (clamped by persisted owner ceilings)
   * and append a `'reserve'` hold inside `BEGIN IMMEDIATE`, eliminating parallel overspend races.
   */
  reserve(input: ReserveBudgetInput): ReserveBudgetResult {
    const estimatedMicroUsd = assertNonNegativeSafeInt(input.estimatedMicroUsd, 'estimatedMicroUsd');
    const estimatedInputTokens = assertNonNegativeSafeInt(input.estimatedInputTokens, 'estimatedInputTokens');
    const estimatedOutputTokens = assertNonNegativeSafeInt(input.estimatedOutputTokens, 'estimatedOutputTokens');
    const currentRunSteps = assertNonNegativeSafeInt(input.currentRunSteps, 'currentRunSteps');
    const elapsedWallMs = assertNonNegativeSafeInt(input.elapsedWallMs, 'elapsedWallMs');
    const currentLoops = assertNonNegativeSafeInt(input.currentLoops, 'currentLoops');

    const nowMs = input.nowMs ?? Date.now();
    if (!Number.isFinite(nowMs)) throw new RangeError('Invalid nowMs');
    const timestamp = new Date(nowMs).toISOString();
    const reservationId = input.reservationId?.trim() || `res-${randomUUID()}`;

    return this.db.transaction(() => {
      const ceilings = this.getOwnerCeilings();
      const policy = mergePolicyWithCeilings(input.policy, ceilings);
      const snapshot = this.computeSnapshotInTx(input.runId, nowMs);

      // Ledger-backed wall-clock lower bound prevents a caller from resetting elapsedWallMs to 0.
      const firstRow = this.db.get<{ first_ts: string | null }>(
        `SELECT MIN(created_at) AS first_ts FROM budget_ledger WHERE run_id = ? AND entry_kind = 'reserve'`,
        input.runId,
      );
      const ledgerElapsedMs =
        firstRow?.first_ts && Number.isFinite(Date.parse(firstRow.first_ts))
          ? Math.max(0, nowMs - Date.parse(firstRow.first_ts))
          : 0;
      const effectiveWallMs = Math.max(elapsedWallMs, ledgerElapsedMs);

      // Check non-monetary axes first so $0 subscription/local models still halt cleanly.
      // Use max(ledgerCount, callerCount) so parallel workers cannot race past maxRunSteps.
      const effectiveSteps = Math.max(snapshot.committedAndOpenSteps, currentRunSteps);
      if (effectiveSteps >= policy.maxRunSteps) {
        return { ok: false, reason: 'budget_steps_exceeded', snapshot };
      }
      if (effectiveWallMs > policy.maxRunWallMs) {
        return { ok: false, reason: 'budget_wall_clock_exceeded', snapshot };
      }
      if (currentLoops > policy.maxRunLoops) {
        return { ok: false, reason: 'budget_loops_exceeded', snapshot };
      }
      if (
        !Number.isSafeInteger(snapshot.netTotalTokens + estimatedInputTokens + estimatedOutputTokens) ||
        snapshot.netTotalTokens + estimatedInputTokens + estimatedOutputTokens > policy.maxRunTokens
      ) {
        return { ok: false, reason: 'budget_tokens_exceeded', snapshot };
      }
      if (
        !Number.isSafeInteger(snapshot.netMicroUsd + estimatedMicroUsd) ||
        snapshot.netMicroUsd + estimatedMicroUsd > policy.maxRunMicroUsd
      ) {
        return { ok: false, reason: 'budget_run_usd_exceeded', snapshot };
      }
      if (
        !Number.isSafeInteger(snapshot.dailyNetMicroUsd + estimatedMicroUsd) ||
        snapshot.dailyNetMicroUsd + estimatedMicroUsd > policy.maxDailyMicroUsd
      ) {
        return { ok: false, reason: 'budget_daily_usd_exceeded', snapshot };
      }
      if (
        !Number.isSafeInteger(snapshot.monthlyNetMicroUsd + estimatedMicroUsd) ||
        snapshot.monthlyNetMicroUsd + estimatedMicroUsd > policy.maxMonthlyMicroUsd
      ) {
        return { ok: false, reason: 'budget_monthly_usd_exceeded', snapshot };
      }

      this.db.run(
        `INSERT INTO budget_ledger (
          id, entry_kind, reservation_id, run_id, step_id, agent_id, department,
          provider, model, amount_micro_usd, input_tokens, output_tokens, created_at
        ) VALUES (?, 'reserve', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        `bl-${randomUUID()}`,
        reservationId,
        input.runId,
        input.stepId ?? null,
        input.agentId,
        input.department,
        input.provider,
        input.model,
        estimatedMicroUsd,
        estimatedInputTokens,
        estimatedOutputTokens,
        timestamp,
      );

      // Derive post-reserve snapshot directly in memory (avoids a second full table scan inside BEGIN IMMEDIATE).
      const nextSnapshot: RunBudgetSnapshot = {
        runId: input.runId,
        netMicroUsd: snapshot.netMicroUsd + estimatedMicroUsd,
        netInputTokens: snapshot.netInputTokens + estimatedInputTokens,
        netOutputTokens: snapshot.netOutputTokens + estimatedOutputTokens,
        netTotalTokens: snapshot.netTotalTokens + estimatedInputTokens + estimatedOutputTokens,
        dailyNetMicroUsd: snapshot.dailyNetMicroUsd + estimatedMicroUsd,
        monthlyNetMicroUsd: snapshot.monthlyNetMicroUsd + estimatedMicroUsd,
        openReservations: snapshot.openReservations + 1,
        committedAndOpenSteps: snapshot.committedAndOpenSteps + 1,
      };

      return {
        ok: true,
        reservationId,
        snapshot: nextSnapshot,
      };
    });
  }

  /**
   * Append an exact signed settlement delta (`actual - reserved`) for an open
   * reservation. Enforces one-time settlement inside `BEGIN IMMEDIATE`.
   */
  settle(
    reservationId: string,
    input: SettleBudgetInput & { expectedRunId?: string },
  ): RunBudgetSnapshot {
    const actualMicroUsd = assertNonNegativeSafeInt(input.actualMicroUsd, 'actualMicroUsd');
    const actualInputTokens = assertNonNegativeSafeInt(input.actualInputTokens, 'actualInputTokens');
    const actualOutputTokens = assertNonNegativeSafeInt(input.actualOutputTokens, 'actualOutputTokens');
    const nowMs = input.nowMs ?? Date.now();
    if (!Number.isFinite(nowMs)) throw new RangeError('Invalid nowMs');
    const timestamp = new Date(nowMs).toISOString();

    return this.db.transaction(() => {
      const reserved = this.requireOpenReservationInTx(reservationId, input.expectedRunId);
      const deltaMicroUsd = actualMicroUsd - reserved.amount_micro_usd;
      const deltaIn = actualInputTokens - reserved.input_tokens;
      const deltaOut = actualOutputTokens - reserved.output_tokens;

      this.db.run(
        `INSERT INTO budget_ledger (
          id, entry_kind, reservation_id, run_id, step_id, agent_id, department,
          provider, model, amount_micro_usd, input_tokens, output_tokens, created_at
        ) VALUES (?, 'settle', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        `bl-${randomUUID()}`,
        reservationId,
        reserved.run_id,
        reserved.step_id,
        reserved.agent_id,
        reserved.department,
        reserved.provider,
        reserved.model,
        deltaMicroUsd,
        deltaIn,
        deltaOut,
        timestamp,
      );

      return this.computeSnapshotInTx(reserved.run_id, nowMs);
    });
  }

  /**
   * Append a full refund (`-reserved`) ONLY when a reserved step failed BEFORE
   * sending any remote model request. Append-only (never deletes rows).
   */
  release(reservationId: string, nowMs = Date.now(), expectedRunId?: string): RunBudgetSnapshot {
    if (!Number.isFinite(nowMs)) throw new RangeError('Invalid nowMs');
    const timestamp = new Date(nowMs).toISOString();

    return this.db.transaction(() => {
      const reserved = this.requireOpenReservationInTx(reservationId, expectedRunId);
      this.db.run(
        `INSERT INTO budget_ledger (
          id, entry_kind, reservation_id, run_id, step_id, agent_id, department,
          provider, model, amount_micro_usd, input_tokens, output_tokens, created_at
        ) VALUES (?, 'release', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        `bl-${randomUUID()}`,
        reservationId,
        reserved.run_id,
        reserved.step_id,
        reserved.agent_id,
        reserved.department,
        reserved.provider,
        reserved.model,
        -reserved.amount_micro_usd,
        -reserved.input_tokens,
        -reserved.output_tokens,
        timestamp,
      );

      return this.computeSnapshotInTx(reserved.run_id, nowMs);
    });
  }

  /** One-time idempotent import of legacy `budget_entry` rows onto the same SQLite handle. */
  migrateLegacyBudgetEntries(entries: readonly LegacyBudgetEntryInput[]): { imported: number; skipped: number } {
    return this.db.transaction(() => {
      let imported = 0;
      let skipped = 0;
      for (const entry of entries) {
        if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) {
          skipped += 1;
          continue;
        }
        let microUsd: number;
        try {
          microUsd = usdToMicroUsd(entry.costUSD);
        } catch {
          skipped += 1;
          continue;
        }
        const tsMs = Date.parse(entry.timestamp);
        if (!Number.isFinite(tsMs)) {
          skipped += 1;
          continue;
        }
        const resId = `legacy:${entry.id.trim()}`;
        const existing = this.db.get<{ id: string }>(
          `SELECT id FROM budget_ledger WHERE reservation_id = ? AND entry_kind = 'legacy_import'`,
          resId,
        );
        if (existing) {
          skipped += 1;
          continue;
        }
        this.db.run(
          `INSERT INTO budget_ledger (
            id, entry_kind, reservation_id, run_id, step_id, agent_id, department,
            provider, model, amount_micro_usd, input_tokens, output_tokens, created_at
          ) VALUES (?, 'legacy_import', ?, 'legacy', NULL, 'legacy', 'general', 'legacy', ?, ?, 0, 0, ?)`,
          `bl-${randomUUID()}`,
          resId,
          (entry.model || 'unknown').trim().slice(0, 100),
          microUsd,
          new Date(tsMs).toISOString(),
        );
        imported += 1;
      }
      return { imported, skipped };
    });
  }

  getRunSnapshot(runId: string, nowMs = Date.now()): RunBudgetSnapshot {
    return this.computeSnapshotInTx(runId, nowMs);
  }

  getDepartmentSpendMicroUsd(department: string, sinceIso?: string): number {
    const row = sinceIso
      ? this.db.get<{ total: number | null }>(
          `SELECT COALESCE(SUM(l.amount_micro_usd), 0) AS total
           FROM budget_ledger l
           WHERE l.department = ?
             AND (
               (l.entry_kind = 'legacy_import' AND l.created_at >= ?)
               OR (
                 l.entry_kind IN ('reserve', 'settle', 'release')
                 AND EXISTS (
                   SELECT 1 FROM budget_ledger r
                   WHERE r.reservation_id = l.reservation_id
                     AND r.entry_kind = 'reserve'
                     AND r.created_at >= ?
                 )
               )
             )`,
          department,
          sinceIso,
          sinceIso,
        )
      : this.db.get<{ total: number | null }>(
          'SELECT COALESCE(SUM(amount_micro_usd), 0) AS total FROM budget_ledger WHERE department = ?',
          department,
        );
    return Number(row?.total ?? 0);
  }

  private requireOpenReservationInTx(reservationId: string, expectedRunId?: string): RawLedgerRow {
    const reserved = this.db.get<RawLedgerRow>(
      `SELECT * FROM budget_ledger WHERE reservation_id = ? AND entry_kind = 'reserve'`,
      reservationId,
    );
    if (!reserved) {
      throw new Error(`Budget reservation "${reservationId}" not found`);
    }
    if (expectedRunId !== undefined && reserved.run_id !== expectedRunId) {
      throw new Error(
        `Budget reservation "${reservationId}" belongs to run "${reserved.run_id}", not "${expectedRunId}"`,
      );
    }
    const closed = this.db.get<{ entry_kind: string }>(
      `SELECT entry_kind FROM budget_ledger WHERE reservation_id = ? AND entry_kind IN ('settle', 'release')`,
      reservationId,
    );
    if (closed) {
      throw new Error(`Budget reservation "${reservationId}" already closed (${closed.entry_kind})`);
    }
    return reserved;
  }

  private computeSnapshotInTx(runId: string, nowMs: number): RunBudgetSnapshot {
    const runRow = this.db.get<{ micro: number | null; inp: number | null; outp: number | null }>(
      `SELECT
         COALESCE(SUM(amount_micro_usd), 0) AS micro,
         COALESCE(SUM(input_tokens), 0) AS inp,
         COALESCE(SUM(output_tokens), 0) AS outp
       FROM budget_ledger
       WHERE run_id = ?`,
      runId,
    );

    const openRow = this.db.get<{ open_cnt: number }>(
      `SELECT COUNT(*) AS open_cnt
       FROM budget_ledger r
       WHERE r.run_id = ?
         AND r.entry_kind = 'reserve'
         AND NOT EXISTS (
           SELECT 1 FROM budget_ledger c
           WHERE c.reservation_id = r.reservation_id
             AND c.entry_kind IN ('settle', 'release')
         )`,
      runId,
    );

    const stepRow = this.db.get<{ step_cnt: number }>(
      `SELECT COUNT(*) AS step_cnt
       FROM budget_ledger r
       WHERE r.run_id = ?
         AND r.entry_kind = 'reserve'
         AND NOT EXISTS (
           SELECT 1 FROM budget_ledger rel
           WHERE rel.reservation_id = r.reservation_id
             AND rel.entry_kind = 'release'
         )`,
      runId,
    );

    const daySince = new Date(nowMs - 24 * 60 * 60 * 1_000).toISOString();
    const monthSince = new Date(nowMs - 30 * 24 * 60 * 60 * 1_000).toISOString();

    // Anchor rolling spend to the originating `reserve` timestamp so settling or
    // releasing an older (>window) reservation can NEVER inject negative phantom credit.
    const windowQuery = `
      SELECT COALESCE(SUM(l.amount_micro_usd), 0) AS micro
      FROM budget_ledger l
      WHERE (l.entry_kind = 'legacy_import' AND l.created_at >= ?)
         OR (
           l.entry_kind IN ('reserve', 'settle', 'release')
           AND EXISTS (
             SELECT 1 FROM budget_ledger r
             WHERE r.reservation_id = l.reservation_id
               AND r.entry_kind = 'reserve'
               AND r.created_at >= ?
           )
         )
    `;
    const dayRow = this.db.get<{ micro: number | null }>(windowQuery, daySince, daySince);
    const monthRow = this.db.get<{ micro: number | null }>(windowQuery, monthSince, monthSince);

    const netMicroUsd = Number(runRow?.micro ?? 0);
    const netInputTokens = Number(runRow?.inp ?? 0);
    const netOutputTokens = Number(runRow?.outp ?? 0);

    return {
      runId,
      netMicroUsd,
      netInputTokens,
      netOutputTokens,
      netTotalTokens: netInputTokens + netOutputTokens,
      dailyNetMicroUsd: Number(dayRow?.micro ?? 0),
      monthlyNetMicroUsd: Number(monthRow?.micro ?? 0),
      openReservations: Number(openRow?.open_cnt ?? 0),
      committedAndOpenSteps: Number(stepRow?.step_cnt ?? 0),
    };
  }
}
