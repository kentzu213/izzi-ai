/**
 * Slice G2 — Workflow IPC Hardening, Import Sanitization, Dynamic SSRF Blocklist,
 * Live Progress + Kill Switch AbortSignal, Workspace-Scoped Redacted Grants,
 * and Served-Model Fail-High Costing Tests.
 */
import { describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  WORKFLOW_MAX_JSON_BYTES,
  WORKFLOW_SCHEMA_VERSION,
  parseAndValidateWorkflowJson,
  type WorkflowDefinition,
} from '../../shared/workflow-types';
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
} from './workflow-engine';
import {
  isSafeTriggerPayloadRecord,
  registerWorkflowIpc,
} from './workflow-ipc';

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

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
  isTrustedMarketingSender: () => true,
}));

function makeMemWorkDb(): WorkDb {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  return new WorkDb(sqlite as unknown as WorkSqliteDatabase);
}

function makeSimpleApprovalWorkflow(id: string, opts?: { webhookUrl?: string }): WorkflowDefinition {
  const isWebhook = Boolean(opts?.webhookUrl);
  return {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id,
    name: `G2 Workflow ${id}`,
    description: 'Slice G2 test workflow',
    department: 'operations',
    version: 1,
    nodes: [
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
    ],
    edges: [
      { id: 'e1', source: 't1', target: 'a1', sourceHandle: 'default' },
      { id: 'e2', source: 'a1', target: 'h1', sourceHandle: 'default' },
      { id: 'e3', source: 'h1', target: 'c1', sourceHandle: 'approved' },
    ],
  };
}

describe('Slice G2 — Workflow Studio & IPC/SSRF/Costing Hardening', () => {
  it('G2-1: parseAndValidateWorkflowJson forces hostToolsEnabled=false, normalizes roleId, rejects read-only escalation & UTF-8 byte overflow', () => {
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
      ],
      edges: [{ id: 'e1', source: 't1', target: 'a1', sourceHandle: 'default' }],
    };

    const parsed = parseAndValidateWorkflowJson(JSON.stringify(importedBuilderWf));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.strippedHostToolsCount).toBe(1);
      const agentCfg = parsed.workflow.nodes[1]!.config as { roleId: string; hostToolsEnabled: boolean };
      expect(agentCfg.roleId).toBe('builder');
      expect(agentCfg.hostToolsEnabled).toBe(false);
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
    };
    expect(parseAndValidateWorkflowJson(JSON.stringify(badReadOnlyWf)).ok).toBe(false);

    // Multibyte UTF-8 payload under 128K chars but OVER 128 KB bytes MUST fail closed!
    const vietnameseChar = 'ệ'; // 3 bytes in UTF-8, 1 UTF-16 code unit
    const bigMultiByte = `{"x":"${vietnameseChar.repeat(Math.ceil(WORKFLOW_MAX_JSON_BYTES / 2))}"}`;
    expect(bigMultiByte.length).toBeLessThan(WORKFLOW_MAX_JSON_BYTES);
    expect(Buffer.byteLength(bigMultiByte, 'utf8')).toBeGreaterThan(WORKFLOW_MAX_JSON_BYTES);
    expect(parseAndValidateWorkflowJson(bigMultiByte).ok).toBe(false);
  });

  it('G2-2 & G2-3 & G2-7: workflow:run validates/caps triggerPayload & binds IPC workspaceId; workflow:listGrants enforces workspace isolation & secret/PII redaction; cancelRun clamps reason', async () => {
    ipcHandlers.clear();
    const db = makeMemWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    let activeWorkspace: string | null = 'ws-alpha';
    const gate = new UnifiedActionGate(db, {
      hmacSecret: Buffer.alloc(32, 0x42),
      enabledConnectorActions: ['social_draft_sandbox:social_draft_sandbox'],
      confirmWithOwner: async () => ({
        approved: true,
        reviewerId: 'owner-1',
        note: 'approved with token sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234 and phone 0912345678',
      }),
    });

    const seenWorkspaces: Array<string | undefined> = [];
    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate: gate,
      resolveWorkspaceId: () => activeWorkspace,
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
    expect(engine.saveWorkflow(wf).ok).toBe(true);

    registerWorkflowIpc(engine, gate, {
      getOwnerId: () => 'owner-1',
      resolveActiveWorkspaceId: () => activeWorkspace,
    });

    // Reject prototype pollution, excessive nesting, and >32KB triggerPayload!
    const runHandler = ipcHandlers.get('workflow:run')!;
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}');
    expect(isSafeTriggerPayloadRecord(protoPayload)).toBe(false);
    const resProto = (await runHandler({}, { workflowId: wf.id, triggerPayload: protoPayload })) as {
      ok: boolean;
      error?: string;
    };
    expect(resProto.ok).toBe(false);

    const deepPayload = { a: { b: { c: { d: { e: { f: { g: { h: { i: 'too-deep' } } } } } } } } };
    expect(isSafeTriggerPayloadRecord(deepPayload)).toBe(false);

    const oversizedPayload = { blob: 'x'.repeat(40 * 1024) };
    const resBig = (await runHandler({}, { workflowId: wf.id, triggerPayload: oversizedPayload })) as {
      ok: boolean;
      error?: string;
    };
    expect(resBig.ok).toBe(false);
    expect(resBig.error).toContain('32768');

    // Valid run in ws-alpha pauses at human_approval -> approve to mint grant with secret/PII in reviewerNote
    const resRunA = (await runHandler({}, { workflowId: wf.id, triggerPayload: { source: 'studio' } })) as {
      ok: boolean;
      result?: { runId: string; pendingApproval?: { nodeId: string; graphDigest: string; artifactDigest: string } };
    };
    expect(resRunA.ok).toBe(true);
    expect(seenWorkspaces[0]).toBe('ws-alpha');

    const resolveHandler = ipcHandlers.get('workflow:resolveApproval')!;
    const resApprA = (await resolveHandler({}, {
      runId: resRunA.result!.runId,
      nodeId: resRunA.result!.pendingApproval!.nodeId,
      expectedGraphDigest: resRunA.result!.pendingApproval!.graphDigest,
      expectedArtifactDigest: resRunA.result!.pendingApproval!.artifactDigest,
      approved: true,
    })) as { ok: boolean };
    expect(resApprA.ok).toBe(true);

    // listGrants in ws-alpha sees grant WITH HMAC stripped AND secret/PII redacted!
    const listGrantsHandler = ipcHandlers.get('workflow:listGrants')!;
    const grantsAlpha = listGrantsHandler({}, wf.id) as Array<Record<string, unknown>>;
    expect(grantsAlpha).toHaveLength(1);
    expect(grantsAlpha[0]!['hmacSignature']).toBeUndefined();
    expect(String(grantsAlpha[0]!['reviewerNote'])).not.toContain('sk-proj-');
    expect(String(grantsAlpha[0]!['reviewerNote'])).not.toContain('0912345678');

    // Switching active workspace to ws-beta MUST return 0 grants from ws-alpha!
    activeWorkspace = 'ws-beta';
    const grantsBeta = listGrantsHandler({}, wf.id) as Array<Record<string, unknown>>;
    expect(grantsBeta).toHaveLength(0);

    // Verify cancelRun clamps and sanitizes control/Bidi chars in reason
    const resRunB = (await runHandler({}, { workflowId: wf.id, triggerPayload: {} })) as {
      ok: boolean;
      result?: { runId: string };
    };
    expect(resRunB.ok).toBe(true);
    const cancelHandler = ipcHandlers.get('workflow:cancelRun')!;
    const hugeDirtyReason = `bad\u202E\nreason_${'z'.repeat(400)}`;
    const cancelRes = (await cancelHandler({}, resRunB.result!.runId, hugeDirtyReason)) as {
      ok: boolean;
      result?: { nodeTraces: Array<{ error?: string | null }> };
    };
    expect(cancelRes.ok).toBe(true);
    const errText = cancelRes.result!.nodeTraces.find((t) => t.error)?.error ?? '';
    expect(errText.length).toBeLessThanOrEqual(240);
    expect(errText).not.toContain('\n');
    expect(errText).not.toContain('\u202E');

    // Corrupted non-JSON branch_state_json must NOT crash json_extract SQL queries (json_valid guard!)
    db.run(`UPDATE workflow_run_state SET branch_state_json = '{broken' WHERE run_id = ?`, resRunB.result!.runId);
    expect(() => engine.listPendingApprovals({ workspaceId: 'ws-beta' })).not.toThrow();
    expect(() => engine.countPendingApprovals({ workspaceId: 'ws-beta' })).not.toThrow();
    expect(() => engine.listInDoubtGrants({ workspaceId: 'ws-beta' })).not.toThrow();
    expect(() => engine.countInDoubtGrants({ workspaceId: 'ws-beta' })).not.toThrow();
    expect(() => engine.listPublicGrants({ workspaceId: 'ws-beta' })).not.toThrow();
  });

  it('G2-4: live ssrfOptions getter dynamically blocks updated custom-provider host without restart', async () => {
    const db = makeMemWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const gate = new UnifiedActionGate(db, {
      hmacSecret: Buffer.alloc(32, 0x55),
      enabledConnectorActions: ['webhook_outbound:webhook_post'],
      confirmWithOwner: async () => ({ approved: true, reviewerId: 'owner-1', note: 'ok' }),
    });

    let customBaseUrl = 'https://router-initial.example.com:8443/v1';
    let transportCalls = 0;

    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate: gate,
      ssrfOptions: () => ({
        ...buildCustomProviderSsrfBlocklist(customBaseUrl),
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async () => {
          transportCalls += 1;
          return { statusCode: 200, headers: {}, body: '{"ok":true}' };
        },
      }),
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

    // Run 1: router-later.example.com is NOT the current custom provider -> allowed!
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

    // User updates custom provider settings at runtime to router-later.example.com!
    customBaseUrl = 'https://router-later.example.com/v1';

    // Run 2: SAME WorkflowEngine instance MUST immediately block router-later.example.com!
    const run2 = await engine.runWorkflow({ workflowId: wf.id, triggerTainted: false });
    const done2 = await engine.resolveHumanApproval({
      runId: run2.runId,
      nodeId: run2.pendingApproval!.nodeId,
      expectedGraphDigest: run2.pendingApproval!.graphDigest,
      expectedArtifactDigest: run2.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(done2.status).toBe('failed');
    expect(transportCalls).toBe(1); // Blocked BEFORE opening any socket!
    const connTrace = done2.nodeTraces.find((t) => t.nodeId === 'c1');
    expect(connTrace?.error).toContain('blocked_hostname');
  });

  it('G2-5: active Kill Switch immediately aborts in-flight executeAgentNode AbortSignal and streams progress snapshots', async () => {
    const db = makeMemWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const gate = new UnifiedActionGate(db, {
      hmacSecret: Buffer.alloc(32, 0x66),
      confirmWithOwner: async () => ({ approved: true, reviewerId: 'owner-1', note: 'ok' }),
    });

    const progressStatuses: string[] = [];
    let observedRunId: string | null = null;
    let signalAborted = false;
    let agentEntered!: () => void;
    const agentEnteredPromise = new Promise<void>((resolve) => {
      agentEntered = resolve;
    });

    const engine = new WorkflowEngine({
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
          if (input.signal.aborted) {
            signalAborted = true;
            reject(new Error('aborted_before_wait'));
            return;
          }
          input.signal.addEventListener(
            'abort',
            () => {
              signalAborted = true;
              reject(new Error('aborted_by_kill_switch'));
            },
            { once: true },
          );
        });
      },
    });

    const wf = makeSimpleApprovalWorkflow('wf-kill-switch');
    expect(engine.saveWorkflow(wf).ok).toBe(true);

    const runPromise = engine.runWorkflow({ workflowId: wf.id, triggerTainted: false });
    await agentEnteredPromise;

    expect(observedRunId).toBeTruthy();
    expect(progressStatuses).toContain('running');

    // Trigger Kill Switch while executeAgentNode is still in-flight!
    const cancelled = engine.cancelWorkflowRun(observedRunId!, 'founder_kill_switch');
    expect(cancelled.status).toBe('cancelled');
    expect(signalAborted).toBe(true);

    const finalRun = await runPromise;
    expect(finalRun.status).toBe('cancelled');
    expect(progressStatuses[progressStatuses.length - 1]).toBe('cancelled');

    // Also verify SSRF guard respects pre-aborted AbortSignal without sending request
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

  it('G2-6: computeActualModelUsageAndCost prices servedModel accurately and fails HIGH on unknown models & missing token usage', () => {
    // 1. Cheap requested model served by pricier known profile -> prices against pricier servedModel!
    const servedPricier = computeActualModelUsageAndCost({
      servedModel: 'claude-4-sonnet',
      requestedModel: 'gemini-2.5-flash',
      requestedFamily: 'google',
      fallbackMicroUsd: 900,
      reportedPromptTokens: 2_000,
      reportedCompletionTokens: 1_000,
      estimatedInputTokens: 2_000,
      maxOutputTokens: 1_000,
    });
    const cheapSameTokens = computeActualModelUsageAndCost({
      servedModel: 'gemini-2.5-flash',
      requestedModel: 'gemini-2.5-flash',
      requestedFamily: 'google',
      fallbackMicroUsd: 900,
      reportedPromptTokens: 2_000,
      reportedCompletionTokens: 1_000,
      estimatedInputTokens: 2_000,
      maxOutputTokens: 1_000,
    });
    expect(servedPricier.servedModel).toBe('claude-4-sonnet');
    expect(servedPricier.servedFamily).toBe('anthropic');
    expect(servedPricier.actualMicroUsd).toBeGreaterThan(cheapSameTokens.actualMicroUsd);

    // 2. Unknown served model / dated alias -> fails HIGH (max known profile rates) & classifies family accurately!
    const unknownClaudeAlias = computeActualModelUsageAndCost({
      servedModel: 'claude-sonnet-4-6-20260501',
      requestedModel: 'gemini-2.5-flash',
      requestedFamily: 'google',
      fallbackMicroUsd: 500,
      reportedPromptTokens: 10_000,
      reportedCompletionTokens: 5_000,
      estimatedInputTokens: 1_000,
      maxOutputTokens: 500,
    });
    expect(unknownClaudeAlias.servedFamily).toBe('anthropic');
    expect(unknownClaudeAlias.actualMicroUsd).toBeGreaterThan(servedPricier.actualMicroUsd);

    // 3. Missing/zero usage -> fails HIGH to max(estimated, ceil(chars / 4))!
    const missingUsage = computeActualModelUsageAndCost({
      servedModel: 'gemini-2.5-flash',
      requestedModel: 'gemini-2.5-flash',
      requestedFamily: 'google',
      fallbackMicroUsd: 500,
      reportedPromptTokens: null,
      reportedCompletionTokens: 0,
      estimatedInputTokens: 2_000,
      maxOutputTokens: 1_000,
      promptLengthChars: 12_000, // 3,000 tokens > 2,000 estimated!
      replyLengthChars: 400, // 100 tokens < 1,000 maxOutputTokens -> stays 1,000!
    });
    expect(missingUsage.actualInputTokens).toBe(3_000);
    expect(missingUsage.actualOutputTokens).toBe(1_000);
  });
});
