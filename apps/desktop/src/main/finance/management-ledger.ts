/**
 * ManagementLedger — Append-Only Double-Entry Internal Cashflow & Unit-Economics Ledger
 * on `WorkDb` (Phase 4).
 *
 * Security & correctness invariants (fail-closed):
 *  - **ZERO payment / transfer / disbursement / payout code paths** — strictly an internal
 *    management ledger & read-only bank statement reconciler for a 1-person company CEO.
 *  - **Exact integer arithmetic**: all VND amounts are safe integers (`INTEGER`), USD AI/Ads
 *    spend stored as integer `micro-USD` converted via exact `BigInt` half-up rounding with
 *    mandatory FX provenance bound to the exact converted VND amount.
 *  - **Double-entry invariant**: every journal entry has >= 2 lines, each line has explicit
 *    `line_no` ordering and strictly XOR debit/credit (`> 0`), and `SUM(debit_vnd) === SUM(credit_vnd) > 0`.
 *  - **SQLite append-only immutability**: `BEFORE UPDATE` and `BEFORE DELETE` triggers on
 *    `mgmt_journal_entries` & `mgmt_journal_lines` raise `ABORT`; RFC 8785 SHA-256 hash chain
 *    links every entry to `prev_digest`.
 *  - **Main-process native owner confirmation (`confirmOwnerAction`)** is enforced on:
 *      (1) ALL renderer manual entries (`postOwnerConfirmedEntry`, strictly `sourceType: 'manual'`),
 *      (2) ALL reversing entries (`reverseJournalEntry`, showing exact non-backdated `reversalDate`),
 *      (3) ALL reconciliation confirmations (`confirmReconciliationDraft`, showing exact `cogsVnd`
 *          and `productSku` BEFORE approval!).
 *  - **Strict 1-to-1 order reconciliation**: SQLite partial unique index enforces at most ONE
 *    `'confirmed'` draft per `order_ref`; reversing a reconciliation entry atomically marks the
 *    draft `'reversed'` and returns the bank transaction to `'unmatched'`.
 *  - **Atomic Zero-PII event emission**: `finance.payment_matched` is validated & inserted inside
 *    the SAME SQLite transaction as posting the reconciliation entry (zero split-brain / zero lost events).
 *  - **Bank statement memo hygiene**: automated best-effort PII redaction (phones, landlines, emails,
 *    9-19 digit ID/account numbers, VN sender clauses) stored strictly locally in desktop SQLite.
 *
 * @module main/finance/management-ledger
 */
import { randomUUID } from 'node:crypto';
import type { AdsPancakePosSnapshot } from '../../shared/marketing-ads-optimizer';
import {
  LEDGER_ACCOUNT_CODES,
  containsInlinePii,
  convertMicroUsdToVnd,
  isValidIsoDate,
  parseBankStatementCsv,
  sanitizeBankMemoNoPii,
  validateFxProvenance,
  type BankTransactionRecord,
  type DepartmentEventEnvelope,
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
import { tableColumns, type WorkDb } from '../work/work-sqlite';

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
export const MAX_LINES_PER_ENTRY = 20;
const MAX_SAFE_POS_VND = 1_000_000_000_000_000; // 1e15 VND ceiling for external POS snapshots

export interface FinanceOwnerConfirmationRequest {
  kind: 'post_entry' | 'reverse_entry' | 'confirm_reconciliation';
  title: string;
  detailLines: string[];
}

export type FinanceOwnerConfirmationPresenter = (
  request: FinanceOwnerConfirmationRequest,
) => Promise<{ approved: boolean; reviewerId: string }>;

export interface ManagementLedgerOptions {
  /** Main-process-owned confirmation callback for manual entries, reversing entries & reconciliation drafts. */
  confirmOwnerAction: FinanceOwnerConfirmationPresenter;
  /** Optional Zero-PII cross-department event bus for atomic `finance.payment_matched` emission. */
  eventBus?: DepartmentEventBus;
  nowMs?: () => number;
}

export interface ExpectedOrderMatchCandidate {
  orderRef: string;
  expectedAmountVnd: number;
  productSku?: string | null;
  cogsVnd?: number;
}

export type OwnerConfirmedManualEntryInput = Omit<
  PostJournalEntryInput,
  'sourceType' | 'reversesEntryId' | 'approvedBy'
>;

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
  return sanitizeBankMemoNoPii(raw).slice(0, maxLen).trim();
}

/** Sanitize main-process owner/reviewer identity without corrupting numeric/UUID user IDs. */
function sanitizeReviewerIdentity(raw: string, maxLen = 80): string {
  return raw
    .replace(/[\r\n\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s=+\-@]+/, '')
    .trim()
    .slice(0, maxLen)
    .trim();
}

/** Sanitize product SKUs without mangling numeric EAN-13/UPC barcodes while still redacting emails & VN phones (G1 P2-3). */
function sanitizeProductSku(raw: string, maxLen = 64): string | null {
  const cleaned = sanitizeReviewerIdentity(raw, maxLen);
  if (!cleaned) return null;
  const noContact = cleaned
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/(?<![\d.])(?:\(\+?84\)|\+?84|0)[\s./-]?[235789](?:[\s./-]?\d){8,9}(?![A-Za-z0-9])/g, '[REDACTED_PHONE]')
    .trim();
  return noContact || null;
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
      line_no INTEGER NOT NULL DEFAULT 0,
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
      ON mgmt_journal_lines(entry_id, line_no ASC);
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
      product_sku TEXT,
      cogs_vnd INTEGER,
      match_method TEXT NOT NULL CHECK (match_method IN ('deterministic_order_code', 'deterministic_exact_amount', 'ai_suggested_draft')),
      confidence REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'rejected', 'reversed')),
      journal_entry_id TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      FOREIGN KEY (bank_tx_id) REFERENCES mgmt_bank_transactions(id)
    );

    -- Enforce unique active/dismissed (bank_tx_id, order_ref) while allowing clean re-matching after a reversal!
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mgmt_reconciliation_active_pair
      ON mgmt_reconciliation_drafts(bank_tx_id, order_ref)
      WHERE status IN ('draft', 'confirmed', 'rejected');

    -- Enforce strict 1-to-1 confirmed reconciliation per order_ref at the SQLite engine level!
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mgmt_reconciliation_confirmed_order
      ON mgmt_reconciliation_drafts(order_ref)
      WHERE status = 'confirmed';
  `);

  // Defensive column migrations for pre-existing tables
  const lineCols = tableColumns(db, 'mgmt_journal_lines');
  if (!lineCols.has('line_no')) {
    db.exec('ALTER TABLE mgmt_journal_lines ADD COLUMN line_no INTEGER NOT NULL DEFAULT 0;');
  }
  const draftCols = tableColumns(db, 'mgmt_reconciliation_drafts');
  if (!draftCols.has('product_sku')) {
    db.exec('ALTER TABLE mgmt_reconciliation_drafts ADD COLUMN product_sku TEXT;');
  }
  if (!draftCols.has('cogs_vnd')) {
    db.exec('ALTER TABLE mgmt_reconciliation_drafts ADD COLUMN cogs_vnd INTEGER;');
  }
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
  line_no: number;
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
  product_sku?: string | null;
  cogs_vnd?: number | null;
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
    lineNo: number;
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

interface NormalizedPreparedEntry {
  entryDate: string;
  description: string;
  sourceType: PostJournalEntryInput['sourceType'];
  sourceRef: string | null;
  reversesEntryId: string | null;
  approvedBy: string;
  sourceMicroUsd: number | null;
  fxRateVndPerUsd: number | null;
  fxRateSource: string | null;
  fxRateDate: string | null;
  totalDebitVnd: number;
  totalCreditVnd: number;
  lines: Array<{
    id: string;
    lineNo: number;
    accountCode: LedgerAccountCode;
    debitVnd: number;
    creditVnd: number;
    department: string;
    productSku: string | null;
    campaignId: string | null;
    memo: string;
  }>;
}

export class ManagementLedger {
  private readonly nowMs: () => number;
  private cachedIntegrity: { lastSeq: number; lastDigest: string; ok: boolean } | null = null;

  constructor(
    private readonly db: WorkDb,
    private readonly options: ManagementLedgerOptions,
  ) {
    if (options.eventBus && !options.eventBus.usesSameDb(db)) {
      throw new Error('DepartmentEventBus must share the same WorkDb as ManagementLedger for atomic event persistence');
    }
    this.nowMs = options.nowMs ?? Date.now;
    ensureManagementLedgerSchema(db);
  }

  private validateAndPrepareEntry(
    input: PostJournalEntryInput,
    opts: { allowReversal: boolean; preserveExactLineTags?: boolean },
  ): NormalizedPreparedEntry {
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
    const approvedBy = sanitizeReviewerIdentity(input.approvedBy ?? '', 80);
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
        lineNo: idx + 1,
        accountCode: line.accountCode,
        debitVnd,
        creditVnd,
        department: opts.preserveExactLineTags
          ? (line.department ?? 'finance')
          : sanitizeLabel(line.department ?? 'finance', 40) || 'finance',
        productSku: opts.preserveExactLineTags
          ? (line.productSku ?? null)
          : line.productSku
            ? sanitizeProductSku(line.productSku, 64)
            : null,
        campaignId: opts.preserveExactLineTags
          ? (line.campaignId ?? null)
          : line.campaignId
            ? sanitizeLabel(line.campaignId, 64)
            : null,
        memo: sanitizeLabel(line.memo ?? '', 160),
      };
    });

    if (totalDebitVnd <= 0 || totalDebitVnd !== totalCreditVnd) {
      throw new Error(`Bút toán không cân bằng (Tổng Nợ ${totalDebitVnd} ≠ Tổng Có ${totalCreditVnd})`);
    }

    // Bind FX provenance directly to posted VND amount when sourceMicroUsd > 0!
    if (sourceMicroUsd !== null && sourceMicroUsd > 0 && fxRateVndPerUsd !== null) {
      const expectedVnd = convertMicroUsdToVnd(sourceMicroUsd, fxRateVndPerUsd);
      if (totalDebitVnd !== expectedVnd) {
        throw new Error(
          `Tổng VND bút toán (${totalDebitVnd}) không khớp quy đổi chính xác từ ${sourceMicroUsd} micro-USD × ${fxRateVndPerUsd} (${expectedVnd} VND)`,
        );
      }
    }

    return {
      entryDate: input.entryDate,
      description,
      sourceType: input.sourceType,
      sourceRef: input.sourceRef ? sanitizeLabel(input.sourceRef, 96) : null,
      reversesEntryId: input.reversesEntryId?.trim() || null,
      approvedBy,
      sourceMicroUsd,
      fxRateVndPerUsd,
      fxRateSource,
      fxRateDate,
      totalDebitVnd,
      totalCreditVnd,
      lines: normalizedLines,
    };
  }

  /**
   * Append a balanced double-entry journal entry atomically inside `BEGIN IMMEDIATE` (main-process service API).
   * Reversals are blocked here and MUST go through `reverseJournalEntry()`.
   * Renderer IPC MUST call `postOwnerConfirmedEntry()` so native owner confirmation cannot be bypassed!
   */
  postJournalEntry(input: PostJournalEntryInput): JournalEntryRecord {
    const prepared = this.validateAndPrepareEntry(input, { allowReversal: false });
    return this.db.transaction(() => this.insertPreparedEntryInCurrentTx(prepared));
  }

  /**
   * Owner-confirmed manual journal entry path used by renderer IPC (`finance:postEntry`).
   * Forces `sourceType: 'manual'`, shows EVERY line & optional FX provenance in the main-process
   * native dialog BEFORE appending, and stamps `approvedBy` strictly from the confirmed owner.
   */
  async postOwnerConfirmedEntry(input: OwnerConfirmedManualEntryInput): Promise<JournalEntryRecord> {
    const preChecked = this.validateAndPrepareEntry(
      {
        ...input,
        sourceType: 'manual',
        reversesEntryId: null,
        approvedBy: 'pending-owner-confirmation',
      },
      { allowReversal: false },
    );

    // Show EVERY Dr/Cr line verbatim (no truncation!) so renderer cannot hide extra balanced lines!
    const detailLines = [
      `Ngày bút toán: ${preChecked.entryDate}`,
      `Diễn giải: ${preChecked.description}`,
      `Tổng cân bằng Nợ = Có: ${preChecked.totalDebitVnd.toLocaleString('vi-VN')} VND (${preChecked.lines.length} dòng)`,
      ...preChecked.lines.map((l) => {
        const side = l.debitVnd > 0 ? `Nợ ${l.debitVnd.toLocaleString('vi-VN')}` : `Có ${l.creditVnd.toLocaleString('vi-VN')}`;
        const skuPart = l.productSku ? ` [SKU:${l.productSku}]` : '';
        return `#${l.lineNo} ${l.accountCode}: ${side} VND (${l.department})${skuPart}`;
      }),
    ];
    if (preChecked.sourceMicroUsd !== null && preChecked.fxRateVndPerUsd !== null) {
      detailLines.push(
        `Nguồn USD: ${preChecked.sourceMicroUsd} micro-USD @ ${preChecked.fxRateVndPerUsd} VND/USD (${preChecked.fxRateSource}, ${preChecked.fxRateDate})`,
      );
    }

    const confirm = await this.options.confirmOwnerAction({
      kind: 'post_entry',
      title: `Xác nhận ghi bút toán kép ${preChecked.totalDebitVnd.toLocaleString('vi-VN')} VND?`,
      detailLines,
    });
    if (!confirm || !confirm.approved || !confirm.reviewerId.trim()) {
      throw new Error('Chủ doanh nghiệp từ chối xác nhận ghi bút toán');
    }

    const cleanReviewerId = sanitizeReviewerIdentity(confirm.reviewerId, 80);
    if (!cleanReviewerId) {
      throw new Error('Thiếu danh tính chủ doanh nghiệp hợp lệ khi xác nhận ghi bút toán');
    }
    const finalPrepared: NormalizedPreparedEntry = {
      ...preChecked,
      approvedBy: cleanReviewerId,
    };
    return this.db.transaction(() => this.insertPreparedEntryInCurrentTx(finalPrepared));
  }

  private insertPreparedEntryInCurrentTx(prepared: NormalizedPreparedEntry): JournalEntryRecord {
    const entryId = `je-${randomUUID()}`;
    const createdAt = new Date(this.nowMs()).toISOString();

    if (prepared.reversesEntryId) {
      const orig = this.db.get<{ id: string }>('SELECT id FROM mgmt_journal_entries WHERE id = ?', prepared.reversesEntryId);
      if (!orig) {
        throw new Error(`Không tìm thấy bút toán gốc "${prepared.reversesEntryId}" để đảo`);
      }
      const alreadyReversed = this.db.get<{ id: string }>(
        'SELECT id FROM mgmt_journal_entries WHERE reverses_entry_id = ?',
        prepared.reversesEntryId,
      );
      if (alreadyReversed) {
        throw new Error(`Bút toán "${prepared.reversesEntryId}" đã được đảo trước đó bởi "${alreadyReversed.id}"`);
      }
    }

    const prevRow = this.db.get<{ seq: number; entry_digest: string }>(
      'SELECT seq, entry_digest FROM mgmt_journal_entries ORDER BY seq DESC LIMIT 1',
    );
    const prevDigest = prevRow?.entry_digest ?? GENESIS_DIGEST;

    const entryDigest = computeCanonicalEntryDigest({
      id: entryId,
      entryDate: prepared.entryDate,
      description: prepared.description,
      sourceType: prepared.sourceType,
      sourceRef: prepared.sourceRef,
      reversesEntryId: prepared.reversesEntryId,
      approvedBy: prepared.approvedBy,
      sourceMicroUsd: prepared.sourceMicroUsd,
      fxRateVndPerUsd: prepared.fxRateVndPerUsd,
      fxRateSource: prepared.fxRateSource,
      fxRateDate: prepared.fxRateDate,
      totalDebitVnd: prepared.totalDebitVnd,
      totalCreditVnd: prepared.totalCreditVnd,
      prevDigest,
      lines: prepared.lines.map((l) => ({
        lineNo: l.lineNo,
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
      prepared.entryDate,
      prepared.description,
      prepared.sourceType,
      prepared.sourceRef,
      prepared.reversesEntryId,
      prepared.approvedBy,
      prepared.sourceMicroUsd,
      prepared.fxRateVndPerUsd,
      prepared.fxRateSource,
      prepared.fxRateDate,
      prepared.totalDebitVnd,
      prepared.totalCreditVnd,
      prevDigest,
      entryDigest,
      createdAt,
    );

    const savedLines: JournalLineRecord[] = [];
    for (const l of prepared.lines) {
      this.db.run(
        `INSERT INTO mgmt_journal_lines (
          id, entry_id, line_no, account_code, debit_vnd, credit_vnd, department, product_sku, campaign_id, memo
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        l.id,
        entryId,
        l.lineNo,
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

    // Invalidate integrity cache on new write
    this.cachedIntegrity = null;

    return {
      id: entryId,
      entryDate: prepared.entryDate,
      description: prepared.description,
      sourceType: prepared.sourceType,
      sourceRef: prepared.sourceRef,
      reversesEntryId: prepared.reversesEntryId,
      approvedBy: prepared.approvedBy,
      sourceMicroUsd: prepared.sourceMicroUsd,
      fxRateVndPerUsd: prepared.fxRateVndPerUsd,
      fxRateSource: prepared.fxRateSource,
      fxRateDate: prepared.fxRateDate,
      totalDebitVnd: prepared.totalDebitVnd,
      totalCreditVnd: prepared.totalCreditVnd,
      prevDigest,
      entryDigest,
      createdAt,
      lines: savedLines,
    };
  }

  /**
   * Append an owner-approved reversing entry mirroring every debit/credit line of `entryId`.
   * - Validates non-backdated `reversalDate >= orig.entryDate` & displays it in the native dialog!
   * - If `orig` was posted from a bank reconciliation draft, atomically marks that draft `'reversed'`
   *   and returns the bank transaction to `'unmatched'` so it can be cleanly re-reconciled!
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

    const defaultToday = new Date(this.nowMs()).toISOString().slice(0, 10);
    let reversalDate = defaultToday;
    if (input.entryDate !== undefined) {
      if (typeof input.entryDate !== 'string' || !isValidIsoDate(input.entryDate)) {
        throw new Error('Ngày bút toán đảo phải đúng định dạng YYYY-MM-DD');
      }
      reversalDate = input.entryDate;
    }
    if (reversalDate < orig.entryDate) {
      throw new Error(`Ngày bút toán đảo (${reversalDate}) không được trước ngày bút toán gốc (${orig.entryDate})`);
    }

    const confirm = await this.options.confirmOwnerAction({
      kind: 'reverse_entry',
      title: `Xác nhận đảo bút toán ${orig.id}?`,
      detailLines: [
        `Bút toán gốc: ${orig.id} (${orig.entryDate})`,
        `Ngày ghi sổ đảo: ${reversalDate}`,
        `Diễn giải gốc: ${orig.description}`,
        `Tổng tiền đảo: ${orig.totalDebitVnd.toLocaleString('vi-VN')} VND`,
        `Lý do đảo: ${cleanReason}`,
      ],
    });
    if (!confirm || !confirm.approved || !confirm.reviewerId.trim()) {
      throw new Error('Chủ doanh nghiệp từ chối xác nhận đảo bút toán');
    }

    const prepared = this.validateAndPrepareEntry(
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
      { allowReversal: true, preserveExactLineTags: true },
    );

    const decidedAt = new Date(this.nowMs()).toISOString();
    return this.db.transaction(() => {
      const revEntry = this.insertPreparedEntryInCurrentTx(prepared);
      // If reversing a bank reconciliation entry, release the draft & bank tx atomically so it isn't stuck!
      const linkedDraft = this.db.get<RawDraftRow>(
        `SELECT * FROM mgmt_reconciliation_drafts WHERE journal_entry_id = ? AND status = 'confirmed'`,
        orig.id,
      );
      if (linkedDraft) {
        this.db.run(
          `UPDATE mgmt_reconciliation_drafts SET status = 'reversed', decided_at = ? WHERE id = ? AND status = 'confirmed'`,
          decidedAt,
          linkedDraft.id,
        );
        this.db.run(
          `UPDATE mgmt_bank_transactions SET reconciliation_status = 'unmatched' WHERE id = ? AND reconciliation_status = 'reconciled'`,
          linkedDraft.bank_tx_id,
        );
      }
      return revEntry;
    });
  }

  /**
   * Import a Vietnamese/English Bank Statement or VietQR CSV idempotently into local desktop SQLite.
   * Applies automated best-effort PII redaction on memos and row-index-independent transaction keys.
   */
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
   * Deterministically match unmatched inflow bank/VietQR transactions 1-to-1 against CRM/Pancake
   * order codes or unique exact VND amounts — ALWAYS creating `'draft'` records awaiting owner confirmation!
   * Rejects any candidate `orderRef` containing inline PII (phone/email/9-19 digit ID).
   */
  proposeReconciliationDrafts(
    candidates: readonly ExpectedOrderMatchCandidate[],
  ): ReconciliationDraftRecord[] {
    const unmatched = this.db.all<RawBankTxRow>(
      `SELECT * FROM mgmt_bank_transactions WHERE direction = 'in' AND reconciliation_status = 'unmatched' ORDER BY tx_date DESC LIMIT 500`,
    );
    const existingActiveOrders = this.db.all<{ order_ref: string }>(
      `SELECT DISTINCT order_ref FROM mgmt_reconciliation_drafts WHERE status IN ('draft', 'confirmed')`,
    );
    const claimedOrderRefs = new Set(existingActiveOrders.map((r) => r.order_ref.toUpperCase()));

    const unmatchedCountByAmount = new Map<number, number>();
    for (const tx of unmatched) {
      unmatchedCountByAmount.set(tx.amount_vnd, (unmatchedCountByAmount.get(tx.amount_vnd) ?? 0) + 1);
    }

    const byCode = new Map<string, ExpectedOrderMatchCandidate>();
    const byExactAmount = new Map<number, ExpectedOrderMatchCandidate[]>();
    for (const c of candidates) {
      const ref = typeof c.orderRef === 'string' ? c.orderRef.trim() : '';
      if (
        !ref ||
        !SAFE_REF_RE.test(ref) ||
        containsInlinePii(ref) ||
        !Number.isSafeInteger(c.expectedAmountVnd) ||
        c.expectedAmountVnd <= 0 ||
        claimedOrderRefs.has(ref.toUpperCase())
      ) {
        continue;
      }
      const upperRef = ref.toUpperCase();
      if (!byCode.has(upperRef)) {
        const cleanCandidate: ExpectedOrderMatchCandidate = { ...c, orderRef: ref };
        byCode.set(upperRef, cleanCandidate);
        const list = byExactAmount.get(c.expectedAmountVnd) ?? [];
        list.push(cleanCandidate);
        byExactAmount.set(c.expectedAmountVnd, list);
      }
    }

    const createdAt = new Date(this.nowMs()).toISOString();
    const created: ReconciliationDraftRecord[] = [];

    this.db.transaction(() => {
      const matchedTxIds = new Set<string>();
      const tryCreateDraft = (
        tx: RawBankTxRow,
        matched: ExpectedOrderMatchCandidate,
        matchMethod: ReconciliationDraftRecord['matchMethod'],
        confidence: number,
      ) => {
        const draftId = `rcd-${randomUUID()}`;
        const draftSku = matched.productSku ? sanitizeProductSku(matched.productSku, 64) : null;
        const draftCogs =
          matched.cogsVnd !== undefined && Number.isSafeInteger(matched.cogsVnd) && matched.cogsVnd >= 0
            ? matched.cogsVnd
            : null;
        const ins = this.db.run(
          `INSERT OR IGNORE INTO mgmt_reconciliation_drafts (
            id, bank_tx_id, order_ref, expected_amount_vnd, actual_amount_vnd,
            product_sku, cogs_vnd, match_method, confidence, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)`,
          draftId,
          tx.id,
          matched.orderRef,
          matched.expectedAmountVnd,
          tx.amount_vnd,
          draftSku,
          draftCogs,
          matchMethod,
          confidence,
          createdAt,
        );
        if (Number(ins.changes ?? 0) === 1) {
          claimedOrderRefs.add(matched.orderRef.toUpperCase());
          matchedTxIds.add(tx.id);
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
            productSku: draftSku,
            cogsVnd: draftCogs,
            matchMethod,
            confidence,
            status: 'draft',
            journalEntryId: null,
            createdAt,
            decidedAt: null,
          });
        }
      };

      // Pass 1: Explicit VietQR / order-code matches ALWAYS run first so weak amount fallbacks never steal them!
      for (const tx of unmatched) {
        if (!tx.extracted_order_code) continue;
        const codeKey = tx.extracted_order_code.toUpperCase();
        if (byCode.has(codeKey) && !claimedOrderRefs.has(codeKey)) {
          const matched = byCode.get(codeKey)!;
          const confidence = matched.expectedAmountVnd === tx.amount_vnd ? 0.99 : 0.85;
          tryCreateDraft(tx, matched, 'deterministic_order_code', confidence);
        }
      }

      // Pass 2: Exact-amount fallback ONLY for remaining unmatched transactions with NO explicit order code
      // and unique unmatched inflow amount (prevents ambiguous matches or overriding unknown order codes!).
      for (const tx of unmatched) {
        if (matchedTxIds.has(tx.id) || tx.extracted_order_code) continue;
        if (unmatchedCountByAmount.get(tx.amount_vnd) !== 1) continue;
        const sameAmt = (byExactAmount.get(tx.amount_vnd) ?? []).filter(
          (c) => !claimedOrderRefs.has(c.orderRef.toUpperCase()),
        );
        if (sameAmt.length === 1) {
          tryCreateDraft(tx, sameAmt[0], 'deterministic_exact_amount', 0.78);
        }
      }
    });

    return created;
  }

  /**
   * 1-click Owner Confirmation for a Reconciliation Draft:
   *  - Validates `cogsVnd`, `productSku`, and Zero-PII `orderRef` BEFORE showing the native dialog!
   *  - Shows EVERY posted parameter (`productSku`, `cogsVnd`, bank tx, amounts) in the native dialog!
   *  - Enforces 1-to-1 order reconciliation AND atomically posts balanced `cash_bank`/`revenue_sales`
   *    (+ optional `cogs`/`inventory`), updates draft -> `confirmed`, bank tx -> `reconciled`, AND
   *    inserts `finance.payment_matched` into `department_events` inside ONE SQLite transaction!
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

    // Validate ALL renderer-supplied parameters BEFORE presenting native confirmation!
    // Preserve draft's own persisted `product_sku` / `cogs_vnd` when caller omits explicit overrides.
    if (containsInlinePii(preDraft.order_ref)) {
      throw new Error('Mã đơn đối chiếu chứa dữ liệu PII bị cấm; không thể xác nhận');
    }
    const rawCogs =
      opts.cogsVnd !== undefined
        ? opts.cogsVnd
        : preDraft.cogs_vnd !== undefined && preDraft.cogs_vnd !== null
          ? Number(preDraft.cogs_vnd)
          : 0;
    const cogsVnd = assertNonNegativeSafeInt(rawCogs, 'cogsVnd');
    addSafeInt(preDraft.actual_amount_vnd, cogsVnd, 'totalDebitVnd');
    const resolvedRawSku = opts.productSku !== undefined ? opts.productSku : (preDraft.product_sku ?? null);
    const cleanSku = resolvedRawSku ? sanitizeProductSku(resolvedRawSku, 64) : null;

    const alreadyConfirmedOrder = this.db.get<{ id: string }>(
      `SELECT id FROM mgmt_reconciliation_drafts WHERE order_ref = ? AND status = 'confirmed'`,
      preDraft.order_ref,
    );
    if (alreadyConfirmedOrder) {
      throw new Error(`Đơn "${preDraft.order_ref}" đã được đối chiếu xác nhận trước đó (${alreadyConfirmedOrder.id})`);
    }

    const confirm = await this.options.confirmOwnerAction({
      kind: 'confirm_reconciliation',
      title: `Xác nhận khớp sao kê đơn ${preDraft.order_ref}?`,
      detailLines: [
        `Tài khoản: ${tx.bank_account} | Mã GD: ${tx.tx_ref} (${tx.tx_date})`,
        `Đơn đối chiếu: ${preDraft.order_ref}`,
        `Thực nhận: ${preDraft.actual_amount_vnd.toLocaleString('vi-VN')} VND (Kỳ vọng: ${preDraft.expected_amount_vnd.toLocaleString('vi-VN')} VND)`,
        `Mã SKU: ${cleanSku ?? '(không gán SKU)'} | Giá vốn ghi kèm (COGS): ${cogsVnd.toLocaleString('vi-VN')} VND`,
        `Phương pháp: ${preDraft.match_method} (độ tin cậy ${(preDraft.confidence * 100).toFixed(0)}%)`,
        `Nội dung đã lọc PII: ${tx.sanitized_memo}`,
      ],
    });
    if (!confirm || !confirm.approved || !confirm.reviewerId.trim()) {
      throw new Error('Chủ doanh nghiệp từ chối xác nhận đối chiếu sao kê');
    }

    const { draft, entry, eventEnvelope } = this.db.transaction(() => {
      const fresh = this.db.get<RawDraftRow>('SELECT * FROM mgmt_reconciliation_drafts WHERE id = ?', draftId);
      if (!fresh || fresh.status !== 'draft') {
        throw new Error('Bản nháp đối chiếu không còn ở trạng thái draft');
      }
      const freshTx = this.db.get<RawBankTxRow>('SELECT * FROM mgmt_bank_transactions WHERE id = ?', tx.id);
      if (!freshTx || freshTx.reconciliation_status === 'reconciled') {
        throw new Error('Giao dịch ngân hàng đã được đối chiếu trước đó');
      }
      const dupOrder = this.db.get<{ id: string }>(
        `SELECT id FROM mgmt_reconciliation_drafts WHERE order_ref = ? AND status = 'confirmed'`,
        fresh.order_ref,
      );
      if (dupOrder) {
        throw new Error(`Đơn "${fresh.order_ref}" đã được đối chiếu xác nhận trước đó (${dupOrder.id})`);
      }

      const lines: PostJournalEntryInput['lines'] = [
        {
          accountCode: 'cash_bank',
          debitVnd: fresh.actual_amount_vnd,
          creditVnd: 0,
          department: 'finance',
          productSku: cleanSku,
          memo: `Thu chuyển khoản ${tx.tx_ref}`,
        },
        {
          accountCode: 'revenue_sales',
          debitVnd: 0,
          creditVnd: fresh.actual_amount_vnd,
          department: 'sales',
          productSku: cleanSku,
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
            productSku: cleanSku,
            memo: `Giá vốn đơn ${fresh.order_ref}`,
          },
          {
            accountCode: 'inventory',
            debitVnd: 0,
            creditVnd: cogsVnd,
            department: 'finance',
            productSku: cleanSku,
            memo: `Xuất kho giá vốn đơn ${fresh.order_ref}`,
          },
        );
      }

      const preparedEntry = this.validateAndPrepareEntry(
        {
          entryDate: tx.tx_date,
          description: `Đối chiếu thu tiền đơn ${fresh.order_ref} (${tx.tx_ref})`,
          sourceType: 'bank_reconciliation',
          sourceRef: fresh.order_ref,
          approvedBy: confirm.reviewerId,
          lines,
        },
        { allowReversal: false },
      );
      const posted = this.insertPreparedEntryInCurrentTx(preparedEntry);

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

      // Atomic Zero-PII Event Bus persistence inside the EXACT same SQLite transaction!
      let preparedEvent: DepartmentEventEnvelope<'finance.payment_matched'> | null = null;
      if (this.options.eventBus) {
        preparedEvent = this.options.eventBus.prepareEnvelope('finance.payment_matched', {
          bankTxId: tx.id,
          orderRef: fresh.order_ref,
          matchedAmountVnd: fresh.actual_amount_vnd,
          entryId: posted.id,
          department: 'finance',
        });
        this.options.eventBus.insertEnvelopeInCurrentTx(preparedEvent);
      }

      return {
        draft: this.mapDraft(
          this.db.get<RawDraftRow>('SELECT * FROM mgmt_reconciliation_drafts WHERE id = ?', draftId)!,
        ),
        entry: posted,
        eventEnvelope: preparedEvent,
      };
    });

    // Notify in-process subscribers AFTER commit (wrapped in per-listener try/catch; never throws!)
    if (this.options.eventBus && eventEnvelope) {
      this.options.eventBus.notifyListeners(eventEnvelope);
    }

    return { draft, entry };
  }

  /**
   * True Unit Economics / P&L joining:
   *  - Posted Management Ledger Revenue, COGS, Ads Spend, Operating Expense (exact integer VND)
   *  - Live Phase 2 `budget_ledger` AI Ops Spend (`micro-USD` converted via exact BigInt FX provenance!),
   *    automatically suppressed if an explicit `ai_budget_rollup` journal entry already exists for the period
   *    (eliminates double-counting!).
   *  - Optional read-only Pancake POS delivered snapshot (`deliveredRevenueVnd`, `totalCogsVnd`, bounds-checked).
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

    // Detect if an `ai_budget_rollup` journal entry (net of reversals) already rolled up budget_ledger for this period!
    const rollupRow = this.db.get<{ net_rollup: number }>(
      `SELECT COALESCE(SUM(l.debit_vnd - l.credit_vnd), 0) AS net_rollup
       FROM mgmt_journal_lines l
       INNER JOIN mgmt_journal_entries e ON e.id = l.entry_id
       WHERE e.entry_date >= ? AND e.entry_date <= ?
         AND l.account_code = 'expense_ai_ops'
         AND (
           e.source_type = 'ai_budget_rollup'
           OR (e.source_type = 'reversal' AND e.reverses_entry_id IN (
             SELECT id FROM mgmt_journal_entries WHERE source_type = 'ai_budget_rollup'
           ))
         )`,
      params.fromDate,
      params.toDate,
    );
    const hasNetAiBudgetRollup = Number(rollupRow?.net_rollup ?? 0) > 0;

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
    const byDepartmentAiMicroUsd: Record<string, number> = Object.create(null);
    for (const row of aiDeptRows) {
      const micro = Math.max(0, Number(row.net_micro ?? 0));
      const dept = typeof row.department === 'string' ? row.department : '';
      if (
        micro > 0 &&
        Number.isSafeInteger(micro) &&
        dept &&
        dept !== '__proto__' &&
        dept !== 'constructor' &&
        dept !== 'prototype'
      ) {
        aiOpsSpendMicroUsd = addSafeInt(aiOpsSpendMicroUsd, micro, 'aiOpsSpendMicroUsd');
        byDepartmentAiMicroUsd[dept] = micro;
      }
    }
    const aiOpsConvertedVnd = convertMicroUsdToVnd(aiOpsSpendMicroUsd, params.fx.fxRateVndPerUsd);
    // Avoid double-counting: if `ai_budget_rollup` already posted budget_ledger spend into `expense_ai_ops`,
    // use `ledgerAiOpsVnd` directly instead of adding `aiOpsConvertedVnd` on top!
    const aiOpsSpendVnd = hasNetAiBudgetRollup
      ? ledgerAiOpsVnd
      : addSafeInt(ledgerAiOpsVnd, aiOpsConvertedVnd, 'aiOpsSpendVnd');

    // Optional Pancake POS delivered revenue/COGS fallback with strict safe-integer ceiling checks.
    const rawPosRev = params.pancakePosSnapshot?.deliveredRevenueVnd;
    const rawPosCogs = params.pancakePosSnapshot?.totalCogsVnd;
    const roundedPosRev = typeof rawPosRev === 'number' && Number.isFinite(rawPosRev) ? Math.round(rawPosRev) : 0;
    const roundedPosCogs = typeof rawPosCogs === 'number' && Number.isFinite(rawPosCogs) ? Math.round(rawPosCogs) : 0;
    const posRev =
      Number.isSafeInteger(roundedPosRev) && roundedPosRev > 0 && roundedPosRev <= MAX_SAFE_POS_VND
        ? roundedPosRev
        : 0;
    const posCogs =
      Number.isSafeInteger(roundedPosCogs) && roundedPosCogs > 0 && roundedPosCogs <= MAX_SAFE_POS_VND
        ? roundedPosCogs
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
      byDepartmentAiMicroUsd: { ...byDepartmentAiMicroUsd },
    };
  }

  /** Fast head-cached integrity status for frequent dashboard snapshots (full scan runs on head change or explicit verify). */
  getCachedIntegrityOk(): boolean {
    const head = this.db.get<{ seq: number; entry_digest: string }>(
      'SELECT seq, entry_digest FROM mgmt_journal_entries ORDER BY seq DESC LIMIT 1',
    );
    const lastSeq = head ? Number(head.seq) : 0;
    const lastDigest = head?.entry_digest ?? GENESIS_DIGEST;
    if (
      this.cachedIntegrity &&
      this.cachedIntegrity.lastSeq === lastSeq &&
      this.cachedIntegrity.lastDigest === lastDigest
    ) {
      return this.cachedIntegrity.ok;
    }
    const report = this.verifyLedgerIntegrity();
    return report.ok;
  }

  /** Re-verify EVERY journal entry's debit===credit invariant AND RFC 8785 SHA-256 hash chain in 2 SQL queries (no N+1)! */
  verifyLedgerIntegrity(): LedgerIntegrityReport {
    const entries = this.db.all<RawEntryRow>('SELECT * FROM mgmt_journal_entries ORDER BY seq ASC');
    const allLines = this.db.all<RawLineRow>(
      'SELECT * FROM mgmt_journal_lines ORDER BY entry_id ASC, line_no ASC, id ASC',
    );
    const linesByEntry = new Map<string, RawLineRow[]>();
    for (const line of allLines) {
      let bucket = linesByEntry.get(line.entry_id);
      if (!bucket) {
        bucket = [];
        linesByEntry.set(line.entry_id, bucket);
      }
      bucket.push(line);
    }

    const unbalancedEntryIds: string[] = [];
    const brokenChainEntryIds: string[] = [];
    let expectedPrev = GENESIS_DIGEST;
    let lastSeq = 0;

    for (const row of entries) {
      lastSeq = Number(row.seq);
      const lines = linesByEntry.get(row.id) ?? [];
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
          lineNo: Number(l.line_no),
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

    const ok = unbalancedEntryIds.length === 0 && brokenChainEntryIds.length === 0;
    this.cachedIntegrity = { lastSeq, lastDigest: expectedPrev, ok };

    return {
      ok,
      entryCount: entries.length,
      unbalancedEntryIds,
      brokenChainEntryIds,
    };
  }

  getJournalEntry(entryId: string): JournalEntryRecord | null {
    const row = this.db.get<RawEntryRow>('SELECT * FROM mgmt_journal_entries WHERE id = ?', entryId);
    if (!row) return null;
    const lines = this.db.all<RawLineRow>(
      'SELECT * FROM mgmt_journal_lines WHERE entry_id = ? ORDER BY line_no ASC, id ASC',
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
        'SELECT * FROM mgmt_journal_lines WHERE entry_id = ? ORDER BY line_no ASC, id ASC',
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

  /** Uncapped SQL count of reconciliation drafts (optionally filtered by status) for Command Center honesty. */
  countReconciliationDrafts(status?: ReconciliationDraftRecord['status']): number {
    const row = status
      ? this.db.get<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM mgmt_reconciliation_drafts WHERE status = ?',
          status,
        )
      : this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM mgmt_reconciliation_drafts');
    return Number(row?.cnt ?? 0);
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
        lineNo: Number(l.line_no),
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
      productSku: r.product_sku ?? null,
      cogsVnd: r.cogs_vnd !== undefined && r.cogs_vnd !== null ? Number(r.cogs_vnd) : null,
      matchMethod: r.match_method,
      confidence: Number(r.confidence),
      status: r.status,
      journalEntryId: r.journal_entry_id,
      createdAt: r.created_at,
      decidedAt: r.decided_at,
    };
  }
}
