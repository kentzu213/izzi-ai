/**
 * Dedicated Read-Only Google SEO & GEO OAuth Coordinator (`webmasters.readonly` + `analytics.readonly`).
 * Strictly isolated from `MarketingAdsOAuthCoordinator` so pending OAuth states cannot cross-replay.
 */
import type {
  MarketingSeoGeoConnectResult,
  MarketingSeoGeoOAuthEvent,
} from '../../shared/marketing-seo-geo-types';
import type { MarketingSeoGeoService } from './marketing-seo-geo-service';

const PENDING_MAX_MS = 15 * 60_000;
const PENDING_LIMIT = 4;

interface PendingSeoConnect {
  workspaceId: string;
  identityId: string;
  expiresAtMs: number;
}

interface BufferedSeoOutcome {
  event: MarketingSeoGeoOAuthEvent;
  identityId: string;
  expiresAtMs: number;
}

export class MarketingSeoGeoOAuthCoordinator {
  private readonly pending = new Map<string, PendingSeoConnect>();
  private readonly now: () => number;
  private buffered: BufferedSeoOutcome | null = null;

  constructor(
    private readonly options: {
      service: Pick<MarketingSeoGeoService, 'beginGoogleConnect' | 'completeGoogleConnect'>;
      openExternal: (url: string) => Promise<void>;
      /** Returns true when delivered directly to a live renderer; false/void keeps the event buffered for mount pickup. */
      notify: (event: MarketingSeoGeoOAuthEvent) => boolean | void;
      currentIdentityId: () => string | null;
      now?: () => number;
    },
  ) {
    this.now = options.now ?? Date.now;
  }

  async connect(): Promise<MarketingSeoGeoConnectResult> {
    const res = await this.options.service.beginGoogleConnect();
    if (!res.ok) return res;
    if (!res.authorizeUrl.startsWith('https://accounts.google.com/')) {
      return { ok: false, error: 'invalid-response' };
    }
    this.buffered = null;
    const now = this.now();
    const backendExpiry = Date.parse(res.expiresAt);
    const ceiling = now + PENDING_MAX_MS;
    this.prune(now);
    this.pending.set(res.state, {
      workspaceId: res.workspaceId,
      identityId: res.identityId,
      expiresAtMs: Number.isFinite(backendExpiry) ? Math.min(backendExpiry, ceiling) : ceiling,
    });
    while (this.pending.size > PENDING_LIMIT) {
      const oldest = this.pending.keys().next().value as string | undefined;
      if (oldest) this.pending.delete(oldest);
    }
    try {
      await this.options.openExternal(res.authorizeUrl);
      return { ok: true };
    } catch {
      this.pending.delete(res.state);
      return { ok: false, error: 'unavailable' };
    }
  }

  takeOAuthEvent(): MarketingSeoGeoOAuthEvent | null {
    const entry = this.buffered;
    this.buffered = null;
    if (!entry || this.now() >= entry.expiresAtMs) return null;
    try {
      return this.options.currentIdentityId() === entry.identityId ? entry.event : null;
    } catch {
      return null;
    }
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

    const emit = (event: MarketingSeoGeoOAuthEvent) => {
      let delivered = false;
      try {
        delivered = this.options.notify(event) === true;
      } catch {
        delivered = false;
      }
      // Buffer ONLY if no live renderer received the event (prevents duplicate replay on takeOAuthEvent).
      this.buffered = delivered
        ? null
        : { event, identityId: pending.identityId, expiresAtMs: this.now() + PENDING_MAX_MS };
    };

    if (this.now() >= pending.expiresAtMs) {
      emit({ ok: false, error: 'expired' });
      return true;
    }
    if (parsed.searchParams.has('error')) {
      emit({ ok: false, error: 'declined' });
      return true;
    }
    const platform = parsed.searchParams.get('platform');
    if (platform !== 'seo_google') {
      emit({ ok: false, error: 'rejected' });
      return true;
    }
    const code = parsed.searchParams.get('code') ?? '';
    void this.options.service
      .completeGoogleConnect(state, code, { workspaceId: pending.workspaceId, identityId: pending.identityId })
      .then((event) => emit(event))
      .catch(() => emit({ ok: false, error: 'unavailable' }));
    return true;
  }

  private prune(now: number): void {
    for (const [k, v] of this.pending.entries()) {
      if (now >= v.expiresAtMs) this.pending.delete(k);
    }
  }
}
