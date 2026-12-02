import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ADS_HEALTH_META,
  CustomerAdsHubPanel,
  formatAdsCurrency,
  formatAdsMetricCost,
  formatCampaignEffectiveStatus,
  formatMetaAccountStatus,
  formatOriginalSpendSummary,
  sortAdAccountsForModal,
  splitActivePages,
} from './CustomerAdsHubPanel';
import { AdsAiCommandView } from './AdsAiCommandView';
import { AdsGoalsScheduleView } from './AdsGoalsScheduleView';
import {
  getDefaultAdsOptimizerConfig,
  getDefaultAdsWatchScheduleRules,
  type AdsPancakePosConnectionSummary,
  type AdsWatchSchedulerSnapshot,
} from '../../shared/marketing-ads-optimizer';

describe('CustomerAdsHubPanel', () => {
  it('renders the AI-first command header, 3 sub-views, compact filters and connect CTA without em-dashes', () => {
    const html = renderToStaticMarkup(
      createElement(CustomerAdsHubPanel, {
        workspaceId: '11111111-1111-4111-8111-111111111111',
        role: 'owner',
      }),
    );

    expect(html).toContain('Quảng cáo Ads &amp; Đối soát SĐT CRM');
    expect(html).toContain('Chỉ đọc');
    expect(html).toContain('Tất cả kênh');
    expect(html).toContain('Tổng quan &amp; AI');
    expect(html).toContain('Chiến dịch &amp; Chi tiết');
    expect(html).toContain('Mục tiêu 15% &amp; Lịch');
    expect(html).toContain('Facebook Ads');
    expect(html).toContain('Google &amp; YouTube Ads');
    expect(html).toContain('TikTok Ads');
    expect(html).toContain('Kết nối Facebook Ads');
    expect(html).toContain('Tất cả TKQC');
    // Page dropdown is scoped strictly to Facebook Ads drill-down, not All Channels
    expect(html).not.toContain('Tất cả Page');
    expect(html).not.toContain('—');
  });

  it('renders AdsAiCommandView (omnichannel matrix on all, pure FB Ads on facebook_ads) and AdsGoalsScheduleView without em-dashes', () => {
    const baseCfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const cfg = {
      ...baseCfg,
      economics: {
        ...baseCfg.economics,
        avgOrderValueVnd: 5_000_000,
        phoneCloseRatePct: 20,
        targetMarketingCostPct: 15,
        useCirPhoneCap: true,
      },
    };
    const sampleOverview = {
      workspaceId: '11111111-1111-4111-8111-111111111111',
      datePreset: 'last_7d' as const,
      platform: 'all' as const,
      accountId: null,
      pageId: null,
      reportingCurrency: 'VND',
      fxRates: { USD: 25450 },
      hasMixedCurrencies: true,
      syncedAt: '2026-12-01T10:00:00.000Z',
      cached: false,
      connectedProviders: ['facebook_ads' as const],
      blended: {
        spend: 6_419_231,
        impressions: 44_569,
        clicks: 1_012,
        reach: 25_000,
        ctr: 2.27,
        cpc: 6_343,
        cpm: 143_984,
        messagingConversations: 139,
        costPerMessagingConversation: 46_182,
        crmPhoneLeads: 121,
        costPerPhoneLead: 53_051,
        phoneCaptureRate: 87.1,
        attributedCrmPhoneLeads: 31,
        unattributedCrmPhoneLeads: 90,
        attributedCostPerPhoneLead: 207_072,
        attributedPhoneCaptureRate: 22.3,
        crmDeposits: 0,
        costPerDeposit: null,
      },
      channels: [
        {
          provider: 'facebook_ads' as const,
          label: 'Facebook Ads',
          status: 'connected' as const,
          adAccountsCount: 3,
          activeCampaignsCount: 5,
          spend: 6_419_231,
          impressions: 44_569,
          clicks: 1_012,
          reach: 25_000,
          ctr: 2.27,
          cpc: 6_343,
          cpm: 143_984,
          messagingConversations: 139,
          costPerMessagingConversation: 46_182,
          crmPhoneLeads: 31,
          costPerPhoneLead: 207_072,
        },
        {
          provider: 'youtube_ads' as const,
          label: 'YouTube Ads',
          status: 'ready_to_connect' as const,
          adAccountsCount: 0,
          activeCampaignsCount: 0,
          spend: 0,
          impressions: 0,
          clicks: 0,
          reach: 0,
          ctr: 0,
          cpc: 0,
          cpm: 0,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          crmPhoneLeads: null,
          costPerPhoneLead: null,
        },
        {
          provider: 'tiktok_ads' as const,
          label: 'TikTok Ads',
          status: 'ready_to_connect' as const,
          adAccountsCount: 0,
          activeCampaignsCount: 0,
          spend: 0,
          impressions: 0,
          clicks: 0,
          reach: 0,
          ctr: 0,
          cpc: 0,
          cpm: 0,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          crmPhoneLeads: null,
          costPerPhoneLead: null,
        },
      ],
      accounts: [
        {
          id: 'act_11111',
          accountId: '11111',
          provider: 'facebook_ads' as const,
          name: 'TKQC Xưởng Đồng',
          accountStatus: 1,
          currency: 'VND',
          amountSpent: 6_419_231,
          timezoneName: 'Asia/Ho_Chi_Minh',
          businessName: 'Đại Long',
          enabled: true,
          defaultPageId: '100001',
        },
        {
          id: 'act_22222',
          accountId: '22222',
          provider: 'facebook_ads' as const,
          name: 'TKQC Đang Tắt',
          accountStatus: 2,
          currency: 'VND',
          amountSpent: 0,
          timezoneName: 'Asia/Ho_Chi_Minh',
          businessName: 'Đại Long',
          enabled: false,
          defaultPageId: null,
        },
      ],
      pages: [
        {
          pageId: '100001',
          pageName: 'Đồ Thờ Hồng Hưng',
          spend: 6_419_231,
          impressions: 44_569,
          clicks: 1_012,
          messagingConversations: 139,
          costPerMessagingConversation: 46_182,
          crmPhoneLeads: 31,
          costPerPhoneLead: 207_072,
          phoneCaptureRate: 22.3,
          crmDeposits: 0,
          costPerDeposit: null,
          campaignsCount: 1,
        },
      ],
      campaigns: [
        {
          id: '120201',
          adAccountId: 'act_11111',
          adAccountName: 'TKQC Xưởng Đồng',
          provider: 'facebook_ads' as const,
          name: 'TN Đồng ĐL 9/11',
          status: 'ACTIVE',
          effectiveStatus: 'ACTIVE',
          objective: 'OUTCOME_ENGAGEMENT',
          dailyBudget: 1_000_000,
          lifetimeBudget: null,
          pageId: '100001',
          pageName: 'Đồ Thờ Hồng Hưng',
          spend: 6_419_231,
          impressions: 44_569,
          clicks: 1_012,
          reach: 25_000,
          ctr: 2.27,
          cpc: 6_343,
          cpm: 143_984,
          frequency: 1.78,
          messagingConversations: 139,
          costPerMessagingConversation: 46_182,
          health: 'good' as const,
          healthReasons: [],
        },
      ],
      daily: [
        {
          date: '2026-12-01',
          spend: 917_033,
          impressions: 6_367,
          clicks: 145,
          messagingConversations: 20,
          crmPhoneLeads: 5,
        },
      ],
    };

    const allAiHtml = renderToStaticMarkup(
      createElement(AdsAiCommandView, {
        overview: sampleOverview,
        config: cfg,
        platform: 'all',
        vndMultiplier: 1,
        reportingCurrency: 'VND',
        canAnalyze: true,
        skills: [],
        analyzingAi: false,
        analysisResult: null,
        analysisError: null,
        savingLessonId: null,
        savedLessonIds: new Set<string>(),
        formatCurrency: formatAdsCurrency,
        formatMetricCost: formatAdsMetricCost,
        onSelectPlatform: () => undefined,
        onRunInlinePrompt: async () => true,
        onOpenDrawerForCampaigns: () => undefined,
        onOpenDrawerFullAnalysis: () => undefined,
        onSaveLesson: async () => undefined,
        onGoToGoals: () => undefined,
        onGoToCampaigns: () => undefined,
        onClearAnalysis: () => undefined,
      }),
    );
    expect(allAiHtml).toContain('Tổng chi tiêu Ads');
    expect(allAiHtml).toContain('SĐT CRM đối soát');
    expect(allAiHtml).toContain('Phân phối đa kênh');
    expect(allAiHtml).toContain('Xu hướng Chi tiêu &amp; SĐT toàn bộ quảng cáo');
    expect(allAiHtml).toContain('AI tối ưu ngân sách 15%');
    expect(allAiHtml).toContain('150.000');
    expect(allAiHtml).toContain('42.794.873');
    expect(allAiHtml).toContain('Ma trận so sánh đa kênh');
    expect(allAiHtml).toContain('AI kênh');
    // Enabled accounts & spending campaigns count excludes disabled act_22222
    expect(allAiHtml).toContain('1 TKQC bật · 1 CD có chi');
    // Matrix Facebook row must stay consistent with attributed leads (31 SĐT + 90 chưa gắn), never conflicting 121 SĐT
    expect(allAiHtml).toContain('31 SĐT');
    expect(allAiHtml).toContain('+90 chưa gắn');
    expect(allAiHtml).toContain('207.072');
    expect(allAiHtml).toContain('AI đọc biến động');
    expect(allAiHtml).toContain('Top chiến dịch đa kênh');
    expect(allAiHtml).toContain('TN Đồng ĐL 9/11');
    expect(allAiHtml).toContain('Tối ưu AI');
    expect(allAiHtml).toContain('Google &amp; YouTube Ads');
    expect(allAiHtml).toContain('TikTok Ads');
    expect(allAiHtml).toContain('Trung tâm Can thiệp AI');
    expect(allAiHtml).not.toContain('—');

    const fbAiHtml = renderToStaticMarkup(
      createElement(AdsAiCommandView, {
        overview: { ...sampleOverview, platform: 'facebook_ads' as const },
        config: cfg,
        platform: 'facebook_ads',
        vndMultiplier: 1,
        reportingCurrency: 'VND',
        canAnalyze: true,
        skills: [],
        analyzingAi: false,
        analysisResult: null,
        analysisError: null,
        savingLessonId: null,
        savedLessonIds: new Set<string>(),
        formatCurrency: formatAdsCurrency,
        formatMetricCost: formatAdsMetricCost,
        onSelectPlatform: () => undefined,
        onRunInlinePrompt: async () => true,
        onOpenDrawerForCampaigns: () => undefined,
        onOpenDrawerFullAnalysis: () => undefined,
        onSaveLesson: async () => undefined,
        onGoToGoals: () => undefined,
        onGoToCampaigns: () => undefined,
        onClearAnalysis: () => undefined,
      }),
    );
    expect(fbAiHtml).not.toContain('Ma trận so sánh đa kênh');
    expect(fbAiHtml).toContain('Tỷ lệ ra SĐT (Chỉ số chính Facebook Ads)');
    expect(fbAiHtml).toContain('22.3%');
    expect(fbAiHtml).not.toContain('—');

    const goalsHtml = renderToStaticMarkup(
      createElement(AdsGoalsScheduleView, {
        config: cfg,
        activeDatePreset: 'last_7d',
        canManage: true,
        saving: false,
        onSaveConfig: async () => undefined,
        onOpenAdvancedModal: () => undefined,
      }),
    );
    expect(goalsHtml).toContain('Công thức Trần Giá / SĐT (Cách B');
    expect(goalsHtml).toContain('150.000');
    expect(goalsHtml).toContain('105.000');
    expect(goalsHtml).toContain('Chưa bật lịch nền');
    expect(goalsHtml).not.toContain('—');
  });

  it('hides Meta Ads connect button for read-only editor/viewer roles', () => {
    const html = renderToStaticMarkup(
      createElement(CustomerAdsHubPanel, {
        workspaceId: '11111111-1111-4111-8111-111111111111',
        role: 'editor',
      }),
    );

    expect(html).not.toContain('Kết nối Facebook Ads');
  });

  it('formats VND/USD currency, FX original summary, and null cost safely without NaN or em-dashes', () => {
    expect(formatAdsCurrency(1_250_000, 'VND')).toContain('1.250.000');
    expect(formatAdsCurrency(94.23, 'USD')).toBe('$94,23 USD');
    expect(formatAdsMetricCost(null, 'VND')).toBe('-');
    expect(formatAdsMetricCost(Number.NaN, 'VND')).toBe('-');
    expect(formatOriginalSpendSummary({ USD: 94.23, VND: 3_600_000 }, 'VND')).toBe('Gồm $94,23 USD');
    expect(formatOriginalSpendSummary({ VND: 3_600_000 }, 'VND')).toBeNull();
    expect(ADS_HEALTH_META.good.label).toBe('Ổn định');
    expect(ADS_HEALTH_META.learning.label).toBe('Đang học máy');
    expect(ADS_HEALTH_META.high_frequency.label).toBe('Tần suất cao');
    expect(ADS_HEALTH_META.high_cost.label).toBe('Giá cao');
  });

  it('splits active vs zero-activity Pages and sorts modal ad accounts cleanly', () => {
    const { active, inactive } = splitActivePages([
      {
        pageId: '1',
        pageName: 'Active Page',
        spend: 3_000_000,
        impressions: 10_000,
        clicks: 200,
        messagingConversations: 50,
        costPerMessagingConversation: 60_000,
        crmPhoneLeads: 14,
        costPerPhoneLead: 214_286,
        phoneCaptureRate: 28,
        crmDeposits: 0,
        costPerDeposit: null,
        campaignsCount: 4,
      },
      {
        pageId: '2',
        pageName: 'Idle Page',
        spend: 0,
        impressions: 0,
        clicks: 0,
        messagingConversations: 0,
        costPerMessagingConversation: null,
        crmPhoneLeads: 0,
        costPerPhoneLead: null,
        phoneCaptureRate: null,
        crmDeposits: 0,
        costPerDeposit: null,
        campaignsCount: 2,
      },
    ]);
    expect(active.map((p) => p.pageId)).toEqual(['1']);
    expect(inactive.map((p) => p.pageId)).toEqual(['2']);

    expect(formatMetaAccountStatus(1).label).toBe('Hoạt động');
    expect(formatMetaAccountStatus(3).label).toBe('Nợ cước');
    expect(formatCampaignEffectiveStatus('ACTIVE').label).toBe('Đang chạy');
    expect(formatCampaignEffectiveStatus('PAUSED').label).toBe('Tạm dừng');

    const sorted = sortAdAccountsForModal([
      {
        id: 'act_2',
        accountId: '2',
        provider: 'facebook_ads',
        name: 'Paused High Spend',
        accountStatus: 3,
        currency: 'VND',
        amountSpent: 500_000,
        timezoneName: null,
        businessName: null,
        enabled: false,
        defaultPageId: null,
      },
      {
        id: 'act_1',
        accountId: '1',
        provider: 'facebook_ads',
        name: 'Enabled Account',
        accountStatus: 1,
        currency: 'USD',
        amountSpent: 94,
        timezoneName: null,
        businessName: null,
        enabled: true,
        defaultPageId: null,
      },
    ]);
    expect(sorted.map((a) => a.id)).toEqual(['act_1', 'act_2']);
  });

  it('keeps Ads Hub and optimizer UI strictly read-only without ad-delivery or budget mutation controls and zero em-dashes', () => {
    const source = readFileSync(fileURLToPath(new URL('./CustomerAdsHubPanel.tsx', import.meta.url)), 'utf8');
    const aiViewSource = readFileSync(fileURLToPath(new URL('./AdsAiCommandView.tsx', import.meta.url)), 'utf8');
    const goalsViewSource = readFileSync(fileURLToPath(new URL('./AdsGoalsScheduleView.tsx', import.meta.url)), 'utf8');
    const drawerSource = readFileSync(fileURLToPath(new URL('./AdsOptimizerDrawer.tsx', import.meta.url)), 'utf8');
    const modalSource = readFileSync(fileURLToPath(new URL('./AdsKpiConfigModal.tsx', import.meta.url)), 'utf8');
    expect(source).toContain("import '../styles/v2/customer-ads.css';");
    expect(source).toContain('ads_read');
    for (const fileSrc of [source, aiViewSource, goalsViewSource, drawerSource, modalSource]) {
      expect(fileSrc).not.toContain('—');
      expect(fileSrc).not.toMatch(/CUSTOMER_MARKETING_ACTION_GATE_EXECUTOR_ENABLED\s*=\s*true/);
      expect(fileSrc).not.toMatch(/pauseCampaign|updateBudget|createCampaign/);
    }
  });

  it('renders Phase 2 Pancake POS read-only card and live Watchdog schedule controls in AdsGoalsScheduleView without em-dashes', () => {
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const pancakeStatus: AdsPancakePosConnectionSummary = {
      connected: true,
      vaultState: 'ready',
      shopId: '6036602',
      shopName: 'Xưởng Đồng Đại Long',
      connectedAt: '2026-12-02T02:00:00.000Z',
      lastSyncedAt: '2026-12-02T03:00:00.000Z',
      lastSyncError: null,
      lastSnapshot: {
        shopId: '6036602',
        shopName: 'Xưởng Đồng Đại Long',
        datePreset: 'last_7d',
        syncedAt: '2026-12-02T03:00:00.000Z',
        totalOrdersFetched: 12,
        truncated: false,
        confirmedOrders: 10,
        deliveredOrders: 9,
        returningOrReturnedOrders: 1,
        canceledOrders: 2,
        grossRevenueVnd: 50_000_000,
        deliveredRevenueVnd: 45_000_000,
        totalCogsVnd: 22_500_000,
        cogsCoveredOrders: 10,
        avgOrderValueVnd: 5_000_000,
        observedReturnRatePct: 10,
        observedGrossMarginPct: 55,
      },
    };
    const rules = getDefaultAdsWatchScheduleRules();
    rules[0].enabled = true;
    const watchSnapshot: AdsWatchSchedulerSnapshot = {
      rules,
      recentRuns: [
        {
          id: 'run-1',
          scheduleId: 'ads-pacing-stoploss-3h',
          scheduleName: 'Canh phòng Pacing & Stop-Loss (mỗi 3 giờ)',
          trigger: 'scheduled',
          ranAt: '2026-12-02T03:00:00.000Z',
          datePreset: 'today',
          status: 'alert',
          redCampaignsCount: 2,
          draftActionsCount: 3,
          spendVnd: 2_400_000,
          phoneLeads: 6,
          costPerPhoneVnd: 400_000,
          headline: 'Phát hiện 2 camp Đỏ & 3 đề xuất nháp',
          topAlerts: [],
          errorMessage: null,
        },
      ],
      activeAlertCount: 1,
    };

    const html = renderToStaticMarkup(
      createElement(AdsGoalsScheduleView, {
        config: { ...cfg, pancakeSync: pancakeStatus.lastSnapshot },
        activeDatePreset: 'last_7d',
        canManage: true,
        canSync: true,
        saving: false,
        onSaveConfig: async () => true,
        onOpenAdvancedModal: () => undefined,
        pancakeStatus,
        watchSnapshot,
        onToggleWatchSchedule: async () => undefined,
        onRunWatchNow: async () => undefined,
        onSyncPancake: async () => undefined,
        onDisconnectPancake: async () => undefined,
      }),
    );

    expect(html).toContain('Đồng bộ Pancake POS (Chỉ đọc)');
    expect(html).toContain('Xưởng Đồng Đại Long');
    expect(html).toContain('Đang bật 1/3 lịch nền');
    expect(html).toContain('role="switch"');
    expect(html).toContain('Chạy ngay');
    expect(html).toContain('Phát hiện 2 camp Đỏ');
    expect(html).not.toContain('—');
  });
});
