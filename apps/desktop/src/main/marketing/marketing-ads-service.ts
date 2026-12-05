/**
 * Main-process Unified Multi-Platform Ads Hub service.
 * Derives workspace + role strictly from live authority (`resolveAuthority`), never from renderer input.
 * Validates every renderer payload strictly before forwarding to `MarketingAdsClient`.
 *
 * @module main/marketing/marketing-ads-service
 */
import { createHash } from 'node:crypto';
import type { CustomerCareAuthority, CustomerCareAuthorityLookup, CustomerCareRole } from '../../shared/customer-care-types';
import {
  AD_ACCOUNT_ID_PATTERN,
  ADS_CAMPAIGN_MUTATION_ACTIONS,
  ADS_DATE_PRESETS,
  ADS_IDEMPOTENCY_KEY_PATTERN,
  ADS_MAX_BUDGET_INCREASE_RATIO,
  GOOGLE_AD_ACCOUNT_ID_PATTERN,
  GOOGLE_ADS_PHASE0_LOCK_REASON,
  GOOGLE_CAMPAIGN_ID_PATTERN,
  GOOGLE_MAX_DAILY_EXCLUSIONS_PER_CAMPAIGN,
  isValidAdsCampaignIdForProvider,
  META_AD_ACCOUNT_ID_PATTERN,
  META_CAMPAIGN_ID_PATTERN,
  META_NUMERIC_ID_PATTERN,
  TIKTOK_AD_ACCOUNT_ID_PATTERN,
  isGoogleAdsMutationLocked,
  isGoogleExclusionMutationAction,
  normalizeLegacyAdsProvider,
  parseClientGoogleNegativeKeyword,
  parseClientGooglePlacementExclusion,
  resolveGoogleChannelType,
  type AdsCampaignMutationAction,
  type AdsDatePreset,
  type AdsOverviewPayload,
  type AdsProvider,
  type GoogleAdsChannelType,
  type GoogleExclusionPlacementType,
  type GoogleNegativeKeywordMatchType,
  type MarketingAdsAuditListResult,
  type MarketingAdsConnectResult,
  type MarketingAdsDisconnectResult,
  type MarketingAdsExecuteActionInput,
  type MarketingAdsExecuteActionResult,
  type MarketingAdsFailure,
  type MarketingAdsGoogleDrilldownInput,
  type MarketingAdsGoogleKeywordsResult,
  type MarketingAdsGooglePaidOrganicResult,
  type MarketingAdsGooglePlacementsResult,
  type MarketingAdsGoogleSearchTermsResult,
  type MarketingAdsMetaAdSetsResult,
  type MarketingAdsMetaAdsResult,
  type MarketingAdsMetaDrilldownInput,
  type MarketingAdsOAuthEvent,
  type MarketingAdsOverviewInput,
  type MarketingAdsOverviewResult,
  type MarketingAdsSaveMetaAccountsInput,
  type MarketingAdsSaveMetaAccountsResult,
  type MarketingAdsSaveProviderAccountsInput,
  type MarketingAdsSaveProviderAccountsResult,
  type MarketingAdsStatusResult,
} from '../../shared/marketing-ads-types';
import { OAUTH_CODE_PATTERN, OAUTH_STATE_PATTERN, UUID_PATTERN } from './native-marketing-client';
import { CARE_FACEBOOK_PAGE_ID_PATTERN } from '../customer-care/care-facebook-client';
import {
  readCustomerMarketingKillSwitch,
  type CustomerMarketingKillSwitchOptions,
} from '../customer-marketing/customer-marketing-loop-guardrails';
import type { MarketingAdsClient, MarketingAdsClientFailure, MarketingAdsClientResult } from './marketing-ads-client';

const ADS_READ_ROLES: readonly CustomerCareRole[] = ['owner', 'manager', 'editor'];
const ADS_MANAGE_ROLES: readonly CustomerCareRole[] = ['owner', 'manager'];
const UNSAFE_REASON_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]/g;

export interface MarketingAdsMutationConfirmRequest {
  workspaceId: string;
  provider: AdsProvider;
  accountId: string;
  campaignId: string;
  /** Server-verified campaign name from the latest main-process overview cache (null if unseen). */
  campaignName: string | null;
  /** Server-verified account/campaign currency from the latest main-process overview cache (null if unseen). */
  currency: string | null;
  action: AdsCampaignMutationAction;
  reason: string;
  expectedCurrentStatus?: 'ACTIVE' | 'PAUSED';
  expectedCurrentDailyBudget?: number;
  nextDailyBudget?: number;
  keywordText?: string;
  matchType?: GoogleNegativeKeywordMatchType;
  placement?: string;
  placementType?: GoogleExclusionPlacementType;
  /** Exact percentage change for budget updates (rounded to 1 decimal, null when not applicable). */
  budgetDeltaPct: number | null;
  revertsAuditId: string | null;
}

export interface MarketingAdsBeginConnectResult {
  ok: true;
  workspaceId: string;
  identityId: string;
  state: string;
  expiresAt: string;
  authorizeUrl: string;
}

export interface MarketingAdsServiceOptions {
  client: Pick<
    MarketingAdsClient,
    'getStatus' | 'startMetaConnect' | 'completeMetaCallback' | 'saveMetaAccounts' | 'disconnectMetaAds' | 'getOverview'
  > &
    Partial<
      Pick<
        MarketingAdsClient,
        | 'startGoogleConnect'
        | 'completeGoogleCallback'
        | 'saveGoogleAccounts'
        | 'disconnectGoogleAds'
        | 'startTikTokConnect'
        | 'completeTikTokCallback'
        | 'saveTikTokAccounts'
        | 'disconnectTikTokAds'
        | 'executeCampaignAction'
        | 'listCampaignActionAudits'
        | 'getGoogleSearchTerms'
        | 'getGoogleKeywords'
        | 'getGooglePlacements'
        | 'getGooglePaidOrganic'
        | 'getMetaAdSets'
        | 'getMetaAds'
      >
    >;
  resolveAuthority: () => Promise<CustomerCareAuthorityLookup>;
  currentIdentityId: () => string | null;
  /** Operator Kill Switch options (`IZZI_MARKETING_KILL_SWITCH` + flag file in userDataDir). */
  killSwitchOptions?: CustomerMarketingKillSwitchOptions;
  /**
   * Main-process-owned owner confirmation callback (e.g., native `dialog.showMessageBox`).
   * Fail-closed: if omitted, `executeCampaignAction` declines with `confirmation_unavailable`
   * so a compromised renderer can never execute spend mutations using only `confirm: true` (F5).
   */
  confirmMutation?: (request: MarketingAdsMutationConfirmRequest) => Promise<boolean>;
  /** Optional SQLite settings store for identity+workspace-partitioned offline overview cache. */
  settingsStore?: {
    getSetting(key: string): string | null;
    setSetting(key: string, value: string): void;
    deleteSetting?(key: string): void;
  };
  /** Optional clock override for testing TTL expiration. */
  now?: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function parseOverviewInput(raw: unknown): MarketingAdsOverviewInput | null {
  if (raw === undefined || raw === null) return {};
  if (!isPlainRecord(raw)) return null;
  const allowed = new Set(['datePreset', 'platform', 'accountId', 'pageId', 'refresh', 'cacheOnly']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return null;
  }
  const out: MarketingAdsOverviewInput = {};
  if (raw.datePreset !== undefined) {
    if (typeof raw.datePreset !== 'string' || !(ADS_DATE_PRESETS as readonly string[]).includes(raw.datePreset)) {
      return null;
    }
    out.datePreset = raw.datePreset as AdsDatePreset;
  }
  if (raw.platform !== undefined) {
    if (raw.platform === 'all') {
      out.platform = 'all';
    } else {
      const normalizedPlatform = normalizeLegacyAdsProvider(raw.platform);
      if (!normalizedPlatform) return null;
      out.platform = normalizedPlatform;
    }
  }
  if (raw.accountId !== undefined && raw.accountId !== null) {
    if (typeof raw.accountId !== 'string' || !AD_ACCOUNT_ID_PATTERN.test(raw.accountId)) return null;
    out.accountId = raw.accountId;
  } else if (raw.accountId === null) {
    out.accountId = null;
  }
  if (raw.pageId !== undefined && raw.pageId !== null) {
    if (typeof raw.pageId !== 'string' || !CARE_FACEBOOK_PAGE_ID_PATTERN.test(raw.pageId)) return null;
    out.pageId = raw.pageId;
  } else if (raw.pageId === null) {
    out.pageId = null;
  }
  if (raw.refresh !== undefined) {
    if (typeof raw.refresh !== 'boolean') return null;
    out.refresh = raw.refresh;
  }
  if (raw.cacheOnly !== undefined) {
    if (typeof raw.cacheOnly !== 'boolean') return null;
    out.cacheOnly = raw.cacheOnly;
  }
  return out;
}

function parseSaveMetaAccountsInput(raw: unknown): MarketingAdsSaveMetaAccountsInput | null {
  if (!isPlainRecord(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length === 0 || keys.some((k) => k !== 'accounts' && k !== 'campaignPageMap')) return null;
  const out: MarketingAdsSaveMetaAccountsInput = {};
  if (raw.accounts !== undefined) {
    if (!Array.isArray(raw.accounts) || raw.accounts.length > 100) return null;
    const seen = new Set<string>();
    const accounts = [];
    for (const item of raw.accounts) {
      if (!isPlainRecord(item)) return null;
      const itemKeys = Object.keys(item);
      if (itemKeys.length !== 3 || !('id' in item) || !('enabled' in item) || !('defaultPageId' in item)) {
        return null;
      }
      if (typeof item.id !== 'string' || !META_AD_ACCOUNT_ID_PATTERN.test(item.id)) return null;
      if (seen.has(item.id) || typeof item.enabled !== 'boolean') return null;
      if (
        item.defaultPageId !== null
        && (typeof item.defaultPageId !== 'string' || !CARE_FACEBOOK_PAGE_ID_PATTERN.test(item.defaultPageId))
      ) {
        return null;
      }
      seen.add(item.id);
      accounts.push({
        id: item.id,
        enabled: item.enabled,
        defaultPageId: item.defaultPageId,
      });
    }
    out.accounts = accounts;
  }
  if (raw.campaignPageMap !== undefined) {
    if (!isPlainRecord(raw.campaignPageMap)) return null;
    const entries = Object.entries(raw.campaignPageMap);
    if (entries.length > 500) return null;
    const map: Record<string, string | null> = {};
    for (const [campaignId, pageId] of entries) {
      if (!META_CAMPAIGN_ID_PATTERN.test(campaignId)) return null;
      if (pageId !== null && (typeof pageId !== 'string' || !CARE_FACEBOOK_PAGE_ID_PATTERN.test(pageId))) {
        return null;
      }
      map[campaignId] = pageId;
    }
    out.campaignPageMap = map;
  }
  return out;
}

function parseSaveProviderAccountsInput(
  raw: unknown,
  idPattern: RegExp,
): MarketingAdsSaveProviderAccountsInput | null {
  if (!isPlainRecord(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 1 || !('accounts' in raw)) return null;
  if (!Array.isArray(raw.accounts) || raw.accounts.length > 100) return null;
  const seen = new Set<string>();
  const accounts = [];
  for (const item of raw.accounts) {
    if (!isPlainRecord(item)) return null;
    const itemKeys = Object.keys(item);
    if (itemKeys.length !== 2 || !('id' in item) || !('enabled' in item)) return null;
    if (typeof item.id !== 'string' || !idPattern.test(item.id)) return null;
    if (seen.has(item.id) || typeof item.enabled !== 'boolean') return null;
    seen.add(item.id);
    accounts.push({ id: item.id, enabled: item.enabled });
  }
  return { accounts };
}

function parseExecuteActionInput(raw: unknown): MarketingAdsExecuteActionInput | null {
  if (!isPlainRecord(raw)) return null;
  const allowedKeys = new Set([
    'provider',
    'accountId',
    'campaignId',
    'action',
    'confirm',
    'idempotencyKey',
    'reason',
    'expectedCurrentStatus',
    'expectedCurrentDailyBudget',
    'nextDailyBudget',
    'keywordText',
    'matchType',
    'placement',
    'placementType',
    'revertsAuditId',
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) return null;
  }
  if (raw.confirm !== true) return null;
  const provider = normalizeLegacyAdsProvider(raw.provider);
  if (!provider) return null;
  if (typeof raw.accountId !== 'string') return null;
  const accountOk =
    provider === 'facebook_ads'
      ? META_AD_ACCOUNT_ID_PATTERN.test(raw.accountId)
      : provider === 'youtube_ads'
        ? GOOGLE_AD_ACCOUNT_ID_PATTERN.test(raw.accountId)
        : TIKTOK_AD_ACCOUNT_ID_PATTERN.test(raw.accountId);
  if (!accountOk) return null;

  if (typeof raw.campaignId !== 'string') return null;
  if (!isValidAdsCampaignIdForProvider(provider, raw.campaignId)) return null;

  if (
    typeof raw.action !== 'string'
    || !(ADS_CAMPAIGN_MUTATION_ACTIONS as readonly string[]).includes(raw.action)
  ) {
    return null;
  }
  const action = raw.action as AdsCampaignMutationAction;
  if (typeof raw.idempotencyKey !== 'string' || !ADS_IDEMPOTENCY_KEY_PATTERN.test(raw.idempotencyKey)) {
    return null;
  }
  const reason = typeof raw.reason === 'string'
    ? raw.reason.replace(UNSAFE_REASON_CHARS, ' ').replace(/\s+/g, ' ').trim()
    : '';
  if (reason.length < 4 || reason.length > 300) return null;

  let revertsAuditId: string | null = null;
  if (raw.revertsAuditId !== undefined && raw.revertsAuditId !== null) {
    if (typeof raw.revertsAuditId !== 'string' || !UUID_PATTERN.test(raw.revertsAuditId)) return null;
    revertsAuditId = raw.revertsAuditId;
  }

  if (isGoogleExclusionMutationAction(action)) {
    if (provider !== 'youtube_ads') return null;
    if (action === 'add_campaign_negative_keyword') {
      if (revertsAuditId) return null;
      const parsedKw = parseClientGoogleNegativeKeyword(raw.keywordText, raw.matchType);
      if (!parsedKw) return null;
      return {
        provider,
        accountId: raw.accountId,
        campaignId: raw.campaignId,
        action,
        confirm: true,
        idempotencyKey: raw.idempotencyKey,
        reason,
        keywordText: parsedKw.keywordText,
        matchType: parsedKw.matchType,
      };
    }
    if (action === 'exclude_youtube_placement') {
      if (revertsAuditId) return null;
      const parsedPlace = parseClientGooglePlacementExclusion(raw.placement, raw.placementType);
      if (!parsedPlace) return null;
      return {
        provider,
        accountId: raw.accountId,
        campaignId: raw.campaignId,
        action,
        confirm: true,
        idempotencyKey: raw.idempotencyKey,
        reason,
        placement: parsedPlace.placement,
        placementType: parsedPlace.placementType,
      };
    }
    // remove_campaign_negative_keyword / remove_youtube_placement_exclusion: strictly verified 1-click Undo
    if (!revertsAuditId) return null;
    return {
      provider,
      accountId: raw.accountId,
      campaignId: raw.campaignId,
      action,
      confirm: true,
      idempotencyKey: raw.idempotencyKey,
      reason,
      revertsAuditId,
    };
  }

  if (action === 'pause_campaign' || action === 'enable_campaign') {
    const requiredCurrent: 'ACTIVE' | 'PAUSED' = action === 'pause_campaign' ? 'ACTIVE' : 'PAUSED';
    if (raw.expectedCurrentStatus !== requiredCurrent) return null;
    return {
      provider,
      accountId: raw.accountId,
      campaignId: raw.campaignId,
      action,
      confirm: true,
      idempotencyKey: raw.idempotencyKey,
      reason,
      expectedCurrentStatus: requiredCurrent,
      ...(revertsAuditId ? { revertsAuditId } : {}),
    };
  }

  if (
    typeof raw.expectedCurrentDailyBudget !== 'number'
    || !Number.isFinite(raw.expectedCurrentDailyBudget)
    || raw.expectedCurrentDailyBudget <= 0
    || typeof raw.nextDailyBudget !== 'number'
    || !Number.isFinite(raw.nextDailyBudget)
    || raw.nextDailyBudget <= 0
  ) {
    return null;
  }
  const nextDailyBudget = Math.round(raw.nextDailyBudget * 100) / 100;
  const expectedCurrentDailyBudget = Math.round(raw.expectedCurrentDailyBudget * 100) / 100;
  if (Math.abs(nextDailyBudget - expectedCurrentDailyBudget) < 0.01) return null;
  if (!revertsAuditId && nextDailyBudget > expectedCurrentDailyBudget * ADS_MAX_BUDGET_INCREASE_RATIO + 0.0001) {
    return null;
  }
  return {
    provider,
    accountId: raw.accountId,
    campaignId: raw.campaignId,
    action,
    confirm: true,
    idempotencyKey: raw.idempotencyKey,
    reason,
    expectedCurrentDailyBudget,
    nextDailyBudget,
    ...(revertsAuditId ? { revertsAuditId } : {}),
  };
}

function parseGoogleDrilldownInput(raw: unknown): MarketingAdsGoogleDrilldownInput | null {
  if (raw === undefined || raw === null) return {};
  if (!isPlainRecord(raw)) return null;
  const allowed = new Set(['datePreset', 'accountId', 'campaignId', 'refresh']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return null;
  }
  const out: MarketingAdsGoogleDrilldownInput = {};
  if (raw.datePreset !== undefined) {
    if (typeof raw.datePreset !== 'string' || !(ADS_DATE_PRESETS as readonly string[]).includes(raw.datePreset)) {
      return null;
    }
    out.datePreset = raw.datePreset as AdsDatePreset;
  }
  if (raw.accountId !== undefined && raw.accountId !== null) {
    if (typeof raw.accountId !== 'string' || !GOOGLE_AD_ACCOUNT_ID_PATTERN.test(raw.accountId)) return null;
    out.accountId = raw.accountId;
  } else if (raw.accountId === null) {
    out.accountId = null;
  }
  if (raw.campaignId !== undefined && raw.campaignId !== null) {
    if (typeof raw.campaignId !== 'string' || !GOOGLE_CAMPAIGN_ID_PATTERN.test(raw.campaignId)) return null;
    out.campaignId = raw.campaignId;
  } else if (raw.campaignId === null) {
    out.campaignId = null;
  }
  if (raw.refresh !== undefined) {
    if (typeof raw.refresh !== 'boolean') return null;
    out.refresh = raw.refresh;
  }
  return out;
}

function parseMetaDrilldownInput(raw: unknown): MarketingAdsMetaDrilldownInput | null {
  if (raw === undefined || raw === null) return {};
  if (!isPlainRecord(raw)) return null;
  const allowed = new Set(['datePreset', 'accountId', 'campaignId', 'adSetId', 'refresh']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return null;
  }
  const out: MarketingAdsMetaDrilldownInput = {};
  if (raw.datePreset !== undefined) {
    if (typeof raw.datePreset !== 'string' || !(ADS_DATE_PRESETS as readonly string[]).includes(raw.datePreset)) {
      return null;
    }
    out.datePreset = raw.datePreset as AdsDatePreset;
  }
  if (raw.accountId !== undefined && raw.accountId !== null) {
    if (typeof raw.accountId !== 'string' || !META_AD_ACCOUNT_ID_PATTERN.test(raw.accountId)) return null;
    out.accountId = raw.accountId;
  } else if (raw.accountId === null) {
    out.accountId = null;
  }
  if (raw.campaignId !== undefined && raw.campaignId !== null) {
    if (typeof raw.campaignId !== 'string' || !META_NUMERIC_ID_PATTERN.test(raw.campaignId)) return null;
    out.campaignId = raw.campaignId;
  } else if (raw.campaignId === null) {
    out.campaignId = null;
  }
  if (raw.adSetId !== undefined && raw.adSetId !== null) {
    if (typeof raw.adSetId !== 'string' || !META_NUMERIC_ID_PATTERN.test(raw.adSetId)) return null;
    out.adSetId = raw.adSetId;
  } else if (raw.adSetId === null) {
    out.adSetId = null;
  }
  if (raw.refresh !== undefined) {
    if (typeof raw.refresh !== 'boolean') return null;
    out.refresh = raw.refresh;
  }
  return out;
}

function parseAuditListLimit(raw: unknown): number | null {
  if (raw === undefined || raw === null) return 25;
  if (isPlainRecord(raw)) {
    const keys = Object.keys(raw);
    if (keys.length === 0) return 25;
    if (keys.length === 1 && 'limit' in raw) {
      if (typeof raw.limit !== 'number' || !Number.isSafeInteger(raw.limit) || raw.limit < 1 || raw.limit > 50) {
        return null;
      }
      return raw.limit;
    }
    return null;
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 && raw <= 50) {
    return raw;
  }
  return null;
}

const OVERVIEW_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const OVERVIEW_CACHE_MAX_SLICES = 16;
const OVERVIEW_CACHE_KEY_PREFIX = 'marketing_ads_overview_cache:v1:';
const OVERVIEW_CACHE_INDEX_PREFIX = 'marketing_ads_overview_cache_index:v1:';

interface StoredOverviewCacheEnvelope {
  version: 1;
  savedAt: number;
  overview: AdsOverviewPayload;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function overviewCacheScopeIndexKey(identityId: string, workspaceId: string): string {
  return `${OVERVIEW_CACHE_INDEX_PREFIX}${sha256Hex(`${identityId}\0${workspaceId}`)}`;
}

function overviewCacheSliceKey(identityId: string, workspaceId: string, input: MarketingAdsOverviewInput): string {
  const canonical = [
    identityId,
    workspaceId,
    input.datePreset ?? 'last_7d',
    input.platform ?? 'all',
    input.accountId ?? '',
    input.pageId ?? '',
  ].join('\0');
  return `${OVERVIEW_CACHE_KEY_PREFIX}${sha256Hex(canonical)}`;
}

function parseOverviewCacheEnvelope(
  raw: string | null,
  expectedWorkspaceId: string,
  nowMs: number,
): StoredOverviewCacheEnvelope | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredOverviewCacheEnvelope> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null;
    if (typeof parsed.savedAt !== 'number' || !Number.isFinite(parsed.savedAt)) return null;
    if (nowMs - parsed.savedAt > OVERVIEW_CACHE_TTL_MS || parsed.savedAt > nowMs + 60_000) return null;
    const ov = parsed.overview as Partial<AdsOverviewPayload> | undefined;
    if (
      !ov
      || typeof ov !== 'object'
      || ov.workspaceId !== expectedWorkspaceId
      || typeof ov.syncedAt !== 'string'
      || !Array.isArray(ov.channels)
      || !Array.isArray(ov.accounts)
      || !Array.isArray(ov.pages)
      || !Array.isArray(ov.campaigns)
      || !Array.isArray(ov.daily)
    ) {
      return null;
    }
    return { version: 1, savedAt: parsed.savedAt, overview: ov as AdsOverviewPayload };
  } catch {
    return null;
  }
}

function stripOfflineMetadata(overview: AdsOverviewPayload): AdsOverviewPayload {
  const clone = { ...overview };
  delete clone.offlineFallback;
  delete clone.cacheSavedAt;
  return clone;
}

export class MarketingAdsService {
  private readonly campaignMetaCache = new Map<
    string,
    {
      name: string | null;
      currency: string | null;
      dailyBudget: number | null;
      effectiveStatus: string | null;
      channelType: GoogleAdsChannelType | null;
    }
  >();
  /** Monotonic per-key mutation generation counter so in-flight overviews never clobber fresher post-mutation state (R2 LOW #3). */
  private campaignMetaSeq = 0;
  private readonly campaignMetaMutationSeq = new Map<string, number>();
  private confirmInFlight = false;

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private recordCampaignMetaMutationSeq(metaKey: string): void {
    this.campaignMetaSeq += 1;
    this.campaignMetaMutationSeq.delete(metaKey);
    this.campaignMetaMutationSeq.set(metaKey, this.campaignMetaSeq);
    if (this.campaignMetaMutationSeq.size > 1_000) {
      const oldestSeqKey = this.campaignMetaMutationSeq.keys().next().value as string | undefined;
      if (oldestSeqKey) this.campaignMetaMutationSeq.delete(oldestSeqKey);
    }
  }

  private removeSetting(key: string): void {
    const store = this.options.settingsStore;
    if (!store) return;
    try {
      if (store.deleteSetting) store.deleteSetting(key);
      else store.setSetting(key, '');
    } catch {
      // Cache removal must never interrupt primary Ads flows.
    }
  }

  private readCachedOverview(
    identityId: string,
    workspaceId: string,
    input: MarketingAdsOverviewInput,
  ): StoredOverviewCacheEnvelope | null {
    const store = this.options.settingsStore;
    if (!store) return null;
    try {
      const sliceKey = overviewCacheSliceKey(identityId, workspaceId, input);
      const envelope = parseOverviewCacheEnvelope(store.getSetting(sliceKey), workspaceId, this.nowMs());
      if (!envelope) {
        if (store.getSetting(sliceKey)) this.removeSetting(sliceKey);
        return null;
      }
      return envelope;
    } catch {
      return null;
    }
  }

  private writeCachedOverview(
    identityId: string,
    workspaceId: string,
    input: MarketingAdsOverviewInput,
    overview: AdsOverviewPayload,
  ): void {
    const store = this.options.settingsStore;
    if (!store) return;
    try {
      const sliceKey = overviewCacheSliceKey(identityId, workspaceId, input);
      const indexKey = overviewCacheScopeIndexKey(identityId, workspaceId);
      const payload: StoredOverviewCacheEnvelope = {
        version: 1,
        savedAt: this.nowMs(),
        overview: stripOfflineMetadata(overview),
      };
      store.setSetting(sliceKey, JSON.stringify(payload));
      let tracked: string[] = [];
      try {
        const rawIdx = store.getSetting(indexKey);
        const parsed = rawIdx ? JSON.parse(rawIdx) : [];
        if (Array.isArray(parsed)) {
          tracked = parsed.filter((k): k is string => typeof k === 'string' && k.startsWith(OVERVIEW_CACHE_KEY_PREFIX));
        }
      } catch {
        tracked = [];
      }
      const nextTracked = [...tracked.filter((k) => k !== sliceKey), sliceKey];
      while (nextTracked.length > OVERVIEW_CACHE_MAX_SLICES) {
        const evicted = nextTracked.shift();
        if (evicted) this.removeSetting(evicted);
      }
      store.setSetting(indexKey, JSON.stringify(nextTracked));
    } catch {
      // Cache write failure must never fail live overview responses.
    }
  }

  private clearOverviewCacheForScope(identityId: string, workspaceId: string): void {
    const store = this.options.settingsStore;
    if (!store) return;
    try {
      const indexKey = overviewCacheScopeIndexKey(identityId, workspaceId);
      const rawIdx = store.getSetting(indexKey);
      if (rawIdx) {
        try {
          const parsed = JSON.parse(rawIdx);
          if (Array.isArray(parsed)) {
            for (const key of parsed) {
              if (typeof key === 'string' && key.startsWith(OVERVIEW_CACHE_KEY_PREFIX)) {
                this.removeSetting(key);
              }
            }
          }
        } catch {
          // Ignore malformed index entries and still delete the index key.
        }
        this.removeSetting(indexKey);
      }
    } catch {
      // Cache invalidation is best-effort.
    }
  }

  constructor(private readonly options: MarketingAdsServiceOptions) {}

  private async gate(
    roles: readonly CustomerCareRole[],
  ): Promise<{ ok: true; authority: CustomerCareAuthority } | MarketingAdsFailure> {
    let authority: CustomerCareAuthorityLookup;
    try {
      authority = await this.options.resolveAuthority();
    } catch {
      return { ok: false, error: 'unavailable' };
    }
    if (authority === 'unavailable') return { ok: false, error: 'unavailable' };
    if (!authority) return { ok: false, error: 'auth' };
    const currentId = this.options.currentIdentityId();
    if (!currentId || authority.identityId !== currentId) {
      return { ok: false, error: 'access_changed' };
    }
    if (!roles.includes(authority.role)) return { ok: false, error: 'forbidden' };
    return { ok: true, authority };
  }

  private async runCall<T>(
    authority: CustomerCareAuthority,
    fn: () => Promise<MarketingAdsClientResult<T>>,
  ): Promise<MarketingAdsClientResult<T> | MarketingAdsFailure> {
    const result = await fn();
    const after = await this.options.resolveAuthority().catch(() => 'unavailable' as const);
    if (after === 'unavailable' || !after) {
      return result.ok ? { ok: false, error: 'access_changed' } : result;
    }
    if (after.identityId !== authority.identityId || after.workspaceId !== authority.workspaceId) {
      return { ok: false, error: 'access_changed' };
    }
    return result as MarketingAdsClientResult<T> | MarketingAdsClientFailure;
  }

  async getStatus(): Promise<MarketingAdsStatusResult> {
    const g = await this.gate(ADS_READ_ROLES);
    if (!g.ok) return g;
    const res = await this.runCall(g.authority, () => this.options.client.getStatus(g.authority.workspaceId));
    if (!res.ok) return res;
    return { ok: true, status: res.value };
  }

  async beginMetaConnect(): Promise<MarketingAdsBeginConnectResult | MarketingAdsFailure> {
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return g;
    const res = await this.runCall(g.authority, () => this.options.client.startMetaConnect(g.authority.workspaceId));
    if (!res.ok) return res;
    return {
      ok: true,
      workspaceId: g.authority.workspaceId,
      identityId: g.authority.identityId,
      state: res.value.state,
      expiresAt: res.value.expiresAt,
      authorizeUrl: res.value.authorizeUrl,
    };
  }

  async completeMetaConnect(
    state: string,
    code: string,
    pending: { workspaceId: string; identityId: string },
  ): Promise<MarketingAdsOAuthEvent> {
    if (
      typeof state !== 'string' || !OAUTH_STATE_PATTERN.test(state)
      || typeof code !== 'string' || !OAUTH_CODE_PATTERN.test(code)
    ) {
      return { ok: false, error: 'invalid_input' };
    }
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return g;
    if (g.authority.workspaceId !== pending.workspaceId || g.authority.identityId !== pending.identityId) {
      return { ok: false, error: 'access_changed' };
    }
    const res = await this.runCall(
      g.authority,
      () => this.options.client.completeMetaCallback(g.authority.workspaceId, state, code),
    );
    if (!res.ok) return res;
    return {
      ok: true,
      workspaceId: res.value.workspaceId,
      adAccounts: res.value.adAccounts,
      scopes: res.value.scopes,
    };
  }

  async saveMetaAccounts(input: unknown): Promise<MarketingAdsSaveMetaAccountsResult> {
    const parsed = parseSaveMetaAccountsInput(input);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const roles = parsed.accounts === undefined && parsed.campaignPageMap !== undefined
      ? (['owner', 'manager', 'editor'] as const)
      : ADS_MANAGE_ROLES;
    const g = await this.gate(roles);
    if (!g.ok) return g;
    const res = await this.runCall(
      g.authority,
      () => this.options.client.saveMetaAccounts(g.authority.workspaceId, parsed),
    );
    if (!res.ok) return res;
    this.clearOverviewCacheForScope(g.authority.identityId, g.authority.workspaceId);
    return { ok: true, status: res.value };
  }

  async disconnectMetaAds(): Promise<MarketingAdsDisconnectResult> {
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return g;
    const res = await this.runCall(g.authority, () => this.options.client.disconnectMetaAds(g.authority.workspaceId));
    if (!res.ok) return res;
    this.clearOverviewCacheForScope(g.authority.identityId, g.authority.workspaceId);
    return res.value ? { ok: true, status: res.value } : { ok: true };
  }

  async beginGoogleConnect(): Promise<MarketingAdsBeginConnectResult | MarketingAdsFailure> {
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.startGoogleConnect) return { ok: false, error: 'unsupported' };
    const start = this.options.client.startGoogleConnect.bind(this.options.client);
    const res = await this.runCall(g.authority, () => start(g.authority.workspaceId));
    if (!res.ok) return res;
    return {
      ok: true,
      workspaceId: g.authority.workspaceId,
      identityId: g.authority.identityId,
      state: res.value.state,
      expiresAt: res.value.expiresAt,
      authorizeUrl: res.value.authorizeUrl,
    };
  }

  async completeGoogleConnect(
    state: string,
    code: string,
    pending: { workspaceId: string; identityId: string },
  ): Promise<MarketingAdsOAuthEvent> {
    if (
      typeof state !== 'string' || !OAUTH_STATE_PATTERN.test(state)
      || typeof code !== 'string' || !OAUTH_CODE_PATTERN.test(code)
    ) {
      return { ok: false, error: 'invalid_input', provider: 'youtube_ads' };
    }
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return { ...g, provider: 'youtube_ads' };
    if (g.authority.workspaceId !== pending.workspaceId || g.authority.identityId !== pending.identityId) {
      return { ok: false, error: 'access_changed', provider: 'youtube_ads' };
    }
    if (!this.options.client.completeGoogleCallback) {
      return { ok: false, error: 'unsupported', provider: 'youtube_ads' };
    }
    const complete = this.options.client.completeGoogleCallback.bind(this.options.client);
    const res = await this.runCall(g.authority, () => complete(g.authority.workspaceId, state, code));
    if (!res.ok) return { ...res, provider: 'youtube_ads' };
    return {
      ok: true,
      provider: 'youtube_ads',
      workspaceId: res.value.workspaceId,
      adAccounts: res.value.adAccounts,
      scopes: res.value.scopes,
    };
  }

  async saveGoogleAccounts(input: unknown): Promise<MarketingAdsSaveProviderAccountsResult> {
    const parsed = parseSaveProviderAccountsInput(input, GOOGLE_AD_ACCOUNT_ID_PATTERN);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.saveGoogleAccounts) return { ok: false, error: 'unsupported' };
    const save = this.options.client.saveGoogleAccounts.bind(this.options.client);
    const res = await this.runCall(g.authority, () => save(g.authority.workspaceId, parsed));
    if (!res.ok) return res;
    this.clearOverviewCacheForScope(g.authority.identityId, g.authority.workspaceId);
    return { ok: true, status: res.value };
  }

  async disconnectGoogleAds(): Promise<MarketingAdsDisconnectResult> {
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.disconnectGoogleAds) return { ok: false, error: 'unsupported' };
    const disconnect = this.options.client.disconnectGoogleAds.bind(this.options.client);
    const res = await this.runCall(g.authority, () => disconnect(g.authority.workspaceId));
    if (!res.ok) return res;
    this.clearOverviewCacheForScope(g.authority.identityId, g.authority.workspaceId);
    return res.value ? { ok: true, status: res.value } : { ok: true };
  }

  async beginTikTokConnect(): Promise<MarketingAdsBeginConnectResult | MarketingAdsFailure> {
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.startTikTokConnect) return { ok: false, error: 'unsupported' };
    const start = this.options.client.startTikTokConnect.bind(this.options.client);
    const res = await this.runCall(g.authority, () => start(g.authority.workspaceId));
    if (!res.ok) return res;
    return {
      ok: true,
      workspaceId: g.authority.workspaceId,
      identityId: g.authority.identityId,
      state: res.value.state,
      expiresAt: res.value.expiresAt,
      authorizeUrl: res.value.authorizeUrl,
    };
  }

  async completeTikTokConnect(
    state: string,
    code: string,
    pending: { workspaceId: string; identityId: string },
  ): Promise<MarketingAdsOAuthEvent> {
    if (
      typeof state !== 'string' || !OAUTH_STATE_PATTERN.test(state)
      || typeof code !== 'string' || !OAUTH_CODE_PATTERN.test(code)
    ) {
      return { ok: false, error: 'invalid_input', provider: 'tiktok_ads' };
    }
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return { ...g, provider: 'tiktok_ads' };
    if (g.authority.workspaceId !== pending.workspaceId || g.authority.identityId !== pending.identityId) {
      return { ok: false, error: 'access_changed', provider: 'tiktok_ads' };
    }
    if (!this.options.client.completeTikTokCallback) {
      return { ok: false, error: 'unsupported', provider: 'tiktok_ads' };
    }
    const complete = this.options.client.completeTikTokCallback.bind(this.options.client);
    const res = await this.runCall(g.authority, () => complete(g.authority.workspaceId, state, code));
    if (!res.ok) return { ...res, provider: 'tiktok_ads' };
    return {
      ok: true,
      provider: 'tiktok_ads',
      workspaceId: res.value.workspaceId,
      adAccounts: res.value.adAccounts,
      scopes: res.value.scopes,
    };
  }

  async saveTikTokAccounts(input: unknown): Promise<MarketingAdsSaveProviderAccountsResult> {
    const parsed = parseSaveProviderAccountsInput(input, TIKTOK_AD_ACCOUNT_ID_PATTERN);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.saveTikTokAccounts) return { ok: false, error: 'unsupported' };
    const save = this.options.client.saveTikTokAccounts.bind(this.options.client);
    const res = await this.runCall(g.authority, () => save(g.authority.workspaceId, parsed));
    if (!res.ok) return res;
    this.clearOverviewCacheForScope(g.authority.identityId, g.authority.workspaceId);
    return { ok: true, status: res.value };
  }

  async disconnectTikTokAds(): Promise<MarketingAdsDisconnectResult> {
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.disconnectTikTokAds) return { ok: false, error: 'unsupported' };
    const disconnect = this.options.client.disconnectTikTokAds.bind(this.options.client);
    const res = await this.runCall(g.authority, () => disconnect(g.authority.workspaceId));
    if (!res.ok) return res;
    this.clearOverviewCacheForScope(g.authority.identityId, g.authority.workspaceId);
    return res.value ? { ok: true, status: res.value } : { ok: true };
  }

  async getOverview(input: unknown): Promise<MarketingAdsOverviewResult> {
    const parsed = parseOverviewInput(input);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(ADS_READ_ROLES);
    if (!g.ok) return g;

    const { cacheOnly, ...clientInput } = parsed;
    if (cacheOnly === true) {
      const hit = this.readCachedOverview(g.authority.identityId, g.authority.workspaceId, clientInput);
      if (!hit) return { ok: false, error: 'unavailable', reason: 'cache_miss' };
      // Security: never populate campaignMetaCache from disk cache (live network responses only).
      return {
        ok: true,
        overview: {
          ...stripOfflineMetadata(hit.overview),
          cached: true,
          cacheSavedAt: new Date(hit.savedAt).toISOString(),
        },
      };
    }

    const seqBeforeFetch = this.campaignMetaSeq;
    const res = await this.runCall(
      g.authority,
      () => this.options.client.getOverview(g.authority.workspaceId, clientInput),
    );
    if (!res.ok) {
      if (!clientInput.refresh && res.error === 'unavailable') {
        const fallback = this.readCachedOverview(g.authority.identityId, g.authority.workspaceId, clientInput);
        if (fallback) {
          // Security: never populate campaignMetaCache from offline fallback disk cache.
          return {
            ok: true,
            overview: {
              ...stripOfflineMetadata(fallback.overview),
              cached: true,
              offlineFallback: true,
              cacheSavedAt: new Date(fallback.savedAt).toISOString(),
            },
          };
        }
      }
      return res;
    }
    this.writeCachedOverview(g.authority.identityId, g.authority.workspaceId, clientInput, res.value);
    // Cache server-verified campaign name, currency, dailyBudget, effectiveStatus & channelType
    // in main process for native confirmation & defense-in-depth guards (M5/G3/G5).
    // Never overwrite fresher post-mutation dailyBudget/effectiveStatus from a backend-cached or in-flight overview (R1 M1 / R2 LOW #3).
    const accList = Array.isArray(res.value.accounts) ? res.value.accounts : [];
    const campList = Array.isArray(res.value.campaigns) ? res.value.campaigns : [];
    const accCurrency = new Map(accList.map((a) => [a.id, a.currency]));
    const isCachedOverview = res.value.cached === true;
    for (const c of campList) {
      const normalizedProvider = normalizeLegacyAdsProvider(c.provider) ?? c.provider;
      const key = `${g.authority.workspaceId}:${normalizedProvider}:${c.adAccountId}:${c.id}`;
      if ((this.campaignMetaMutationSeq.get(key) ?? 0) > seqBeforeFetch) {
        continue;
      }
      if (isCachedOverview && this.campaignMetaCache.has(key)) {
        continue;
      }
      const currency = (c.currency ?? accCurrency.get(c.adAccountId) ?? null)?.trim().toUpperCase() || null;
      const dailyBudget =
        !isCachedOverview && typeof c.dailyBudget === 'number' && Number.isFinite(c.dailyBudget) && c.dailyBudget > 0
          ? Math.round(c.dailyBudget * 100) / 100
          : null;
      const effectiveStatus =
        !isCachedOverview && typeof c.effectiveStatus === 'string' && c.effectiveStatus.trim()
          ? c.effectiveStatus.trim().toUpperCase()
          : null;
      const resolvedChannel = normalizedProvider === 'youtube_ads' ? resolveGoogleChannelType(c) : null;
      const channelType = resolvedChannel && resolvedChannel !== 'UNKNOWN' ? resolvedChannel : null;
      this.campaignMetaCache.delete(key);
      this.campaignMetaCache.set(key, { name: c.name, currency, dailyBudget, effectiveStatus, channelType });
      if (this.campaignMetaCache.size > 1_000) {
        const oldest = this.campaignMetaCache.keys().next().value as string | undefined;
        if (oldest) this.campaignMetaCache.delete(oldest);
      }
    }
    return { ok: true, overview: res.value };
  }

  async executeCampaignAction(input: unknown): Promise<MarketingAdsExecuteActionResult> {
    // Operator Kill Switch runs BEFORE preflight, confirmation, or network I/O (fail-closed, zero source disclosure).
    if (readCustomerMarketingKillSwitch(this.options.killSwitchOptions).engaged) {
      return { ok: false, error: 'kill_switch_engaged' };
    }
    const parsed = parseExecuteActionInput(input);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(ADS_MANAGE_ROLES);
    if (!g.ok) return g;
    // Phase 0/2 Security Gate (ADR 2026-12-04): fail-closed main-process mutation lock for Google & YouTube
    // budget/status mutations; strictly reversible campaign-level exclusions pass into main-process status +
    // audit verification and native owner confirmation.
    if (isGoogleAdsMutationLocked(parsed.provider, parsed.action)) {
      return { ok: false, error: 'forbidden', reason: GOOGLE_ADS_PHASE0_LOCK_REASON };
    }
    if (!this.options.client.executeCampaignAction) return { ok: false, error: 'unsupported' };

    const metaKey = `${g.authority.workspaceId}:${parsed.provider}:${parsed.accountId}:${parsed.campaignId}`;
    const cachedMeta = this.campaignMetaCache.get(metaKey) ?? null;

    let confirmedKeywordText = parsed.keywordText;
    let confirmedMatchType = parsed.matchType;
    let confirmedPlacement = parsed.placement;
    let confirmedPlacementType = parsed.placementType;

    // H1 + M2 + G5: Enforce Google exclusion gate, channelType binding, 24h cap & Undo audit verification strictly in main process.
    if (isGoogleExclusionMutationAction(parsed.action)) {
      const statusRes = await this.options.client.getStatus(g.authority.workspaceId);
      if (!statusRes.ok) return statusRes;
      const gg = statusRes.value.providers.youtube_ads;
      const exclusionsAllowed = Boolean(
        gg
        && gg.connected
        && gg.status === 'connected'
        && gg.canMutateExclusions === true
        && gg.scopes.some((s) => s === 'adwords' || s === 'https://www.googleapis.com/auth/adwords'),
      );
      if (!exclusionsAllowed) {
        return { ok: false, error: 'forbidden', reason: 'google_exclusions_disabled' };
      }

      if (
        parsed.action === 'add_campaign_negative_keyword'
        || parsed.action === 'exclude_youtube_placement'
      ) {
        // G5: Enforce ADR 3.2 channelType binding when server-cached campaign channelType is known.
        if (parsed.action === 'add_campaign_negative_keyword' && cachedMeta?.channelType && cachedMeta.channelType !== 'SEARCH') {
          return { ok: false, error: 'rejected', reason: 'channel_type_unsupported' };
        }
        if (parsed.action === 'exclude_youtube_placement' && cachedMeta?.channelType && cachedMeta.channelType !== 'VIDEO') {
          return { ok: false, error: 'rejected', reason: 'channel_type_unsupported' };
        }
        // G5 / R1 LOW-3: Enforce main-process 24h rolling exclusion add cap (20/campaign/24h) fail-closed before native confirmation.
        if (!this.options.client.listCampaignActionAudits) {
          return { ok: false, error: 'rejected', reason: 'invalid_request' };
        }
        const auditsRes = await this.options.client.listCampaignActionAudits(g.authority.workspaceId, 100);
        if (!auditsRes.ok) return auditsRes;
        const nowMs = this.nowMs();
        const recentExclCount = auditsRes.value.filter((a) => {
          const auditProvider = normalizeLegacyAdsProvider(a.provider) ?? a.provider;
          if (
            auditProvider !== parsed.provider
            || a.accountId !== parsed.accountId
            || a.campaignId !== parsed.campaignId
            || (a.action !== 'add_campaign_negative_keyword' && a.action !== 'exclude_youtube_placement')
            || (a.status !== 'succeeded' && a.status !== 'pending' && a.status !== 'unknown')
          ) {
            return false;
          }
          const createdMs = Date.parse(a.createdAt);
          return Number.isFinite(createdMs) && nowMs - createdMs <= 24 * 60 * 60_000;
        }).length;
        if (recentExclCount >= GOOGLE_MAX_DAILY_EXCLUSIONS_PER_CAMPAIGN) {
          return { ok: false, error: 'rejected', reason: 'exclusion_cap_exceeded' };
        }
      }

      if (
        parsed.action === 'remove_campaign_negative_keyword'
        || parsed.action === 'remove_youtube_placement_exclusion'
      ) {
        if (!this.options.client.listCampaignActionAudits || !parsed.revertsAuditId) {
          return { ok: false, error: 'rejected', reason: 'invalid_request' };
        }
        const auditsRes = await this.options.client.listCampaignActionAudits(g.authority.workspaceId, 100);
        if (!auditsRes.ok) return auditsRes;
        const audits = auditsRes.value;
        const expectedAddAction =
          parsed.action === 'remove_campaign_negative_keyword'
            ? 'add_campaign_negative_keyword'
            : 'exclude_youtube_placement';
        const target = audits.find((a) => a.id === parsed.revertsAuditId);
        if (
          !target
          || target.status !== 'succeeded'
          || target.action !== expectedAddAction
          || target.provider !== parsed.provider
          || target.accountId !== parsed.accountId
          || target.campaignId !== parsed.campaignId
          || typeof target.newValue.criterionResourceName !== 'string'
          || target.newValue.criterionResourceName.length === 0
        ) {
          return { ok: false, error: 'rejected', reason: 'invalid_request' };
        }
        const createdMs = Date.parse(target.createdAt);
        if (!Number.isFinite(createdMs) || this.nowMs() - createdMs > 30 * 24 * 60 * 60_000) {
          return { ok: false, error: 'rejected', reason: 'expired' };
        }
        const alreadyReverted = audits.some(
          (a) =>
            a.revertsAuditId === target.id
            && (a.status === 'succeeded' || a.status === 'pending' || a.status === 'unknown'),
        );
        if (alreadyReverted) {
          return { ok: false, error: 'rejected', reason: 'already_reverted' };
        }
        // Populate verified target value from immutable audit record so native OS dialog shows exact removal target.
        confirmedKeywordText = target.newValue.keywordText ?? undefined;
        confirmedMatchType = target.newValue.matchType ?? undefined;
        confirmedPlacement = target.newValue.placement ?? undefined;
        confirmedPlacementType = target.newValue.placementType ?? undefined;
      }
    } else {
      // G3a: When main process holds a live server-cached dailyBudget or effectiveStatus, reject forged/stale
      // renderer expectations BEFORE opening the native confirmation dialog.
      if (
        parsed.action === 'update_daily_budget'
        && cachedMeta?.dailyBudget !== null
        && cachedMeta?.dailyBudget !== undefined
        && typeof parsed.expectedCurrentDailyBudget === 'number'
        && Math.abs(parsed.expectedCurrentDailyBudget - cachedMeta.dailyBudget) > 0.01
      ) {
        return { ok: false, error: 'rejected', reason: 'stale_state' };
      }
      if (
        (parsed.action === 'pause_campaign' || parsed.action === 'enable_campaign')
        && (cachedMeta?.effectiveStatus === 'ACTIVE' || cachedMeta?.effectiveStatus === 'PAUSED')
        && parsed.expectedCurrentStatus !== cachedMeta.effectiveStatus
      ) {
        return { ok: false, error: 'rejected', reason: 'stale_state' };
      }

      // G3b: Verify Meta/TikTok `revertsAuditId` against immutable backend audit records in main process
      // BEFORE opening confirmation so a compromised renderer can NEVER bypass the +30% cap with a random UUID.
      if (parsed.revertsAuditId) {
        if (!this.options.client.listCampaignActionAudits) {
          return { ok: false, error: 'rejected', reason: 'invalid_request' };
        }
        const auditsRes = await this.options.client.listCampaignActionAudits(g.authority.workspaceId, 100);
        if (!auditsRes.ok) return auditsRes;
        const audits = auditsRes.value;
        const target = audits.find((a) => a.id === parsed.revertsAuditId);
        const expectedOriginalAction: AdsCampaignMutationAction =
          parsed.action === 'pause_campaign'
            ? 'enable_campaign'
            : parsed.action === 'enable_campaign'
              ? 'pause_campaign'
              : 'update_daily_budget';
        const budgetMatchesTarget =
          parsed.action !== 'update_daily_budget'
          || (
            typeof target?.previousValue.dailyBudget === 'number'
            && Number.isFinite(target.previousValue.dailyBudget)
            && target.previousValue.dailyBudget > 0
            && typeof parsed.nextDailyBudget === 'number'
            && Math.abs(parsed.nextDailyBudget - target.previousValue.dailyBudget) <= 0.01
          );
        if (
          !target
          || target.status !== 'succeeded'
          || target.revertsAuditId !== null
          || target.action !== expectedOriginalAction
          || target.provider !== parsed.provider
          || target.accountId !== parsed.accountId
          || target.campaignId !== parsed.campaignId
          || !budgetMatchesTarget
        ) {
          return { ok: false, error: 'rejected', reason: 'invalid_request' };
        }
        const createdMs = Date.parse(target.createdAt);
        const nowMs = this.nowMs();
        if (!Number.isFinite(createdMs) || createdMs > nowMs + 5 * 60_000 || nowMs - createdMs > 24 * 60 * 60_000) {
          return { ok: false, error: 'rejected', reason: 'expired' };
        }
        const alreadyReverted = audits.some(
          (a) =>
            a.revertsAuditId === target.id
            && (a.status === 'succeeded' || a.status === 'pending' || a.status === 'unknown'),
        );
        if (alreadyReverted) {
          return { ok: false, error: 'rejected', reason: 'already_reverted' };
        }
      }
    }

    // F5/M5: Main-process-owned owner confirmation with single-flight lock (fail-closed if omitted or busy).
    if (!this.options.confirmMutation) {
      return { ok: false, error: 'declined', reason: 'confirmation_unavailable' };
    }
    if (this.confirmInFlight) {
      return { ok: false, error: 'declined', reason: 'busy' };
    }
    const verifiedCurrentDailyBudget =
      parsed.action === 'update_daily_budget'
        ? (cachedMeta?.dailyBudget ?? parsed.expectedCurrentDailyBudget)
        : undefined;
    const budgetDeltaPct =
      parsed.action === 'update_daily_budget'
      && typeof verifiedCurrentDailyBudget === 'number'
      && verifiedCurrentDailyBudget > 0
      && typeof parsed.nextDailyBudget === 'number'
        ? Number((((parsed.nextDailyBudget - verifiedCurrentDailyBudget) / verifiedCurrentDailyBudget) * 100).toFixed(1))
        : null;
    let ownerApproved = false;
    this.confirmInFlight = true;
    try {
      ownerApproved = (await this.options.confirmMutation({
        workspaceId: g.authority.workspaceId,
        provider: parsed.provider,
        accountId: parsed.accountId,
        campaignId: parsed.campaignId,
        campaignName: cachedMeta?.name ?? null,
        currency: cachedMeta?.currency ?? null,
        action: parsed.action,
        reason: parsed.reason,
        expectedCurrentStatus: parsed.expectedCurrentStatus,
        expectedCurrentDailyBudget: verifiedCurrentDailyBudget,
        nextDailyBudget: parsed.nextDailyBudget,
        keywordText: confirmedKeywordText,
        matchType: confirmedMatchType,
        placement: confirmedPlacement,
        placementType: confirmedPlacementType,
        budgetDeltaPct,
        revertsAuditId: parsed.revertsAuditId ?? null,
      })) === true;
    } catch {
      ownerApproved = false;
    } finally {
      this.confirmInFlight = false;
    }
    if (!ownerApproved) {
      return { ok: false, error: 'declined', reason: 'owner_cancelled' };
    }
    // Re-check Kill Switch & live authority/identity AFTER confirmation dialog before dispatching to backend.
    if (readCustomerMarketingKillSwitch(this.options.killSwitchOptions).engaged) {
      return { ok: false, error: 'kill_switch_engaged' };
    }
    const postConfirmGate = await this.gate(ADS_MANAGE_ROLES);
    if (
      !postConfirmGate.ok
      || postConfirmGate.authority.workspaceId !== g.authority.workspaceId
      || postConfirmGate.authority.identityId !== g.authority.identityId
    ) {
      return { ok: false, error: 'access_changed' };
    }
    const exec = this.options.client.executeCampaignAction.bind(this.options.client);
    // Do NOT wrap in runCall: once a real-money campaign mutation succeeds on the backend,
    // a transient post-call resolveAuthority() outage must never convert the real audit
    // result into an error and invite a duplicate retry.
    const isMetaOrTikTokStateMutation =
      parsed.action === 'update_daily_budget'
      || parsed.action === 'pause_campaign'
      || parsed.action === 'enable_campaign';
    const res = await exec(g.authority.workspaceId, parsed);
    if (!res.ok) {
      // L5: On ambiguous network failure (e.g. timeout after dispatch), outcome is unknown —
      // evict local caches so subsequent reads/retries re-sync live state rather than trusting stale cache.
      this.clearOverviewCacheForScope(postConfirmGate.authority.identityId, postConfirmGate.authority.workspaceId);
      if (isMetaOrTikTokStateMutation) {
        this.recordCampaignMetaMutationSeq(metaKey);
        this.campaignMetaCache.delete(metaKey);
      }
      return res;
    }
    this.clearOverviewCacheForScope(postConfirmGate.authority.identityId, postConfirmGate.authority.workspaceId);
    // R1 M1 + R2 LOW #1/#2/#3: Synchronize campaignMetaCache after Meta/TikTok budget/status mutations.
    if (isMetaOrTikTokStateMutation) {
      const audit = res.value.audit;
      if (res.value.replayed) {
        // R2 LOW #1: Replayed idempotency key returns an older audit whose newValue may no longer match live state.
        this.recordCampaignMetaMutationSeq(metaKey);
        this.campaignMetaCache.delete(metaKey);
      } else if (audit.status === 'succeeded') {
        this.recordCampaignMetaMutationSeq(metaKey);
        const nextDailyBudget =
          parsed.action === 'update_daily_budget'
            ? (
              typeof audit.newValue.dailyBudget === 'number'
              && Number.isFinite(audit.newValue.dailyBudget)
              && audit.newValue.dailyBudget > 0
                ? Math.round(audit.newValue.dailyBudget * 100) / 100
                : (
                  typeof parsed.nextDailyBudget === 'number'
                  && Number.isFinite(parsed.nextDailyBudget)
                  && parsed.nextDailyBudget > 0
                    ? Math.round(parsed.nextDailyBudget * 100) / 100
                    : null
                )
            )
            : (cachedMeta?.dailyBudget ?? null);
        const rawNewStatus =
          typeof audit.newValue.status === 'string' ? audit.newValue.status.trim().toUpperCase() : '';
        const nextEffectiveStatus =
          parsed.action === 'pause_campaign'
            ? (rawNewStatus === 'ACTIVE' || rawNewStatus === 'PAUSED' ? rawNewStatus : 'PAUSED')
            : parsed.action === 'enable_campaign'
              ? (rawNewStatus === 'ACTIVE' || rawNewStatus === 'PAUSED' ? rawNewStatus : 'ACTIVE')
              : (cachedMeta?.effectiveStatus ?? null);
        this.campaignMetaCache.delete(metaKey);
        this.campaignMetaCache.set(metaKey, {
          name: cachedMeta?.name ?? (audit.campaignName?.trim() || null),
          currency: cachedMeta?.currency ?? (audit.currency?.trim().toUpperCase() || null),
          dailyBudget: nextDailyBudget,
          effectiveStatus: nextEffectiveStatus,
          channelType: cachedMeta?.channelType ?? null,
        });
        if (this.campaignMetaCache.size > 1_000) {
          const oldest = this.campaignMetaCache.keys().next().value as string | undefined;
          if (oldest) this.campaignMetaCache.delete(oldest);
        }
      } else if (audit.status === 'pending' || audit.status === 'unknown') {
        // R2 LOW #2: Only drop cached entry on uncertain statuses ('pending' | 'unknown');
        // keep cached state intact when audit.status === 'failed' because provider state did not change.
        this.recordCampaignMetaMutationSeq(metaKey);
        this.campaignMetaCache.delete(metaKey);
      }
    }
    return { ok: true, replayed: res.value.replayed, audit: res.value.audit };
  }

  async listCampaignActionAudits(input?: unknown): Promise<MarketingAdsAuditListResult> {
    const limit = parseAuditListLimit(input);
    if (limit === null) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(ADS_READ_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.listCampaignActionAudits) return { ok: true, audits: [] };
    const list = this.options.client.listCampaignActionAudits.bind(this.options.client);
    const res = await this.runCall(g.authority, () => list(g.authority.workspaceId, limit));
    if (!res.ok) return res;
    return { ok: true, audits: res.value };
  }

  async getGoogleSearchTerms(input?: unknown): Promise<MarketingAdsGoogleSearchTermsResult> {
    const parsed = parseGoogleDrilldownInput(input);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(ADS_READ_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.getGoogleSearchTerms) return { ok: false, error: 'unsupported' };
    const fetchTerms = this.options.client.getGoogleSearchTerms.bind(this.options.client);
    const res = await this.runCall(g.authority, () => fetchTerms(g.authority.workspaceId, parsed));
    if (!res.ok) return res;
    return { ok: true, payload: res.value };
  }

  async getGoogleKeywords(input?: unknown): Promise<MarketingAdsGoogleKeywordsResult> {
    const parsed = parseGoogleDrilldownInput(input);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(ADS_READ_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.getGoogleKeywords) return { ok: false, error: 'unsupported' };
    const fetchKeywords = this.options.client.getGoogleKeywords.bind(this.options.client);
    const res = await this.runCall(g.authority, () => fetchKeywords(g.authority.workspaceId, parsed));
    if (!res.ok) return res;
    return { ok: true, payload: res.value };
  }

  async getGooglePlacements(input?: unknown): Promise<MarketingAdsGooglePlacementsResult> {
    const parsed = parseGoogleDrilldownInput(input);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(ADS_READ_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.getGooglePlacements) return { ok: false, error: 'unsupported' };
    const fetchPlacements = this.options.client.getGooglePlacements.bind(this.options.client);
    const res = await this.runCall(g.authority, () => fetchPlacements(g.authority.workspaceId, parsed));
    if (!res.ok) return res;
    return { ok: true, payload: res.value };
  }

  async getGooglePaidOrganic(input?: unknown): Promise<MarketingAdsGooglePaidOrganicResult> {
    const parsed = parseGoogleDrilldownInput(input);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(ADS_READ_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.getGooglePaidOrganic) return { ok: false, error: 'unsupported' };
    const fetchPaidOrganic = this.options.client.getGooglePaidOrganic.bind(this.options.client);
    const res = await this.runCall(g.authority, () => fetchPaidOrganic(g.authority.workspaceId, parsed));
    if (!res.ok) return res;
    return { ok: true, payload: res.value };
  }

  async getMetaAdSets(input?: unknown): Promise<MarketingAdsMetaAdSetsResult> {
    const parsed = parseMetaDrilldownInput(input);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(ADS_READ_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.getMetaAdSets) return { ok: false, error: 'unsupported' };
    const fetchAdSets = this.options.client.getMetaAdSets.bind(this.options.client);
    const res = await this.runCall(g.authority, () => fetchAdSets(g.authority.workspaceId, parsed));
    if (!res.ok) return res;
    return { ok: true, payload: res.value };
  }

  async getMetaAds(input?: unknown): Promise<MarketingAdsMetaAdsResult> {
    const parsed = parseMetaDrilldownInput(input);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(ADS_READ_ROLES);
    if (!g.ok) return g;
    if (!this.options.client.getMetaAds) return { ok: false, error: 'unsupported' };
    const fetchAds = this.options.client.getMetaAds.bind(this.options.client);
    const res = await this.runCall(g.authority, () => fetchAds(g.authority.workspaceId, parsed));
    if (!res.ok) return res;
    return { ok: true, payload: res.value };
  }
}

export type { MarketingAdsConnectResult };
