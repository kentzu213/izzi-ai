import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockShowMessageBox, mockHandlers, mockIsTrustedSender } = vi.hoisted(() => ({
  mockShowMessageBox: vi.fn(async () => ({ response: 1 })),
  mockHandlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  mockIsTrustedSender: vi.fn(() => true),
}));

vi.mock('electron', () => ({
  dialog: {
    showMessageBox: mockShowMessageBox,
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      mockHandlers.set(channel, handler);
    },
  },
  BrowserWindow: class {},
}));

vi.mock('../marketing/marketing-ipc', () => ({
  isTrustedMarketingSender: mockIsTrustedSender,
}));

import {
  DEDICATED_WEBHOOK_CONNECTOR_ID,
  WORKFLOW_SCHEMA_VERSION,
  type WorkflowDefinition,
} from '../../shared/workflow-types';
import { BudgetLedger } from './budget-ledger';
import { DepartmentEventBus } from './department-event-bus';
import { UnifiedActionGate, type MainProcessConfirmationPresenter } from './unified-action-gate';
import { WorkKernel } from './work-kernel';
import { WorkDb, type WorkSqliteDatabase } from './work-sqlite';
import { WorkflowEngine } from './workflow-engine';
import {
  createElectronNativeConfirmationPresenter,
  createElectronReconcileConfirmer,
  registerWorkflowIpc,
} from './workflow-ipc';
import { ManagementLedger } from '../finance/management-ledger';
import {
  createElectronFinanceConfirmationPresenter,
  registerFinanceIpc,
} from '../finance/finance-ipc';

const approveOwner: MainProcessConfirmationPresenter = async () => ({
  approved: true,
  reviewerId: 'owner-real-1',
  note: 'approved',
});

function makeMemWorkDb(): { sqlite: DatabaseSync; db: WorkDb } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  return { sqlite, db: new WorkDb(sqlite as unknown as WorkSqliteDatabase) };
}

function makeApprovalWorkflow(id = 'wf-g1-restart'): WorkflowDefinition {
  return {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id,
    name: 'Quy trình duyệt gửi bản nháp',
    description: 'Kiểm thử bền vững qua khởi động lại',
    department: 'growth',
    version: 1,
    nodes: [
      { id: 't1', kind: 'trigger', label: 'Trigger', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
      {
        id: 'a1',
        kind: 'agent_step',
        label: 'Draft',
        position: { x: 200, y: 0 },
        config: {
          roleId: 'grower',
          tier: 'T1',
          promptTemplate: 'Soạn thảo',
          sensitivity: 'internal',
          hostToolsEnabled: false,
        },
      },
      {
        id: 'h1',
        kind: 'human_approval',
        label: 'Duyệt',
        position: { x: 400, y: 0 },
        config: {
          title: 'Duyệt bản nháp đăng bài',
          instructions: 'Kiểm tra kỹ trước khi ký duyệt',
          requireNativeConfirmation: true,
          maxSpendVnd: 0,
          maxItems: 1,
          maxRecipients: 0,
        },
      },
      {
        id: 'c1',
        kind: 'connector_action',
        label: 'Sandbox',
        position: { x: 600, y: 0 },
        config: {
          connector: 'social_draft_sandbox',
          action: 'social_draft_sandbox',
          supportsIdempotencyKey: true,
          captureToMyGraph: false,
          estimatedItems: 1,
        },
      },
    ],
    edges: [
      { id: 'e1', source: 't1', target: 'a1' },
      { id: 'e2', source: 'a1', target: 'h1' },
      { id: 'e3', source: 'h1', target: 'c1', sourceHandle: 'approved' },
    ],
  };
}

function makeWebhookFollowupWorkflow(id = 'wf-g1-indoubt'): WorkflowDefinition {
  return {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id,
    name: 'Webhook + Hậu kiểm',
    description: 'Kiểm thử đối chiếu in_doubt khép kín',
    department: 'ops',
    version: 1,
    nodes: [
      { id: 't1', kind: 'trigger', label: 'Trigger', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
      {
        id: 'h1',
        kind: 'human_approval',
        label: 'Duyệt Webhook',
        position: { x: 200, y: 0 },
        config: {
          title: 'Duyệt gọi webhook đối tác',
          instructions: 'Kiểm tra đích webhook',
          requireNativeConfirmation: true,
          maxSpendVnd: 50_000,
          maxItems: 1,
          maxRecipients: 0,
        },
      },
      {
        id: 'w1',
        kind: 'connector_action',
        label: 'Gọi Webhook',
        position: { x: 400, y: 0 },
        config: {
          connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
          action: 'webhook_post',
          endpointUrl: 'https://hooks.example.com/notify',
          supportsIdempotencyKey: false,
          captureToMyGraph: false,
          estimatedSpendVnd: 50_000,
          estimatedItems: 1,
        },
      },
      {
        id: 'after1',
        kind: 'agent_step',
        label: 'Tóm tắt sau webhook',
        position: { x: 600, y: 0 },
        config: {
          roleId: 'grower',
          tier: 'T0',
          promptTemplate: 'Ghi nhận hoàn tất',
          sensitivity: 'internal',
          hostToolsEnabled: false,
        },
      },
    ],
    edges: [
      { id: 'e1', source: 't1', target: 'h1' },
      { id: 'e2', source: 'h1', target: 'w1', sourceHandle: 'approved' },
      { id: 'e3', source: 'w1', target: 'after1' },
    ],
  };
}

describe('Slice G1 — P1-1 Fail-Closed Owner Identity, P1-2 Restart Approvals & in_doubt Closure, Finance Honesty', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    mockShowMessageBox.mockReset();
    mockShowMessageBox.mockResolvedValue({ response: 1 });
    mockHandlers.clear();
    mockIsTrustedSender.mockReturnValue(true);
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows SQLite WAL handle cleanup best-effort
      }
    }
  });

  it('P1-1: denies workflow confirmation & reconcile dialogs fail-closed when signed out (zero dialog call, zero desktop-owner fallback)', async () => {
    for (const badId of [null, undefined, '', '   ']) {
      const confirmPresenter = createElectronNativeConfirmationPresenter(() => null, () => badId);
      const res = await confirmPresenter({
        workflowId: 'wf-1',
        runId: 'run-1',
        stepId: 'c1',
        connector: 'social_draft_sandbox',
        action: 'social_draft_sandbox',
        destinationOrigin: 'https://hooks.example.com\nFAKE LINE',
        sensitivity: 'internal',
        payloadPreview: '{"ok":true}',
        graphDigest: 'a'.repeat(64),
        payloadDigest: 'b'.repeat(64),
        limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
        supportsIdempotencyKey: true,
      });
      expect(res.approved).toBe(false);
      expect(res.reviewerId).toBe('');
      expect(res.note).toBe('owner_not_authenticated');

      const reconcilePresenter = createElectronReconcileConfirmer(() => null, () => badId);
      const ok = await reconcilePresenter({
        grantId: 'uag-1',
        workflowId: 'wf-1',
        connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
        action: 'webhook_post',
        destinationOrigin: 'https://hooks.example.com\nINJECTED',
        maxSpendVnd: 50_000,
        maxItems: 1,
        maxRecipients: 0,
        lastError: 'timeout',
        outcome: 'confirmed_applied',
        reconciliationMarker: 'REF-1',
      });
      expect(ok).toBe(false);
    }
    // Dialog MUST NEVER open when owner is unauthenticated!
    expect(mockShowMessageBox).not.toHaveBeenCalled();

    // Authenticated owner sanitizes multiline destinationOrigin & sensitivity cleanly
    const authPresenter = createElectronNativeConfirmationPresenter(() => null, () => 'owner-nghia-77');
    const authRes = await authPresenter({
      workflowId: 'wf-1',
      runId: 'run-1',
      stepId: 'c1',
      connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
      action: 'webhook_post',
      destinationOrigin: 'https://hooks.example.com\r\n\u202eSPOOFED: click yes',
      sensitivity: 'internal',
      payloadPreview: '{"ok":true}',
      graphDigest: 'a'.repeat(64),
      payloadDigest: 'b'.repeat(64),
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
      supportsIdempotencyKey: false,
    });
    expect(authRes.approved).toBe(true);
    expect(authRes.reviewerId).toBe('owner-nghia-77');
    const dialogArg = (mockShowMessageBox.mock.calls[0] as unknown[])[0] as { detail: string };
    expect(dialogArg.detail).not.toContain('\r');
    expect(dialogArg.detail).not.toContain('\u202e');
    expect(dialogArg.detail).toContain('Đích mạng (Origin): https://hooks.example.com SPOOFED: click yes');

    // Post-dialog TOCTOU guard: owner signs out/switches while modal is open -> deny cleanly!
    let liveOwner: string | null = 'owner-A';
    mockShowMessageBox.mockImplementationOnce(async () => {
      liveOwner = 'owner-B';
      return { response: 1 };
    });
    const toctouPresenter = createElectronNativeConfirmationPresenter(() => null, () => liveOwner);
    const toctouRes = await toctouPresenter({
      workflowId: 'wf-1',
      runId: 'run-1',
      stepId: 'c1',
      connector: 'social_draft_sandbox',
      action: 'social_draft_sandbox',
      destinationOrigin: null,
      sensitivity: 'internal',
      payloadPreview: '{"ok":true}',
      graphDigest: 'a'.repeat(64),
      payloadDigest: 'b'.repeat(64),
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
      supportsIdempotencyKey: true,
    });
    expect(toctouRes.approved).toBe(false);
    expect(toctouRes.note).toBe('owner_identity_changed_during_dialog');

    // Reconcile confirmer post-dialog TOCTOU guard: owner switches while modal is open -> returns false!
    let recOwner: string | null = 'owner-A';
    mockShowMessageBox.mockImplementationOnce(async () => {
      recOwner = 'owner-B';
      return { response: 1 };
    });
    const recToctou = createElectronReconcileConfirmer(() => null, () => recOwner);
    expect(
      await recToctou({
        grantId: 'uag-toctou',
        workflowId: 'wf-1',
        connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
        action: 'webhook_post',
        destinationOrigin: 'https://hooks.example.com',
        maxSpendVnd: 10_000,
        maxItems: 1,
        maxRecipients: 0,
        lastError: 'timeout',
        outcome: 'confirmed_applied',
        reconciliationMarker: 'REF-T',
      }),
    ).toBe(false);

    // G1 P2-1: Finance native confirmation presenter signed-out denial, TOCTOU denial, and detailLines/length fail-closed checks!
    const callsBeforeFin = mockShowMessageBox.mock.calls.length;
    for (const badId of [null, undefined, '', '   ']) {
      const finSignedOut = createElectronFinanceConfirmationPresenter(() => null, () => badId);
      const r = await finSignedOut({ kind: 'post_entry', title: 'Test', detailLines: ['Line 1'] });
      expect(r).toEqual({ approved: false, reviewerId: '' });
    }
    // Over-limit detailLines (>28) & over-limit single line (>320 chars) fail closed BEFORE opening OS dialog!
    const finAuth = createElectronFinanceConfirmationPresenter(() => null, () => 'owner-fin-1');
    const tooManyLines = await finAuth({
      kind: 'post_entry',
      title: 'Too many',
      detailLines: Array.from({ length: 29 }, (_, i) => `Line ${i}`),
    });
    expect(tooManyLines).toEqual({ approved: false, reviewerId: '' });
    const tooLongLine = await finAuth({
      kind: 'reverse_entry',
      title: 'Too long',
      detailLines: ['x'.repeat(321)],
    });
    expect(tooLongLine).toEqual({ approved: false, reviewerId: '' });
    expect(mockShowMessageBox.mock.calls.length).toBe(callsBeforeFin);

    // Finance presenter post-dialog TOCTOU guard: owner signs out/switches while modal is open -> denied!
    let finLiveOwner: string | null = 'owner-fin-A';
    mockShowMessageBox.mockImplementationOnce(async () => {
      finLiveOwner = null;
      return { response: 1 };
    });
    const finToctou = createElectronFinanceConfirmationPresenter(() => null, () => finLiveOwner);
    expect(
      await finToctou({ kind: 'confirm_reconciliation', title: 'Confirm', detailLines: ['Detail'] }),
    ).toEqual({ approved: false, reviewerId: '' });

    // Structural guard: ZERO synthetic `'desktop-owner'` fallback literals in main index, workflow-ipc, finance-ipc, management-ledger!
    const rootMain = path.resolve(__dirname, '..');
    for (const rel of [
      'index.ts',
      'work/workflow-ipc.ts',
      'finance/finance-ipc.ts',
      'finance/management-ledger.ts',
    ]) {
      const src = readFileSync(path.join(rootMain, rel), 'utf8');
      expect(src, `${rel} must not contain synthetic desktop-owner fallback`).not.toContain("'desktop-owner'");
      expect(src, `${rel} must not contain synthetic desktop-owner fallback`).not.toContain('"desktop-owner"');
    }
  });

  it('P1-1: rejects ManagementLedger.postOwnerConfirmedEntry with stripped-empty reviewerId and rejects mutating finance/workflow IPCs when signed out', async () => {
    const { db } = makeMemWorkDb();
    const bus = new DepartmentEventBus(db);
    const ledger = new ManagementLedger(db, {
      confirmOwnerAction: async () => ({ approved: true, reviewerId: '=+++' }),
      eventBus: bus,
    });

    await expect(
      ledger.postOwnerConfirmedEntry({
        entryDate: '2026-12-05',
        description: 'Kiểm thử danh tính rỗng sau lọc',
        lines: [
          { accountCode: 'cash_bank', debitVnd: 100_000, creditVnd: 0 },
          { accountCode: 'revenue_sales', debitVnd: 0, creditVnd: 100_000 },
        ],
      }),
    ).rejects.toThrow(/danh tính chủ doanh nghiệp/i);

    // Mutating finance IPCs fail closed when getOwnerId() returns null
    const currentOwner: string | null = null;
    const validLedger = new ManagementLedger(db, {
      confirmOwnerAction: async () => ({ approved: Boolean(currentOwner), reviewerId: currentOwner ?? '' }),
      eventBus: bus,
    });
    registerFinanceIpc({
      ledger: validLedger,
      eventBus: bus,
      getOwnerId: () => currentOwner,
      getSavedWorkflowCount: () => 0,
    });

    const postRes = (await mockHandlers.get('finance:postEntry')!({}, {
      entryDate: '2026-12-05',
      description: 'Test',
      lines: [
        { accountCode: 'cash_bank', debitVnd: 50_000, creditVnd: 0 },
        { accountCode: 'revenue_sales', debitVnd: 0, creditVnd: 50_000 },
      ],
    })) as { ok: boolean; error?: string };
    expect(postRes.ok).toBe(false);
    expect(postRes.error).toContain('owner_not_authenticated');

    const csvRes = (await mockHandlers.get('finance:importBankCsv')!({}, {
      bankAccount: 'VCB',
      rawCsv: 'Date,Description,Amount\n2026-12-05,DH-1,100000',
    })) as { ok: boolean; error?: string };
    expect(csvRes.ok).toBe(false);
    expect(csvRes.error).toContain('owner_not_authenticated');

    const confRes = (await mockHandlers.get('finance:confirmReconciliation')!({}, {
      draftId: 'rcd-fake',
      approve: false,
    })) as { ok: boolean; error?: string };
    expect(confRes.ok).toBe(false);
    expect(confRes.error).toContain('owner_not_authenticated');

    // Workflow resolveApproval & reconcileInDoubt IPCs also fail closed when signed out
    const kernel = new WorkKernel(db);
    const budget = new BudgetLedger(db);
    const gate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      confirmReconcileWithOwner: async () => true,
      killSwitchOptions: { env: {} },
    });
    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger: budget,
      actionGate: gate,
      executeAgentNode: async () => ({
        output: { ok: true },
        actualMicroUsd: 100,
        actualInputTokens: 10,
        actualOutputTokens: 10,
      }),
    });
    registerWorkflowIpc(engine, gate, {
      getOwnerId: () => currentOwner,
      resolveActiveWorkspaceId: () => null,
    });

    const wfApproveRes = (await mockHandlers.get('workflow:resolveApproval')!({}, {
      runId: 'r1',
      nodeId: 'h1',
      expectedGraphDigest: 'a'.repeat(64),
      expectedArtifactDigest: 'b'.repeat(64),
      approved: true,
    })) as { ok: boolean; error?: string };
    expect(wfApproveRes.ok).toBe(false);
    expect(wfApproveRes.error).toContain('owner_not_authenticated');

    const wfRecRes = (await mockHandlers.get('workflow:reconcileInDoubt')!({}, {
      grantId: 'uag-1',
      outcome: 'confirmed_applied',
      reconciliationMarker: 'M-1',
    })) as { ok: boolean; error?: string };
    expect(wfRecRes.ok).toBe(false);
    expect(wfRecRes.error).toContain('owner_not_authenticated');

    // Cross-kind cancel guard: cancelWorkflowRun MUST NOT cancel an orchestrator WorkKernel run!
    const orchRun = kernel.createRun({
      kind: 'orchestrator',
      goal: 'Keep running',
      steps: [{ id: 's1', roleId: 'orchestrator', kind: 'plan' }],
    });
    expect(() => engine.cancelWorkflowRun(orchRun.id, 'bad_cross_kind')).toThrow(/not found/i);
    expect(kernel.getRun(orchRun.id)?.status).toBe('pending');
  });

  it('P1-2: survives real file-backed SQLite restart via listPendingApprovals() + resolveHumanApproval(), enforces workspace isolation, redacts preview, and flags stale edited graphs', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'izzi-g1-restart-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'work.sqlite');
    const sharedHmac = randomBytes(32);

    // Boot 1: run workflow until it pauses at human_approval, then close SQLite completely
    const sqlite1 = new DatabaseSync(dbPath);
    sqlite1.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    const db1 = new WorkDb(sqlite1 as unknown as WorkSqliteDatabase);
    const kernel1 = new WorkKernel(db1);
    const budget1 = new BudgetLedger(db1);
    const gate1 = new UnifiedActionGate(db1, {
      hmacSecret: sharedHmac,
      confirmWithOwner: approveOwner,
      killSwitchOptions: { env: {} },
    });
    const engine1 = new WorkflowEngine({
      db: db1,
      kernel: kernel1,
      ledger: budget1,
      actionGate: gate1,
      executeAgentNode: async () => ({
        output: { draft: 'Liên hệ khách 0912345678 hoặc key sk-proj-1234567890abcdef1234567890' },
        actualMicroUsd: 250,
        actualInputTokens: 50,
        actualOutputTokens: 40,
      }),
    });

    const wf = makeApprovalWorkflow();
    expect(engine1.saveWorkflow(wf).ok).toBe(true);
    const paused = await engine1.runWorkflow({
      workflowId: wf.id,
      workspaceId: 'ws-alpha',
    });
    expect(paused.status).toBe('awaiting_approval');
    sqlite1.close();

    // Boot 2: fresh process opening the same file-backed SQLite DB **2 hours later (> 10 min maxWallMs!)**
    let boot2NowMs = Date.now() + 2 * 60 * 60 * 1_000;
    const sqlite2 = new DatabaseSync(dbPath);
    sqlite2.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    const db2 = new WorkDb(sqlite2 as unknown as WorkSqliteDatabase);
    const kernel2 = new WorkKernel(db2);
    const budget2 = new BudgetLedger(db2);
    const gate2 = new UnifiedActionGate(db2, {
      hmacSecret: sharedHmac,
      confirmWithOwner: approveOwner,
      killSwitchOptions: { env: {} },
    });
    const engine2 = new WorkflowEngine({
      db: db2,
      kernel: kernel2,
      ledger: budget2,
      actionGate: gate2,
      nowMs: () => boot2NowMs,
      executeAgentNode: async () => ({
        output: { draft: 'unused' },
        actualMicroUsd: 0,
        actualInputTokens: 0,
        actualOutputTokens: 0,
      }),
    });

    // Strict cross-workspace isolation + SQL filter BEFORE LIMIT (zero starvation by newer runs in other workspaces!)
    await engine2.runWorkflow({ workflowId: wf.id, workspaceId: 'ws-noise' });
    boot2NowMs += 1_000;
    await engine2.runWorkflow({ workflowId: wf.id, workspaceId: 'ws-noise' });
    boot2NowMs += 1_000;
    expect(engine2.listPendingApprovals({ workspaceId: 'ws-beta' })).toHaveLength(0);
    expect(engine2.listPendingApprovals({ workspaceId: null })).toHaveLength(0);

    const pendingAlpha = engine2.listPendingApprovals({ workspaceId: 'ws-alpha', limit: 1 });
    expect(pendingAlpha).toHaveLength(1);
    expect(engine2.countPendingApprovals({ workspaceId: 'ws-alpha' })).toBe(1);
    // G1 P2-2: Uncapped count exceeds list cap (`limit: 1` returns 1 while `countPendingApprovals` returns 2 in ws-noise!)
    expect(engine2.listPendingApprovals({ workspaceId: 'ws-noise', limit: 1 })).toHaveLength(1);
    expect(engine2.countPendingApprovals({ workspaceId: 'ws-noise' })).toBe(2);
    const item = pendingAlpha[0]!;
    expect(item.runId).toBe(paused.runId);
    expect(item.nodeId).toBe('h1');
    expect(item.graphStale).toBe(false);
    expect(item.workspaceId).toBe('ws-alpha');
    expect(item.expectedGraphDigest).toBe(paused.graphDigest);
    expect(item.expectedArtifactDigest).toBe(paused.pendingApproval?.artifactDigest);
    // Preview redacts secrets/PII!
    expect(item.artifactPreview).not.toContain('sk-proj-1234567890abcdef1234567890');
    expect(item.artifactPreview).not.toContain('0912345678');

    // G1 P1-A: Resolve cleanly 2 hours AFTER pause (> 10 min DEFAULT_WORK_MAX_WALL_MS) — must complete, NOT wall_clock_exceeded!
    const finished = await engine2.resolveHumanApproval({
      runId: item.runId,
      nodeId: item.nodeId,
      expectedGraphDigest: item.expectedGraphDigest,
      expectedArtifactDigest: item.expectedArtifactDigest,
      approved: true,
    });
    expect(finished.status).toBe('completed');
    expect(engine2.listPendingApprovals({ workspaceId: 'ws-alpha' })).toHaveLength(0);

    // Second run: edit workflow after pause -> listPendingApprovals() flags graphStale=true!
    const paused2 = await engine2.runWorkflow({ workflowId: wf.id, workspaceId: 'ws-alpha' });
    expect(paused2.status).toBe('awaiting_approval');
    const editedWf: WorkflowDefinition = {
      ...wf,
      nodes: wf.nodes.map((n) =>
        n.id === 'a1'
          ? { ...n, config: { ...(n.config as { roleId: string; tier: 'T1'; promptTemplate: string; sensitivity: 'internal'; hostToolsEnabled: false }), promptTemplate: 'Nội dung mới' } }
          : n,
      ),
    };
    expect(engine2.saveWorkflow(editedWf).ok).toBe(true);
    const staleList = engine2.listPendingApprovals({ workspaceId: 'ws-alpha' });
    expect(staleList).toHaveLength(1);
    expect(staleList[0]!.graphStale).toBe(true);

    sqlite2.close();
  }, 20_000);

  it('P2-7: closed-loop reconcileInDoubtGrant transitions ActionGate + WorkKernel + workflow_run_state cleanly for both confirmed_applied (with resume) and confirmed_not_applied, plus boot crash recovery sync', async () => {
    const { db } = makeMemWorkDb();
    const kernel = new WorkKernel(db);
    const budget = new BudgetLedger(db);
    const bus = new DepartmentEventBus(db);
    const gate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      confirmReconcileWithOwner: async () => true,
      enabledConnectorActions: [
        `${DEDICATED_WEBHOOK_CONNECTOR_ID}:webhook_post`,
        'social_draft_sandbox:social_draft_sandbox',
      ],
      killSwitchOptions: { env: {} },
    });

    let simNowMs = Date.parse('2026-12-05T08:00:00.000Z');
    let afterNodeRanCount = 0;
    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger: budget,
      actionGate: gate,
      eventBus: bus,
      nowMs: () => simNowMs,
      ssrfOptions: {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async () => {
          // Simulate uncertain 502 error AFTER request sent -> enters `in_doubt`!
          return { statusCode: 502, headers: {}, body: 'Bad Gateway' };
        },
      },
      executeAgentNode: async (inp) => {
        if (inp.node.id === 'after1') afterNodeRanCount += 1;
        return {
          output: { postWebhookSummary: 'done', predecessor: inp.context },
          actualMicroUsd: 100,
          actualInputTokens: 20,
          actualOutputTokens: 20,
        };
      },
    });

    const wf = makeWebhookFollowupWorkflow();
    expect(engine.saveWorkflow(wf).ok).toBe(true);

    // Case 1: confirmed_applied **2 hours later (> 10 min maxWallMs!)** -> commits grant atomically with kernel+trace, unblocks & runs `after1` to `completed`!
    const p1 = await engine.runWorkflow({ workflowId: wf.id, workspaceId: 'ws-ops' });
    expect(p1.status).toBe('awaiting_approval');
    const inDoubt1 = await engine.resolveHumanApproval({
      runId: p1.runId,
      nodeId: 'h1',
      expectedGraphDigest: p1.graphDigest,
      expectedArtifactDigest: p1.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(inDoubt1.status).toBe('in_doubt');
    expect(afterNodeRanCount).toBe(0);

    // G1 P2-A: If atomic callback throws inside reconcileInDoubt, grant rolls back to `in_doubt` cleanly (zero split-brain!)
    const listed1 = engine.listInDoubtGrants({ workspaceId: 'ws-ops' });
    expect(listed1).toHaveLength(1);
    expect(engine.countInDoubtGrants({ workspaceId: 'ws-ops' })).toBe(1);
    expect(engine.listInDoubtGrants({ workspaceId: 'ws-other' })).toHaveLength(0);
    await expect(
      gate.reconcileInDoubt(listed1[0]!.grantId, {
        outcome: 'confirmed_applied',
        reconciliationMarker: 'sim-crash-before-commit',
        nowMs: simNowMs,
        afterGrantUpdatedInTx: () => {
          throw new Error('simulated_tx_failure');
        },
      }),
    ).rejects.toThrow('simulated_tx_failure');
    expect(gate.getGrant(listed1[0]!.grantId)?.status).toBe('in_doubt');

    // Advance wall clock by +2 hours (> 10 min maxWallMs) before reconciling confirmed_applied!
    simNowMs += 2 * 60 * 60 * 1_000;
    const recApplied = await engine.reconcileInDoubtGrant({
      grantId: listed1[0]!.grantId,
      outcome: 'confirmed_applied',
      reconciliationMarker: 'partner-log-991',
      expectedWorkspaceId: 'ws-ops',
    });
    expect(recApplied.grant.status).toBe('committed');
    expect(recApplied.runResult?.status).toBe('completed');
    expect(afterNodeRanCount).toBe(1);
    expect(engine.getRunResult(p1.runId)?.status).toBe('completed');
    expect(engine.listInDoubtGrants({ workspaceId: 'ws-ops' })).toHaveLength(0);

    // Case 2: confirmed_not_applied -> fails grant + refunds window + clears in_doubt on run (never runs downstream `after1`)!
    const p2 = await engine.runWorkflow({ workflowId: wf.id, workspaceId: 'ws-ops' });
    const inDoubt2 = await engine.resolveHumanApproval({
      runId: p2.runId,
      nodeId: 'h1',
      expectedGraphDigest: p2.graphDigest,
      expectedArtifactDigest: p2.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(inDoubt2.status).toBe('in_doubt');
    const listed2 = engine.listInDoubtGrants({ workspaceId: 'ws-ops' });
    expect(listed2).toHaveLength(1);

    const recNotApplied = await engine.reconcileInDoubtGrant({
      grantId: listed2[0]!.grantId,
      outcome: 'confirmed_not_applied',
      reconciliationMarker: 'partner-confirmed-absent',
      expectedWorkspaceId: 'ws-ops',
    });
    expect(recNotApplied.grant.status).toBe('failed');
    expect(recNotApplied.runResult?.status).toBe('failed');
    expect(afterNodeRanCount).toBe(1); // Did NOT run downstream!
    expect(engine.getRunResult(p2.runId)?.status).toBe('failed');

    // Case 3: Boot crash recovery sweep returns `inDoubtGrants` & `syncInterruptedInDoubtGrants` updates trace + emits Zero-PII event!
    const p3 = await engine.runWorkflow({ workflowId: wf.id, workspaceId: 'ws-ops' });
    const inDoubt3 = await engine.resolveHumanApproval({
      runId: p3.runId,
      nodeId: 'h1',
      expectedGraphDigest: p3.graphDigest,
      expectedArtifactDigest: p3.pendingApproval!.artifactDigest,
      approved: true,
    });
    const g3Id = inDoubt3.nodeTraces.find((t) => t.nodeId === 'w1')!.grantId!;
    // Simulate process crashed mid-reserve before boot
    db.run(
      `UPDATE action_gate_grants SET status = 'reserved', reserved_at = '2026-12-01T00:00:00.000Z' WHERE grant_id = ?`,
      g3Id,
    );
    const eventsBefore = bus.listRecent(50, 'workflow.approval_needed').length;
    const sweep = gate.recoverInterruptedReservedGrants(0, Date.parse('2026-12-05T12:00:00.000Z'));
    expect(sweep.movedToInDoubt).toBe(1);
    expect(sweep.inDoubtGrants).toHaveLength(1);
    expect(sweep.inDoubtGrants[0]!.grantId).toBe(g3Id);

    engine.syncInterruptedInDoubtGrants(sweep.inDoubtGrants, sweep.failedGrants);
    expect(bus.listRecent(50, 'workflow.approval_needed').length).toBe(eventsBefore + 1);
    expect(engine.getRunResult(p3.runId)?.status).toBe('in_doubt');
    // Step w1 MUST be terminal `failed` (NOT re-claimable `retry_scheduled`) until owner reconciles!
    expect(kernel.getSteps(p3.runId).find((s) => s.id === 'w1')?.status).toBe('failed');

    // G1 P2-2: Uncapped countInDoubtGrants exceeds listInDoubtGrants({ limit: 1 }) when >= 2 in_doubt grants exist!
    const p4 = await engine.runWorkflow({ workflowId: wf.id, workspaceId: 'ws-ops' });
    await engine.resolveHumanApproval({
      runId: p4.runId,
      nodeId: 'h1',
      expectedGraphDigest: p4.graphDigest,
      expectedArtifactDigest: p4.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(engine.listInDoubtGrants({ workspaceId: 'ws-ops', limit: 1 })).toHaveLength(1);
    expect(engine.countInDoubtGrants({ workspaceId: 'ws-ops' })).toBe(2);

    // G1 P2-B: Idempotent crash-recovered `failedGrants` branch marks step & trace terminally failed cleanly!
    const sandboxWf = makeApprovalWorkflow('wf-g1-idem-crash');
    expect(engine.saveWorkflow(sandboxWf).ok).toBe(true);
    const pIdem = await engine.runWorkflow({ workflowId: sandboxWf.id, workspaceId: 'ws-ops' });
    const gIdemDone = await engine.resolveHumanApproval({
      runId: pIdem.runId,
      nodeId: 'h1',
      expectedGraphDigest: pIdem.graphDigest,
      expectedArtifactDigest: pIdem.pendingApproval!.artifactDigest,
      approved: true,
    });
    const idemGrantId = gIdemDone.nodeTraces.find((t) => t.nodeId === 'c1')!.grantId!;
    db.run(
      `UPDATE action_gate_grants SET status = 'reserved', reserved_at = '2026-12-01T00:00:00.000Z' WHERE grant_id = ?`,
      idemGrantId,
    );
    db.run(
      `UPDATE work_kernel_steps SET status = 'running' WHERE run_id = ? AND id = 'c1'`,
      pIdem.runId,
    );
    const crashedTraces = gIdemDone.nodeTraces.map((t) =>
      t.nodeId === 'c1' ? { ...t, status: 'running' as const } : t,
    );
    db.run(
      `UPDATE workflow_run_state SET traces_json = ? WHERE run_id = ?`,
      JSON.stringify(crashedTraces),
      pIdem.runId,
    );
    const idemSweep = gate.recoverInterruptedReservedGrants(0, Date.parse('2026-12-05T12:00:00.000Z'));
    expect(idemSweep.movedToFailed).toBe(1);
    expect(idemSweep.failedGrants).toHaveLength(1);
    engine.syncInterruptedInDoubtGrants(idemSweep.inDoubtGrants, idemSweep.failedGrants);
    expect(kernel.getSteps(pIdem.runId).find((s) => s.id === 'c1')?.status).toBe('failed');
    expect(engine.getRunResult(pIdem.runId)?.nodeTraces.find((t) => t.nodeId === 'c1')?.status).toBe('failed');
  });

  it('Finance G1: preserves per-draft productSku & cogsVnd through SQLite & IPC (never leaks form input) and runs fresh SHA-256 integrity on commandCenterSnapshot', async () => {
    const { sqlite, db } = makeMemWorkDb();
    const bus = new DepartmentEventBus(db);
    const ledger = new ManagementLedger(db, {
      confirmOwnerAction: async () => ({ approved: true, reviewerId: '987654321012' }),
      eventBus: bus,
      nowMs: () => Date.parse('2026-12-05T10:00:00.000Z'),
    });

    const csv = [
      'Ngay,Ma giao dich,Noi dung,So tien',
      '2026-12-05,FT-A,"VIETQR Thanh toan don DH-A1",1200000',
      '2026-12-05,FT-B,"VIETQR Thanh toan don DH-B2",800000',
    ].join('\n');
    expect(ledger.importBankStatementCsv(csv, { bankAccount: 'VCB-MAIN' }).ok).toBe(true);

    // G1 P2-3: EAN-13 numeric barcode SKU ('8934567890123') is preserved intact (never mangled to [REDACTED_ID])!
    const drafts = ledger.proposeReconciliationDrafts([
      { orderRef: 'DH-A1', expectedAmountVnd: 1_200_000, productSku: '8934567890123', cogsVnd: 350_000 },
      { orderRef: 'DH-B2', expectedAmountVnd: 800_000, productSku: 'SKU-BETA' },
    ]);
    expect(drafts).toHaveLength(2);
    const dAlpha = drafts.find((d) => d.orderRef === 'DH-A1')!;
    const dBeta = drafts.find((d) => d.orderRef === 'DH-B2')!;
    expect(dAlpha.productSku).toBe('8934567890123');
    expect(dAlpha.cogsVnd).toBe(350_000);
    expect(dBeta.productSku).toBe('SKU-BETA');
    expect(dBeta.cogsVnd).toBeNull();

    // Confirm dAlpha omitting productSku/cogsVnd -> preserves persisted EAN-13 SKU & 350_000 COGS & numeric reviewerId!
    const confA = await ledger.confirmReconciliationDraft(dAlpha.id, { approve: true });
    expect(confA.entry?.approvedBy).toBe('987654321012');
    expect(confA.entry?.lines.every((l) => l.productSku === '8934567890123')).toBe(true);
    expect(confA.entry?.lines.some((l) => l.accountCode === 'cogs' && l.debitVnd === 350_000)).toBe(true);

    // Confirm dBeta via finance:confirmReconciliation IPC omitting productSku -> preserves persisted SKU-BETA!
    registerFinanceIpc({
      ledger,
      eventBus: bus,
      getOwnerId: () => 'founder-nghia',
      getPendingApprovals: () => [],
      getInDoubtGrants: () => [],
      getSavedWorkflowCount: () => 2,
    });
    const ipcConfB = (await mockHandlers.get('finance:confirmReconciliation')!({}, {
      draftId: dBeta.id,
      approve: true,
    })) as { ok: boolean; entry?: { lines: Array<{ productSku: string | null }> } };
    expect(ipcConfB.ok).toBe(true);
    expect(ipcConfB.entry?.lines.every((l) => l.productSku === 'SKU-BETA')).toBe(true);

    // Snapshot reports ledgerIntegrityOk=true initially
    const snap1 = (await mockHandlers.get('finance:commandCenterSnapshot')!({})) as {
      ok: boolean;
      snapshot?: { ledgerIntegrityOk: boolean; pendingApprovals: unknown[]; inDoubtGrants: unknown[] };
    };
    expect(snap1.ok).toBe(true);
    expect(snap1.snapshot?.ledgerIntegrityOk).toBe(true);
    expect(Array.isArray(snap1.snapshot?.pendingApprovals)).toBe(true);
    expect(Array.isArray(snap1.snapshot?.inDoubtGrants)).toBe(true);

    // Out-of-band SQLite tamper -> commandCenterSnapshot IMMEDIATELY detects ledgerIntegrityOk=false (no stale cache!)
    sqlite.exec('DROP TRIGGER trg_mgmt_journal_lines_no_update;');
    sqlite.prepare('UPDATE mgmt_journal_lines SET credit_vnd = 1199999 WHERE entry_id = ? AND account_code = ?').run(
      confA.entry!.id,
      'revenue_sales',
    );
    const snap2 = (await mockHandlers.get('finance:commandCenterSnapshot')!({})) as {
      ok: boolean;
      snapshot?: { ledgerIntegrityOk: boolean; pendingReconciliationDraftCount: number };
    };
    expect(snap2.ok).toBe(true);
    expect(snap2.snapshot?.ledgerIntegrityOk).toBe(false);

    // G1 P2-2: Uncapped `pendingReconciliationDraftCount` exceeds `listReconciliationDrafts('draft')` cap of 200!
    const bulkCsvLines = ['Ngay,Ma giao dich,Noi dung,So tien'];
    const bulkCandidates: Array<{ orderRef: string; expectedAmountVnd: number }> = [];
    for (let i = 1; i <= 205; i += 1) {
      const code = `DH-${1000 + i}`;
      bulkCsvLines.push(`2026-12-05,FT-BULK-${i},"VIETQR ${code}",${100_000 + i}`);
      bulkCandidates.push({ orderRef: code, expectedAmountVnd: 100_000 + i });
    }
    expect(ledger.importBankStatementCsv(bulkCsvLines.join('\n'), { bankAccount: 'VCB-BULK' }).ok).toBe(true);
    expect(ledger.proposeReconciliationDrafts(bulkCandidates)).toHaveLength(205);
    expect(ledger.listReconciliationDrafts('draft')).toHaveLength(200);
    expect(ledger.countReconciliationDrafts('draft')).toBe(205);
    const snap3 = (await mockHandlers.get('finance:commandCenterSnapshot')!({})) as {
      ok: boolean;
      snapshot?: { pendingReconciliationDraftCount: number };
    };
    expect(snap3.ok).toBe(true);
    expect(snap3.snapshot?.pendingReconciliationDraftCount).toBe(205);
  });
});
