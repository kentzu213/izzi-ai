/**
 * Shared Read-Only SEO & GEO Command Center contract (`/api/marketing/seo/*`).
 *
 * Strictly isolated from Google Ads (`adwords` scope):
 * - Separate read-only Google OAuth (`webmasters.readonly`, `analytics.readonly`).
 * - Technical + AI Crawler Parity audit (`Googlebot`, `GPTBot`, `OAI-SearchBot`, `ClaudeBot`, `PerplexityBot`).
 * - Strict 5-state GEO citation summarizer (`Mention`, `Linked`, `Entailed`, `Recommended`, `Outcome`)
 *   with Wilson 95% confidence intervals and separate `errorCount` tracking (zero fake composite scores).
 */

export const SEO_DATE_PRESETS = ['last_7d', 'last_14d', 'last_30d', 'last_90d'] as const;
export type SeoDatePreset = (typeof SEO_DATE_PRESETS)[number];

export const SEO_DATE_PRESET_LABELS: Record<SeoDatePreset, string> = {
  last_7d: '7 ngày',
  last_14d: '14 ngày',
  last_30d: '30 ngày',
  last_90d: '90 ngày',
};

export const AI_CRAWLER_AGENTS = [
  'Googlebot',
  'GPTBot',
  'OAI-SearchBot',
  'ClaudeBot',
  'PerplexityBot',
] as const;

export type AiCrawlerAgent = (typeof AI_CRAWLER_AGENTS)[number];

export interface SeoGscSiteEntry {
  siteUrl: string;
  permissionLevel: string;
}

export interface SeoGeoStatusPayload {
  workspaceId: string;
  oauthConfigured: boolean;
  connected: boolean;
  status: 'connected' | 'ready_to_connect' | 'needs_reauth';
  scopes: string[];
  connectedAt: string | null;
  tokenExpiresAt: string | null;
  gscSites: SeoGscSiteEntry[];
  selectedGscSiteUrl: string | null;
  selectedGa4PropertyId: string | null;
}

export type SeoQueryOpportunityTag =
  | 'quick_win_4_15'
  | 'low_ctr_top3'
  | 'defend_top3'
  | 'monitor';

export interface SeoGscQueryRow {
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  opportunity: SeoQueryOpportunityTag;
}

export interface SeoGscPageRow {
  page: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface SeoGa4AiReferralSource {
  source: string;
  sessions: number;
  engagedSessions: number;
  conversions: number;
}

export interface SeoGeoOverviewPayload {
  workspaceId: string;
  datePreset: SeoDatePreset;
  syncedAt: string;
  cached: boolean;
  gsc: {
    connected: boolean;
    siteUrl: string | null;
    note: string | null;
    totals: {
      clicks: number;
      impressions: number;
      ctr: number;
      avgPosition: number | null;
    };
    topQueries: SeoGscQueryRow[];
    topPages: SeoGscPageRow[];
  };
  ga4: {
    connected: boolean;
    propertyId: string | null;
    note: string | null;
    organicSessions: number | null;
    organicUsers: number | null;
    organicConversions: number | null;
    aiReferralSessions: number | null;
    aiReferralSources: SeoGa4AiReferralSource[];
  };
}

export interface SeoAiCrawlerParityEntry {
  agent: AiCrawlerAgent;
  allowed: boolean;
  matchedRule: string | null;
  note: string;
}

export interface SeoAuditIssue {
  id: string;
  severity: 'critical' | 'warn' | 'pass';
  title: string;
  detail: string;
}

export interface SeoTechnicalAiAuditPayload {
  url: string;
  finalUrl: string;
  httpStatus: number;
  fetchedAt: string;
  html: {
    title: string | null;
    titleLength: number;
    metaDescription: string | null;
    metaDescriptionLength: number;
    canonical: string | null;
    h1Count: number;
    h1Samples: string[];
    robotsMeta: string | null;
    schemaTypes: string[];
    wordCountEstimate: number;
  };
  robotsTxt: {
    found: boolean;
    url: string;
    aiCrawlers: SeoAiCrawlerParityEntry[];
  };
  llmsTxt: {
    found: boolean;
    url: string;
    sizeBytes: number;
    eligibilityNote: string;
  };
  issues: SeoAuditIssue[];
}

export interface GeoCitationObservation {
  query: string;
  engine: string;
  status: 'ok' | 'error';
  mention: boolean;
  linked: boolean;
  entailed: boolean;
  recommended: boolean;
  outcome: boolean;
  evidenceRef: string | null;
  observedAt: string | null;
}

export interface GeoWilsonInterval {
  count: number;
  denominator: number;
  ratePct: number | null;
  ciLowPct: number | null;
  ciHighPct: number | null;
}

export interface GeoFiveStateSummary {
  totalRows: number;
  validDenominator: number;
  errorCount: number;
  states: {
    mention: GeoWilsonInterval;
    linked: GeoWilsonInterval;
    entailed: GeoWilsonInterval;
    recommended: GeoWilsonInterval;
    outcome: GeoWilsonInterval;
  };
}

export type MarketingSeoGeoErrorCode =
  | 'auth'
  | 'forbidden'
  | 'access_changed'
  | 'invalid_input'
  | 'declined'
  | 'expired'
  | 'unsupported'
  | 'unavailable'
  | 'not_configured'
  | 'rejected'
  | 'invalid-response';

export interface MarketingSeoGeoFailure {
  ok: false;
  error: MarketingSeoGeoErrorCode;
  reason?: string;
}

export type MarketingSeoGeoStatusResult =
  | { ok: true; status: SeoGeoStatusPayload }
  | MarketingSeoGeoFailure;

export type MarketingSeoGeoConnectResult =
  | { ok: true }
  | MarketingSeoGeoFailure;

export type MarketingSeoGeoOAuthEvent =
  | { ok: true; status: SeoGeoStatusPayload }
  | MarketingSeoGeoFailure;

export interface MarketingSeoGeoConfigInput {
  selectedGscSiteUrl?: string | null;
  selectedGa4PropertyId?: string | null;
}

export interface MarketingSeoGeoOverviewInput {
  datePreset?: SeoDatePreset;
  refresh?: boolean;
}

export type MarketingSeoGeoOverviewResult =
  | { ok: true; overview: SeoGeoOverviewPayload }
  | MarketingSeoGeoFailure;

export type MarketingSeoGeoAuditResult =
  | { ok: true; audit: SeoTechnicalAiAuditPayload }
  | MarketingSeoGeoFailure;

export type MarketingSeoGeoDisconnectResult =
  | { ok: true }
  | MarketingSeoGeoFailure;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Exact Wilson 95% confidence interval (`z = 1.96`) in 0..100 percentage points. */
export function computeGeoWilson95Interval(count: number, denominator: number): GeoWilsonInterval {
  const safeDenom = Math.max(0, Math.trunc(denominator));
  const safeCount = Math.max(0, Math.min(safeDenom, Math.trunc(count)));
  if (safeDenom === 0) {
    return { count: 0, denominator: 0, ratePct: null, ciLowPct: null, ciHighPct: null };
  }
  const p = safeCount / safeDenom;
  const z = 1.96;
  const z2 = z * z;
  const denom = 1 + z2 / safeDenom;
  const center = (p + z2 / (2 * safeDenom)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * safeDenom)) / safeDenom)) / denom;
  return {
    count: safeCount,
    denominator: safeDenom,
    ratePct: round1(p * 100),
    ciLowPct: round1(Math.max(0, center - half) * 100),
    ciHighPct: round1(Math.min(1, center + half) * 100),
  };
}

/**
 * Strict measurement.md 5-state GEO summarizer:
 * - Excludes `status === 'error'` rows from denominator and surfaces `errorCount` separately.
 * - Never collapses 5 states into a single composite score.
 */
export function summarizeGeoCitationSnapshot(rows: readonly GeoCitationObservation[]): GeoFiveStateSummary {
  const valid = rows.filter((r) => r.status === 'ok');
  const errorCount = rows.length - valid.length;
  const denom = valid.length;
  return {
    totalRows: rows.length,
    validDenominator: denom,
    errorCount,
    states: {
      mention: computeGeoWilson95Interval(valid.filter((r) => r.mention).length, denom),
      linked: computeGeoWilson95Interval(valid.filter((r) => r.linked).length, denom),
      entailed: computeGeoWilson95Interval(valid.filter((r) => r.entailed).length, denom),
      recommended: computeGeoWilson95Interval(valid.filter((r) => r.recommended).length, denom),
      outcome: computeGeoWilson95Interval(valid.filter((r) => r.outcome).length, denom),
    },
  };
}

const UNSAFE_JSON_TEXT = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
// Avoid redacting ISO dates or numeric URL path segments while still catching +/0/84 Vietnamese & intl phone numbers.
const PHONE_RE = /(?<![A-Za-z0-9/])(?:(?:\+|0)(?:\d[\s.()\-\u2010-\u2015]*){8,13}\d|84[35789](?:[\s.()\-\u2010-\u2015]*\d){8})(?![A-Za-z0-9])/g;

function cleanGeoCell(raw: unknown, maxLen: number, redactPhone = true): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw
    .normalize('NFKC')
    .replace(UNSAFE_JSON_TEXT, ' ')
    .replace(EMAIL_RE, '[redacted:email]');
  if (redactPhone) {
    s = s.replace(PHONE_RE, '[redacted:phone]');
  }
  s = s.replace(/\s+/g, ' ').trim().slice(0, maxLen);
  return s.length > 0 ? s : null;
}

const VALID_GEO_OK_STATUSES = new Set(['', 'ok', 'success']);

/**
 * Safely parses a local JSON snapshot exported by `growth.py`, Peec AI, or Otterly AI
 * into strict `GeoCitationObservation[]` (capped at 500 rows, Zero-PII scrubbed).
 * Uses a strict status allowlist (`ok`/`success`/omitted); any other status (`error`, `failed`,
 * `timeout`, `skipped`, `blocked`, `rate_limited`, `pending`, typos) is marked `'error'` so
 * failed/incomplete runs never inflate denominator `n` with false negatives.
 */
export function parseGeoSnapshotJson(rawJson: string): { ok: true; rows: GeoCitationObservation[] } | { ok: false; error: string } {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) {
    return { ok: false, error: 'Vui lòng dán hoặc tải file JSON snapshot GEO hợp lệ.' };
  }
  if (rawJson.length > 512_000) {
    return { ok: false, error: 'Snapshot JSON vượt quá giới hạn 500 KB.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'JSON không hợp lệ. Vui lòng kiểm tra cú pháp file snapshot.' };
  }
  const rawList: unknown[] | null = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { rows?: unknown }).rows)
      ? ((parsed as { rows: unknown[] }).rows)
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { observations?: unknown }).observations)
        ? ((parsed as { observations: unknown[] }).observations)
        : null));
  if (!rawList) {
    return { ok: false, error: 'JSON cần là mảng hoặc đối tượng chứa trường "rows" / "observations".' };
  }
  const rows: GeoCitationObservation[] = [];
  for (const item of rawList.slice(0, 500)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const query = cleanGeoCell(rec.query ?? rec.prompt, 180, true);
    if (!query) continue;
    const engine = cleanGeoCell(rec.engine ?? rec.platform ?? 'unknown', 48, true) ?? 'unknown';
    const status: 'ok' | 'error' =
      rec.status === undefined || rec.status === null
        ? 'ok'
        : (typeof rec.status === 'string' && VALID_GEO_OK_STATUSES.has(rec.status.trim().toLowerCase())
          ? 'ok'
          : 'error');
    const rawEvidence = rec.evidenceRef ?? rec.evidence_ref ?? rec.url;
    const isHttpsEvidence = typeof rawEvidence === 'string' && /^https:\/\//i.test(rawEvidence.trim());
    rows.push({
      query,
      engine,
      status,
      mention: rec.mention === true || rec.mentioned === true,
      linked: rec.linked === true || rec.cited === true,
      entailed: rec.entailed === true,
      recommended: rec.recommended === true,
      outcome: rec.outcome === true || rec.converted === true,
      evidenceRef: cleanGeoCell(rawEvidence, 260, !isHttpsEvidence),
      observedAt: cleanGeoCell(rec.observedAt ?? rec.observed_at ?? rec.timestamp, 40, false),
    });
  }
  if (rows.length === 0) {
    return { ok: false, error: 'Không tìm thấy dòng quan sát GEO hợp lệ nào (cần ít nhất trường "query").' };
  }
  return { ok: true, rows };
}
