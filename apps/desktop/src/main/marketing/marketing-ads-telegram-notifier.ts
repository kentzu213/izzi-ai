/**
 * Main-process Ads Watchdog Telegram Alert Notifier (ADS-04).
 *
 * Security invariants:
 * - Bot token is encrypted strictly in Electron main process via `safeStorage` and partitioned
 *   by `sha256(identityId + '\0' + workspaceId)` in SQLite settings. Fails closed if OS encryption
 *   is unavailable.
 * - Bot token NEVER leaves main process and is NEVER logged or returned to renderer.
 * - Strict token & numeric chat ID regex validation (supports personal DM, group, and supergroup IDs).
 * - Endpoint hardcoded strictly to `https://api.telegram.org/bot<token>/<getMe|sendMessage>` with
 *   `redirect: 'manual'`, 10s timeout, and 64 KB response byte cap.
 * - Respects Operator Kill Switch (`readCustomerMarketingKillSwitch`) before every outbound send.
 * - Enforces 10-minute anti-spam cooldown per `(workspaceId, scheduleId)` on top of Watchdog's
 *   SHA-256 alert signature deduplication.
 * - All outbound alert copy is plain UTF-8 text (no HTML/Markdown parse_mode injection), stripped of
 *   control/bidi characters, and passed through `redactSensitiveText` (Zero-PII / Zero-Secret).
 *
 * @module main/marketing/marketing-ads-telegram-notifier
 */
import { createHash } from 'node:crypto';
import type {
  CustomerCareAuthority,
  CustomerCareAuthorityLookup,
  CustomerCareRole,
} from '../../shared/customer-care-types';
import type { AdsWatchRunRecord } from '../../shared/marketing-ads-optimizer';
import type {
  AdsWatchTelegramResult,
  AdsWatchTelegramStatus,
} from '../../shared/marketing-ads-types';
import { redactSensitiveText } from '../../shared/secret-pii-gate';
import {
  readCustomerMarketingKillSwitch,
  type CustomerMarketingKillSwitchOptions,
} from '../customer-marketing/customer-marketing-loop-guardrails';

export const ADS_TELEGRAM_BOT_TOKEN_PATTERN = /^[1-9][0-9]{5,15}:[A-Za-z0-9_-]{30,128}$/;
export const ADS_TELEGRAM_CHAT_ID_PATTERN = /^(?:-100[1-9][0-9]{5,19}|-[1-9][0-9]{4,18}|[1-9][0-9]{4,18})$/;
export const ADS_TELEGRAM_COOLDOWN_MS = 10 * 60_000;
const TELEGRAM_TIMEOUT_MS = 10_000;
const TELEGRAM_MAX_RESPONSE_BYTES = 64 * 1024;
const TELEGRAM_MAX_TEXT_LENGTH = 1_500;
const MAX_COOLDOWN_KEYS = 256;
const ZERO_WIDTH_CHARS = /[\u200b-\u200d\u2060]/g;
const UNSAFE_TEXT_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\u061c]/g;
const BOT_USERNAME_PATTERN = /^[A-Za-z0-9_]{3,64}$/;

const READ_ROLES: ReadonlySet<CustomerCareRole> = new Set(['owner', 'manager', 'editor']);
const MANAGE_ROLES: ReadonlySet<CustomerCareRole> = new Set(['owner', 'manager']);

export interface AdsTelegramSettingsStore {
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
  deleteSetting?(key: string): void;
}

export interface AdsTelegramCrypto {
  isEncryptionAvailable(): boolean;
  encryptString(plaintext: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?: () => string;
}

export interface AdsTelegramFetchResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type AdsTelegramFetch = (
  url: string,
  init: {
    method: 'POST';
    headers: { 'content-type': 'application/json' };
    body: string;
    redirect: 'manual';
    signal: AbortSignal;
  },
) => Promise<AdsTelegramFetchResponse>;

export interface AdsWatchTelegramNotifierOptions {
  resolveAuthority: () => Promise<CustomerCareAuthorityLookup>;
  currentIdentityId: () => string | null;
  settingsStore: AdsTelegramSettingsStore;
  crypto: AdsTelegramCrypto;
  fetcher?: AdsTelegramFetch;
  killSwitchOptions?: CustomerMarketingKillSwitchOptions;
  now?: () => number;
}

interface StoredTelegramConfig {
  version: 1;
  enabled: boolean;
  encryptedTokenBase64: string;
  chatId: string;
  botUsername: string | null;
  lastSentAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function storageKey(identityId: string, workspaceId: string): string {
  const digest = createHash('sha256').update(`${identityId}\0${workspaceId}`, 'utf8').digest('hex').slice(0, 32);
  return `ads_watch_telegram_cfg:v1:${digest}`;
}

export function maskTelegramChatId(chatId: string): string {
  const trimmed = chatId.trim();
  if (trimmed.length <= 4) return '****';
  if (trimmed.startsWith('-100') && trimmed.length > 8) {
    return `-100****${trimmed.slice(-4)}`;
  }
  const prefix = trimmed.startsWith('-') ? '-' : '';
  return `${prefix}****${trimmed.slice(-4)}`;
}

function sanitizeTelegramAlertText(raw: string): string {
  // LOW-2: Strip zero-width & control/bidi characters BEFORE redacting so obfuscated PII (e.g. "0912\u200b345678") is caught.
  const preCleaned = raw
    .replace(ZERO_WIDTH_CHARS, '')
    .replace(UNSAFE_TEXT_CHARS, ' ');
  const redacted = redactSensitiveText(preCleaned).text;
  const cleaned = redacted
    .replace(/\u2014/g, '-')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
  return [...cleaned].slice(0, TELEGRAM_MAX_TEXT_LENGTH).join('');
}

export function buildWatchdogTelegramAlertText(run: AdsWatchRunRecord): string {
  const lines: string[] = [
    `[Izzi Ads Watchdog] ${run.scheduleName}`,
    run.headline,
  ];
  if (run.redCampaignsCount > 0 || run.draftActionsCount > 0) {
    lines.push(
      `Camp Do: ${run.redCampaignsCount} | De xuat nhap: ${run.draftActionsCount} | SDT doi soat: ${run.phoneLeads}`,
    );
  }
  const top = Array.isArray(run.topAlerts) ? run.topAlerts.slice(0, 3) : [];
  for (const item of top) {
    const clean = item.trim();
    if (clean) lines.push(`- ${clean}`);
  }
  lines.push('Che do chi doc (khong tu dong sua chien dich). Mo Izzi AI -> Quang cao de duyet.');
  return sanitizeTelegramAlertText(lines.join('\n'));
}

function emptyStatus(): AdsWatchTelegramStatus {
  return {
    configured: false,
    enabled: false,
    chatIdMasked: null,
    botUsername: null,
    lastSentAt: null,
    lastError: null,
    updatedAt: null,
  };
}

function toPublicStatus(stored: StoredTelegramConfig | null): AdsWatchTelegramStatus {
  if (!stored) return emptyStatus();
  return {
    configured: true,
    enabled: stored.enabled,
    chatIdMasked: maskTelegramChatId(stored.chatId),
    botUsername: stored.botUsername,
    lastSentAt: stored.lastSentAt,
    lastError: stored.lastError,
    updatedAt: stored.updatedAt,
  };
}

function parseStoredConfig(raw: string | null): StoredTelegramConfig | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed) || parsed.version !== 1) return null;
    if (
      typeof parsed.enabled !== 'boolean'
      || typeof parsed.encryptedTokenBase64 !== 'string'
      || parsed.encryptedTokenBase64.length < 4
      || typeof parsed.chatId !== 'string'
      || !ADS_TELEGRAM_CHAT_ID_PATTERN.test(parsed.chatId)
      || typeof parsed.updatedAt !== 'string'
    ) {
      return null;
    }
    const rawUser = typeof parsed.botUsername === 'string' && parsed.botUsername.startsWith('@')
      && BOT_USERNAME_PATTERN.test(parsed.botUsername.slice(1))
      ? parsed.botUsername
      : null;
    return {
      version: 1,
      enabled: parsed.enabled,
      encryptedTokenBase64: parsed.encryptedTokenBase64,
      chatId: parsed.chatId,
      botUsername: rawUser,
      lastSentAt: typeof parsed.lastSentAt === 'string' ? parsed.lastSentAt : null,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError.slice(0, 200) : null,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

export class AdsWatchTelegramNotifier {
  private readonly fetcher: AdsTelegramFetch;
  private readonly cooldownByKey = new Map<string, number>();

  constructor(private readonly options: AdsWatchTelegramNotifierOptions) {
    this.fetcher = options.fetcher ?? (fetch as unknown as AdsTelegramFetch);
  }

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private async gate(
    roles: ReadonlySet<CustomerCareRole>,
  ): Promise<{ ok: true; authority: CustomerCareAuthority } | { ok: false; error: 'auth' | 'forbidden'; message: string }> {
    const currentId = this.options.currentIdentityId();
    if (!currentId) {
      return { ok: false, error: 'auth', message: 'Bạn cần đăng nhập Izzi AI để cấu hình cảnh báo Telegram.' };
    }
    const auth = await this.options.resolveAuthority().catch(() => 'unavailable' as const);
    if (!auth || auth === 'unavailable' || auth.identityId !== currentId) {
      return { ok: false, error: 'auth', message: 'Không xác minh được workspace hiện tại.' };
    }
    if (!roles.has(auth.role)) {
      return { ok: false, error: 'forbidden', message: 'Chỉ Quản trị viên (owner/manager) mới được cấu hình cảnh báo Telegram.' };
    }
    return { ok: true, authority: auth };
  }

  private async verifyAuthorityUnchanged(expected: CustomerCareAuthority): Promise<boolean> {
    const currentId = this.options.currentIdentityId();
    if (!currentId || currentId !== expected.identityId) return false;
    const after = await this.options.resolveAuthority().catch(() => 'unavailable' as const);
    return Boolean(
      after
      && after !== 'unavailable'
      && after.identityId === expected.identityId
      && after.workspaceId === expected.workspaceId,
    );
  }

  private readConfig(identityId: string, workspaceId: string): StoredTelegramConfig | null {
    try {
      return parseStoredConfig(this.options.settingsStore.getSetting(storageKey(identityId, workspaceId)));
    } catch {
      return null;
    }
  }

  private writeConfig(identityId: string, workspaceId: string, config: StoredTelegramConfig): boolean {
    try {
      this.options.settingsStore.setSetting(storageKey(identityId, workspaceId), JSON.stringify(config));
      return true;
    } catch {
      return false;
    }
  }

  private removeConfig(identityId: string, workspaceId: string): boolean {
    const key = storageKey(identityId, workspaceId);
    try {
      if (this.options.settingsStore.deleteSetting) {
        this.options.settingsStore.deleteSetting(key);
      } else {
        this.options.settingsStore.setSetting(key, '');
      }
      return true;
    } catch {
      return false;
    }
  }

  private hasSecureEncryption(): boolean {
    if (!this.options.crypto.isEncryptionAvailable()) return false;
    if (typeof this.options.crypto.getSelectedStorageBackend === 'function') {
      try {
        if (this.options.crypto.getSelectedStorageBackend() === 'basic_text') return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /**
   * M1 race guard: only persist post-send telemetry (`lastSentAt`/`lastError`) if the stored config
   * was NOT disconnected, disabled, rotated, or modified while the network call was in flight.
   */
  private patchConfigIfUnchanged(
    identityId: string,
    workspaceId: string,
    expected: StoredTelegramConfig,
    patch: { lastSentAt?: string | null; lastError: string | null; updatedAt: string },
  ): StoredTelegramConfig | null {
    const fresh = this.readConfig(identityId, workspaceId);
    if (
      !fresh
      || fresh.encryptedTokenBase64 !== expected.encryptedTokenBase64
      || fresh.chatId !== expected.chatId
      || fresh.enabled !== expected.enabled
      || fresh.updatedAt !== expected.updatedAt
    ) {
      return null;
    }
    const updated: StoredTelegramConfig = {
      ...fresh,
      lastSentAt: patch.lastSentAt !== undefined ? patch.lastSentAt : fresh.lastSentAt,
      lastError: patch.lastError,
      updatedAt: patch.updatedAt,
    };
    this.writeConfig(identityId, workspaceId, updated);
    return updated;
  }

  private decryptToken(stored: StoredTelegramConfig): string | null {
    if (!this.hasSecureEncryption()) return null;
    try {
      const token = this.options.crypto.decryptString(Buffer.from(stored.encryptedTokenBase64, 'base64')).trim();
      return ADS_TELEGRAM_BOT_TOKEN_PATTERN.test(token) ? token : null;
    } catch {
      return null;
    }
  }

  private async requestTelegram(
    token: string,
    method: 'getMe' | 'sendMessage',
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    if (!ADS_TELEGRAM_BOT_TOKEN_PATTERN.test(token)) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);
    try {
      const res = await this.fetcher(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: controller.signal,
      });
      if (!res.ok || res.status < 200 || res.status >= 300) return null;
      const contentLength = res.headers.get('content-length');
      if (contentLength !== null) {
        const parsedLen = Number(contentLength);
        if (!Number.isSafeInteger(parsedLen) || parsedLen < 0 || parsedLen > TELEGRAM_MAX_RESPONSE_BYTES) return null;
      }
      const rawText = await res.text();
      if (Buffer.byteLength(rawText, 'utf8') > TELEGRAM_MAX_RESPONSE_BYTES) return null;
      const parsed = JSON.parse(rawText) as unknown;
      if (!isPlainRecord(parsed) || parsed.ok !== true) return null;
      return parsed;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async getStatus(): Promise<AdsWatchTelegramResult> {
    const g = await this.gate(READ_ROLES);
    if (!g.ok) return g;
    const stored = this.readConfig(g.authority.identityId, g.authority.workspaceId);
    return { ok: true, status: toPublicStatus(stored) };
  }

  async saveConfig(input: unknown): Promise<AdsWatchTelegramResult> {
    const g = await this.gate(MANAGE_ROLES);
    if (!g.ok) return g;
    if (!isPlainRecord(input)) {
      return { ok: false, error: 'invalid_input', message: 'Dữ liệu cấu hình Telegram không hợp lệ.' };
    }
    const allowedKeys = new Set(['botToken', 'chatId', 'enabled']);
    for (const k of Object.keys(input)) {
      if (!allowedKeys.has(k)) {
        return { ok: false, error: 'invalid_input', message: 'Cấu hình Telegram chứa trường không được hỗ trợ.' };
      }
    }
    const existing = this.readConfig(g.authority.identityId, g.authority.workspaceId);
    const rawChatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
    if (!ADS_TELEGRAM_CHAT_ID_PATTERN.test(rawChatId)) {
      return {
        ok: false,
        error: 'invalid_input',
        message: 'Chat ID không hợp lệ. Nhập số ID người dùng (VD: 123456789) hoặc nhóm/kênh (VD: -1001234567890).',
      };
    }
    const rawToken = typeof input.botToken === 'string' ? input.botToken.trim() : '';
    const nextEnabled = typeof input.enabled === 'boolean' ? input.enabled : (existing?.enabled ?? true);

    let encryptedTokenBase64 = existing?.encryptedTokenBase64 ?? '';
    let botUsername = existing?.botUsername ?? null;

    if (rawToken.length > 0) {
      if (!ADS_TELEGRAM_BOT_TOKEN_PATTERN.test(rawToken)) {
        return {
          ok: false,
          error: 'invalid_input',
          message: 'Bot Token Telegram không đúng định dạng từ @BotFather.',
        };
      }
      if (!this.hasSecureEncryption()) {
        return {
          ok: false,
          error: 'unavailable',
          message: 'Không thể mã hóa an toàn Bot Token trên hệ điều hành hiện tại.',
        };
      }
      if (readCustomerMarketingKillSwitch(this.options.killSwitchOptions).engaged) {
        return {
          ok: false,
          error: 'kill_switch_engaged',
          message: 'Công tắc khẩn cấp đang bật nên hệ thống chặn xác thực kết nối Telegram ra ngoài.',
        };
      }
      // Verify bot token live with Telegram getMe before persisting
      const me = await this.requestTelegram(rawToken, 'getMe', {});
      if (!me || !isPlainRecord(me.result) || me.result.is_bot !== true) {
        return {
          ok: false,
          error: 'unavailable',
          message: 'Không xác thực được Bot Token với Telegram API. Vui lòng kiểm tra lại token từ @BotFather.',
        };
      }
      const rawUser = typeof me.result.username === 'string' ? me.result.username.trim() : '';
      botUsername = BOT_USERNAME_PATTERN.test(rawUser) ? `@${rawUser}` : null;
      encryptedTokenBase64 = this.options.crypto.encryptString(rawToken).toString('base64');
    } else if (!existing) {
      return {
        ok: false,
        error: 'invalid_input',
        message: 'Vui lòng nhập Bot Token từ @BotFather để kết nối lần đầu.',
      };
    }

    if (!(await this.verifyAuthorityUnchanged(g.authority))) {
      return { ok: false, error: 'auth', message: 'Phiên đăng nhập hoặc workspace vừa thay đổi.' };
    }

    // LOW-1: Re-read config after post-await authority verification so a concurrent disconnect()/saveConfig()
    // can never be overwritten or have a deleted encrypted token resurrected when rawToken is omitted.
    const latestExisting = this.readConfig(g.authority.identityId, g.authority.workspaceId);
    if (rawToken.length === 0) {
      if (
        !latestExisting
        || !existing
        || latestExisting.encryptedTokenBase64 !== existing.encryptedTokenBase64
        || latestExisting.updatedAt !== existing.updatedAt
      ) {
        return {
          ok: false,
          error: 'unavailable',
          message: 'Cấu hình Telegram vừa bị thay đổi hoặc ngắt kết nối. Vui lòng tải lại và thử lại.',
        };
      }
      encryptedTokenBase64 = latestExisting.encryptedTokenBase64;
      botUsername = latestExisting.botUsername;
    }

    const saved: StoredTelegramConfig = {
      version: 1,
      enabled: nextEnabled,
      encryptedTokenBase64,
      chatId: rawChatId,
      botUsername,
      lastSentAt: latestExisting?.lastSentAt ?? null,
      lastError: null,
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
    if (!this.writeConfig(g.authority.identityId, g.authority.workspaceId, saved)) {
      return { ok: false, error: 'unavailable', message: 'Không lưu được cấu hình Telegram cục bộ.' };
    }
    return { ok: true, status: toPublicStatus(saved) };
  }

  async sendTestAlert(): Promise<AdsWatchTelegramResult> {
    if (readCustomerMarketingKillSwitch(this.options.killSwitchOptions).engaged) {
      return {
        ok: false,
        error: 'kill_switch_engaged',
        message: 'Công tắc khẩn cấp đang bật nên hệ thống chặn gửi thông báo ra ngoài.',
      };
    }
    const g = await this.gate(MANAGE_ROLES);
    if (!g.ok) return g;
    const stored = this.readConfig(g.authority.identityId, g.authority.workspaceId);
    if (!stored) {
      return { ok: false, error: 'invalid_input', message: 'Bạn chưa cấu hình Telegram Watchdog.' };
    }
    const token = this.decryptToken(stored);
    if (!token) {
      return {
        ok: false,
        error: 'unavailable',
        message: 'Không giải mã được Bot Token đã lưu. Vui lòng dán lại Bot Token để kết nối lại.',
      };
    }
    const testText = sanitizeTelegramAlertText(
      `[Izzi Ads Watchdog] Kiem tra ket noi thanh cong.\nThong bao canh bao do se duoc gui tu dong khi lich nen phat hien chien dich vuot nguong KPI (che do chi doc).`,
    );
    const sent = await this.requestTelegram(token, 'sendMessage', {
      chat_id: stored.chatId,
      text: testText,
      disable_web_page_preview: true,
    });
    if (!(await this.verifyAuthorityUnchanged(g.authority))) {
      return { ok: false, error: 'auth', message: 'Phiên đăng nhập hoặc workspace vừa thay đổi.' };
    }
    const nowIso = new Date(this.nowMs()).toISOString();
    if (!sent || !isPlainRecord(sent.result) || typeof sent.result.message_id !== 'number') {
      const errMsg = 'Không gửi được tin thử nghiệm tới Chat ID. Hãy đảm bảo bạn đã bấm /start với Bot hoặc thêm Bot vào nhóm.';
      this.patchConfigIfUnchanged(g.authority.identityId, g.authority.workspaceId, stored, {
        lastError: errMsg,
        updatedAt: nowIso,
      });
      return { ok: false, error: 'unavailable', message: errMsg };
    }
    const patched = this.patchConfigIfUnchanged(g.authority.identityId, g.authority.workspaceId, stored, {
      lastSentAt: nowIso,
      lastError: null,
      updatedAt: nowIso,
    });
    const latest = patched ?? this.readConfig(g.authority.identityId, g.authority.workspaceId);
    return { ok: true, status: toPublicStatus(latest) };
  }

  async disconnect(): Promise<AdsWatchTelegramResult> {
    const g = await this.gate(MANAGE_ROLES);
    if (!g.ok) return g;
    if (!this.removeConfig(g.authority.identityId, g.authority.workspaceId)) {
      return { ok: false, error: 'unavailable', message: 'Không xóa được cấu hình Telegram cục bộ.' };
    }
    return { ok: true, status: emptyStatus() };
  }

  /**
   * Called strictly by `AdsWatchdogService` on scheduled runs when alert state changed.
   * Never throws; respects Kill Switch, RBAC (`MANAGE_ROLES`), enabled flag, per-schedule 10-min
   * anti-spam cooldown, post-await authority check, and M1 concurrent-disconnect race guard.
   */
  async sendScheduledAlert(authority: CustomerCareAuthority, run: AdsWatchRunRecord): Promise<boolean> {
    if (!MANAGE_ROLES.has(authority.role)) {
      return false;
    }
    if (this.options.currentIdentityId() !== authority.identityId) {
      return false;
    }
    if (readCustomerMarketingKillSwitch(this.options.killSwitchOptions).engaged) {
      return false;
    }
    const stored = this.readConfig(authority.identityId, authority.workspaceId);
    if (!stored || !stored.enabled) return false;

    const nowMs = this.nowMs();
    const cooldownKey = `${authority.identityId}:${authority.workspaceId}:${run.scheduleId}`;
    const lastPushMs = this.cooldownByKey.get(cooldownKey);
    if (lastPushMs !== undefined && nowMs - lastPushMs < ADS_TELEGRAM_COOLDOWN_MS) {
      return false;
    }

    const token = this.decryptToken(stored);
    if (!token) return false;

    const text = buildWatchdogTelegramAlertText(run);
    if (!text) return false;

    const sent = await this.requestTelegram(token, 'sendMessage', {
      chat_id: stored.chatId,
      text,
      disable_web_page_preview: true,
    });
    if (!(await this.verifyAuthorityUnchanged(authority))) {
      return false;
    }
    const nowIso = new Date(this.nowMs()).toISOString();
    if (!sent || !isPlainRecord(sent.result) || typeof sent.result.message_id !== 'number') {
      this.patchConfigIfUnchanged(authority.identityId, authority.workspaceId, stored, {
        lastError: 'Gửi cảnh báo Telegram tự động thất bại tạm thời.',
        updatedAt: nowIso,
      });
      return false;
    }

    this.cooldownByKey.delete(cooldownKey);
    this.cooldownByKey.set(cooldownKey, this.nowMs());
    if (this.cooldownByKey.size > MAX_COOLDOWN_KEYS) {
      const oldest = this.cooldownByKey.keys().next().value as string | undefined;
      if (oldest) this.cooldownByKey.delete(oldest);
    }
    this.patchConfigIfUnchanged(authority.identityId, authority.workspaceId, stored, {
      lastSentAt: nowIso,
      lastError: null,
      updatedAt: nowIso,
    });
    return true;
  }
}
