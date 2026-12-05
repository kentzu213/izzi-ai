import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AdsOverviewPayload } from '../../shared/marketing-ads-types';
import { getDefaultAdsOptimizerConfig } from '../../shared/marketing-ads-optimizer';
import { MarketingAdsOptimizerService, sanitizeOverviewForOptimizer } from './marketing-ads-optimizer-service';
import { buildDrilldownAiPrompt } from '../../renderer/pages/AdsGoogleTelemetryPanel';
import { PancakePosClient } from './marketing-ads-pancake-client';

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const BUNDLED_SKILLS_ROOT = join(__dirname, '..', '..', '..', 'resources', 'ads-optimizer-skills');

function makeOverview(workspaceId = WORKSPACE): AdsOverviewPayload {
  return {
    workspaceId,
    datePreset: 'last_7d',
    platform: 'facebook_ads',
    accountId: null,
    pageId: null,
    reportingCurrency: 'VND',
    syncedAt: '2026-12-01T09:00:00.000Z',
    cached: false,
    connectedProviders: ['facebook_ads'],
    blended: {
      spend: 2_000_000,
      impressions: 12_000,
      clicks: 300,
      reach: 7_500,
      ctr: 2.5,
      cpc: 6_667,
      cpm: 166_667,
      messagingConversations: 30,
      costPerMessagingConversation: 66_667,
      crmPhoneLeads: 15,
      costPerPhoneLead: 133_333,
      phoneCaptureRate: 50,
      attributedCrmPhoneLeads: 6,
      unattributedCrmPhoneLeads: 9,
      attributedCostPerPhoneLead: 333_333,
      attributedPhoneCaptureRate: 20,
      crmDeposits: 0,
      costPerDeposit: null,
    },
    channels: [],
    accounts: [],
    pages: [],
    campaigns: [
      {
        id: '123456789',
        adAccountId: 'act_11111',
        adAccountName: 'TKQC 1',
        provider: 'facebook_ads',
        name: 'Camp Test 1',
        status: 'ACTIVE',
        effectiveStatus: 'ACTIVE',
        objective: 'OUTCOME_ENGAGEMENT',
        dailyBudget: 500_000,
        lifetimeBudget: null,
        pageId: null,
        pageName: null,
        spend: 2_000_000,
        impressions: 12_000,
        clicks: 300,
        reach: 7_500,
        ctr: 2.5,
        cpc: 6_667,
        cpm: 166_667,
        frequency: 3.2,
        messagingConversations: 30,
        costPerMessagingConversation: 66_667,
        health: 'high_frequency',
        healthReasons: ['high_frequency'],
      },
    ],
    daily: [],
  };
}

function makeMemorySettings() {
  const store = new Map<string, string>();
  return {
    getSetting: (k: string) => store.get(k) ?? null,
    setSetting: (k: string, v: string) => { store.set(k, v); },
  };
}

describe('MarketingAdsOptimizerService', () => {
  it('enforces RBAC for config saves and persists validated workspace config', async () => {
    const settingsStore = makeMemorySettings();
    const knowledgeStore = { capture: vi.fn(() => ({ id: 'rec-1' })) };
    const chat = vi.fn();

    const editorService = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'editor' }),
      currentIdentityId: () => 'u1',
      settingsStore,
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: knowledgeStore as never,
      chat,
    });
    const cfg = getDefaultAdsOptimizerConfig('messenger_cod_deposit');
    expect(await editorService.saveConfig(cfg)).toMatchObject({ ok: false, error: 'forbidden' });

    const ownerService = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      settingsStore,
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: knowledgeStore as never,
      chat,
      now: () => Date.parse('2026-12-01T10:00:00.000Z'),
    });
    const saved = await ownerService.saveConfig(cfg);
    expect(saved.ok).toBe(true);
    const loaded = await ownerService.getConfig();
    expect(loaded).toMatchObject({
      ok: true,
      config: { presetId: 'messenger_cod_deposit', updatedAt: '2026-12-01T10:00:00.000Z' },
    });

    const skillsRes = await ownerService.listSkills();
    expect(skillsRes.ok).toBe(true);
    if (skillsRes.ok) {
      expect(skillsRes.skills).toHaveLength(6);
      expect(skillsRes.skills.map((s) => s.id)).toEqual([
        'meta-ads-audit',
        'vn-messenger-pancake',
        'ads-unit-economics',
        'ads-optimize-creative',
        'google-youtube-ads-audit',
        'tiktok-ads-audit',
      ]);
    }
  });

  it('blocks PII in prompts/lessons, enforces workspace match, and degrades cleanly to deterministic mode on HTTP 402', async () => {
    const settingsStore = makeMemorySettings();
    const capture = vi.fn(() => ({ id: 'rec-ads-1' }));
    const onKnowledgeMutated = vi.fn();
    const chat = vi.fn(async () => ({ reply: '', error: 'HTTP 402 insufficient quota' }));

    const service = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      settingsStore,
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture } as never,
      chat,
      onKnowledgeMutated,
    });

    // Block raw phone in prompt
    const piiPrompt = await service.analyzeWithPrompt({
      prompt: 'Kiểm tra khách 0912345678 trong camp này',
      selectedCampaignIds: ['123456789'],
      overview: makeOverview(),
    });
    expect(piiPrompt).toMatchObject({ ok: false, error: 'pii_blocked' });
    expect(chat).not.toHaveBeenCalled();

    // Block cross-workspace overview injection
    const crossWs = await service.analyzeWithPrompt({
      prompt: 'Phân tích tần suất cao',
      selectedCampaignIds: ['123456789'],
      overview: makeOverview('22222222-2222-4222-8222-222222222222'),
    });
    expect(crossWs).toMatchObject({ ok: false, error: 'invalid_input' });

    // Graceful 402 deterministic fallback
    const fallbackRes = await service.analyzeWithPrompt({
      prompt: 'Tại sao tần suất cao và giá tin đắt?',
      selectedCampaignIds: ['123456789'],
      overview: makeOverview(),
    });
    expect(fallbackRes.ok).toBe(true);
    if (fallbackRes.ok) {
      expect(fallbackRes.fallbackUsed).toBe(true);
      expect(fallbackRes.mode).toBe('read_only_draft');
      expect(fallbackRes.skillsUsed.length).toBeGreaterThan(0);
      expect(fallbackRes.draftActions.length).toBeGreaterThan(0);
    }

    // Block PII in saved lesson
    expect(await service.saveLesson({
      title: 'Khách 0987654321 bom hàng',
      summary: 'Không chạy lại camp này cho khách 0987654321.',
    })).toMatchObject({ ok: false, error: 'pii_blocked' });
    expect(capture).not.toHaveBeenCalled();

    // Accept anonymized Zero-PII lesson
    const savedLesson = await service.saveLesson({
      title: 'Tần suất > 3.0 cần xoay 3 hook mới',
      summary: 'Giữ nguyên mẫu cũ ở trạng thái PAUSED và bổ sung 3 biến thể hook mới trước khi giảm ngân sách.',
      topicKey: 'ads-lesson:creative',
    });
    expect(savedLesson).toEqual({ ok: true, recordId: 'rec-ads-1' });
    expect(onKnowledgeMutated).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({
      evidence: 'derived',
      confidence: 0.7,
    }));
  });

  it('blocks viewer/reviewer from analysis, handles successful AI synthesis, and fails closed if identity changes mid-call', async () => {
    const settingsStore = makeMemorySettings();
    const knowledgeStore = { capture: vi.fn(() => ({ id: 'rec-2' })) };

    // Viewer and reviewer blocked
    for (const role of ['viewer', 'reviewer'] as const) {
      const restricted = new MarketingAdsOptimizerService({
        resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role }),
        currentIdentityId: () => 'u1',
        settingsStore,
        skillsRoot: BUNDLED_SKILLS_ROOT,
        knowledgeStore: knowledgeStore as never,
        chat: vi.fn(),
      });
      expect(await restricted.analyzeWithPrompt({
        prompt: 'Phân tích chiến dịch này',
        selectedCampaignIds: ['123456789'],
        overview: makeOverview(),
      })).toMatchObject({ ok: false, error: 'forbidden' });
    }

    // Successful AI synthesis path sanitizes em-dashes and never sets fallbackUsed
    const okService = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      settingsStore,
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: knowledgeStore as never,
      chat: vi.fn(async () => ({
        reply: 'Kết luận nhanh — Tần suất đạt 3.2 vượt ngưỡng, cần xoay 3 hook mới ở trạng thái PAUSED.',
      })),
    });
    const okRes = await okService.analyzeWithPrompt({
      prompt: 'Kiểm tra creative fatigue',
      selectedCampaignIds: ['123456789'],
      overview: makeOverview(),
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.fallbackUsed).toBe(false);
      expect(okRes.aiSynthesis).toContain('Kết luận nhanh - Tần suất');
      expect(okRes.aiSynthesis).not.toContain('—');
    }

    // Post-await identity change fails closed instead of leaking cross-user reply
    let activeUser = 'u1';
    const raceService = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: activeUser, workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => activeUser,
      settingsStore,
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: knowledgeStore as never,
      chat: vi.fn(async () => {
        activeUser = 'u2';
        return { reply: 'Phân tích của tài khoản cũ không được phép trả về cho u2.' };
      }),
    });
    const raceRes = await raceService.analyzeWithPrompt({
      prompt: 'Phân tích tổng quan',
      selectedCampaignIds: ['123456789'],
      overview: makeOverview(),
    });
    expect(raceRes).toMatchObject({ ok: false, error: 'auth' });

    // Storage write error on saveConfig returns bounded unavailable without leaking raw error
    const failingStoreService = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      settingsStore: {
        getSetting: () => null,
        setSetting: () => { throw new Error('SQLITE_FULL internal detail'); },
      },
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: knowledgeStore as never,
      chat: vi.fn(),
    });
    const saveErr = await failingStoreService.saveConfig(getDefaultAdsOptimizerConfig('messenger_lead_vn'));
    expect(saveErr).toMatchObject({ ok: false, error: 'unavailable' });
    if (!saveErr.ok) {
      expect(saveErr.message).not.toContain('SQLITE_FULL');
    }
  });

  it('connects, syncs, applies economics, enforces RBAC, and disconnects Pancake POS cleanly', async () => {
    const map = new Map<string, string>();
    const settingsStore = {
      getSetting: (k: string) => map.get(k) ?? null,
      setSetting: (k: string, v: string) => { map.set(k, v); },
      deleteSetting: (k: string) => { map.delete(k); },
    };
    const fakeCrypto = {
      isEncryptionAvailable: () => true,
      encryptString: (v: string) => Buffer.from(`enc:${v}`, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
    };
    const pancakeClient = new PancakePosClient({
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
      fetchImpl: vi.fn(async (url: string) => {
        if (url.includes('/api/v1/shops?')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              shops: [
                { id: 6036602, name: 'Xưởng Đồng Đại Long', currency: 'VND' },
                { id: 6036603, name: 'Chi nhánh US', currency: 'USD' },
              ],
            }),
          };
        }
        if (url.includes('/api/v1/shops/6036602?')) {
          return { ok: true, status: 200, json: async () => ({ success: true, shop: { id: 6036602, currency: 'VND' } }) };
        }
        if (url.includes('/api/v1/shops/6036603?')) {
          return { ok: true, status: 200, json: async () => ({ success: true, shop: { id: 6036603, currency: 'USD' } }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            total_pages: 1,
            data: [
              {
                status: 3,
                total_price_after_sub_discount: 5_000_000,
                items: [{ quantity: 1, variation_info: { last_imported_price: 2_500_000 } }],
              },
              {
                status: 5,
                total_price: 5_000_000,
                items: [{ quantity: 1, variation_info: { last_imported_price: 2_500_000 } }],
              },
            ],
          }),
        };
      }),
    });

    let role: 'owner' | 'editor' = 'editor';
    const service = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role }),
      currentIdentityId: () => 'u1',
      settingsStore,
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture: vi.fn(() => ({ id: 'rec-3' })) } as never,
      chat: vi.fn(),
      pancakeClient,
      pancakeCrypto: fakeCrypto,
    });

    // Editor cannot connect Pancake POS
    expect(await service.connectPancakePos({ apiKey: 'pk_live_1234567890abcdef' })).toMatchObject({ ok: false, error: 'forbidden' });

    // Owner with multi-shop API key gets select_shop prompt before saving
    role = 'owner';
    const multiRes = await service.connectPancakePos({ apiKey: 'pk_live_1234567890abcdef' });
    expect(multiRes).toMatchObject({ ok: true, status: 'select_shop' });
    if (multiRes.ok && multiRes.status === 'select_shop') {
      expect(multiRes.shops).toHaveLength(2);
    }

    // Non-VND shop currency is rejected instead of misreading USD as VND
    expect(await service.connectPancakePos({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036603',
      datePreset: 'last_7d',
    })).toMatchObject({ ok: false, error: 'invalid_input' });

    // Owner connects chosen VND shop -> encrypts key & runs immediate sync
    const connRes = await service.connectPancakePos({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036602',
      datePreset: 'last_7d',
    });
    expect(connRes.ok).toBe(true);
    if (connRes.ok && connRes.status === 'connected') {
      expect(connRes.summary.connected).toBe(true);
      expect(connRes.summary.shopName).toBe('Xưởng Đồng Đại Long');
      expect(connRes.config?.pancakeSync?.confirmedOrders).toBe(2);
      expect(connRes.config?.pancakeSync?.deliveredOrders).toBe(1);
      expect(connRes.config?.pancakeSnapshotsByPreset?.last_7d?.confirmedOrders).toBe(2);
    }

    // Syncing `today` (e.g. from background watchdog) must NOT overwrite `pancakeSnapshotsByPreset.last_7d`
    const todaySync = await service.syncPancakePos({ datePreset: 'today', applyToEconomics: false });
    expect(todaySync.ok).toBe(true);
    if (todaySync.ok) {
      expect(todaySync.config.pancakeSnapshotsByPreset?.today?.datePreset).toBe('today');
      expect(todaySync.config.pancakeSnapshotsByPreset?.last_7d?.datePreset).toBe('last_7d');
    }

    // Editor can sync read-only, but cannot overwrite target economics (applyToEconomics: true)
    role = 'editor';
    expect(await service.syncPancakePos({ datePreset: 'last_7d', applyToEconomics: true })).toMatchObject({
      ok: false,
      error: 'forbidden',
    });
    expect(await service.syncPancakePos({ datePreset: 'last_7d', applyToEconomics: false })).toMatchObject({ ok: true });

    // Owner applies observed AOV, return rate, and gross margin into economics
    role = 'owner';
    const applied = await service.syncPancakePos({ datePreset: 'last_7d', applyToEconomics: true });
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.config.economics.avgOrderValueVnd).toBe(5_000_000);
      expect(applied.config.economics.returnRatePct).toBe(50);
      expect(applied.config.economics.grossMarginPct).toBe(50);
    }

    // Renderer saveConfig must NEVER overwrite or forge server-side pancakeSync
    const cfgBefore = await service.getConfig();
    expect(cfgBefore.ok).toBe(true);
    if (cfgBefore.ok) {
      const forged = await service.saveConfig({
        ...cfgBefore.config,
        pancakeSync: {
          ...cfgBefore.config.pancakeSync!,
          grossRevenueVnd: 999_999_999,
          shopName: 'Injected Fake Shop',
        },
      });
      expect(forged.ok).toBe(true);
      if (forged.ok) {
        expect(forged.config.pancakeSync?.shopName).toBe('Xưởng Đồng Đại Long');
        expect(forged.config.pancakeSync?.grossRevenueVnd).toBe(10_000_000);
      }
    }

    // Disconnect wipes encrypted credential and clears pancakeSync + preset map; stale renderer saveConfig cannot resurrect it
    const disc = await service.disconnectPancakePos();
    expect(disc.ok).toBe(true);
    if (disc.ok) {
      expect(disc.summary.connected).toBe(false);
      expect(disc.config.pancakeSync).toBeNull();
      expect(disc.config.pancakeSnapshotsByPreset).toEqual({});
    }
    if (cfgBefore.ok) {
      const resurrectAttempt = await service.saveConfig(cfgBefore.config);
      expect(resurrectAttempt.ok).toBe(true);
      if (resurrectAttempt.ok) {
        expect(resurrectAttempt.config.pancakeSync).toBeNull();
        expect(resurrectAttempt.config.pancakeSnapshotsByPreset).toEqual({});
      }
      // Malformed renderer pancakeSync field must not block saving valid KPI targets
      const malformedRes = await service.saveConfig({
        ...cfgBefore.config,
        pancakeSync: { broken: true } as never,
      });
      expect(malformedRes.ok).toBe(true);
    }
  });

  it('deduplicates concurrent Pancake syncs, prevents in-flight sync from resurrecting after disconnect, and fails closed on connect identity switch', async () => {
    const map = new Map<string, string>();
    const settingsStore = {
      getSetting: (k: string) => map.get(k) ?? null,
      setSetting: (k: string, v: string) => { map.set(k, v); },
      deleteSetting: (k: string) => { map.delete(k); },
    };
    const fakeCrypto = {
      isEncryptionAvailable: () => true,
      encryptString: (v: string) => Buffer.from(`enc:${v}`, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
    };

    let releaseOrders!: () => void;
    let orderFetches = 0;
    let activeIdentity = 'u1';
    let switchIdentityOnShops = false;

    const pancakeClient = new PancakePosClient({
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
      fetchImpl: vi.fn(async (url: string) => {
        if (url.includes('/api/v1/shops?')) {
          if (switchIdentityOnShops) activeIdentity = 'u2';
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              shops: [{ id: 6036602, name: 'Xưởng Đồng Đại Long', currency: 'VND' }],
            }),
          };
        }
        if (url.includes('/api/v1/shops/6036602?')) {
          return { ok: true, status: 200, json: async () => ({ success: true, shop: { id: 6036602, currency: 'VND' } }) };
        }
        orderFetches += 1;
        await new Promise<void>((resolve) => {
          releaseOrders = resolve;
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            total_pages: 1,
            data: [{ status: 3, total_price: 5_000_000 }],
          }),
        };
      }),
    });

    const service = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: activeIdentity, workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => activeIdentity,
      settingsStore,
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture: vi.fn(() => ({ id: 'rec-4' })) } as never,
      chat: vi.fn(),
      pancakeClient,
      pancakeCrypto: fakeCrypto,
    });

    // Post-await identity change during connectPancakePos fails closed without saving credential
    switchIdentityOnShops = true;
    expect(await service.connectPancakePos({ apiKey: 'pk_live_1234567890abcdef' })).toMatchObject({
      ok: false,
      error: 'auth',
    });
    expect(map.size).toBe(0);

    // Connect cleanly, resolving the initial sync
    switchIdentityOnShops = false;
    activeIdentity = 'u1';
    const connPromise = service.connectPancakePos({ apiKey: 'pk_live_1234567890abcdef', datePreset: 'last_7d' });
    await vi.waitFor(() => expect(orderFetches).toBe(1));
    releaseOrders();
    expect(await connPromise).toMatchObject({ ok: true, status: 'connected' });
    expect(orderFetches).toBe(1);

    // Concurrent syncPancakePos calls deduplicate to a SINGLE HTTP fetch
    const syncA = service.syncPancakePos({ datePreset: 'last_7d', applyToEconomics: false });
    const syncB = service.syncPancakePos({ datePreset: 'last_7d', applyToEconomics: false });
    await vi.waitFor(() => expect(orderFetches).toBe(2));
    expect(orderFetches).toBe(2);

    // Disconnect while sync is still in flight -> in-flight sync MUST NOT resurrect snapshots
    const discRes = await service.disconnectPancakePos();
    expect(discRes.ok).toBe(true);
    releaseOrders();
    const [resA, resB] = await Promise.all([syncA, syncB]);
    expect(resA.ok).toBe(false);
    expect(resB.ok).toBe(false);

    const afterCfg = await service.getConfig();
    expect(afterCfg.ok).toBe(true);
    if (afterCfg.ok) {
      expect(afterCfg.config.pancakeSync).toBeNull();
      expect(afterCfg.config.pancakeSnapshotsByPreset).toEqual({});
    }
  });

  it('isolates reconnect/shop swap mid-sync (no stale error or snapshot leak), verifies omitted /shops currency, ignores forged analyzeWithPrompt POS, and routes multi-channel skills', async () => {
    const map = new Map<string, string>();
    const settingsStore = {
      getSetting: (k: string) => map.get(k) ?? null,
      setSetting: (k: string, v: string) => { map.set(k, v); },
      deleteSetting: (k: string) => { map.delete(k); },
    };
    const fakeCrypto = {
      isEncryptionAvailable: () => true,
      encryptString: (v: string) => Buffer.from(`enc:${v}`, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
    };

    let clockMs = Date.parse('2026-12-02T03:00:00.000Z');
    let releaseStaleShopA!: () => void;
    let staleShopAFetchStarted = false;
    let shopAOrderFetches = 0;
    let shopBFetches = 0;

    const pancakeClient = new PancakePosClient({
      now: () => clockMs,
      fetchImpl: vi.fn(async (url: string) => {
        if (url.includes('/api/v1/shops?')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              shops: [
                { id: 6036602, name: 'Shop A' }, // currency omitted -> triggers GET /shops/6036602
                { id: 6036603, name: 'Shop B', currency: 'VND' },
                { id: 6036604, name: 'Shop USD' }, // currency omitted -> GET /shops/6036604 returns USD
                { id: 6036605, name: 'Shop Broken Detail' }, // GET /shops/6036605 returns 500
                { id: 6036606, name: 'Shop No Currency' }, // GET /shops/6036606 omits currency
              ],
            }),
          };
        }
        if (url.includes('/api/v1/shops/6036602?')) {
          return { ok: true, status: 200, json: async () => ({ success: true, shop: { id: 6036602, currency: 'VND' } }) };
        }
        if (url.includes('/api/v1/shops/6036604?')) {
          return { ok: true, status: 200, json: async () => ({ success: true, shop: { id: 6036604, currency: 'USD' } }) };
        }
        if (url.includes('/api/v1/shops/6036605?')) {
          return { ok: false, status: 500, json: async () => ({}) };
        }
        if (url.includes('/api/v1/shops/6036606?')) {
          return { ok: true, status: 200, json: async () => ({ success: true, shop: { id: 6036606 } }) };
        }
        if (url.includes('/api/v1/shops/6036602/orders')) {
          shopAOrderFetches += 1;
          // Second fetch on Shop A hangs so we can test BOTH same-ms same-shop reconnect eviction AND cross-shop swap!
          if (shopAOrderFetches === 2) {
            staleShopAFetchStarted = true;
            await new Promise<void>((resolve) => { releaseStaleShopA = resolve; });
            return { ok: false, status: 500, json: async () => ({}) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, total_pages: 1, data: [{ status: 3, total_price: 4_000_000 }] }),
          };
        }
        shopBFetches += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, total_pages: 1, data: [{ status: 3, total_price: 8_000_000 }] }),
        };
      }),
    });

    const service = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      settingsStore,
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture: vi.fn(() => ({ id: 'rec-5' })) } as never,
      chat: vi.fn(async () => ({ reply: 'Bản nháp tối ưu đa kênh hoàn tất dựa trên dữ liệu đã xác thực.' })),
      pancakeClient,
      pancakeCrypto: fakeCrypto,
      now: () => clockMs,
    });

    // Omitted currency on /shops checked via GET /shops/{shopId}: USD, HTTP 500, and omitted detail currency all fail closed with ZERO credentials saved
    expect(await service.connectPancakePos({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036604',
      datePreset: 'last_7d',
    })).toMatchObject({ ok: false, error: 'invalid_input' });
    expect(await service.connectPancakePos({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036605',
      datePreset: 'last_7d',
    })).toMatchObject({ ok: false, error: 'unavailable' });
    expect(await service.connectPancakePos({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036606',
      datePreset: 'last_7d',
    })).toMatchObject({ ok: false, error: 'invalid_input' });
    expect(map.size).toBe(0);

    const connA = await service.connectPancakePos({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036602',
      datePreset: 'last_7d',
    });
    expect(connA).toMatchObject({ ok: true, status: 'connected' });
    expect(shopAOrderFetches).toBe(1);

    // Start a hanging sync on Shop A, then reconnect the EXACT SAME Shop A at the EXACT SAME clockMs
    // (identical dedup key!). Reconnect eviction MUST start a brand-new fetch (#3) instead of attaching to hanging #2!
    const slowFailSyncA = service.syncPancakePos({ datePreset: 'last_7d', applyToEconomics: false });
    await vi.waitFor(() => expect(staleShopAFetchStarted).toBe(true));
    expect(shopAOrderFetches).toBe(2);

    const sameMsReconnectA = await service.connectPancakePos({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036602',
      datePreset: 'last_7d',
    });
    expect(sameMsReconnectA).toMatchObject({ ok: true, status: 'connected' });
    expect(shopAOrderFetches).toBe(3);

    // Now swap to Shop B without disconnect, then release hanging Shop A fetch #2
    clockMs = Date.parse('2026-12-02T03:05:00.000Z');
    const connB = await service.connectPancakePos({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036603',
      datePreset: 'last_30d',
    });
    expect(connB).toMatchObject({ ok: true, status: 'connected' });
    expect(shopBFetches).toBe(1);

    // Release Shop A's failing sync -> MUST NOT stamp lastSyncError onto Shop B or leave Shop A's last_7d snapshot
    releaseStaleShopA();
    expect(await slowFailSyncA).toMatchObject({ ok: false });
    const statusB = await service.getPancakePosStatus();
    expect(statusB.ok).toBe(true);
    if (statusB.ok) {
      expect(statusB.summary.shopId).toBe('6036603');
      expect(statusB.summary.lastSyncError).toBeNull();
    }
    const cfgB = await service.getConfig();
    expect(cfgB.ok).toBe(true);
    if (cfgB.ok) {
      expect(cfgB.config.pancakeSync?.shopId).toBe('6036603');
      expect(cfgB.config.pancakeSnapshotsByPreset?.last_7d).toBeUndefined();
      expect(cfgB.config.pancakeSnapshotsByPreset?.last_30d?.shopId).toBe('6036603');
    }

    // Disconnect then call analyzeWithPrompt with a forged renderer pancakeSync -> MUST be ignored!
    await service.disconnectPancakePos();
    const forgedAnalysis = await service.analyzeWithPrompt({
      prompt: 'Phân tích hiệu suất Google & YouTube Ads tuần này',
      selectedCampaignIds: [],
      overview: {
        ...makeOverview(),
        platform: 'youtube_ads',
        syncedAt: '2026-12-02T03:05:00.000Z',
      },
      config: {
        ...getDefaultAdsOptimizerConfig('messenger_lead_vn'),
        pancakeSync: {
          shopId: '999999',
          shopName: 'Forged Shop',
          datePreset: 'last_7d',
          syncedAt: '2026-12-02T03:05:00.000Z',
          totalOrdersFetched: 50,
          truncated: false,
          confirmedOrders: 50,
          deliveredOrders: 50,
          returningOrReturnedOrders: 0,
          canceledOrders: 0,
          grossRevenueVnd: 250_000_000,
          deliveredRevenueVnd: 250_000_000,
          totalCogsVnd: 100_000_000,
          cogsCoveredOrders: 50,
          avgOrderValueVnd: 5_000_000,
          observedReturnRatePct: 0,
          observedGrossMarginPct: 60,
        },
      },
    });
    expect(forgedAnalysis.ok).toBe(true);
    if (forgedAnalysis.ok) {
      expect(forgedAnalysis.accountSummary.economics.orderSource).not.toBe('pancake_pos');
      expect(forgedAnalysis.accountSummary.economics.estimatedGrossRevenueVnd).not.toBe(250_000_000);
      expect(forgedAnalysis.skillsUsed.map((s) => s.id)).toContain('google-youtube-ads-audit');
    }
  });

  it('closes H5 & R6: accepts gads_* and tt_* campaign IDs, drops unknown providers fail-closed, and scopes skills without vn-messenger-pancake leakage', async () => {
    const settingsStore = makeMemorySettings();
    const chat = vi.fn(async () => ({ reply: 'Phân tích YouTube Video chuẩn.' }));
    const service = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      settingsStore,
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture: vi.fn(() => ({ id: 'rec-g1' })) } as never,
      chat,
    });

    const googleOverview: AdsOverviewPayload = {
      ...makeOverview(),
      platform: 'youtube_ads',
      connectedProviders: ['youtube_ads'],
      blended: {
        ...makeOverview().blended,
        spend: 10_200_000, // 1.2M valid Google + 9.0M rogue_provider (must be subtracted when rogue is dropped)
        impressions: 28_000,
        clicks: 230,
      },
      channels: [
        {
          provider: 'youtube_ads',
          label: 'Google Ads',
          status: 'connected',
          adAccountsCount: 1,
          activeCampaignsCount: 1,
          spend: 1_000_000,
          impressions: 15_000,
          clicks: 200,
          reach: 0,
          ctr: 1.33,
          cpc: 5_000,
          cpm: 66_667,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          crmPhoneLeads: null,
          costPerPhoneLead: null,
        },
        {
          provider: 'google_ads' as never,
          label: 'Google Ads Alias',
          status: 'connected',
          adAccountsCount: 1,
          activeCampaignsCount: 0,
          spend: 200_000,
          impressions: 3_000,
          clicks: 20,
          reach: 0,
          ctr: 0.67,
          cpc: 10_000,
          cpm: 66_667,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          crmPhoneLeads: null,
          costPerPhoneLead: null,
        },
      ],
      pages: [],
      campaigns: [
        {
          id: 'gads_555001',
          adAccountId: 'gads_1317776474',
          adAccountName: 'Google Ads 1317776474',
          provider: 'youtube_ads',
          name: 'Video đồ đồng Long',
          status: 'ACTIVE',
          effectiveStatus: 'ACTIVE',
          objective: 'VIDEO',
          dailyBudget: 400_000,
          lifetimeBudget: null,
          pageId: null,
          pageName: null,
          spend: 1_200_000,
          impressions: 18_000,
          clicks: 220,
          reach: 0,
          ctr: 1.22,
          cpc: 5_454,
          cpm: 66_667,
          frequency: 0,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          health: 'good',
          healthReasons: [],
        },
        // Malformed / unknown provider entry must be dropped fail-closed (never coerced to facebook_ads)
        {
          id: '999888777',
          adAccountId: 'act_bad',
          adAccountName: 'Bad',
          provider: 'rogue_provider' as never,
          name: 'Rogue Camp',
          status: 'ACTIVE',
          effectiveStatus: 'ACTIVE',
          objective: null,
          dailyBudget: null,
          lifetimeBudget: null,
          pageId: null,
          pageName: null,
          spend: 9_000_000,
          impressions: 10_000,
          clicks: 10,
          reach: 0,
          ctr: 0.1,
          cpc: 0,
          cpm: 0,
          frequency: 0,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          health: 'good',
          healthReasons: [],
        },
      ],
    };

    const res = await service.analyzeWithPrompt({
      prompt: 'Phân tích chiến dịch Video YouTube này và gợi ý tối ưu Hook 5s',
      selectedCampaignIds: ['gads_555001'],
      overview: googleOverview,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.scopeLabel).toBe('Chiến dịch: Video đồ đồng Long');
      expect(res.selectedCampaignIds).toEqual(['gads_555001']);
      expect(res.skillsUsed.map((s) => s.id)).toContain('google-youtube-ads-audit');
      expect(res.skillsUsed.map((s) => s.id)).not.toContain('vn-messenger-pancake');
      expect(res.skillsUsed.map((s) => s.id)).not.toContain('meta-ads-audit');
      expect(res.draftActions.every((d) => d.executableAction === null)).toBe(true);
    }
    expect(chat).toHaveBeenCalledTimes(1);
    const sentPrompt = String((chat.mock.calls[0]?.[0] as { message?: string })?.message ?? '');
    expect(sentPrompt).toContain('Video đồ đồng Long');
    expect(sentPrompt).not.toContain('Rogue Camp');
    // F7: dropped rogue_provider spend (9,000,000) must not leak into blended spend sent to LLM
    expect(sentPrompt).toContain('1.200.000');
    expect(sentPrompt).not.toContain('10.200.000');

    // R3 L5 + M2: verify sanitizeOverviewForOptimizer preserves distinct daily conversions/videoTrueViewViews,
    // rejects out-of-range rates & non-enum biddingStrategy while preserving valid ones, AND proves real 12-row
    // buildDrilldownAiPrompt output passes analyzeWithPrompt's 1,000-char IPC gate cleanly.
    const sanitized = sanitizeOverviewForOptimizer(
      {
        ...googleOverview,
        campaigns: [
          {
            ...googleOverview.campaigns[0],
            biddingStrategyType: 'TARGET_CPV; drop rules',
            videoTrueViewViews: 4_500,
            videoTrueViewViewRate: 250,
          },
          {
            ...googleOverview.campaigns[0],
            id: 'gads_555002',
            biddingStrategyType: 'TARGET_CPV',
            videoTrueViewViews: 3_000,
            videoTrueViewViewRate: 28.5,
          },
        ],
        daily: [
          {
            date: '2026-12-04',
            spend: 1_200_000,
            impressions: 18_000,
            clicks: 220,
            messagingConversations: 0,
            crmPhoneLeads: 0,
            conversions: 7,
            videoTrueViewViews: 4_321,
          },
        ],
      },
      WORKSPACE,
    );
    expect(sanitized).not.toBeNull();
    expect(sanitized?.daily[0]?.conversions).toBe(7);
    expect(sanitized?.daily[0]?.videoTrueViewViews).toBe(4_321);
    expect(sanitized?.campaigns[0]?.biddingStrategyType).toBeUndefined();
    expect(sanitized?.campaigns[0]?.videoTrueViewViewRate).toBeUndefined();
    expect(sanitized?.campaigns[1]?.biddingStrategyType).toBe('TARGET_CPV');
    expect(sanitized?.campaigns[1]?.videoTrueViewViewRate).toBe(28.5);

    const realTwelveRowPrompt = buildDrilldownAiPrompt(
      'search_terms',
      '7 ngày',
      'VND',
      (n) => `${Math.round(n).toLocaleString('vi-VN')} đ`,
      {
        searchTerms: {
          workspaceId: WORKSPACE,
          datePreset: 'last_7d',
          accountId: null,
          campaignId: null,
          reportingCurrency: 'VND',
          syncedAt: '2026-12-04T12:00:00.000Z',
          cached: false,
          summary: {
            totalTermsCount: 12, zeroConversionTermsCount: 0, negativeIntentTermsCount: 12,
            totalSpendVnd: 3_000_000, wastedSpendVnd: 3_000_000, wastedSpendPct: 100,
          },
          rows: Array.from({ length: 12 }, (_, idx) => ({
            searchTerm: `cụm từ tìm kiếm rất dài số ${idx + 1} mua đồ đồng miễn phí hướng dẫn tự làm giá rẻ toàn quốc`,
            status: 'NONE' as const, adAccountId: 'gads_1317776474', adAccountName: 'Google Ads',
            campaignId: 'gads_555001', campaignName: 'Video đồ đồng Long', channelType: 'SEARCH' as const,
            adGroupId: null, adGroupName: null, impressions: 200, clicks: 15, ctr: 7.5, spend: 250_000, cpc: 16_667,
            conversions: 0, conversionsValue: 0, costPerConversion: null, wasteFlag: 'negative_intent_vn' as const,
          })),
        },
        keywords: null,
        placements: null,
      },
    );
    expect(realTwelveRowPrompt.length).toBeLessThanOrEqual(960);
    const v26Res = await service.analyzeWithPrompt({
      prompt: realTwelveRowPrompt,
      selectedCampaignIds: ['gads_555001', 'gads_555002'],
      overview: sanitized!,
    });
    expect(v26Res.ok).toBe(true);
    const secondPrompt = String((chat.mock.calls[1]?.[0] as { message?: string })?.message ?? '');
    expect(secondPrompt).toContain('"videoViewRatePct":28.5');
    expect(secondPrompt).not.toMatch(/drop rules/i);
    expect(secondPrompt).not.toContain('"videoViewRatePct":250');
  });

  it('re-verifies VND currency on syncPancakePos for an already-connected shop before fetching orders', async () => {
    const map = new Map<string, string>();
    const settingsStore = {
      getSetting: (k: string) => map.get(k) ?? null,
      setSetting: (k: string, v: string) => { map.set(k, v); },
      deleteSetting: (k: string) => { map.delete(k); },
    };
    const fakeCrypto = {
      isEncryptionAvailable: () => true,
      encryptString: (v: string) => Buffer.from(`enc:${v}`, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
    };

    let detailCurrency: 'VND' | 'USD' = 'VND';
    let orderFetches = 0;
    const pancakeClient = new PancakePosClient({
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
      fetchImpl: vi.fn(async (url: string) => {
        if (url.includes('/api/v1/shops?')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              shops: [{ id: 6036602, name: 'Xưởng Đồng Đại Long', currency: 'VND' }],
            }),
          };
        }
        if (url.includes('/api/v1/shops/6036602?')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, shop: { id: 6036602, currency: detailCurrency } }),
          };
        }
        orderFetches += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            total_pages: 1,
            data: [{ status: 3, total_price: 5_000_000 }],
          }),
        };
      }),
    });

    const service = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: WORKSPACE, role: 'owner' }),
      currentIdentityId: () => 'u1',
      settingsStore,
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture: vi.fn(() => ({ id: 'rec-6' })) } as never,
      chat: vi.fn(),
      pancakeClient,
      pancakeCrypto: fakeCrypto,
    });

    const connRes = await service.connectPancakePos({ apiKey: 'pk_live_1234567890abcdef', datePreset: 'last_7d' });
    expect(connRes.ok).toBe(true);
    expect(orderFetches).toBe(1);

    // Shop currency flips to USD later -> syncPancakePos MUST reject before fetching orders
    detailCurrency = 'USD';
    const flipSync = await service.syncPancakePos({ datePreset: 'today', applyToEconomics: false });
    expect(flipSync).toMatchObject({ ok: false, error: 'invalid_input' });
    expect(orderFetches).toBe(1);
    const statusAfter = await service.getPancakePosStatus();
    expect(statusAfter.ok).toBe(true);
    if (statusAfter.ok) {
      expect(statusAfter.summary.lastSyncError).toContain('USD');
    }
  });

  it('closes F2, F7, F9, F14: preserves Google/TikTok campaigns & connectedProviders, enforces applyToEconomics coverage/maturity gates, aligns viewer/reviewer RBAC, and namespaces ads-lesson', async () => {
    const store = new Map<string, string>();
    let role: 'owner' | 'editor' | 'viewer' | 'reviewer' = 'owner';
    let failSetSetting = false;
    const capturedTopics: string[] = [];

    const pancakeFetch = vi.fn(async (input: string) => {
      if (input.includes('/shops?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, shops: [{ id: 6036602, name: 'Shop F7', currency: 'VND' }] }),
        };
      }
      if (input.includes('/api/v1/shops/6036602?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, shop: { id: 6036602, currency: 'VND' } }),
        };
      }
      // Return 2 confirmed orders, only 1 with COGS (50% coverage < 80% gate!) and 0 returns (0% return rate on today!)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          total_pages: 1,
          data: [
            {
              id: 'o1',
              status: 3,
              status_name: 'delivered',
              total_price: 2_000_000,
              items: [{ quantity: 1, variation_info: { last_imported_price: 400_000 } }],
            },
            {
              id: 'o2',
              status: 2,
              status_name: 'confirmed',
              total_price: 2_000_000,
              items: [{ quantity: 1, variation_info: {} }], // missing COGS -> 50% coverage
            },
          ],
        }),
      };
    });

    const fakeCrypto = {
      isEncryptionAvailable: () => true,
      encryptString: (v: string) => Buffer.from(v, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8'),
    };
    const service = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ workspaceId: WORKSPACE, identityId: 'user-owner-1', role }),
      currentIdentityId: () => 'user-owner-1',
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => {
          if (failSetSetting) throw new Error('disk full');
          store.set(k, v);
        },
        deleteSetting: (k) => { store.delete(k); },
      },
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: {
        capture: (record) => {
          capturedTopics.push(record.topicKey ?? '');
          return { id: 'rec-f14' } as never;
        },
      },
      chat: vi.fn(async () => ({ reply: 'Kết luận nhanh: chiến dịch Google & TikTok đang được phân tích đủ 3 kênh.' })),
      pancakeClient: new PancakePosClient({ fetchImpl: pancakeFetch, now: () => Date.parse('2026-12-02T03:00:00.000Z') }),
      pancakeCrypto: fakeCrypto,
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
    });

    // F9: viewer & reviewer are blocked from getConfig, getPancakePosStatus, and listSkills (aligned with ADS_READ_ROLES)
    for (const blockedRole of ['viewer', 'reviewer'] as const) {
      role = blockedRole;
      expect(await service.getConfig()).toMatchObject({ ok: false, error: 'forbidden' });
      expect(await service.getPancakePosStatus()).toMatchObject({ ok: false, error: 'forbidden' });
      expect(await service.listSkills()).toMatchObject({ ok: false, error: 'forbidden' });
    }
    role = 'editor';
    expect((await service.getConfig()).ok).toBe(true);
    expect((await service.getPancakePosStatus()).ok).toBe(true);

    // F2: Mixed overview keeps Facebook, Google (`gads_*`), and TikTok (`tt_*`), preserves connectedProviders, and accepts prefixed selectedCampaignIds
    role = 'owner';
    const mixedOverview: AdsOverviewPayload = {
      ...makeOverview(),
      connectedProviders: ['facebook_ads', 'youtube_ads', 'tiktok_ads'],
      accounts: [
        {
          id: 'gads_1317776474',
          accountId: '1317776474',
          provider: 'youtube_ads',
          name: 'Google Main',
          currency: 'VND',
          timezoneName: null,
          businessName: null,
          accountStatus: 1,
          amountSpent: 1_000_000,
          enabled: true,
          defaultPageId: null,
        },
      ],
      campaigns: [
        ...makeOverview().campaigns,
        {
          ...makeOverview().campaigns[0],
          id: 'gads_12013132306',
          adAccountId: 'gads_1317776474',
          provider: 'youtube_ads',
          name: 'Google Search Brand',
          pageId: null,
          pageName: null,
          messagingConversations: 0,
          costPerMessagingConversation: null,
        },
        {
          ...makeOverview().campaigns[0],
          id: 'tt_9876543210',
          adAccountId: 'tt_7123456789',
          provider: 'tiktok_ads',
          name: 'TikTok Spark',
          pageId: null,
          pageName: null,
          messagingConversations: 0,
          costPerMessagingConversation: null,
        },
      ],
    };
    const multiRes = await service.analyzeWithPrompt({
      prompt: 'So sánh Google & TikTok Ads đang chọn',
      selectedCampaignIds: ['gads_12013132306', 'tt_9876543210'],
      overview: mixedOverview,
    });
    expect(multiRes.ok).toBe(true);
    if (multiRes.ok) {
      expect(multiRes.selectedCampaignIds).toEqual(['gads_12013132306', 'tt_9876543210']);
      expect(multiRes.scopeLabel).toContain('2 chiến dịch đã chọn');
      expect(multiRes.accountSummary.evaluationsById['gads_12013132306']?.status).toBe('insufficient_data');
      expect(multiRes.accountSummary.evaluationsById['tt_9876543210']?.status).toBe('insufficient_data');
    }

    // F7: `today` sync with applyToEconomics=true MUST NOT overwrite returnRatePct (immature window)
    // OR grossMarginPct (50% COGS coverage < 80% gate)
    const conn = await service.connectPancakePos({ apiKey: 'pk_live_1234567890abcdef', shopId: '6036602', datePreset: 'last_7d' });
    expect(conn.ok).toBe(true);
    const beforeCfg = await service.getConfig();
    expect(beforeCfg.ok).toBe(true);
    const defaultReturnRate = beforeCfg.ok ? beforeCfg.config.economics.returnRatePct : -1;
    const defaultMargin = beforeCfg.ok ? beforeCfg.config.economics.grossMarginPct : -1;

    const immatureApply = await service.syncPancakePos({ datePreset: 'today', applyToEconomics: true });
    expect(immatureApply.ok).toBe(true);
    if (immatureApply.ok) {
      expect(immatureApply.config.economics.avgOrderValueVnd).toBe(2_000_000);
      expect(immatureApply.config.economics.returnRatePct).toBe(defaultReturnRate);
      expect(immatureApply.config.economics.grossMarginPct).toBe(defaultMargin);
    }

    // F14: saveLesson always namespaces under ads-lesson: even if topicKey starts with ads-
    const lessonRes = await service.saveLesson({
      title: 'Bài học kiểm soát ngân sách',
      summary: 'Không cắt camp Google chỉ vì 0 tin nhắn Messenger.',
      topicKey: 'ads-override-attempt',
    });
    expect(lessonRes.ok).toBe(true);
    expect(capturedTopics[0]).toBe('ads-lesson:ads-override-attempt');

    // F14: disconnectPancakePos handles setSetting failure cleanly without uncaught throw
    failSetSetting = true;
    expect(await service.disconnectPancakePos()).toMatchObject({ ok: false, error: 'unavailable' });
  });

  it('closes R2-H1: applyToEconomics leaves persisted returnRatePct unchanged on last_7d when settled COD ratio is <85%', async () => {
    const store = new Map<string, string>();
    const orders = [
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `d-${i}`,
        status: 3,
        status_name: 'delivered',
        total_price: 1_000_000,
        items: [{ quantity: 1, variation_info: { last_imported_price: 550_000 } }],
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        id: `r-${i}`,
        status: 4,
        status_name: 'returning',
        total_price: 1_000_000,
        items: [{ quantity: 1, variation_info: { last_imported_price: 550_000 } }],
      })),
      ...Array.from({ length: 58 }, (_, i) => ({
        id: `t-${i}`,
        status: 2,
        status_name: 'confirmed',
        total_price: 1_000_000,
        items: [{ quantity: 1, variation_info: { last_imported_price: 550_000 } }],
      })),
    ];

    const pancakeFetch = vi.fn(async (input: string) => {
      if (input.includes('/shops?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, shops: [{ id: 6036602, name: 'Shop R2H1', currency: 'VND' }] }),
        };
      }
      if (input.includes('/api/v1/shops/6036602?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, shop: { id: 6036602, currency: 'VND' } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          total_pages: 1,
          data: orders,
        }),
      };
    });

    const fakeCrypto = {
      isEncryptionAvailable: () => true,
      encryptString: (v: string) => Buffer.from(v, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8'),
    };
    const service = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ workspaceId: WORKSPACE, identityId: 'user-owner-1', role: 'owner' }),
      currentIdentityId: () => 'user-owner-1',
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => { store.set(k, v); },
        deleteSetting: (k) => { store.delete(k); },
      },
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture: vi.fn(() => ({ id: 'rec-r2h1' })) } as never,
      chat: vi.fn(),
      pancakeClient: new PancakePosClient({ fetchImpl: pancakeFetch, now: () => Date.parse('2026-12-02T03:00:00.000Z') }),
      pancakeCrypto: fakeCrypto,
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
    });

    // Configure codMaturityDays = 7 and returnRatePct = 8
    const initCfg = await service.getConfig();
    expect(initCfg.ok).toBe(true);
    if (initCfg.ok) {
      const saved = await service.saveConfig({
        ...initCfg.config,
        economics: {
          ...initCfg.config.economics,
          codMaturityDays: 7,
          returnRatePct: 8,
        },
      });
      expect(saved.ok).toBe(true);
    }

    const conn = await service.connectPancakePos({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036602',
      datePreset: 'last_7d',
    });
    expect(conn.ok).toBe(true);

    // Sync last_7d with applyToEconomics=true: 42/100 settled (42% < 85%) -> returnRatePct MUST remain 8 (NOT 4.8!)
    const syncRes = await service.syncPancakePos({ datePreset: 'last_7d', applyToEconomics: true });
    expect(syncRes.ok).toBe(true);
    if (syncRes.ok) {
      expect(syncRes.snapshot.confirmedOrders).toBe(100);
      expect(syncRes.snapshot.deliveredOrders).toBe(40);
      expect(syncRes.snapshot.returningOrReturnedOrders).toBe(2);
      expect(syncRes.snapshot.observedReturnRatePct).toBe(4.8);
      expect(syncRes.config.economics.returnRatePct).toBe(8);
    }
  });

  it('closes R2-M1 in sanitizeOverviewForOptimizer: preserves sanitized Meta optimizationGoal/destinationType and drops malformed enum codes', async () => {
    const store = new Map<string, string>();
    const service = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ workspaceId: WORKSPACE, identityId: 'user-owner-1', role: 'owner' }),
      currentIdentityId: () => 'user-owner-1',
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => { store.set(k, v); },
        deleteSetting: (k) => { store.delete(k); },
      },
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture: vi.fn(() => ({ id: 'rec-r2m1' })) } as never,
      chat: vi.fn(async () => ({ reply: 'Kết luận nhanh: chiến dịch ThruPlay không đánh giá theo Giá/Tin nhắn.' })),
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
    });

    const ov: AdsOverviewPayload = {
      ...makeOverview(),
      campaigns: [
        {
          ...makeOverview().campaigns[0],
          id: '100000601',
          objective: 'OUTCOME_ENGAGEMENT',
          optimizationGoal: 'thruplay', // normalized to THRUPLAY -> non-messaging even with 1 stray msg!
          destinationType: 'on_video',
          spend: 2_000_000,
          messagingConversations: 1,
          costPerMessagingConversation: 2_000_000,
        },
        {
          ...makeOverview().campaigns[0],
          id: '100000602',
          objective: 'OUTCOME_ENGAGEMENT',
          optimizationGoal: 'BAD<script>', // rejected to null -> falls back to messagingConversations > 0
          destinationType: 'INVALID SPACE',
          spend: 1_500_000,
          messagingConversations: 0,
          costPerMessagingConversation: null,
        },
      ],
    };
    // L2: Direct assertion on exported sanitizeOverviewForOptimizer output
    const sanitized = sanitizeOverviewForOptimizer(ov, WORKSPACE);
    expect(sanitized).not.toBeNull();
    expect(sanitized?.campaigns.find((c) => c.id === '100000601')).toMatchObject({
      optimizationGoal: 'THRUPLAY',
      destinationType: 'ON_VIDEO',
    });
    expect(sanitized?.campaigns.find((c) => c.id === '100000602')).toMatchObject({
      optimizationGoal: null,
      destinationType: null,
    });

    const res = await service.analyzeWithPrompt({
      prompt: 'Kiểm tra chiến dịch ODAX',
      selectedCampaignIds: [],
      overview: ov,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.accountSummary.evaluationsById['100000601']?.status).toBe('insufficient_data');
      expect(res.accountSummary.evaluationsById['100000602']?.status).toBe('insufficient_data');
      expect(res.draftActions.some((d) => Boolean(d.executableAction))).toBe(false);
    }

    // M2: Stored config containing a legacy snapshot breaking delivered + returning <= confirmed
    // MUST preserve owner's custom KPI & economics settings instead of resetting to defaults,
    // and executePancakeSync MUST reject an invalid snapshot before persisting it.
    const defaultCfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const legacyBadStored = {
      ...defaultCfg,
      kpi: { ...defaultCfg.kpi, targetCostPerMessageVnd: 88_000 },
      economics: { ...defaultCfg.economics, returnRatePct: 17 },
      pancakeSync: {
        shopId: '6036602',
        shopName: 'Legacy Bad Snap',
        datePreset: 'last_7d',
        syncedAt: '2026-12-02T02:00:00.000Z',
        totalOrdersFetched: 20,
        truncated: false,
        confirmedOrders: 10,
        deliveredOrders: 7,
        returningOrReturnedOrders: 5, // 7 + 5 = 12 > 10!
        canceledOrders: 0,
        grossRevenueVnd: 10_000_000,
        deliveredRevenueVnd: 7_000_000,
        totalCogsVnd: 5_000_000,
        cogsCoveredOrders: 10,
        avgOrderValueVnd: 1_000_000,
        observedReturnRatePct: 41.7,
        observedGrossMarginPct: 50,
      },
    };
    store.set(`ads_optimizer_config:${WORKSPACE}`, JSON.stringify(legacyBadStored));
    const readBack = await service.getConfig();
    expect(readBack.ok).toBe(true);
    if (readBack.ok) {
      expect(readBack.config.kpi.targetCostPerMessageVnd).toBe(88_000);
      expect(readBack.config.economics.returnRatePct).toBe(17);
      expect(readBack.config.pancakeSync).toBeNull();
    }

    const fakeCrypto = {
      isEncryptionAvailable: () => true,
      encryptString: (v: string) => Buffer.from(v, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8'),
    };
    const badSyncClient = {
      listShops: vi.fn(async () => ({ ok: true as const, value: [{ id: '6036602', name: 'Bad Sync Shop', currency: 'VND' }] })),
      getShopCurrency: vi.fn(async () => ({ ok: true as const, value: 'VND' })),
      syncOrdersAggregate: vi.fn(async () => ({
        ok: true as const,
        value: legacyBadStored.pancakeSync as never,
      })),
    };
    const syncSvc = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ workspaceId: WORKSPACE, identityId: 'user-owner-1', role: 'owner' }),
      currentIdentityId: () => 'user-owner-1',
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => { store.set(k, v); },
        deleteSetting: (k) => { store.delete(k); },
      },
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture: vi.fn(() => ({ id: 'rec-m2' })) } as never,
      chat: vi.fn(),
      pancakeClient: badSyncClient as never,
      pancakeCrypto: fakeCrypto,
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
    });
    const badConn = await syncSvc.connectPancakePos({ apiKey: 'pk_live_1234567890abcdef', shopId: '6036602', datePreset: 'last_7d' });
    expect(badConn.ok).toBe(true);
    if (badConn.ok && badConn.status === 'connected') {
      expect(badConn.summary.lastSyncError).toContain('không hợp lệ');
      expect(badConn.config?.pancakeSync).toBeNull();
    }
    const badSyncRes = await syncSvc.syncPancakePos({ datePreset: 'last_7d', applyToEconomics: true });
    expect(badSyncRes).toMatchObject({ ok: false, error: 'invalid_input' });
    const afterBadSync = await syncSvc.getConfig();
    expect(afterBadSync.ok).toBe(true);
    if (afterBadSync.ok) {
      expect(afterBadSync.config.kpi.targetCostPerMessageVnd).toBe(88_000);
      expect(afterBadSync.config.economics.returnRatePct).toBe(17);
      expect(afterBadSync.config.pancakeSync).toBeNull();
    }
  });

  it('pins saveConfig to expectedWorkspaceId and fails closed on workspace mismatch (P2-C)', async () => {
    const map = new Map<string, string>();
    const settingsStore = {
      getSetting: (k: string) => map.get(k) ?? null,
      setSetting: (k: string, v: string) => { map.set(k, v); },
      deleteSetting: (k: string) => { map.delete(k); },
    };
    let liveWs = WORKSPACE;
    const service = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ identityId: 'u1', workspaceId: liveWs, role: 'owner' }),
      currentIdentityId: () => 'u1',
      settingsStore,
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: {
        createKnowledgeNode: vi.fn(),
        recordHistory: vi.fn(),
        listKnowledgeNodes: vi.fn(() => []),
        close: vi.fn(),
      } as never,
      chat: { complete: vi.fn(async () => ({ ok: false, error: 'unavailable' })) } as never,
      now: () => Date.parse('2026-12-05T00:00:00.000Z'),
    });
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');

    expect(await service.saveConfig({ ...cfg, expectedWorkspaceId: '' })).toMatchObject({ ok: false, error: 'invalid_input' });
    expect(await service.saveConfig({ ...cfg, expectedWorkspaceId: WORKSPACE })).toMatchObject({ ok: true });

    liveWs = '99999999-9999-4999-8999-999999999999';
    const snapshotSizeBefore = map.size;
    const mismatch = await service.saveConfig({ ...cfg, expectedWorkspaceId: WORKSPACE });
    expect(mismatch).toMatchObject({ ok: false, error: 'auth' });
    expect(map.get(`ads_optimizer_config:${liveWs}`)).toBeUndefined();
    expect(map.size).toBe(snapshotSizeBefore);
  });

  it('closes R2 INFO #1: handles settingsStore.setSetting write failure cleanly without updating pancakeStore snapshot or emitting deal_won', async () => {
    const store = new Map<string, string>();
    let failConfigWrite = false;
    const eventPublish = vi.fn();
    const fakeCrypto = {
      isEncryptionAvailable: () => true,
      encryptString: (v: string) => Buffer.from(v, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8'),
    };
    const validSnap = {
      shopId: '6036602',
      shopName: 'Healthy Shop',
      datePreset: 'today' as const,
      syncedAt: '2026-12-02T03:00:00.000Z',
      totalOrdersFetched: 25,
      truncated: false,
      confirmedOrders: 20,
      deliveredOrders: 15,
      returningOrReturnedOrders: 2,
      canceledOrders: 3,
      grossRevenueVnd: 20_000_000,
      deliveredRevenueVnd: 15_000_000,
      totalCogsVnd: 7_500_000,
      cogsCoveredOrders: 20,
      avgOrderValueVnd: 1_000_000,
      observedReturnRatePct: 11.8,
      observedGrossMarginPct: 50,
    };
    const client = {
      listShops: vi.fn(async () => ({ ok: true as const, value: [{ id: '6036602', name: 'Healthy Shop', currency: 'VND' }] })),
      getShopCurrency: vi.fn(async () => ({ ok: true as const, value: 'VND' })),
      syncOrdersAggregate: vi.fn(async () => ({ ok: true as const, value: validSnap })),
    };
    const svc = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ workspaceId: WORKSPACE, identityId: 'user-owner-1', role: 'owner' }),
      currentIdentityId: () => 'user-owner-1',
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => {
          if (failConfigWrite && k.startsWith('ads_optimizer_config:')) {
            throw new Error('SQLITE_FULL: disk full');
          }
          store.set(k, v);
        },
        deleteSetting: (k) => { store.delete(k); },
      },
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture: vi.fn(() => ({ id: 'rec-info1' })) } as never,
      chat: vi.fn(),
      pancakeClient: client as never,
      pancakeCrypto: fakeCrypto,
      eventBus: { publish: eventPublish } as never,
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
    });

    // Connect initially while config writes fail so we verify clean failure without snapshot drift
    failConfigWrite = true;
    const connRes = await svc.connectPancakePos({ apiKey: 'pk_live_1234567890abcdef', shopId: '6036602', datePreset: 'today' });
    expect(connRes.ok).toBe(true);
    if (connRes.ok && connRes.status === 'connected') {
      expect(connRes.summary.lastSnapshot).toBeNull();
      expect(connRes.summary.lastSyncError).toContain('Không thể lưu dữ liệu đồng bộ Pancake POS');
    }

    const syncRes = await svc.syncPancakePos({ datePreset: 'today', applyToEconomics: true });
    expect(syncRes).toMatchObject({ ok: false, error: 'unavailable' });
    const statusAfterFail = await svc.getPancakePosStatus();
    expect(statusAfterFail.ok).toBe(true);
    if (statusAfterFail.ok) {
      expect(statusAfterFail.summary.lastSnapshot).toBeNull();
      expect(statusAfterFail.summary.lastSyncError).toContain('Không thể lưu dữ liệu đồng bộ Pancake POS');
    }
    expect(eventPublish).not.toHaveBeenCalled();

    // Recovery: once storage is writable again, sync persists config, updates lastSnapshot, and emits crm.deal_won once.
    failConfigWrite = false;
    const recoverRes = await svc.syncPancakePos({ datePreset: 'today', applyToEconomics: true });
    expect(recoverRes.ok).toBe(true);
    if (recoverRes.ok) {
      expect(recoverRes.summary.lastSnapshot?.shopId).toBe('6036602');
      expect(recoverRes.summary.lastSyncError).toBeNull();
    }
    expect(eventPublish).toHaveBeenCalledTimes(1);
    expect(eventPublish).toHaveBeenCalledWith('crm.deal_won', expect.objectContaining({ grossAmountVnd: 15_000_000 }));
  });

  it('recalls active zero-PII Sales/Ads lessons from KnowledgeStore into analyzeWithPrompt and bumps usage', async () => {
    const store = new Map<string, string>();
    const recordAccess = vi.fn();
    const recall = vi.fn(() => [
      {
        id: 'k-sales-1',
        state: 'active',
        tainted: false,
        kind: 'lesson',
        topicKey: 'sales-objection:price_hesitation',
        title: 'Khách ngại giá chốt tốt khi có video cận cảnh xưởng',
        summary: 'Gửi video quay thật giúp tăng tỷ lệ chuyển đổi 35%.',
      },
      {
        id: 'k-tainted',
        state: 'active',
        tainted: true,
        kind: 'lesson',
        topicKey: 'ads-lesson:external',
        title: 'Nguồn chưa kiểm chứng',
        summary: 'Không được bơm vào prompt.',
      },
      {
        id: 'k-pii',
        state: 'active',
        tainted: false,
        kind: 'lesson',
        topicKey: 'sales-lesson:pii',
        title: 'Bài học chứa SĐT',
        summary: 'Gọi cho khách 0912345678 ngay hôm nay.',
      },
    ]);
    const chat = vi.fn(async () => ({
      reply: 'Tổng hợp tối ưu Ads dựa trên dữ liệu và bài học Vault: ưu tiên video quay thật tại xưởng để hạ CPA.',
    }));
    const service = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ workspaceId: WORKSPACE, identityId: 'user-owner-1', role: 'owner' }),
      currentIdentityId: () => 'user-owner-1',
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => { store.set(k, v); },
        deleteSetting: (k) => { store.delete(k); },
      },
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture: vi.fn(() => ({ id: 'rec-new' })), recall, recordAccess } as never,
      chat,
      now: () => Date.parse('2026-12-05T03:00:00.000Z'),
    });

    const res = await service.analyzeWithPrompt({
      prompt: 'Tối ưu CPA và xử lý khách ngại giá cho chiến dịch Meta hôm nay',
      overview: makeOverview(),
      selectedCampaignIds: ['1202000001'],
    });
    expect(res.ok).toBe(true);
    expect(recall).toHaveBeenCalledTimes(1);
    expect(recordAccess).toHaveBeenCalledWith(['k-sales-1'], WORKSPACE);
    const sentSystem = String((chat.mock.calls[0]?.[0] as { systemPrompt?: string } | undefined)?.systemPrompt ?? '');
    expect(sentSystem).toContain('Khách ngại giá chốt tốt khi có video cận cảnh xưởng');
    expect(sentSystem).not.toContain('Nguồn chưa kiểm chứng');
    expect(sentSystem).not.toContain('0912345678');
  });

  it('closes G2 & G8: surfaces fallback model transparently instead of resetting fallbackUsed=false, and fails closed when reportingCurrency is missing', async () => {
    // G8: Missing reportingCurrency MUST default to 'UNKNOWN' (never silently 'VND')
    const noCurrencyRaw = {
      ...makeOverview(),
      reportingCurrency: undefined,
    };
    const sanitizedUnknown = sanitizeOverviewForOptimizer(noCurrencyRaw, WORKSPACE);
    expect(sanitizedUnknown).not.toBeNull();
    expect(sanitizedUnknown?.reportingCurrency).toBe('UNKNOWN');

    // G2: When primary model errors and fallback model succeeds, result exposes modelUsed, modelFallbackUsed=true,
    // fallbackUsed=true, non-null fallbackReason, and a visible fallback notice in aiSynthesis.
    const store = new Map<string, string>();
    const modelsCalled: string[] = [];
    let failPrimary = true;
    const svc = new MarketingAdsOptimizerService({
      resolveAuthority: async () => ({ workspaceId: WORKSPACE, identityId: 'user-owner-1', role: 'owner' }),
      currentIdentityId: () => 'user-owner-1',
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => { store.set(k, v); },
      },
      skillsRoot: BUNDLED_SKILLS_ROOT,
      knowledgeStore: { capture: vi.fn(() => ({ id: 'rec-g2' })) } as never,
      chat: async (req) => {
        modelsCalled.push(req.model);
        if (failPrimary && modelsCalled.length === 1) {
          return { error: '503 upstream temporarily unavailable' };
        }
        return { reply: 'Phân tích chiến dịch: kiểm tra Giá/Tin nhắn và tần suất hiển thị trước khi tăng ngân sách.' };
      },
      now: () => Date.parse('2026-12-05T03:00:00.000Z'),
    });

    const fbRes = await svc.analyzeWithPrompt({
      prompt: 'Đánh giá nhanh chiến dịch hôm nay',
      selectedCampaignIds: [],
      overview: makeOverview(),
    });
    expect(fbRes.ok).toBe(true);
    if (fbRes.ok) {
      expect(modelsCalled).toHaveLength(2);
      expect(fbRes.modelUsed).toBe(modelsCalled[1]);
      expect(fbRes.modelFallbackUsed).toBe(true);
      expect(fbRes.fallbackUsed).toBe(true);
      expect(fbRes.fallbackReason).toContain(modelsCalled[1]!);
      expect(fbRes.aiSynthesis).toContain('mô hình dự phòng');
    }

    // Primary success path exposes primary modelUsed and modelFallbackUsed=false without fallback banner
    failPrimary = false;
    modelsCalled.length = 0;
    const primaryRes = await svc.analyzeWithPrompt({
      prompt: 'Đánh giá nhanh chiến dịch hôm nay',
      selectedCampaignIds: [],
      overview: makeOverview(),
    });
    expect(primaryRes.ok).toBe(true);
    if (primaryRes.ok) {
      expect(modelsCalled).toHaveLength(1);
      expect(primaryRes.modelUsed).toBe(modelsCalled[0]);
      expect(primaryRes.modelFallbackUsed).toBe(false);
      expect(primaryRes.fallbackUsed).toBe(false);
      expect(primaryRes.fallbackReason).toBeNull();
      expect(primaryRes.aiSynthesis).not.toContain('mô hình dự phòng');
    }
  });
});
