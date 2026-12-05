/**
 * Shared Unified Multi-Platform Ads Hub contract (`GET/POST /api/marketing/ads/*`).
 * Read-only reporting + campaign-to-Page attribution mapping + strictly guarded,
 * human-approved mutations:
 * - Meta & TikTok: `pause_campaign`, `enable_campaign`, `update_daily_budget` (+30% single-step
 *   client cap, server-enforced +30%/24h rolling provider-campaign cap, zero campaign deletion).
 * - Google & YouTube Ads: budget/status mutations remain fail-closed locked
 *   (`google_phase0_readonly_lock`); ONLY 4 reversible campaign-level exclusion actions
 *   (`add_campaign_negative_keyword`, `remove_campaign_negative_keyword`,
 *   `exclude_youtube_placement`, `remove_youtube_placement_exclusion`) are permitted with
 *   `validateOnly` + 1-click Undo and per-campaign 24h cap (`GOOGLE_MAX_DAILY_EXCLUSIONS_PER_CAMPAIGN`).
 * Background Ads Watchdog & optimizer loops remain strictly read-only (`draft_only`), separate
 * from the Customer Marketing Room action-gate boundary (`MKT-00`–`MKT-07`).
 */

export const META_AD_ACCOUNT_ID_PATTERN = /^act_[0-9]{5,30}$/;
export const GOOGLE_AD_ACCOUNT_ID_PATTERN = /^gads_[0-9]{7,20}$/;
export const TIKTOK_AD_ACCOUNT_ID_PATTERN = /^tt_[0-9]{5,30}$/;
export const AD_ACCOUNT_ID_PATTERN = /^(?:act_[0-9]{5,30}|gads_[0-9]{7,20}|tt_[0-9]{5,30})$/;

export const META_CAMPAIGN_ID_PATTERN = /^[0-9]{5,30}$/;
export const GOOGLE_CAMPAIGN_ID_PATTERN = /^gads_[0-9]{1,30}$/;
export const TIKTOK_CAMPAIGN_ID_PATTERN = /^tt_[0-9]{1,30}$/;
export const UNIFIED_CAMPAIGN_ID_PATTERN = /^(?:[0-9]{5,30}|gads_[0-9]{1,30}|tt_[0-9]{1,30})$/;
export const META_ENUM_CODE_PATTERN = /^[A-Z0-9_]{2,64}$/;

export function isValidAdsCampaignId(id: string, provider?: AdsProvider): boolean {
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) return false;
  if (provider === 'facebook_ads') return META_CAMPAIGN_ID_PATTERN.test(id);
  if (provider === 'youtube_ads') return GOOGLE_CAMPAIGN_ID_PATTERN.test(id);
  if (provider === 'tiktok_ads') return TIKTOK_CAMPAIGN_ID_PATTERN.test(id);
  return (
    META_CAMPAIGN_ID_PATTERN.test(id)
    || GOOGLE_CAMPAIGN_ID_PATTERN.test(id)
    || TIKTOK_CAMPAIGN_ID_PATTERN.test(id)
  );
}

export function isValidAdsCampaignIdForProvider(provider: AdsProvider, campaignId: string): boolean {
  return isValidAdsCampaignId(campaignId, provider);
}

export const ADS_DATE_PRESETS = [
  'today',
  'yesterday',
  'last_7d',
  'last_14d',
  'last_30d',
  'this_month',
  'last_90d',
] as const;

export type AdsDatePreset = (typeof ADS_DATE_PRESETS)[number];

export const ADS_DATE_PRESET_LABELS: Record<AdsDatePreset, string> = {
  today: 'Hôm nay',
  yesterday: 'Hôm qua',
  last_7d: '7 ngày',
  last_14d: '14 ngày',
  last_30d: '30 ngày',
  this_month: 'Tháng này',
  last_90d: '90 ngày',
};

export const ADS_PROVIDERS = [
  'facebook_ads',
  'youtube_ads',
  'tiktok_ads',
] as const;

export type AdsProvider = (typeof ADS_PROVIDERS)[number];

export const ADS_PROVIDER_LABELS: Record<AdsProvider, string> = {
  facebook_ads: 'Facebook Ads',
  youtube_ads: 'Google & YouTube Ads',
  tiktok_ads: 'TikTok Ads',
};

/**
 * Normalizes wire/audit provider strings including the canonical `google_ads` alias
 * (ADR 2026-12-04: maps both `google_ads` and legacy `youtube_ads` cleanly onto the
 * shared Google Ads provider key while preserving backwards-compatible history reads).
 */
export function normalizeLegacyAdsProvider(raw: unknown): AdsProvider | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (key === 'facebook_ads') return 'facebook_ads';
  if (key === 'youtube_ads' || key === 'google_ads') return 'youtube_ads';
  if (key === 'tiktok_ads') return 'tiktok_ads';
  return null;
}

export const GOOGLE_ADS_PHASE0_LOCK_REASON = 'google_phase0_readonly_lock' as const;
export const GOOGLE_MAX_DAILY_EXCLUSIONS_PER_CAMPAIGN = 20 as const;

export const GOOGLE_EXCLUSION_MUTATION_ACTIONS = [
  'add_campaign_negative_keyword',
  'remove_campaign_negative_keyword',
  'exclude_youtube_placement',
  'remove_youtube_placement_exclusion',
] as const;

export type GoogleExclusionMutationAction = (typeof GOOGLE_EXCLUSION_MUTATION_ACTIONS)[number];

export type GoogleNegativeKeywordMatchType = 'EXACT' | 'PHRASE';
export type GoogleExclusionPlacementType = 'YOUTUBE_CHANNEL' | 'YOUTUBE_VIDEO' | 'MOBILE_APPLICATION';

export function isGoogleExclusionMutationAction(action: unknown): action is GoogleExclusionMutationAction {
  return typeof action === 'string' && (GOOGLE_EXCLUSION_MUTATION_ACTIONS as readonly string[]).includes(action);
}

/**
 * Phase 0/2 Security Gate (ADR 2026-12-04):
 * - Keeps Google/YouTube budget & status mutations fail-closed locked (`google_phase0_readonly_lock`).
 * - Unlocks ONLY the 4 Socrates-R1 verified, strictly reversible campaign-level exclusion actions
 *   (negative keywords on SEARCH / placement exclusions on VIDEO, with validateOnly + 1-click Undo;
 *   NEVER Shared Lists).
 */
export function isGoogleAdsMutationLocked(provider: unknown, action?: unknown): boolean {
  if (normalizeLegacyAdsProvider(provider) !== 'youtube_ads') return false;
  if (isGoogleExclusionMutationAction(action)) return false;
  return true;
}

const CLIENT_NEG_KW_FORBIDDEN_RE = /[[\]{}"<>\\|;~`^]/;
const CLIENT_YT_CHANNEL_RE = /^(?:(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/channel\/)?(UC[A-Za-z0-9_-]{20,30})(?:[/?#].*)?$/i;
const CLIENT_YT_VIDEO_RE = /^(?:(?:https?:\/\/)?(?:(?:www\.|m\.)?youtube\.com\/(?:video\/|watch\?v=|shorts\/)|youtu\.be\/))?([A-Za-z0-9_-]{11})(?:[&#/?].*)?$/i;
const CLIENT_MOBILE_APP_RE = /^(?:mobileapp::)?(1-[0-9]{5,20}|2-[A-Za-z0-9._]{3,120})$/i;

export function parseClientGoogleNegativeKeyword(
  rawKeywordText: unknown,
  rawMatchType: unknown,
): { keywordText: string; matchType: GoogleNegativeKeywordMatchType } | null {
  if (typeof rawKeywordText !== 'string') return null;
  if (rawMatchType !== 'EXACT' && rawMatchType !== 'PHRASE') return null;
  const cleaned = rawKeywordText
    .normalize('NFKC')
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 2 || cleaned.length > 80) return null;
  if (CLIENT_NEG_KW_FORBIDDEN_RE.test(cleaned)) return null;
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 10) return null;
  if (rawMatchType === 'PHRASE' && words.length < 2) return null;
  return { keywordText: cleaned, matchType: rawMatchType };
}

export function parseClientGooglePlacementExclusion(
  rawPlacement: unknown,
  rawPlacementType: unknown,
): { placement: string; placementType: GoogleExclusionPlacementType } | null {
  if (typeof rawPlacement !== 'string') return null;
  if (
    rawPlacementType !== 'YOUTUBE_CHANNEL'
    && rawPlacementType !== 'YOUTUBE_VIDEO'
    && rawPlacementType !== 'MOBILE_APPLICATION'
  ) {
    return null;
  }
  const cleaned = rawPlacement
    .normalize('NFKC')
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u0000-\u001f\u007f-\u009f]/g, '')
    .trim();
  if (!cleaned || cleaned.length > 200) return null;
  if (rawPlacementType === 'YOUTUBE_CHANNEL') {
    const m = CLIENT_YT_CHANNEL_RE.exec(cleaned);
    if (!m || !m[1] || !m[1].startsWith('UC')) return null;
    return { placement: `youtube.com/channel/${m[1]}`, placementType: 'YOUTUBE_CHANNEL' };
  }
  if (rawPlacementType === 'YOUTUBE_VIDEO') {
    const m = CLIENT_YT_VIDEO_RE.exec(cleaned);
    if (!m || !m[1]) return null;
    return { placement: `youtube.com/video/${m[1]}`, placementType: 'YOUTUBE_VIDEO' };
  }
  const m = CLIENT_MOBILE_APP_RE.exec(cleaned);
  if (!m || !m[1]) return null;
  return { placement: `mobileapp::${m[1]}`, placementType: 'MOBILE_APPLICATION' };
}

export const GOOGLE_ADS_CHANNEL_TYPES = [
  'SEARCH',
  'PERFORMANCE_MAX',
  'VIDEO',
  'SHOPPING',
  'DEMAND_GEN',
  'DISPLAY',
  'UNKNOWN',
] as const;

export type GoogleAdsChannelType = (typeof GOOGLE_ADS_CHANNEL_TYPES)[number];

export type GoogleAdsSubView = 'all' | 'search_pmax' | 'youtube_video';

export const GOOGLE_ADS_CHANNEL_TYPE_LABELS: Readonly<Record<GoogleAdsChannelType, string>> = {
  SEARCH: 'Google Search',
  PERFORMANCE_MAX: 'Performance Max',
  VIDEO: 'YouTube Video',
  SHOPPING: 'Google Shopping',
  DEMAND_GEN: 'Demand Gen',
  DISPLAY: 'Google Display',
  UNKNOWN: 'Google Ads',
};

function parseGoogleChannelTypeToken(rawToken: string): GoogleAdsChannelType {
  if (rawToken === 'SEARCH') return 'SEARCH';
  if (rawToken === 'PERFORMANCE_MAX' || rawToken === 'MULTI_CHANNEL') return 'PERFORMANCE_MAX';
  if (rawToken === 'VIDEO' || rawToken === 'YOUTUBE') return 'VIDEO';
  if (rawToken === 'SHOPPING') return 'SHOPPING';
  if (rawToken === 'DEMAND_GEN' || rawToken === 'DISCOVERY') return 'DEMAND_GEN';
  if (rawToken === 'DISPLAY') return 'DISPLAY';
  return 'UNKNOWN';
}

export function resolveGoogleChannelType(
  campaign: Pick<UnifiedAdCampaign, 'provider' | 'channelType' | 'objective'>,
): GoogleAdsChannelType {
  if (normalizeLegacyAdsProvider(campaign.provider) !== 'youtube_ads') return 'UNKNOWN';
  const explicit = typeof campaign.channelType === 'string'
    ? campaign.channelType.trim().toUpperCase()
    : '';
  if (explicit && explicit !== 'UNKNOWN') {
    const resolvedExplicit = parseGoogleChannelTypeToken(explicit);
    if (resolvedExplicit !== 'UNKNOWN') return resolvedExplicit;
  }
  const fallback = typeof campaign.objective === 'string'
    ? campaign.objective.trim().toUpperCase()
    : '';
  return parseGoogleChannelTypeToken(fallback);
}

export function isYouTubeVideoCampaign(
  campaign: Pick<UnifiedAdCampaign, 'provider' | 'channelType' | 'objective'>,
): boolean {
  return normalizeLegacyAdsProvider(campaign.provider) === 'youtube_ads'
    && resolveGoogleChannelType(campaign) === 'VIDEO';
}

export const ADS_HEALTH_STATUSES = [
  'good',
  'high_frequency',
  'high_cost',
  'paused',
  'learning',
] as const;

export type AdsHealthStatus = (typeof ADS_HEALTH_STATUSES)[number];

export interface UnifiedAdAccount {
  id: string;
  accountId: string;
  provider: AdsProvider;
  channelType?: GoogleAdsChannelType | null;
  name: string;
  accountStatus: number;
  currency: string;
  amountSpent: number;
  timezoneName: string | null;
  businessName: string | null;
  enabled: boolean;
  defaultPageId: string | null;
}

export interface UnifiedAdCampaign {
  id: string;
  adAccountId: string;
  adAccountName: string;
  provider: AdsProvider;
  channelType?: GoogleAdsChannelType | null;
  biddingStrategyType?: string | null;
  name: string;
  status: string;
  effectiveStatus: string;
  objective: string | null;
  optimizationGoal?: string | null;
  destinationType?: string | null;
  dailyBudget: number | null;
  lifetimeBudget: number | null;
  pageId: string | null;
  pageName: string | null;
  currency?: string;
  originalSpend?: number;
  originalCostPerMessagingConversation?: number | null;
  spend: number;
  impressions: number;
  clicks: number;
  reach: number;
  ctr: number;
  cpc: number;
  cpm: number;
  frequency: number;
  messagingConversations: number;
  costPerMessagingConversation: number | null;
  /** Phase 1 Google Ads API v26 telemetry (all monetary values normalized to reportingCurrency VND). */
  conversions?: number;
  conversionsValue?: number;
  costPerConversion?: number | null;
  videoTrueViewViews?: number;
  videoTrueViewViewRate?: number | null;
  averageCpv?: number | null;
  videoQuartileP25Rate?: number | null;
  videoQuartileP50Rate?: number | null;
  videoQuartileP75Rate?: number | null;
  videoQuartileP100Rate?: number | null;
  searchImpressionShare?: number | null;
  searchBudgetLostImpressionShare?: number | null;
  searchRankLostImpressionShare?: number | null;
  health: AdsHealthStatus;
  healthReasons: string[];
}

export interface UnifiedChannelRollup {
  provider: AdsProvider;
  label: string;
  status: 'connected' | 'ready_to_connect' | 'error';
  adAccountsCount: number;
  activeCampaignsCount: number;
  spend: number;
  impressions: number;
  clicks: number;
  reach: number;
  ctr: number;
  cpc: number;
  cpm: number;
  messagingConversations: number;
  costPerMessagingConversation: number | null;
  crmPhoneLeads: number | null;
  costPerPhoneLead: number | null;
}

export interface AdsPageBreakdown {
  pageId: string;
  pageName: string | null;
  spend: number;
  originalSpendByCurrency?: Record<string, number>;
  impressions: number;
  clicks: number;
  messagingConversations: number;
  costPerMessagingConversation: number | null;
  crmPhoneLeads: number;
  costPerPhoneLead: number | null;
  /** Percentage 0–100 (crmPhoneLeads / messagingConversations * 100), null when messagingConversations === 0. */
  phoneCaptureRate: number | null;
  crmDeposits: number;
  costPerDeposit: number | null;
  campaignsCount: number;
}

export interface AdsDailyPoint {
  date: string;
  spend: number;
  impressions: number;
  clicks: number;
  messagingConversations: number;
  crmPhoneLeads: number;
  conversions?: number;
  videoTrueViewViews?: number;
}

export interface AdsBlendedKpis {
  spend: number;
  impressions: number;
  clicks: number;
  reach: number;
  ctr: number;
  cpc: number;
  cpm: number;
  messagingConversations: number;
  costPerMessagingConversation: number | null;
  crmPhoneLeads: number;
  costPerPhoneLead: number | null;
  phoneCaptureRate: number | null;
  attributedCrmPhoneLeads?: number;
  unattributedCrmPhoneLeads?: number;
  attributedCostPerPhoneLead?: number | null;
  attributedPhoneCaptureRate?: number | null;
  crmDeposits: number;
  costPerDeposit: number | null;
}

export interface AdsOverviewPayload {
  workspaceId: string;
  datePreset: AdsDatePreset;
  platform: AdsProvider | 'all';
  accountId: string | null;
  pageId: string | null;
  reportingCurrency?: string;
  fxRates?: Record<string, number>;
  hasMixedCurrencies?: boolean;
  syncedAt: string;
  cached: boolean;
  offlineFallback?: boolean;
  cacheSavedAt?: string;
  connectedProviders: AdsProvider[];
  blended: AdsBlendedKpis;
  channels: UnifiedChannelRollup[];
  accounts: UnifiedAdAccount[];
  pages: AdsPageBreakdown[];
  campaigns: UnifiedAdCampaign[];
  daily: AdsDailyPoint[];
  /** Optional Phase 1 Google sub-view daily splits (`search_pmax` vs `youtube_video`). */
  dailyByChannelType?: Partial<Record<'search_pmax' | 'youtube_video', AdsDailyPoint[]>>;
}

export type GoogleSearchTermWasteFlag = 'zero_conv_spend' | 'negative_intent_vn' | 'none';

export interface GoogleSearchTermRow {
  searchTerm: string;
  status: 'ADDED' | 'EXCLUDED' | 'ADDED_EXCLUDED' | 'NONE' | 'UNKNOWN';
  adAccountId: string;
  adAccountName: string;
  campaignId: string;
  campaignName: string;
  channelType: GoogleAdsChannelType;
  adGroupId: string | null;
  adGroupName: string | null;
  impressions: number;
  clicks: number;
  ctr: number;
  spend: number;
  cpc: number;
  conversions: number;
  conversionsValue: number;
  costPerConversion: number | null;
  wasteFlag: GoogleSearchTermWasteFlag;
}

export interface GoogleSearchTermsPayload {
  workspaceId: string;
  datePreset: AdsDatePreset;
  accountId: string | null;
  campaignId: string | null;
  reportingCurrency: string;
  syncedAt: string;
  cached: boolean;
  summary: {
    totalTermsCount: number;
    zeroConversionTermsCount: number;
    negativeIntentTermsCount: number;
    totalSpendVnd: number;
    wastedSpendVnd: number;
    wastedSpendPct: number;
  };
  rows: GoogleSearchTermRow[];
}

export type GoogleQualityRating = 'BELOW_AVERAGE' | 'AVERAGE' | 'ABOVE_AVERAGE' | 'UNKNOWN';

export interface GoogleKeywordQualityRow {
  criterionId: string;
  keywordText: string;
  matchType: 'EXACT' | 'PHRASE' | 'BROAD' | 'UNKNOWN';
  status: string;
  adAccountId: string;
  adAccountName: string;
  campaignId: string;
  campaignName: string;
  adGroupId: string | null;
  adGroupName: string | null;
  qualityScore: number | null;
  creativeQualityScore: GoogleQualityRating;
  postClickQualityScore: GoogleQualityRating;
  searchPredictedCtr: GoogleQualityRating;
  impressions: number;
  clicks: number;
  ctr: number;
  spend: number;
  cpc: number;
  conversions: number;
  conversionsValue: number;
  costPerConversion: number | null;
}

export interface GoogleKeywordsPayload {
  workspaceId: string;
  datePreset: AdsDatePreset;
  accountId: string | null;
  campaignId: string | null;
  reportingCurrency: string;
  syncedAt: string;
  cached: boolean;
  summary: {
    totalKeywordsCount: number;
    scoredKeywordsCount: number;
    avgQualityScore: number | null;
    lowQualityScoreCount: number;
    belowAvgLandingPageCount: number;
    totalSpendVnd: number;
  };
  rows: GoogleKeywordQualityRow[];
}

export type GooglePlacementType =
  | 'YOUTUBE_VIDEO'
  | 'YOUTUBE_CHANNEL'
  | 'MOBILE_APPLICATION'
  | 'MOBILE_APP_CATEGORY'
  | 'WEBSITE'
  | 'GOOGLE_PRODUCTS'
  | 'UNKNOWN';

export type GooglePlacementRiskFlag = 'kids_or_game' | 'mobile_app' | 'zero_view_spend' | 'none';

export interface GooglePlacementRow {
  placement: string;
  displayName: string;
  placementType: GooglePlacementType;
  targetUrl: string | null;
  groupPlacementTargetUrl: string | null;
  adAccountId: string;
  adAccountName: string;
  campaignId: string;
  campaignName: string;
  channelType: GoogleAdsChannelType;
  adGroupId: string | null;
  adGroupName: string | null;
  impressions: number;
  clicks: number;
  spend: number;
  conversions: number;
  videoTrueViewViews: number;
  videoTrueViewViewRate: number | null;
  averageCpv: number | null;
  riskFlag: GooglePlacementRiskFlag;
}

export interface GooglePlacementsPayload {
  workspaceId: string;
  datePreset: AdsDatePreset;
  accountId: string | null;
  campaignId: string | null;
  reportingCurrency: string;
  syncedAt: string;
  cached: boolean;
  summary: {
    totalPlacementsCount: number;
    riskyPlacementsCount: number;
    totalSpendVnd: number;
    riskySpendVnd: number;
    riskySpendPct: number;
    totalVideoViews: number;
  };
  rows: GooglePlacementRow[];
}

export interface MarketingAdsGoogleDrilldownInput {
  datePreset?: AdsDatePreset;
  accountId?: string | null;
  campaignId?: string | null;
  refresh?: boolean;
}

export type MarketingAdsGoogleSearchTermsResult =
  | { ok: true; payload: GoogleSearchTermsPayload }
  | MarketingAdsFailure;

export type MarketingAdsGoogleKeywordsResult =
  | { ok: true; payload: GoogleKeywordsPayload }
  | MarketingAdsFailure;

export type GooglePaidOrganicOpportunity =
  | 'paid_and_top_organic'
  | 'paid_converting_no_organic'
  | 'organic_quick_win_4_15'
  | 'balanced';

export interface GooglePaidOrganicRow {
  searchTerm: string;
  adAccountId: string;
  adAccountName: string;
  campaignId: string;
  campaignName: string;
  serpType: 'PAID_AND_ORGANIC' | 'PAID_ONLY' | 'ORGANIC_ONLY' | 'UNKNOWN';
  paidClicks: number;
  paidImpressions: number;
  paidSpend: number;
  paidConversions: number;
  organicClicks: number;
  organicImpressions: number;
  organicQueries: number;
  combinedClicks: number;
  opportunity: GooglePaidOrganicOpportunity;
}

export interface GooglePaidOrganicPayload {
  workspaceId: string;
  datePreset: AdsDatePreset;
  accountId: string | null;
  campaignId: string | null;
  reportingCurrency: string;
  syncedAt: string;
  cached: boolean;
  gscLinked: boolean;
  gscLinkNote: string | null;
  summary: {
    totalTermsCount: number;
    paidAndTopOrganicCount: number;
    paidConvertingNoOrganicCount: number;
    paidOverlapSpendVnd: number;
    totalPaidSpendVnd: number;
    totalOrganicClicks: number;
  };
  rows: GooglePaidOrganicRow[];
}

export type MarketingAdsGooglePlacementsResult =
  | { ok: true; payload: GooglePlacementsPayload }
  | MarketingAdsFailure;

export type MarketingAdsGooglePaidOrganicResult =
  | { ok: true; payload: GooglePaidOrganicPayload }
  | MarketingAdsFailure;

export interface AdsProviderConnectionStatus {
  provider: AdsProvider;
  label: string;
  connected: boolean;
  status: 'connected' | 'ready_to_connect' | 'needs_reauth';
  canMutate?: boolean;
  canMutateExclusions?: boolean;
  connectedAt: string | null;
  tokenExpiresAt: string | null;
  scopes: string[];
  adAccounts: UnifiedAdAccount[];
}

export interface AdsStatusPayload {
  workspaceId: string;
  providers: Record<AdsProvider, AdsProviderConnectionStatus>;
  campaignPageMap: Record<string, string>;
}

export type MarketingAdsErrorCode =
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
  | 'kill_switch_engaged'
  | 'invalid-response';

export interface MarketingAdsFailure {
  ok: false;
  error: MarketingAdsErrorCode;
  reason?: string;
}

export type MarketingAdsStatusResult =
  | { ok: true; status: AdsStatusPayload }
  | MarketingAdsFailure;

export type MarketingAdsConnectResult =
  | { ok: true }
  | MarketingAdsFailure;

export type MarketingAdsOAuthEvent =
  | {
    ok: true;
    provider?: AdsProvider;
    workspaceId: string;
    adAccounts: UnifiedAdAccount[];
    scopes: string[];
  }
  | (MarketingAdsFailure & { provider?: AdsProvider });

export interface MarketingAdsSaveMetaAccountInput {
  id: string;
  enabled: boolean;
  defaultPageId: string | null;
}

export interface MarketingAdsSaveMetaAccountsInput {
  accounts?: MarketingAdsSaveMetaAccountInput[];
  campaignPageMap?: Record<string, string | null>;
}

export type MarketingAdsSaveMetaAccountsResult =
  | { ok: true; status: AdsStatusPayload }
  | MarketingAdsFailure;

export interface MarketingAdsSaveProviderAccountInput {
  id: string;
  enabled: boolean;
}

export interface MarketingAdsSaveProviderAccountsInput {
  accounts: MarketingAdsSaveProviderAccountInput[];
}

export type MarketingAdsSaveProviderAccountsResult =
  | { ok: true; status: AdsStatusPayload }
  | MarketingAdsFailure;

export type MarketingAdsDisconnectResult =
  | { ok: true; status?: AdsStatusPayload }
  | MarketingAdsFailure;

export interface MarketingAdsOverviewInput {
  datePreset?: AdsDatePreset;
  platform?: AdsProvider | 'all';
  accountId?: string | null;
  pageId?: string | null;
  refresh?: boolean;
  cacheOnly?: boolean;
}

export type MarketingAdsOverviewResult =
  | { ok: true; overview: AdsOverviewPayload }
  | MarketingAdsFailure;

export const ADS_CAMPAIGN_MUTATION_ACTIONS = [
  'pause_campaign',
  'enable_campaign',
  'update_daily_budget',
  'add_campaign_negative_keyword',
  'remove_campaign_negative_keyword',
  'exclude_youtube_placement',
  'remove_youtube_placement_exclusion',
] as const;

export type AdsCampaignMutationAction = (typeof ADS_CAMPAIGN_MUTATION_ACTIONS)[number];

export const ADS_MAX_BUDGET_INCREASE_PCT = 30;
export const ADS_MAX_BUDGET_INCREASE_RATIO = 1.3;
export const ADS_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;

export const ADS_ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  'BIF', 'CLP', 'COP', 'CRC', 'DJF', 'GNF', 'HUF', 'IDR', 'ISK', 'JPY',
  'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'TWD', 'UGX', 'VND', 'VUV', 'XAF',
  'XOF', 'XPF',
]);

export function quantizeAdsBudgetAmount(amount: number, currency: string): number {
  const upper = currency.trim().toUpperCase();
  if (ADS_ZERO_DECIMAL_CURRENCIES.has(upper)) {
    return Math.max(1, Math.round(amount));
  }
  return Math.max(0.01, Math.round(amount * 100) / 100);
}

export function maxAllowedAdsDailyBudget(currentDailyBudget: number, currency: string): number {
  const upper = currency.trim().toUpperCase();
  const raw = currentDailyBudget * ADS_MAX_BUDGET_INCREASE_RATIO;
  if (ADS_ZERO_DECIMAL_CURRENCIES.has(upper)) {
    return Math.max(1, Math.floor(raw + 1e-9));
  }
  return Math.max(0.01, Math.floor(raw * 100 + 1e-9) / 100);
}

export interface AdsCampaignMutationValue {
  status?: string | null;
  dailyBudget?: number | null;
  criterionResourceName?: string | null;
  keywordText?: string | null;
  matchType?: GoogleNegativeKeywordMatchType | null;
  placement?: string | null;
  placementType?: GoogleExclusionPlacementType | null;
}

export interface AdsCampaignActionAuditEntry {
  id: string;
  workspaceId: string;
  actorUserId: string;
  idempotencyKey: string;
  provider: AdsProvider;
  accountId: string;
  campaignId: string;
  campaignName: string;
  action: AdsCampaignMutationAction;
  status: 'pending' | 'succeeded' | 'failed' | 'unknown';
  previousValue: AdsCampaignMutationValue;
  newValue: AdsCampaignMutationValue;
  currency: string | null;
  reason: string;
  failureReason: string | null;
  revertsAuditId: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface MarketingAdsExecuteActionInput {
  provider: AdsProvider;
  accountId: string;
  campaignId: string;
  action: AdsCampaignMutationAction;
  confirm: true;
  idempotencyKey: string;
  reason: string;
  expectedCurrentStatus?: 'ACTIVE' | 'PAUSED';
  expectedCurrentDailyBudget?: number;
  nextDailyBudget?: number;
  keywordText?: string;
  matchType?: GoogleNegativeKeywordMatchType;
  placement?: string;
  placementType?: GoogleExclusionPlacementType;
  revertsAuditId?: string | null;
}

export type MarketingAdsExecuteActionResult =
  | { ok: true; replayed: boolean; audit: AdsCampaignActionAuditEntry }
  | MarketingAdsFailure;

export type MarketingAdsAuditListResult =
  | { ok: true; audits: AdsCampaignActionAuditEntry[] }
  | MarketingAdsFailure;

/** Phase 4 (ADS-04): Meta AdSet & Ad/Creative Read-Only Drill-Down contracts. */
export const META_NUMERIC_ID_PATTERN = /^[0-9]{5,30}$/;
const META_THUMBNAIL_HOST_PATTERN = /^(?:[a-z0-9-]+\.)*(?:fbcdn\.net|cdninstagram\.com|fbsbx\.com)$/;

export function sanitizeMetaThumbnailUrl(raw: unknown, maxLen = 600): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\u061c\u3164\ufeff]/g, '')
    .trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return null;
    if (!META_THUMBNAIL_HOST_PATTERN.test(parsed.hostname.toLowerCase())) return null;
    const normalized = parsed.toString();
    return normalized.length <= maxLen ? normalized : null;
  } catch {
    return null;
  }
}

export interface MetaAdSetRow {
  id: string;
  campaignId: string;
  campaignName: string | null;
  adAccountId: string;
  adAccountName: string;
  name: string;
  status: string;
  effectiveStatus: string;
  optimizationGoal: string | null;
  destinationType: string | null;
  billingEvent: string | null;
  targetingSummary: string | null;
  pageId: string | null;
  dailyBudget: number | null;
  lifetimeBudget: number | null;
  currency: string;
  originalSpend: number;
  spend: number;
  impressions: number;
  clicks: number;
  reach: number;
  ctr: number;
  cpc: number;
  cpm: number;
  frequency: number;
  messagingConversations: number;
  costPerMessagingConversation: number | null;
  health: AdsHealthStatus;
  healthReasons: string[];
}

export interface MetaAdSetsPayload {
  workspaceId: string;
  datePreset: AdsDatePreset;
  accountId: string | null;
  campaignId: string | null;
  reportingCurrency: string;
  syncedAt: string;
  cached: boolean;
  summary: {
    totalCount: number;
    activeCount: number;
    spendingCount: number;
    highFrequencyCount: number;
    highCostCount: number;
    totalSpendVnd: number;
    totalMessagingConversations: number;
  };
  rows: MetaAdSetRow[];
}

export interface MetaAdRow {
  id: string;
  adSetId: string;
  adSetName: string | null;
  campaignId: string;
  campaignName: string | null;
  adAccountId: string;
  adAccountName: string;
  name: string;
  status: string;
  effectiveStatus: string;
  creativeId: string | null;
  creativeTitle: string | null;
  creativeBody: string | null;
  callToActionType: string | null;
  objectType: string | null;
  thumbnailUrl: string | null;
  currency: string;
  originalSpend: number;
  spend: number;
  impressions: number;
  clicks: number;
  reach: number;
  ctr: number;
  cpc: number;
  cpm: number;
  frequency: number;
  messagingConversations: number;
  costPerMessagingConversation: number | null;
  health: AdsHealthStatus;
  healthReasons: string[];
}

export interface MetaAdsPayload {
  workspaceId: string;
  datePreset: AdsDatePreset;
  accountId: string | null;
  campaignId: string | null;
  adSetId: string | null;
  reportingCurrency: string;
  syncedAt: string;
  cached: boolean;
  summary: {
    totalCount: number;
    activeCount: number;
    spendingCount: number;
    highFrequencyCount: number;
    highCostCount: number;
    totalSpendVnd: number;
    totalMessagingConversations: number;
  };
  rows: MetaAdRow[];
}

export interface MarketingAdsMetaDrilldownInput {
  datePreset?: AdsDatePreset;
  accountId?: string | null;
  campaignId?: string | null;
  adSetId?: string | null;
  refresh?: boolean;
}

export type MarketingAdsMetaAdSetsResult =
  | { ok: true; payload: MetaAdSetsPayload }
  | MarketingAdsFailure;

export type MarketingAdsMetaAdsResult =
  | { ok: true; payload: MetaAdsPayload }
  | MarketingAdsFailure;

/** Phase 4 (ADS-04): Watchdog Telegram alert delivery (Zero-PII owner self-notifications, encrypted token in main). */
export interface AdsWatchTelegramStatus {
  configured: boolean;
  enabled: boolean;
  chatIdMasked: string | null;
  botUsername: string | null;
  lastSentAt: string | null;
  lastError: string | null;
  updatedAt: string | null;
}

export interface AdsWatchTelegramSaveInput {
  /** Optional when updating enabled/chatId on an already-connected bot. */
  botToken?: string;
  chatId: string;
  enabled?: boolean;
}

export type AdsWatchTelegramResult =
  | { ok: true; status: AdsWatchTelegramStatus }
  | { ok: false; error: 'auth' | 'forbidden' | 'invalid_input' | 'unavailable' | 'kill_switch_engaged'; message: string };
