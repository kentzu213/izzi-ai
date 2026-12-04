import { ipcMain } from 'electron';
import { isTrustedMarketingSender } from './marketing-ipc';
import type { MarketingSeoGeoService } from './marketing-seo-geo-service';
import type { MarketingSeoGeoOAuthCoordinator } from './marketing-seo-geo-oauth';

const PUBLIC_ERROR = 'Không thể truy cập Trung tâm SEO & GEO. Vui lòng kiểm tra đăng nhập và quyền workspace.';

const METHODS = [
  'getStatus',
  'connectGoogle',
  'updateConfig',
  'disconnect',
  'getOverview',
  'auditUrl',
  'takeOAuthEvent',
] as const;

export function registerMarketingSeoGeoIpc(
  service: Pick<MarketingSeoGeoService, 'getStatus' | 'updateConfig' | 'disconnect' | 'getOverview' | 'auditUrl'>,
  oauth: Pick<MarketingSeoGeoOAuthCoordinator, 'connect' | 'takeOAuthEvent'>,
): void {
  for (const method of METHODS) {
    ipcMain.handle(`marketingSeoGeo:${method}`, async (event, input: unknown) => {
      if (!isTrustedMarketingSender(event)) throw new Error(PUBLIC_ERROR);
      try {
        if (method === 'getStatus') return await service.getStatus();
        if (method === 'connectGoogle') return await oauth.connect();
        if (method === 'updateConfig') return await service.updateConfig(input);
        if (method === 'disconnect') return await service.disconnect();
        if (method === 'getOverview') return await service.getOverview(input);
        if (method === 'auditUrl') return await service.auditUrl(input);
        return oauth.takeOAuthEvent();
      } catch {
        throw new Error(PUBLIC_ERROR);
      }
    });
  }
}
