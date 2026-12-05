/**
 * Unified Multi-Platform Ads Hub REST client over IzziAPI `/api/marketing/ads/*`.
 *
 * Security invariants:
 *   - Supabase access token is read in main and attached only in Authorization header.
 *   - Origin comes strictly from `resolveNativeMarketingBaseUrl`.
 *   - Every response is rebuilt from an explicit allowlist; Meta/Google/TikTok tokens
 *     never reach main/renderer responses.
 *   - Read-only reporting + guarded human-approved campaign mutations (pause/enable/daily budget
 *     capped at +30%/24h, zero campaign deletion) with server-side audit logging.
 *
 * @module main/marketing/marketing-ads-client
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
  AD_ACCOUNT_ID_PATTERN,
  ADS_CAMPAIGN_MUTATION_ACTIONS,
  ADS_DATE_PRESETS,
  ADS_HEALTH_STATUSES,
  ADS_IDEMPOTENCY_KEY_PATTERN,
  ADS_PROVIDERS,
  ADS_PROVIDER_LABELS,
  GOOGLE_AD_ACCOUNT_ID_PATTERN,
  GOOGLE_ADS_CHANNEL_TYPES,
  GOOGLE_ADS_PHASE0_LOCK_REASON,
  META_AD_ACCOUNT_ID_PATTERN,
  META_ENUM_CODE_PATTERN,
  META_NUMERIC_ID_PATTERN,
  TIKTOK_AD_ACCOUNT_ID_PATTERN,
  normalizeLegacyAdsProvider,
  sanitizeMetaThumbnailUrl,
  type AdsBlendedKpis,
  type AdsCampaignActionAuditEntry,
  type AdsCampaignMutationAction,
  type AdsCampaignMutationValue,
  type AdsDailyPoint,
  type AdsDatePreset,
  type AdsHealthStatus,
  type AdsOverviewPayload,
  type AdsPageBreakdown,
  type AdsProvider,
  type AdsProviderConnectionStatus,
  type AdsStatusPayload,
  type GoogleAdsChannelType,
  type GoogleKeywordQualityRow,
  type GoogleKeywordsPayload,
  type GooglePaidOrganicOpportunity,
  type GooglePaidOrganicPayload,
  type GooglePaidOrganicRow,
  type GooglePlacementRiskFlag,
  type GooglePlacementRow,
  type GooglePlacementsPayload,
  type GooglePlacementType,
  type GoogleQualityRating,
  type GoogleSearchTermRow,
  type GoogleSearchTermsPayload,
  type GoogleSearchTermWasteFlag,
  type MarketingAdsErrorCode,
  type MarketingAdsExecuteActionInput,
  type MarketingAdsGoogleDrilldownInput,
  type MarketingAdsMetaDrilldownInput,
  type MarketingAdsOverviewInput,
  type MarketingAdsSaveMetaAccountInput,
  type MarketingAdsSaveMetaAccountsInput,
  type MarketingAdsSaveProviderAccountInput,
  type MarketingAdsSaveProviderAccountsInput,
  type MetaAdRow,
  type MetaAdSetRow,
  type MetaAdSetsPayload,
  type MetaAdsPayload,
  type UnifiedAdAccount,
  type UnifiedAdCampaign,
  type UnifiedChannelRollup,
} from '../../shared/marketing-ads-types';
import { redactSensitiveText } from '../../shared/secret-pii-gate';
import { CARE_FACEBOOK_PAGE_ID_PATTERN } from '../customer-care/care-facebook-client';

export const MARKETING_ADS_ROOT = '/api/marketing/ads';
export const MARKETING_ADS_TIMEOUT_MS = 15_000;
export const MARKETING_ADS_SYNC_TIMEOUT_MS = 30_000;
const MAX_AUTHORIZE_URL = 4_096;
const FACEBOOK_DIALOG_PATH = /^\/(?:v\d{1,3}\.\d{1,2}\/)?dialog\/oauth\/?$/;
const GOOGLE_DIALOG_PATH = /^\/o\/oauth2\/v2\/auth\/?$/;
const TIKTOK_DIALOG_PATH = /^\/portal\/auth\/?$/;
const ZERO_WIDTH_TEXT = /[\u200b-\u200d\u2060]/g;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\u061c]/g;
const MAX_ACCOUNTS = 100;
const MAX_CAMPAIGNS = 2000;
const MAX_PAGES = 100;
const MAX_DAILY_POINTS = 120;
const MAX_SCOPES = 32;
const SCOPE_PATTERN = /^[a-z0-9._-]{3,64}$/i;
const GOOGLE_AUTH_SCOPE_PREFIX = 'https://www.googleapis.com/auth/';
const ALLOWED_FAILURE_REASONS = new Set<string>([
  'permission_missing',
  'write_permission_missing',
  'not_configured',
  'invalid_state',
  'invalid_code',
  'provider_rejected',
  'provider_unavailable',
  'provider_timeout',
  'workspace_not_found',
  'account_not_found',
  'campaign_not_found',
  'invalid_request',
  'token_expired',
  'reauth_required',
  'rate_limited',
  'refresh_too_soon',
  'budget_cap_exceeded',
  'budget_not_editable',
  'shared_budget_unsupported',
  'state_changed',
  'action_in_progress',
  'idempotency_conflict',
  'developer_token_not_approved',
  'exclusion_cap_exceeded',
  'channel_type_unsupported',
  'already_reverted',
  'google_exclusions_disabled',
  GOOGLE_ADS_PHASE0_LOCK_REASON,
]);
const CAMPAIGN_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const AD_ACCOUNT_DIGITS_PATTERN = /^[0-9]{5,30}$/;

export type MarketingAdsClientFailure = {
  ok: false;
  error: MarketingAdsErrorCode;
  reason?: string;
};

export type MarketingAdsClientResult<T> = { ok: true; value: T } | MarketingAdsClientFailure;

export interface MarketingAdsConnectStart {
  workspaceId: string;
  state: string;
  expiresAt: string;
  authorizeUrl: string;
}

export interface MarketingAdsMetaCallbackResult {
  workspaceId: string;
  adAccounts: UnifiedAdAccount[];
  scopes: string[];
}

const INVALID_REQUEST: MarketingAdsClientFailure = { ok: false, error: 'invalid_input' };
const INVALID_RESPONSE: MarketingAdsClientFailure = { ok: false, error: 'invalid-response' };

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return null;
  return value as Record<string, unknown>;
}

function isIso(value: unknown): value is string {
  return typeof value === 'string' && ISO_PATTERN.test(value) && Number.isFinite(Date.parse(value));
}

function isIsoOrNull(value: unknown): value is string | null {
  return value === null || isIso(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function sanitizeText(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(UNSAFE_TEXT, ' ').trim().slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : null;
}

function sanitizeOptionalText(value: unknown, maxLen: number): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(UNSAFE_TEXT, ' ').trim().slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : null;
}

function parseScopes(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= MAX_SCOPES) break;
    if (typeof item === 'number' && Number.isSafeInteger(item) && item > 0) {
      const normalized = `scope_${item}`;
      if (!out.includes(normalized)) out.push(normalized);
      continue;
    }
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    const normalized = trimmed.startsWith(GOOGLE_AUTH_SCOPE_PREFIX)
      ? trimmed.slice(GOOGLE_AUTH_SCOPE_PREFIX.length)
      : trimmed;
    if (!SCOPE_PATTERN.test(normalized)) continue;
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function parseProvider(value: unknown): AdsProvider | null {
  return normalizeLegacyAdsProvider(value);
}

function parseDatePreset(value: unknown): AdsDatePreset | null {
  return typeof value === 'string' && (ADS_DATE_PRESETS as readonly string[]).includes(value)
    ? value as AdsDatePreset
    : null;
}

function parseHealthStatus(value: unknown): AdsHealthStatus | null {
  return typeof value === 'string' && (ADS_HEALTH_STATUSES as readonly string[]).includes(value)
    ? value as AdsHealthStatus
    : null;
}

function parseAuthorizeUrl(provider: AdsProvider, value: unknown, state: string): string | null {
  if (typeof value !== 'string' || value.length > MAX_AUTHORIZE_URL) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (provider === 'facebook_ads') {
    if (url.hostname !== 'www.facebook.com' || !FACEBOOK_DIALOG_PATH.test(url.pathname)) return null;
  } else if (provider === 'youtube_ads') {
    if (url.hostname !== 'accounts.google.com' || !GOOGLE_DIALOG_PATH.test(url.pathname)) return null;
  } else if (provider === 'tiktok_ads') {
    if (url.hostname !== 'business-api.tiktok.com' || !TIKTOK_DIALOG_PATH.test(url.pathname)) return null;
  } else {
    return null;
  }
  return url.searchParams.get('state') === state ? url.toString() : null;
}

function matchesProviderAccountId(provider: AdsProvider, id: string): boolean {
  if (provider === 'facebook_ads') return META_AD_ACCOUNT_ID_PATTERN.test(id);
  if (provider === 'youtube_ads') return GOOGLE_AD_ACCOUNT_ID_PATTERN.test(id);
  return TIKTOK_AD_ACCOUNT_ID_PATTERN.test(id);
}

function parseAdAccount(raw: unknown): UnifiedAdAccount | null {
  const item = asRecord(raw);
  if (!item) return null;
  const id = typeof item.id === 'string' && AD_ACCOUNT_ID_PATTERN.test(item.id)
    ? item.id
    : null;
  const accountId = typeof item.accountId === 'string' && AD_ACCOUNT_DIGITS_PATTERN.test(item.accountId)
    ? item.accountId
    : null;
  const provider = parseProvider(item.provider);
  const name = sanitizeText(item.name, 200);
  const currency = sanitizeText(item.currency, 12);
  const timezoneName = sanitizeOptionalText(item.timezoneName, 80);
  const businessName = sanitizeOptionalText(item.businessName, 200);
  const defaultPageId = item.defaultPageId === null || item.defaultPageId === undefined
    ? null
    : (typeof item.defaultPageId === 'string' && CARE_FACEBOOK_PAGE_ID_PATTERN.test(item.defaultPageId)
      ? item.defaultPageId
      : undefined);
  if (
    !id || !accountId || !provider || !matchesProviderAccountId(provider, id) || !name || !currency
    || !isFiniteNumber(item.accountStatus) || !isFiniteNumber(item.amountSpent)
    || typeof item.enabled !== 'boolean'
    || timezoneName === undefined || businessName === undefined || defaultPageId === undefined
  ) {
    return null;
  }
  return {
    id,
    accountId,
    provider,
    name,
    accountStatus: item.accountStatus,
    currency,
    amountSpent: item.amountSpent,
    timezoneName,
    businessName,
    enabled: item.enabled,
    defaultPageId,
  };
}

function parseAdAccounts(value: unknown, expectedProvider?: AdsProvider): UnifiedAdAccount[] | null {
  if (!Array.isArray(value) || value.length > MAX_ACCOUNTS) return null;
  const out: UnifiedAdAccount[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const account = parseAdAccount(raw);
    if (!account || seen.has(account.id)) return null;
    if (expectedProvider && account.provider !== expectedProvider) return null;
    seen.add(account.id);
    out.push(account);
  }
  return out;
}

function defaultProviderStatus(provider: AdsProvider): AdsProviderConnectionStatus {
  return {
    provider,
    label: ADS_PROVIDER_LABELS[provider],
    connected: false,
    status: 'ready_to_connect',
    connectedAt: null,
    tokenExpiresAt: null,
    scopes: [],
    adAccounts: [],
  };
}

function parseProviderConnectionStatus(provider: AdsProvider, raw: unknown): AdsProviderConnectionStatus | null {
  const item = asRecord(raw);
  if (!item) return null;
  const parsedProvider = parseProvider(item.provider) ?? provider;
  if (parsedProvider !== provider) return null;
  const label = sanitizeText(item.label, 80) ?? ADS_PROVIDER_LABELS[provider];
  if (typeof item.connected !== 'boolean') return null;
  if (item.status !== 'connected' && item.status !== 'ready_to_connect' && item.status !== 'needs_reauth') return null;
  if (!isIsoOrNull(item.connectedAt ?? null) || !isIsoOrNull(item.tokenExpiresAt ?? null)) return null;
  const scopes = item.scopes === undefined ? [] : parseScopes(item.scopes);
  const adAccounts = item.adAccounts === undefined ? [] : parseAdAccounts(item.adAccounts, provider);
  if (!scopes || !adAccounts) return null;
  return {
    provider,
    label,
    connected: item.connected,
    status: item.status,
    ...(typeof item.canMutate === 'boolean' ? { canMutate: item.canMutate } : {}),
    ...(typeof item.canMutateExclusions === 'boolean' ? { canMutateExclusions: item.canMutateExclusions } : {}),
    connectedAt: (item.connectedAt as string | null | undefined) ?? null,
    tokenExpiresAt: (item.tokenExpiresAt as string | null | undefined) ?? null,
    scopes,
    adAccounts,
  };
}

function parseCampaignPageMap(value: unknown): Record<string, string> | null {
  if (value === undefined || value === null) return {};
  const record = asRecord(value);
  if (!record) return null;
  const entries = Object.entries(record);
  if (entries.length > MAX_CAMPAIGNS) return null;
  const out: Record<string, string> = {};
  for (const [campaignId, pageId] of entries) {
    if (!CAMPAIGN_ID_PATTERN.test(campaignId)) return null;
    if (typeof pageId !== 'string' || !CARE_FACEBOOK_PAGE_ID_PATTERN.test(pageId)) return null;
    out[campaignId] = pageId;
  }
  return out;
}

function parseStatusPayload(body: unknown, workspaceId: string): AdsStatusPayload | null {
  const envelope = asRecord(body);
  if (!envelope || envelope.success !== true || envelope.workspaceId !== workspaceId) return null;
  const rawProviders = asRecord(envelope.providers);
  if (!rawProviders) return null;
  const providers = {} as Record<AdsProvider, AdsProviderConnectionStatus>;
  for (const provider of ADS_PROVIDERS) {
    const rawProviderEntry = provider === 'youtube_ads'
      ? (rawProviders.youtube_ads ?? rawProviders.google_ads)
      : rawProviders[provider];
    if (rawProviderEntry === undefined) {
      providers[provider] = defaultProviderStatus(provider);
    } else {
      const parsed = parseProviderConnectionStatus(provider, rawProviderEntry);
      if (!parsed) {
        if (provider === 'facebook_ads') return null;
        providers[provider] = {
          ...defaultProviderStatus(provider),
          status: 'needs_reauth',
        };
      } else {
        providers[provider] = parsed;
      }
    }
  }
  const campaignPageMap = parseCampaignPageMap(envelope.campaignPageMap);
  if (!campaignPageMap) return null;
  return { workspaceId, providers, campaignPageMap };
}

function parseChannelRollup(raw: unknown): UnifiedChannelRollup | null {
  const item = asRecord(raw);
  if (!item) return null;
  const provider = parseProvider(item.provider);
  if (!provider) return null;
  const label = sanitizeText(item.label, 80) ?? ADS_PROVIDER_LABELS[provider];
  if (item.status !== 'connected' && item.status !== 'ready_to_connect' && item.status !== 'error') return null;
  if (
    !isCount(item.adAccountsCount)
    || !isCount(item.activeCampaignsCount)
    || !isFiniteNumber(item.spend)
    || !isFiniteNumber(item.impressions)
    || !isFiniteNumber(item.clicks)
    || !isFiniteNumber(item.reach)
    || !isFiniteNumber(item.ctr)
    || !isFiniteNumber(item.cpc)
    || !isFiniteNumber(item.cpm)
    || !isFiniteNumber(item.messagingConversations)
    || !(item.costPerMessagingConversation === null || isFiniteNumber(item.costPerMessagingConversation))
    || !(item.crmPhoneLeads === null || isFiniteNumber(item.crmPhoneLeads))
    || !(item.costPerPhoneLead === null || isFiniteNumber(item.costPerPhoneLead))
  ) {
    return null;
  }
  return {
    provider,
    label,
    status: item.status,
    adAccountsCount: item.adAccountsCount,
    activeCampaignsCount: item.activeCampaignsCount,
    spend: item.spend,
    impressions: item.impressions,
    clicks: item.clicks,
    reach: item.reach,
    ctr: item.ctr,
    cpc: item.cpc,
    cpm: item.cpm,
    messagingConversations: item.messagingConversations,
    costPerMessagingConversation: item.costPerMessagingConversation,
    crmPhoneLeads: item.crmPhoneLeads,
    costPerPhoneLead: item.costPerPhoneLead,
  };
}

const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;

function parseCurrencyAmountMap(raw: unknown): Record<string, number> | undefined {
  if (raw === undefined || raw === null) return undefined;
  const record = asRecord(raw);
  if (!record) return undefined;
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(record)) {
    const code = key.trim().toUpperCase();
    if (!CURRENCY_CODE_PATTERN.test(code) || !isFiniteNumber(val)) continue;
    out[code] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parsePageBreakdown(raw: unknown): AdsPageBreakdown | null {
  const item = asRecord(raw);
  if (!item) return null;
  if (typeof item.pageId !== 'string' || !CARE_FACEBOOK_PAGE_ID_PATTERN.test(item.pageId)) return null;
  const pageName = sanitizeOptionalText(item.pageName, 200);
  if (
    pageName === undefined
    || !isFiniteNumber(item.spend)
    || !isFiniteNumber(item.impressions)
    || !isFiniteNumber(item.clicks)
    || !isFiniteNumber(item.messagingConversations)
    || !(item.costPerMessagingConversation === null || isFiniteNumber(item.costPerMessagingConversation))
    || !isFiniteNumber(item.crmPhoneLeads)
    || !(item.costPerPhoneLead === null || isFiniteNumber(item.costPerPhoneLead))
    || !(item.phoneCaptureRate === null || isFiniteNumber(item.phoneCaptureRate))
    || !isFiniteNumber(item.crmDeposits)
    || !(item.costPerDeposit === null || isFiniteNumber(item.costPerDeposit))
    || !isCount(item.campaignsCount)
  ) {
    return null;
  }
  const originalSpendByCurrency = parseCurrencyAmountMap(item.originalSpendByCurrency);
  return {
    pageId: item.pageId,
    pageName,
    spend: item.spend,
    ...(originalSpendByCurrency ? { originalSpendByCurrency } : {}),
    impressions: item.impressions,
    clicks: item.clicks,
    messagingConversations: item.messagingConversations,
    costPerMessagingConversation: item.costPerMessagingConversation,
    crmPhoneLeads: item.crmPhoneLeads,
    costPerPhoneLead: item.costPerPhoneLead,
    phoneCaptureRate: item.phoneCaptureRate,
    crmDeposits: item.crmDeposits,
    costPerDeposit: item.costPerDeposit,
    campaignsCount: item.campaignsCount,
  };
}

function parseCampaign(raw: unknown): UnifiedAdCampaign | null {
  const item = asRecord(raw);
  if (!item) return null;
  const id = typeof item.id === 'string' && CAMPAIGN_ID_PATTERN.test(item.id) ? item.id : null;
  const adAccountId = typeof item.adAccountId === 'string' && AD_ACCOUNT_ID_PATTERN.test(item.adAccountId)
    ? item.adAccountId
    : null;
  const adAccountName = sanitizeText(item.adAccountName, 200);
  const provider = parseProvider(item.provider);
  const name = sanitizeText(item.name, 240);
  const status = sanitizeText(item.status, 64);
  const effectiveStatus = sanitizeText(item.effectiveStatus, 64);
  const objective = sanitizeOptionalText(item.objective, 120);
  const optimizationGoal = typeof item.optimizationGoal === 'string' && META_ENUM_CODE_PATTERN.test(item.optimizationGoal.trim().toUpperCase())
    ? item.optimizationGoal.trim().toUpperCase()
    : (item.optimizationGoal === null ? null : undefined);
  const destinationType = typeof item.destinationType === 'string' && META_ENUM_CODE_PATTERN.test(item.destinationType.trim().toUpperCase())
    ? item.destinationType.trim().toUpperCase()
    : (item.destinationType === null ? null : undefined);
  const pageId = item.pageId === null || item.pageId === undefined
    ? null
    : (typeof item.pageId === 'string' && CARE_FACEBOOK_PAGE_ID_PATTERN.test(item.pageId) ? item.pageId : undefined);
  const pageName = sanitizeOptionalText(item.pageName, 200);
  const health = parseHealthStatus(item.health);
  if (
    !id || !adAccountId || !adAccountName || !provider || !matchesProviderAccountId(provider, adAccountId)
    || !name || !status || !effectiveStatus
    || objective === undefined || pageId === undefined || pageName === undefined || !health
    || !(item.dailyBudget === null || isFiniteNumber(item.dailyBudget))
    || !(item.lifetimeBudget === null || isFiniteNumber(item.lifetimeBudget))
    || !isFiniteNumber(item.spend)
    || !isFiniteNumber(item.impressions)
    || !isFiniteNumber(item.clicks)
    || !isFiniteNumber(item.reach)
    || !isFiniteNumber(item.ctr)
    || !isFiniteNumber(item.cpc)
    || !isFiniteNumber(item.cpm)
    || !isFiniteNumber(item.frequency)
    || !isFiniteNumber(item.messagingConversations)
    || !(item.costPerMessagingConversation === null || isFiniteNumber(item.costPerMessagingConversation))
    || !Array.isArray(item.healthReasons) || item.healthReasons.length > 12
  ) {
    return null;
  }
  const healthReasons: string[] = [];
  for (const reason of item.healthReasons) {
    const clean = sanitizeText(reason, 64);
    if (!clean) return null;
    healthReasons.push(clean);
  }
  const currency = typeof item.currency === 'string' && CURRENCY_CODE_PATTERN.test(item.currency.trim().toUpperCase())
    ? item.currency.trim().toUpperCase()
    : undefined;
  const originalSpend = isFiniteNumber(item.originalSpend) ? item.originalSpend : undefined;
  const originalCostPerMessagingConversation =
    item.originalCostPerMessagingConversation === null || isFiniteNumber(item.originalCostPerMessagingConversation)
      ? item.originalCostPerMessagingConversation
      : undefined;
  const rawChannelType = typeof item.channelType === 'string' ? item.channelType.trim().toUpperCase() : '';
  const channelType: GoogleAdsChannelType | undefined =
    rawChannelType && (GOOGLE_ADS_CHANNEL_TYPES as readonly string[]).includes(rawChannelType)
      ? (rawChannelType as GoogleAdsChannelType)
      : undefined;
  const biddingStrategyType =
    typeof item.biddingStrategyType === 'string' && /^[A-Z0-9_]{1,64}$/.test(item.biddingStrategyType.trim().toUpperCase())
      ? item.biddingStrategyType.trim().toUpperCase()
      : undefined;
  const optNonNeg = (v: unknown): number | undefined => (isFiniteNumber(v) && v >= 0 ? v : undefined);
  const optNullNonNeg = (v: unknown): number | null | undefined => (
    v === null ? null : (isFiniteNumber(v) && v >= 0 ? v : undefined)
  );
  // Enforce percentage unit contract [0, 100] on rates & impression shares (closes M3).
  const optNullRatePct = (v: unknown): number | null | undefined => (
    v === null ? null : (isFiniteNumber(v) && v >= 0 && v <= 100 ? v : undefined)
  );
  const conversions = optNonNeg(item.conversions);
  const conversionsValue = optNonNeg(item.conversionsValue);
  const costPerConversion = optNullNonNeg(item.costPerConversion);
  const videoTrueViewViews = optNonNeg(item.videoTrueViewViews);
  const videoTrueViewViewRate = optNullRatePct(item.videoTrueViewViewRate);
  const averageCpv = optNullNonNeg(item.averageCpv);
  const videoQuartileP25Rate = optNullRatePct(item.videoQuartileP25Rate);
  const videoQuartileP50Rate = optNullRatePct(item.videoQuartileP50Rate);
  const videoQuartileP75Rate = optNullRatePct(item.videoQuartileP75Rate);
  const videoQuartileP100Rate = optNullRatePct(item.videoQuartileP100Rate);
  const searchImpressionShare = optNullRatePct(item.searchImpressionShare);
  const searchBudgetLostImpressionShare = optNullRatePct(item.searchBudgetLostImpressionShare);
  const searchRankLostImpressionShare = optNullRatePct(item.searchRankLostImpressionShare);
  return {
    id,
    adAccountId,
    adAccountName,
    provider,
    ...(channelType ? { channelType } : {}),
    ...(biddingStrategyType !== undefined ? { biddingStrategyType } : {}),
    name,
    status,
    effectiveStatus,
    objective,
    ...(optimizationGoal !== undefined ? { optimizationGoal } : {}),
    ...(destinationType !== undefined ? { destinationType } : {}),
    dailyBudget: item.dailyBudget,
    lifetimeBudget: item.lifetimeBudget,
    pageId,
    pageName,
    ...(currency ? { currency } : {}),
    ...(originalSpend !== undefined ? { originalSpend } : {}),
    ...(originalCostPerMessagingConversation !== undefined ? { originalCostPerMessagingConversation } : {}),
    spend: item.spend,
    impressions: item.impressions,
    clicks: item.clicks,
    reach: item.reach,
    ctr: item.ctr,
    cpc: item.cpc,
    cpm: item.cpm,
    frequency: item.frequency,
    messagingConversations: item.messagingConversations,
    costPerMessagingConversation: item.costPerMessagingConversation,
    ...(conversions !== undefined ? { conversions } : {}),
    ...(conversionsValue !== undefined ? { conversionsValue } : {}),
    ...(costPerConversion !== undefined ? { costPerConversion } : {}),
    ...(videoTrueViewViews !== undefined ? { videoTrueViewViews } : {}),
    ...(videoTrueViewViewRate !== undefined ? { videoTrueViewViewRate } : {}),
    ...(averageCpv !== undefined ? { averageCpv } : {}),
    ...(videoQuartileP25Rate !== undefined ? { videoQuartileP25Rate } : {}),
    ...(videoQuartileP50Rate !== undefined ? { videoQuartileP50Rate } : {}),
    ...(videoQuartileP75Rate !== undefined ? { videoQuartileP75Rate } : {}),
    ...(videoQuartileP100Rate !== undefined ? { videoQuartileP100Rate } : {}),
    ...(searchImpressionShare !== undefined ? { searchImpressionShare } : {}),
    ...(searchBudgetLostImpressionShare !== undefined ? { searchBudgetLostImpressionShare } : {}),
    ...(searchRankLostImpressionShare !== undefined ? { searchRankLostImpressionShare } : {}),
    health,
    healthReasons,
  };
}

function parseDailyPoint(raw: unknown): AdsDailyPoint | null {
  const item = asRecord(raw);
  if (!item) return null;
  if (typeof item.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) return null;
  if (
    !isFiniteNumber(item.spend)
    || !isFiniteNumber(item.impressions)
    || !isFiniteNumber(item.clicks)
    || !isFiniteNumber(item.messagingConversations)
    || !isFiniteNumber(item.crmPhoneLeads)
  ) {
    return null;
  }
  return {
    date: item.date,
    spend: item.spend,
    impressions: item.impressions,
    clicks: item.clicks,
    messagingConversations: item.messagingConversations,
    crmPhoneLeads: item.crmPhoneLeads,
    ...(isFiniteNumber(item.conversions) && item.conversions >= 0 ? { conversions: item.conversions } : {}),
    ...(isFiniteNumber(item.videoTrueViewViews) && item.videoTrueViewViews >= 0
      ? { videoTrueViewViews: item.videoTrueViewViews }
      : {}),
  };
}

function parseBlended(raw: unknown): AdsBlendedKpis | null {
  const item = asRecord(raw);
  if (!item) return null;
  if (
    !isFiniteNumber(item.spend)
    || !isFiniteNumber(item.impressions)
    || !isFiniteNumber(item.clicks)
    || !isFiniteNumber(item.reach)
    || !isFiniteNumber(item.ctr)
    || !isFiniteNumber(item.cpc)
    || !isFiniteNumber(item.cpm)
    || !isFiniteNumber(item.messagingConversations)
    || !(item.costPerMessagingConversation === null || isFiniteNumber(item.costPerMessagingConversation))
    || !isFiniteNumber(item.crmPhoneLeads)
    || !(item.costPerPhoneLead === null || isFiniteNumber(item.costPerPhoneLead))
    || !(item.phoneCaptureRate === null || isFiniteNumber(item.phoneCaptureRate))
    || !isFiniteNumber(item.crmDeposits)
    || !(item.costPerDeposit === null || isFiniteNumber(item.costPerDeposit))
  ) {
    return null;
  }
  return {
    spend: item.spend,
    impressions: item.impressions,
    clicks: item.clicks,
    reach: item.reach,
    ctr: item.ctr,
    cpc: item.cpc,
    cpm: item.cpm,
    messagingConversations: item.messagingConversations,
    costPerMessagingConversation: item.costPerMessagingConversation,
    crmPhoneLeads: item.crmPhoneLeads,
    costPerPhoneLead: item.costPerPhoneLead,
    phoneCaptureRate: item.phoneCaptureRate,
    ...(isFiniteNumber(item.attributedCrmPhoneLeads)
      ? { attributedCrmPhoneLeads: item.attributedCrmPhoneLeads }
      : {}),
    ...(isFiniteNumber(item.unattributedCrmPhoneLeads)
      ? { unattributedCrmPhoneLeads: item.unattributedCrmPhoneLeads }
      : {}),
    ...(item.attributedCostPerPhoneLead === null || isFiniteNumber(item.attributedCostPerPhoneLead)
      ? { attributedCostPerPhoneLead: item.attributedCostPerPhoneLead }
      : {}),
    ...(item.attributedPhoneCaptureRate === null || isFiniteNumber(item.attributedPhoneCaptureRate)
      ? { attributedPhoneCaptureRate: item.attributedPhoneCaptureRate }
      : {}),
    crmDeposits: item.crmDeposits,
    costPerDeposit: item.costPerDeposit,
  };
}

function parseOverviewPayload(body: unknown, workspaceId: string): AdsOverviewPayload | null {
  const envelope = asRecord(body);
  if (!envelope || envelope.success !== true || envelope.workspaceId !== workspaceId) return null;
  const datePreset = parseDatePreset(envelope.datePreset);
  const platform = envelope.platform === 'all' ? 'all' : parseProvider(envelope.platform);
  const accountId = envelope.accountId === null || envelope.accountId === undefined
    ? null
    : (typeof envelope.accountId === 'string' && AD_ACCOUNT_ID_PATTERN.test(envelope.accountId)
      ? envelope.accountId
      : undefined);
  const pageId = envelope.pageId === null || envelope.pageId === undefined
    ? null
    : (typeof envelope.pageId === 'string' && CARE_FACEBOOK_PAGE_ID_PATTERN.test(envelope.pageId)
      ? envelope.pageId
      : undefined);
  if (!datePreset || !platform || accountId === undefined || pageId === undefined) return null;
  if (!isIso(envelope.syncedAt) || typeof envelope.cached !== 'boolean') return null;
  if (!Array.isArray(envelope.connectedProviders) || envelope.connectedProviders.length > ADS_PROVIDERS.length) {
    return null;
  }
  const connectedProviders: AdsProvider[] = [];
  for (const item of envelope.connectedProviders) {
    const p = parseProvider(item);
    if (!p) return null;
    if (!connectedProviders.includes(p)) connectedProviders.push(p);
  }
  const blended = parseBlended(envelope.blended);
  const accounts = parseAdAccounts(envelope.accounts);
  if (!blended || !accounts) return null;
  if (
    !Array.isArray(envelope.channels) || envelope.channels.length > ADS_PROVIDERS.length
    || !Array.isArray(envelope.pages) || envelope.pages.length > MAX_PAGES
    || !Array.isArray(envelope.campaigns) || envelope.campaigns.length > MAX_CAMPAIGNS
    || !Array.isArray(envelope.daily) || envelope.daily.length > MAX_DAILY_POINTS
  ) {
    return null;
  }
  const channels: UnifiedChannelRollup[] = [];
  const seenChannelProviders = new Set<AdsProvider>();
  for (const raw of envelope.channels) {
    const c = parseChannelRollup(raw);
    if (!c) return null;
    if (seenChannelProviders.has(c.provider)) continue;
    seenChannelProviders.add(c.provider);
    channels.push(c);
  }
  const pages: AdsPageBreakdown[] = [];
  for (const raw of envelope.pages) {
    const p = parsePageBreakdown(raw);
    if (!p) return null;
    pages.push(p);
  }
  const campaigns: UnifiedAdCampaign[] = [];
  for (const raw of envelope.campaigns) {
    const c = parseCampaign(raw);
    if (!c) return null;
    campaigns.push(c);
  }
  const daily: AdsDailyPoint[] = [];
  for (const raw of envelope.daily) {
    const d = parseDailyPoint(raw);
    if (!d) return null;
    daily.push(d);
  }
  let dailyByChannelType: AdsOverviewPayload['dailyByChannelType'];
  const rawDailySplit = asRecord(envelope.dailyByChannelType);
  if (rawDailySplit) {
    const split: NonNullable<AdsOverviewPayload['dailyByChannelType']> = {};
    for (const key of ['search_pmax', 'youtube_video'] as const) {
      if (Array.isArray(rawDailySplit[key])) {
        const rawArr = rawDailySplit[key] as unknown[];
        const pts: AdsDailyPoint[] = [];
        for (const rawPt of rawArr.slice(0, MAX_DAILY_POINTS)) {
          const parsedPt = parseDailyPoint(rawPt);
          if (parsedPt) pts.push(parsedPt);
        }
        // Reject corrupted all-invalid split arrays so UI never claims an exact split over empty data (closes L3).
        if (pts.length > 0 || rawArr.length === 0) {
          split[key] = pts;
        }
      }
    }
    if (split.search_pmax || split.youtube_video) {
      dailyByChannelType = split;
    }
  }
  const reportingCurrency =
    typeof envelope.reportingCurrency === 'string' && CURRENCY_CODE_PATTERN.test(envelope.reportingCurrency.trim().toUpperCase())
      ? envelope.reportingCurrency.trim().toUpperCase()
      : 'VND';
  const fxRates = parseCurrencyAmountMap(envelope.fxRates);
  const hasMixedCurrencies = typeof envelope.hasMixedCurrencies === 'boolean' ? envelope.hasMixedCurrencies : undefined;
  return {
    workspaceId,
    datePreset,
    platform,
    accountId,
    pageId,
    reportingCurrency,
    ...(fxRates ? { fxRates } : {}),
    ...(hasMixedCurrencies !== undefined ? { hasMixedCurrencies } : {}),
    syncedAt: envelope.syncedAt,
    cached: envelope.cached,
    connectedProviders,
    blended,
    channels,
    accounts,
    pages,
    campaigns,
    daily,
    ...(dailyByChannelType ? { dailyByChannelType } : {}),
  };
}

const MAX_DRILLDOWN_ROWS = 200;

function sanitizeRedactedTelemetryText(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  // LOW-2: Strip zero-width & control/bidi characters BEFORE redacting so obfuscated PII is caught.
  const preCleaned = value
    .replace(ZERO_WIDTH_TEXT, '')
    .replace(UNSAFE_TEXT, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!preCleaned) return null;
  const redacted = redactSensitiveText(preCleaned).text.trim().slice(0, maxLen);
  return redacted.length > 0 ? redacted : null;
}

function sanitizeOptionalHttpUrl(value: unknown, maxLen = 300): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(UNSAFE_TEXT, '').trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    return parsed.toString().slice(0, maxLen);
  } catch {
    return null;
  }
}

function parseGoogleChannelTypeStrict(value: unknown): GoogleAdsChannelType {
  if (typeof value !== 'string') return 'UNKNOWN';
  const upper = value.trim().toUpperCase();
  return (GOOGLE_ADS_CHANNEL_TYPES as readonly string[]).includes(upper)
    ? (upper as GoogleAdsChannelType)
    : 'UNKNOWN';
}

function parseGoogleQualityRating(value: unknown): GoogleQualityRating {
  if (value === 'BELOW_AVERAGE' || value === 'AVERAGE' || value === 'ABOVE_AVERAGE') return value;
  return 'UNKNOWN';
}

function parseGooglePlacementType(value: unknown): GooglePlacementType {
  if (
    value === 'YOUTUBE_VIDEO'
    || value === 'YOUTUBE_CHANNEL'
    || value === 'MOBILE_APPLICATION'
    || value === 'MOBILE_APP_CATEGORY'
    || value === 'WEBSITE'
    || value === 'GOOGLE_PRODUCTS'
  ) {
    return value;
  }
  return 'UNKNOWN';
}

function parseGoogleSearchTermsPayload(body: unknown, workspaceId: string): GoogleSearchTermsPayload | null {
  const envelope = asRecord(body);
  if (!envelope || envelope.success !== true || envelope.workspaceId !== workspaceId) return null;
  const datePreset = parseDatePreset(envelope.datePreset);
  const summary = asRecord(envelope.summary);
  if (!datePreset || !isIso(envelope.syncedAt) || typeof envelope.cached !== 'boolean' || !summary || !Array.isArray(envelope.rows)) {
    return null;
  }
  const accountId = envelope.accountId === null || envelope.accountId === undefined
    ? null
    : (typeof envelope.accountId === 'string' && GOOGLE_AD_ACCOUNT_ID_PATTERN.test(envelope.accountId) ? envelope.accountId : undefined);
  const campaignId = envelope.campaignId === null || envelope.campaignId === undefined
    ? null
    : (typeof envelope.campaignId === 'string' && CAMPAIGN_ID_PATTERN.test(envelope.campaignId) ? envelope.campaignId : undefined);
  if (accountId === undefined || campaignId === undefined) return null;
  const rows: GoogleSearchTermRow[] = [];
  for (const raw of envelope.rows.slice(0, MAX_DRILLDOWN_ROWS)) {
    const item = asRecord(raw);
    if (!item) continue;
    const searchTerm = sanitizeRedactedTelemetryText(item.searchTerm, 180);
    const rowAccId = typeof item.adAccountId === 'string' && GOOGLE_AD_ACCOUNT_ID_PATTERN.test(item.adAccountId) ? item.adAccountId : null;
    const rowCampId = typeof item.campaignId === 'string' && CAMPAIGN_ID_PATTERN.test(item.campaignId) ? item.campaignId : null;
    if (!searchTerm || !rowAccId || !rowCampId || !isFiniteNumber(item.spend) || !isFiniteNumber(item.impressions) || !isFiniteNumber(item.clicks)) {
      continue;
    }
    const status = item.status === 'ADDED' || item.status === 'EXCLUDED' || item.status === 'ADDED_EXCLUDED' || item.status === 'NONE'
      ? item.status
      : 'UNKNOWN';
    const wasteFlag: GoogleSearchTermWasteFlag =
      item.wasteFlag === 'zero_conv_spend' || item.wasteFlag === 'negative_intent_vn' ? item.wasteFlag : 'none';
    rows.push({
      searchTerm,
      status,
      adAccountId: rowAccId,
      adAccountName: sanitizeRedactedTelemetryText(item.adAccountName, 160) ?? rowAccId,
      campaignId: rowCampId,
      campaignName: sanitizeRedactedTelemetryText(item.campaignName, 200) ?? rowCampId,
      channelType: parseGoogleChannelTypeStrict(item.channelType),
      adGroupId: sanitizeOptionalText(item.adGroupId, 64) ?? null,
      adGroupName: sanitizeRedactedTelemetryText(item.adGroupName, 160),
      impressions: Math.max(0, Math.round(item.impressions)),
      clicks: Math.max(0, Math.round(item.clicks)),
      ctr: isFiniteNumber(item.ctr) ? Math.max(0, item.ctr) : 0,
      spend: Math.max(0, item.spend),
      cpc: isFiniteNumber(item.cpc) ? Math.max(0, item.cpc) : 0,
      conversions: isFiniteNumber(item.conversions) ? Math.max(0, item.conversions) : 0,
      conversionsValue: isFiniteNumber(item.conversionsValue) ? Math.max(0, item.conversionsValue) : 0,
      costPerConversion: isFiniteNumber(item.costPerConversion) && item.costPerConversion >= 0 ? item.costPerConversion : null,
      wasteFlag,
    });
  }
  const reportingCurrency =
    typeof envelope.reportingCurrency === 'string' && CURRENCY_CODE_PATTERN.test(envelope.reportingCurrency.trim().toUpperCase())
      ? envelope.reportingCurrency.trim().toUpperCase()
      : 'VND';
  return {
    workspaceId,
    datePreset,
    accountId,
    campaignId,
    reportingCurrency,
    syncedAt: envelope.syncedAt,
    cached: envelope.cached,
    summary: {
      totalTermsCount: isFiniteNumber(summary.totalTermsCount) ? Math.max(0, Math.round(summary.totalTermsCount)) : rows.length,
      zeroConversionTermsCount: isFiniteNumber(summary.zeroConversionTermsCount) ? Math.max(0, Math.round(summary.zeroConversionTermsCount)) : 0,
      negativeIntentTermsCount: isFiniteNumber(summary.negativeIntentTermsCount) ? Math.max(0, Math.round(summary.negativeIntentTermsCount)) : 0,
      totalSpendVnd: isFiniteNumber(summary.totalSpendVnd) ? Math.max(0, summary.totalSpendVnd) : 0,
      wastedSpendVnd: isFiniteNumber(summary.wastedSpendVnd) ? Math.max(0, summary.wastedSpendVnd) : 0,
      wastedSpendPct: isFiniteNumber(summary.wastedSpendPct) ? Math.max(0, summary.wastedSpendPct) : 0,
    },
    rows,
  };
}

function parseGoogleKeywordsPayload(body: unknown, workspaceId: string): GoogleKeywordsPayload | null {
  const envelope = asRecord(body);
  if (!envelope || envelope.success !== true || envelope.workspaceId !== workspaceId) return null;
  const datePreset = parseDatePreset(envelope.datePreset);
  const summary = asRecord(envelope.summary);
  if (!datePreset || !isIso(envelope.syncedAt) || typeof envelope.cached !== 'boolean' || !summary || !Array.isArray(envelope.rows)) {
    return null;
  }
  const accountId = envelope.accountId === null || envelope.accountId === undefined
    ? null
    : (typeof envelope.accountId === 'string' && GOOGLE_AD_ACCOUNT_ID_PATTERN.test(envelope.accountId) ? envelope.accountId : undefined);
  const campaignId = envelope.campaignId === null || envelope.campaignId === undefined
    ? null
    : (typeof envelope.campaignId === 'string' && CAMPAIGN_ID_PATTERN.test(envelope.campaignId) ? envelope.campaignId : undefined);
  if (accountId === undefined || campaignId === undefined) return null;
  const rows: GoogleKeywordQualityRow[] = [];
  for (const raw of envelope.rows.slice(0, MAX_DRILLDOWN_ROWS)) {
    const item = asRecord(raw);
    if (!item) continue;
    const criterionId = sanitizeText(item.criterionId, 64);
    const keywordText = sanitizeRedactedTelemetryText(item.keywordText, 160);
    const rowAccId = typeof item.adAccountId === 'string' && GOOGLE_AD_ACCOUNT_ID_PATTERN.test(item.adAccountId) ? item.adAccountId : null;
    const rowCampId = typeof item.campaignId === 'string' && CAMPAIGN_ID_PATTERN.test(item.campaignId) ? item.campaignId : null;
    if (!criterionId || !keywordText || !rowAccId || !rowCampId || !isFiniteNumber(item.spend) || !isFiniteNumber(item.impressions) || !isFiniteNumber(item.clicks)) {
      continue;
    }
    const matchType = item.matchType === 'EXACT' || item.matchType === 'PHRASE' || item.matchType === 'BROAD'
      ? item.matchType
      : 'UNKNOWN';
    const qs = typeof item.qualityScore === 'number' && Number.isInteger(item.qualityScore) && item.qualityScore >= 1 && item.qualityScore <= 10
      ? item.qualityScore
      : null;
    rows.push({
      criterionId,
      keywordText,
      matchType,
      status: sanitizeText(item.status, 32) ?? 'UNKNOWN',
      adAccountId: rowAccId,
      adAccountName: sanitizeRedactedTelemetryText(item.adAccountName, 160) ?? rowAccId,
      campaignId: rowCampId,
      campaignName: sanitizeRedactedTelemetryText(item.campaignName, 200) ?? rowCampId,
      adGroupId: sanitizeOptionalText(item.adGroupId, 64) ?? null,
      adGroupName: sanitizeRedactedTelemetryText(item.adGroupName, 160),
      qualityScore: qs,
      creativeQualityScore: parseGoogleQualityRating(item.creativeQualityScore),
      postClickQualityScore: parseGoogleQualityRating(item.postClickQualityScore),
      searchPredictedCtr: parseGoogleQualityRating(item.searchPredictedCtr),
      impressions: Math.max(0, Math.round(item.impressions)),
      clicks: Math.max(0, Math.round(item.clicks)),
      ctr: isFiniteNumber(item.ctr) ? Math.max(0, item.ctr) : 0,
      spend: Math.max(0, item.spend),
      cpc: isFiniteNumber(item.cpc) ? Math.max(0, item.cpc) : 0,
      conversions: isFiniteNumber(item.conversions) ? Math.max(0, item.conversions) : 0,
      conversionsValue: isFiniteNumber(item.conversionsValue) ? Math.max(0, item.conversionsValue) : 0,
      costPerConversion: isFiniteNumber(item.costPerConversion) && item.costPerConversion >= 0 ? item.costPerConversion : null,
    });
  }
  const reportingCurrency =
    typeof envelope.reportingCurrency === 'string' && CURRENCY_CODE_PATTERN.test(envelope.reportingCurrency.trim().toUpperCase())
      ? envelope.reportingCurrency.trim().toUpperCase()
      : 'VND';
  return {
    workspaceId,
    datePreset,
    accountId,
    campaignId,
    reportingCurrency,
    syncedAt: envelope.syncedAt,
    cached: envelope.cached,
    summary: {
      totalKeywordsCount: isFiniteNumber(summary.totalKeywordsCount) ? Math.max(0, Math.round(summary.totalKeywordsCount)) : rows.length,
      scoredKeywordsCount: isFiniteNumber(summary.scoredKeywordsCount) ? Math.max(0, Math.round(summary.scoredKeywordsCount)) : 0,
      avgQualityScore: isFiniteNumber(summary.avgQualityScore) && summary.avgQualityScore >= 0 ? summary.avgQualityScore : null,
      lowQualityScoreCount: isFiniteNumber(summary.lowQualityScoreCount) ? Math.max(0, Math.round(summary.lowQualityScoreCount)) : 0,
      belowAvgLandingPageCount: isFiniteNumber(summary.belowAvgLandingPageCount) ? Math.max(0, Math.round(summary.belowAvgLandingPageCount)) : 0,
      totalSpendVnd: isFiniteNumber(summary.totalSpendVnd) ? Math.max(0, summary.totalSpendVnd) : 0,
    },
    rows,
  };
}

function parseGooglePlacementsPayload(body: unknown, workspaceId: string): GooglePlacementsPayload | null {
  const envelope = asRecord(body);
  if (!envelope || envelope.success !== true || envelope.workspaceId !== workspaceId) return null;
  const datePreset = parseDatePreset(envelope.datePreset);
  const summary = asRecord(envelope.summary);
  if (!datePreset || !isIso(envelope.syncedAt) || typeof envelope.cached !== 'boolean' || !summary || !Array.isArray(envelope.rows)) {
    return null;
  }
  const accountId = envelope.accountId === null || envelope.accountId === undefined
    ? null
    : (typeof envelope.accountId === 'string' && GOOGLE_AD_ACCOUNT_ID_PATTERN.test(envelope.accountId) ? envelope.accountId : undefined);
  const campaignId = envelope.campaignId === null || envelope.campaignId === undefined
    ? null
    : (typeof envelope.campaignId === 'string' && CAMPAIGN_ID_PATTERN.test(envelope.campaignId) ? envelope.campaignId : undefined);
  if (accountId === undefined || campaignId === undefined) return null;
  const rows: GooglePlacementRow[] = [];
  for (const raw of envelope.rows.slice(0, MAX_DRILLDOWN_ROWS)) {
    const item = asRecord(raw);
    if (!item) continue;
    const placement = sanitizeRedactedTelemetryText(item.placement, 200);
    const displayName = sanitizeRedactedTelemetryText(item.displayName, 200) ?? placement;
    const rowAccId = typeof item.adAccountId === 'string' && GOOGLE_AD_ACCOUNT_ID_PATTERN.test(item.adAccountId) ? item.adAccountId : null;
    const rowCampId = typeof item.campaignId === 'string' && CAMPAIGN_ID_PATTERN.test(item.campaignId) ? item.campaignId : null;
    if (!placement || !displayName || !rowAccId || !rowCampId || !isFiniteNumber(item.spend) || !isFiniteNumber(item.impressions) || !isFiniteNumber(item.clicks)) {
      continue;
    }
    const riskFlag: GooglePlacementRiskFlag =
      item.riskFlag === 'kids_or_game' || item.riskFlag === 'mobile_app' || item.riskFlag === 'zero_view_spend'
        ? item.riskFlag
        : 'none';
    rows.push({
      placement,
      displayName,
      placementType: parseGooglePlacementType(item.placementType),
      targetUrl: sanitizeOptionalHttpUrl(item.targetUrl),
      groupPlacementTargetUrl: sanitizeOptionalHttpUrl(item.groupPlacementTargetUrl),
      adAccountId: rowAccId,
      adAccountName: sanitizeRedactedTelemetryText(item.adAccountName, 160) ?? rowAccId,
      campaignId: rowCampId,
      campaignName: sanitizeRedactedTelemetryText(item.campaignName, 200) ?? rowCampId,
      channelType: parseGoogleChannelTypeStrict(item.channelType),
      adGroupId: sanitizeOptionalText(item.adGroupId, 64) ?? null,
      adGroupName: sanitizeRedactedTelemetryText(item.adGroupName, 160),
      impressions: Math.max(0, Math.round(item.impressions)),
      clicks: Math.max(0, Math.round(item.clicks)),
      spend: Math.max(0, item.spend),
      conversions: isFiniteNumber(item.conversions) ? Math.max(0, item.conversions) : 0,
      videoTrueViewViews: isFiniteNumber(item.videoTrueViewViews) ? Math.max(0, Math.round(item.videoTrueViewViews)) : 0,
      videoTrueViewViewRate:
        isFiniteNumber(item.videoTrueViewViewRate)
        && item.videoTrueViewViewRate >= 0
        && item.videoTrueViewViewRate <= 100
          ? item.videoTrueViewViewRate
          : null,
      averageCpv: isFiniteNumber(item.averageCpv) && item.averageCpv >= 0 ? item.averageCpv : null,
      riskFlag,
    });
  }
  const reportingCurrency =
    typeof envelope.reportingCurrency === 'string' && CURRENCY_CODE_PATTERN.test(envelope.reportingCurrency.trim().toUpperCase())
      ? envelope.reportingCurrency.trim().toUpperCase()
      : 'VND';
  return {
    workspaceId,
    datePreset,
    accountId,
    campaignId,
    reportingCurrency,
    syncedAt: envelope.syncedAt,
    cached: envelope.cached,
    summary: {
      totalPlacementsCount: isFiniteNumber(summary.totalPlacementsCount) ? Math.max(0, Math.round(summary.totalPlacementsCount)) : rows.length,
      riskyPlacementsCount: isFiniteNumber(summary.riskyPlacementsCount) ? Math.max(0, Math.round(summary.riskyPlacementsCount)) : 0,
      totalSpendVnd: isFiniteNumber(summary.totalSpendVnd) ? Math.max(0, summary.totalSpendVnd) : 0,
      riskySpendVnd: isFiniteNumber(summary.riskySpendVnd) ? Math.max(0, summary.riskySpendVnd) : 0,
      riskySpendPct: isFiniteNumber(summary.riskySpendPct) ? Math.max(0, summary.riskySpendPct) : 0,
      totalVideoViews: isFiniteNumber(summary.totalVideoViews) ? Math.max(0, Math.round(summary.totalVideoViews)) : 0,
    },
    rows,
  };
}

function parseMutationValue(raw: unknown): AdsCampaignMutationValue {
  const rec = asRecord(raw);
  if (!rec) return {};
  const out: AdsCampaignMutationValue = {};
  if (rec.status === null) {
    out.status = null;
  } else {
    const st = sanitizeText(rec.status, 32);
    if (st) out.status = st;
  }
  if (rec.dailyBudget === null) {
    out.dailyBudget = null;
  } else if (isFiniteNumber(rec.dailyBudget) && rec.dailyBudget >= 0) {
    out.dailyBudget = rec.dailyBudget;
  }
  if (rec.criterionResourceName === null) {
    out.criterionResourceName = null;
  } else if (typeof rec.criterionResourceName === 'string') {
    const clean = sanitizeText(rec.criterionResourceName, 160);
    if (clean) out.criterionResourceName = clean;
  }
  if (rec.keywordText === null) {
    out.keywordText = null;
  } else if (typeof rec.keywordText === 'string') {
    const clean = sanitizeText(rec.keywordText, 120);
    if (clean) out.keywordText = clean;
  }
  if (rec.matchType === 'EXACT' || rec.matchType === 'PHRASE' || rec.matchType === null) {
    out.matchType = rec.matchType;
  }
  if (rec.placement === null) {
    out.placement = null;
  } else if (typeof rec.placement === 'string') {
    const clean = sanitizeText(rec.placement, 220);
    if (clean) out.placement = clean;
  }
  if (
    rec.placementType === 'YOUTUBE_CHANNEL'
    || rec.placementType === 'YOUTUBE_VIDEO'
    || rec.placementType === 'MOBILE_APPLICATION'
    || rec.placementType === null
  ) {
    out.placementType = rec.placementType;
  }
  return out;
}

const VALID_PAID_ORGANIC_OPPORTUNITIES: ReadonlySet<string> = new Set([
  'paid_and_top_organic',
  'paid_converting_no_organic',
  'organic_quick_win_4_15',
  'balanced',
]);

function parseGooglePaidOrganicPayload(body: unknown, workspaceId: string): GooglePaidOrganicPayload | null {
  const envelope = asRecord(body);
  if (!envelope || envelope.success !== true || envelope.workspaceId !== workspaceId) return null;
  const datePreset = parseDatePreset(envelope.datePreset);
  const summary = asRecord(envelope.summary);
  if (!datePreset || !isIso(envelope.syncedAt) || typeof envelope.cached !== 'boolean' || !summary || !Array.isArray(envelope.rows)) {
    return null;
  }
  const rows: GooglePaidOrganicRow[] = [];
  for (const raw of envelope.rows.slice(0, 250)) {
    const item = asRecord(raw);
    if (!item) continue;
    const rawTerm = sanitizeText(item.searchTerm, 180);
    const searchTerm = rawTerm ? redactSensitiveText(rawTerm).text : null;
    const adAccountId = typeof item.adAccountId === 'string' && GOOGLE_AD_ACCOUNT_ID_PATTERN.test(item.adAccountId)
      ? item.adAccountId
      : null;
    const campaignId = typeof item.campaignId === 'string' && CAMPAIGN_ID_PATTERN.test(item.campaignId)
      ? item.campaignId
      : null;
    if (!searchTerm || !adAccountId || !campaignId) continue;
    const rawSerp = typeof item.serpType === 'string' ? item.serpType.trim().toUpperCase() : '';
    const serpType: GooglePaidOrganicRow['serpType'] =
      rawSerp === 'PAID_AND_ORGANIC' || rawSerp === 'PAID_ONLY' || rawSerp === 'ORGANIC_ONLY'
        ? rawSerp
        : 'UNKNOWN';
    const rawOpp = typeof item.opportunity === 'string' ? item.opportunity.trim() : '';
    const opportunity: GooglePaidOrganicOpportunity = VALID_PAID_ORGANIC_OPPORTUNITIES.has(rawOpp)
      ? (rawOpp as GooglePaidOrganicOpportunity)
      : 'balanced';
    const rawAccountName = sanitizeText(item.adAccountName, 160);
    const rawCampaignName = sanitizeText(item.campaignName, 200);
    rows.push({
      searchTerm,
      adAccountId,
      adAccountName: rawAccountName ? redactSensitiveText(rawAccountName).text : adAccountId,
      campaignId,
      campaignName: rawCampaignName ? redactSensitiveText(rawCampaignName).text : campaignId,
      serpType,
      paidClicks: isFiniteNumber(item.paidClicks) && item.paidClicks >= 0 ? Math.round(item.paidClicks) : 0,
      paidImpressions: isFiniteNumber(item.paidImpressions) && item.paidImpressions >= 0 ? Math.round(item.paidImpressions) : 0,
      paidSpend: isFiniteNumber(item.paidSpend) && item.paidSpend >= 0 ? item.paidSpend : 0,
      paidConversions: isFiniteNumber(item.paidConversions) && item.paidConversions >= 0 ? item.paidConversions : 0,
      organicClicks: isFiniteNumber(item.organicClicks) && item.organicClicks >= 0 ? Math.round(item.organicClicks) : 0,
      organicImpressions: isFiniteNumber(item.organicImpressions) && item.organicImpressions >= 0 ? Math.round(item.organicImpressions) : 0,
      organicQueries: isFiniteNumber(item.organicQueries) && item.organicQueries >= 0 ? Math.round(item.organicQueries) : 0,
      combinedClicks: isFiniteNumber(item.combinedClicks) && item.combinedClicks >= 0 ? Math.round(item.combinedClicks) : 0,
      opportunity,
    });
  }
  const reportingCurrency =
    typeof envelope.reportingCurrency === 'string' && CURRENCY_CODE_PATTERN.test(envelope.reportingCurrency.trim().toUpperCase())
      ? envelope.reportingCurrency.trim().toUpperCase()
      : 'VND';
  let accountId: string | null = null;
  if (envelope.accountId !== null && envelope.accountId !== undefined) {
    if (typeof envelope.accountId !== 'string' || !GOOGLE_AD_ACCOUNT_ID_PATTERN.test(envelope.accountId)) return null;
    accountId = envelope.accountId;
  }
  let campaignId: string | null = null;
  if (envelope.campaignId !== null && envelope.campaignId !== undefined) {
    if (typeof envelope.campaignId !== 'string' || !CAMPAIGN_ID_PATTERN.test(envelope.campaignId)) return null;
    campaignId = envelope.campaignId;
  }
  return {
    workspaceId,
    datePreset,
    accountId,
    campaignId,
    reportingCurrency,
    syncedAt: envelope.syncedAt,
    cached: envelope.cached,
    gscLinked: envelope.gscLinked === true,
    gscLinkNote: sanitizeOptionalText(envelope.gscLinkNote, 320) ?? null,
    summary: {
      totalTermsCount: isFiniteNumber(summary.totalTermsCount) && summary.totalTermsCount >= 0 ? Math.round(summary.totalTermsCount) : rows.length,
      paidAndTopOrganicCount: isFiniteNumber(summary.paidAndTopOrganicCount) && summary.paidAndTopOrganicCount >= 0 ? Math.round(summary.paidAndTopOrganicCount) : 0,
      paidConvertingNoOrganicCount: isFiniteNumber(summary.paidConvertingNoOrganicCount) && summary.paidConvertingNoOrganicCount >= 0 ? Math.round(summary.paidConvertingNoOrganicCount) : 0,
      paidOverlapSpendVnd: isFiniteNumber(summary.paidOverlapSpendVnd) && summary.paidOverlapSpendVnd >= 0 ? summary.paidOverlapSpendVnd : 0,
      totalPaidSpendVnd: isFiniteNumber(summary.totalPaidSpendVnd) && summary.totalPaidSpendVnd >= 0 ? summary.totalPaidSpendVnd : 0,
      totalOrganicClicks: isFiniteNumber(summary.totalOrganicClicks) && summary.totalOrganicClicks >= 0 ? Math.round(summary.totalOrganicClicks) : 0,
    },
    rows,
  };
}

function parseMetaDrilldownHealth(raw: unknown): AdsHealthStatus {
  return typeof raw === 'string' && (ADS_HEALTH_STATUSES as readonly string[]).includes(raw)
    ? (raw as AdsHealthStatus)
    : 'good';
}

function parseMetaAdSetsPayload(
  body: unknown,
  workspaceId: string,
  expectedFilters: { accountId?: string | null; campaignId?: string | null } = {},
): MetaAdSetsPayload | null {
  const envelope = asRecord(body);
  if (!envelope || envelope.success !== true || envelope.workspaceId !== workspaceId) return null;
  const datePreset = parseDatePreset(envelope.datePreset);
  const summary = asRecord(envelope.summary);
  if (!datePreset || !isIso(envelope.syncedAt) || typeof envelope.cached !== 'boolean' || !summary || !Array.isArray(envelope.rows)) {
    return null;
  }
  let accountId: string | null = null;
  if (envelope.accountId !== null && envelope.accountId !== undefined) {
    if (typeof envelope.accountId !== 'string' || !META_AD_ACCOUNT_ID_PATTERN.test(envelope.accountId)) return null;
    accountId = envelope.accountId;
  }
  if (expectedFilters.accountId && accountId !== expectedFilters.accountId) return null;
  let campaignId: string | null = null;
  if (envelope.campaignId !== null && envelope.campaignId !== undefined) {
    if (typeof envelope.campaignId !== 'string' || !META_NUMERIC_ID_PATTERN.test(envelope.campaignId)) return null;
    campaignId = envelope.campaignId;
  }
  if (expectedFilters.campaignId && campaignId !== expectedFilters.campaignId) return null;
  const rows: MetaAdSetRow[] = [];
  for (const item of envelope.rows.slice(0, 200)) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = typeof rec.id === 'string' && META_NUMERIC_ID_PATTERN.test(rec.id) ? rec.id : '';
    const rowCampaignId = typeof rec.campaignId === 'string' && META_NUMERIC_ID_PATTERN.test(rec.campaignId) ? rec.campaignId : '';
    const adAccountId = typeof rec.adAccountId === 'string' && META_AD_ACCOUNT_ID_PATTERN.test(rec.adAccountId) ? rec.adAccountId : '';
    if (!id || !rowCampaignId || !adAccountId) continue;
    if (accountId && adAccountId !== accountId) continue;
    if (campaignId && rowCampaignId !== campaignId) continue;
    const currency = typeof rec.currency === 'string' && CURRENCY_CODE_PATTERN.test(rec.currency.trim().toUpperCase())
      ? rec.currency.trim().toUpperCase()
      : 'VND';
    const rawPageId = typeof rec.pageId === 'string' && CARE_FACEBOOK_PAGE_ID_PATTERN.test(rec.pageId) ? rec.pageId : null;
    const optGoal = typeof rec.optimizationGoal === 'string' && META_ENUM_CODE_PATTERN.test(rec.optimizationGoal.trim().toUpperCase())
      ? rec.optimizationGoal.trim().toUpperCase()
      : null;
    const destType = typeof rec.destinationType === 'string' && META_ENUM_CODE_PATTERN.test(rec.destinationType.trim().toUpperCase())
      ? rec.destinationType.trim().toUpperCase()
      : null;
    const billingEvent = typeof rec.billingEvent === 'string' && META_ENUM_CODE_PATTERN.test(rec.billingEvent.trim().toUpperCase())
      ? rec.billingEvent.trim().toUpperCase()
      : null;
    const healthReasons = Array.isArray(rec.healthReasons)
      ? rec.healthReasons.map((r) => sanitizeText(r, 64)).filter((r): r is string => Boolean(r)).slice(0, 8)
      : [];
    rows.push({
      id,
      campaignId: rowCampaignId,
      campaignName: sanitizeRedactedTelemetryText(rec.campaignName, 200),
      adAccountId,
      adAccountName: sanitizeRedactedTelemetryText(rec.adAccountName, 160) ?? adAccountId,
      name: sanitizeRedactedTelemetryText(rec.name, 200) ?? id,
      status: sanitizeText(rec.status, 64) ?? 'UNKNOWN',
      effectiveStatus: sanitizeText(rec.effectiveStatus, 64) ?? 'UNKNOWN',
      optimizationGoal: optGoal,
      destinationType: destType,
      billingEvent,
      targetingSummary: sanitizeRedactedTelemetryText(rec.targetingSummary, 120),
      pageId: rawPageId,
      dailyBudget: isFiniteNumber(rec.dailyBudget) && rec.dailyBudget >= 0 ? rec.dailyBudget : null,
      lifetimeBudget: isFiniteNumber(rec.lifetimeBudget) && rec.lifetimeBudget >= 0 ? rec.lifetimeBudget : null,
      currency,
      originalSpend: isFiniteNumber(rec.originalSpend) ? Math.max(0, rec.originalSpend) : 0,
      spend: isFiniteNumber(rec.spend) ? Math.max(0, rec.spend) : 0,
      impressions: isFiniteNumber(rec.impressions) ? Math.max(0, Math.round(rec.impressions)) : 0,
      clicks: isFiniteNumber(rec.clicks) ? Math.max(0, Math.round(rec.clicks)) : 0,
      reach: isFiniteNumber(rec.reach) ? Math.max(0, Math.round(rec.reach)) : 0,
      ctr: isFiniteNumber(rec.ctr) ? Math.max(0, rec.ctr) : 0,
      cpc: isFiniteNumber(rec.cpc) ? Math.max(0, rec.cpc) : 0,
      cpm: isFiniteNumber(rec.cpm) ? Math.max(0, rec.cpm) : 0,
      frequency: isFiniteNumber(rec.frequency) ? Math.max(0, rec.frequency) : 0,
      messagingConversations: isFiniteNumber(rec.messagingConversations) ? Math.max(0, Math.round(rec.messagingConversations)) : 0,
      costPerMessagingConversation: isFiniteNumber(rec.costPerMessagingConversation) && rec.costPerMessagingConversation >= 0
        ? rec.costPerMessagingConversation
        : null,
      health: parseMetaDrilldownHealth(rec.health),
      healthReasons,
    });
  }
  const reportingCurrency =
    typeof envelope.reportingCurrency === 'string' && CURRENCY_CODE_PATTERN.test(envelope.reportingCurrency.trim().toUpperCase())
      ? envelope.reportingCurrency.trim().toUpperCase()
      : 'VND';
  return {
    workspaceId,
    datePreset,
    accountId,
    campaignId,
    reportingCurrency,
    syncedAt: envelope.syncedAt,
    cached: envelope.cached,
    summary: {
      totalCount: isFiniteNumber(summary.totalCount) ? Math.max(0, Math.round(summary.totalCount)) : rows.length,
      activeCount: isFiniteNumber(summary.activeCount) ? Math.max(0, Math.round(summary.activeCount)) : 0,
      spendingCount: isFiniteNumber(summary.spendingCount) ? Math.max(0, Math.round(summary.spendingCount)) : 0,
      highFrequencyCount: isFiniteNumber(summary.highFrequencyCount) ? Math.max(0, Math.round(summary.highFrequencyCount)) : 0,
      highCostCount: isFiniteNumber(summary.highCostCount) ? Math.max(0, Math.round(summary.highCostCount)) : 0,
      totalSpendVnd: isFiniteNumber(summary.totalSpendVnd) ? Math.max(0, summary.totalSpendVnd) : 0,
      totalMessagingConversations: isFiniteNumber(summary.totalMessagingConversations) ? Math.max(0, Math.round(summary.totalMessagingConversations)) : 0,
    },
    rows,
  };
}

function parseMetaAdsPayload(
  body: unknown,
  workspaceId: string,
  expectedFilters: { accountId?: string | null; campaignId?: string | null; adSetId?: string | null } = {},
): MetaAdsPayload | null {
  const envelope = asRecord(body);
  if (!envelope || envelope.success !== true || envelope.workspaceId !== workspaceId) return null;
  const datePreset = parseDatePreset(envelope.datePreset);
  const summary = asRecord(envelope.summary);
  if (!datePreset || !isIso(envelope.syncedAt) || typeof envelope.cached !== 'boolean' || !summary || !Array.isArray(envelope.rows)) {
    return null;
  }
  let accountId: string | null = null;
  if (envelope.accountId !== null && envelope.accountId !== undefined) {
    if (typeof envelope.accountId !== 'string' || !META_AD_ACCOUNT_ID_PATTERN.test(envelope.accountId)) return null;
    accountId = envelope.accountId;
  }
  if (expectedFilters.accountId && accountId !== expectedFilters.accountId) return null;
  let campaignId: string | null = null;
  if (envelope.campaignId !== null && envelope.campaignId !== undefined) {
    if (typeof envelope.campaignId !== 'string' || !META_NUMERIC_ID_PATTERN.test(envelope.campaignId)) return null;
    campaignId = envelope.campaignId;
  }
  if (expectedFilters.campaignId && campaignId !== expectedFilters.campaignId) return null;
  let adSetId: string | null = null;
  if (envelope.adSetId !== null && envelope.adSetId !== undefined) {
    if (typeof envelope.adSetId !== 'string' || !META_NUMERIC_ID_PATTERN.test(envelope.adSetId)) return null;
    adSetId = envelope.adSetId;
  }
  if (expectedFilters.adSetId && adSetId !== expectedFilters.adSetId) return null;
  const rows: MetaAdRow[] = [];
  for (const item of envelope.rows.slice(0, 200)) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = typeof rec.id === 'string' && META_NUMERIC_ID_PATTERN.test(rec.id) ? rec.id : '';
    const rowAdSetId = typeof rec.adSetId === 'string' && META_NUMERIC_ID_PATTERN.test(rec.adSetId) ? rec.adSetId : '';
    const rowCampaignId = typeof rec.campaignId === 'string' && META_NUMERIC_ID_PATTERN.test(rec.campaignId) ? rec.campaignId : '';
    const adAccountId = typeof rec.adAccountId === 'string' && META_AD_ACCOUNT_ID_PATTERN.test(rec.adAccountId) ? rec.adAccountId : '';
    if (!id || !rowAdSetId || !rowCampaignId || !adAccountId) continue;
    if (accountId && adAccountId !== accountId) continue;
    if (campaignId && rowCampaignId !== campaignId) continue;
    if (adSetId && rowAdSetId !== adSetId) continue;
    const currency = typeof rec.currency === 'string' && CURRENCY_CODE_PATTERN.test(rec.currency.trim().toUpperCase())
      ? rec.currency.trim().toUpperCase()
      : 'VND';
    const creativeId = typeof rec.creativeId === 'string' && META_NUMERIC_ID_PATTERN.test(rec.creativeId) ? rec.creativeId : null;
    const cta = typeof rec.callToActionType === 'string' && META_ENUM_CODE_PATTERN.test(rec.callToActionType.trim().toUpperCase())
      ? rec.callToActionType.trim().toUpperCase()
      : null;
    const objType = typeof rec.objectType === 'string' && META_ENUM_CODE_PATTERN.test(rec.objectType.trim().toUpperCase())
      ? rec.objectType.trim().toUpperCase()
      : null;
    const healthReasons = Array.isArray(rec.healthReasons)
      ? rec.healthReasons.map((r) => sanitizeText(r, 64)).filter((r): r is string => Boolean(r)).slice(0, 8)
      : [];
    rows.push({
      id,
      adSetId: rowAdSetId,
      adSetName: sanitizeRedactedTelemetryText(rec.adSetName, 200),
      campaignId: rowCampaignId,
      campaignName: sanitizeRedactedTelemetryText(rec.campaignName, 200),
      adAccountId,
      adAccountName: sanitizeRedactedTelemetryText(rec.adAccountName, 160) ?? adAccountId,
      name: sanitizeRedactedTelemetryText(rec.name, 200) ?? id,
      status: sanitizeText(rec.status, 64) ?? 'UNKNOWN',
      effectiveStatus: sanitizeText(rec.effectiveStatus, 64) ?? 'UNKNOWN',
      creativeId,
      creativeTitle: sanitizeRedactedTelemetryText(rec.creativeTitle, 160),
      creativeBody: sanitizeRedactedTelemetryText(rec.creativeBody, 220),
      callToActionType: cta,
      objectType: objType,
      thumbnailUrl: sanitizeMetaThumbnailUrl(rec.thumbnailUrl),
      currency,
      originalSpend: isFiniteNumber(rec.originalSpend) ? Math.max(0, rec.originalSpend) : 0,
      spend: isFiniteNumber(rec.spend) ? Math.max(0, rec.spend) : 0,
      impressions: isFiniteNumber(rec.impressions) ? Math.max(0, Math.round(rec.impressions)) : 0,
      clicks: isFiniteNumber(rec.clicks) ? Math.max(0, Math.round(rec.clicks)) : 0,
      reach: isFiniteNumber(rec.reach) ? Math.max(0, Math.round(rec.reach)) : 0,
      ctr: isFiniteNumber(rec.ctr) ? Math.max(0, rec.ctr) : 0,
      cpc: isFiniteNumber(rec.cpc) ? Math.max(0, rec.cpc) : 0,
      cpm: isFiniteNumber(rec.cpm) ? Math.max(0, rec.cpm) : 0,
      frequency: isFiniteNumber(rec.frequency) ? Math.max(0, rec.frequency) : 0,
      messagingConversations: isFiniteNumber(rec.messagingConversations) ? Math.max(0, Math.round(rec.messagingConversations)) : 0,
      costPerMessagingConversation: isFiniteNumber(rec.costPerMessagingConversation) && rec.costPerMessagingConversation >= 0
        ? rec.costPerMessagingConversation
        : null,
      health: parseMetaDrilldownHealth(rec.health),
      healthReasons,
    });
  }
  const reportingCurrency =
    typeof envelope.reportingCurrency === 'string' && CURRENCY_CODE_PATTERN.test(envelope.reportingCurrency.trim().toUpperCase())
      ? envelope.reportingCurrency.trim().toUpperCase()
      : 'VND';
  return {
    workspaceId,
    datePreset,
    accountId,
    campaignId,
    adSetId,
    reportingCurrency,
    syncedAt: envelope.syncedAt,
    cached: envelope.cached,
    summary: {
      totalCount: isFiniteNumber(summary.totalCount) ? Math.max(0, Math.round(summary.totalCount)) : rows.length,
      activeCount: isFiniteNumber(summary.activeCount) ? Math.max(0, Math.round(summary.activeCount)) : 0,
      spendingCount: isFiniteNumber(summary.spendingCount) ? Math.max(0, Math.round(summary.spendingCount)) : 0,
      highFrequencyCount: isFiniteNumber(summary.highFrequencyCount) ? Math.max(0, Math.round(summary.highFrequencyCount)) : 0,
      highCostCount: isFiniteNumber(summary.highCostCount) ? Math.max(0, Math.round(summary.highCostCount)) : 0,
      totalSpendVnd: isFiniteNumber(summary.totalSpendVnd) ? Math.max(0, summary.totalSpendVnd) : 0,
      totalMessagingConversations: isFiniteNumber(summary.totalMessagingConversations) ? Math.max(0, Math.round(summary.totalMessagingConversations)) : 0,
    },
    rows,
  };
}

function parseMutationAuditEntry(raw: unknown, expectedWorkspaceId: string): AdsCampaignActionAuditEntry | null {
  const item = asRecord(raw);
  if (!item) return null;
  if (
    typeof item.id !== 'string' || !UUID_PATTERN.test(item.id)
    || item.workspaceId !== expectedWorkspaceId
    || typeof item.actorUserId !== 'string' || !UUID_PATTERN.test(item.actorUserId)
    || typeof item.idempotencyKey !== 'string' || !ADS_IDEMPOTENCY_KEY_PATTERN.test(item.idempotencyKey)
  ) {
    return null;
  }
  const provider = parseProvider(item.provider);
  const accountId = typeof item.accountId === 'string' && AD_ACCOUNT_ID_PATTERN.test(item.accountId)
    ? item.accountId
    : null;
  const campaignId = typeof item.campaignId === 'string' && CAMPAIGN_ID_PATTERN.test(item.campaignId)
    ? item.campaignId
    : null;
  const action = typeof item.action === 'string'
    && (ADS_CAMPAIGN_MUTATION_ACTIONS as readonly string[]).includes(item.action)
    ? item.action as AdsCampaignMutationAction
    : null;
  const status = item.status === 'pending' || item.status === 'succeeded' || item.status === 'failed' || item.status === 'unknown'
    ? item.status
    : null;
  if (!provider || !accountId || !matchesProviderAccountId(provider, accountId) || !campaignId || !action || !status) {
    return null;
  }
  if (!isIso(item.createdAt) || !isIsoOrNull(item.completedAt ?? null)) return null;
  const campaignName = sanitizeText(item.campaignName, 240) ?? campaignId;
  const reason = sanitizeText(item.reason, 300) ?? '';
  const currency = typeof item.currency === 'string' && CURRENCY_CODE_PATTERN.test(item.currency.trim().toUpperCase())
    ? item.currency.trim().toUpperCase()
    : null;
  const failureReason = item.failureReason === null || item.failureReason === undefined
    ? null
    : sanitizeText(item.failureReason, 64);
  const revertsAuditId = item.revertsAuditId === null || item.revertsAuditId === undefined
    ? null
    : (typeof item.revertsAuditId === 'string' && UUID_PATTERN.test(item.revertsAuditId) ? item.revertsAuditId : null);

  return {
    id: item.id,
    workspaceId: expectedWorkspaceId,
    actorUserId: item.actorUserId,
    idempotencyKey: item.idempotencyKey,
    provider,
    accountId,
    campaignId,
    campaignName,
    action,
    status,
    previousValue: parseMutationValue(item.previousValue),
    newValue: parseMutationValue(item.newValue),
    currency,
    reason,
    failureReason,
    revertsAuditId,
    createdAt: item.createdAt,
    completedAt: (item.completedAt as string | null | undefined) ?? null,
  };
}

function mapHttpFailure(status: number, body: unknown): MarketingAdsClientFailure {
  const record = asRecord(body);
  const rawReason = typeof record?.reason === 'string' ? record.reason.trim() : '';
  const reason = ALLOWED_FAILURE_REASONS.has(rawReason) ? rawReason : undefined;
  if (status === 404) return { ok: false, error: 'unsupported' };
  if (status === 401) return { ok: false, error: 'auth' };
  if (status === 403) return { ok: false, error: 'forbidden' };
  if (status === 503 && reason === 'not_configured') return { ok: false, error: 'not_configured' };
  if (status >= 500 || status === 429) return { ok: false, error: 'unavailable', ...(reason ? { reason } : {}) };
  return { ok: false, error: 'rejected', ...(reason ? { reason } : {}) };
}

function logFailure(label: string, status?: number): void {
  try {
    console.warn(`[MarketingAdsClient] ${label}: ${status === undefined ? 'unavailable' : `status ${status}`}`);
  } catch {
    // Diagnostics must never throw.
  }
}

export class MarketingAdsClient {
  private readonly baseUrl: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly auth: NativeMarketingTokenProvider,
    options: NativeMarketingClientOptions = {},
  ) {
    this.baseUrl = resolveNativeMarketingBaseUrl(options.baseUrl, options.allowLoopback);
    this.timeoutMs = options.timeoutMs ?? MARKETING_ADS_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getStatus(workspaceId: string): Promise<MarketingAdsClientResult<AdsStatusPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const res = await this.request('status', `/status?workspaceId=${encodeURIComponent(workspaceId)}`);
    if (!res.ok) return res;
    const parsed = parseStatusPayload(res.body, workspaceId);
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  async startMetaConnect(workspaceId: string): Promise<MarketingAdsClientResult<MarketingAdsConnectStart>> {
    return this.startProviderConnect('facebook_ads', 'meta-connect', '/meta/connect', workspaceId);
  }

  async completeMetaCallback(
    workspaceId: string,
    state: string,
    code: string,
  ): Promise<MarketingAdsClientResult<MarketingAdsMetaCallbackResult>> {
    return this.completeProviderCallback('facebook_ads', 'meta-callback', '/meta/callback', workspaceId, state, code);
  }

  async startGoogleConnect(workspaceId: string): Promise<MarketingAdsClientResult<MarketingAdsConnectStart>> {
    return this.startProviderConnect('youtube_ads', 'google-connect', '/google/connect', workspaceId);
  }

  async completeGoogleCallback(
    workspaceId: string,
    state: string,
    code: string,
  ): Promise<MarketingAdsClientResult<MarketingAdsMetaCallbackResult>> {
    return this.completeProviderCallback('youtube_ads', 'google-callback', '/google/callback', workspaceId, state, code);
  }

  async saveGoogleAccounts(
    workspaceId: string,
    input: MarketingAdsSaveProviderAccountsInput,
  ): Promise<MarketingAdsClientResult<AdsStatusPayload>> {
    return this.saveProviderAccounts('google-accounts', '/google/accounts', workspaceId, input);
  }

  async disconnectGoogleAds(workspaceId: string): Promise<MarketingAdsClientResult<AdsStatusPayload | null>> {
    return this.disconnectProviderAds('google-disconnect', '/google', workspaceId);
  }

  async startTikTokConnect(workspaceId: string): Promise<MarketingAdsClientResult<MarketingAdsConnectStart>> {
    return this.startProviderConnect('tiktok_ads', 'tiktok-connect', '/tiktok/connect', workspaceId);
  }

  async completeTikTokCallback(
    workspaceId: string,
    state: string,
    code: string,
  ): Promise<MarketingAdsClientResult<MarketingAdsMetaCallbackResult>> {
    return this.completeProviderCallback('tiktok_ads', 'tiktok-callback', '/tiktok/callback', workspaceId, state, code);
  }

  async saveTikTokAccounts(
    workspaceId: string,
    input: MarketingAdsSaveProviderAccountsInput,
  ): Promise<MarketingAdsClientResult<AdsStatusPayload>> {
    return this.saveProviderAccounts('tiktok-accounts', '/tiktok/accounts', workspaceId, input);
  }

  async disconnectTikTokAds(workspaceId: string): Promise<MarketingAdsClientResult<AdsStatusPayload | null>> {
    return this.disconnectProviderAds('tiktok-disconnect', '/tiktok', workspaceId);
  }

  private async startProviderConnect(
    provider: AdsProvider,
    label: string,
    path: string,
    workspaceId: string,
  ): Promise<MarketingAdsClientResult<MarketingAdsConnectStart>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const res = await this.request(label, path, {
      method: 'POST',
      body: JSON.stringify({ workspaceId }),
    });
    if (!res.ok) return res;
    const envelope = asRecord(res.body);
    if (
      !envelope
      || envelope.success !== true
      || envelope.workspaceId !== workspaceId
      || typeof envelope.state !== 'string'
      || !OAUTH_STATE_PATTERN.test(envelope.state)
      || !isIso(envelope.expiresAt)
    ) {
      return INVALID_RESPONSE;
    }
    const authorizeUrl = parseAuthorizeUrl(provider, envelope.authorizeUrl, envelope.state);
    if (!authorizeUrl) return INVALID_RESPONSE;
    return {
      ok: true,
      value: {
        workspaceId,
        state: envelope.state,
        expiresAt: envelope.expiresAt,
        authorizeUrl,
      },
    };
  }

  private async completeProviderCallback(
    provider: AdsProvider,
    label: string,
    path: string,
    workspaceId: string,
    state: string,
    code: string,
  ): Promise<MarketingAdsClientResult<MarketingAdsMetaCallbackResult>> {
    if (!UUID_PATTERN.test(workspaceId) || !OAUTH_STATE_PATTERN.test(state) || !OAUTH_CODE_PATTERN.test(code)) {
      return INVALID_REQUEST;
    }
    const res = await this.request(
      label,
      path,
      { method: 'POST', body: JSON.stringify({ workspaceId, state, code }) },
      Math.max(this.timeoutMs, MARKETING_ADS_SYNC_TIMEOUT_MS),
    );
    if (!res.ok) return res;
    const envelope = asRecord(res.body);
    if (!envelope || envelope.success !== true) return INVALID_RESPONSE;
    if (envelope.workspaceId !== undefined && envelope.workspaceId !== workspaceId) return INVALID_RESPONSE;
    const adAccounts = parseAdAccounts(envelope.adAccounts, provider);
    const scopes = envelope.scopes === undefined ? [] : parseScopes(envelope.scopes);
    if (!adAccounts || !scopes) return INVALID_RESPONSE;
    return { ok: true, value: { workspaceId, adAccounts, scopes } };
  }

  private async saveProviderAccounts(
    label: string,
    path: string,
    workspaceId: string,
    input: MarketingAdsSaveProviderAccountsInput,
  ): Promise<MarketingAdsClientResult<AdsStatusPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const accounts: MarketingAdsSaveProviderAccountInput[] = input.accounts.map((acc) => ({
      id: acc.id,
      enabled: acc.enabled,
    }));
    const res = await this.request(label, path, {
      method: 'POST',
      body: JSON.stringify({ workspaceId, accounts }),
    });
    if (!res.ok) return res;
    const parsed = parseStatusPayload(res.body, workspaceId);
    if (parsed) return { ok: true, value: parsed };
    const raw = asRecord(res.body);
    if (raw && raw.success === true && raw.workspaceId === workspaceId) {
      return this.getStatus(workspaceId);
    }
    return INVALID_RESPONSE;
  }

  private async disconnectProviderAds(
    label: string,
    path: string,
    workspaceId: string,
  ): Promise<MarketingAdsClientResult<AdsStatusPayload | null>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const res = await this.request(label, `${path}?workspaceId=${encodeURIComponent(workspaceId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) return res;
    const parsed = parseStatusPayload(res.body, workspaceId);
    if (parsed) return { ok: true, value: parsed };
    const raw = asRecord(res.body);
    if (raw && raw.success === true && (raw.workspaceId === undefined || raw.workspaceId === workspaceId)) {
      return { ok: true, value: null };
    }
    return INVALID_RESPONSE;
  }

  async saveMetaAccounts(
    workspaceId: string,
    input: MarketingAdsSaveMetaAccountsInput,
  ): Promise<MarketingAdsClientResult<AdsStatusPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const body: {
      workspaceId: string;
      accounts?: MarketingAdsSaveMetaAccountInput[];
      campaignPageMap?: Record<string, string | null>;
    } = { workspaceId };
    if (input.accounts !== undefined) {
      body.accounts = input.accounts.map((acc) => ({
        id: acc.id,
        enabled: acc.enabled,
        defaultPageId: acc.defaultPageId,
      }));
    }
    if (input.campaignPageMap !== undefined) {
      body.campaignPageMap = { ...input.campaignPageMap };
    }
    const res = await this.request('meta-accounts', '/meta/accounts', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (!res.ok) return res;
    const parsed = parseStatusPayload(res.body, workspaceId);
    if (parsed) return { ok: true, value: parsed };
    // Fallback if backend returned `{ success: true, workspaceId }` or `{ adAccounts, campaignPageMap }` without full providers.
    const raw = asRecord(res.body);
    if (raw && raw.success === true && raw.workspaceId === workspaceId) {
      return this.getStatus(workspaceId);
    }
    return INVALID_RESPONSE;
  }

  async disconnectMetaAds(workspaceId: string): Promise<MarketingAdsClientResult<AdsStatusPayload | null>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const res = await this.request('meta-disconnect', `/meta?workspaceId=${encodeURIComponent(workspaceId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) return res;
    const parsed = parseStatusPayload(res.body, workspaceId);
    if (parsed) return { ok: true, value: parsed };
    const raw = asRecord(res.body);
    if (raw && raw.success === true && (raw.workspaceId === undefined || raw.workspaceId === workspaceId)) {
      return { ok: true, value: null };
    }
    return INVALID_RESPONSE;
  }

  async getOverview(
    workspaceId: string,
    input: MarketingAdsOverviewInput = {},
  ): Promise<MarketingAdsClientResult<AdsOverviewPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const params = new URLSearchParams({ workspaceId });
    if (input.datePreset) params.set('datePreset', input.datePreset);
    if (input.platform) params.set('platform', input.platform);
    if (input.accountId) params.set('accountId', input.accountId);
    if (input.pageId) params.set('pageId', input.pageId);
    if (input.refresh) params.set('refresh', '1');
    const timeout = input.refresh
      ? Math.max(this.timeoutMs, MARKETING_ADS_SYNC_TIMEOUT_MS)
      : this.timeoutMs;
    const res = await this.request('overview', `/overview?${params.toString()}`, {}, timeout);
    if (!res.ok) return res;
    const parsed = parseOverviewPayload(res.body, workspaceId);
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  async executeCampaignAction(
    workspaceId: string,
    input: MarketingAdsExecuteActionInput,
  ): Promise<MarketingAdsClientResult<{ replayed: boolean; audit: AdsCampaignActionAuditEntry }>> {
    if (!UUID_PATTERN.test(workspaceId) || input.confirm !== true) return INVALID_REQUEST;
    const res = await this.request(
      'action-execute',
      '/actions/execute',
      {
        method: 'POST',
        body: JSON.stringify({
          workspaceId,
          provider: input.provider,
          accountId: input.accountId,
          campaignId: input.campaignId,
          action: input.action,
          confirm: true,
          idempotencyKey: input.idempotencyKey,
          reason: input.reason,
          ...(input.expectedCurrentStatus ? { expectedCurrentStatus: input.expectedCurrentStatus } : {}),
          ...(input.expectedCurrentDailyBudget !== undefined
            ? { expectedCurrentDailyBudget: input.expectedCurrentDailyBudget }
            : {}),
          ...(input.nextDailyBudget !== undefined ? { nextDailyBudget: input.nextDailyBudget } : {}),
          ...(input.keywordText ? { keywordText: input.keywordText } : {}),
          ...(input.matchType ? { matchType: input.matchType } : {}),
          ...(input.placement ? { placement: input.placement } : {}),
          ...(input.placementType ? { placementType: input.placementType } : {}),
          ...(input.revertsAuditId ? { revertsAuditId: input.revertsAuditId } : {}),
        }),
      },
      Math.max(this.timeoutMs, MARKETING_ADS_SYNC_TIMEOUT_MS),
    );
    if (!res.ok) return res;
    const envelope = asRecord(res.body);
    if (!envelope || envelope.success !== true || envelope.workspaceId !== workspaceId) {
      return INVALID_RESPONSE;
    }
    const audit = parseMutationAuditEntry(envelope.audit, workspaceId);
    if (
      !audit
      || audit.provider !== input.provider
      || audit.accountId !== input.accountId
      || audit.campaignId !== input.campaignId
      || audit.action !== input.action
      || audit.idempotencyKey !== input.idempotencyKey
    ) {
      return INVALID_RESPONSE;
    }
    return {
      ok: true,
      value: {
        replayed: envelope.replayed === true,
        audit,
      },
    };
  }

  async listCampaignActionAudits(
    workspaceId: string,
    limit = 25,
  ): Promise<MarketingAdsClientResult<AdsCampaignActionAuditEntry[]>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const bounded = Math.max(1, Math.min(50, Math.trunc(limit)));
    const params = new URLSearchParams({ workspaceId, limit: String(bounded) });
    const res = await this.request('action-audit', `/actions/audit?${params.toString()}`);
    if (!res.ok) return res;
    const envelope = asRecord(res.body);
    if (!envelope || envelope.success !== true || envelope.workspaceId !== workspaceId || !Array.isArray(envelope.audits)) {
      return INVALID_RESPONSE;
    }
    const audits: AdsCampaignActionAuditEntry[] = [];
    for (const raw of envelope.audits.slice(0, 50)) {
      const parsed = parseMutationAuditEntry(raw, workspaceId);
      if (parsed) audits.push(parsed);
    }
    return { ok: true, value: audits };
  }

  async getGoogleSearchTerms(
    workspaceId: string,
    input: MarketingAdsGoogleDrilldownInput = {},
  ): Promise<MarketingAdsClientResult<GoogleSearchTermsPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const params = new URLSearchParams({ workspaceId });
    if (input.datePreset) params.set('datePreset', input.datePreset);
    if (input.accountId) params.set('accountId', input.accountId);
    if (input.campaignId) params.set('campaignId', input.campaignId);
    if (input.refresh) params.set('refresh', '1');
    const timeout = input.refresh ? Math.max(this.timeoutMs, MARKETING_ADS_SYNC_TIMEOUT_MS) : this.timeoutMs;
    const res = await this.request('google-search-terms', `/google/search-terms?${params.toString()}`, {}, timeout);
    if (!res.ok) return res;
    const parsed = parseGoogleSearchTermsPayload(res.body, workspaceId);
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  async getGoogleKeywords(
    workspaceId: string,
    input: MarketingAdsGoogleDrilldownInput = {},
  ): Promise<MarketingAdsClientResult<GoogleKeywordsPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const params = new URLSearchParams({ workspaceId });
    if (input.datePreset) params.set('datePreset', input.datePreset);
    if (input.accountId) params.set('accountId', input.accountId);
    if (input.campaignId) params.set('campaignId', input.campaignId);
    if (input.refresh) params.set('refresh', '1');
    const timeout = input.refresh ? Math.max(this.timeoutMs, MARKETING_ADS_SYNC_TIMEOUT_MS) : this.timeoutMs;
    const res = await this.request('google-keywords', `/google/keywords?${params.toString()}`, {}, timeout);
    if (!res.ok) return res;
    const parsed = parseGoogleKeywordsPayload(res.body, workspaceId);
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  async getGooglePlacements(
    workspaceId: string,
    input: MarketingAdsGoogleDrilldownInput = {},
  ): Promise<MarketingAdsClientResult<GooglePlacementsPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const params = new URLSearchParams({ workspaceId });
    if (input.datePreset) params.set('datePreset', input.datePreset);
    if (input.accountId) params.set('accountId', input.accountId);
    if (input.campaignId) params.set('campaignId', input.campaignId);
    if (input.refresh) params.set('refresh', '1');
    const timeout = input.refresh ? Math.max(this.timeoutMs, MARKETING_ADS_SYNC_TIMEOUT_MS) : this.timeoutMs;
    const res = await this.request('google-placements', `/google/placements?${params.toString()}`, {}, timeout);
    if (!res.ok) return res;
    const parsed = parseGooglePlacementsPayload(res.body, workspaceId);
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  async getGooglePaidOrganic(
    workspaceId: string,
    input: MarketingAdsGoogleDrilldownInput = {},
  ): Promise<MarketingAdsClientResult<GooglePaidOrganicPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const params = new URLSearchParams({ workspaceId });
    if (input.datePreset) params.set('datePreset', input.datePreset);
    if (input.accountId) params.set('accountId', input.accountId);
    if (input.campaignId) params.set('campaignId', input.campaignId);
    if (input.refresh) params.set('refresh', '1');
    const timeout = input.refresh ? Math.max(this.timeoutMs, MARKETING_ADS_SYNC_TIMEOUT_MS) : this.timeoutMs;
    const res = await this.request('google-paid-organic', `/google/paid-organic?${params.toString()}`, {}, timeout);
    if (!res.ok) return res;
    const parsed = parseGooglePaidOrganicPayload(res.body, workspaceId);
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  async getMetaAdSets(
    workspaceId: string,
    input: MarketingAdsMetaDrilldownInput = {},
  ): Promise<MarketingAdsClientResult<MetaAdSetsPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const params = new URLSearchParams({ workspaceId });
    if (input.datePreset) params.set('datePreset', input.datePreset);
    if (input.accountId) params.set('accountId', input.accountId);
    if (input.campaignId) params.set('campaignId', input.campaignId);
    if (input.refresh) params.set('refresh', '1');
    const timeout = input.refresh ? Math.max(this.timeoutMs, MARKETING_ADS_SYNC_TIMEOUT_MS) : this.timeoutMs;
    const res = await this.request('meta-adsets', `/meta/adsets?${params.toString()}`, {}, timeout);
    if (!res.ok) return res;
    const parsed = parseMetaAdSetsPayload(res.body, workspaceId, {
      accountId: input.accountId,
      campaignId: input.campaignId,
    });
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  async getMetaAds(
    workspaceId: string,
    input: MarketingAdsMetaDrilldownInput = {},
  ): Promise<MarketingAdsClientResult<MetaAdsPayload>> {
    if (!UUID_PATTERN.test(workspaceId)) return INVALID_REQUEST;
    const params = new URLSearchParams({ workspaceId });
    if (input.datePreset) params.set('datePreset', input.datePreset);
    if (input.accountId) params.set('accountId', input.accountId);
    if (input.campaignId) params.set('campaignId', input.campaignId);
    if (input.adSetId) params.set('adSetId', input.adSetId);
    if (input.refresh) params.set('refresh', '1');
    const timeout = input.refresh ? Math.max(this.timeoutMs, MARKETING_ADS_SYNC_TIMEOUT_MS) : this.timeoutMs;
    const res = await this.request('meta-ads', `/meta/ads?${params.toString()}`, {}, timeout);
    if (!res.ok) return res;
    const parsed = parseMetaAdsPayload(res.body, workspaceId, {
      accountId: input.accountId,
      campaignId: input.campaignId,
      adSetId: input.adSetId,
    });
    return parsed ? { ok: true, value: parsed } : INVALID_RESPONSE;
  }

  private async request(
    label: string,
    path: string,
    init: RequestInit = {},
    timeoutMs: number = this.timeoutMs,
  ): Promise<{ ok: true; body: unknown } | MarketingAdsClientFailure> {
    if (!this.baseUrl) return { ok: false, error: 'not_configured' };
    const token = await this.auth.getAccessToken().catch(() => null);
    if (!token) return { ok: false, error: 'auth' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${MARKETING_ADS_ROOT}${path}`, {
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
      if (!response.ok) {
        logFailure(label, response.status);
        return mapHttpFailure(response.status, body);
      }
      return readable ? { ok: true, body } : INVALID_RESPONSE;
    } catch {
      logFailure(label);
      return { ok: false, error: 'unavailable' };
    } finally {
      clearTimeout(timer);
    }
  }
}
