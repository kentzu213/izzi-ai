/**
 * Pure, deterministic Multi-Platform Ads Optimization Engine (Meta, Google/YouTube & TikTok).
 *
 * Runs identically in Renderer and Main without Node crypto or network I/O:
 * - Unit Economics & Profit Calculator (Break-Even ROAS, Gross/Net ROAS, MER, Contribution Margin, POAS, True ROI)
 * - Provider- & Objective-Aware 3-Tier KPI Evaluation (not_met / met / good) + 4th honest state (insufficient_data)
 * - 5-Layer Root-Cause Diagnostic Tree (Tracking -> Creative -> Auction/Targeting -> Messenger/CRM -> Sales/Profit)
 * - Non-destructive Draft Action Cards (--draft default, forbids permanent delete, includes Learning Phase risk & rollback)
 * - 3 Built-in Monitoring Schedule Evaluators (R5.1 declarative templates wired to AdsWatchdogService)
 *
 * @module shared/marketing-ads-optimizer
 */
import {
  ADS_DATE_PRESETS,
  ADS_DATE_PRESET_LABELS,
  quantizeAdsBudgetAmount,
  type AdsCampaignMutationAction,
  type AdsDatePreset,
  type AdsOverviewPayload,
  type AdsPageBreakdown,
  type AdsProvider,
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
  overview: Pick<AdsOverviewPayload, 'blended' | 'pages' | 'reportingCurrency' | 'fxRates'>,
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

  let overallStatus: AdsKpiStatus;
  if (
    spendVnd === null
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

  // Honest coverage score (0-100): checks 4 data pillars (Spend, Facebook Page mapping, CRM attribution, Sales/POS profit).
  // Google & TikTok campaigns do not have Facebook Pages, so never penalize them as unmapped (F6).
  let coveragePoints = 0;
  const hasAnySpending = overview.campaigns.some((c) => c.spend > 0);
  if (hasAnySpending) coveragePoints += 25;
  const fbSpendingCamps = overview.campaigns.filter((c) => c.provider === 'facebook_ads' && c.spend > 0);
  if (fbSpendingCamps.length > 0) {
    const mappedSpending = fbSpendingCamps.filter((c) => c.pageId !== null).length;
    coveragePoints += Math.round((mappedSpending / fbSpendingCamps.length) * 25);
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

/**
 * 5-Layer Deterministic Root-Cause Diagnostic Tree + Non-Destructive Draft Action Cards.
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
    : overview.campaigns.filter((c) => c.spend > 0 || c.messagingConversations > 0 || c.effectiveStatus.toUpperCase() === 'ACTIVE');

  const scopeLabel = selectedSet.size > 0 && targetCampaigns.length === 0
    ? 'Không có chiến dịch khớp lựa chọn hiện tại'
    : selectedSet.size === 1 && targetCampaigns[0]
      ? `Chiến dịch: ${targetCampaigns[0].name}`
      : selectedSet.size > 1
        ? `${targetCampaigns.length} chiến dịch đã chọn`
        : `Toàn bộ chiến dịch phát sinh (${targetCampaigns.length} CD)`;

  const findings: AdsDiagnosticFinding[] = [];
  const draftActions: AdsDraftActionCard[] = [];

  // LAYER 0: Tracking & CRM/Pancake Attribution (only Facebook campaigns map to Facebook Pages - F6)
  const unmappedCamps = targetCampaigns.filter((c) => c.provider === 'facebook_ads' && c.spend > 0 && !c.pageId);
  const unnamedPages = overview.pages.filter((p) => !p.pageName && (p.spend > 0 || p.crmPhoneLeads > 0));
  const hasHighUnattributed =
    accountSummary.unattributedRatioPct !== null && accountSummary.unattributedRatioPct >= HIGH_UNATTRIBUTED_THRESHOLD_PCT;
  const missingSales = accountSummary.economics.dataCoverageStatus === 'missing_sales_data';

  if (unmappedCamps.length > 0 || hasHighUnattributed || missingSales || unnamedPages.length > 0) {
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

  // LAYER 1: Creative & Attention (Fatigue + High-CTR Paradox)
  const fatigueCamps = targetCampaigns.filter(
    (c) => c.impressions >= config.kpi.minImpressionsSample && c.frequency >= config.kpi.maxFrequencyDanger,
  );
  const highCtrHighCostCamps = vndMult !== null
    ? targetCampaigns.filter(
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
    findings.push({
      layer: 'creative_attention',
      layerLabel: LAYER_LABELS.creative_attention,
      state: targetCampaigns.length > 0 ? 'pass' : 'unknown',
      title: targetCampaigns.length > 0 ? 'Chưa ghi nhận dấu hiệu mỏi Creative rõ rệt' : 'Chưa có dữ liệu Creative',
      observation: targetCampaigns.length > 0
        ? `Tần suất cao nhất trong nhóm đang xét là ${Math.max(...targetCampaigns.map((c) => c.frequency), 0).toFixed(2)} (dưới ngưỡng ${config.kpi.maxFrequencyDanger.toFixed(1)}).`
        : 'Không có chiến dịch phát sinh hiển thị trong khoảng thời gian đã chọn.',
      diagnosis: 'Độ phủ đối tượng còn dư địa khai thác, chưa cần thay gấp toàn bộ creative.',
      recommendation: 'Tiếp tục theo dõi tần suất theo ngày và chuẩn bị sẵn 1-2 hook dự phòng trước khi tăng ngân sách.',
      confidence: 'medium',
      affectedCampaignIds: [],
    });
  }

  // LAYER 2: Auction, Targeting, Budget & Paused Winners
  const poasIsUnprofitable =
    (accountSummary.economics.poas !== null && accountSummary.economics.poas < 1.0)
    || (accountSummary.economics.blendedPoas !== null && accountSummary.economics.blendedPoas < 1.0);
  // M2: Only allow executable budget-cut / pause proposals for campaigns with an actual
  // Cost-per-Message red flag — NEVER escalate to pause/cut solely on frequency or page-level soft signals.
  const activeNotMetCamps = targetCampaigns.filter(
    (c) =>
      c.effectiveStatus.toUpperCase() === 'ACTIVE'
      && isMessagingOptimizedCampaign(c)
      && accountSummary.evaluationsById[c.id]?.status === 'not_met'
      && accountSummary.evaluationsById[c.id]?.costPerMessageRedFlag === true
      && !highCtrHighCostCamps.some((h) => h.id === c.id),
  );
  const pausedPool = selectedSet.size > 0 ? targetCampaigns : overview.campaigns;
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
  const activeWinners = targetCampaigns.filter(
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
    const weakFunnelPages = overview.pages.filter(
      (p) =>
        p.messagingConversations >= config.kpi.minMessagesSample
        && p.phoneCaptureRate !== null
        && p.phoneCaptureRate < config.kpi.targetPhoneCaptureRatePct,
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
    } else if (overview.blended.messagingConversations > 0) {
      findings.push({
        layer: 'messenger_crm_funnel',
        layerLabel: LAYER_LABELS.messenger_crm_funnel,
        state: 'pass',
        title: 'Phễu chuyển đổi Tin nhắn -> SĐT đạt chuẩn',
        observation: `Tỷ lệ ra SĐT toàn cục đạt ${overview.blended.attributedPhoneCaptureRate !== undefined && overview.blended.attributedPhoneCaptureRate !== null ? overview.blended.attributedPhoneCaptureRate.toFixed(1) : (overview.blended.phoneCaptureRate ?? 0).toFixed(1)}%.`,
        diagnosis: 'Đội ngũ tư vấn đang chuyển hóa tin nhắn Ads sang SĐT ở mức chấp nhận được.',
        recommendation: 'Tiếp tục theo dõi tỷ lệ chuyển từ SĐT sang Cọc/Chốt đơn để hoàn thiện phễu.',
        confidence: 'medium',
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
  const platformPromptLabel =
    input.overview.platform === 'youtube_ads'
      ? 'Google & YouTube Ads'
      : input.overview.platform === 'tiktok_ads'
        ? 'TikTok Ads'
        : input.overview.platform === 'facebook_ads'
          ? 'Facebook Ads'
          : 'Quảng cáo đa kênh (Facebook Ads, Google & YouTube Ads, TikTok Ads)';
  const systemPrompt = [
    `Bạn là Trợ lý Chuyên gia Tối ưu ${platformPromptLabel} (Izzi Marketing) hoạt động ở chế độ CHỈ ĐỌC / BẢN NHÁP (--draft).`,
    'QUY TẮC BẮT BUỘC:',
    '1. Chỉ sử dụng số liệu đã tính tất định trong ngữ cảnh cung cấp. Tuyệt đối KHÔNG tự bịa doanh thu, lợi nhuận, ROAS hay POAS khi dữ liệu thiếu.',
    '2. Tách bạch rõ: Quan sát (số liệu) -> Chẩn đoán nguyên nhân gốc (Ads vs Page/Sale vs Giá vốn/COD) -> Đề xuất hành động bản nháp (có cảnh báo Learning Phase & Rollback).',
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

  const compactCampaigns = input.selectedCampaigns.slice(0, 8).map((c) => ({
    name: c.name.slice(0, 80),
    status: c.effectiveStatus,
    spend: fmtSpendForPrompt(c.spend),
    msgs: c.messagingConversations,
    costPerMsg: c.costPerMessagingConversation !== null ? fmtSpendForPrompt(c.costPerMessagingConversation) : null,
    ctrPct: Number(c.ctr.toFixed(2)),
    freq: Number(c.frequency.toFixed(2)),
    pageMapped: Boolean(c.pageId),
    kpiStatus: input.accountSummary.evaluationsById[c.id]?.status ?? 'unknown',
  }));

  const econ = input.accountSummary.economics;
  const cir = input.accountSummary.phoneCir;
  const cirLine = [
    `Mốc chi phí MKT=${cir.targetMarketingCostPct}%`,
    `Trần Giá/SĐT=${fmtVnd(cir.effectiveCostPerPhoneCapVnd)} (${cir.capSource === 'cir_formula' ? `tính từ AOV ${fmtVnd(cir.avgOrderValueVnd)} x chốt ${cir.phoneCloseRatePct}% x ${cir.targetMarketingCostPct}%` : 'ngưỡng nhập tay'})`,
    `Doanh số cần mốc ${cir.targetMarketingCostPct}%=${cir.requiredRevenueAtTargetCirVnd !== null ? fmtVnd(cir.requiredRevenueAtTargetCirVnd) : 'N/A'}`,
    cir.estimatedMarketingCostPct !== null ? `% MKT ước tính từ SĐT=${cir.estimatedMarketingCostPct}% (ước tính, chưa phải doanh thu POS)` : '% MKT ước tính=chưa nhập tỷ lệ chốt SĐT',
  ].join(', ');
  const userMessage = [
    `Yêu cầu của khách hàng: ${input.userPrompt.trim().slice(0, 600)}`,
    `Phạm vi: ${input.scopeLabel} | Cửa sổ: ${input.overview.datePreset} | Tiền tệ báo cáo: ${fx.currency}`,
    `Tổng quan: Chi tiêu=${fmtSpendForPrompt(input.overview.blended.spend)}, Tin=${input.overview.blended.messagingConversations}, SĐT đối soát=${input.accountSummary.attributedLeads}, Tỷ lệ ra SĐT=${cir.actualPhoneCaptureRatePct !== null ? `${cir.actualPhoneCaptureRatePct}%` : 'N/A'}, Giá/SĐT=${cir.actualCostPerPhoneVnd !== null ? fmtVnd(cir.actualCostPerPhoneVnd) : 'N/A'}, SĐT chưa gắn Ads=${input.accountSummary.unattributedLeads}, Độ phủ data=${input.accountSummary.dataCoveragePct}%`,
    `KPI SĐT & Mốc MKT: ${cirLine}`,
    econ.orderSource === 'pancake_pos'
      ? `Tài chính toàn shop Pancake POS (Blended, chưa tách đơn Ads): MER=${econ.mer ?? 'N/A'}x, Blended Net MER=${econ.blendedNetMer ?? 'N/A'}x, Blended POAS=${econ.blendedPoas ?? 'N/A'}x, Lãi ròng toàn shop sau Ads=${econ.netProfitAfterAdsVnd !== null ? fmtVnd(econ.netProfitAfterAdsVnd) : 'N/A'} (${econ.dataCoverageStatus})`
      : `Tài chính POS (nếu có): Break-Even ROAS=${econ.breakEvenRoas ?? 'N/A'}x, Net ROAS=${econ.netRoas ?? 'N/A'}x, POAS=${econ.poas ?? 'N/A'}x, Lãi ròng=${econ.netProfitAfterAdsVnd !== null ? fmtVnd(econ.netProfitAfterAdsVnd) : 'Chưa đủ dữ liệu'}`,
    `Chiến dịch trọng tâm (JSON): ${JSON.stringify(compactCampaigns)}`,
    `Phát hiện tất định 5 tầng: ${input.findings.map((f) => `[${f.state}] ${f.title}: ${f.diagnosis}`).join(' | ')}`,
    `Bản nháp hành động gợi ý sẵn: ${input.draftActions.map((a) => `[${a.priority}] ${a.title}`).join(' | ')}`,
    '',
    'Hãy tổng hợp câu trả lời trực tiếp cho yêu cầu của khách hàng: (1) Kết luận nhanh, (2) Lý giải sâu nguyên nhân cốt lõi theo dữ liệu thật, (3) Thứ tự 2-3 việc cần làm ngay (kèm 3 gợi ý Hook nếu khách hỏi về Creative/Fatigue).',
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
