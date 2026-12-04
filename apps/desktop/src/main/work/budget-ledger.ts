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

    CREATE INDEX IF NOT EXISTS idx_budget_ledger_run ON budget_ledger(run_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_budget_ledger_created ON budget_ledger(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_budget_ledger_department ON budget_ledger(department, created_at DESC);
  `);
}

function mergePolicy(overrides?: Partial<BudgetLimitsPolicy>): BudgetLimitsPolicy {
  const p: BudgetLimitsPolicy = {
    maxRunMicroUsd: overrides?.maxRunMicroUsd ?? DEFAULT_BUDGET_LIMITS_POLICY.maxRunMicroUsd,
    maxDailyMicroUsd: overrides?.maxDailyMicroUsd ?? DEFAULT_BUDGET_LIMITS_POLICY.maxDailyMicroUsd,
    maxMonthlyMicroUsd: overrides?.maxMonthlyMicroUsd ?? DEFAULT_BUDGET_LIMITS_POLICY.maxMonthlyMicroUsd,
    maxRunTokens: overrides?.maxRunTokens ?? DEFAULT_BUDGET_LIMITS_POLICY.maxRunTokens,
    maxRunSteps: overrides?.maxRunSteps ?? DEFAULT_BUDGET_LIMITS_POLICY.maxRunSteps,
    maxRunWallMs: overrides?.maxRunWallMs ?? DEFAULT_BUDGET_LIMITS_POLICY.maxRunWallMs,
    maxRunLoops: overrides?.maxRunLoops ?? DEFAULT_BUDGET_LIMITS_POLICY.maxRunLoops,
  };
  assertNonNegativeSafeInt(p.maxRunMicroUsd, 'maxRunMicroUsd');
  assertNonNegativeSafeInt(p.maxDailyMicroUsd, 'maxDailyMicroUsd');
  assertNonNegativeSafeInt(p.maxMonthlyMicroUsd, 'maxMonthlyMicroUsd');
  assertNonNegativeSafeInt(p.maxRunTokens, 'maxRunTokens');
  assertNonNegativeSafeInt(p.maxRunSteps, 'maxRunSteps');
  assertNonNegativeSafeInt(p.maxRunWallMs, 'maxRunWallMs');
  assertNonNegativeSafeInt(p.maxRunLoops, 'maxRunLoops');
  return p;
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
  constructor(private readonly db: WorkDb) {
    ensureBudgetLedgerSchema(db);
  }

  /**
   * Atomically verify all 5 circuit-breaker axes and append a `'reserve'` hold
   * inside `BEGIN IMMEDIATE`, eliminating parallel overspend races.
   */
  reserve(input: ReserveBudgetInput): ReserveBudgetResult {
    const estimatedMicroUsd = assertNonNegativeSafeInt(input.estimatedMicroUsd, 'estimatedMicroUsd');
    const estimatedInputTokens = assertNonNegativeSafeInt(input.estimatedInputTokens, 'estimatedInputTokens');
    const estimatedOutputTokens = assertNonNegativeSafeInt(input.estimatedOutputTokens, 'estimatedOutputTokens');
    const currentRunSteps = assertNonNegativeSafeInt(input.currentRunSteps, 'currentRunSteps');
    const elapsedWallMs = assertNonNegativeSafeInt(input.elapsedWallMs, 'elapsedWallMs');
    const currentLoops = assertNonNegativeSafeInt(input.currentLoops, 'currentLoops');
    const policy = mergePolicy(input.policy);

    const nowMs = input.nowMs ?? Date.now();
    if (!Number.isFinite(nowMs)) throw new RangeError('Invalid nowMs');
    const timestamp = new Date(nowMs).toISOString();
    const reservationId = input.reservationId?.trim() || `res-${randomUUID()}`;

    return this.db.transaction(() => {
      const snapshot = this.computeSnapshotInTx(input.runId, nowMs);

      // Check non-monetary axes first so $0 subscription/local models still halt cleanly.
      // Use max(ledgerCount, callerCount) so parallel workers cannot race past maxRunSteps.
      const effectiveSteps = Math.max(snapshot.committedAndOpenSteps, currentRunSteps);
      if (effectiveSteps >= policy.maxRunSteps) {
        return { ok: false, reason: 'budget_steps_exceeded', snapshot };
      }
      if (elapsedWallMs > policy.maxRunWallMs) {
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

      return {
        ok: true,
        reservationId,
        snapshot: this.computeSnapshotInTx(input.runId, nowMs),
      };
    });
  }

  /**
   * Append an exact signed settlement delta (`actual - reserved`) for an open
   * reservation. Enforces one-time settlement inside `BEGIN IMMEDIATE`.
   */
  settle(reservationId: string, input: SettleBudgetInput): RunBudgetSnapshot {
    const actualMicroUsd = assertNonNegativeSafeInt(input.actualMicroUsd, 'actualMicroUsd');
    const actualInputTokens = assertNonNegativeSafeInt(input.actualInputTokens, 'actualInputTokens');
    const actualOutputTokens = assertNonNegativeSafeInt(input.actualOutputTokens, 'actualOutputTokens');
    const nowMs = input.nowMs ?? Date.now();
    if (!Number.isFinite(nowMs)) throw new RangeError('Invalid nowMs');
    const timestamp = new Date(nowMs).toISOString();

    return this.db.transaction(() => {
      const reserved = this.requireOpenReservationInTx(reservationId);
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
   * Append a full refund (`-reserved`) when a reserved step fails or cancels
   * before spending. Append-only (never deletes rows).
   */
  release(reservationId: string, nowMs = Date.now()): RunBudgetSnapshot {
    if (!Number.isFinite(nowMs)) throw new RangeError('Invalid nowMs');
    const timestamp = new Date(nowMs).toISOString();

    return this.db.transaction(() => {
      const reserved = this.requireOpenReservationInTx(reservationId);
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
          'SELECT COALESCE(SUM(amount_micro_usd), 0) AS total FROM budget_ledger WHERE department = ? AND created_at >= ?',
          department,
          sinceIso,
        )
      : this.db.get<{ total: number | null }>(
          'SELECT COALESCE(SUM(amount_micro_usd), 0) AS total FROM budget_ledger WHERE department = ?',
          department,
        );
    return Number(row?.total ?? 0);
  }

  private requireOpenReservationInTx(reservationId: string): RawLedgerRow {
    const reserved = this.db.get<RawLedgerRow>(
      `SELECT * FROM budget_ledger WHERE reservation_id = ? AND entry_kind = 'reserve'`,
      reservationId,
    );
    if (!reserved) {
      throw new Error(`Budget reservation "${reservationId}" not found`);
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
