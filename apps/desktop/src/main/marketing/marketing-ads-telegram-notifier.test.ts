import { describe, expect, it, vi } from 'vitest';
import {
  ADS_TELEGRAM_COOLDOWN_MS,
  AdsWatchTelegramNotifier,
  buildWatchdogTelegramAlertText,
  maskTelegramChatId,
} from './marketing-ads-telegram-notifier';
import type { AdsWatchRunRecord } from '../../shared/marketing-ads-optimizer';
import type { CustomerCareAuthority } from '../../shared/customer-care-types';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const VALID_TOKEN = '123456789:AAH_abcdefghijklmnopqrstuvwxyz012345';
const VALID_DM_CHAT = '987654321';
const VALID_SUPERGROUP = '-1001234567890';

function makeRun(overrides: Partial<AdsWatchRunRecord> = {}): AdsWatchRunRecord {
  return {
    id: 'run-1',
    scheduleId: 'ads-pacing-stoploss-3h',
    scheduleName: 'Cắt lỗ & Pacing mỗi 3 giờ',
    trigger: 'scheduled',
    ranAt: '2026-12-05T07:00:00.000Z',
    datePreset: 'today',
    status: 'alert',
    redCampaignsCount: 2,
    draftActionsCount: 3,
    spendVnd: 1_500_000,
    phoneLeads: 4,
    costPerPhoneVnd: 375_000,
    headline: 'Phát hiện 2 camp Đỏ (khách gọi 0987654321 hoặc mail owner@shop.vn).',
    topAlerts: ['Camp A tần suất 4.2 — cần xoay hook mới'],
    errorMessage: null,
    ...overrides,
  };
}

describe('AdsWatchTelegramNotifier (ADS-04)', () => {
  it('masks chat IDs cleanly and builds Zero-PII plain-text alerts without em-dashes', () => {
    expect(maskTelegramChatId('987654321')).toBe('****4321');
    expect(maskTelegramChatId('-1001234567890')).toBe('-100****7890');
    expect(maskTelegramChatId('-12345678')).toBe('-****5678');

    const msg = buildWatchdogTelegramAlertText(makeRun({
      topAlerts: ['Camp A tần suất 4.2 — cần gọi 0912\u200b345678 xoay hook mới'],
    }));
    expect(msg).toContain('[Izzi Ads Watchdog]');
    expect(msg).not.toContain('0987654321');
    expect(msg).not.toContain('0912345678');
    expect(msg).not.toContain('0912 345678');
    expect(msg).not.toContain('owner@shop.vn');
    expect(msg).not.toContain('—');
    expect(msg.length).toBeLessThanOrEqual(1_500);
  });

  it('encrypts bot tokens per (identity, workspace), enforces RBAC & OS encryption, blocks Kill Switch, and enforces 10-min anti-spam cooldown', async () => {
    const store = new Map<string, string>();
    let currentAuth = { identityId: 'u1', workspaceId: WS_A, role: 'owner' as 'owner' | 'manager' | 'editor' | 'viewer' };
    let encryptionReady = true;
    let killSwitchEngaged = false;
    let nowMs = Date.parse('2026-12-05T08:00:00.000Z');

    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetcher = vi.fn(async (url: string, init: { body: string; redirect: string }) => {
      expect(init.redirect).toBe('manual');
      const body = JSON.parse(init.body) as Record<string, unknown>;
      fetchCalls.push({ url, body });
      if (url.endsWith('/getMe')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ ok: true, result: { id: 123456789, is_bot: true, username: 'IzziAdsAlertBot' } }),
        };
      }
      if (url.endsWith('/sendMessage')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ ok: true, result: { message_id: 42 } }),
        };
      }
      return { ok: false, status: 404, headers: { get: () => null }, text: async () => '{}' };
    });

    const notifier = new AdsWatchTelegramNotifier({
      resolveAuthority: async () => currentAuth,
      currentIdentityId: () => currentAuth.identityId,
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => { store.set(k, v); },
        deleteSetting: (k) => { store.delete(k); },
      },
      crypto: {
        isEncryptionAvailable: () => encryptionReady,
        encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
        decryptString: (buf) => buf.toString('utf8').replace(/^enc:/, ''),
      },
      fetcher: fetcher as never,
      killSwitchOptions: { env: {}, killSwitchFilePath: '/virtual/ads-kill-switch', probeFile: () => (killSwitchEngaged ? 'present' : 'absent') },
      now: () => nowMs,
    });

    // 1. RBAC: editor can read status, but cannot save/test/disconnect
    currentAuth = { identityId: 'u1', workspaceId: WS_A, role: 'editor' };
    expect(await notifier.getStatus()).toMatchObject({ ok: true, status: { configured: false } });
    expect(await notifier.saveConfig({ botToken: VALID_TOKEN, chatId: VALID_DM_CHAT })).toMatchObject({ ok: false, error: 'forbidden' });
    expect(await notifier.sendTestAlert()).toMatchObject({ ok: false, error: 'forbidden' });
    expect(await notifier.disconnect()).toMatchObject({ ok: false, error: 'forbidden' });

    // 2. Validation & encryption fail-closed
    currentAuth = { identityId: 'u1', workspaceId: WS_A, role: 'owner' };
    expect(await notifier.saveConfig({ botToken: 'bad-token', chatId: VALID_DM_CHAT })).toMatchObject({ ok: false, error: 'invalid_input' });
    expect(await notifier.saveConfig({ botToken: VALID_TOKEN, chatId: '@username_not_allowed' })).toMatchObject({ ok: false, error: 'invalid_input' });
    expect(await notifier.saveConfig({ botToken: VALID_TOKEN, chatId: VALID_DM_CHAT, extra: true })).toMatchObject({ ok: false, error: 'invalid_input' });

    encryptionReady = false;
    expect(await notifier.saveConfig({ botToken: VALID_TOKEN, chatId: VALID_DM_CHAT })).toMatchObject({ ok: false, error: 'unavailable' });
    expect(fetchCalls).toHaveLength(0);
    encryptionReady = true;

    // 3. Valid save verifies getMe live, encrypts token, and never leaks token in status
    const savedRes = await notifier.saveConfig({ botToken: VALID_TOKEN, chatId: VALID_SUPERGROUP, enabled: true });
    expect(savedRes.ok).toBe(true);
    expect(JSON.stringify(savedRes)).not.toContain(VALID_TOKEN);
    if (savedRes.ok) {
      expect(savedRes.status.configured).toBe(true);
      expect(savedRes.status.enabled).toBe(true);
      expect(savedRes.status.botUsername).toBe('@IzziAdsAlertBot');
      expect(savedRes.status.chatIdMasked).toBe('-100****7890');
    }

    // 4. Tenant/workspace isolation: WS_B and u2 cannot see u1/WS_A Telegram config
    currentAuth = { identityId: 'u1', workspaceId: WS_B, role: 'owner' };
    expect(await notifier.getStatus()).toMatchObject({ ok: true, status: { configured: false } });
    currentAuth = { identityId: 'u2', workspaceId: WS_A, role: 'owner' };
    expect(await notifier.getStatus()).toMatchObject({ ok: true, status: { configured: false } });
    currentAuth = { identityId: 'u1', workspaceId: WS_A, role: 'owner' };

    // 5. Operator Kill Switch blocks BOTH test alert and scheduled alert with zero network calls
    const callsBeforeKs = fetchCalls.length;
    killSwitchEngaged = true;
    expect(await notifier.sendTestAlert()).toMatchObject({ ok: false, error: 'kill_switch_engaged' });
    expect(await notifier.sendScheduledAlert(currentAuth, makeRun())).toBe(false);
    expect(fetchCalls).toHaveLength(callsBeforeKs);
    killSwitchEngaged = false;

    // 6. Test alert succeeds & sends disable_web_page_preview without parse_mode
    const testRes = await notifier.sendTestAlert();
    expect(testRes.ok).toBe(true);
    const lastSend = fetchCalls[fetchCalls.length - 1]!;
    expect(lastSend.url).toBe(`https://api.telegram.org/bot${VALID_TOKEN}/sendMessage`);
    expect(lastSend.body.chat_id).toBe(VALID_SUPERGROUP);
    expect(lastSend.body.disable_web_page_preview).toBe(true);
    expect(lastSend.body.parse_mode).toBeUndefined();

    // 7. Scheduled alert sends once, then respects 10-min anti-spam cooldown, then sends again after cooldown
    expect(await notifier.sendScheduledAlert(currentAuth, makeRun())).toBe(true);
    expect(await notifier.sendScheduledAlert(currentAuth, makeRun())).toBe(false); // within 10m cooldown
    nowMs += ADS_TELEGRAM_COOLDOWN_MS + 1_000;
    expect(await notifier.sendScheduledAlert(currentAuth, makeRun())).toBe(true);

    // 7b. L2: Demoted user (editor/viewer) stops receiving scheduled alerts immediately with zero network calls
    const callsBeforeDemote = fetchCalls.length;
    nowMs += ADS_TELEGRAM_COOLDOWN_MS + 1_000;
    expect(await notifier.sendScheduledAlert({ identityId: 'u1', workspaceId: WS_A, role: 'editor' }, makeRun())).toBe(false);
    expect(fetchCalls).toHaveLength(callsBeforeDemote);

    // 8. Disconnect wipes stored config cleanly
    expect(await notifier.disconnect()).toMatchObject({ ok: true, status: { configured: false, enabled: false } });
    expect(await notifier.sendScheduledAlert(currentAuth, makeRun())).toBe(false);
  });

  it('closes R1 M1 & Linux basic_text: concurrent disconnect/disable during in-flight send never resurrects config, and basic_text backend fails closed', async () => {
    const store = new Map<string, string>();
    const currentAuth: CustomerCareAuthority = { identityId: 'u1', workspaceId: WS_A, role: 'owner' };
    let storageBackend = 'kwallet6';
    let holdSend = false;
    let releaseSend: (() => void) | null = null;
    let sendStarted: (() => void) | null = null;
    let nowMs = Date.parse('2026-12-05T10:00:00.000Z');

    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/getMe')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ ok: true, result: { id: 123, is_bot: true, username: 'IzziRaceBot' } }),
        };
      }
      if (holdSend) {
        sendStarted?.();
        await new Promise<void>((resolve) => { releaseSend = resolve; });
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ ok: true, result: { message_id: 99 } }),
      };
    });

    const notifier = new AdsWatchTelegramNotifier({
      resolveAuthority: async () => currentAuth,
      currentIdentityId: () => currentAuth.identityId,
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => { store.set(k, v); },
        deleteSetting: (k) => { store.delete(k); },
      },
      crypto: {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => storageBackend,
        encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
        decryptString: (buf) => buf.toString('utf8').replace(/^enc:/, ''),
      },
      fetcher: fetcher as never,
      killSwitchOptions: { env: {} },
      now: () => nowMs,
    });

    // Linux basic_text backend fails closed even when isEncryptionAvailable() returns true
    storageBackend = 'basic_text';
    expect(await notifier.saveConfig({ botToken: VALID_TOKEN, chatId: VALID_DM_CHAT })).toMatchObject({ ok: false, error: 'unavailable' });
    storageBackend = 'kwallet6';

    // Save valid config
    expect((await notifier.saveConfig({ botToken: VALID_TOKEN, chatId: VALID_DM_CHAT, enabled: true })).ok).toBe(true);

    // M1 Case A: User disables channel while a scheduled alert is in flight -> stays disabled!
    holdSend = true;
    const startedA = new Promise<void>((resolve) => { sendStarted = resolve; });
    const inflightScheduled = notifier.sendScheduledAlert(currentAuth, makeRun());
    await startedA;
    nowMs += 1_000;
    expect((await notifier.saveConfig({ chatId: VALID_DM_CHAT, enabled: false })).ok).toBe(true);
    releaseSend!();
    expect(await inflightScheduled).toBe(true);
    expect(await notifier.getStatus()).toMatchObject({ ok: true, status: { configured: true, enabled: false } });

    // M1 Case B: User clicks Disconnect while sendTestAlert() is in flight -> deleted token NEVER resurrects!
    const startedB = new Promise<void>((resolve) => { sendStarted = resolve; });
    const inflightTest = notifier.sendTestAlert();
    await startedB;
    expect((await notifier.disconnect()).ok).toBe(true);
    releaseSend!();
    const testResult = await inflightTest;
    expect(testResult.ok).toBe(true);
    if (testResult.ok) {
      expect(testResult.status.configured).toBe(false);
    }
    expect(await notifier.getStatus()).toMatchObject({ ok: true, status: { configured: false, enabled: false } });
    expect(store.size).toBe(0);

    // LOW-1: saveConfig without new token fails cleanly (never resurrects deleted token) if disconnect() lands during authority await
    holdSend = false;
    expect((await notifier.saveConfig({ botToken: VALID_TOKEN, chatId: VALID_DM_CHAT, enabled: true })).ok).toBe(true);
    let resolveAuthCalls = 0;
    let currentIdValue: string | null = currentAuth.identityId;
    const raceNotifier = new AdsWatchTelegramNotifier({
      resolveAuthority: async () => {
        resolveAuthCalls += 1;
        if (resolveAuthCalls === 2) {
          store.clear();
        }
        return currentAuth;
      },
      currentIdentityId: () => currentIdValue,
      settingsStore: {
        getSetting: (k) => store.get(k) ?? null,
        setSetting: (k, v) => { store.set(k, v); },
        deleteSetting: (k) => { store.delete(k); },
      },
      crypto: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
        decryptString: (buf) => buf.toString('utf8').replace(/^enc:/, ''),
      },
      fetcher: fetcher as never,
      killSwitchOptions: { env: {} },
      now: () => nowMs,
    });
    const saveAfterWipe = await raceNotifier.saveConfig({ chatId: VALID_DM_CHAT, enabled: false });
    expect(saveAfterWipe).toMatchObject({ ok: false, error: 'unavailable' });
    expect(store.size).toBe(0);

    // INFO: pre-decrypt identity check aborts sendScheduledAlert immediately when user logged out
    currentIdValue = null;
    expect(await raceNotifier.sendScheduledAlert(currentAuth, makeRun())).toBe(false);
  });
});
