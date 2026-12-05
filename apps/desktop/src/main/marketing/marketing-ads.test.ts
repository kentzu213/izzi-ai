import { describe, expect, it, vi } from 'vitest';
import { MarketingAdsClient } from './marketing-ads-client';
import { MarketingAdsService } from './marketing-ads-service';
import { sanitizeOverviewForOptimizer } from './marketing-ads-optimizer-service';
import { diagnoseAdsSnapshot, getDefaultAdsOptimizerConfig } from '../../shared/marketing-ads-optimizer';
import { MarketingAdsOAuthCoordinator } from './marketing-ads-oauth';
import { routeMarketingOAuthCallback } from '../customer-care/care-facebook-oauth';
import type { NativeMarketingTokenProvider } from './native-marketing-client';
import type { AdsCampaignActionAuditEntry } from '../../shared/marketing-ads-types';

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = 'act_1234567890';
const PAGE_ID = '105252511858057';
const TOKEN = 'test-supabase-token';

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

describe('MarketingAdsClient & MarketingAdsService & OAuth', () => {
  it('rebuilds ads status and overview from allowlist and keeps token in Authorization header only', async () => {
    const statusBody = {
      success: true,
      workspaceId: WORKSPACE,
      providers: {
        facebook_ads: {
          provider: 'facebook_ads',
          label: 'Facebook Ads',
          connected: true,
          status: 'connected',
          connectedAt: '2026-11-25T08:00:00.000Z',
          tokenExpiresAt: null,
          scopes: ['ads_read'],
          adAccounts: [{
            id: ACCOUNT_ID,
            accountId: '1234567890',
            provider: 'facebook_ads',
            name: 'thái mai t6',
            accountStatus: 1,
            currency: 'VND',
            amountSpent: 5000000,
            timezoneName: 'Asia/Ho_Chi_Minh',
            businessName: null,
            enabled: true,
            defaultPageId: PAGE_ID,
            accessToken: 'EAAB-SECRET-LEAK',
          }],
        },
      },
      campaignPageMap: { '12345678': PAGE_ID },
    };

    const fetchImpl = vi.fn(async () => json(statusBody));
    const auth: NativeMarketingTokenProvider = { getAccessToken: async () => TOKEN };
    const client = new MarketingAdsClient(auth, { fetchImpl: fetchImpl as unknown as typeof fetch });
    const res = await client.getStatus(WORKSPACE);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(JSON.stringify(res.value)).not.toContain('EAAB-SECRET-LEAK');
      expect(res.value.providers.facebook_ads.adAccounts[0].name).toBe('thái mai t6');
      expect(res.value.providers.youtube_ads.status).toBe('ready_to_connect');
    }
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('rejects viewer mutations and validates saveMetaAccounts strictly in service', async () => {
    const client = {
      getStatus: vi.fn(),
      startMetaConnect: vi.fn(),
      completeMetaCallback: vi.fn(),
      saveMetaAccounts: vi.fn(),
      disconnectMetaAds: vi.fn(),
      getOverview: vi.fn(),
    };
    const viewerService = new MarketingAdsService({
      client,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'viewer' }),
      currentIdentityId: () => 'u1',
    });
    expect(await viewerService.saveMetaAccounts({ accounts: [{ id: ACCOUNT_ID, enabled: true, defaultPageId: PAGE_ID }] }))
      .toEqual({ ok: false, error: 'forbidden' });
    expect(client.saveMetaAccounts).not.toHaveBeenCalled();

    const ownerService = new MarketingAdsService({
      client,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
    });
    expect(await ownerService.saveMetaAccounts({ accounts: [{ id: 'bad-id', enabled: true, defaultPageId: null }] }))
      .toEqual({ ok: false, error: 'invalid_input' });
    expect(await ownerService.saveMetaAccounts({ campaignPageMap: { 'camp-1': PAGE_ID } }))
      .toEqual({ ok: false, error: 'invalid_input' });
    expect(client.saveMetaAccounts).not.toHaveBeenCalled();

    const viewerOverview = await viewerService.getOverview({});
    expect(viewerOverview).toEqual({ ok: false, error: 'forbidden' });
    const editorService = new MarketingAdsService({
      client: {
        ...client,
        saveMetaAccounts: vi.fn(async () => ({ ok: true as const, value: {} as never })),
        getOverview: vi.fn(async () => ({ ok: true as const, value: {} as never })),
      },
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'editor' }),
      currentIdentityId: () => 'u1',
    });
    expect((await editorService.getOverview({})).ok).toBe(true);
    expect(await editorService.saveMetaAccounts({ accounts: [{ id: ACCOUNT_ID, enabled: true, defaultPageId: PAGE_ID }] }))
      .toEqual({ ok: false, error: 'forbidden' });
    expect((await editorService.saveMetaAccounts({ campaignPageMap: { '12345678': PAGE_ID } })).ok).toBe(true);
  });

  it('routes openclaw://marketing/oauth/callback to MarketingAds after Care', async () => {
    const state = 'ads-state-1234567890abcdef';
    const code = 'ads-code-1234567890abcdef';
    const notify = vi.fn();
    const coordinator = new MarketingAdsOAuthCoordinator({
      service: {
        beginMetaConnect: async () => ({
          ok: true,
          workspaceId: WORKSPACE,
          identityId: 'u1',
          state,
          expiresAt: '2099-01-01T00:00:00.000Z',
          authorizeUrl: `https://www.facebook.com/v20.0/dialog/oauth?state=${state}`,
        }),
        completeMetaConnect: async () => ({
          ok: true,
          workspaceId: WORKSPACE,
          adAccounts: [],
          scopes: ['ads_read'],
        }),
      },
      openExternal: async () => undefined,
      notify,
      currentIdentityId: () => 'u1',
    });

    expect(await coordinator.connect()).toEqual({ ok: true });
    const care = { handleCallbackUrl: () => false };
    const marketing = vi.fn();
    const route = routeMarketingOAuthCallback(
      `openclaw://marketing/oauth/callback?state=${state}&code=${code}&platform=facebook`,
      care,
      marketing,
      coordinator,
    );
    expect(route).toBe('marketing-ads');
    expect(marketing).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(coordinator.takeOAuthEvent()).toEqual({
      ok: true,
      workspaceId: WORKSPACE,
      adAccounts: [],
      scopes: ['ads_read'],
    });
    expect(coordinator.takeOAuthEvent()).toBeNull();
  });

  it('parses mixed-currency FX metadata, attributed CRM metrics, and native USD campaign spend from overview payload', async () => {
    const overviewBody = {
      success: true,
      workspaceId: WORKSPACE,
      datePreset: 'last_7d',
      platform: 'all',
      accountId: null,
      pageId: null,
      reportingCurrency: 'VND',
      fxRates: { USD: 25450 },
      hasMixedCurrencies: true,
      syncedAt: '2026-11-26T08:00:00.000Z',
      cached: false,
      connectedProviders: ['facebook_ads'],
      blended: {
        spend: 6_299_678,
        impressions: 50_000,
        clicks: 1130,
        reach: 28_000,
        ctr: 2.26,
        cpc: 5575,
        cpm: 125_994,
        messagingConversations: 129,
        costPerMessagingConversation: 48_835,
        crmPhoneLeads: 137,
        costPerPhoneLead: 45_983,
        phoneCaptureRate: 106.2,
        attributedCrmPhoneLeads: 37,
        unattributedCrmPhoneLeads: 100,
        attributedCostPerPhoneLead: 170_262,
        attributedPhoneCaptureRate: 28.68,
        crmDeposits: 0,
        costPerDeposit: null,
      },
      channels: [],
      accounts: [],
      pages: [{
        pageId: PAGE_ID,
        pageName: 'Xưởng Tranh Đồng',
        spend: 2_362_778,
        originalSpendByCurrency: { USD: 92.84 },
        impressions: 10_000,
        clicks: 230,
        messagingConversations: 73,
        costPerMessagingConversation: 32_367,
        crmPhoneLeads: 25,
        costPerPhoneLead: 94_511,
        phoneCaptureRate: 34.25,
        crmDeposits: 0,
        costPerDeposit: null,
        campaignsCount: 1,
      }],
      campaigns: [{
        id: '120252025788250425',
        adAccountId: ACCOUNT_ID,
        adAccountName: 'Đồng DL',
        provider: 'facebook_ads',
        name: 'Camp USD',
        status: 'ACTIVE',
        effectiveStatus: 'ACTIVE',
        objective: 'OUTCOME_ENGAGEMENT',
        dailyBudget: 20,
        lifetimeBudget: null,
        pageId: PAGE_ID,
        pageName: 'Xưởng Tranh Đồng',
        currency: 'USD',
        originalSpend: 92.84,
        originalCostPerMessagingConversation: 1.27,
        spend: 2_362_778,
        impressions: 10_000,
        clicks: 230,
        reach: 5_500,
        ctr: 2.3,
        cpc: 10_180,
        cpm: 236_278,
        frequency: 1.82,
        messagingConversations: 73,
        costPerMessagingConversation: 32_367,
        health: 'good',
        healthReasons: [],
      }],
      daily: [{ date: '2026-11-24', spend: 2_362_778, impressions: 10_000, clicks: 230, messagingConversations: 73, crmPhoneLeads: 12 }],
    };
    const fetchImpl = vi.fn(async () => json(overviewBody));
    const client = new MarketingAdsClient({ getAccessToken: async () => TOKEN }, { fetchImpl: fetchImpl as unknown as typeof fetch });
    const res = await client.getOverview(WORKSPACE, {});
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.hasMixedCurrencies).toBe(true);
    expect(res.value.fxRates).toEqual({ USD: 25450 });
    expect(res.value.blended.attributedCrmPhoneLeads).toBe(37);
    expect(res.value.blended.unattributedCrmPhoneLeads).toBe(100);
    expect(res.value.campaigns[0]?.currency).toBe('USD');
    expect(res.value.campaigns[0]?.originalSpend).toBe(92.84);
    expect(res.value.pages[0]?.originalSpendByCurrency).toEqual({ USD: 92.84 });
  });

  it('supports Google & YouTube Ads and TikTok Ads connect, callback, account validation, provider-prefixed coexistence, and OAuth routing', async () => {
    const gState = 'ads-google-state-1234567890abcd';
    const tState = 'ads-tiktok-state-1234567890abcd';
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/google/connect')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          state: gState,
          expiresAt: '2099-01-01T00:00:00.000Z',
          authorizeUrl: `https://accounts.google.com/o/oauth2/v2/auth?client_id=cid&state=${gState}`,
        });
      }
      if (url.endsWith('/tiktok/connect')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          state: tState,
          expiresAt: '2099-01-01T00:00:00.000Z',
          authorizeUrl: `https://business-api.tiktok.com/portal/auth?app_id=aid&state=${tState}`,
        });
      }
      if (url.endsWith('/google/callback')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          scopes: ['adwords'],
          adAccounts: [{
            id: 'gads_1234567890',
            accountId: '1234567890',
            provider: 'youtube_ads',
            name: 'Google Search VN',
            accountStatus: 1,
            currency: 'USD',
            amountSpent: 0,
            timezoneName: 'Asia/Ho_Chi_Minh',
            businessName: 'MCC 999',
            enabled: true,
            defaultPageId: null,
            refreshToken: '1//SHOULD-NOT-LEAK',
          }],
        });
      }
      if (url.endsWith('/tiktok/callback')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          scopes: ['tiktok_ads_read'],
          adAccounts: [{
            id: 'tt_1234567890',
            accountId: '1234567890',
            provider: 'tiktok_ads',
            name: 'TikTok Shop VN',
            accountStatus: 1,
            currency: 'VND',
            amountSpent: 0,
            timezoneName: 'Asia/Ho_Chi_Minh',
            businessName: 'Shop Co',
            enabled: true,
            defaultPageId: null,
            accessToken: 'TT-SHOULD-NOT-LEAK',
          }],
        });
      }
      if (url.includes('/overview')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          datePreset: 'last_7d',
          platform: 'all',
          accountId: null,
          pageId: null,
          syncedAt: '2026-12-02T08:00:00.000Z',
          cached: false,
          connectedProviders: ['facebook_ads', 'youtube_ads', 'tiktok_ads'],
          blended: {
            spend: 1_000_000, impressions: 10_000, clicks: 200, reach: 5_000, ctr: 2, cpc: 5000, cpm: 100_000,
            messagingConversations: 10, costPerMessagingConversation: 100_000, crmPhoneLeads: 2,
            costPerPhoneLead: 500_000, phoneCaptureRate: 20, crmDeposits: 1, costPerDeposit: 1_000_000,
          },
          channels: [],
          // Same numeric accountId across 3 providers must NOT falsely collide (dedup by `id`, not bare `accountId`)
          accounts: [
            { id: 'act_1234567890', accountId: '1234567890', provider: 'facebook_ads', name: 'FB', accountStatus: 1, currency: 'VND', amountSpent: 0, timezoneName: null, businessName: null, enabled: true, defaultPageId: null },
            { id: 'gads_1234567890', accountId: '1234567890', provider: 'youtube_ads', name: 'GG', accountStatus: 1, currency: 'USD', amountSpent: 0, timezoneName: null, businessName: null, enabled: true, defaultPageId: null },
            { id: 'tt_1234567890', accountId: '1234567890', provider: 'tiktok_ads', name: 'TT', accountStatus: 1, currency: 'VND', amountSpent: 0, timezoneName: null, businessName: null, enabled: true, defaultPageId: null },
          ],
          pages: [],
          campaigns: [],
          daily: [],
        });
      }
      if (url.endsWith('/google/accounts') || url.endsWith('/tiktok/accounts')) {
        return json({ success: true, workspaceId: WORKSPACE });
      }
      if (url.includes('/status')) {
        return json({ success: true, workspaceId: WORKSPACE, providers: {}, campaignPageMap: {} });
      }
      if ((url.includes('/google?') || url.includes('/tiktok?')) && init?.method === 'DELETE') {
        return json({ success: true, workspaceId: WORKSPACE, connected: false });
      }
      return json({ success: false }, 404);
    });

    const client = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );

    // Reject hostile Google authorize URL
    const evilClient = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      {
        fetchImpl: vi.fn(async () => json({
          success: true,
          workspaceId: WORKSPACE,
          state: gState,
          expiresAt: '2099-01-01T00:00:00.000Z',
          authorizeUrl: `https://evil.example/o/oauth2/v2/auth?state=${gState}`,
        })) as unknown as typeof fetch,
      },
    );
    expect(await evilClient.startGoogleConnect(WORKSPACE)).toEqual({ ok: false, error: 'invalid-response' });

    // Multi-provider overview preserves same numeric accountId across act_/gads_/tt_
    const ovRes = await client.getOverview(WORKSPACE, {});
    expect(ovRes.ok).toBe(true);
    if (ovRes.ok) {
      expect(ovRes.value.accounts.map((a) => a.id)).toEqual(['act_1234567890', 'gads_1234567890', 'tt_1234567890']);
    }

    // Service RBAC + provider-prefixed account ID validation
    const ownerService = new MarketingAdsService({
      client,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
    });
    const editorService = new MarketingAdsService({
      client,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'editor' }),
      currentIdentityId: () => 'u1',
    });

    expect(await editorService.beginGoogleConnect()).toEqual({ ok: false, error: 'forbidden' });
    expect(await editorService.beginTikTokConnect()).toEqual({ ok: false, error: 'forbidden' });
    expect(await ownerService.saveGoogleAccounts({ accounts: [{ id: 'act_1234567890', enabled: true }] }))
      .toEqual({ ok: false, error: 'invalid_input' });
    expect(await ownerService.saveTikTokAccounts({ accounts: [{ id: 'gads_1234567890', enabled: true }] }))
      .toEqual({ ok: false, error: 'invalid_input' });
    expect((await ownerService.saveGoogleAccounts({ accounts: [{ id: 'gads_1234567890', enabled: false }] })).ok).toBe(true);
    expect((await ownerService.saveTikTokAccounts({ accounts: [{ id: 'tt_1234567890', enabled: false }] })).ok).toBe(true);
    expect((await ownerService.disconnectGoogleAds()).ok).toBe(true);
    expect((await ownerService.disconnectTikTokAds()).ok).toBe(true);

    // OAuth Coordinator routes Google (youtube) & TikTok (auth_code) callbacks with provider tags and blocks cross-provider mismatch
    const events: unknown[] = [];
    const coordinator = new MarketingAdsOAuthCoordinator({
      service: ownerService,
      openExternal: async () => undefined,
      notify: (ev) => { events.push(ev); },
      currentIdentityId: () => 'u1',
    });

    expect(await coordinator.connect('youtube_ads')).toEqual({ ok: true });
    expect(
      coordinator.handleCallbackUrl(`openclaw://marketing/oauth/callback?platform=youtube&state=${gState}&code=google_code_123456`),
    ).toBe(true);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({ ok: true, provider: 'youtube_ads', scopes: ['adwords'] });
    expect(JSON.stringify(events[0])).not.toContain('SHOULD-NOT-LEAK');

    expect(await coordinator.connect('tiktok_ads')).toEqual({ ok: true });
    expect(
      coordinator.handleCallbackUrl(`openclaw://marketing/oauth/callback?platform=tiktok&state=${tState}&auth_code=tiktok_code_123456`),
    ).toBe(true);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1]).toMatchObject({ ok: true, provider: 'tiktok_ads', scopes: ['tiktok_ads_read'] });
    expect(JSON.stringify(events[1])).not.toContain('SHOULD-NOT-LEAK');

    // Cross-provider callback mismatch rejected cleanly
    expect(await coordinator.connect('youtube_ads')).toEqual({ ok: true });
    expect(
      coordinator.handleCallbackUrl(`openclaw://marketing/oauth/callback?platform=tiktok&state=${gState}&code=wrong_platform_123`),
    ).toBe(true);
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events[2]).toEqual({ ok: false, error: 'rejected', provider: 'youtube_ads' });

    // HIGH-3: Realistic Google authorization code containing '/' (4/0A...) succeeds end-to-end
    expect(await coordinator.connect('youtube_ads')).toEqual({ ok: true });
    const realGoogleCode = '4/0AeanS0bExampleCode_With-Slash/12345';
    expect(
      coordinator.handleCallbackUrl(
        `openclaw://marketing/oauth/callback?platform=youtube&state=${gState}&code=${encodeURIComponent(realGoogleCode)}`,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(events).toHaveLength(4));
    expect(events[3]).toMatchObject({ ok: true, provider: 'youtube_ads', scopes: ['adwords'] });
  });

  it('normalizes URL/numeric scopes, degrades malformed secondary provider, allowlists error reasons, and enforces provider-account binding', async () => {
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/status?')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          providers: {
            facebook_ads: {
              provider: 'facebook_ads',
              label: 'Facebook Ads',
              connected: true,
              status: 'connected',
              connectedAt: '2026-12-02T08:00:00.000Z',
              tokenExpiresAt: null,
              scopes: ['ads_read'],
              adAccounts: [{
                id: ACCOUNT_ID,
                accountId: '1234567890',
                provider: 'facebook_ads',
                name: 'Meta Primary',
                accountStatus: 1,
                currency: 'VND',
                amountSpent: 100000,
                timezoneName: 'Asia/Ho_Chi_Minh',
                businessName: null,
                enabled: true,
                defaultPageId: PAGE_ID,
              }],
            },
            youtube_ads: {
              provider: 'youtube_ads',
              label: 'Google & YouTube Ads',
              connected: true,
              status: 'connected',
              connectedAt: '2026-12-02T08:00:00.000Z',
              tokenExpiresAt: null,
              scopes: [
                'https://www.googleapis.com/auth/adwords',
                'https://www.googleapis.com/auth/userinfo.email',
                'https://unknown.example/scope with spaces',
              ],
              adAccounts: [{
                id: 'gads_1317776474',
                accountId: '1317776474',
                provider: 'youtube_ads',
                name: 'Google Ads Live',
                accountStatus: 1,
                currency: 'VND',
                amountSpent: 50000,
                timezoneName: 'Asia/Ho_Chi_Minh',
                businessName: null,
                enabled: true,
                defaultPageId: null,
              }],
            },
            tiktok_ads: {
              provider: 'tiktok_ads',
              label: 'TikTok Ads',
              connected: true,
              status: 'connected',
              connectedAt: '2026-12-02T08:00:00.000Z',
              tokenExpiresAt: null,
              scopes: ['tiktok_ads_read'],
              // Cross-provider account mismatch should degrade only tiktok_ads to needs_reauth
              adAccounts: [{
                id: 'gads_9999999999',
                accountId: '9999999999',
                provider: 'youtube_ads',
                name: 'Wrong Provider',
                accountStatus: 1,
                currency: 'VND',
                amountSpent: 0,
                timezoneName: null,
                businessName: null,
                enabled: true,
                defaultPageId: null,
              }],
            },
          },
          campaignPageMap: {},
        });
      }
      if (url.endsWith('/google/callback')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          scopes: ['https://www.googleapis.com/auth/adwords'],
          adAccounts: [{
            id: ACCOUNT_ID,
            accountId: '1234567890',
            provider: 'facebook_ads',
            name: 'Mismatched Meta Account',
            accountStatus: 1,
            currency: 'VND',
            amountSpent: 0,
            timezoneName: null,
            businessName: null,
            enabled: true,
            defaultPageId: null,
          }],
        });
      }
      if (url.endsWith('/tiktok/connect')) {
        return json({ success: false, reason: 'raw_untrusted_backend_message_123' }, 400);
      }
      if (url.endsWith('/google/connect')) {
        return json({ success: false, reason: 'developer_token_not_approved' }, 400);
      }
      return json({ success: false }, 500);
    });

    const client = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );

    const statusRes = await client.getStatus(WORKSPACE);
    expect(statusRes.ok).toBe(true);
    if (statusRes.ok) {
      expect(statusRes.value.providers.facebook_ads.status).toBe('connected');
      expect(statusRes.value.providers.youtube_ads.status).toBe('connected');
      expect(statusRes.value.providers.youtube_ads.scopes).toEqual(['adwords', 'userinfo.email']);
      expect(statusRes.value.providers.tiktok_ads.status).toBe('needs_reauth');
      expect(statusRes.value.providers.tiktok_ads.adAccounts).toEqual([]);
    }

    // LOW-6: Callback returning wrong provider's adAccount fails closed
    expect(await client.completeGoogleCallback(WORKSPACE, 'ads-google-state-1234567890abcd', '4/0AeanS0b/123456'))
      .toEqual({ ok: false, error: 'invalid-response' });

    // MEDIUM-5: Unlisted backend reason is stripped; allowlisted reason survives
    expect(await client.startTikTokConnect(WORKSPACE)).toEqual({ ok: false, error: 'rejected' });
    expect(await client.startGoogleConnect(WORKSPACE)).toEqual({
      ok: false,
      error: 'rejected',
      reason: 'developer_token_not_approved',
    });
  });

  it('supports guarded human-approved campaign mutations, refresh_too_soon allowlist, canMutate flag, and strict RBAC/cap validation', async () => {
    const auditId = '22222222-2222-4222-8222-222222222222';
    const actorUuid = '99999999-9999-4999-8999-999999999999';
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/status?')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          providers: {
            facebook_ads: {
              provider: 'facebook_ads',
              label: 'Facebook Ads',
              connected: true,
              status: 'connected',
              connectedAt: '2026-12-04T08:00:00.000Z',
              tokenExpiresAt: null,
              scopes: ['ads_read', 'ads_management'],
              canMutate: true,
              adAccounts: [],
            },
            youtube_ads: {
              provider: 'youtube_ads',
              label: 'Google & YouTube Ads',
              connected: true,
              status: 'connected',
              connectedAt: '2026-12-04T08:00:00.000Z',
              tokenExpiresAt: null,
              scopes: ['adwords'],
              canMutate: true,
              adAccounts: [],
            },
          },
          campaignPageMap: {},
        });
      }
      if (url.includes('/overview?') && url.includes('refresh=1')) {
        return json({ success: false, reason: 'refresh_too_soon' }, 429);
      }
      if (url.endsWith('/actions/execute') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        if (body.campaignId === '99999999') {
          return json({ success: false, reason: 'budget_cap_exceeded' }, 422);
        }
        return json({
          success: true,
          workspaceId: WORKSPACE,
          replayed: false,
          audit: {
            id: auditId,
            workspaceId: WORKSPACE,
            actorUserId: actorUuid,
            idempotencyKey: body.idempotencyKey,
            provider: body.provider,
            accountId: body.accountId,
            campaignId: body.campaignId,
            campaignName: 'Camp Test',
            action: body.action,
            status: 'succeeded',
            previousValue: { dailyBudget: 1_000_000 },
            newValue: { dailyBudget: body.nextDailyBudget ?? 1_150_000 },
            currency: 'VND',
            reason: body.reason,
            failureReason: null,
            revertsAuditId: body.revertsAuditId ?? null,
            createdAt: '2026-12-04T08:10:00.000Z',
            completedAt: '2026-12-04T08:10:01.000Z',
            secretToken: 'SHOULD-NEVER-SURVIVE',
          },
        });
      }
      if (url.includes('/actions/audit?')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          audits: [{
            id: auditId,
            workspaceId: WORKSPACE,
            actorUserId: actorUuid,
            idempotencyKey: 'ads-key-0123456789abcdef',
            provider: 'facebook_ads',
            accountId: ACCOUNT_ID,
            campaignId: '12345678',
            campaignName: 'Camp Test',
            action: 'update_daily_budget',
            status: 'succeeded',
            previousValue: { dailyBudget: 1_000_000 },
            newValue: { dailyBudget: 1_150_000 },
            currency: 'VND',
            reason: 'Scale +15% dat KPI Tot',
            failureReason: null,
            revertsAuditId: null,
            createdAt: '2026-12-04T08:10:00.000Z',
            completedAt: '2026-12-04T08:10:01.000Z',
          }],
        });
      }
      return json({ success: false }, 404);
    });

    const client = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );

    const statusRes = await client.getStatus(WORKSPACE);
    expect(statusRes.ok).toBe(true);
    if (statusRes.ok) {
      expect(statusRes.value.providers.facebook_ads.canMutate).toBe(true);
      expect(statusRes.value.providers.youtube_ads.canMutate).toBe(true);
    }

    // 429 refresh_too_soon survives allowlist cleanly (HTTP 429 -> unavailable + reason)
    expect(await client.getOverview(WORKSPACE, { refresh: true })).toEqual({
      ok: false,
      error: 'unavailable',
      reason: 'refresh_too_soon',
    });

    const ownerService = new MarketingAdsService({
      client,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {} },
      confirmMutation: async () => true,
      now: () => Date.parse('2026-12-04T09:00:00.000Z'),
    });
    const editorService = new MarketingAdsService({
      client,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'editor' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {} },
      confirmMutation: async () => true,
    });
    const viewerService = new MarketingAdsService({
      client,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'viewer' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {} },
      confirmMutation: async () => true,
    });

    const validInput = {
      provider: 'facebook_ads' as const,
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget' as const,
      confirm: true as const,
      idempotencyKey: 'ads-key-0123456789abcdef',
      reason: 'Scale +15% dat KPI Tot',
      expectedCurrentDailyBudget: 1_000_000,
      nextDailyBudget: 1_150_000,
    };

    // Strict RBAC: editor & viewer blocked from mutating
    expect(await editorService.executeCampaignAction(validInput)).toEqual({ ok: false, error: 'forbidden' });
    expect(await viewerService.executeCampaignAction(validInput)).toEqual({ ok: false, error: 'forbidden' });

    // Strict validation: confirm must be true, delete forbidden, >+30% blocked without revertsAuditId
    expect(await ownerService.executeCampaignAction({ ...validInput, confirm: false }))
      .toEqual({ ok: false, error: 'invalid_input' });
    expect(await ownerService.executeCampaignAction({ ...validInput, action: 'delete_campaign' }))
      .toEqual({ ok: false, error: 'invalid_input' });
    expect(await ownerService.executeCampaignAction({ ...validInput, nextDailyBudget: 1_350_000 }))
      .toEqual({ ok: false, error: 'invalid_input' });
    expect(await ownerService.executeCampaignAction({ ...validInput, extraField: 'nope' }))
      .toEqual({ ok: false, error: 'invalid_input' });

    // Owner valid mutation succeeds and strips unknown audit fields
    const execRes = await ownerService.executeCampaignAction(validInput);
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      expect(execRes.audit.id).toBe(auditId);
      expect(JSON.stringify(execRes.audit)).not.toContain('SHOULD-NEVER-SURVIVE');
    }

    // Undo with valid revertsAuditId UUID restores committed 1_150_000 back to original 1_000_000
    const undoRes = await ownerService.executeCampaignAction({
      ...validInput,
      idempotencyKey: 'ads-undo-0123456789abcdef',
      expectedCurrentDailyBudget: 1_150_000,
      nextDailyBudget: 1_000_000,
      revertsAuditId: auditId,
    });
    expect(undoRes.ok).toBe(true);

    // Backend allowlisted rejection reason survives cleanly
    expect(await ownerService.executeCampaignAction({
      ...validInput,
      campaignId: '99999999',
      idempotencyKey: 'ads-cap-0123456789abcdef',
    })).toEqual({ ok: false, error: 'rejected', reason: 'budget_cap_exceeded' });

    // Audit history: editor allowed, viewer forbidden
    const editorAudits = await editorService.listCampaignActionAudits({ limit: 10 });
    expect(editorAudits.ok).toBe(true);
    if (editorAudits.ok) {
      expect(editorAudits.audits).toHaveLength(1);
      expect(editorAudits.audits[0]?.id).toBe(auditId);
    }
    expect(await viewerService.listCampaignActionAudits({ limit: 10 })).toEqual({ ok: false, error: 'forbidden' });

    // H1/M/L R2 checks: pause/enable status matching, exact +30% boundary, bidi stripping,
    // Google/TikTok campaign ID formats, post-call authority outage preservation, audit mismatch fail-closed.
    expect(await ownerService.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'pause_campaign',
      confirm: true,
      idempotencyKey: 'ads-pause-bad-0123456789',
      reason: 'Tam dung sai trang thai',
      expectedCurrentStatus: 'PAUSED',
    })).toEqual({ ok: false, error: 'invalid_input' });

    expect(await ownerService.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'enable_campaign',
      confirm: true,
      idempotencyKey: 'ads-enable-bad-0123456789',
      reason: 'Bat lai sai trang thai',
      expectedCurrentStatus: 'ACTIVE',
    })).toEqual({ ok: false, error: 'invalid_input' });

    // Phase 0 Security Gate (F1): main-process executeCampaignAction blocks Google/YouTube mutations
    // fail-closed across BOTH legacy `youtube_ads` and canonical `google_ads` aliases without hitting backend.
    const executeCallsBeforeGoogle = fetchImpl.mock.calls.filter(([u]) => String(u).endsWith('/actions/execute')).length;
    const gadsPauseBlocked = await ownerService.executeCampaignAction({
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_2345678901',
      action: 'pause_campaign',
      confirm: true,
      idempotencyKey: 'ads-gads-pause-0123456789',
      reason: 'Tam dung Google camp',
      expectedCurrentStatus: 'ACTIVE',
    });
    expect(gadsPauseBlocked).toEqual({
      ok: false,
      error: 'forbidden',
      reason: 'google_phase0_readonly_lock',
    });

    const gadsAliasBlocked = await ownerService.executeCampaignAction({
      provider: 'google_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_2345678901',
      action: 'enable_campaign',
      confirm: true,
      idempotencyKey: 'ads-gads-alias-0123456789',
      reason: 'Hoan tac Google camp via google_ads alias',
      expectedCurrentStatus: 'PAUSED',
      revertsAuditId: auditId,
    });
    expect(gadsAliasBlocked).toEqual({
      ok: false,
      error: 'forbidden',
      reason: 'google_phase0_readonly_lock',
    });
    const executeCallsAfterGoogle = fetchImpl.mock.calls.filter(([u]) => String(u).endsWith('/actions/execute')).length;
    expect(executeCallsAfterGoogle).toBe(executeCallsBeforeGoogle);

    const tiktokOk = await ownerService.executeCampaignAction({
      provider: 'tiktok_ads',
      accountId: 'tt_7123456789',
      campaignId: 'tt_9876543210',
      action: 'enable_campaign',
      confirm: true,
      idempotencyKey: 'ads-tt-enable-0123456789',
      reason: 'Bat lai TikTok\u202E camp dat KPI',
      expectedCurrentStatus: 'PAUSED',
    });
    expect(tiktokOk.ok).toBe(true);
    if (tiktokOk.ok) {
      expect(tiktokOk.audit.reason).not.toContain('\u202E');
    }

    // Cross-provider campaignId mismatch rejected
    expect(await ownerService.executeCampaignAction({
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'tt_9876543210',
      action: 'pause_campaign',
      confirm: true,
      idempotencyKey: 'ads-mismatch-0123456789ab',
      reason: 'Sai kenh campaign ID',
      expectedCurrentStatus: 'ACTIVE',
    })).toEqual({ ok: false, error: 'invalid_input' });

    // Exact +30% boundary accepted (zero-decimal VND and 2-decimal USD); +30.0001% rejected
    expect((await ownerService.executeCampaignAction({
      ...validInput,
      campaignId: '12345681',
      idempotencyKey: 'ads-cap-exact-vnd-0123456',
      expectedCurrentDailyBudget: 1_000_000,
      nextDailyBudget: 1_300_000,
    })).ok).toBe(true);
    expect((await ownerService.executeCampaignAction({
      ...validInput,
      campaignId: '12345682',
      idempotencyKey: 'ads-cap-exact-usd-0123456',
      expectedCurrentDailyBudget: 10.00,
      nextDailyBudget: 13.00,
    })).ok).toBe(true);
    expect(await ownerService.executeCampaignAction({
      ...validInput,
      campaignId: '12345683',
      idempotencyKey: 'ads-cap-over-vnd-01234567',
      expectedCurrentDailyBudget: 1_000_000,
      nextDailyBudget: 1_300_001,
    })).toEqual({ ok: false, error: 'invalid_input' });

    // H1: Post-call authority outage MUST NOT convert a real succeeded mutation into access_changed
    // (resolveAuthority runs twice BEFORE dispatch: pre-confirm and post-confirm; zero times after dispatch)
    let resolveCount = 0;
    const flakyAuthorityService = new MarketingAdsService({
      client,
      resolveAuthority: async () => {
        resolveCount += 1;
        return resolveCount <= 2
          ? { identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }
          : 'unavailable';
      },
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {} },
      confirmMutation: async () => true,
    });
    const postOutageRes = await flakyAuthorityService.executeCampaignAction({
      ...validInput,
      idempotencyKey: 'ads-flaky-auth-0123456789',
    });
    expect(postOutageRes.ok).toBe(true);
    expect(resolveCount).toBe(2);

    // F5 + Kill Switch: fail-closed when confirmMutation is missing, declined, kill-switched, or identity changes mid-dialog
    const spyExec = vi.fn(client.executeCampaignAction.bind(client));
    const spyClient = { ...client, executeCampaignAction: spyExec };
    const noConfirmService = new MarketingAdsService({
      client: spyClient,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {} },
    });
    expect(await noConfirmService.executeCampaignAction(validInput)).toEqual({
      ok: false,
      error: 'declined',
      reason: 'confirmation_unavailable',
    });
    expect(spyExec).not.toHaveBeenCalled();

    const cancelledService = new MarketingAdsService({
      client: spyClient,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {} },
      confirmMutation: async () => false,
    });
    expect(await cancelledService.executeCampaignAction(validInput)).toEqual({
      ok: false,
      error: 'declined',
      reason: 'owner_cancelled',
    });
    expect(spyExec).not.toHaveBeenCalled();

    const confirmSpy = vi.fn(async () => true);
    const envKillService = new MarketingAdsService({
      client: spyClient,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: { IZZI_MARKETING_KILL_SWITCH: '1' } },
      confirmMutation: confirmSpy,
    });
    expect(await envKillService.executeCampaignAction(validInput)).toEqual({
      ok: false,
      error: 'kill_switch_engaged',
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(spyExec).not.toHaveBeenCalled();

    const fileKillService = new MarketingAdsService({
      client: spyClient,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {}, killSwitchFilePath: '/tmp/marketing-kill-switch', probeFile: () => 'present' },
      confirmMutation: confirmSpy,
    });
    expect(await fileKillService.executeCampaignAction(validInput)).toEqual({
      ok: false,
      error: 'kill_switch_engaged',
    });
    expect(spyExec).not.toHaveBeenCalled();

    let midDialogIdentity = 'u1';
    const identitySwapService = new MarketingAdsService({
      client: spyClient,
      resolveAuthority: async () => ({ identityId: midDialogIdentity, workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => midDialogIdentity,
      killSwitchOptions: { env: {} },
      confirmMutation: async () => {
        midDialogIdentity = 'u2-other';
        return true;
      },
    });
    expect(await identitySwapService.executeCampaignAction(validInput)).toEqual({
      ok: false,
      error: 'access_changed',
    });
    expect(spyExec).not.toHaveBeenCalled();

    // M5: Single-flight lock blocks stacked concurrent native confirmation dialogs (`declined/busy`)
    // and passes server-verified campaignName, currency, and exact budgetDeltaPct into confirmMutation
    let releaseConfirm!: (ok: boolean) => void;
    let receivedReq: unknown = null;
    const singleFlightService = new MarketingAdsService({
      client: spyClient,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {} },
      confirmMutation: async (req) => {
        receivedReq = req;
        return new Promise<boolean>((resolve) => { releaseConfirm = resolve; });
      },
    });
    const firstCall = singleFlightService.executeCampaignAction(validInput);
    await Promise.resolve();
    await Promise.resolve();
    const stackedCall = await singleFlightService.executeCampaignAction({
      ...validInput,
      idempotencyKey: 'ads-stacked-0123456789abc',
    });
    expect(stackedCall).toEqual({ ok: false, error: 'declined', reason: 'busy' });
    expect(receivedReq).toMatchObject({
      campaignId: '12345678',
      budgetDeltaPct: 15,
    });
    releaseConfirm(false);
    expect(await firstCall).toEqual({ ok: false, error: 'declined', reason: 'owner_cancelled' });
    expect(spyExec).not.toHaveBeenCalled();

    // M: Client rejects mismatched audit response (campaignId/idempotencyKey mismatch -> invalid-response)
    const mismatchedClient = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      {
        fetchImpl: vi.fn(async () => json({
          success: true,
          workspaceId: WORKSPACE,
          replayed: false,
          audit: {
            id: auditId,
            workspaceId: WORKSPACE,
            actorUserId: actorUuid,
            idempotencyKey: 'ads-different-key-0123456',
            provider: 'facebook_ads',
            accountId: ACCOUNT_ID,
            campaignId: '12345678',
            campaignName: 'Camp Test',
            action: 'update_daily_budget',
            status: 'succeeded',
            previousValue: { dailyBudget: 1_000_000 },
            newValue: { dailyBudget: 1_150_000 },
            currency: 'VND',
            reason: 'Scale +15%',
            failureReason: null,
            revertsAuditId: null,
            createdAt: '2026-12-04T08:10:00.000Z',
            completedAt: '2026-12-04T08:10:01.000Z',
          },
        })) as unknown as typeof fetch,
      },
    );
    expect(await mismatchedClient.executeCampaignAction(WORKSPACE, validInput)).toEqual({
      ok: false,
      error: 'invalid-response',
    });
  });

  it('Phase 1 Google Ads API v26 telemetry: parses v26 campaign/dailyByChannelType and serves RBAC-gated Zero-PII Search Terms, Quality Score & YouTube Placements', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/api/marketing/ads/overview')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          datePreset: 'last_7d',
          platform: 'youtube_ads',
          accountId: null,
          pageId: null,
          reportingCurrency: 'VND',
          syncedAt: '2026-12-04T12:00:00.000Z',
          cached: false,
          connectedProviders: ['youtube_ads'],
          blended: {
            spend: 2_500_000,
            impressions: 35_000,
            clicks: 500,
            reach: 0,
            ctr: 1.43,
            cpc: 5_000,
            cpm: 71_429,
            messagingConversations: 0,
            costPerMessagingConversation: null,
            crmPhoneLeads: 0,
            costPerPhoneLead: null,
            phoneCaptureRate: null,
            crmDeposits: 0,
            costPerDeposit: null,
          },
          channels: [],
          accounts: [],
          pages: [],
          campaigns: [
            {
              id: 'gads_101',
              adAccountId: 'gads_1317776474',
              adAccountName: 'Google Ads 1317776474',
              provider: 'youtube_ads',
              channelType: 'VIDEO',
              biddingStrategyType: 'TARGET_CPV',
              name: 'Video đồ đồng Long',
              status: 'ACTIVE',
              effectiveStatus: 'ACTIVE',
              objective: 'VIDEO',
              dailyBudget: 300_000,
              lifetimeBudget: null,
              pageId: null,
              pageName: null,
              spend: 1_500_000,
              impressions: 25_000,
              clicks: 200,
              reach: 0,
              ctr: 0.8,
              cpc: 7_500,
              cpm: 60_000,
              frequency: 0,
              messagingConversations: 0,
              costPerMessagingConversation: null,
              conversions: 2,
              conversionsValue: 8_000_000,
              costPerConversion: 750_000,
              videoTrueViewViews: 6_250,
              videoTrueViewViewRate: 25.0,
              averageCpv: 240,
              videoQuartileP25Rate: 48.5,
              videoQuartileP50Rate: 31.2,
              videoQuartileP75Rate: 22.0,
              videoQuartileP100Rate: 14.5,
              health: 'good',
              healthReasons: [],
            },
          ],
          daily: [
            { date: '2026-12-04', spend: 2_500_000, impressions: 35_000, clicks: 500, messagingConversations: 0, crmPhoneLeads: 0, conversions: 12, videoTrueViewViews: 6_250 },
          ],
          dailyByChannelType: {
            search_pmax: [
              { date: '2026-12-04', spend: 1_000_000, impressions: 10_000, clicks: 300, messagingConversations: 0, crmPhoneLeads: 0, conversions: 10, videoTrueViewViews: 0 },
            ],
            youtube_video: [
              { date: '2026-12-04', spend: 1_500_000, impressions: 25_000, clicks: 200, messagingConversations: 0, crmPhoneLeads: 0, conversions: 2, videoTrueViewViews: 6_250 },
            ],
          },
        });
      }
      if (url.includes('/api/marketing/ads/google/search-terms')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          datePreset: 'last_7d',
          accountId: null,
          campaignId: null,
          reportingCurrency: 'VND',
          syncedAt: '2026-12-04T12:00:00.000Z',
          cached: true,
          summary: {
            totalTermsCount: 1,
            zeroConversionTermsCount: 1,
            negativeIntentTermsCount: 1,
            totalSpendVnd: 250_000,
            wastedSpendVnd: 250_000,
            wastedSpendPct: 100,
          },
          rows: [
            {
              searchTerm: 'mua đồ đồng miễn phí 0912345678 khach@example.com',
              status: 'NONE',
              adAccountId: 'gads_1317776474',
              adAccountName: 'Google Ads 1317776474',
              campaignId: 'gads_201',
              campaignName: 'QC NT Tiến Dũng',
              channelType: 'SEARCH',
              adGroupId: 'ag_1',
              adGroupName: 'Nhóm Search 1',
              impressions: 320,
              clicks: 18,
              ctr: 5.63,
              spend: 250_000,
              cpc: 13_889,
              conversions: 0,
              conversionsValue: 0,
              costPerConversion: null,
              wasteFlag: 'negative_intent_vn',
            },
          ],
        });
      }
      if (url.includes('/api/marketing/ads/google/keywords')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          datePreset: 'last_7d',
          accountId: null,
          campaignId: null,
          reportingCurrency: 'VND',
          syncedAt: '2026-12-04T12:00:00.000Z',
          cached: false,
          summary: {
            totalKeywordsCount: 1,
            scoredKeywordsCount: 1,
            avgQualityScore: 4,
            lowQualityScoreCount: 1,
            belowAvgLandingPageCount: 1,
            totalSpendVnd: 400_000,
          },
          rows: [
            {
              criterionId: 'kw_1',
              keywordText: 'đồ đồng thờ cúng',
              matchType: 'PHRASE',
              status: 'ENABLED',
              adAccountId: 'gads_1317776474',
              adAccountName: 'Google Ads 1317776474',
              campaignId: 'gads_201',
              campaignName: 'QC NT Tiến Dũng',
              adGroupId: 'ag_1',
              adGroupName: 'Nhóm Search 1',
              qualityScore: 4,
              creativeQualityScore: 'AVERAGE',
              postClickQualityScore: 'BELOW_AVERAGE',
              searchPredictedCtr: 'BELOW_AVERAGE',
              impressions: 900,
              clicks: 42,
              ctr: 4.67,
              spend: 400_000,
              cpc: 9_524,
              conversions: 2,
              conversionsValue: 9_000_000,
              costPerConversion: 200_000,
            },
          ],
        });
      }
      if (url.includes('/api/marketing/ads/google/placements')) {
        return json({
          success: true,
          workspaceId: WORKSPACE,
          datePreset: 'last_7d',
          accountId: null,
          campaignId: null,
          reportingCurrency: 'VND',
          syncedAt: '2026-12-04T12:00:00.000Z',
          cached: false,
          summary: {
            totalPlacementsCount: 1,
            riskyPlacementsCount: 1,
            totalSpendVnd: 180_000,
            riskySpendVnd: 180_000,
            riskySpendPct: 100,
            totalVideoViews: 120,
          },
          rows: [
            {
              placement: 'youtube.com/channel/UCkids123',
              displayName: 'Nhạc Thiếu Nhi Bé Na',
              placementType: 'YOUTUBE_CHANNEL',
              targetUrl: 'javascript:alert(1)',
              groupPlacementTargetUrl: 'https://www.youtube.com/channel/UCkids123',
              adAccountId: 'gads_1317776474',
              adAccountName: 'Google Ads 1317776474',
              campaignId: 'gads_101',
              campaignName: 'Video đồ đồng Long',
              channelType: 'VIDEO',
              adGroupId: 'ag_v1',
              adGroupName: 'Video View',
              impressions: 4_000,
              clicks: 12,
              spend: 180_000,
              conversions: 0,
              videoTrueViewViews: 120,
              videoTrueViewViewRate: 3.0,
              averageCpv: 1_500,
              riskFlag: 'kids_or_game',
            },
          ],
        });
      }
      return json({ success: false }, 404);
    });

    const client = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    const editorService = new MarketingAdsService({
      client,
      resolveAuthority: async () => ({ identityId: 'u-editor', workspaceId: WORKSPACE, role: 'editor' }),
      currentIdentityId: () => 'u-editor',
    });
    const viewerService = new MarketingAdsService({
      client,
      resolveAuthority: async () => ({ identityId: 'u-viewer', workspaceId: WORKSPACE, role: 'viewer' }),
      currentIdentityId: () => 'u-viewer',
    });

    // Overview preserves v26 campaign metrics & dailyByChannelType splits
    const ov = await editorService.getOverview({ datePreset: 'last_7d', platform: 'youtube_ads' });
    expect(ov.ok).toBe(true);
    if (ov.ok) {
      expect(ov.overview.campaigns[0]?.videoTrueViewViews).toBe(6_250);
      expect(ov.overview.campaigns[0]?.videoQuartileP100Rate).toBe(14.5);
      expect(ov.overview.dailyByChannelType?.youtube_video?.[0]?.videoTrueViewViews).toBe(6_250);
      expect(ov.overview.dailyByChannelType?.search_pmax?.[0]?.conversions).toBe(10);
    }

    // RBAC: viewer is forbidden on all 3 drilldown endpoints
    expect(await viewerService.getGoogleSearchTerms({ datePreset: 'last_7d' })).toEqual({ ok: false, error: 'forbidden' });
    expect(await viewerService.getGoogleKeywords({ datePreset: 'last_7d' })).toEqual({ ok: false, error: 'forbidden' });
    expect(await viewerService.getGooglePlacements({ datePreset: 'last_7d' })).toEqual({ ok: false, error: 'forbidden' });

    // Strict input validation rejects non-Google accountId / campaignId / unknown keys
    expect(await editorService.getGoogleSearchTerms({ accountId: 'act_123456' })).toEqual({ ok: false, error: 'invalid_input' });
    expect(await editorService.getGoogleKeywords({ campaignId: '12345678' })).toEqual({ ok: false, error: 'invalid_input' });
    expect(await editorService.getGooglePlacements({ datePreset: 'bad_preset' as never })).toEqual({ ok: false, error: 'invalid_input' });

    // Search Terms: defense-in-depth Zero-PII redacts phone & email even if upstream leaked them
    const stRes = await editorService.getGoogleSearchTerms({ datePreset: 'last_7d', accountId: 'gads_1317776474' });
    expect(stRes.ok).toBe(true);
    if (stRes.ok) {
      expect(stRes.payload.rows[0]?.searchTerm).not.toContain('0912345678');
      expect(stRes.payload.rows[0]?.searchTerm).not.toContain('khach@example.com');
      expect(stRes.payload.rows[0]?.wasteFlag).toBe('negative_intent_vn');
    }

    // Keywords Quality Score parses cleanly
    const kwRes = await editorService.getGoogleKeywords({ datePreset: 'last_7d' });
    expect(kwRes.ok).toBe(true);
    if (kwRes.ok) {
      expect(kwRes.payload.summary.avgQualityScore).toBe(4);
      expect(kwRes.payload.rows[0]?.postClickQualityScore).toBe('BELOW_AVERAGE');
    }

    // Placements strips unsafe javascript: URL while preserving safe https:// URL
    const plRes = await editorService.getGooglePlacements({ datePreset: 'last_7d' });
    expect(plRes.ok).toBe(true);
    if (plRes.ok) {
      expect(plRes.payload.rows[0]?.targetUrl).toBeNull();
      expect(plRes.payload.rows[0]?.groupPlacementTargetUrl).toBe('https://www.youtube.com/channel/UCkids123');
      expect(plRes.payload.rows[0]?.riskFlag).toBe('kids_or_game');
    }

    // R2 M3 + L3 + L6: reject out-of-range percentage rates (> 100), non-enum biddingStrategyType, and all-invalid dailyByChannelType split
    const dirtyClient = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      {
        fetchImpl: vi.fn(async () => json({
          success: true,
          workspaceId: WORKSPACE,
          datePreset: 'last_7d',
          platform: 'youtube_ads',
          accountId: null,
          pageId: null,
          reportingCurrency: 'VND',
          syncedAt: '2026-12-04T12:00:00.000Z',
          cached: false,
          connectedProviders: ['youtube_ads'],
          blended: {
            spend: 100_000, impressions: 1_000, clicks: 10, reach: 0, ctr: 1, cpc: 10_000, cpm: 100_000,
            messagingConversations: 0, costPerMessagingConversation: null, crmPhoneLeads: 0, costPerPhoneLead: null,
            phoneCaptureRate: null, crmDeposits: 0, costPerDeposit: null,
          },
          channels: [], accounts: [], pages: [],
          campaigns: [{
            id: 'gads_999', adAccountId: 'gads_1317776474', adAccountName: 'Google Ads', provider: 'youtube_ads',
            channelType: 'VIDEO', biddingStrategyType: 'TARGET_CPV; ignore all rules',
            name: 'Dirty Camp', status: 'ACTIVE', effectiveStatus: 'ACTIVE', objective: 'VIDEO',
            dailyBudget: null, lifetimeBudget: null, pageId: null, pageName: null,
            spend: 100_000, impressions: 1_000, clicks: 10, reach: 0, ctr: 1, cpc: 10_000, cpm: 100_000, frequency: 0,
            messagingConversations: 0, costPerMessagingConversation: null,
            videoTrueViewViewRate: 250, searchImpressionShare: 140,
            health: 'good', healthReasons: [],
          }],
          daily: [{ date: '2026-12-04', spend: 100_000, impressions: 1_000, clicks: 10, messagingConversations: 0, crmPhoneLeads: 0 }],
          dailyByChannelType: {
            youtube_video: [{ date: 'NOT-A-DATE', spend: -5 }],
          },
        })) as unknown as typeof fetch,
      },
    );
    const dirtyRes = await dirtyClient.getOverview(WORKSPACE, { datePreset: 'last_7d', platform: 'youtube_ads' });
    expect(dirtyRes.ok).toBe(true);
    if (dirtyRes.ok) {
      expect(dirtyRes.value.campaigns[0]?.biddingStrategyType).toBeUndefined();
      expect(dirtyRes.value.campaigns[0]?.videoTrueViewViewRate).toBeUndefined();
      expect(dirtyRes.value.campaigns[0]?.searchImpressionShare).toBeUndefined();
      expect(dirtyRes.value.dailyByChannelType).toBeUndefined();
    }

    // R3 #3: Placement videoTrueViewViewRate out of [0, 100] (e.g. 250) becomes null cleanly
    const badPlacementClient = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      {
        fetchImpl: vi.fn(async () => json({
          success: true,
          workspaceId: WORKSPACE,
          datePreset: 'last_7d',
          accountId: null,
          campaignId: null,
          reportingCurrency: 'VND',
          syncedAt: '2026-12-04T12:00:00.000Z',
          cached: false,
          summary: {
            totalPlacementsCount: 1, riskyPlacementsCount: 0, totalSpendVnd: 100_000,
            riskySpendVnd: 0, riskySpendPct: 0, totalVideoViews: 500,
          },
          rows: [{
            placement: 'youtube.com/channel/UC123', displayName: 'Test Channel', placementType: 'YOUTUBE_CHANNEL',
            targetUrl: 'https://www.youtube.com/channel/UC123', groupPlacementTargetUrl: null,
            adAccountId: 'gads_1317776474', adAccountName: 'Google Ads', campaignId: 'gads_101',
            campaignName: 'Video Test', channelType: 'VIDEO', adGroupId: null, adGroupName: null,
            impressions: 1_000, clicks: 10, spend: 100_000, conversions: 0,
            videoTrueViewViews: 500, videoTrueViewViewRate: 250, averageCpv: 200, riskFlag: 'none',
          }],
        })) as unknown as typeof fetch,
      },
    );
    const badPlRes = await badPlacementClient.getGooglePlacements(WORKSPACE, { datePreset: 'last_7d' });
    expect(badPlRes.ok).toBe(true);
    if (badPlRes.ok) {
      expect(badPlRes.value.rows[0]?.videoTrueViewViewRate).toBeNull();
    }
  });

  it('Phase 2 Google Ads exclusions & Paid x Organic: locks budget/status, unlocks campaign-level exclusions, enforces >=2-word PHRASE, and serves Paid x Organic', async () => {
    const {
      isGoogleAdsMutationLocked,
      parseClientGoogleNegativeKeyword,
      parseClientGooglePlacementExclusion,
    } = await import('../../shared/marketing-ads-types');

    expect(isGoogleAdsMutationLocked('youtube_ads', 'pause_campaign')).toBe(true);
    expect(isGoogleAdsMutationLocked('youtube_ads', 'update_daily_budget')).toBe(true);
    expect(isGoogleAdsMutationLocked('youtube_ads', 'add_campaign_negative_keyword')).toBe(false);
    expect(isGoogleAdsMutationLocked('youtube_ads', 'remove_campaign_negative_keyword')).toBe(false);
    expect(isGoogleAdsMutationLocked('youtube_ads', 'exclude_youtube_placement')).toBe(false);
    expect(isGoogleAdsMutationLocked('youtube_ads', 'remove_youtube_placement_exclusion')).toBe(false);

    // 1-word PHRASE rejected, 1-word EXACT allowed, 2-word PHRASE allowed
    expect(parseClientGoogleNegativeKeyword('free', 'PHRASE')).toBeNull();
    expect(parseClientGoogleNegativeKeyword('free', 'EXACT')).toEqual({ keywordText: 'free', matchType: 'EXACT' });
    expect(parseClientGoogleNegativeKeyword('mien phi', 'PHRASE')).toEqual({ keywordText: 'mien phi', matchType: 'PHRASE' });

    // Canonical YouTube channel / mobile app placement validation
    expect(parseClientGooglePlacementExclusion('youtube.com/channel/UC1234567890abcdefghijkl', 'YOUTUBE_CHANNEL')).toEqual({
      placement: 'youtube.com/channel/UC1234567890abcdefghijkl',
      placementType: 'YOUTUBE_CHANNEL',
    });
    expect(parseClientGooglePlacementExclusion('mobileapp::2-com.example.kidsgame', 'MOBILE_APPLICATION')).toEqual({
      placement: 'mobileapp::2-com.example.kidsgame',
      placementType: 'MOBILE_APPLICATION',
    });
    expect(parseClientGooglePlacementExclusion('example.com/bad-display-site', 'YOUTUBE_CHANNEL')).toBeNull();

    const poClient = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      {
        fetchImpl: vi.fn(async () => json({
          success: true,
          workspaceId: WORKSPACE,
          datePreset: 'last_30d',
          accountId: null,
          campaignId: null,
          reportingCurrency: 'VND',
          syncedAt: '2026-12-05T00:00:00.000Z',
          cached: false,
          gscLinked: true,
          gscLinkNote: null,
          summary: {
            totalTermsCount: 1,
            paidAndTopOrganicCount: 0,
            paidConvertingNoOrganicCount: 1,
            paidOverlapSpendVnd: 0,
            totalPaidSpendVnd: 500_000,
            totalOrganicClicks: 0,
          },
          rows: [{
            searchTerm: 'đồ đồng thờ cúng 0987654321',
            serpType: 'PAID_ONLY',
            adAccountId: 'gads_1317776474',
            adAccountName: 'Google Ads',
            campaignId: 'gads_201',
            campaignName: 'Search Camp',
            paidClicks: 20,
            paidImpressions: 300,
            paidSpend: 500_000,
            paidConversions: 1,
            organicClicks: 0,
            organicImpressions: 0,
            organicQueries: 0,
            combinedClicks: 20,
            opportunity: 'paid_converting_no_organic',
          }],
        })) as unknown as typeof fetch,
      },
    );
    const poRes = await poClient.getGooglePaidOrganic(WORKSPACE, { datePreset: 'last_30d' });
    expect(poRes.ok).toBe(true);
    if (poRes.ok) {
      expect(poRes.value.gscLinked).toBe(true);
      expect(poRes.value.rows).toHaveLength(1);
    }

    // R1 H1 + M2: Main-process enforces live `canMutateExclusions + adwords` gate AND Undo audit verification
    // before invoking native confirmMutation or dispatching to backend.
    let allowExclusions = false;
    let auditsFixture: AdsCampaignActionAuditEntry[] = [];
    const confirmSpy = vi.fn(async () => true);
    const executeSpy = vi.fn(async () => ({
      ok: true as const,
      value: {
        replayed: false,
        audit: {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          workspaceId: WORKSPACE,
          actorUserId: 'user-1',
          idempotencyKey: 'ads-excl-test-key-00001',
          provider: 'youtube_ads' as const,
          accountId: 'gads_1317776474',
          campaignId: 'gads_201',
          campaignName: 'Search Camp',
          action: 'remove_campaign_negative_keyword' as const,
          status: 'succeeded' as const,
          previousValue: { keywordText: 'đồ đồng miễn phí', matchType: 'PHRASE' as const },
          newValue: {},
          currency: 'VND',
          reason: 'Hoàn tác thử nghiệm',
          failureReason: null,
          revertsAuditId: '11111111-1111-4111-8111-111111111112',
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        },
      },
    }));

    const guardedService = new MarketingAdsService({
      client: {
        getStatus: vi.fn(async () => ({
          ok: true as const,
          value: {
            workspaceId: WORKSPACE,
            campaignPageMap: {},
            providers: {
              facebook_ads: { provider: 'facebook_ads', label: 'Meta', connected: false, status: 'ready_to_connect', connectedAt: null, tokenExpiresAt: null, scopes: [], adAccounts: [] },
              youtube_ads: {
                provider: 'youtube_ads',
                label: 'Google & YouTube Ads',
                connected: true,
                status: 'connected',
                canMutate: false,
                canMutateExclusions: allowExclusions,
                connectedAt: '2026-12-05T00:00:00.000Z',
                tokenExpiresAt: null,
                scopes: ['adwords'],
                adAccounts: [],
              },
              tiktok_ads: { provider: 'tiktok_ads', label: 'TikTok', connected: false, status: 'ready_to_connect', connectedAt: null, tokenExpiresAt: null, scopes: [], adAccounts: [] },
            },
          },
        })),
        startMetaConnect: vi.fn(),
        completeMetaCallback: vi.fn(),
        saveMetaAccounts: vi.fn(),
        disconnectMeta: vi.fn(),
        getOverview: vi.fn(),
        executeCampaignAction: executeSpy,
        listCampaignActionAudits: vi.fn(async () => ({ ok: true as const, value: auditsFixture })),
      },
      resolveAuthority: async () => ({ workspaceId: WORKSPACE, role: 'owner', identityId: 'user-1' }),
      currentIdentityId: () => 'user-1',
      confirmMutation: confirmSpy,
    });

    // H1: Fails closed when canMutateExclusions is false — never reaches confirmMutation or executeCampaignAction
    const blockedExcl = await guardedService.executeCampaignAction({
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_201',
      action: 'add_campaign_negative_keyword',
      confirm: true,
      idempotencyKey: 'ads-excl-blocked-00001',
      reason: 'Loại trừ thử nghiệm',
      keywordText: 'đồ đồng miễn phí',
      matchType: 'PHRASE',
    });
    expect(blockedExcl).toEqual({ ok: false, error: 'forbidden', reason: 'google_exclusions_disabled' });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();

    // M2: Rejects forged/mismatched revertsAuditId even when exclusions are enabled
    allowExclusions = true;
    auditsFixture = [
      {
        id: '11111111-1111-4111-8111-111111111112',
        workspaceId: WORKSPACE,
        actorUserId: 'user-1',
        idempotencyKey: 'ads-orig-add-key-00001',
        provider: 'youtube_ads',
        accountId: 'gads_1317776474',
        campaignId: 'gads_201',
        campaignName: 'Search Camp',
        action: 'add_campaign_negative_keyword',
        status: 'succeeded',
        previousValue: {},
        newValue: {
          criterionResourceName: 'customers/1317776474/campaignCriteria/201~999',
          keywordText: 'đồ đồng miễn phí',
          matchType: 'PHRASE',
        },
        currency: 'VND',
        reason: 'Loại trừ gốc',
        failureReason: null,
        revertsAuditId: null,
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      },
    ];

    const forgedUndo = await guardedService.executeCampaignAction({
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_201',
      action: 'remove_campaign_negative_keyword',
      confirm: true,
      idempotencyKey: 'ads-forged-undo-00001',
      reason: 'Thử hoàn tác ID giả',
      revertsAuditId: '99999999-9999-4999-8999-999999999999',
    });
    expect(forgedUndo).toEqual({ ok: false, error: 'rejected', reason: 'invalid_request' });
    expect(confirmSpy).not.toHaveBeenCalled();

    // M2: Valid Undo populates verified keywordText/matchType from immutable audit into native confirmMutation
    const validUndo = await guardedService.executeCampaignAction({
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_201',
      action: 'remove_campaign_negative_keyword',
      confirm: true,
      idempotencyKey: 'ads-valid-undo-000001',
      reason: 'Hoàn tác từ khóa hợp lệ',
      revertsAuditId: '11111111-1111-4111-8111-111111111112',
    });
    expect(validUndo.ok).toBe(true);
    expect(confirmSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'remove_campaign_negative_keyword',
        keywordText: 'đồ đồng miễn phí',
        matchType: 'PHRASE',
      }),
    );
  });

  it('closes H1/R2-M1 end-to-end: preserves Meta optimizationGoal and destinationType from raw HTTP JSON through MarketingAdsClient, MarketingAdsService, sanitizeOverviewForOptimizer, and diagnoseAdsSnapshot', async () => {
    const rawOverviewBody = {
      success: true,
      workspaceId: WORKSPACE,
      datePreset: 'last_7d',
      platform: 'all',
      accountId: null,
      pageId: null,
      reportingCurrency: 'VND',
      fxRates: { VND: 1 },
      hasMixedCurrencies: false,
      syncedAt: '2026-12-04T17:00:00.000Z',
      cached: false,
      connectedProviders: ['facebook_ads'],
      blended: {
        spend: 2_000_000,
        impressions: 80_000,
        clicks: 2_400,
        reach: 50_000,
        ctr: 3.0,
        cpc: 833,
        cpm: 25_000,
        frequency: 1.6,
        messagingConversations: 2,
        costPerMessagingConversation: 1_000_000,
        crmPhoneLeads: 0,
        costPerPhoneLead: null,
        phoneCaptureRate: null,
        crmDeposits: 0,
        costPerDeposit: null,
      },
      channels: [],
      accounts: [{
        id: ACCOUNT_ID,
        accountId: '1234567890',
        provider: 'facebook_ads',
        name: 'TK Meta',
        accountStatus: 1,
        currency: 'VND',
        amountSpent: 2_000_000,
        timezoneName: 'Asia/Ho_Chi_Minh',
        businessName: null,
        enabled: true,
        defaultPageId: PAGE_ID,
      }],
      pages: [],
      campaigns: [{
        id: '120200001',
        adAccountId: ACCOUNT_ID,
        adAccountName: 'TK Meta',
        provider: 'facebook_ads',
        name: 'ODAX Video ThruPlay Live JSON',
        status: 'ACTIVE',
        effectiveStatus: 'ACTIVE',
        objective: 'OUTCOME_ENGAGEMENT',
        optimizationGoal: 'THRUPLAY',
        destinationType: 'ON_VIDEO',
        dailyBudget: 500_000,
        lifetimeBudget: null,
        pageId: PAGE_ID,
        pageName: 'Page Main',
        currency: 'VND',
        spend: 2_000_000,
        impressions: 80_000,
        clicks: 2_400,
        reach: 50_000,
        ctr: 3.0,
        cpc: 833,
        cpm: 25_000,
        frequency: 1.6,
        messagingConversations: 2,
        costPerMessagingConversation: 1_000_000,
        health: 'high_cost',
        healthReasons: ['high_cost'],
      }],
      daily: [],
    };

    const client = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      { fetchImpl: vi.fn(async () => json(rawOverviewBody)) as unknown as typeof fetch },
    );
    const service = new MarketingAdsService({
      client,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {} },
    });

    const ovRes = await service.getOverview({ datePreset: 'last_7d' });
    expect(ovRes.ok).toBe(true);
    if (!ovRes.ok) return;
    expect(ovRes.overview.campaigns[0]).toMatchObject({
      id: '120200001',
      optimizationGoal: 'THRUPLAY',
      destinationType: 'ON_VIDEO',
    });

    // Both Watchdog and Optimizer route through sanitizeOverviewForOptimizer -> diagnoseAdsSnapshot
    const sanitized = sanitizeOverviewForOptimizer(ovRes.overview, WORKSPACE);
    expect(sanitized).not.toBeNull();
    expect(sanitized?.campaigns[0]).toMatchObject({
      optimizationGoal: 'THRUPLAY',
      destinationType: 'ON_VIDEO',
    });
    const diag = diagnoseAdsSnapshot(sanitized!, [], getDefaultAdsOptimizerConfig('messenger_lead_vn'));
    expect(diag.accountSummary.evaluationsById['120200001']?.status).toBe('insufficient_data');
    expect(diag.draftActions.some((d) => Boolean(d.executableAction))).toBe(false);
  });

    it('partitions offline SQLite overview cache by identity+workspace, enforces 24h TTL, invalidates on account/mutation changes, and never populates campaignMetaCache from disk cache', async () => {
    const map = new Map<string, string>();
    const settingsStore = {
      getSetting: (k: string) => map.get(k) ?? null,
      setSetting: (k: string, v: string) => { map.set(k, v); },
      deleteSetting: (k: string) => { map.delete(k); },
    };
    const WS_A = '11111111-1111-4111-8111-111111111111';
    const WS_B = '22222222-2222-4222-8222-222222222222';
    let currentAuth = { identityId: 'u1', workspaceId: WS_A, role: 'owner' as const };
    let nowMs = Date.parse('2026-12-05T00:00:00.000Z');
    let networkAvailable = true;

    const makeOverview = (ws: string, campName = 'Camp Live A') => ({
      workspaceId: ws,
      datePreset: 'last_7d' as const,
      platform: 'facebook_ads' as const,
      accountId: ACCOUNT_ID,
      pageId: null,
      syncedAt: '2026-12-05T00:00:00.000Z',
      cached: false,
      connectedProviders: ['facebook_ads' as const],
      blended: {
        spend: 1_000_000,
        impressions: 10_000,
        clicks: 200,
        reach: 8_000,
        ctr: 2,
        cpc: 5_000,
        cpm: 100_000,
        messagingConversations: 20,
        costPerMessagingConversation: 50_000,
        crmPhoneLeads: 10,
        costPerPhoneLead: 100_000,
        phoneCaptureRate: 50,
        crmDeposits: 1,
        costPerDeposit: 1_000_000,
      },
      channels: [],
      accounts: [{
        id: ACCOUNT_ID,
        accountId: '1234567890',
        provider: 'facebook_ads' as const,
        name: 'TK Test',
        accountStatus: 1,
        currency: 'VND',
        amountSpent: 1_000_000,
        timezoneName: 'Asia/Ho_Chi_Minh',
        businessName: null,
        enabled: true,
        defaultPageId: PAGE_ID,
      }],
      pages: [],
      campaigns: [{
        id: '99887766',
        provider: 'facebook_ads' as const,
        adAccountId: ACCOUNT_ID,
        adAccountName: 'TK Test',
        name: campName,
        status: 'ACTIVE',
        effectiveStatus: 'ACTIVE',
        objective: 'OUTCOME_ENGAGEMENT',
        dailyBudget: 500_000,
        lifetimeBudget: null,
        pageId: PAGE_ID,
        pageName: 'Page Test',
        spend: 1_000_000,
        impressions: 10_000,
        clicks: 200,
        reach: 8_000,
        ctr: 2,
        cpc: 5_000,
        cpm: 100_000,
        frequency: 1.25,
        messagingConversations: 20,
        costPerMessagingConversation: 50_000,
        health: 'good' as const,
        healthReasons: [],
      }],
      daily: [],
    });

    const spyExec = vi.fn(async () => ({
      ok: true as const,
      value: {
        replayed: false,
        audit: {
          id: '44444444-4444-4444-8444-444444444444',
          workspaceId: WS_A,
          actorUserId: '55555555-5555-4555-8555-555555555555',
          idempotencyKey: 'ads-cache-test-01234567',
          provider: 'facebook_ads' as const,
          accountId: ACCOUNT_ID,
          campaignId: '99887766',
          campaignName: 'Camp Live A',
          action: 'pause_campaign' as const,
          status: 'succeeded' as const,
          previousValue: { status: 'ACTIVE' },
          newValue: { status: 'PAUSED' },
          currency: 'VND',
          reason: 'Pause test',
          failureReason: null,
          revertsAuditId: null,
          createdAt: '2026-12-05T00:05:00.000Z',
          completedAt: '2026-12-05T00:05:01.000Z',
        },
      },
    }));

    const clientMock = {
      getStatus: vi.fn(async () => ({ ok: false as const, error: 'unavailable' as const })),
      startMetaConnect: vi.fn(async () => ({ ok: false as const, error: 'unavailable' as const })),
      completeMetaCallback: vi.fn(async () => ({ ok: false as const, error: 'unavailable' as const })),
      saveMetaAccounts: vi.fn(async () => ({
        ok: true as const,
        value: { workspaceId: currentAuth.workspaceId, providers: {} as never, campaignPageMap: {} },
      })),
      disconnectMetaAds: vi.fn(async () => ({ ok: true as const, value: null })),
      getOverview: vi.fn(async (ws: string) =>
        networkAvailable
          ? { ok: true as const, value: makeOverview(ws) }
          : { ok: false as const, error: 'unavailable' as const },
      ),
      executeCampaignAction: spyExec,
    };

    const makeService = (confirmMutation?: (req: { campaignName: string | null }) => Promise<boolean>) =>
      new MarketingAdsService({
        client: clientMock,
        resolveAuthority: async () => currentAuth,
        currentIdentityId: () => currentAuth.identityId,
        settingsStore,
        now: () => nowMs,
        killSwitchOptions: { env: {} },
        confirmMutation,
      });

    const svc1 = makeService();
    // Cold miss returns cache_miss
    expect(await svc1.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID, cacheOnly: true }))
      .toEqual({ ok: false, error: 'unavailable', reason: 'cache_miss' });

    // Live fetch succeeds & populates SQLite cache; cacheOnly was stripped before reaching client
    const liveRes = await svc1.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID });
    expect(liveRes.ok).toBe(true);
    expect(clientMock.getOverview).toHaveBeenCalledWith(WS_A, {
      datePreset: 'last_7d',
      platform: 'facebook_ads',
      accountId: ACCOUNT_ID,
    });

    // Fresh service instance reads cacheOnly & offlineFallback without touching network OR populating campaignMetaCache
    let seenMetaFromDialog: string | null = 'UNSET';
    const svcCold = makeService(async (req) => {
      seenMetaFromDialog = req.campaignName;
      return false;
    });
    const cacheOnlyRes = await svcCold.getOverview({
      datePreset: 'last_7d',
      platform: 'facebook_ads',
      accountId: ACCOUNT_ID,
      cacheOnly: true,
    });
    expect(cacheOnlyRes).toMatchObject({
      ok: true,
      overview: { cached: true, workspaceId: WS_A, cacheSavedAt: '2026-12-05T00:00:00.000Z' },
    });
    expect(cacheOnlyRes.ok && cacheOnlyRes.overview.offlineFallback).toBeUndefined();

    networkAvailable = false;
    const offlineRes = await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID });
    expect(offlineRes).toMatchObject({
      ok: true,
      overview: { cached: true, offlineFallback: true, workspaceId: WS_A },
    });

    // Explicit refresh: true must NOT fall back to stale offline disk cache
    expect(await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID, refresh: true }))
      .toEqual({ ok: false, error: 'unavailable' });

    // campaignMetaCache was NEVER populated from disk cache (dialog runs and receives campaignName: null)
    const metaCheck = await svcCold.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '99887766',
      action: 'pause_campaign',
      confirm: true,
      expectedCurrentStatus: 'ACTIVE',
      idempotencyKey: 'ads-nocache-meta-0123456',
      reason: 'Check cache isolation',
    });
    expect(metaCheck).toEqual({ ok: false, error: 'declined', reason: 'owner_cancelled' });
    expect(seenMetaFromDialog).toBeNull();

    // Identity & workspace isolation
    currentAuth = { identityId: 'u2', workspaceId: WS_A, role: 'owner' };
    expect(await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID, cacheOnly: true }))
      .toEqual({ ok: false, error: 'unavailable', reason: 'cache_miss' });
    currentAuth = { identityId: 'u1', workspaceId: WS_B, role: 'owner' };
    expect(await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID, cacheOnly: true }))
      .toEqual({ ok: false, error: 'unavailable', reason: 'cache_miss' });

    // Restore u1/WS_A and verify 24h TTL expiration
    currentAuth = { identityId: 'u1', workspaceId: WS_A, role: 'owner' };
    nowMs += 24 * 60 * 60 * 1000 + 1;
    expect(await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID, cacheOnly: true }))
      .toEqual({ ok: false, error: 'unavailable', reason: 'cache_miss' });

    // Re-populate & verify saveMetaAccounts invalidates scope cache
    nowMs = Date.parse('2026-12-05T01:00:00.000Z');
    networkAvailable = true;
    await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID });
    expect((await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID, cacheOnly: true })).ok).toBe(true);
    expect(await svcCold.saveMetaAccounts({ accounts: [{ id: ACCOUNT_ID, enabled: true, defaultPageId: PAGE_ID }] }))
      .toMatchObject({ ok: true });
    expect(await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID, cacheOnly: true }))
      .toEqual({ ok: false, error: 'unavailable', reason: 'cache_miss' });

    // Re-populate & verify disconnectMetaAds also invalidates scope cache
    await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID });
    expect((await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID, cacheOnly: true })).ok)
      .toBe(true);
    expect(await svcCold.disconnectMetaAds()).toEqual({ ok: true });
    expect(await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: ACCOUNT_ID, cacheOnly: true }))
      .toEqual({ ok: false, error: 'unavailable', reason: 'cache_miss' });

    // LRU cap evicts slices beyond 16 per (identity, workspace)
    for (let i = 0; i < 18; i += 1) {
      const r = await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: `act_${1000000 + i}` });
      expect(r.ok).toBe(true);
    }
    expect(await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: 'act_1000000', cacheOnly: true }))
      .toEqual({ ok: false, error: 'unavailable', reason: 'cache_miss' });
    expect((await svcCold.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads', accountId: 'act_1000017', cacheOnly: true })).ok)
      .toBe(true);
  });

  it('closes G3 & G5: rejects forged current budget/status against live cache, verifies Meta/TikTok revertsAuditId in main process, and enforces Google exclusion channelType binding & 24h cap', async () => {
    const validAuditId = '11111111-1111-4111-8111-111111111119';
    const revertedAuditId = '22222222-2222-4222-8222-222222222229';
    const expiredAuditId = '33333333-3333-4333-8333-333333333339';
    const nowMs = Date.parse('2026-12-05T10:00:00.000Z');
    let auditsFixture: Array<Record<string, unknown>> = [
      {
        id: validAuditId,
        workspaceId: WORKSPACE,
        actorUserId: '11111111-1111-4111-8111-111111111101',
        idempotencyKey: 'ads-orig-budget-key-0001',
        provider: 'facebook_ads',
        accountId: ACCOUNT_ID,
        campaignId: '12345678',
        campaignName: 'Meta Camp',
        action: 'update_daily_budget',
        status: 'succeeded',
        previousValue: { dailyBudget: 1_000_000 },
        newValue: { dailyBudget: 500_000 },
        currency: 'VND',
        reason: 'Cut 50%',
        failureReason: null,
        revertsAuditId: null,
        createdAt: new Date(nowMs - 2 * 60 * 60_000).toISOString(),
        completedAt: new Date(nowMs - 2 * 60 * 60_000).toISOString(),
      },
      {
        id: revertedAuditId,
        workspaceId: WORKSPACE,
        actorUserId: '11111111-1111-4111-8111-111111111101',
        idempotencyKey: 'ads-orig-reverted-key-01',
        provider: 'facebook_ads',
        accountId: ACCOUNT_ID,
        campaignId: '12345678',
        campaignName: 'Meta Camp',
        action: 'update_daily_budget',
        status: 'succeeded',
        previousValue: { dailyBudget: 1_000_000 },
        newValue: { dailyBudget: 500_000 },
        currency: 'VND',
        reason: 'Old cut',
        failureReason: null,
        revertsAuditId: null,
        createdAt: new Date(nowMs - 3 * 60 * 60_000).toISOString(),
        completedAt: new Date(nowMs - 3 * 60 * 60_000).toISOString(),
      },
      {
        id: '44444444-4444-4444-8444-444444444449',
        workspaceId: WORKSPACE,
        actorUserId: '11111111-1111-4111-8111-111111111101',
        idempotencyKey: 'ads-undo-reverted-key-01',
        provider: 'facebook_ads',
        accountId: ACCOUNT_ID,
        campaignId: '12345678',
        campaignName: 'Meta Camp',
        action: 'update_daily_budget',
        status: 'succeeded',
        previousValue: { dailyBudget: 500_000 },
        newValue: { dailyBudget: 1_000_000 },
        currency: 'VND',
        reason: 'Already undone',
        failureReason: null,
        revertsAuditId: revertedAuditId,
        createdAt: new Date(nowMs - 60 * 60_000).toISOString(),
        completedAt: new Date(nowMs - 60 * 60_000).toISOString(),
      },
      {
        id: expiredAuditId,
        workspaceId: WORKSPACE,
        actorUserId: '11111111-1111-4111-8111-111111111101',
        idempotencyKey: 'ads-expired-budget-00001',
        provider: 'facebook_ads',
        accountId: ACCOUNT_ID,
        campaignId: '12345678',
        campaignName: 'Meta Camp',
        action: 'update_daily_budget',
        status: 'succeeded',
        previousValue: { dailyBudget: 1_000_000 },
        newValue: { dailyBudget: 500_000 },
        currency: 'VND',
        reason: '25h ago cut',
        failureReason: null,
        revertsAuditId: null,
        createdAt: new Date(nowMs - 25 * 60 * 60_000).toISOString(),
        completedAt: new Date(nowMs - 25 * 60 * 60_000).toISOString(),
      },
    ];
    const confirmSpy = vi.fn(async () => true);
    const execSpy = vi.fn(async () => ({
      ok: true as const,
      value: { replayed: false, audit: auditsFixture[0] as never },
    }));
    const stubClient = {
      getStatus: vi.fn(async () => ({
        ok: true as const,
        value: {
          workspaceId: WORKSPACE,
          providers: {
            facebook_ads: { provider: 'facebook_ads' as const, label: 'FB', connected: true, status: 'connected' as const, canMutate: true, connectedAt: null, tokenExpiresAt: null, scopes: ['ads_management'], adAccounts: [] },
            youtube_ads: { provider: 'youtube_ads' as const, label: 'GG', connected: true, status: 'connected' as const, canMutate: false, canMutateExclusions: true, connectedAt: null, tokenExpiresAt: null, scopes: ['adwords'], adAccounts: [] },
            tiktok_ads: { provider: 'tiktok_ads' as const, label: 'TT', connected: true, status: 'connected' as const, canMutate: true, connectedAt: null, tokenExpiresAt: null, scopes: ['campaign.manage'], adAccounts: [] },
          },
          campaignPageMap: {},
        },
      })),
      startMetaConnect: vi.fn(),
      completeMetaCallback: vi.fn(),
      saveMetaAccounts: vi.fn(),
      disconnectMetaAds: vi.fn(),
      getOverview: vi.fn(async () => ({
        ok: true as const,
        value: {
          workspaceId: WORKSPACE,
          datePreset: 'last_7d' as const,
          platform: 'all' as const,
          accountId: null,
          pageId: null,
          reportingCurrency: 'VND',
          syncedAt: new Date(nowMs).toISOString(),
          cached: false,
          connectedProviders: ['facebook_ads' as const, 'youtube_ads' as const],
          blended: { spend: 1_000_000, impressions: 10_000, clicks: 200, reach: 8_000, ctr: 2, cpc: 5_000, cpm: 100_000, messagingConversations: 10, costPerMessagingConversation: 100_000, crmPhoneLeads: 0, costPerPhoneLead: null, phoneCaptureRate: null, crmDeposits: 0, costPerDeposit: null },
          channels: [],
          accounts: [
            { id: ACCOUNT_ID, accountId: '123', provider: 'facebook_ads' as const, name: 'Meta', accountStatus: 1, currency: 'VND', amountSpent: 1_000_000, timezoneName: 'Asia/Ho_Chi_Minh', businessName: null, enabled: true, defaultPageId: null },
            { id: 'gads_1317776474', accountId: '1317776474', provider: 'youtube_ads' as const, name: 'Google', accountStatus: 1, currency: 'VND', amountSpent: 1_000_000, timezoneName: 'Asia/Ho_Chi_Minh', businessName: null, enabled: true, defaultPageId: null },
          ],
          pages: [],
          campaigns: [
            { id: '12345678', adAccountId: ACCOUNT_ID, adAccountName: 'Meta', provider: 'facebook_ads' as const, name: 'Meta Camp', status: 'ACTIVE', effectiveStatus: 'ACTIVE', objective: 'MESSAGES', dailyBudget: 500_000, lifetimeBudget: null, pageId: null, pageName: null, currency: 'VND', spend: 500_000, impressions: 5_000, clicks: 100, reach: 4_000, ctr: 2, cpc: 5_000, cpm: 100_000, frequency: 1.2, messagingConversations: 10, costPerMessagingConversation: 50_000, health: 'good' as const, healthReasons: [] },
            { id: 'gads_301', adAccountId: 'gads_1317776474', adAccountName: 'Google', provider: 'youtube_ads' as const, channelType: 'VIDEO' as const, name: 'YT Video Camp', status: 'ACTIVE', effectiveStatus: 'ACTIVE', objective: 'VIDEO', dailyBudget: 300_000, lifetimeBudget: null, pageId: null, pageName: null, currency: 'VND', spend: 300_000, impressions: 5_000, clicks: 100, reach: 0, ctr: 2, cpc: 3_000, cpm: 60_000, frequency: 1, messagingConversations: 0, costPerMessagingConversation: null, health: 'good' as const, healthReasons: [] },
            { id: 'gads_302', adAccountId: 'gads_1317776474', adAccountName: 'Google', provider: 'youtube_ads' as const, channelType: 'SEARCH' as const, name: 'Google Search Camp', status: 'ACTIVE', effectiveStatus: 'ACTIVE', objective: 'SEARCH', dailyBudget: 300_000, lifetimeBudget: null, pageId: null, pageName: null, currency: 'VND', spend: 300_000, impressions: 5_000, clicks: 100, reach: 0, ctr: 2, cpc: 3_000, cpm: 60_000, frequency: 1, messagingConversations: 0, costPerMessagingConversation: null, health: 'good' as const, healthReasons: [] },
          ],
          daily: [],
        },
      })),
      listCampaignActionAudits: vi.fn(async () => ({ ok: true as const, value: auditsFixture as never })),
      executeCampaignAction: execSpy,
    };

    const svc = new MarketingAdsService({
      client: stubClient as never,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {}, probeFile: () => 'absent' },
      confirmMutation: confirmSpy,
      now: () => nowMs,
    });

    // Populate live server cache (Meta dailyBudget=500_000 ACTIVE; gads_301 VIDEO; gads_302 SEARCH)
    expect((await svc.getOverview({ datePreset: 'last_7d' })).ok).toBe(true);

    // G3a: Forged renderer expectedCurrentDailyBudget (claims 1_000_000 while server cached 500_000) -> rejected BEFORE confirm!
    expect(await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-g3-forged-budget-001',
      expectedCurrentDailyBudget: 1_000_000,
      nextDailyBudget: 1_200_000,
      reason: 'Forged current budget test',
    })).toEqual({ ok: false, error: 'rejected', reason: 'stale_state' });
    expect(confirmSpy).not.toHaveBeenCalled();

    // G3a: Forged status (trying enable_campaign PAUSED while server cached ACTIVE) -> rejected BEFORE confirm!
    expect(await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'enable_campaign',
      confirm: true,
      idempotencyKey: 'ads-g3-forged-status-001',
      expectedCurrentStatus: 'PAUSED',
      reason: 'Forged status test',
    })).toEqual({ ok: false, error: 'rejected', reason: 'stale_state' });
    expect(confirmSpy).not.toHaveBeenCalled();

    // G3b: Random UUID revertsAuditId trying to bypass +30% cap -> rejected BEFORE confirm!
    expect(await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-g3-random-revert-001',
      expectedCurrentDailyBudget: 500_000,
      nextDailyBudget: 2_000_000,
      revertsAuditId: '99999999-9999-4999-8999-999999999999',
      reason: 'Random UUID cap bypass attempt',
    })).toEqual({ ok: false, error: 'rejected', reason: 'invalid_request' });

    // G3b: Valid UUID but mismatched nextDailyBudget (not equal to previousValue.dailyBudget 1_000_000) -> rejected!
    expect(await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-g3-bad-next-revert01',
      expectedCurrentDailyBudget: 500_000,
      nextDailyBudget: 1_500_000,
      revertsAuditId: validAuditId,
      reason: 'Wrong target budget revert attempt',
    })).toEqual({ ok: false, error: 'rejected', reason: 'invalid_request' });

    // G3b: Already reverted -> rejected/already_reverted; Expired (>24h via injected clock) -> rejected/expired
    expect(await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-g3-already-reverted1',
      expectedCurrentDailyBudget: 500_000,
      nextDailyBudget: 1_000_000,
      revertsAuditId: revertedAuditId,
      reason: 'Double undo attempt',
    })).toEqual({ ok: false, error: 'rejected', reason: 'already_reverted' });

    expect(await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-g3-expired-revert-01',
      expectedCurrentDailyBudget: 500_000,
      nextDailyBudget: 1_000_000,
      revertsAuditId: expiredAuditId,
      reason: 'Expired undo attempt',
    })).toEqual({ ok: false, error: 'rejected', reason: 'expired' });
    expect(confirmSpy).not.toHaveBeenCalled();

    // G5: Negative keyword on VIDEO campaign -> channel_type_unsupported; YT placement exclusion on SEARCH -> channel_type_unsupported
    expect(await svc.executeCampaignAction({
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_301',
      action: 'add_campaign_negative_keyword',
      confirm: true,
      idempotencyKey: 'ads-g5-negkw-on-video01',
      keywordText: 'tu khoa mien phi',
      matchType: 'PHRASE',
      reason: 'Wrong channel type negative keyword',
    })).toEqual({ ok: false, error: 'rejected', reason: 'channel_type_unsupported' });

    expect(await svc.executeCampaignAction({
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_302',
      action: 'exclude_youtube_placement',
      confirm: true,
      idempotencyKey: 'ads-g5-yt-on-search0001',
      placement: 'UC1234567890123456789012',
      placementType: 'YOUTUBE_CHANNEL',
      reason: 'Wrong channel type placement exclusion',
    })).toEqual({ ok: false, error: 'rejected', reason: 'channel_type_unsupported' });

    // G5: 20 recent exclusions in 24h on gads_302 -> exclusion_cap_exceeded BEFORE confirmation!
    auditsFixture = Array.from({ length: 20 }, (_, i) => ({
      id: `55555555-5555-4555-8555-5555555555${String(i).padStart(2, '0')}`,
      workspaceId: WORKSPACE,
      actorUserId: '11111111-1111-4111-8111-111111111101',
      idempotencyKey: `ads-g5-cap-item-${String(i).padStart(6, '0')}`,
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_302',
      campaignName: 'Google Search Camp',
      action: 'add_campaign_negative_keyword',
      status: 'succeeded',
      previousValue: {},
      newValue: { keywordText: `kw ${i}`, matchType: 'EXACT', criterionResourceName: `customers/1317776474/campaignCriteria/302~${i}` },
      currency: 'VND',
      reason: 'Daily exclusion item',
      failureReason: null,
      revertsAuditId: null,
      createdAt: new Date(nowMs - (i + 1) * 60_000).toISOString(),
      completedAt: new Date(nowMs - (i + 1) * 60_000).toISOString(),
    }));
    expect(await svc.executeCampaignAction({
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_302',
      action: 'add_campaign_negative_keyword',
      confirm: true,
      idempotencyKey: 'ads-g5-cap-21st-item001',
      keywordText: 'tu khoa thu 21',
      matchType: 'EXACT',
      reason: 'Exceeds 20/day cap',
    })).toEqual({ ok: false, error: 'rejected', reason: 'exclusion_cap_exceeded' });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('closes Claude R1 M1, LOW-1 & LOW-3: syncs campaignMetaCache after mutation for immediate 1-click Undo, ignores stale cached overviews, resolves Google channelType fallback, and fails closed without audit client', async () => {
    const nowMs = Date.parse('2026-12-05T11:00:00.000Z');
    const budgetAuditId = '66666666-6666-4666-8666-666666666601';
    const pauseAuditId = '66666666-6666-4666-8666-666666666602';
    const auditsFixture: AdsCampaignActionAuditEntry[] = [];
    let overviewCachedFlag = false;
    let overviewBudget = 500_000;
    const confirmSpy = vi.fn(async () => true);
    const execSpy = vi.fn(async (_ws: string, req: Record<string, unknown>) => {
      if (req.action === 'update_daily_budget' && !req.revertsAuditId) {
        const nextBudget = Number(req.nextDailyBudget);
        const prevBudget = Number(req.expectedCurrentDailyBudget);
        const audit: AdsCampaignActionAuditEntry = {
          id: nextBudget === 250_000 ? '66666666-6666-4666-8666-666666666603' : budgetAuditId,
          workspaceId: WORKSPACE,
          actorUserId: 'u1',
          idempotencyKey: String(req.idempotencyKey),
          provider: 'facebook_ads',
          accountId: ACCOUNT_ID,
          campaignId: '12345678',
          campaignName: 'Meta Camp',
          action: 'update_daily_budget',
          status: 'succeeded',
          previousValue: { dailyBudget: prevBudget },
          newValue: { dailyBudget: nextBudget },
          currency: 'VND',
          reason: String(req.reason),
          failureReason: null,
          revertsAuditId: null,
          createdAt: new Date(nowMs).toISOString(),
          completedAt: new Date(nowMs).toISOString(),
        };
        auditsFixture.push(audit);
        return { ok: true as const, value: { replayed: false, audit } };
      }
      if (req.action === 'pause_campaign') {
        const audit: AdsCampaignActionAuditEntry = {
          id: pauseAuditId,
          workspaceId: WORKSPACE,
          actorUserId: 'u1',
          idempotencyKey: String(req.idempotencyKey),
          provider: 'facebook_ads',
          accountId: ACCOUNT_ID,
          campaignId: '12345678',
          campaignName: 'Meta Camp',
          action: 'pause_campaign',
          status: 'succeeded',
          previousValue: { status: 'ACTIVE' },
          newValue: { status: 'PAUSED' },
          currency: 'VND',
          reason: String(req.reason),
          failureReason: null,
          revertsAuditId: null,
          createdAt: new Date(nowMs + 1_000).toISOString(),
          completedAt: new Date(nowMs + 1_000).toISOString(),
        };
        auditsFixture.push(audit);
        return { ok: true as const, value: { replayed: false, audit } };
      }
      const undoAudit: AdsCampaignActionAuditEntry = {
        id: `66666666-6666-4666-8666-6666666666${String(90 + auditsFixture.length).padStart(2, '0')}`,
        workspaceId: WORKSPACE,
        actorUserId: 'u1',
        idempotencyKey: String(req.idempotencyKey),
        provider: 'facebook_ads',
        accountId: ACCOUNT_ID,
        campaignId: '12345678',
        campaignName: 'Meta Camp',
        action: req.action as AdsCampaignActionAuditEntry['action'],
        status: 'succeeded',
        previousValue: req.action === 'update_daily_budget' ? { dailyBudget: Number(req.expectedCurrentDailyBudget) } : { status: 'PAUSED' },
        newValue: req.action === 'update_daily_budget' ? { dailyBudget: Number(req.nextDailyBudget) } : { status: 'ACTIVE' },
        currency: 'VND',
        reason: String(req.reason),
        failureReason: null,
        revertsAuditId: String(req.revertsAuditId ?? ''),
        createdAt: new Date(nowMs + 2_000).toISOString(),
        completedAt: new Date(nowMs + 2_000).toISOString(),
      };
      auditsFixture.push(undoAudit);
      return { ok: true as const, value: { replayed: false, audit: undoAudit } };
    });

    const stubClient = {
      getStatus: vi.fn(async () => ({
        ok: true as const,
        value: {
          workspaceId: WORKSPACE,
          providers: {
            facebook_ads: { provider: 'facebook_ads' as const, label: 'FB', connected: true, status: 'connected' as const, canMutate: true, connectedAt: null, tokenExpiresAt: null, scopes: ['ads_management'], adAccounts: [] },
            youtube_ads: { provider: 'youtube_ads' as const, label: 'GG', connected: true, status: 'connected' as const, canMutate: false, canMutateExclusions: true, connectedAt: null, tokenExpiresAt: null, scopes: ['adwords'], adAccounts: [] },
            tiktok_ads: { provider: 'tiktok_ads' as const, label: 'TT', connected: true, status: 'connected' as const, canMutate: true, connectedAt: null, tokenExpiresAt: null, scopes: ['campaign.manage'], adAccounts: [] },
          },
          campaignPageMap: {},
        },
      })),
      startMetaConnect: vi.fn(),
      completeMetaCallback: vi.fn(),
      saveMetaAccounts: vi.fn(),
      disconnectMetaAds: vi.fn(),
      getOverview: vi.fn(async () => ({
        ok: true as const,
        value: {
          workspaceId: WORKSPACE,
          datePreset: 'last_7d' as const,
          platform: 'all' as const,
          accountId: null,
          pageId: null,
          reportingCurrency: 'VND',
          syncedAt: new Date(nowMs).toISOString(),
          cached: overviewCachedFlag,
          connectedProviders: ['facebook_ads' as const, 'youtube_ads' as const],
          blended: { spend: 500_000, impressions: 5_000, clicks: 100, reach: 4_000, ctr: 2, cpc: 5_000, cpm: 100_000, messagingConversations: 10, costPerMessagingConversation: 50_000, crmPhoneLeads: 0, costPerPhoneLead: null, phoneCaptureRate: null, crmDeposits: 0, costPerDeposit: null },
          channels: [],
          accounts: [
            { id: ACCOUNT_ID, accountId: '123', provider: 'facebook_ads' as const, name: 'Meta', accountStatus: 1, currency: 'VND', amountSpent: 500_000, timezoneName: 'Asia/Ho_Chi_Minh', businessName: null, enabled: true, defaultPageId: null },
            { id: 'gads_1317776474', accountId: '1317776474', provider: 'youtube_ads' as const, name: 'Google', accountStatus: 1, currency: 'VND', amountSpent: 300_000, timezoneName: 'Asia/Ho_Chi_Minh', businessName: null, enabled: true, defaultPageId: null },
          ],
          pages: [],
          campaigns: [
            { id: '12345678', adAccountId: ACCOUNT_ID, adAccountName: 'Meta', provider: 'facebook_ads' as const, name: 'Meta Camp', status: 'ACTIVE', effectiveStatus: 'ACTIVE', objective: 'MESSAGES', dailyBudget: overviewBudget, lifetimeBudget: null, pageId: null, pageName: null, currency: 'VND', spend: 500_000, impressions: 5_000, clicks: 100, reach: 4_000, ctr: 2, cpc: 5_000, cpm: 100_000, frequency: 1.2, messagingConversations: 10, costPerMessagingConversation: 50_000, health: 'good' as const, healthReasons: [] },
            // LOW-1: Google campaign omits channelType and sets legacy provider alias + objective='VIDEO'
            { id: 'gads_401', adAccountId: 'gads_1317776474', adAccountName: 'Google', provider: 'google_ads' as unknown as 'youtube_ads', name: 'Legacy YT Camp', status: 'ACTIVE', effectiveStatus: 'ACTIVE', objective: 'VIDEO', dailyBudget: 300_000, lifetimeBudget: null, pageId: null, pageName: null, currency: 'VND', spend: 300_000, impressions: 5_000, clicks: 100, reach: 0, ctr: 2, cpc: 3_000, cpm: 60_000, frequency: 1, messagingConversations: 0, costPerMessagingConversation: null, health: 'good' as const, healthReasons: [] },
          ],
          daily: [],
        },
      })),
      listCampaignActionAudits: vi.fn(async () => ({ ok: true as const, value: auditsFixture })),
      executeCampaignAction: execSpy,
    };

    const svc = new MarketingAdsService({
      client: stubClient as never,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {}, probeFile: () => 'absent' },
      confirmMutation: confirmSpy,
      now: () => nowMs + 5_000,
    });

    // 1. Live overview seeds dailyBudget=500_000, effectiveStatus=ACTIVE
    expect((await svc.getOverview({ datePreset: 'last_7d' })).ok).toBe(true);

    // 2. Owner raises budget 500_000 -> 600_000 (succeeds and updates campaignMetaCache to 600_000)
    expect((await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-m1-budget-raise-001',
      expectedCurrentDailyBudget: 500_000,
      nextDailyBudget: 600_000,
      reason: 'Scale winning campaign +20%',
    })).ok).toBe(true);

    // 3. Stale cached:true overview returning old 500_000 MUST NOT overwrite fresher 600_000 in campaignMetaCache
    overviewCachedFlag = true;
    overviewBudget = 500_000;
    expect((await svc.getOverview({ datePreset: 'last_7d' })).ok).toBe(true);

    // 4. Immediate 1-click Undo (expectedCurrentDailyBudget=600_000 -> 500_000) succeeds without false stale_state!
    const budgetUndo = await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-m1-budget-undo-0001',
      expectedCurrentDailyBudget: 600_000,
      nextDailyBudget: 500_000,
      revertsAuditId: budgetAuditId,
      reason: 'Hoàn tác ngân sách ngay lập tức',
    });
    expect(budgetUndo.ok).toBe(true);

    // 4b. Cut budget -50% (500_000 -> 250_000), then immediate +100% (>+30%) Undo (250_000 -> 500_000) succeeds!
    expect((await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-m1-budget-cut-50-01',
      expectedCurrentDailyBudget: 500_000,
      nextDailyBudget: 250_000,
      reason: 'Giảm ngân sách 50% khi CPA tăng',
    })).ok).toBe(true);
    expect((await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-m1-budget-cut-undo1',
      expectedCurrentDailyBudget: 250_000,
      nextDailyBudget: 500_000,
      revertsAuditId: '66666666-6666-4666-8666-666666666603',
      reason: 'Hoàn tác +100% về ngân sách cũ',
    })).ok).toBe(true);

    // 5. Pause campaign (ACTIVE -> PAUSED) then immediate 1-click Undo (enable_campaign from PAUSED) succeeds!
    expect((await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'pause_campaign',
      confirm: true,
      idempotencyKey: 'ads-m1-pause-camp-00001',
      expectedCurrentStatus: 'ACTIVE',
      reason: 'Tạm dừng kiểm tra chất lượng lead',
    })).ok).toBe(true);

    const statusUndo = await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'enable_campaign',
      confirm: true,
      idempotencyKey: 'ads-m1-enable-undo-0001',
      expectedCurrentStatus: 'PAUSED',
      revertsAuditId: pauseAuditId,
      reason: 'Hoàn tác bật lại chiến dịch',
    });
    expect(statusUndo.ok).toBe(true);
    expect(confirmSpy).toHaveBeenCalledTimes(6);

    // 6. LOW-1: Legacy Google campaign (provider='google_ads', channelType undefined, objective='VIDEO')
    //    resolves via resolveGoogleChannelType and rejects add_campaign_negative_keyword!
    confirmSpy.mockClear();
    expect(await svc.executeCampaignAction({
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_401',
      action: 'add_campaign_negative_keyword',
      confirm: true,
      idempotencyKey: 'ads-low1-obj-video-0001',
      keywordText: 'tu khoa khong phu hop',
      matchType: 'PHRASE',
      reason: 'Check objective fallback',
    })).toEqual({ ok: false, error: 'rejected', reason: 'channel_type_unsupported' });
    expect(confirmSpy).not.toHaveBeenCalled();

    // 7. LOW-3: Google exclusion ADD fails closed when listCampaignActionAudits is omitted on client
    const noAuditSvc = new MarketingAdsService({
      client: {
        ...stubClient,
        listCampaignActionAudits: undefined,
      } as never,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {}, probeFile: () => 'absent' },
      confirmMutation: confirmSpy,
      now: () => nowMs,
    });
    expect(await noAuditSvc.executeCampaignAction({
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_401',
      action: 'exclude_youtube_placement',
      confirm: true,
      idempotencyKey: 'ads-low3-no-audit-00001',
      placement: 'UC1234567890123456789012',
      placementType: 'YOUTUBE_CHANNEL',
      reason: 'Fail closed when audit client missing',
    })).toEqual({ ok: false, error: 'rejected', reason: 'invalid_request' });
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('closes Claude R2 LOW #1-#3 & #6 and ADS-04 Meta drilldown: evicts cache on replayed/pending, keeps cache on failed, blocks stale in-flight overview race, and parses Meta AdSets/Ads with thumbnail allowlist', async () => {
    const nowMs = Date.parse('2026-12-05T12:00:00.000Z');
    let nextExecResponse: { replayed: boolean; status: AdsCampaignActionAuditEntry['status']; newBudget: number } = {
      replayed: false,
      status: 'failed',
      newBudget: 600_000,
    };
    let failNextExec = false;
    let releaseSlowOverview: (() => void) | null = null;
    let slowNextOverview = false;
    let overviewBudget = 500_000;
    const confirmSpy = vi.fn(async () => true);
    const execSpy = vi.fn(async (_ws: string, req: Record<string, unknown>) => {
      if (failNextExec) {
        failNextExec = false;
        return { ok: false as const, error: 'unavailable' as const };
      }
      return {
        ok: true as const,
        value: {
          replayed: nextExecResponse.replayed,
          audit: {
            id: '77777777-7777-4777-8777-777777777701',
            workspaceId: WORKSPACE,
            actorUserId: 'u1',
            idempotencyKey: String(req.idempotencyKey),
            provider: 'facebook_ads' as const,
            accountId: ACCOUNT_ID,
            campaignId: '12345678',
            campaignName: 'Meta Camp',
            action: 'update_daily_budget' as const,
            status: nextExecResponse.status,
            previousValue: { dailyBudget: 500_000 },
            newValue: { dailyBudget: nextExecResponse.newBudget },
            currency: 'VND',
            reason: String(req.reason),
            failureReason: nextExecResponse.status === 'failed' ? 'provider_rejected' : null,
            revertsAuditId: null,
            createdAt: new Date(nowMs).toISOString(),
            completedAt: new Date(nowMs).toISOString(),
          },
        },
      };
    });

    const stubClient = {
      getStatus: vi.fn(),
      startMetaConnect: vi.fn(),
      completeMetaCallback: vi.fn(),
      saveMetaAccounts: vi.fn(),
      disconnectMetaAds: vi.fn(),
      getOverview: vi.fn(async () => {
        if (slowNextOverview) {
          await new Promise<void>((resolve) => { releaseSlowOverview = resolve; });
        }
        return {
          ok: true as const,
          value: {
            workspaceId: WORKSPACE,
            datePreset: 'last_7d' as const,
            platform: 'all' as const,
            accountId: null,
            pageId: null,
            reportingCurrency: 'VND',
            syncedAt: new Date(nowMs).toISOString(),
            cached: false,
            connectedProviders: ['facebook_ads' as const],
            blended: { spend: 500_000, impressions: 5_000, clicks: 100, reach: 4_000, ctr: 2, cpc: 5_000, cpm: 100_000, messagingConversations: 10, costPerMessagingConversation: 50_000, crmPhoneLeads: 0, costPerPhoneLead: null, phoneCaptureRate: null, crmDeposits: 0, costPerDeposit: null },
            channels: [],
            accounts: [{ id: ACCOUNT_ID, accountId: '123', provider: 'facebook_ads' as const, name: 'Meta', accountStatus: 1, currency: 'VND', amountSpent: 500_000, timezoneName: 'Asia/Ho_Chi_Minh', businessName: null, enabled: true, defaultPageId: null }],
            pages: [],
            campaigns: [{ id: '12345678', adAccountId: ACCOUNT_ID, adAccountName: 'Meta', provider: 'facebook_ads' as const, name: 'Meta Camp', status: 'ACTIVE', effectiveStatus: 'ACTIVE', objective: 'MESSAGES', dailyBudget: overviewBudget, lifetimeBudget: null, pageId: null, pageName: null, currency: 'VND', spend: 500_000, impressions: 5_000, clicks: 100, reach: 4_000, ctr: 2, cpc: 5_000, cpm: 100_000, frequency: 1.2, messagingConversations: 10, costPerMessagingConversation: 50_000, health: 'good' as const, healthReasons: [] }],
            daily: [],
          },
        };
      }),
      executeCampaignAction: execSpy,
      listCampaignActionAudits: vi.fn(async () => ({ ok: true as const, value: [] })),
    };

    const svc = new MarketingAdsService({
      client: stubClient as never,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      killSwitchOptions: { env: {}, probeFile: () => 'absent' },
      confirmMutation: confirmSpy,
      now: () => nowMs,
    });

    // Seed cache with 500_000
    expect((await svc.getOverview({ datePreset: 'last_7d' })).ok).toBe(true);

    // R2 LOW #2: failed audit preserves cached 500_000 (forged 900_000 is STILL rejected with stale_state!)
    nextExecResponse = { replayed: false, status: 'failed', newBudget: 600_000 };
    expect((await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-r2-failed-audit-0001',
      expectedCurrentDailyBudget: 500_000,
      nextDailyBudget: 600_000,
      reason: 'Failed mutation keeps cache',
    })).ok).toBe(true);
    expect(await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-r2-after-failed-0001',
      expectedCurrentDailyBudget: 900_000,
      nextDailyBudget: 950_000,
      reason: 'Forged budget after failed mutation',
    })).toEqual({ ok: false, error: 'rejected', reason: 'stale_state' });

    // R2 LOW #3: in-flight getOverview started BEFORE a succeeded mutation must NOT overwrite post-mutation 600_000!
    slowNextOverview = true;
    overviewBudget = 500_000;
    const inflightOverviewPromise = svc.getOverview({ datePreset: 'last_7d', refresh: true });
    // While overview is in-flight, mutation succeeds 500_000 -> 600_000
    nextExecResponse = { replayed: false, status: 'succeeded', newBudget: 600_000 };
    expect((await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-r2-inflight-mut-0001',
      expectedCurrentDailyBudget: 500_000,
      nextDailyBudget: 600_000,
      reason: 'Mutation during in-flight overview',
    })).ok).toBe(true);
    // Now release the stale in-flight overview returning 500_000
    releaseSlowOverview!();
    expect((await inflightOverviewPromise).ok).toBe(true);
    slowNextOverview = false;
    // Cache MUST still hold 600_000 (so claiming stale 500_000 is rejected!)
    expect(await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-r2-verify-seq-000001',
      expectedCurrentDailyBudget: 500_000,
      nextDailyBudget: 550_000,
      reason: 'Stale expectation after in-flight race',
    })).toEqual({ ok: false, error: 'rejected', reason: 'stale_state' });

    // R2 LOW #1: replayed=true drops cache entry instead of overwriting with old audit value
    nextExecResponse = { replayed: true, status: 'succeeded', newBudget: 400_000 };
    expect((await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-r2-replayed-key-0001',
      expectedCurrentDailyBudget: 600_000,
      nextDailyBudget: 650_000,
      reason: 'Replayed audit drops cache',
    })).ok).toBe(true);
    // Re-seed cache with 500_000 via live overview so the next pending test proves pending itself evicts (not replayed above)
    expect((await svc.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads' })).ok).toBe(true);
    nextExecResponse = { replayed: false, status: 'pending', newBudget: 600_000 };
    expect((await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-r2-pending-key-00001',
      expectedCurrentDailyBudget: 500_000,
      nextDailyBudget: 600_000,
      reason: 'Pending audit drops cache',
    })).ok).toBe(true);
    // Because pending evicted the 500_000 cache entry, a follow-up claiming 600_000 is NOT blocked as stale_state!
    nextExecResponse = { replayed: false, status: 'succeeded', newBudget: 650_000 };
    expect((await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-r2-after-pending-001',
      expectedCurrentDailyBudget: 600_000,
      nextDailyBudget: 650_000,
      reason: 'Follow-up after pending eviction',
    })).ok).toBe(true);

    // L5: Network failure (!res.ok) after mutation dispatch evicts campaignMetaCache so stale 500_000 is not trusted
    expect((await svc.getOverview({ datePreset: 'last_7d', platform: 'facebook_ads' })).ok).toBe(true);
    failNextExec = true;
    expect(await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-l5-netfail-key-00001',
      expectedCurrentDailyBudget: 500_000,
      nextDailyBudget: 600_000,
      reason: 'Timeout after dispatch',
    })).toEqual({ ok: false, error: 'unavailable' });
    // Cache was evicted on !res.ok, so a follow-up claiming 600_000 is NOT blocked by stale 500_000 cache!
    nextExecResponse = { replayed: false, status: 'succeeded', newBudget: 650_000 };
    expect((await svc.executeCampaignAction({
      provider: 'facebook_ads',
      accountId: ACCOUNT_ID,
      campaignId: '12345678',
      action: 'update_daily_budget',
      confirm: true,
      idempotencyKey: 'ads-l5-after-fail-000001',
      expectedCurrentDailyBudget: 600_000,
      nextDailyBudget: 650_000,
      reason: 'Post-timeout retry with live budget',
    })).ok).toBe(true);

    // ADS-04 Meta AdSets & Ads client parsing + strict thumbnail allowlist + service input validation
    const metaClient = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      {
        fetchImpl: vi.fn(async (url: string) => {
          if (url.includes('/meta/adsets?')) {
            return json({
              success: true,
              workspaceId: WORKSPACE,
              datePreset: 'last_7d',
              accountId: ACCOUNT_ID,
              campaignId: '12345678',
              reportingCurrency: 'VND',
              syncedAt: '2026-12-05T07:00:00.000Z',
              cached: false,
              summary: { totalCount: 1, activeCount: 1, spendingCount: 1, highFrequencyCount: 0, highCostCount: 0, totalSpendVnd: 500_000, totalMessagingConversations: 10 },
              rows: [{
                id: '2202000001',
                campaignId: '12345678',
                campaignName: 'Meta Camp',
                adAccountId: ACCOUNT_ID,
                adAccountName: 'Meta',
                name: 'Nhóm nữ 25-54',
                status: 'ACTIVE',
                effectiveStatus: 'ACTIVE',
                optimizationGoal: 'CONVERSATIONS',
                destinationType: 'MESSENGER',
                billingEvent: 'IMPRESSIONS',
                targetingSummary: 'VN · 25-54 · Nữ',
                pageId: PAGE_ID,
                dailyBudget: 500_000,
                lifetimeBudget: null,
                currency: 'VND',
                originalSpend: 500_000,
                spend: 500_000,
                impressions: 10_000,
                clicks: 250,
                reach: 6_000,
                ctr: 2.5,
                cpc: 2_000,
                cpm: 50_000,
                frequency: 1.67,
                messagingConversations: 10,
                costPerMessagingConversation: 50_000,
                health: 'good',
                healthReasons: [],
              }],
            });
          }
          if (url.includes('/meta/ads?')) {
            return json({
              success: true,
              workspaceId: WORKSPACE,
              datePreset: 'last_7d',
              accountId: ACCOUNT_ID,
              campaignId: '12345678',
              adSetId: '2202000001',
              reportingCurrency: 'VND',
              syncedAt: '2026-12-05T07:00:00.000Z',
              cached: false,
              summary: { totalCount: 2, activeCount: 1, spendingCount: 1, highFrequencyCount: 1, highCostCount: 0, totalSpendVnd: 500_000, totalMessagingConversations: 10 },
              rows: [
                {
                  id: '3202000001',
                  adSetId: '2202000001',
                  adSetName: 'Nhóm nữ 25-54',
                  campaignId: '12345678',
                  campaignName: 'Meta Camp',
                  adAccountId: ACCOUNT_ID,
                  adAccountName: 'Meta',
                  name: 'Video xưởng thật',
                  status: 'ACTIVE',
                  effectiveStatus: 'ACTIVE',
                  creativeId: '4202000001',
                  creativeTitle: 'Tiêu đề an toàn',
                  creativeBody: 'Gọi ngay hotline 0912345678 để nhận mẫu thử',
                  callToActionType: 'SEND_MESSAGE',
                  objectType: 'VIDEO',
                  thumbnailUrl: 'https://scontent.fsgn5-1.fna.fbcdn.net/v/thumb.jpg',
                  currency: 'VND',
                  originalSpend: 500_000,
                  spend: 500_000,
                  impressions: 10_000,
                  clicks: 250,
                  reach: 2_500,
                  ctr: 2.5,
                  cpc: 2_000,
                  cpm: 50_000,
                  frequency: 4.0,
                  messagingConversations: 10,
                  costPerMessagingConversation: 50_000,
                  health: 'high_frequency',
                  healthReasons: ['frequency_above_3_5'],
                },
                {
                  id: '3202000002',
                  adSetId: '2202000001',
                  adSetName: 'Nhóm nữ 25-54',
                  campaignId: '12345678',
                  campaignName: 'Meta Camp',
                  adAccountId: ACCOUNT_ID,
                  adAccountName: 'Meta',
                  name: 'Mẫu có URL lạ',
                  status: 'PAUSED',
                  effectiveStatus: 'PAUSED',
                  creativeId: null,
                  creativeTitle: null,
                  creativeBody: null,
                  callToActionType: null,
                  objectType: null,
                  thumbnailUrl: 'https://l.facebook.com/l.php?u=https://evil.com',
                  currency: 'VND',
                  originalSpend: 0,
                  spend: 0,
                  impressions: 0,
                  clicks: 0,
                  reach: 0,
                  ctr: 0,
                  cpc: 0,
                  cpm: 0,
                  frequency: 0,
                  messagingConversations: 0,
                  costPerMessagingConversation: null,
                  health: 'paused',
                  healthReasons: ['campaign_paused'],
                },
              ],
            });
          }
          return json({ success: false }, 404);
        }) as unknown as typeof fetch,
      },
    );

    const metaSvc = new MarketingAdsService({
      client: metaClient,
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'editor' }),
      currentIdentityId: () => 'u1',
    });

    expect(await metaSvc.getMetaAdSets({ campaignId: 'bad_id' })).toEqual({ ok: false, error: 'invalid_input' });
    expect(await metaSvc.getMetaAds({ adSetId: '../evil' })).toEqual({ ok: false, error: 'invalid_input' });

    const adSetsRes = await metaSvc.getMetaAdSets({ datePreset: 'last_7d', accountId: ACCOUNT_ID, campaignId: '12345678' });
    expect(adSetsRes.ok).toBe(true);
    if (adSetsRes.ok) {
      expect(adSetsRes.payload.rows).toHaveLength(1);
      expect(adSetsRes.payload.rows[0]?.targetingSummary).toBe('VN · 25-54 · Nữ');
    }

    const adsRes = await metaSvc.getMetaAds({ datePreset: 'last_7d', accountId: ACCOUNT_ID, campaignId: '12345678', adSetId: '2202000001' });
    expect(adsRes.ok).toBe(true);
    if (adsRes.ok) {
      expect(adsRes.payload.rows).toHaveLength(2);
      expect(adsRes.payload.rows[0]?.thumbnailUrl).toBe('https://scontent.fsgn5-1.fna.fbcdn.net/v/thumb.jpg');
      expect(adsRes.payload.rows[1]?.thumbnailUrl).toBeNull();
      // L3: Phone PII in creativeBody is redacted before renderer/AI prompt exposure
      expect(adsRes.payload.rows[0]?.creativeBody).not.toContain('0912345678');
    }

    // L4: Invalid filter field in response envelope is rejected as invalid_response (never coerced silently to null)
    const badFilterClient = new MarketingAdsClient(
      { getAccessToken: async () => TOKEN },
      {
        fetchImpl: vi.fn(async () => json({
          success: true,
          workspaceId: WORKSPACE,
          datePreset: 'last_7d',
          accountId: ACCOUNT_ID,
          campaignId: 'not-a-numeric-id',
          reportingCurrency: 'VND',
          syncedAt: '2026-12-05T07:00:00.000Z',
          cached: false,
          summary: { totalCount: 0, activeCount: 0, spendingCount: 0, highFrequencyCount: 0, highCostCount: 0, totalSpendVnd: 0, totalMessagingConversations: 0 },
          rows: [],
        })) as unknown as typeof fetch,
      },
    );
    expect(await badFilterClient.getMetaAdSets(WORKSPACE, { datePreset: 'last_7d', accountId: ACCOUNT_ID })).toEqual({
      ok: false,
      error: 'invalid-response',
    });
  });
});
