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
  sanitizeWorkflowDefinition,
  serializeWorkflowJson,
  validateWorkflowDefinition,
  type WorkflowDefinition,
} from '../../shared/workflow-types';
import { isTrustedMarketingSender } from '../marketing/marketing-ipc';
import {
  sanitizeSingleLineForDialog,
  type MainProcessConfirmationPresenter,
  type MainProcessConfirmationSummary,
  type MainProcessReconcilePresenter,
  type MainProcessReconcileSummary,
  type UnifiedActionGate,
} from './unified-action-gate';
import type { WorkflowEngine } from './workflow-engine';

const WORKFLOW_MAX_TRIGGER_PAYLOAD_BYTES = 32 * 1024;
const WORKFLOW_MAX_TRIGGER_DEPTH = 8;
const WORKFLOW_MAX_TRIGGER_KEYS = 200;
const FORBIDDEN_TRIGGER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertTrustedWorkflowSender(event: IpcMainInvokeEvent): boolean {
  return isTrustedMarketingSender(event);
}

const WORKFLOW_MAX_SAVE_DEPTH = 12;
const WORKFLOW_MAX_SAVE_ITEMS = 3_000;

/** Fast identity-tracking walk rejecting shared-reference DAG bombs / cycles BEFORE `JSON.stringify` (G2 R3 N-2). */
function isSafeBoundedJsonTree(value: unknown, maxDepth: number, maxItems: number): boolean {
  const seen = new WeakSet<object>();
  let totalItems = 0;
  const visit = (node: unknown, depth: number): boolean => {
    if (depth > maxDepth) return false;
    if (node === null || node === undefined || typeof node === 'string' || typeof node === 'boolean') return true;
    if (typeof node === 'number') return Number.isFinite(node);
    if (Array.isArray(node)) {
      if (seen.has(node)) return false;
      seen.add(node);
      totalItems += node.length;
      if (totalItems > maxItems) return false;
      for (const item of node) {
        if (!visit(item, depth + 1)) return false;
      }
      return true;
    }
    if (typeof node === 'object') {
      if (seen.has(node)) return false;
      seen.add(node);
      const p = Object.getPrototypeOf(node);
      if (p !== Object.prototype && p !== null) return false;
      const keys = Object.keys(node as Record<string, unknown>);
      totalItems += keys.length;
      if (totalItems > maxItems) return false;
      for (const k of keys) {
        if (FORBIDDEN_TRIGGER_KEYS.has(k)) return false;
        if (!visit((node as Record<string, unknown>)[k], depth + 1)) return false;
      }
      return true;
    }
    return false;
  };
  return visit(value, 0);
}

/**
 * Recursive fail-closed validation for untrusted renderer IPC `triggerPayload` (G2 R2 P2-1):
 *  - Rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 *  - Rejects shared-reference DAG bombs (`Array(200).fill(x)` × N) & circular graphs via `WeakSet`
 *  - Rejects non-finite numbers, symbols, functions, non-plain class instances
 *  - Caps nesting depth (`<= 8`) and total object keys + array elements (`<= 200`)
 */
export function isSafeTriggerPayloadRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const seen = new WeakSet<object>();
  const state = { totalItems: 0 };
  const visit = (node: unknown, depth: number): boolean => {
    if (depth > WORKFLOW_MAX_TRIGGER_DEPTH) return false;
    if (node === null || (depth > 0 && node === undefined) || typeof node === 'string' || typeof node === 'boolean') {
      return true;
    }
    if (typeof node === 'number') return Number.isFinite(node);
    if (Array.isArray(node)) {
      if (seen.has(node)) return false;
      seen.add(node);
      state.totalItems += node.length;
      if (state.totalItems > WORKFLOW_MAX_TRIGGER_KEYS) return false;
      for (const item of node) {
        if (!visit(item, depth + 1)) return false;
      }
      return true;
    }
    if (typeof node === 'object') {
      if (seen.has(node)) return false;
      seen.add(node);
      const p = Object.getPrototypeOf(node);
      if (p !== Object.prototype && p !== null) return false;
      const keys = Object.keys(node as Record<string, unknown>);
      state.totalItems += keys.length;
      if (state.totalItems > WORKFLOW_MAX_TRIGGER_KEYS) return false;
      for (const k of keys) {
        if (FORBIDDEN_TRIGGER_KEYS.has(k)) return false;
        if (!visit((node as Record<string, unknown>)[k], depth + 1)) return false;
      }
      return true;
    }
    return false;
  };
  return visit(value, 0);
}

/** Create a main-process-owned Electron native confirmation dialog presenter (P1-1, fail-closed on unauthenticated owner). */
export function createElectronNativeConfirmationPresenter(
  getParentWindow: () => BrowserWindow | null,
  getOwnerId: () => string | null | undefined,
): MainProcessConfirmationPresenter {
  return async (summary: MainProcessConfirmationSummary) => {
    const ownerId = (getOwnerId() ?? '').trim();
    // Fail closed BEFORE opening any OS dialog when owner identity is unavailable (never fall back to synthetic id).
    if (!ownerId) {
      return {
        approved: false,
        reviewerId: '',
        note: 'owner_not_authenticated',
      };
    }
    const win = getParentWindow();
    const safeOrigin = summary.destinationOrigin
      ? sanitizeSingleLineForDialog(summary.destinationOrigin, 160)
      : '(Sandbox cục bộ — không gửi mạng ngoài)';
    const safeSensitivity = sanitizeSingleLineForDialog(String(summary.sensitivity), 64);
    const detailLines = [
      `Workflow: ${sanitizeSingleLineForDialog(summary.workflowId, 96)}`,
      `Connector: ${sanitizeSingleLineForDialog(summary.connector, 64)} (${sanitizeSingleLineForDialog(summary.action, 64)})`,
      `Đích mạng (Origin): ${safeOrigin}`,
      `Độ nhạy dữ liệu: ${safeSensitivity}`,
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
    // Re-verify owner identity AFTER native modal closes to eliminate sign-out/switch TOCTOU!
    const postOwnerId = (getOwnerId() ?? '').trim();
    if (!postOwnerId || postOwnerId !== ownerId) {
      return {
        approved: false,
        reviewerId: '',
        note: 'owner_identity_changed_during_dialog',
      };
    }
    return {
      approved: res.response === 1,
      reviewerId: postOwnerId,
      note: res.response === 1 ? 'native_main_dialog_confirmed' : 'native_main_dialog_denied',
    };
  };
}

/** Create a main-process-owned Electron native dialog confirmer for `in_doubt` reconciliation (P1-1, P2 #3). */
export function createElectronReconcileConfirmer(
  getParentWindow: () => BrowserWindow | null,
  getOwnerId: () => string | null | undefined,
): MainProcessReconcilePresenter {
  return async (summary: MainProcessReconcileSummary) => {
    const ownerId = (getOwnerId() ?? '').trim();
    // Fail closed BEFORE opening any OS dialog when owner identity is unavailable!
    if (!ownerId) {
      return false;
    }
    const win = getParentWindow();
    const cleanMarker = sanitizeSingleLineForDialog(summary.reconciliationMarker, 200);
    const safeOrigin = summary.destinationOrigin
      ? sanitizeSingleLineForDialog(summary.destinationOrigin, 160)
      : '(Sandbox cục bộ)';
    const detailLines = [
      `Grant: ${sanitizeSingleLineForDialog(summary.grantId, 80)}`,
      `Workflow: ${sanitizeSingleLineForDialog(summary.workflowId, 96)}`,
      `Connector: ${sanitizeSingleLineForDialog(summary.connector, 64)} (${sanitizeSingleLineForDialog(summary.action, 64)})`,
      `Đích mạng: ${safeOrigin}`,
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
    const postOwnerId = (getOwnerId() ?? '').trim();
    if (!postOwnerId || postOwnerId !== ownerId) {
      return false;
    }
    return res.response === 1;
  };
}

export interface RegisterWorkflowIpcOptions {
  /** Required fail-closed owner identity getter (G1 P2-D). */
  getOwnerId: () => string | null | undefined;
  /** Required active workspace resolver for strict cross-workspace isolation (G1 P2-D). */
  resolveActiveWorkspaceId: () => string | null | undefined;
}

export function registerWorkflowIpc(
  engine: WorkflowEngine,
  actionGate: UnifiedActionGate,
  opts: RegisterWorkflowIpcOptions,
): void {
  const requireAuthenticatedOwner = (): string | null => {
    const ownerId = (opts.getOwnerId() ?? '').trim();
    return ownerId ? null : 'Chưa xác thực danh tính chủ sở hữu (owner_not_authenticated)';
  };
  const resolveWorkspaceFilter = (): string | null => {
    return opts.resolveActiveWorkspaceId()?.trim() || null;
  };
  const assertRunWorkspaceMatch = (runId: string): boolean => {
    const filterWs = resolveWorkspaceFilter();
    const runWs = engine.getRunWorkspaceId(runId);
    if (runWs === undefined) return false;
    return runWs === filterWs;
  };

  ipcMain.handle('workflow:listTemplates', (event) => {
    if (!assertTrustedWorkflowSender(event)) return [];
    return engine.listTemplates();
  });

  ipcMain.handle('workflow:listSaved', (event) => {
    if (!assertTrustedWorkflowSender(event)) return [];
    return engine.listSavedWorkflows();
  });

  ipcMain.handle('workflow:listPendingApprovals', (event) => {
    if (!assertTrustedWorkflowSender(event)) return [];
    const workspaceId = resolveWorkspaceFilter();
    return engine.listPendingApprovals({ workspaceId });
  });

  ipcMain.handle('workflow:getRun', (event, runId: unknown) => {
    if (!assertTrustedWorkflowSender(event)) return null;
    if (typeof runId !== 'string' || !runId.trim()) return null;
    const cleanRunId = runId.trim();
    if (!assertRunWorkspaceMatch(cleanRunId)) return null;
    return engine.getRunResult(cleanRunId);
  });

  ipcMain.handle('workflow:save', (event, rawDef: unknown) => {
    if (!assertTrustedWorkflowSender(event)) {
      return { ok: false, errors: ['Workflow IPC sender không hợp lệ'] };
    }
    const authErr = requireAuthenticatedOwner();
    if (authErr) {
      return { ok: false, errors: [authErr] };
    }
    // G2 R3 N-2: Reject shared-reference DAG bombs / cyclic structures in O(<=3000) BEFORE calling JSON.stringify!
    if (!isSafeBoundedJsonTree(rawDef, WORKFLOW_MAX_SAVE_DEPTH, WORKFLOW_MAX_SAVE_ITEMS)) {
      return { ok: false, errors: ['Định nghĩa workflow không hợp lệ (chặn tham chiếu lặp, prototype hoặc lồng quá sâu)'] };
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
    const validation = validateWorkflowDefinition(rawDef);
    if (!validation.ok) {
      return { ok: false, errors: validation.errors };
    }
    // G2 R2 P2-2 & P1-4: Renderer IPC saves ALWAYS force hostToolsEnabled=false and requireNativeConfirmation=true!
    const { workflow: safeDef, strippedHostToolsCount } = sanitizeWorkflowDefinition(
      rawDef as WorkflowDefinition,
      { forceDisableHostTools: true, forceRequireNativeConfirmation: true },
    );
    const savedRes = engine.saveWorkflow(safeDef);
    if (!savedRes.ok) return savedRes;
    return {
      ...savedRes,
      strippedHostToolsCount,
    };
  });

  ipcMain.handle('workflow:importJson', (event, rawJson: unknown) => {
    if (!assertTrustedWorkflowSender(event)) {
      return { ok: false, errors: ['Workflow IPC sender không hợp lệ'] };
    }
    const authErr = requireAuthenticatedOwner();
    if (authErr) {
      return { ok: false, errors: [authErr] };
    }
    if (typeof rawJson !== 'string' || !rawJson.trim()) {
      return { ok: false, errors: ['JSON trống'] };
    }
    if (Buffer.byteLength(rawJson, 'utf8') > WORKFLOW_MAX_JSON_BYTES) {
      return { ok: false, errors: [`Workflow JSON vượt giới hạn ${WORKFLOW_MAX_JSON_BYTES} bytes`] };
    }
    const parsed = parseAndValidateWorkflowJson(rawJson);
    if (!parsed.ok) return { ok: false, errors: parsed.errors };
    const savedRes = engine.saveWorkflow(parsed.workflow);
    if (!savedRes.ok) return savedRes;
    return {
      ...savedRes,
      strippedHostToolsCount: parsed.strippedHostToolsCount,
    };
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
      const authErr = requireAuthenticatedOwner();
      if (authErr) {
        return { ok: false, error: authErr };
      }
      if (!input || typeof input.workflowId !== 'string' || !input.workflowId.trim()) {
        return { ok: false, error: 'Thiếu workflowId' };
      }
      let safePayload: Record<string, unknown> = {};
      if (input.triggerPayload !== undefined) {
        if (!isSafeTriggerPayloadRecord(input.triggerPayload)) {
          return { ok: false, error: 'triggerPayload không hợp lệ (chặn khóa prototype, kiểu dữ liệu lạ hoặc lồng quá sâu)' };
        }
        let payloadBytes = 0;
        try {
          payloadBytes = Buffer.byteLength(JSON.stringify(input.triggerPayload), 'utf8');
        } catch {
          return { ok: false, error: 'triggerPayload không thể serialize JSON' };
        }
        if (payloadBytes > WORKFLOW_MAX_TRIGGER_PAYLOAD_BYTES) {
          return {
            ok: false,
            error: `triggerPayload vượt giới hạn ${WORKFLOW_MAX_TRIGGER_PAYLOAD_BYTES} bytes`,
          };
        }
        safePayload = input.triggerPayload;
      }
      const cleanBusinessKey =
        typeof input.businessKey === 'string'
          ? sanitizeSingleLineForDialog(input.businessKey, 80) || undefined
          : undefined;
      try {
        // P2 #6 & G2: Renderer IPC runs ALWAYS start tainted=true and bind workspaceId strictly from main process!
        const result = await engine.runWorkflow({
          workflowId: input.workflowId.trim(),
          workspaceId: resolveWorkspaceFilter() ?? undefined,
          businessKey: cleanBusinessKey,
          triggerPayload: safePayload,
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
      const authErr = requireAuthenticatedOwner();
      if (authErr) {
        return { ok: false, error: authErr };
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
      const cleanRunId = input.runId.trim();
      if (!assertRunWorkspaceMatch(cleanRunId)) {
        return { ok: false, error: 'Lượt chạy workflow không thuộc workspace hiện hành' };
      }
      try {
        const result = await engine.resolveHumanApproval({
          runId: cleanRunId,
          nodeId: input.nodeId.trim(),
          expectedGraphDigest: input.expectedGraphDigest.trim(),
          expectedArtifactDigest: input.expectedArtifactDigest.trim(),
          approved: input.approved,
          reviewerNote:
            typeof input.reviewerNote === 'string'
              ? sanitizeSingleLineForDialog(input.reviewerNote, 240) || undefined
              : undefined,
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
    const authErr = requireAuthenticatedOwner();
    if (authErr) {
      return { ok: false, error: authErr };
    }
    if (typeof runId !== 'string' || !runId.trim()) {
      return { ok: false, error: 'Thiếu runId' };
    }
    const cleanRunId = runId.trim();
    if (!assertRunWorkspaceMatch(cleanRunId)) {
      return { ok: false, error: 'Lượt chạy workflow không thuộc workspace hiện hành' };
    }
    try {
      const cleanReason =
        typeof reason === 'string'
          ? sanitizeSingleLineForDialog(reason, 240) || 'cancelled_by_operator'
          : 'cancelled_by_operator';
      const result = engine.cancelWorkflowRun(cleanRunId, cleanReason);
      return { ok: true, result };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('workflow:listGrants', (event, workflowId?: unknown) => {
    if (!assertTrustedWorkflowSender(event)) return [];
    // P2 #10 & G2: Workspace-scoped SQL filter + HMAC stripped + secret/PII redacted!
    void actionGate;
    return engine.listPublicGrants({
      workflowId: typeof workflowId === 'string' && workflowId.trim() ? workflowId.trim() : undefined,
      workspaceId: resolveWorkspaceFilter(),
    });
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
      const authErr = requireAuthenticatedOwner();
      if (authErr) {
        return { ok: false, error: authErr };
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
        // P2 #3 & G1 P1-2: Closed-loop reconciliation transitions BOTH UnifiedActionGate AND owning WorkKernel step/run!
        const reconciled = await engine.reconcileInDoubtGrant({
          grantId: input.grantId.trim(),
          outcome: input.outcome,
          reconciliationMarker: input.reconciliationMarker,
          expectedWorkspaceId: resolveWorkspaceFilter(),
        });
        return { ok: true, grant: reconciled.grant, runResult: reconciled.runResult };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}
