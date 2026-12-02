import { describe, expect, it, vi } from 'vitest';
import {
  classifyPancakeOrderStatus,
  computeVietnamDatePresetUnixRange,
  isValidPancakeApiKey,
  PANCAKE_POS_API_ORIGIN,
  PancakePosClient,
  PancakePosCredentialStore,
  type PancakeSafeStorage,
  type PancakeSettingsStore,
} from './marketing-ads-pancake-client';

function createMemorySettings(): PancakeSettingsStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getSetting: (k) => map.get(k) ?? null,
    setSetting: (k, v) => { map.set(k, v); },
    deleteSetting: (k) => { map.delete(k); },
  };
}

function createFakeSafeStorage(available = true): PancakeSafeStorage {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (v) => Buffer.from(`enc::${v}`, 'utf8'),
    decryptString: (b) => {
      const s = b.toString('utf8');
      if (!s.startsWith('enc::')) throw new Error('corrupt ciphertext');
      return s.slice(5);
    },
  };
}

describe('PancakePosClient & PancakePosCredentialStore (Phase 2 Read-Only)', () => {
  it('validates API key format strictly and computes Asia/Ho_Chi_Minh UTC+7 date windows', () => {
    expect(isValidPancakeApiKey('pk_live_1234567890abcdef')).toBe(true);
    expect(isValidPancakeApiKey('short')).toBe(false);
    expect(isValidPancakeApiKey('key_with?query=1&evil=true')).toBe(false);
    expect(isValidPancakeApiKey('key with spaces 12345')).toBe(false);

    // 2026-12-02 10:00:00+07:00 = 2026-12-02T03:00:00Z
    const nowMs = Date.parse('2026-12-02T03:00:00.000Z');
    const todayRange = computeVietnamDatePresetUnixRange('today', nowMs);
    // Start of 2026-12-02 in UTC+7 is 2026-12-01T17:00:00Z
    expect(todayRange.startDateTime).toBe(Math.floor(Date.parse('2026-12-01T17:00:00.000Z') / 1000));
    expect(todayRange.endDateTime).toBe(Math.floor(nowMs / 1000));

    const yesterdayRange = computeVietnamDatePresetUnixRange('yesterday', nowMs);
    expect(yesterdayRange.startDateTime).toBe(Math.floor(Date.parse('2026-11-30T17:00:00.000Z') / 1000));
    expect(yesterdayRange.endDateTime).toBe(Math.floor(Date.parse('2026-12-01T16:59:59.000Z') / 1000));
  });

  it('classifies Pancake POS status codes with an explicit allowlist excluding unconfirmed/unknown orders', () => {
    expect(classifyPancakeOrderStatus(7, 'deleted')).toBe('deleted');
    expect(classifyPancakeOrderStatus(6, 'canceled')).toBe('canceled');
    expect(classifyPancakeOrderStatus(4, 'returning')).toBe('returned');
    expect(classifyPancakeOrderStatus(5, 'returned')).toBe('returned');
    expect(classifyPancakeOrderStatus(15, 'part_returned')).toBe('returned');
    expect(classifyPancakeOrderStatus(3, 'delivered')).toBe('delivered');
    expect(classifyPancakeOrderStatus(16, '')).toBe('delivered');
    expect(classifyPancakeOrderStatus(1, 'submitted')).toBe('confirmed');
    expect(classifyPancakeOrderStatus(2, 'shipped')).toBe('confirmed');
    expect(classifyPancakeOrderStatus(undefined, 'received_money')).toBe('delivered');
    // Unconfirmed drafts and unrecognized codes must NEVER inflate confirmed orders or revenue
    expect(classifyPancakeOrderStatus(0, 'new')).toBe('pending');
    expect(classifyPancakeOrderStatus(17, 'waiting_confirm')).toBe('pending');
    expect(classifyPancakeOrderStatus(11, 'wait_product')).toBe('pending');
    expect(classifyPancakeOrderStatus(99, 'weird_custom')).toBe('unknown');
  });

  it('uses pinned HTTPS GET with redirect:error, strips all customer PII, aggregates orders & COGS, and never leaks api_key in errors', async () => {
    const secretKey = 'pk_super_secret_token_987654321';
    const seenRequests: Array<{ url: string; method?: string; redirect?: string; credentials?: string }> = [];

    const client = new PancakePosClient({
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
      fetchImpl: vi.fn(async (url: string, init?: RequestInit) => {
        seenRequests.push({
          url,
          method: init?.method,
          redirect: init?.redirect,
          credentials: init?.credentials,
        });
        if (url.includes('/api/v1/shops?')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              shops: [
                { id: 6036602, name: 'Xưởng Đồng Đại Long', currency: 'VND' },
              ],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            total_pages: 1,
            data: [
              // Delivered order with customer PII + item import price
              {
                status: 3,
                status_name: 'delivered',
                bill_full_name: 'Nguyen Van A',
                bill_phone_number: '0912345678',
                shipping_address: '123 Duong ABC, Ha Noi',
                total_price_after_sub_discount: 5_000_000,
                items: [{ quantity: 1, variation_info: { last_imported_price: 2_500_000 } }],
              },
              // Collected money (status 16)
              {
                status: 16,
                bill_phone_number: '0987654321',
                total_price: 4_000_000,
                items: [{ quantity: 2, variation_info: { avg_imported_price: 1_000_000 } }],
              },
              // Returned order (status 5)
              {
                status: 5,
                status_name: 'returned',
                total_price: 3_000_000,
                items: [{ quantity: 1, variation_info: { last_imported_price: 1_500_000 } }],
              },
              // Canceled (status 6)
              { status: 6, status_name: 'canceled', total_price: 2_000_000 },
              // Deleted (status 7)
              { status: 7, status_name: 'deleted', total_price: 1_000_000 },
              // New / unconfirmed (status 0) and awaiting confirmation (status 17) must be excluded from confirmed revenue
              { status: 0, status_name: 'new', total_price: 9_000_000 },
              { status: 17, status_name: 'waiting_confirm', total_price: 8_000_000 },
              // Unknown custom status must also be excluded
              { status: 99, status_name: 'custom_unknown', total_price: 7_000_000 },
            ],
          }),
        };
      }),
    });

    const shopsRes = await client.listShops(secretKey);
    expect(shopsRes).toEqual({
      ok: true,
      value: [{ id: '6036602', name: 'Xưởng Đồng Đại Long', currency: 'VND' }],
    });

    const syncRes = await client.syncOrdersAggregate({
      apiKey: secretKey,
      shopId: '6036602',
      shopName: 'Xưởng Đồng Đại Long',
      datePreset: 'last_7d',
    });
    expect(syncRes.ok).toBe(true);
    if (syncRes.ok) {
      expect(syncRes.value.confirmedOrders).toBe(3); // 2 delivered + 1 returned
      expect(syncRes.value.deliveredOrders).toBe(2);
      expect(syncRes.value.returningOrReturnedOrders).toBe(1);
      expect(syncRes.value.canceledOrders).toBe(1);
      expect(syncRes.value.grossRevenueVnd).toBe(12_000_000);
      expect(syncRes.value.deliveredRevenueVnd).toBe(9_000_000);
      expect(syncRes.value.avgOrderValueVnd).toBe(4_000_000);
      expect(syncRes.value.totalCogsVnd).toBe(6_000_000);
      expect(syncRes.value.cogsCoveredOrders).toBe(3);
      expect(syncRes.value.observedGrossMarginPct).toBe(50);
      expect(syncRes.value.observedReturnRatePct).toBe(33.3);
      expect(syncRes.value.truncated).toBe(false);
      // Zero PII anywhere in serialized snapshot
      const serialized = JSON.stringify(syncRes.value);
      expect(serialized).not.toContain('Nguyen Van A');
      expect(serialized).not.toContain('0912345678');
      expect(serialized).not.toContain('0987654321');
      expect(serialized).not.toContain(secretKey);
    }

    expect(seenRequests.every((r) => r.url.startsWith(`${PANCAKE_POS_API_ORIGIN}/api/v1/`))).toBe(true);
    expect(seenRequests.every((r) => r.method === 'GET' && r.redirect === 'error' && r.credentials === 'omit')).toBe(true);

    // Network failure containing the secret URL must NEVER leak the secret key in returned message.
    const failingClient = new PancakePosClient({
      fetchImpl: vi.fn(async (url: string) => {
        throw new Error(`ECONNRESET while fetching ${url}`);
      }),
    });
    const failRes = await failingClient.listShops(secretKey);
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.message).not.toContain(secretKey);
      expect(failRes.message).not.toContain('api_key');
    }
  });

  it('encrypts credentials per workspace via OS safeStorage and fails closed when vault is locked', () => {
    const wsA = '11111111-1111-4111-8111-111111111111';
    const wsB = '22222222-2222-4222-8222-222222222222';
    const settings = createMemorySettings();

    const lockedStore = new PancakePosCredentialStore(settings, { crypto: createFakeSafeStorage(false) });
    expect(lockedStore.getVaultState()).toBe('locked');
    expect(lockedStore.saveCredential(wsA, {
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036602',
      shopName: 'Xưởng Đồng',
    }).ok).toBe(false);
    expect(settings.map.size).toBe(0);

    // Linux basic_text fallback backend must also fail closed as locked
    const basicTextStore = new PancakePosCredentialStore(settings, {
      crypto: {
        ...createFakeSafeStorage(true),
        getSelectedStorageBackend: () => 'basic_text',
      },
    });
    expect(basicTextStore.getVaultState()).toBe('locked');

    const readyStore = new PancakePosCredentialStore(settings, {
      crypto: createFakeSafeStorage(true),
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
    });
    expect(readyStore.saveCredential(wsA, {
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036602',
      shopName: 'Xưởng Đồng',
    })).toEqual({ ok: true });

    // Stored ciphertext never contains plaintext secret
    const rawValues = Array.from(settings.map.values()).join('\n');
    expect(rawValues).not.toContain('pk_live_1234567890abcdef');

    // Tenant isolation: wsA reads its credential, wsB gets null
    expect(readyStore.readCredential(wsA)).toMatchObject({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036602',
      shopName: 'Xưởng Đồng',
    });
    expect(readyStore.readCredential(wsB)).toBeNull();
    expect(readyStore.getSummary(wsA).connected).toBe(true);
    expect(readyStore.getSummary(wsB).connected).toBe(false);

    readyStore.clearCredential(wsA);
    expect(readyStore.readCredential(wsA)).toBeNull();
    expect(readyStore.getSummary(wsA).connected).toBe(false);
  });

  it('computes observedGrossMarginPct strictly over COGS-covered revenue so 80% coverage does not inflate margin', async () => {
    const client = new PancakePosClient({
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
      fetchImpl: vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          total_pages: 1,
          data: [
            // 4 orders with exact 40% margin (5M rev, 3M COGS) + 1 order missing COGS (5M rev, 0 COGS) = 80% coverage
            { status: 3, total_price: 5_000_000, items: [{ quantity: 1, variation_info: { last_imported_price: 3_000_000 } }] },
            { status: 3, total_price: 5_000_000, items: [{ quantity: 1, variation_info: { last_imported_price: 3_000_000 } }] },
            { status: 3, total_price: 5_000_000, items: [{ quantity: 1, variation_info: { last_imported_price: 3_000_000 } }] },
            { status: 3, total_price: 5_000_000, items: [{ quantity: 1, variation_info: { last_imported_price: 3_000_000 } }] },
            { status: 3, total_price: 5_000_000, items: [{ quantity: 1, variation_info: {} }] },
          ],
        }),
      })),
    });

    const res = await client.syncOrdersAggregate({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036602',
      shopName: 'Xưởng Đồng Đại Long',
      datePreset: 'last_7d',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.cogsCoveredOrders).toBe(4);
      expect(res.value.confirmedOrders).toBe(5);
      // True margin on covered revenue is (20M - 12M) / 20M = 40.0%, NOT inflated 52.0%
      expect(res.value.observedGrossMarginPct).toBe(40);
    }
  });

  it('excludes partially costed multi-item orders from cogsCoveredOrders and resolves omitted currency via GET /shops/{shopId}', async () => {
    const seenUrls: string[] = [];
    const client = new PancakePosClient({
      now: () => Date.parse('2026-12-02T03:00:00.000Z'),
      fetchImpl: vi.fn(async (url: string) => {
        seenUrls.push(url);
        if (url.includes('/api/v1/shops?')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              shops: [{ id: 6036602, name: 'Xưởng Đồng Đại Long' }], // currency omitted on live /shops
            }),
          };
        }
        if (url.includes('/api/v1/shops/6036602?')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              shop: { id: 6036602, name: 'Xưởng Đồng Đại Long', currency: 'USD' },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            total_pages: 1,
            data: [
              // Fully costed order: 5M rev, 3M COGS (40% true margin)
              {
                status: 3,
                total_price: 5_000_000,
                items: [
                  { quantity: 1, variation_info: { last_imported_price: 2_000_000 } },
                  { quantity: 1, variation_info: { last_imported_price: 1_000_000 } },
                ],
              },
              // Partially costed multi-item order: item 1 has cost, item 2 missing cost -> MUST NOT count as COGS-covered
              {
                status: 3,
                total_price: 10_000_000,
                items: [
                  { quantity: 1, variation_info: { last_imported_price: 500_000 } },
                  { quantity: 2, variation_info: {} },
                ],
              },
              // Non-numeric string quantity on uncosted item -> MUST fail closed and NOT count as COGS-covered
              {
                status: 3,
                total_price: 6_000_000,
                items: [
                  { quantity: 1, variation_info: { last_imported_price: 2_000_000 } },
                  { quantity: '2' as unknown as number, variation_info: {} },
                ],
              },
              // Missing quantity field on uncosted item -> MUST also fail closed and NOT count as COGS-covered
              {
                status: 3,
                total_price: 7_000_000,
                items: [
                  { quantity: 1, variation_info: { last_imported_price: 2_000_000 } },
                  { variation_info: {} },
                ],
              },
            ],
          }),
        };
      }),
    });

    const shopsRes = await client.listShops('pk_live_1234567890abcdef');
    expect(shopsRes).toEqual({
      ok: true,
      value: [{ id: '6036602', name: 'Xưởng Đồng Đại Long', currency: 'UNKNOWN' }],
    });
    const detailCurrency = await client.getShopCurrency('pk_live_1234567890abcdef', '6036602');
    expect(detailCurrency).toEqual({ ok: true, value: 'USD' });

    const syncRes = await client.syncOrdersAggregate({
      apiKey: 'pk_live_1234567890abcdef',
      shopId: '6036602',
      shopName: 'Xưởng Đồng Đại Long',
      datePreset: 'last_7d',
    });
    expect(syncRes.ok).toBe(true);
    if (syncRes.ok) {
      expect(syncRes.value.confirmedOrders).toBe(4);
      expect(syncRes.value.cogsCoveredOrders).toBe(1); // Only the fully costed order counts
      expect(syncRes.value.totalCogsVnd).toBe(3_000_000);
      expect(syncRes.value.observedGrossMarginPct).toBeNull();
    }
    expect(seenUrls.some((u) => u.includes('/api/v1/shops/6036602?'))).toBe(true);
  });
});
