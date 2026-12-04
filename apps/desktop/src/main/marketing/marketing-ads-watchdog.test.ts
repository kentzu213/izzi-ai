import { describe, expect, it, vi } from 'vitest';
import type { AdsOverviewPayload } from '../../shared/marketing-ads-types';
import { getDefaultAdsOptimizerConfig } from '../../shared/marketing-ads-optimizer';
import { AdsWatchdogService } from './marketing-ads-watchdog';

const WS_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'user-owner-1';

function buildAlertingOverview(): AdsOverviewPayload {
  return {
    workspaceId: WS_ID,
    datePreset: 'today',
    platform: 'all',
    accountId: null,
    pageId: null,
    reportingCurrency: 'VND',
    syncedAt: '2026-12-02T03:00:00.000Z',
    cached: false,
    connectedProviders: ['facebook_ads'],
    blended: {
      spend: 2_400_000,
      impressions: 18_000,
      clicks: 360,
      reach: 12_000,
      ctr: 2.0,
      cpc: 6_666,
      cpm: 133_333,
      messagingConversations: 24,
      costPerMessagingConversation: 100_000,
      crmPhoneLeads: 6,
      costPerPhoneLead: 400_000,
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
        pageName: 'Xưởng Đồng Đại Long',
        spend: 2_400_000,
        impressions: 18_000,
        clicks: 360,
        messagingConversations: 24,
        costPerMessagingConversation: 100_000,
        crmPhoneLeads: 6,
        costPerPhoneLead: 400_000,
        phoneCaptureRate: 25,
        crmDeposits: 0,
        costPerDeposit: null,
        campaignsCount: 1,
      },
    ],
    campaigns: [
      {
        id: '10000001',
        adAccountId: 'act_111',
        adAccountName: 'TKQC 1',
        provider: 'facebook_ads',
        name: 'Camp Đỏ SĐT 0912345678',
        status: 'ACTIVE',
        effectiveStatus: 'ACTIVE',
        objective: 'OUTCOME_ENGAGEMENT',
        dailyBudget: 1_000_000,
        lifetimeBudget: null,
        pageId: '1001',
        pageName: 'Xưởng Đồng Đại Long',
        spend: 2_400_000,
        impressions: 18_000,
        clicks: 360,
        reach: 12_000,
        ctr: 2.0,
        cpc: 6_666,
        cpm: 133_333,
        frequency: 1.5,
        messagingConversations: 24,
        costPerMessagingConversation: 100_000,
        health: 'high_cost',
        healthReasons: [],
      },
    ],
    daily: [],
  };
}

describe('AdsWatchdogService (Phase 2 Background Read-Only Scheduler)', () => {
  it('enforces RBAC on saveSchedule, fires once per due slot idempotently, redacts PII, and sends desktop notification on scheduled alert', async () => {
    const store = new Map<string, string>();
    let role: 'owner' | 'viewer' = 'viewer';
    let nowMs = new Date(2026, 11, 2, 10, 5, 0).getTime(); // 10:05 local time (inside 10:00 slot grace window)

    const notifyRenderer = vi.fn();
    const notifyDesktop = vi.fn();
    const syncPancakePosIfConnected = vi.fn(async () => undefined);
    const getOverview = vi.fn(async () => ({ ok: true as const, overview: buildAlertingOverview() }));

    const service = new AdsWatchdogService({
      resolveAuthority: async () => ({
        workspaceId: WS_ID,
        identityId: USER_ID,
        role,
      }),
      currentIdentityId: () => USER_ID,
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => { store.set(k, v); },
      },
      getOverview,
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig('messenger_lead_vn') }),
      syncPancakePosIfConnected,
      notifyRenderer,
      notifyDesktop,
      now: () => nowMs,
    });

    // Viewer cannot enable schedules
    const denied = await service.saveSchedule({ id: 'ads-pacing-stoploss-3h', enabled: true });
    expect(denied.ok).toBe(false);

    // Owner enables Pacing & Stop-Loss (10:00, 15:00, 21:00)
    role = 'owner';
    const saved = await service.saveSchedule({ id: 'ads-pacing-stoploss-3h', enabled: true, includeAiSummary: false });
    expect(saved.ok).toBe(true);

    // First tick at 10:05 fires the 10:00 slot, triggers Pancake refresh, emits renderer + desktop alert, redacts PII
    const ran1 = await service.tick();
    expect(ran1).toBe(1);
    expect(syncPancakePosIfConnected).toHaveBeenCalledWith('today');
    expect(getOverview).toHaveBeenCalledTimes(1);
    expect(notifyRenderer).toHaveBeenCalledTimes(1);
    expect(notifyDesktop).toHaveBeenCalledTimes(1);

    const snap = await service.getSnapshot();
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.snapshot.recentRuns).toHaveLength(1);
      const run = snap.snapshot.recentRuns[0];
      expect(run.status).toBe('alert');
      expect(run.redCampaignsCount).toBe(1);
      expect(run.trigger).toBe('scheduled');
      expect(JSON.stringify(run)).not.toContain('0912345678');
    }

    // Second tick 2 minutes later (10:07) must NOT duplicate the 10:00 slot
    nowMs = new Date(2026, 11, 2, 10, 7, 0).getTime();
    const ran2 = await service.tick();
    expect(ran2).toBe(0);
    expect(getOverview).toHaveBeenCalledTimes(1);

    // Manual runNow executes immediately without sending an OS desktop popup
    const manualRes = await service.runNow({ id: 'ads-morning-brief-daily', datePreset: 'last_7d' });
    expect(manualRes.ok).toBe(true);
    expect(notifyDesktop).toHaveBeenCalledTimes(1); // still 1 (scheduled only)
    expect(notifyRenderer).toHaveBeenCalledTimes(2);
  });

  it('records error run cleanly and stops timer cleanly on stop()', async () => {
    const store = new Map<string, string>();
    const service = new AdsWatchdogService({
      resolveAuthority: async () => ({
        workspaceId: WS_ID,
        identityId: USER_ID,
        role: 'owner',
      }),
      currentIdentityId: () => USER_ID,
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => { store.set(k, v); },
      },
      getOverview: async () => ({ ok: false, error: 'unavailable', reason: 'Mạng gián đoạn' }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig('messenger_lead_vn') }),
      now: () => new Date(2026, 11, 2, 15, 2, 0).getTime(),
    });

    const manual = await service.runNow({ id: 'ads-pacing-stoploss-3h', datePreset: 'last_7d' });
    expect(manual.ok).toBe(true);
    if (manual.ok) {
      expect(manual.run.status).toBe('error');
      expect(manual.run.errorMessage).toContain('Mạng gián đoạn');
    }

    service.start();
    service.stop();
  });

  it('closes F2 & Watchdog anti-spam: 0-click YouTube Video awareness overview records ok with zero desktop alert spam', async () => {
    const store = new Map<string, string>();
    const notifyDesktop = vi.fn();
    const ytOverview: AdsOverviewPayload = {
      ...buildAlertingOverview(),
      platform: 'youtube_ads',
      connectedProviders: ['youtube_ads'],
      blended: {
        ...buildAlertingOverview().blended,
        spend: 1_500_000,
        impressions: 30_000,
        clicks: 0,
        ctr: 0,
        cpc: 0,
        cpm: 50_000,
        messagingConversations: 0,
        costPerMessagingConversation: null,
        crmPhoneLeads: 0,
        costPerPhoneLead: null,
        phoneCaptureRate: null,
        attributedCrmPhoneLeads: 0,
        unattributedCrmPhoneLeads: 0,
      },
      pages: [],
      campaigns: [
        {
          id: 'gads_9012345',
          adAccountId: 'gads_1317776474',
          adAccountName: 'Google Ads 1317776474',
          provider: 'youtube_ads',
          channelType: 'VIDEO',
          name: 'Video đồ đồng Long',
          status: 'ENABLED',
          effectiveStatus: 'ENABLED',
          objective: 'VIDEO',
          dailyBudget: 500_000,
          lifetimeBudget: null,
          pageId: null,
          pageName: null,
          spend: 1_500_000,
          impressions: 30_000,
          clicks: 0,
          reach: 0,
          ctr: 0,
          cpc: 0,
          cpm: 50_000,
          frequency: 0,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          health: 'good',
          healthReasons: [],
        },
      ],
    };

    const service = new AdsWatchdogService({
      resolveAuthority: async () => ({ workspaceId: WS_ID, identityId: USER_ID, role: 'owner' }),
      currentIdentityId: () => USER_ID,
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => { store.set(k, v); },
      },
      getOverview: async () => ({ ok: true as const, overview: ytOverview }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig('messenger_lead_vn') }),
      notifyDesktop,
      now: () => new Date(2026, 11, 4, 10, 5, 0).getTime(),
    });

    expect((await service.saveSchedule({ id: 'ads-pacing-stoploss-3h', enabled: true, includeAiSummary: false })).ok).toBe(true);
    expect(await service.tick()).toBe(1);
    expect(notifyDesktop).not.toHaveBeenCalled();

    const snap = await service.getSnapshot();
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.snapshot.recentRuns[0]?.status).toBe('ok');
      expect(snap.snapshot.recentRuns[0]?.redCampaignsCount).toBe(0);
    }

    // R2 follow-up: non-Meta multi-channel workspace (Google + TikTok, zero Facebook) in 'all' mode
    // must NEVER fall into Meta Page/Pancake critical draft-tracking-repair and spam desktop alerts.
    const nonMetaMultiOverview: AdsOverviewPayload = {
      ...ytOverview,
      platform: 'all',
      connectedProviders: ['youtube_ads', 'tiktok_ads'],
      campaigns: [
        ...ytOverview.campaigns,
        {
          ...ytOverview.campaigns[0]!,
          id: 'tt_9012345',
          adAccountId: 'tt_7123456789',
          adAccountName: 'TikTok Ads VN',
          provider: 'tiktok_ads',
          channelType: undefined,
          name: 'TikTok Video Awareness',
          objective: 'VIDEO_VIEWS',
        },
      ],
    };
    const multiNotify = vi.fn();
    const multiStore = new Map<string, string>();
    const multiService = new AdsWatchdogService({
      resolveAuthority: async () => ({ workspaceId: WS_ID, identityId: USER_ID, role: 'owner' }),
      currentIdentityId: () => USER_ID,
      settingsStore: {
        getSetting: (k) => multiStore.get(k) ?? null,
        setSetting: (k, v) => { multiStore.set(k, v); },
      },
      getOverview: async () => ({ ok: true as const, overview: nonMetaMultiOverview }),
      getOptimizerConfig: async () => ({ ok: true, config: getDefaultAdsOptimizerConfig('messenger_lead_vn') }),
      notifyDesktop: multiNotify,
      now: () => new Date(2026, 11, 4, 10, 5, 0).getTime(),
    });
    expect((await multiService.saveSchedule({ id: 'ads-pacing-stoploss-3h', enabled: true, includeAiSummary: false })).ok).toBe(true);
    expect(await multiService.tick()).toBe(1);
    expect(multiNotify).not.toHaveBeenCalled();
    const multiSnap = await multiService.getSnapshot();
    expect(multiSnap.ok).toBe(true);
    if (multiSnap.ok) {
      expect(multiSnap.snapshot.recentRuns[0]?.status).toBe('ok');
      expect(multiSnap.snapshot.recentRuns[0]?.redCampaignsCount).toBe(0);
    }
  });
});
