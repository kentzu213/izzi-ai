/**
 * Dedicated Read-Only SEO & GEO Hub REST client over IzziAPI `/api/marketing/seo/*`.
 * Strictly isolated from Google Ads (`adwords` scope). Rebuilds all responses from allowlists.
 */
import {
  ISO_PATTERN,
  OAUTH_CODE_PATTERN,
  OAUTH_STATE_PATTERN,
  UUID_PATTERN,
  resolveNativeMarketingBaseUrl,
  type NativeMarketingClientOptions,
  type NativeMarketingTokenProvider,
} from './native-marketing-client';
import {
  AI_CRAWLER_AGENTS,
  SEO_DATE_PRESETS,
  type AiCrawlerAgent,
  type MarketingSeoGeoConfigInput,
  type MarketingSeoGeoErrorCode,
  type MarketingSeoGeoOverviewInput,
  type SeoAiCrawlerParityEntry,
  type SeoAuditIssue,
  type SeoDatePreset,
  type SeoGa4AiReferralSource,
  type SeoGeoOverviewPayload,
  type SeoGeoStatusPayload,
  type SeoGscPageRow,
  type SeoGscQueryRow,
  type SeoGscSiteEntry,
  type SeoQueryOpportunityTag,
  type SeoTechnicalAiAuditPayload,
} from '../../shared/marketing-seo-geo-types';
import { redactSensitiveText } from '../../shared/secret-pii-gate';

export const MARKETING_SEO_ROOT = '/api/marketing/seo';
const TIMEOUT_MS = 15_000;
const SYNC_TIMEOUT_MS = 30_000;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const ALLOWED_REASONS = new Set([
  'permission_missing',
  'not_configured',
  'redirect_relay_incompatible',
  'invalid_code',
  'replayed',
  'expired',
  'actor_mismatch',
  'reauth_required',
  'provider_rejected',
  'provider_unavailable',
  'provider_timeout',
  'invalid_response',
  'conflict',
  'rate_limited',
  'refresh_too_soon',
  'unsafe_url',
  'audit_fetch_failed',
  'invalid_request',
]);

export type MarketingSeoGeoClientFailure = {
  ok: false;
  error: MarketingSeoGeoErrorCode;
  reason?: string;
};

export type MarketingSeoGeoClientResult<T> = { ok: true; value: T } | MarketingSeoGeoClientFailure;

export interface MarketingSeoGeoConnectStart {
  workspaceId: string;
  state: string;
  expiresAt: string;
  authorizeUrl: string;
}

const INVALID_REQUEST: MarketingSeoGeoClientFailure = { ok: false, error: 'invalid_input' };
const INVALID_RESPONSE: MarketingSeoGeoClientFailure = { ok: false, error: 'invalid-response' };

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return null;
  return value as Record<string, unknown>;
}

function sanitizeText(value: unknown, maxLen = 240): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(UNSAFE_TEXT, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.slice(0, maxLen);
}

function isIso(value: unknown): value is string {
  return typeof value === 'string' && ISO_PATTERN.test(value) && Number.isFinite(Date.parse(value));
}

function isFiniteNonNeg(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

const SEO_ALLOWED_SCOPES = new Set([
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'webmasters.readonly',
  'https://www.googleapis.com/auth/webmasters.readonly',
  'analytics.readonly',
  'https://www.googleapis.com/auth/analytics.readonly',
]);

const SEO_REQUIRED_READONLY_SCOPES = new Set([
  'webmasters.readonly',
  'https://www.googleapis.com/auth/webmasters.readonly',
  'analytics.readonly',
  'https://www.googleapis.com/auth/analytics.readonly',
]);

function clampPct(value: unknown): number {
  if (!isFiniteNonNeg(value)) return 0;
  return Math.min(100, value);
}

function parseGoogleAuthorizeUrl(rawUrl: unknown, expectedState: string): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 4096) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'accounts.google.com') return null;
  if (!/^\/o\/oauth2\/v2\/auth\/?$/.test(parsed.pathname)) return null;
  if (parsed.searchParams.get('state') !== expectedState) return null;
  // Reject incremental authorization so shared Google clients cannot fold `adwords` into SEO grants.
  if (parsed.searchParams.has('include_granted_scopes')) {
    const inc = (parsed.searchParams.get('include_granted_scopes') ?? '').trim().toLowerCase();
    if (inc !== 'false') return null;
  }
  if (parsed.searchParams.getAll('scope').length !== 1) return null;
  const scopeRaw = (parsed.searchParams.get('scope') ?? '').trim();
  if (!scopeRaw) return null;
  const scopeTokens = scopeRaw.split(/\s+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (scopeTokens.length === 0) return null;
  if (!scopeTokens.every((tok) => SEO_ALLOWED_SCOPES.has(tok))) return null;
  if (!scopeTokens.some((tok) => SEO_REQUIRED_READONLY_SCOPES.has(tok))) return null;
  return parsed.toString();
}

function parseStatusPayload(body: unknown, workspaceId: string): SeoGeoStatusPayload | null {
  const env = asRecord(body);
  if (!env || env.success !== true || env.workspaceId !== workspaceId) return null;
  if (typeof env.connected !== 'boolean' || typeof env.oauthConfigured !== 'boolean') return null;
  const status = env.status === 'connected' || env.status === 'ready_to_connect' || env.status === 'needs_reauth'
    ? env.status
    : null;
  if (!status) return null;
  const scopes: string[] = [];
  if (Array.isArray(env.scopes)) {
    for (const s of env.scopes.slice(0, 16)) {
      const clean = sanitizeText(s, 80);
      if (!clean) continue;
      if (!SEO_ALLOWED_SCOPES.has(clean.toLowerCase())) return null;
      scopes.push(clean);
    }
  }
  const gscSites: SeoGscSiteEntry[] = [];
  if (Array.isArray(env.gscSites)) {
    for (const item of env.gscSites.slice(0, 100)) {
      const rec = asRecord(item);
      const siteUrl = sanitizeText(rec?.siteUrl, 240);
      const permissionLevel = sanitizeText(rec?.permissionLevel, 64) ?? 'siteRestrictedUser';
      if (siteUrl) gscSites.push({ siteUrl, permissionLevel });
    }
  }
  return {
    workspaceId,
    oauthConfigured: env.oauthConfigured,
    connected: env.connected,
    status,
    scopes,
    connectedAt: isIso(env.connectedAt) ? env.connectedAt : null,
    tokenExpiresAt: isIso(env.tokenExpiresAt) ? env.tokenExpiresAt : null,
    gscSites,
    selectedGscSiteUrl: sanitizeText(env.selectedGscSiteUrl, 240),
    selectedGa4PropertyId: sanitizeText(env.selectedGa4PropertyId, 32),
  };
}

function parseOverviewPayload(body: unknown, workspaceId: string): SeoGeoOverviewPayload | null {
  const env = asRecord(body);
  if (!env || env.success !== true || env.workspaceId !== workspaceId) return null;
  if (
    typeof env.datePreset !== 'string'
    || !(SEO_DATE_PRESETS as readonly string[]).includes(env.datePreset)
    || !isIso(env.syncedAt)
    || typeof env.cached !== 'boolean'
  ) {
    return null;
  }
  const gsc = asRecord(env.gsc);
  const ga4 = asRecord(env.ga4);
  if (!gsc || !ga4 || typeof gsc.connected !== 'boolean' || typeof ga4.connected !== 'boolean') return null;
  const totals = asRecord(gsc.totals);
  if (!totals) return null;

  const validOpps = new Set<string>(['quick_win_4_15', 'low_ctr_top3', 'defend_top3', 'monitor']);
  const topQueries: SeoGscQueryRow[] = [];
  if (Array.isArray(gsc.topQueries)) {
    for (const raw of gsc.topQueries.slice(0, 100)) {
      const r = asRecord(raw);
      const q = sanitizeText(r?.query, 180);
      if (!q) continue;
      const opp = typeof r?.opportunity === 'string' && validOpps.has(r.opportunity)
        ? (r.opportunity as SeoQueryOpportunityTag)
        : 'monitor';
      topQueries.push({
        query: redactSensitiveText(q).text,
        clicks: isFiniteNonNeg(r?.clicks) ? Math.round(r.clicks) : 0,
        impressions: isFiniteNonNeg(r?.impressions) ? Math.round(r.impressions) : 0,
        ctr: clampPct(r?.ctr),
        position: isFiniteNonNeg(r?.position) ? r.position : 0,
        opportunity: opp,
      });
    }
  }
  const topPages: SeoGscPageRow[] = [];
  if (Array.isArray(gsc.topPages)) {
    for (const raw of gsc.topPages.slice(0, 50)) {
      const r = asRecord(raw);
      const page = sanitizeText(r?.page, 300);
      if (!page) continue;
      topPages.push({
        page: redactSensitiveText(page).text,
        clicks: isFiniteNonNeg(r?.clicks) ? Math.round(r.clicks) : 0,
        impressions: isFiniteNonNeg(r?.impressions) ? Math.round(r.impressions) : 0,
        ctr: clampPct(r?.ctr),
        position: isFiniteNonNeg(r?.position) ? r.position : 0,
      });
    }
  }
  const aiReferralSources: SeoGa4AiReferralSource[] = [];
  if (Array.isArray(ga4.aiReferralSources)) {
    for (const raw of ga4.aiReferralSources.slice(0, 20)) {
      const r = asRecord(raw);
      const source = sanitizeText(r?.source, 80);
      if (!source) continue;
      aiReferralSources.push({
        source,
        sessions: isFiniteNonNeg(r?.sessions) ? Math.round(r.sessions) : 0,
        engagedSessions: isFiniteNonNeg(r?.engagedSessions) ? Math.round(r.engagedSessions) : 0,
        conversions: isFiniteNonNeg(r?.conversions) ? Math.round(r.conversions) : 0,
      });
    }
  }

  return {
    workspaceId,
    datePreset: env.datePreset as SeoDatePreset,
    syncedAt: env.syncedAt,
    cached: env.cached,
    gsc: {
      connected: gsc.connected,
      siteUrl: sanitizeText(gsc.siteUrl, 240),
      note: sanitizeText(gsc.note, 320),
      totals: {
        clicks: isFiniteNonNeg(totals.clicks) ? Math.round(totals.clicks) : 0,
        impressions: isFiniteNonNeg(totals.impressions) ? Math.round(totals.impressions) : 0,
        ctr: clampPct(totals.ctr),
        avgPosition: isFiniteNonNeg(totals.avgPosition) ? totals.avgPosition : null,
      },
      topQueries,
      topPages,
    },
    ga4: {
      connected: ga4.connected,
      propertyId: sanitizeText(ga4.propertyId, 32),
      note: sanitizeText(ga4.note, 320),
      organicSessions: isFiniteNonNeg(ga4.organicSessions) ? Math.round(ga4.organicSessions) : null,
      organicUsers: isFiniteNonNeg(ga4.organicUsers) ? Math.round(ga4.organicUsers) : null,
      organicConversions: isFiniteNonNeg(ga4.organicConversions) ? Math.round(ga4.organicConversions) : null,
      aiReferralSessions: isFiniteNonNeg(ga4.aiReferralSessions) ? Math.round(ga4.aiReferralSessions) : null,
      aiReferralSources,
    },
  };
}

function parseAuditPayload(body: unknown): SeoTechnicalAiAuditPayload | null {
  const env = asRecord(body);
  if (!env || env.success !== true) return null;
  const url = sanitizeText(env.url, 500);
  const finalUrl = sanitizeText(env.finalUrl, 500);
  const html = asRecord(env.html);
  const robotsTxt = asRecord(env.robotsTxt);
  const llmsTxt = asRecord(env.llmsTxt);
  if (!url || !finalUrl || !html || !robotsTxt || !llmsTxt || !isFiniteNonNeg(env.httpStatus) || !isIso(env.fetchedAt)) {
    return null;
  }

  const validAgents = new Set<string>(AI_CRAWLER_AGENTS);
  const aiCrawlers: SeoAiCrawlerParityEntry[] = [];
  if (Array.isArray(robotsTxt.aiCrawlers)) {
    for (const raw of robotsTxt.aiCrawlers.slice(0, 10)) {
      const r = asRecord(raw);
      if (!r || typeof r.agent !== 'string' || !validAgents.has(r.agent) || typeof r.allowed !== 'boolean') continue;
      aiCrawlers.push({
        agent: r.agent as AiCrawlerAgent,
        allowed: r.allowed,
        matchedRule: sanitizeText(r.matchedRule, 160),
        note: sanitizeText(r.note, 260) ?? '',
      });
    }
  }
  const issues: SeoAuditIssue[] = [];
  if (Array.isArray(env.issues)) {
    for (const raw of env.issues.slice(0, 30)) {
      const r = asRecord(raw);
      const id = sanitizeText(r?.id, 64);
      const title = sanitizeText(r?.title, 200);
      const detail = sanitizeText(r?.detail, 320);
      const sev = r?.severity === 'critical' || r?.severity === 'warn' || r?.severity === 'pass' ? r.severity : null;
      if (id && title && detail && sev) issues.push({ id, severity: sev, title, detail });
    }
  }

  return {
    url,
    finalUrl,
    httpStatus: Math.round(env.httpStatus),
    fetchedAt: env.fetchedAt,
    html: {
      title: sanitizeText(html.title, 200),
      titleLength: isFiniteNonNeg(html.titleLength) ? Math.round(html.titleLength) : 0,
      metaDescription: sanitizeText(html.metaDescription, 320),
      metaDescriptionLength: isFiniteNonNeg(html.metaDescriptionLength) ? Math.round(html.metaDescriptionLength) : 0,
      canonical: sanitizeText(html.canonical, 300),
      h1Count: isFiniteNonNeg(html.h1Count) ? Math.round(html.h1Count) : 0,
      h1Samples: Array.isArray(html.h1Samples)
        ? html.h1Samples.map((s) => sanitizeText(s, 160)).filter((s): s is string => s !== null).slice(0, 5)
        : [],
      robotsMeta: sanitizeText(html.robotsMeta, 120),
      schemaTypes: Array.isArray(html.schemaTypes)
        ? html.schemaTypes.map((s) => sanitizeText(s, 64)).filter((s): s is string => s !== null).slice(0, 20)
        : [],
      wordCountEstimate: isFiniteNonNeg(html.wordCountEstimate) ? Math.round(html.wordCountEstimate) : 0,
    },
    robotsTxt: {
      found: robotsTxt.found === true,
      url: sanitizeText(robotsTxt.url, 500) ?? '',
      aiCrawlers,
    },
    llmsTxt: {
      found: llmsTxt.found === true,
      url: sanitizeText(llmsTxt.url, 500) ?? '',
      sizeBytes: isFiniteNonNeg(llmsTxt.sizeBytes) ? Math.round(llmsTxt.sizeBytes) : 0,
      eligibilityNote: sanitizeText(llmsTxt.eligibilityNote, 320)
        ?? 'Chỉ kiểm tra điều kiện crawl (Eligibility); KHÔNG đảm bảo trích dẫn AI.',
    },
    issues,
  };
}

function mapFailure(status: number, body: unknown): MarketingSeoGeoClientFailure {
  const rec = asRecord(body);
  const rawReason = typeof rec?.reason === 'string' ? rec.reason.trim() : '';
  const reason = ALLOWED_REASONS.has(rawReason) ? rawReason : undefined;
  if (status === 404) return { ok: false, error: 'unsupported' };
  if (status === 401) return { ok: false, error: 'auth' };
  if (status === 403) return { ok: false, error: 'forbidden' };
  if (status === 503 && reason === 'not_configured') return { ok: false, error: 'not_configured' };
  if (status >= 500 || status === 429) return { ok: false, error: 'unavailable', ...(reason ? { reason } : {}) };
  return { ok: false, error: 'rejected', ...(reason ? { reason } : {}) };
}

export class MarketingSeoGeoClient {
  private readonly baseUrl: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly auth: NativeMarketingTokenProvider,
    options: NativeMarketingClientOptions = {},
  ) {
    this.baseUrl = resolveNativeMarketingBaseUrl(options.baseUrl, options.allowLoopback);
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getStatus(workspaceId: string): Promise<MarketingSeoGeoClientResult<SeoGeoStatusPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const res = await this.request(`/status?workspaceId=${encodeURIComponent(workspaceId)}`);
    if (!res.ok) return res;
    const parsed = parseStatusPayload(res.body, workspaceId);
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  async startGoogleConnect(workspaceId: string): Promise<MarketingSeoGeoClientResult<MarketingSeoGeoConnectStart>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const res = await this.request('/oauth/connect', {
      method: 'POST',
      body: JSON.stringify({ workspaceId }),
    });
    if (!res.ok) return res;
    const env = asRecord(res.body);
    if (
      !env || env.success !== true || env.workspaceId !== workspaceId
      || typeof env.state !== 'string' || !OAUTH_STATE_PATTERN.test(env.state)
      || !isIso(env.expiresAt)
    ) {
      return INVALID_RESPONSE;
    }
    const authorizeUrl = parseGoogleAuthorizeUrl(env.authorizeUrl, env.state);
    if (!authorizeUrl) return INVALID_RESPONSE;
    return {
      ok: true,
      value: { workspaceId, state: env.state, expiresAt: env.expiresAt, authorizeUrl },
    };
  }

  async completeGoogleCallback(
    workspaceId: string,
    state: string,
    code: string,
  ): Promise<MarketingSeoGeoClientResult<SeoGeoStatusPayload>> {
    if (!UUID_PATTERN.test(workspaceId) || !OAUTH_STATE_PATTERN.test(state) || !OAUTH_CODE_PATTERN.test(code)) {
      return INVALID_REQUEST;
    }
    const res = await this.request(
      '/oauth/callback',
      { method: 'POST', body: JSON.stringify({ workspaceId, state, code }) },
      SYNC_TIMEOUT_MS,
    );
    if (!res.ok) return res;
    const parsed = parseStatusPayload(res.body, workspaceId);
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  async updateConfig(
    workspaceId: string,
    input: MarketingSeoGeoConfigInput,
  ): Promise<MarketingSeoGeoClientResult<SeoGeoStatusPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const res = await this.request('/config', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId,
        ...(input.selectedGscSiteUrl !== undefined ? { selectedGscSiteUrl: input.selectedGscSiteUrl } : {}),
        ...(input.selectedGa4PropertyId !== undefined ? { selectedGa4PropertyId: input.selectedGa4PropertyId } : {}),
      }),
    });
    if (!res.ok) return res;
    const parsed = parseStatusPayload(res.body, workspaceId);
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  async disconnect(workspaceId: string): Promise<MarketingSeoGeoClientResult<true>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const res = await this.request(`/connection?workspaceId=${encodeURIComponent(workspaceId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) return res;
    const env = asRecord(res.body);
    return env && env.success === true ? { ok: true, value: true } : INVALID_RESPONSE;
  }

  async getOverview(
    workspaceId: string,
    input: MarketingSeoGeoOverviewInput = {},
  ): Promise<MarketingSeoGeoClientResult<SeoGeoOverviewPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const params = new URLSearchParams({ workspaceId });
    if (input.datePreset) params.set('datePreset', input.datePreset);
    if (input.refresh) params.set('refresh', '1');
    const res = await this.request(`/overview?${params.toString()}`, {}, input.refresh ? SYNC_TIMEOUT_MS : this.timeoutMs);
    if (!res.ok) return res;
    const parsed = parseOverviewPayload(res.body, workspaceId);
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  async auditUrl(
    workspaceId: string,
    url: string,
  ): Promise<MarketingSeoGeoClientResult<SeoTechnicalAiAuditPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const res = await this.request('/audit-url', {
      method: 'POST',
      body: JSON.stringify({ workspaceId, url }),
    }, SYNC_TIMEOUT_MS);
    if (!res.ok) return res;
    const parsed = parseAuditPayload(res.body);
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  private async request(
    path: string,
    init: RequestInit = {},
    timeoutMs: number = this.timeoutMs,
  ): Promise<{ ok: true; body: unknown } | MarketingSeoGeoClientFailure> {
    if (!this.baseUrl) return { ok: false, error: 'not_configured' };
    const token = await this.auth.getAccessToken().catch(() => null);
    if (!token) return { ok: false, error: 'auth' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${MARKETING_SEO_ROOT}${path}`, {
        ...init,
        redirect: 'error',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      let body: unknown = null;
      let readable = true;
      try {
        body = await response.json();
      } catch {
        readable = false;
      }
      if (!response.ok) return mapFailure(response.status, body);
      return readable ? { ok: true, body } : INVALID_RESPONSE;
    } catch {
      return { ok: false, error: 'unavailable' };
    } finally {
      clearTimeout(timer);
    }
  }
}
