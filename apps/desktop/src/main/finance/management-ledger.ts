/**
 * ManagementLedger — Append-Only Double-Entry Internal Cashflow & Unit-Economics Ledger
 * on `WorkDb` (Phase 4).
 *
 * Security & correctness invariants (fail-closed):
 *  - **ZERO payment / transfer / disbursement / payout code paths** — strictly an internal
 *    management ledger & read-only bank statement reconciler for a 1-person company CEO.
 *  - **Exact integer arithmetic**: all VND amounts are safe integers (`INTEGER`), USD AI/Ads
 *    spend stored as integer `micro-USD` converted via exact `BigInt` half-up rounding with
 *    mandatory FX provenance (`fxRateVndPerUsd`, `fxRateSource`, `fxRateDate`).
 *  - **Double-entry invariant**: every journal entry has >= 2 lines, each line is strictly
 *    XOR debit/credit (`> 0`), and `SUM(debit_vnd) === SUM(credit_vnd) > 0`.
 *  - **SQLite append-only immutability**: `BEFORE UPDATE` and `BEFORE DELETE` triggers on
 *    `mgmt_journal_entries` & `mgmt_journal_lines` raise `ABORT` on any mutation attempt;
 *    RFC 8785 SHA-256 hash chain links every entry to `prev_digest`; adjustments happen ONLY
 *    via owner-confirmed **reversing entries** (`reverses_entry_id`, unique per entry!).
 *  - **Owner confirmation required inside main process** for both reversing entries and
 *    confirming reconciliation drafts (`confirmOwnerAction`).
 *  - **True Unit Economics / P&L**: joins `mgmt_journal_lines` (Revenue, COGS, Ads, Operating)
 *    + Phase 2's `budget_ledger` AI Ops spend (micro-USD -> VND) + optional read-only Pancake POS
 *    delivered revenue/COGS snapshot (zero customer PII!).
 *
 * @module main/finance/management-ledger
 */
import { randomUUID } from 'node:crypto';
import type { AdsPancakePosSnapshot } from '../../shared/marketing-ads-optimizer';
import {
  LEDGER_ACCOUNT_CODES,
  convertMicroUsdToVnd,
  isValidIsoDate,
  parseBankStatementCsv,
  sanitizeBankMemoNoPii,
  validateFxProvenance,
  type BankTransactionRecord,
  type FxRateProvenance,
  type JournalEntryRecord,
  type JournalLineRecord,
  type LedgerAccountCode,
  type LedgerIntegrityReport,
  type PostJournalEntryInput,
  type ReconciliationDraftRecord,
  type TrueUnitEconomicsSummary,
} from '../../shared/finance-types';
import { sha256CanonicalJson } from '../security/canonical-hash';
import { ensureBudgetLedgerSchema } from '../work/budget-ledger';
import type { DepartmentEventBus } from '../work/department-event-bus';
import type { WorkDb } from '../work/work-sqlite';

const ACCOUNT_SET = new Set<string>(LEDGER_ACCOUNT_CODES);
const VALID_SOURCE_TYPES = new Set<PostJournalEntryInput['sourceType']>([
  'manual',
  'bank_reconciliation',
  'ads_sync',
  'ai_budget_rollup',
  'crm_deal',
  'reversal',
]);
const GENESIS_DIGEST = '0'.repeat(64);
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/;
const MAX_LINES_PER_ENTRY = 20;

export interface FinanceOwnerConfirmationRequest {
  kind: 'reverse_entry' | 'confirm_reconciliation';
  title: string;
  detailLines: string[];
}

export type FinanceOwnerConfirmationPresenter = (
  request: FinanceOwnerConfirmationRequest,
) => Promise<{ approved: boolean; reviewerId: string }>;

export interface ManagementLedgerOptions {
  /** Main-process-owned confirmation callback for reversing entries & posting reconciliation drafts. */
  confirmOwnerAction: FinanceOwnerConfirmationPresenter;
  /** Optional Zero-PII cross-department event bus for emitting `finance.payment_matched`. */
  eventBus?: DepartmentEventBus;
  nowMs?: () => number;
}

export interface ExpectedOrderMatchCandidate {
  orderRef: string;
  expectedAmountVnd: number;
  productSku?: string | null;
  cogsVnd?: number;
}

function assertNonNegativeSafeInt(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer`);
  }
  return v;
}

function addSafeInt(a: number, b: number, label: string): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError(`${label} overflows safe integer range`);
  }
  return sum;
}

function sanitizeLabel(raw: string, maxLen = 160): string {
  return sanitizeBankMemoNoPii(raw).slice(0, maxLen);
}

export function ensureManagementLedgerSchema(db: WorkDb): void {
  ensureBudgetLedgerSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mgmt_journal_entries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      entry_date TEXT NOT NULL,
      description TEXT NOT NULL,
      source_type TEXT NOT NULL CHECK (source_type IN ('manual', 'bank_reconciliation', 'ads_sync', 'ai_budget_rollup', 'crm_deal', 'reversal')),
      source_ref TEXT,
      reverses_entry_id TEXT UNIQUE,
      approved_by TEXT NOT NULL,
      source_micro_usd INTEGER,
      fx_rate_vnd_per_usd INTEGER,
      fx_rate_source TEXT,
      fx_rate_date TEXT,
      total_debit_vnd INTEGER NOT NULL CHECK (total_debit_vnd > 0),
      total_credit_vnd INTEGER NOT NULL CHECK (total_credit_vnd = total_debit_vnd),
      prev_digest TEXT NOT NULL,
      entry_digest TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_mgmt_journal_entries_date
      ON mgmt_journal_entries(entry_date DESC, seq DESC);

    CREATE TABLE IF NOT EXISTS mgmt_journal_lines (
      id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL,
      account_code TEXT NOT NULL,
      debit_vnd INTEGER NOT NULL CHECK (debit_vnd >= 0),
      credit_vnd INTEGER NOT NULL CHECK (credit_vnd >= 0),
      department TEXT NOT NULL DEFAULT 'finance',
      product_sku TEXT,
      campaign_id TEXT,
      memo TEXT NOT NULL DEFAULT '',
      CHECK ((debit_vnd > 0 AND credit_vnd = 0) OR (credit_vnd > 0 AND debit_vnd = 0)),
      FOREIGN KEY (entry_id) REFERENCES mgmt_journal_entries(id)
    );

    CREATE INDEX IF NOT EXISTS idx_mgmt_journal_lines_entry
      ON mgmt_journal_lines(entry_id);
    CREATE INDEX IF NOT EXISTS idx_mgmt_journal_lines_account
      ON mgmt_journal_lines(account_code);

    -- Enforce strict append-only immutability at the SQLite engine level!
    CREATE TRIGGER IF NOT EXISTS trg_mgmt_journal_entries_no_update
    BEFORE UPDATE ON mgmt_journal_entries
    BEGIN
      SELECT RAISE(ABORT, 'mgmt_journal_entries is append-only; post a reversing entry instead');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_mgmt_journal_entries_no_delete
    BEFORE DELETE ON mgmt_journal_entries
    BEGIN
      SELECT RAISE(ABORT, 'mgmt_journal_entries is append-only; deletions are forbidden');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_mgmt_journal_lines_no_update
    BEFORE UPDATE ON mgmt_journal_lines
    BEGIN
      SELECT RAISE(ABORT, 'mgmt_journal_lines is append-only; post a reversing entry instead');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_mgmt_journal_lines_no_delete
    BEFORE DELETE ON mgmt_journal_lines
    BEGIN
      SELECT RAISE(ABORT, 'mgmt_journal_lines is append-only; deletions are forbidden');
    END;

    CREATE TABLE IF NOT EXISTS mgmt_bank_transactions (
      id TEXT PRIMARY KEY,
      bank_account TEXT NOT NULL,
      tx_date TEXT NOT NULL,
      tx_ref TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
      amount_vnd INTEGER NOT NULL CHECK (amount_vnd > 0),
      sanitized_memo TEXT NOT NULL,
      extracted_order_code TEXT,
      imported_at TEXT NOT NULL,
      reconciliation_status TEXT NOT NULL DEFAULT 'unmatched'
        CHECK (reconciliation_status IN ('unmatched', 'draft_matched', 'reconciled')),
      UNIQUE (bank_account, tx_ref)
    );

    CREATE INDEX IF NOT EXISTS idx_mgmt_bank_tx_date
      ON mgmt_bank_transactions(tx_date DESC, imported_at DESC);

    CREATE TABLE IF NOT EXISTS mgmt_reconciliation_drafts (
      id TEXT PRIMARY KEY,
      bank_tx_id TEXT NOT NULL,
      order_ref TEXT NOT NULL,
      expected_amount_vnd INTEGER NOT NULL CHECK (expected_amount_vnd > 0),
      actual_amount_vnd INTEGER NOT NULL CHECK (actual_amount_vnd > 0),
      match_method TEXT NOT NULL CHECK (match_method IN ('deterministic_order_code', 'deterministic_exact_amount', 'ai_suggested_draft')),
      confidence REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'rejected')),
      journal_entry_id TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      UNIQUE (bank_tx_id, order_ref),
      FOREIGN KEY (bank_tx_id) REFERENCES mgmt_bank_transactions(id)
    );
  `);
}

interface RawEntryRow {
  seq: number;
  id: string;
  entry_date: string;
  description: string;
  source_type: PostJournalEntryInput['sourceType'];
  source_ref: string | null;
  reverses_entry_id: string | null;
  approved_by: string;
  source_micro_usd: number | null;
  fx_rate_vnd_per_usd: number | null;
  fx_rate_source: string | null;
  fx_rate_date: string | null;
  total_debit_vnd: number;
  total_credit_vnd: number;
  prev_digest: string;
  entry_digest: string;
  created_at: string;
}

interface RawLineRow {
  id: string;
  entry_id: string;
  account_code: LedgerAccountCode;
  debit_vnd: number;
  credit_vnd: number;
  department: string;
  product_sku: string | null;
  campaign_id: string | null;
  memo: string;
}

interface RawBankTxRow {
  id: string;
  bank_account: string;
  tx_date: string;
  tx_ref: string;
  direction: 'in' | 'out';
  amount_vnd: number;
  sanitized_memo: string;
  extracted_order_code: string | null;
  imported_at: string;
  reconciliation_status: BankTransactionRecord['reconciliationStatus'];
}

interface RawDraftRow {
  id: string;
  bank_tx_id: string;
  order_ref: string;
  expected_amount_vnd: number;
  actual_amount_vnd: number;
  match_method: ReconciliationDraftRecord['matchMethod'];
  confidence: number;
  status: ReconciliationDraftRecord['status'];
  journal_entry_id: string | null;
  created_at: string;
  decided_at: string | null;
}

function computeCanonicalEntryDigest(fields: {
  id: string;
  entryDate: string;
  description: string;
  sourceType: string;
  sourceRef: string | null;
  reversesEntryId: string | null;
  approvedBy: string;
  sourceMicroUsd: number | null;
  fxRateVndPerUsd: number | null;
  fxRateSource: string | null;
  fxRateDate: string | null;
  totalDebitVnd: number;
  totalCreditVnd: number;
  prevDigest: string;
  lines: Array<{
    accountCode: string;
    debitVnd: number;
    creditVnd: number;
    department: string;
    productSku: string | null;
    campaignId: string | null;
    memo: string;
  }>;
}): string {
  return sha256CanonicalJson(fields);
}

export class ManagementLedger {
  private readonly nowMs: () => number;

  constructor(
    private readonly db: WorkDb,
    private readonly options: ManagementLedgerOptions,
  ) {
    this.nowMs = options.nowMs ?? Date.now;
    ensureManagementLedgerSchema(db);
  }

  /**
   * Append a balanced double-entry journal entry atomically inside `BEGIN IMMEDIATE`.
   * Enforces exact integer VND (`SUM(debit) === SUM(credit) > 0`), FX provenance if USD source
   * is recorded, and RFC 8785 SHA-256 chain linking.
   *
   * Reversals (`sourceType === 'reversal'` or `reversesEntryId`) are blocked here and MUST
   * go through `reverseJournalEntry()` so main-process owner confirmation can never be bypassed!
   */
  postJournalEntry(input: PostJournalEntryInput): JournalEntryRecord {
    return this.postJournalEntryInternal(input, { allowReversal: false });
  }

  private postJournalEntryInternal(
    input: PostJournalEntryInput,
    opts: { allowReversal: boolean },
  ): JournalEntryRecord {
    if (!input || typeof input !== 'object') {
      throw new Error('Journal entry input is required');
    }
    if (!VALID_SOURCE_TYPES.has(input.sourceType)) {
      throw new Error(`Loại nguồn bút toán không hợp lệ: "${String(input.sourceType)}"`);
    }
    if (!opts.allowReversal && (input.sourceType === 'reversal' || input.reversesEntryId)) {
      throw new Error('Bút toán đảo bắt buộc phải thực hiện qua reverseJournalEntry() có xác nhận chủ doanh nghiệp');
    }
    if (opts.allowReversal && (input.sourceType !== 'reversal' || !input.reversesEntryId?.trim())) {
      throw new Error('Bút toán đảo yêu cầu sourceType="reversal" và reversesEntryId hợp lệ');
    }
    if (typeof input.entryDate !== 'string' || !isValidIsoDate(input.entryDate)) {
      throw new Error('Ngày bút toán phải đúng định dạng YYYY-MM-DD');
    }
    const description = sanitizeLabel(input.description ?? '', 200);
    if (!description) {
      throw new Error('Diễn giải bút toán không được để trống');
    }
    const approvedBy = sanitizeLabel(input.approvedBy ?? '', 80);
    if (!approvedBy) {
      throw new Error('Thiếu người phê duyệt bút toán (approvedBy)');
    }
    if (!Array.isArray(input.lines) || input.lines.length < 2 || input.lines.length > MAX_LINES_PER_ENTRY) {
      throw new Error(`Bút toán kép yêu cầu từ 2 đến ${MAX_LINES_PER_ENTRY} dòng`);
    }

    let sourceMicroUsd: number | null = null;
    let fxRateVndPerUsd: number | null = null;
    let fxRateSource: string | null = null;
    let fxRateDate: string | null = null;
    if (input.sourceMicroUsd !== undefined && input.sourceMicroUsd !== null) {
      sourceMicroUsd = assertNonNegativeSafeInt(input.sourceMicroUsd, 'sourceMicroUsd');
      const fxErr = validateFxProvenance(input.fx);
      if (fxErr) throw new Error(fxErr);
      fxRateVndPerUsd = input.fx!.fxRateVndPerUsd;
      fxRateSource = sanitizeLabel(input.fx!.fxRateSource, 80);
      fxRateDate = input.fx!.fxRateDate;
    } else if (input.fx) {
      const fxErr = validateFxProvenance(input.fx);
      if (fxErr) throw new Error(fxErr);
      fxRateVndPerUsd = input.fx.fxRateVndPerUsd;
      fxRateSource = sanitizeLabel(input.fx.fxRateSource, 80);
      fxRateDate = input.fx.fxRateDate;
    }

    let totalDebitVnd = 0;
    let totalCreditVnd = 0;
    const normalizedLines = input.lines.map((line, idx) => {
      if (!ACCOUNT_SET.has(line.accountCode)) {
        throw new Error(`Dòng ${idx + 1}: tài khoản "${String(line.accountCode)}" không hợp lệ`);
      }
      const debitVnd = assertNonNegativeSafeInt(line.debitVnd, `lines[${idx}].debitVnd`);
      const creditVnd = assertNonNegativeSafeInt(line.creditVnd, `lines[${idx}].creditVnd`);
      if ((debitVnd > 0 && creditVnd > 0) || (debitVnd === 0 && creditVnd === 0)) {
        throw new Error(`Dòng ${idx + 1}: phải ghi đúng 1 vế Nợ (debit > 0) HOẶC Có (credit > 0)`);
      }
      totalDebitVnd = addSafeInt(totalDebitVnd, debitVnd, 'totalDebitVnd');
      totalCreditVnd = addSafeInt(totalCreditVnd, creditVnd, 'totalCreditVnd');
      return {
        id: `jl-${randomUUID()}`,
        accountCode: line.accountCode,
        debitVnd,
        creditVnd,
        department: sanitizeLabel(line.department ?? 'finance', 40) || 'finance',
        productSku: line.productSku ? sanitizeLabel(line.productSku, 64) : null,
        campaignId: line.campaignId ? sanitizeLabel(line.campaignId, 64) : null,
        memo: sanitizeLabel(line.memo ?? '', 160),
      };
    });

    if (totalDebitVnd <= 0 || totalDebitVnd !== totalCreditVnd) {
      throw new Error(`Bút toán không cân bằng (Tổng Nợ ${totalDebitVnd} ≠ Tổng Có ${totalCreditVnd})`);
    }

    const entryId = `je-${randomUUID()}`;
    const sourceRef = input.sourceRef ? sanitizeLabel(input.sourceRef, 96) : null;
    const reversesEntryId = input.reversesEntryId?.trim() || null;
    const createdAt = new Date(this.nowMs()).toISOString();

    return this.db.transaction(() => {
      if (reversesEntryId) {
        const orig = this.db.get<{ id: string }>('SELECT id FROM mgmt_journal_entries WHERE id = ?', reversesEntryId);
        if (!orig) {
          throw new Error(`Không tìm thấy bút toán gốc "${reversesEntryId}" để đảo`);
        }
        const alreadyReversed = this.db.get<{ id: string }>(
          'SELECT id FROM mgmt_journal_entries WHERE reverses_entry_id = ?',
          reversesEntryId,
        );
        if (alreadyReversed) {
          throw new Error(`Bút toán "${reversesEntryId}" đã được đảo trước đó bởi "${alreadyReversed.id}"`);
        }
      }

      const prevRow = this.db.get<{ entry_digest: string }>(
        'SELECT entry_digest FROM mgmt_journal_entries ORDER BY seq DESC LIMIT 1',
      );
      const prevDigest = prevRow?.entry_digest ?? GENESIS_DIGEST;

      const entryDigest = computeCanonicalEntryDigest({
        id: entryId,
        entryDate: input.entryDate,
        description,
        sourceType: input.sourceType,
        sourceRef,
        reversesEntryId,
        approvedBy,
        sourceMicroUsd,
        fxRateVndPerUsd,
        fxRateSource,
        fxRateDate,
        totalDebitVnd,
        totalCreditVnd,
        prevDigest,
        lines: normalizedLines.map((l) => ({
          accountCode: l.accountCode,
          debitVnd: l.debitVnd,
          creditVnd: l.creditVnd,
          department: l.department,
          productSku: l.productSku,
          campaignId: l.campaignId,
          memo: l.memo,
        })),
      });

      this.db.run(
        `INSERT INTO mgmt_journal_entries (
          id, entry_date, description, source_type, source_ref, reverses_entry_id,
          approved_by, source_micro_usd, fx_rate_vnd_per_usd, fx_rate_source, fx_rate_date,
          total_debit_vnd, total_credit_vnd, prev_digest, entry_digest, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        entryId,
        input.entryDate,
        description,
        input.sourceType,
        sourceRef,
        reversesEntryId,
        approvedBy,
        sourceMicroUsd,
        fxRateVndPerUsd,
        fxRateSource,
        fxRateDate,
        totalDebitVnd,
        totalCreditVnd,
        prevDigest,
        entryDigest,
        createdAt,
      );

      const savedLines: JournalLineRecord[] = [];
      for (const l of normalizedLines) {
        this.db.run(
          `INSERT INTO mgmt_journal_lines (
            id, entry_id, account_code, debit_vnd, credit_vnd, department, product_sku, campaign_id, memo
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          l.id,
          entryId,
          l.accountCode,
          l.debitVnd,
          l.creditVnd,
          l.department,
          l.productSku,
          l.campaignId,
          l.memo,
        );
        savedLines.push({ ...l, entryId });
      }

      return {
        id: entryId,
        entryDate: input.entryDate,
        description,
        sourceType: input.sourceType,
        sourceRef,
        reversesEntryId,
        approvedBy,
        sourceMicroUsd,
        fxRateVndPerUsd,
        fxRateSource,
        fxRateDate,
        totalDebitVnd,
        totalCreditVnd,
        prevDigest,
        entryDigest,
        createdAt,
        lines: savedLines,
      };
    });
  }

  /**
   * Append an owner-approved reversing entry mirroring every debit/credit line of `entryId`.
   * Enforces main-process native owner confirmation BEFORE appending!
   */
  async reverseJournalEntry(
    entryId: string,
    input: { reason: string; entryDate?: string },
  ): Promise<JournalEntryRecord> {
    const cleanReason = sanitizeLabel(input.reason ?? '', 180);
    if (!cleanReason) {
      throw new Error('Cần ghi rõ lý do đảo bút toán');
    }
    const orig = this.getJournalEntry(entryId);
    if (!orig) {
      throw new Error(`Không tìm thấy bút toán "${entryId}"`);
    }
    if (orig.sourceType === 'reversal') {
      throw new Error('Không đảo trực tiếp bút toán đảo; hãy ghi bút toán điều chỉnh mới nếu cần');
    }
    const existingRev = this.db.get<{ id: string }>(
      'SELECT id FROM mgmt_journal_entries WHERE reverses_entry_id = ?',
      entryId,
    );
    if (existingRev) {
      throw new Error(`Bút toán "${entryId}" đã được đảo trước đó bởi "${existingRev.id}"`);
    }

    const confirm = await this.options.confirmOwnerAction({
      kind: 'reverse_entry',
      title: `Xác nhận đảo bút toán ${orig.id}?`,
      detailLines: [
        `Bút toán gốc: ${orig.id} (${orig.entryDate})`,
        `Diễn giải gốc: ${orig.description}`,
        `Tổng tiền đảo: ${orig.totalDebitVnd.toLocaleString('vi-VN')} VND`,
        `Lý do đảo: ${cleanReason}`,
      ],
    });
    if (!confirm || !confirm.approved || !confirm.reviewerId.trim()) {
      throw new Error('Chủ doanh nghiệp từ chối xác nhận đảo bút toán');
    }

    const reversalDate =
      input.entryDate && isValidIsoDate(input.entryDate)
        ? input.entryDate
        : new Date(this.nowMs()).toISOString().slice(0, 10);

    return this.postJournalEntryInternal(
      {
        entryDate: reversalDate,
        description: `Đảo bút toán ${orig.id}: ${cleanReason}`,
        sourceType: 'reversal',
        sourceRef: orig.id,
        reversesEntryId: orig.id,
        approvedBy: confirm.reviewerId,
        lines: orig.lines.map((l) => ({
          accountCode: l.accountCode,
          debitVnd: l.creditVnd,
          creditVnd: l.debitVnd,
          department: l.department,
          productSku: l.productSku,
          campaignId: l.campaignId,
          memo: `Đảo: ${l.memo || orig.description}`,
        })),
      },
      { allowReversal: true },
    );
  }

  /** Import a Vietnamese/English Bank Statement or VietQR CSV idempotently (zero PII persisted). */
  importBankStatementCsv(
    rawCsv: string,
    opts: { bankAccount: string; maxRows?: number },
  ): { ok: true; importedCount: number; duplicateCount: number; skippedRows: number } | { ok: false; error: string } {
    const bankAccount = sanitizeLabel(opts.bankAccount ?? '', 64);
    if (!bankAccount || !SAFE_REF_RE.test(bankAccount)) {
      return { ok: false, error: 'Tên/mã tài khoản ngân hàng không hợp lệ (chỉ dùng chữ/số/._:-)' };
    }
    const parsed = parseBankStatementCsv(rawCsv, opts.maxRows);
    if (!parsed.ok) return parsed;

    const importedAt = new Date(this.nowMs()).toISOString();
    const { importedCount, duplicateCount } = this.db.transaction(() => {
      let imported = 0;
      let duplicates = 0;
      for (const row of parsed.rows) {
        const res = this.db.run(
          `INSERT OR IGNORE INTO mgmt_bank_transactions (
            id, bank_account, tx_date, tx_ref, direction, amount_vnd,
            sanitized_memo, extracted_order_code, imported_at, reconciliation_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unmatched')`,
          `btx-${randomUUID()}`,
          bankAccount,
          row.txDate,
          row.txRef,
          row.direction,
          row.amountVnd,
          row.sanitizedMemo,
          row.extractedOrderCode,
          importedAt,
        );
        if (Number(res.changes ?? 0) === 1) {
          imported += 1;
        } else {
          duplicates += 1;
        }
      }
      return { importedCount: imported, duplicateCount: duplicates };
    });

    return { ok: true, importedCount, duplicateCount, skippedRows: parsed.skippedRows };
  }

  /**
   * Deterministically match unmatched inflow bank/VietQR transactions against CRM/Pancake order codes
   * or exact VND amounts — ALWAYS creating `'draft'` records awaiting 1-click owner confirmation!
   */
  proposeReconciliationDrafts(
    candidates: readonly ExpectedOrderMatchCandidate[],
  ): ReconciliationDraftRecord[] {
    const unmatched = this.db.all<RawBankTxRow>(
      `SELECT * FROM mgmt_bank_transactions WHERE direction = 'in' AND reconciliation_status = 'unmatched' ORDER BY tx_date DESC LIMIT 500`,
    );
    const createdAt = new Date(this.nowMs()).toISOString();
    const created: ReconciliationDraftRecord[] = [];

    const byCode = new Map<string, ExpectedOrderMatchCandidate>();
    const byExactAmount = new Map<number, ExpectedOrderMatchCandidate[]>();
    for (const c of candidates) {
      if (!c.orderRef || !SAFE_REF_RE.test(c.orderRef) || !Number.isSafeInteger(c.expectedAmountVnd) || c.expectedAmountVnd <= 0) {
        continue;
      }
      byCode.set(c.orderRef.toUpperCase(), c);
      const list = byExactAmount.get(c.expectedAmountVnd) ?? [];
      list.push(c);
      byExactAmount.set(c.expectedAmountVnd, list);
    }

    this.db.transaction(() => {
      for (const tx of unmatched) {
        let matched: ExpectedOrderMatchCandidate | null = null;
        let matchMethod: ReconciliationDraftRecord['matchMethod'] = 'deterministic_order_code';
        let confidence = 0;

        if (tx.extracted_order_code && byCode.has(tx.extracted_order_code.toUpperCase())) {
          matched = byCode.get(tx.extracted_order_code.toUpperCase())!;
          matchMethod = 'deterministic_order_code';
          confidence = matched.expectedAmountVnd === tx.amount_vnd ? 0.99 : 0.85;
        } else {
          const sameAmt = byExactAmount.get(tx.amount_vnd);
          if (sameAmt && sameAmt.length === 1) {
            matched = sameAmt[0];
            matchMethod = 'deterministic_exact_amount';
            confidence = 0.78;
          }
        }
        if (!matched) continue;

        const draftId = `rcd-${randomUUID()}`;
        const ins = this.db.run(
          `INSERT OR IGNORE INTO mgmt_reconciliation_drafts (
            id, bank_tx_id, order_ref, expected_amount_vnd, actual_amount_vnd,
            match_method, confidence, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?)`,
          draftId,
          tx.id,
          matched.orderRef,
          matched.expectedAmountVnd,
          tx.amount_vnd,
          matchMethod,
          confidence,
          createdAt,
        );
        if (Number(ins.changes ?? 0) === 1) {
          this.db.run(
            `UPDATE mgmt_bank_transactions SET reconciliation_status = 'draft_matched' WHERE id = ? AND reconciliation_status = 'unmatched'`,
            tx.id,
          );
          created.push({
            id: draftId,
            bankTxId: tx.id,
            orderRef: matched.orderRef,
            expectedAmountVnd: matched.expectedAmountVnd,
            actualAmountVnd: tx.amount_vnd,
            matchMethod,
            confidence,
            status: 'draft',
            journalEntryId: null,
            createdAt,
            decidedAt: null,
          });
        }
      }
    });

    return created;
  }

  /**
   * 1-click Owner Confirmation for a Reconciliation Draft:
   *  - Enforces main-process native confirmation BEFORE posting!
   *  - On approve: atomically posts balanced Debit `cash_bank` / Credit `revenue_sales` (and optional COGS)
   *    AND updates draft -> `confirmed`, bank tx -> `reconciled`, then emits Zero-PII `finance.payment_matched`!
   */
  async confirmReconciliationDraft(
    draftId: string,
    opts: { approve: boolean; productSku?: string | null; cogsVnd?: number },
  ): Promise<{ draft: ReconciliationDraftRecord; entry: JournalEntryRecord | null }> {
    const preDraft = this.db.get<RawDraftRow>(
      'SELECT * FROM mgmt_reconciliation_drafts WHERE id = ?',
      draftId,
    );
    if (!preDraft) throw new Error(`Không tìm thấy bản nháp đối chiếu "${draftId}"`);
    if (preDraft.status !== 'draft') {
      throw new Error(`Bản nháp đối chiếu "${draftId}" đã được xử lý (${preDraft.status})`);
    }
    const tx = this.db.get<RawBankTxRow>(
      'SELECT * FROM mgmt_bank_transactions WHERE id = ?',
      preDraft.bank_tx_id,
    );
    if (!tx) throw new Error('Không tìm thấy giao dịch ngân hàng tương ứng');

    const decidedAt = new Date(this.nowMs()).toISOString();

    if (!opts.approve) {
      const updated = this.db.transaction(() => {
        const upd = this.db.run(
          `UPDATE mgmt_reconciliation_drafts SET status = 'rejected', decided_at = ? WHERE id = ? AND status = 'draft'`,
          decidedAt,
          draftId,
        );
        if (Number(upd.changes ?? 0) !== 1) {
          throw new Error('Trạng thái bản nháp đã thay đổi đồng thời');
        }
        this.db.run(
          `UPDATE mgmt_bank_transactions SET reconciliation_status = 'unmatched' WHERE id = ? AND reconciliation_status = 'draft_matched'`,
          tx.id,
        );
        return this.mapDraft(
          this.db.get<RawDraftRow>('SELECT * FROM mgmt_reconciliation_drafts WHERE id = ?', draftId)!,
        );
      });
      return { draft: updated, entry: null };
    }

    const confirm = await this.options.confirmOwnerAction({
      kind: 'confirm_reconciliation',
      title: `Xác nhận khớp sao kê đơn ${preDraft.order_ref}?`,
      detailLines: [
        `Tài khoản: ${tx.bank_account} | Mã GD: ${tx.tx_ref} (${tx.tx_date})`,
        `Đơn đối chiếu: ${preDraft.order_ref}`,
        `Thực nhận: ${preDraft.actual_amount_vnd.toLocaleString('vi-VN')} VND (Kỳ vọng: ${preDraft.expected_amount_vnd.toLocaleString('vi-VN')} VND)`,
        `Phương pháp: ${preDraft.match_method} (độ tin cậy ${(preDraft.confidence * 100).toFixed(0)}%)`,
        `Nội dung đã lọc PII: ${tx.sanitized_memo}`,
      ],
    });
    if (!confirm || !confirm.approved || !confirm.reviewerId.trim()) {
      throw new Error('Chủ doanh nghiệp từ chối xác nhận đối chiếu sao kê');
    }

    const cogsVnd = opts.cogsVnd !== undefined ? assertNonNegativeSafeInt(opts.cogsVnd, 'cogsVnd') : 0;

    const { draft, entry } = this.db.transaction(() => {
      const fresh = this.db.get<RawDraftRow>('SELECT * FROM mgmt_reconciliation_drafts WHERE id = ?', draftId);
      if (!fresh || fresh.status !== 'draft') {
        throw new Error('Bản nháp đối chiếu không còn ở trạng thái draft');
      }
      const freshTx = this.db.get<RawBankTxRow>('SELECT * FROM mgmt_bank_transactions WHERE id = ?', tx.id);
      if (!freshTx || freshTx.reconciliation_status === 'reconciled') {
        throw new Error('Giao dịch ngân hàng đã được đối chiếu trước đó');
      }

      const lines: PostJournalEntryInput['lines'] = [
        {
          accountCode: 'cash_bank',
          debitVnd: fresh.actual_amount_vnd,
          creditVnd: 0,
          department: 'finance',
          productSku: opts.productSku ?? null,
          memo: `Thu chuyển khoản ${tx.tx_ref}`,
        },
        {
          accountCode: 'revenue_sales',
          debitVnd: 0,
          creditVnd: fresh.actual_amount_vnd,
          department: 'sales',
          productSku: opts.productSku ?? null,
          memo: `Doanh thu đơn ${fresh.order_ref}`,
        },
      ];
      if (cogsVnd > 0) {
        lines.push(
          {
            accountCode: 'cogs',
            debitVnd: cogsVnd,
            creditVnd: 0,
            department: 'sales',
            productSku: opts.productSku ?? null,
            memo: `Giá vốn đơn ${fresh.order_ref}`,
          },
          {
            accountCode: 'owner_equity',
            debitVnd: 0,
            creditVnd: cogsVnd,
            department: 'finance',
            productSku: opts.productSku ?? null,
            memo: `Đối ứng giá vốn nội bộ ${fresh.order_ref}`,
          },
        );
      }

      const posted = this.postJournalEntry({
        entryDate: tx.tx_date,
        description: `Đối chiếu thu tiền đơn ${fresh.order_ref} (${tx.tx_ref})`,
        sourceType: 'bank_reconciliation',
        sourceRef: fresh.order_ref,
        approvedBy: confirm.reviewerId,
        lines,
      });

      const upd = this.db.run(
        `UPDATE mgmt_reconciliation_drafts
         SET status = 'confirmed', journal_entry_id = ?, decided_at = ?
         WHERE id = ? AND status = 'draft'`,
        posted.id,
        decidedAt,
        draftId,
      );
      if (Number(upd.changes ?? 0) !== 1) {
        throw new Error('Xung đột cập nhật bản nháp đối chiếu');
      }
      const txUpd = this.db.run(
        `UPDATE mgmt_bank_transactions SET reconciliation_status = 'reconciled' WHERE id = ? AND reconciliation_status != 'reconciled'`,
        tx.id,
      );
      if (Number(txUpd.changes ?? 0) !== 1) {
        throw new Error('Xung đột cập nhật trạng thái giao dịch ngân hàng');
      }

      return {
        draft: this.mapDraft(
          this.db.get<RawDraftRow>('SELECT * FROM mgmt_reconciliation_drafts WHERE id = ?', draftId)!,
        ),
        entry: posted,
      };
    });

    // Emit Zero-PII cross-department event after commit!
    if (this.options.eventBus && entry) {
      this.options.eventBus.publish('finance.payment_matched', {
        bankTxId: tx.id,
        orderRef: draft.orderRef,
        matchedAmountVnd: draft.actualAmountVnd,
        entryId: entry.id,
        department: 'finance',
      });
    }

    return { draft, entry };
  }

  /**
   * True Unit Economics / P&L joining:
   *  - Posted Management Ledger Revenue, COGS, Ads Spend, Operating Expense (exact integer VND)
   *  - Live Phase 2 `budget_ledger` AI Ops Spend (`micro-USD` converted via exact BigInt FX provenance!)
   *  - Optional read-only Pancake POS delivered snapshot (`deliveredRevenueVnd`, `totalCogsVnd`, zero PII!)
   */
  computeTrueUnitEconomics(params: {
    fromDate: string;
    toDate: string;
    fx: FxRateProvenance;
    pancakePosSnapshot?: Pick<AdsPancakePosSnapshot, 'deliveredRevenueVnd' | 'totalCogsVnd'> | null;
  }): TrueUnitEconomicsSummary {
    if (!isValidIsoDate(params.fromDate) || !isValidIsoDate(params.toDate) || params.fromDate > params.toDate) {
      throw new Error('Khoảng ngày fromDate..toDate không hợp lệ');
    }
    const fxErr = validateFxProvenance(params.fx);
    if (fxErr) throw new Error(fxErr);

    const acctRows = this.db.all<{ account_code: LedgerAccountCode; total_debit: number; total_credit: number }>(
      `SELECT l.account_code,
              COALESCE(SUM(l.debit_vnd), 0) AS total_debit,
              COALESCE(SUM(l.credit_vnd), 0) AS total_credit
       FROM mgmt_journal_lines l
       INNER JOIN mgmt_journal_entries e ON e.id = l.entry_id
       WHERE e.entry_date >= ? AND e.entry_date <= ?
       GROUP BY l.account_code`,
      params.fromDate,
      params.toDate,
    );

    const totals = new Map<LedgerAccountCode, { debit: number; credit: number }>();
    for (const r of acctRows) {
      totals.set(r.account_code, { debit: Number(r.total_debit), credit: Number(r.total_credit) });
    }

    const netCredit = (code: LedgerAccountCode) => {
      const t = totals.get(code);
      return t ? t.credit - t.debit : 0;
    };
    const netDebit = (code: LedgerAccountCode) => {
      const t = totals.get(code);
      return t ? t.debit - t.credit : 0;
    };

    const ledgerRevenueVnd = netCredit('revenue_sales');
    const ledgerCogsVnd = netDebit('cogs');
    const adsSpendVnd = netDebit('expense_ads');
    const ledgerAiOpsVnd = netDebit('expense_ai_ops');
    const operatingExpenseVnd = netDebit('expense_operating');

    // Join live AI Ops spend directly from Phase 2's `budget_ledger` on the SAME WorkDb!
    const fromIsoTs = `${params.fromDate}T00:00:00.000Z`;
    const toIsoTs = `${params.toDate}T23:59:59.999Z`;
    const aiDeptRows = this.db.all<{ department: string; net_micro: number }>(
      `SELECT department, COALESCE(SUM(amount_micro_usd), 0) AS net_micro
       FROM budget_ledger
       WHERE created_at >= ? AND created_at <= ?
       GROUP BY department`,
      fromIsoTs,
      toIsoTs,
    );
    let aiOpsSpendMicroUsd = 0;
    const byDepartmentAiMicroUsd: Record<string, number> = {};
    for (const row of aiDeptRows) {
      const micro = Math.max(0, Number(row.net_micro ?? 0));
      if (micro > 0) {
        aiOpsSpendMicroUsd = addSafeInt(aiOpsSpendMicroUsd, micro, 'aiOpsSpendMicroUsd');
        byDepartmentAiMicroUsd[row.department] = micro;
      }
    }
    const aiOpsConvertedVnd = convertMicroUsdToVnd(aiOpsSpendMicroUsd, params.fx.fxRateVndPerUsd);
    const aiOpsSpendVnd = addSafeInt(ledgerAiOpsVnd, aiOpsConvertedVnd, 'aiOpsSpendVnd');

    // Optional Pancake POS delivered revenue/COGS fallback when ledger has not yet recorded POS orders.
    const rawPosRev = params.pancakePosSnapshot?.deliveredRevenueVnd;
    const rawPosCogs = params.pancakePosSnapshot?.totalCogsVnd;
    const posRev =
      typeof rawPosRev === 'number' && Number.isFinite(rawPosRev)
        ? Math.max(0, Math.round(rawPosRev))
        : 0;
    const posCogs =
      typeof rawPosCogs === 'number' && Number.isFinite(rawPosCogs)
        ? Math.max(0, Math.round(rawPosCogs))
        : 0;
    const posSnapshotApplied = Boolean(params.pancakePosSnapshot && ledgerRevenueVnd === 0 && posRev > 0);
    const deliveredRevenueVnd = posSnapshotApplied ? posRev : ledgerRevenueVnd;
    const cogsVnd = posSnapshotApplied ? posCogs : ledgerCogsVnd;

    const grossProfitVnd = deliveredRevenueVnd - cogsVnd;
    const netProfitVnd = grossProfitVnd - adsSpendVnd - aiOpsSpendVnd - operatingExpenseVnd;

    const pct = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10_000) / 100 : 0);

    // Cumulative balance-sheet Cash/Bank & AR across all time up to `toDate`
    const balRows = this.db.all<{ account_code: LedgerAccountCode; total_debit: number; total_credit: number }>(
      `SELECT l.account_code,
              COALESCE(SUM(l.debit_vnd), 0) AS total_debit,
              COALESCE(SUM(l.credit_vnd), 0) AS total_credit
       FROM mgmt_journal_lines l
       INNER JOIN mgmt_journal_entries e ON e.id = l.entry_id
       WHERE e.entry_date <= ? AND l.account_code IN ('cash_bank', 'accounts_receivable')
       GROUP BY l.account_code`,
      params.toDate,
    );
    let cashBankBalanceVnd = 0;
    let accountsReceivableVnd = 0;
    for (const r of balRows) {
      if (r.account_code === 'cash_bank') cashBankBalanceVnd = Number(r.total_debit) - Number(r.total_credit);
      if (r.account_code === 'accounts_receivable') accountsReceivableVnd = Number(r.total_debit) - Number(r.total_credit);
    }

    // Per-product contribution breakdown
    const skuRows = this.db.all<{
      product_sku: string;
      account_code: LedgerAccountCode;
      total_debit: number;
      total_credit: number;
    }>(
      `SELECT l.product_sku, l.account_code,
              COALESCE(SUM(l.debit_vnd), 0) AS total_debit,
              COALESCE(SUM(l.credit_vnd), 0) AS total_credit
       FROM mgmt_journal_lines l
       INNER JOIN mgmt_journal_entries e ON e.id = l.entry_id
       WHERE e.entry_date >= ? AND e.entry_date <= ? AND l.product_sku IS NOT NULL AND l.product_sku != ''
       GROUP BY l.product_sku, l.account_code`,
      params.fromDate,
      params.toDate,
    );
    const skuMap = new Map<string, { revenueVnd: number; cogsVnd: number; adsSpendVnd: number }>();
    for (const r of skuRows) {
      const cur = skuMap.get(r.product_sku) ?? { revenueVnd: 0, cogsVnd: 0, adsSpendVnd: 0 };
      if (r.account_code === 'revenue_sales') cur.revenueVnd += Number(r.total_credit) - Number(r.total_debit);
      if (r.account_code === 'cogs') cur.cogsVnd += Number(r.total_debit) - Number(r.total_credit);
      if (r.account_code === 'expense_ads') cur.adsSpendVnd += Number(r.total_debit) - Number(r.total_credit);
      skuMap.set(r.product_sku, cur);
    }
    const byProduct = [...skuMap.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([productSku, m]) => ({
        productSku,
        revenueVnd: m.revenueVnd,
        cogsVnd: m.cogsVnd,
        adsSpendVnd: m.adsSpendVnd,
        netContributionVnd: m.revenueVnd - m.cogsVnd - m.adsSpendVnd,
      }));

    return {
      fromDate: params.fromDate,
      toDate: params.toDate,
      deliveredRevenueVnd,
      cogsVnd,
      grossProfitVnd,
      adsSpendVnd,
      aiOpsSpendMicroUsd,
      aiOpsSpendVnd,
      operatingExpenseVnd,
      netProfitVnd,
      grossMarginPct: pct(grossProfitVnd, deliveredRevenueVnd),
      netMarginPct: pct(netProfitVnd, deliveredRevenueVnd),
      cirPct: pct(adsSpendVnd, deliveredRevenueVnd),
      fx: {
        fxRateVndPerUsd: params.fx.fxRateVndPerUsd,
        fxRateSource: sanitizeLabel(params.fx.fxRateSource, 80),
        fxRateDate: params.fx.fxRateDate,
      },
      cashBankBalanceVnd,
      accountsReceivableVnd,
      posSnapshotApplied,
      byProduct,
      byDepartmentAiMicroUsd,
    };
  }

  /** Re-verify EVERY journal entry's debit===credit invariant AND RFC 8785 SHA-256 hash chain! */
  verifyLedgerIntegrity(): LedgerIntegrityReport {
    const entries = this.db.all<RawEntryRow>('SELECT * FROM mgmt_journal_entries ORDER BY seq ASC');
    const unbalancedEntryIds: string[] = [];
    const brokenChainEntryIds: string[] = [];
    let expectedPrev = GENESIS_DIGEST;

    for (const row of entries) {
      const lines = this.db.all<RawLineRow>(
        'SELECT * FROM mgmt_journal_lines WHERE entry_id = ? ORDER BY rowid ASC',
        row.id,
      );
      let dSum = 0;
      let cSum = 0;
      let linesValid = lines.length >= 2;
      for (const l of lines) {
        const d = Number(l.debit_vnd);
        const c = Number(l.credit_vnd);
        if (!Number.isSafeInteger(d) || !Number.isSafeInteger(c) || !((d > 0 && c === 0) || (c > 0 && d === 0))) {
          linesValid = false;
        }
        dSum += d;
        cSum += c;
      }
      if (!linesValid || dSum <= 0 || dSum !== cSum || dSum !== Number(row.total_debit_vnd) || cSum !== Number(row.total_credit_vnd)) {
        unbalancedEntryIds.push(row.id);
      }
      const recomputed = computeCanonicalEntryDigest({
        id: row.id,
        entryDate: row.entry_date,
        description: row.description,
        sourceType: row.source_type,
        sourceRef: row.source_ref,
        reversesEntryId: row.reverses_entry_id,
        approvedBy: row.approved_by,
        sourceMicroUsd: row.source_micro_usd !== null ? Number(row.source_micro_usd) : null,
        fxRateVndPerUsd: row.fx_rate_vnd_per_usd !== null ? Number(row.fx_rate_vnd_per_usd) : null,
        fxRateSource: row.fx_rate_source,
        fxRateDate: row.fx_rate_date,
        totalDebitVnd: Number(row.total_debit_vnd),
        totalCreditVnd: Number(row.total_credit_vnd),
        prevDigest: row.prev_digest,
        lines: lines.map((l) => ({
          accountCode: l.account_code,
          debitVnd: Number(l.debit_vnd),
          creditVnd: Number(l.credit_vnd),
          department: l.department,
          productSku: l.product_sku,
          campaignId: l.campaign_id,
          memo: l.memo,
        })),
      });
      if (row.prev_digest !== expectedPrev || row.entry_digest !== recomputed) {
        brokenChainEntryIds.push(row.id);
      }
      expectedPrev = row.entry_digest;
    }

    return {
      ok: unbalancedEntryIds.length === 0 && brokenChainEntryIds.length === 0,
      entryCount: entries.length,
      unbalancedEntryIds,
      brokenChainEntryIds,
    };
  }

  getJournalEntry(entryId: string): JournalEntryRecord | null {
    const row = this.db.get<RawEntryRow>('SELECT * FROM mgmt_journal_entries WHERE id = ?', entryId);
    if (!row) return null;
    const lines = this.db.all<RawLineRow>(
      'SELECT * FROM mgmt_journal_lines WHERE entry_id = ? ORDER BY rowid ASC',
      row.id,
    );
    return this.mapEntry(row, lines);
  }

  listJournalEntries(limit = 50): JournalEntryRecord[] {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 200);
    const rows = this.db.all<RawEntryRow>(
      'SELECT * FROM mgmt_journal_entries ORDER BY seq DESC LIMIT ?',
      safeLimit,
    );
    return rows.map((row) => {
      const lines = this.db.all<RawLineRow>(
        'SELECT * FROM mgmt_journal_lines WHERE entry_id = ? ORDER BY rowid ASC',
        row.id,
      );
      return this.mapEntry(row, lines);
    });
  }

  listBankTransactions(limit = 100): BankTransactionRecord[] {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 500);
    return this.db
      .all<RawBankTxRow>(
        'SELECT * FROM mgmt_bank_transactions ORDER BY tx_date DESC, imported_at DESC LIMIT ?',
        safeLimit,
      )
      .map((r) => ({
        id: r.id,
        bankAccount: r.bank_account,
        txDate: r.tx_date,
        txRef: r.tx_ref,
        direction: r.direction,
        amountVnd: Number(r.amount_vnd),
        sanitizedMemo: r.sanitized_memo,
        extractedOrderCode: r.extracted_order_code,
        importedAt: r.imported_at,
        reconciliationStatus: r.reconciliation_status,
      }));
  }

  listReconciliationDrafts(status?: ReconciliationDraftRecord['status']): ReconciliationDraftRecord[] {
    const rows = status
      ? this.db.all<RawDraftRow>(
          'SELECT * FROM mgmt_reconciliation_drafts WHERE status = ? ORDER BY created_at DESC LIMIT 200',
          status,
        )
      : this.db.all<RawDraftRow>(
          'SELECT * FROM mgmt_reconciliation_drafts ORDER BY created_at DESC LIMIT 200',
        );
    return rows.map((r) => this.mapDraft(r));
  }

  private mapEntry(row: RawEntryRow, lines: RawLineRow[]): JournalEntryRecord {
    return {
      id: row.id,
      entryDate: row.entry_date,
      description: row.description,
      sourceType: row.source_type,
      sourceRef: row.source_ref,
      reversesEntryId: row.reverses_entry_id,
      approvedBy: row.approved_by,
      sourceMicroUsd: row.source_micro_usd !== null ? Number(row.source_micro_usd) : null,
      fxRateVndPerUsd: row.fx_rate_vnd_per_usd !== null ? Number(row.fx_rate_vnd_per_usd) : null,
      fxRateSource: row.fx_rate_source,
      fxRateDate: row.fx_rate_date,
      totalDebitVnd: Number(row.total_debit_vnd),
      totalCreditVnd: Number(row.total_credit_vnd),
      prevDigest: row.prev_digest,
      entryDigest: row.entry_digest,
      createdAt: row.created_at,
      lines: lines.map((l) => ({
        id: l.id,
        entryId: l.entry_id,
        accountCode: l.account_code,
        debitVnd: Number(l.debit_vnd),
        creditVnd: Number(l.credit_vnd),
        department: l.department,
        productSku: l.product_sku,
        campaignId: l.campaign_id,
        memo: l.memo,
      })),
    };
  }

  private mapDraft(r: RawDraftRow): ReconciliationDraftRecord {
    return {
      id: r.id,
      bankTxId: r.bank_tx_id,
      orderRef: r.order_ref,
      expectedAmountVnd: Number(r.expected_amount_vnd),
      actualAmountVnd: Number(r.actual_amount_vnd),
      matchMethod: r.match_method,
      confidence: Number(r.confidence),
      status: r.status,
      journalEntryId: r.journal_entry_id,
      createdAt: r.created_at,
      decidedAt: r.decided_at,
    };
  }
}
