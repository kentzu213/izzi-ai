/**
 * Phase 4 — Internal Management Ledger & Zero-PII Cross-Department Event Bus Shared Contracts.
 *
 * Scope & compliance invariants (Roadmap v2 Phase 4):
 *  - Internal cashflow & unit-economics management ledger for a 1-person company CEO.
 *  - ZERO payment / money-transfer / bank-write initiation code paths anywhere in the repo.
 *  - ZERO automated tax advice or statutory tax filing.
 *  - All VND amounts are strict safe integers (`INTEGER`); all USD AI/Ads amounts are strict
 *    integer `micro-USD` converted via exact `BigInt` half-up rounding with recorded FX provenance.
 *
 * @module shared/finance-types
 */

export const MANAGEMENT_LEDGER_COMPLIANCE_NOTICE =
  'Sổ Quản Trị Dòng Tiền nội bộ dành cho CEO công ty 1 người — KHÔNG thực hiện chuyển tiền/thanh toán và KHÔNG thay thế tư vấn thuế hay phần mềm kế toán luật định. Trước khi mở rộng dữ liệu tài chính khách hàng hoặc thương mại hóa, cần rà soát pháp lý về: (a) Luật Bảo vệ Dữ liệu Cá nhân Việt Nam (2026), (b) hóa đơn điện tử (NĐ 123/2020 & TT 78/2021), (c) quy định thuế hộ kinh doanh từ 2026.' as const;

export const LEDGER_ACCOUNT_CODES = [
  'cash_bank',
  'accounts_receivable',
  'revenue_sales',
  'cogs',
  'expense_ads',
  'expense_ai_ops',
  'expense_operating',
  'owner_equity',
] as const;

export type LedgerAccountCode = (typeof LEDGER_ACCOUNT_CODES)[number];

export const LEDGER_ACCOUNT_LABELS: Readonly<Record<LedgerAccountCode, string>> = Object.freeze({
  cash_bank: 'Tiền mặt & Ngân hàng (VND)',
  accounts_receivable: 'Công nợ phải thu / COD (VND)',
  revenue_sales: 'Doanh thu thực thu (VND)',
  cogs: 'Giá vốn hàng bán — COGS (VND)',
  expense_ads: 'Chi phí Quảng cáo (VND)',
  expense_ai_ops: 'Chi phí AI & API (VND)',
  expense_operating: 'Chi phí Vận hành khác (VND)',
  owner_equity: 'Vốn chủ sở hữu (VND)',
});

export interface FxRateProvenance {
  /** Whole VND per 1 USD (e.g. 25450). Must be a positive safe integer in [1_000, 1_000_000]. */
  fxRateVndPerUsd: number;
  /** Explicit rate source label (e.g. 'vietcombank_sell', 'sbv_central', 'owner_manual'). */
  fxRateSource: string;
  /** ISO calendar date YYYY-MM-DD of the FX rate snapshot. */
  fxRateDate: string;
}

export interface JournalLineInput {
  accountCode: LedgerAccountCode;
  debitVnd: number;
  creditVnd: number;
  department?: string;
  productSku?: string | null;
  campaignId?: string | null;
  memo?: string;
}

export interface JournalLineRecord {
  id: string;
  entryId: string;
  accountCode: LedgerAccountCode;
  debitVnd: number;
  creditVnd: number;
  department: string;
  productSku: string | null;
  campaignId: string | null;
  memo: string;
}

export interface PostJournalEntryInput {
  entryDate: string; // YYYY-MM-DD
  description: string;
  sourceType: 'manual' | 'bank_reconciliation' | 'ads_sync' | 'ai_budget_rollup' | 'crm_deal' | 'reversal';
  sourceRef?: string | null;
  reversesEntryId?: string | null;
  approvedBy: string;
  /** Optional USD source amount in integer micro-USD (requires full FX provenance!). */
  sourceMicroUsd?: number | null;
  fx?: FxRateProvenance | null;
  lines: JournalLineInput[];
}

export interface JournalEntryRecord {
  id: string;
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
  prevDigest: string;
  entryDigest: string;
  createdAt: string;
  lines: JournalLineRecord[];
}

export interface ParsedBankTransactionRow {
  txDate: string; // YYYY-MM-DD
  txRef: string;
  direction: 'in' | 'out';
  amountVnd: number;
  /** Strictly PII-redacted description memo. */
  sanitizedMemo: string;
  /** Extracted VietQR / order code token if present (e.g. `DH-1024`, `ORD-42`, `DEAL-42`). */
  extractedOrderCode: string | null;
}

export interface BankTransactionRecord extends ParsedBankTransactionRow {
  id: string;
  bankAccount: string;
  importedAt: string;
  reconciliationStatus: 'unmatched' | 'draft_matched' | 'reconciled';
}

export interface ReconciliationDraftRecord {
  id: string;
  bankTxId: string;
  orderRef: string;
  expectedAmountVnd: number;
  actualAmountVnd: number;
  matchMethod: 'deterministic_order_code' | 'deterministic_exact_amount' | 'ai_suggested_draft';
  confidence: number;
  status: 'draft' | 'confirmed' | 'rejected';
  journalEntryId: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface TrueUnitEconomicsSummary {
  fromDate: string;
  toDate: string;
  deliveredRevenueVnd: number;
  cogsVnd: number;
  grossProfitVnd: number;
  adsSpendVnd: number;
  aiOpsSpendMicroUsd: number;
  aiOpsSpendVnd: number;
  operatingExpenseVnd: number;
  netProfitVnd: number;
  grossMarginPct: number;
  netMarginPct: number;
  cirPct: number;
  fx: FxRateProvenance;
  cashBankBalanceVnd: number;
  accountsReceivableVnd: number;
  posSnapshotApplied: boolean;
  byProduct: Array<{
    productSku: string;
    revenueVnd: number;
    cogsVnd: number;
    adsSpendVnd: number;
    netContributionVnd: number;
  }>;
  byDepartmentAiMicroUsd: Record<string, number>;
}

export interface LedgerIntegrityReport {
  ok: boolean;
  entryCount: number;
  unbalancedEntryIds: string[];
  brokenChainEntryIds: string[];
}

// ── Cross-Department Zero-PII Event Bus Contracts ──

export const DEPARTMENT_EVENT_TOPICS = [
  'crm.deal_won',
  'crm.deal_lost',
  'ads.anomaly_detected',
  'ads.spend_synced',
  'finance.payment_matched',
  'workflow.approval_needed',
] as const;

export type DepartmentEventTopic = (typeof DEPARTMENT_EVENT_TOPICS)[number];

export interface DepartmentEventPayloadMap {
  'crm.deal_won': {
    dealId: string;
    productSku?: string;
    grossAmountVnd: number;
    cogsVnd?: number;
    channel: string;
    department: 'sales';
  };
  'crm.deal_lost': {
    dealId: string;
    lostReasonCode: string;
    channel: string;
    department: 'sales';
  };
  'ads.anomaly_detected': {
    campaignId: string;
    platform: string;
    metric: string;
    observedRatioBp: number;
    severity: 'warn' | 'critical';
    department: 'growth';
  };
  'ads.spend_synced': {
    campaignId: string;
    platform: string;
    spendVnd: number;
    periodDate: string;
    fxRateVndPerUsd?: number;
    fxRateSource?: string;
    department: 'growth';
  };
  'finance.payment_matched': {
    bankTxId: string;
    orderRef: string;
    matchedAmountVnd: number;
    entryId: string;
    department: 'finance';
  };
  'workflow.approval_needed': {
    runId: string;
    workflowId: string;
    nodeId: string;
    department: string;
  };
}

export interface DepartmentEventEnvelope<T extends DepartmentEventTopic = DepartmentEventTopic> {
  id: string;
  topic: T;
  department: string;
  payload: DepartmentEventPayloadMap[T];
  payloadDigest: string;
  createdAt: string;
}

export interface FounderCommandCenterSnapshot {
  generatedAt: string;
  unitEconomics: TrueUnitEconomicsSummary;
  pendingApprovalCount: number;
  inDoubtGrantCount: number;
  pendingReconciliationDraftCount: number;
  recentEvents: DepartmentEventEnvelope[];
  savedWorkflowCount: number;
  ledgerIntegrityOk: boolean;
  complianceNotice: string;
}

// ── Pure Exact Integer Arithmetic & Deterministic CSV / VietQR Parsers ──

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VIETQR_ORDER_CODE_RE = /\b((?:DH|ORD|DEAL|IZZI|INV)[-_]?[A-Z0-9]{2,16})\b/i;
const VN_PHONE_RE = /(?<![\d.])(?:\+?84[\s.-]?|0)[35789](?:[\s.-]?\d){8}(?!\d)/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const VN_CCCD_RE = /(?<!\d)\d{12}(?!\d)/g;

export const MAX_BANK_CSV_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_BANK_CSV_ROWS = 5_000;

export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map((n) => Number.parseInt(n, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function validateFxProvenance(fx: FxRateProvenance | null | undefined): string | null {
  if (!fx || typeof fx !== 'object') return 'Thiếu thông tin nguồn tỷ giá FX';
  if (
    typeof fx.fxRateVndPerUsd !== 'number' ||
    !Number.isSafeInteger(fx.fxRateVndPerUsd) ||
    fx.fxRateVndPerUsd < 1_000 ||
    fx.fxRateVndPerUsd > 1_000_000
  ) {
    return 'Tỷ giá FX (VND/USD) phải là số nguyên trong khoảng 1.000..1.000.000';
  }
  if (typeof fx.fxRateSource !== 'string' || !fx.fxRateSource.trim() || fx.fxRateSource.trim().length > 80) {
    return 'Nguồn tỷ giá FX phải là chuỗi 1..80 ký tự';
  }
  if (typeof fx.fxRateDate !== 'string' || !isValidIsoDate(fx.fxRateDate)) {
    return 'Ngày tỷ giá FX phải đúng định dạng YYYY-MM-DD';
  }
  return null;
}

/**
 * Exact BigInt half-up conversion from integer `micro-USD` to integer `VND`.
 * ZERO IEEE-754 floating-point drift!
 */
export function convertMicroUsdToVnd(microUsd: number, fxRateVndPerUsd: number): number {
  if (typeof microUsd !== 'number' || !Number.isSafeInteger(microUsd) || microUsd < 0) {
    throw new RangeError(`microUsd must be a non-negative safe integer (got ${String(microUsd)})`);
  }
  if (
    typeof fxRateVndPerUsd !== 'number' ||
    !Number.isSafeInteger(fxRateVndPerUsd) ||
    fxRateVndPerUsd < 1_000 ||
    fxRateVndPerUsd > 1_000_000
  ) {
    throw new RangeError(`fxRateVndPerUsd out of valid range (got ${String(fxRateVndPerUsd)})`);
  }
  const numerator = BigInt(microUsd) * BigInt(fxRateVndPerUsd) + 500_000n;
  const vndBig = numerator / 1_000_000n;
  if (vndBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Converted VND overflows MAX_SAFE_INTEGER');
  }
  return Number(vndBig);
}

/** Redact customer PII (phones, emails, 12-digit CCCD) and control chars from bank statement memos. */
export function sanitizeBankMemoNoPii(raw: string): string {
  return raw
    .replace(/[\r\n\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(VN_PHONE_RE, '[REDACTED_PHONE]')
    .replace(VN_CCCD_RE, '[REDACTED_ID]')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s=+\-@]+/, '') // Strip CSV formula-injection prefix even after leading tabs/spaces
    .trim()
    .slice(0, 240);
}

/** Parse strict integer VND string (supports plain digits or exact grouped thousand separators like `15.000.000` / `15,000,000`). */
export function parseStrictVndInteger(raw: string): number | null {
  const cleaned = raw.trim().replace(/\s*(?:vnd|vnđ|đ|d)$/i, '').trim();
  if (!cleaned) return null;
  let sign = 1;
  let unsigned = cleaned;
  if (unsigned.startsWith('-')) {
    sign = -1;
    unsigned = unsigned.slice(1).trim();
  } else if (unsigned.startsWith('+')) {
    unsigned = unsigned.slice(1).trim();
  }
  // Accept strictly integer forms: `15000000`, `15.000.000`, or `15,000,000` (reject decimal fractions!).
  if (/^\d+$/.test(unsigned)) {
    const val = Number(unsigned);
    return Number.isSafeInteger(val) ? (val === 0 ? 0 : sign * val) : null;
  }
  if (/^\d{1,3}(?:\.\d{3})+$/.test(unsigned) || /^\d{1,3}(?:,\d{3})+$/.test(unsigned)) {
    const val = Number(unsigned.replace(/[.,]/g, ''));
    return Number.isSafeInteger(val) ? (val === 0 ? 0 : sign * val) : null;
  }
  return null;
}

function normalizeDateToken(raw: string): string | null {
  const s = raw.trim().split(/[ T]/)[0];
  if (isValidIsoDate(s)) return s;
  // Support DD/MM/YYYY or DD-MM-YYYY (common Vietnamese bank statements)
  const vnMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(s);
  if (vnMatch) {
    const dd = vnMatch[1].padStart(2, '0');
    const mm = vnMatch[2].padStart(2, '0');
    const yyyy = vnMatch[3];
    const iso = `${yyyy}-${mm}-${dd}`;
    return isValidIsoDate(iso) ? iso : null;
  }
  return null;
}

function detectCsvDelimiter(headerLine: string): ',' | ';' {
  let commas = 0;
  let semis = 0;
  let inQuotes = false;
  for (let i = 0; i < headerLine.length; i += 1) {
    const ch = headerLine[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ',') commas += 1;
      else if (ch === ';') semis += 1;
    }
  }
  return semis > commas ? ';' : ',';
}

function splitCsvLine(line: string, delimiter: ',' | ';'): string[] {
  const fields: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      fields.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

/**
 * Deterministic Bank Statement / VietQR CSV parser (PII-redacted, integer VND only).
 * Supports both Vietnamese and English headers (`date`/`ngay`, `reference`/`ma giao dich`,
 * `description`/`noi dung`/`mo ta`, `amount`/`so tien` or split `credit`/`ghi co` & `debit`/`ghi no`).
 */
export function parseBankStatementCsv(
  rawCsv: string,
  maxRows = MAX_BANK_CSV_ROWS,
): { ok: true; rows: ParsedBankTransactionRow[]; skippedRows: number } | { ok: false; error: string } {
  if (typeof rawCsv !== 'string' || !rawCsv.trim()) {
    return { ok: false, error: 'Nội dung CSV trống' };
  }
  if (new TextEncoder().encode(rawCsv).byteLength > MAX_BANK_CSV_BYTES) {
    return { ok: false, error: `CSV vượt giới hạn ${MAX_BANK_CSV_BYTES} bytes` };
  }
  const cleaned = rawCsv.replace(/^\uFEFF/, '');
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    return { ok: false, error: 'CSV cần ít nhất 1 dòng tiêu đề và 1 dòng giao dịch' };
  }
  if (lines.length - 1 > Math.min(maxRows, MAX_BANK_CSV_ROWS)) {
    return { ok: false, error: `CSV vượt quá giới hạn ${Math.min(maxRows, MAX_BANK_CSV_ROWS)} dòng` };
  }

  const delimiter = detectCsvDelimiter(lines[0]);
  const normalizeHeader = (h: string) =>
    h
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/gi, 'd')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

  const headers = splitCsvLine(lines[0], delimiter).map(normalizeHeader);
  const findCol = (candidates: string[]) => headers.findIndex((h) => candidates.some((c) => h.includes(c)));

  const dateCol = findCol(['date', 'ngay', 'time', 'thoigian']);
  const refCol = findCol(['ref', 'txid', 'magiaodich', 'sogiaodich', 'trace', 'code']);
  const descCol = findCol(['desc', 'memo', 'noidung', 'mota', 'diengiai', 'remark']);
  const amountCol = findCol(['amount', 'sotien']);
  const creditCol = findCol(['credit', 'ghico', 'tienvao', 'inflow']);
  const debitCol = findCol(['debit', 'ghino', 'tienra', 'outflow']);

  if (dateCol === -1 || descCol === -1 || (amountCol === -1 && creditCol === -1 && debitCol === -1)) {
    return {
      ok: false,
      error: 'Không nhận diện được cột bắt buộc (Ngày, Nội dung/Mô tả, và Số tiền hoặc Ghi có/Ghi nợ)',
    };
  }

  const rows: ParsedBankTransactionRow[] = [];
  let skippedRows = 0;

  for (let i = 1; i < lines.length; i += 1) {
    const cols = splitCsvLine(lines[i], delimiter);
    const txDate = normalizeDateToken(cols[dateCol] ?? '');
    if (!txDate) {
      skippedRows += 1;
      continue;
    }

    let direction: 'in' | 'out' | null = null;
    let amountVnd: number | null = null;

    if (creditCol !== -1 || debitCol !== -1) {
      const creditVal = creditCol !== -1 && cols[creditCol] ? parseStrictVndInteger(cols[creditCol]) : 0;
      const debitVal = debitCol !== -1 && cols[debitCol] ? parseStrictVndInteger(cols[debitCol]) : 0;
      if (creditVal === null || debitVal === null) {
        return { ok: false, error: `Dòng ${i + 1}: số tiền VND không phải số nguyên hợp lệ` };
      }
      if (creditVal > 0 && debitVal === 0) {
        direction = 'in';
        amountVnd = creditVal;
      } else if (debitVal > 0 && creditVal === 0) {
        direction = 'out';
        amountVnd = debitVal;
      } else {
        skippedRows += 1;
        continue;
      }
    } else if (amountCol !== -1) {
      const signed = parseStrictVndInteger(cols[amountCol] ?? '');
      if (signed === null) {
        return { ok: false, error: `Dòng ${i + 1}: số tiền VND "${cols[amountCol] ?? ''}" không phải số nguyên hợp lệ` };
      }
      if (signed === 0) {
        skippedRows += 1;
        continue;
      }
      direction = signed > 0 ? 'in' : 'out';
      amountVnd = Math.abs(signed);
    }

    if (!direction || !amountVnd || amountVnd <= 0) {
      skippedRows += 1;
      continue;
    }

    const rawMemo = cols[descCol] ?? '';
    const codeMatch = VIETQR_ORDER_CODE_RE.exec(rawMemo);
    const extractedOrderCode = codeMatch ? codeMatch[1].toUpperCase() : null;
    const sanitizedMemo = sanitizeBankMemoNoPii(rawMemo);
    const rawRef = refCol !== -1 && cols[refCol] ? cols[refCol].replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 64) : '';
    const txRef = rawRef || `ROW-${i}-${txDate}-${direction}-${amountVnd}`;

    rows.push({
      txDate,
      txRef,
      direction,
      amountVnd,
      sanitizedMemo,
      extractedOrderCode,
    });
  }

  return { ok: true, rows, skippedRows };
}
