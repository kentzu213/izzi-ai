/**
 * Slice 5 Verification Suite — Live Cross-Department Zero-PII Event Bus Producers
 * + Cross-Session Taint Propagation Across Local KnowledgeStore / WorkflowEngine / AgentRecallContextProvider.
 *
 * @module main/work/slice5-live-events-taint-memory.test
 */
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

const showMessageBoxMock = vi.hoisted(() => vi.fn(async () => ({ response: 1 })));
const ipcHandlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock('electron', () => ({
  dialog: { showMessageBox: showMessageBoxMock },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
  },
  BrowserWindow: {},
}));
vi.mock('../marketing/marketing-ipc', () => ({
  isTrustedMarketingSender: () => true,
}));

import { WorkDb } from './work-sqlite';
import { WorkKernel } from './work-kernel';
import { BudgetLedger } from './budget-ledger';
import { UnifiedActionGate } from './unified-action-gate';
import { WorkflowEngine, createWorkflowRecallProvider } from './workflow-engine';
import {
  DepartmentEventBus,
  ZeroPiiEventValidationError,
  opaqueEventEntityId,
} from './department-event-bus';
import {
  KnowledgeAuthorityError,
  KnowledgeStore,
  KnowledgeValidationError,
  ensureKnowledgeSchema,
} from '../knowledge/knowledge-store';
import { EpisodicStore, ensureEpisodicSchema } from '../knowledge/episodic-store';
import {
  AgentRecallContextProvider,
  DistilledSessionCapturer,
} from '../agents/session-distiller';
import { AgentSessionCapturer } from '../agents/agent-session-graph';
import { executeMemoryTool } from '../agents/memory-tools';
import { IzziAgent, registerIzziAgentIpc } from '../agents/izzi-agent';
import { retrieveSalesPlaybookKnowledge } from '../agents/hybrid-context-assembler';
import { AdsWatchdogService } from '../marketing/marketing-ads-watchdog';
import { MarketingAdsOptimizerService } from '../marketing/marketing-ads-optimizer-service';
import { CustomerCareService } from '../customer-care/customer-care-service';
import { MAX_LINES_PER_ENTRY, ManagementLedger } from '../finance/management-ledger';
import { createElectronFinanceConfirmationPresenter } from '../finance/finance-ipc';
import type { AdsOverviewPayload } from '../../shared/marketing-ads-types';
import { getDefaultAdsOptimizerConfig } from '../../shared/marketing-ads-optimizer';
import type { CustomerCareAuthority } from '../../shared/customer-care-types';
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDefinition } from '../../shared/workflow-types';
import { NO_ACTIVE_WORKSPACE_SCOPE } from '../../shared/memory-loop-types';

function makeWorkDb(): WorkDb {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  return new WorkDb(sqlite);
}

function makeMemorySettingsStore() {
  const map = new Map<string, string>();
  return {
    getSetting: (key: string) => map.get(key) ?? null,
    setSetting: (key: string, value: string) => {
      map.set(key, value);
    },
    deleteSetting: (key: string) => {
      map.delete(key);
    },
  };
}

function makeFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from(v, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  };
}

const OWNER_AUTH: CustomerCareAuthority = {
  identityId: 'owner-1',
  workspaceId: '11111111-1111-4111-8111-111111111111',
  role: 'owner',
};

describe('Slice 5 — Live Cross-Department Event Bus Producers (All 6 Topics, Zero-PII)', () => {
  it('emits workflow.approval_needed when WorkflowEngine pauses at human_approval', async () => {
    const db = makeWorkDb();
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const eventBus = new DepartmentEventBus(db);
    const actionGate = new UnifiedActionGate(db, {
      hmacSecret: Buffer.from('slice5-workflow-hmac-secret-32by!'),
      confirmWithOwner: async () => ({ approved: true, reviewerId: 'owner-1' }),
      confirmReconcileWithOwner: async () => true,
    });

    const wf: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-slice5-approval',
      name: 'Slice 5 Approval Emit Test',
      description: 'Verifies workflow.approval_needed emission',
      department: 'growth',
      version: 1,
      nodes: [
        { id: 'n_trig', kind: 'trigger', label: 'Start', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        {
          id: 'n_approve',
          kind: 'human_approval',
          label: 'Owner Gate',
          position: { x: 200, y: 0 },
          config: {
            title: 'Duyệt chiến dịch mới',
            instructions: 'Kiểm tra trước khi chạy',
            requireNativeConfirmation: true,
          },
        },
        {
          id: 'n_conn',
          kind: 'connector_action',
          label: 'Draft',
          position: { x: 400, y: 0 },
          config: {
            connector: 'crm_draft',
            action: 'crm_draft',
            supportsIdempotencyKey: true,
            captureToMyGraph: false,
          },
        },
      ],
      edges: [
        { id: 'e1', source: 'n_trig', target: 'n_approve', sourceHandle: 'default' },
        { id: 'e2', source: 'n_approve', target: 'n_conn', sourceHandle: 'approved' },
      ],
    };

    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate,
      eventBus,
      executeAgentNode: async () => ({
        output: { ok: true },
        actualMicroUsd: 0,
        actualInputTokens: 0,
        actualOutputTokens: 0,
      }),
    });
    const saveRes = engine.saveWorkflow(wf);
    expect(saveRes.ok, saveRes.ok ? '' : saveRes.errors.join('; ')).toBe(true);

    // R2d P2-1: Synchronous subscriber MUST already see persisted `pendingApproval.artifactDigest`!
    let syncObservedDigest = '';
    const unsub = eventBus.subscribe('workflow.approval_needed', (evt) => {
      syncObservedDigest = engine.getRunResult(evt.payload.runId)?.pendingApproval?.artifactDigest ?? '';
    });
    const res = await engine.runWorkflow({ workflowId: wf.id });
    unsub();
    expect(res.status).toBe('awaiting_approval');
    expect(syncObservedDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(syncObservedDigest).toBe(res.pendingApproval?.artifactDigest);

    const events = eventBus.listRecent(10, 'workflow.approval_needed');
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toEqual({
      runId: res.runId,
      workflowId: wf.id,
      nodeId: 'n_approve',
      department: 'growth',
    });

    // R2d P2-1: Socrates gate pauses (unavailable AND non-APPROVE ESCALATE) MUST ALSO emit `workflow.approval_needed`!
    const wfSocrates: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-slice5-socrates-pause',
      name: 'Slice 5 Socrates Pause Emit Test',
      description: 'Verifies Socrates pause emits workflow.approval_needed',
      department: 'finance',
      version: 1,
      nodes: [
        { id: 'n_trig', kind: 'trigger', label: 'Start', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        {
          id: 'n_agent',
          kind: 'agent_step',
          label: 'Draft Report',
          position: { x: 200, y: 0 },
          config: {
            roleId: 'accountant',
            tier: 'T3',
            sensitivity: 'finance_confidential',
            promptTemplate: 'Summarize ledger',
            hostToolsEnabled: false,
          },
        },
        {
          id: 'n_soc',
          kind: 'socrates_gate',
          label: 'Socrates Review',
          position: { x: 400, y: 0 },
          config: {
            tier: 'T3',
            sensitivity: 'finance_confidential',
            maxSendBackRounds: 2,
            downstreamRequiresHumanApproval: true,
          },
        },
      ],
      edges: [
        { id: 'e1', source: 'n_trig', target: 'n_agent', sourceHandle: 'default' },
        { id: 'e2', source: 'n_agent', target: 'n_soc', sourceHandle: 'default' },
      ],
    };
    const socSave = engine.saveWorkflow(wfSocrates);
    expect(socSave.ok, socSave.ok ? '' : socSave.errors.join('; ')).toBe(true);
    let socSyncDigest1 = '';
    const unsubSoc1 = eventBus.subscribe('workflow.approval_needed', (evt) => {
      socSyncDigest1 = engine.getRunResult(evt.payload.runId)?.pendingApproval?.artifactDigest ?? '';
    });
    const socUnavailRes = await engine.runWorkflow({ workflowId: wfSocrates.id, workspaceId: 'ws-1' });
    unsubSoc1();
    expect(socUnavailRes.status).toBe('awaiting_approval');
    expect(socSyncDigest1).toBe(socUnavailRes.pendingApproval?.artifactDigest);
    expect(socSyncDigest1).toMatch(/^[0-9a-f]{64}$/);

    let socratesAmbientWs = 'ws-1';
    let socratesObservedWs: string | undefined;
    const engineWithEscalatingSocrates = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate,
      eventBus,
      resolveWorkspaceId: () => socratesAmbientWs,
      executeSocratesReview: async (socParams) => {
        socratesObservedWs = socParams.workspaceId;
        return {
          rawText: 'NOT JSON -> ESCALATE',
          actualInputTokens: 100,
          actualOutputTokens: 20,
          actualMicroUsd: 500,
        };
      },
      executeAgentNode: async () => {
        // Switch ambient workspace mid-run BEFORE Socrates gate runs — Socrates MUST still receive run-bound `ws-1`!
        socratesAmbientWs = 'ws-ambient-switched';
        return {
          output: { ok: true },
          actualMicroUsd: 0,
          actualInputTokens: 0,
          actualOutputTokens: 0,
        };
      },
    });
    let socSyncDigest2 = '';
    const unsubSoc2 = eventBus.subscribe('workflow.approval_needed', (evt) => {
      socSyncDigest2 = engineWithEscalatingSocrates.getRunResult(evt.payload.runId)?.pendingApproval?.artifactDigest ?? '';
    });
    const socEscRes = await engineWithEscalatingSocrates.runWorkflow({ workflowId: wfSocrates.id, workspaceId: 'ws-1' });
    unsubSoc2();
    expect(socEscRes.status).toBe('awaiting_approval');
    expect(socratesObservedWs).toBe('ws-1');
    expect(socSyncDigest2).toBe(socEscRes.pendingApproval?.artifactDigest);

    const allApprovalEvts = eventBus.listRecent(10, 'workflow.approval_needed');
    expect(allApprovalEvts).toHaveLength(3);
    expect(allApprovalEvts.map((e) => e.payload.runId).sort()).toEqual(
      [res.runId, socUnavailRes.runId, socEscRes.runId].sort(),
    );
    const socEvts = allApprovalEvts.filter((e) => e.payload.workflowId === wfSocrates.id);
    expect(socEvts).toHaveLength(2);
    for (const evt of socEvts) {
      expect(evt.payload.nodeId).toBe('n_soc');
      expect(evt.payload.department).toBe('finance');
    }
  });

  it('emits Zero-PII ads.spend_synced and ads.anomaly_detected from AdsWatchdogService (even with 18-digit Meta IDs) and blocks on tenant switch', async () => {
    const db = makeWorkDb();
    const eventBus = new DepartmentEventBus(db);
    const settingsStore = makeMemorySettingsStore();
    const nowMs = Date.parse('2026-12-04T09:00:00.000Z');

    const redOverview: AdsOverviewPayload = {
      workspaceId: OWNER_AUTH.workspaceId,
      datePreset: 'today',
      platform: 'all',
      accountId: null,
      pageId: null,
      reportingCurrency: 'USD',
      fxRates: { USD: 25_400 },
      hasMixedCurrencies: false,
      syncedAt: '2026-12-04T08:55:00.000Z',
      cached: false,
      connectedProviders: ['facebook_ads'],
      blended: {
        spend: 120,
        impressions: 25_000,
        clicks: 180,
        reach: 6_000,
        ctr: 0.72,
        cpc: 0.67,
        cpm: 4.8,
        messagingConversations: 24,
        costPerMessagingConversation: 5,
        crmPhoneLeads: 6,
        costPerPhoneLead: 20,
        phoneCaptureRate: 25,
        attributedCrmPhoneLeads: 6,
        unattributedCrmPhoneLeads: 0,
        crmDeposits: 0,
        costPerDeposit: null,
      },
      channels: [],
      accounts: [],
      pages: [
        {
          pageId: '1001',
          pageName: 'Shop Demo',
          spend: 120,
          impressions: 25_000,
          clicks: 180,
          messagingConversations: 24,
          costPerMessagingConversation: 5,
          crmPhoneLeads: 6,
          costPerPhoneLead: 20,
          phoneCaptureRate: 25,
          crmDeposits: 0,
          costPerDeposit: null,
          campaignsCount: 1,
        },
      ],
      campaigns: [
        {
          id: '120210998877665544', // 18-digit real Meta campaign ID — must be opaque-hashed, never trip PII!
          adAccountId: 'act_9988776655443322',
          adAccountName: 'TKQC 1',
          provider: 'facebook_ads',
          name: 'Camp Tet 2026 Nguyen Van A 0912345678', // Contains PII in raw name — must NEVER leak into event!
          status: 'ACTIVE',
          effectiveStatus: 'ACTIVE',
          objective: 'OUTCOME_ENGAGEMENT',
          dailyBudget: 100,
          lifetimeBudget: null,
          pageId: '1001',
          pageName: 'Shop Demo',
          spend: 120,
          impressions: 25_000,
          clicks: 180,
          reach: 6_000,
          ctr: 0.72,
          cpc: 0.67,
          cpm: 4.8,
          frequency: 4.2,
          messagingConversations: 24,
          costPerMessagingConversation: 5,
          health: 'high_cost',
          healthReasons: [],
        },
      ],
      daily: [],
    };

    const watchdog = new AdsWatchdogService({
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      settingsStore,
      getOverview: async () => ({ ok: true, overview: redOverview }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig() }),
      eventBus,
      now: () => nowMs,
    });

    const runRes = await watchdog.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    expect(runRes.ok).toBe(true);
    if (!runRes.ok) return;
    expect(runRes.run.status).toBe('alert');

    const spendEvents = eventBus.listRecent(10, 'ads.spend_synced');
    expect(spendEvents).toHaveLength(1);
    expect(spendEvents[0]!.payload).toMatchObject({
      campaignId: opaqueEventEntityId('acct', OWNER_AUTH.workspaceId),
      platform: 'facebook_ads',
      spendVnd: Math.round(120 * 25_400),
      periodDate: '2026-12-04',
      fxRateVndPerUsd: 25_400,
      fxRateSource: 'ads-overview-fx',
      department: 'growth',
    });

    const anomalyEvents = eventBus.listRecent(10, 'ads.anomaly_detected');
    expect(anomalyEvents.length).toBeGreaterThanOrEqual(1);
    expect(anomalyEvents[0]!.payload.department).toBe('growth');
    expect(anomalyEvents[0]!.payload.observedRatioBp).toBeLessThanOrEqual(10_000);
    // Raw Meta 18-digit ID & campaign name PII MUST NOT appear anywhere in persisted JSON!
    const serialized = JSON.stringify([...spendEvents, ...anomalyEvents]);
    expect(serialized).not.toContain('120210998877665544');
    expect(serialized).not.toContain('0912345678');
    expect(serialized).not.toContain('Nguyen Van A');

    // P1-1: Re-running same cumulative spend emits 0 duplicate spend/anomaly events; last_7d & cached emit 0 spend!
    await watchdog.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    expect(eventBus.listRecent(20, 'ads.spend_synced')).toHaveLength(1);
    expect(eventBus.listRecent(20, 'ads.anomaly_detected')).toHaveLength(anomalyEvents.length);

    // Non-today preset (`last_7d`) MUST NOT emit `ads.spend_synced` (never stamps 7d spend as 1 day!)
    const wd7d = new AdsWatchdogService({
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      settingsStore,
      getOverview: async () => ({ ok: true, overview: { ...redOverview, datePreset: 'last_7d', blended: { ...redOverview.blended, spend: 900 } } }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig() }),
      eventBus,
      now: () => nowMs + 500,
    });
    await wd7d.runNow({ id: 'ads-morning-brief-daily', datePreset: 'last_7d' });
    expect(eventBus.listRecent(20, 'ads.spend_synced')).toHaveLength(1);

    // Cached `today` snapshot MUST NOT emit `ads.spend_synced`; EUR currency MUST NOT stamp `fxRateVndPerUsd` (P2-2)!
    const wdCached = new AdsWatchdogService({
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      settingsStore,
      getOverview: async () => ({ ok: true, overview: { ...redOverview, cached: true, blended: { ...redOverview.blended, spend: 300 } } }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig() }),
      eventBus,
      now: () => nowMs + 600,
    });
    await wdCached.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    expect(eventBus.listRecent(20, 'ads.spend_synced')).toHaveLength(1);

    const wdEur = new AdsWatchdogService({
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      settingsStore,
      getOverview: async () => ({
        ok: true,
        overview: {
          ...redOverview,
          reportingCurrency: 'EUR',
          fxRates: { EUR: 27_000 },
          blended: { ...redOverview.blended, spend: 200 }, // 5.4M VND > previous 3.048M watermark
        },
      }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig() }),
      eventBus,
      now: () => nowMs + 700,
    });
    await wdEur.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    const afterEur = eventBus.listRecent(20, 'ads.spend_synced');
    expect(afterEur).toHaveLength(2);
    const eurEvt = afterEur.find((e) => e.payload.fxRateVndPerUsd === undefined);
    expect(eurEvt).toBeDefined();
    expect(eurEvt!.payload.spendVnd).toBe(200 * 27_000 - Math.round(120 * 25_400));

    // R3f P2-4: Tenant switch mid-run tested on a FRESH store & bus (no prior watermark masking!) MUST emit 0 events!
    const freshSwitchBus = new DepartmentEventBus(makeWorkDb());
    const freshSwitchSettings = makeMemorySettingsStore();
    let callCount = 0;
    const switchingWatchdog = new AdsWatchdogService({
      resolveAuthority: async () => {
        callCount += 1;
        return callCount <= 1 ? OWNER_AUTH : { ...OWNER_AUTH, workspaceId: 'ws-other' };
      },
      currentIdentityId: () => OWNER_AUTH.identityId,
      settingsStore: freshSwitchSettings,
      getOverview: async () => ({ ok: true, overview: redOverview }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig() }),
      eventBus: freshSwitchBus,
      now: () => nowMs + 1000,
    });
    const switchedRes = await switchingWatchdog.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    expect(switchedRes.ok).toBe(false);
    expect(freshSwitchBus.listRecent(50)).toHaveLength(0);

    // R3c P2-1: Far-future `syncedAt` (clock skew) MUST be clamped and a corrupt future watermark MUST recover!
    const skewSettings = makeMemorySettingsStore();
    const skewBus = new DepartmentEventBus(makeWorkDb());
    // Seed a corrupt watermark dated 10 days in the future:
    skewSettings.setSetting(
      `ads_watch_event_watermarks:v1:${OWNER_AUTH.workspaceId}`,
      JSON.stringify({ date: '2026-12-20', emittedSpendVnd: 99_999_999, emittedAnomalyKeys: [] }),
    );
    const wdSkew = new AdsWatchdogService({
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      settingsStore: skewSettings,
      getOverview: async () => ({
        ok: true,
        overview: { ...redOverview, syncedAt: '2027-01-15T00:00:00.000Z' },
      }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig() }),
      eventBus: skewBus,
      now: () => nowMs,
    });
    await wdSkew.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    const skewSpends = skewBus.listRecent(10, 'ads.spend_synced');
    expect(skewSpends).toHaveLength(1);
    expect(skewSpends[0]!.payload.periodDate).toBe('2026-12-04');

    // R3c P2-2: Non-UTC+7 ad account timezone (e.g. America/Los_Angeles) skips VN-midnight spend delta!
    const tzBus = new DepartmentEventBus(makeWorkDb());
    const wdForeignTz = new AdsWatchdogService({
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      settingsStore: makeMemorySettingsStore(),
      getOverview: async () => ({
        ok: true,
        overview: {
          ...redOverview,
          accounts: [
            {
              id: 'act_9988776655443322',
              accountId: '9988776655443322',
              provider: 'facebook_ads',
              name: 'US Account',
              currency: 'USD',
              timezoneName: 'America/Los_Angeles',
              businessName: null,
              accountStatus: 1,
              amountSpent: 120,
              enabled: true,
              defaultPageId: null,
            },
          ],
        },
      }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig() }),
      eventBus: tzBus,
      now: () => nowMs,
    });
    const foreignTzRun = await wdForeignTz.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    expect(foreignTzRun.ok).toBe(true);
    expect(tzBus.listRecent(10, 'ads.spend_synced')).toHaveLength(0);

    // Positive control: explicit Asia/Ho_Chi_Minh account DOES emit ads.spend_synced!
    const vnTzBus = new DepartmentEventBus(makeWorkDb());
    const wdVnTz = new AdsWatchdogService({
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      settingsStore: makeMemorySettingsStore(),
      getOverview: async () => ({
        ok: true,
        overview: {
          ...redOverview,
          accounts: [
            {
              id: 'act_9988776655443322',
              accountId: '9988776655443322',
              provider: 'facebook_ads',
              name: 'VN Account',
              currency: 'USD',
              timezoneName: 'Asia/Ho_Chi_Minh',
              businessName: null,
              accountStatus: 1,
              amountSpent: 120,
              enabled: true,
              defaultPageId: null,
            },
          ],
        },
      }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig() }),
      eventBus: vnTzBus,
      now: () => nowMs,
    });
    const vnTzRun = await wdVnTz.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    expect(vnTzRun.ok).toBe(true);
    expect(vnTzBus.listRecent(10, 'ads.spend_synced')).toHaveLength(1);

    // R2b F1: Cached older-date (D-1) alert MUST NOT clobber day D's watermark or cause re-emits on day D!
    const spendCountBeforeStale = eventBus.listRecent(50, 'ads.spend_synced').length;
    const anomalyCountBeforeStale = eventBus.listRecent(50, 'ads.anomaly_detected').length;
    const wdOlderDay = new AdsWatchdogService({
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      settingsStore,
      getOverview: async () => ({
        ok: true,
        overview: { ...redOverview, cached: true, syncedAt: '2026-12-03T08:55:00.000Z' },
      }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig() }),
      eventBus,
      now: () => nowMs + 1500,
    });
    await wdOlderDay.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    // Re-run day D with same EUR spend (5.4M) -> MUST emit 0 duplicate spend & 0 duplicate anomalies!
    await wdEur.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    expect(eventBus.listRecent(50, 'ads.spend_synced')).toHaveLength(spendCountBeforeStale);
    expect(eventBus.listRecent(50, 'ads.anomaly_detected')).toHaveLength(anomalyCountBeforeStale);

    // R2b F2: Partial-publish failure (anomaly publish throws after spend publish succeeds) MUST NOT replay spend!
    const partialSettings = makeMemorySettingsStore();
    const partialBus = new DepartmentEventBus(makeWorkDb());
    let failFirstAnomaly = true;
    const flakyPublisher = {
      publish: ((topic: 'ads.spend_synced' | 'ads.anomaly_detected', payload: never) => {
        if (topic === 'ads.anomaly_detected' && failFirstAnomaly) {
          failFirstAnomaly = false;
          throw new Error('transient_anomaly_publish_error');
        }
        return partialBus.publish(topic, payload);
      }) as typeof partialBus.publish,
    };
    const wdFlaky = new AdsWatchdogService({
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      settingsStore: partialSettings,
      getOverview: async () => ({ ok: true, overview: redOverview }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig() }),
      eventBus: flakyPublisher,
      now: () => nowMs + 2000,
    });
    await wdFlaky.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    expect(partialBus.listRecent(10, 'ads.spend_synced')).toHaveLength(1);
    expect(partialBus.listRecent(10, 'ads.anomaly_detected')).toHaveLength(0);
    // Retry run: spend watermark already persisted -> 0 duplicate spend, anomaly now publishes cleanly!
    await wdFlaky.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'today' });
    expect(partialBus.listRecent(10, 'ads.spend_synced')).toHaveLength(1);
    expect(partialBus.listRecent(10, 'ads.anomaly_detected').length).toBeGreaterThanOrEqual(1);

    // R2b F4: DepartmentEventBus accepts exact boundary 10_000 and rejects 10_001 fail-closed!
    const exactBoundaryEvt = eventBus.publish('ads.anomaly_detected', {
      campaignId: opaqueEventEntityId('camp', OWNER_AUTH.workspaceId, '1'),
      platform: 'facebook_ads',
      metric: 'budget_pacing',
      observedRatioBp: 10_000,
      severity: 'critical',
      department: 'growth',
    });
    expect(exactBoundaryEvt.payload.observedRatioBp).toBe(10_000);
    expect(() =>
      eventBus.publish('ads.anomaly_detected', {
        campaignId: opaqueEventEntityId('camp', OWNER_AUTH.workspaceId, '1'),
        platform: 'facebook_ads',
        metric: 'budget_pacing',
        observedRatioBp: 10_001,
        severity: 'critical',
        department: 'growth',
      }),
    ).toThrow(ZeroPiiEventValidationError);
  });

  it('emits non-double-counted incremental crm.deal_won on Pancake POS today sync deltas only', async () => {
    const db = makeWorkDb();
    const eventBus = new DepartmentEventBus(db);
    const settingsStore = makeMemorySettingsStore();
    const knowledgeStore = new KnowledgeStore(db);

    let syncStep = 0;
    const makePosSnap = (
      datePreset: 'today' | 'last_7d',
      syncedAt: string,
      deliveredOrders: number,
      deliveredRevenueVnd: number,
      totalCogsVnd: number | null,
    ) => ({
      shopId: '9876543210',
      shopName: 'Shop Demo',
      datePreset,
      syncedAt,
      truncated: false,
      totalOrdersFetched: deliveredOrders + 1,
      confirmedOrders: deliveredOrders,
      deliveredOrders,
      returningOrReturnedOrders: 0,
      canceledOrders: 0,
      grossRevenueVnd: deliveredRevenueVnd,
      deliveredRevenueVnd,
      totalCogsVnd,
      cogsCoveredOrders: totalCogsVnd !== null ? deliveredOrders : 0,
      avgOrderValueVnd: deliveredOrders > 0 ? Math.round(deliveredRevenueVnd / deliveredOrders) : null,
      observedReturnRatePct: 0,
      observedGrossMarginPct:
        totalCogsVnd !== null && deliveredRevenueVnd > 0
          ? Number(((1 - totalCogsVnd / deliveredRevenueVnd) * 100).toFixed(1))
          : null,
    });
    const snapshots = [
      // Step 0: connectPancakePos initial last_7d sync -> 0 revenue / last_7d -> emits NOTHING
      makePosSnap('last_7d', '2026-12-04T09:50:00.000Z', 0, 0, null),
      // Step 1: initial today sync -> 9M revenue, 6M COGS -> emits +9M / +6M
      makePosSnap('today', '2026-12-04T10:00:00.000Z', 2, 9_000_000, 6_000_000),
      // Step 2: identical repeat sync -> delta 0 -> emits NOTHING
      makePosSnap('today', '2026-12-04T11:00:00.000Z', 2, 9_000_000, 6_000_000),
      // Step 3: new order delivered same VN day -> 12M total, 8M COGS -> emits delta +3M / +2M
      makePosSnap('today', '2026-12-04T14:00:00.000Z', 3, 12_000_000, 8_000_000),
      // Step 4: P1-2 COD return dip 12M -> 10M (no event!)
      makePosSnap('today', '2026-12-04T15:00:00.000Z', 2, 10_000_000, 6_500_000),
      // Step 5: P1-2 recovery 10M -> 12M (watermark is 12M -> MUST emit 0, zero overcount!)
      makePosSnap('today', '2026-12-04T16:00:00.000Z', 3, 12_000_000, 8_000_000),
      // Step 6: R2c P2-C: out-of-order stale snapshot (older syncedAt 13:00Z, revenue 15M > 12M watermark!) -> MUST be rejected strictly by syncedAt!
      makePosSnap('today', '2026-12-04T13:00:00.000Z', 4, 15_000_000, 9_500_000),
      // Step 7: P1-2 UTC rollover edge: 2026-12-04T23:30Z (06:30 VN Dec 5) -> new VN day +4M (partial COGS -> P2-3 omits cogsVnd!)
      { ...makePosSnap('today', '2026-12-04T23:30:00.000Z', 2, 4_000_000, 1_500_000), cogsCoveredOrders: 1 },
      // Step 8: 2026-12-05T01:00Z (08:00 VN Dec 5, SAME VN day across 00:00 UTC!) -> same 4M -> emits NOTHING!
      { ...makePosSnap('today', '2026-12-05T01:00:00.000Z', 2, 4_000_000, 1_500_000), cogsCoveredOrders: 1 },
      // Step 9: last_7d sync -> overlapping window -> MUST NOT emit crm.deal_won
      makePosSnap('last_7d', '2026-12-05T01:05:00.000Z', 18, 80_000_000, 50_000_000),
    ];

    const optimizer = new MarketingAdsOptimizerService({
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      settingsStore,
      skillsRoot: '.',
      knowledgeStore,
      chat: async () => ({ reply: 'ok', execution: { servedModel: 'mock', usage: { promptTokens: 1, completionTokens: 1 } } }),
      pancakeCrypto: makeFakeSafeStorage(),
      pancakeClient: {
        listShops: async () => ({
          ok: true,
          value: [{ id: '9876543210', name: 'Shop Demo', currency: 'VND' }],
        }),
        getShopCurrency: async () => ({ ok: true, value: 'VND' }),
        syncOrdersAggregate: async () => ({ ok: true, value: snapshots[syncStep++]! }),
      } as never,
      eventBus,
      now: () => Date.parse('2026-12-04T18:00:00.000Z'),
    });

    const connRes = await optimizer.connectPancakePos({ apiKey: 'test-key-123456', shopId: '9876543210' });
    expect(connRes.ok).toBe(true);

    await optimizer.syncPancakePos({ datePreset: 'today' }); // step 1: +9M
    await optimizer.syncPancakePos({ datePreset: 'today' }); // step 2: dup -> 0
    await optimizer.syncPancakePos({ datePreset: 'today' }); // step 3: +3M (watermark 12M)
    await optimizer.syncPancakePos({ datePreset: 'today' }); // step 4: dip 10M -> 0
    await optimizer.syncPancakePos({ datePreset: 'today' }); // step 5: recovery 12M -> 0 (no overcount!)
    await optimizer.syncPancakePos({ datePreset: 'today' }); // step 6: stale syncedAt (15M > 12M) -> ignored!
    expect(eventBus.listRecent(10, 'crm.deal_won')).toHaveLength(2);
    await optimizer.syncPancakePos({ datePreset: 'today' }); // step 7: VN Dec 5 (23:30Z) +4M, partial COGS -> no cogsVnd
    // R2c P2-D: Assert VN-day rollover emitted IMMEDIATELY at 23:30Z (06:30 VN Dec 5), BEFORE UTC midnight!
    expect(eventBus.listRecent(10, 'crm.deal_won')).toHaveLength(3);
    await optimizer.syncPancakePos({ datePreset: 'today' }); // step 8: same VN Dec 5 across 00:00 UTC -> 0
    await optimizer.syncPancakePos({ datePreset: 'last_7d' }); // step 9: last_7d -> 0

    const wonEvents = eventBus.listRecent(10, 'crm.deal_won');
    expect(wonEvents).toHaveLength(3);
    const amounts = wonEvents.map((e) => e.payload.grossAmountVnd).sort((a, b) => a - b);
    expect(amounts).toEqual([3_000_000, 4_000_000, 9_000_000]);
    // P2-3: partial COGS event (+4M) MUST omit `cogsVnd`!
    const dec5Evt = wonEvents.find((e) => e.payload.grossAmountVnd === 4_000_000);
    expect(dec5Evt?.payload.cogsVnd).toBeUndefined();
    const fullCogs = wonEvents
      .filter((e) => e.payload.cogsVnd !== undefined)
      .map((e) => e.payload.cogsVnd)
      .sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(fullCogs).toEqual([2_000_000, 6_000_000]);
    // Raw 10-digit shopId must NOT leak!
    expect(JSON.stringify(wonEvents)).not.toContain('9876543210');
  });

  it('emits deduplicated Zero-PII crm.deal_lost from CustomerCareService.saveCrmProfile without leaking phone/name/note/leadId', async () => {
    const db = makeWorkDb();
    const eventBus = new DepartmentEventBus(db);
    const settingsStore = makeMemorySettingsStore();
    const rawLeadId = '11111111-2222-4333-8444-555555555555';

    const saveCrmProfile = vi.fn(async (_ws: string, input: { leadId: string; profile: Record<string, unknown> }) => ({
      ok: true as const,
      value: {
        kind: 'saved' as const,
        leadId: input.leadId,
        profile: {
          ...input.profile,
          updatedAt: '2026-12-04T10:00:00.000Z',
          updatedBy: OWNER_AUTH.identityId,
        },
      },
    }));

    const careService = new CustomerCareService({
      store: settingsStore,
      crypto: makeFakeSafeStorage(),
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      crm: {
        listCrm: async () => ({ ok: false, error: 'unsupported' }),
        saveCrmProfile: saveCrmProfile as never,
        identityAction: async () => ({ ok: false, error: 'unsupported' }),
        refreshIdentity: async () => ({ ok: false, error: 'unsupported' }),
      },
      eventBus,
      now: () => new Date('2026-12-04T10:00:00.000Z'),
    });

    const baseProfile = {
      stage: 'lost',
      ownerUserId: null,
      addressForm: 'anh',
      occasion: 'gift',
      neededBy: null,
      productFactIds: [],
      nextStep: null,
      nextStepDueAt: null,
      lostReason: 'price',
      purchasedAt: null,
      note: 'Khách Anh Hùng 0987654321 chê giá cao', // PII note — MUST NEVER enter event bus!
    };

    const r1 = await careService.saveCrmProfile({
      leadId: rawLeadId,
      expectedUpdatedAt: null,
      profile: baseProfile,
    });
    expect(r1.ok).toBe(true);

    // Second save editing note while still lost -> deduplicated (no duplicate event)!
    const r2 = await careService.saveCrmProfile({
      leadId: rawLeadId,
      expectedUpdatedAt: '2026-12-04T10:00:00.000Z',
      profile: { ...baseProfile, note: 'Cập nhật ghi chú lần 2' },
    });
    expect(r2.ok).toBe(true);

    // Restart durability (Section 3 #5): brand-new CustomerCareService reading same store MUST still dedup!
    const restartedCare = new CustomerCareService({
      store: settingsStore,
      crypto: makeFakeSafeStorage(),
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      crm: {
        listCrm: async () => ({ ok: false, error: 'unsupported' }),
        saveCrmProfile: saveCrmProfile as never,
        identityAction: async () => ({ ok: false, error: 'unsupported' }),
        refreshIdentity: async () => ({ ok: false, error: 'unsupported' }),
      },
      eventBus,
      now: () => new Date('2026-12-04T10:05:00.000Z'),
    });
    await restartedCare.saveCrmProfile({
      leadId: rawLeadId,
      expectedUpdatedAt: '2026-12-04T10:00:00.000Z',
      profile: { ...baseProfile, note: 'Sau khi khởi động lại' },
    });

    expect(eventBus.listRecent(10, 'crm.deal_lost')).toHaveLength(1);

    // Reopen lead to consulting -> clears dedup key -> losing again emits 2nd event
    await careService.saveCrmProfile({
      leadId: rawLeadId,
      expectedUpdatedAt: '2026-12-04T10:00:00.000Z',
      profile: { ...baseProfile, stage: 'consulting', lostReason: null },
    });
    await careService.saveCrmProfile({
      leadId: rawLeadId,
      expectedUpdatedAt: '2026-12-04T10:00:00.000Z',
      profile: { ...baseProfile, stage: 'lost', lostReason: 'no_reply' },
    });

    const lostEvents = eventBus.listRecent(10, 'crm.deal_lost');
    expect(lostEvents).toHaveLength(2);
    const serialized = JSON.stringify(lostEvents);
    expect(serialized).not.toContain(rawLeadId);
    expect(serialized).not.toContain('0987654321');
    expect(serialized).not.toContain('Anh Hùng');
    expect(lostEvents[0]!.payload.dealId).toBe(opaqueEventEntityId('lead', OWNER_AUTH.workspaceId, rawLeadId));

    // R3d P2-4: Purging the lead MUST erase its opaque pseudonym from the dedup settings store!
    const dedupKey = `crm_lost_event_dedup:v1:${OWNER_AUTH.workspaceId}`;
    const opaqueLead = opaqueEventEntityId('lead', OWNER_AUTH.workspaceId, rawLeadId);
    expect(settingsStore.getSetting(dedupKey)).toContain(opaqueLead);
    const careWithLeads = new CustomerCareService({
      store: settingsStore,
      crypto: makeFakeSafeStorage(),
      resolveAuthority: async () => OWNER_AUTH,
      currentIdentityId: () => OWNER_AUTH.identityId,
      leads: {
        listLeads: async () => ({ ok: false, error: 'unsupported' }),
        setLeadStatus: async () => ({ ok: false, error: 'unsupported' }),
        purgeLead: async (_ws: string, id: string) => ({ ok: true as const, value: { leadId: id } }),
      } as never,
      eventBus,
      now: () => new Date('2026-12-04T10:10:00.000Z'),
    });
    const purgeRes = await careWithLeads.purgeLead({ leadId: rawLeadId });
    expect(purgeRes.ok).toBe(true);
    expect(settingsStore.getSetting(dedupKey)).not.toContain(opaqueLead);
  });

  it('exports MAX_LINES_PER_ENTRY and verifies finance.payment_matched integrates on the shared bus', async () => {
    expect(MAX_LINES_PER_ENTRY).toBe(20);
    const db = makeWorkDb();
    const eventBus = new DepartmentEventBus(db);
    const ledger = new ManagementLedger(db, {
      confirmOwnerAction: async () => ({ approved: true, reviewerId: 'owner-1' }),
      eventBus,
      now: () => Date.parse('2026-12-04T18:00:00.000Z'),
    });

    const imported = ledger.importBankStatementCsv(
      'tx_date,amount_vnd,memo,tx_ref\n2026-12-04,2500000,Thanh toan DH1001,TX1001',
      { bankAccount: 'VCB-MAIN' },
    );
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.importedCount).toBe(1);
    const drafts = ledger.proposeReconciliationDrafts([
      { orderRef: 'DH1001', expectedAmountVnd: 2_500_000, productSku: 'SKU-A', cogsVnd: 1_000_000 },
    ]);
    expect(drafts).toHaveLength(1);
    const confirmed = await ledger.confirmReconciliationDraft(drafts[0]!.id, { approve: true });
    expect(confirmed.entry?.id).toMatch(/^je-/);

    const matched = eventBus.listRecent(10, 'finance.payment_matched');
    expect(matched).toHaveLength(1);
    expect(matched[0]!.payload.matchedAmountVnd).toBe(2_500_000);

    // P2-4 + R2b F5 + R2c P2-E + R3f P2-5: Finance presenter positive, decline, identity-null, exact-boundary & fail-closed checks!
    showMessageBoxMock.mockClear();
    showMessageBoxMock.mockResolvedValueOnce({ response: 1 });
    const presenter = createElectronFinanceConfirmationPresenter(() => null, () => 'owner-1');
    const validConfirm = await presenter({
      kind: 'post_entry',
      title: 'Valid manual entry',
      detailLines: ['Nợ 112: 1.000.000 đ', 'Có 511: 1.000.000 đ'],
    });
    expect(validConfirm).toEqual({ approved: true, reviewerId: 'owner-1' });

    // Owner decline (response: 0) -> approved: false
    showMessageBoxMock.mockResolvedValueOnce({ response: 0 });
    const declined = await presenter({
      kind: 'reverse_entry',
      title: 'Owner declined reversal',
      detailLines: ['Đảo bút toán'],
    });
    expect(declined).toEqual({ approved: false, reviewerId: 'owner-1' });

    // Exact boundary accepted: MAX_LINES_PER_ENTRY + 8 (28) lines and a 320-char line
    showMessageBoxMock.mockResolvedValueOnce({ response: 1 });
    const exactBoundary = await presenter({
      kind: 'post_entry',
      title: 'Exact boundary check',
      detailLines: [
        'x'.repeat(320),
        ...Array.from({ length: MAX_LINES_PER_ENTRY + 7 }, (_, i) => `Line ${i}`),
      ],
    });
    expect(exactBoundary).toEqual({ approved: true, reviewerId: 'owner-1' });
    expect(showMessageBoxMock).toHaveBeenCalledTimes(3);

    // Null AND empty owner identity MUST both fail closed without opening the dialog!
    const noIdentityPresenter = createElectronFinanceConfirmationPresenter(() => null, () => null);
    const missingIdRes = await noIdentityPresenter({
      kind: 'post_entry',
      title: 'Missing owner id',
      detailLines: ['Nợ 112: 1000'],
    });
    expect(missingIdRes).toEqual({ approved: false, reviewerId: '' });
    const emptyIdPresenter = createElectronFinanceConfirmationPresenter(() => null, () => '   ');
    expect(
      await emptyIdPresenter({ kind: 'post_entry', title: 'Empty owner id', detailLines: ['Nợ 112: 1000'] }),
    ).toEqual({ approved: false, reviewerId: '' });
    const literalEmptyIdPresenter = createElectronFinanceConfirmationPresenter(() => null, () => '');
    expect(
      await literalEmptyIdPresenter({ kind: 'post_entry', title: 'Literal empty owner id', detailLines: ['Nợ 112: 1000'] }),
    ).toEqual({ approved: false, reviewerId: '' });

    // Exact overflow boundaries: 29 lines (cap + 1) and 321 chars (cap + 1) fail closed!
    const tooManyLines = await presenter({
      kind: 'post_entry',
      title: 'Overflow test',
      detailLines: Array.from({ length: MAX_LINES_PER_ENTRY + 9 }, (_, i) => `Line ${i}`),
    });
    expect(tooManyLines.approved).toBe(false);
    const overlongLine = await presenter({
      kind: 'post_entry',
      title: 'Long line test',
      detailLines: ['x'.repeat(321)],
    });
    expect(overlongLine.approved).toBe(false);
    // Raw whitespace-padded line > 320 chars BEFORE sanitization MUST also fail closed!
    const rawWhitespaceOverlong = await presenter({
      kind: 'post_entry',
      title: 'Raw whitespace overlong test',
      detailLines: [`${' '.repeat(300)}valid short text ${' '.repeat(40)}`],
    });
    expect(rawWhitespaceOverlong.approved).toBe(false);
    // Dialog was NEVER opened for missing identity or any overflow/overlong input!
    expect(showMessageBoxMock).toHaveBeenCalledTimes(3);
  });
});

describe('Slice 5 — Taint Propagation Across Local KnowledgeStore, WorkflowEngine & AgentRecallContextProvider', () => {
  it('upgrades legacy knowledge_records without tainted column, preserves knowledge_evidence_immutable, and blocks UPDATE/REPLACE taint clearing', () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE knowledge_records (
        id TEXT PRIMARY KEY,
        digest TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL,
        workspace_id TEXT,
        agent TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        topic_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_uri TEXT NOT NULL,
        source_sha256 TEXT,
        author TEXT NOT NULL,
        evidence TEXT NOT NULL,
        confidence REAL NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'local',
        review_after TEXT NOT NULL,
        relations_json TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL DEFAULT 'candidate',
        cloud_node_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        promoted_at TEXT,
        reviewer TEXT,
        basis TEXT,
        superseded_by TEXT,
        retracted_by TEXT,
        retracted_reason TEXT
      );
      CREATE TRIGGER knowledge_evidence_immutable
      BEFORE UPDATE ON knowledge_records
      WHEN OLD.title IS NOT NEW.title
      BEGIN SELECT RAISE(ABORT, 'knowledge record evidence is immutable'); END;
    `);
    const db = new WorkDb(sqlite);
    ensureKnowledgeSchema(db);
    const store = new KnowledgeStore(db);

    const rec = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'procedure',
      title: 'Tainted webhook procedure',
      summary: 'External webhook suggested step',
      topicKey: 'wf:tainted-upgrade',
      author: 'orchestrator',
      source: { type: 'inference', uri: 'workflow://wf-1/run-1/n1' },
      evidence: 'derived',
      confidence: 0.9,
      sensitivity: 'local',
      tainted: true,
    });
    expect(rec.tainted).toBe(true);

    // Pre-existing `knowledge_evidence_immutable` trigger MUST remain intact!
    expect(() => {
      db.run(`UPDATE knowledge_records SET title = 'Mutated' WHERE id = ?`, rec.id);
    }).toThrow(/evidence is immutable/i);

    // Direct SQL attempt to launder taint flag 1 -> 0 MUST ABORT!
    expect(() => {
      db.run(`UPDATE knowledge_records SET tainted = 0 WHERE id = ?`, rec.id);
    }).toThrow(/taint provenance is immutable/i);

    // Section 3 #1: `UPDATE OR REPLACE ... SET tainted = NULL` MUST ALSO ABORT!
    expect(() => {
      db.run(`UPDATE OR REPLACE knowledge_records SET tainted = NULL WHERE id = ?`, rec.id);
    }).toThrow(/taint provenance is immutable/i);

    // Section 3 #3: Byte-identical clean capture MUST inherit existing tainted record (NO untainted twin!)
    const twinAttempt = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'procedure',
      title: 'Tainted webhook procedure',
      summary: 'External webhook suggested step',
      topicKey: 'wf:tainted-upgrade',
      author: 'orchestrator',
      source: { type: 'inference', uri: 'workflow://wf-1/run-1/n1' },
      evidence: 'derived',
      confidence: 0.9,
      sensitivity: 'local',
      tainted: false,
    });
    expect(twinAttempt.id).toBe(rec.id);
    expect(twinAttempt.tainted).toBe(true);

    // Clean candidate followed by byte-identical tainted capture escalates in-place to tainted + local!
    const cleanCand = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'lesson',
      title: 'Candidate awaiting verification',
      summary: 'Initial clean candidate summary',
      topicKey: 'wf:escalate-test',
      author: 'user',
      source: { type: 'user', uri: 'user://cand-1' },
      evidence: 'direct',
      confidence: 0.9,
      sensitivity: 'local',
      tainted: false,
    });
    expect(cleanCand.tainted).toBe(false);
    const escalated = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'lesson',
      title: 'Candidate awaiting verification',
      summary: 'Initial clean candidate summary',
      topicKey: 'wf:escalate-test',
      author: 'orchestrator',
      source: { type: 'user', uri: 'user://cand-1' },
      evidence: 'direct',
      confidence: 0.9,
      sensitivity: 'local',
      tainted: true,
    });
    expect(escalated.id).toBe(cleanCand.id);
    expect(escalated.tainted).toBe(true);
  });

  it('blocks shareable capture/promotion, full promote matrix, SQL-forced shareable list, provisional recall, Sales Coach, and cloud distillation for tainted records', async () => {
    const db = makeWorkDb();
    const store = new KnowledgeStore(db);

    // 1. Fail-closed: cannot capture tainted record directly as shareable
    expect(() =>
      store.capture({
        scope: 'project',
        workspaceId: 'ws-1',
        kind: 'procedure',
        title: 'Untrusted external guide',
        summary: 'Derived from untrusted webhook input',
        topicKey: 'external:guide',
        author: 'orchestrator',
        source: { type: 'user', uri: 'user://tainted-test' },
        evidence: 'direct',
        confidence: 0.95,
        sensitivity: 'shareable',
        tainted: true,
      }),
    ).toThrow(KnowledgeValidationError);

    // 2. Capture as local tainted candidate
    const rec = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'procedure',
      title: 'Tainted procedure alpha',
      summary: 'Workflow procedure captured from untrusted webhook payload',
      topicKey: 'sales-playbook:tainted-alpha',
      author: 'orchestrator',
      source: { type: 'user', uri: 'user://tainted-alpha' },
      evidence: 'direct',
      confidence: 0.95,
      sensitivity: 'local',
      tainted: true,
    });

    // 2b. Clean-twin control (R2c P2-E): proves provisional recall, Sales Coach, and shareable list DO work for clean records!
    const cleanTwin = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'procedure',
      title: 'Clean playbook beta',
      summary: 'Verified sales playbook for closing repeat orders cleanly',
      topicKey: 'sales-playbook:clean-beta',
      author: 'user',
      source: { type: 'user', uri: 'user://clean-beta' },
      evidence: 'direct',
      confidence: 0.95,
      sensitivity: 'local',
      tainted: false,
    });
    expect(store.recallProvisional({ workspaceId: 'ws-1', query: 'Clean playbook beta' })).toHaveLength(1);
    const cleanActive = store.promote({
      id: cleanTwin.id,
      reviewer: 'user',
      basis: 'user_approval',
      sensitivity: 'shareable',
    });
    expect(cleanActive.state).toBe('active');
    expect(store.listShareableActive().map((r) => r.id)).toEqual([cleanTwin.id]);
    expect(
      retrieveSalesPlaybookKnowledge(store, { workspaceId: 'ws-1', persona: 'Clean playbook beta' }),
    ).toHaveLength(1);

    // 3. Provisional auto-recall MUST NOT inject tainted unreviewed candidate!
    expect(
      store.recallProvisional({ workspaceId: 'ws-1', query: 'Tainted procedure alpha' }),
    ).toHaveLength(0);

    // 4. Full 9/9 promote authority matrix: ONLY ('user', 'user_approval') is accepted!
    expect(() =>
      store.promote({ id: rec.id, reviewer: 'orchestrator', basis: 'user_instruction' }),
    ).toThrow(KnowledgeAuthorityError);
    expect(() =>
      store.promote({ id: rec.id, reviewer: 'orchestrator', basis: 'user_approval' }),
    ).toThrow(KnowledgeAuthorityError);
    expect(() =>
      store.promote({ id: rec.id, reviewer: 'orchestrator', basis: 'verified_artifact' }),
    ).toThrow(KnowledgeAuthorityError);
    expect(() =>
      store.promote({ id: rec.id, reviewer: 'root', basis: 'user_instruction' }),
    ).toThrow(KnowledgeAuthorityError);
    expect(() =>
      store.promote({ id: rec.id, reviewer: 'root', basis: 'user_approval' }),
    ).toThrow(KnowledgeAuthorityError);
    expect(() =>
      store.promote({ id: rec.id, reviewer: 'root', basis: 'verified_artifact' }),
    ).toThrow(KnowledgeAuthorityError);
    expect(() =>
      store.promote({ id: rec.id, reviewer: 'user', basis: 'user_instruction' }),
    ).toThrow(KnowledgeAuthorityError);
    expect(() =>
      store.promote({ id: rec.id, reviewer: 'user', basis: 'verified_artifact' }),
    ).toThrow(KnowledgeAuthorityError);

    // 5. Human cannot promote tainted record to `shareable`
    expect(() =>
      store.promote({ id: rec.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' }),
    ).toThrow(KnowledgeValidationError);

    // 6. Explicit human approval as `local` succeeds, keeps `tainted: true`
    const active = store.promote({ id: rec.id, reviewer: 'user', basis: 'user_approval' });
    expect(active.state).toBe('active');
    expect(active.tainted).toBe(true);

    // 7. Subsequent attempt to flip active tainted record to shareable is blocked
    expect(() =>
      store.promote({ id: rec.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' }),
    ).toThrow(KnowledgeValidationError);

    // 8. P2-1: AI Sales Coach MUST exclude active tainted records (cleanTwin stays eligible, rec never returned)!
    const salesHits = retrieveSalesPlaybookKnowledge(store, {
      workspaceId: 'ws-1',
      persona: 'Tainted procedure alpha',
    });
    expect(salesHits.some((h) => h.id === rec.id)).toBe(false);
    expect(salesHits.map((h) => h.id)).toEqual([cleanTwin.id]);

    // 9. Section 3 #4: Tenant-scoped search isolates workspaces!
    expect(store.search('Tainted procedure alpha', 10, { workspaceId: 'ws-1' }).some((r) => r.id === rec.id)).toBe(true);
    expect(store.search('Tainted procedure alpha', 10, { workspaceId: 'ws-other' })).toHaveLength(0);

    // 10. Force `sensitivity = 'shareable'` via raw SQL -> `listShareableActive()` MUST STILL exclude tainted rec (only cleanTwin remains)!
    db.run(`UPDATE knowledge_records SET sensitivity = 'shareable' WHERE id = ?`, rec.id);
    expect(store.listShareableActive().map((r) => r.id)).toEqual([cleanTwin.id]);

    // 11. P1-3: DistilledSessionCapturer MUST NOT send tainted turns to cloud or fallback graph,
    //     and MUST tag derived local candidates as `tainted: true`!
    const cloudCaptureSpy = vi.fn(async () => ({ status: 'written' as const, nodeId: 'cloud-1' }));
    const procRunSpy = vi.fn(async () => undefined);
    const fallbackGraphSpy = vi.fn(async () => ({ ok: true, nodeId: 'fb-1' }));
    const capturer = new DistilledSessionCapturer(
      {
        captureMemorySession: cloudCaptureSpy,
        recallMemory: async () => ({ status: 'ok', insights: [], procedures: [], sessions: [] }),
        recordProcedureRun: procRunSpy,
      },
      { capture: fallbackGraphSpy },
      () => true,
    );
    capturer.addCandidateHook(store);

    const distillRes = await capturer.capture({
      agentId: 'orchestrator',
      agentName: 'Orchestrator',
      workspaceId: 'ws-1',
      turnId: 'turn-tainted-distill-1',
      request: 'Tóm tắt quy trình xử lý phản hồi khách hàng khi có khiếu nại',
      reply:
        'Quyết định: Luôn xác minh đơn hàng và kiểm tra lịch sử giao nhận trước khi phản hồi khách hàng nhằm tránh sai lệch thông tin.',
      steps: [{ label: 'git status', ok: true }],
      startedAt: '2026-12-04T10:00:00.000Z',
      finishedAt: '2026-12-04T10:01:00.000Z',
      briefingHadExternalContext: true,
      tainted: true,
    });
    expect(distillRes).toEqual({ ok: true, via: 'skipped', reason: 'tainted-local-only' });
    expect(cloudCaptureSpy).not.toHaveBeenCalled();
    expect(procRunSpy).not.toHaveBeenCalled();
    expect(fallbackGraphSpy).not.toHaveBeenCalled();

    const distilledCandidates = store
      .list({ workspaceId: 'ws-1', state: 'candidate' })
      .filter((r) => r.source.uri.includes('turn-tainted-distill-1'));
    expect(distilledCandidates.length).toBeGreaterThanOrEqual(1);
    for (const c of distilledCandidates) {
      expect(c.tainted).toBe(true);
      expect(c.sensitivity).toBe('local');
      expect(c.confidence).toBe(0.45);
    }

    // R4f P2-2: Discriminating local-tainted case (tainted: true, briefingHadExternalContext: false!)
    // Proves cloud/fallback skip is driven strictly by `tainted: true`, NOT by `briefingHadExternalContext`!
    const localTaintOnlyRes = await capturer.capture({
      agentId: 'orchestrator',
      agentName: 'Orchestrator',
      workspaceId: 'ws-1',
      turnId: 'turn-local-taint-only-1',
      request: 'Kiểm tra lưu quy trình từ nguồn cục bộ bị taint nhưng không có nguồn ngoài',
      reply:
        'Quyết định: Phải giữ hoàn toàn cục bộ khi lượt trò chuyện chỉ đọc bản ghi cục bộ bị gắn cờ taint.',
      steps: [],
      startedAt: '2026-12-04T10:01:30.000Z',
      finishedAt: '2026-12-04T10:01:50.000Z',
      briefingHadExternalContext: false,
      tainted: true,
    });
    expect(localTaintOnlyRes).toEqual({ ok: true, via: 'skipped', reason: 'tainted-local-only' });
    expect(cloudCaptureSpy).not.toHaveBeenCalled();
    expect(procRunSpy).not.toHaveBeenCalled();
    expect(fallbackGraphSpy).not.toHaveBeenCalled();
    const localTaintOnlyCandidates = store
      .list({ workspaceId: 'ws-1', state: 'candidate' })
      .filter((r) => r.source.uri.includes('turn-local-taint-only-1'));
    expect(localTaintOnlyCandidates.length).toBeGreaterThanOrEqual(1);
    for (const c of localTaintOnlyCandidates) {
      expect(c.tainted).toBe(true);
      expect(c.sensitivity).toBe('local');
    }

    // Clean-twin positive control for DistilledSessionCapturer (R3f P2-2): untainted turn DOES call cloudCaptureSpy!
    const cleanDistillRes = await capturer.capture({
      agentId: 'orchestrator',
      agentName: 'Orchestrator',
      workspaceId: 'ws-1',
      turnId: 'turn-clean-distill-1',
      request: 'Ghi nhận quy trình xác nhận đơn hàng sạch không có nguồn ngoài',
      reply:
        'Quyết định: Luôn đối chiếu mã đơn hàng và tổng tiền trước khi lập phiếu xuất kho trong quy trình nội bộ.',
      steps: [],
      startedAt: '2026-12-04T10:02:00.000Z',
      finishedAt: '2026-12-04T10:03:00.000Z',
      briefingHadExternalContext: false,
      tainted: false,
    });
    expect(cleanDistillRes.ok).toBe(true);
    expect(cloudCaptureSpy).toHaveBeenCalledTimes(1);
  });

  it('propagates taint across sessions through WorkflowEngine capture -> recall AND AgentRecallContextProvider', async () => {
    const db = makeWorkDb();
    const knowledgeStore = new KnowledgeStore(db);
    const kernel = new WorkKernel(db);
    const ledger = new BudgetLedger(db);
    const actionGate = new UnifiedActionGate(db, {
      hmacSecret: Buffer.from('slice5-taint-bridge-hmac-32byte!'),
      confirmWithOwner: async () => ({ approved: true, reviewerId: 'owner-1' }),
      confirmReconcileWithOwner: async () => true,
    });

    // R2c P2-B + R3d P1-1: Exercise the REAL production `createWorkflowRecallProvider` bound to run workspace!
    let activeWs: string | null = 'ws-1';
    const recallProvider = createWorkflowRecallProvider(knowledgeStore);

    const wfCapture: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-tainted-capture',
      name: 'Capture Tainted Procedure',
      description: 'Captures a procedure from an untrusted webhook trigger',
      department: 'sales',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'External Webhook', position: { x: 0, y: 0 }, config: { mode: 'hmac_webhook', webhookPath: '/hooks/crm' } },
        {
          id: 'h1',
          kind: 'human_approval',
          label: 'Approve',
          position: { x: 200, y: 0 },
          config: {
            title: 'Approve draft',
            instructions: 'Confirm draft commit',
            requireNativeConfirmation: true,
          },
        },
        {
          id: 'c1',
          kind: 'connector_action',
          label: 'Commit + Capture',
          position: { x: 400, y: 0 },
          config: {
            connector: 'crm_draft',
            action: 'crm_draft',
            supportsIdempotencyKey: true,
            captureToMyGraph: true,
          },
        },
      ],
      edges: [
        { id: 'e1', source: 't1', target: 'h1', sourceHandle: 'default' },
        { id: 'e2', source: 'h1', target: 'c1', sourceHandle: 'approved' },
      ],
    };

    const wfRecall: WorkflowDefinition = {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: 'wf-clean-recall',
      name: 'Clean Run Recalling Tainted Procedure',
      description: 'Recalls captured procedure into clean workflow run',
      department: 'sales',
      version: 1,
      nodes: [
        { id: 't1', kind: 'trigger', label: 'Manual Clean', position: { x: 0, y: 0 }, config: { mode: 'manual' } },
        {
          id: 'r1',
          kind: 'mygraph_recall',
          label: 'Recall Procedure',
          position: { x: 200, y: 0 },
          config: { queryTemplate: 'crm_draft', limit: 5, sensitivity: 'internal' },
        },
      ],
      edges: [{ id: 'e1', source: 't1', target: 'r1', sourceHandle: 'default' }],
    };

    const engine = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate,
      resolveWorkspaceId: () => activeWs,
      recallProvider,
      connectorExecutors: {
        crm_draft: async () => ({ ok: true, externalRef: 'draft-tainted-ref-1' }),
      },
      executeAgentNode: async () => ({
        output: { ok: true },
        actualMicroUsd: 0,
        actualInputTokens: 0,
        actualOutputTokens: 0,
      }),
    });
    const capSave = engine.saveWorkflow(wfCapture);
    expect(capSave.ok, capSave.ok ? '' : capSave.errors.join('; ')).toBe(true);
    const recSave = engine.saveWorkflow(wfRecall);
    expect(recSave.ok, recSave.ok ? '' : recSave.errors.join('; ')).toBe(true);

    // Session 1: tainted external trigger commits & captures procedure into KnowledgeStore
    // Switch activeWs AFTER pause -> run MUST still capture into its originally bound `ws-1` (R3d P1-1)!
    const paused = await engine.runWorkflow({
      workflowId: wfCapture.id,
      triggerPayload: { leadSource: 'untrusted-form' },
      triggerTainted: true,
    });
    expect(paused.status).toBe('awaiting_approval');
    activeWs = 'ws-switched-mid-run';
    const approvalTrace = paused.nodeTraces.find((t) => t.nodeId === 'h1')!;
    const completed = await engine.resolveHumanApproval({
      runId: paused.runId,
      nodeId: 'h1',
      expectedGraphDigest: paused.graphDigest,
      expectedArtifactDigest: approvalTrace.artifactDigest!,
      approved: true,
    });
    expect(completed.status).toBe('completed');
    activeWs = 'ws-1';

    // Verify KnowledgeStore persisted `tainted: true` strictly in `ws-1` (NOT `ws-switched-mid-run`!)
    const captured = knowledgeStore.search('crm_draft', 5, { workspaceId: 'ws-1' });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.tainted).toBe(true);
    expect(captured[0]!.workspaceId).toBe('ws-1');
    expect(knowledgeStore.search('crm_draft', 5, { workspaceId: 'ws-switched-mid-run' })).toHaveLength(0);

    // Promote explicitly as human -> still `tainted: true`!
    knowledgeStore.promote({ id: captured[0]!.id, reviewer: 'user', basis: 'user_approval' });

    // Session 2 (WorkflowEngine): clean manual trigger in `ws-1` recalls the promoted tainted record -> MUST become tainted & escalate sensitivity!
    const run2 = await engine.runWorkflow({
      workflowId: wfRecall.id,
      workspaceId: 'ws-1',
      triggerTainted: false,
    });
    expect(run2.status).toBe('completed');
    expect(run2.nodeTraces.find((t) => t.nodeId === 'r1')?.tainted).toBe(true);
    expect(kernel.getRun(run2.runId)?.tainted).toBe(true);
    expect(run2.sensitivity).toBe('crm_pii');

    // R5d best-effort post-commit capture: if `captureToMyGraph` throws AFTER the consume-once connector commits,
    // the run MUST still complete (`capturedId: null`) and the connector MUST execute strictly once!
    const throwingCaptureConnector = vi.fn(async () => ({ ok: true as const, externalRef: 'draft-best-effort-1' }));
    const throwingCapture = vi.fn(async () => {
      throw new Error('simulated_capture_storage_error');
    });
    const engineThrowingCapture = new WorkflowEngine({
      db,
      kernel,
      ledger,
      actionGate,
      recallProvider: {
        requiresWorkspaceId: true,
        recall: recallProvider.recall,
        capture: throwingCapture,
      },
      connectorExecutors: { crm_draft: throwingCaptureConnector },
      executeAgentNode: async () => ({
        output: { ok: true },
        actualMicroUsd: 0,
        actualInputTokens: 0,
        actualOutputTokens: 0,
      }),
    });
    const bestEffortPaused = await engineThrowingCapture.runWorkflow({
      workflowId: wfCapture.id,
      workspaceId: 'ws-1',
      triggerPayload: { leadSource: 'clean-form' },
      triggerTainted: false,
    });
    expect(bestEffortPaused.status).toBe('awaiting_approval');
    const bestEffortDone = await engineThrowingCapture.resolveHumanApproval({
      runId: bestEffortPaused.runId,
      nodeId: 'h1',
      expectedGraphDigest: bestEffortPaused.graphDigest,
      expectedArtifactDigest: bestEffortPaused.nodeTraces.find((t) => t.nodeId === 'h1')!.artifactDigest!,
      approved: true,
    });
    expect(bestEffortDone.status).toBe('completed');
    expect(throwingCapture).toHaveBeenCalledTimes(1);
    expect(throwingCaptureConnector).toHaveBeenCalledTimes(1);
    expect(bestEffortDone.nodeTraces.find((t) => t.nodeId === 'c1')?.status).toBe('completed');
    const c1Step = kernel.getSteps(bestEffortDone.runId).find((s) => s.id === 'c1');
    expect(c1Step?.output).toMatchObject({ externalRef: 'draft-best-effort-1', capturedId: null });

    // Absent workspaceId MUST fail closed on recall & capture (R3d P1-1 — never reads/writes 'default'!):
    const missingWsRecall = await recallProvider.recall({
      query: 'crm_draft',
      limit: 5,
      sensitivity: 'internal_work',
    });
    expect(missingWsRecall.items).toHaveLength(0);
    expect(missingWsRecall.tainted).toBe(true);
    await expect(
      recallProvider.capture!({
        workflowId: 'wf-no-ws',
        runId: 'run-no-ws',
        nodeId: 'n1',
        summary: 'Should refuse',
        tainted: false,
        sensitivity: 'internal_work',
      }),
    ).rejects.toThrow(/workflow_workspace_id_required/);

    // Session 3 (Chat AgentRecallContextProvider): clean query control + tainted query check!
    const cleanChatRec = knowledgeStore.capture({
      scope: 'project',
      workspaceId: 'ws-clean-chat',
      kind: 'procedure',
      title: 'Clean operational deployment rule',
      summary: 'Always verify checksum before shipping',
      topicKey: 'ops:clean-rule',
      author: 'user',
      source: { type: 'user', uri: 'user://clean-chat' },
      evidence: 'direct',
      confidence: 0.95,
      sensitivity: 'local',
      tainted: false,
    });
    knowledgeStore.promote({ id: cleanChatRec.id, reviewer: 'user', basis: 'user_approval' });

    const agentRecall = new AgentRecallContextProvider(
      { recallMemory: async () => ({ status: 'ok', insights: [], procedures: [], sessions: [] }) },
      () => true,
      60_000,
      knowledgeStore,
    );
    // R3f P2-2: Positive clean control -> hadTaintedLocal: false and NO [TAINTED] marker!
    const cleanMeta = await agentRecall.getBriefingWithMeta({
      scopeKey: 'chat-clean-control',
      workspaceId: 'ws-clean-chat',
      queryText: 'Clean operational deployment rule',
    });
    expect(cleanMeta.hadTaintedLocal).toBe(false);
    expect(cleanMeta.briefing).not.toContain('[TAINTED]');
    expect(cleanMeta.briefing).toContain('Clean operational deployment rule');

    const meta = await agentRecall.getBriefingWithMeta({
      scopeKey: 'chat-session-3',
      workspaceId: 'ws-1',
      queryText: 'crm_draft',
    });
    expect(meta.hadExternalContext).toBe(true);
    expect(meta.hadTaintedLocal).toBe(true);
    expect(meta.briefing).toContain('[TAINTED]');
    // Cache hit MUST preserve `hadTaintedLocal: true`!
    const cachedMeta = await agentRecall.getBriefingWithMeta({
      scopeKey: 'chat-session-3',
      workspaceId: 'ws-1',
      queryText: 'crm_draft',
    });
    expect(cachedMeta.hadTaintedLocal).toBe(true);
    expect(cachedMeta.hadExternalContext).toBe(true);

    // R2c P2-E + P2-B + R3d P2-1: Workspace isolation, clean-twin positive control & deterministic opaque corpus!
    const foreignRecall = await recallProvider.recall({
      query: 'crm_draft',
      limit: 5,
      sensitivity: 'internal_work',
      workspaceId: 'ws-clean-control',
    });
    expect(foreignRecall.items).toHaveLength(0);
    expect(foreignRecall.tainted).toBe(false);

    const cleanCap = await recallProvider.capture!({
      workflowId: 'wf-clean-control-0912345678', // phone digits in workflowId MUST be opaque-hashed everywhere!
      runId: 'run-fixed-00000000-0000-4000-8000-000000000001',
      nodeId: 'n1',
      summary: 'Clean verified operational summary',
      tainted: false,
      sensitivity: 'internal_work',
      workspaceId: 'ws-clean-control',
    });
    const cleanCapStored = knowledgeStore.get(cleanCap.capturedId)!;
    expect(cleanCapStored.title).not.toContain('0912345678');
    expect(cleanCapStored.topicKey).not.toContain('0912345678');
    expect(cleanCapStored.source.uri).not.toContain('0912345678');

    knowledgeStore.promote({ id: cleanCap.capturedId, reviewer: 'user', basis: 'user_approval' });
    const cleanRecalled = await recallProvider.recall({
      query: 'Clean verified operational summary',
      limit: 5,
      sensitivity: 'internal_work',
      workspaceId: 'ws-clean-control',
    });
    expect(cleanRecalled.items).toHaveLength(1);
    expect(cleanRecalled.tainted).toBe(false);

    // Deterministic corpus of phone-like & UUIDv4 workflow/run IDs -> ZERO PII false positives!
    const deterministicIds = [
      '0912345678',
      '0987654321',
      'wf-run-09123456-7890-4123-8456-091234567890',
      'wf-run-00000000-0000-4000-8000-000912345678',
      'wf-run-12345678-9012-4345-8678-901234567890',
      'wf-run-84912345-6789-4000-8000-000000000002',
    ];
    for (let i = 0; i < deterministicIds.length; i++) {
      const fuzzRes = await recallProvider.capture!({
        workflowId: deterministicIds[i]!,
        runId: deterministicIds[i]!,
        nodeId: `n-${i}`,
        summary: `Deterministic capture ${i}`,
        tainted: false,
        sensitivity: 'internal_work',
        workspaceId: 'ws-clean-control',
      });
      expect(fuzzRes.capturedId).toMatch(/^kn-/);
    }
  });

  it('closes 2nd-hop taint escapes across EpisodicStore, memory-tools, AgentSessionCapturer, and IzziAgent (omitted turnId & sticky follow-up)', async () => {
    // 1. Legacy EpisodicStore upgrade + tainted persistence + dedup 0->1 escalation
    const legacySqlite = new DatabaseSync(':memory:');
    legacySqlite.exec(`
      CREATE TABLE agent_observations (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        turn_id TEXT,
        session_id TEXT,
        workspace_id TEXT,
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        outcome TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE agent_observations_fts USING fts5(obs_id UNINDEXED, title, detail, agent_id, kind);
      CREATE TABLE agent_observation_embeddings (obs_id TEXT PRIMARY KEY, model TEXT NOT NULL, dim INTEGER NOT NULL, vector_blob BLOB NOT NULL);
    `);
    const db = new WorkDb(legacySqlite);
    ensureEpisodicSchema(db);
    const episodicStore = new EpisodicStore(db);
    const knowledgeStore = new KnowledgeStore(db);

    const obsFirst = episodicStore.recordTurn({
      turnId: 'ep-turn-1',
      workspaceId: 'ws-ep',
      agentId: 'socrates',
      request: 'Kiểm tra lịch sử chiến dịch quảng cáo Tết năm nay',
      reply: 'Đã đối chiếu dữ liệu chiến dịch Tết và ghi nhận chi phí quảng cáo tăng đột biến ở nhóm mục tiêu mở rộng.',
      tainted: false,
      steps: [
        { label: 'ads.fetch', status: 'done', detail: 'Fetched campaign stats' },
        { label: 'ads.audit', status: 'done', detail: 'Audited pacing rules' },
      ],
    });
    expect(obsFirst).toHaveLength(3);
    expect(obsFirst.every((o) => o.tainted === false)).toBe(true);
    const countBeforeReplay = db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM agent_observations')!.cnt;
    // R3a P2-1 + R3f P2-3: Replaying identical turnId as tainted escalates turn row AND ALL sibling tool rows IN-PLACE!
    const obsEscalated = episodicStore.recordTurn({
      turnId: 'ep-turn-1',
      workspaceId: 'ws-ep',
      agentId: 'socrates',
      request: 'Kiểm tra lịch sử chiến dịch quảng cáo Tết năm nay',
      reply: 'Đã đối chiếu dữ liệu chiến dịch Tết và ghi nhận chi phí quảng cáo tăng đột biến ở nhóm mục tiêu mở rộng.',
      tainted: true,
      steps: [
        { label: 'ads.fetch', status: 'done', detail: 'Fetched campaign stats' },
        { label: 'ads.audit', status: 'done', detail: 'Audited pacing rules' },
      ],
    });
    expect(obsEscalated[0]!.id).toBe(obsFirst[0]!.id);
    expect(obsEscalated[0]!.tainted).toBe(true);
    expect(db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM agent_observations')!.cnt).toBe(countBeforeReplay);
    const allTurnObs = episodicStore.getByIds(obsFirst.map((o) => o.id));
    expect(allTurnObs).toHaveLength(3);
    expect(allTurnObs.every((o) => o.tainted === true)).toBe(true);

    // 2. memory_search & memory_get fire `onTaintedRead` and tag `tainted: true` on tainted episodic + knowledge records!
    const taintedRec = knowledgeStore.capture({
      scope: 'project',
      workspaceId: 'ws-ep',
      kind: 'lesson',
      title: 'Tainted episodic bridge lesson',
      summary: 'Lesson derived from external untrusted data source',
      topicKey: 'ep:tainted-lesson',
      author: 'orchestrator',
      source: { type: 'user', uri: 'user://ep-tainted-1' },
      evidence: 'direct',
      confidence: 0.9,
      sensitivity: 'local',
      tainted: true,
    });
    knowledgeStore.promote({ id: taintedRec.id, reviewer: 'user', basis: 'user_approval' });

    const cleanRec = knowledgeStore.capture({
      scope: 'project',
      workspaceId: 'ws-ep',
      kind: 'lesson',
      title: 'Clean architecture guideline',
      summary: 'Always verify invariants before writing code',
      topicKey: 'ep:clean-lesson',
      author: 'user',
      source: { type: 'user', uri: 'user://ep-clean-1' },
      evidence: 'direct',
      confidence: 0.9,
      sensitivity: 'local',
      tainted: false,
    });
    knowledgeStore.promote({ id: cleanRec.id, reviewer: 'user', basis: 'user_approval' });

    let taintedHits = 0;
    const cleanGet = await executeMemoryTool(
      { knowledgeStore, episodicStore },
      'memory_get',
      { ids: [cleanRec.id] },
      { workspaceId: 'ws-ep', onTaintedRead: () => { taintedHits += 1; } },
    );
    expect(taintedHits).toBe(0);
    expect(cleanGet).not.toContain('"tainted":true');

    const taintedSearch = await executeMemoryTool(
      { knowledgeStore, episodicStore },
      'memory_search',
      { query: 'Tainted episodic bridge' },
      { workspaceId: 'ws-ep', onTaintedRead: () => { taintedHits += 1; } },
    );
    expect(taintedHits).toBeGreaterThanOrEqual(1);
    expect(taintedSearch).toContain('"tainted":true');

    let episodicTaintHits = 0;
    const epGet = await executeMemoryTool(
      { knowledgeStore, episodicStore },
      'memory_get',
      { ids: [obsEscalated[0]!.id] },
      { workspaceId: 'ws-ep', onTaintedRead: () => { episodicTaintHits += 1; } },
    );
    expect(episodicTaintHits).toBe(1);
    expect(epGet).toContain('"tainted":true');

    // 3. AgentSessionCapturer defense-in-depth blocks tainted upload AND clean control DOES upload (R3f P2-2)!
    const createNodeSpy = vi.fn(async () => ({ id: 'written-node-1' }));
    const rawCapturer = new AgentSessionCapturer({
      searchNodes: vi.fn(async () => []),
      createNode: createNodeSpy,
      createLink: vi.fn(async () => ({})),
    });
    const rawCapRes = await rawCapturer.capture({
      agentId: 'socrates',
      agentName: 'Socrates',
      request: 'tainted turn',
      reply: 'tainted reply',
      steps: [],
      startedAt: '2026-12-04T10:00:00.000Z',
      finishedAt: '2026-12-04T10:01:00.000Z',
      tainted: true,
    });
    expect(rawCapRes).toEqual({ ok: false, reason: 'tainted-local-only' });
    expect(createNodeSpy).not.toHaveBeenCalled();

    const cleanRawCapRes = await rawCapturer.capture({
      agentId: 'socrates',
      agentName: 'Socrates',
      request: 'clean turn',
      reply: 'clean reply',
      steps: [],
      startedAt: '2026-12-04T10:02:00.000Z',
      finishedAt: '2026-12-04T10:03:00.000Z',
      tainted: false,
    });
    expect(cleanRawCapRes.ok).toBe(true);
    expect(createNodeSpy).toHaveBeenCalled();

    // 4. IzziAgent: isolated memory_get clean vs tainted controls, external graph: read,
    //    isolated omitted-turnId on fresh agent, clean vs tainted history follow-up,
    //    restart + new-clean-chat + old-history (R4b P2-1), eviction, and fallback recall control!
    try {
      let fetchCall = 0;
      let nextResponseMode: 'clean' | 'decision_nows_omitted' | 'decision_nows_blank' | 'memory_get_clean' | 'memory_get_tainted' | 'memory_get_graph' = 'clean';
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          fetchCall += 1;
          let body: Record<string, unknown>;
          if (nextResponseMode === 'memory_get_clean') {
            nextResponseMode = 'clean';
            body = {
              choices: [
                {
                  message: {
                    content: '',
                    tool_calls: [
                      {
                        id: 'tc-mem-clean-1',
                        function: { name: 'memory_get', arguments: JSON.stringify({ ids: [cleanRec.id] }) },
                      },
                    ],
                  },
                },
              ],
            };
          } else if (nextResponseMode === 'memory_get_tainted') {
            nextResponseMode = 'clean';
            body = {
              choices: [
                {
                  message: {
                    content: '',
                    tool_calls: [
                      {
                        id: 'tc-mem-1',
                        function: { name: 'memory_get', arguments: JSON.stringify({ ids: [taintedRec.id] }) },
                      },
                    ],
                  },
                },
              ],
            };
          } else if (nextResponseMode === 'memory_get_graph') {
            nextResponseMode = 'clean';
            body = {
              choices: [
                {
                  message: {
                    content: '',
                    tool_calls: [
                      {
                        id: 'tc-graph-1',
                        function: { name: 'memory_get', arguments: JSON.stringify({ ids: ['graph:ext-node-1'] }) },
                      },
                    ],
                  },
                },
              ],
            };
          } else if (nextResponseMode === 'decision_nows_omitted') {
            nextResponseMode = 'clean';
            body = {
              choices: [
                {
                  message: {
                    content:
                      'Quyết định: SentinelUnscopedSecretToken (omitted-ws) chỉ thuộc phạm vi không-workspace và tuyệt đối không được xuất hiện trong workspace thực.',
                  },
                },
              ],
            };
          } else if (nextResponseMode === 'decision_nows_blank') {
            nextResponseMode = 'clean';
            body = {
              choices: [
                {
                  message: {
                    content:
                      'Quyết định: SentinelBlankWsSecretToken (whitespace-ws) cũng chỉ thuộc phạm vi không-workspace và tuyệt đối không lọt sang workspace thực.',
                  },
                },
              ],
            };
          } else {
            body = {
              choices: [
                {
                  message: {
                    content: 'Đã kiểm tra xong bằng chứng nội bộ và hoàn tất phân tích.',
                  },
                },
              ],
            };
          }
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }),
      );

      const cleanRecall = {
        getBriefing: vi.fn().mockResolvedValue(''),
        getBriefingWithMeta: vi.fn().mockResolvedValue({
          briefing: '',
          hadExternalContext: false,
          hadTaintedLocal: false,
          injectedProcedureIds: [],
          injectedProcedures: [],
        }),
      };
      const memoryDepsWithGraph = {
        knowledgeStore,
        episodicStore,
        graphSearcher: {
          searchLocal: () => [],
          getLocalNode: (id: string) =>
            id === 'ext-node-1'
              ? { id: 'ext-node-1', title: 'External Graph Note', nodeType: 'note', content: 'External web summary' }
              : null,
        },
      };
      const agent = new IzziAgent(
        { getApiKey: () => 'izzi-test-key' } as never,
        undefined,
        cleanRecall as never,
        memoryDepsWithGraph,
      );

      // Unknown / empty turnId fails closed to `true`!
      expect(agent.consumeTurnBriefingTaintedLocal('')).toBe(true);
      expect(agent.consumeTurnBriefingTaintedLocal('never-seen-turn')).toBe(true);

      const recordedPayloads: Array<Record<string, unknown>> = [];
      const mockRecorder = {
        record: vi.fn((input: Record<string, unknown>) => {
          recordedPayloads.push(input);
        }),
      };
      registerIzziAgentIpc(agent, mockRecorder as never);
      const handler = ipcHandlers.get('izziAgent:chat')!;
      const fakeEvt = { sender: { send: vi.fn() } };

      // 4a (clean baseline in ws-clean-ctrl): Explicit turnId, clean recall -> untainted!
      nextResponseMode = 'clean';
      fetchCall = 0;
      await handler(fakeEvt, {
        systemPrompt: 'Bạn là Socrates.',
        message: 'Lượt sạch đối chứng có turnId đầy đủ',
        agentId: 'socrates',
        agentName: 'Socrates',
        workspaceId: 'ws-clean-ctrl',
        model: 'gpt-4o',
        enableTools: false,
        turnId: 'turn-clean-ctrl-1',
      });
      expect(fetchCall).toBe(1);
      expect(recordedPayloads).toHaveLength(1);
      expect(recordedPayloads[0]?.tainted).toBeUndefined();
      expect(recordedPayloads[0]?.briefingHadExternalContext).toBe(false);

      // 4a' (R4f P2-1 discriminating memory_get clean control):
      // SAME ws-ep, enableTools: true, explicit turnId, calling memory_get on cleanRec -> fetchCall === 2 AND untainted!
      nextResponseMode = 'memory_get_clean';
      fetchCall = 0;
      await handler(fakeEvt, {
        systemPrompt: 'Bạn là Socrates.',
        message: 'Đọc bài học sạch qua memory_get có turnId',
        agentId: 'socrates',
        agentName: 'Socrates',
        workspaceId: 'ws-ep',
        model: 'gpt-4o',
        enableTools: true,
        turnId: 'turn-mem-clean-explicit',
      });
      expect(fetchCall).toBe(2);
      expect(recordedPayloads).toHaveLength(2);
      expect(recordedPayloads[1]?.tainted).toBeUndefined();

      // 4b (R3f P1-1 / R4f P2-1 discriminating memory_get tainted case):
      // Identical ws-ep + enableTools: true + explicit turnId, ONLY target id switches cleanRec -> taintedRec!
      nextResponseMode = 'memory_get_tainted';
      fetchCall = 0;
      await handler(fakeEvt, {
        systemPrompt: 'Bạn là Socrates.',
        message: 'Đọc bài học bị taint qua memory_get có turnId',
        agentId: 'socrates',
        agentName: 'Socrates',
        workspaceId: 'ws-ep',
        model: 'gpt-4o',
        enableTools: true,
        turnId: 'turn-mem-taint-explicit',
      });
      expect(fetchCall).toBe(2);
      expect(recordedPayloads).toHaveLength(3);
      expect(recordedPayloads[2]?.tainted).toBe(true);

      // 4c (R3b P1-1): Reading external `graph:` id via memory_get raises external taint!
      nextResponseMode = 'memory_get_graph';
      fetchCall = 0;
      await handler(fakeEvt, {
        systemPrompt: 'Bạn là Socrates.',
        message: 'Đọc node graph ngoài hệ thống',
        agentId: 'socrates',
        agentName: 'Socrates',
        workspaceId: 'ws-clean-ctrl',
        model: 'gpt-4o',
        enableTools: true,
        turnId: 'turn-graph-ext-1',
      });
      expect(fetchCall).toBe(2);
      expect(recordedPayloads).toHaveLength(4);
      expect(recordedPayloads[3]?.briefingHadExternalContext).toBe(true);

      // 4d (R4f P2-3 isolated on a FRESH IzziAgent): Omitted turnId with tainted memory_get -> records `tainted: true`!
      const freshOmittedAgent = new IzziAgent(
        { getApiKey: () => 'izzi-test-key' } as never,
        undefined,
        cleanRecall as never,
        memoryDepsWithGraph,
      );
      const freshOmittedPayloads: Array<Record<string, unknown>> = [];
      registerIzziAgentIpc(freshOmittedAgent, {
        record: vi.fn((input: Record<string, unknown>) => freshOmittedPayloads.push(input)),
      } as never);
      const freshOmittedHandler = ipcHandlers.get('izziAgent:chat')!;
      nextResponseMode = 'memory_get_tainted';
      fetchCall = 0;
      await freshOmittedHandler(fakeEvt, {
        systemPrompt: 'Bạn là Socrates.',
        message: 'Đọc bài học bị taint không truyền turnId',
        agentId: 'socrates',
        agentName: 'Socrates',
        workspaceId: 'ws-ep',
        model: 'gpt-4o',
        enableTools: true,
      });
      expect(fetchCall).toBe(2);
      expect(freshOmittedPayloads).toHaveLength(1);
      expect(freshOmittedPayloads[0]?.tainted).toBe(true);

      // Re-register main agent handler for 4e & 4e':
      registerIzziAgentIpc(agent, mockRecorder as never);
      const mainHandler = ipcHandlers.get('izziAgent:chat')!;

      // 4e' (R4f P2-3 clean follow-up counterpart): Matching exact history of clean turn 4a stays UNTAINTED!
      nextResponseMode = 'clean';
      await mainHandler(fakeEvt, {
        systemPrompt: 'Bạn là Socrates.',
        message: 'Tiếp tục hội thoại sạch khớp digest lịch sử',
        history: [
          { role: 'user', content: 'Lượt sạch đối chứng có turnId đầy đủ' },
          { role: 'assistant', content: 'Đã kiểm tra xong bằng chứng nội bộ và hoàn tất phân tích.' },
        ],
        agentId: 'socrates',
        agentName: 'Socrates',
        workspaceId: 'ws-clean-ctrl',
        model: 'gpt-4o',
        enableTools: false,
        turnId: 'turn-clean-followup',
      });
      expect(recordedPayloads).toHaveLength(5);
      expect(recordedPayloads[4]?.tainted).toBeUndefined();

      // 4e (R2a P1-A): Follow-up turn WITH history from tainted turn 4b inherits `tainted: true`!
      nextResponseMode = 'clean';
      await mainHandler(fakeEvt, {
        systemPrompt: 'Bạn là Socrates.',
        message: 'Viết lại quy trình trên thành tài liệu chuẩn',
        history: [
          { role: 'user', content: 'Đọc bài học bị taint qua memory_get có turnId' },
          { role: 'assistant', content: 'Đã kiểm tra xong bằng chứng nội bộ và hoàn tất phân tích.' },
        ],
        agentId: 'socrates',
        agentName: 'Socrates',
        workspaceId: 'ws-ep',
        model: 'gpt-4o',
        enableTools: false,
        turnId: 'turn-followup-2',
      });
      expect(recordedPayloads).toHaveLength(6);
      expect(recordedPayloads[5]?.tainted).toBe(true);

      // 4f (R4b P2-1 restart + clean new chat + old history):
      // Even AFTER starting a brand-new clean chat in `ws-ep` after restart, reopening an OLD
      // conversation's history STILL fails closed to `tainted: true`!
      const restartedAgent = new IzziAgent(
        { getApiKey: () => 'izzi-test-key' } as never,
        undefined,
        cleanRecall as never,
      );
      nextResponseMode = 'clean';
      const freshAfterRestart = await restartedAgent.chat({
        systemPrompt: 'Bạn là Socrates.',
        message: 'Bắt đầu một hội thoại mới sạch sau restart',
        agentId: 'socrates',
        workspaceId: 'ws-ep',
        model: 'gpt-4o',
        turnId: 'turn-fresh-after-restart',
      });
      expect(freshAfterRestart.tainted).toBeUndefined();
      expect(restartedAgent.consumeTurnBriefingTaintedLocal('turn-fresh-after-restart')).toBe(false);

      const oldHistoryAfterRestart = await restartedAgent.chat({
        systemPrompt: 'Bạn là Socrates.',
        message: 'Mở lại hội thoại cũ trước khi restart',
        history: [
          { role: 'user', content: 'Lượt cũ đã đọc bộ nhớ bị taint trước restart' },
          { role: 'assistant', content: 'Trả lời cũ' },
        ],
        agentId: 'socrates',
        workspaceId: 'ws-ep',
        model: 'gpt-4o',
        turnId: 'turn-post-restart-old-hist',
      });
      expect(oldHistoryAfterRestart.tainted).toBe(true);
      expect(restartedAgent.consumeTurnBriefingTaintedLocal('turn-post-restart-old-hist')).toBe(true);

      // 4f' (R4b P2-1 + R5f P2-1 LRU eviction > 256 clean entries):
      // Positive control on recent non-evicted conv 259 proves `evictAgent` recognizes clean history on direct `chat()`,
      // while evicted conv 0 fails CLOSED to `tainted: true`!
      const evictAgent = new IzziAgent(
        { getApiKey: () => 'izzi-test-key' } as never,
        undefined,
        cleanRecall as never,
      );
      for (let i = 0; i < 260; i++) {
        await evictAgent.chat({
          systemPrompt: 's',
          message: `Clean conv ${i}`,
          agentId: 'socrates',
          workspaceId: 'ws-evict',
          model: 'gpt-4o',
          turnId: `evict-${i}`,
        });
      }
      const keptHistoryRes = await evictAgent.chat({
        systemPrompt: 's',
        message: 'Follow-up on kept conv 259',
        history: [
          { role: 'user', content: 'Clean conv 259' },
          { role: 'assistant', content: 'Đã kiểm tra xong bằng chứng nội bộ và hoàn tất phân tích.' },
        ],
        agentId: 'socrates',
        workspaceId: 'ws-evict',
        model: 'gpt-4o',
        turnId: 'evict-followup-259',
      });
      expect(keptHistoryRes.tainted).toBeUndefined();
      const evictedHistoryRes = await evictAgent.chat({
        systemPrompt: 's',
        message: 'Follow-up on evicted conv 0',
        history: [
          { role: 'user', content: 'Clean conv 0' },
          { role: 'assistant', content: 'Đã kiểm tra xong bằng chứng nội bộ và hoàn tất phân tích.' },
        ],
        agentId: 'socrates',
        workspaceId: 'ws-evict',
        model: 'gpt-4o',
        turnId: 'evict-followup-0',
      });
      expect(evictedHistoryRes.tainted).toBe(true);

      // 4h (R5b P2 no-workspace IPC write isolation):
      // Recording an IzziAgent IPC turn with omitted or whitespace-only workspaceId MUST stamp
      // `NO_ACTIVE_WORKSPACE_SCOPE`, so its distilled local knowledge NEVER leaks into a real workspace!
      const noWsDb = makeWorkDb();
      const noWsStore = new KnowledgeStore(noWsDb);
      const noWsEpisodic = new EpisodicStore(noWsDb);
      const noWsDistiller = new DistilledSessionCapturer(
        {
          captureMemorySession: vi.fn(async () => ({ status: 'written' as const, nodeId: 'cloud-nows' })),
          recallMemory: async () => ({ status: 'ok' as const, insights: [], procedures: [], sessions: [] }),
        },
        { capture: vi.fn(async () => null) } as never,
        () => true,
        noWsEpisodic,
      );
      noWsDistiller.addCandidateHook(noWsStore);
      const noWsRecordedInputs: Array<Record<string, unknown>> = [];
      const noWsCapturePromises: Array<Promise<unknown>> = [];
      const noWsAgent = new IzziAgent(
        { getApiKey: () => 'izzi-test-key' } as never,
        undefined,
        cleanRecall as never,
      );
      registerIzziAgentIpc(noWsAgent, {
        record: (inp: Record<string, unknown>) => {
          noWsRecordedInputs.push(inp);
          noWsCapturePromises.push(noWsDistiller.capture(inp as never));
        },
      } as never);
      const noWsHandler = ipcHandlers.get('izziAgent:chat')!;
      nextResponseMode = 'decision_nows_omitted';
      await noWsHandler(
        { sender: { send: vi.fn() } },
        {
          systemPrompt: 'Bạn là Socrates.',
          message: 'Ghi chú nội bộ bí mật không thuộc workspace cụ thể nào',
          agentId: 'socrates',
          agentName: 'Socrates',
          model: 'gpt-4o',
          turnId: 'turn-no-ws-omitted',
        },
      );
      nextResponseMode = 'decision_nows_blank';
      await noWsHandler(
        { sender: { send: vi.fn() } },
        {
          systemPrompt: 'Bạn là Socrates.',
          message: 'Ghi chú nội bộ có workspace chỉ chứa khoảng trắng',
          agentId: 'socrates',
          agentName: 'Socrates',
          workspaceId: '   ',
          model: 'gpt-4o',
          turnId: 'turn-no-ws-blank',
        },
      );
      await Promise.all(noWsCapturePromises);
      expect(noWsRecordedInputs).toHaveLength(2);
      expect(noWsRecordedInputs[0]!.workspaceId).toBe(NO_ACTIVE_WORKSPACE_SCOPE);
      expect(noWsRecordedInputs[1]!.workspaceId).toBe(NO_ACTIVE_WORKSPACE_SCOPE);
      // End-to-end: unfiltered candidate list proves EVERY distilled candidate recorded from `noWsHandler`
      // (both omitted and blank workspaceId turns) lives ONLY under NO_ACTIVE_WORKSPACE_SCOPE
      // and NEVER leaks to a real workspace via KnowledgeStore.search OR memory_search!
      const allNoWsCandidates = noWsStore.list({ state: 'candidate' });
      expect(allNoWsCandidates.length).toBeGreaterThanOrEqual(2);
      for (const hit of allNoWsCandidates) {
        expect(hit.workspaceId).toBe(NO_ACTIVE_WORKSPACE_SCOPE);
      }
      expect(allNoWsCandidates.some((c) => c.source.uri.includes('turn-no-ws-omitted'))).toBe(true);
      expect(allNoWsCandidates.some((c) => c.source.uri.includes('turn-no-ws-blank'))).toBe(true);
      // Promote all sentinel candidates so active-only search/memory_search paths are exercised for BOTH turns:
      for (const hit of allNoWsCandidates) {
        noWsStore.promote({ id: hit.id, reviewer: 'user', basis: 'user_approval' });
      }
      const sentinelHits = noWsStore.search('SentinelUnscopedSecretToken', 5, {
        workspaceId: NO_ACTIVE_WORKSPACE_SCOPE,
      });
      expect(sentinelHits.length).toBeGreaterThanOrEqual(1);
      const realWsHits = noWsStore.search('SentinelUnscopedSecretToken', 5, { workspaceId: 'ws-real' });
      expect(realWsHits).toHaveLength(0);
      // R7f P3-A: Verify BOTH omitted-ws AND blank-ws tokens stay isolated under NO_ACTIVE_WORKSPACE_SCOPE!
      const sentinelBlankHits = noWsStore.search('SentinelBlankWsSecretToken', 5, {
        workspaceId: NO_ACTIVE_WORKSPACE_SCOPE,
      });
      expect(sentinelBlankHits.length).toBeGreaterThanOrEqual(1);
      expect(noWsStore.search('SentinelBlankWsSecretToken', 5, { workspaceId: 'ws-real' })).toHaveLength(0);
      const realWsToolSearch = JSON.parse(
        await executeMemoryTool(
          { knowledgeStore: noWsStore, episodicStore: noWsEpisodic },
          'memory_search',
          { query: 'SentinelUnscopedSecretToken', limit: 5 },
          { workspaceId: 'ws-real', agentId: 'socrates' },
        ),
      ) as { items: unknown[] };
      expect(realWsToolSearch.items).toHaveLength(0);
      const sentinelToolSearch = JSON.parse(
        await executeMemoryTool(
          { knowledgeStore: noWsStore, episodicStore: noWsEpisodic },
          'memory_search',
          { query: 'SentinelUnscopedSecretToken', limit: 5 },
          { workspaceId: NO_ACTIVE_WORKSPACE_SCOPE, agentId: 'socrates' },
        ),
      ) as { items: Array<{ id: string }> };
      expect(sentinelToolSearch.items.length).toBeGreaterThanOrEqual(1);
      // Restore main handler
      registerIzziAgentIpc(agent, mockRecorder as never);

      // 4g (R3f P2-1 discriminating fallback control):
      // Same turnId pattern: clean `getBriefingWithMeta` -> `false`, legacy `getBriefing`-only fallback -> `true`!
      const cleanMetaAgent = new IzziAgent(
        { getApiKey: () => 'izzi-test-key' } as never,
        undefined,
        cleanRecall as never,
      );
      await cleanMetaAgent.chat({
        systemPrompt: 'Bạn là Socrates.',
        message: 'Clean meta recall control',
        agentId: 'socrates',
        model: 'gpt-4o',
        turnId: 'turn-fallback-ctrl',
      });
      expect(cleanMetaAgent.consumeTurnBriefingTaintedLocal('turn-fallback-ctrl')).toBe(false);

      const fallbackAgent = new IzziAgent(
        { getApiKey: () => 'izzi-test-key' } as never,
        undefined,
        { getBriefing: vi.fn().mockResolvedValue('legacy briefing') } as never,
      );
      await fallbackAgent.chat({
        systemPrompt: 'Bạn là Socrates.',
        message: 'Test legacy fallback recall',
        agentId: 'socrates',
        model: 'gpt-4o',
        turnId: 'turn-fallback-1',
      });
      expect(fallbackAgent.consumeTurnBriefingTaintedLocal('turn-fallback-1')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
