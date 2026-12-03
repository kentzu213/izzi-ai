import { describe, expect, it, vi } from 'vitest';
import { MarketingAdsClient } from './marketing-ads-client';
import { MarketingAdsService } from './marketing-ads-service';
import { MarketingAdsOAuthCoordinator } from './marketing-ads-oauth';
import { routeMarketingOAuthCallback } from '../customer-care/care-facebook-oauth';
import type { NativeMarketingTokenProvider } from './native-marketing-client';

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
});
