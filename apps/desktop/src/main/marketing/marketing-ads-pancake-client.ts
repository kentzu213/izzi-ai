/**
 * Main-process Read-Only Pancake POS Open API v1 client & OS-encrypted credential store.
 *
 * Security invariants (T3):
 * - Strictly READ-ONLY HTTP `GET` to pinned origin `https://pos.pages.fm/api/v1` (zero SSRF, zero mutations).
 * - `redirect: 'error'` and `credentials: 'omit'` prevent API key leakage across redirects/cookies.
 * - API key is encrypted at rest via Electron `safeStorage` (fail-closed if unavailable) and bound to `sha256(workspaceId)`.
 * - NEVER logs, stores, or returns `api_key`, request URLs, or customer PII (names, phones, addresses).
 * - Aggregates order counts, revenue, COGS, and return rates strictly inside main process before returning.
 *
 * @module main/marketing/marketing-ads-pancake-client
 */
import { createHash } from 'node:crypto';
import { safeStorage } from 'electron';
import type { AdsDatePreset } from '../../shared/marketing-ads-types';
import {
  validatePancakePosSnapshot,
  type AdsPancakePosConnectionSummary,
  type AdsPancakePosShopOption,
  type AdsPancakePosSnapshot,
} from '../../shared/marketing-ads-optimizer';

export const PANCAKE_POS_API_ORIGIN = 'https://pos.pages.fm';
export const PANCAKE_POS_API_ROOT = `${PANCAKE_POS_API_ORIGIN}/api/v1`;
export const PANCAKE_POS_TIMEOUT_MS = 15_000;
export const PANCAKE_POS_PAGE_SIZE = 100;
export const PANCAKE_POS_MAX_PAGES = 20;

const VN_OFFSET_MS = 7 * 60 * 60 * 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const API_KEY_PATTERN = /^[A-Za-z0-9._~+=-]{10,256}$/;
const SHOP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const WORKSPACE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CRED_PREFIX = 'ads_pancake_pos_cred:v1';
const META_PREFIX = 'ads_pancake_pos_meta:v1';
const MAX_SHOPS = 50;
const MAX_ITEMS_PER_ORDER = 100;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

export interface PancakeSettingsStore {
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
  deleteSetting(key: string): void;
}

export interface PancakeSafeStorage {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
  getSelectedStorageBackend?: () => string;
}

export type PancakePosFetch = (
  input: string,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export type PancakePosClientErrorCode =
  | 'invalid_input'
  | 'auth'
  | 'not_found'
  | 'rate_limited'
  | 'unavailable'
  | 'invalid_response';

export type PancakePosClientResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: PancakePosClientErrorCode; message: string };

interface EncryptedPancakeCredentialPayload {
  version: 1;
  workspaceHash: string;
  apiKey: string;
  shopId: string;
  shopName: string;
  connectedAt: string;
}

interface StoredPancakePublicMeta {
  shopId: string;
  shopName: string;
  connectedAt: string;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  lastSnapshot: AdsPancakePosSnapshot | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function sanitizeLabel(value: unknown, fallback: string, maxLen = 120): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(UNSAFE_TEXT, ' ').trim().slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : fallback;
}

function positiveFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function hashWorkspaceId(workspaceId: string): string {
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
    throw new Error('Invalid workspace identifier.');
  }
  return createHash('sha256').update(workspaceId.toLowerCase(), 'utf8').digest('hex');
}

export function isValidPancakeApiKey(value: unknown): value is string {
  return typeof value === 'string' && API_KEY_PATTERN.test(value.trim());
}

export function isValidPancakeShopId(value: unknown): value is string {
  return typeof value === 'string' && SHOP_ID_PATTERN.test(value.trim());
}

/**
 * Computes UTC Unix second bounds (`startDateTime`, `endDateTime`) aligned to Asia/Ho_Chi_Minh (UTC+7)
 * for the requested Ads reporting `datePreset`.
 */
export function computeVietnamDatePresetUnixRange(
  datePreset: AdsDatePreset,
  nowMs: number = Date.now(),
): { startDateTime: number; endDateTime: number } {
  const vnNow = new Date(nowMs + VN_OFFSET_MS);
  const startOfTodayVnUtcMs =
    Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate()) - VN_OFFSET_MS;
  const endNowSec = Math.floor(nowMs / 1_000);

  switch (datePreset) {
    case 'today':
      return {
        startDateTime: Math.floor(startOfTodayVnUtcMs / 1_000),
        endDateTime: endNowSec,
      };
    case 'yesterday':
      return {
        startDateTime: Math.floor((startOfTodayVnUtcMs - DAY_MS) / 1_000),
        endDateTime: Math.floor((startOfTodayVnUtcMs - 1_000) / 1_000),
      };
    case 'last_7d':
      return {
        startDateTime: Math.floor((startOfTodayVnUtcMs - 6 * DAY_MS) / 1_000),
        endDateTime: endNowSec,
      };
    case 'last_14d':
      return {
        startDateTime: Math.floor((startOfTodayVnUtcMs - 13 * DAY_MS) / 1_000),
        endDateTime: endNowSec,
      };
    case 'last_30d':
      return {
        startDateTime: Math.floor((startOfTodayVnUtcMs - 29 * DAY_MS) / 1_000),
        endDateTime: endNowSec,
      };
    case 'this_month': {
      const startOfMonthVnUtcMs =
        Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), 1) - VN_OFFSET_MS;
      return {
        startDateTime: Math.floor(startOfMonthVnUtcMs / 1_000),
        endDateTime: endNowSec,
      };
    }
    case 'last_90d':
      return {
        startDateTime: Math.floor((startOfTodayVnUtcMs - 89 * DAY_MS) / 1_000),
        endDateTime: endNowSec,
      };
  }
}

export type PancakeOrderBucket =
  | 'deleted'
  | 'canceled'
  | 'pending'
  | 'returned'
  | 'delivered'
  | 'confirmed'
  | 'unknown';

const CONFIRMED_STATUS_CODES = new Set([1, 2, 8, 9, 12, 13, 20]);
const CONFIRMED_STATUS_NAMES = new Set([
  'submitted',
  'confirmed',
  'shipped',
  'shipping',
  'packing',
  'pending_shipment',
  'wait_ship',
  'wait_print',
  'printed',
  'ordered',
]);
const PENDING_STATUS_CODES = new Set([0, 11, 17]);
const PENDING_STATUS_NAMES = new Set([
  'new',
  'wait_product',
  'waitting',
  'waiting_confirm',
  'wait_confirm',
]);

/**
 * Explicit allowlist classifier for Pancake POS order status codes/names.
 * Unconfirmed drafts (0=new, 11=wait_product, 17=waiting_confirm) and unknown status values
 * are excluded from confirmed revenue/orders so unverified orders never inflate AOV or MER.
 */
export function classifyPancakeOrderStatus(status: unknown, statusName: unknown): PancakeOrderBucket {
  const code = typeof status === 'number' && Number.isInteger(status)
    ? status
    : (typeof status === 'string' && /^-?\d+$/.test(status.trim()) ? Number(status.trim()) : null);
  const label = typeof statusName === 'string' ? statusName.trim().toLowerCase() : '';

  if (code === 7 || label === 'deleted') return 'deleted';
  if (code === 6 || label === 'canceled' || label === 'cancelled') return 'canceled';
  if (
    code === 4
    || code === 5
    || code === 15
    || label === 'returning'
    || label === 'returned'
    || label === 'part_returned'
  ) {
    return 'returned';
  }
  if (
    code === 3
    || code === 16
    || label === 'delivered'
    || label === 'received_money'
    || label === 'collected_money'
  ) {
    return 'delivered';
  }
  if ((code !== null && PENDING_STATUS_CODES.has(code)) || PENDING_STATUS_NAMES.has(label)) {
    return 'pending';
  }
  if ((code !== null && CONFIRMED_STATUS_CODES.has(code)) || CONFIRMED_STATUS_NAMES.has(label)) {
    return 'confirmed';
  }
  return 'unknown';
}

function extractOrderRevenueVnd(order: Record<string, unknown>): number {
  const afterDiscount = positiveFinite(order.total_price_after_sub_discount);
  if (afterDiscount !== null) return Math.round(afterDiscount);
  const totalPrice = positiveFinite(order.total_price);
  if (totalPrice !== null) return Math.round(totalPrice);
  const cod = positiveFinite(order.cod);
  if (cod !== null) return Math.round(cod);
  return 0;
}

interface OrderCogsResult {
  totalCogsVnd: number;
  /** True only when EVERY positive-quantity item in the order has a valid positive unit cost. */
  allItemsCosted: boolean;
}

function extractOrderCogsVnd(order: Record<string, unknown>): OrderCogsResult {
  if (!Array.isArray(order.items) || order.items.length === 0 || order.items.length > MAX_ITEMS_PER_ORDER) {
    return { totalCogsVnd: 0, allItemsCosted: false };
  }
  let total = 0;
  let positiveQtyItems = 0;
  let missingItemCost = false;
  for (const rawItem of order.items) {
    if (!isPlainRecord(rawItem)) {
      return { totalCogsVnd: 0, allItemsCosted: false };
    }
    // Fail closed on missing or non-numeric quantity so uncosted items with string/null quantity
    // are never silently skipped to inflate COGS coverage.
    if (typeof rawItem.quantity !== 'number' || !Number.isFinite(rawItem.quantity) || rawItem.quantity < 0) {
      return { totalCogsVnd: 0, allItemsCosted: false };
    }
    const rawQty = rawItem.quantity;
    if (rawQty === 0) continue;
    if (rawQty > 10_000) {
      return { totalCogsVnd: 0, allItemsCosted: false };
    }
    positiveQtyItems += 1;
    const variation = isPlainRecord(rawItem.variation_info) ? rawItem.variation_info : null;
    const unitCost =
      positiveFinite(variation?.last_imported_price)
      ?? positiveFinite(variation?.avg_imported_price)
      ?? positiveFinite(rawItem.last_imported_price)
      ?? positiveFinite(rawItem.cost_price)
      ?? 0;
    if (unitCost <= 0) {
      missingItemCost = true;
      continue;
    }
    total += rawQty * unitCost;
  }
  const rounded = Math.round(total);
  return {
    totalCogsVnd: rounded,
    allItemsCosted: positiveQtyItems > 0 && !missingItemCost && rounded > 0,
  };
}

function mapHttpError(status: number): { error: PancakePosClientErrorCode; message: string } {
  if (status === 401 || status === 403) {
    return { error: 'auth', message: 'API Key Pancake POS không hợp lệ hoặc đã hết hạn.' };
  }
  if (status === 404) {
    return { error: 'not_found', message: 'Không tìm thấy Shop ID tương ứng trên Pancake POS.' };
  }
  if (status === 429) {
    return { error: 'rate_limited', message: 'Pancake POS đang giới hạn tần suất gọi API. Vui lòng thử lại sau ít phút.' };
  }
  return { error: 'unavailable', message: `Máy chủ Pancake POS tạm trả mã lỗi HTTP ${status}.` };
}

export class PancakePosClient {
  private readonly fetchImpl: PancakePosFetch;
  private readonly timeoutMs: number;
  private readonly maxPages: number;
  private readonly now: () => number;

  constructor(options?: {
    fetchImpl?: PancakePosFetch;
    timeoutMs?: number;
    maxPages?: number;
    now?: () => number;
  }) {
    this.fetchImpl = options?.fetchImpl ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options?.timeoutMs ?? PANCAKE_POS_TIMEOUT_MS;
    this.maxPages = Math.min(PANCAKE_POS_MAX_PAGES, Math.max(1, options?.maxPages ?? PANCAKE_POS_MAX_PAGES));
    this.now = options?.now ?? (() => Date.now());
  }

  async listShops(rawApiKey: string): Promise<PancakePosClientResult<AdsPancakePosShopOption[]>> {
    const apiKey = rawApiKey.trim();
    if (!isValidPancakeApiKey(apiKey)) {
      return { ok: false, error: 'invalid_input', message: 'API Key Pancake POS không hợp lệ.' };
    }
    const res = await this.getJson('/shops', { api_key: apiKey });
    if (!res.ok) return res;
    const body = res.value;
    if (!isPlainRecord(body)) {
      return { ok: false, error: 'invalid_response', message: 'Phản hồi danh sách shop từ Pancake POS không đúng định dạng.' };
    }
    if (body.success === false) {
      return { ok: false, error: 'auth', message: 'API Key Pancake POS bị từ chối. Vui lòng kiểm tra lại.' };
    }
    const rawShops = Array.isArray(body.shops) ? body.shops : (Array.isArray(body.data) ? body.data : null);
    if (!rawShops) {
      return { ok: false, error: 'invalid_response', message: 'Không đọc được danh sách shop từ Pancake POS.' };
    }

    const shops: AdsPancakePosShopOption[] = [];
    for (const entry of rawShops.slice(0, MAX_SHOPS)) {
      if (!isPlainRecord(entry)) continue;
      const rawId = typeof entry.id === 'number' && Number.isSafeInteger(entry.id)
        ? String(entry.id)
        : (typeof entry.id === 'string' ? entry.id.trim() : '');
      if (!isValidPancakeShopId(rawId)) continue;
      const name = sanitizeLabel(entry.name, `Shop #${rawId}`);
      const rawCurrency = typeof entry.currency === 'string' && /^[A-Za-z]{3}$/.test(entry.currency.trim())
        ? entry.currency.trim().toUpperCase()
        : 'UNKNOWN';
      shops.push({ id: rawId, name, currency: rawCurrency });
    }
    return { ok: true, value: shops };
  }

  async getShopCurrency(rawApiKey: string, rawShopId: string): Promise<PancakePosClientResult<string | null>> {
    const apiKey = rawApiKey.trim();
    const shopId = rawShopId.trim();
    if (!isValidPancakeApiKey(apiKey) || !isValidPancakeShopId(shopId)) {
      return { ok: false, error: 'invalid_input', message: 'Thông tin shop Pancake POS không hợp lệ.' };
    }
    const res = await this.getJson(`/shops/${encodeURIComponent(shopId)}`, { api_key: apiKey });
    if (!res.ok) return res;
    const body = res.value;
    if (!isPlainRecord(body)) {
      return { ok: false, error: 'invalid_response', message: 'Phản hồi chi tiết shop từ Pancake POS không đúng định dạng.' };
    }
    if (body.success === false) {
      return { ok: false, error: 'auth', message: 'Pancake POS từ chối đọc thông tin tiền tệ của shop.' };
    }
    const container = isPlainRecord(body.shop)
      ? body.shop
      : (isPlainRecord(body.data) ? body.data : body);
    const rawCurrency = typeof container.currency === 'string' && /^[A-Za-z]{3}$/.test(container.currency.trim())
      ? container.currency.trim().toUpperCase()
      : null;
    return { ok: true, value: rawCurrency };
  }

  async syncOrdersAggregate(input: {
    apiKey: string;
    shopId: string;
    shopName: string;
    datePreset: AdsDatePreset;
  }): Promise<PancakePosClientResult<AdsPancakePosSnapshot>> {
    const apiKey = input.apiKey.trim();
    const shopId = input.shopId.trim();
    if (!isValidPancakeApiKey(apiKey) || !isValidPancakeShopId(shopId)) {
      return { ok: false, error: 'invalid_input', message: 'Thông tin kết nối Pancake POS không hợp lệ.' };
    }

    const nowMs = this.now();
    const { startDateTime, endDateTime } = computeVietnamDatePresetUnixRange(input.datePreset, nowMs);

    let totalOrdersFetched = 0;
    let truncated = false;
    let confirmedOrders = 0;
    let deliveredOrders = 0;
    let returningOrReturnedOrders = 0;
    let canceledOrders = 0;
    let grossRevenueVnd = 0;
    let deliveredRevenueVnd = 0;
    let totalCogsAccumulator = 0;
    let cogsCoveredRevenueVnd = 0;
    let cogsCoveredOrders = 0;

    for (let page = 1; page <= this.maxPages; page += 1) {
      const res = await this.getJson(`/shops/${encodeURIComponent(shopId)}/orders`, {
        api_key: apiKey,
        startDateTime: String(startDateTime),
        endDateTime: String(endDateTime),
        page_size: String(PANCAKE_POS_PAGE_SIZE),
        page_number: String(page),
      });
      if (!res.ok) return res;

      const body = res.value;
      if (!isPlainRecord(body)) {
        return { ok: false, error: 'invalid_response', message: 'Phản hồi đơn hàng từ Pancake POS không đúng định dạng.' };
      }
      if (body.success === false) {
        return { ok: false, error: 'auth', message: 'Pancake POS từ chối truy cập đơn hàng. Kiểm tra lại API Key hoặc Shop ID.' };
      }
      const rows = Array.isArray(body.data) ? body.data : null;
      if (!rows) {
        return { ok: false, error: 'invalid_response', message: 'Không đọc được mảng đơn hàng từ Pancake POS.' };
      }

      for (const rawOrder of rows) {
        if (!isPlainRecord(rawOrder)) continue;
        totalOrdersFetched += 1;
        // Zero-PII: only read numeric status, totals, and item import cost; never touch customer PII fields.
        const bucket = classifyPancakeOrderStatus(rawOrder.status, rawOrder.status_name);
        if (bucket === 'deleted' || bucket === 'pending' || bucket === 'unknown') continue;
        if (bucket === 'canceled') {
          canceledOrders += 1;
          continue;
        }
        const orderRev = extractOrderRevenueVnd(rawOrder);
        const orderCogs = extractOrderCogsVnd(rawOrder);
        confirmedOrders += 1;
        grossRevenueVnd += orderRev;
        if (orderCogs.allItemsCosted && orderCogs.totalCogsVnd > 0) {
          cogsCoveredOrders += 1;
          cogsCoveredRevenueVnd += orderRev;
          totalCogsAccumulator += orderCogs.totalCogsVnd;
        }
        if (bucket === 'delivered') {
          deliveredOrders += 1;
          deliveredRevenueVnd += orderRev;
        } else if (bucket === 'returned') {
          returningOrReturnedOrders += 1;
        }
      }

      const totalPages = typeof body.total_pages === 'number' && Number.isInteger(body.total_pages) && body.total_pages >= 0
        ? body.total_pages
        : null;
      const reachedEnd =
        rows.length < PANCAKE_POS_PAGE_SIZE
        || (totalPages !== null && page >= totalPages);
      if (reachedEnd) break;
      if (page === this.maxPages) {
        truncated = true;
      }
    }

    const avgOrderValueVnd = confirmedOrders > 0 && grossRevenueVnd > 0
      ? Math.round(grossRevenueVnd / confirmedOrders)
      : null;
    const maturedDenominator = deliveredOrders + returningOrReturnedOrders;
    const observedReturnRatePct = maturedDenominator > 0
      ? Number(((returningOrReturnedOrders / maturedDenominator) * 100).toFixed(1))
      : null;
    const totalCogsVnd = cogsCoveredOrders > 0 ? Math.round(totalCogsAccumulator) : null;
    // Divide total COGS strictly by the revenue of orders that have cost data so partial coverage
    // (e.g. 80% of orders with COGS) never inflates observed gross margin.
    const observedGrossMarginPct =
      totalCogsVnd !== null
      && confirmedOrders > 0
      && cogsCoveredOrders / confirmedOrders >= 0.8
      && cogsCoveredRevenueVnd > 0
        ? Number((Math.min(100, Math.max(-100, (1 - totalCogsVnd / cogsCoveredRevenueVnd) * 100))).toFixed(1))
        : null;

    return {
      ok: true,
      value: {
        shopId,
        shopName: sanitizeLabel(input.shopName, `Shop #${shopId}`),
        datePreset: input.datePreset,
        syncedAt: new Date(nowMs).toISOString(),
        totalOrdersFetched,
        truncated,
        confirmedOrders,
        deliveredOrders,
        returningOrReturnedOrders,
        canceledOrders,
        grossRevenueVnd: Math.round(grossRevenueVnd),
        deliveredRevenueVnd: Math.round(deliveredRevenueVnd),
        totalCogsVnd,
        cogsCoveredOrders,
        avgOrderValueVnd,
        observedReturnRatePct,
        observedGrossMarginPct,
      },
    };
  }

  private async getJson(
    path: string,
    query: Record<string, string>,
  ): Promise<PancakePosClientResult<unknown>> {
    const url = new URL(`${PANCAKE_POS_API_ROOT}${path}`);
    if (url.origin !== PANCAKE_POS_API_ORIGIN) {
      return { ok: false, error: 'invalid_input', message: 'Đích kết nối Pancake POS không hợp lệ.' };
    }
    for (const [k, v] of Object.entries(query)) {
      url.searchParams.set(k, v);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
        },
      });
      if (!response.ok) {
        return { ok: false, ...mapHttpError(response.status) };
      }
      try {
        const body = await response.json();
        return { ok: true, value: body };
      } catch {
        return { ok: false, error: 'invalid_response', message: 'Pancake POS trả dữ liệu JSON không hợp lệ.' };
      }
    } catch {
      // Never propagate raw fetch error text because Node fetch may include the URL with api_key.
      return { ok: false, error: 'unavailable', message: 'Không kết nối được máy chủ Pancake POS (pos.pages.fm).' };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * OS-encrypted (Electron `safeStorage`) Pancake POS credential store, strictly scoped per workspace.
 * Fails closed (`vaultState: 'locked'`) if OS encryption is unavailable; never persists plaintext API keys.
 */
export class PancakePosCredentialStore {
  private readonly crypto: PancakeSafeStorage;
  private readonly now: () => number;

  constructor(
    private readonly store: PancakeSettingsStore,
    options?: {
      crypto?: PancakeSafeStorage;
      now?: () => number;
    },
  ) {
    this.crypto = options?.crypto ?? safeStorage;
    this.now = options?.now ?? (() => Date.now());
  }

  getVaultState(): 'ready' | 'locked' {
    try {
      if (!this.crypto.isEncryptionAvailable()) return 'locked';
      if (typeof this.crypto.getSelectedStorageBackend === 'function') {
        const backend = this.crypto.getSelectedStorageBackend();
        if (backend === 'basic_text') return 'locked';
      }
      return 'ready';
    } catch {
      return 'locked';
    }
  }

  saveCredential(
    workspaceId: string,
    input: { apiKey: string; shopId: string; shopName: string },
  ): { ok: true } | { ok: false; message: string } {
    if (this.getVaultState() !== 'ready') {
      return { ok: false, message: 'Kho mã hóa hệ điều hành đang khóa nên không thể lưu API Key an toàn.' };
    }
    const apiKey = input.apiKey.trim();
    const shopId = input.shopId.trim();
    if (!isValidPancakeApiKey(apiKey) || !isValidPancakeShopId(shopId)) {
      return { ok: false, message: 'API Key hoặc Shop ID Pancake POS không hợp lệ.' };
    }
    const wsHash = hashWorkspaceId(workspaceId);
    const connectedAt = new Date(this.now()).toISOString();
    const shopName = sanitizeLabel(input.shopName, `Shop #${shopId}`);
    const payload: EncryptedPancakeCredentialPayload = {
      version: 1,
      workspaceHash: wsHash,
      apiKey,
      shopId,
      shopName,
      connectedAt,
    };
    const encrypted = this.crypto.encryptString(JSON.stringify(payload)).toString('base64');
    const meta: StoredPancakePublicMeta = {
      shopId,
      shopName,
      connectedAt,
      lastSyncedAt: null,
      lastSyncError: null,
      lastSnapshot: null,
    };
    this.store.setSetting(`${CRED_PREFIX}:${wsHash}`, encrypted);
    this.store.setSetting(`${META_PREFIX}:${wsHash}`, JSON.stringify(meta));
    return { ok: true };
  }

  readCredential(workspaceId: string): { apiKey: string; shopId: string; shopName: string; connectedAt: string } | null {
    if (this.getVaultState() !== 'ready') return null;
    let wsHash: string;
    try {
      wsHash = hashWorkspaceId(workspaceId);
    } catch {
      return null;
    }
    const raw = this.store.getSetting(`${CRED_PREFIX}:${wsHash}`);
    if (!raw) return null;
    try {
      const decrypted = this.crypto.decryptString(Buffer.from(raw, 'base64'));
      const parsed = JSON.parse(decrypted) as unknown;
      if (!isPlainRecord(parsed)) return null;
      if (parsed.version !== 1 || parsed.workspaceHash !== wsHash) return null;
      if (!isValidPancakeApiKey(parsed.apiKey) || !isValidPancakeShopId(parsed.shopId)) return null;
      return {
        apiKey: parsed.apiKey.trim(),
        shopId: parsed.shopId.trim(),
        shopName: sanitizeLabel(parsed.shopName, `Shop #${parsed.shopId}`),
        connectedAt: typeof parsed.connectedAt === 'string' ? parsed.connectedAt : '',
      };
    } catch {
      return null;
    }
  }

  updateSyncOutcome(
    workspaceId: string,
    outcome: { snapshot?: AdsPancakePosSnapshot; errorMessage?: string | null },
  ): void {
    const wsHash = hashWorkspaceId(workspaceId);
    const existing = this.readPublicMeta(wsHash);
    if (!existing) return;
    const next: StoredPancakePublicMeta = {
      ...existing,
      lastSyncedAt: outcome.snapshot ? outcome.snapshot.syncedAt : existing.lastSyncedAt,
      lastSyncError: outcome.errorMessage ?? null,
      lastSnapshot: outcome.snapshot ?? existing.lastSnapshot,
    };
    this.store.setSetting(`${META_PREFIX}:${wsHash}`, JSON.stringify(next));
  }

  clearCredential(workspaceId: string): void {
    const wsHash = hashWorkspaceId(workspaceId);
    this.store.deleteSetting(`${CRED_PREFIX}:${wsHash}`);
    this.store.deleteSetting(`${META_PREFIX}:${wsHash}`);
  }

  getSummary(workspaceId: string): AdsPancakePosConnectionSummary {
    const vaultState = this.getVaultState();
    let wsHash: string;
    try {
      wsHash = hashWorkspaceId(workspaceId);
    } catch {
      return {
        connected: false,
        vaultState,
        shopId: null,
        shopName: null,
        connectedAt: null,
        lastSyncedAt: null,
        lastSyncError: null,
        lastSnapshot: null,
      };
    }
    const hasCipher = Boolean(this.store.getSetting(`${CRED_PREFIX}:${wsHash}`));
    const meta = this.readPublicMeta(wsHash);
    if (!hasCipher || !meta) {
      return {
        connected: false,
        vaultState,
        shopId: null,
        shopName: null,
        connectedAt: null,
        lastSyncedAt: null,
        lastSyncError: null,
        lastSnapshot: null,
      };
    }
    return {
      connected: true,
      vaultState,
      shopId: meta.shopId,
      shopName: meta.shopName,
      connectedAt: meta.connectedAt,
      lastSyncedAt: meta.lastSyncedAt,
      lastSyncError: meta.lastSyncError,
      lastSnapshot: meta.lastSnapshot,
    };
  }

  private readPublicMeta(wsHash: string): StoredPancakePublicMeta | null {
    const raw = this.store.getSetting(`${META_PREFIX}:${wsHash}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainRecord(parsed)) return null;
      if (!isValidPancakeShopId(parsed.shopId)) return null;
      const connectedAt = typeof parsed.connectedAt === 'string' && parsed.connectedAt.length <= 64
        ? parsed.connectedAt
        : new Date(this.now()).toISOString();
      const snapshot = parsed.lastSnapshot ? validatePancakePosSnapshot(parsed.lastSnapshot) : null;
      return {
        shopId: parsed.shopId.trim(),
        shopName: sanitizeLabel(parsed.shopName, `Shop #${parsed.shopId}`),
        connectedAt,
        lastSyncedAt: typeof parsed.lastSyncedAt === 'string' && parsed.lastSyncedAt.length <= 64 ? parsed.lastSyncedAt : null,
        lastSyncError: typeof parsed.lastSyncError === 'string' ? parsed.lastSyncError.slice(0, 200) : null,
        lastSnapshot: snapshot,
      };
    } catch {
      return null;
    }
  }
}
