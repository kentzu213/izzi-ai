import { ipcMain } from 'electron';
import { isTrustedMarketingSender } from './marketing-ipc';
import type { MarketingAdsService } from './marketing-ads-service';
import type { MarketingAdsOAuthCoordinator } from './marketing-ads-oauth';
import type { MarketingAdsOptimizerService } from './marketing-ads-optimizer-service';
import type { AdsWatchdogService } from './marketing-ads-watchdog';
import type { AdsWatchTelegramNotifier } from './marketing-ads-telegram-notifier';

const PUBLIC_ERROR = 'Không thể truy cập Quản lý Quảng cáo. Vui lòng kiểm tra đăng nhập và quyền workspace.';

const METHODS = [
  'getStatus',
  'connectMetaAds',
  'saveMetaAccounts',
  'disconnectMetaAds',
  'connectGoogleAds',
  'saveGoogleAccounts',
  'disconnectGoogleAds',
  'connectTikTokAds',
  'saveTikTokAccounts',
  'disconnectTikTokAds',
  'getOverview',
  'executeCampaignAction',
  'listCampaignActionAudits',
  'getGoogleSearchTerms',
  'getGoogleKeywords',
  'getGooglePlacements',
  'getGooglePaidOrganic',
  'getMetaAdSets',
  'getMetaAds',
  'takeOAuthEvent',
] as const;

const OPTIMIZER_METHODS = [
  'getOptimizerConfig',
  'saveOptimizerConfig',
  'listOptimizerSkills',
  'analyzeWithPrompt',
  'saveOptimizerLesson',
  'getPancakePosStatus',
  'connectPancakePos',
  'syncPancakePos',
  'disconnectPancakePos',
] as const;

const WATCHDOG_METHODS = [
  'getWatchSchedules',
  'saveWatchSchedule',
  'runWatchScheduleNow',
] as const;

const TELEGRAM_WATCHDOG_METHODS = [
  'getWatchTelegramStatus',
  'saveWatchTelegramConfig',
  'testWatchTelegramAlert',
  'disconnectWatchTelegram',
] as const;

export function registerMarketingAdsIpc(
  service: Pick<
    MarketingAdsService,
    | 'getStatus'
    | 'saveMetaAccounts'
    | 'disconnectMetaAds'
    | 'saveGoogleAccounts'
    | 'disconnectGoogleAds'
    | 'saveTikTokAccounts'
    | 'disconnectTikTokAds'
    | 'getOverview'
  > & Partial<
    Pick<
      MarketingAdsService,
      | 'executeCampaignAction'
      | 'listCampaignActionAudits'
      | 'getGoogleSearchTerms'
      | 'getGoogleKeywords'
      | 'getGooglePlacements'
      | 'getGooglePaidOrganic'
      | 'getMetaAdSets'
      | 'getMetaAds'
    >
  >,
  oauth: Pick<MarketingAdsOAuthCoordinator, 'connect' | 'takeOAuthEvent'>,
  optimizer?: Pick<
    MarketingAdsOptimizerService,
    | 'getConfig'
    | 'saveConfig'
    | 'listSkills'
    | 'analyzeWithPrompt'
    | 'saveLesson'
    | 'getPancakePosStatus'
    | 'connectPancakePos'
    | 'syncPancakePos'
    | 'disconnectPancakePos'
  >,
  watchdog?: Pick<
    AdsWatchdogService,
    'getSnapshot' | 'saveSchedule' | 'runNow'
  >,
  telegramNotifier?: Pick<
    AdsWatchTelegramNotifier,
    'getStatus' | 'saveConfig' | 'sendTestAlert' | 'disconnect'
  >,
): void {
  for (const method of METHODS) {
    ipcMain.handle(`marketingAds:${method}`, async (event, input: unknown) => {
      if (!isTrustedMarketingSender(event)) throw new Error(PUBLIC_ERROR);
      try {
        if (method === 'getStatus') return await service.getStatus();
        if (method === 'connectMetaAds') return await oauth.connect('facebook_ads');
        if (method === 'saveMetaAccounts') return await service.saveMetaAccounts(input);
        if (method === 'disconnectMetaAds') return await service.disconnectMetaAds();
        if (method === 'connectGoogleAds') return await oauth.connect('youtube_ads');
        if (method === 'saveGoogleAccounts') return await service.saveGoogleAccounts(input);
        if (method === 'disconnectGoogleAds') return await service.disconnectGoogleAds();
        if (method === 'connectTikTokAds') return await oauth.connect('tiktok_ads');
        if (method === 'saveTikTokAccounts') return await service.saveTikTokAccounts(input);
        if (method === 'disconnectTikTokAds') return await service.disconnectTikTokAds();
        if (method === 'getOverview') return await service.getOverview(input);
        if (method === 'executeCampaignAction') {
          if (!service.executeCampaignAction) return { ok: false, error: 'unsupported' };
          return await service.executeCampaignAction(input);
        }
        if (method === 'listCampaignActionAudits') {
          if (!service.listCampaignActionAudits) return { ok: true, audits: [] };
          return await service.listCampaignActionAudits(input);
        }
        if (method === 'getGoogleSearchTerms') {
          if (!service.getGoogleSearchTerms) return { ok: false, error: 'unsupported' };
          return await service.getGoogleSearchTerms(input);
        }
        if (method === 'getGoogleKeywords') {
          if (!service.getGoogleKeywords) return { ok: false, error: 'unsupported' };
          return await service.getGoogleKeywords(input);
        }
        if (method === 'getGooglePlacements') {
          if (!service.getGooglePlacements) return { ok: false, error: 'unsupported' };
          return await service.getGooglePlacements(input);
        }
        if (method === 'getGooglePaidOrganic') {
          if (!service.getGooglePaidOrganic) return { ok: false, error: 'unsupported' };
          return await service.getGooglePaidOrganic(input);
        }
        if (method === 'getMetaAdSets') {
          if (!service.getMetaAdSets) return { ok: false, error: 'unsupported' };
          return await service.getMetaAdSets(input);
        }
        if (method === 'getMetaAds') {
          if (!service.getMetaAds) return { ok: false, error: 'unsupported' };
          return await service.getMetaAds(input);
        }
        return oauth.takeOAuthEvent();
      } catch {
        throw new Error(PUBLIC_ERROR);
      }
    });
  }

  for (const method of OPTIMIZER_METHODS) {
    ipcMain.handle(`marketingAds:${method}`, async (event, input: unknown) => {
      if (!isTrustedMarketingSender(event)) {
        return { ok: false, error: 'forbidden', message: 'Nguồn gọi không được tin cậy.' };
      }
      if (!optimizer) {
        return { ok: false, error: 'unavailable', message: 'Trợ lý Tối ưu Quảng cáo chưa sẵn sàng.' };
      }
      try {
        if (method === 'getOptimizerConfig') return await optimizer.getConfig();
        if (method === 'saveOptimizerConfig') return await optimizer.saveConfig(input);
        if (method === 'listOptimizerSkills') return await optimizer.listSkills();
        if (method === 'analyzeWithPrompt') return await optimizer.analyzeWithPrompt(input);
        if (method === 'saveOptimizerLesson') return await optimizer.saveLesson(input);
        if (method === 'getPancakePosStatus') return await optimizer.getPancakePosStatus();
        if (method === 'connectPancakePos') return await optimizer.connectPancakePos(input);
        if (method === 'syncPancakePos') return await optimizer.syncPancakePos(input);
        return await optimizer.disconnectPancakePos();
      } catch {
        return { ok: false, error: 'unavailable', message: PUBLIC_ERROR };
      }
    });
  }

  for (const method of WATCHDOG_METHODS) {
    ipcMain.handle(`marketingAds:${method}`, async (event, input: unknown) => {
      if (!isTrustedMarketingSender(event)) {
        return { ok: false, error: 'forbidden', message: 'Nguồn gọi không được tin cậy.' };
      }
      if (!watchdog) {
        return { ok: false, error: 'unavailable', message: 'Lịch theo dõi AI tự động chưa sẵn sàng.' };
      }
      try {
        if (method === 'getWatchSchedules') return await watchdog.getSnapshot();
        if (method === 'saveWatchSchedule') return await watchdog.saveSchedule(input);
        return await watchdog.runNow(input);
      } catch {
        return { ok: false, error: 'unavailable', message: PUBLIC_ERROR };
      }
    });
  }

  for (const method of TELEGRAM_WATCHDOG_METHODS) {
    ipcMain.handle(`marketingAds:${method}`, async (event, input: unknown) => {
      if (!isTrustedMarketingSender(event)) {
        return { ok: false, error: 'forbidden', message: 'Nguồn gọi không được tin cậy.' };
      }
      if (!telegramNotifier) {
        return { ok: false, error: 'unavailable', message: 'Kênh cảnh báo Telegram chưa sẵn sàng.' };
      }
      try {
        if (method === 'getWatchTelegramStatus') return await telegramNotifier.getStatus();
        if (method === 'saveWatchTelegramConfig') return await telegramNotifier.saveConfig(input);
        if (method === 'testWatchTelegramAlert') return await telegramNotifier.sendTestAlert();
        return await telegramNotifier.disconnect();
      } catch {
        return { ok: false, error: 'unavailable', message: PUBLIC_ERROR };
      }
    });
  }
}
