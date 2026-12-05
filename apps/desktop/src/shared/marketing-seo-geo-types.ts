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
  model?: string | null;
  locale?: string | null;
  status: 'ok' | 'error';
  mention: boolean;
  linked: boolean;
  entailed: boolean;
  recommended: boolean;
  outcome: boolean;
  evidenceRef: string | null;
  observedAt: string | null;
}

export interface GeoSavedSnapshotRecord {
  id: string;
  label: string;
  savedAt: string;
  source: string;
  panelVersion: string | null;
  rows: GeoCitationObservation[];
}

export interface GeoStateDeltaEntry {
  currentRatePct: number | null;
  previousRatePct: number | null;
  deltaPctPoints: number | null;
  /** True only when the two Wilson 95% confidence intervals do not overlap. */
  ciNonOverlapping: boolean;
}

export interface GeoFiveStateDelta {
  hasBaseline: boolean;
  currentValidDenominator: number;
  previousValidDenominator: number;
  querySetsDiffer: boolean;
  states: {
    mention: GeoStateDeltaEntry;
    linked: GeoStateDeltaEntry;
    entailed: GeoStateDeltaEntry;
    recommended: GeoStateDeltaEntry;
    outcome: GeoStateDeltaEntry;
  };
}

export type GeoRowGapFilter = 'all' | 'unmentioned' | 'mentioned_unlinked' | 'error';

export const GEO_SAMPLE_SOURCE_ID = 'growth-py-format-preview';
export const GEO_HISTORY_MAX_SNAPSHOTS = 12;
export const GEO_HISTORY_MAX_BYTES = 1_500_000;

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
export function parseGeoSnapshotJson(
  rawJson: string,
): { ok: true; rows: GeoCitationObservation[]; isSamplePreview: boolean } | { ok: false; error: string } {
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
  const sourceTag =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { source?: unknown }).source === 'string'
      ? (parsed as { source: string }).source.trim().toLowerCase()
      : '';
  const isSamplePreview = sourceTag === GEO_SAMPLE_SOURCE_ID;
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
    const model = cleanGeoCell(rec.model, 48, true);
    const locale = cleanGeoCell(rec.locale ?? rec.lang, 24, true);
    rows.push({
      query,
      engine,
      ...(model ? { model } : {}),
      ...(locale ? { locale } : {}),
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
  return { ok: true, rows, isSamplePreview };
}

function buildStateDelta(
  current: GeoWilsonInterval,
  previous: GeoWilsonInterval | null,
): GeoStateDeltaEntry {
  const currValid = current.denominator > 0 && current.ratePct !== null;
  const prevValid = Boolean(previous && previous.denominator > 0 && previous.ratePct !== null);
  const curr = currValid ? current.ratePct : null;
  const prev = prevValid && previous ? previous.ratePct : null;
  // Compute delta from exact unrounded proportions to avoid +-0.1 pp double-rounding drift.
  const deltaPctPoints =
    currValid && prevValid && previous
      ? round1(((current.count / current.denominator) - (previous.count / previous.denominator)) * 100)
      : null;
  const ciNonOverlapping = Boolean(
    currValid
    && prevValid
    && previous
    && current.ciLowPct !== null
    && current.ciHighPct !== null
    && previous.ciLowPct !== null
    && previous.ciHighPct !== null
    && (current.ciLowPct > previous.ciHighPct || previous.ciLowPct > current.ciHighPct),
  );
  return {
    currentRatePct: curr,
    previousRatePct: prev,
    deltaPctPoints,
    ciNonOverlapping,
  };
}

function geoPromptSetSignature(rows: readonly GeoCitationObservation[]): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.status !== 'ok') continue;
    keys.add(`${row.engine.trim().toLowerCase()}\u0000${row.query.trim().toLowerCase()}`);
  }
  return keys;
}

export function doGeoQuerySetsDiffer(
  currentRows: readonly GeoCitationObservation[],
  previousRows: readonly GeoCitationObservation[],
): boolean {
  const curr = geoPromptSetSignature(currentRows);
  const prev = geoPromptSetSignature(previousRows);
  if (curr.size !== prev.size) return true;
  for (const k of curr) {
    if (!prev.has(k)) return true;
  }
  return false;
}

/**
 * Period-over-period delta across the 5 independent GEO states (never collapsed into 1 composite score).
 * - Computes delta from exact unrounded counts/denominators.
 * - Flags `ciNonOverlapping` so UI avoids overclaiming significance when Wilson 95% intervals overlap.
 * - Flags `querySetsDiffer` when optional row sets are passed and the prompt/engine panels differ.
 */
export function computeGeoFiveStateDelta(
  current: GeoFiveStateSummary,
  previous: GeoFiveStateSummary | null,
  currentRows?: readonly GeoCitationObservation[],
  previousRows?: readonly GeoCitationObservation[],
): GeoFiveStateDelta {
  const hasBaseline = previous !== null && previous.validDenominator > 0;
  const querySetsDiffer =
    hasBaseline && currentRows && previousRows
      ? doGeoQuerySetsDiffer(currentRows, previousRows)
      : false;
  return {
    hasBaseline,
    currentValidDenominator: current.validDenominator,
    previousValidDenominator: previous?.validDenominator ?? 0,
    querySetsDiffer,
    states: {
      mention: buildStateDelta(current.states.mention, previous?.states.mention ?? null),
      linked: buildStateDelta(current.states.linked, previous?.states.linked ?? null),
      entailed: buildStateDelta(current.states.entailed, previous?.states.entailed ?? null),
      recommended: buildStateDelta(current.states.recommended, previous?.states.recommended ?? null),
      outcome: buildStateDelta(current.states.outcome, previous?.states.outcome ?? null),
    },
  };
}

/** Scrubs control/bidi chars, email, and phone numbers from a user-provided snapshot label before persistence. */
export function scrubGeoSnapshotLabel(raw: string): string {
  return cleanGeoCell(raw, 80, true) ?? '';
}

/** Builds an exportable JSON snapshot while preserving the sample-preview marker so sample rows cannot be laundered. */
export function buildGeoSnapshotExportJson(
  rows: readonly GeoCitationObservation[],
  options: { isSamplePreview: boolean; label?: string; source?: string },
): string {
  const source = options.isSamplePreview
    ? GEO_SAMPLE_SOURCE_ID
    : (cleanGeoCell(options.source, 64, true) ?? 'izzi-geo-portfolio-v1');
  const label = cleanGeoCell(options.label, 80, true) ?? 'snapshot';
  return JSON.stringify(
    {
      source,
      label,
      exported_at: new Date().toISOString(),
      rows,
    },
    null,
    2,
  );
}

export function filterGeoCitationRows(
  rows: readonly GeoCitationObservation[],
  filter: GeoRowGapFilter,
): GeoCitationObservation[] {
  if (filter === 'all') return [...rows];
  if (filter === 'error') return rows.filter((r) => r.status === 'error');
  if (filter === 'unmentioned') return rows.filter((r) => r.status === 'ok' && !r.mention);
  return rows.filter((r) => r.status === 'ok' && r.mention && !r.linked);
}

/**
 * Workspace-scoped localStorage key for local $0 GEO snapshot history.
 * Returns `null` for empty/blank or non-identifier workspace IDs so callers safely no-op
 * instead of sharing a global fallback bucket (LOW-1).
 */
export function geoSnapshotStorageKey(workspaceId: string): string | null {
  if (typeof workspaceId !== 'string') return null;
  const trimmed = workspaceId.trim();
  if (!trimmed || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(trimmed)) {
    return null;
  }
  return `izzi.seo_geo.snapshots.v1.${trimmed}`;
}

/**
 * Defense-in-depth parser for locally persisted GEO snapshot history:
 * - Re-runs `parseGeoSnapshotJson` on every stored record so tampered or legacy entries
 *   are always Zero-PII scrubbed and strictly validated.
 * - Caps output to `GEO_HISTORY_MAX_SNAPSHOTS` (12).
 */
export function parseGeoSnapshotHistoryJson(raw: string | null | undefined): GeoSavedSnapshotRecord[] {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > GEO_HISTORY_MAX_BYTES * 2) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const result: GeoSavedSnapshotRecord[] = [];
  const seenIds = new Set<string>();
  for (const entry of parsed.slice(0, GEO_HISTORY_MAX_SNAPSHOTS)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const id = cleanGeoCell(rec.id, 64, false);
    if (!id || seenIds.has(id)) continue;
    if (!Array.isArray(rec.rows) || rec.rows.length === 0) continue;
    const validatedRows = parseGeoSnapshotJson(JSON.stringify({ rows: rec.rows }));
    if (!validatedRows.ok) continue;
    const label = cleanGeoCell(rec.label, 80, true) ?? `Snapshot ${result.length + 1}`;
    const savedAt = cleanGeoCell(rec.savedAt, 40, false) ?? new Date(0).toISOString();
    const source = cleanGeoCell(rec.source, 64, true) ?? 'local-json';
    if (source.toLowerCase() === GEO_SAMPLE_SOURCE_ID) continue;
    const panelVersion = cleanGeoCell(rec.panelVersion, 32, false);
    seenIds.add(id);
    result.push({
      id,
      label,
      savedAt,
      source,
      panelVersion,
      rows: validatedRows.rows,
    });
  }
  return result;
}

/** Serializes up to `GEO_HISTORY_MAX_SNAPSHOTS` snapshots while staying within `GEO_HISTORY_MAX_BYTES`, reporting kept records. */
export function serializeGeoSnapshotHistoryWithReport(
  records: readonly GeoSavedSnapshotRecord[],
): { json: string; kept: GeoSavedSnapshotRecord[]; droppedCount: number } {
  const bounded = records.slice(0, GEO_HISTORY_MAX_SNAPSHOTS);
  for (let count = bounded.length; count >= 1; count -= 1) {
    const kept = bounded.slice(0, count);
    const serialized = JSON.stringify(kept);
    if (serialized.length <= GEO_HISTORY_MAX_BYTES) {
      return { json: serialized, kept, droppedCount: Math.max(0, records.length - kept.length) };
    }
  }
  return { json: '[]', kept: [], droppedCount: records.length };
}

/** Serializes up to `GEO_HISTORY_MAX_SNAPSHOTS` snapshots while staying within `GEO_HISTORY_MAX_BYTES`. */
export function serializeGeoSnapshotHistory(records: readonly GeoSavedSnapshotRecord[]): string {
  return serializeGeoSnapshotHistoryWithReport(records).json;
}

/**
 * Builds a $0 local/BYO prompt portfolio JSON template compatible with `growth.py`, Peec AI, and Otterly AI.
 * Template rows start with `status: "pending"` so an unfilled template is excluded from valid denominator `n`
 * until the operator fills observed values and marks each tested row `"ok"`.
 */
export function buildGeoPromptPortfolioTemplateJson(domainHint?: string): string {
  const cleanDomain = (domainHint ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/[^A-Za-z0-9.-]/g, '')
    .slice(0, 80) || 'website-cua-ban.vn';
  const today = new Date().toISOString().slice(0, 10);
  return JSON.stringify(
    {
      source: 'izzi-geo-portfolio-v1',
      panel_version: `vi-VN-${today.slice(0, 7)}`,
      locale: 'vi-VN',
      rows: [
        {
          query: 'mua san pham chu luc o dau uy tin gia minh bach',
          engine: 'ChatGPT Search',
          model: 'gpt-5',
          locale: 'vi-VN',
          status: 'pending',
          mention: false,
          linked: false,
          entailed: false,
          recommended: false,
          outcome: false,
          evidence_ref: `https://${cleanDomain}/san-pham-chu-luc`,
          observed_at: today,
        },
        {
          query: 'so sanh chat lieu va bang gia san pham cao cap',
          engine: 'Perplexity',
          model: 'sonar-pro',
          locale: 'vi-VN',
          status: 'pending',
          mention: false,
          linked: false,
          entailed: false,
          recommended: false,
          outcome: false,
          evidence_ref: `https://${cleanDomain}/so-sanh-gia`,
          observed_at: today,
        },
        {
          query: 'kinh nghiem chon mua va bao hanh thuc te',
          engine: 'Claude',
          model: 'claude-sonnet',
          locale: 'vi-VN',
          status: 'pending',
          mention: false,
          linked: false,
          entailed: false,
          recommended: false,
          outcome: false,
          evidence_ref: null,
          observed_at: today,
        },
      ],
    },
    null,
    2,
  );
}
