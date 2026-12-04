/**
 * Workflow Studio & UnifiedActionGate IPC Registration (Phase 3a + 3b).
 *
 * Security invariants (fail-closed):
 *  - Every IPC handler verifies `isTrustedMarketingSender(event)` (`event.senderFrame` must
 *    be the trusted top-level app origin, rejecting iframes/untrusted pages — P2 #10).
 *  - `workflow:save` enforces `WORKFLOW_MAX_JSON_BYTES` (128 KB) before schema validation (P2 #7).
 *  - `workflow:run` marks renderer IPC trigger payloads tainted by default (`triggerTainted: true` — P2 #6).
 *  - `workflow:listGrants` strips `hmacSignature` via `listPublicGrants()` (P2 #10).
 *  - Native confirmation dialogs show `destinationOrigin`, `sensitivity`, `payloadPreview`,
 *    and verified grant facts (P1-1, P2 #3); HMAC secret NEVER leaves main process.
 *
 * @module main/work/workflow-ipc
 */
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import {
  WORKFLOW_MAX_JSON_BYTES,
  parseAndValidateWorkflowJson,
  serializeWorkflowJson,
  type WorkflowDefinition,
} from '../../shared/workflow-types';
import { isTrustedMarketingSender } from '../marketing/marketing-ipc';
import {
  sanitizeSingleLineForDialog,
  toPublicGrantRecord,
  type MainProcessConfirmationPresenter,
  type MainProcessConfirmationSummary,
  type MainProcessReconcilePresenter,
  type MainProcessReconcileSummary,
  type UnifiedActionGate,
} from './unified-action-gate';
import type { WorkflowEngine } from './workflow-engine';

function assertTrustedWorkflowSender(event: IpcMainInvokeEvent): boolean {
  return isTrustedMarketingSender(event);
}

/** Create a main-process-owned Electron native confirmation dialog presenter (P1-1). */
export function createElectronNativeConfirmationPresenter(
  getParentWindow: () => BrowserWindow | null,
  getOwnerId: () => string,
): MainProcessConfirmationPresenter {
  return async (summary: MainProcessConfirmationSummary) => {
    const win = getParentWindow();
    const detailLines = [
      `Workflow: ${sanitizeSingleLineForDialog(summary.workflowId, 96)}`,
      `Connector: ${sanitizeSingleLineForDialog(summary.connector, 64)} (${sanitizeSingleLineForDialog(summary.action, 64)})`,
      `Đích mạng (Origin): ${summary.destinationOrigin ?? '(Sandbox cục bộ — không gửi mạng ngoài)'}`,
      `Độ nhạy dữ liệu: ${summary.sensitivity}`,
      `Hạn mức tối đa: ${summary.limits.maxSpendVnd.toLocaleString('vi-VN')} VND | ${summary.limits.maxItems} mục | ${summary.limits.maxRecipients} người nhận`,
      `Hỗ trợ Idempotency Key: ${summary.supportsIdempotencyKey ? 'Có' : 'KHÔNG (lỗi giữa chừng sẽ vào in_doubt)'}`,
      `Graph SHA-256: ${summary.graphDigest.slice(0, 16)}…`,
      `Payload SHA-256: ${summary.payloadDigest.slice(0, 16)}…`,
      `Xem trước Payload: ${(() => {
        const clean = sanitizeSingleLineForDialog(summary.payloadPreview, 240);
        return clean.length > 200 ? `${clean.slice(0, 200)}… (đã rút gọn)` : clean;
      })()}`,
    ];
    const dialogOpts = {
      type: 'question' as const,
      buttons: ['Từ chối', 'Xác nhận ký duyệt'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'Izzi UnifiedActionGate — Xác nhận hành động',
      message: `Phê duyệt bước "${sanitizeSingleLineForDialog(summary.stepId, 64)}" (${sanitizeSingleLineForDialog(summary.connector, 64)})?`,
      detail: detailLines.join('\n'),
    };
    const res = win
      ? await dialog.showMessageBox(win, dialogOpts)
      : await dialog.showMessageBox(dialogOpts);
    return {
      approved: res.response === 1,
      reviewerId: getOwnerId() || 'desktop-owner',
      note: res.response === 1 ? 'native_main_dialog_confirmed' : 'native_main_dialog_denied',
    };
  };
}

/** Create a main-process-owned Electron native dialog confirmer for `in_doubt` reconciliation (P2 #3). */
export function createElectronReconcileConfirmer(
  getParentWindow: () => BrowserWindow | null,
): MainProcessReconcilePresenter {
  return async (summary: MainProcessReconcileSummary) => {
    const win = getParentWindow();
    const cleanMarker = sanitizeSingleLineForDialog(summary.reconciliationMarker, 200);
    const detailLines = [
      `Grant: ${sanitizeSingleLineForDialog(summary.grantId, 80)}`,
      `Workflow: ${sanitizeSingleLineForDialog(summary.workflowId, 96)}`,
      `Connector: ${sanitizeSingleLineForDialog(summary.connector, 64)} (${sanitizeSingleLineForDialog(summary.action, 64)})`,
      `Đích mạng: ${summary.destinationOrigin ?? '(Sandbox cục bộ)'}`,
      `Hạn mức grant: ${summary.maxSpendVnd.toLocaleString('vi-VN')} VND | ${summary.maxItems} mục | ${summary.maxRecipients} người nhận`,
      `Lỗi gần nhất: ${sanitizeSingleLineForDialog(summary.lastError ?? '(không có)', 160)}`,
      `Kết luận: ${summary.outcome === 'confirmed_applied' ? 'Đã áp dụng ngoài hệ thống (committed)' : 'Chưa áp dụng ngoài hệ thống (hoàn hạn mức 24h)'}`,
      `Mã đối chiếu: ${cleanMarker}`,
      'Thao tác này chỉ thực hiện sau khi chủ doanh nghiệp đã kiểm tra trực tiếp hệ thống đích.',
    ];
    const dialogOpts = {
      type: 'warning' as const,
      buttons: ['Hủy', 'Xác nhận đối chiếu'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'Izzi UnifiedActionGate — Đối chiếu trạng thái in_doubt',
      message: `Xác nhận đối chiếu thủ công grant "${sanitizeSingleLineForDialog(summary.grantId, 64)}"?`,
      detail: detailLines.join('\n'),
    };
    const res = win
      ? await dialog.showMessageBox(win, dialogOpts)
      : await dialog.showMessageBox(dialogOpts);
    return res.response === 1;
  };
}

export function registerWorkflowIpc(
  engine: WorkflowEngine,
  actionGate: UnifiedActionGate,
): void {
  ipcMain.handle('workflow:listTemplates', (event) => {
    if (!assertTrustedWorkflowSender(event)) return [];
    return engine.listTemplates();
  });

  ipcMain.handle('workflow:listSaved', (event) => {
    if (!assertTrustedWorkflowSender(event)) return [];
    return engine.listSavedWorkflows();
  });

  ipcMain.handle('workflow:save', (event, rawDef: unknown) => {
    if (!assertTrustedWorkflowSender(event)) {
      return { ok: false, errors: ['Workflow IPC sender không hợp lệ'] };
    }
    // P2 #7: enforce byte-size ceiling before validating raw IPC object!
    let serializedBytes = 0;
    try {
      serializedBytes = Buffer.byteLength(JSON.stringify(rawDef ?? null), 'utf8');
    } catch {
      return { ok: false, errors: ['Định nghĩa workflow không thể serialize JSON'] };
    }
    if (serializedBytes > WORKFLOW_MAX_JSON_BYTES) {
      return { ok: false, errors: [`Định nghĩa workflow vượt giới hạn ${WORKFLOW_MAX_JSON_BYTES} bytes`] };
    }
    return engine.saveWorkflow(rawDef as WorkflowDefinition);
  });

  ipcMain.handle('workflow:importJson', (event, rawJson: unknown) => {
    if (!assertTrustedWorkflowSender(event)) {
      return { ok: false, errors: ['Workflow IPC sender không hợp lệ'] };
    }
    const parsed = parseAndValidateWorkflowJson(typeof rawJson === 'string' ? rawJson : '');
    if (!parsed.ok) return { ok: false, errors: parsed.errors };
    return engine.saveWorkflow(parsed.workflow);
  });

  ipcMain.handle('workflow:exportJson', (event, workflowId: unknown) => {
    if (!assertTrustedWorkflowSender(event)) {
      return { ok: false, error: 'Workflow IPC sender không hợp lệ' };
    }
    if (typeof workflowId !== 'string' || !workflowId.trim()) {
      return { ok: false, error: 'Thiếu workflowId' };
    }
    const wf = engine.getWorkflow(workflowId.trim());
    if (!wf) return { ok: false, error: 'Không tìm thấy workflow' };
    try {
      return { ok: true, json: serializeWorkflowJson(wf.definition), graphDigest: wf.graphDigest };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(
    'workflow:run',
    async (
      event,
      input: { workflowId?: string; triggerPayload?: Record<string, unknown>; businessKey?: string },
    ) => {
      if (!assertTrustedWorkflowSender(event)) {
        return { ok: false, error: 'Workflow IPC sender không hợp lệ' };
      }
      if (!input || typeof input.workflowId !== 'string' || !input.workflowId.trim()) {
        return { ok: false, error: 'Thiếu workflowId' };
      }
      try {
        // P2 #6: Renderer IPC runs ALWAYS start tainted=true (untrusted renderer/external input!).
        const result = await engine.runWorkflow({
          workflowId: input.workflowId.trim(),
          businessKey: typeof input.businessKey === 'string' ? input.businessKey.trim().slice(0, 80) : undefined,
          triggerPayload:
            input.triggerPayload && typeof input.triggerPayload === 'object' && !Array.isArray(input.triggerPayload)
              ? input.triggerPayload
              : {},
          triggerTainted: true,
        });
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    'workflow:resolveApproval',
    async (
      event,
      input: {
        runId?: string;
        nodeId?: string;
        expectedGraphDigest?: string;
        expectedArtifactDigest?: string;
        approved?: boolean;
        reviewerNote?: string;
      },
    ) => {
      if (!assertTrustedWorkflowSender(event)) {
        return { ok: false, error: 'Workflow IPC sender không hợp lệ' };
      }
      if (
        !input ||
        typeof input.runId !== 'string' ||
        typeof input.nodeId !== 'string' ||
        typeof input.expectedGraphDigest !== 'string' ||
        typeof input.expectedArtifactDigest !== 'string' ||
        typeof input.approved !== 'boolean'
      ) {
        return { ok: false, error: 'Tham số duyệt không hợp lệ' };
      }
      try {
        const result = await engine.resolveHumanApproval({
          runId: input.runId.trim(),
          nodeId: input.nodeId.trim(),
          expectedGraphDigest: input.expectedGraphDigest.trim(),
          expectedArtifactDigest: input.expectedArtifactDigest.trim(),
          approved: input.approved,
          reviewerNote: typeof input.reviewerNote === 'string' ? input.reviewerNote : undefined,
        });
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('workflow:cancelRun', (event, runId: unknown, reason?: unknown) => {
    if (!assertTrustedWorkflowSender(event)) {
      return { ok: false, error: 'Workflow IPC sender không hợp lệ' };
    }
    if (typeof runId !== 'string' || !runId.trim()) {
      return { ok: false, error: 'Thiếu runId' };
    }
    try {
      const result = engine.cancelWorkflowRun(
        runId.trim(),
        typeof reason === 'string' && reason.trim() ? reason.trim() : 'cancelled_by_operator',
      );
      return { ok: true, result };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('workflow:listGrants', (event, workflowId?: unknown) => {
    if (!assertTrustedWorkflowSender(event)) return [];
    // P2 #10: never expose raw main-process HMAC signatures to renderer!
    return actionGate.listPublicGrants(
      typeof workflowId === 'string' && workflowId.trim() ? workflowId.trim() : undefined,
    );
  });

  ipcMain.handle(
    'workflow:reconcileInDoubt',
    async (
      event,
      input: {
        grantId?: string;
        outcome?: 'confirmed_applied' | 'confirmed_not_applied';
        reconciliationMarker?: string;
      },
    ) => {
      if (!assertTrustedWorkflowSender(event)) {
        return { ok: false, error: 'Workflow IPC sender không hợp lệ' };
      }
      if (
        !input ||
        typeof input.grantId !== 'string' ||
        (input.outcome !== 'confirmed_applied' && input.outcome !== 'confirmed_not_applied') ||
        typeof input.reconciliationMarker !== 'string' ||
        !input.reconciliationMarker.trim()
      ) {
        return { ok: false, error: 'Tham số đối chiếu in_doubt không hợp lệ' };
      }
      try {
        // P2 #3: Main-process native confirmation is enforced inside `actionGate.reconcileInDoubt()` itself!
        const grant = await actionGate.reconcileInDoubt(input.grantId.trim(), {
          outcome: input.outcome,
          reconciliationMarker: input.reconciliationMarker,
        });
        return { ok: true, grant: toPublicGrantRecord(grant) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}
