import { describe, expect, it, vi } from 'vitest';
import { MarketingAdsClient } from './marketing-ads-client';
import { MarketingAdsService } from './marketing-ads-service';
import { sanitizeOverviewForOptimizer } from './marketing-ads-optimizer-service';
import { diagnoseAdsSnapshot, getDefaultAdsOptimizerConfig } from '../../shared/marketing-ads-optimizer';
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

    // Undo with valid revertsAuditId UUID can restore >+30% back to original budget
    const undoRes = await ownerService.executeCampaignAction({
      ...validInput,
      idempotencyKey: 'ads-undo-0123456789abcdef',
      expectedCurrentDailyBudget: 500_000,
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

    const pauseOk = await ownerService.executeCampaignAction({
      provider: 'youtube_ads',
      accountId: 'gads_1317776474',
      campaignId: 'gads_2345678901',
      action: 'pause_campaign',
      confirm: true,
      idempotencyKey: 'ads-gads-pause-0123456789',
      reason: 'Tam dung Google\u202E camp',
      expectedCurrentStatus: 'ACTIVE',
    });
    expect(pauseOk.ok).toBe(true);
    if (pauseOk.ok) {
      expect(pauseOk.audit.reason).not.toContain('\u202E');
    }

    const tiktokOk = await ownerService.executeCampaignAction({
      provider: 'tiktok_ads',
      accountId: 'tt_7123456789',
      campaignId: 'tt_9876543210',
      action: 'enable_campaign',
      confirm: true,
      idempotencyKey: 'ads-tt-enable-0123456789',
      reason: 'Bat lai TikTok camp dat KPI',
      expectedCurrentStatus: 'PAUSED',
    });
    expect(tiktokOk.ok).toBe(true);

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
      idempotencyKey: 'ads-cap-exact-vnd-0123456',
      expectedCurrentDailyBudget: 1_000_000,
      nextDailyBudget: 1_300_000,
    })).ok).toBe(true);
    expect((await ownerService.executeCampaignAction({
      ...validInput,
      idempotencyKey: 'ads-cap-exact-usd-0123456',
      expectedCurrentDailyBudget: 10.00,
      nextDailyBudget: 13.00,
    })).ok).toBe(true);
    expect(await ownerService.executeCampaignAction({
      ...validInput,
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
});
