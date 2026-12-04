/**
 * Workflow Studio & UnifiedActionGate IPC Registration (Phase 3a + 3b).
 *
 * Security invariants:
 *  - Every renderer payload is validated strictly inside main process (`validateWorkflowDefinition`,
 *    `parseAndValidateWorkflowJson`).
 *  - `workflow:approve` invokes `WorkflowEngine.resolveHumanApproval()`, which triggers the
 *    MAIN-PROCESS-OWNED native confirmation dialog (`dialog.showMessageBox`) displaying freshly
 *    recomputed `graphDigest` + `payloadDigest` + connector/spend limits BEFORE signing an HMAC grant.
 *  - HMAC signing key NEVER leaves main process.
 *
 * @module main/work/workflow-ipc
 */
import { BrowserWindow, dialog, ipcMain } from 'electron';
import {
  parseAndValidateWorkflowJson,
  serializeWorkflowJson,
  type WorkflowDefinition,
} from '../../shared/workflow-types';
import type {
  MainProcessConfirmationPresenter,
  MainProcessConfirmationSummary,
  UnifiedActionGate,
} from './unified-action-gate';
import type { WorkflowEngine } from './workflow-engine';

/** Create a main-process-owned Electron native confirmation dialog presenter (Claude R2 P2 #2). */
export function createElectronNativeConfirmationPresenter(
  getParentWindow: () => BrowserWindow | null,
  getOwnerId: () => string,
): MainProcessConfirmationPresenter {
  return async (summary: MainProcessConfirmationSummary) => {
    const win = getParentWindow();
    const detailLines = [
      `Workflow: ${summary.workflowId}`,
      `Connector: ${summary.connector} (${summary.action})`,
      `Hạn mức tối đa: ${summary.limits.maxSpendVnd.toLocaleString('vi-VN')} VND | ${summary.limits.maxItems} mục | ${summary.limits.maxRecipients} người nhận`,
      `Hỗ trợ Idempotency Key: ${summary.supportsIdempotencyKey ? 'Có' : 'KHÔNG (lỗi giữa chừng sẽ vào in_doubt)'}`,
      `Graph SHA-256: ${summary.graphDigest.slice(0, 16)}…`,
      `Payload SHA-256: ${summary.payloadDigest.slice(0, 16)}…`,
    ];
    const dialogOpts = {
      type: 'question' as const,
      buttons: ['Từ chối', 'Xác nhận ký duyệt'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'Izzi UnifiedActionGate — Xác nhận hành động',
      message: `Phê duyệt bước "${summary.stepId}" (${summary.connector})?`,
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

export type MainProcessReconcileConfirmer = (input: {
  grantId: string;
  outcome: 'confirmed_applied' | 'confirmed_not_applied';
  reconciliationMarker: string;
}) => Promise<boolean>;

/** Create a main-process-owned Electron native dialog confirmer for `in_doubt` reconciliation. */
export function createElectronReconcileConfirmer(
  getParentWindow: () => BrowserWindow | null,
): MainProcessReconcileConfirmer {
  return async ({ grantId, outcome, reconciliationMarker }) => {
    const win = getParentWindow();
    const dialogOpts = {
      type: 'warning' as const,
      buttons: ['Hủy', 'Xác nhận đối chiếu'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'Izzi UnifiedActionGate — Đối chiếu trạng thái in_doubt',
      message: `Xác nhận đối chiếu thủ công grant "${grantId}"?`,
      detail: [
        `Kết luận: ${outcome === 'confirmed_applied' ? 'Đã áp dụng ngoài hệ thống (committed)' : 'Chưa áp dụng ngoài hệ thống (hoàn hạn mức 24h)'}`,
        `Mã đối chiếu: ${reconciliationMarker}`,
        'Thao tác này chỉ thực hiện sau khi chủ doanh nghiệp đã kiểm tra trực tiếp hệ thống đích.',
      ].join('\n'),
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
  confirmReconcile?: MainProcessReconcileConfirmer,
): void {
  ipcMain.handle('workflow:listTemplates', () => {
    return engine.listTemplates();
  });

  ipcMain.handle('workflow:listSaved', () => {
    return engine.listSavedWorkflows();
  });

  ipcMain.handle('workflow:save', (_event, rawDef: unknown) => {
    return engine.saveWorkflow(rawDef as WorkflowDefinition);
  });

  ipcMain.handle('workflow:importJson', (_event, rawJson: unknown) => {
    const parsed = parseAndValidateWorkflowJson(typeof rawJson === 'string' ? rawJson : '');
    if (!parsed.ok) return { ok: false, errors: parsed.errors };
    return engine.saveWorkflow(parsed.workflow);
  });

  ipcMain.handle('workflow:exportJson', (_event, workflowId: unknown) => {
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
      _event,
      input: { workflowId?: string; triggerPayload?: Record<string, unknown>; triggerTainted?: boolean },
    ) => {
      if (!input || typeof input.workflowId !== 'string' || !input.workflowId.trim()) {
        return { ok: false, error: 'Thiếu workflowId' };
      }
      try {
        const result = await engine.runWorkflow({
          workflowId: input.workflowId.trim(),
          triggerPayload:
            input.triggerPayload && typeof input.triggerPayload === 'object' && !Array.isArray(input.triggerPayload)
              ? input.triggerPayload
              : {},
          triggerTainted: Boolean(input.triggerTainted),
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
      _event,
      input: {
        runId?: string;
        nodeId?: string;
        expectedGraphDigest?: string;
        expectedArtifactDigest?: string;
        approved?: boolean;
        reviewerNote?: string;
      },
    ) => {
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

  ipcMain.handle('workflow:cancelRun', (_event, runId: unknown, reason?: unknown) => {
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

  ipcMain.handle('workflow:listGrants', (_event, workflowId?: unknown) => {
    return actionGate.listGrants(typeof workflowId === 'string' && workflowId.trim() ? workflowId.trim() : undefined);
  });

  ipcMain.handle(
    'workflow:reconcileInDoubt',
    async (
      _event,
      input: {
        grantId?: string;
        outcome?: 'confirmed_applied' | 'confirmed_not_applied';
        reconciliationMarker?: string;
      },
    ) => {
      if (
        !input ||
        typeof input.grantId !== 'string' ||
        (input.outcome !== 'confirmed_applied' && input.outcome !== 'confirmed_not_applied') ||
        typeof input.reconciliationMarker !== 'string' ||
        !input.reconciliationMarker.trim()
      ) {
        return { ok: false, error: 'Tham số đối chiếu in_doubt không hợp lệ' };
      }
      if (!confirmReconcile) {
        return { ok: false, error: 'Thiếu hộp thoại xác nhận gốc của main process để đối chiếu in_doubt' };
      }
      const grantId = input.grantId.trim();
      const reconciliationMarker = input.reconciliationMarker.trim();
      const confirmed = await confirmReconcile({
        grantId,
        outcome: input.outcome,
        reconciliationMarker,
      });
      if (!confirmed) {
        return { ok: false, error: 'Chủ doanh nghiệp từ chối xác nhận đối chiếu in_doubt' };
      }
      try {
        const grant = actionGate.reconcileInDoubt(grantId, {
          outcome: input.outcome,
          reconciliationMarker,
          ownerConfirmed: true,
        });
        return { ok: true, grant };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}
