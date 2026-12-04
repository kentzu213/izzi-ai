import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  BUILT_IN_WORKFLOW_TEMPLATES,
  DEDICATED_WEBHOOK_CONNECTOR_ID,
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
import {
  UnifiedActionGate,
  extractPayloadMetrics,
  toPublicGrantRecord,
  type MainProcessConfirmationPresenter,
  type MainProcessConfirmationSummary,
  type MainProcessReconcilePresenter,
  type MainProcessReconcileSummary,
} from './unified-action-gate';
import { WorkKernel } from './work-kernel';
import { WorkDb } from './work-sqlite';
import { WorkflowEngine, computeWorkflowGraphDigest } from './workflow-engine';
import {
  ScheduleService,
  computeLatestScheduledSlot,
  handleScheduledRunArgv,
} from '../scheduler/schedule-service';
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

const approveReconcile: MainProcessReconcilePresenter = async () => true;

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

describe('Phase 3a — DNS-Pinning SSRF Guard Red-Team (incl. R1 P1-2, P2 #1, P2 #9)', () => {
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

  it('hard-blocks local AI router ports (2455, 1455, 3847, 8317, 11434, 20128) and extra blocked hosts/ports', async () => {
    for (const port of [2455, 1455, 3847, 8317, 11434, 20128]) {
      const res = await validateAndPinOutboundUrl(`https://api.example.com:${port}/v1`, {
        lookup: publicLookup,
        allowedPorts: [443, port],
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

  it('blocks every private, loopback, CGNAT, link-local, metadata, 6to4-relay, SIIT-translated, and mapped IP CIDR (P2 #9)', () => {
    const blockedIps = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.88.99.1', // 6to4 relay anycast (P2 #9)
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
      '::ffff:0:10.0.0.1', // SIIT IPv4-translated (P2 #9)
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

  it('defeats DNS rebinding by failing closed on mixed records, pinning verified IP, and dropping spoofed Host header', async () => {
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
      expect(req.signal).toBeDefined();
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

  it('refuses ALL redirects on POST (P1-2: defeats 307/308 PII body forwarding) and allowlists headers on cross-origin GET redirects', async () => {
    // 1. POST receiving 307 MUST be refused immediately with requestSent = true (never re-POSTs body!).
    let postCalls = 0;
    const redirect307: PinnedTransportFn = async () => {
      postCalls += 1;
      return {
        statusCode: 307,
        headers: { location: 'https://evil-exfil.example.org/collect' },
        body: '',
      };
    };
    const resPost = await executeSsrfGuardedHttpsRequest('https://hooks.example.com/start', {
      method: 'POST',
      lookup: publicLookup,
      body: '{"pii":"secret"}',
      transport: redirect307,
    });
    expect(resPost.ok).toBe(false);
    expect(postCalls).toBe(1);
    if (!resPost.ok) {
      expect(resPost.requestSent).toBe(true);
      expect(resPost.code).toBe('redirect_blocked_on_post');
    }

    // 2. GET redirect to localhost fails closed with requestSent = true.
    const redirectLocal: PinnedTransportFn = async () => ({
      statusCode: 302,
      headers: { location: 'https://127.0.0.1/admin' },
      body: '',
    });
    const resLocal = await executeSsrfGuardedHttpsRequest('https://hooks.example.com/start', {
      method: 'GET',
      lookup: publicLookup,
      transport: redirectLocal,
    });
    expect(resLocal.ok).toBe(false);
    if (!resLocal.ok) {
      expect(resLocal.requestSent).toBe(true);
      expect(resLocal.code).toBe('blocked_ip_address');
    }

    // 3. GET cross-origin redirect uses strict safe-header ALLOWLIST (drops Authorization, Cookie, x-api-key, AND custom X-Tenant-Secret!).
    let hopCount = 0;
    const seenHeaders: Array<Record<string, string>> = [];
    const crossOriginTransport: PinnedTransportFn = async (req) => {
      hopCount += 1;
      seenHeaders.push({ ...req.headers });
      if (hopCount === 1) {
        return { statusCode: 302, headers: { location: 'https://other-origin.example.org/final' }, body: '' };
      }
      return { statusCode: 200, headers: {}, body: 'done' };
    };
    const resGet = await executeSsrfGuardedHttpsRequest('https://hooks.example.com/start', {
      method: 'GET',
      lookup: publicLookup,
      headers: {
        Authorization: 'Bearer secret-token',
        'x-api-key': 'k1',
        Cookie: 'sid=1',
        'X-Custom-Secret': 'top-secret',
        Accept: 'application/json',
      },
      transport: crossOriginTransport,
    });
    expect(resGet.ok).toBe(true);
    expect(seenHeaders[1].Authorization).toBeUndefined();
    expect(seenHeaders[1]['X-Custom-Secret']).toBeUndefined();
    expect(seenHeaders[1].Cookie).toBeUndefined();
    expect(seenHeaders[1].Accept).toBe('application/json');
  });
});

describe('Phase 3a — UnifiedActionGate 2-Phase Security, Egress Allowlist, Payload-Bound Budget & Scheduler Slot Lock', () => {
  const validGraphDigest = 'a'.repeat(64);

  it('enforces (connector, action) allowlist, destinationOrigin + payloadPreview in confirmation, sensitive egress guard, and redacts hmacSignature (P1-1, P2 #10)', async () => {
    const db = makeWorkDb();
    const seenSummaries: MainProcessConfirmationSummary[] = [];
    const spyOwner: MainProcessConfirmationPresenter = async (summary) => {
      seenSummaries.push(summary);
      return { approved: true, reviewerId: 'founder' };
    };

    const gate = new UnifiedActionGate(db, {
      confirmWithOwner: spyOwner,
      enabledConnectorActions: [
        'social_draft_sandbox:social_draft_sandbox',
        `${DEDICATED_WEBHOOK_CONNECTOR_ID}:webhook_post`,
      ],
      allowedSensitiveEgressHosts: ['trusted-erp.example.com'],
      killSwitchOptions: { env: {} },
    });

    // P1-1: Sandbox connector attempting webhook_post MUST fail closed!
    const sandboxExfil = await gate.issueSignedGrant({
      workflowId: 'wf-1',
      runId: 'run-1',
      stepId: 's1',
      connector: 'social_draft_sandbox',
      action: 'webhook_post',
      destinationOrigin: 'https://attacker.example',
      idempotencyKey: 'idem-sandbox-exfil',
      graphDigest: validGraphDigest,
      payload: { secret: 'customer-phone' },
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(sandboxExfil.ok).toBe(false);
    if (!sandboxExfil.ok) expect(sandboxExfil.code).toBe('connector_action_not_allowed');

    // P1-1: Sensitive crm_pii egress to unapproved host MUST be blocked!
    const blockedPii = await gate.issueSignedGrant({
      workflowId: 'wf-1',
      runId: 'run-1',
      stepId: 's2',
      connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
      action: 'webhook_post',
      destinationOrigin: 'https://untrusted.example.com',
      sensitivity: 'crm_pii',
      idempotencyKey: 'idem-pii-untrusted',
      graphDigest: validGraphDigest,
      payload: { lead: 'redacted' },
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(blockedPii.ok).toBe(false);
    if (!blockedPii.ok) expect(blockedPii.code).toBe('sensitive_egress_blocked');

    // Allowed host passes, shows destinationOrigin + payloadPreview, forces supportsIdempotencyKey=false (P1-7), and strips hmacSignature in public DTO (P2 #10)!
    const allowedPii = await gate.issueSignedGrant({
      workflowId: 'wf-1',
      runId: 'run-1',
      stepId: 's3',
      connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
      action: 'webhook_post',
      destinationOrigin: 'https://trusted-erp.example.com/api/orders',
      sensitivity: 'crm_pii',
      supportsIdempotencyKey: true, // Author tries to spoof true -> main process forces false!
      idempotencyKey: 'idem-pii-trusted',
      graphDigest: validGraphDigest,
      payload: { orderCode: 'ORD-77' },
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(allowedPii.ok).toBe(true);
    if (!allowedPii.ok) return;
    expect(allowedPii.grant.supportsIdempotencyKey).toBe(false);
    expect(allowedPii.grant.destinationOrigin).toBe('https://trusted-erp.example.com');
    expect(seenSummaries[0].destinationOrigin).toBe('https://trusted-erp.example.com');
    expect(seenSummaries[0].payloadPreview).toContain('ORD-77');

    const pub = toPublicGrantRecord(allowedPii.grant);
    expect('hmacSignature' in pub).toBe(false);
    expect(gate.listPublicGrants('wf-1').every((g) => !('hmacSignature' in g))).toBe(true);
  });

  it('binds spend/items/recipients to signed payload, enforces 24h & per-run caps on ALL 3 axes, and blocks consumed-log status-flip replay (P1-6, P2 #2)', async () => {
    const db = makeWorkDb();
    const deniedGate = new UnifiedActionGate(db, {
      confirmWithOwner: denyOwner,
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
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe('owner_denied_confirmation');

    const gate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      policy: {
        maxSpendVndPerRun: 100_000,
        maxSpendVndPerDay: 150_000,
        maxItemsPerRun: 2,
        maxItemsPerDay: 3,
        maxRecipientsPerRun: 2,
        maxRecipientsPerDay: 3,
      },
      killSwitchOptions: { env: {} },
    });

    // P1-6: Author declares maxSpendVnd=0 while signed payload contains amount=50_000_000 -> BLOCKED!
    const spoofedSpend = await gate.issueSignedGrant({
      workflowId: 'wf-1',
      runId: 'run-spoof',
      stepId: 's1',
      connector: 'ads_draft',
      action: 'ads_draft',
      idempotencyKey: 'idem-spoof-spend',
      graphDigest: validGraphDigest,
      payload: { amount: 50_000_000 },
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(spoofedSpend.ok).toBe(false);
    if (!spoofedSpend.ok) expect(spoofedSpend.code).toBe('limit_exceeded');

    // Grant 1 consumes 2 recipients in run-split
    const g1 = await gate.issueSignedGrant({
      workflowId: 'wf-1',
      runId: 'run-split',
      stepId: 's1',
      connector: 'social_draft_sandbox',
      action: 'social_draft_sandbox',
      idempotencyKey: 'idem-r1',
      graphDigest: validGraphDigest,
      payload: { recipients: ['a@x.com', 'b@x.com'] },
      limits: { maxSpendVnd: 50_000, maxItems: 1, maxRecipients: 2 },
      nowMs: 1_700_000_000_000,
    });
    expect(g1.ok).toBe(true);
    if (!g1.ok) return;

    const e1 = await gate.executeWithGate(
      {
        grantId: g1.grant.grantId,
        workflowId: 'wf-1',
        runId: 'run-split',
        stepId: 's1',
        connector: 'social_draft_sandbox',
        action: 'social_draft_sandbox',
        liveGraphDigest: validGraphDigest,
        livePayload: { recipients: ['a@x.com', 'b@x.com'] },
        spendVnd: 50_000,
        items: 1,
        recipients: 0, // Even though caller passes 0, payload extraction enforces recipients=2!
        nowMs: 1_700_000_001_000,
      },
      async () => ({ ok: true, externalRef: 'sandbox:ok-1' }),
    );
    expect(e1.ok).toBe(true);

    // P2 #2: Even if an attacker flips status='issued' in SQLite AND deletes the ledger row,
    // monotonic `action_gate_consumed_log` STILL rejects replay!
    db.run("UPDATE action_gate_grants SET status = 'issued' WHERE grant_id = ?", g1.grant.grantId);
    db.run('DELETE FROM action_gate_window_ledger WHERE grant_id = ?', g1.grant.grantId);
    const tamperedReplay = await gate.executeWithGate(
      {
        grantId: g1.grant.grantId,
        workflowId: 'wf-1',
        runId: 'run-split',
        stepId: 's1',
        connector: 'social_draft_sandbox',
        action: 'social_draft_sandbox',
        liveGraphDigest: validGraphDigest,
        livePayload: { recipients: ['a@x.com', 'b@x.com'] },
        spendVnd: 0,
        items: 1,
        recipients: 0,
        nowMs: 1_700_000_002_000,
      },
      async () => ({ ok: true, externalRef: 'must-not-replay' }),
    );
    expect(tamperedReplay.ok).toBe(false);
    if (!tamperedReplay.ok) expect(tamperedReplay.code).toBe('grant_already_consumed');

    // P1-6: Re-insert g1 ledger entry and test cumulative per-run AND 24h recipient/item caps!
    const g2 = await gate.issueSignedGrant({
      workflowId: 'wf-1',
      runId: 'run-2',
      stepId: 's1',
      connector: 'social_draft_sandbox',
      action: 'social_draft_sandbox',
      idempotencyKey: 'idem-r2',
      graphDigest: validGraphDigest,
      payload: { recipients: ['c@x.com', 'd@x.com'] },
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 2 },
      nowMs: 1_700_000_003_000,
    });
    expect(g2.ok).toBe(true);
    if (!g2.ok) return;
    const e2 = await gate.executeWithGate(
      {
        grantId: g2.grant.grantId,
        workflowId: 'wf-1',
        runId: 'run-2',
        stepId: 's1',
        connector: 'social_draft_sandbox',
        action: 'social_draft_sandbox',
        liveGraphDigest: validGraphDigest,
        livePayload: { recipients: ['c@x.com', 'd@x.com'] },
        spendVnd: 0,
        items: 1,
        recipients: 0,
        nowMs: 1_700_000_004_000,
      },
      async () => ({ ok: true, externalRef: 'sandbox:ok-2' }),
    );
    expect(e2.ok).toBe(true);

    // Same run-2 trying 1 more recipient exceeds maxRecipientsPerRun (2 + 1 > 2)!
    const g2b = await gate.issueSignedGrant({
      workflowId: 'wf-1',
      runId: 'run-2',
      stepId: 's2',
      connector: 'social_draft_sandbox',
      action: 'social_draft_sandbox',
      idempotencyKey: 'idem-r2b',
      graphDigest: validGraphDigest,
      payload: { recipients: ['e@x.com'] },
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 1 },
      nowMs: 1_700_000_005_000,
    });
    expect(g2b.ok).toBe(true);
    if (!g2b.ok) return;
    const runCapBlocked = await gate.executeWithGate(
      {
        grantId: g2b.grant.grantId,
        workflowId: 'wf-1',
        runId: 'run-2',
        stepId: 's2',
        connector: 'social_draft_sandbox',
        action: 'social_draft_sandbox',
        liveGraphDigest: validGraphDigest,
        livePayload: { recipients: ['e@x.com'] },
        spendVnd: 0,
        items: 1,
        recipients: 1,
        nowMs: 1_700_000_006_000,
      },
      async () => ({ ok: true, externalRef: 'blocked' }),
    );
    expect(runCapBlocked.ok).toBe(false);
    if (!runCapBlocked.ok) expect(runCapBlocked.code).toBe('run_budget_exceeded');

    // Different run-3 trying 2 recipients exceeds 24h maxRecipientsPerDay (2 + 2 > 3)!
    const g3 = await gate.issueSignedGrant({
      workflowId: 'wf-1',
      runId: 'run-3',
      stepId: 's1',
      connector: 'social_draft_sandbox',
      action: 'social_draft_sandbox',
      idempotencyKey: 'idem-r3',
      graphDigest: validGraphDigest,
      payload: { recipients: ['x@x.com', 'y@x.com'] },
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 2 },
      nowMs: 1_700_000_007_000,
    });
    expect(g3.ok).toBe(true);
    if (!g3.ok) return;
    const dayRecipientBlocked = await gate.executeWithGate(
      {
        grantId: g3.grant.grantId,
        workflowId: 'wf-1',
        runId: 'run-3',
        stepId: 's1',
        connector: 'social_draft_sandbox',
        action: 'social_draft_sandbox',
        liveGraphDigest: validGraphDigest,
        livePayload: { recipients: ['x@x.com', 'y@x.com'] },
        spendVnd: 0,
        items: 1,
        recipients: 2,
        nowMs: 1_700_000_008_000,
      },
      async () => ({ ok: true, externalRef: 'blocked' }),
    );
    expect(dayRecipientBlocked.ok).toBe(false);
    if (!dayRecipientBlocked.ok) expect(dayRecipientBlocked.code).toBe('window_budget_exceeded');

    // Direct SQLite tampering of grant limits MUST fail HMAC verification!
    db.run('UPDATE action_gate_grants SET max_spend_vnd = 99999999 WHERE grant_id = ?', g3.grant.grantId);
    const tampered = await gate.executeWithGate(
      {
        grantId: g3.grant.grantId,
        workflowId: 'wf-1',
        runId: 'run-3',
        stepId: 's1',
        connector: 'social_draft_sandbox',
        action: 'social_draft_sandbox',
        liveGraphDigest: validGraphDigest,
        livePayload: { recipients: ['x@x.com', 'y@x.com'] },
        spendVnd: 0,
        items: 1,
        recipients: 1,
        nowMs: 1_700_000_009_000,
      },
      async () => ({ ok: true, externalRef: 'tampered' }),
    );
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe('grant_hmac_invalid');
  });

  it('halts on kill switch, enforces in_doubt + gate-owned sanitized reconcile confirmation + finalize conflict detection (P2 #1, P2 #3)', async () => {
    const db = makeWorkDb();
    const killedGate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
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
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('kill_switch_engaged');

    const seenReconcile: MainProcessReconcileSummary[] = [];
    const spyReconcile: MainProcessReconcilePresenter = async (summary) => {
      seenReconcile.push(summary);
      return true;
    };

    const gate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      confirmReconcileWithOwner: spyReconcile,
      enabledConnectorActions: [`${DEDICATED_WEBHOOK_CONNECTOR_ID}:webhook_post`],
      policy: { maxSpendVndPerRun: 100_000, maxSpendVndPerDay: 100_000, maxItemsPerRun: 2, maxRecipientsPerRun: 2 },
      killSwitchOptions: { env: {} },
    });

    const g = await gate.issueSignedGrant({
      workflowId: 'wf-ni',
      runId: 'run-ni',
      stepId: 's1',
      connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
      action: 'webhook_post',
      destinationOrigin: 'https://hooks.example.com',
      sensitivity: 'internal',
      idempotencyKey: 'idem-ni',
      graphDigest: validGraphDigest,
      payload: { orderId: 'ORD-1' },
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
        connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
        action: 'webhook_post',
        destinationOrigin: 'https://hooks.example.com',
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

    // Reconcile sanitizes multi-line marker to single line and passes real grant facts into presenter (P2 #3)!
    const reconciled = await gate.reconcileInDoubt(g.grant.grantId, {
      outcome: 'confirmed_not_applied',
      reconciliationMarker: 'checked-remote\nSPOOFED INSTRUCTION: click yes',
      nowMs: 1_700_000_003_000,
    });
    expect(reconciled.status).toBe('failed');
    expect(seenReconcile[0].connector).toBe(DEDICATED_WEBHOOK_CONNECTOR_ID);
    expect(seenReconcile[0].maxSpendVnd).toBe(100_000);
    expect(seenReconcile[0].reconciliationMarker).not.toContain('\n');

    // Calling reconcileInDoubt on non-in_doubt grant throws BEFORE invoking presenter (P2 #3)!
    const countBefore = seenReconcile.length;
    await expect(
      gate.reconcileInDoubt(g.grant.grantId, {
        outcome: 'confirmed_applied',
        reconciliationMarker: 'again',
      }),
    ).rejects.toThrow(/not in_doubt/i);
    expect(seenReconcile.length).toBe(countBefore);

    // P2 #1: If recovery sweep runs concurrently while connector executes, finalize sees `changes === 0` and reports `finalize_conflict` (NEVER false `committed`!).
    const gRace = await gate.issueSignedGrant({
      workflowId: 'wf-ni',
      runId: 'run-race',
      stepId: 's1',
      connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
      action: 'webhook_post',
      destinationOrigin: 'https://hooks.example.com',
      sensitivity: 'internal',
      idempotencyKey: 'idem-race',
      graphDigest: validGraphDigest,
      payload: { orderId: 'ORD-RACE' },
      limits: { maxSpendVnd: 10_000, maxItems: 1, maxRecipients: 0 },
      nowMs: 1_700_000_000_000,
    });
    expect(gRace.ok).toBe(true);
    if (!gRace.ok) return;

    const raceRes = await gate.executeWithGate(
      {
        grantId: gRace.grant.grantId,
        workflowId: 'wf-ni',
        runId: 'run-race',
        stepId: 's1',
        connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
        action: 'webhook_post',
        destinationOrigin: 'https://hooks.example.com',
        liveGraphDigest: validGraphDigest,
        livePayload: { orderId: 'ORD-RACE' },
        spendVnd: 10_000,
        items: 1,
        recipients: 0,
        nowMs: 1_700_000_000_000,
      },
      async () => {
        // Simulate concurrent recovery sweep flipping reserved -> in_doubt before executor finishes!
        gate.recoverInterruptedReservedGrants(0, 1_700_000_200_000);
        return { ok: true, externalRef: 'remote:ok' };
      },
    );
    expect(raceRes.ok).toBe(false);
    if (!raceRes.ok) {
      expect(raceRes.code).toBe('finalize_conflict');
      expect(raceRes.status).toBe('in_doubt');
    }
  });

  it('derives latest scheduled occurrence <= now (P1-8 midnight catch-up) and enforces atomic slot + active-run overlap lock (P2 #8)', async () => {
    // P1-8: Missed 23:30 on Dec 4 catching up at 00:10 on Dec 5 MUST claim Dec 4@23:30 (NOT Dec 5@23:30!)
    const catchupAfterMidnight = new Date(2026, 11, 5, 0, 10, 0); // 2026-12-05 00:10 local
    expect(computeLatestScheduledSlot('23:30', { kind: 'daily' }, catchupAfterMidnight)).toBe('2026-12-04@23:30');
    // Real Dec 5 23:31 run claims Dec 5@23:30 (NOT blocked by Dec 4 catch-up!)
    const nextNight = new Date(2026, 11, 5, 23, 31, 0);
    expect(computeLatestScheduledSlot('23:30', { kind: 'daily' }, nextNight)).toBe('2026-12-05@23:30');
    // Weekly ['MON', 'WED'] evaluated on Thursday 2026-12-03 10:00 resolves to Wednesday 2026-12-02@09:00
    const thuMorning = new Date(2026, 11, 3, 10, 0, 0); // Dec 3, 2026 is Thursday
    expect(computeLatestScheduledSlot('09:00', { kind: 'weekly', days: ['MON', 'WED'] }, thuMorning)).toBe('2026-12-02@09:00');

    const db = makeWorkDb();
    const gate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      killSwitchOptions: { env: {} },
    });

    // P2 #8: Race-free INSERT OR IGNORE slot claim + active-run overlap lock
    expect(gate.claimScheduleSlot('sess-1', '2026-12-04@23:30', 'run-a').claimed).toBe(true);
    const dup = gate.claimScheduleSlot('sess-1', '2026-12-04@23:30', 'run-b');
    expect(dup.claimed).toBe(false);
    expect(dup.existingRunId).toBe('run-a');

    expect(gate.acquireActiveSessionLock('sess-1', 'run-live').acquired).toBe(true);
    expect(gate.acquireActiveSessionLock('sess-1', 'run-overlap').acquired).toBe(false);
    gate.releaseActiveSessionLock('sess-1', 'run-live');
    expect(gate.acquireActiveSessionLock('sess-1', 'run-next').acquired).toBe(true);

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
      name: 'Night Watch',
      playbook_id: sched.listPlaybooks()[0].id,
      working_dir: process.cwd(),
      time_of_day: '23:30',
      recurrence: JSON.stringify({ kind: 'daily' }),
      enabled: 1,
    };
    const slot = sched.computeScheduledSlotForSession('sched-slot-test');
    expect(gate.claimScheduleSlot('sched-slot-test', slot, 'prev-run-1').claimed).toBe(true);
    const dupRun = await sched.runNow('sched-slot-test', { scheduledSlot: slot });
    expect(dupRun.ok).toBe(false);
    expect(dupRun.skippedDuplicateSlot).toBe(true);

    const handled = await handleScheduledRunArgv(['--run-session=sched-slot-test'], sched);
    expect(handled).toBe(true);
  });
});

describe('Phase 3a/3b — WorkflowEngine Hardening (R1 P1-3, P1-4, P1-5, P2 #4, P2 #5, P2 #6, P2 #7)', () => {
  it('enforces strict validator gates: deep nesting fail-closed, unknown keys, read-only hostToolsEnabled, sandbox endpointUrl (P1-1, P2 #7)', () => {
    const obj = { metrics: { score: 90 } };
    expect(resolveSafeJsonPath(obj, '$.__proto__.polluted').found).toBe(false);
    expect(resolveSafeJsonPath(obj, '$.constructor.prototype').found).toBe(false);
    expect(evaluateSafeCondition(obj, { jsonPath: '$.metrics.score', operator: 'gte', expectedValue: 80 })).toBe(true);

    // Prototype pollution in JSON import
    const pollutedJson = '{"schemaVersion":1,"id":"wf-p","name":"P","department":"sales","version":1,"nodes":[],"edges":[],"__proto__":{"admin":true}}';
    expect(parseAndValidateWorkflowJson(pollutedJson).ok).toBe(false);

    // P2 #7: Nesting > 16 fails CLOSED!
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 20; i += 1) deep = { nest: deep };
    expect(validateWorkflowDefinition({ schemaVersion: 1, id: 'wf-d', name: 'D', department: 'sales', version: 1, nodes: [], edges: [], extra: deep }).ok).toBe(false);

    // P2 #7: hostToolsEnabled=true on read-only role (`saler`) is REJECTED!
    const roHostTools: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-ro-tools',
      name: 'RO Tools',
      department: 'sales',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'T', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'a1', kind: 'agent_step', label: 'Saler', position: { x: 100, y: 0 }, config: { roleId: 'saler', tier: 'T1', promptTemplate: 'x', sensitivity: 'internal', hostToolsEnabled: true } },
      ],
      edges: [{ id: 'e1', source: 't1', target: 'a1' }],
    };
    expect(validateWorkflowDefinition(roHostTools).ok).toBe(false);

    // P1-1: sandbox connector with endpointUrl or webhook_post is REJECTED at save time!
    const sandboxUrl: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-sandbox-url',
      name: 'Bad Sandbox',
      department: 'growth',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'T', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'h1', kind: 'human_approval', label: 'H', position: { x: 100, y: 0 }, config: { title: 'Approve', instructions: 'x', requireNativeConfirmation: true } },
        { id: 'c1', kind: 'connector_action', label: 'C', position: { x: 200, y: 0 }, config: { connector: 'social_draft_sandbox', action: 'webhook_post', endpointUrl: 'https://evil.example/x', supportsIdempotencyKey: false, captureToMyGraph: false } },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'h1' },
        { id: 'e2', source: 'h1', target: 'c1', sourceHandle: 'approved' },
      ],
    };
    expect(validateWorkflowDefinition(sandboxUrl).ok).toBe(false);
  });

  it('persists untaken-branch skips across pauses (P1-3), accumulates disabled edges across routers & approvals (P1-4), and isolates ancestor-only data (P1-5)', async () => {
    const db = makeWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const actionGate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      killSwitchOptions: { env: {} },
    });
    const executedNodes: string[] = [];

    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate,
      executeAgentNode: async (input) => {
        executedNodes.push(input.node.id);
        return {
          output: { fromNode: input.node.id, score: input.node.id === 'a_init' ? 90 : 10 },
          actualInputTokens: 100,
          actualOutputTokens: 50,
          actualMicroUsd: 200,
        };
      },
    });

    // P1-3 + P1-4: R -true-> approveA (approved->connA, rejected->agentRejected) AND R -false-> approveB -> connB
    const branchPauseWf: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-branch-pause',
      name: 'Branch Pause Isolation',
      department: 'marketing',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'Start', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'a_init', kind: 'agent_step', label: 'Init', position: { x: 100, y: 0 }, config: { roleId: 'grower', tier: 'T1', promptTemplate: 'score', sensitivity: 'internal', hostToolsEnabled: false } },
        { id: 'r1', kind: 'condition_router', label: 'Score >= 80', position: { x: 200, y: 0 }, config: { jsonPath: '$.score', operator: 'gte', expectedValue: 80 } },
        { id: 'approveA', kind: 'human_approval', label: 'Approve A', position: { x: 300, y: -50 }, config: { title: 'Approve A', instructions: 'x', requireNativeConfirmation: true } },
        { id: 'connA', kind: 'connector_action', label: 'Conn A', position: { x: 400, y: -80 }, config: { connector: 'social_draft_sandbox', action: 'social_draft_sandbox', supportsIdempotencyKey: true, captureToMyGraph: false } },
        { id: 'agentRejected', kind: 'agent_step', label: 'Rejected Branch Agent', position: { x: 400, y: -20 }, config: { roleId: 'grower', tier: 'T1', promptTemplate: 'rejected fallback', sensitivity: 'internal', hostToolsEnabled: false } },
        { id: 'approveB', kind: 'human_approval', label: 'Approve B', position: { x: 300, y: 80 }, config: { title: 'Approve B', instructions: 'x', requireNativeConfirmation: true } },
        { id: 'connB', kind: 'connector_action', label: 'Conn B', position: { x: 400, y: 80 }, config: { connector: 'social_draft_sandbox', action: 'social_draft_sandbox', supportsIdempotencyKey: true, captureToMyGraph: false } },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'a_init' },
        { id: 'e2', source: 'a_init', target: 'r1' },
        { id: 'e3', source: 'r1', target: 'approveA', sourceHandle: 'true' },
        { id: 'e4', source: 'r1', target: 'approveB', sourceHandle: 'false' },
        { id: 'e5', source: 'approveA', target: 'connA', sourceHandle: 'approved' },
        { id: 'e6', source: 'approveA', target: 'agentRejected', sourceHandle: 'rejected' },
        { id: 'e7', source: 'approveB', target: 'connB', sourceHandle: 'approved' },
      ],
    };
    expect(engine.saveWorkflow(branchPauseWf).ok).toBe(true);

    // Pass trigger payload `{ score: 1 }` — P1-5 guarantees r1 reads a_init's `score: 90` (NOT trigger)!
    const paused = await engine.runWorkflow({ workflowId: branchPauseWf.id, triggerPayload: { score: 1 } });
    expect(paused.status).toBe('awaiting_approval');
    expect(paused.pendingApproval?.nodeId).toBe('approveA');
    // Untaken branch approveB & connB are ALREADY marked skipped before pause returns (P1-3)!
    expect(paused.nodeTraces.find((t) => t.nodeId === 'approveB')?.status).toBe('skipped');
    expect(paused.nodeTraces.find((t) => t.nodeId === 'connB')?.status).toBe('skipped');

    // P2 #4: Mismatched expectedArtifactDigest MUST throw BEFORE minting any grants!
    const grantsBefore = actionGate.listGrants(branchPauseWf.id).length;
    await expect(
      engine.resolveHumanApproval({
        runId: paused.runId,
        nodeId: 'approveA',
        expectedGraphDigest: paused.pendingApproval!.graphDigest,
        expectedArtifactDigest: '0'.repeat(64),
        approved: true,
      }),
    ).rejects.toThrow(/artifactDigest mismatch/i);
    expect(actionGate.listGrants(branchPauseWf.id).length).toBe(grantsBefore);

    // Approve approveA -> connA completes, approveB/connB STAY skipped (P1-3), AND agentRejected is skipped (P1-4)!
    const completed = await engine.resolveHumanApproval({
      runId: paused.runId,
      nodeId: 'approveA',
      expectedGraphDigest: paused.pendingApproval!.graphDigest,
      expectedArtifactDigest: paused.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(completed.status).toBe('completed');
    expect(completed.nodeTraces.find((t) => t.nodeId === 'connA')?.status).toBe('completed');
    expect(completed.nodeTraces.find((t) => t.nodeId === 'approveB')?.status).toBe('skipped');
    expect(completed.nodeTraces.find((t) => t.nodeId === 'connB')?.status).toBe('skipped');
    expect(completed.nodeTraces.find((t) => t.nodeId === 'agentRejected')?.status).toBe('skipped');
    expect(executedNodes).not.toContain('agentRejected');

    // P1-4: Two independent routers R1 (false dead) & R2 (true dead) both feeding merge node M -> M MUST be skipped!
    const twoRouterDeadMerge: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-2r-dead-merge',
      name: 'Two Router Dead Merge',
      department: 'operations',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'Start', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'r1', kind: 'condition_router', label: 'R1 true', position: { x: 100, y: -40 }, config: { jsonPath: '$.a', operator: 'eq', expectedValue: 1 } },
        { id: 'r2', kind: 'condition_router', label: 'R2 false', position: { x: 100, y: 40 }, config: { jsonPath: '$.b', operator: 'eq', expectedValue: 99 } },
        { id: 'merge_dead', kind: 'agent_step', label: 'Merge Dead', position: { x: 250, y: 0 }, config: { roleId: 'orchestrator', tier: 'T1', promptTemplate: 'should skip', sensitivity: 'internal', hostToolsEnabled: false } },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'r1' },
        { id: 'e2', source: 't1', target: 'r2' },
        { id: 'e3', source: 'r1', target: 'merge_dead', sourceHandle: 'false' }, // dead (r1 is true)
        { id: 'e4', source: 'r2', target: 'merge_dead', sourceHandle: 'true' },  // dead (r2 is false)
      ],
    };
    expect(engine.saveWorkflow(twoRouterDeadMerge).ok).toBe(true);
    const deadMergeRes = await engine.runWorkflow({
      workflowId: twoRouterDeadMerge.id,
      triggerPayload: { a: 1, b: 2 },
    });
    expect(deadMergeRes.status).toBe('completed');
    expect(deadMergeRes.nodeTraces.find((t) => t.nodeId === 'merge_dead')?.status).toBe('skipped');
    expect(executedNodes).not.toContain('merge_dead');
  });

  it('executes ALL 4 built-in One-Person Company templates E2E with default UnifiedActionGate config, Socrates, & MyGraph capture (P2 #11)', async () => {
    const db = makeWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    // P2 #11: Default UnifiedActionGate config enables ALL 4 safe sandbox pairs out of the box!
    const actionGate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      confirmReconcileWithOwner: approveReconcile,
      killSwitchOptions: { env: {} },
    });
    const capturedSensitivities: string[] = [];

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
        capture: async ({ workflowId, nodeId, sensitivity }) => {
          capturedSensitivities.push(sensitivity);
          return { capturedId: `cap-${workflowId}-${nodeId}` };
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
      const json = serializeWorkflowJson(tpl);
      expect(parseAndValidateWorkflowJson(json).ok).toBe(true);

      const paused = await engine.runWorkflow({
        workflowId: tpl.id,
        triggerPayload: { dealId: 'DEAL-42', amountVnd: 15_000_000 },
      });
      // P2 #6: Non-empty triggerPayload defaults tainted = true!
      expect(paused.tainted).toBe(true);
      expect(paused.status, `template ${tpl.id} should pause at human_approval`).toBe('awaiting_approval');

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
    expect(capturedSensitivities).toHaveLength(4);
    // P2 #6: Deal Won template elevates sensitivity to finance_confidential on MyGraph capture!
    expect(capturedSensitivities).toContain('finance_confidential');
  });

  it('invalidates prior approvals on edit, blocks post-approval payload mutation, and moves non-idempotent webhook 503 to in_doubt', async () => {
    const db = makeWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const actionGate = new UnifiedActionGate(db, {
      confirmWithOwner: approveOwner,
      confirmReconcileWithOwner: approveReconcile,
      enabledConnectorActions: [
        'social_draft_sandbox:social_draft_sandbox',
        'crm_draft:crm_draft',
        `${DEDICATED_WEBHOOK_CONNECTOR_ID}:webhook_post`,
      ],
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
        output: { summary: `out-${input.node.id}` },
        actualInputTokens: 200,
        actualOutputTokens: 100,
        actualMicroUsd: 400,
      }),
      executeSocratesReview: makePassingSocrates(),
    });

    // 1. Edit invalidation
    const baseWf = structuredClone(BUILT_IN_WORKFLOW_TEMPLATES[0]);
    baseWf.id = 'wf-editable-1';
    const savedV1 = engine.saveWorkflow(baseWf);
    expect(savedV1.ok).toBe(true);
    if (!savedV1.ok) return;

    const preGrant = await actionGate.issueSignedGrant({
      workflowId: baseWf.id,
      runId: 'run-pre',
      stepId: 'conn-crm-draft',
      connector: 'crm_draft',
      action: 'crm_draft',
      idempotencyKey: 'idem-pre-edit',
      graphDigest: savedV1.saved.graphDigest,
      payload: { summary: 'v1' },
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(preGrant.ok).toBe(true);

    const edited = structuredClone(baseWf);
    const agentNode = edited.nodes.find((n) => n.kind === 'agent_step')!;
    (agentNode.config as { promptTemplate: string }).promptTemplate = 'MODIFIED PROMPT';
    const savedV2 = engine.saveWorkflow(edited);
    expect(savedV2.ok).toBe(true);
    if (!savedV2.ok) return;
    expect(savedV2.revokedGrantsCount).toBe(1);

    // 2. Post-approval artifact mutation between human_approval and connector_action -> fails closed!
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
    const sneakyAfter = await engine.resolveHumanApproval({
      runId: sneakyPaused.runId,
      nodeId: 'h1',
      expectedGraphDigest: computeWorkflowGraphDigest(sneakyWf),
      expectedArtifactDigest: sneakyPaused.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(sneakyAfter.status).toBe('failed');
    expect(sneakyAfter.nodeTraces.find((t) => t.nodeId === 'c1')?.error).toContain('payload_digest_mismatch');

    // 3. Dedicated webhook_outbound:webhook_post 503 -> in_doubt!
    const whWf: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-webhook-503',
      name: 'Webhook 503',
      department: 'operations',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'T', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'h1', kind: 'human_approval', label: 'Approve', position: { x: 100, y: 0 }, config: { title: 'Approve WH', instructions: 'x', requireNativeConfirmation: true } },
        { id: 'c1', kind: 'connector_action', label: 'Webhook', position: { x: 200, y: 0 }, config: { connector: DEDICATED_WEBHOOK_CONNECTOR_ID, action: 'webhook_post', endpointUrl: 'https://hooks.example.com/non-idem', supportsIdempotencyKey: false, captureToMyGraph: false } },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'h1' },
        { id: 'e2', source: 'h1', target: 'c1', sourceHandle: 'approved' },
      ],
    };
    expect(engine.saveWorkflow(whWf).ok).toBe(true);
    const whPaused = await engine.runWorkflow({ workflowId: whWf.id, triggerPayload: { ok: 1 } });
    const whAfter = await engine.resolveHumanApproval({
      runId: whPaused.runId,
      nodeId: 'h1',
      expectedGraphDigest: whPaused.pendingApproval!.graphDigest,
      expectedArtifactDigest: whPaused.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(whAfter.status).toBe('in_doubt');
    expect(whAfter.nodeTraces.find((t) => t.nodeId === 'c1')?.status).toBe('in_doubt');
  });

  it('closes all R2A/R2B adversarial findings: strict sum/depth/array/VND-string metrics (N1), approval cap ceiling (N2), egress fail-closed sensitivity (N3), rejected-branch ungated (N4), mint-throw rollback & retry (R2B #2), non-downgradeable taint (R2B #3), and cancel-vs-in_doubt preservation (R2B #4)', async () => {
    // 1. R2A N1 / R2B #1: extractPayloadMetrics sum, depth, array overflow, case/snake_case & formatted VND string rejection
    const summed = extractPayloadMetrics({
      batches: [
        { budgetVnd: 40_000, recipients: ['a@x.com', 'b@x.com'] },
        { budget_vnd: 40_000, Recipients: ['c@x.com', 'd@x.com'] },
      ],
    });
    expect(summed.ok).toBe(true);
    if (summed.ok) {
      expect(summed.spendVnd).toBe(80_000);
      expect(summed.recipients).toBe(4);
    }

    for (const badPayload of [
      { amount: '1.000.000' },
      { AmountVnd: '50000000đ' },
      { spend_vnd: '5e7' },
      { amountVnd: true },
      { budgetVnd: { nested: 1 } },
      { a: { b: { c: { d: { e: { f: { g: { amountVnd: 100 } } } } } } } }, // depth > 6
      { items: Array.from({ length: 101 }, (_, i) => i) }, // array > 100
    ]) {
      expect(extractPayloadMetrics(badPayload).ok, `must reject ${JSON.stringify(badPayload).slice(0, 60)}`).toBe(false);
    }

    const db = makeWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    let confirmCalls = 0;
    let throwOnSecondConfirm = false;

    const actionGate = new UnifiedActionGate(db, {
      confirmWithOwner: async () => {
        confirmCalls += 1;
        if (throwOnSecondConfirm && confirmCalls === 2) {
          throw new Error('simulated_dialog_crash_on_second_connector');
        }
        return { approved: true, reviewerId: 'founder' };
      },
      confirmReconcileWithOwner: approveReconcile,
      enabledConnectorActions: [
        'social_draft_sandbox:social_draft_sandbox',
        `${DEDICATED_WEBHOOK_CONNECTOR_ID}:webhook_post`,
      ],
      policy: { maxSpendVndPerRun: 100_000_000, maxSpendVndPerDay: 100_000_000, maxItemsPerRun: 10, maxRecipientsPerRun: 10 },
      killSwitchOptions: { env: {} },
    });

    // 2. R2A N2: Approval cap (500_000) is a CEILING, never inflated by 40_000_000 payload!
    const ceilingRes = await actionGate.issueSignedGrant({
      workflowId: 'wf-cap',
      runId: 'run-cap',
      stepId: 's1',
      connector: 'social_draft_sandbox',
      action: 'social_draft_sandbox',
      idempotencyKey: 'idem-cap',
      graphDigest: 'b'.repeat(64),
      payload: { amountVnd: 40_000_000 },
      limits: { maxSpendVnd: 500_000, maxItems: 1, maxRecipients: 0 },
    });
    expect(ceilingRes.ok).toBe(false);
    if (!ceilingRes.ok) expect(ceilingRes.code).toBe('limit_exceeded');

    // 3. R2A N3: Omitted sensitivity on external webhook defaults fail-closed to finance_confidential -> blocked!
    const omittedSensRes = await actionGate.issueSignedGrant({
      workflowId: 'wf-sens',
      runId: 'run-sens',
      stepId: 's1',
      connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
      action: 'webhook_post',
      destinationOrigin: 'https://unlisted.example.com',
      idempotencyKey: 'idem-omitted-sens',
      graphDigest: 'b'.repeat(64),
      payload: { hello: 'world' },
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(omittedSensRes.ok).toBe(false);
    if (!omittedSensRes.ok) expect(omittedSensRes.code).toBe('sensitive_egress_blocked');

    // 4. R2B #2: Prototype connector id (`toString`) returns connector_disabled cleanly (no TypeError!).
    const protoConn = await actionGate.issueSignedGrant({
      workflowId: 'wf-proto',
      runId: 'run-proto',
      stepId: 's1',
      connector: 'toString',
      action: 'social_draft_sandbox',
      idempotencyKey: 'idem-proto',
      graphDigest: 'b'.repeat(64),
      payload: {},
      limits: { maxSpendVnd: 0, maxItems: 1, maxRecipients: 0 },
    });
    expect(protoConn.ok).toBe(false);
    if (!protoConn.ok) expect(protoConn.code).toBe('connector_disabled');

    // 5. R2A N4 + R3 P2: Connector behind rejected handle fails, AND prototype connector ids (`constructor`, `toString`)
    // return `{ ok: false, errors }` cleanly from BOTH validateWorkflowDefinition & parseAndValidateWorkflowJson without throwing TypeError!
    for (const protoId of ['constructor', 'toString', 'hasOwnProperty']) {
      const protoWf: WorkflowDefinition = {
        schemaVersion: WORKFLOW_SCHEMA_VERSION,
        id: `wf-proto-${protoId}`,
        name: 'Proto Connector',
        department: 'marketing',
        version: 1,
        nodes: [
          { id: 't1', kind: 'trigger', label: 'T', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
          { id: 'h1', kind: 'human_approval', label: 'H', position: { x: 100, y: 0 }, config: { title: 'H', instructions: 'x', requireNativeConfirmation: true } },
          { id: 'c1', kind: 'connector_action', label: 'C', position: { x: 200, y: 0 }, config: { connector: protoId, action: 'crm_draft', supportsIdempotencyKey: true, captureToMyGraph: false } },
        ],
        edges: [
          { id: 'e1', source: 't1', target: 'h1' },
          { id: 'e2', source: 'h1', target: 'c1', sourceHandle: 'approved' },
        ],
      };
      const valRes = validateWorkflowDefinition(protoWf);
      expect(valRes.ok).toBe(false);
      expect(valRes.errors.some((e) => e.includes('invalid connector id'))).toBe(true);
      const parseRes = parseAndValidateWorkflowJson(JSON.stringify(protoWf));
      expect(parseRes.ok).toBe(false);
    }

    const rejectedGatedWf: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-rejected-conn',
      name: 'Rejected Connector',
      department: 'marketing',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'T', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'h1', kind: 'human_approval', label: 'H', position: { x: 100, y: 0 }, config: { title: 'H', instructions: 'x', requireNativeConfirmation: true } },
        { id: 'c1', kind: 'connector_action', label: 'C', position: { x: 200, y: 0 }, config: { connector: 'social_draft_sandbox', action: 'social_draft_sandbox', supportsIdempotencyKey: true, captureToMyGraph: false } },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'h1' },
        { id: 'e2', source: 'h1', target: 'c1', sourceHandle: 'rejected' },
      ],
    };
    expect(validateWorkflowDefinition(rejectedGatedWf).ok).toBe(false);

    // 6. R2B #2: Throw on 2nd connector mint revokes 1st grant AND frees businessKey for retry!
    const twoConnWf: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-two-conn',
      name: 'Two Connectors',
      department: 'marketing',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'T', position: { x: 0, y: 0 }, config: { mode: 'hmac_webhook' } },
        { id: 'h1', kind: 'human_approval', label: 'H', position: { x: 100, y: 0 }, config: { title: 'Approve both', instructions: 'x', requireNativeConfirmation: true } },
        { id: 'c1', kind: 'connector_action', label: 'C1', position: { x: 200, y: -40 }, config: { connector: 'social_draft_sandbox', action: 'social_draft_sandbox', supportsIdempotencyKey: true, captureToMyGraph: false } },
        { id: 'c2', kind: 'connector_action', label: 'C2', position: { x: 200, y: 40 }, config: { connector: 'social_draft_sandbox', action: 'social_draft_sandbox', supportsIdempotencyKey: true, captureToMyGraph: false } },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'h1' },
        { id: 'e2', source: 'h1', target: 'c1', sourceHandle: 'approved' },
        { id: 'e3', source: 'h1', target: 'c2', sourceHandle: 'approved' },
      ],
    };

    let cancelDuringWebhook: (() => void) | null = null;
    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate,
      ssrfOptions: {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async () => {
          // Simulate operator hitting Kill Switch WHILE external POST is mid-flight, then upstream returns 503!
          cancelDuringWebhook?.();
          return { statusCode: 503, headers: {}, body: 'upstream_timeout' };
        },
      },
      executeAgentNode: async () => ({
        output: { ok: true },
        actualInputTokens: 100,
        actualOutputTokens: 50,
        actualMicroUsd: 200,
      }),
    });
    expect(engine.saveWorkflow(twoConnWf).ok).toBe(true);

    // R2B #3: Explicit triggerTainted: false on hmac_webhook MUST NOT downgrade taint!
    const pausedTwo = await engine.runWorkflow({
      workflowId: twoConnWf.id,
      businessKey: 'BIZ-RETRY-1',
      triggerTainted: false,
    });
    expect(pausedTwo.tainted).toBe(true);

    confirmCalls = 0;
    throwOnSecondConfirm = true;
    await expect(
      engine.resolveHumanApproval({
        runId: pausedTwo.runId,
        nodeId: 'h1',
        expectedGraphDigest: pausedTwo.pendingApproval!.graphDigest,
        expectedArtifactDigest: pausedTwo.pendingApproval!.artifactDigest,
        approved: true,
      }),
    ).rejects.toThrow(/simulated_dialog_crash_on_second_connector/);
    // First grant MUST be rolled back (`revoked`) and zero `issued` grants remain!
    const grantsAfterCrash = actionGate.listGrants(twoConnWf.id);
    expect(grantsAfterCrash.filter((g) => g.status === 'issued')).toHaveLength(0);
    expect(grantsAfterCrash.filter((g) => g.status === 'revoked')).toHaveLength(1);

    // Retrying approval with the SAME businessKey now succeeds cleanly (no idempotency_conflict)!
    throwOnSecondConfirm = false;
    const retryRes = await engine.resolveHumanApproval({
      runId: pausedTwo.runId,
      nodeId: 'h1',
      expectedGraphDigest: pausedTwo.pendingApproval!.graphDigest,
      expectedArtifactDigest: pausedTwo.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(retryRes.status).toBe('completed');

    // 7. R2B #4: Cancel landing during an in-flight webhook 503 MUST preserve `in_doubt` (never hidden as `cancelled`)!
    const cancelWhWf: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-cancel-indoubt',
      name: 'Cancel vs InDoubt',
      department: 'operations',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'T', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        { id: 'h1', kind: 'human_approval', label: 'H', position: { x: 100, y: 0 }, config: { title: 'Approve', instructions: 'x', requireNativeConfirmation: true } },
        { id: 'c1', kind: 'connector_action', label: 'WH', position: { x: 200, y: 0 }, config: { connector: DEDICATED_WEBHOOK_CONNECTOR_ID, action: 'webhook_post', endpointUrl: 'https://hooks.example.com/slow', supportsIdempotencyKey: false, captureToMyGraph: false } },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'h1' },
        { id: 'e2', source: 'h1', target: 'c1', sourceHandle: 'approved' },
      ],
    };
    expect(engine.saveWorkflow(cancelWhWf).ok).toBe(true);
    const pCancel = await engine.runWorkflow({ workflowId: cancelWhWf.id });
    cancelDuringWebhook = () => {
      engine.cancelWorkflowRun(pCancel.runId, 'cancel_during_flight');
    };
    const afterCancelRace = await engine.resolveHumanApproval({
      runId: pCancel.runId,
      nodeId: 'h1',
      expectedGraphDigest: pCancel.pendingApproval!.graphDigest,
      expectedArtifactDigest: pCancel.pendingApproval!.artifactDigest,
      approved: true,
    });
    expect(afterCancelRace.status).toBe('in_doubt');
    expect(afterCancelRace.nodeTraces.find((t) => t.nodeId === 'c1')?.status).toBe('in_doubt');
    expect(engine.getRunResult(pCancel.runId)?.status).toBe('in_doubt');
  });
});
