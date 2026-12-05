/**
 * Slice G2 — Workflow IPC Hardening, Import/Save Sanitization, Dynamic SSRF Blocklist,
 * Live Progress + Kill Switch AbortSignal, Workspace-Scoped Redacted Grants,
 * createIzziWorkflowExecutors, and Served-Model Fail-High Costing Tests (R2 Hardened).
 */
import { describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  WORKFLOW_MAX_JSON_BYTES,
  WORKFLOW_SCHEMA_VERSION,
  parseAndValidateWorkflowJson,
  validateWorkflowDefinition,
  type WorkflowDefinition,
  type WorkflowNodeDefinition,
  type WorkflowEdgeDefinition,
} from '../../shared/workflow-types';
import {
  DEFAULT_HARNESS_MODEL_PROFILES,
  estimateStepMicroUsd,
} from '../agents/harness-router';
import { ProviderSettingsStore } from '../agent/provider-settings-store';
import type { DatabaseManager } from '../db/database';
import {
  buildCustomProviderSsrfBlocklist,
  executeSsrfGuardedHttpsRequest,
} from '../security/ssrf-guard';
import { WorkDb, type WorkSqliteDatabase } from './work-sqlite';
import { WorkKernel } from './work-kernel';
import { BudgetLedger } from './budget-ledger';
import { UnifiedActionGate } from './unified-action-gate';
import {
  WorkflowEngine,
  computeActualModelUsageAndCost,
  createIzziWorkflowExecutors,
  createWorkspaceScopedProgressSender,
} from './workflow-engine';
import {
  isSafeTriggerPayloadRecord,
  registerWorkflowIpc,
} from './workflow-ipc';

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
let mockTrustedSender = true;

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    },
  },
  dialog: {
    showMessageBox: vi.fn(async () => ({ response: 1 })),
  },
  BrowserWindow: class {},
}));

vi.mock('../marketing/marketing-ipc', () => ({
  isTrustedMarketingSender: () => mockTrustedSender,
}));

function makeMemWorkDb(): WorkDb {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  return new WorkDb(sqlite as unknown as WorkSqliteDatabase);
}

function makeSimpleApprovalWorkflow(id: string, opts?: { webhookUrl?: string; includeSocrates?: boolean }): WorkflowDefinition {
  const isWebhook = Boolean(opts?.webhookUrl);
  const nodes: WorkflowNodeDefinition[] = [
    { id: 't1', kind: 'trigger', label: 'Start', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
    {
      id: 'a1',
      kind: 'agent_step',
      label: 'Draft',
      position: { x: 120, y: 0 },
      config: {
        roleId: 'grower',
        tier: 'T1',
        promptTemplate: 'Draft step',
        sensitivity: 'internal',
        hostToolsEnabled: false,
      },
    },
  ];
  const edges: WorkflowEdgeDefinition[] = [
    { id: 'e1', source: 't1', target: 'a1', sourceHandle: 'default' },
  ];

  let prevId = 'a1';
  if (opts?.includeSocrates) {
    nodes.push({
      id: 's1',
      kind: 'socrates_gate',
      label: 'Socrates Review',
      position: { x: 180, y: 0 },
      config: {
        tier: 'T2',
        sensitivity: 'internal',
        maxSendBackRounds: 1,
        downstreamRequiresHumanApproval: true,
      },
    });
    edges.push({ id: 'e-soc', source: prevId, target: 's1', sourceHandle: 'default' });
    prevId = 's1';
  }

  nodes.push(
    {
      id: 'h1',
      kind: 'human_approval',
      label: 'Approve',
      position: { x: 240, y: 0 },
      config: {
        title: 'Owner approve',
        instructions: 'Confirm',
        requireNativeConfirmation: true,
        maxItems: 1,
      },
    },
    {
      id: 'c1',
      kind: 'connector_action',
      label: isWebhook ? 'Webhook' : 'Sandbox',
      position: { x: 360, y: 0 },
      config: isWebhook
        ? {
            connector: 'webhook_outbound',
            action: 'webhook_post',
            endpointUrl: opts!.webhookUrl,
            supportsIdempotencyKey: false,
            captureToMyGraph: false,
            estimatedItems: 1,
          }
        : {
            connector: 'social_draft_sandbox',
            action: 'social_draft_sandbox',
            supportsIdempotencyKey: true,
            captureToMyGraph: false,
            estimatedItems: 1,
          },
    },
  );
  edges.push(
    { id: 'e2', source: prevId, target: 'h1', sourceHandle: 'default' },
    { id: 'e3', source: 'h1', target: 'c1', sourceHandle: 'approved' },
  );

  return {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id,
    name: `G2 Workflow ${id}`,
    description: 'Slice G2 test workflow',
    department: 'operations',
    version: 1,
    nodes,
    edges,
  };
}

describe('Slice G2 — Workflow Studio & IPC/SSRF/Costing Hardening', () => {
  it('G2-1: parseAndValidateWorkflowJson forces hostToolsEnabled=false & requireNativeConfirmation=true, normalizes roleId, rejects read-only escalation & valid multibyte UTF-8 >128KB', () => {
    const importedBuilderWf: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-import-builder',
      name: '  Imported Builder Flow  ',
      description: 'External JSON with hostToolsEnabled=true',
      department: '  engineering ',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'Start', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        {
          id: 'a1',
          kind: 'agent_step',
          label: 'Builder Step',
          position: { x: 100, y: 0 },
          config: {
            roleId: '  BUILDER ',
            tier: 'T2',
            promptTemplate: 'Generate patch',
            sensitivity: 'internal',
            hostToolsEnabled: true,
          },
        },
        {
          id: 'h1',
          kind: 'human_approval',
          label: 'Approve',
          position: { x: 200, y: 0 },
          config: {
            title: 'Approve step',
            instructions: 'Check carefully',
            requireNativeConfirmation: false,
          },
        },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'a1', sourceHandle: 'default' },
        { id: 'e2', source: 'a1', target: 'h1', sourceHandle: 'default' },
      ],
    };

    const parsed = parseAndValidateWorkflowJson(JSON.stringify(importedBuilderWf));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.strippedHostToolsCount).toBe(1);
      const agentCfg = parsed.workflow.nodes[1]!.config as { roleId: string; hostToolsEnabled: boolean };
      const apprCfg = parsed.workflow.nodes[2]!.config as { requireNativeConfirmation: boolean };
      expect(agentCfg.roleId).toBe('builder');
      expect(agentCfg.hostToolsEnabled).toBe(false);
      expect(apprCfg.requireNativeConfirmation).toBe(true);
      expect(parsed.workflow.name).toBe('Imported Builder Flow');
      expect(parsed.workflow.department).toBe('engineering');
    }

    // Read-only role attempting hostToolsEnabled=true MUST still fail closed!
    const badReadOnlyWf: WorkflowDefinition = {
      ...importedBuilderWf,
      id: 'wf-import-saler-bad',
      nodes: [
        importedBuilderWf.nodes[0]!,
        {
          ...importedBuilderWf.nodes[1]!,
          config: {
            roleId: 'saler',
            tier: 'T1',
            promptTemplate: 'Attempt shell',
            sensitivity: 'internal',
            hostToolsEnabled: true,
          },
        },
      ],
      edges: [{ id: 'e1', source: 't1', target: 'a1', sourceHandle: 'default' }],
    };
    expect(parseAndValidateWorkflowJson(JSON.stringify(badReadOnlyWf)).ok).toBe(false);

    // P1-1: Construct an OTHERWISE 100% VALID workflow whose UTF-16 length < 128K chars
    // but UTF-8 byte length > 128 KB (`ệ` = 3 bytes/char), proving the UTF-8 byte cap specifically triggers!
    const validBigNodes: WorkflowNodeDefinition[] = [
      { id: 't1', kind: 'trigger', label: 'Start', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
    ];
    const validBigEdges: WorkflowEdgeDefinition[] = [];
    const vietChunk = 'ệ'.repeat(1_500); // 1,500 chars <= 2,000 limit, 4,500 UTF-8 bytes
    for (let i = 1; i <= 35; i++) {
      validBigNodes.push({
        id: `a${i}`,
        kind: 'agent_step',
        label: `Step ${i}`,
        position: { x: i * 10, y: 0 },
        config: {
          roleId: 'grower',
          tier: 'T1',
          promptTemplate: vietChunk,
          sensitivity: 'internal',
          hostToolsEnabled: false,
        },
      });
      validBigEdges.push({
        id: `e${i}`,
        source: i === 1 ? 't1' : `a${i - 1}`,
        target: `a${i}`,
        sourceHandle: 'default',
      });
    }
    const validBigWf: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-valid-big-utf8',
      name: 'Valid Big UTF8 Workflow',
      description: 'Valid structure exceeding 128KB UTF-8 bytes',
      department: 'operations',
      version: 1,
      nodes: validBigNodes,
      edges: validBigEdges,
    };
    expect(validateWorkflowDefinition(validBigWf).ok).toBe(true);
    const bigValidJson = JSON.stringify(validBigWf);
    expect(bigValidJson.length).toBeLessThan(WORKFLOW_MAX_JSON_BYTES);
    expect(Buffer.byteLength(bigValidJson, 'utf8')).toBeGreaterThan(WORKFLOW_MAX_JSON_BYTES);
    const bigRes = parseAndValidateWorkflowJson(bigValidJson);
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) {
      expect(bigRes.errors.join(' ')).toContain(String(WORKFLOW_MAX_JSON_BYTES));
    }
  });

  it('G2-2, G2-3, G2-7 & T1..T4: IPC sender check, save hostTools strip, DAG bomb & multibyte >32KB triggerPayload, cross-workspace isolation, redacted HMAC-free grants, clamped cancelRun & json_valid guard', async () => {
    ipcHandlers.clear();
    mockTrustedSender = true;
    const db = makeMemWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    let activeWorkspace: string | null = 'ws-alpha';
    const gate = new UnifiedActionGate(db, {
      hmacSecret: Buffer.alloc(32, 0x42),
      enabledConnectorActions: [
        'social_draft_sandbox:social_draft_sandbox',
        'webhook_outbound:webhook_post',
      ],
      confirmWithOwner: async () => ({
        approved: true,
        reviewerId: 'owner-1',
        note: 'approved with token sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234 and phone 0912345678',
      }),
      confirmReconcileWithOwner: async () => true,
    });

    const seenWorkspaces: Array<string | undefined> = [];
    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate: gate,
      resolveWorkspaceId: () => activeWorkspace,
      ssrfOptions: () => ({
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async () => {
          throw new Error('simulated_mid_flight_network_drop');
        },
      }),
      executeAgentNode: async (input) => {
        seenWorkspaces.push(input.workspaceId);
        return {
          output: { summary: 'ok' },
          actualMicroUsd: 100,
          actualInputTokens: 100,
          actualOutputTokens: 50,
        };
      },
    });

    const wf = makeSimpleApprovalWorkflow('wf-g2-ipc');
    const wfInDoubt = makeSimpleApprovalWorkflow('wf-g2-indoubt', { webhookUrl: 'https://hooks.example.com/flaky' });
    expect(engine.saveWorkflow(wf).ok).toBe(true);
    expect(engine.saveWorkflow(wfInDoubt).ok).toBe(true);

    registerWorkflowIpc(engine, gate, {
      getOwnerId: () => 'owner-1',
      resolveActiveWorkspaceId: () => activeWorkspace,
    });

    const listTemplatesHandler = ipcHandlers.get('workflow:listTemplates')!;
    const listSavedHandler = ipcHandlers.get('workflow:listSaved')!;
    const listPendingHandler = ipcHandlers.get('workflow:listPendingApprovals')!;
    const saveHandler = ipcHandlers.get('workflow:save')!;
    const importHandler = ipcHandlers.get('workflow:importJson')!;
    const exportHandler = ipcHandlers.get('workflow:exportJson')!;
    const runHandler = ipcHandlers.get('workflow:run')!;
    const resolveHandler = ipcHandlers.get('workflow:resolveApproval')!;
    const cancelHandler = ipcHandlers.get('workflow:cancelRun')!;
    const getRunHandler = ipcHandlers.get('workflow:getRun')!;
    const listGrantsHandler = ipcHandlers.get('workflow:listGrants')!;
    const reconcileHandler = ipcHandlers.get('workflow:reconcileInDoubt')!;

    // T-1 (pre-grant): Untrusted sender MUST fail closed with exact sender-rejection message!
    const expectedSenderErr = 'Workflow IPC sender không hợp lệ';
    mockTrustedSender = false;
    const badSave = saveHandler({}, wf) as { ok: boolean; errors?: string[] };
    expect(badSave.ok).toBe(false);
    expect(badSave.errors).toEqual([expectedSenderErr]);
    const badImport = importHandler({}, JSON.stringify(wf)) as { ok: boolean; errors?: string[] };
    expect(badImport.ok).toBe(false);
    expect(badImport.errors).toEqual([expectedSenderErr]);
    const badRun = (await runHandler({}, { workflowId: wf.id })) as { ok: boolean; error?: string };
    expect(badRun.ok).toBe(false);
    expect(badRun.error).toBe(expectedSenderErr);
    mockTrustedSender = true;

    // Engine-R2 N-2: Shared-reference DAG bomb on workflow:save MUST reject in O(<=3000) BEFORE JSON.stringify!
    let saveBomb: unknown = 's';
    for (let i = 0; i < 8; i++) saveBomb = Array(200).fill(saveBomb);
    expect((saveHandler({}, { id: 'bomb', nodes: saveBomb }) as { ok: boolean }).ok).toBe(false);

    // Engine-P2-2 & Studio-P1-4: workflow:save strips hostToolsEnabled=true AND forces requireNativeConfirmation=true!
    const wfWithBuilderTools: WorkflowDefinition = {
      ...wf,
      id: 'wf-save-strip',
      nodes: wf.nodes.map((n) =>
        n.kind === 'agent_step'
          ? { ...n, config: { ...(n.config as Record<string, unknown>), roleId: 'builder', hostToolsEnabled: true } as never }
          : n.kind === 'human_approval'
            ? { ...n, config: { ...(n.config as Record<string, unknown>), requireNativeConfirmation: false } as never }
            : n,
      ),
    };
    const saveStripRes = saveHandler({}, wfWithBuilderTools) as {
      ok: boolean;
      strippedHostToolsCount?: number;
      saved?: { definition: WorkflowDefinition };
    };
    expect(saveStripRes.ok).toBe(true);
    expect(saveStripRes.strippedHostToolsCount).toBe(1);
    const savedAgent = saveStripRes.saved!.definition.nodes.find((n) => n.kind === 'agent_step')!;
    const savedAppr = saveStripRes.saved!.definition.nodes.find((n) => n.kind === 'human_approval')!;
    expect((savedAgent.config as { hostToolsEnabled: boolean }).hostToolsEnabled).toBe(false);
    expect((savedAppr.config as { requireNativeConfirmation: boolean }).requireNativeConfirmation).toBe(true);

    // Engine-P2-1 & T-3: Reject prototype pollution, nesting > 8, shared-reference 200^7 DAG bomb, AND multibyte > 32KB via IPC!
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}');
    expect(isSafeTriggerPayloadRecord(protoPayload)).toBe(false);
    expect(((await runHandler({}, { workflowId: wf.id, triggerPayload: protoPayload })) as { ok: boolean }).ok).toBe(false);

    const deepPayload = { a: { b: { c: { d: { e: { f: { g: { h: { i: 'too-deep' } } } } } } } } };
    expect(((await runHandler({}, { workflowId: wf.id, triggerPayload: deepPayload })) as { ok: boolean }).ok).toBe(false);

    let dagBomb: unknown = 's';
    for (let i = 0; i < 7; i++) {
      dagBomb = Array(200).fill(dagBomb);
    }
    const bombStartMs = Date.now();
    const bombRes = (await runHandler({}, { workflowId: wf.id, triggerPayload: { a: dagBomb } })) as { ok: boolean };
    expect(bombRes.ok).toBe(false);
    expect(Date.now() - bombStartMs).toBeLessThan(250); // Instant O(<=200) rejection, never freezes!

    const multibyte32k = { text: 'ệ'.repeat(12_000) }; // 12K chars < 32K, but 36KB UTF-8 bytes > 32768!
    expect(multibyte32k.text.length).toBeLessThan(32_768);
    expect(Buffer.byteLength(JSON.stringify(multibyte32k), 'utf8')).toBeGreaterThan(32_768);
    const resBigUtf8 = (await runHandler({}, { workflowId: wf.id, triggerPayload: multibyte32k })) as {
      ok: boolean;
      error?: string;
    };
    expect(resBigUtf8.ok).toBe(false);
    expect(resBigUtf8.error).toContain('32768');

    // T-4: Renderer-spoofed workspaceId in run input is ignored; main process binds activeWorkspace ('ws-alpha')!
    const resRunA = (await runHandler({}, {
      workflowId: wf.id,
      workspaceId: 'ws-spoofed-evil',
      triggerPayload: { source: 'studio' },
    })) as {
      ok: boolean;
      result?: { runId: string; workspaceId?: string | null; pendingApproval?: { nodeId: string; graphDigest: string; artifactDigest: string } };
    };
    expect(resRunA.ok).toBe(true);
    expect(seenWorkspaces[0]).toBe('ws-alpha');
    expect(resRunA.result!.workspaceId).toBe('ws-alpha');

    // Cross-workspace getRun / resolveApproval / cancelRun MUST fail closed after switching to ws-beta!
    activeWorkspace = 'ws-beta';
    expect(getRunHandler({}, resRunA.result!.runId)).toBeNull();
    expect(((await resolveHandler({}, {
      runId: resRunA.result!.runId,
      nodeId: resRunA.result!.pendingApproval!.nodeId,
      expectedGraphDigest: resRunA.result!.pendingApproval!.graphDigest,
      expectedArtifactDigest: resRunA.result!.pendingApproval!.artifactDigest,
      approved: true,
    })) as { ok: boolean }).ok).toBe(false);
    expect((cancelHandler({}, resRunA.result!.runId, 'cross_ws_attack') as { ok: boolean }).ok).toBe(false);

    // Switch back to ws-alpha and approve -> mint grant with secret/PII in reviewerNote
    activeWorkspace = 'ws-alpha';
    const resApprA = (await resolveHandler({}, {
      runId: resRunA.result!.runId,
      nodeId: resRunA.result!.pendingApproval!.nodeId,
      expectedGraphDigest: resRunA.result!.pendingApproval!.graphDigest,
      expectedArtifactDigest: resRunA.result!.pendingApproval!.artifactDigest,
      approved: true,
    })) as { ok: boolean };
    expect(resApprA.ok).toBe(true);

    // T-2: listGrants in ws-alpha has real HMAC absent from entire JSON, no `hmac*` key, AND redaction marker present!
    const grantsAlpha = listGrantsHandler({}, wf.id) as Array<Record<string, unknown>>;
    expect(grantsAlpha).toHaveLength(1);
    const grantId = String(grantsAlpha[0]!['grantId']);
    const rawInternalGrant = gate.getGrant(grantId)!;
    expect(rawInternalGrant.hmacSignature.length).toBeGreaterThan(20);
    expect(Object.keys(grantsAlpha[0]!).some((k) => k.toLowerCase().includes('hmac'))).toBe(false);
    const serializedPublic = JSON.stringify(grantsAlpha[0]);
    expect(serializedPublic).not.toContain(rawInternalGrant.hmacSignature);
    expect(String(grantsAlpha[0]!['reviewerNote'])).toContain('«redacted»');
    expect(String(grantsAlpha[0]!['reviewerNote'])).not.toContain('sk-proj-');
    expect(String(grantsAlpha[0]!['reviewerNote'])).not.toContain('0912345678');

    // G2 R3 P2-A (100% mutation-proof!):
    // Create BOTH (1) a LIVE pending run in ws-alpha AND (2) a REAL in_doubt grant in ws-alpha so that
    // deleting the sender guard in ANY IPC handler immediately causes the call to succeed or mutate state!
    const resRunPending = (await runHandler({}, {
      workflowId: wf.id,
      triggerPayload: { source: 'pending-for-sender-test' },
    })) as {
      ok: boolean;
      result?: { runId: string; status: string; pendingApproval?: { nodeId: string; graphDigest: string; artifactDigest: string } };
    };
    expect(resRunPending.ok).toBe(true);
    expect(resRunPending.result!.status).toBe('awaiting_approval');

    const resRunFlaky = (await runHandler({}, {
      workflowId: wfInDoubt.id,
      triggerPayload: { source: 'indoubt-for-sender-test' },
    })) as {
      ok: boolean;
      result?: { runId: string; pendingApproval?: { nodeId: string; graphDigest: string; artifactDigest: string } };
    };
    expect(resRunFlaky.ok).toBe(true);
    const resIndoubtExec = (await resolveHandler({}, {
      runId: resRunFlaky.result!.runId,
      nodeId: resRunFlaky.result!.pendingApproval!.nodeId,
      expectedGraphDigest: resRunFlaky.result!.pendingApproval!.graphDigest,
      expectedArtifactDigest: resRunFlaky.result!.pendingApproval!.artifactDigest,
      approved: true,
    })) as { ok: boolean; result?: { status: string } };
    expect(resIndoubtExec.ok).toBe(true);
    expect(resIndoubtExec.result!.status).toBe('in_doubt');
    const realInDoubtGrants = engine.listInDoubtGrants({ workspaceId: 'ws-alpha' });
    expect(realInDoubtGrants).toHaveLength(1);
    const inDoubtGrantId = realInDoubtGrants[0]!.grantId;

    // Now flip mockTrustedSender = false and hit ALL 12 IPC handlers on live valid targets!
    mockTrustedSender = false;
    expect(listTemplatesHandler({})).toEqual([]);
    expect(listSavedHandler({})).toEqual([]);
    expect(listPendingHandler({})).toEqual([]);
    expect(listGrantsHandler({}, wf.id)).toEqual([]);
    expect(getRunHandler({}, resRunPending.result!.runId)).toBeNull();

    const untrustedExport = exportHandler({}, wf.id) as { ok: boolean; error?: string };
    expect(untrustedExport.ok).toBe(false);
    expect(untrustedExport.error).toBe(expectedSenderErr);

    const untrustedResolve = (await resolveHandler({}, {
      runId: resRunPending.result!.runId,
      nodeId: resRunPending.result!.pendingApproval!.nodeId,
      expectedGraphDigest: resRunPending.result!.pendingApproval!.graphDigest,
      expectedArtifactDigest: resRunPending.result!.pendingApproval!.artifactDigest,
      approved: true,
    })) as { ok: boolean; error?: string };
    expect(untrustedResolve.ok).toBe(false);
    expect(untrustedResolve.error).toBe(expectedSenderErr);

    const untrustedCancel = cancelHandler({}, resRunPending.result!.runId, 'untrusted_cancel') as {
      ok: boolean;
      error?: string;
    };
    expect(untrustedCancel.ok).toBe(false);
    expect(untrustedCancel.error).toBe(expectedSenderErr);

    const untrustedReconcile = (await reconcileHandler({}, {
      grantId: inDoubtGrantId,
      outcome: 'confirmed_applied',
      reconciliationMarker: 'spoof-marker',
    })) as { ok: boolean; error?: string };
    expect(untrustedReconcile.ok).toBe(false);
    expect(untrustedReconcile.error).toBe(expectedSenderErr);

    // Flip back to trusted sender and run POSITIVE CONTROLS proving EVERY target stayed untouched AND succeeds when trusted!
    mockTrustedSender = true;
    expect((listTemplatesHandler({}) as unknown[]).length).toBeGreaterThan(0);
    expect((listSavedHandler({}) as unknown[]).length).toBeGreaterThanOrEqual(2);
    const trustedPending = listPendingHandler({}) as Array<{ runId: string }>;
    expect(trustedPending.some((p) => p.runId === resRunPending.result!.runId)).toBe(true);
    expect((listGrantsHandler({}, wf.id) as unknown[]).length).toBe(1);
    const trustedExport = exportHandler({}, wf.id) as { ok: boolean; json?: string };
    expect(trustedExport.ok).toBe(true);
    expect(trustedExport.json).toContain(wf.id);
    const pendingStillAwaiting = getRunHandler({}, resRunPending.result!.runId) as { status: string } | null;
    expect(pendingStillAwaiting?.status).toBe('awaiting_approval');

    const trustedResolvePending = (await resolveHandler({}, {
      runId: resRunPending.result!.runId,
      nodeId: resRunPending.result!.pendingApproval!.nodeId,
      expectedGraphDigest: resRunPending.result!.pendingApproval!.graphDigest,
      expectedArtifactDigest: resRunPending.result!.pendingApproval!.artifactDigest,
      approved: true,
    })) as { ok: boolean; result?: { status: string } };
    expect(trustedResolvePending.ok).toBe(true);
    expect(trustedResolvePending.result!.status).toBe('completed');

    const trustedReconcile = (await reconcileHandler({}, {
      grantId: inDoubtGrantId,
      outcome: 'confirmed_applied',
      reconciliationMarker: 'owner-verified-webhook-log-42',
    })) as { ok: boolean; grant?: { status: string }; runResult?: { status: string } };
    expect(trustedReconcile.ok).toBe(true);
    expect(trustedReconcile.grant?.status).toBe('committed');
    expect(trustedReconcile.runResult?.status).toBe('completed');

    // Switching to ws-beta OR null workspace returns 0 grants from ws-alpha!
    activeWorkspace = 'ws-beta';
    expect(listGrantsHandler({}, wf.id)).toEqual([]);
    activeWorkspace = null;
    expect(listGrantsHandler({}, wf.id)).toEqual([]);

    // P1-2: Verify cancelRun clamps and sanitizes dirty reason (MUST be non-empty, exact 240 chars, containing 'reason_')!
    activeWorkspace = 'ws-beta';
    const resRunB = (await runHandler({}, { workflowId: wf.id, triggerPayload: {} })) as {
      ok: boolean;
      result?: { runId: string };
    };
    expect(resRunB.ok).toBe(true);
    const hugeDirtyReason = `bad\u202E\nreason_${'z'.repeat(400)}`;
    const cancelRes = (await cancelHandler({}, resRunB.result!.runId, hugeDirtyReason)) as {
      ok: boolean;
      result?: { nodeTraces: Array<{ error?: string | null }> };
    };
    expect(cancelRes.ok).toBe(true);
    const errText = cancelRes.result!.nodeTraces.find((t) => typeof t.error === 'string' && t.error.length > 0)?.error ?? '';
    expect(errText.length).toBe(240);
    expect(errText).toContain('reason_');
    expect(errText).not.toContain('\n');
    expect(errText).not.toContain('\u202E');

    // Corrupted non-JSON branch_state_json must be cleanly excluded from ws-beta queries (json_valid guard!)
    db.run(`UPDATE workflow_run_state SET branch_state_json = '{broken' WHERE run_id = ?`, resRunB.result!.runId);
    expect(engine.listPendingApprovals({ workspaceId: 'ws-beta' })).toEqual([]);
    expect(engine.countPendingApprovals({ workspaceId: 'ws-beta' })).toBe(0);
    expect(engine.listInDoubtGrants({ workspaceId: 'ws-beta' })).toEqual([]);
    expect(engine.countInDoubtGrants({ workspaceId: 'ws-beta' })).toBe(0);
    expect(engine.listPublicGrants({ workspaceId: 'ws-beta' })).toEqual([]);
  });

  it('G2-4, T-7 & Main-P2-5: live ssrfOptions getter blocks updated trailing-dot/uppercase custom host via two ProviderSettingsStore instances, and throwing getter fails closed without in_doubt', async () => {
    // Prove two separate ProviderSettingsStore instances on one DB stay live-synchronized (zero stale cache)!
    const kv = new Map<string, string>();
    const fakeDb = {
      getSetting: (k: string) => kv.get(k) ?? null,
      setSetting: (k: string, v: string) => { kv.set(k, v); },
      deleteSetting: (k: string) => { kv.delete(k); },
    } as unknown as DatabaseManager;
    const writerStore = new ProviderSettingsStore(fakeDb);
    const readerStore = new ProviderSettingsStore(fakeDb);
    writerStore.saveConfig({
      baseUrl: 'https://router-initial.example.com:8443/v1',
      authType: 'api-key',
      selectedModel: 'gpt-5.4',
    });

    const db = makeMemWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const gate = new UnifiedActionGate(db, {
      hmacSecret: Buffer.alloc(32, 0x55),
      enabledConnectorActions: ['webhook_outbound:webhook_post'],
      confirmWithOwner: async () => ({ approved: true, reviewerId: 'owner-1', note: 'ok' }),
    });

    let transportCalls = 0;
    let shouldThrowGetter = false;

    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate: gate,
      ssrfOptions: () => {
        if (shouldThrowGetter) throw new Error('settings_db_corrupt');
        return {
          ...buildCustomProviderSsrfBlocklist(readerStore.getConfig()?.baseUrl),
          lookup: async () => [{ address: '93.184.216.34', family: 4 }],
          transport: async () => {
            transportCalls += 1;
            return { statusCode: 200, headers: {}, body: '{"ok":true}' };
          },
        };
      },
      executeAgentNode: async () => ({
        output: { summary: 'payload' },
        actualMicroUsd: 50,
        actualInputTokens: 50,
        actualOutputTokens: 20,
      }),
    });

    const wf = makeSimpleApprovalWorkflow('wf-dynamic-ssrf', {
      webhookUrl: 'https://router-later.example.com/hook',
    });
    expect(engine.saveWorkflow(wf).ok).toBe(true);

    // Run 1: router-later.example.com is not blocked -> succeeds!
    const run1 = await engine.runWorkflow({ workflowId: wf.id, triggerTainted: false });
    const done1 = await engine.resolveHumanApproval({
      runId: run1.runId,
      nodeId: run1.pendingApproval!.nodeId,
      expectedGraphDigest: run1.pendingApproval!.graphDigest,
      expectedArtifactDigest: run1.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(done1.status).toBe('completed');
    expect(transportCalls).toBe(1);

    // Writer store updates custom provider to UPPERCASE + TRAILING DOT variant -> readerStore immediately blocks!
    writerStore.saveConfig({
      baseUrl: 'https://ROUTER-LATER.EXAMPLE.COM./v1',
      authType: 'api-key',
      selectedModel: 'gpt-5.4',
    });
    const run2 = await engine.runWorkflow({ workflowId: wf.id, triggerTainted: false });
    const done2 = await engine.resolveHumanApproval({
      runId: run2.runId,
      nodeId: run2.pendingApproval!.nodeId,
      expectedGraphDigest: run2.pendingApproval!.graphDigest,
      expectedArtifactDigest: run2.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(done2.status).toBe('failed');
    expect(transportCalls).toBe(1);
    expect(done2.nodeTraces.find((t) => t.nodeId === 'c1')?.error).toContain('blocked_hostname');

    // T-7 & Engine-P3-1: Throwing ssrfOptions getter fails cleanly BEFORE reserving grant -> NOT in_doubt!
    shouldThrowGetter = true;
    const run3 = await engine.runWorkflow({ workflowId: wf.id, triggerTainted: false });
    const done3 = await engine.resolveHumanApproval({
      runId: run3.runId,
      nodeId: run3.pendingApproval!.nodeId,
      expectedGraphDigest: run3.pendingApproval!.graphDigest,
      expectedArtifactDigest: run3.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(done3.status).toBe('failed');
    expect(engine.listInDoubtGrants()).toHaveLength(0);
  });

  it('G2-5 & T-5: Kill Switch aborts in-flight Agent, Socrates & Webhook (preserving in_doubt on mid-flight webhook) and settles budget ledger cleanly', async () => {
    const db = makeMemWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const gate = new UnifiedActionGate(db, {
      hmacSecret: Buffer.alloc(32, 0x66),
      enabledConnectorActions: ['webhook_outbound:webhook_post'],
      confirmWithOwner: async () => ({ approved: true, reviewerId: 'owner-1', note: 'ok' }),
    });

    // Part A: Abort in-flight Agent -> signal aborted + budget settled (no open reservation leak!)
    const progressStatuses: string[] = [];
    let observedRunId: string | null = null;
    let agentSignalAborted = false;
    let agentEntered!: () => void;
    const agentEnteredPromise = new Promise<void>((resolve) => { agentEntered = resolve; });

    const engineAgent = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate: gate,
      onRunProgress: (snap) => {
        progressStatuses.push(snap.status);
        if (!observedRunId) observedRunId = snap.runId;
      },
      executeAgentNode: async (input) => {
        agentEntered();
        return await new Promise((_resolve, reject) => {
          input.signal.addEventListener('abort', () => {
            agentSignalAborted = true;
            reject(new Error('aborted_by_kill_switch'));
          }, { once: true });
        });
      },
    });
    const wf = makeSimpleApprovalWorkflow('wf-kill-agent');
    expect(engineAgent.saveWorkflow(wf).ok).toBe(true);
    const runPromise = engineAgent.runWorkflow({ workflowId: wf.id, triggerTainted: false });
    await agentEnteredPromise;
    expect(observedRunId).toBeTruthy();
    expect(progressStatuses).toContain('running');

    const cancelled = engineAgent.cancelWorkflowRun(observedRunId!, 'founder_kill_switch');
    expect(cancelled.status).toBe('cancelled');
    expect(agentSignalAborted).toBe(true);
    const finalRun = await runPromise;
    expect(finalRun.status).toBe('cancelled');
    // Budget reservation MUST be settled cleanly at estimate (openReservations === 0, netMicroUsd > 0)!
    const snapAfterAbort = ledger.getRunSnapshot(observedRunId!);
    expect(snapAfterAbort.openReservations).toBe(0);
    expect(snapAfterAbort.netMicroUsd).toBeGreaterThan(0);

    // Part B: Abort in-flight Socrates review!
    let socratesAborted = false;
    let socRunId: string | null = null;
    let socEntered!: () => void;
    const socEnteredPromise = new Promise<void>((resolve) => { socEntered = resolve; });
    const engineSoc = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate: gate,
      onRunProgress: (snap) => { socRunId = snap.runId; },
      executeAgentNode: async () => ({
        output: { summary: 'draft' },
        actualMicroUsd: 100,
        actualInputTokens: 100,
        actualOutputTokens: 50,
      }),
      executeSocratesReview: async (params) => {
        socEntered();
        return await new Promise((_resolve, reject) => {
          params.signal?.addEventListener('abort', () => {
            socratesAborted = true;
            reject(new Error('socrates_aborted'));
          }, { once: true });
        });
      },
    });
    const wfSoc = makeSimpleApprovalWorkflow('wf-kill-socrates', { includeSocrates: true });
    expect(engineSoc.saveWorkflow(wfSoc).ok).toBe(true);
    const socPromise = engineSoc.runWorkflow({ workflowId: wfSoc.id, triggerTainted: false });
    await socEnteredPromise;
    expect(socRunId).toBeTruthy();
    engineSoc.cancelWorkflowRun(socRunId!, 'stop_socrates');
    expect(socratesAborted).toBe(true);
    expect((await socPromise).status).toBe('cancelled');

    // Part C: Abort mid-flight webhook AFTER requestSent=true -> MUST enter in_doubt (never silently cancelled)!
    let webhookEntered!: () => void;
    const webhookEnteredPromise = new Promise<void>((resolve) => { webhookEntered = resolve; });
    const engineWebhook = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate: gate,
      ssrfOptions: () => ({
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async (req) => {
          webhookEntered();
          return await new Promise((_resolve, reject) => {
            req.signal?.addEventListener('abort', () => reject(new Error('socket_aborted')), { once: true });
          });
        },
      }),
      executeAgentNode: async () => ({
        output: { summary: 'payload' },
        actualMicroUsd: 50,
        actualInputTokens: 50,
        actualOutputTokens: 20,
      }),
    });
    const wfHook = makeSimpleApprovalWorkflow('wf-kill-webhook', { webhookUrl: 'https://hooks.example.com/slow' });
    expect(engineWebhook.saveWorkflow(wfHook).ok).toBe(true);
    const pausedHook = await engineWebhook.runWorkflow({ workflowId: wfHook.id, triggerTainted: false });
    const resumeHookPromise = engineWebhook.resolveHumanApproval({
      runId: pausedHook.runId,
      nodeId: pausedHook.pendingApproval!.nodeId,
      expectedGraphDigest: pausedHook.pendingApproval!.graphDigest,
      expectedArtifactDigest: pausedHook.pendingApproval!.artifactDigest,
      approved: true,
    });
    await webhookEnteredPromise;
    engineWebhook.cancelWorkflowRun(pausedHook.runId, 'kill_mid_webhook');
    const hookFinal = await resumeHookPromise;
    expect(hookFinal.status).toBe('in_doubt');
    expect(engineWebhook.listInDoubtGrants().some((g) => g.runId === pausedHook.runId)).toBe(true);

    // Pre-aborted AbortSignal on SSRF guard returns aborted with requestSent=false
    const ac = new AbortController();
    ac.abort(new Error('kill'));
    const ssrfAborted = await executeSsrfGuardedHttpsRequest('https://hooks.example.com/test', {
      signal: ac.signal,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    expect(ssrfAborted.ok).toBe(false);
    if (!ssrfAborted.ok) {
      expect(ssrfAborted.code).toBe('aborted');
      expect(ssrfAborted.requestSent).toBe(false);
    }
  });

  it('G2-6, P1-3 & T-6: computeActualModelUsageAndCost prices servedModel accurately and fails HIGH with identical tokens on unknown models, NaN/negative/missing usage & undefined servedModel', () => {
    const tokens = { prompt: 2_000, completion: 1_000 };
    const maxInRate = Math.max(...DEFAULT_HARNESS_MODEL_PROFILES.map((p) => p.inputMicroUsdPerMillion));
    const maxOutRate = Math.max(...DEFAULT_HARNESS_MODEL_PROFILES.map((p) => p.outputMicroUsdPerMillion));
    const expectedMaxKnownCost = estimateStepMicroUsd(
      { inputMicroUsdPerMillion: maxInRate, outputMicroUsdPerMillion: maxOutRate },
      tokens.prompt,
      tokens.completion,
    );

    // 1. Cheap requested model served by pricier known profile -> prices against pricier servedModel!
    const servedPricier = computeActualModelUsageAndCost({
      servedModel: 'claude-4-sonnet',
      requestedModel: 'gemini-2.5-flash',
      requestedFamily: 'google',
      fallbackMicroUsd: 900,
      reportedPromptTokens: tokens.prompt,
      reportedCompletionTokens: tokens.completion,
      estimatedInputTokens: tokens.prompt,
      maxOutputTokens: tokens.completion,
    });
    const cheapSameTokens = computeActualModelUsageAndCost({
      servedModel: 'gemini-2.5-flash',
      requestedModel: 'gemini-2.5-flash',
      requestedFamily: 'google',
      fallbackMicroUsd: 900,
      reportedPromptTokens: tokens.prompt,
      reportedCompletionTokens: tokens.completion,
      estimatedInputTokens: tokens.prompt,
      maxOutputTokens: tokens.completion,
    });
    expect(servedPricier.servedModel).toBe('claude-4-sonnet');
    expect(servedPricier.servedFamily).toBe('anthropic');
    expect(servedPricier.actualMicroUsd).toBeGreaterThan(cheapSameTokens.actualMicroUsd);

    // 2. P1-3: Unknown served model with IDENTICAL tokens (2000, 1000) MUST cost >= max known profile rate!
    const unknownMystery = computeActualModelUsageAndCost({
      servedModel: 'mystery-vendor-9000',
      requestedModel: 'gemini-2.5-flash',
      requestedFamily: 'google',
      fallbackMicroUsd: 500,
      reportedPromptTokens: tokens.prompt,
      reportedCompletionTokens: tokens.completion,
      estimatedInputTokens: tokens.prompt,
      maxOutputTokens: tokens.completion,
    });
    expect(unknownMystery.actualMicroUsd).toBeGreaterThanOrEqual(expectedMaxKnownCost);
    expect(unknownMystery.servedFamily).toBe('unknown'); // Never falsely inherits requestedFamily ('google')!

    // 3. T-6: servedModel undefined falls back to requestedModel; reported tokens > maxOutputTokens honored!
    const undefinedServed = computeActualModelUsageAndCost({
      servedModel: undefined,
      requestedModel: 'gpt-5.4',
      requestedFamily: 'openai',
      fallbackMicroUsd: 500,
      reportedPromptTokens: 2_500,
      reportedCompletionTokens: 1_800,
      estimatedInputTokens: 2_000,
      maxOutputTokens: 1_000,
    });
    expect(undefinedServed.servedModel).toBe('gpt-5.4');
    expect(undefinedServed.servedFamily).toBe('openai');
    expect(undefinedServed.actualOutputTokens).toBe(1_800);

    // 4. T-6: NaN / Infinity / negative / null usage fails HIGH using UTF-8 bytes & produces actualMicroUsd > 0!
    const badTokens = computeActualModelUsageAndCost({
      servedModel: 'gemini-2.5-flash',
      requestedModel: 'gemini-2.5-flash',
      requestedFamily: 'google',
      fallbackMicroUsd: 500,
      reportedPromptTokens: Number.NaN,
      reportedCompletionTokens: -50,
      estimatedInputTokens: 2_000,
      maxOutputTokens: 1_000,
      promptBytes: 15_000, // ceil(15000 / 3) = 5,000 > 2,000
      replyBytes: 600, // ceil(600 / 3) = 200 < 1,000 -> stays 1,000
    });
    expect(badTokens.actualInputTokens).toBe(5_000);
    expect(badTokens.actualOutputTokens).toBe(1_000);
    expect(badTokens.actualMicroUsd).toBeGreaterThan(0);
  });

  it('T-8, P2-B, N-1, N-3, P2-2b & P3-1: createIzziWorkflowExecutors (fresh Socrates AbortSignal, redaction, workspace fallback), legacy hostTools migration/runtime block, trace-error redaction, and workspace-scoped progress sender', async () => {
    let seenSignal: AbortSignal | undefined;
    let seenWorkspaceId: string | undefined;
    let mode: 'ok' | 'truncated' | 'error' | 'no_usage' | 'no_execution' = 'ok';
    const rawFakeSecret = 'sk-proj-SECRET123456789012345678901234';

    const { executeAgentNode, executeSocratesReview } = createIzziWorkflowExecutors({
      noActiveWorkspaceScope: '__no_ws__',
      chatClient: {
        chat: async (payload, _onEvent, opts) => {
          seenSignal = opts?.signal;
          seenWorkspaceId = payload.workspaceId;
          if (mode === 'error') {
            return { reply: '', error: `upstream 401 with key ${rawFakeSecret}` };
          }
          if (mode === 'truncated') {
            return { reply: 'half-written...', truncated: true };
          }
          if (mode === 'no_usage') {
            return { reply: 'ok', execution: { servedModel: 'claude-4-sonnet' } };
          }
          if (mode === 'no_execution') {
            return { reply: 'ok-no-exec' };
          }
          return {
            reply: '{"verdict":"APPROVE"}',
            externalTaint: true,
            execution: {
              servedModel: 'claude-4-sonnet',
              usage: { promptTokens: 1_200, completionTokens: 400 },
            },
          };
        },
      },
    });

    const ac1 = new AbortController();
    const baseAgentInput = {
      runId: 'run-exec-1',
      workspaceId: undefined as string | undefined,
      node: {
        id: 'a1',
        kind: 'agent_step' as const,
        label: 'Draft',
        position: { x: 0, y: 0 },
        config: {
          roleId: 'grower',
          tier: 'T1' as const,
          promptTemplate: 'Analyze',
          sensitivity: 'internal' as const,
          hostToolsEnabled: false,
        },
      },
      config: {
        roleId: 'grower',
        tier: 'T1' as const,
        promptTemplate: 'Analyze',
        sensitivity: 'internal' as const,
        hostToolsEnabled: false,
      },
      route: {
        provider: 'izzi-managed',
        source: 'managed' as const,
        model: 'gemini-2.5-flash',
        family: 'google' as const,
        tier: 'fast' as const,
        reason: 'test',
        estimatedMicroUsd: 900,
        distinctFamilyFromExcluded: true,
      },
      context: { trigger: {}, nodes: {} },
      tainted: false,
      sensitivity: 'internal' as const,
      estimatedInputTokens: 1_000,
      maxOutputTokens: 500,
      signal: ac1.signal,
    };

    const okRes = await executeAgentNode(baseAgentInput);
    expect(seenSignal).toBe(ac1.signal);
    expect(seenWorkspaceId).toBe('__no_ws__');
    expect(okRes.servedModel).toBe('claude-4-sonnet');
    expect(okRes.servedFamily).toBe('anthropic');
    expect(okRes.taintedOutput).toBe(true);

    // P2-B: Reset seenSignal and pass a FRESH AbortController (ac2) to Socrates executor!
    seenSignal = undefined;
    const ac2 = new AbortController();
    const socRes = await executeSocratesReview({
      route: baseAgentInput.route,
      prompt: 'Verify output',
      roleId: 'socrates',
      estimatedInputTokens: 800,
      maxOutputTokens: 400,
      signal: ac2.signal,
      workspaceId: 'ws-1',
    });
    expect(seenSignal).toBe(ac2.signal);
    expect(seenWorkspaceId).toBe('ws-1');
    expect(socRes.servedModel).toBe('claude-4-sonnet');
    expect(socRes.servedFamily).toBe('anthropic');
    expect(socRes.taintedOutput).toBe(true);

    // Truncated output MUST fail closed for BOTH Agent and Socrates!
    mode = 'truncated';
    await expect(executeAgentNode(baseAgentInput)).rejects.toThrow('agent_model_truncated');
    await expect(
      executeSocratesReview({
        route: baseAgentInput.route,
        prompt: 'Verify',
        roleId: 'socrates',
        estimatedInputTokens: 800,
        maxOutputTokens: 400,
        signal: ac2.signal,
      }),
    ).rejects.toThrow('socrates_model_truncated');

    // Upstream errors MUST reject AND redact secret while omitting raw secret for BOTH Agent and Socrates!
    mode = 'error';
    await expect(executeAgentNode(baseAgentInput)).rejects.toThrow('«redacted»');
    await expect(executeAgentNode(baseAgentInput)).rejects.not.toThrow(rawFakeSecret);
    seenWorkspaceId = undefined;
    const socErrorCall = () =>
      executeSocratesReview({
        route: baseAgentInput.route,
        prompt: 'Verify',
        roleId: 'socrates',
        estimatedInputTokens: 800,
        maxOutputTokens: 400,
        signal: ac2.signal,
      });
    await expect(socErrorCall()).rejects.toThrow('«redacted»');
    expect(seenWorkspaceId).toBe('__no_ws__'); // Socrates omitted workspaceId falls back cleanly!
    await expect(socErrorCall()).rejects.not.toThrow(rawFakeSecret);

    // Missing execution.usage OR missing execution entirely MUST NOT crash for EITHER Agent or Socrates!
    mode = 'no_usage';
    const noUsageRes = await executeAgentNode(baseAgentInput);
    expect(noUsageRes.actualInputTokens).toBeGreaterThanOrEqual(1_000);
    expect(noUsageRes.actualMicroUsd).toBeGreaterThan(0);
    const socNoUsageRes = await executeSocratesReview({
      route: baseAgentInput.route,
      prompt: 'Verify',
      roleId: 'socrates',
      estimatedInputTokens: 800,
      maxOutputTokens: 400,
      signal: ac2.signal,
    });
    expect(socNoUsageRes.actualMicroUsd).toBeGreaterThan(0);

    mode = 'no_execution';
    const noExecRes = await executeAgentNode(baseAgentInput);
    expect(noExecRes.servedModel).toBe('gemini-2.5-flash');
    expect(noExecRes.actualMicroUsd).toBeGreaterThan(0);
    const socNoExecRes = await executeSocratesReview({
      route: baseAgentInput.route,
      prompt: 'Verify',
      roleId: 'socrates',
      estimatedInputTokens: 800,
      maxOutputTokens: 400,
      signal: ac2.signal,
    });
    expect(socNoExecRes.servedModel).toBe('gemini-2.5-flash');
    expect(socNoExecRes.actualMicroUsd).toBeGreaterThan(0);

    // Engine-R2 N-1 & P2-2b: Legacy DB row with hostToolsEnabled=true is sanitized on boot AND forced false at runtime;
    // raw secret thrown in executor is redacted in BOTH getRunResult AND onRunProgress snapshots!
    const db = makeMemWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const gate = new UnifiedActionGate(db, {
      hmacSecret: Buffer.alloc(32, 0x77),
      confirmWithOwner: async () => ({ approved: true, reviewerId: 'owner-1', note: 'ok' }),
    });
    // Boot once to create schema, then directly insert a pre-G2 legacy workflow with hostToolsEnabled: true!
    new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate: gate,
      executeAgentNode: async () => ({ output: {}, actualMicroUsd: 1, actualInputTokens: 1, actualOutputTokens: 1 }),
    });
    const legacyWf: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-legacy-host-tools',
      name: 'Legacy Builder Host Tools',
      description: 'Pre-G2 row',
      department: 'engineering',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'Start', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        {
          id: 'a1',
          kind: 'agent_step',
          label: 'Builder',
          position: { x: 100, y: 0 },
          config: { roleId: 'builder', tier: 'T2', promptTemplate: 'Build', sensitivity: 'internal', hostToolsEnabled: true },
        },
      ],
      edges: [{ id: 'e1', source: 't1', target: 'a1', sourceHandle: 'default' }],
    };
    db.run(
      `INSERT INTO workflow_definitions (id, name, department, version, graph_digest, definition_json, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'legacy-digest', ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
      legacyWf.id,
      legacyWf.name,
      legacyWf.department,
      JSON.stringify(legacyWf),
    );

    const observedHostTools: boolean[] = [];
    const streamedSnapshots: Array<{ status: string; errors: string[] }> = [];
    let throwSecretOnAgent = false;
    const bootedEngine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate: gate,
      onRunProgress: (snap) => {
        streamedSnapshots.push({
          status: snap.status,
          errors: snap.nodeTraces.map((t) => t.error ?? '').filter(Boolean),
        });
      },
      executeAgentNode: async (input) => {
        observedHostTools.push(input.config.hostToolsEnabled);
        if (throwSecretOnAgent) {
          throw new Error(`boom ${rawFakeSecret} phone 0912345678`);
        }
        return { output: { ok: true }, actualMicroUsd: 50, actualInputTokens: 50, actualOutputTokens: 20 };
      },
    });
    // Legacy stored row was migrated on boot AND runs with hostToolsEnabled=false!
    const storedAfterBoot = bootedEngine.getWorkflow(legacyWf.id)!;
    expect((storedAfterBoot.definition.nodes[1]!.config as { hostToolsEnabled: boolean }).hostToolsEnabled).toBe(false);
    const legacyRun = await bootedEngine.runWorkflow({ workflowId: legacyWf.id, workspaceId: 'ws-a', triggerTainted: true });
    expect(legacyRun.status).toBe('completed');
    expect(observedHostTools).toEqual([false]);

    // Independent runtime defense check: insert a SECOND legacy hostToolsEnabled=true row AFTER boot migration already ran!
    const runtimeLegacyWf: WorkflowDefinition = { ...legacyWf, id: 'wf-runtime-legacy-host-tools' };
    db.run(
      `INSERT INTO workflow_definitions (id, name, department, version, graph_digest, definition_json, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'runtime-legacy-digest', ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
      runtimeLegacyWf.id,
      runtimeLegacyWf.name,
      runtimeLegacyWf.department,
      JSON.stringify(runtimeLegacyWf),
    );
    const runtimeLegacyRun = await bootedEngine.runWorkflow({
      workflowId: runtimeLegacyWf.id,
      workspaceId: 'ws-a',
      triggerTainted: true,
    });
    expect(runtimeLegacyRun.status).toBe('completed');
    expect(observedHostTools).toEqual([false, false]); // Runtime override blocked hostTools even without boot migration!

    // P2-2b: Raw secret & phone thrown inside executor are redacted in getRunResult AND EVERY onRunProgress snapshot!
    throwSecretOnAgent = true;
    const failedRun = await bootedEngine.runWorkflow({ workflowId: legacyWf.id, workspaceId: 'ws-a', triggerTainted: false });
    expect(failedRun.status).toBe('failed');
    const persistedFail = bootedEngine.getRunResult(failedRun.runId)!;
    const persistedErr = persistedFail.nodeTraces.find((t) => t.error)?.error ?? '';
    expect(persistedErr).toContain('«redacted»');
    expect(persistedErr).not.toContain(rawFakeSecret);
    expect(persistedErr).not.toContain('0912345678');
    expect(streamedSnapshots.length).toBeGreaterThan(0);
    expect(
      streamedSnapshots.every((s) => {
        const joined = s.errors.join(' ');
        return !joined.includes(rawFakeSecret) && !joined.includes('0912345678');
      }),
    ).toBe(true);
    const lastStreamErr = streamedSnapshots[streamedSnapshots.length - 1]?.errors.join(' ') ?? '';
    expect(lastStreamErr).toContain('«redacted»');

    // P3-1: createWorkspaceScopedProgressSender asserts exact channel, cross-workspace, null workspace, null/destroyed window & webContents, and absorbs throws!
    let activeWs: string | null = 'ws-a';
    let winPresent = true;
    let winDestroyed = false;
    let wcDestroyed = false;
    let shouldThrowSend = false;
    const sentRecords: Array<{ channel: string; payload: unknown }> = [];
    const sender = createWorkspaceScopedProgressSender(
      () =>
        winPresent
          ? {
              isDestroyed: () => winDestroyed,
              webContents: {
                isDestroyed: () => wcDestroyed,
                send: (ch, payload) => {
                  if (shouldThrowSend) throw new Error('clone_error');
                  sentRecords.push({ channel: ch, payload });
                },
              },
            }
          : null,
      () => activeWs,
    );
    sender({ ...failedRun, workspaceId: 'ws-a' });
    expect(sentRecords).toHaveLength(1);
    expect(sentRecords[0]!.channel).toBe('workflow:runProgress');
    activeWs = 'ws-b';
    sender({ ...failedRun, workspaceId: 'ws-a' }); // Cross-workspace suppressed
    expect(sentRecords).toHaveLength(1);
    activeWs = null;
    sender({ ...failedRun, workspaceId: 'ws-a' }); // Null active workspace suppressed
    expect(sentRecords).toHaveLength(1);
    activeWs = 'ws-a';
    winPresent = false;
    sender({ ...failedRun, workspaceId: 'ws-a' }); // Null window suppressed
    expect(sentRecords).toHaveLength(1);
    winPresent = true;
    winDestroyed = true;
    sender({ ...failedRun, workspaceId: 'ws-a' }); // Destroyed window suppressed
    expect(sentRecords).toHaveLength(1);
    winDestroyed = false;
    wcDestroyed = true;
    sender({ ...failedRun, workspaceId: 'ws-a' }); // Destroyed webContents suppressed
    expect(sentRecords).toHaveLength(1);
    wcDestroyed = false;
    shouldThrowSend = true;
    expect(() => sender({ ...failedRun, workspaceId: 'ws-a' })).not.toThrow();
  });
});
