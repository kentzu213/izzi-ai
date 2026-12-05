/**
 * Phase 4 — Internal Management Ledger, Zero-PII Event Bus & Founder Command Center IPC Registration.
 *
 * Security invariants (fail-closed):
 *  - Every IPC handler verifies `isTrustedMarketingSender(event)` (top-level app origin only).
 *  - ZERO payment / money-transfer / bank-write IPC endpoints exist anywhere in this module.
 *  - `finance:postEntry` enforces main-process native owner confirmation via
 *    `ledger.postOwnerConfirmedEntry()`, restricts renderer entries strictly to `sourceType: 'manual'`,
 *    and stamps `approvedBy` strictly from the confirmed main-process owner identity (no economic
 *    bypass of reversal/reconciliation gates and no forged `approvedBy`!).
 *  - `finance:reverseEntry` & `finance:confirmReconciliation` enforce main-process Electron native
 *    dialog confirmation showing EVERY posted parameter (`reversalDate`, `productSku`, `cogsVnd`).
 *  - `finance:importBankCsv` enforces `MAX_BANK_CSV_BYTES` (2 MB) UTF-8 byte cap before parsing.
 *  - Plain-object & prototype-pollution validation guards all structured IPC payloads.
 *
 * @module main/finance/finance-ipc
 */
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { AdsPancakePosSnapshot } from '../../shared/marketing-ads-optimizer';
import {
  DEPARTMENT_EVENT_TOPICS,
  MANAGEMENT_LEDGER_COMPLIANCE_NOTICE,
  MAX_BANK_CSV_BYTES,
  isValidIsoDate,
  validateFxProvenance,
  type DepartmentEventTopic,
  type FounderCommandCenterSnapshot,
  type FounderInDoubtGrantItem,
  type FxRateProvenance,
  type PostJournalEntryInput,
} from '../../shared/finance-types';
import type { WorkflowPendingApprovalSummary } from '../../shared/workflow-types';
import { isTrustedMarketingSender } from '../marketing/marketing-ipc';
import { sanitizeSingleLineForDialog } from '../work/unified-action-gate';
import type { DepartmentEventBus } from '../work/department-event-bus';
import { MAX_LINES_PER_ENTRY } from './management-ledger';
import type {
  ExpectedOrderMatchCandidate,
  FinanceOwnerConfirmationPresenter,
  FinanceOwnerConfirmationRequest,
  ManagementLedger,
} from './management-ledger';

export const DEFAULT_REFERENCE_FX_RATE_VND_PER_USD = 25_450;
export const DEFAULT_REFERENCE_FX_DATE = '2026-12-01';

const VALID_DRAFT_STATUSES = new Set(['draft', 'confirmed', 'rejected', 'reversed']);
const VALID_TOPICS = new Set<string>(DEPARTMENT_EVENT_TOPICS);

function assertTrustedFinanceSender(event: IpcMainInvokeEvent): boolean {
  return isTrustedMarketingSender(event);
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const k of Object.getOwnPropertyNames(value)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') return false;
  }
  return true;
}

function resolveDefaultDateWindow(now = new Date()): { fromDate: string; toDate: string } {
  const toDate = now.toISOString().slice(0, 10);
  const fromDate = `${toDate.slice(0, 7)}-01`;
  return { fromDate, toDate };
}

function resolveDateRange(
  rawInput: unknown,
): { ok: true; fromDate: string; toDate: string } | { ok: false; error: string } {
  const defaults = resolveDefaultDateWindow();
  if (rawInput === undefined || rawInput === null) {
    return { ok: true, ...defaults };
  }
  if (!isSafePlainRecord(rawInput)) {
    return { ok: false, error: 'Tham số truy vấn không hợp lệ' };
  }
  const fromDate = rawInput.fromDate === undefined ? defaults.fromDate : rawInput.fromDate;
  const toDate = rawInput.toDate === undefined ? defaults.toDate : rawInput.toDate;
  if (typeof fromDate !== 'string' || !isValidIsoDate(fromDate) || typeof toDate !== 'string' || !isValidIsoDate(toDate)) {
    return { ok: false, error: 'Ngày fromDate/toDate phải đúng định dạng YYYY-MM-DD' };
  }
  if (fromDate > toDate) {
    return { ok: false, error: 'fromDate không được lớn hơn toDate' };
  }
  return { ok: true, fromDate, toDate };
}

function resolveFxOrDefault(rawFx: unknown): { ok: true; fx: FxRateProvenance } | { ok: false; error: string } {
  if (rawFx === undefined || rawFx === null) {
    return {
      ok: true,
      fx: {
        fxRateVndPerUsd: DEFAULT_REFERENCE_FX_RATE_VND_PER_USD,
        fxRateSource: 'static_reference_rate_unverified',
        fxRateDate: DEFAULT_REFERENCE_FX_DATE,
      },
    };
  }
  if (!isSafePlainRecord(rawFx)) {
    return { ok: false, error: 'Tham số tỷ giá FX không hợp lệ' };
  }
  const fx: FxRateProvenance = {
    fxRateVndPerUsd: rawFx.fxRateVndPerUsd as number,
    fxRateSource: rawFx.fxRateSource as string,
    fxRateDate: rawFx.fxRateDate as string,
  };
  const err = validateFxProvenance(fx);
  if (err) return { ok: false, error: err };
  return { ok: true, fx };
}

const FINANCE_DIALOG_MAX_DETAIL_LINES = MAX_LINES_PER_ENTRY + 8;
const FINANCE_DIALOG_MAX_LINE_CHARS = 320;

/** Main-process-owned Electron native confirmation presenter for manual entries, reversals & reconciliation drafts. */
export function createElectronFinanceConfirmationPresenter(
  getParentWindow: () => BrowserWindow | null,
  getOwnerId: () => string | null | undefined,
): FinanceOwnerConfirmationPresenter {
  return async (request: FinanceOwnerConfirmationRequest) => {
    const ownerId = (getOwnerId() ?? '').trim();
    // Fail closed when owner identity is unavailable (never silently fall back to a synthetic owner).
    if (!ownerId) {
      return { approved: false, reviewerId: '' };
    }
    const win = getParentWindow();
    // Fail closed if detailLines would ever be silently truncated from the owner confirmation dialog!
    if (request.detailLines.length > FINANCE_DIALOG_MAX_DETAIL_LINES) {
      return { approved: false, reviewerId: '' };
    }
    const safeLines: string[] = [];
    for (const rawLine of request.detailLines) {
      if (rawLine.length > FINANCE_DIALOG_MAX_LINE_CHARS) {
        return { approved: false, reviewerId: '' };
      }
      const normalized = sanitizeSingleLineForDialog(rawLine, FINANCE_DIALOG_MAX_LINE_CHARS + 1);
      if (normalized.length > FINANCE_DIALOG_MAX_LINE_CHARS) {
        return { approved: false, reviewerId: '' };
      }
      safeLines.push(normalized);
    }
    safeLines.push('Lưu ý: Sổ Quản Trị nội bộ — không thực hiện chuyển tiền hay thanh toán ra ngân hàng.');

    const confirmButtonLabel =
      request.kind === 'reverse_entry'
        ? 'Xác nhận đảo bút toán'
        : request.kind === 'post_entry'
          ? 'Xác nhận ghi bút toán'
          : 'Xác nhận ghi sổ đối chiếu';

    const dialogOpts = {
      type: (request.kind === 'reverse_entry' ? 'warning' : 'question') as 'warning' | 'question',
      buttons: ['Hủy', confirmButtonLabel],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'Izzi Sổ Quản Trị — Xác nhận Chủ doanh nghiệp',
      message: sanitizeSingleLineForDialog(request.title, 140),
      detail: safeLines.join('\n'),
    };
    const res = win
      ? await dialog.showMessageBox(win, dialogOpts)
      : await dialog.showMessageBox(dialogOpts);
    // Re-verify owner identity AFTER native modal closes to eliminate sign-out/switch TOCTOU!
    const postOwnerId = (getOwnerId() ?? '').trim();
    if (!postOwnerId || postOwnerId !== ownerId) {
      return { approved: false, reviewerId: '' };
    }
    return {
      approved: res.response === 1,
      reviewerId: postOwnerId,
    };
  };
}

export interface RegisterFinanceIpcDeps {
  ledger: ManagementLedger;
  eventBus: DepartmentEventBus;
  /** Fail-closed owner identity getter (returns null/empty when signed out). */
  getOwnerId: () => string | null | undefined;
  getActionGateAlertCounts?: () => { pendingApprovalCount: number; inDoubtGrantCount: number };
  getPendingApprovals?: () => WorkflowPendingApprovalSummary[];
  getPendingApprovalCount?: () => number;
  getInDoubtGrants?: () => FounderInDoubtGrantItem[];
  getInDoubtGrantCount?: () => number;
  getSavedWorkflowCount: () => number;
  getLatestPancakePosSnapshot?: () => Promise<Pick<AdsPancakePosSnapshot, 'deliveredRevenueVnd' | 'totalCogsVnd'> | null>;
}

export function registerFinanceIpc(deps: RegisterFinanceIpcDeps): void {
  const { ledger, eventBus } = deps;
  const requireAuthenticatedOwner = (): string | null => {
    const ownerId = (deps.getOwnerId() ?? '').trim();
    return ownerId ? null : 'Chưa xác thực danh tính chủ sở hữu (owner_not_authenticated)';
  };

  ipcMain.handle(
    'finance:getOverview',
    async (event, rawInput?: { fromDate?: string; toDate?: string; fx?: FxRateProvenance }) => {
      if (!assertTrustedFinanceSender(event)) {
        return { ok: false, error: 'Finance IPC sender không hợp lệ' };
      }
      const range = resolveDateRange(rawInput);
      if (!range.ok) return { ok: false, error: range.error };
      const fxRes = resolveFxOrDefault(isSafePlainRecord(rawInput) ? rawInput.fx : undefined);
      if (!fxRes.ok) return { ok: false, error: fxRes.error };

      try {
        const posSnapshot = deps.getLatestPancakePosSnapshot
          ? await deps.getLatestPancakePosSnapshot().catch(() => null)
          : null;
        const overview = ledger.computeTrueUnitEconomics({
          fromDate: range.fromDate,
          toDate: range.toDate,
          fx: fxRes.fx,
          pancakePosSnapshot: posSnapshot,
        });
        return { ok: true, overview, complianceNotice: MANAGEMENT_LEDGER_COMPLIANCE_NOTICE };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('finance:listEntries', (event, limit?: unknown) => {
    if (!assertTrustedFinanceSender(event)) return [];
    const n = typeof limit === 'number' && Number.isFinite(limit) ? limit : 50;
    return ledger.listJournalEntries(n);
  });

  ipcMain.handle('finance:postEntry', async (event, rawInput: unknown) => {
    if (!assertTrustedFinanceSender(event)) {
      return { ok: false, error: 'Finance IPC sender không hợp lệ' };
    }
    const authErr = requireAuthenticatedOwner();
    if (authErr) {
      return { ok: false, error: authErr };
    }
    if (!isSafePlainRecord(rawInput)) {
      return { ok: false, error: 'Dữ liệu bút toán không hợp lệ' };
    }
    // Renderer can ONLY submit manual entries — NEVER forge bank_reconciliation / ai_budget_rollup / crm_deal / reversal!
    if (rawInput.sourceType !== undefined && rawInput.sourceType !== 'manual') {
      return { ok: false, error: 'Kênh finance:postEntry chỉ chấp nhận bút toán thủ công (sourceType="manual")' };
    }
    if (rawInput.reversesEntryId !== undefined) {
      return { ok: false, error: 'Bút toán đảo bắt buộc dùng kênh finance:reverseEntry có xác nhận' };
    }
    if (!Array.isArray(rawInput.lines) || rawInput.lines.length < 2) {
      return { ok: false, error: 'Bút toán kép cần tối thiểu 2 dòng' };
    }
    for (const line of rawInput.lines) {
      if (!isSafePlainRecord(line)) {
        return { ok: false, error: 'Dòng bút toán không hợp lệ' };
      }
    }
    if (rawInput.fx !== undefined && rawInput.fx !== null && !isSafePlainRecord(rawInput.fx)) {
      return { ok: false, error: 'Nguồn tỷ giá FX không hợp lệ' };
    }

    try {
      // Enforces main-process native OS dialog confirmation (`confirmOwnerAction`) BEFORE posting!
      const entry = await ledger.postOwnerConfirmedEntry({
        entryDate: rawInput.entryDate as string,
        description: rawInput.description as string,
        sourceRef: typeof rawInput.sourceRef === 'string' ? rawInput.sourceRef : null,
        sourceMicroUsd:
          rawInput.sourceMicroUsd === undefined || rawInput.sourceMicroUsd === null
            ? null
            : (rawInput.sourceMicroUsd as number),
        fx: (rawInput.fx as FxRateProvenance | null | undefined) ?? null,
        lines: rawInput.lines as PostJournalEntryInput['lines'],
      });
      return { ok: true, entry };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('finance:reverseEntry', async (event, rawInput: unknown) => {
    if (!assertTrustedFinanceSender(event)) {
      return { ok: false, error: 'Finance IPC sender không hợp lệ' };
    }
    const authErr = requireAuthenticatedOwner();
    if (authErr) {
      return { ok: false, error: authErr };
    }
    if (!isSafePlainRecord(rawInput) || typeof rawInput.entryId !== 'string' || typeof rawInput.reason !== 'string') {
      return { ok: false, error: 'Thiếu entryId hoặc lý do đảo bút toán' };
    }
    try {
      const entry = await ledger.reverseJournalEntry(rawInput.entryId.trim(), {
        reason: rawInput.reason,
        entryDate: typeof rawInput.entryDate === 'string' ? rawInput.entryDate : undefined,
      });
      return { ok: true, entry };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('finance:importBankCsv', (event, rawInput: unknown) => {
    if (!assertTrustedFinanceSender(event)) {
      return { ok: false, error: 'Finance IPC sender không hợp lệ' };
    }
    const authErr = requireAuthenticatedOwner();
    if (authErr) {
      return { ok: false, error: authErr };
    }
    if (!isSafePlainRecord(rawInput) || typeof rawInput.rawCsv !== 'string' || typeof rawInput.bankAccount !== 'string') {
      return { ok: false, error: 'Thiếu nội dung CSV hoặc mã tài khoản ngân hàng' };
    }
    if (Buffer.byteLength(rawInput.rawCsv, 'utf8') > MAX_BANK_CSV_BYTES) {
      return { ok: false, error: `CSV vượt giới hạn ${MAX_BANK_CSV_BYTES} bytes` };
    }
    return ledger.importBankStatementCsv(rawInput.rawCsv, {
      bankAccount: rawInput.bankAccount,
    });
  });

  ipcMain.handle('finance:listBankTransactions', (event, limit?: unknown) => {
    if (!assertTrustedFinanceSender(event)) return [];
    const n = typeof limit === 'number' && Number.isFinite(limit) ? limit : 100;
    return ledger.listBankTransactions(n);
  });

  ipcMain.handle('finance:listReconciliationDrafts', (event, status?: unknown) => {
    if (!assertTrustedFinanceSender(event)) return [];
    if (status !== undefined && (typeof status !== 'string' || !VALID_DRAFT_STATUSES.has(status))) {
      return [];
    }
    return ledger.listReconciliationDrafts(status as 'draft' | 'confirmed' | 'rejected' | 'reversed' | undefined);
  });

  ipcMain.handle('finance:proposeReconciliation', (event, rawCandidates: unknown) => {
    if (!assertTrustedFinanceSender(event)) {
      return { ok: false, error: 'Finance IPC sender không hợp lệ' };
    }
    const authErr = requireAuthenticatedOwner();
    if (authErr) {
      return { ok: false, error: authErr };
    }
    if (!Array.isArray(rawCandidates) || rawCandidates.length > 500) {
      return { ok: false, error: 'Danh sách đơn đối chiếu phải là mảng tối đa 500 mục' };
    }
    const candidates: ExpectedOrderMatchCandidate[] = [];
    for (const item of rawCandidates) {
      if (!isSafePlainRecord(item)) {
        return { ok: false, error: 'Mục đối chiếu không hợp lệ' };
      }
      if (typeof item.orderRef === 'string' && typeof item.expectedAmountVnd === 'number') {
        candidates.push({
          orderRef: item.orderRef.trim(),
          expectedAmountVnd: item.expectedAmountVnd,
          productSku: typeof item.productSku === 'string' ? item.productSku.trim() : null,
          cogsVnd: typeof item.cogsVnd === 'number' ? item.cogsVnd : undefined,
        });
      }
    }
    const drafts = ledger.proposeReconciliationDrafts(candidates);
    return { ok: true, drafts };
  });

  ipcMain.handle('finance:confirmReconciliation', async (event, rawInput: unknown) => {
    if (!assertTrustedFinanceSender(event)) {
      return { ok: false, error: 'Finance IPC sender không hợp lệ' };
    }
    const authErr = requireAuthenticatedOwner();
    if (authErr) {
      return { ok: false, error: authErr };
    }
    if (!isSafePlainRecord(rawInput) || typeof rawInput.draftId !== 'string' || typeof rawInput.approve !== 'boolean') {
      return { ok: false, error: 'Tham số xác nhận đối chiếu không hợp lệ' };
    }
    if (
      rawInput.productSku !== undefined &&
      rawInput.productSku !== null &&
      typeof rawInput.productSku !== 'string'
    ) {
      return { ok: false, error: 'productSku phải là chuỗi hoặc null' };
    }
    if (
      rawInput.cogsVnd !== undefined &&
      (typeof rawInput.cogsVnd !== 'number' || !Number.isSafeInteger(rawInput.cogsVnd) || rawInput.cogsVnd < 0)
    ) {
      return { ok: false, error: 'cogsVnd phải là số nguyên không âm' };
    }
    try {
      const productSku =
        rawInput.productSku === undefined
          ? undefined
          : rawInput.productSku === null
            ? null
            : rawInput.productSku.trim() || null;
      const result = await ledger.confirmReconciliationDraft(rawInput.draftId.trim(), {
        approve: rawInput.approve,
        productSku,
        cogsVnd: rawInput.cogsVnd,
      });
      return { ok: true, ...result };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('finance:verifyIntegrity', (event) => {
    if (!assertTrustedFinanceSender(event)) {
      return { ok: false, entryCount: 0, unbalancedEntryIds: [], brokenChainEntryIds: [] };
    }
    return ledger.verifyLedgerIntegrity();
  });

  ipcMain.handle('finance:listEvents', (event, rawInput?: { limit?: number; topic?: DepartmentEventTopic }) => {
    if (!assertTrustedFinanceSender(event)) return [];
    const safe = isSafePlainRecord(rawInput) ? rawInput : undefined;
    const limit = safe && typeof safe.limit === 'number' && Number.isFinite(safe.limit) ? safe.limit : 30;
    const topic =
      safe && typeof safe.topic === 'string' && VALID_TOPICS.has(safe.topic)
        ? (safe.topic as DepartmentEventTopic)
        : undefined;
    return eventBus.listRecent(limit, topic);
  });

  ipcMain.handle(
    'finance:commandCenterSnapshot',
    async (event, rawInput?: { fromDate?: string; toDate?: string; fx?: FxRateProvenance }) => {
      if (!assertTrustedFinanceSender(event)) {
        return { ok: false, error: 'Finance IPC sender không hợp lệ' };
      }
      const range = resolveDateRange(rawInput);
      if (!range.ok) return { ok: false, error: range.error };
      const fxRes = resolveFxOrDefault(isSafePlainRecord(rawInput) ? rawInput.fx : undefined);
      if (!fxRes.ok) return { ok: false, error: fxRes.error };

      try {
        const posSnapshot = deps.getLatestPancakePosSnapshot
          ? await deps.getLatestPancakePosSnapshot().catch(() => null)
          : null;
        const unitEconomics = ledger.computeTrueUnitEconomics({
          fromDate: range.fromDate,
          toDate: range.toDate,
          fx: fxRes.fx,
          pancakePosSnapshot: posSnapshot,
        });
        const pendingApprovals = deps.getPendingApprovals ? deps.getPendingApprovals() : [];
        const inDoubtGrants = deps.getInDoubtGrants ? deps.getInDoubtGrants() : [];
        const fallbackAlerts = deps.getActionGateAlertCounts ? deps.getActionGateAlertCounts() : null;
        const pendingApprovalCount = deps.getPendingApprovalCount
          ? deps.getPendingApprovalCount()
          : deps.getPendingApprovals
            ? pendingApprovals.length
            : (fallbackAlerts?.pendingApprovalCount ?? 0);
        const inDoubtGrantCount = deps.getInDoubtGrantCount
          ? deps.getInDoubtGrantCount()
          : deps.getInDoubtGrants
            ? inDoubtGrants.length
            : (fallbackAlerts?.inDoubtGrantCount ?? 0);
        const pendingReconciliationDraftCount = ledger.countReconciliationDrafts('draft');
        const recentEvents = eventBus.listRecent(20);
        // Perform fresh SHA-256 hash-chain + double-entry balance verification (never trust stale cache).
        const ledgerIntegrityOk = ledger.verifyLedgerIntegrity().ok;

        const snapshot: FounderCommandCenterSnapshot = {
          generatedAt: new Date().toISOString(),
          unitEconomics,
          pendingApprovalCount,
          inDoubtGrantCount,
          pendingReconciliationDraftCount,
          pendingApprovals,
          inDoubtGrants,
          recentEvents,
          savedWorkflowCount: deps.getSavedWorkflowCount(),
          ledgerIntegrityOk,
          complianceNotice: MANAGEMENT_LEDGER_COMPLIANCE_NOTICE,
        };
        return { ok: true, snapshot };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}
