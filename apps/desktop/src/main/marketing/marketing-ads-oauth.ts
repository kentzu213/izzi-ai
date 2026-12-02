/**
 * Main-process Multi-Platform Ads OAuth coordinator (Meta, Google & YouTube, TikTok).
 * Mirrors `CareFacebookOAuthCoordinator`: keeps pending OAuth states in main only,
 * validates per-provider authorize origins, claims matching
 * `openclaw://marketing/oauth/callback` deep links, and buffers/pushes the outcome once.
 *
 * @module main/marketing/marketing-ads-oauth
 */
import type {
  AdsProvider,
  MarketingAdsConnectResult,
  MarketingAdsOAuthEvent,
} from '../../shared/marketing-ads-types';
import type { MarketingAdsService } from './marketing-ads-service';

export const MARKETING_ADS_PENDING_MAX_MS = 15 * 60_000;
export const MARKETING_ADS_PENDING_LIMIT = 6;

const PROVIDER_DIALOG_ORIGINS: Record<AdsProvider, string> = {
  facebook_ads: 'https://www.facebook.com/',
  youtube_ads: 'https://accounts.google.com/',
  tiktok_ads: 'https://business-api.tiktok.com/',
};

function matchesCallbackPlatform(provider: AdsProvider, platform: string | null): boolean {
  if (provider === 'facebook_ads') {
    return platform === null || platform === 'facebook' || platform === 'meta_ads';
  }
  if (provider === 'youtube_ads') {
    return platform === 'youtube' || platform === 'google_ads' || platform === 'youtube_ads';
  }
  return platform === 'tiktok' || platform === 'tiktok_ads';
}

interface PendingAdsConnect {
  provider: AdsProvider;
  workspaceId: string;
  identityId: string;
  expiresAtMs: number;
}

interface BufferedAdsOutcome {
  event: MarketingAdsOAuthEvent;
  identityId: string;
  expiresAtMs: number;
}

export interface MarketingAdsOAuthCoordinatorOptions {
  service: Pick<MarketingAdsService, 'beginMetaConnect' | 'completeMetaConnect'> &
    Partial<
      Pick<
        MarketingAdsService,
        'beginGoogleConnect' | 'completeGoogleConnect' | 'beginTikTokConnect' | 'completeTikTokConnect'
      >
    >;
  openExternal: (url: string) => Promise<void>;
  notify: (event: MarketingAdsOAuthEvent) => void;
  currentIdentityId: () => string | null;
  now?: () => number;
}

export class MarketingAdsOAuthCoordinator {
  private readonly pending = new Map<string, PendingAdsConnect>();
  private readonly now: () => number;
  private buffered: BufferedAdsOutcome | null = null;

  constructor(private readonly options: MarketingAdsOAuthCoordinatorOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  async connect(provider: AdsProvider = 'facebook_ads'): Promise<MarketingAdsConnectResult> {
    const result =
      provider === 'facebook_ads'
        ? await this.options.service.beginMetaConnect()
        : provider === 'youtube_ads'
          ? (this.options.service.beginGoogleConnect
            ? await this.options.service.beginGoogleConnect()
            : { ok: false as const, error: 'unsupported' as const })
          : (this.options.service.beginTikTokConnect
            ? await this.options.service.beginTikTokConnect()
            : { ok: false as const, error: 'unsupported' as const });

    if (!result.ok) return result;
    const expectedOrigin = PROVIDER_DIALOG_ORIGINS[provider];
    if (!result.authorizeUrl.startsWith(expectedOrigin)) return { ok: false, error: 'invalid-response' };
    this.buffered = null;

    const now = this.now();
    const backendExpiry = Date.parse(result.expiresAt);
    const ceiling = now + MARKETING_ADS_PENDING_MAX_MS;
    this.prune(now);
    this.pending.set(result.state, {
      provider,
      workspaceId: result.workspaceId,
      identityId: result.identityId,
      expiresAtMs: Number.isFinite(backendExpiry) ? Math.min(backendExpiry, ceiling) : ceiling,
    });
    while (this.pending.size > MARKETING_ADS_PENDING_LIMIT) {
      const oldest = this.pending.keys().next().value as string;
      this.pending.delete(oldest);
    }
    try {
      await this.options.openExternal(result.authorizeUrl);
      return { ok: true };
    } catch {
      this.pending.delete(result.state);
      return { ok: false, error: 'unavailable' };
    }
  }

  takeOAuthEvent(): MarketingAdsOAuthEvent | null {
    const entry = this.buffered;
    this.buffered = null;
    if (!entry || this.now() >= entry.expiresAtMs) return null;
    let identityId: string | null = null;
    try {
      identityId = this.options.currentIdentityId();
    } catch {
      identityId = null;
    }
    return identityId === entry.identityId ? entry.event : null;
  }

  handleCallbackUrl(url: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'openclaw:' || parsed.hostname !== 'marketing' || parsed.pathname !== '/oauth/callback') {
      return false;
    }
    const state = parsed.searchParams.get('state') ?? '';
    const pending = this.pending.get(state);
    if (!pending) return false;
    this.pending.delete(state);

    const withProvider = (event: MarketingAdsOAuthEvent): MarketingAdsOAuthEvent =>
      pending.provider === 'facebook_ads' || event.provider
        ? event
        : { ...event, provider: pending.provider };
    const emit = (event: MarketingAdsOAuthEvent) => this.emit(withProvider(event), pending.identityId);
    if (this.now() >= pending.expiresAtMs) {
      emit({ ok: false, error: 'expired' });
      return true;
    }
    if (parsed.searchParams.has('error')) {
      emit({ ok: false, error: 'declined' });
      return true;
    }
    const platform = parsed.searchParams.get('platform');
    if (!matchesCallbackPlatform(pending.provider, platform)) {
      emit({ ok: false, error: 'rejected' });
      return true;
    }
    const code =
      parsed.searchParams.get('code')
      ?? (pending.provider === 'tiktok_ads' ? parsed.searchParams.get('auth_code') : null)
      ?? '';
    const ctx = { workspaceId: pending.workspaceId, identityId: pending.identityId };
    const completePromise =
      pending.provider === 'facebook_ads'
        ? this.options.service.completeMetaConnect(state, code, ctx)
        : pending.provider === 'youtube_ads'
          ? (this.options.service.completeGoogleConnect
            ? this.options.service.completeGoogleConnect(state, code, ctx)
            : Promise.resolve({ ok: false as const, error: 'unsupported' as const, provider: 'youtube_ads' as const }))
          : (this.options.service.completeTikTokConnect
            ? this.options.service.completeTikTokConnect(state, code, ctx)
            : Promise.resolve({ ok: false as const, error: 'unsupported' as const, provider: 'tiktok_ads' as const }));

    void completePromise.then(emit, () => emit({ ok: false, error: 'unavailable' }));
    return true;
  }

  private prune(now: number): void {
    for (const [state, entry] of this.pending) {
      if (now >= entry.expiresAtMs) this.pending.delete(state);
    }
  }

  private emit(event: MarketingAdsOAuthEvent, identityId: string): void {
    const now = this.now();
    this.buffered = {
      event,
      identityId,
      expiresAtMs: now + MARKETING_ADS_PENDING_MAX_MS,
    };
    try {
      this.options.notify(event);
    } catch {
      // Closed window must never crash main.
    }
  }
}
