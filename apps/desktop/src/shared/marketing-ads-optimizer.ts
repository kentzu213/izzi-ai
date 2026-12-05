/**
 * Pure, deterministic Multi-Platform Ads Optimization Engine (Meta, Google/YouTube & TikTok — Read-Only / Draft-First).
 *
 * Runs identically in Renderer and Main without Node crypto or network I/O:
 * - Polymorphic per-channel diagnosis (Facebook Messenger/POAS vs Google Search/PMax vs YouTube Video vs TikTok)
 * - Unit Economics & Profit Calculator (Break-Even ROAS, Gross/Net ROAS, MER, Contribution Margin, POAS, True ROI)
 * - Provider- & Objective-Aware 3-Tier KPI Evaluation (not_met / met / good) + 4th honest state (insufficient_data) with Minimum Sample Gate
 * - 5-Layer Root-Cause Diagnostic Tree (Tracking -> Creative -> Auction/Targeting -> Messenger/CRM -> Sales/Profit)
 * - Non-destructive Draft Action Cards (--draft default, forbids permanent delete, includes Learning Phase risk & rollback)
 * - 3 Built-in Monitoring Schedule Evaluators (R5.1 declarative templates wired to AdsWatchdogService)
 *
 * @module shared/marketing-ads-optimizer
 */
import {
  ADS_DATE_PRESETS,
  ADS_DATE_PRESET_LABELS,
  GOOGLE_ADS_CHANNEL_TYPE_LABELS,
  isYouTubeVideoCampaign,
  normalizeLegacyAdsProvider,
  quantizeAdsBudgetAmount,
  resolveGoogleChannelType,
  type AdsCampaignMutationAction,
  type AdsDatePreset,
  type AdsOverviewPayload,
  type AdsPageBreakdown,
  type AdsProvider,
  type GoogleAdsSubView,
  type UnifiedAdCampaign,
} from './marketing-ads-types';

export type AdsKpiPresetId =
  | 'messenger_lead_vn'
  | 'messenger_cod_deposit'
  | 'profit_poas_scale';

export type AdsKpiStatus =
  | 'not_met'
  | 'met'
  | 'good'
  | 'insufficient_data';

export type AdsDiagnosticLayerId =
  | 'tracking_attribution'
  | 'creative_attention'
  | 'auction_targeting'
  | 'messenger_crm_funnel'
  | 'sales_profit_poas';

export type AdsEvidenceCheckState = 'pass' | 'fail' | 'unknown' | 'not_applicable';

export const HIGH_UNATTRIBUTED_THRESHOLD_PCT = 40;
export const PANCAKE_OBSERVED_MARGIN_MIN_PCT = -100;
export const PANCAKE_OBSERVED_MARGIN_MAX_PCT = 95;
export const PANCAKE_OBSERVED_MARGIN_LOW_WARN_PCT = 5;

export interface AdsKpiConfig {
  targetCostPerMessageVnd: number;
  targetCostPerPhoneLeadVnd: number;
  targetPhoneCaptureRatePct: number;
  targetCostPerDepositVnd: number;
  targetPoas: number;
  maxFrequencyWarn: number;
  maxFrequencyDanger: number;
  minSpendSampleVnd: number;
  minMessagesSample: number;
  minImpressionsSample: number;
}

export interface AdsEconomicsConfig {
  /** Gross margin before ads & variable fulfillment fees (% of revenue, 5-95). */
  grossMarginPct: number;
  /** Average order value (VND) used when POS order totals are not yet synced. */
  avgOrderValueVnd: number;
  /** Target marketing cost ratio as % of revenue (CIR, e.g. 15% for Xuong Dong Dai Long). */
  targetMarketingCostPct: number;
  /** Estimated close rate from attributed phone leads to paid orders (%, null if not configured yet). */
  phoneCloseRatePct: number | null;
  /** When true and AOV + phoneCloseRatePct are set, derives Cost/Phone cap = AOV * closeRate * targetMarketingCostPct. */
  useCirPhoneCap: boolean;
  /** Average outbound shipping + COD collection fee per order (VND). */
  shippingAndCodFeePerOrderVnd: number;
  /** Expected or observed COD return/cancellation rate (0-80%). */
  returnRatePct: number;
  /** Average reverse shipping/packaging loss per returned order (VND). */
  returnCostPerOrderVnd: number;
  /** Sales staff commission (% of delivered revenue, 0-50%). */
  salesCommissionPct: number;
  /** Tax + payment gateway fees (% of delivered revenue, 0-30%). */
  taxAndPaymentFeePct: number;
  /** Days required for COD orders to mature into delivered/returned outcome (1-30). */
  codMaturityDays: number;
  /** The exact reporting datePreset to which manual orders/revenue belong (prevents cross-window distortion). */
  manualOrdersDatePreset: AdsDatePreset | null;
  /** Optional operator-entered confirmed orders for `manualOrdersDatePreset` (until live Pancake POS sync). */
  manualConfirmedOrders: number | null;
  /** Optional operator-entered delivered orders for `manualOrdersDatePreset`. */
  manualDeliveredOrders: number | null;
  /** Optional operator-entered total shop revenue (VND) for blended MER in `manualOrdersDatePreset`. */
  manualShopTotalRevenueVnd: number | null;
}

export interface AdsPancakePosSnapshot {
  shopId: string;
  shopName: string;
  datePreset: AdsDatePreset;
  syncedAt: string;
  totalOrdersFetched: number;
  truncated: boolean;
  confirmedOrders: number;
  deliveredOrders: number;
  returningOrReturnedOrders: number;
  canceledOrders: number;
  grossRevenueVnd: number;
  deliveredRevenueVnd: number;
  totalCogsVnd: number | null;
  cogsCoveredOrders: number;
  avgOrderValueVnd: number | null;
  observedReturnRatePct: number | null;
  observedGrossMarginPct: number | null;
}

export interface AdsPancakePosShopOption {
  id: string;
  name: string;
  currency: string;
}

export interface AdsPancakePosConnectionSummary {
  connected: boolean;
  vaultState: 'ready' | 'locked';
  shopId: string | null;
  shopName: string | null;
  connectedAt: string | null;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  lastSnapshot: AdsPancakePosSnapshot | null;
}

export interface AdsPancakePosConnectInput {
  apiKey: string;
  shopId?: string;
  datePreset?: AdsDatePreset;
}

export type AdsPancakePosConnectResult =
  | {
    ok: true;
    status: 'connected';
    summary: AdsPancakePosConnectionSummary;
    config?: AdsWorkspaceOptimizerConfig;
  }
  | {
    ok: true;
    status: 'select_shop';
    shops: AdsPancakePosShopOption[];
  }
  | AdsOptimizerFailure;

export interface AdsPancakePosSyncInput {
  datePreset: AdsDatePreset;
  applyToEconomics?: boolean;
}

export type AdsPancakePosSyncResult =
  | {
    ok: true;
    summary: AdsPancakePosConnectionSummary;
    snapshot: AdsPancakePosSnapshot;
    config: AdsWorkspaceOptimizerConfig;
  }
  | AdsOptimizerFailure;

export type AdsScheduleTemplateId =
  | 'ads-pacing-stoploss-3h'
  | 'ads-morning-brief-daily'
  | 'ads-weekly-poas-creative';

export interface AdsWatchScheduleRule {
  id: AdsScheduleTemplateId;
  enabled: boolean;
  hoursLocal: string[];
  weekdays: number[];
  includeAiSummary: boolean;
  lastRunAt: string | null;
  lastSlotKey: string | null;
  lastAlertSignature?: string | null;
}

export interface AdsWatchRunRecord {
  id: string;
  scheduleId: AdsScheduleTemplateId;
  scheduleName: string;
  trigger: 'scheduled' | 'manual';
  ranAt: string;
  datePreset: AdsDatePreset;
  status: 'ok' | 'alert' | 'error';
  redCampaignsCount: number;
  draftActionsCount: number;
  spendVnd: number;
  phoneLeads: number;
  costPerPhoneVnd: number | null;
  headline: string;
  topAlerts: string[];
  errorMessage: string | null;
}

export interface AdsWatchSchedulerSnapshot {
  rules: AdsWatchScheduleRule[];
  recentRuns: AdsWatchRunRecord[];
  activeAlertCount: number;
}

export interface AdsWatchSaveScheduleInput {
  id: AdsScheduleTemplateId;
  enabled: boolean;
  includeAiSummary?: boolean;
}

export interface AdsWatchEvent {
  workspaceId: string;
  snapshot: AdsWatchSchedulerSnapshot;
  latestRun: AdsWatchRunRecord;
}

export interface AdsWorkspaceOptimizerConfig {
  schemaVersion: 1;
  presetId: AdsKpiPresetId;
  kpi: AdsKpiConfig;
  economics: AdsEconomicsConfig;
  pancakeSync?: AdsPancakePosSnapshot | null;
  pancakeSnapshotsByPreset?: Partial<Record<AdsDatePreset, AdsPancakePosSnapshot>>;
  updatedAt: string | null;
}

export type AdsOptimizerConfigSaveInput = AdsWorkspaceOptimizerConfig & {
  expectedWorkspaceId?: string;
};

export interface AdsOptimizerSkillSummary {
  id: string;
  version: string;
  layer: 'audit' | 'attribution' | 'economics' | 'optimize';
  license: 'MIT';
  sha256Short: string;
  description: string;
  mode: 'read_only';
}

export interface AdsUnitEconomicsReport {
  netContributionMarginPct: number | null;
  breakEvenRoas: number | null;
  orderSource: 'pancake_pos' | 'crm_deposits' | 'manual_input' | 'none';
  revenueScope: 'whole_shop_blended' | 'manual_declared' | 'crm_attributed' | 'none';
  confirmedOrdersUsed: number;
  deliveredOrdersUsed: number;
  estimatedGrossRevenueVnd: number | null;
  estimatedNetRevenueVnd: number | null;
  contributionMarginPreAdsVnd: number | null;
  netProfitAfterAdsVnd: number | null;
  grossRoas: number | null;
  netRoas: number | null;
  mer: number | null;
  blendedNetMer: number | null;
  blendedPoas: number | null;
  poas: number | null;
  trueRoiPct: number | null;
  dataCoverageStatus: 'complete' | 'partial' | 'missing_sales_data';
  assumptions: string[];
}

export interface AdsCampaignKpiEvaluation {
  campaignId: string;
  status: AdsKpiStatus;
  label: string;
  tone: 'good' | 'warn' | 'danger' | 'neutral';
  sampleSufficient: boolean;
  /** True ONLY when Cost-per-Message exceeded >125% target or an explicit MESSAGES campaign spent >= sample with 0 messages (M2). */
  costPerMessageRedFlag?: boolean;
  reasons: string[];
  costPerMessageVnd: number | null;
  pagePhoneCaptureRatePct: number | null;
  pageCostPerPhoneLeadVnd: number | null;
}

export interface AdsPhoneCirSummary {
  targetMarketingCostPct: number;
  avgOrderValueVnd: number;
  phoneCloseRatePct: number | null;
  useCirPhoneCap: boolean;
  expectedRevenuePerPhoneVnd: number | null;
  derivedCostPerPhoneCapVnd: number | null;
  goodCostPerPhoneCapVnd: number;
  effectiveCostPerPhoneCapVnd: number;
  failCostPerPhoneCapVnd: number;
  capSource: 'cir_formula' | 'manual_kpi';
  requiredRevenueAtTargetCirVnd: number | null;
  estimatedRevenueFromPhonesVnd: number | null;
  estimatedMarketingCostPct: number | null;
  actualPhoneCaptureRatePct: number | null;
  actualCostPerPhoneVnd: number | null;
  overallStatus: AdsKpiStatus;
}

export interface AdsAccountKpiSummary {
  counts: Record<AdsKpiStatus, number>;
  attributedLeads: number;
  unattributedLeads: number;
  unattributedRatioPct: number | null;
  dataCoveragePct: number;
  evaluationsById: Record<string, AdsCampaignKpiEvaluation>;
  economics: AdsUnitEconomicsReport;
  phoneCir: AdsPhoneCirSummary;
}

export interface AdsDiagnosticFinding {
  layer: AdsDiagnosticLayerId;
  layerLabel: string;
  state: AdsEvidenceCheckState;
  title: string;
  observation: string;
  diagnosis: string;
  recommendation: string;
  confidence: 'high' | 'medium' | 'low';
  affectedCampaignIds: string[];
}

export interface AdsCampaignMutationProposal {
  provider: AdsProvider;
  accountId: string;
  campaignId: string;
  campaignName: string;
  action: AdsCampaignMutationAction;
  currency: string;
  currentStatus: 'ACTIVE' | 'PAUSED';
  nextStatus?: 'ACTIVE' | 'PAUSED';
  currentDailyBudget: number | null;
  suggestedDailyBudget?: number | null;
  deltaPct?: number | null;
  defaultReason: string;
}

export interface AdsDraftActionCard {
  id: string;
  title: string;
  category: 'tracking' | 'budget' | 'creative' | 'sales_funnel' | 'scale';
  priority: 'critical' | 'high' | 'medium';
  targetCampaignId: string | null;
  targetCampaignName: string | null;
  observation: string;
  diagnosis: string;
  proposedChange: string;
  expectedImpact: string;
  learningPhaseRisk: 'none' | 'low' | 'medium' | 'high';
  rollbackNote: string;
  executionMode: 'draft_only';
  /** Optional structured campaign edit ready for explicit 1-click Owner/Manager approval modal. */
  executableAction?: AdsCampaignMutationProposal | null;
}

export interface AdsScheduleTemplatePreview {
  id: string;
  name: string;
  cadenceLabel: string;
  description: string;
  executionMode: 'report_only' | 'draft_approval';
}

export interface AdsPromptAnalysisInput {
  prompt: string;
  selectedCampaignIds: string[];
  overview: AdsOverviewPayload;
  config?: AdsWorkspaceOptimizerConfig;
}

export interface AdsOptimizationAnalysisResult {
  ok: true;
  generatedAt: string;
  mode: 'read_only_draft';
  scopeLabel: string;
  selectedCampaignIds: string[];
  accountSummary: AdsAccountKpiSummary;
  findings: AdsDiagnosticFinding[];
  draftActions: AdsDraftActionCard[];
  skillsUsed: AdsOptimizerSkillSummary[];
  scheduleTemplates: AdsScheduleTemplatePreview[];
  aiSynthesis: string | null;
  fallbackUsed: boolean;
  fallbackReason: string | null;
}

export interface AdsOptimizerConfigResult {
  ok: true;
  config: AdsWorkspaceOptimizerConfig;
}

export interface AdsOptimizerFailure {
  ok: false;
  error: 'auth' | 'forbidden' | 'unavailable' | 'invalid_input' | 'pii_blocked';
  message: string;
}

export const ADS_KPI_STATUS_META: Readonly<Record<AdsKpiStatus, { label: string; tone: 'good' | 'warn' | 'danger' | 'neutral' }>> = {
  not_met: { label: 'Chưa đạt', tone: 'danger' },
  met: { label: 'Đạt KPI', tone: 'warn' },
  good: { label: 'Tốt (Scale)', tone: 'good' },
  insufficient_data: { label: 'Chưa đủ dữ liệu', tone: 'neutral' },
};

export const ADS_PRESET_LABELS: Readonly<Record<AdsKpiPresetId, { label: string; hint: string }>> = {
  messenger_lead_vn: {
    label: 'Tin nhắn thu SĐT (VN)',
    hint: 'Tối ưu Giá/Tin, Giá/SĐT đối soát CRM và Tỷ lệ ra SĐT.',
  },
  messenger_cod_deposit: {
    label: 'Chốt Cọc / COD giá trị cao',
    hint: 'Theo dõi sát Giá/Cọc, tỷ lệ hoàn COD và độ trễ giao hàng 5-7 ngày.',
  },
  profit_poas_scale: {
    label: 'Lợi nhuận thực (POAS / ROAS)',
    hint: 'Tối ưu trực tiếp theo Lãi gộp sau giá vốn (POAS >= 1,5x) và MER.',
  },
};

export const ADS_ONE_CLICK_PROMPTS: ReadonlyArray<{ id: string; label: string; prompt: string }> = [
  {
    id: 'why_not_met',
    label: 'Vì sao Giá/SĐT vượt trần MKT 15%?',
    prompt: 'Phân tích các chiến dịch và Page có Giá/SĐT vượt trần chi phí Marketing mục tiêu hoặc tỷ lệ ra SĐT thấp, tách rõ nguyên nhân từ Ads hay khâu tư vấn Page và đề xuất 3 bước xử lý an toàn.',
  },
  {
    id: 'safe_scale',
    label: 'Camp nào ra SĐT tốt để bật lại / Scale?',
    prompt: 'Tìm các chiến dịch đạt KPI Tốt hoặc chiến dịch đang tạm dừng nhưng có giá tin nhắn và tỷ lệ ra SĐT tốt, lập kế hoạch bật lại hoặc scale ngân sách an toàn không làm reset Learning Phase.',
  },
  {
    id: 'page_compare',
    label: 'So sánh hiệu quả SĐT giữa các Page',
    prompt: 'So sánh tỷ lệ ra SĐT, Giá/SĐT và doanh số cần đạt theo mốc MKT mục tiêu giữa các Page hiện có, chỉ rõ Page nào đang bị nghẽn phễu tư vấn và điểm mù SĐT chưa gắn Ads.',
  },
  {
    id: 'creative_fatigue',
    label: 'Gợi ý 3 Hook & câu chào tăng tỷ lệ ra SĐT',
    prompt: 'Kiểm tra dấu hiệu Creative Fatigue (tần suất cao hoặc CTR cao nhưng giá tin đắt) và gợi ý 3 góc Hook + câu chào Messenger mới giúp kéo khách để lại SĐT nhanh hơn.',
  },
];

export const GOOGLE_SEARCH_ONE_CLICK_PROMPTS: ReadonlyArray<{ id: string; label: string; prompt: string }> = [
  {
    id: 'gg_search_waste',
    label: 'Kiểm tra rủi ro từ khóa rác & Negative Keywords',
    prompt: 'Đánh giá các chiến dịch Google Search và Performance Max hiện tại, lập checklist lọc Search Terms lãng phí (ý định miễn phí, tự làm, sai khu vực) và tách nhóm từ khóa trước khi chỉnh ngân sách.',
  },
  {
    id: 'gg_conversion_hygiene',
    label: 'Rà soát đo lường Conversion (Hotline / Zalo / Form)',
    prompt: 'Kiểm tra độ sạch đo lường chuyển đổi Google Ads cho doanh nghiệp VN: phân biệt chuyển đổi thật (gọi Hotline, nhắn Zalo, gửi Form, đơn hàng) với micro-event mềm (page_view, scroll) và cách gắn UTM/GCLID.',
  },
  {
    id: 'gg_lp_pagespeed',
    label: 'Chẩn đoán CTR, CPC & ma sát Trang đích Mobile',
    prompt: 'Phân tích CTR và CPC hiện tại của các chiến dịch Google Ads, chỉ ra dấu hiệu nghẽn trang đích (tốc độ tải Mobile/PageSpeed, nút gọi/Zalo, độ khớp tiêu đề quảng cáo với H1) và 3 bước tối ưu.',
  },
  {
    id: 'gg_paid_organic',
    label: 'Tránh đốt tiền trùng Paid Search với SEO & GEO',
    prompt: 'Đề xuất quy trình đối chiếu từ khóa đang chi tiền Google Ads với thứ hạng SEO tự nhiên (Search Console) và nội dung GEO để giảm chi trùng từ thương hiệu và bổ sung bài viết cho từ khóa ra đơn.',
  },
];

export const YOUTUBE_VIDEO_ONE_CLICK_PROMPTS: ReadonlyArray<{ id: string; label: string; prompt: string }> = [
  {
    id: 'yt_placement_waste',
    label: 'Rà soát kênh YouTube rác (thiếu nhi / game) cần loại trừ',
    prompt: 'Lập phương án kiểm tra và loại trừ vị trí hiển thị lãng phí trên YouTube Ads (kênh thiếu nhi, ứng dụng game mobile, kênh sai thị trường VN) mà không đụng Shared List dùng chung.',
  },
  {
    id: 'yt_hook_5s',
    label: 'Tối ưu 5 giây đầu (Skip Hook) & CTA trong video',
    prompt: 'Phân tích hiệu suất các chiến dịch Video YouTube hiện tại và đề xuất 3 kịch bản Hook 5 giây đầu kèm lời kêu gọi hành động (nói + chữ trên màn hình) để giảm tỷ lệ bỏ qua và tăng khách liên hệ.',
  },
  {
    id: 'yt_views_vs_action',
    label: 'Tách mục tiêu Video Views (Nhận diện) vs Chuyển đổi',
    prompt: 'Đánh giá cấu trúc các chiến dịch Video YouTube đang chạy, tách rõ nhóm tăng lượt xem nhận diện (CPV, View Rate, giữ chân 25-100%) với nhóm kéo khách để lại thông tin và trần ngân sách hợp lý.',
  },
  {
    id: 'yt_brand_search',
    label: 'Kết hợp YouTube Ads kéo tìm kiếm thương hiệu & SEO Video',
    prompt: 'Đề xuất cách tối ưu tiêu đề, mô tả, chương video và liên kết từ chiến dịch YouTube Ads sang tìm kiếm tự nhiên (YouTube SEO + Google Search thương hiệu) để tăng hiệu quả Blended MER toàn shop.',
  },
];

export const TIKTOK_ONE_CLICK_PROMPTS: ReadonlyArray<{ id: string; label: string; prompt: string }> = [
  {
    id: 'tt_hook_3s',
    label: 'Gợi ý 3 Hook 3 giây đầu chống mỏi video TikTok',
    prompt: 'Phân tích hiệu suất CTR, CPC, CPM của các chiến dịch TikTok Ads và gợi ý 3 góc Hook 3 giây đầu mới theo kiểu nội dung tự nhiên (native) để hạ chi phí phân phối.',
  },
  {
    id: 'tt_delivery_audit',
    label: 'Kiểm tra dấu hiệu mỏi creative & tăng CPM trên TikTok',
    prompt: 'Đánh giá mức chi tiêu, CTR và CPC của các chiến dịch TikTok Ads hiện tại, xác định chiến dịch cần làm mới video và kiểm tra đo lường Lead Form hoặc TikTok Shop.',
  },
  {
    id: 'tt_conversion_check',
    label: 'Rà soát chất lượng Lead Form / TikTok Shop',
    prompt: 'Kiểm tra nút thắt chuyển đổi trên TikTok Ads (Lead Form hỏi quá ngắn gây rác hay Landing Page tải chậm) và đề xuất câu hỏi lọc khách thật.',
  },
  {
    id: 'tt_blended_mer',
    label: 'Đối chiếu chi tiêu TikTok với Blended MER toàn shop',
    prompt: 'Đánh giá tỷ trọng chi tiêu TikTok Ads so với mốc chi phí Marketing mục tiêu và Blended MER toàn cửa hàng, đưa ra 3 bước điều chỉnh ngân sách bản nháp an toàn.',
  },
];

const CHANNEL_SCOPED_SUMMARY_OWNERS: Readonly<Record<string, AdsProvider>> = {
  'meta-ads-audit': 'facebook_ads',
  'vn-messenger-pancake': 'facebook_ads',
  'google-youtube-ads-audit': 'youtube_ads',
  'tiktok-ads-audit': 'tiktok_ads',
};

/**
 * Canonical single-source-of-truth resolver for effective Ads channel across deterministic
 * diagnostics, LLM prompt synthesis, Drawer UI, and main-process skill routing (closes F6).
 * Prioritizes a single-provider campaign selection first, then falls back to `overviewPlatform`.
 */
export function resolveEffectiveAdsPlatform(
  overviewPlatform: AdsProvider | 'all' | undefined,
  selectedCampaigns: readonly Pick<UnifiedAdCampaign, 'provider'>[],
): AdsProvider | 'all' {
  const selectedProviders = new Set(
    selectedCampaigns
      .map((c) => normalizeLegacyAdsProvider(c.provider))
      .filter((p): p is AdsProvider => p !== null),
  );
  if (selectedProviders.size === 1) {
    return [...selectedProviders][0];
  }
  if (overviewPlatform && overviewPlatform !== 'all') {
    return normalizeLegacyAdsProvider(overviewPlatform) ?? 'all';
  }
  return 'all';
}

/**
 * Click-intent Google Ads campaign types where 0 clicks after sufficient spend + impressions
 * is a genuine delivery failure (exempts YouTube Video Views, Demand Gen, Display, PMax).
 */
function isClickIntentGoogleCampaign(
  campaign: Pick<UnifiedAdCampaign, 'provider' | 'channelType' | 'objective'>,
): boolean {
  if (normalizeLegacyAdsProvider(campaign.provider) !== 'youtube_ads') return false;
  const channelType = resolveGoogleChannelType(campaign);
  return channelType === 'SEARCH' || channelType === 'SHOPPING';
}

/**
 * Filters SHA-256 verified skill summaries strictly to the active channel so Meta/Pancake
 * skills never appear on Google/YouTube or TikTok surfaces (and vice versa).
 * When `platform === 'all'` and `connectedProviders` is supplied, narrows channel-scoped
 * skills to providers actually connected in the workspace.
 */
export function filterAdsSkillSummariesForChannel(
  skills: readonly AdsOptimizerSkillSummary[],
  platform: AdsProvider | 'all',
  connectedProviders?: readonly AdsProvider[],
): AdsOptimizerSkillSummary[] {
  if (platform === 'all') {
    if (!connectedProviders || connectedProviders.length === 0) return [...skills];
    const connectedSet = new Set(
      connectedProviders
        .map((p) => normalizeLegacyAdsProvider(p))
        .filter((p): p is AdsProvider => p !== null),
    );
    if (connectedSet.size === 0) return [...skills];
    return skills.filter((sk) => {
      const owner = CHANNEL_SCOPED_SUMMARY_OWNERS[sk.id];
      return owner === undefined || connectedSet.has(owner);
    });
  }
  const normalized = normalizeLegacyAdsProvider(platform) ?? platform;
  return skills.filter((sk) => {
    const owner = CHANNEL_SCOPED_SUMMARY_OWNERS[sk.id];
    return owner === undefined || owner === normalized;
  });
}

export function getAdsOneClickPromptsForChannel(
  platform: AdsProvider | 'all',
  googleSubView: GoogleAdsSubView = 'all',
): ReadonlyArray<{ id: string; label: string; prompt: string }> {
  if (platform === 'youtube_ads') {
    return googleSubView === 'youtube_video'
      ? YOUTUBE_VIDEO_ONE_CLICK_PROMPTS
      : GOOGLE_SEARCH_ONE_CLICK_PROMPTS;
  }
  if (platform === 'tiktok_ads') {
    return TIKTOK_ONE_CLICK_PROMPTS;
  }
  return ADS_ONE_CLICK_PROMPTS;
}

export function getAdsChannelProfileMeta(
  platform: AdsProvider | 'all',
  config: Pick<AdsWorkspaceOptimizerConfig, 'presetId'>,
  googleSubView: GoogleAdsSubView = 'all',
): {
  label: string;
  hint: string;
  inputPlaceholder: string;
  drawerTitle: string;
} {
  if (platform === 'youtube_ads') {
    if (googleSubView === 'youtube_video') {
      return {
        label: 'YouTube Video Ads (Hook 5s / View / Placement)',
        hint: 'Ưu tiên lọc kênh hiển thị rác, tối ưu Hook 5 giây đầu, CPV và tỷ lệ giữ chân video.',
        inputPlaceholder: 'Nhập yêu cầu cho YouTube Ads (VD: Video này nên sửa 5 giây đầu thế nào? Cách lọc kênh thiếu nhi rác?)...',
        drawerTitle: 'Agent Tối ưu YouTube Ads',
      };
    }
    return {
      label: 'Google Search & PMax (Search Terms / QS / Conversion)',
      hint: 'Ưu tiên làm sạch từ khóa tìm kiếm, kiểm tra Conversion thật (Hotline/Zalo/Form) và tốc độ trang đích.',
      inputPlaceholder: 'Nhập yêu cầu cho Google Ads (VD: Cách lọc từ khóa rác Search/PMax? Nên gắn đo lường Hotline thế nào?)...',
      drawerTitle: 'Agent Tối ưu Google & YouTube Ads',
    };
  }
  if (platform === 'tiktok_ads') {
    return {
      label: 'TikTok Ads (Hook 3s / CTR / CPM / Lead)',
      hint: 'Theo dõi độ mỏi video ngắn, tốc độ tăng CPM và chất lượng chuyển đổi Lead Form/Shop.',
      inputPlaceholder: 'Nhập yêu cầu cho TikTok Ads (VD: Vì sao CPM tăng? Gợi ý 3 Hook 3 giây đầu mới)...',
      drawerTitle: 'Agent Tối ưu TikTok Ads',
    };
  }
  const metaPreset = ADS_PRESET_LABELS[config.presetId];
  return {
    label: metaPreset.label,
    hint: metaPreset.hint,
    inputPlaceholder: 'Nhập 1 yêu cầu ngắn (VD: Tại sao camp này CTR cao nhưng giá tin đắt? Nên sửa gì trước?)...',
    drawerTitle: platform === 'facebook_ads' ? 'Agent Tối ưu Facebook Ads' : 'Agent Tối ưu Quảng cáo Đa kênh',
  };
}

export const ADS_SCHEDULE_TEMPLATE_PREVIEWS: readonly AdsScheduleTemplatePreview[] = [
  {
    id: 'ads-pacing-stoploss-3h',
    name: 'Canh phòng Pacing & Stop-Loss (mỗi 3 giờ)',
    cadenceLabel: '10:00 · 15:00 · 21:00 hằng ngày',
    description: 'Quét tốc độ chi tiêu và chiến dịch chạm ngưỡng Đỏ sau mẫu tối thiểu, gửi cảnh báo kèm bản nháp tạm dừng an toàn.',
    executionMode: 'draft_approval',
  },
  {
    id: 'ads-morning-brief-daily',
    name: 'Bản tin Sáng & Hàng chờ Duyệt (08:30)',
    cadenceLabel: '08:30 hằng ngày',
    description: 'Tổng hợp Chi tiêu, SĐT CRM đối soát, tỷ lệ chưa gắn Ads và xếp sẵn Approval Cards cho chủ shop duyệt nhanh.',
    executionMode: 'report_only',
  },
  {
    id: 'ads-weekly-poas-creative',
    name: 'Tổng kết POAS chín đơn & Creative tuần',
    cadenceLabel: '09:00 Thứ 2 hằng tuần',
    description: 'Đánh giá Net ROAS/POAS trên cửa sổ đơn COD đã chín, xếp hạng creative mỏi và tạo 3 Hook mới cho tuần tiếp theo.',
    executionMode: 'draft_approval',
  },
];

const LAYER_LABELS: Readonly<Record<AdsDiagnosticLayerId, string>> = {
  tracking_attribution: 'Tầng 0 - Dữ liệu & Đối soát CRM/Pancake',
  creative_attention: 'Tầng 1 - Creative & Thu hút (CTR / Tần suất)',
  auction_targeting: 'Tầng 2 - Đấu giá, Target & Learning Phase',
  messenger_crm_funnel: 'Tầng 3 - Phễu Hội thoại Page & Tỷ lệ ra SĐT',
  sales_profit_poas: 'Tầng 4 - Chốt đơn, COD & Lợi nhuận (ROAS/POAS)',
};

export function getDefaultAdsOptimizerConfig(
  presetId: AdsKpiPresetId = 'messenger_lead_vn',
): AdsWorkspaceOptimizerConfig {
  if (presetId === 'messenger_cod_deposit') {
    return {
      schemaVersion: 1,
      presetId,
      kpi: {
        targetCostPerMessageVnd: 55_000,
        targetCostPerPhoneLeadVnd: 200_000,
        targetPhoneCaptureRatePct: 24,
        targetCostPerDepositVnd: 800_000,
        targetPoas: 1.5,
        maxFrequencyWarn: 2.3,
        maxFrequencyDanger: 3.0,
        minSpendSampleVnd: 500_000,
        minMessagesSample: 10,
        minImpressionsSample: 3_000,
      },
      economics: {
        grossMarginPct: 42,
        avgOrderValueVnd: 3_500_000,
        targetMarketingCostPct: 15,
        phoneCloseRatePct: null,
        useCirPhoneCap: true,
        shippingAndCodFeePerOrderVnd: 65_000,
        returnRatePct: 8,
        returnCostPerOrderVnd: 90_000,
        salesCommissionPct: 5,
        taxAndPaymentFeePct: 2,
        codMaturityDays: 7,
        manualOrdersDatePreset: null,
        manualConfirmedOrders: null,
        manualDeliveredOrders: null,
        manualShopTotalRevenueVnd: null,
      },
      updatedAt: null,
    };
  }
  if (presetId === 'profit_poas_scale') {
    return {
      schemaVersion: 1,
      presetId,
      kpi: {
        targetCostPerMessageVnd: 45_000,
        targetCostPerPhoneLeadVnd: 160_000,
        targetPhoneCaptureRatePct: 25,
        targetCostPerDepositVnd: 500_000,
        targetPoas: 1.6,
        maxFrequencyWarn: 2.2,
        maxFrequencyDanger: 2.8,
        minSpendSampleVnd: 600_000,
        minMessagesSample: 12,
        minImpressionsSample: 3_000,
      },
      economics: {
        grossMarginPct: 45,
        avgOrderValueVnd: 2_500_000,
        targetMarketingCostPct: 15,
        phoneCloseRatePct: null,
        useCirPhoneCap: true,
        shippingAndCodFeePerOrderVnd: 45_000,
        returnRatePct: 6,
        returnCostPerOrderVnd: 60_000,
        salesCommissionPct: 4,
        taxAndPaymentFeePct: 2,
        codMaturityDays: 5,
        manualOrdersDatePreset: null,
        manualConfirmedOrders: null,
        manualDeliveredOrders: null,
        manualShopTotalRevenueVnd: null,
      },
      updatedAt: null,
    };
  }
  return {
    schemaVersion: 1,
    presetId: 'messenger_lead_vn',
    kpi: {
      targetCostPerMessageVnd: 50_000,
      targetCostPerPhoneLeadVnd: 180_000,
      targetPhoneCaptureRatePct: 22,
      targetCostPerDepositVnd: 650_000,
      targetPoas: 1.5,
      maxFrequencyWarn: 2.4,
      maxFrequencyDanger: 3.0,
      minSpendSampleVnd: 400_000,
      minMessagesSample: 8,
      minImpressionsSample: 2_500,
    },
    economics: {
      grossMarginPct: 40,
      avgOrderValueVnd: 2_000_000,
      targetMarketingCostPct: 15,
      phoneCloseRatePct: null,
      useCirPhoneCap: true,
      shippingAndCodFeePerOrderVnd: 45_000,
      returnRatePct: 8,
      returnCostPerOrderVnd: 65_000,
      salesCommissionPct: 4,
      taxAndPaymentFeePct: 2,
      codMaturityDays: 5,
      manualOrdersDatePreset: null,
      manualConfirmedOrders: null,
      manualDeliveredOrders: null,
      manualShopTotalRevenueVnd: null,
    },
    updatedAt: null,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function boundedNum(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < min || value > max) return null;
  return value;
}

function boundedNullableInt(value: unknown, min: number, max: number): number | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  if (rounded < min || rounded > max) return undefined;
  return rounded;
}

const VALID_PRESETS = new Set<AdsKpiPresetId>([
  'messenger_lead_vn',
  'messenger_cod_deposit',
  'profit_poas_scale',
]);

export function validatePancakePosSnapshot(raw: unknown): AdsPancakePosSnapshot | null {
  if (!isPlainRecord(raw)) return null;
  const shopId = typeof raw.shopId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.shopId.trim())
    ? raw.shopId.trim()
    : null;
  const shopName = typeof raw.shopName === 'string' && raw.shopName.trim().length > 0
    ? raw.shopName.trim().slice(0, 120)
    : null;
  const datePreset = typeof raw.datePreset === 'string' && (ADS_DATE_PRESETS as readonly string[]).includes(raw.datePreset)
    ? (raw.datePreset as AdsDatePreset)
    : null;
  const syncedAt = typeof raw.syncedAt === 'string' && raw.syncedAt.length > 0 && raw.syncedAt.length <= 64
    ? raw.syncedAt
    : null;
  const totalOrdersFetched = boundedNum(raw.totalOrdersFetched, 0, 100_000);
  const confirmedOrders = boundedNum(raw.confirmedOrders, 0, 100_000);
  const deliveredOrders = boundedNum(raw.deliveredOrders, 0, 100_000);
  const returningOrReturnedOrders = boundedNum(raw.returningOrReturnedOrders, 0, 100_000);
  const canceledOrders = boundedNum(raw.canceledOrders, 0, 100_000);
  const grossRevenueVnd = boundedNum(raw.grossRevenueVnd, 0, 1_000_000_000_000);
  const deliveredRevenueVnd = boundedNum(raw.deliveredRevenueVnd, 0, 1_000_000_000_000);
  const totalCogsVnd = boundedNullableInt(raw.totalCogsVnd ?? null, 0, 1_000_000_000_000);
  const cogsCoveredOrders = boundedNum(raw.cogsCoveredOrders, 0, 100_000);
  const avgOrderValueVnd = boundedNullableInt(raw.avgOrderValueVnd ?? null, 0, 500_000_000);
  const observedReturnRatePct = raw.observedReturnRatePct === null || raw.observedReturnRatePct === undefined
    ? null
    : boundedNum(raw.observedReturnRatePct, 0, 100);
  const observedGrossMarginPct = raw.observedGrossMarginPct === null || raw.observedGrossMarginPct === undefined
    ? null
    : boundedNum(raw.observedGrossMarginPct, -100, 100);

  if (
    !shopId
    || !shopName
    || !datePreset
    || !syncedAt
    || typeof raw.truncated !== 'boolean'
    || totalOrdersFetched === null
    || confirmedOrders === null
    || deliveredOrders === null
    || returningOrReturnedOrders === null
    || canceledOrders === null
    || grossRevenueVnd === null
    || deliveredRevenueVnd === null
    || totalCogsVnd === undefined
    || cogsCoveredOrders === null
    || avgOrderValueVnd === undefined
    || (raw.observedReturnRatePct !== null && raw.observedReturnRatePct !== undefined && observedReturnRatePct === null)
    || (raw.observedGrossMarginPct !== null && raw.observedGrossMarginPct !== undefined && observedGrossMarginPct === null)
    || deliveredOrders > confirmedOrders
    || (deliveredOrders + returningOrReturnedOrders) > confirmedOrders
  ) return null;

  return {
    shopId,
    shopName,
    datePreset,
    syncedAt,
    totalOrdersFetched: Math.round(totalOrdersFetched),
    truncated: raw.truncated,
    confirmedOrders: Math.round(confirmedOrders),
    deliveredOrders: Math.round(deliveredOrders),
    returningOrReturnedOrders: Math.round(returningOrReturnedOrders),
    canceledOrders: Math.round(canceledOrders),
    grossRevenueVnd: Math.round(grossRevenueVnd),
    deliveredRevenueVnd: Math.round(deliveredRevenueVnd),
    totalCogsVnd,
    cogsCoveredOrders: Math.round(cogsCoveredOrders),
    avgOrderValueVnd,
    observedReturnRatePct: observedReturnRatePct !== null ? Number(observedReturnRatePct.toFixed(1)) : null,
    observedGrossMarginPct: observedGrossMarginPct !== null ? Number(observedGrossMarginPct.toFixed(1)) : null,
  };
}

export function validateAdsOptimizerConfig(raw: unknown): AdsWorkspaceOptimizerConfig | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.schemaVersion !== 1) return null;
  if (typeof raw.presetId !== 'string' || !VALID_PRESETS.has(raw.presetId as AdsKpiPresetId)) return null;
  if (!isPlainRecord(raw.kpi) || !isPlainRecord(raw.economics)) return null;

  const k = raw.kpi;
  const targetCostPerMessageVnd = boundedNum(k.targetCostPerMessageVnd, 1_000, 50_000_000);
  const targetCostPerPhoneLeadVnd = boundedNum(k.targetCostPerPhoneLeadVnd, 5_000, 100_000_000);
  const targetPhoneCaptureRatePct = boundedNum(k.targetPhoneCaptureRatePct, 1, 100);
  const targetCostPerDepositVnd = boundedNum(k.targetCostPerDepositVnd, 10_000, 200_000_000);
  const targetPoas = boundedNum(k.targetPoas, 1.0, 20);
  const maxFrequencyWarn = boundedNum(k.maxFrequencyWarn, 1.1, 15);
  const maxFrequencyDanger = boundedNum(k.maxFrequencyDanger, 1.2, 20);
  const minSpendSampleVnd = boundedNum(k.minSpendSampleVnd, 10_000, 100_000_000);
  const minMessagesSample = boundedNum(k.minMessagesSample, 1, 10_000);
  const minImpressionsSample = boundedNum(k.minImpressionsSample, 100, 10_000_000);

  if (
    targetCostPerMessageVnd === null
    || targetCostPerPhoneLeadVnd === null
    || targetPhoneCaptureRatePct === null
    || targetCostPerDepositVnd === null
    || targetPoas === null
    || maxFrequencyWarn === null
    || maxFrequencyDanger === null
    || maxFrequencyDanger < maxFrequencyWarn
    || minSpendSampleVnd === null
    || minMessagesSample === null
    || minImpressionsSample === null
  ) return null;

  const e = raw.economics;
  const grossMarginPct = boundedNum(e.grossMarginPct, 5, 95);
  const avgOrderValueVnd = boundedNum(e.avgOrderValueVnd, 0, 500_000_000);
  const targetMarketingCostPct = e.targetMarketingCostPct === undefined
    ? 15
    : boundedNum(e.targetMarketingCostPct, 1, 80);
  const phoneCloseRatePct = e.phoneCloseRatePct === undefined || e.phoneCloseRatePct === null
    ? null
    : boundedNum(e.phoneCloseRatePct, 0.5, 100);
  const useCirPhoneCap = e.useCirPhoneCap === undefined
    ? true
    : (typeof e.useCirPhoneCap === 'boolean' ? e.useCirPhoneCap : null);
  const shippingAndCodFeePerOrderVnd = boundedNum(e.shippingAndCodFeePerOrderVnd, 0, 50_000_000);
  const returnRatePct = boundedNum(e.returnRatePct, 0, 80);
  const returnCostPerOrderVnd = boundedNum(e.returnCostPerOrderVnd, 0, 50_000_000);
  const salesCommissionPct = boundedNum(e.salesCommissionPct, 0, 50);
  const taxAndPaymentFeePct = boundedNum(e.taxAndPaymentFeePct, 0, 30);
  const codMaturityDays = boundedNum(e.codMaturityDays, 1, 30);
  const rawPreset = e.manualOrdersDatePreset ?? null;
  const manualOrdersDatePreset =
    rawPreset === null
      ? null
      : (typeof rawPreset === 'string' && (ADS_DATE_PRESETS as readonly string[]).includes(rawPreset)
        ? (rawPreset as AdsDatePreset)
        : undefined);
  const manualConfirmedOrders = boundedNullableInt(e.manualConfirmedOrders ?? null, 0, 1_000_000);
  const manualDeliveredOrders = boundedNullableInt(e.manualDeliveredOrders ?? null, 0, 1_000_000);
  const manualShopTotalRevenueVnd = boundedNullableInt(e.manualShopTotalRevenueVnd ?? null, 0, 100_000_000_000);

  if (
    grossMarginPct === null
    || avgOrderValueVnd === null
    || targetMarketingCostPct === null
    || (e.phoneCloseRatePct !== undefined && e.phoneCloseRatePct !== null && phoneCloseRatePct === null)
    || useCirPhoneCap === null
    || shippingAndCodFeePerOrderVnd === null
    || returnRatePct === null
    || returnCostPerOrderVnd === null
    || salesCommissionPct === null
    || taxAndPaymentFeePct === null
    || codMaturityDays === null
    || manualOrdersDatePreset === undefined
    || manualConfirmedOrders === undefined
    || manualDeliveredOrders === undefined
    || manualShopTotalRevenueVnd === undefined
  ) return null;

  if (
    manualConfirmedOrders !== null
    && manualDeliveredOrders !== null
    && manualDeliveredOrders > manualConfirmedOrders
  ) return null;

  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.length <= 64 ? raw.updatedAt : null;
  // M2: Drop malformed/legacy-incompatible Pancake snapshots rather than rejecting the entire
  // workspace config so owner KPI & economics settings are never silently reset to defaults.
  let pancakeSync: AdsPancakePosSnapshot | null | undefined;
  if (raw.pancakeSync === null) {
    pancakeSync = null;
  } else if (raw.pancakeSync !== undefined) {
    pancakeSync = validatePancakePosSnapshot(raw.pancakeSync);
  }
  let pancakeSnapshotsByPreset: Partial<Record<AdsDatePreset, AdsPancakePosSnapshot>> | undefined;
  if (raw.pancakeSnapshotsByPreset !== undefined) {
    if (isPlainRecord(raw.pancakeSnapshotsByPreset)) {
      const map: Partial<Record<AdsDatePreset, AdsPancakePosSnapshot>> = {};
      for (const [key, val] of Object.entries(raw.pancakeSnapshotsByPreset)) {
        if (!(ADS_DATE_PRESETS as readonly string[]).includes(key)) continue;
        if (val === null || val === undefined) continue;
        const validSnap = validatePancakePosSnapshot(val);
        if (!validSnap || validSnap.datePreset !== key) continue;
        map[key as AdsDatePreset] = validSnap;
      }
      pancakeSnapshotsByPreset = map;
    } else {
      pancakeSnapshotsByPreset = {};
    }
  }

  return {
    schemaVersion: 1,
    presetId: raw.presetId as AdsKpiPresetId,
    kpi: {
      targetCostPerMessageVnd: Math.round(targetCostPerMessageVnd),
      targetCostPerPhoneLeadVnd: Math.round(targetCostPerPhoneLeadVnd),
      targetPhoneCaptureRatePct: Number(targetPhoneCaptureRatePct.toFixed(1)),
      targetCostPerDepositVnd: Math.round(targetCostPerDepositVnd),
      targetPoas: Number(targetPoas.toFixed(2)),
      maxFrequencyWarn: Number(maxFrequencyWarn.toFixed(2)),
      maxFrequencyDanger: Number(maxFrequencyDanger.toFixed(2)),
      minSpendSampleVnd: Math.round(minSpendSampleVnd),
      minMessagesSample: Math.round(minMessagesSample),
      minImpressionsSample: Math.round(minImpressionsSample),
    },
    economics: {
      grossMarginPct: Number(grossMarginPct.toFixed(1)),
      avgOrderValueVnd: Math.round(avgOrderValueVnd),
      targetMarketingCostPct: Number(targetMarketingCostPct.toFixed(1)),
      phoneCloseRatePct: phoneCloseRatePct !== null ? Number(phoneCloseRatePct.toFixed(1)) : null,
      useCirPhoneCap,
      shippingAndCodFeePerOrderVnd: Math.round(shippingAndCodFeePerOrderVnd),
      returnRatePct: Number(returnRatePct.toFixed(1)),
      returnCostPerOrderVnd: Math.round(returnCostPerOrderVnd),
      salesCommissionPct: Number(salesCommissionPct.toFixed(1)),
      taxAndPaymentFeePct: Number(taxAndPaymentFeePct.toFixed(1)),
      codMaturityDays: Math.round(codMaturityDays),
      manualOrdersDatePreset,
      manualConfirmedOrders,
      manualDeliveredOrders,
      manualShopTotalRevenueVnd,
    },
    ...(pancakeSync !== undefined ? { pancakeSync } : {}),
    ...(pancakeSnapshotsByPreset !== undefined ? { pancakeSnapshotsByPreset } : {}),
    updatedAt,
  };
}

/**
 * Preserves the original `manualOrdersDatePreset` when only margin/KPI fields change,
 * updates it to `activeDatePreset` only when manual orders/revenue fields were edited,
 * and clears it to `null` when all manual fields are emptied.
 */
export function resolveManualOrdersDatePreset(
  previous: Pick<
    AdsEconomicsConfig,
    'manualOrdersDatePreset' | 'manualConfirmedOrders' | 'manualDeliveredOrders' | 'manualShopTotalRevenueVnd'
  >,
  next: Pick<
    AdsEconomicsConfig,
    'manualConfirmedOrders' | 'manualDeliveredOrders' | 'manualShopTotalRevenueVnd'
  >,
  activeDatePreset: AdsDatePreset,
): AdsDatePreset | null {
  const hasAnyManual =
    next.manualConfirmedOrders !== null
    || next.manualDeliveredOrders !== null
    || next.manualShopTotalRevenueVnd !== null;
  if (!hasAnyManual) return null;

  const manualFieldsChanged =
    next.manualConfirmedOrders !== previous.manualConfirmedOrders
    || next.manualDeliveredOrders !== previous.manualDeliveredOrders
    || next.manualShopTotalRevenueVnd !== previous.manualShopTotalRevenueVnd;

  if (manualFieldsChanged) return activeDatePreset;
  return previous.manualOrdersDatePreset ?? activeDatePreset;
}

function fmtVnd(amount: number): string {
  return `${Math.round(amount).toLocaleString('vi-VN')} đ`;
}

/**
 * Resolves the multiplier converting `reportingCurrency` figures into VND.
 * Returns `1` for VND, the positive FX rate when supplied, or `null` when non-VND lacks a verified FX rate.
 */
export function resolveVndMultiplier(
  reportingCurrency?: string,
  fxRates?: Record<string, number>,
): { multiplier: number | null; currency: string } {
  const currency = (reportingCurrency ?? 'VND').trim().toUpperCase() || 'VND';
  if (currency === 'VND') return { multiplier: 1, currency: 'VND' };
  const rate = fxRates?.[currency];
  if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
    return { multiplier: rate, currency };
  }
  return { multiplier: null, currency };
}

const VN_TZ_OFFSET_MS = 7 * 60 * 60 * 1_000;
const PANCAKE_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

export const DATE_PRESET_MIN_DAYS: Readonly<Record<AdsDatePreset, number>> = {
  today: 1,
  yesterday: 1,
  last_7d: 7,
  last_14d: 14,
  last_30d: 30,
  this_month: 7,
  last_90d: 90,
};

/**
 * Shared F7/H2 gate: Pancake POS observed gross margin is eligible ONLY when >=80% of confirmed
 * orders carry SKU COGS and observed margin falls inside `[minPct, maxPct]`.
 * Live economics passes `PANCAKE_OBSERVED_MARGIN_MIN_PCT` (-100) so real losses are not hidden;
 * persisted config (`applyToEconomics`) defaults to `[5, 95]` matching `validateAdsOptimizerConfig`.
 */
export function isPancakeObservedMarginCovered(
  snapshot: Pick<AdsPancakePosSnapshot, 'confirmedOrders' | 'cogsCoveredOrders' | 'observedGrossMarginPct'> | null | undefined,
  minPct = 5,
  maxPct = PANCAKE_OBSERVED_MARGIN_MAX_PCT,
): boolean {
  if (!snapshot) return false;
  if (snapshot.confirmedOrders <= 0 || snapshot.observedGrossMarginPct === null) return false;
  if ((snapshot.cogsCoveredOrders / snapshot.confirmedOrders) < 0.8) return false;
  return snapshot.observedGrossMarginPct >= minPct && snapshot.observedGrossMarginPct <= maxPct;
}

/**
 * Shared F7/H2/M4 gate: a reporting window is COD-mature enough to use observed return rate
 * ONLY when its actual elapsed span covers at least `codMaturityDays`.
 * For `this_month`, computes actual VN (UTC+7) day-of-month elapsed rather than hardcoding 7 days.
 */
export function isPancakeWindowMature(
  datePreset: AdsDatePreset,
  codMaturityDays: number,
  referenceNowMs?: number,
): boolean {
  if (datePreset === 'this_month') {
    const nowMs = typeof referenceNowMs === 'number' && Number.isFinite(referenceNowMs)
      ? referenceNowMs
      : Date.now();
    const elapsedDaysInMonth = new Date(nowMs + VN_TZ_OFFSET_MS).getUTCDate();
    return elapsedDaysInMonth >= codMaturityDays;
  }
  return DATE_PRESET_MIN_DAYS[datePreset] >= codMaturityDays;
}

export const PANCAKE_COD_MATURED_RATIO_MIN = 0.85;

/**
 * Shared R2-H1 gate: Pancake POS observed return rate is eligible for live unit economics
 * AND persisted `applyToEconomics` ONLY when BOTH:
 * 1. The reporting window covers at least `codMaturityDays` (`isPancakeWindowMature`), AND
 * 2. At least 85% of confirmed orders in the snapshot have actually settled
 *    (`(deliveredOrders + returningOrReturnedOrders) / confirmedOrders >= 0.85`).
 * Prevents immature `last_7d` / `last_14d` / `this_month` windows full of in-transit COD orders
 * from understating return rate and inflating live or persisted POAS.
 */
export function isPancakeReturnRateMature(
  snapshot: Pick<
    AdsPancakePosSnapshot,
    'confirmedOrders' | 'deliveredOrders' | 'returningOrReturnedOrders' | 'observedReturnRatePct'
  > | null | undefined,
  datePreset: AdsDatePreset,
  codMaturityDays: number,
  referenceNowMs?: number,
): boolean {
  if (!snapshot || snapshot.confirmedOrders <= 0 || snapshot.observedReturnRatePct === null) return false;
  const maturedRatio =
    (snapshot.deliveredOrders + snapshot.returningOrReturnedOrders) / snapshot.confirmedOrders;
  return (
    isPancakeWindowMature(datePreset, codMaturityDays, referenceNowMs)
    && maturedRatio >= PANCAKE_COD_MATURED_RATIO_MIN
  );
}

function vnCalendarDayKey(ms: number): string {
  const vn = new Date(ms + VN_TZ_OFFSET_MS);
  const y = vn.getUTCFullYear();
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Checks whether a synced Pancake POS snapshot is fresh relative to wall-clock `nowMs`:
 * must be on the same Asia/Ho_Chi_Minh (UTC+7) calendar day, within 24 hours, and not >5 min in the future.
 */
export function isPancakeSnapshotFresh(
  snapshot: AdsPancakePosSnapshot | null | undefined,
  nowMs: number,
): boolean {
  if (!snapshot) return false;
  const syncedMs = Date.parse(snapshot.syncedAt);
  if (!Number.isFinite(syncedMs)) return false;
  const ageMs = nowMs - syncedMs;
  if (ageMs < -5 * 60_000 || ageMs > PANCAKE_MAX_AGE_MS) return false;
  return vnCalendarDayKey(syncedMs) === vnCalendarDayKey(nowMs);
}

/**
 * Looks up the Pancake POS snapshot for an exact `datePreset` (preferring preset-keyed map
 * so a background `today` watchdog run never clobbers the user's `last_7d` snapshot).
 */
export function resolvePancakeSnapshotForPreset(
  config: Pick<AdsWorkspaceOptimizerConfig, 'pancakeSync' | 'pancakeSnapshotsByPreset'>,
  datePreset: AdsDatePreset,
): AdsPancakePosSnapshot | null {
  const keyed = config.pancakeSnapshotsByPreset?.[datePreset];
  if (keyed && keyed.datePreset === datePreset) return keyed;
  if (config.pancakeSync && config.pancakeSync.datePreset === datePreset) return config.pancakeSync;
  return null;
}

/**
 * Deterministic Unit Economics, ROAS, MER, POAS, and True ROI calculator.
 * Never fabricates profit, never hides division-by-zero, never mixes currencies, stale POS data, or date windows.
 */
export function computeAdsUnitEconomics(
  overview: Pick<AdsOverviewPayload, 'blended' | 'datePreset' | 'reportingCurrency' | 'fxRates'> & {
    syncedAt?: string;
    platform?: AdsOverviewPayload['platform'];
    accountId?: string | null;
    pageId?: string | null;
  },
  economics: AdsEconomicsConfig,
  pancakeSync?: AdsPancakePosSnapshot | null,
  referenceNowMs?: number,
): AdsUnitEconomicsReport {
  const fx = resolveVndMultiplier(overview.reportingCurrency, overview.fxRates);
  const rawSpend = Math.max(0, overview.blended.spend || 0);
  const spendVnd = fx.multiplier !== null ? rawSpend * fx.multiplier : null;
  const assumptions: string[] = [];

  const isUnfilteredWholeShop =
    (overview.accountId ?? null) === null
    && (overview.pageId ?? null) === null
    && (overview.platform === undefined || overview.platform === 'all');

  const nowMs = typeof referenceNowMs === 'number' && Number.isFinite(referenceNowMs)
    ? referenceNowMs
    : Date.now();
  const parsedOverviewSync = overview.syncedAt ? Date.parse(overview.syncedAt) : Number.NaN;
  const parsedPancakeSync = pancakeSync ? Date.parse(pancakeSync.syncedAt) : Number.NaN;

  const pancakeWindowMatches = Boolean(pancakeSync) && pancakeSync?.datePreset === overview.datePreset;
  const pancakeIsFreshNow = pancakeWindowMatches && isPancakeSnapshotFresh(pancakeSync, nowMs);
  // Allow snapshots synced either before OR after the overview on the same UTC+7 day,
  // while refusing to pair today's POS sync with a stale cached overview from a different day.
  const overviewSameDay =
    !Number.isFinite(parsedOverviewSync)
    || (Number.isFinite(parsedPancakeSync) && vnCalendarDayKey(parsedOverviewSync) === vnCalendarDayKey(parsedPancakeSync));
  const pancakeIsFresh = pancakeIsFreshNow && overviewSameDay;
  const usablePancake = pancakeIsFresh && pancakeSync ? pancakeSync : null;

  // Net contribution margin % on delivered revenue (assumes returned COD items are restocked without COGS write-off,
  // incurring outbound ship + returnCostPerOrderVnd per returned unit).
  const variablePctDeductions = economics.salesCommissionPct + economics.taxAndPaymentFeePct;
  const hasCoveredObservedMargin =
    Boolean(usablePancake)
    && (usablePancake?.confirmedOrders ?? 0) > 0
    && usablePancake?.observedGrossMarginPct !== null
    && (usablePancake!.cogsCoveredOrders / usablePancake!.confirmedOrders) >= 0.8;
  const observedMarginInBounds = isPancakeObservedMarginCovered(
    usablePancake,
    PANCAKE_OBSERVED_MARGIN_MIN_PCT,
    PANCAKE_OBSERVED_MARGIN_MAX_PCT,
  );
  const effectiveGrossMarginPct = observedMarginInBounds
    ? usablePancake!.observedGrossMarginPct!
    : economics.grossMarginPct;
  if (hasCoveredObservedMargin && !observedMarginInBounds) {
    assumptions.push(
      `Biên gộp quan sát từ Pancake POS (${usablePancake!.observedGrossMarginPct}%) nằm ngoài dải hợp lệ ${PANCAKE_OBSERVED_MARGIN_MIN_PCT}% đến ${PANCAKE_OBSERVED_MARGIN_MAX_PCT}% nên tạm dùng biên gộp cấu hình (${economics.grossMarginPct}%) để tránh sai lệch POAS.`,
    );
  } else if (observedMarginInBounds && usablePancake!.observedGrossMarginPct! < PANCAKE_OBSERVED_MARGIN_LOW_WARN_PCT) {
    assumptions.push(
      `Biên gộp quan sát từ Pancake POS đang rất thấp/âm (${usablePancake!.observedGrossMarginPct}% < ${PANCAKE_OBSERVED_MARGIN_LOW_WARN_PCT}%); giữ nguyên số thực tế trong tính toán POAS — kiểm tra lại giá vốn/giảm giá trước khi tăng ngân sách.`,
    );
  }
  const baseUnitMarginPct = effectiveGrossMarginPct - variablePctDeductions;
  // H2/M4/R2-H1: Gate observed Pancake return rate on BOTH window length (`codMaturityDays`)
  // AND actual order maturity (`maturedRatio >= 0.85`) so immature `today`/`last_7d`/`last_14d`/`this_month`
  // snapshots full of in-transit COD orders NEVER understate return rate or inflate break-even ROAS / POAS.
  const windowMeetsCodMaturity = isPancakeWindowMature(overview.datePreset, economics.codMaturityDays, nowMs);
  const returnRateMeetsCodMaturity = isPancakeReturnRateMature(
    usablePancake,
    overview.datePreset,
    economics.codMaturityDays,
    nowMs,
  );
  const clampedObservedReturnRate = returnRateMeetsCodMaturity
    ? Math.min(80, Math.max(0, usablePancake!.observedReturnRatePct!))
    : null;
  const effectiveReturnRateForMargin = clampedObservedReturnRate !== null
    ? clampedObservedReturnRate
    : economics.returnRatePct;
  let emittedCodMaturityNote = false;
  if (usablePancake && usablePancake.observedReturnRatePct !== null && !returnRateMeetsCodMaturity) {
    const maturedRatioPct = usablePancake.confirmedOrders > 0
      ? Math.round(
        ((usablePancake.deliveredOrders + usablePancake.returningOrReturnedOrders) / usablePancake.confirmedOrders) * 100,
      )
      : 0;
    emittedCodMaturityNote = true;
    assumptions.push(
      !windowMeetsCodMaturity
        ? `Kỳ "${ADS_DATE_PRESET_LABELS[overview.datePreset]}" chưa đủ độ chín COD (${economics.codMaturityDays} ngày) nên tạm giữ tỷ lệ hoàn cấu hình (${economics.returnRatePct}%) thay vì tỷ lệ hoàn tạm thời (${usablePancake.observedReturnRatePct}%) để tránh thổi phồng POAS.`
        : `Kỳ "${ADS_DATE_PRESET_LABELS[overview.datePreset]}" mới có ${maturedRatioPct}% đơn đã chín (< ${Math.round(PANCAKE_COD_MATURED_RATIO_MIN * 100)}%, độ trễ COD ${economics.codMaturityDays} ngày) nên tạm giữ tỷ lệ hoàn cấu hình (${economics.returnRatePct}%) thay vì tỷ lệ hoàn tạm thời (${usablePancake.observedReturnRatePct}%) để tránh thổi phồng POAS.`,
    );
  } else if (returnRateMeetsCodMaturity && usablePancake!.observedReturnRatePct! > 80) {
    assumptions.push(
      `Tỷ lệ hoàn quan sát từ Pancake POS (${usablePancake!.observedReturnRatePct}%) vượt trần mô hình 80%, tạm giới hạn ở 80% đồng nhất với cấu hình lưu.`,
    );
  }
  const aov =
    usablePancake
    && usablePancake.avgOrderValueVnd !== null
    && usablePancake.avgOrderValueVnd > 0
      ? usablePancake.avgOrderValueVnd
      : economics.avgOrderValueVnd;
  let perOrderFulfillmentPct = 0;
  if (aov > 0) {
    const returnRate = effectiveReturnRateForMargin / 100;
    const deliveredShare = Math.max(0.05, 1 - returnRate);
    const fulfillmentCostPerDeliveredOrder =
      (economics.shippingAndCodFeePerOrderVnd + returnRate * economics.returnCostPerOrderVnd) / deliveredShare;
    perOrderFulfillmentPct = (fulfillmentCostPerDeliveredOrder / aov) * 100;
  }

  const rawNetMarginPct = baseUnitMarginPct - perOrderFulfillmentPct;
  const netContributionMarginPct = Number.isFinite(rawNetMarginPct)
    ? Number(rawNetMarginPct.toFixed(1))
    : null;
  const breakEvenRoas = netContributionMarginPct !== null && netContributionMarginPct > 0
    ? Number((100 / netContributionMarginPct).toFixed(2))
    : null;

  assumptions.push(
    `Biên gộp ${effectiveGrossMarginPct}%, hoa hồng + thuế/phí ${variablePctDeductions}%, tỷ lệ hoàn COD ${effectiveReturnRateForMargin}% (giả định hàng hoàn nhập kho lại, chỉ chịu phí ship đi & phí hoàn ${fmtVnd(economics.returnCostPerOrderVnd)}/đơn), độ trễ chín đơn ${economics.codMaturityDays} ngày.`,
  );

  if (spendVnd === null) {
    assumptions.push(
      `Tài khoản đang báo cáo bằng ${fx.currency} nhưng chưa có tỷ giá quy đổi sang VND, nên tạm ẩn tính toán ROAS/POAS/MER để tránh sai lệch đơn vị tiền tệ.`,
    );
    return {
      netContributionMarginPct,
      breakEvenRoas,
      orderSource: 'none',
      revenueScope: 'none',
      confirmedOrdersUsed: 0,
      deliveredOrdersUsed: 0,
      estimatedGrossRevenueVnd: null,
      estimatedNetRevenueVnd: null,
      contributionMarginPreAdsVnd: null,
      netProfitAfterAdsVnd: null,
      grossRoas: null,
      netRoas: null,
      mer: null,
      blendedNetMer: null,
      blendedPoas: null,
      poas: null,
      trueRoiPct: null,
      dataCoverageStatus: 'missing_sales_data',
      assumptions,
    };
  }

  const hasFreshPancakeOrders =
    Boolean(usablePancake) && (usablePancake?.confirmedOrders ?? 0) > 0 && (usablePancake?.grossRevenueVnd ?? 0) > 0;

  const hasManualOrders =
    (economics.manualConfirmedOrders !== null && economics.manualConfirmedOrders > 0)
    || (economics.manualDeliveredOrders !== null && economics.manualDeliveredOrders > 0);
  const manualWindowMatches =
    economics.manualOrdersDatePreset !== null
    && economics.manualOrdersDatePreset === overview.datePreset;

  const crmDeposits = Math.max(0, overview.blended.crmDeposits || 0);

  let orderSource: AdsUnitEconomicsReport['orderSource'] = 'none';
  let revenueScope: AdsUnitEconomicsReport['revenueScope'] = 'none';
  let confirmedOrdersUsed = 0;
  let deliveredOrdersUsed = 0;
  let shippingOrdersCharged = 0;
  let explicitGrossRevenueVnd: number | null = null;
  let explicitNetRevenueVnd: number | null = null;
  let explicitReturnedOrders: number | null = null;
  let pancakePartial = false;

  if (hasFreshPancakeOrders && usablePancake) {
    orderSource = 'pancake_pos';
    revenueScope = 'whole_shop_blended';
    confirmedOrdersUsed = usablePancake.confirmedOrders;
    explicitGrossRevenueVnd = usablePancake.grossRevenueVnd;

    const maturedOrders = usablePancake.deliveredOrders + usablePancake.returningOrReturnedOrders;
    const inTransitOrders = Math.max(0, confirmedOrdersUsed - maturedOrders);
    const maturedRatio = confirmedOrdersUsed > 0 ? maturedOrders / confirmedOrdersUsed : 0;

    if (usablePancake.deliveredOrders > 0 && usablePancake.deliveredRevenueVnd > 0) {
      deliveredOrdersUsed = usablePancake.deliveredOrders;
      explicitNetRevenueVnd = usablePancake.deliveredRevenueVnd;
      explicitReturnedOrders = usablePancake.returningOrReturnedOrders;
      // Charge outbound shipping strictly on matured orders (delivered + returned) so in-transit orders
      // whose revenue has not settled yet do not distort realized contribution margin.
      shippingOrdersCharged = maturedOrders;
      pancakePartial = usablePancake.truncated || maturedRatio < PANCAKE_COD_MATURED_RATIO_MIN || !windowMeetsCodMaturity;
      assumptions.push(
        `Đồng bộ trực tiếp toàn shop từ Pancake POS (${usablePancake.shopName}, kỳ ${ADS_DATE_PRESET_LABELS[overview.datePreset]}): ${confirmedOrdersUsed} đơn đã xác nhận, ${deliveredOrdersUsed} đơn giao thành công, ${usablePancake.returningOrReturnedOrders} đơn hoàn${inTransitOrders > 0 ? `, ${inTransitOrders} đơn đang giao (chưa tính vào doanh thu thực & phí ship đã chín)` : ''}. Chỉ số phản ánh toàn shop (Blended MER / Blended POAS), không tách riêng đơn Ads.`,
      );
      if ((!windowMeetsCodMaturity || maturedRatio < PANCAKE_COD_MATURED_RATIO_MIN) && !emittedCodMaturityNote) {
        assumptions.push(
          `Độ chín đơn COD đạt ${Math.round(maturedRatio * 100)}% (cửa sổ độ trễ ${economics.codMaturityDays} ngày) nên dữ liệu lợi nhuận đang ở mức một phần.`,
        );
      }
    } else {
      deliveredOrdersUsed = Math.round(confirmedOrdersUsed * (1 - effectiveReturnRateForMargin / 100));
      explicitNetRevenueVnd = Math.round(usablePancake.grossRevenueVnd * (1 - effectiveReturnRateForMargin / 100));
      explicitReturnedOrders = Math.max(0, confirmedOrdersUsed - deliveredOrdersUsed);
      shippingOrdersCharged = confirmedOrdersUsed;
      pancakePartial = true;
      assumptions.push(
        `Đồng bộ toàn shop Pancake POS (${usablePancake.shopName}, kỳ ${ADS_DATE_PRESET_LABELS[overview.datePreset]}): ${confirmedOrdersUsed} đơn đã xác nhận đang chờ/đang giao (0 đơn đã giao xong), tạm ước tính doanh thu ròng toàn shop theo tỷ lệ hoàn ${effectiveReturnRateForMargin}%.`,
      );
    }
    if (usablePancake.truncated) {
      assumptions.push(
        `Pancake POS đạt giới hạn ${usablePancake.totalOrdersFetched} đơn cho một lần đồng bộ nên số liệu ở trạng thái một phần.`,
      );
    }
  } else {
    if (pancakeSync && pancakeWindowMatches && !pancakeIsFresh) {
      if (!Number.isFinite(parsedPancakeSync)) {
        assumptions.push(
          `Dữ liệu Pancake POS kỳ "${ADS_DATE_PRESET_LABELS[overview.datePreset]}" có mốc thời gian không hợp lệ. Bấm Đồng bộ Pancake POS để làm mới số liệu.`,
        );
      } else if (pancakeIsFreshNow && !overviewSameDay) {
        assumptions.push(
          `Dữ liệu Pancake POS kỳ "${ADS_DATE_PRESET_LABELS[overview.datePreset]}" đã đồng bộ hôm nay, nhưng báo cáo Quảng cáo đang dùng bản lưu ngày trước. Bấm Làm mới để ghép doanh thu và chi tiêu cùng ngày.`,
        );
      } else if (nowMs - parsedPancakeSync < -5 * 60_000) {
        assumptions.push(
          `Dữ liệu Pancake POS kỳ "${ADS_DATE_PRESET_LABELS[overview.datePreset]}" có mốc thời gian vượt trước đồng hồ máy. Bấm Đồng bộ Pancake POS để làm mới số liệu.`,
        );
      } else if (nowMs < parsedPancakeSync && vnCalendarDayKey(parsedPancakeSync) !== vnCalendarDayKey(nowMs)) {
        assumptions.push(
          `Dữ liệu Pancake POS kỳ "${ADS_DATE_PRESET_LABELS[overview.datePreset]}" lệch mốc ngày so với đồng hồ hiện tại. Bấm Đồng bộ Pancake POS để làm mới số liệu.`,
        );
      } else {
        assumptions.push(
          `Dữ liệu Pancake POS kỳ "${ADS_DATE_PRESET_LABELS[overview.datePreset]}" đã cũ (đồng bộ trước hôm nay). Bấm Đồng bộ Pancake POS để làm mới số liệu.`,
        );
      }
    } else if (pancakeSync && !pancakeWindowMatches) {
      assumptions.push(
        `Dữ liệu Pancake POS gần nhất thuộc kỳ "${ADS_DATE_PRESET_LABELS[pancakeSync.datePreset]}", không khớp kỳ đang xem "${ADS_DATE_PRESET_LABELS[overview.datePreset]}". Bấm Đồng bộ Pancake POS để khớp kỳ hiện tại.`,
      );
    }
    if (hasManualOrders && manualWindowMatches) {
      orderSource = 'manual_input';
      revenueScope = 'manual_declared';
      confirmedOrdersUsed = economics.manualConfirmedOrders ?? economics.manualDeliveredOrders ?? 0;
      deliveredOrdersUsed = economics.manualDeliveredOrders
        ?? Math.round(confirmedOrdersUsed * (1 - economics.returnRatePct / 100));
      shippingOrdersCharged = confirmedOrdersUsed;
      assumptions.push(
        `Số đơn lấy từ cấu hình nhập tay khớp kỳ ${ADS_DATE_PRESET_LABELS[overview.datePreset]} (${confirmedOrdersUsed} đơn chốt, ${deliveredOrdersUsed} đơn giao thành công).`,
      );
    } else {
      if (hasManualOrders && !manualWindowMatches) {
        const savedLabel = economics.manualOrdersDatePreset
          ? ADS_DATE_PRESET_LABELS[economics.manualOrdersDatePreset]
          : 'chưa gắn kỳ';
        assumptions.push(
          `Số đơn nhập tay thuộc kỳ "${savedLabel}", không khớp kỳ đang xem "${ADS_DATE_PRESET_LABELS[overview.datePreset]}" nên không gộp tính POAS/ROAS để tránh sai lệch cửa sổ thời gian.`,
        );
      }
      if (crmDeposits > 0) {
        orderSource = 'crm_deposits';
        revenueScope = 'crm_attributed';
        confirmedOrdersUsed = crmDeposits;
        deliveredOrdersUsed = Math.round(crmDeposits * (1 - economics.returnRatePct / 100));
        shippingOrdersCharged = confirmedOrdersUsed;
        assumptions.push(
          `Ước tính từ ${crmDeposits} đơn cọc CRM với tỷ lệ giao thành công dự kiến ${(100 - economics.returnRatePct).toFixed(1)}%.`,
        );
      }
    }
  }

  // Whole-shop MER / Blended POAS must ONLY divide by unfiltered total ad spend
  // (all channels, all ad accounts, all pages) so partial filters never inflate blended efficiency.
  const hasWholeShopRevenue =
    (orderSource === 'pancake_pos' && explicitGrossRevenueVnd !== null && explicitGrossRevenueVnd > 0)
    || (manualWindowMatches && economics.manualShopTotalRevenueVnd !== null && economics.manualShopTotalRevenueVnd > 0);
  if (hasWholeShopRevenue && !isUnfilteredWholeShop) {
    assumptions.push(
      'Blended MER và Blended POAS toàn shop chỉ tính khi xem Tất cả kênh, Tất cả TKQC và Tất cả Page (đang bật bộ lọc nên tạm ẩn để tránh thổi phồng hiệu quả).',
    );
  }
  const mer =
    isUnfilteredWholeShop && spendVnd > 0 && orderSource === 'pancake_pos' && explicitGrossRevenueVnd !== null && explicitGrossRevenueVnd > 0
      ? Number((explicitGrossRevenueVnd / spendVnd).toFixed(2))
      : isUnfilteredWholeShop
        && spendVnd > 0
        && manualWindowMatches
        && economics.manualShopTotalRevenueVnd !== null
        && economics.manualShopTotalRevenueVnd > 0
        ? Number((economics.manualShopTotalRevenueVnd / spendVnd).toFixed(2))
        : null;

  if (orderSource === 'none' || (orderSource !== 'pancake_pos' && aov <= 0)) {
    assumptions.push(
      'Chưa có dữ liệu đơn chốt/cọc khớp kỳ hoặc Giá trị đơn trung bình (AOV) để tính ROAS/POAS thực. Hãy kết nối Pancake POS hoặc nhập tay đúng kỳ đang xem trong Cấu hình KPI & Giá vốn.',
    );
    return {
      netContributionMarginPct,
      breakEvenRoas,
      orderSource,
      revenueScope: 'none',
      confirmedOrdersUsed: 0,
      deliveredOrdersUsed: 0,
      estimatedGrossRevenueVnd: null,
      estimatedNetRevenueVnd: null,
      contributionMarginPreAdsVnd: null,
      netProfitAfterAdsVnd: null,
      grossRoas: null,
      netRoas: null,
      mer,
      blendedNetMer: null,
      blendedPoas: null,
      poas: null,
      trueRoiPct: null,
      dataCoverageStatus: 'missing_sales_data',
      assumptions,
    };
  }

  const estimatedGrossRevenueVnd = explicitGrossRevenueVnd ?? Math.round(confirmedOrdersUsed * aov);
  const estimatedNetRevenueVnd = explicitNetRevenueVnd ?? Math.round(deliveredOrdersUsed * aov);
  const returnedOrders = explicitReturnedOrders ?? Math.max(0, confirmedOrdersUsed - deliveredOrdersUsed);
  const cogsVnd = estimatedNetRevenueVnd * (1 - effectiveGrossMarginPct / 100);
  const commissionAndFeesVnd = estimatedNetRevenueVnd * (variablePctDeductions / 100);
  const shippingTotalVnd = shippingOrdersCharged * economics.shippingAndCodFeePerOrderVnd;
  const returnLossTotalVnd = returnedOrders * economics.returnCostPerOrderVnd;
  const totalNonAdVariableCostVnd = cogsVnd + commissionAndFeesVnd + shippingTotalVnd + returnLossTotalVnd;

  const contributionMarginPreAdsVnd = Math.round(estimatedNetRevenueVnd - totalNonAdVariableCostVnd);
  const isWholeShop = revenueScope === 'whole_shop_blended';
  const wholeShopSpendComparable = !isWholeShop || isUnfilteredWholeShop;
  const netProfitAfterAdsVnd = wholeShopSpendComparable
    ? Math.round(contributionMarginPreAdsVnd - spendVnd)
    : null;

  // Keep ad-attributed ROAS/POAS strictly separate from whole-shop Blended MER/Blended POAS.
  const grossRoas = !isWholeShop && spendVnd > 0 ? Number((estimatedGrossRevenueVnd / spendVnd).toFixed(2)) : null;
  const netRoas = !isWholeShop && spendVnd > 0 ? Number((estimatedNetRevenueVnd / spendVnd).toFixed(2)) : null;
  const poas = !isWholeShop && spendVnd > 0 ? Number((contributionMarginPreAdsVnd / spendVnd).toFixed(2)) : null;
  const blendedNetMer = isWholeShop && isUnfilteredWholeShop && spendVnd > 0 ? Number((estimatedNetRevenueVnd / spendVnd).toFixed(2)) : null;
  const blendedPoas = isWholeShop && isUnfilteredWholeShop && spendVnd > 0 ? Number((contributionMarginPreAdsVnd / spendVnd).toFixed(2)) : null;

  const totalCapitalInvested = spendVnd + totalNonAdVariableCostVnd;
  const trueRoiPct = wholeShopSpendComparable && netProfitAfterAdsVnd !== null && totalCapitalInvested > 0
    ? Number(((netProfitAfterAdsVnd / totalCapitalInvested) * 100).toFixed(1))
    : null;

  const dataCoverageStatus: AdsUnitEconomicsReport['dataCoverageStatus'] =
    orderSource === 'pancake_pos'
      ? (pancakePartial || !isUnfilteredWholeShop ? 'partial' : 'complete')
      : orderSource === 'manual_input' && economics.manualDeliveredOrders !== null
        ? 'complete'
        : 'partial';

  return {
    netContributionMarginPct,
    breakEvenRoas,
    orderSource,
    revenueScope,
    confirmedOrdersUsed,
    deliveredOrdersUsed,
    estimatedGrossRevenueVnd,
    estimatedNetRevenueVnd,
    contributionMarginPreAdsVnd,
    netProfitAfterAdsVnd,
    grossRoas,
    netRoas,
    mer,
    blendedNetMer,
    blendedPoas,
    poas,
    trueRoiPct,
    dataCoverageStatus,
    assumptions,
  };
}

/**
 * Computes the effective Cost/Phone ceiling from Cách B (`AOV * phoneCloseRatePct * targetMarketingCostPct`)
 * when enabled and both AOV & phone close rate are provided, falling back cleanly to manual `kpi.targetCostPerPhoneLeadVnd`.
 */
export function resolveEffectiveCostPerPhoneCap(
  config: Pick<AdsWorkspaceOptimizerConfig, 'kpi' | 'economics'>,
): {
  expectedRevenuePerPhoneVnd: number | null;
  derivedCostPerPhoneCapVnd: number | null;
  effectiveCostPerPhoneCapVnd: number;
  failCostPerPhoneCapVnd: number;
  goodCostPerPhoneCapVnd: number;
  capSource: 'cir_formula' | 'manual_kpi';
} {
  const aov = Math.max(0, config.economics.avgOrderValueVnd || 0);
  const closeRate = config.economics.phoneCloseRatePct;
  const rawCir = config.economics.targetMarketingCostPct;
  const validCir = typeof rawCir === 'number' && Number.isFinite(rawCir) && rawCir >= 1 && rawCir <= 80;
  const cirPct = validCir ? rawCir : null;
  const expectedRevenuePerPhoneVnd =
    aov > 0 && closeRate !== null && Number.isFinite(closeRate) && closeRate > 0
      ? Math.round(aov * (closeRate / 100))
      : null;
  const derivedCostPerPhoneCapVnd = expectedRevenuePerPhoneVnd !== null && cirPct !== null
    ? Math.max(5_000, Math.round(expectedRevenuePerPhoneVnd * (cirPct / 100)))
    : null;
  const capSource: 'cir_formula' | 'manual_kpi' =
    config.economics.useCirPhoneCap && derivedCostPerPhoneCapVnd !== null
      ? 'cir_formula'
      : 'manual_kpi';
  const effectiveCostPerPhoneCapVnd = capSource === 'cir_formula'
    ? derivedCostPerPhoneCapVnd!
    : config.kpi.targetCostPerPhoneLeadVnd;
  const failCostPerPhoneCapVnd = capSource === 'cir_formula'
    ? effectiveCostPerPhoneCapVnd
    : Math.round(effectiveCostPerPhoneCapVnd * 1.25);
  const goodCostPerPhoneCapVnd = Math.round(effectiveCostPerPhoneCapVnd * 0.7);
  return {
    expectedRevenuePerPhoneVnd,
    derivedCostPerPhoneCapVnd,
    effectiveCostPerPhoneCapVnd,
    failCostPerPhoneCapVnd,
    goodCostPerPhoneCapVnd,
    capSource,
  };
}

function computeUnattributedRatioPct(totalCrm: number, unattributedLeads: number): number | null {
  return totalCrm > 0 ? Number(((unattributedLeads / totalCrm) * 100).toFixed(1)) : null;
}

/**
 * Deterministic Phone-First + Marketing Cost Ratio (CIR, default 15%) summary.
 * Works immediately without POS revenue via `requiredRevenueAtTargetCirVnd = spend / CIR%`,
 * and unlocks Cách B (`AOV * closeRate * CIR%`) when the user supplies AOV & close rate.
 * Honors Socrates honesty gate: marks `overallStatus = 'insufficient_data'` whenever >=40% of
 * CRM phone leads are unattributed so incomplete attribution cannot mislabel the whole account.
 */
export function computePhoneCirSummary(
  overview: Pick<AdsOverviewPayload, 'blended' | 'pages' | 'reportingCurrency' | 'fxRates'> & { platform?: AdsProvider | 'all' },
  config: AdsWorkspaceOptimizerConfig,
): AdsPhoneCirSummary {
  const fx = resolveVndMultiplier(overview.reportingCurrency, overview.fxRates);
  const targetMarketingCostPct = Math.max(1, Math.min(80, config.economics.targetMarketingCostPct || 15));
  const cap = resolveEffectiveCostPerPhoneCap(config);
  const rawSpend = Math.max(0, overview.blended.spend || 0);
  const spendVnd = fx.multiplier !== null ? rawSpend * fx.multiplier : null;
  const msgs = Math.max(0, overview.blended.messagingConversations || 0);
  const totalCrm = Math.max(0, overview.blended.crmPhoneLeads || 0);
  const activePages = overview.pages.filter((p) => p.spend > 0 || p.messagingConversations > 0);
  const attributedLeads = overview.blended.attributedCrmPhoneLeads !== undefined
    ? overview.blended.attributedCrmPhoneLeads
    : activePages.reduce((sum, p) => sum + p.crmPhoneLeads, 0);
  const unattributedLeads = overview.blended.unattributedCrmPhoneLeads !== undefined
    ? overview.blended.unattributedCrmPhoneLeads
    : Math.max(0, totalCrm - attributedLeads);
  const unattributedRatioPct = computeUnattributedRatioPct(totalCrm, unattributedLeads);

  const actualPhoneCaptureRatePct = overview.blended.attributedPhoneCaptureRate !== undefined
    ? overview.blended.attributedPhoneCaptureRate
    : (msgs > 0 ? Number(((attributedLeads / msgs) * 100).toFixed(1)) : null);
  const actualCostPerPhoneVnd = spendVnd !== null && attributedLeads > 0 && spendVnd > 0
    ? Math.round(spendVnd / attributedLeads)
    : null;
  const requiredRevenueAtTargetCirVnd = spendVnd !== null && spendVnd > 0
    ? Math.round(spendVnd / (targetMarketingCostPct / 100))
    : null;
  const estimatedRevenueFromPhonesVnd =
    attributedLeads > 0 && cap.expectedRevenuePerPhoneVnd !== null
      ? attributedLeads * cap.expectedRevenuePerPhoneVnd
      : null;
  const estimatedMarketingCostPct =
    spendVnd !== null
    && spendVnd > 0
    && estimatedRevenueFromPhonesVnd !== null
    && estimatedRevenueFromPhonesVnd > 0
      ? Number(((spendVnd / estimatedRevenueFromPhonesVnd) * 100).toFixed(1))
      : null;

  const isNonMetaScope = overview.platform === 'youtube_ads' || overview.platform === 'tiktok_ads';
  const hasZeroOutcomeEvidence =
    msgs === 0
    && attributedLeads === 0
    && actualCostPerPhoneVnd === null
    && actualPhoneCaptureRatePct === null;

  // Closes H2: never stamp account-level "met" (Đạt KPI) on Google/YouTube, TikTok, or when
  // zero Messenger/Phone outcome signals exist.
  let overallStatus: AdsKpiStatus;
  if (
    isNonMetaScope
    || hasZeroOutcomeEvidence
    || spendVnd === null
    || (spendVnd < config.kpi.minSpendSampleVnd && msgs < config.kpi.minMessagesSample)
    || (unattributedRatioPct !== null && unattributedRatioPct >= HIGH_UNATTRIBUTED_THRESHOLD_PCT)
  ) {
    overallStatus = 'insufficient_data';
  } else {
    const costOverCap = actualCostPerPhoneVnd !== null && actualCostPerPhoneVnd > cap.failCostPerPhoneCapVnd;
    const rateTooLow =
      actualPhoneCaptureRatePct !== null
      && actualPhoneCaptureRatePct < config.kpi.targetPhoneCaptureRatePct * 0.8;
    const zeroPhonesOnSample = msgs >= config.kpi.minMessagesSample && attributedLeads === 0;
    const rateStrong =
      actualPhoneCaptureRatePct !== null
      && actualPhoneCaptureRatePct >= config.kpi.targetPhoneCaptureRatePct;
    const costStrong =
      actualCostPerPhoneVnd !== null
      && actualCostPerPhoneVnd <= cap.goodCostPerPhoneCapVnd;

    if (costOverCap || rateTooLow || zeroPhonesOnSample) {
      overallStatus = 'not_met';
    } else if (rateStrong && costStrong) {
      overallStatus = 'good';
    } else {
      overallStatus = 'met';
    }
  }

  return {
    targetMarketingCostPct,
    avgOrderValueVnd: config.economics.avgOrderValueVnd,
    phoneCloseRatePct: config.economics.phoneCloseRatePct,
    useCirPhoneCap: config.economics.useCirPhoneCap,
    expectedRevenuePerPhoneVnd: cap.expectedRevenuePerPhoneVnd,
    derivedCostPerPhoneCapVnd: cap.derivedCostPerPhoneCapVnd,
    goodCostPerPhoneCapVnd: cap.goodCostPerPhoneCapVnd,
    effectiveCostPerPhoneCapVnd: cap.effectiveCostPerPhoneCapVnd,
    failCostPerPhoneCapVnd: cap.failCostPerPhoneCapVnd,
    capSource: cap.capSource,
    requiredRevenueAtTargetCirVnd,
    estimatedRevenueFromPhonesVnd,
    estimatedMarketingCostPct,
    actualPhoneCaptureRatePct,
    actualCostPerPhoneVnd,
    overallStatus,
  };
}

/**
 * Evaluates a single campaign against customer-defined 3-tier KPI thresholds
 * with currency validation and an explicit Minimum Sample Gate (`insufficient_data`).
 */
export const NON_MESSAGING_FACEBOOK_OBJECTIVES: ReadonlySet<string> = new Set([
  'OUTCOME_SALES',
  'CONVERSIONS',
  'PRODUCT_CATALOG_SALES',
  'OUTCOME_TRAFFIC',
  'LINK_CLICKS',
  'OUTCOME_AWARENESS',
  'BRAND_AWARENESS',
  'REACH',
  'OUTCOME_APP_PROMOTION',
  'APP_INSTALLS',
  'VIDEO_VIEWS',
  'STORE_VISITS',
  'OUTCOME_LEADS',
  'LEAD_GENERATION',
  'POST_ENGAGEMENT',
  'PAGE_LIKES',
  'EVENT_RESPONSES',
  'OFFER_CLAIMS',
  'LOCAL_AWARENESS',
]);

export const EXPLICIT_MESSAGING_FACEBOOK_OBJECTIVES: ReadonlySet<string> = new Set([
  'MESSAGES',
]);

export const EXPLICIT_MESSAGING_OPTIMIZATION_GOALS: ReadonlySet<string> = new Set([
  'CONVERSATIONS',
]);

export const EXPLICIT_MESSAGING_DESTINATION_TYPES: ReadonlySet<string> = new Set([
  'MESSENGER',
  'WHATSAPP',
  'INSTAGRAM_DIRECT',
  'MESSAGING_INSTAGRAM_DIRECT_MESSENGER',
  'MESSAGING_INSTAGRAM_DIRECT_MESSENGER_WHATSAPP',
  'MESSAGING_MESSENGER_WHATSAPP',
]);

export const NON_MESSAGING_OPTIMIZATION_GOALS: ReadonlySet<string> = new Set([
  'THRUPLAY',
  'TWO_SECOND_CONTINUOUS_VIDEO_VIEWS',
  'POST_ENGAGEMENT',
  'PAGE_LIKES',
  'EVENT_RESPONSES',
  'LINK_CLICKS',
  'LANDING_PAGE_VIEWS',
  'REACH',
  'IMPRESSIONS',
  'AD_RECALL_LIFT',
  'OFFSITE_CONVERSIONS',
  'VALUE',
  'LEAD_GENERATION',
  'QUALITY_LEAD',
  'APP_INSTALLS',
  'VISIT_INSTAGRAM_PROFILE',
]);

export const NON_MESSAGING_DESTINATION_TYPES: ReadonlySet<string> = new Set([
  'WEBSITE',
  'APP',
  'ON_AD',
  'ON_POST',
  'ON_EVENT',
  'ON_VIDEO',
  'ON_PAGE',
  'SHOP_AUTOMATIC',
  'FACEBOOK_LIVE',
  'INSTAGRAM_PROFILE',
  'PHONE_CALL',
]);

/**
 * Determines whether a campaign should be scored by Messenger Cost-per-Message KPIs (F1/H1/M3/R2-M1).
 * - Google/YouTube & TikTok: NEVER messaging-optimized.
 * - Explicit non-messaging Facebook objectives: NEVER messaging-optimized (even if incidental messages occurred - M3).
 * - When backend ad set metadata (`optimizationGoal` or `destinationType`) is present (R2-M1/M1):
 *   STRICT ALLOWLIST ONLY — returns `true` ONLY for explicit messaging signals (`CONVERSATIONS`, `MESSENGER`,
 *   `WHATSAPP`, `INSTAGRAM_DIRECT`, `MESSAGING_*`); ALL other ad set goals/destinations (including unlisted
 *   or future Meta enums such as `PROFILE_AND_PAGE_ENGAGEMENT`, `FACEBOOK_PAGE`, `THRUPLAY`, `ON_VIDEO`)
 *   fail closed to `false` (`insufficient_data`) even with incidental stray messages.
 * - Explicit `MESSAGES` objective (when no non-messaging ad set signal overrides it): ALWAYS messaging-optimized.
 * - Legacy payloads lacking ad set metadata with ambiguous/ODAX/null objectives (`OUTCOME_ENGAGEMENT`, `null`):
 *   ONLY messaging-optimized when `messagingConversations > 0`; at 0 messages, fail-closed to `false`.
 */
export function isMessagingOptimizedCampaign(
  campaign: Pick<UnifiedAdCampaign, 'provider' | 'objective' | 'messagingConversations'> & {
    optimizationGoal?: string | null;
    destinationType?: string | null;
  },
): boolean {
  if (campaign.provider !== 'facebook_ads') return false;
  const normalizedObj = typeof campaign.objective === 'string'
    ? campaign.objective.trim().toUpperCase()
    : '';
  if (normalizedObj && NON_MESSAGING_FACEBOOK_OBJECTIVES.has(normalizedObj)) {
    return false;
  }
  const normalizedGoal = typeof campaign.optimizationGoal === 'string'
    ? campaign.optimizationGoal.trim().toUpperCase()
    : '';
  const normalizedDest = typeof campaign.destinationType === 'string'
    ? campaign.destinationType.trim().toUpperCase()
    : '';
  if (normalizedGoal || normalizedDest) {
    return (
      (normalizedGoal.length > 0 && EXPLICIT_MESSAGING_OPTIMIZATION_GOALS.has(normalizedGoal))
      || (normalizedDest.length > 0 && (
        EXPLICIT_MESSAGING_DESTINATION_TYPES.has(normalizedDest)
        || normalizedDest.startsWith('MESSAGING_')
      ))
    );
  }
  if (normalizedObj && EXPLICIT_MESSAGING_FACEBOOK_OBJECTIVES.has(normalizedObj)) {
    return true;
  }
  return campaign.messagingConversations > 0;
}

export function evaluateCampaignKpi(
  campaign: UnifiedAdCampaign,
  page: AdsPageBreakdown | undefined,
  config: AdsWorkspaceOptimizerConfig,
  currencyCtx?: { reportingCurrency?: string; fxRates?: Record<string, number>; attributionIncomplete?: boolean },
): AdsCampaignKpiEvaluation {
  const { kpi } = config;
  const reasons: string[] = [];
  const fx = resolveVndMultiplier(currencyCtx?.reportingCurrency, currencyCtx?.fxRates);

  if (fx.multiplier === null) {
    reasons.push(
      `Báo cáo đang ở đơn vị ${fx.currency} và chưa có tỷ giá quy đổi sang VND để đối chiếu với KPI VND.`,
    );
    return {
      campaignId: campaign.id,
      status: 'insufficient_data',
      label: ADS_KPI_STATUS_META.insufficient_data.label,
      tone: ADS_KPI_STATUS_META.insufficient_data.tone,
      sampleSufficient: false,
      reasons,
      costPerMessageVnd: null,
      pagePhoneCaptureRatePct: page?.phoneCaptureRate ?? null,
      pageCostPerPhoneLeadVnd: null,
    };
  }

  const spendVnd = campaign.spend * fx.multiplier;

  // Non-Facebook channels (Google Search/PMax, YouTube Video, TikTok) MUST NOT be evaluated
  // against Meta Messenger conversations or Facebook Page phone capture (closes H1 & R2).
  if (campaign.provider !== 'facebook_ads') {
    const channelLabel = campaign.provider === 'youtube_ads'
      ? GOOGLE_ADS_CHANNEL_TYPE_LABELS[resolveGoogleChannelType(campaign)]
      : 'TikTok Ads';
    const nonMetaSampleSufficient =
      (spendVnd > 0 && spendVnd >= kpi.minSpendSampleVnd)
      || campaign.clicks >= 20
      || campaign.impressions >= kpi.minImpressionsSample;

    if (!nonMetaSampleSufficient) {
      reasons.push(
        `[${channelLabel}] Chi tiêu (${fmtVnd(spendVnd)}) và lưu lượng (${campaign.clicks} click / ${campaign.impressions} hiển thị) chưa qua ngưỡng mẫu tối thiểu.`,
      );
      return {
        campaignId: campaign.id,
        status: 'insufficient_data',
        label: ADS_KPI_STATUS_META.insufficient_data.label,
        tone: ADS_KPI_STATUS_META.insufficient_data.tone,
        sampleSufficient: false,
        reasons,
        costPerMessageVnd: null,
        pagePhoneCaptureRatePct: null,
        pageCostPerPhoneLeadVnd: null,
      };
    }

    // Only click-intent Google campaigns (Search / Shopping) fail on 0 clicks.
    // YouTube Video Views, Demand Gen, Display, PMax, and TikTok awareness campaigns
    // legitimately accrue views/impressions with 0 clicks and must NEVER be marked false-red (closes F2).
    if (
      isClickIntentGoogleCampaign(campaign)
      && spendVnd >= kpi.minSpendSampleVnd
      && campaign.clicks === 0
      && campaign.impressions >= kpi.minImpressionsSample
    ) {
      reasons.push(
        `[${channelLabel}] Đã chi ${fmtVnd(spendVnd)} trên ${campaign.impressions.toLocaleString('vi-VN')} hiển thị nhưng chưa có lượt click nào.`,
      );
      return {
        campaignId: campaign.id,
        status: 'not_met',
        label: ADS_KPI_STATUS_META.not_met.label,
        tone: ADS_KPI_STATUS_META.not_met.tone,
        sampleSufficient: true,
        reasons,
        costPerMessageVnd: null,
        pagePhoneCaptureRatePct: null,
        pageCostPerPhoneLeadVnd: null,
      };
    }

    const cpcVnd = campaign.cpc > 0 ? campaign.cpc * fx.multiplier : null;
    reasons.push(
      campaign.provider === 'youtube_ads'
        ? (isYouTubeVideoCampaign(campaign)
            ? `[${channelLabel}] Ghi nhận ${campaign.impressions.toLocaleString('vi-VN')} hiển thị, ${campaign.clicks.toLocaleString('vi-VN')} click. Chiến dịch Video/Nhận diện không chấm đỏ theo lượt click hay Tin nhắn; chờ chỉ số TrueView Views, CPV & Quartile v26 (Pha 1).`
            : `[${channelLabel}] Ghi nhận ${campaign.clicks.toLocaleString('vi-VN')} click (CTR ${campaign.ctr.toFixed(2)}%${cpcVnd !== null ? `, CPC ${fmtVnd(cpcVnd)}` : ''}). Chưa có dữ liệu Conversion thực (OCI/Hotline/Form) hoặc chỉ số Video v26 nên giữ trạng thái Chưa đủ dữ liệu thay vì chấm Đạt/Đỏ giả.`)
        : `[${channelLabel}] Ghi nhận ${campaign.clicks.toLocaleString('vi-VN')} click (CTR ${campaign.ctr.toFixed(2)}%${cpcVnd !== null ? `, CPC ${fmtVnd(cpcVnd)}` : ''}). Chưa có dữ liệu chuyển đổi thực TikTok nên giữ trạng thái Chưa đủ dữ liệu.`,
    );
    return {
      campaignId: campaign.id,
      status: 'insufficient_data',
      label: ADS_KPI_STATUS_META.insufficient_data.label,
      tone: ADS_KPI_STATUS_META.insufficient_data.tone,
      sampleSufficient: true,
      reasons,
      costPerMessageVnd: null,
      pagePhoneCaptureRatePct: null,
      pageCostPerPhoneLeadVnd: null,
    };
  }

  const costPerMsg = campaign.costPerMessagingConversation !== null
    ? campaign.costPerMessagingConversation * fx.multiplier
    : null;
  const pageCaptureRate = page?.phoneCaptureRate ?? null;
  const pageCostPerPhone = page?.costPerPhoneLead !== null && page?.costPerPhoneLead !== undefined
    ? page.costPerPhoneLead * fx.multiplier
    : null;

  // F1: Non-messaging campaigns (Google/YouTube, TikTok, or FB non-messaging objectives with 0 messages)
  // must NEVER be marked `not_met` due to `messagingConversations === 0`.
  if (!isMessagingOptimizedCampaign(campaign)) {
    if (campaign.provider === 'facebook_ads') {
      const signalParts = [
        (campaign.objective ?? '').trim().toUpperCase(),
        (campaign.optimizationGoal ?? '').trim().toUpperCase(),
        (campaign.destinationType ?? '').trim().toUpperCase(),
      ].filter(Boolean);
      const objLabel = signalParts.length > 0 ? signalParts.join(' / ') : 'không tối ưu Tin nhắn';
      reasons.push(
        `Chiến dịch Facebook dùng mục tiêu ${objLabel} nên không áp dụng ngưỡng Giá/Tin nhắn Messenger.`,
      );
    } else {
      const channelLabel = campaign.provider === 'youtube_ads' ? 'Google & YouTube Ads' : 'TikTok Ads';
      reasons.push(
        `${channelLabel} không dùng chỉ số Tin nhắn Messenger làm KPI chính; theo dõi theo CTR/CPC/chuyển đổi riêng của kênh.`,
      );
    }
    if (campaign.impressions >= kpi.minImpressionsSample && campaign.frequency >= kpi.maxFrequencyDanger) {
      reasons.push(
        `Lưu ý tần suất hiển thị (${campaign.frequency.toFixed(2)}) vượt ngưỡng theo dõi mỏi creative (${kpi.maxFrequencyDanger.toFixed(1)}).`,
      );
    }
    return {
      campaignId: campaign.id,
      status: 'insufficient_data',
      label: ADS_KPI_STATUS_META.insufficient_data.label,
      tone: ADS_KPI_STATUS_META.insufficient_data.tone,
      sampleSufficient: false,
      reasons,
      costPerMessageVnd: null,
      pagePhoneCaptureRatePct: null,
      pageCostPerPhoneLeadVnd: null,
    };
  }

  const sampleSufficient =
    (spendVnd > 0 && spendVnd >= kpi.minSpendSampleVnd)
    || campaign.messagingConversations >= kpi.minMessagesSample;

  if (!sampleSufficient) {
    reasons.push(
      `Chi tiêu (${fmtVnd(spendVnd)}) và số tin nhắn (${campaign.messagingConversations}) chưa qua ngưỡng mẫu tối thiểu (${fmtVnd(kpi.minSpendSampleVnd)} hoặc ${kpi.minMessagesSample} tin).`,
    );
    return {
      campaignId: campaign.id,
      status: 'insufficient_data',
      label: ADS_KPI_STATUS_META.insufficient_data.label,
      tone: ADS_KPI_STATUS_META.insufficient_data.tone,
      sampleSufficient: false,
      reasons,
      costPerMessageVnd: costPerMsg,
      pagePhoneCaptureRatePct: pageCaptureRate,
      pageCostPerPhoneLeadVnd: pageCostPerPhone,
    };
  }

  let redFlags = 0;
  let greenFlags = 0;
  let primaryCostMet = false;
  let costPerMessageRedFlag = false;

  // 1. Cost per Message check
  if (spendVnd >= kpi.minSpendSampleVnd && campaign.messagingConversations === 0) {
    redFlags += 2;
    costPerMessageRedFlag = true;
    reasons.push(`Đã chi ${fmtVnd(spendVnd)} nhưng chưa phát sinh tin nhắn nào.`);
  } else if (costPerMsg !== null) {
    if (costPerMsg > kpi.targetCostPerMessageVnd * 1.25) {
      redFlags += 1;
      costPerMessageRedFlag = true;
      reasons.push(`Giá/Tin (${fmtVnd(costPerMsg)}) vượt >25% mục tiêu (${fmtVnd(kpi.targetCostPerMessageVnd)}).`);
    } else if (costPerMsg <= kpi.targetCostPerMessageVnd * 0.85) {
      greenFlags += 1;
      primaryCostMet = true;
      reasons.push(`Giá/Tin (${fmtVnd(costPerMsg)}) tốt hơn >=15% so với mục tiêu (${fmtVnd(kpi.targetCostPerMessageVnd)}).`);
    } else {
      primaryCostMet = costPerMsg <= kpi.targetCostPerMessageVnd;
      reasons.push(`Giá/Tin (${fmtVnd(costPerMsg)}) nằm trong vùng đạt mục tiêu (${fmtVnd(kpi.targetCostPerMessageVnd)}).`);
    }
  }

  // 2. Frequency / Fatigue check (requires sufficient impressions)
  if (campaign.impressions >= kpi.minImpressionsSample) {
    if (campaign.frequency >= kpi.maxFrequencyDanger) {
      redFlags += 1;
      reasons.push(`Tần suất (${campaign.frequency.toFixed(2)}) vượt ngưỡng mỏi creative (${kpi.maxFrequencyDanger.toFixed(1)}).`);
    } else if (campaign.frequency > 0 && campaign.frequency < kpi.maxFrequencyWarn) {
      greenFlags += 1;
    }
  }

  // 3. Downstream Page CRM Phone Capture context (if mapped and page has meaningful messages)
  const phoneCap = resolveEffectiveCostPerPhoneCap(config);
  const phoneFailThreshold = phoneCap.failCostPerPhoneCapVnd;
  const phoneCapLabel = phoneCap.capSource === 'cir_formula'
    ? `trần MKT ${config.economics.targetMarketingCostPct}% (${fmtVnd(phoneCap.effectiveCostPerPhoneCapVnd)})`
    : `ngưỡng cảnh báo (${fmtVnd(phoneCap.failCostPerPhoneCapVnd)})`;

  if (page && page.messagingConversations >= kpi.minMessagesSample) {
    if (currencyCtx?.attributionIncomplete) {
      reasons.push(
        'Tạm giữ chưa gắn cờ đỏ Giá/SĐT ở cấp chiến dịch vì >=40% SĐT CRM toàn tài khoản chưa gắn Ads.',
      );
    } else if (pageCostPerPhone !== null && pageCostPerPhone > phoneFailThreshold) {
      redFlags += 1;
      reasons.push(
        `Page đối soát có Giá/SĐT (${fmtVnd(pageCostPerPhone)}) vượt ${phoneCapLabel}.`,
      );
    } else if (
      pageCaptureRate !== null
      && pageCaptureRate >= kpi.targetPhoneCaptureRatePct
      && (pageCostPerPhone === null || pageCostPerPhone <= phoneCap.effectiveCostPerPhoneCapVnd)
    ) {
      greenFlags += 1;
    }
  }

  let status: AdsKpiStatus;
  if (redFlags >= 1) {
    status = 'not_met';
  } else if (primaryCostMet && greenFlags >= 2) {
    status = 'good';
  } else {
    status = 'met';
  }

  return {
    campaignId: campaign.id,
    status,
    label: ADS_KPI_STATUS_META[status].label,
    tone: ADS_KPI_STATUS_META[status].tone,
    sampleSufficient: true,
    costPerMessageRedFlag,
    reasons,
    costPerMessageVnd: costPerMsg,
    pagePhoneCaptureRatePct: pageCaptureRate,
    pageCostPerPhoneLeadVnd: pageCostPerPhone,
  };
}

export function evaluateAccountKpiSummary(
  overview: AdsOverviewPayload,
  config: AdsWorkspaceOptimizerConfig,
  referenceNowMs?: number,
): AdsAccountKpiSummary {
  const pageById = new Map<string, AdsPageBreakdown>();
  for (const p of overview.pages) {
    pageById.set(p.pageId, p);
  }

  const totalCrm = overview.blended.crmPhoneLeads ?? 0;
  const activePages = overview.pages.filter((p) => p.spend > 0 || p.messagingConversations > 0);
  const attributedLeads = overview.blended.attributedCrmPhoneLeads !== undefined
    ? overview.blended.attributedCrmPhoneLeads
    : activePages.reduce((sum, p) => sum + p.crmPhoneLeads, 0);
  const unattributedLeads = overview.blended.unattributedCrmPhoneLeads !== undefined
    ? overview.blended.unattributedCrmPhoneLeads
    : Math.max(0, totalCrm - attributedLeads);
  const unattributedRatioPct = computeUnattributedRatioPct(totalCrm, unattributedLeads);
  const attributionIncomplete = unattributedRatioPct !== null && unattributedRatioPct >= HIGH_UNATTRIBUTED_THRESHOLD_PCT;

  const counts: Record<AdsKpiStatus, number> = {
    not_met: 0,
    met: 0,
    good: 0,
    insufficient_data: 0,
  };
  const evaluationsById: Record<string, AdsCampaignKpiEvaluation> = {};
  const currencyCtx = {
    reportingCurrency: overview.reportingCurrency,
    fxRates: overview.fxRates,
    attributionIncomplete,
  };

  for (const camp of overview.campaigns) {
    const evalResult = evaluateCampaignKpi(
      camp,
      camp.pageId ? pageById.get(camp.pageId) : undefined,
      config,
      currencyCtx,
    );
    evaluationsById[camp.id] = evalResult;
    if (camp.spend > 0 || camp.messagingConversations > 0 || camp.impressions > 0) {
      counts[evalResult.status] += 1;
    }
  }

  const matchedPancake = resolvePancakeSnapshotForPreset(config, overview.datePreset) ?? config.pancakeSync ?? null;
  const economics = computeAdsUnitEconomics(overview, config.economics, matchedPancake, referenceNowMs);
  const phoneCir = computePhoneCirSummary(overview, config);

  // Honest coverage score (0-100): channel-aware so Google/YouTube or TikTok campaigns without
  // Facebook Pages never falsely drag down coverage or trigger Meta Page repair prompts (F6).
  let coveragePoints = 0;
  const hasAnySpending = overview.campaigns.some((c) => c.spend > 0);
  const isNonMetaPlatform = overview.platform === 'youtube_ads' || overview.platform === 'tiktok_ads';
  if (isNonMetaPlatform) {
    if (hasAnySpending) coveragePoints += 25;
    if (overview.campaigns.some((c) => c.impressions > 0 || c.clicks > 0)) coveragePoints += 25;
    if (economics.dataCoverageStatus === 'complete') coveragePoints += 25;
    else if (economics.dataCoverageStatus === 'partial') coveragePoints += 15;
  } else {
    if (hasAnySpending) coveragePoints += 25;
    const metaSpendingCamps = overview.campaigns.filter((c) => c.provider === 'facebook_ads' && c.spend > 0);
    if (metaSpendingCamps.length > 0) {
      const mappedSpending = metaSpendingCamps.filter((c) => c.pageId !== null).length;
      coveragePoints += Math.round((mappedSpending / metaSpendingCamps.length) * 25);
    } else if (hasAnySpending) {
      coveragePoints += 25;
    }
    if (totalCrm > 0) {
      coveragePoints += Math.round((attributedLeads / totalCrm) * 25);
    } else if (overview.blended.messagingConversations > 0) {
      coveragePoints += 10;
    }
    if (economics.dataCoverageStatus === 'complete') coveragePoints += 25;
    else if (economics.dataCoverageStatus === 'partial') coveragePoints += 15;
  }

  return {
    counts,
    attributedLeads,
    unattributedLeads,
    unattributedRatioPct,
    dataCoveragePct: Math.min(100, Math.max(0, coveragePoints)),
    evaluationsById,
    economics,
    phoneCir,
  };
}

const GOOGLE_SEARCH_LAYER_LABELS: Readonly<Record<AdsDiagnosticLayerId, string>> = {
  tracking_attribution: 'Tầng 0 - Đo lường Conversion & Attribution (Google Ads)',
  creative_attention: 'Tầng 1 - Truy vấn Search Terms & Ý định tìm kiếm',
  auction_targeting: 'Tầng 2 - Quality Score, Đấu giá & Tỷ lệ hiển thị (IS)',
  messenger_crm_funnel: 'Tầng 3 - Trang đích, PageSpeed & Chuyển đổi (Hotline/Zalo/Form)',
  sales_profit_poas: 'Tầng 4 - Hiệu quả Kinh doanh, Paid x SEO & Blended MER',
};

const YOUTUBE_VIDEO_LAYER_LABELS: Readonly<Record<AdsDiagnosticLayerId, string>> = {
  tracking_attribution: 'Tầng 0 - Mục tiêu Video & Đo lường (YouTube Ads)',
  creative_attention: 'Tầng 1 - Hook 5 giây đầu & Giữ chân Video (Quartile)',
  auction_targeting: 'Tầng 2 - Vệ sinh Vị trí hiển thị (Placements) & CPV',
  messenger_crm_funnel: 'Tầng 3 - CTA Video, Trang đích & Lưu lượng kéo về',
  sales_profit_poas: 'Tầng 4 - Tác động Hỗ trợ Thương hiệu & Blended MER',
};

const TIKTOK_LAYER_LABELS: Readonly<Record<AdsDiagnosticLayerId, string>> = {
  tracking_attribution: 'Tầng 0 - Đo lường Sự kiện & Attribution (TikTok Ads)',
  creative_attention: 'Tầng 1 - Hook 3 giây đầu & Độ mỏi Video ngắn',
  auction_targeting: 'Tầng 2 - Đấu giá CPM, Tần suất & Phân phối',
  messenger_crm_funnel: 'Tầng 3 - Lead Form / TikTok Shop / Trang đích',
  sales_profit_poas: 'Tầng 4 - Hiệu quả Kinh doanh & Blended MER toàn shop',
};

export interface GoogleV26Summary {
  totalSpend: number;
  totalImpressions: number;
  totalClicks: number;
  totalConversions: number;
  totalConversionsValue: number;
  cpa: number | null;
  totalVideoViews: number;
  videoViewRatePct: number | null;
  averageCpv: number | null;
  quartiles: {
    p25: number | null;
    p50: number | null;
    p75: number | null;
    p100: number | null;
  };
  searchIS: {
    impressionShare: number | null;
    budgetLost: number | null;
    rankLost: number | null;
  };
  hasVideoTelemetry: boolean;
  hasSearchTelemetry: boolean;
  hasAnyV26Telemetry: boolean;
}

function weightedOptionalMetricRate(
  pool: readonly UnifiedAdCampaign[],
  getter: (c: UnifiedAdCampaign) => number | null | undefined,
): number | null {
  let wSum = 0;
  let totalW = 0;
  for (const c of pool) {
    const val = getter(c);
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 100) {
      const w = c.impressions > 0 ? c.impressions : 1;
      wSum += val * w;
      totalW += w;
    }
  }
  return totalW > 0 ? Math.round((wSum / totalW) * 100) / 100 : null;
}

/**
 * Shared single-source-of-truth Google Ads API v26 aggregator used by BOTH
 * renderer Hero/Goals panels and deterministic 5-layer diagnostics so numbers
 * never diverge across views (impression-weighted, SEARCH-only for Search IS,
 * VIDEO-only for TrueView/Quartiles).
 */
export function computeGoogleV26Summary(campaigns: readonly UnifiedAdCampaign[]): GoogleV26Summary {
  let totalSpend = 0;
  let totalImpressions = 0;
  let totalClicks = 0;
  let totalConversions = 0;
  let totalConversionsValue = 0;
  let videoSpend = 0;
  let videoImpressions = 0;
  let totalVideoViews = 0;
  let weightedCpvNum = 0;
  let weightedCpvDen = 0;
  const videoCamps: UnifiedAdCampaign[] = [];
  const searchCamps: UnifiedAdCampaign[] = [];

  for (const camp of campaigns) {
    totalSpend += camp.spend;
    totalImpressions += camp.impressions;
    totalClicks += camp.clicks;
    totalConversions += camp.conversions ?? 0;
    totalConversionsValue += camp.conversionsValue ?? 0;
    const channelType = resolveGoogleChannelType(camp);
    if (isYouTubeVideoCampaign(camp)) {
      videoCamps.push(camp);
      videoSpend += camp.spend;
      videoImpressions += camp.impressions;
      const views = camp.videoTrueViewViews ?? 0;
      totalVideoViews += views;
      if (typeof camp.averageCpv === 'number' && Number.isFinite(camp.averageCpv) && camp.averageCpv > 0 && views > 0) {
        weightedCpvNum += camp.averageCpv * views;
        weightedCpvDen += views;
      }
    }
    if (channelType === 'SEARCH') {
      searchCamps.push(camp);
    }
  }

  const roundedConv = Math.round(totalConversions * 100) / 100;
  const roundedConvVal = Math.round(totalConversionsValue * 100) / 100;
  const cpa = roundedConv > 0 && totalSpend > 0 ? totalSpend / roundedConv : null;
  const averageCpv = weightedCpvDen > 0
    ? weightedCpvNum / weightedCpvDen
    : (totalVideoViews > 0 && videoSpend > 0 ? videoSpend / totalVideoViews : null);
  const weightedVr = weightedOptionalMetricRate(videoCamps, (c) => c.videoTrueViewViewRate);
  const videoViewRatePct = weightedVr
    ?? (videoImpressions > 0 && totalVideoViews > 0 ? Math.min(100, Math.round((totalVideoViews / videoImpressions) * 10000) / 100) : null);

  const quartiles = {
    p25: weightedOptionalMetricRate(videoCamps, (c) => c.videoQuartileP25Rate),
    p50: weightedOptionalMetricRate(videoCamps, (c) => c.videoQuartileP50Rate),
    p75: weightedOptionalMetricRate(videoCamps, (c) => c.videoQuartileP75Rate),
    p100: weightedOptionalMetricRate(videoCamps, (c) => c.videoQuartileP100Rate),
  };

  const searchIS = {
    impressionShare: weightedOptionalMetricRate(searchCamps, (c) => c.searchImpressionShare),
    budgetLost: weightedOptionalMetricRate(searchCamps, (c) => c.searchBudgetLostImpressionShare),
    rankLost: weightedOptionalMetricRate(searchCamps, (c) => c.searchRankLostImpressionShare),
  };

  const hasVideoTelemetry = totalVideoViews > 0 || videoViewRatePct !== null || quartiles.p25 !== null;
  const hasSearchTelemetry = roundedConv > 0 || searchIS.impressionShare !== null || searchIS.budgetLost !== null || searchIS.rankLost !== null;

  return {
    totalSpend,
    totalImpressions,
    totalClicks,
    totalConversions: roundedConv,
    totalConversionsValue: roundedConvVal,
    cpa,
    totalVideoViews,
    videoViewRatePct,
    averageCpv,
    quartiles,
    searchIS,
    hasVideoTelemetry,
    hasSearchTelemetry,
    hasAnyV26Telemetry: hasVideoTelemetry || hasSearchTelemetry,
  };
}

function diagnoseGoogleYouTubeSnapshot(
  overview: AdsOverviewPayload,
  targetCampaigns: readonly UnifiedAdCampaign[],
  accountSummary: AdsAccountKpiSummary,
  config: AdsWorkspaceOptimizerConfig,
  vndMult: number | null,
  scopeLabel: string,
): {
  accountSummary: AdsAccountKpiSummary;
  findings: AdsDiagnosticFinding[];
  draftActions: AdsDraftActionCard[];
  scopeLabel: string;
} {
  const findings: AdsDiagnosticFinding[] = [];
  const draftActions: AdsDraftActionCard[] = [];
  const videoCamps = targetCampaigns.filter(isYouTubeVideoCampaign);
  const searchPmaxCamps = targetCampaigns.filter((c) => !isYouTubeVideoCampaign(c));
  const isPureVideo = targetCampaigns.length > 0 && videoCamps.length === targetCampaigns.length;
  const labels = isPureVideo ? YOUTUBE_VIDEO_LAYER_LABELS : GOOGLE_SEARCH_LAYER_LABELS;

  const v26 = computeGoogleV26Summary(targetCampaigns);
  const totalSpend = v26.totalSpend;
  const totalImpressions = v26.totalImpressions;
  const totalClicks = v26.totalClicks;
  const totalConversions = v26.totalConversions;
  const totalConversionsText = totalConversions.toLocaleString('vi-VN', { maximumFractionDigits: 1 });
  const totalVideoViews = v26.totalVideoViews;
  const blendedCtr = totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0;
  const spendVnd = vndMult !== null ? totalSpend * vndMult : null;
  const avgCpcVnd = spendVnd !== null && totalClicks > 0 ? Math.round(spendVnd / totalClicks) : null;
  const avgCpaVnd = vndMult !== null && v26.cpa !== null ? Math.round(v26.cpa * vndMult) : null;
  const avgCpvVnd = vndMult !== null && v26.averageCpv !== null ? Math.round(v26.averageCpv * vndMult) : null;
  const spendText = spendVnd !== null ? fmtVnd(spendVnd) : `${totalSpend.toFixed(2)} ${overview.reportingCurrency ?? 'VND'}`;

  const videoViewRatePct = v26.videoViewRatePct;
  const videoP25 = v26.quartiles.p25;
  const videoP50 = v26.quartiles.p50;
  const videoP75 = v26.quartiles.p75;
  const videoP100 = v26.quartiles.p100;
  const hasVideoV26 = v26.hasVideoTelemetry;

  const searchIsPct = v26.searchIS.impressionShare;
  const searchBudgetLostPct = v26.searchIS.budgetLost;
  const searchRankLostPct = v26.searchIS.rankLost;
  const hasSearchIsV26 = searchIsPct !== null || searchBudgetLostPct !== null || searchRankLostPct !== null;

  const zeroClickCamps = vndMult !== null
    ? targetCampaigns.filter(
      (c) =>
        isClickIntentGoogleCampaign(c)
        && !isYouTubeVideoCampaign(c)
        && (c.spend * vndMult) >= config.kpi.minSpendSampleVnd
        && c.impressions >= config.kpi.minImpressionsSample
        && c.clicks === 0,
    )
    : [];
  const pmaxOnly = searchPmaxCamps.length > 0 && searchPmaxCamps.every((c) => resolveGoogleChannelType(c) === 'PERFORMANCE_MAX');

  // Layer 0: Conversion & Attribution Hygiene (shows real v26 telemetry when present while verifying Primary Conversion purity per R2)
  findings.push({
    layer: 'tracking_attribution',
    layerLabel: labels.tracking_attribution,
    state: 'unknown',
    title: isPureVideo
      ? (hasVideoV26
          ? `Đã đồng bộ TrueView v26 (${totalVideoViews.toLocaleString('vi-VN')} lượt xem${avgCpvVnd !== null ? ` · CPV ${fmtVnd(avgCpvVnd)}` : ''}) - cần xác minh mục tiêu chuyển đổi`
          : 'Chưa đồng bộ chỉ số Video v26 & mục tiêu chuyển đổi YouTube')
      : (totalConversions > 0
          ? `Ghi nhận ${totalConversionsText} chuyển đổi Google (CPA ${avgCpaVnd !== null ? fmtVnd(avgCpaVnd) : 'N/A'}) - cần xác minh Primary Conversion sạch`
          : 'Chưa xác minh Primary Conversion thực (Hotline / Zalo / Form / OCI)'),
    observation: isPureVideo
      ? (hasVideoV26
          ? `Đang có ${targetCampaigns.length} chiến dịch YouTube Video: chi ${spendText}, ${totalImpressions.toLocaleString('vi-VN')} hiển thị, ${totalVideoViews.toLocaleString('vi-VN')} lượt xem TrueView${videoViewRatePct !== null ? ` (View Rate ${videoViewRatePct.toFixed(1)}%)` : ''}${avgCpvVnd !== null ? `, CPV ${fmtVnd(avgCpvVnd)}` : ''}.`
          : `Đang có ${targetCampaigns.length} chiến dịch YouTube Video (chi ${spendText}, ${totalImpressions.toLocaleString('vi-VN')} hiển thị, ${totalClicks.toLocaleString('vi-VN')} click). Chưa có số liệu video_trueview_views, CPV và tỷ lệ giữ chân 25-100%.`)
      : (totalConversions > 0
          ? `Đang theo dõi ${targetCampaigns.length} chiến dịch Google (${searchPmaxCamps.length} Search/PMax, ${videoCamps.length} YouTube Video): chi ${spendText}, ${totalClicks.toLocaleString('vi-VN')} click, ${totalConversionsText} chuyển đổi (${avgCpaVnd !== null ? `CPA ${fmtVnd(avgCpaVnd)}` : 'chưa tính CPA'}).`
          : `Đang theo dõi ${targetCampaigns.length} chiến dịch Google (${searchPmaxCamps.length} Search/PMax, ${videoCamps.length} YouTube Video; chi ${spendText}, ${totalClicks.toLocaleString('vi-VN')} click). Chưa ghi nhận chuyển đổi Primary Conversion thực.`),
    diagnosis: isPureVideo
      ? 'Không được chấm YouTube Video bằng tiêu chí Tin nhắn Facebook hay SĐT Messenger. Cần tách mục tiêu Nhận diện (CPV, View Rate) khỏi mục tiêu Chuyển đổi (Video Action).'
      : 'Với SMB Việt Nam (khách gọi Hotline/nhắn Zalo trực tiếp), cần chắc chắn cột Conversions không đếm gộp micro-event mềm (page_view, scroll) trước khi ra quyết định tăng/giảm ngân sách.',
    recommendation: isPureVideo
      ? 'Giữ chế độ chỉ đọc an toàn; xác nhận chiến dịch chạy Video Views hay Video Action và mở tab Kênh hiển thị YouTube để rà soát kênh thiếu nhi/game.'
      : 'Kiểm tra danh sách Primary Conversion trên Google Ads (chỉ giữ gọi Hotline, nhắn Zalo, gửi Form hoặc đơn hàng chốt), mở tab Từ khóa tìm kiếm (Search Terms) để lọc cụm sai ý định và đối chiếu Blended MER toàn shop.',
    confidence: 'high',
    affectedCampaignIds: targetCampaigns.map((c) => c.id),
  });

  draftActions.push({
    id: isPureVideo ? 'draft-yt-measurement-hygiene' : 'draft-google-conversion-hygiene',
    title: isPureVideo
      ? 'Chuẩn hóa mục tiêu đo lường YouTube Video & khóa tự cắt ngân sách nhầm'
      : 'Rà soát Primary Conversion (loại micro-event mềm) trước khi tối ưu ngân sách Google',
    category: 'tracking',
    priority: 'medium',
    targetCampaignId: targetCampaigns[0]?.id ?? null,
    targetCampaignName: targetCampaigns[0]?.name ?? null,
    observation: isPureVideo && hasVideoV26
      ? `Chi ${spendText} | ${totalVideoViews.toLocaleString('vi-VN')} lượt xem TrueView${videoViewRatePct !== null ? ` | View Rate ${videoViewRatePct.toFixed(1)}%` : ''}${avgCpvVnd !== null ? ` | CPV ${fmtVnd(avgCpvVnd)}` : ''}.`
      : `Chi ${spendText} | ${totalClicks.toLocaleString('vi-VN')} click | CTR ${blendedCtr.toFixed(2)}%${avgCpcVnd !== null ? ` | CPC ${fmtVnd(avgCpcVnd)}` : ''}${totalConversions > 0 ? ` | ${totalConversionsText} chuyển đổi` : ''}.`,
    diagnosis: 'Hệ thống giữ chế độ chỉ đọc an toàn (chưa mở chỉnh sửa tự động trên Google Ads) cho tới khi hoàn tất quy trình hoàn tác Pha 2.',
    proposedChange: isPureVideo
      ? 'Phân loại từng chiến dịch Video thành Nhận diện (tối ưu CPV & giữ chân 5s) hoặc Chuyển đổi (gắn GA4/Form/Hotline) và mở tab Kênh hiển thị YouTube để lọc kênh thiếu nhi/game.'
      : 'Trong Google Ads -> Goals -> Conversions, đặt các sự kiện mềm (Page View, Scroll) về Secondary; chỉ giữ Form/Hotline/Zalo/Đơn hàng làm Primary Conversion và kiểm tra tab Từ khóa tìm kiếm.',
    expectedImpact: 'Tránh Smart Bidding tối ưu vào click rác và tập trung ngân sách vào nhóm truy vấn / kênh hiển thị có khách thật.',
    learningPhaseRisk: 'none',
    rollbackNote: 'Chỉ là checklist kiểm tra đo lường, không tác động trực tiếp lên chiến dịch đang chạy.',
    executionMode: 'draft_only',
    executableAction: null,
  });

  // Layer 1: Creative / Video 5s Hook & Quartile Funnel OR Search Term Waste (NEVER false-pass on frequency=0!)
  if (!isPureVideo && zeroClickCamps.length > 0) {
    findings.push({
      layer: 'creative_attention',
      layerLabel: labels.creative_attention,
      state: 'fail',
      title: `${zeroClickCamps.length} chiến dịch Search/Shopping đã chi tiêu nhưng có 0 lượt click`,
      observation: zeroClickCamps
        .slice(0, 3)
        .map((c) => `${c.name} (${c.impressions.toLocaleString('vi-VN')} hiển thị, 0 click)`)
        .join('; '),
      diagnosis: 'Mẫu quảng cáo hiển thị nhưng không khớp ý định tìm kiếm hoặc đối tượng mục tiêu đang bị rộng/lệch.',
      recommendation: 'Mở tab Từ khóa tìm kiếm (Search Terms), loại bỏ truy vấn không liên quan và viết lại tiêu đề khớp trực tiếp cụm từ khách tìm.',
      confidence: 'high',
      affectedCampaignIds: zeroClickCamps.map((c) => c.id),
    });
  } else if (isPureVideo && hasVideoV26) {
    const weakHook = videoViewRatePct !== null && videoViewRatePct < 15;
    const strongHook = videoViewRatePct !== null && videoViewRatePct >= 25;
    const quartileSummary = videoP25 !== null
      ? `Phễu giữ chân: P25 ${videoP25.toFixed(1)}% -> P50 ${videoP50 !== null ? `${videoP50.toFixed(1)}%` : 'N/A'} -> P75 ${videoP75 !== null ? `${videoP75.toFixed(1)}%` : 'N/A'} -> P100 ${videoP100 !== null ? `${videoP100.toFixed(1)}%` : 'N/A'}.`
      : 'Chưa đủ mẫu tỷ lệ giữ chân theo mốc 25-100%.';
    findings.push({
      layer: 'creative_attention',
      layerLabel: labels.creative_attention,
      state: weakHook ? 'fail' : strongHook ? 'pass' : 'unknown',
      title: weakHook
        ? `Tỷ lệ xem TrueView thấp (${videoViewRatePct?.toFixed(1)}%) - 5 giây đầu cần làm sắc lại`
        : strongHook
          ? `Sức hút 5 giây đầu tốt (View Rate ${videoViewRatePct?.toFixed(1)}%)`
          : `Tỷ lệ xem TrueView đạt ${videoViewRatePct !== null ? `${videoViewRatePct.toFixed(1)}%` : 'N/A'} - theo dõi độ rơi giữ chân`,
      observation: `${totalVideoViews.toLocaleString('vi-VN')} lượt xem trên ${totalImpressions.toLocaleString('vi-VN')} hiển thị${avgCpvVnd !== null ? ` (CPV ${fmtVnd(avgCpvVnd)})` : ''}. ${quartileSummary}`,
      diagnosis: weakHook
        ? 'Người xem bấm Bỏ qua quá sớm trước mốc 5-30 giây, đẩy chi phí CPV tăng cao.'
        : 'Đánh giá YouTube bằng View Rate & Quartile P25-P100 phản ánh trực tiếp chất lượng Hook 5s đầu và mạch giữ chân video.',
      recommendation: weakHook
        ? 'Cắt lại 5 giây đầu: đưa sản phẩm thực tế + lợi ích nổi bật + câu móc ngay giây 0-3, đồng thời kiểm tra tab Kênh hiển thị YouTube.'
        : 'Duy trì mẫu mở đầu tốt và nhân bản 2 biến thể CTA rõ (số Hotline/Zalo trên màn hình) để kiểm tra tỷ lệ giữ chân qua mốc 50%.',
      confidence: 'high',
      affectedCampaignIds: weakHook ? videoCamps.map((c) => c.id) : [],
    });
  } else {
    findings.push({
      layer: 'creative_attention',
      layerLabel: labels.creative_attention,
      state: 'unknown',
      title: isPureVideo
        ? 'Cần kiểm tra Hook 5 giây đầu & giữ chân Video (chưa có dữ liệu Quartile v26)'
        : pmaxOnly
          ? 'Chiến dịch Performance Max (cần kiểm tra Asset Group Ad Strength)'
          : 'Cần rà soát tab Từ khóa tìm kiếm (Search Terms) để lọc từ khóa lãng phí',
      observation: targetCampaigns.length > 0
        ? `Tổng lưu lượng ${totalImpressions.toLocaleString('vi-VN')} hiển thị, ${totalClicks.toLocaleString('vi-VN')} click (CTR ${blendedCtr.toFixed(2)}%).`
        : 'Chưa phát sinh chi tiêu hoặc hiển thị trong khoảng thời gian đang chọn.',
      diagnosis: isPureVideo
        ? 'Không thể đánh giá mỏi creative YouTube bằng Tần suất Facebook (0.00). Điểm rơi lớn nhất trên YouTube nằm ở 5 giây đầu (skip rate) và 25% thời lượng đầu.'
        : 'Trên Google Search, rò rỉ ngân sách thường đến từ Broad/Phrase Match khớp truy vấn miễn phí, tự làm hoặc tìm đối thủ.',
      recommendation: isPureVideo
        ? 'Chuẩn bị 2-3 biến thể mở đầu 5 giây đầu có hình ảnh sản phẩm thực tế + CTA rõ ràng và kiểm tra tab Kênh hiển thị YouTube.'
        : 'Mở tab Từ khóa tìm kiếm (Search Terms) theo tuần để lọc cụm sai ý định và lập danh sách Negative Keyword cấp chiến dịch.',
      confidence: 'medium',
      affectedCampaignIds: [],
    });
  }

  // Layer 2: Placements (YouTube) OR Quality Score & Impression Share (Search/PMax)
  if (!isPureVideo && !pmaxOnly && hasSearchIsV26) {
    const highRankLoss = searchRankLostPct !== null && searchRankLostPct >= 30;
    const highBudgetLoss = searchBudgetLostPct !== null && searchBudgetLostPct >= 25;
    const hasBothLostSplits = searchBudgetLostPct !== null && searchRankLostPct !== null;
    // Honest-unknown guard (closes M1): never stamp 'pass' when lost-IS breakdowns are missing.
    const layer2State: AdsEvidenceCheckState = highRankLoss
      ? 'fail'
      : highBudgetLoss
        ? 'unknown'
        : hasBothLostSplits
          ? 'pass'
          : 'unknown';
    findings.push({
      layer: 'auction_targeting',
      layerLabel: labels.auction_targeting,
      state: layer2State,
      title: highRankLoss
        ? `Mất ${searchRankLostPct?.toFixed(1)}% hiển thị Search do Thứ hạng (Rank) - không nên tăng tiền vội`
        : highBudgetLoss
          ? `Mất ${searchBudgetLostPct?.toFixed(1)}% hiển thị Search do Ngân sách (IS hiện tại ${searchIsPct !== null ? `${searchIsPct.toFixed(1)}%` : 'N/A'})`
          : hasBothLostSplits
            ? `Tỷ lệ hiển thị Search ổn định (IS ${searchIsPct !== null ? `${searchIsPct.toFixed(1)}%` : 'N/A'})`
            : `Ghi nhận Search IS ${searchIsPct !== null ? `${searchIsPct.toFixed(1)}%` : 'N/A'} - chưa đủ tách biệt Mất do Ngân sách / Thứ hạng`,
      observation: `Search Impression Share: ${searchIsPct !== null ? `${searchIsPct.toFixed(1)}%` : 'N/A'} | Mất do Ngân sách: ${searchBudgetLostPct !== null ? `${searchBudgetLostPct.toFixed(1)}%` : 'N/A'} | Mất do Thứ hạng: ${searchRankLostPct !== null ? `${searchRankLostPct.toFixed(1)}%` : 'N/A'}.`,
      diagnosis: highRankLoss
        ? 'Mất hiển thị do Thứ hạng (Ad Rank) bắt nguồn từ Quality Score thấp, mẫu quảng cáo chưa sát từ khóa hoặc trang đích tải chậm.'
        : highBudgetLoss
          ? 'Chiến dịch còn dư địa lưu lượng tìm kiếm bị chặn bởi trần ngân sách ngày; chỉ nên cân nhắc tăng ngân sách sau khi lọc sạch Search Terms và xác minh CPA.'
          : hasBothLostSplits
            ? 'Phân phối đấu giá Search không bị nghẽn nặng bởi ngân sách hay thứ hạng.'
            : 'Chưa nhận đủ cả hai chỉ số Lost IS (Budget) và Lost IS (Rank) nên hệ thống chưa kết luận Đạt để tránh đánh giá lạc quan sai.',
      recommendation: highRankLoss
        ? 'Mở tab Chất lượng Từ khóa (QS) để xử lý các từ khóa điểm <= 4, tối ưu Ad Relevance và đo tốc độ Trang đích Mobile trước khi tăng bid/ngân sách.'
        : 'Theo dõi tab Từ khóa tìm kiếm (Search Terms) & Chất lượng Từ khóa (QS) để giữ CPA ổn định.',
      confidence: hasBothLostSplits || highRankLoss || highBudgetLoss ? 'high' : 'medium',
      affectedCampaignIds: highRankLoss ? searchPmaxCamps.map((c) => c.id) : [],
    });
  } else {
    findings.push({
      layer: 'auction_targeting',
      layerLabel: labels.auction_targeting,
      state: pmaxOnly ? 'not_applicable' : 'unknown',
      title: isPureVideo
        ? 'Vệ sinh kênh hiển thị YouTube (Placements) & giới hạn tần suất'
        : pmaxOnly
          ? 'Search Impression Share & Keyword Quality Score không áp dụng trực tiếp cho Performance Max'
          : 'Chưa có tách biệt Mất hiển thị do Ngân sách vs Thứ hạng (Impression Share)',
      observation: avgCpcVnd !== null
        ? `CPC trung bình hiện tại ${fmtVnd(avgCpcVnd)} trên ${totalClicks.toLocaleString('vi-VN')} click. Quyền sửa trực tiếp Google Ads đang tạm khóa an toàn.`
        : 'Chưa đủ mẫu click hoặc chưa đồng bộ chỉ số đấu giá chuyên sâu (Impression Share / Placement View).',
      diagnosis: isPureVideo
        ? 'Chiến dịch YouTube Video thường bị rò ngân sách vào kênh thiếu nhi, game mobile hoặc nội dung ngoại ngữ nếu không loại trừ placement định kỳ.'
        : pmaxOnly
          ? 'Performance Max tự động phân phối đa kênh nên cần kiểm tra Brand Exclusion và sức mạnh Asset Group thay vì điểm chất lượng từng từ khóa.'
          : 'Cần tách rõ mất hiển thị do Ngân sách (cơ hội tăng tiền khi CPA tốt) với mất do Thứ hạng (phải sửa mẫu QC, từ khóa và trang đích trước).',
      recommendation: isPureVideo
        ? 'Mở tab Kênh hiển thị YouTube (Placements) để phát hiện kênh thiếu nhi / ứng dụng game đang tốn tiền và loại trừ cấp chiến dịch.'
        : 'Mở tab Chất lượng Từ khóa (QS) và kiểm tra Search Lost IS (Budget) vs Search Lost IS (Rank) cùng tiện ích mở rộng (Sitelink, Callout, Call Extension).',
      confidence: 'medium',
      affectedCampaignIds: [],
    });
  }

  if (isPureVideo) {
    draftActions.push({
      id: 'draft-yt-placement-and-hook',
      title: 'Kiểm tra kênh hiển thị rác & chuẩn bị 3 biến thể Hook 5 giây đầu cho YouTube Video',
      category: 'creative',
      priority: 'medium',
      targetCampaignId: targetCampaigns[0]?.id ?? null,
      targetCampaignName: targetCampaigns[0]?.name ?? null,
      observation: `${targetCampaigns.length} chiến dịch Video (${totalClicks.toLocaleString('vi-VN')} click / ${totalImpressions.toLocaleString('vi-VN')} hiển thị).`,
      diagnosis: 'Tối ưu YouTube Ads hiệu quả nhất đến từ lọc bỏ kênh rác (thiếu nhi/game) kết hợp làm sắc 5 giây đầu trước khi nút Bỏ qua xuất hiện.',
      proposedChange: 'Rà soát báo cáo Where ads showed (Placements) trong Google Ads để loại kênh không phù hợp ở cấp chiến dịch, đồng thời test 2-3 câu mở đầu 5s đầu có CTA gọi/nhắn rõ.',
      expectedImpact: 'Giảm lãng phí lượt xem không đúng tệp khách mua và cải thiện tỷ lệ giữ chân qua mốc 25-50%.',
      learningPhaseRisk: 'low',
      rollbackNote: 'Giữ nguyên video cũ ở trạng thái PAUSED và chỉ loại trừ kênh ở cấp chiến dịch để dễ hoàn tác.',
      executionMode: 'draft_only',
      executableAction: null,
    });
  } else {
    draftActions.push({
      id: 'draft-google-search-terms-seo-bridge',
      title: 'Lọc Search Terms lãng phí & kiểm tra tốc độ Trang đích Mobile (PageSpeed)',
      category: 'creative',
      priority: 'medium',
      targetCampaignId: targetCampaigns[0]?.id ?? null,
      targetCampaignName: targetCampaigns[0]?.name ?? null,
      observation: `${searchPmaxCamps.length} chiến dịch Search/PMax (${totalClicks.toLocaleString('vi-VN')} click, CTR ${blendedCtr.toFixed(2)}%).`,
      diagnosis: 'Tiền Google Search thường thất thoát ở hai điểm: truy vấn sai ý định và trang đích mobile tải chậm (> 2,5s) hoặc thiếu nút Hotline/Zalo rõ ràng.',
      proposedChange: 'Kiểm tra báo cáo Search Terms 7-14 ngày để thêm từ khóa phủ định cấp chiến dịch, đo PageSpeed cho URL đích và đối chiếu từ khóa thương hiệu đã Top 1 SEO.',
      expectedImpact: 'Cắt phần chi tiêu vào truy vấn không có nhu cầu mua và tăng tỷ lệ chuyển đổi từ click sang liên hệ thật.',
      learningPhaseRisk: 'low',
      rollbackNote: 'Chỉ thêm phủ định cấp chiến dịch (không đụng Shared List) để có thể gỡ từng từ nếu cần.',
      executionMode: 'draft_only',
      executableAction: null,
    });
  }

  // Layer 3: Landing Page & Mobile Hotline/Zalo/Form Friction
  findings.push({
    layer: 'messenger_crm_funnel',
    layerLabel: labels.messenger_crm_funnel,
    state: 'unknown',
    title: isPureVideo
      ? 'Kiểm tra CTA trong Video & luồng chuyển đổi sau khi xem'
      : 'Kiểm tra ma sát Trang đích (PageSpeed Mobile, Hotline, Zalo, Form)',
    observation: `CTR trung bình đạt ${blendedCtr.toFixed(2)}% (${totalClicks.toLocaleString('vi-VN')} click). Hệ thống chưa liên kết dữ liệu phiên GA4 của trang đích trong Pha 0.`,
    diagnosis: 'Ngay cả khi quảng cáo thu hút click tốt, trang đích tải chậm trên 4G hoặc thiếu nút gọi/Zalo nổi bật ở màn hình đầu tiên sẽ làm rơi phần lớn khách hàng.',
    recommendation: 'Kiểm tra tốc độ Mobile (mục tiêu LCP < 2,5s) bằng công cụ PageSpeed trong Starizzi, đồng bộ thông điệp H1 với tiêu đề quảng cáo và rút gọn form liên hệ còn 2-3 trường.',
    confidence: 'medium',
    affectedCampaignIds: [],
  });

  // Layer 4: Business Economics & Whole-Shop Blended MER
  const econ = accountSummary.economics;
  const targetCirPct = Math.max(1, Math.min(80, config.economics.targetMarketingCostPct || 15));
  const requiredRev = spendVnd !== null && spendVnd > 0 ? Math.round(spendVnd / (targetCirPct / 100)) : null;
  if (econ.orderSource === 'pancake_pos') {
    const isFiltered = econ.mer === null && econ.netProfitAfterAdsVnd === null;
    findings.push({
      layer: 'sales_profit_poas',
      layerLabel: labels.sales_profit_poas,
      state: isFiltered ? 'unknown' : (econ.blendedPoas !== null && econ.blendedPoas < 1.0 ? 'fail' : 'pass'),
      title: isFiltered
        ? `Đơn toàn shop Pancake POS (${econ.confirmedOrdersUsed} xác nhận - Tạm ẩn MER khi đang lọc kênh)`
        : `Blended MER toàn shop ${econ.mer ?? 'N/A'}x · Blended POAS ${econ.blendedPoas ?? 'N/A'}x`,
      observation: `Đơn xác nhận ${econ.confirmedOrdersUsed}, đã giao ${econ.deliveredOrdersUsed}; Doanh thu giao ${fmtVnd(econ.estimatedNetRevenueVnd ?? 0)}.`,
      diagnosis: 'Doanh thu Pancake POS phản ánh tổng đơn toàn cửa hàng; khi đang lọc riêng Google/YouTube thì không gán toàn bộ doanh thu shop vào riêng một kênh để tránh thổi phồng hiệu quả.',
      recommendation: 'Chuyển về tab Tất cả kênh để xem Blended MER/POAS toàn shop, đồng thời đối chiếu mức chi Google/YouTube so với trần tỷ trọng ngân sách MKT.',
      confidence: 'medium',
      affectedCampaignIds: [],
    });
  } else {
    findings.push({
      layer: 'sales_profit_poas',
      layerLabel: labels.sales_profit_poas,
      state: 'unknown',
      title: `Mốc chi phí MKT ${targetCirPct}% (Chưa có dữ liệu đơn chốt đối soát theo kênh)`,
      observation: requiredRev !== null
        ? `Với mức chi ${spendText} của nhóm chiến dịch này, doanh số cần tạo ra để giữ mốc MKT ${targetCirPct}% là ${fmtVnd(requiredRev)} (Break-Even ROAS hòa vốn: ${econ.breakEvenRoas !== null ? `${econ.breakEvenRoas}x` : 'N/A'}).`
        : `Đã tính Break-Even ROAS hòa vốn ${econ.breakEvenRoas !== null ? `${econ.breakEvenRoas}x` : 'N/A'} từ Hồ sơ Giá vốn.`,
      diagnosis: isPureVideo
        ? 'Chiến dịch YouTube Video thường đóng vai trò tạo nhu cầu và kéo tìm kiếm thương hiệu (assisted), nên cần đánh giá trong bức tranh Blended MER toàn kênh thay vì ép ROAS trực tiếp ngay ngày đầu.'
        : 'Chưa có đơn hàng chốt/OCI gắn mã GCLID để tính ROAS/POAS riêng cho từng chiến dịch Google.',
      recommendation: 'Kết nối nguồn doanh thu tổng (Pancake POS hoặc nhập doanh thu kỳ đóng) ở mục Mục tiêu & Lịch để theo dõi Blended MER toàn cửa hàng.',
      confidence: 'high',
      affectedCampaignIds: [],
    });
  }

  return {
    accountSummary,
    findings,
    draftActions,
    scopeLabel,
  };
}

function diagnoseTikTokSnapshot(
  overview: AdsOverviewPayload,
  targetCampaigns: readonly UnifiedAdCampaign[],
  accountSummary: AdsAccountKpiSummary,
  config: AdsWorkspaceOptimizerConfig,
  vndMult: number | null,
  scopeLabel: string,
): {
  accountSummary: AdsAccountKpiSummary;
  findings: AdsDiagnosticFinding[];
  draftActions: AdsDraftActionCard[];
  scopeLabel: string;
} {
  const totalSpend = targetCampaigns.reduce((sum, c) => sum + c.spend, 0);
  const totalImpressions = targetCampaigns.reduce((sum, c) => sum + c.impressions, 0);
  const totalClicks = targetCampaigns.reduce((sum, c) => sum + c.clicks, 0);
  const blendedCtr = totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0;
  const spendVnd = vndMult !== null ? totalSpend * vndMult : null;
  const spendText = spendVnd !== null ? fmtVnd(spendVnd) : `${totalSpend.toFixed(2)} ${overview.reportingCurrency ?? 'VND'}`;
  const targetCirPct = Math.max(1, Math.min(80, config.economics.targetMarketingCostPct || 15));

  const findings: AdsDiagnosticFinding[] = [
    {
      layer: 'tracking_attribution',
      layerLabel: TIKTOK_LAYER_LABELS.tracking_attribution,
      state: 'unknown',
      title: 'Chưa có dữ liệu chuyển đổi thực từ TikTok (Lead Form / Pixel / Shop)',
      observation: `Đang theo dõi ${targetCampaigns.length} chiến dịch TikTok (chi ${spendText}, ${totalImpressions.toLocaleString('vi-VN')} hiển thị, ${totalClicks.toLocaleString('vi-VN')} click, CTR ${blendedCtr.toFixed(2)}%).`,
      diagnosis: 'Không áp dụng tiêu chí Tin nhắn Facebook/Page lên TikTok Ads. Hệ thống giữ trạng thái chỉ đọc cho tới khi có dữ liệu chuyển đổi thực.',
      recommendation: 'Kiểm tra TikTok Pixel / Events API hoặc dữ liệu Lead Form và đối chiếu với Blended MER toàn shop trước khi chỉnh ngân sách.',
      confidence: 'high',
      affectedCampaignIds: targetCampaigns.map((c) => c.id),
    },
    {
      layer: 'creative_attention',
      layerLabel: TIKTOK_LAYER_LABELS.creative_attention,
      state: 'unknown',
      title: 'Theo dõi độ mỏi Video ngắn & Hook 3 giây đầu',
      observation: `CTR trung bình hiện tại ${blendedCtr.toFixed(2)}%. Chưa có chỉ số 2s/6s view retention từ TikTok API.`,
      diagnosis: 'Creative trên TikTok thường mỏi nhanh sau 5-10 ngày; cần xoay vòng hook 3 giây đầu theo định dạng tự nhiên.',
      recommendation: 'Chuẩn bị sẵn 3 biến thể video ngắn (góc nhìn cận cảnh sản phẩm thật, câu hỏi tình huống, bằng chứng xưởng/khách dùng) để thay xoay vòng.',
      confidence: 'medium',
      affectedCampaignIds: [],
    },
    {
      layer: 'sales_profit_poas',
      layerLabel: TIKTOK_LAYER_LABELS.sales_profit_poas,
      state: 'unknown',
      title: `Đối chiếu chi tiêu TikTok theo mốc MKT ${targetCirPct}%`,
      observation: `Chi tiêu nhóm chiến dịch TikTok: ${spendText}.`,
      diagnosis: 'Chưa tách riêng đơn chốt từ TikTok nên dùng Blended MER toàn shop làm ngưỡng kiểm soát rủi ro.',
      recommendation: 'Mở mục Mục tiêu & Lịch để theo dõi Blended MER toàn cửa hàng và chỉ scale từng bước nhỏ khi có dữ liệu chốt đơn xác minh.',
      confidence: 'medium',
      affectedCampaignIds: [],
    },
  ];

  const draftActions: AdsDraftActionCard[] = [
    {
      id: 'draft-tiktok-hook-tracking',
      title: 'Kiểm tra đo lường Lead/Pixel & chuẩn bị 3 Hook 3s mới cho TikTok Ads',
      category: 'creative',
      priority: 'medium',
      targetCampaignId: targetCampaigns[0]?.id ?? null,
      targetCampaignName: targetCampaigns[0]?.name ?? null,
      observation: `${targetCampaigns.length} chiến dịch TikTok | Chi ${spendText} | ${totalClicks.toLocaleString('vi-VN')} click.`,
      diagnosis: 'Thiếu dữ liệu chuyển đổi thực TikTok nên không sinh đề xuất tự cắt/tắt chiến dịch dựa trên tiêu chí Facebook.',
      proposedChange: 'Rà soát chất lượng Lead Form/Pixel trên TikTok Ads Manager và nạp sẵn 2-3 biến thể Hook 3s mới ở trạng thái PAUSED.',
      expectedImpact: 'Giữ CPM ổn định và tránh tắt nhầm chiến dịch đang tạo nhu cầu.',
      learningPhaseRisk: 'none',
      rollbackNote: 'Chỉ là bản nháp chuẩn bị nội dung và đo lường, không chỉnh sửa chiến dịch đang chạy.',
      executionMode: 'draft_only',
      executableAction: null,
    },
  ];

  return {
    accountSummary,
    findings,
    draftActions,
    scopeLabel,
  };
}

/**
 * 5-Layer Deterministic Root-Cause Diagnostic Tree + Non-Destructive Draft Action Cards.
 * Polymorphically dispatches to channel-native trees (Facebook vs Google/YouTube vs TikTok)
 * so Meta Messenger/Page diagnostics and mutations NEVER contaminate Google/YouTube or TikTok.
 */
export function diagnoseAdsSnapshot(
  overview: AdsOverviewPayload,
  selectedCampaignIds: readonly string[],
  config: AdsWorkspaceOptimizerConfig,
  referenceNowMs?: number,
): {
  accountSummary: AdsAccountKpiSummary;
  findings: AdsDiagnosticFinding[];
  draftActions: AdsDraftActionCard[];
  scopeLabel: string;
} {
  const accountSummary = evaluateAccountKpiSummary(overview, config, referenceNowMs);
  const fx = resolveVndMultiplier(overview.reportingCurrency, overview.fxRates);
  const vndMult = fx.multiplier;
  const selectedSet = new Set(selectedCampaignIds);
  const targetCampaigns = selectedSet.size > 0
    ? overview.campaigns.filter((c) => selectedSet.has(c.id))
    : overview.campaigns.filter(
      (c) =>
        c.spend > 0
        || c.messagingConversations > 0
        || c.clicks > 0
        || c.impressions > 0
        || c.effectiveStatus.toUpperCase() === 'ACTIVE'
        || c.effectiveStatus.toUpperCase() === 'ENABLED',
    );

  const scopeLabel = selectedSet.size > 0 && targetCampaigns.length === 0
    ? 'Không có chiến dịch khớp lựa chọn hiện tại'
    : selectedSet.size === 1 && targetCampaigns[0]
      ? `Chiến dịch: ${targetCampaigns[0].name}`
      : selectedSet.size > 1
        ? `${targetCampaigns.length} chiến dịch đã chọn`
        : `Toàn bộ chiến dịch phát sinh (${targetCampaigns.length} CD)`;

  const effectiveProvider = resolveEffectiveAdsPlatform(overview.platform, targetCampaigns);

  if (effectiveProvider === 'youtube_ads') {
    return diagnoseGoogleYouTubeSnapshot(overview, targetCampaigns, accountSummary, config, vndMult, scopeLabel);
  }
  if (effectiveProvider === 'tiktok_ads') {
    return diagnoseTikTokSnapshot(overview, targetCampaigns, accountSummary, config, vndMult, scopeLabel);
  }

  // Strictly scope Meta Messenger / Page / Frequency / Executable Mutation rules to Facebook campaigns
  // so mixed-channel 'all' snapshots NEVER flag Google/YouTube or TikTok campaigns as unmapped Meta Pages (closes H1 & R6).
  const metaTargetCampaigns = targetCampaigns.filter((c) => c.provider === 'facebook_ads');
  const nonMetaTargetCampaigns = targetCampaigns.filter((c) => c.provider !== 'facebook_ads');

  const findings: AdsDiagnosticFinding[] = [];
  const draftActions: AdsDraftActionCard[] = [];

  // LAYER 0: Tracking & CRM/Pancake Attribution (strictly scoped to Facebook Ads presence - F6)
  const hasMetaSurface = metaTargetCampaigns.length > 0 || overview.pages.length > 0;
  const unmappedCamps = metaTargetCampaigns.filter((c) => c.spend > 0 && !c.pageId);
  const unnamedPages = overview.pages.filter((p) => !p.pageName && (p.spend > 0 || p.crmPhoneLeads > 0));
  const hasHighUnattributed =
    accountSummary.unattributedRatioPct !== null && accountSummary.unattributedRatioPct >= HIGH_UNATTRIBUTED_THRESHOLD_PCT;
  const missingSales = accountSummary.economics.dataCoverageStatus === 'missing_sales_data';

  if (!hasMetaSurface) {
    findings.push({
      layer: 'tracking_attribution',
      layerLabel: 'Tầng 0 - Đo lường Chuyển đổi Đa kênh (Ngoài Meta)',
      state: 'unknown',
      title: 'Đang theo dõi đa kênh Google & TikTok ở chế độ chỉ đọc an toàn',
      observation: `${nonMetaTargetCampaigns.length} chiến dịch Google/YouTube & TikTok đang hoạt động. Chưa đồng bộ chuyển đổi thực theo từng kênh.`,
      diagnosis: 'Không áp dụng tiêu chí Page đối soát hay Tin nhắn Facebook cho workspace không có chiến dịch Meta.',
      recommendation: 'Mở riêng tab Google & YouTube Ads hoặc TikTok Ads để xem chẩn đoán chuyên biệt theo kênh và đối chiếu Blended MER toàn shop.',
      confidence: 'high',
      affectedCampaignIds: nonMetaTargetCampaigns.map((c) => c.id),
    });
  } else if (unmappedCamps.length > 0 || hasHighUnattributed || missingSales || unnamedPages.length > 0) {
    const gapBits: string[] = [];
    if (hasHighUnattributed) {
      gapBits.push(`${accountSummary.unattributedLeads}/${overview.blended.crmPhoneLeads} SĐT CRM (${accountSummary.unattributedRatioPct}%) chưa gắn nguồn Ads`);
    }
    if (unmappedCamps.length > 0) {
      gapBits.push(`${unmappedCamps.length} chiến dịch Facebook có chi tiêu chưa gán Page đối soát`);
    }
    if (unnamedPages.length > 0) {
      gapBits.push(`${unnamedPages.length} Page chưa đồng bộ tên`);
    }
    if (missingSales) {
      gapBits.push('0 đơn cọc/chốt được đồng bộ nên chưa tính được Net ROAS & POAS thực');
    }

    findings.push({
      layer: 'tracking_attribution',
      layerLabel: LAYER_LABELS.tracking_attribution,
      state: 'unknown',
      title: 'Phát hiện điểm mù đối soát dữ liệu (DATA_GAP)',
      observation: `${gapBits.join('; ')}. Độ phủ dữ liệu hiện tại đạt ${accountSummary.dataCoveragePct}%.`,
      diagnosis: 'Khi thiếu ánh xạ Page đối soát cho chiến dịch Facebook hoặc thiếu đơn hàng Pancake POS/nhập tay khớp kỳ, việc tắt chiến dịch chỉ dựa trên giá/tin nhắn có rủi ro tắt nhầm chiến dịch đang ra đơn thật.',
      recommendation: 'Gán đủ Page đối soát cho từng chiến dịch Facebook, đồng bộ tên Page và nhập Hồ sơ Giá vốn / kết nối Pancake POS trước khi ra quyết định cắt ngân sách mạnh.',
      confidence: 'high',
      affectedCampaignIds: unmappedCamps.map((c) => c.id),
    });

    draftActions.push({
      id: 'draft-tracking-repair',
      title: 'Vá điểm mù đối soát Page & dữ liệu đơn hàng trước khi cắt Ads',
      category: 'tracking',
      priority: 'critical',
      targetCampaignId: unmappedCamps[0]?.id ?? null,
      targetCampaignName: unmappedCamps[0]?.name ?? null,
      observation: gapBits.join(' · '),
      diagnosis: 'Thiếu lớp liên kết từ tin nhắn Ads sang SĐT CRM và đơn cọc/chốt Pancake POS.',
      proposedChange: 'Gán đúng Page cho các chiến dịch còn trống trong cột "Page đối soát", đồng bộ lại Page chưa có tên, và nhập số đơn/AOV hoặc kích hoạt đồng bộ Pancake POS.',
      expectedImpact: 'Giảm tỷ lệ SĐT chưa gắn Ads từ mức hiện tại xuống < 15% và mở khóa tính toán POAS/ROAS chính xác.',
      learningPhaseRisk: 'none',
      rollbackNote: 'Chỉ là thao tác ánh xạ nội bộ trên Izzi, không tác động lên Meta Ads Manager.',
      executionMode: 'draft_only',
    });
  } else {
    findings.push({
      layer: 'tracking_attribution',
      layerLabel: LAYER_LABELS.tracking_attribution,
      state: 'pass',
      title: 'Độ phủ đối soát dữ liệu ổn định',
      observation: `Độ phủ dữ liệu đạt ${accountSummary.dataCoveragePct}%, toàn bộ chiến dịch phát sinh chi tiêu đã gán Page đối soát.`,
      diagnosis: 'Dữ liệu đầu vào đủ tin cậy để đánh giá KPI và đề xuất điều chỉnh ngân sách.',
      recommendation: 'Tiếp tục duy trì đồng bộ định kỳ và kiểm tra chống trùng lặp sự kiện Purchase trên Events Manager.',
      confidence: 'high',
      affectedCampaignIds: [],
    });
  }

  // LAYER 1: Creative & Attention (Fatigue + High-CTR Paradox, Facebook Ads only)
  const fatigueCamps = metaTargetCampaigns.filter(
    (c) => c.impressions >= config.kpi.minImpressionsSample && c.frequency >= config.kpi.maxFrequencyDanger,
  );
  const highCtrHighCostCamps = vndMult !== null
    ? metaTargetCampaigns.filter(
      (c) =>
        isMessagingOptimizedCampaign(c)
        && c.ctr >= 2.8
        && c.costPerMessagingConversation !== null
        && (c.costPerMessagingConversation * vndMult) > config.kpi.targetCostPerMessageVnd * 1.25,
    )
    : [];

  if (highCtrHighCostCamps.length > 0 && vndMult !== null) {
    const sample = highCtrHighCostCamps[0];
    const evalSample = accountSummary.evaluationsById[sample.id];
    const sampleCostVnd = (sample.costPerMessagingConversation ?? 0) * vndMult;
    const sampleSpendVnd = sample.spend * vndMult;
    findings.push({
      layer: 'creative_attention',
      layerLabel: LAYER_LABELS.creative_attention,
      state: evalSample?.sampleSufficient ? 'fail' : 'unknown',
      title: 'Nghịch lý CTR cao nhưng Giá/Tin nhắn đắt',
      observation: `${sample.name} đạt CTR ${sample.ctr.toFixed(2)}% (thu hút click tốt) nhưng Giá/Tin lên tới ${fmtVnd(sampleCostVnd)} trên mức chi ${fmtVnd(sampleSpendVnd)} (${sample.messagingConversations} tin).`,
      diagnosis: 'Creative KHÔNG bị ngó lơ; điểm gãy nằm ở bước sau click (khách bấm xem nhưng không nhắn tin do câu chào Messenger chưa sát, target rộng/lệch hoặc mẫu chi tiêu còn nhỏ).',
      recommendation: evalSample?.sampleSufficient
        ? 'Giữ nguyên góc hình ảnh/video đang kéo CTR cao, sửa lại câu chào Messenger tự động và câu hỏi gợi mở 1 chạm để kéo khách nhắn tin.'
        : 'Chưa tắt vội do chi tiêu chưa qua ngưỡng mẫu tối thiểu; kiểm tra lại câu chào Messenger và theo dõi thêm 24-48h.',
      confidence: evalSample?.sampleSufficient ? 'high' : 'medium',
      affectedCampaignIds: highCtrHighCostCamps.map((c) => c.id),
    });

    if (evalSample?.sampleSufficient) {
      draftActions.push({
        id: `draft-ctr-paradox-${sample.id}`,
        title: `Giữ Creative nhưng tối ưu câu chào Messenger cho "${sample.name}"`,
        category: 'creative',
        priority: 'high',
        targetCampaignId: sample.id,
        targetCampaignName: sample.name,
        observation: `CTR ${sample.ctr.toFixed(2)}% nhưng Giá/Tin ${fmtVnd(sampleCostVnd)} (${sample.messagingConversations} tin).`,
        diagnosis: 'Lỗi chuyển đổi từ Click sang Tin nhắn (Click-to-Chat drop-off), không phải mỏi creative.',
        proposedChange: 'Kiểm tra và thay bộ 3 câu hỏi mở đầu Messenger theo nhu cầu cụ thể (kích thước, mẫu bán chạy, tư vấn báo giá xưởng), tách nhóm đối tượng hẹp hơn nếu đang chạy Broad.',
        expectedImpact: 'Tăng tỷ lệ Click -> Tin nhắn và kéo Giá/Tin về dưới ngưỡng mục tiêu mà không mất góc creative tốt.',
        learningPhaseRisk: 'low',
        rollbackNote: 'Lưu lại template câu chào cũ trước khi đổi để có thể khôi phục ngay sau 48h.',
        executionMode: 'draft_only',
      });
    }
  }

  if (fatigueCamps.length > 0) {
    findings.push({
      layer: 'creative_attention',
      layerLabel: LAYER_LABELS.creative_attention,
      state: 'fail',
      title: `Phát hiện ${fatigueCamps.length} chiến dịch mỏi Creative (Tần suất cao)`,
      observation: fatigueCamps
        .slice(0, 3)
        .map((c) => `${c.name} (Freq ${c.frequency.toFixed(2)}, CTR ${c.ctr.toFixed(2)}%)`)
        .join('; '),
      diagnosis: 'Người dùng nhìn lặp lại cùng một mẫu quảng cáo quá ngưỡng cho phép, đẩy CPM và Giá/Tin tăng dần.',
      recommendation: 'Chuẩn bị 3 biến thể Hook mới (Nỗi đau/Dịp mua, Quy trình xưởng thật/Bằng chứng, Câu hỏi tư vấn cụ thể) và nạp ở trạng thái PAUSED để xoay vòng.',
      confidence: 'high',
      affectedCampaignIds: fatigueCamps.map((c) => c.id),
    });

    draftActions.push({
      id: `draft-fatigue-${fatigueCamps[0].id}`,
      title: `Làm mới 3 Hook Creative cho "${fatigueCamps[0].name}"`,
      category: 'creative',
      priority: 'high',
      targetCampaignId: fatigueCamps[0].id,
      targetCampaignName: fatigueCamps[0].name,
      observation: `Tần suất đạt ${fatigueCamps[0].frequency.toFixed(2)} (ngưỡng cảnh báo ${config.kpi.maxFrequencyDanger.toFixed(1)}).`,
      diagnosis: 'Creative Fatigue làm suy giảm hiệu suất phân phối tự nhiên của Meta.',
      proposedChange: 'Bổ sung 2-3 mẫu creative mới (khác 3 giây đầu / ảnh bìa) vào nhóm quảng cáo ở trạng thái PAUSED rồi bật xoay vòng thay thế dần.',
      expectedImpact: 'Hạ tần suất hiệu dụng xuống < 2,2 và phục hồi CTR trong 3-5 ngày.',
      learningPhaseRisk: 'medium',
      rollbackNote: 'Giữ nguyên mẫu cũ ở trạng thái PAUSED (không xóa) để bật lại nếu mẫu mới kém hơn.',
      executionMode: 'draft_only',
    });
  } else if (highCtrHighCostCamps.length === 0) {
    const hasMetaFreq = metaTargetCampaigns.some((c) => c.frequency > 0 || c.impressions > 0);
    findings.push({
      layer: 'creative_attention',
      layerLabel: LAYER_LABELS.creative_attention,
      state: hasMetaFreq ? 'pass' : 'unknown',
      title: hasMetaFreq ? 'Chưa ghi nhận dấu hiệu mỏi Creative rõ rệt' : 'Chưa có dữ liệu Creative',
      observation: hasMetaFreq
        ? `Tần suất cao nhất trong nhóm Facebook đang xét là ${Math.max(...metaTargetCampaigns.map((c) => c.frequency), 0).toFixed(2)} (dưới ngưỡng ${config.kpi.maxFrequencyDanger.toFixed(1)}).`
        : 'Không có chiến dịch Facebook phát sinh hiển thị trong khoảng thời gian đã chọn.',
      diagnosis: 'Độ phủ đối tượng còn dư địa khai thác, chưa cần thay gấp toàn bộ creative.',
      recommendation: 'Tiếp tục theo dõi tần suất theo ngày và chuẩn bị sẵn 1-2 hook dự phòng trước khi tăng ngân sách.',
      confidence: 'medium',
      affectedCampaignIds: [],
    });
  }

  // LAYER 2: Auction, Targeting, Budget & Paused Winners (Facebook Ads only; non-Meta handled per channel)
  const poasIsUnprofitable =
    (accountSummary.economics.poas !== null && accountSummary.economics.poas < 1.0)
    || (accountSummary.economics.blendedPoas !== null && accountSummary.economics.blendedPoas < 1.0);
  // M2: Only allow executable budget-cut / pause proposals for Facebook campaigns with an actual
  // Cost-per-Message red flag - NEVER escalate to pause/cut solely on frequency or page-level soft signals.
  const activeNotMetCamps = metaTargetCampaigns.filter(
    (c) =>
      c.effectiveStatus.toUpperCase() === 'ACTIVE'
      && isMessagingOptimizedCampaign(c)
      && accountSummary.evaluationsById[c.id]?.status === 'not_met'
      && accountSummary.evaluationsById[c.id]?.costPerMessageRedFlag === true
      && !highCtrHighCostCamps.some((h) => h.id === c.id),
  );
  const pausedPool = (selectedSet.size > 0 ? metaTargetCampaigns : overview.campaigns.filter((c) => c.provider === 'facebook_ads'));
  const pausedWinners = vndMult !== null
    ? pausedPool.filter((c) => {
      if (!isMessagingOptimizedCampaign(c)) return false;
      const st = c.effectiveStatus.trim().toUpperCase();
      const isPausedOnly = st === 'PAUSED' || st === 'CAMPAIGN_PAUSED';
      const spendVnd = c.spend * vndMult;
      const costVnd = c.costPerMessagingConversation !== null
        ? c.costPerMessagingConversation * vndMult
        : null;
      return isPausedOnly
        && spendVnd >= config.kpi.minSpendSampleVnd
        && c.messagingConversations >= config.kpi.minMessagesSample
        && costVnd !== null
        && costVnd <= config.kpi.targetCostPerMessageVnd * 0.8
        && c.frequency < config.kpi.maxFrequencyWarn;
    })
    : [];
  const activeWinners = metaTargetCampaigns.filter(
    (c) =>
      c.effectiveStatus.toUpperCase() === 'ACTIVE'
      && isMessagingOptimizedCampaign(c)
      && accountSummary.evaluationsById[c.id]?.status === 'good',
  );

  const roundProposalBudget = (amount: number, currency: string): number =>
    quantizeAdsBudgetAmount(amount, currency);
  const resolveCampaignCurrency = (camp: UnifiedAdCampaign): string => (
    (camp.currency ?? overview.accounts.find((a) => a.id === camp.adAccountId)?.currency ?? overview.reportingCurrency ?? 'VND')
      .trim()
      .toUpperCase()
  );

  if (activeNotMetCamps.length > 0 && vndMult !== null) {
    // M1: `camp.spend` is already normalized into `overview.reportingCurrency`; multiply once by `vndMult` (never double-convert).
    const worst = [...activeNotMetCamps].sort((a, b) => (b.spend * vndMult) - (a.spend * vndMult))[0];
    const worstSpendVnd = worst.spend * vndMult;
    const worstCostVnd = (worst.costPerMessagingConversation ?? 0) * vndMult;
    const worstCurrency = resolveCampaignCurrency(worst);
    const hasEditableDailyBudget = worst.dailyBudget !== null && Number.isFinite(worst.dailyBudget) && worst.dailyBudget > 0;
    const throttleProposal: AdsCampaignMutationProposal = hasEditableDailyBudget
      ? {
          provider: worst.provider,
          accountId: worst.adAccountId,
          campaignId: worst.id,
          campaignName: worst.name,
          action: 'update_daily_budget',
          currency: worstCurrency,
          currentStatus: 'ACTIVE',
          currentDailyBudget: worst.dailyBudget,
          suggestedDailyBudget: roundProposalBudget(worst.dailyBudget! * 0.8, worstCurrency),
          deltaPct: -20,
          defaultReason: `Giảm 20% ngân sách do vượt KPI (Giá/Tin ${fmtVnd(worstCostVnd)})`,
        }
      : {
          provider: worst.provider,
          accountId: worst.adAccountId,
          campaignId: worst.id,
          campaignName: worst.name,
          action: 'pause_campaign',
          currency: worstCurrency,
          currentStatus: 'ACTIVE',
          nextStatus: 'PAUSED',
          currentDailyBudget: worst.dailyBudget,
          defaultReason: `Tạm dừng cắt lỗ do vượt KPI (Giá/Tin ${fmtVnd(worstCostVnd)})`,
        };
    findings.push({
      layer: 'auction_targeting',
      layerLabel: LAYER_LABELS.auction_targeting,
      state: 'fail',
      title: `${activeNotMetCamps.length} chiến dịch đang chạy vượt ngưỡng KPI`,
      observation: `Đứng đầu là "${worst.name}" đã chi ${fmtVnd(worstSpendVnd)} với Giá/Tin ${fmtVnd(worstCostVnd)} (mục tiêu ${fmtVnd(config.kpi.targetCostPerMessageVnd)}).`,
      diagnosis: 'Chiến dịch đã vượt ngưỡng mẫu tối thiểu nhưng chi phí phân phối vẫn cao hơn biên mục tiêu, cần giảm áp lực ngân sách hoặc tạm dừng để cắt lỗ.',
      recommendation: hasEditableDailyBudget
        ? 'Đề xuất giảm 20% ngân sách ngày (tránh chỉnh quá sâu gây reset Learning Phase) hoặc rà soát nhóm QC yếu bên trong.'
        : 'Chiến dịch không có ngân sách ngày cấp chiến dịch để giảm trực tiếp; đề xuất tạm dừng cắt lỗ (không xóa) rồi kiểm tra lại trong Ads Manager.',
      confidence: 'high',
      affectedCampaignIds: activeNotMetCamps.map((c) => c.id),
    });

    draftActions.push({
      id: `draft-throttle-${worst.id}`,
      title: hasEditableDailyBudget
        ? `Giảm 20% ngân sách cho chiến dịch vượt KPI "${worst.name}"`
        : `Tạm dừng cắt lỗ chiến dịch vượt KPI "${worst.name}"`,
      category: 'budget',
      priority: 'high',
      targetCampaignId: worst.id,
      targetCampaignName: worst.name,
      observation: `Chi ${fmtVnd(worstSpendVnd)} | ${worst.messagingConversations} tin | Giá/Tin ${fmtVnd(worstCostVnd)}.`,
      diagnosis: 'Chi phí vượt >25% KPI đặt ra trên cỡ mẫu đủ tin cậy.',
      proposedChange: hasEditableDailyBudget
        ? 'Giảm ngân sách ngày 20% (giữ nguyên chiến dịch không xóa), đồng thời rà soát nhóm QC kém nhất trong Ads Manager trước khi tạm dừng cục bộ.'
        : 'Tạm dừng chiến dịch vượt KPI (không xóa chiến dịch) do chiến dịch không có ngân sách ngày cấp chiến dịch để giảm trực tiếp.',
      expectedImpact: hasEditableDailyBudget
        ? 'Cắt phần chi tiêu biên kém hiệu quả và giữ ổn định thuật toán phân phối.'
        : 'Chặn ngay chi tiêu vượt ngưỡng KPI trước khi rà soát lại target và mẫu quảng cáo.',
      learningPhaseRisk: hasEditableDailyBudget ? 'low' : 'high',
      rollbackNote: hasEditableDailyBudget
        ? 'Ghi lại mức ngân sách hiện tại để hoàn tác trong 24h hoặc tăng lại +15% sau 48h nếu Giá/SĐT về dưới mục tiêu.'
        : 'Có thể bật lại chiến dịch bằng nút Hoàn tác 1 chạm trong vòng 24 giờ sau khi đã điều chỉnh target/creative.',
      executionMode: 'draft_only',
      executableAction: throttleProposal,
    });
  }

  if (pausedWinners.length > 0 && vndMult !== null && !poasIsUnprofitable) {
    const bestPaused = [...pausedWinners].sort(
      (a, b) => (a.costPerMessagingConversation ?? Infinity) - (b.costPerMessagingConversation ?? Infinity),
    )[0];
    const bestPausedCostVnd = (bestPaused.costPerMessagingConversation ?? 0) * vndMult;
    const bestPausedCurrency = resolveCampaignCurrency(bestPaused);
    findings.push({
      layer: 'auction_targeting',
      layerLabel: LAYER_LABELS.auction_targeting,
      state: 'pass',
      title: `Phát hiện chiến dịch hiệu quả cao đang Tạm dừng`,
      observation: `"${bestPaused.name}" từng chạy ${bestPaused.messagingConversations} tin với Giá/Tin chỉ ${fmtVnd(bestPausedCostVnd)} (Freq ${bestPaused.frequency.toFixed(2)}) nhưng hiện đang Tạm dừng.`,
      diagnosis: 'Có thể đã tắt do hết ngân sách, xoay vòng hàng hoặc thao tác nhầm dù giá đầu vào rẻ hơn nhiều so với các chiến dịch đang chạy.',
      recommendation: 'Kiểm tra lại tỷ lệ ra SĐT/chốt đơn thực tế của Page gắn với chiến dịch này; nếu chất lượng khách tốt, nhân bản sang chiến dịch mới ở trạng thái PAUSED để test scale.',
      confidence: 'medium',
      affectedCampaignIds: pausedWinners.map((c) => c.id),
    });

    draftActions.push({
      id: `draft-revive-${bestPaused.id}`,
      title: `Đánh giá bật lại / nhân bản chiến dịch tốt "${bestPaused.name}"`,
      category: 'scale',
      priority: 'medium',
      targetCampaignId: bestPaused.id,
      targetCampaignName: bestPaused.name,
      observation: `Giá/Tin chỉ ${fmtVnd(bestPausedCostVnd)} trên ${bestPaused.messagingConversations} tin (tốt hơn >=20% mục tiêu).`,
      diagnosis: 'Ứng viên scale tiềm năng bị bỏ ngỏ ở trạng thái Tạm dừng.',
      proposedChange: 'Xác minh tỷ lệ chốt của Page tương ứng, sau đó bật lại với mức ngân sách ban đầu hoặc nhân bản sang nhóm thử nghiệm (PAUSED) trước khi duyệt chạy.',
      expectedImpact: 'Kéo giảm Giá/Tin trung bình toàn tài khoản khi chuyển dịch ngân sách từ camp đắt sang camp rẻ.',
      learningPhaseRisk: 'low',
      rollbackNote: 'Tạm dừng lại ngay sau 48h nếu Giá/Tin vượt ngưỡng mục tiêu khi mở lại.',
      executionMode: 'draft_only',
      executableAction: {
        provider: bestPaused.provider,
        accountId: bestPaused.adAccountId,
        campaignId: bestPaused.id,
        campaignName: bestPaused.name,
        action: 'enable_campaign',
        currency: bestPausedCurrency,
        currentStatus: 'PAUSED',
        nextStatus: 'ACTIVE',
        currentDailyBudget: bestPaused.dailyBudget,
        defaultReason: `Bật lại chiến dịch hiệu quả cao (Giá/Tin ${fmtVnd(bestPausedCostVnd)})`,
      },
    });
  }

  if (activeWinners.length > 0 && vndMult !== null && !poasIsUnprofitable) {
    const bestActive = [...activeWinners].sort(
      (a, b) => (a.costPerMessagingConversation ?? Infinity) - (b.costPerMessagingConversation ?? Infinity),
    )[0];
    const bestActiveCostVnd = (bestActive.costPerMessagingConversation ?? 0) * vndMult;
    const bestActiveCurrency = resolveCampaignCurrency(bestActive);
    const canScaleBudget = bestActive.dailyBudget !== null && Number.isFinite(bestActive.dailyBudget) && bestActive.dailyBudget > 0;
    draftActions.push({
      id: `draft-scale-${bestActive.id}`,
      title: `Scale an toàn +15% ngân sách cho chiến dịch Tốt "${bestActive.name}"`,
      category: 'scale',
      priority: 'medium',
      targetCampaignId: bestActive.id,
      targetCampaignName: bestActive.name,
      observation: `Đạt mức KPI Tốt với Giá/Tin ${fmtVnd(bestActiveCostVnd)} và Tần suất ${bestActive.frequency.toFixed(2)}.`,
      diagnosis: 'Chiến dịch đang nằm trong vùng hiệu quả cao và còn dư địa tăng trưởng.',
      proposedChange: 'Tăng ngân sách ngày tối đa +15% đến +20%, áp dụng khoảng nghỉ 48-72h giữa hai lần tăng để bảo vệ Learning Phase.',
      expectedImpact: 'Mở rộng sản lượng tin nhắn & SĐT mà không làm sốc giá CPM.',
      learningPhaseRisk: 'low',
      rollbackNote: 'Hạ ngân sách về mức cũ ngay nếu Giá/SĐT tăng >20% sau 48h.',
      executionMode: 'draft_only',
      executableAction: canScaleBudget
        ? {
            provider: bestActive.provider,
            accountId: bestActive.adAccountId,
            campaignId: bestActive.id,
            campaignName: bestActive.name,
            action: 'update_daily_budget',
            currency: bestActiveCurrency,
            currentStatus: 'ACTIVE',
            currentDailyBudget: bestActive.dailyBudget,
            suggestedDailyBudget: roundProposalBudget(bestActive.dailyBudget! * 1.15, bestActiveCurrency),
            deltaPct: 15,
            defaultReason: `Scale an toàn +15% chiến dịch đạt KPI Tốt (Giá/Tin ${fmtVnd(bestActiveCostVnd)})`,
          }
        : null,
    });
  }

  // LAYER 3: Messenger & CRM Phone Capture Funnel (Ads vs Page/Sale isolation)
  // Gate on !hasHighUnattributed so incomplete attribution (>=40%) does not falsely blame Pages/Sale or emit a false pass.
  if (hasHighUnattributed) {
    if (overview.blended.messagingConversations > 0) {
      findings.push({
        layer: 'messenger_crm_funnel',
        layerLabel: LAYER_LABELS.messenger_crm_funnel,
        state: 'unknown',
        title: 'Chưa đủ dữ liệu gán nguồn để đánh giá phễu Tin nhắn -> SĐT',
        observation: `${accountSummary.unattributedLeads}/${overview.blended.crmPhoneLeads} SĐT CRM (${accountSummary.unattributedRatioPct}% >= ${HIGH_UNATTRIBUTED_THRESHOLD_PCT}%) chưa gắn được nguồn chiến dịch/Page nên tỷ lệ chuyển đổi Page đang bị thiếu mẫu đối soát.`,
        diagnosis: 'Tạm dừng kết luận yếu hay đạt ở tầng Sale/Page để tránh đổ lỗi nhầm khi tỷ lệ SĐT chưa rõ nguồn vượt ngưỡng 40%.',
        recommendation: 'Hoàn thiện gán nguồn Page đối soát cho từng chiến dịch rồi đánh giá lại tỷ lệ ra SĐT theo từng Page.',
        confidence: 'medium',
        affectedCampaignIds: [],
      });
    }
  } else {
    const evaluatedFunnelPages = overview.pages.filter(
      (p) =>
        p.messagingConversations >= config.kpi.minMessagesSample
        && p.phoneCaptureRate !== null,
    );
    const weakFunnelPages = evaluatedFunnelPages.filter(
      (p) => (p.phoneCaptureRate as number) < config.kpi.targetPhoneCaptureRatePct,
    );
    if (weakFunnelPages.length > 0) {
      const worstPage = [...weakFunnelPages].sort((a, b) => (a.phoneCaptureRate ?? 100) - (b.phoneCaptureRate ?? 100))[0];
      const pageDisplay = worstPage.pageName || `Page ${worstPage.pageId.slice(-6)}`;
      const pageCostMsgOk =
        vndMult !== null
        && worstPage.costPerMessagingConversation !== null
        && (worstPage.costPerMessagingConversation * vndMult) <= config.kpi.targetCostPerMessageVnd * 1.15;

      findings.push({
        layer: 'messenger_crm_funnel',
        layerLabel: LAYER_LABELS.messenger_crm_funnel,
        state: 'fail',
        title: `Nút thắt phễu Hội thoại -> SĐT tại ${pageDisplay}`,
        observation: `${pageDisplay} có ${worstPage.messagingConversations} tin nhắn Ads nhưng chỉ thu được ${worstPage.crmPhoneLeads} SĐT (tỷ lệ ${worstPage.phoneCaptureRate?.toFixed(1)}% < KPI ${config.kpi.targetPhoneCaptureRatePct}%).`,
        diagnosis: pageCostMsgOk
          ? 'Giá/Tin nhắn đang tốt -> Lỗi KHÔNG nằm ở việc mua traffic Ads, mà nằm ở tốc độ phản hồi tư vấn, kịch bản xin SĐT hoặc tỷ lệ khách chỉ hỏi giá.'
          : 'Cả chi phí đầu vào lẫn tỷ lệ thu SĐT đều kém -> cần kiểm tra đồng thời nhóm khách hàng mục tiêu và kịch bản tư vấn Page.',
        recommendation: 'Rà soát tốc độ phản hồi & kịch bản xin SĐT trong tab Chăm sóc khách hàng và đối chiếu tệp khách đã chốt trên CRM.',
        confidence: 'high',
        affectedCampaignIds: targetCampaigns.filter((c) => c.pageId === worstPage.pageId).map((c) => c.id),
      });

      draftActions.push({
        id: `draft-funnel-${worstPage.pageId}`,
        title: `Tối ưu kịch bản xin SĐT & tốc độ phản hồi trên ${pageDisplay}`,
        category: 'sales_funnel',
        priority: 'high',
        targetCampaignId: null,
        targetCampaignName: pageDisplay,
        observation: `Tỷ lệ ra SĐT đạt ${worstPage.phoneCaptureRate?.toFixed(1)}% (${worstPage.crmPhoneLeads}/${worstPage.messagingConversations} tin).`,
        diagnosis: 'Khách có nhắn tin từ quảng cáo nhưng bị rơi ở khâu tư vấn, làm đội Giá/SĐT lên cao.',
        proposedChange: 'Mở Tab Chăm sóc khách hàng để chuẩn hóa câu mở đầu 3 phút đầu, bổ sung câu hỏi phân loại nhu cầu và kiểm tra tỷ lệ tin chưa được phản hồi kịp.',
        expectedImpact: `Nâng tỷ lệ ra SĐT từ ${worstPage.phoneCaptureRate?.toFixed(1)}% lên >= ${config.kpi.targetPhoneCaptureRatePct}% sẽ giảm trực tiếp 20-35% Giá/SĐT mà không cần tốn thêm tiền Ads.`,
        learningPhaseRisk: 'none',
        rollbackNote: 'Chỉ điều chỉnh kịch bản tư vấn nội bộ, không tác động tới chiến dịch Meta.',
        executionMode: 'draft_only',
      });
    } else if (evaluatedFunnelPages.length > 0) {
      findings.push({
        layer: 'messenger_crm_funnel',
        layerLabel: LAYER_LABELS.messenger_crm_funnel,
        state: 'pass',
        title: 'Phễu chuyển đổi Tin nhắn -> SĐT đạt chuẩn',
        observation: `${evaluatedFunnelPages.length} Page đủ mẫu đánh giá đều đạt KPI ra SĐT (tỷ lệ toàn cục ${overview.blended.attributedPhoneCaptureRate !== undefined && overview.blended.attributedPhoneCaptureRate !== null ? overview.blended.attributedPhoneCaptureRate.toFixed(1) : (overview.blended.phoneCaptureRate ?? 0).toFixed(1)}%).`,
        diagnosis: 'Đội ngũ tư vấn đang chuyển hóa tin nhắn Ads sang SĐT ở mức chấp nhận được.',
        recommendation: 'Tiếp tục theo dõi tỷ lệ chuyển từ SĐT sang Cọc/Chốt đơn để hoàn thiện phễu.',
        confidence: 'medium',
        affectedCampaignIds: [],
      });
    } else if (overview.blended.messagingConversations > 0) {
      findings.push({
        layer: 'messenger_crm_funnel',
        layerLabel: LAYER_LABELS.messenger_crm_funnel,
        state: 'unknown',
        title: 'Chưa đủ mẫu theo từng Page để kết luận phễu Tin nhắn -> SĐT',
        observation: `Có ${overview.blended.messagingConversations} tin nhắn Ads nhưng chưa có Page nào đạt tối thiểu ${config.kpi.minMessagesSample} tin nhắn kèm tỷ lệ ra SĐT hợp lệ.`,
        diagnosis: 'Chưa đủ dữ liệu tách bạch theo từng Page nên hệ thống giữ trạng thái chưa xác định thay vì báo đạt ảo.',
        recommendation: 'Chờ tích lũy thêm hội thoại theo Page hoặc kiểm tra việc gắn Page cho chiến dịch trong mục Kênh & TKQC.',
        confidence: 'low',
        affectedCampaignIds: [],
      });
    }
  }

  // LAYER 4: Sales Profit, COD & POAS / ROAS (or Phone-First CIR 15% benchmark when POS not yet linked)
  const econ = accountSummary.economics;
  const cir = accountSummary.phoneCir;
  if (econ.dataCoverageStatus === 'missing_sales_data') {
    const cirNote = cir.requiredRevenueAtTargetCirVnd !== null
      ? `Theo mốc chi phí MKT ${cir.targetMarketingCostPct}%, mức chi hiện tại cần tối thiểu ${fmtVnd(cir.requiredRevenueAtTargetCirVnd)} doanh số${cir.capSource === 'cir_formula' ? ` (Trần Giá/SĐT: ${fmtVnd(cir.effectiveCostPerPhoneCapVnd)} từ AOV ${fmtVnd(cir.avgOrderValueVnd)} x chốt ${cir.phoneCloseRatePct}%)` : ''}.`
      : `Đã tính Break-Even ROAS hòa vốn ${econ.breakEvenRoas !== null ? `${econ.breakEvenRoas}x` : 'N/A'}.`;
    findings.push({
      layer: 'sales_profit_poas',
      layerLabel: LAYER_LABELS.sales_profit_poas,
      state: 'unknown',
      title: `Chưa có doanh số chốt thực từ POS (đang bám mốc MKT ${cir.targetMarketingCostPct}%)`,
      observation: `${cirNote}${cir.estimatedMarketingCostPct !== null ? ` % MKT ước tính từ SĐT hiện là ${cir.estimatedMarketingCostPct}% (chỉ mang tính ước lượng).` : ''}`,
      diagnosis: 'Chưa đồng bộ đơn hàng chốt/giao từ Pancake POS nên hệ thống ưu tiên đánh giá theo Tỷ lệ ra SĐT và Trần Giá/SĐT theo mốc chi phí Marketing mục tiêu.',
      recommendation: cir.capSource === 'cir_formula'
        ? 'Giữ Giá/SĐT dưới trần MKT mục tiêu, hoặc nhập thêm số đơn thực / kết nối Pancake POS trong mục "Mục tiêu 15% & Lịch" để mở khóa POAS toàn shop.'
        : 'Vào mục "Mục tiêu 15% & Lịch" nhập Giá trị đơn TB (AOV) và % chốt từ SĐT để tự tính Trần Giá/SĐT chuẩn xưởng.',
      confidence: 'high',
      affectedCampaignIds: [],
    });
  } else if (econ.orderSource === 'pancake_pos') {
    const blendedPoasVal = econ.blendedPoas;
    const isBlendedLosing = blendedPoasVal !== null && blendedPoasVal < 1.0;
    const isFilteredWholeShop = econ.mer === null && econ.netProfitAfterAdsVnd === null;
    const merLabel = econ.mer !== null ? `${econ.mer}x` : 'N/A';
    const netMerLabel = econ.blendedNetMer !== null ? `${econ.blendedNetMer}x` : 'N/A';
    const poasLabel = blendedPoasVal !== null ? `${blendedPoasVal}x` : 'N/A';
    const netProfitLabel = econ.netProfitAfterAdsVnd !== null
      ? fmtVnd(econ.netProfitAfterAdsVnd)
      : 'N/A (đang bật bộ lọc)';
    findings.push({
      layer: 'sales_profit_poas',
      layerLabel: LAYER_LABELS.sales_profit_poas,
      state: isBlendedLosing ? 'fail' : (econ.dataCoverageStatus === 'complete' ? 'pass' : 'unknown'),
      title: isBlendedLosing
        ? `Cảnh báo dòng tiền toàn shop (Pancake POS): Blended POAS = ${poasLabel} (< 1,0x)`
        : isFilteredWholeShop
          ? `Đơn toàn shop Pancake POS (${econ.confirmedOrdersUsed} xác nhận · Tạm ẩn MER/POAS do đang bật bộ lọc)`
          : `Hiệu quả toàn shop Pancake POS: MER = ${merLabel} · Blended POAS = ${poasLabel}`,
      observation: `Đơn xác nhận ${econ.confirmedOrdersUsed}, đã giao ${econ.deliveredOrdersUsed}; Doanh thu giao ${fmtVnd(econ.estimatedNetRevenueVnd ?? 0)}, Blended Net MER ${netMerLabel}, Lãi ròng toàn shop sau Ads ước tính ${netProfitLabel}.`,
      diagnosis: isFilteredWholeShop
        ? 'Số liệu Pancake POS là tổng đơn toàn shop nên tạm ẩn MER, Blended POAS và Lãi ròng khi đang lọc theo kênh, TKQC hoặc Page.'
        : 'Số liệu Pancake POS phản ánh tổng đơn toàn shop (gồm cả khách cũ/tự nhiên), chưa tách riêng đơn quy về từng chiến dịch Ads.',
      recommendation: isBlendedLosing
        ? 'Cắt ngay chi tiêu các chiến dịch có Giá/SĐT vượt trần và rà soát tỷ lệ hoàn COD + biên gộp SKU trước khi tăng ngân sách.'
        : isFilteredWholeShop
          ? 'Chuyển về Tất cả kênh, Tất cả TKQC và Tất cả Page để xem Blended MER, Blended POAS và Lãi ròng toàn shop chính xác.'
          : 'Dùng MER & Blended POAS toàn shop làm sàn an toàn dòng tiền, kết hợp Giá/SĐT từng Page/chiến dịch trước khi scale.',
      confidence: econ.dataCoverageStatus === 'complete' ? 'medium' : 'low',
      affectedCampaignIds: isBlendedLosing ? activeNotMetCamps.map((c) => c.id) : [],
    });
  } else if (econ.poas !== null && econ.poas < 1.0) {
    findings.push({
      layer: 'sales_profit_poas',
      layerLabel: LAYER_LABELS.sales_profit_poas,
      state: 'fail',
      title: `Cảnh báo lỗ dòng tiền: POAS = ${econ.poas}x (< 1,0x hòa vốn)`,
      observation: `Net ROAS đạt ${econ.netRoas}x so với Break-Even ROAS ${econ.breakEvenRoas}x; Lợi nhuận ròng sau Ads ước tính ${fmtVnd(econ.netProfitAfterAdsVnd ?? 0)}.`,
      diagnosis: 'Doanh thu thực sau khi trừ giá vốn, ship/COD, hoàn hàng và hoa hồng không đủ bù chi phí quảng cáo.',
      recommendation: 'Ưu tiên cắt phần chi tiêu ở các chiến dịch chưa đạt KPI, kiểm tra sản phẩm bị tỷ lệ hoàn cao và chỉ giữ lại SKU có biên gộp >= 40%.',
      confidence: 'high',
      affectedCampaignIds: activeNotMetCamps.map((c) => c.id),
    });
  } else if (econ.poas !== null && econ.poas >= config.kpi.targetPoas) {
    findings.push({
      layer: 'sales_profit_poas',
      layerLabel: LAYER_LABELS.sales_profit_poas,
      state: 'pass',
      title: `Lợi nhuận khỏe: POAS = ${econ.poas}x (đạt mục tiêu >= ${config.kpi.targetPoas}x)`,
      observation: `Net ROAS ${econ.netRoas}x (hòa vốn ${econ.breakEvenRoas}x), Lợi nhuận ròng sau Ads ước tính ${fmtVnd(econ.netProfitAfterAdsVnd ?? 0)}, True ROI ${econ.trueRoiPct}%.`,
      diagnosis: 'Chiến dịch đang sinh lời ròng tốt sau khi đã khấu trừ giá vốn và chi phí COD/hoàn hàng.',
      recommendation: 'Đủ điều kiện mở rộng ngân sách từng bước (+15-20% mỗi 48-72h) trên các chiến dịch có Tần suất < 2,2.',
      confidence: econ.dataCoverageStatus === 'complete' ? 'high' : 'medium',
      affectedCampaignIds: activeWinners.map((c) => c.id),
    });
  } else if (econ.poas !== null) {
    findings.push({
      layer: 'sales_profit_poas',
      layerLabel: LAYER_LABELS.sales_profit_poas,
      state: 'pass',
      title: `Đang có lãi nhẹ: POAS = ${econ.poas}x (vùng đệm 1,0x - ${config.kpi.targetPoas}x)`,
      observation: `Net ROAS ${econ.netRoas}x, Lợi nhuận ròng sau Ads ước tính ${fmtVnd(econ.netProfitAfterAdsVnd ?? 0)}.`,
      diagnosis: 'Đã vượt điểm hòa vốn nhưng biên an toàn chưa đủ dày để scale mạnh.',
      recommendation: 'Tối ưu tỷ lệ chốt đơn và giảm tỷ lệ hoàn COD để kéo POAS vượt mục tiêu trước khi tăng mạnh ngân sách.',
      confidence: 'medium',
      affectedCampaignIds: [],
    });
  }

  if (nonMetaTargetCampaigns.length > 0) {
    const ggCount = nonMetaTargetCampaigns.filter((c) => c.provider === 'youtube_ads').length;
    const ttCount = nonMetaTargetCampaigns.filter((c) => c.provider === 'tiktok_ads').length;
    const parts: string[] = [];
    if (ggCount > 0) parts.push(`${ggCount} chiến dịch Google/YouTube`);
    if (ttCount > 0) parts.push(`${ttCount} chiến dịch TikTok`);
    findings.push({
      layer: 'auction_targeting',
      layerLabel: 'Tách biệt đa kênh (Google/YouTube & TikTok)',
      state: 'unknown',
      title: `Đã tách riêng ${parts.join(' và ')} khỏi bộ luật Tin nhắn Facebook`,
      observation: `Không áp tiêu chí Giá/Tin nhắn hay Page đối soát Facebook lên ${parts.join(' và ')}.`,
      diagnosis: 'Mỗi nền tảng có phễu chuyển đổi và chỉ số cốt lõi riêng (Search Terms/QS/CPV/Hook).',
      recommendation: 'Chuyển sang tab Google & YouTube Ads hoặc TikTok Ads để xem bộ chẩn đoán 5 tầng đúng theo từng kênh.',
      confidence: 'high',
      affectedCampaignIds: nonMetaTargetCampaigns.map((c) => c.id),
    });
  }

  // Sort draft actions by severity: critical -> high -> medium
  const priorityOrder = { critical: 0, high: 1, medium: 2 } as const;
  draftActions.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority]);

  return {
    accountSummary,
    findings,
    draftActions,
    scopeLabel,
  };
}

/**
 * Builds a compact, Zero-PII structured prompt for LLM synthesis grounded strictly in
 * the deterministic calculations and SHA-256 pinned skills.
 */
export function buildAdsOptimizerLlmPrompt(input: {
  userPrompt: string;
  scopeLabel: string;
  overview: AdsOverviewPayload;
  selectedCampaigns: readonly UnifiedAdCampaign[];
  accountSummary: AdsAccountKpiSummary;
  findings: readonly AdsDiagnosticFinding[];
  draftActions: readonly AdsDraftActionCard[];
  skillsReferenceBlock: string;
}): { systemPrompt: string; userMessage: string } {
  const effectivePlatform = resolveEffectiveAdsPlatform(input.overview.platform, input.selectedCampaigns);
  const isNonMeta = effectivePlatform === 'youtube_ads' || effectivePlatform === 'tiktok_ads';

  const platformPromptLabel =
    effectivePlatform === 'youtube_ads'
      ? 'Google & YouTube Ads'
      : effectivePlatform === 'tiktok_ads'
        ? 'TikTok Ads'
        : effectivePlatform === 'facebook_ads'
          ? 'Facebook Ads'
          : 'Quảng cáo đa kênh (Facebook Ads, Google & YouTube Ads, TikTok Ads)';
  const rootCauseRule =
    effectivePlatform === 'youtube_ads'
      ? '2. Tách bạch rõ: Quan sát (số liệu thật) -> Chẩn đoán nguyên nhân gốc (Đo lường Conversion vs Search Terms/Hook 5s vs Vị trí hiển thị/Quality Score vs Trang đích PageSpeed vs Blended MER) -> Đề xuất hành động bản nháp (có cảnh báo rủi ro & cách hoàn tác). KHÔNG nhắc Facebook Page hay Tin nhắn Messenger.'
      : effectivePlatform === 'tiktok_ads'
        ? '2. Tách bạch rõ: Quan sát (số liệu thật) -> Chẩn đoán nguyên nhân gốc (Đo lường Pixel/Lead Form vs Hook 3s/Creative Fatigue vs CPM/Phân phối vs Blended MER) -> Đề xuất hành động bản nháp. KHÔNG nhắc Facebook Page hay Tin nhắn Messenger.'
        : '2. Tách bạch rõ: Quan sát (số liệu) -> Chẩn đoán nguyên nhân gốc (Ads vs Page/Sale vs Giá vốn/COD) -> Đề xuất hành động bản nháp (có cảnh báo Learning Phase & Rollback).';

  const systemPrompt = [
    `Bạn là Trợ lý Chuyên gia Tối ưu ${platformPromptLabel} (Izzi Marketing) hoạt động ở chế độ CHỈ ĐỌC / BẢN NHÁP (--draft).`,
    'QUY TẮC BẮT BUỘC:',
    '1. Chỉ sử dụng số liệu đã tính tất định trong ngữ cảnh cung cấp. Tuyệt đối KHÔNG tự bịa doanh thu, lợi nhuận, ROAS hay POAS khi dữ liệu thiếu.',
    rootCauseRule,
    '3. Cấm đề xuất xóa vĩnh viễn chiến dịch/nhóm QC/mẫu QC; chỉ đề xuất PAUSED, chỉnh ngân sách <=20% hoặc tạo bản nháp mới.',
    '4. Không đưa SĐT, email, địa chỉ, token hay dữ liệu cá nhân khách hàng vào câu trả lời. Trả lời tiếng Việt sắc nét, ngắn gọn dưới 320 từ, không dùng dấu gạch ngang dài em-dash.',
    '',
    '## SKILL THAM CHIẾU ĐÃ XÁC THỰC (SHA-256 PINNED, READ-ONLY)',
    input.skillsReferenceBlock || '(Không có skill bổ sung)',
  ].join('\n');

  const fx = resolveVndMultiplier(input.overview.reportingCurrency, input.overview.fxRates);
  const mult = fx.multiplier;
  const fmtSpendForPrompt = (amount: number): string => (
    mult !== null ? fmtVnd(amount * mult) : `${amount.toFixed(2)} ${fx.currency}`
  );

  // Closes H4 & Phase 1 v26: channel-native campaign payload carrying real v26 telemetry when present.
  const compactCampaigns = input.selectedCampaigns.slice(0, 8).map((c) => {
    if (c.provider !== 'facebook_ads') {
      return {
        provider: c.provider,
        channelType: c.provider === 'youtube_ads' ? resolveGoogleChannelType(c) : 'TIKTOK',
        ...(c.biddingStrategyType ? { biddingStrategy: c.biddingStrategyType } : {}),
        name: c.name.slice(0, 80),
        status: c.effectiveStatus,
        spend: fmtSpendForPrompt(c.spend),
        impressions: c.impressions,
        clicks: c.clicks,
        ctrPct: Number(c.ctr.toFixed(2)),
        cpc: c.cpc > 0 ? fmtSpendForPrompt(c.cpc) : null,
        cpm: c.cpm > 0 ? fmtSpendForPrompt(c.cpm) : null,
        ...(typeof c.conversions === 'number' && c.conversions > 0 ? { conversions: c.conversions } : {}),
        ...(c.costPerConversion !== undefined && c.costPerConversion !== null
          ? { cpa: fmtSpendForPrompt(c.costPerConversion) }
          : {}),
        ...(typeof c.videoTrueViewViews === 'number' && c.videoTrueViewViews > 0
          ? { videoTrueViewViews: c.videoTrueViewViews }
          : {}),
        ...(c.videoTrueViewViewRate !== undefined && c.videoTrueViewViewRate !== null
          ? { videoViewRatePct: c.videoTrueViewViewRate }
          : {}),
        ...(c.averageCpv !== undefined && c.averageCpv !== null
          ? { cpv: fmtSpendForPrompt(c.averageCpv) }
          : {}),
        ...(c.videoQuartileP25Rate !== undefined && c.videoQuartileP25Rate !== null
          ? { quartilesPct: [c.videoQuartileP25Rate, c.videoQuartileP50Rate ?? null, c.videoQuartileP75Rate ?? null, c.videoQuartileP100Rate ?? null] }
          : {}),
        ...(c.searchImpressionShare !== undefined && c.searchImpressionShare !== null
          ? {
              searchIS: c.searchImpressionShare,
              budgetLostIS: c.searchBudgetLostImpressionShare ?? null,
              rankLostIS: c.searchRankLostImpressionShare ?? null,
            }
          : {}),
        kpiStatus: input.accountSummary.evaluationsById[c.id]?.status ?? 'insufficient_data',
      };
    }
    return {
      provider: c.provider,
      name: c.name.slice(0, 80),
      status: c.effectiveStatus,
      spend: fmtSpendForPrompt(c.spend),
      msgs: c.messagingConversations,
      costPerMsg: c.costPerMessagingConversation !== null ? fmtSpendForPrompt(c.costPerMessagingConversation) : null,
      ctrPct: Number(c.ctr.toFixed(2)),
      freq: Number(c.frequency.toFixed(2)),
      pageMapped: Boolean(c.pageId),
      kpiStatus: input.accountSummary.evaluationsById[c.id]?.status ?? 'unknown',
    };
  });

  const econ = input.accountSummary.economics;
  const cir = input.accountSummary.phoneCir;
  const cirLine = [
    `Mốc chi phí MKT=${cir.targetMarketingCostPct}%`,
    `Trần Giá/SĐT=${fmtVnd(cir.effectiveCostPerPhoneCapVnd)} (${cir.capSource === 'cir_formula' ? `tính từ AOV ${fmtVnd(cir.avgOrderValueVnd)} x chốt ${cir.phoneCloseRatePct}% x ${cir.targetMarketingCostPct}%` : 'ngưỡng nhập tay'})`,
    `Doanh số cần mốc ${cir.targetMarketingCostPct}%=${cir.requiredRevenueAtTargetCirVnd !== null ? fmtVnd(cir.requiredRevenueAtTargetCirVnd) : 'N/A'}`,
    cir.estimatedMarketingCostPct !== null ? `% MKT ước tính từ SĐT=${cir.estimatedMarketingCostPct}% (ước tính, chưa phải doanh thu POS)` : '% MKT ước tính=chưa nhập tỷ lệ chốt SĐT',
  ].join(', ');

  const overviewSummaryLines = isNonMeta
    ? [
        `Tổng quan ${platformPromptLabel}: Chi tiêu=${fmtSpendForPrompt(input.overview.blended.spend)}, Hiển thị=${input.overview.blended.impressions.toLocaleString('vi-VN')}, Clicks=${input.overview.blended.clicks.toLocaleString('vi-VN')}, CTR=${input.overview.blended.ctr.toFixed(2)}%, CPC=${input.overview.blended.cpc > 0 ? fmtSpendForPrompt(input.overview.blended.cpc) : 'N/A'}, CPM=${input.overview.blended.cpm > 0 ? fmtSpendForPrompt(input.overview.blended.cpm) : 'N/A'}, Độ phủ data=${input.accountSummary.dataCoveragePct}%`,
        `Mốc chi phí MKT=${cir.targetMarketingCostPct}%, Doanh số cần mốc ${cir.targetMarketingCostPct}%=${cir.requiredRevenueAtTargetCirVnd !== null ? fmtVnd(cir.requiredRevenueAtTargetCirVnd) : 'N/A'}`,
      ]
    : [
        `Tổng quan: Chi tiêu=${fmtSpendForPrompt(input.overview.blended.spend)}, Tin=${input.overview.blended.messagingConversations}, SĐT đối soát=${input.accountSummary.attributedLeads}, Tỷ lệ ra SĐT=${cir.actualPhoneCaptureRatePct !== null ? `${cir.actualPhoneCaptureRatePct}%` : 'N/A'}, Giá/SĐT=${cir.actualCostPerPhoneVnd !== null ? fmtVnd(cir.actualCostPerPhoneVnd) : 'N/A'}, SĐT chưa gắn Ads=${input.accountSummary.unattributedLeads}, Độ phủ data=${input.accountSummary.dataCoveragePct}%`,
        `KPI SĐT & Mốc MKT: ${cirLine}`,
      ];

  const userMessage = [
    `Yêu cầu của khách hàng: ${input.userPrompt.trim().slice(0, 600)}`,
    `Phạm vi: ${input.scopeLabel} | Cửa sổ: ${input.overview.datePreset} | Tiền tệ báo cáo: ${fx.currency}`,
    ...overviewSummaryLines,
    econ.orderSource === 'pancake_pos'
      ? `Tài chính toàn shop Pancake POS (Blended, chưa tách đơn Ads): MER=${econ.mer ?? 'N/A'}x, Blended Net MER=${econ.blendedNetMer ?? 'N/A'}x, Blended POAS=${econ.blendedPoas ?? 'N/A'}x, Lãi ròng toàn shop sau Ads=${econ.netProfitAfterAdsVnd !== null ? fmtVnd(econ.netProfitAfterAdsVnd) : 'N/A'} (${econ.dataCoverageStatus})`
      : `Tài chính POS (nếu có): Break-Even ROAS=${econ.breakEvenRoas ?? 'N/A'}x, Net ROAS=${econ.netRoas ?? 'N/A'}x, POAS=${econ.poas ?? 'N/A'}x, Lãi ròng=${econ.netProfitAfterAdsVnd !== null ? fmtVnd(econ.netProfitAfterAdsVnd) : 'Chưa đủ dữ liệu'}`,
    `Chiến dịch trọng tâm (JSON): ${JSON.stringify(compactCampaigns)}`,
    `Phát hiện tất định 5 tầng: ${input.findings.map((f) => `[${f.state}] ${f.title}: ${f.diagnosis}`).join(' | ')}`,
    `Bản nháp hành động gợi ý sẵn: ${input.draftActions.map((a) => `[${a.priority}] ${a.title}`).join(' | ')}`,
    '',
    'Hãy tổng hợp câu trả lời trực tiếp cho yêu cầu của khách hàng: (1) Kết luận nhanh, (2) Lý giải sâu nguyên nhân cốt lõi theo dữ liệu thật, (3) Thứ tự 2-3 việc cần làm ngay (kèm 3 gợi ý Hook nếu khách hỏi về Creative/Video).',
  ].join('\n');

  return { systemPrompt, userMessage };
}

// ---------------------------------------------------------------------------
// Phase 2: Pure Background AI Watchdog Schedule Evaluators (Zero I/O)
// ---------------------------------------------------------------------------

export const ADS_WATCH_SCHEDULE_IDS: readonly AdsScheduleTemplateId[] = [
  'ads-pacing-stoploss-3h',
  'ads-morning-brief-daily',
  'ads-weekly-poas-creative',
];

const SCHEDULE_HOUR_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function getDefaultAdsWatchScheduleRules(): AdsWatchScheduleRule[] {
  return [
    {
      id: 'ads-pacing-stoploss-3h',
      enabled: false,
      hoursLocal: ['10:00', '15:00', '21:00'],
      weekdays: [],
      includeAiSummary: false,
      lastRunAt: null,
      lastSlotKey: null,
    },
    {
      id: 'ads-morning-brief-daily',
      enabled: false,
      hoursLocal: ['08:30'],
      weekdays: [],
      includeAiSummary: true,
      lastRunAt: null,
      lastSlotKey: null,
    },
    {
      id: 'ads-weekly-poas-creative',
      enabled: false,
      hoursLocal: ['09:00'],
      weekdays: [1], // Monday
      includeAiSummary: true,
      lastRunAt: null,
      lastSlotKey: null,
    },
  ];
}

export function validateAdsWatchSaveScheduleInput(raw: unknown): AdsWatchSaveScheduleInput | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.id !== 'string' || !(ADS_WATCH_SCHEDULE_IDS as readonly string[]).includes(raw.id)) {
    return null;
  }
  if (typeof raw.enabled !== 'boolean') return null;
  if (raw.includeAiSummary !== undefined && typeof raw.includeAiSummary !== 'boolean') return null;
  return {
    id: raw.id as AdsScheduleTemplateId,
    enabled: raw.enabled,
    ...(raw.includeAiSummary !== undefined ? { includeAiSummary: raw.includeAiSummary } : {}),
  };
}

export function normalizeAdsWatchSchedulerSnapshot(raw: unknown): AdsWatchSchedulerSnapshot {
  const defaults = getDefaultAdsWatchScheduleRules();
  const byId = new Map<AdsScheduleTemplateId, AdsWatchScheduleRule>(defaults.map((r) => [r.id, { ...r }]));
  const recentRuns: AdsWatchRunRecord[] = [];

  if (isPlainRecord(raw)) {
    if (Array.isArray(raw.rules)) {
      for (const item of raw.rules) {
        if (!isPlainRecord(item) || typeof item.id !== 'string') continue;
        const base = byId.get(item.id as AdsScheduleTemplateId);
        if (!base) continue;
        const hours = Array.isArray(item.hoursLocal)
          ? item.hoursLocal.filter((h): h is string => typeof h === 'string' && SCHEDULE_HOUR_PATTERN.test(h)).slice(0, 6)
          : [];
        const weekdays = Array.isArray(item.weekdays)
          ? item.weekdays.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6).slice(0, 7)
          : base.weekdays;
        byId.set(base.id, {
          ...base,
          enabled: typeof item.enabled === 'boolean' ? item.enabled : base.enabled,
          hoursLocal: hours.length > 0 ? hours : base.hoursLocal,
          weekdays,
          includeAiSummary: typeof item.includeAiSummary === 'boolean' ? item.includeAiSummary : base.includeAiSummary,
          lastRunAt: typeof item.lastRunAt === 'string' && item.lastRunAt.length <= 64 ? item.lastRunAt : null,
          lastSlotKey: typeof item.lastSlotKey === 'string' && item.lastSlotKey.length <= 32 ? item.lastSlotKey : null,
          lastAlertSignature: typeof item.lastAlertSignature === 'string' && item.lastAlertSignature.length <= 256
            ? item.lastAlertSignature
            : null,
        });
      }
    }
    if (Array.isArray(raw.recentRuns)) {
      for (const item of raw.recentRuns.slice(0, 12)) {
        if (!isPlainRecord(item)) continue;
        if (
          typeof item.id !== 'string'
          || typeof item.scheduleId !== 'string'
          || !(ADS_WATCH_SCHEDULE_IDS as readonly string[]).includes(item.scheduleId)
          || typeof item.ranAt !== 'string'
          || (item.status !== 'ok' && item.status !== 'alert' && item.status !== 'error')
        ) continue;
        recentRuns.push({
          id: item.id.slice(0, 64),
          scheduleId: item.scheduleId as AdsScheduleTemplateId,
          scheduleName: typeof item.scheduleName === 'string' ? item.scheduleName.slice(0, 120) : item.scheduleId,
          trigger: item.trigger === 'manual' ? 'manual' : 'scheduled',
          ranAt: item.ranAt.slice(0, 64),
          datePreset: typeof item.datePreset === 'string' && (ADS_DATE_PRESETS as readonly string[]).includes(item.datePreset)
            ? (item.datePreset as AdsDatePreset)
            : 'last_7d',
          status: item.status,
          redCampaignsCount: typeof item.redCampaignsCount === 'number' && Number.isFinite(item.redCampaignsCount)
            ? Math.max(0, Math.round(item.redCampaignsCount))
            : 0,
          draftActionsCount: typeof item.draftActionsCount === 'number' && Number.isFinite(item.draftActionsCount)
            ? Math.max(0, Math.round(item.draftActionsCount))
            : 0,
          spendVnd: typeof item.spendVnd === 'number' && Number.isFinite(item.spendVnd) ? Math.max(0, Math.round(item.spendVnd)) : 0,
          phoneLeads: typeof item.phoneLeads === 'number' && Number.isFinite(item.phoneLeads) ? Math.max(0, Math.round(item.phoneLeads)) : 0,
          costPerPhoneVnd: typeof item.costPerPhoneVnd === 'number' && Number.isFinite(item.costPerPhoneVnd)
            ? Math.max(0, Math.round(item.costPerPhoneVnd))
            : null,
          headline: typeof item.headline === 'string' ? item.headline.slice(0, 220) : '',
          topAlerts: Array.isArray(item.topAlerts)
            ? item.topAlerts.filter((a): a is string => typeof a === 'string').map((a) => a.slice(0, 180)).slice(0, 4)
            : [],
          errorMessage: typeof item.errorMessage === 'string' ? item.errorMessage.slice(0, 200) : null,
        });
      }
    }
  }

  const latestBySchedule = new Map<AdsScheduleTemplateId, AdsWatchRunRecord>();
  for (const run of recentRuns) {
    if (!latestBySchedule.has(run.scheduleId)) latestBySchedule.set(run.scheduleId, run);
  }
  const activeAlertCount = Array.from(latestBySchedule.values()).filter((r) => r.status === 'alert').length;

  return {
    rules: defaults.map((d) => byId.get(d.id)!),
    recentRuns,
    activeAlertCount,
  };
}

function localDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Pure deterministic due-slot check for an enabled Ads Watchdog schedule rule.
 * Returns `{ slotKey, scheduledHour }` when the current local time is within `[slot, slot + graceMinutes]`
 * and `slotKey !== rule.lastSlotKey`, ensuring idempotent at-most-once execution per slot.
 */
export function computeDueAdsScheduleSlot(
  rule: AdsWatchScheduleRule,
  now: Date,
  graceMinutes = 20,
): { slotKey: string; scheduledHour: string } | null {
  if (!rule.enabled) return null;
  if (rule.weekdays.length > 0 && !rule.weekdays.includes(now.getDay())) return null;

  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const todayKey = localDateKey(now);

  // Evaluate slots in chronological order and pick the latest due slot within the grace window.
  const sortedHours = [...rule.hoursLocal].sort();
  let matched: { slotKey: string; scheduledHour: string } | null = null;
  for (const hhmm of sortedHours) {
    const m = SCHEDULE_HOUR_PATTERN.exec(hhmm);
    if (!m) continue;
    const slotMinutes = Number(m[1]) * 60 + Number(m[2]);
    const diff = nowMinutes - slotMinutes;
    if (diff >= 0 && diff <= graceMinutes) {
      const slotKey = `${todayKey}@${hhmm}`;
      if (slotKey !== rule.lastSlotKey) {
        matched = { slotKey, scheduledHour: hhmm };
      }
    }
  }
  return matched;
}

const WEEKDAY_LABELS_VI = ['CN', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'] as const;

export function formatNextAdsScheduleRun(rule: AdsWatchScheduleRule, now: Date): string {
  if (!rule.enabled) return 'Đang tắt';
  const sortedHours = [...rule.hoursLocal].filter((h) => SCHEDULE_HOUR_PATTERN.test(h)).sort();
  if (sortedHours.length === 0) return 'Chưa cấu hình giờ';

  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  for (let dayOffset = 0; dayOffset <= 7; dayOffset += 1) {
    const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset);
    if (rule.weekdays.length > 0 && !rule.weekdays.includes(candidate.getDay())) continue;
    const candidateKey = localDateKey(candidate);
    for (const hhmm of sortedHours) {
      const m = SCHEDULE_HOUR_PATTERN.exec(hhmm)!;
      const slotMinutes = Number(m[1]) * 60 + Number(m[2]);
      if (dayOffset === 0 && slotMinutes <= nowMinutes) continue;
      if (`${candidateKey}@${hhmm}` === rule.lastSlotKey) continue;
      if (dayOffset === 0) return `Hôm nay ${hhmm}`;
      if (dayOffset === 1) return `Ngày mai ${hhmm}`;
      return `${WEEKDAY_LABELS_VI[candidate.getDay()]} ${hhmm}`;
    }
  }
  return sortedHours[0];
}
