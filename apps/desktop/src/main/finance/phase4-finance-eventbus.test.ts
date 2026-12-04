import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  MANAGEMENT_LEDGER_COMPLIANCE_NOTICE,
  MAX_BANK_CSV_BYTES,
  convertMicroUsdToVnd,
  parseBankStatementCsv,
  parseStrictVndInteger,
  sanitizeBankMemoNoPii,
} from '../../shared/finance-types';
import { BudgetLedger } from '../work/budget-ledger';
import {
  DepartmentEventBus,
  ZeroPiiEventValidationError,
  validateZeroPiiDepartmentEvent,
} from '../work/department-event-bus';
import { WorkDb } from '../work/work-sqlite';
import { ManagementLedger, type FinanceOwnerConfirmationPresenter } from './management-ledger';

function makeWorkDb(): { sqlite: DatabaseSync; db: WorkDb } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  return { sqlite, db: new WorkDb(sqlite) };
}

function makeApprovingPresenter(reviewerId = 'founder-nghia'): {
  presenter: FinanceOwnerConfirmationPresenter;
  spy: ReturnType<typeof vi.fn>;
} {
  const spy = vi.fn(async () => ({ approved: true, reviewerId }));
  return { presenter: spy as unknown as FinanceOwnerConfirmationPresenter, spy };
}

describe('Phase 4 — Finance Shared Exact Arithmetic & CSV / VietQR Parser', () => {
  it('converts integer micro-USD to exact integer VND using BigInt half-up rounding with zero float drift', () => {
    expect(convertMicroUsdToVnd(0, 25_450)).toBe(0);
    expect(convertMicroUsdToVnd(1_000_000, 25_450)).toBe(25_450);
    // 0.5 USD * 25_451 = 12_725.5 -> rounds half-up to 12_726
    expect(convertMicroUsdToVnd(500_000, 25_451)).toBe(12_726);
    // 0.499999 USD * 25_450 = 12_724.97455 -> rounds half-up to 12_725
    expect(convertMicroUsdToVnd(499_999, 25_450)).toBe(12_725);
    expect(convertMicroUsdToVnd(1, 25_450)).toBe(0);
    // Rejects floats, negatives, and out-of-range FX
    expect(() => convertMicroUsdToVnd(12.5, 25_450)).toThrow(RangeError);
    expect(() => convertMicroUsdToVnd(-1, 25_450)).toThrow(RangeError);
    expect(() => convertMicroUsdToVnd(1_000_000, 100)).toThrow(RangeError);
    expect(() => convertMicroUsdToVnd(1_000_000, 25_450.5)).toThrow(RangeError);
  });

  it('parses strict integer VND strings and rejects float decimals or NaN', () => {
    expect(parseStrictVndInteger('15000000')).toBe(15_000_000);
    expect(parseStrictVndInteger('15.000.000 đ')).toBe(15_000_000);
    expect(parseStrictVndInteger('15,000,000 VND')).toBe(15_000_000);
    expect(parseStrictVndInteger('-450.000')).toBe(-450_000);
    expect(Object.is(parseStrictVndInteger('-0'), 0)).toBe(true);
    // Reject fractional decimals!
    expect(parseStrictVndInteger('1.500.000,50')).toBeNull();
    expect(parseStrictVndInteger('1500000.50')).toBeNull();
    expect(parseStrictVndInteger('15.50')).toBeNull();
    expect(parseStrictVndInteger('abc')).toBeNull();
  });

  it('redacts VN mobile/landline phones, (+84) & / formats, emails, 9-19 digit CMND/CCCD/bank accts, VN sender names, and CSV formula prefixes even after tabs', () => {
    const clean = sanitizeBankMemoNoPii(
      '\t=HYPERLINK("http://evil") CT TU NGUYEN VAN AN Thanh toan DH-1024 khach 0912.345.678 / (+84) 988/111/222 / 028 3822 1234 / test@shop.vn / CMND 123456789 / TK 19034567890123',
    );
    expect(clean.startsWith('=')).toBe(false);
    expect(clean).not.toContain('NGUYEN VAN AN');
    expect(clean).not.toContain('0912.345.678');
    expect(clean).not.toContain('988/111/222');
    expect(clean).not.toContain('3822 1234');
    expect(clean).not.toContain('test@shop.vn');
    expect(clean).not.toContain('123456789');
    expect(clean).not.toContain('19034567890123');
    expect(clean).toContain('[REDACTED_PHONE]');
    expect(clean).toContain('[REDACTED_EMAIL]');
    expect(clean).toContain('[REDACTED_ID]');
    expect(clean).toContain('DH-1024');
  });

  it('parses Vietnamese & English bank statement CSVs with BOM, CRLF, quoted multiline memos, row-index-independent fallback keys, and PII-safe order code extraction', () => {
    const vnCsv = [
      '\uFEFFNgày,Mã giao dịch,Nội dung,Ghi có,Ghi nợ',
      '04/12/2026,FT001,"VIETQR; Thanh toan don DH-1024\nSDT 0912345678",1.500.000,0',
      '04/12/2026,FT002,"Chi phi Meta Ads thang 12",0,450.000',
      '04/12/2026,FT003,"Thanh toan DH0912345678",500.000,0',
    ].join('\r\n');

    const res = parseBankStatementCsv(vnCsv);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.rows).toHaveLength(3);
      expect(res.rows[0]).toMatchObject({
        txDate: '2026-12-04',
        txRef: 'FT001',
        direction: 'in',
        amountVnd: 1_500_000,
        extractedOrderCode: 'DH-1024',
      });
      expect(res.rows[0].sanitizedMemo).not.toContain('0912345678');
      expect(res.rows[1]).toMatchObject({
        txDate: '2026-12-04',
        txRef: 'FT002',
        direction: 'out',
        amountVnd: 450_000,
        extractedOrderCode: null,
      });
      // P2-7: Phone-embedded order code MUST NOT be extracted raw!
      expect(res.rows[2].extractedOrderCode).toBeNull();
      expect(res.rows[2].sanitizedMemo).not.toContain('0912345678');
    }

    // P2-1: Overlapping exports WITHOUT reference column shift row index yet keep identical txRef,
    // while distinct same-day/same-amount memos NEVER collide, and "Order code" does not hijack tx_ref!
    const exportA = [
      'Date,Order code,Description,Amount',
      '2026-12-04,DH-100,"Transfer Alpha",199000',
      '2026-12-04,DH-100,"Transfer Beta",199000',
    ].join('\n');
    const exportB = [
      'Date,Order code,Description,Amount',
      '2026-12-04,DH-100,"Transfer Beta",199000',
      '2026-12-04,DH-101,"Transfer Gamma",199000',
    ].join('\n');
    const pa = parseBankStatementCsv(exportA);
    const pb = parseBankStatementCsv(exportB);
    expect(pa.ok && pb.ok).toBe(true);
    if (pa.ok && pb.ok) {
      expect(pa.rows[0].txRef).not.toBe(pa.rows[1].txRef); // Alpha vs Beta do NOT collide!
      expect(pa.rows[1].txRef).toBe(pb.rows[0].txRef); // Beta shifted from row 2 -> row 1 keeps EXACT same txRef!
      expect(pb.rows[0].txRef).not.toBe(pb.rows[1].txRef);
    }

    // Semicolon-delimited English CSV with signed amount
    const semiCsv = [
      'Date;Ref;Description;Amount',
      '2026-12-04;-TX-99;Payment ORD-8842 email boss@vn.co;+2500000',
    ].join('\n');
    const res2 = parseBankStatementCsv(semiCsv);
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.rows[0].txRef).toBe('TX-99'); // Leading formula '-' stripped!
      expect(res2.rows[0].extractedOrderCode).toBe('ORD-8842');
      expect(res2.rows[0].amountVnd).toBe(2_500_000);
      expect(res2.rows[0].sanitizedMemo).not.toContain('boss@vn.co');
    }

    // Reject float amounts, oversized CSV, and NaN maxRows bypass
    const floatCsv = 'Date,Description,Amount\n2026-12-04,Bad float,1500000.50';
    expect(parseBankStatementCsv(floatCsv).ok).toBe(false);
    expect(parseBankStatementCsv('a'.repeat(MAX_BANK_CSV_BYTES + 10)).ok).toBe(false);
  });
});

describe('Phase 4 — Append-Only Double-Entry ManagementLedger & Reconciliation', () => {
  it('enforces balanced integer double-entry, FX provenance, SQLite append-only triggers, and SHA-256 hash chain', async () => {
    const { sqlite, db } = makeWorkDb();
    const { presenter, spy } = makeApprovingPresenter();
    const ledger = new ManagementLedger(db, {
      confirmOwnerAction: presenter,
      nowMs: () => Date.parse('2026-12-04T08:00:00.000Z'),
    });

    // Rejects unbalanced, float, single-line, missing FX provenance, and direct reversal bypass
    expect(() =>
      ledger.postJournalEntry({
        entryDate: '2026-12-04',
        description: 'Unbalanced entry',
        sourceType: 'manual',
        approvedBy: 'founder',
        lines: [
          { accountCode: 'cash_bank', debitVnd: 1_000_000, creditVnd: 0 },
          { accountCode: 'revenue_sales', debitVnd: 0, creditVnd: 900_000 },
        ],
      }),
    ).toThrow(/không cân bằng/i);

    expect(() =>
      ledger.postJournalEntry({
        entryDate: '2026-12-04',
        description: 'Float amount',
        sourceType: 'manual',
        approvedBy: 'founder',
        lines: [
          { accountCode: 'cash_bank', debitVnd: 100.5, creditVnd: 0 },
          { accountCode: 'revenue_sales', debitVnd: 0, creditVnd: 100.5 },
        ],
      }),
    ).toThrow(RangeError);

    expect(() =>
      ledger.postJournalEntry({
        entryDate: '2026-12-04',
        description: 'USD without FX provenance',
        sourceType: 'ai_budget_rollup',
        approvedBy: 'founder',
        sourceMicroUsd: 500_000,
        lines: [
          { accountCode: 'expense_ai_ops', debitVnd: 12_725, creditVnd: 0 },
          { accountCode: 'cash_bank', debitVnd: 0, creditVnd: 12_725 },
        ],
      }),
    ).toThrow(/tỷ giá FX/i);

    // Direct reversal via postJournalEntry MUST fail closed!
    expect(() =>
      ledger.postJournalEntry({
        entryDate: '2026-12-04',
        description: 'Forged reversal',
        sourceType: 'reversal',
        reversesEntryId: 'je-fake',
        approvedBy: 'attacker',
        lines: [
          { accountCode: 'revenue_sales', debitVnd: 100_000, creditVnd: 0 },
          { accountCode: 'cash_bank', debitVnd: 0, creditVnd: 100_000 },
        ],
      }),
    ).toThrow(/reverseJournalEntry/i);

    // Valid balanced entry
    const e1 = ledger.postJournalEntry({
      entryDate: '2026-12-04',
      description: 'Thu tiền đơn GIFT-01',
      sourceType: 'manual',
      approvedBy: 'founder-nghia',
      lines: [
        { accountCode: 'cash_bank', debitVnd: 5_000_000, creditVnd: 0, department: 'finance', productSku: 'GIFT-A' },
        { accountCode: 'revenue_sales', debitVnd: 0, creditVnd: 5_000_000, department: 'sales', productSku: 'GIFT-A' },
      ],
    });
    expect(e1.totalDebitVnd).toBe(5_000_000);
    expect(e1.totalCreditVnd).toBe(5_000_000);
    expect(ledger.verifyLedgerIntegrity()).toMatchObject({ ok: true, entryCount: 1 });

    // SQLite engine-level append-only triggers block UPDATE & DELETE on entries & lines!
    expect(() =>
      sqlite.prepare('UPDATE mgmt_journal_entries SET description = ? WHERE id = ?').run('tampered', e1.id),
    ).toThrow(/append-only/i);
    expect(() =>
      sqlite.prepare('DELETE FROM mgmt_journal_entries WHERE id = ?').run(e1.id),
    ).toThrow(/append-only/i);
    expect(() =>
      sqlite.prepare('UPDATE mgmt_journal_lines SET debit_vnd = 999 WHERE entry_id = ?').run(e1.id),
    ).toThrow(/append-only/i);
    expect(() =>
      sqlite.prepare('DELETE FROM mgmt_journal_lines WHERE entry_id = ?').run(e1.id),
    ).toThrow(/append-only/i);

    // Owner-confirmed reversing entry mirrors debit/credit and blocks double reversal
    const rev = await ledger.reverseJournalEntry(e1.id, { reason: 'Ghi nhầm số đơn' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(rev.sourceType).toBe('reversal');
    expect(rev.reversesEntryId).toBe(e1.id);
    expect(rev.prevDigest).toBe(e1.entryDigest);
    expect(rev.lines[0]).toMatchObject({ accountCode: 'cash_bank', debitVnd: 0, creditVnd: 5_000_000 });
    expect(rev.lines[1]).toMatchObject({ accountCode: 'revenue_sales', debitVnd: 5_000_000, creditVnd: 0 });
    expect(ledger.verifyLedgerIntegrity()).toMatchObject({ ok: true, entryCount: 2 });

    // Double reversal & reversing a reversal both fail closed
    await expect(ledger.reverseJournalEntry(e1.id, { reason: 'Duplicate reverse' })).rejects.toThrow(/đã được đảo/i);
    await expect(ledger.reverseJournalEntry(rev.id, { reason: 'Reverse reversal' })).rejects.toThrow(/bút toán đảo/i);

    // Simulate out-of-band DB tampering by dropping trigger and mutating a line -> verifyLedgerIntegrity catches it!
    sqlite.exec('DROP TRIGGER trg_mgmt_journal_lines_no_update;');
    sqlite.prepare('UPDATE mgmt_journal_lines SET credit_vnd = 4999999 WHERE entry_id = ? AND credit_vnd > 0').run(e1.id);
    const broken = ledger.verifyLedgerIntegrity();
    expect(broken.ok).toBe(false);
    expect(broken.unbalancedEntryIds).toContain(e1.id);
    expect(broken.brokenChainEntryIds).toContain(e1.id);
  });

  it('reconciles bank statement VietQR CSV deterministically with 1-click owner dialog and emits Zero-PII finance.payment_matched', async () => {
    const { db } = makeWorkDb();
    const eventBus = new DepartmentEventBus(db, { nowMs: () => Date.parse('2026-12-04T09:00:00.000Z') });
    const receivedEvents: unknown[] = [];
    eventBus.subscribe('finance.payment_matched', (e) => receivedEvents.push(e));

    let allowConfirm = false;
    const ledger = new ManagementLedger(db, {
      confirmOwnerAction: async () => ({ approved: allowConfirm, reviewerId: 'founder-nghia' }),
      eventBus,
      nowMs: () => Date.parse('2026-12-04T09:00:00.000Z'),
    });

    const csv = [
      'Ngay,Ma giao dich,Noi dung,So tien',
      '2026-12-04,VCB-8801,"VIETQR DH-1024 khach 0912345678",2500000',
      '2026-12-04,VCB-8802,"CK thanh toan khong ma don",950000',
    ].join('\n');

    const imp1 = ledger.importBankStatementCsv(csv, { bankAccount: 'VCB-MAIN' });
    expect(imp1).toEqual({ ok: true, importedCount: 2, duplicateCount: 0, skippedRows: 0 });
    // Idempotent re-import produces 0 new rows, 2 duplicates
    const imp2 = ledger.importBankStatementCsv(csv, { bankAccount: 'VCB-MAIN' });
    expect(imp2).toEqual({ ok: true, importedCount: 0, duplicateCount: 2, skippedRows: 0 });

    const drafts = ledger.proposeReconciliationDrafts([
      { orderRef: 'DH-1024', expectedAmountVnd: 2_500_000, productSku: 'SKU-TEA' },
      { orderRef: 'ORD-550', expectedAmountVnd: 950_000, productSku: 'SKU-BOX' },
    ]);
    expect(drafts).toHaveLength(2);
    expect(drafts.find((d) => d.orderRef === 'DH-1024')?.matchMethod).toBe('deterministic_order_code');
    expect(drafts.find((d) => d.orderRef === 'ORD-550')?.matchMethod).toBe('deterministic_exact_amount');

    const draft1 = drafts.find((d) => d.orderRef === 'DH-1024')!;
    const draft2 = drafts.find((d) => d.orderRef === 'ORD-550')!;

    // Owner denies dialog -> draft remains untouched, no journal entry posted, no event emitted
    await expect(ledger.confirmReconciliationDraft(draft1.id, { approve: true })).rejects.toThrow(/từ chối/i);
    expect(ledger.listJournalEntries()).toHaveLength(0);
    expect(receivedEvents).toHaveLength(0);

    // Owner rejects draft2 -> tx returns to unmatched
    const rejected = await ledger.confirmReconciliationDraft(draft2.id, { approve: false });
    expect(rejected.draft.status).toBe('rejected');
    expect(rejected.entry).toBeNull();

    // Owner approves draft1 with COGS -> atomic balanced entry (Dr cogs / Cr inventory) + reconciled tx + Zero-PII event!
    allowConfirm = true;
    const confirmed = await ledger.confirmReconciliationDraft(draft1.id, {
      approve: true,
      productSku: 'SKU-TEA',
      cogsVnd: 800_000,
    });
    expect(confirmed.draft.status).toBe('confirmed');
    expect(confirmed.entry).not.toBeNull();
    expect(confirmed.entry!.totalDebitVnd).toBe(3_300_000);
    expect(confirmed.entry!.lines.some((l) => l.accountCode === 'inventory' && l.creditVnd === 800_000)).toBe(true);
    expect(receivedEvents).toHaveLength(1);
    expect(eventBus.listRecent(10, 'finance.payment_matched')).toHaveLength(1);
    expect(ledger.verifyLedgerIntegrity().ok).toBe(true);

    // Second confirmation on same draft fails closed
    await expect(ledger.confirmReconciliationDraft(draft1.id, { approve: true })).rejects.toThrow(/đã được xử lý/i);

    // P2-6: Reversing the reconciliation entry atomically marks the draft 'reversed' and frees the bank tx -> 'unmatched'!
    const revEntry = await ledger.reverseJournalEntry(confirmed.entry!.id, {
      reason: 'Khớp nhầm mã đơn',
      entryDate: '2026-12-04',
    });
    expect(revEntry.sourceType).toBe('reversal');
    expect(ledger.listReconciliationDrafts('reversed').some((d) => d.id === draft1.id)).toBe(true);
    expect(ledger.listBankTransactions().find((t) => t.txRef === 'VCB-8801')?.reconciliationStatus).toBe('unmatched');
  });

  it('closes R1 P1-1, P2-2, P2-3, P2-5 & P3 regressions: owner-confirmed manual entries, 1-to-1 order constraint, dialog transparency, non-backdated reversals, FX amount binding, and zero AI double-counting', async () => {
    const { db } = makeWorkDb();
    const capturedDialogs: Array<{ kind: string; title: string; detailLines: string[] }> = [];
    let allowOwner = false;
    const now = Date.parse('2026-12-05T10:00:00.000Z');
    const budgetLedger = new BudgetLedger(db);
    const ledger = new ManagementLedger(db, {
      confirmOwnerAction: async (req) => {
        capturedDialogs.push(req);
        return { approved: allowOwner, reviewerId: 'founder-nghia' };
      },
      nowMs: () => now,
    });

    // P1-1: Renderer manual entry MUST pass through postOwnerConfirmedEntry -> native dialog!
    await expect(
      ledger.postOwnerConfirmedEntry({
        entryDate: '2026-12-04',
        description: 'Manual entry requiring owner approval',
        lines: [
          { accountCode: 'cash_bank', debitVnd: 500_000, creditVnd: 0 },
          { accountCode: 'revenue_sales', debitVnd: 0, creditVnd: 500_000 },
        ],
      }),
    ).rejects.toThrow(/từ chối/i);
    expect(capturedDialogs.at(-1)?.kind).toBe('post_entry');

    allowOwner = true;
    const manual = await ledger.postOwnerConfirmedEntry({
      entryDate: '2026-12-04',
      description: 'Owner confirmed 6-line manual entry',
      lines: [
        { accountCode: 'cash_bank', debitVnd: 200_000, creditVnd: 0, department: 'finance' },
        { accountCode: 'accounts_receivable', debitVnd: 150_000, creditVnd: 0, department: 'sales' },
        { accountCode: 'expense_operating', debitVnd: 150_000, creditVnd: 0, department: 'ops' },
        { accountCode: 'revenue_sales', debitVnd: 0, creditVnd: 350_000, department: 'sales', productSku: 'SKU-6LINE' },
        { accountCode: 'inventory', debitVnd: 0, creditVnd: 100_000, department: 'ops' },
        { accountCode: 'owner_equity', debitVnd: 0, creditVnd: 50_000, department: 'finance' },
      ],
    });
    expect(manual.sourceType).toBe('manual');
    expect(manual.approvedBy).toBe('founder-nghia');
    // R2 P2-A regression: EVERY SINGLE ONE of all 6 Dr/Cr lines MUST appear verbatim in detailLines!
    const postDialog = capturedDialogs.at(-1)!;
    expect(postDialog.kind).toBe('post_entry');
    for (const tag of ['#1 cash_bank', '#2 accounts_receivable', '#3 expense_operating', '#4 revenue_sales', '#5 inventory', '#6 owner_equity']) {
      expect(postDialog.detailLines.some((l) => l.includes(tag)), `missing ${tag} in dialog`).toBe(true);
    }

    // R2 P3-3 + P3-8: English words like "order" never hijack VietQR code, and "(-1+2" strips leading '-'!
    const englishWordCsv = [
      'Date,Ref,Description,Amount',
      '2026-12-04,(-1+2,"Payment order DH1001 dealer invest",320000',
    ].join('\n');
    const parsedEng = parseBankStatementCsv(englishWordCsv);
    expect(parsedEng.ok).toBe(true);
    if (parsedEng.ok) {
      expect(parsedEng.rows[0].extractedOrderCode).toBe('DH1001');
      expect(parsedEng.rows[0].txRef).toBe('12');
    }

    // R2 P3-7: Wiring an EventBus on a DIFFERENT WorkDb fails closed in ManagementLedger constructor!
    const otherDb = makeWorkDb().db;
    const otherBus = new DepartmentEventBus(otherDb);
    expect(() => new ManagementLedger(db, { confirmOwnerAction: async () => ({ approved: true, reviewerId: 'x' }), eventBus: otherBus })).toThrow(
      /same WorkDb/i,
    );

    // P2-3: Reversal rejects backdating before orig.entryDate and shows reversalDate in dialog!
    await expect(
      ledger.reverseJournalEntry(manual.id, { reason: 'Backdate attempt', entryDate: '2026-12-01' }),
    ).rejects.toThrow(/không được trước ngày bút toán gốc/i);
    await ledger.reverseJournalEntry(manual.id, { reason: 'Valid same-day reversal', entryDate: '2026-12-05' });
    expect(capturedDialogs.at(-1)?.detailLines.some((l) => l.includes('2026-12-05'))).toBe(true);

    // P2-2 + P2-3: 1-to-1 reconciliation blocks N-to-1 same-amount & duplicate order code; dialog displays SKU & COGS!
    const dupCsv = [
      'Date,Ref,Description,Amount',
      '2026-12-04,TX-A,"DH-777 payment 1",199000',
      '2026-12-04,TX-B,"DH-777 payment 2",199000',
      '2026-12-04,TX-C,"No code payment 1",250000',
      '2026-12-04,TX-D,"No code payment 2",250000',
    ].join('\n');
    ledger.importBankStatementCsv(dupCsv, { bankAccount: 'VCB-1' });
    const drafts = ledger.proposeReconciliationDrafts([
      { orderRef: 'DH-777', expectedAmountVnd: 199_000 },
      { orderRef: 'ORD-250', expectedAmountVnd: 250_000 },
      // P2-4/P2-7: PII orderRef rejected at proposal time!
      { orderRef: 'DH-0912345678', expectedAmountVnd: 199_000 },
    ]);
    // Only ONE draft for DH-777 (not 2!), and ZERO drafts for ambiguous 250,000 exact-amount pair!
    expect(drafts).toHaveLength(1);
    expect(drafts[0].orderRef).toBe('DH-777');

    await ledger.confirmReconciliationDraft(drafts[0].id, {
      approve: true,
      productSku: 'SKU-PRO',
      cogsVnd: 60_000,
    });
    const recDialog = capturedDialogs.at(-1)!;
    expect(recDialog.kind).toBe('confirm_reconciliation');
    expect(recDialog.detailLines.some((l) => l.includes('SKU-PRO'))).toBe(true);
    expect(recDialog.detailLines.some((l) => l.includes('60.000'))).toBe(true);

    // P3 #3: FX provenance must match exact BigInt converted VND when sourceMicroUsd > 0!
    expect(() =>
      ledger.postJournalEntry({
        entryDate: '2026-12-05',
        description: 'Mismatched FX rollup',
        sourceType: 'ai_budget_rollup',
        approvedBy: 'system',
        sourceMicroUsd: 1_000_000,
        fx: { fxRateVndPerUsd: 25_450, fxRateSource: 'vcb', fxRateDate: '2026-12-05' },
        lines: [
          { accountCode: 'expense_ai_ops', debitVnd: 99_999, creditVnd: 0 },
          { accountCode: 'cash_bank', debitVnd: 0, creditVnd: 99_999 },
        ],
      }),
    ).toThrow(/không khớp quy đổi/i);

    // P2-5: ai_budget_rollup suppresses adding budget_ledger spend twice!
    budgetLedger.reserve({
      runId: 'run-rollup-1',
      agentId: 'builder',
      department: 'engineering',
      provider: 'izzi-managed',
      model: 'claude-4-sonnet',
      estimatedMicroUsd: 1_000_000,
      estimatedInputTokens: 1_000,
      estimatedOutputTokens: 500,
      currentRunSteps: 0,
      elapsedWallMs: 0,
      currentLoops: 0,
      policy: { maxRunMicroUsd: 2_000_000, maxDailyMicroUsd: 5_000_000 },
      nowMs: now,
    });
    ledger.postJournalEntry({
      entryDate: '2026-12-05',
      description: 'Rollup AI budget 1 USD',
      sourceType: 'ai_budget_rollup',
      approvedBy: 'founder',
      sourceMicroUsd: 1_000_000,
      fx: { fxRateVndPerUsd: 25_450, fxRateSource: 'vcb', fxRateDate: '2026-12-05' },
      lines: [
        { accountCode: 'expense_ai_ops', debitVnd: 25_450, creditVnd: 0 },
        { accountCode: 'cash_bank', debitVnd: 0, creditVnd: 25_450 },
      ],
    });
    const pnlNoDouble = ledger.computeTrueUnitEconomics({
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      fx: { fxRateVndPerUsd: 25_450, fxRateSource: 'vcb', fxRateDate: '2026-12-05' },
    });
    expect(pnlNoDouble.aiOpsSpendVnd).toBe(25_450); // NOT 50_900!
  });

  it('computes True Unit Economics / P&L joining ManagementLedger + Phase 2 BudgetLedger AI Ops + read-only Pancake POS', () => {
    const { db } = makeWorkDb();
    const { presenter } = makeApprovingPresenter();
    const now = Date.parse('2026-12-04T10:00:00.000Z');
    const budgetLedger = new BudgetLedger(db);
    const ledger = new ManagementLedger(db, { confirmOwnerAction: presenter, nowMs: () => now });

    // Record live Phase 2 AI Ops spend: $2.00 growth + $0.50 finance = 2_500_000 micro-USD
    const r1 = budgetLedger.reserve({
      runId: 'run-ai-1',
      agentId: 'grower',
      department: 'growth',
      provider: 'izziapi',
      model: 'claude-sonnet-4-5',
      estimatedMicroUsd: 2_000_000,
      estimatedInputTokens: 20_000,
      estimatedOutputTokens: 5_000,
      currentRunSteps: 0,
      elapsedWallMs: 0,
      currentLoops: 0,
      policy: { maxRunMicroUsd: 3_000_000, maxDailyMicroUsd: 5_000_000 },
      nowMs: now,
    });
    expect(r1.ok).toBe(true);
    const r2 = budgetLedger.reserve({
      runId: 'run-ai-2',
      agentId: 'accountant',
      department: 'finance',
      provider: 'izziapi',
      model: 'gpt-4o-mini',
      estimatedMicroUsd: 500_000,
      estimatedInputTokens: 5_000,
      estimatedOutputTokens: 1_000,
      currentRunSteps: 0,
      elapsedWallMs: 0,
      currentLoops: 0,
      policy: { maxRunMicroUsd: 1_000_000, maxDailyMicroUsd: 5_000_000 },
      nowMs: now,
    });
    expect(r2.ok).toBe(true);

    // Before ledger has revenue, Pancake POS read-only snapshot feeds delivered revenue/COGS cleanly
    const posOnly = ledger.computeTrueUnitEconomics({
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      fx: { fxRateVndPerUsd: 25_450, fxRateSource: 'vietcombank_sell', fxRateDate: '2026-12-04' },
      pancakePosSnapshot: { deliveredRevenueVnd: 10_000_000, totalCogsVnd: 4_000_000 },
    });
    expect(posOnly.posSnapshotApplied).toBe(true);
    expect(posOnly.deliveredRevenueVnd).toBe(10_000_000);
    expect(posOnly.cogsVnd).toBe(4_000_000);
    expect(posOnly.aiOpsSpendMicroUsd).toBe(2_500_000);
    // 2.5 USD * 25_450 = 63_625 VND exact!
    expect(posOnly.aiOpsSpendVnd).toBe(63_625);
    expect(posOnly.netProfitVnd).toBe(10_000_000 - 4_000_000 - 63_625);
    expect(posOnly.byDepartmentAiMicroUsd).toEqual({ growth: 2_000_000, finance: 500_000 });

    // Once real ledger revenue, COGS, Ads, and Operating expense are posted, ledger takes precedence (no double-count!)
    ledger.postJournalEntry({
      entryDate: '2026-12-04',
      description: 'Doanh thu đơn GIFT-A',
      sourceType: 'crm_deal',
      approvedBy: 'founder',
      lines: [
        { accountCode: 'cash_bank', debitVnd: 12_000_000, creditVnd: 0, department: 'finance', productSku: 'GIFT-A' },
        { accountCode: 'revenue_sales', debitVnd: 0, creditVnd: 12_000_000, department: 'sales', productSku: 'GIFT-A' },
      ],
    });
    ledger.postJournalEntry({
      entryDate: '2026-12-04',
      description: 'Giá vốn + Ads + Vận hành',
      sourceType: 'ads_sync',
      approvedBy: 'founder',
      lines: [
        { accountCode: 'cogs', debitVnd: 4_500_000, creditVnd: 0, department: 'sales', productSku: 'GIFT-A' },
        { accountCode: 'expense_ads', debitVnd: 2_400_000, creditVnd: 0, department: 'growth', productSku: 'GIFT-A' },
        { accountCode: 'expense_operating', debitVnd: 1_000_000, creditVnd: 0, department: 'ops' },
        { accountCode: 'cash_bank', debitVnd: 0, creditVnd: 7_900_000, department: 'finance' },
      ],
    });

    const summary = ledger.computeTrueUnitEconomics({
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      fx: { fxRateVndPerUsd: 25_450, fxRateSource: 'vietcombank_sell', fxRateDate: '2026-12-04' },
      pancakePosSnapshot: { deliveredRevenueVnd: 10_000_000, totalCogsVnd: 4_000_000 },
    });
    expect(summary.posSnapshotApplied).toBe(false);
    expect(summary.deliveredRevenueVnd).toBe(12_000_000);
    expect(summary.cogsVnd).toBe(4_500_000);
    expect(summary.grossProfitVnd).toBe(7_500_000);
    expect(summary.adsSpendVnd).toBe(2_400_000);
    expect(summary.aiOpsSpendVnd).toBe(63_625);
    expect(summary.operatingExpenseVnd).toBe(1_000_000);
    expect(summary.netProfitVnd).toBe(12_000_000 - 4_500_000 - 2_400_000 - 63_625 - 1_000_000);
    expect(summary.cirPct).toBe(20);
    expect(summary.cashBankBalanceVnd).toBe(4_100_000);
    expect(summary.byProduct).toEqual([
      {
        productSku: 'GIFT-A',
        revenueVnd: 12_000_000,
        cogsVnd: 4_500_000,
        adsSpendVnd: 2_400_000,
        netContributionVnd: 5_100_000,
      },
    ]);
  });

  it('structural security guard: ZERO payment, transfer, or bank-write initiation paths exist in main/finance', () => {
    const financeDir = path.resolve(__dirname);
    const files = readdirSync(financeDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(files.length).toBeGreaterThanOrEqual(2);

    const forbiddenPatterns = [
      /initiateTransfer/i,
      /executePayment/i,
      /sendBankTransfer/i,
      /disburseFunds/i,
      /bankWrite/i,
      /finance:transfer/i,
      /finance:pay/i,
    ];
    for (const file of files) {
      const src = readFileSync(path.join(financeDir, file), 'utf8');
      for (const re of forbiddenPatterns) {
        expect(src, `${file} must not match ${re}`).not.toMatch(re);
      }
    }
    expect(MANAGEMENT_LEDGER_COMPLIANCE_NOTICE).toContain('KHÔNG thực hiện chuyển tiền/thanh toán');
  });
});

describe('Phase 4 — Zero-PII Cross-Department Event Bus Red-Team', () => {
  it('blocks PII keys, inline phones/emails/CCCD/secrets, unknown keys, arrays, prototype keys, and enforces append-only SQLite triggers', () => {
    const { sqlite, db } = makeWorkDb();
    const bus = new DepartmentEventBus(db, { nowMs: () => Date.parse('2026-12-04T11:00:00.000Z') });

    // 1. Forbidden PII keys
    for (const badPayload of [
      { dealId: 'DEAL-1', grossAmountVnd: 500_000, channel: 'fb', department: 'sales', phone: '0912345678' },
      { dealId: 'DEAL-1', grossAmountVnd: 500_000, channel: 'fb', department: 'sales', customerName: 'Nguyen Van A' },
      { dealId: 'DEAL-1', grossAmountVnd: 500_000, channel: 'fb', department: 'sales', staffNote: 'VIP customer' },
      { dealId: 'DEAL-1', grossAmountVnd: 500_000, channel: 'fb', department: 'sales', email: 'a@b.vn' },
      { dealId: 'DEAL-1', grossAmountVnd: 500_000, channel: 'fb', department: 'sales', cccd: '079092001234' },
      { dealId: 'DEAL-1', grossAmountVnd: 500_000, channel: 'fb', department: 'sales', address: '123 Le Loi' },
      { dealId: 'DEAL-1', grossAmountVnd: 500_000, channel: 'fb', department: 'sales', transcript: 'raw chat' },
      // Unknown unlisted key
      { dealId: 'DEAL-1', grossAmountVnd: 500_000, channel: 'fb', department: 'sales', extraFreeField: 'sneaky' },
      // Inline PII embedded inside allowed string field!
      { dealId: 'DEAL-0912345678', grossAmountVnd: 500_000, channel: 'fb', department: 'sales' },
      { dealId: 'DEAL-1', grossAmountVnd: 500_000, channel: '0912.345.678', department: 'sales' },
      { dealId: 'DEAL-1', grossAmountVnd: 500_000, channel: 'user@example.com', department: 'sales' },
      { dealId: 'DEAL-1', grossAmountVnd: 500_000, channel: 'sk-proj-1234567890abcdef1234567890', department: 'sales' },
    ]) {
      expect(() => validateZeroPiiDepartmentEvent('crm.deal_won', badPayload)).toThrow(ZeroPiiEventValidationError);
    }

    // 2. Prototype-pollution own key via JSON.parse & getter TOCTOU rejection (P3 #10)
    const protoPayload = JSON.parse(
      '{"dealId":"DEAL-1","grossAmountVnd":500000,"channel":"fb","department":"sales","__proto__":{"admin":true}}',
    );
    expect(() => validateZeroPiiDepartmentEvent('crm.deal_won', protoPayload)).toThrow(ZeroPiiEventValidationError);

    let reads = 0;
    const getterPayload: Record<string, unknown> = {
      dealId: 'DEAL-1',
      grossAmountVnd: 500_000,
      department: 'sales',
    };
    Object.defineProperty(getterPayload, 'channel', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 'fb' : '0912345678';
      },
    });
    expect(() => validateZeroPiiDepartmentEvent('crm.deal_won', getterPayload)).toThrow(ZeroPiiEventValidationError);

    // 3. Invalid optional FX fields on ads.spend_synced
    expect(() =>
      validateZeroPiiDepartmentEvent('ads.spend_synced', {
        campaignId: 'CMP-1',
        platform: 'meta',
        spendVnd: 1_000_000,
        periodDate: '2026-12-04',
        fxRateVndPerUsd: 99,
        department: 'growth',
      }),
    ).toThrow(ZeroPiiEventValidationError);

    // 4. Valid cross-department E2E flow persists cleanly and notifies subscribers
    const seen: string[] = [];
    bus.subscribe('*', (e) => seen.push(e.topic));

    const ev1 = bus.publish('crm.deal_won', {
      dealId: 'DEAL-1024',
      productSku: 'GIFT-A',
      grossAmountVnd: 2_500_000,
      cogsVnd: 800_000,
      channel: 'pancake_pos',
      department: 'sales',
    });
    const ev2 = bus.publish('ads.anomaly_detected', {
      campaignId: 'CMP-TET-01',
      platform: 'meta',
      metric: 'cir_pct',
      observedRatioBp: 3850,
      severity: 'critical',
      department: 'growth',
    });
    expect(seen).toEqual(['crm.deal_won', 'ads.anomaly_detected']);
    expect(ev1.payloadDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(bus.listRecent(10)).toHaveLength(2);
    expect(bus.listRecent(10, 'ads.anomaly_detected')[0].id).toBe(ev2.id);

    // 5. SQLite append-only triggers on department_events block UPDATE & DELETE
    expect(() =>
      sqlite.prepare('UPDATE department_events SET department = ? WHERE id = ?').run('hacked', ev1.id),
    ).toThrow(/append-only/i);
    expect(() =>
      sqlite.prepare('DELETE FROM department_events WHERE id = ?').run(ev1.id),
    ).toThrow(/append-only/i);
  });
});
