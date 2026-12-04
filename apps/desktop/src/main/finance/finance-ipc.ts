/**
 * Phase 4 — Internal Management Ledger, Zero-PII Event Bus & Founder Command Center IPC Registration.
 *
 * Security invariants (fail-closed):
 *  - Every IPC handler verifies `isTrustedMarketingSender(event)` (top-level app origin only).
 *  - ZERO payment / money-transfer / bank-write IPC endpoints exist anywhere in this module.
 *  - `finance:postEntry` ALWAYS binds `approvedBy` from main-process owner identity (never trusts
 *    renderer-supplied `approvedBy`) and rejects `sourceType: 'reversal'` / `reversesEntryId`.
 *  - `finance:reverseEntry` & `finance:confirmReconciliation` enforce main-process Electron native
 *    dialog confirmation (`dialog.showMessageBox`) inside `ManagementLedger`.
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
  type FxRateProvenance,
  type PostJournalEntryInput,
} from '../../shared/finance-types';
import { isTrustedMarketingSender } from '../marketing/marketing-ipc';
import { sanitizeSingleLineForDialog } from '../work/unified-action-gate';
import type { DepartmentEventBus } from '../work/department-event-bus';
import type {
  ExpectedOrderMatchCandidate,
  FinanceOwnerConfirmationPresenter,
  FinanceOwnerConfirmationRequest,
  ManagementLedger,
} from './management-ledger';

export const DEFAULT_REFERENCE_FX_RATE_VND_PER_USD = 25_450;

const VALID_DRAFT_STATUSES = new Set(['draft', 'confirmed', 'rejected']);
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

function resolveFxOrDefault(rawFx: unknown, todayIso: string): { ok: true; fx: FxRateProvenance } | { ok: false; error: string } {
  if (rawFx === undefined || rawFx === null) {
    return {
      ok: true,
      fx: {
        fxRateVndPerUsd: DEFAULT_REFERENCE_FX_RATE_VND_PER_USD,
        fxRateSource: 'owner_default_reference',
        fxRateDate: todayIso,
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

/** Main-process-owned Electron native confirmation presenter for reversing entries & reconciliation drafts. */
export function createElectronFinanceConfirmationPresenter(
  getParentWindow: () => BrowserWindow | null,
  getOwnerId: () => string,
): FinanceOwnerConfirmationPresenter {
  return async (request: FinanceOwnerConfirmationRequest) => {
    const win = getParentWindow();
    const safeLines = request.detailLines
      .slice(0, 10)
      .map((line) => sanitizeSingleLineForDialog(line, 200));
    safeLines.push('Lưu ý: Sổ Quản Trị nội bộ — không thực hiện chuyển tiền hay thanh toán ra ngân hàng.');

    const dialogOpts = {
      type: (request.kind === 'reverse_entry' ? 'warning' : 'question') as 'warning' | 'question',
      buttons: ['Hủy', request.kind === 'reverse_entry' ? 'Xác nhận đảo bút toán' : 'Xác nhận ghi sổ'],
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
    return {
      approved: res.response === 1,
      reviewerId: getOwnerId() || 'desktop-owner',
    };
  };
}

export interface RegisterFinanceIpcDeps {
  ledger: ManagementLedger;
  eventBus: DepartmentEventBus;
  getOwnerId: () => string;
  getActionGateAlertCounts: () => { pendingApprovalCount: number; inDoubtGrantCount: number };
  getSavedWorkflowCount: () => number;
  getLatestPancakePosSnapshot?: () => Promise<Pick<AdsPancakePosSnapshot, 'deliveredRevenueVnd' | 'totalCogsVnd'> | null>;
}

export function registerFinanceIpc(deps: RegisterFinanceIpcDeps): void {
  const { ledger, eventBus } = deps;

  ipcMain.handle(
    'finance:getOverview',
    async (event, rawInput?: { fromDate?: string; toDate?: string; fx?: FxRateProvenance }) => {
      if (!assertTrustedFinanceSender(event)) {
        return { ok: false, error: 'Finance IPC sender không hợp lệ' };
      }
      const range = resolveDateRange(rawInput);
      if (!range.ok) return { ok: false, error: range.error };
      const fxRes = resolveFxOrDefault(isSafePlainRecord(rawInput) ? rawInput.fx : undefined, range.toDate);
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

  ipcMain.handle('finance:postEntry', (event, rawInput: unknown) => {
    if (!assertTrustedFinanceSender(event)) {
      return { ok: false, error: 'Finance IPC sender không hợp lệ' };
    }
    if (!isSafePlainRecord(rawInput)) {
      return { ok: false, error: 'Dữ liệu bút toán không hợp lệ' };
    }
    if (rawInput.sourceType === 'reversal' || rawInput.reversesEntryId !== undefined) {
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
      // Main process owns identity binding — never trust renderer-supplied `approvedBy`!
      const entry = ledger.postJournalEntry({
        entryDate: rawInput.entryDate as string,
        description: rawInput.description as string,
        sourceType: (rawInput.sourceType as PostJournalEntryInput['sourceType']) ?? 'manual',
        sourceRef: typeof rawInput.sourceRef === 'string' ? rawInput.sourceRef : null,
        approvedBy: deps.getOwnerId() || 'desktop-owner',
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
    return ledger.listReconciliationDrafts(status as 'draft' | 'confirmed' | 'rejected' | undefined);
  });

  ipcMain.handle('finance:proposeReconciliation', (event, rawCandidates: unknown) => {
    if (!assertTrustedFinanceSender(event)) {
      return { ok: false, error: 'Finance IPC sender không hợp lệ' };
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
    if (!isSafePlainRecord(rawInput) || typeof rawInput.draftId !== 'string' || typeof rawInput.approve !== 'boolean') {
      return { ok: false, error: 'Tham số xác nhận đối chiếu không hợp lệ' };
    }
    try {
      const result = await ledger.confirmReconciliationDraft(rawInput.draftId.trim(), {
        approve: rawInput.approve,
        productSku: typeof rawInput.productSku === 'string' ? rawInput.productSku.trim() : null,
        cogsVnd: typeof rawInput.cogsVnd === 'number' ? rawInput.cogsVnd : undefined,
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
    const limit = rawInput && typeof rawInput.limit === 'number' && Number.isFinite(rawInput.limit) ? rawInput.limit : 30;
    const topic =
      rawInput && typeof rawInput.topic === 'string' && VALID_TOPICS.has(rawInput.topic)
        ? (rawInput.topic as DepartmentEventTopic)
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
      const fxRes = resolveFxOrDefault(isSafePlainRecord(rawInput) ? rawInput.fx : undefined, range.toDate);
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
        const alerts = deps.getActionGateAlertCounts();
        const pendingReconciliationDraftCount = ledger.listReconciliationDrafts('draft').length;
        const recentEvents = eventBus.listRecent(20);
        const integrity = ledger.verifyLedgerIntegrity();

        const snapshot: FounderCommandCenterSnapshot = {
          generatedAt: new Date().toISOString(),
          unitEconomics,
          pendingApprovalCount: alerts.pendingApprovalCount,
          inDoubtGrantCount: alerts.inDoubtGrantCount,
          pendingReconciliationDraftCount,
          recentEvents,
          savedWorkflowCount: deps.getSavedWorkflowCount(),
          ledgerIntegrityOk: integrity.ok,
          complianceNotice: MANAGEMENT_LEDGER_COMPLIANCE_NOTICE,
        };
        return { ok: true, snapshot };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}
