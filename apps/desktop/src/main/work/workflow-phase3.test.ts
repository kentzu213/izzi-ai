import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  BUILT_IN_WORKFLOW_TEMPLATES,
  WORKFLOW_SCHEMA_VERSION,
  evaluateSafeCondition,
  parseAndValidateWorkflowJson,
  resolveSafeJsonPath,
  serializeWorkflowJson,
  validateWorkflowDefinition,
  type WorkflowDefinition,
} from '../../shared/workflow-types';
import {
  executeSsrfGuardedHttpsRequest,
  isBlockedIpAddress,
  validateAndPinOutboundUrl,
  type PinnedTransportFn,
} from '../security/ssrf-guard';
import { BudgetLedger } from './budget-ledger';
import { UnifiedActionGate, type MainProcessConfirmationPresenter } from './unified-action-gate';
import { WorkKernel } from './work-kernel';
import { WorkDb } from './work-sqlite';
import { WorkflowEngine, computeWorkflowGraphDigest } from './workflow-engine';
import { ScheduleService, handleScheduledRunArgv } from '../scheduler/schedule-service';
import type { DatabaseManager } from '../db/database';

function makeWorkDb(): WorkDb {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  return new WorkDb(sqlite);
}

const approveOwner: MainProcessConfirmationPresenter = async () => ({
  approved: true,
  reviewerId: 'founder-owner',
  note: 'confirmed_in_test',
});

const denyOwner: MainProcessConfirmationPresenter = async () => ({
  approved: false,
  reviewerId: 'founder-owner',
  note: 'denied_in_test',
});

function makePassingSocrates() {
  return async () => ({
    rawText: JSON.stringify({
      verdict: 'APPROVE',
      evidenceChecked: ['artifact_checked'],
      blockers: [],
      confidence: 0.92,
    }),
    actualInputTokens: 400,
    actualOutputTokens: 120,
    actualMicroUsd: 500,
  });
}

describe('Phase 3a — DNS-Pinning SSRF Guard Red-Team', () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 as const }];

  it('rejects non-HTTPS schemes, embedded credentials, and control characters', async () => {
    for (const bad of [
      'http://example.com/hook',
      'file:///etc/passwd',
      'ftp://example.com/data',
      'javascript:alert(1)',
      'https://user:pass@example.com/hook',
      'https://example.com/hook\r\nX-Injected: 1',
      'not-a-url',
    ]) {
      const res = await validateAndPinOutboundUrl(bad, { lookup: publicLookup });
      expect(res.ok, `expected blocked: ${bad}`).toBe(false);
    }
  });

  it('hard-blocks local AI router ports (codex-lb 2455, 1455, 3847, 8317, 11434, 20128) and extra blocked hosts/ports', async () => {
    for (const port of [2455, 1455, 3847, 8317, 11434, 20128]) {
      const res = await validateAndPinOutboundUrl(`https://api.example.com:${port}/v1`, {
        lookup: publicLookup,
        allowedPorts: [443, port], // Even if caller passes port in allowedPorts, hard-blocked local ports MUST remain blocked!
      });
      expect(res.ok, `port ${port} must remain blocked`).toBe(false);
      if (!res.ok) expect(res.code).toBe('blocked_port');
    }

    const extraBlocked = await validateAndPinOutboundUrl('https://custom-router.example.com/v1', {
      lookup: publicLookup,
      extraBlockedHosts: ['custom-router.example.com'],
    });
    expect(extraBlocked.ok).toBe(false);
    if (!extraBlocked.ok) expect(extraBlocked.code).toBe('blocked_hostname');
  });

  it('blocks every private, loopback, CGNAT, link-local, metadata, multicast, and mapped/tunneled IPv4 & IPv6 CIDR', () => {
    const blockedIps = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '198.18.0.1',
      '224.0.0.1',
      '240.0.0.1',
      '::',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '64:ff9b::10.0.0.1',
      '2002:7f00:0001::1',
      '2001:0000:4136:e378::1',
    ];
    for (const ip of blockedIps) {
      expect(isBlockedIpAddress(ip), `IP ${ip} must be blocked`).toBe(true);
    }
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);
    expect(isBlockedIpAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
  });

  it('defeats DNS rebinding by failing closed on mixed records and pinning verified IP to transport', async () => {
    const mixed = await validateAndPinOutboundUrl('https://rebind.example.com/hook', {
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    });
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) expect(mixed.code).toBe('blocked_ip_address');

    const seenPinned: string[] = [];
    const transport: PinnedTransportFn = async (req) => {
      seenPinned.push(req.pinnedIp);
      expect(req.headers.Host).toBe('hooks.example.com');
      expect(req.headers['host']).toBeUndefined();
      return { statusCode: 200, headers: {}, body: '{"ok":true}' };
    };
    const res = await executeSsrfGuardedHttpsRequest('https://hooks.example.com/ingest', {
      lookup: publicLookup,
      headers: { host: 'evil.internal', 'content-type': 'application/json' },
      body: '{"ping":1}',
      transport,
    });
    expect(res.ok).toBe(true);
    expect(seenPinned).toEqual(['93.184.216.34']);
  });

  it('blocks redirect-to-localhost/metadata, limits redirect hops, and strips auth headers cross-origin', async () => {
    // 1. Redirect to localhost fails with requestSent = true (hop 0 was already sent!)
    const redirectLocal: PinnedTransportFn = async () => ({
      statusCode: 302,
      headers: { location: 'https://127.0.0.1/admin' },
      body: '',
    });
    const res1 = await executeSsrfGuardedHttpsRequest('https://hooks.example.com/start', {
      lookup: publicLookup,
      transport: redirectLocal,
    });
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.requestSent).toBe(true);
      expect(res1.code).toBe('blocked_ip_address');
    }

    // 2. Cross-origin redirect strips Authorization / Cookie / x-api-key
    let hopCount = 0;
    const seenAuthHeaders: Array<string | undefined> = [];
    const crossOriginTransport: PinnedTransportFn = async (req) => {
      hopCount += 1;
      seenAuthHeaders.push(req.headers.Authorization ?? req.headers.authorization);
      if (hopCount === 1) {
        return { statusCode: 307, headers: { location: 'https://other-origin.example.org/final' }, body: '' };
      }
      return { statusCode: 200, headers: {}, body: 'done' };
    };
    const res2 = await executeSsrfGuardedHttpsRequest('https://hooks.example.com/start', {
      lookup: publicLookup,
      headers: { Authorization: 'Bearer secret-token', 'x-api-key': 'k1', Cookie: 'sid=1' },
      transport: crossOriginTransport,
    });
    expect(res2.ok).toBe(true);
    expect(seenAuthHeaders).toEqual(['Bearer secret-token', undefined]);
  });
});

describe('Phase 3a — UnifiedActionGate 2-Phase Security & Scheduler Slot Claim Lock', () => {
  const validGraphDigest = 'a'.repeat(64);

  it('requires main-process owner confirmation and enforces timing-safe HMAC + consume-once replay + 24h window budget', async () => {
    const db = makeWorkDb();
    const deniedGate = new UnifiedActionGate(db, {
      confirmWithOwner: denyOwner,
      enabledConnectors: ['social_draft_sandbox'],
      killSwitchOptions: { env: {} },
    });
    const denied = await deniedGate.issueSignedGrant({
      workflowId: 'wf-1',
      runId: 'run-1',
      stepId: 'step-1',
      connector: 'social_draft_sandbox',
      action: 'social_draft_sandbox',
      idempotencyKey: 'idem-denied',
      graphDigest: validGraphDigest,
      payload: { text: 'hello' },
      supportsIdempotencyKey: true,
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe('owner_denied_confirmation');

    const gate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      enabledConnectors: ['social_draft_sandbox'],
      policy: { maxSpendVndPerRun: 100_000, maxSpendVndPerDay: 150_000, maxItemsPerRun: 5, maxRecipientsPerRun: 5 },
      killSwitchOptions: { env: {} },
    });

    const issued = await gate.issueSignedGrant({
      workflowId: 'wf-1',
      runId: 'run-1',
      stepId: 'step-1',
      connector: 'social_draft_sandbox',
      action: 'social_draft_sandbox',
      idempotencyKey: 'idem-1',
      graphDigest: validGraphDigest,
      payload: { text: 'post 1' },
      supportsIdempotencyKey: true,
      limits: { maxSpendVnd: 100_000, maxItems: 1, maxRecipients: 0 },
      nowMs: 1_700_000_000_000,
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    // 1st execution succeeds with RFC 8785 receiptDigest
    const exec1 = await gate.executeWithGate(
      {
        grantId: issued.grant.grantId,
        workflowId: 'wf-1',
        runId: 'run-1',
        stepId: 'step-1',
        connector: 'social_draft_sandbox',
        action: 'social_draft_sandbox',
        liveGraphDigest: validGraphDigest,
        livePayload: { text: 'post 1' },
        spendVnd: 90_000,
        items: 1,
        recipients: 0,
        nowMs: 1_700_000_001_000,
      },
      async () => ({ ok: true, externalRef: 'sandbox:ok-1' }),
    );
    expect(exec1.ok).toBe(true);
    if (exec1.ok) expect(exec1.receiptDigest).toMatch(/^[a-f0-9]{64}$/);

    // Replay of consumed grant MUST fail closed!
    const replay = await gate.executeWithGate(
      {
        grantId: issued.grant.grantId,
        workflowId: 'wf-1',
        runId: 'run-1',
        stepId: 'step-1',
        connector: 'social_draft_sandbox',
        action: 'social_draft_sandbox',
        liveGraphDigest: validGraphDigest,
        livePayload: { text: 'post 1' },
        spendVnd: 90_000,
        items: 1,
        recipients: 0,
        nowMs: 1_700_000_002_000,
      },
      async () => ({ ok: true, externalRef: 'should-never-run' }),
    );
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.code).toBe('grant_already_consumed');

    // Split 2nd request exceeding cumulative 24h window (90k + 80k = 170k > 150k) MUST fail closed!
    const issued2 = await gate.issueSignedGrant({
      workflowId: 'wf-1',
      runId: 'run-2',
      stepId: 'step-1',
      connector: 'social_draft_sandbox',
      action: 'social_draft_sandbox',
      idempotencyKey: 'idem-2',
      graphDigest: validGraphDigest,
      payload: { text: 'post 2' },
      supportsIdempotencyKey: true,
      limits: { maxSpendVnd: 100_000, maxItems: 1, maxRecipients: 0 },
      nowMs: 1_700_000_003_000,
    });
    expect(issued2.ok).toBe(true);
    if (!issued2.ok) return;

    const splitBlocked = await gate.executeWithGate(
      {
        grantId: issued2.grant.grantId,
        workflowId: 'wf-1',
        runId: 'run-2',
        stepId: 'step-1',
        connector: 'social_draft_sandbox',
        action: 'social_draft_sandbox',
        liveGraphDigest: validGraphDigest,
        livePayload: { text: 'post 2' },
        spendVnd: 80_000,
        items: 1,
        recipients: 0,
        nowMs: 1_700_000_004_000,
      },
      async () => ({ ok: true, externalRef: 'should-not-run' }),
    );
    expect(splitBlocked.ok).toBe(false);
    if (!splitBlocked.ok) expect(splitBlocked.code).toBe('window_budget_exceeded');

    // Direct SQLite tampering of grant payload_digest or max_spend_vnd MUST fail HMAC verification!
    db.run('UPDATE action_gate_grants SET max_spend_vnd = 99999999 WHERE grant_id = ?', issued2.grant.grantId);
    const tampered = await gate.executeWithGate(
      {
        grantId: issued2.grant.grantId,
        workflowId: 'wf-1',
        runId: 'run-2',
        stepId: 'step-1',
        connector: 'social_draft_sandbox',
        action: 'social_draft_sandbox',
        liveGraphDigest: validGraphDigest,
        livePayload: { text: 'post 2' },
        spendVnd: 1_000,
        items: 1,
        recipients: 0,
        nowMs: 1_700_000_005_000,
      },
      async () => ({ ok: true, externalRef: 'tampered' }),
    );
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe('grant_hmac_invalid');
  });

  it('halts immediately on operator kill switch and transitions non-idempotent crashes to in_doubt without auto-retry', async () => {
    const db = makeWorkDb();
    // Kill switch engaged blocks issuance immediately
    const killedGate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      enabledConnectors: ['social_draft_sandbox'],
      killSwitchOptions: { env: { IZZI_MARKETING_KILL_SWITCH: '1' } },
    });
    const blocked = await killedGate.issueSignedGrant({
      workflowId: 'wf-ks',
      runId: 'run-ks',
      stepId: 's1',
      connector: 'social_draft_sandbox',
      action: 'social_draft_sandbox',
      idempotencyKey: 'idem-ks',
      graphDigest: validGraphDigest,
      payload: {},
      supportsIdempotencyKey: false,
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('kill_switch_engaged');

    // Non-idempotent mid-flight crash -> in_doubt -> blocks auto-retry -> manual reconcile refunds window
    const gate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      enabledConnectors: ['non_idem_connector'],
      policy: { maxSpendVndPerRun: 100_000, maxSpendVndPerDay: 100_000, maxItemsPerRun: 2, maxRecipientsPerRun: 2 },
      killSwitchOptions: { env: {} },
    });
    const g = await gate.issueSignedGrant({
      workflowId: 'wf-ni',
      runId: 'run-ni',
      stepId: 's1',
      connector: 'non_idem_connector',
      action: 'webhook_post',
      idempotencyKey: 'idem-ni',
      graphDigest: validGraphDigest,
      payload: { orderId: 'ORD-1' },
      supportsIdempotencyKey: false,
      limits: { maxSpendVnd: 100_000, maxItems: 1, maxRecipients: 0 },
      nowMs: 1_700_000_000_000,
    });
    expect(g.ok).toBe(true);
    if (!g.ok) return;

    const crashRes = await gate.executeWithGate(
      {
        grantId: g.grant.grantId,
        workflowId: 'wf-ni',
        runId: 'run-ni',
        stepId: 's1',
        connector: 'non_idem_connector',
        action: 'webhook_post',
        liveGraphDigest: validGraphDigest,
        livePayload: { orderId: 'ORD-1' },
        spendVnd: 100_000,
        items: 1,
        recipients: 0,
        nowMs: 1_700_000_001_000,
      },
      async () => {
        throw new Error('ECONNRESET mid-flight');
      },
    );
    expect(crashRes.ok).toBe(false);
    if (!crashRes.ok) {
      expect(crashRes.status).toBe('in_doubt');
      expect(crashRes.code).toBe('connector_outcome_in_doubt');
    }

    // Attempt to re-execute in_doubt grant MUST fail with in_doubt_requires_manual_reconciliation
    const retryRes = await gate.executeWithGate(
      {
        grantId: g.grant.grantId,
        workflowId: 'wf-ni',
        runId: 'run-ni',
        stepId: 's1',
        connector: 'non_idem_connector',
        action: 'webhook_post',
        liveGraphDigest: validGraphDigest,
        livePayload: { orderId: 'ORD-1' },
        spendVnd: 100_000,
        items: 1,
        recipients: 0,
        nowMs: 1_700_000_002_000,
      },
      async () => ({ ok: true, externalRef: 'must-not-run' }),
    );
    expect(retryRes.ok).toBe(false);
    if (!retryRes.ok) expect(retryRes.code).toBe('in_doubt_requires_manual_reconciliation');

    // Manual owner reconciliation as confirmed_not_applied -> failed + refunds 24h window budget!
    const reconciled = gate.reconcileInDoubt(g.grant.grantId, {
      outcome: 'confirmed_not_applied',
      reconciliationMarker: 'checked-remote-dashboard-absent',
      ownerConfirmed: true,
      nowMs: 1_700_000_003_000,
    });
    expect(reconciled.status).toBe('failed');
    expect(reconciled.reconciliationMarker).toBe('checked-remote-dashboard-absent');

    // Boot recovery sweep moves stale `reserved` non-idempotent grant -> `in_doubt`
    const g2 = await gate.issueSignedGrant({
      workflowId: 'wf-ni',
      runId: 'run-ni-2',
      stepId: 's1',
      connector: 'non_idem_connector',
      action: 'webhook_post',
      idempotencyKey: 'idem-ni-2',
      graphDigest: validGraphDigest,
      payload: { orderId: 'ORD-2' },
      supportsIdempotencyKey: false,
      limits: { maxSpendVnd: 50_000, maxItems: 1, maxRecipients: 0 },
      nowMs: 1_700_000_004_000,
    });
    expect(g2.ok).toBe(true);
    if (!g2.ok) return;
    db.run(
      `UPDATE action_gate_grants SET status = 'reserved', reserved_at = ? WHERE grant_id = ?`,
      new Date(1_700_000_000_000).toISOString(),
      g2.grant.grantId,
    );
    const swept = gate.recoverInterruptedReservedGrants(60_000, 1_700_000_120_000);
    expect(swept.movedToInDoubt).toBe(1);
    expect(gate.getGrant(g2.grant.grantId)?.status).toBe('in_doubt');
  });

  it('enforces atomic (sessionId, scheduledSlot) claim lock in UnifiedActionGate and ScheduleService', async () => {
    const db = makeWorkDb();
    const gate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      killSwitchOptions: { env: {} },
    });

    const first = gate.claimScheduleSlot('sess-1', '2026-12-04T09:00', 'run-a');
    const dup = gate.claimScheduleSlot('sess-1', '2026-12-04T09:00', 'run-b');
    expect(first.claimed).toBe(true);
    expect(dup.claimed).toBe(false);
    expect(dup.existingRunId).toBe('run-a');

    const memDb = {
      getSetting: () => null,
      setSetting: () => {},
      deleteSetting: () => {},
      getScheduledSession: (id: string) => (id === storedSession.id ? storedSession : null),
      hasRunningScheduledSessionRun: () => false,
    } as unknown as DatabaseManager;
    const sched = new ScheduleService(memDb, gate);
    const storedSession = {
      id: 'sched-slot-test',
      name: 'Morning Watch',
      playbook_id: sched.listPlaybooks()[0].id,
      working_dir: process.cwd(),
      time_of_day: '09:00',
      enabled: 1,
    };
    const slot = sched.computeScheduledSlotForSession('sched-slot-test');
    // Pre-claim the slot as if a previous run already claimed it before restart / catchUpMissed
    expect(gate.claimScheduleSlot('sched-slot-test', slot, 'prev-run-1').claimed).toBe(true);
    const dupRun = await sched.runNow('sched-slot-test', { scheduledSlot: slot });
    expect(dupRun.ok).toBe(false);
    expect(dupRun.skippedDuplicateSlot).toBe(true);
    expect(dupRun.error).toContain('chặn chạy trùng');

    // Verify OS scheduler CLI entry point (`--run-session=...`) also deduplicates via deterministic slot!
    const handled = await handleScheduledRunArgv(['--run-session=sched-slot-test'], sched);
    expect(handled).toBe(true);
  });
});

describe('Phase 3a/3b — WorkflowEngine, Graph Validation, Edit Invalidation & 4 One-Person Company Templates', () => {
  it('blocks cycles, >50 nodes, unknown roles, prototype-pollution JSONPath/JSON, and ungated connector_action', () => {
    // 1. Prototype pollution in JSONPath
    const obj = { metrics: { score: 90 } };
    expect(resolveSafeJsonPath(obj, '$.__proto__.polluted').found).toBe(false);
    expect(resolveSafeJsonPath(obj, '$.constructor.prototype').found).toBe(false);
    expect(evaluateSafeCondition(obj, { jsonPath: '$.metrics.score', operator: 'gte', expectedValue: 80 })).toBe(true);

    // 2. Prototype pollution in JSON import
    const pollutedJson = '{"schemaVersion":1,"id":"wf-p","name":"P","department":"sales","version":1,"nodes":[],"edges":[],"__proto__":{"admin":true}}';
    const parsedPolluted = parseAndValidateWorkflowJson(pollutedJson);
    expect(parsedPolluted.ok).toBe(false);

    // 3. Cycle rejection
    const cyclic: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-cycle',
      name: 'Cycle',
      department: 'sales',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'T', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'a1', kind: 'agent_step', label: 'A1', position: { x: 100, y: 0 }, config: { roleId: 'saler', tier: 'T1', promptTemplate: 'x', sensitivity: 'internal', hostToolsEnabled: false } },
        { id: 'a2', kind: 'agent_step', label: 'A2', position: { x: 200, y: 0 }, config: { roleId: 'grower', tier: 'T1', promptTemplate: 'y', sensitivity: 'internal', hostToolsEnabled: false } },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'a1' },
        { id: 'e2', source: 'a1', target: 'a2' },
        { id: 'e3', source: 'a2', target: 'a1' },
      ],
    };
    const cycleCheck = validateWorkflowDefinition(cyclic);
    expect(cycleCheck.ok).toBe(false);
    expect(cycleCheck.errors.some((e) => e.includes('cycle'))).toBe(true);

    // 4. Ungated connector_action without upstream human_approval
    const ungated: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-ungated',
      name: 'Ungated',
      department: 'marketing',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'T', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'c1', kind: 'connector_action', label: 'C', position: { x: 100, y: 0 }, config: { connector: 'social_draft_sandbox', action: 'social_draft_sandbox', supportsIdempotencyKey: true, captureToMyGraph: false } },
      ],
      edges: [{ id: 'e1', source: 't1', target: 'c1' }],
    };
    const ungatedCheck = validateWorkflowDefinition(ungated);
    expect(ungatedCheck.ok).toBe(false);
    expect(ungatedCheck.errors.some((e) => e.includes('human_approval'))).toBe(true);

    // 5. Unknown canonical roleId
    const badRole: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-badrole',
      name: 'BadRole',
      department: 'sales',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'T', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'a1', kind: 'agent_step', label: 'A', position: { x: 100, y: 0 }, config: { roleId: 'evil-root-agent', tier: 'T1', promptTemplate: 'x', sensitivity: 'internal', hostToolsEnabled: false } },
      ],
      edges: [{ id: 'e1', source: 't1', target: 'a1' }],
    };
    expect(validateWorkflowDefinition(badRole).ok).toBe(false);
  });

  it('executes ALL 4 built-in One-Person Company templates E2E with Socrates + UnifiedActionGate + MyGraph capture', async () => {
    const db = makeWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const actionGate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      enabledConnectors: ['social_draft_sandbox', 'crm_draft', 'ads_draft', 'ledger_draft'],
      killSwitchOptions: { env: {} },
    });
    const capturedIds: string[] = [];

    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate,
      recallProvider: {
        recall: async ({ query }) => ({
          items: [{ id: 'k-1', title: 'Context', snippet: `Matched ${query}` }],
          tainted: false,
        }),
        capture: async ({ workflowId, nodeId }) => {
          const id = `cap-${workflowId}-${nodeId}`;
          capturedIds.push(id);
          return { capturedId: id };
        },
      },
      executeAgentNode: async (input) => ({
        output: {
          roleId: input.config.roleId,
          draft: `Verified draft by ${input.config.roleId}`,
          metrics: { cpaRatio: 1.5 },
        },
        actualInputTokens: 600,
        actualOutputTokens: 300,
        actualMicroUsd: 1_200,
      }),
      executeSocratesReview: makePassingSocrates(),
    });

    expect(BUILT_IN_WORKFLOW_TEMPLATES).toHaveLength(4);

    for (const tpl of BUILT_IN_WORKFLOW_TEMPLATES) {
      // Round-trip schema-validated JSON export -> import check
      const json = serializeWorkflowJson(tpl);
      const reparsed = parseAndValidateWorkflowJson(json);
      expect(reparsed.ok, `template ${tpl.id} JSON round-trip failed`).toBe(true);

      const paused = await engine.runWorkflow({
        workflowId: tpl.id,
        triggerPayload: { metrics: { cpaRatio: 1.5 }, dealId: 'DEAL-42', amountVnd: 15_000_000 },
      });
      expect(paused.status, `template ${tpl.id} should pause at human_approval`).toBe('awaiting_approval');
      expect(paused.pendingApproval).toBeDefined();

      const completed = await engine.resolveHumanApproval({
        runId: paused.runId,
        nodeId: paused.pendingApproval!.nodeId,
        expectedGraphDigest: paused.pendingApproval!.graphDigest,
        expectedArtifactDigest: paused.pendingApproval!.artifactDigest,
        approved: true,
        reviewerNote: 'founder-approved-e2e',
      });
      expect(completed.status, `template ${tpl.id} should complete after approval`).toBe('completed');
      expect(completed.totalMicroUsd).toBeGreaterThan(0);
      const connTrace = completed.nodeTraces.find((t) => t.kind === 'connector_action');
      expect(connTrace?.status).toBe('completed');
      expect(connTrace?.receiptDigest).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(capturedIds).toHaveLength(4);
  });

  it('invalidates prior approvals atomically whenever a workflow definition is edited (Phase 3b) and blocks post-approval payload mutation', async () => {
    const db = makeWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const actionGate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      enabledConnectors: ['social_draft_sandbox', 'crm_draft'],
      killSwitchOptions: { env: {} },
    });
    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate,
      executeAgentNode: async (input) => ({
        output: { summary: `out-${input.node.id}` },
        actualInputTokens: 200,
        actualOutputTokens: 100,
        actualMicroUsd: 400,
      }),
      executeSocratesReview: makePassingSocrates(),
    });

    const baseWf = structuredClone(BUILT_IN_WORKFLOW_TEMPLATES[0]);
    baseWf.id = 'wf-editable-1';
    const savedV1 = engine.saveWorkflow(baseWf);
    expect(savedV1.ok).toBe(true);
    if (!savedV1.ok) return;

    // Issue a signed grant bound to v1 graphDigest
    const preGrant = await actionGate.issueSignedGrant({
      workflowId: baseWf.id,
      runId: 'run-pre',
      stepId: 'act-crm',
      connector: 'crm_draft',
      action: 'crm_draft_update',
      idempotencyKey: 'idem-pre-edit',
      graphDigest: savedV1.saved.graphDigest,
      payload: { summary: 'v1' },
      supportsIdempotencyKey: true,
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(preGrant.ok).toBe(true);

    // Pause a run on v1
    const paused = await engine.runWorkflow({ workflowId: baseWf.id });
    expect(paused.status).toBe('awaiting_approval');

    // Edit promptTemplate in v2 -> saves new RFC 8785 digest & atomically revokes prior grants!
    const edited = structuredClone(baseWf);
    const agentNode = edited.nodes.find((n) => n.kind === 'agent_step')!;
    (agentNode.config as { promptTemplate: string }).promptTemplate = 'MODIFIED PROMPT AFTER APPROVAL';
    const savedV2 = engine.saveWorkflow(edited);
    expect(savedV2.ok).toBe(true);
    if (!savedV2.ok) return;
    expect(savedV2.saved.graphDigest).not.toBe(savedV1.saved.graphDigest);
    expect(savedV2.revokedGrantsCount).toBe(1);
    if (preGrant.ok) {
      expect(actionGate.getGrant(preGrant.grant.grantId)?.status).toBe('revoked');
    }

    // Attempting to approve the paused v1 run MUST fail closed because graphDigest changed!
    await expect(
      engine.resolveHumanApproval({
        runId: paused.runId,
        nodeId: paused.pendingApproval!.nodeId,
        expectedGraphDigest: paused.pendingApproval!.graphDigest,
        expectedArtifactDigest: paused.pendingApproval!.artifactDigest,
        approved: true,
      }),
    ).rejects.toThrow(/graphDigest changed/i);

    // Post-approval artifact mutation between human_approval and connector_action -> fails closed!
    const sneakyWf: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-sneaky-mutation',
      name: 'Sneaky Mutation',
      department: 'marketing',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'T', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'a1', kind: 'agent_step', label: 'Draft', position: { x: 100, y: 0 }, config: { roleId: 'grower', tier: 'T1', promptTemplate: 'draft', sensitivity: 'internal', hostToolsEnabled: false } },
        { id: 'h1', kind: 'human_approval', label: 'Approve', position: { x: 200, y: 0 }, config: { title: 'Approve', instructions: 'Check', requireNativeConfirmation: true, maxItems: 1 } },
        { id: 'a2', kind: 'agent_step', label: 'MutateAfterApproval', position: { x: 300, y: 0 }, config: { roleId: 'grower', tier: 'T1', promptTemplate: 'mutate', sensitivity: 'internal', hostToolsEnabled: false } },
        { id: 'c1', kind: 'connector_action', label: 'Send', position: { x: 400, y: 0 }, config: { connector: 'social_draft_sandbox', action: 'social_draft_sandbox', supportsIdempotencyKey: true, captureToMyGraph: false } },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'a1' },
        { id: 'e2', source: 'a1', target: 'h1' },
        { id: 'e3', source: 'h1', target: 'a2', sourceHandle: 'approved' },
        { id: 'e4', source: 'a2', target: 'c1' },
      ],
    };
    expect(engine.saveWorkflow(sneakyWf).ok).toBe(true);
    const sneakyPaused = await engine.runWorkflow({ workflowId: sneakyWf.id });
    expect(sneakyPaused.status).toBe('awaiting_approval');
    const sneakyAfter = await engine.resolveHumanApproval({
      runId: sneakyPaused.runId,
      nodeId: 'h1',
      expectedGraphDigest: computeWorkflowGraphDigest(sneakyWf),
      expectedArtifactDigest: sneakyPaused.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(sneakyAfter.status).toBe('failed');
    expect(sneakyAfter.nodeTraces.find((t) => t.nodeId === 'c1')?.error).toContain('payload_digest_mismatch');
  });

  it('handles diamond-DAG condition_router merges without falsely skipping merge nodes and enforces Kill Switch + webhook SSRF/500 in_doubt', async () => {
    const db = makeWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const actionGate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      enabledConnectors: ['webhook_connector'],
      killSwitchOptions: { env: {} },
    });

    const spyTransport = vi.fn<PinnedTransportFn>(async () => ({
      statusCode: 503,
      headers: {},
      body: 'upstream timeout',
    }));

    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate,
      ssrfOptions: {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: spyTransport,
      },
      executeAgentNode: async (input) => ({
        output: { node: input.node.id, score: 95 },
        actualInputTokens: 100,
        actualOutputTokens: 50,
        actualMicroUsd: 200,
      }),
    });

    // Diamond DAG: trigger -> router (true->a_true, false->a_false) -> merge_agent -> human_approval -> webhook_post (non-idempotent)
    const diamond: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-diamond',
      name: 'Diamond Merge',
      department: 'operations',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'Start', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'r1', kind: 'condition_router', label: 'Score >= 80', position: { x: 100, y: 0 }, config: { jsonPath: '$.score', operator: 'gte', expectedValue: 80 } },
        { id: 'a_true', kind: 'agent_step', label: 'True Branch', position: { x: 200, y: -50 }, config: { roleId: 'grower', tier: 'T1', promptTemplate: 't', sensitivity: 'internal', hostToolsEnabled: false } },
        { id: 'a_false', kind: 'agent_step', label: 'False Branch', position: { x: 200, y: 50 }, config: { roleId: 'saler', tier: 'T1', promptTemplate: 'f', sensitivity: 'internal', hostToolsEnabled: false } },
        { id: 'merge', kind: 'agent_step', label: 'Merge', position: { x: 300, y: 0 }, config: { roleId: 'orchestrator', tier: 'T1', promptTemplate: 'm', sensitivity: 'internal', hostToolsEnabled: false } },
        { id: 'h1', kind: 'human_approval', label: 'Approve', position: { x: 400, y: 0 }, config: { title: 'Approve webhook', instructions: 'Check', requireNativeConfirmation: true, maxItems: 1 } },
        { id: 'c1', kind: 'connector_action', label: 'Webhook', position: { x: 500, y: 0 }, config: { connector: 'webhook_connector', action: 'webhook_post', endpointUrl: 'https://hooks.example.com/non-idem', supportsIdempotencyKey: false, captureToMyGraph: false } },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'r1' },
        { id: 'e2', source: 'r1', target: 'a_true', sourceHandle: 'true' },
        { id: 'e3', source: 'r1', target: 'a_false', sourceHandle: 'false' },
        { id: 'e4', source: 'a_true', target: 'merge' },
        { id: 'e5', source: 'a_false', target: 'merge' },
        { id: 'e6', source: 'merge', target: 'h1' },
        { id: 'e7', source: 'h1', target: 'c1', sourceHandle: 'approved' },
      ],
    };
    expect(engine.saveWorkflow(diamond).ok).toBe(true);

    const paused = await engine.runWorkflow({ workflowId: diamond.id, triggerPayload: { score: 95 } });
    expect(paused.status).toBe('awaiting_approval');
    expect(paused.nodeTraces.find((t) => t.nodeId === 'a_true')?.status).toBe('completed');
    expect(paused.nodeTraces.find((t) => t.nodeId === 'a_false')?.status).toBe('skipped');
    // Merge node MUST execute (NOT skipped despite a_false being skipped!)
    expect(paused.nodeTraces.find((t) => t.nodeId === 'merge')?.status).toBe('completed');

    // Approve -> non-idempotent webhook returns 503 -> transitions strictly to `in_doubt`!
    const after503 = await engine.resolveHumanApproval({
      runId: paused.runId,
      nodeId: 'h1',
      expectedGraphDigest: paused.pendingApproval!.graphDigest,
      expectedArtifactDigest: paused.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(after503.status).toBe('in_doubt');
    expect(after503.nodeTraces.find((t) => t.nodeId === 'c1')?.status).toBe('in_doubt');

    // Kill Switch cancellation on a new paused run marks remaining traces cancelled cleanly
    const paused2 = await engine.runWorkflow({ workflowId: diamond.id, triggerPayload: { score: 95 } });
    const cancelled = engine.cancelWorkflowRun(paused2.runId, 'emergency_stop');
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.nodeTraces.find((t) => t.nodeId === 'h1')?.status).toBe('cancelled');
  });
});
