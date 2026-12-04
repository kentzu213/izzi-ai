import { useMemo, useState } from 'react';
import {
  ADS_KPI_STATUS_META,
  diagnoseAdsSnapshot,
  filterAdsSkillSummariesForChannel,
  getAdsChannelProfileMeta,
  getAdsOneClickPromptsForChannel,
  type AdsCampaignMutationProposal,
  type AdsDraftActionCard,
  type AdsOptimizationAnalysisResult,
  type AdsOptimizerSkillSummary,
  type AdsWatchSchedulerSnapshot,
  type AdsWorkspaceOptimizerConfig,
} from '../../shared/marketing-ads-optimizer';
import {
  ADS_DATE_PRESET_LABELS,
  GOOGLE_ADS_CHANNEL_TYPE_LABELS,
  isGoogleAdsMutationLocked,
  isYouTubeVideoCampaign,
  resolveGoogleChannelType,
  type AdsCampaignActionAuditEntry,
  type AdsCampaignMutationAction,
  type AdsOverviewPayload,
  type AdsProvider,
  type GoogleAdsSubView,
  type UnifiedAdCampaign,
  type UnifiedChannelRollup,
} from '../../shared/marketing-ads-types';
import {
  CloseIcon,
  CostIcon,
  SettingsIcon,
  SparkIcon,
  StatusIcon,
  TrendUpIcon,
} from '../components/AppIcons';
import { AdsDailyTrendChart, type AdsDailyTrendChartMode } from './AdsDailyTrendChart';

export interface AdsAiCommandViewProps {
  overview: AdsOverviewPayload | null;
  config: AdsWorkspaceOptimizerConfig;
  watchSnapshot?: AdsWatchSchedulerSnapshot | null;
  platform: AdsProvider | 'all';
  googleSubView?: GoogleAdsSubView;
  /** True when `overview.daily` already reflects the exact Google sub-view split from `dailyByChannelType`. */
  hasExactDailySplit?: boolean;
  vndMultiplier: number | null;
  reportingCurrency: string;
  canAnalyze: boolean;
  canManage?: boolean;
  canMutateByProvider?: Partial<Record<AdsProvider, boolean>>;
  recentAudits?: AdsCampaignActionAuditEntry[];
  connectingProvider?: AdsProvider | null;
  skills: AdsOptimizerSkillSummary[];
  analyzingAi: boolean;
  analysisResult: AdsOptimizationAnalysisResult | null;
  analysisError: string | null;
  savingLessonId: string | null;
  savedLessonIds: ReadonlySet<string>;
  formatCurrency: (amount: number, currency: string) => string;
  formatMetricCost: (amount: number | null, currency: string) => string;
  formatCompactCurrency?: (amount: number, currency: string) => string;
  onSelectPlatform: (next: AdsProvider | 'all') => void;
  onConnectProvider?: (provider: AdsProvider) => void;
  onRunInlinePrompt: (prompt: string) => Promise<boolean>;
  onOpenDrawerForCampaigns: (campaignIds: string[]) => void;
  onOpenDrawerFullAnalysis: () => void;
  onSaveLesson: (card: AdsDraftActionCard) => Promise<void>;
  onExecuteProposal?: (proposal: AdsCampaignMutationProposal) => void;
  onQuickCampaignAction?: (campaign: UnifiedAdCampaign, action: AdsCampaignMutationAction) => void;
  onUndoAudit?: (audit: AdsCampaignActionAuditEntry) => void;
  onGoToGoals: () => void;
  onGoToCampaigns: (filter?: 'all' | 'kpi_not_met' | 'unmapped') => void;
  onClearAnalysis: () => void;
}

const CHANNEL_DISPLAY_LABEL: Readonly<Record<AdsProvider, string>> = {
  facebook_ads: 'Facebook Ads',
  youtube_ads: 'Google & YouTube Ads',
  tiktok_ads: 'TikTok Ads',
};

const CHANNEL_SHORT_LABEL: Readonly<Record<AdsProvider, string>> = {
  facebook_ads: 'Meta',
  youtube_ads: 'Google/YT',
  tiktok_ads: 'TikTok',
};

function defaultCompactCurrency(amount: number, currency = 'VND'): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  if (currency.toUpperCase() === 'VND') {
    if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(1).replace('.', ',')}M`;
    if (safe >= 1_000) return `${Math.round(safe / 1_000)}K`;
    return `${Math.round(safe)}`;
  }
  return `${safe.toFixed(0)} ${currency.toUpperCase()}`;
}

function describeChannelPrimarySignal(
  ch: UnifiedChannelRollup,
  reportingCurrency: string,
  formatMetricCost: (amount: number | null, currency: string) => string,
): string {
  if (ch.status !== 'connected') {
    if (ch.provider === 'youtube_ads') return 'Clicks · CPC · Search / YouTube';
    if (ch.provider === 'tiktok_ads') return 'Hook 3s · CPM · Lead Form';
    return 'Chưa kết nối';
  }
  if (ch.provider === 'facebook_ads') {
    return `${ch.messagingConversations.toLocaleString('vi-VN')} tin · ${formatMetricCost(ch.costPerMessagingConversation, reportingCurrency)}/tin`;
  }
  if (ch.provider === 'youtube_ads') {
    return `${ch.clicks.toLocaleString('vi-VN')} click · CPC ${formatMetricCost(ch.cpc > 0 ? ch.cpc : null, reportingCurrency)}`;
  }
  return `${ch.clicks.toLocaleString('vi-VN')} click · CPM ${formatMetricCost(ch.cpm > 0 ? ch.cpm : null, reportingCurrency)}`;
}

type InboxTab = 'active' | 'saved' | 'dismissed';

const PRIORITY_META: Readonly<Record<AdsDraftActionCard['priority'], { label: string; tone: string }>> = {
  critical: { label: 'Khẩn', tone: 'danger' },
  high: { label: 'Ưu tiên', tone: 'warn' },
  medium: { label: 'Cơ hội', tone: 'good' },
};

export function isSpendingCampaign(campaign: UnifiedAdCampaign): boolean {
  return (
    campaign.spend > 0
    || campaign.messagingConversations > 0
    || campaign.clicks > 0
    || campaign.impressions > 0
  );
}

export function formatChannelSharePct(spend: number, totalSpend: number): string {
  if (totalSpend <= 0 || spend <= 0) return '0%';
  const exact = (spend / totalSpend) * 100;
  return exact < 1 ? '<1%' : `${Math.round(exact)}%`;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(100, Math.max(4, Math.round(value)));
}

interface GoogleV26Summary {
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

function weightedOptionalRate(
  campaigns: readonly UnifiedAdCampaign[],
  getter: (c: UnifiedAdCampaign) => number | null | undefined,
): number | null {
  let num = 0;
  let den = 0;
  for (const camp of campaigns) {
    const val = getter(camp);
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    const weight = camp.impressions > 0 ? camp.impressions : (camp.spend > 0 ? camp.spend : 1);
    num += val * weight;
    den += weight;
  }
  return den > 0 ? Number((num / den).toFixed(1)) : null;
}

function computeGoogleV26Summary(campaigns: readonly UnifiedAdCampaign[]): GoogleV26Summary {
  let totalSpend = 0;
  let totalConversions = 0;
  let totalConversionsValue = 0;
  let videoSpend = 0;
  let videoImpressions = 0;
  let totalVideoViews = 0;
  const videoCampaigns: UnifiedAdCampaign[] = [];
  const searchCampaigns: UnifiedAdCampaign[] = [];

  for (const camp of campaigns) {
    totalSpend += camp.spend;
    totalConversions += camp.conversions ?? 0;
    totalConversionsValue += camp.conversionsValue ?? 0;
    const channelType = resolveGoogleChannelType(camp);
    if (channelType === 'VIDEO' || (camp.videoTrueViewViews ?? 0) > 0) {
      videoCampaigns.push(camp);
      videoSpend += camp.spend;
      videoImpressions += camp.impressions;
      totalVideoViews += camp.videoTrueViewViews ?? 0;
    }
    if (channelType === 'SEARCH') {
      searchCampaigns.push(camp);
    }
  }

  const cpa = totalConversions > 0 && totalSpend > 0 ? totalSpend / totalConversions : null;
  const averageCpv = totalVideoViews > 0 && videoSpend > 0 ? videoSpend / totalVideoViews : null;
  const weightedVr = weightedOptionalRate(videoCampaigns, (c) => c.videoTrueViewViewRate);
  const videoViewRatePct = weightedVr
    ?? (videoImpressions > 0 && totalVideoViews > 0 ? Number(((totalVideoViews / videoImpressions) * 100).toFixed(1)) : null);

  const quartiles = {
    p25: weightedOptionalRate(videoCampaigns, (c) => c.videoQuartileP25Rate),
    p50: weightedOptionalRate(videoCampaigns, (c) => c.videoQuartileP50Rate),
    p75: weightedOptionalRate(videoCampaigns, (c) => c.videoQuartileP75Rate),
    p100: weightedOptionalRate(videoCampaigns, (c) => c.videoQuartileP100Rate),
  };

  const searchIS = {
    impressionShare: weightedOptionalRate(searchCampaigns, (c) => c.searchImpressionShare),
    budgetLost: weightedOptionalRate(searchCampaigns, (c) => c.searchBudgetLostImpressionShare),
    rankLost: weightedOptionalRate(searchCampaigns, (c) => c.searchRankLostImpressionShare),
  };

  const hasVideoTelemetry =
    totalVideoViews > 0
    || videoViewRatePct !== null
    || quartiles.p25 !== null;
  const hasSearchTelemetry =
    totalConversions > 0
    || searchIS.impressionShare !== null;

  return {
    totalConversions: Number(totalConversions.toFixed(2)),
    totalConversionsValue: Number(totalConversionsValue.toFixed(2)),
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

function pickTopCampaigns(
  campaigns: readonly UnifiedAdCampaign[],
  evaluationsById: Readonly<Record<string, { status: string }>>,
  limit = 6,
): UnifiedAdCampaign[] {
  const spending = campaigns.filter(isSpendingCampaign);
  const pool = spending.length > 0 ? spending : campaigns;
  return [...pool]
    .sort((a, b) => {
      const aRed = evaluationsById[a.id]?.status === 'not_met' ? 1 : 0;
      const bRed = evaluationsById[b.id]?.status === 'not_met' ? 1 : 0;
      if (aRed !== bRed) return bRed - aRed;
      if (a.spend !== b.spend) return b.spend - a.spend;
      return b.messagingConversations - a.messagingConversations;
    })
    .slice(0, limit);
}

export function AdsAiCommandView({
  overview,
  config,
  watchSnapshot = null,
  platform,
  googleSubView = 'all',
  hasExactDailySplit = false,
  vndMultiplier,
  reportingCurrency,
  canAnalyze,
  canManage = false,
  canMutateByProvider = {},
  recentAudits = [],
  connectingProvider = null,
  skills,
  analyzingAi,
  analysisResult,
  analysisError,
  savingLessonId,
  savedLessonIds,
  formatCurrency,
  formatMetricCost,
  formatCompactCurrency = defaultCompactCurrency,
  onSelectPlatform,
  onConnectProvider,
  onRunInlinePrompt,
  onOpenDrawerForCampaigns,
  onOpenDrawerFullAnalysis,
  onSaveLesson,
  onExecuteProposal,
  onQuickCampaignAction,
  onUndoAudit,
  onGoToGoals,
  onGoToCampaigns,
  onClearAnalysis,
}: AdsAiCommandViewProps) {
  const [inboxTab, setInboxTab] = useState<InboxTab>('active');
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const [promptInput, setPromptInput] = useState('');
  const [showSkillsPopover, setShowSkillsPopover] = useState(false);

  const deterministic = useMemo(
    () => (overview ? diagnoseAdsSnapshot(overview, [], config) : null),
    [config, overview],
  );

  const summary = deterministic?.accountSummary ?? null;
  const phoneCir = summary?.phoneCir ?? null;
  const allCards = useMemo(
    () => deterministic?.draftActions ?? [],
    [deterministic?.draftActions],
  );

  const activeCards = useMemo(
    () => allCards.filter((c) => !dismissedIds.has(c.id)),
    [allCards, dismissedIds],
  );
  const savedCards = useMemo(
    () => allCards.filter((c) => savedLessonIds.has(c.id)),
    [allCards, savedLessonIds],
  );
  const dismissedCards = useMemo(
    () => allCards.filter((c) => dismissedIds.has(c.id)),
    [allCards, dismissedIds],
  );

  const visibleCards =
    inboxTab === 'active'
      ? activeCards
      : inboxTab === 'saved'
        ? savedCards
        : dismissedCards;

  const topCampaigns = useMemo(
    () => (overview && summary ? pickTopCampaigns(overview.campaigns, summary.evaluationsById, 6) : []),
    [overview, summary],
  );

  const redCampaignIds = useMemo(
    () => (overview && summary
      ? overview.campaigns
        .filter((c) => summary.evaluationsById[c.id]?.status === 'not_met')
        .map((c) => c.id)
      : []),
    [overview, summary],
  );

  const toggleDismiss = (id: string) => {
    setDismissedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSubmitPrompt = async (override?: string) => {
    const text = (override ?? promptInput).trim();
    if (!text || !canAnalyze || analyzingAi) return;
    const ok = await onRunInlinePrompt(text);
    if (ok && !override) setPromptInput('');
  };

  if (!overview || !summary || !phoneCir) {
    return (
      <section className="v2-ads__panel v2-ads__ai-empty">
        <SparkIcon className="v2-ads__future-icon" />
        <div>
          <h3>Chưa có dữ liệu quảng cáo để hiển thị</h3>
          <p>Kết nối tài khoản quảng cáo (Facebook, Google/YouTube hoặc TikTok) hoặc chọn lại khoảng thời gian để xem dữ liệu và đề xuất tối ưu AI.</p>
        </div>
      </section>
    );
  }

  const overallMeta = ADS_KPI_STATUS_META[phoneCir.overallStatus];
  const dateLabel = ADS_DATE_PRESET_LABELS[overview.datePreset];
  const msgs = overview.blended.messagingConversations ?? 0;
  const overallInsufficient = phoneCir.overallStatus === 'insufficient_data';
  const attributionIncomplete = (summary.unattributedRatioPct ?? 0) >= 40;
  const overviewIsFiltered =
    overview.platform !== 'all'
    || (overview.accountId ?? null) !== null
    || (overview.pageId ?? null) !== null;

  // Goal bar 1: Phone capture rate
  const captureActual = phoneCir.actualPhoneCaptureRatePct;
  const captureTarget = config.kpi.targetPhoneCaptureRatePct;
  const captureFill = captureActual !== null && captureTarget > 0
    ? clampPct((captureActual / captureTarget) * 100)
    : 0;
  const captureTone =
    overallInsufficient || captureActual === null
      ? 'neutral'
      : captureActual >= captureTarget
        ? 'good'
        : captureActual >= captureTarget * 0.8
          ? 'warn'
          : 'danger';

  // Goal bar 2: Cost per Phone vs unified fail threshold
  const cppActual = phoneCir.actualCostPerPhoneVnd;
  const cppCap = phoneCir.effectiveCostPerPhoneCapVnd;
  const cppFail = phoneCir.failCostPerPhoneCapVnd;
  const cppFill = cppActual !== null && cppCap > 0
    ? clampPct((cppActual / cppCap) * 100)
    : 0;
  const cppTone =
    overallInsufficient || attributionIncomplete || cppActual === null
      ? 'neutral'
      : cppActual <= phoneCir.goodCostPerPhoneCapVnd
        ? 'good'
        : cppActual <= cppFail
          ? 'warn'
          : 'danger';

  const targetCirPct = Math.max(1, Math.min(80, phoneCir.targetMarketingCostPct || 15));

  // Goal bar 3: Estimated MKT Cost % OR campaign KPI pass ratio
  const totalEvalCamps = summary.counts.good + summary.counts.met + summary.counts.not_met;
  const passingCamps = summary.counts.good + summary.counts.met;
  const hasEstimatedCir = phoneCir.estimatedMarketingCostPct !== null;
  const thirdBarFill = hasEstimatedCir
    ? clampPct((phoneCir.estimatedMarketingCostPct! / targetCirPct) * 100)
    : (totalEvalCamps > 0 ? clampPct((passingCamps / totalEvalCamps) * 100) : 0);
  const thirdBarTone = hasEstimatedCir
    ? (overallInsufficient
      ? 'neutral'
      : phoneCir.estimatedMarketingCostPct! <= targetCirPct * 0.75
        ? 'good'
        : phoneCir.estimatedMarketingCostPct! <= targetCirPct
          ? 'warn'
          : 'danger')
    : (totalEvalCamps === 0
      ? 'neutral'
      : summary.counts.not_met === 0
        ? 'good'
        : passingCamps >= summary.counts.not_met
          ? 'warn'
          : 'danger');

  const connectedChannelsCount = overview.channels.filter((ch) => ch.status === 'connected').length;
  const totalChannelSpend = overview.channels.reduce((sum, ch) => sum + Math.max(0, ch.spend || 0), 0);
  const otherChannelsHaveLeads = overview.channels.some(
    (other) => other.provider !== 'facebook_ads' && other.status === 'connected' && (other.crmPhoneLeads ?? 0) > 0,
  );
  const spendingCampaignsTotal = overview.campaigns.filter(isSpendingCampaign).length;
  const channelSkills = filterAdsSkillSummariesForChannel(skills, platform, overview.connectedProviders);
  const channelPrompts = getAdsOneClickPromptsForChannel(platform, googleSubView);
  const channelProfile = getAdsChannelProfileMeta(platform, config, googleSubView);
  const isNonMetaPlatform = platform === 'youtube_ads' || platform === 'tiktok_ads';
  const googleVideoCount = platform === 'youtube_ads'
    ? overview.campaigns.filter(isYouTubeVideoCampaign).length
    : 0;
  const googleSearchPmaxCount = platform === 'youtube_ads'
    ? overview.campaigns.length - googleVideoCount
    : 0;
  const googleAgg = platform === 'youtube_ads'
    ? computeGoogleV26Summary(overview.campaigns)
    : null;
  const showYouTubeHero = Boolean(
    platform === 'youtube_ads'
    && googleAgg?.hasVideoTelemetry
    && (googleSubView === 'youtube_video' || (googleSubView === 'all' && googleSearchPmaxCount === 0)),
  );
  const showGoogleSearchHero = Boolean(
    platform === 'youtube_ads'
    && !showYouTubeHero
    && googleAgg
    && googleAgg.totalConversions > 0,
  );
  const chartMode: AdsDailyTrendChartMode = !isNonMetaPlatform
    ? 'messenger'
    : platform === 'youtube_ads'
      ? (googleSubView === 'youtube_video' ? 'youtube_video' : 'google_search')
      : 'performance';
  const activeChannelHeading =
    platform === 'youtube_ads'
      ? (googleSubView === 'youtube_video'
          ? 'YouTube Ads (Video)'
          : googleSubView === 'search_pmax'
            ? 'Google Search & PMax'
            : CHANNEL_DISPLAY_LABEL.youtube_ads)
      : platform === 'all'
        ? 'Tất cả kênh'
        : CHANNEL_DISPLAY_LABEL[platform];

  const renderNonMetaGoalsPanel = () => {
    const showQuartiles = Boolean(
      platform === 'youtube_ads'
      && googleAgg
      && googleAgg.quartiles.p25 !== null
      && (googleSubView === 'youtube_video' || googleSearchPmaxCount === 0),
    );
    const showSearchIS = Boolean(
      platform === 'youtube_ads'
      && !showQuartiles
      && googleAgg
      && googleAgg.searchIS.impressionShare !== null,
    );

    return (
      <div className="v2-ads__goal-list">
        <div className="v2-ads__goal-row">
          <div className="v2-ads__goal-meta">
            <span>Trạng thái đo lường</span>
            <strong>
              {platform === 'youtube_ads'
                ? (googleAgg?.hasAnyV26Telemetry
                    ? 'Pha 1 · Chỉ đọc · Đã đồng bộ API v26'
                    : 'Chỉ đọc · Chờ Conversion & Video v26')
                : 'Chỉ đọc · Chờ chuyển đổi TikTok'}
            </strong>
          </div>
          <span className="v2-ads__goal-note">
            {platform === 'youtube_ads'
              ? (googleAgg?.hasAnyV26Telemetry
                  ? 'Đọc trực tiếp TrueView, Quartile, Conversion và Search IS từ Google Ads API v26. Chỉ dùng Primary Conversion sạch (không tính trùng Page View) khi đối chiếu CPA.'
                  : 'Không áp tiêu chí Tin nhắn/SĐT Facebook lên Google & YouTube. Pha 1 sẽ bổ sung Conversion thực, Search Terms, Quality Score và TrueView Views.')
              : 'Không áp tiêu chí Tin nhắn/SĐT Facebook lên TikTok. Theo dõi CTR, CPC, CPM và đối chiếu Blended MER toàn shop.'}
          </span>
        </div>

        {showQuartiles && googleAgg ? (
          <div className="v2-ads__goal-row">
            <div className="v2-ads__goal-meta">
              <span>Phễu giữ chân Video YouTube (Quartile)</span>
              <strong>
                {googleAgg.videoViewRatePct !== null ? `View Rate ${googleAgg.videoViewRatePct.toFixed(1)}%` : 'TrueView'}
                <small> · CPV {formatMetricCost(googleAgg.averageCpv, reportingCurrency)}</small>
              </strong>
            </div>
            <div className="v2-ads__quartile-funnel" aria-label="Tỷ lệ xem đến các mốc 25%, 50%, 75% và 100% thời lượng video">
              {(
                [
                  ['25%', googleAgg.quartiles.p25],
                  ['50%', googleAgg.quartiles.p50],
                  ['75%', googleAgg.quartiles.p75],
                  ['100%', googleAgg.quartiles.p100],
                ] as const
              ).map(([label, pct]) => (
                <div key={label} className="v2-ads__quartile-row">
                  <span className="v2-ads__quartile-label">{label}</span>
                  <div className="v2-ads__quartile-track" aria-hidden="true">
                    <div
                      className="v2-ads__quartile-fill"
                      style={{ width: `${pct !== null ? Math.min(100, Math.max(2, Math.round(pct))) : 0}%` }}
                    />
                  </div>
                  <strong className="v2-ads__quartile-val">{pct !== null ? `${pct.toFixed(1)}%` : '-'}</strong>
                </div>
              ))}
            </div>
          </div>
        ) : showSearchIS && googleAgg ? (
          <div className="v2-ads__goal-row">
            <div className="v2-ads__goal-meta">
              <span>Search Impression Share (Đấu giá Search)</span>
              <strong>
                IS {googleAgg.searchIS.impressionShare!.toFixed(1)}%
              </strong>
            </div>
            <div className="v2-ads__is-split">
              <span>
                Mất do Ngân sách: <strong>{googleAgg.searchIS.budgetLost !== null ? `${googleAgg.searchIS.budgetLost.toFixed(1)}%` : '-'}</strong>
              </span>
              <span>
                Mất do Thứ hạng/QS: <strong>{googleAgg.searchIS.rankLost !== null ? `${googleAgg.searchIS.rankLost.toFixed(1)}%` : '-'}</strong>
              </span>
            </div>
            <span className="v2-ads__goal-note">
              Chỉ áp dụng cho chiến dịch Search (Performance Max không có chỉ số Search IS).
            </span>
          </div>
        ) : platform === 'youtube_ads' ? (
          <div className="v2-ads__goal-row">
            <div className="v2-ads__goal-meta">
              <span>Phân loại chiến dịch Google Ads</span>
              <strong>
                {googleSearchPmaxCount} Search/PMax · {googleVideoCount} YouTube Video
              </strong>
            </div>
            <span className="v2-ads__goal-note">
              Tách mục tiêu Nhận diện (YouTube Video) khỏi mục tiêu Chuyển đổi (Search/PMax) trước khi đánh giá hiệu quả.
            </span>
          </div>
        ) : null}

        <div className="v2-ads__goal-row">
          <div className="v2-ads__goal-meta">
            <span>Phân phối &amp; chi phí đầu vào</span>
            <strong>
              CPM {formatMetricCost(overview.blended.cpm > 0 ? overview.blended.cpm : null, reportingCurrency)}
              <small> · CTR {overview.blended.ctr.toFixed(2)}%</small>
            </strong>
          </div>
          <span className="v2-ads__goal-note">
            {isGoogleAdsMutationLocked(platform)
              ? 'Quyền sửa trực tiếp Google Ads đang tạm khóa an toàn ở chế độ Chỉ đọc cho tới Pha 2 có Hoàn tác.'
              : `Mốc chi phí MKT tham chiếu: ${targetCirPct}% doanh thu toàn shop.`}
          </span>
        </div>
      </div>
    );
  };

  const renderGoalsProgressRows = () => (
    <div className="v2-ads__goal-list">
      <div className="v2-ads__goal-row">
        <div className="v2-ads__goal-meta">
          <span>Tỷ lệ ra SĐT</span>
          <strong>
            {captureActual !== null ? `${captureActual.toFixed(1)}%` : '-'}
            <small> / mục tiêu {captureTarget}%</small>
          </strong>
        </div>
        <div className="v2-ads__goal-track" aria-hidden="true">
          <div className={`v2-ads__goal-fill is-${captureTone}`} style={{ width: `${captureFill}%` }} />
        </div>
      </div>

      <div className="v2-ads__goal-row">
        <div className="v2-ads__goal-meta">
          <span>
            Giá / SĐT {phoneCir.capSource === 'cir_formula' ? `(Trần ${targetCirPct}%)` : '(Mục tiêu)'}
          </span>
          <strong>
            {formatMetricCost(cppActual, 'VND')}
            <small> / &le; {formatCurrency(cppCap, 'VND')}</small>
          </strong>
        </div>
        <div className="v2-ads__goal-track" aria-hidden="true">
          <div className={`v2-ads__goal-fill is-${cppTone}`} style={{ width: `${cppFill}%` }} />
        </div>
        <span className="v2-ads__goal-note">
          {phoneCir.capSource === 'cir_formula'
            ? `Cách B: AOV ${formatCurrency(phoneCir.avgOrderValueVnd, 'VND')} x Chốt ${phoneCir.phoneCloseRatePct}% x ${targetCirPct}%`
            : `Chưa nhập AOV & % chốt SĐT · Bấm Chỉnh mục tiêu để tự tính trần ${targetCirPct}%`}
        </span>
      </div>

      <div className="v2-ads__goal-row">
        <div className="v2-ads__goal-meta">
          <span>
            {hasEstimatedCir ? '% Chi phí MKT ước tính (từ SĐT)' : 'Chiến dịch đạt KPI'}
          </span>
          <strong>
            {hasEstimatedCir ? (
              <>
                {phoneCir.estimatedMarketingCostPct!.toFixed(1)}%
                <small> / &le; {targetCirPct}%</small>
              </>
            ) : (
              <>
                {passingCamps} / {totalEvalCamps} CD
                <small>{summary.counts.not_met > 0 ? ` (${summary.counts.not_met} chưa đạt)` : ''}</small>
              </>
            )}
          </strong>
        </div>
        <div className="v2-ads__goal-track" aria-hidden="true">
          <div className={`v2-ads__goal-fill is-${thirdBarTone}`} style={{ width: `${thirdBarFill}%` }} />
        </div>
      </div>
    </div>
  );

  const renderLiveAiPanel = (loadingText: string) => (
    (analyzingAi || analysisError || analysisResult) ? (
      <section className="v2-ads__panel v2-ads__live-ai-panel" role="region" aria-label="Kết quả phân tích AI trực tiếp">
        {analyzingAi && !analysisResult ? (
          <div className="v2-ads__live-ai-loading">
            <SparkIcon className="v2-ads__btn-icon" />
            <span>{loadingText}</span>
          </div>
        ) : analysisError ? (
          <div className="cmr-alert cmr-alert--error v2-ads__banner" role="alert">
            <span>{analysisError}</span>
            <button type="button" className="v2-ads__banner-close" aria-label="Đóng lỗi AI" onClick={onClearAnalysis}>
              <CloseIcon className="v2-ads__btn-icon" />
            </button>
          </div>
        ) : analysisResult ? (
          <div className="v2-ads__inline-synthesis">
            <div className="v2-ads__inline-synthesis-head">
              <strong>
                <SparkIcon className="v2-ads__btn-icon" />
                Đề xuất AI trực tiếp ({analysisResult.scopeLabel})
              </strong>
              <div className="v2-ads__header-actions">
                <button
                  type="button"
                  className="v2-button v2-button--primary v2-ads__reset-btn"
                  onClick={onOpenDrawerFullAnalysis}
                >
                  Mở báo cáo đầy đủ 5 tầng
                </button>
                <button
                  type="button"
                  className="v2-ads__banner-close"
                  aria-label="Đóng kết quả AI"
                  onClick={onClearAnalysis}
                >
                  <CloseIcon className="v2-ads__btn-icon" />
                </button>
              </div>
            </div>
            {analysisResult.aiSynthesis ? (
              <p className="v2-ads__synthesis-text">{analysisResult.aiSynthesis}</p>
            ) : (
              <p className="v2-ads__panel-hint">
                {analysisResult.fallbackReason ?? 'Đang hiển thị phân tích tất định cục bộ (không tốn credit LLM).'}
              </p>
            )}
          </div>
        ) : null}
      </section>
    ) : null
  );

  return (
    <div className="v2-ads__ai-home">
      {/* Watchdog Alert Strip (shown only when latest background scan reported red alerts) */}
      {watchSnapshot?.recentRuns[0]?.status === 'alert' && (
        <div className="v2-ads__watch-alert-bar" role="status">
          <StatusIcon className="v2-ads__chip-icon" />
          <span className="v2-ads__watch-alert-text">
            <strong>Lịch nền ({watchSnapshot.recentRuns[0].scheduleName}):</strong>{' '}
            {watchSnapshot.recentRuns[0].headline}
          </span>
          <button
            type="button"
            className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
            onClick={() => onGoToCampaigns('kpi_not_met')}
          >
            Xem camp Đỏ
          </button>
          <button
            type="button"
            className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
            onClick={onGoToGoals}
          >
            Quản lý lịch
          </button>
        </div>
      )}

      {/* ========================================================================
          MODE A: OMNICHANNEL DATA-FIRST OVERVIEW (platform === 'all')
          Tier 1: 5 Blended Cross-Channel KPI Cards (Single Source of Truth)
          ======================================================================== */}
      {platform === 'all' ? (
        <>
          <section className="v2-ads__kpi-strip-5" aria-label="Tổng hợp chỉ số tất cả quảng cáo đa kênh">
            <article className="v2-ads__panel v2-ads__kpi-tile">
              <div className="v2-ads__kpi-tile-head">
                <span className="v2-ads__kpi-label">Tổng chi tiêu Ads</span>
                <span className="v2-ads__pill">{dateLabel}</span>
              </div>
              <strong className="v2-ads__kpi-tile-num">
                {formatCurrency(overview.blended.spend, reportingCurrency)}
              </strong>
              <span className="v2-ads__kpi-tile-sub">
                {connectedChannelsCount}/{overview.channels.length || 3} kênh đang nối · {spendingCampaignsTotal} CD có chi
              </span>
            </article>

            <article className="v2-ads__panel v2-ads__kpi-tile">
              <div className="v2-ads__kpi-tile-head">
                <span className="v2-ads__kpi-label">SĐT CRM đối soát</span>
                <span className={`v2-ads__pill ${overallMeta.tone !== 'neutral' ? `v2-ads__pill--${overallMeta.tone}` : ''}`}>
                  {overallMeta.label}
                </span>
              </div>
              <strong className="v2-ads__kpi-tile-num">
                {summary.attributedLeads.toLocaleString('vi-VN')} <small>SĐT</small>
              </strong>
              {summary.unattributedLeads > 0 ? (
                <button
                  type="button"
                  className="v2-ads__kpi-inline-warn"
                  onClick={() => onGoToCampaigns('unmapped')}
                >
                  +{summary.unattributedLeads.toLocaleString('vi-VN')} chưa gắn Ads · Đối soát
                </button>
              ) : (
                <span className="v2-ads__kpi-tile-sub">
                  {msgs > 0 && captureActual !== null
                    ? `${captureActual.toFixed(1)}% từ ${msgs.toLocaleString('vi-VN')} tin nhắn`
                    : `Tổng CRM ${overview.blended.crmPhoneLeads.toLocaleString('vi-VN')} SĐT`}
                </span>
              )}
            </article>

            <article className="v2-ads__panel v2-ads__kpi-tile">
              <div className="v2-ads__kpi-tile-head">
                <span className="v2-ads__kpi-label">
                  Giá / SĐT {phoneCir.capSource === 'cir_formula' ? `(Trần ${targetCirPct}%)` : 'thực'}
                </span>
                <span className="v2-ads__kpi-tile-cap">
                  &le; {formatCurrency(cppCap, 'VND')}
                </span>
              </div>
              <strong className={`v2-ads__kpi-tile-num${cppTone !== 'neutral' ? ` v2-ads__text-${cppTone}` : ''}`}>
                {formatMetricCost(cppActual, 'VND')}
              </strong>
              <span className="v2-ads__kpi-tile-sub">
                {msgs > 0
                  ? `${msgs.toLocaleString('vi-VN')} tin nhắn · ${formatMetricCost(overview.blended.costPerMessagingConversation, reportingCurrency)}/tin`
                  : 'Tính trên SĐT đối soát nguồn Ads'}
              </span>
            </article>

            <article className="v2-ads__panel v2-ads__kpi-tile">
              <div className="v2-ads__kpi-tile-head">
                <span className="v2-ads__kpi-label">
                  {summary.economics.orderSource === 'pancake_pos' && summary.economics.mer !== null
                    ? 'MER & POAS (Pancake POS)'
                    : `DS cần (Mốc MKT ${targetCirPct}%)`}
                </span>
                {summary.economics.orderSource === 'pancake_pos' && (
                  <span className="v2-ads__pill v2-ads__pill--good">POS</span>
                )}
              </div>
              {summary.economics.orderSource === 'pancake_pos' && summary.economics.mer !== null ? (
                <>
                  <strong className="v2-ads__kpi-tile-num">
                    {summary.economics.mer.toFixed(2)}x
                    {summary.economics.blendedPoas !== null && (
                      <small> · POAS {summary.economics.blendedPoas.toFixed(2)}x</small>
                    )}
                  </strong>
                  <span className="v2-ads__kpi-tile-sub">
                    {summary.economics.confirmedOrdersUsed} xác nhận / {summary.economics.deliveredOrdersUsed} đã giao
                    {overviewIsFiltered ? ' · Đang lọc' : ''}
                    {summary.economics.dataCoverageStatus === 'partial' ? ' · Chưa chín COD' : ''}
                  </span>
                </>
              ) : (
                <>
                  <strong className="v2-ads__kpi-tile-num">
                    {phoneCir.requiredRevenueAtTargetCirVnd !== null
                      ? formatCurrency(phoneCir.requiredRevenueAtTargetCirVnd, 'VND')
                      : '-'}
                  </strong>
                  <span className="v2-ads__kpi-tile-sub">
                    {summary.economics.orderSource === 'pancake_pos'
                      ? (overviewIsFiltered
                        ? `${summary.economics.confirmedOrdersUsed} đơn POS · Tạm ẩn MER do bộ lọc${summary.economics.dataCoverageStatus === 'partial' ? ' · Chưa chín COD' : ''}`
                        : `${summary.economics.confirmedOrdersUsed} đơn POS · Chưa đủ chi tiêu/doanh thu để tính MER${summary.economics.dataCoverageStatus === 'partial' ? ' · Chưa chín COD' : ''}`)
                      : `Để chi phí Ads nằm trong mốc ${targetCirPct}%`}
                  </span>
                </>
              )}
            </article>

            <article className="v2-ads__panel v2-ads__kpi-tile">
              <div className="v2-ads__kpi-tile-head">
                <span className="v2-ads__kpi-label">Phân phối đa kênh</span>
                <span className="v2-ads__kpi-tile-cap">CTR {overview.blended.ctr.toFixed(2)}%</span>
              </div>
              <strong className="v2-ads__kpi-tile-num">
                {overview.blended.clicks.toLocaleString('vi-VN')} <small>click</small>
              </strong>
              <span className="v2-ads__kpi-tile-sub">
                {overview.blended.impressions.toLocaleString('vi-VN')} hiển thị · CPC {formatMetricCost(overview.blended.cpc > 0 ? overview.blended.cpc : null, reportingCurrency)}
              </span>
            </article>
          </section>

          {renderLiveAiPanel(`AI đang đọc toàn bộ dữ liệu đa kênh, đối soát SĐT & ${channelSkills.length} skill SHA-256 để lập bản nháp tối ưu...`)}

          {/* Tier 2: 2-Column Data Visualization Grid (62% Daily Trend Chart | 38% Channel Budget Share + 15% Goals) */}
          <div className="v2-ads__data-2col">
            <AdsDailyTrendChart
              daily={overview.daily}
              currency={reportingCurrency}
              title={`Xu hướng Chi tiêu & SĐT toàn bộ quảng cáo (${dateLabel})`}
              showClicksToggle
              hasUnattributedLeads={summary.unattributedLeads > 0}
              canAnalyze={canAnalyze}
              analyzingAi={analyzingAi}
              formatCurrency={formatCurrency}
              formatMetricCost={formatMetricCost}
              formatCompactCurrency={formatCompactCurrency}
              onAiAnalyzeTrend={(focusDate) => {
                void handleSubmitPrompt(
                  focusDate
                    ? `Phân tích biến động chi tiêu, tin nhắn và SĐT CRM theo ngày (đặc biệt ngày ${focusDate}) để tìm ngày tăng chi nhưng giảm SĐT và đề xuất điều chỉnh bản nháp.`
                    : 'Phân tích xu hướng chi tiêu và SĐT CRM theo ngày trong kỳ hiện tại, chỉ ra ngày bất thường và đề xuất hành động tối ưu bản nháp.',
                );
              }}
            />

            <section className="v2-ads__panel v2-ads__budget-goals-card" aria-label={`Phân bổ ngân sách đa kênh và mục tiêu ${targetCirPct}%`}>
              <div className="v2-ads__ai-card-head">
                <span className="v2-ads__kpi-label">Phân bổ ngân sách &amp; Mục tiêu {targetCirPct}%</span>
                <button
                  type="button"
                  className="v2-button v2-button--ghost v2-ads__reset-btn"
                  onClick={onGoToGoals}
                >
                  <SettingsIcon className="v2-ads__btn-icon" />
                  Chỉnh sửa
                </button>
              </div>

              {overview.channels.length > 0 && (() => {
                const rawBarEntries = overview.channels
                  .filter((ch) => totalChannelSpend > 0 && ch.spend > 0)
                  .map((ch) => {
                    const exactPct = (ch.spend / totalChannelSpend) * 100;
                    return { ch, floorPct: Math.max(3, exactPct) };
                  });
                const floorSum = rawBarEntries.reduce((s, e) => s + e.floorPct, 0);
                return (
                  <div className="v2-ads__share-summary">
                    <div
                      className="v2-ads__channel-share-track"
                      role="img"
                      aria-label="Tỷ trọng chi tiêu theo kênh"
                    >
                      {rawBarEntries.map(({ ch, floorPct }) => {
                        const normalizedWidth = floorSum > 0 ? (floorPct / floorSum) * 100 : 0;
                        const labelPct = formatChannelSharePct(ch.spend, totalChannelSpend);
                        return (
                          <span
                            key={ch.provider}
                            className={`v2-ads__share-seg is-${ch.provider}`}
                            style={{ width: `${normalizedWidth.toFixed(2)}%` }}
                            title={`${CHANNEL_DISPLAY_LABEL[ch.provider]}: ${labelPct}`}
                          />
                        );
                      })}
                      {totalChannelSpend === 0 && <span className="v2-ads__share-seg is-empty" />}
                    </div>
                    <div className="v2-ads__share-legend">
                      {overview.channels.map((ch) => {
                        const labelPct = formatChannelSharePct(ch.spend, totalChannelSpend);
                        return (
                          <button
                            key={ch.provider}
                            type="button"
                            className="v2-ads__share-legend-item"
                            onClick={() => onSelectPlatform(ch.provider)}
                          >
                            <i className={`v2-ads__share-dot is-${ch.provider}`} aria-hidden="true" />
                            <span>{CHANNEL_SHORT_LABEL[ch.provider]}</span>
                            <strong>{ch.status === 'connected' ? labelPct : 'Chưa nối'}</strong>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}

              {renderGoalsProgressRows()}

              {canAnalyze && (
                <div className="v2-ads__card-ai-footer">
                  <button
                    type="button"
                    className="v2-button v2-button--primary v2-ads__btn v2-ads__btn--xs"
                    disabled={analyzingAi}
                    onClick={() => {
                      void handleSubmitPrompt(
                        `Dựa trên phân bổ ngân sách đa kênh và mốc chi phí MKT ${targetCirPct}%, đề xuất kế hoạch phân bổ lại ngân sách bản nháp (+15% cho nhóm tốt, giảm 15-20% nhóm vượt trần) và các việc ưu tiên hôm nay.`,
                      );
                    }}
                  >
                    <SparkIcon className="v2-ads__btn-icon" />
                    {analyzingAi ? 'AI đang tính...' : `AI tối ưu ngân sách ${targetCirPct}%`}
                  </button>
                </div>
              )}
            </section>
          </div>

          {/* Tier 3: Unified Omnichannel Comparison Matrix */}
          {overview.channels.length > 0 && (
            <section className="v2-ads__panel v2-ads__channel-matrix" aria-label="Ma trận so sánh hiệu suất đa kênh quảng cáo">
              <div className="v2-ads__panel-head">
                <div>
                  <h3 className="v2-ads__panel-title">
                    Ma trận so sánh đa kênh ({connectedChannelsCount}/{overview.channels.length} kênh đang nối)
                  </h3>
                  <p className="v2-ads__panel-hint">
                    Số SĐT đối soát &amp; Giá/SĐT đồng nhất với thẻ KPI phía trên (tách riêng SĐT CRM chưa gắn nguồn Ads).
                    {canAnalyze ? ' Bấm AI kênh để tối ưu đúng theo bộ skill của kênh đó.' : ''}
                  </p>
                </div>
                <span className="v2-ads__meta-chip">
                  <TrendUpIcon className="v2-ads__chip-icon" />
                  Mốc MKT {targetCirPct}%
                </span>
              </div>

              <div className="v2-ads__table-wrap">
                <table className="v2-ads__table v2-ads__matrix-table">
                  <thead>
                    <tr>
                      <th>Kênh quảng cáo</th>
                      <th className="is-num">Chi tiêu &amp; Tỷ trọng</th>
                      <th>Hiển thị · Click · CTR</th>
                      <th>Tín hiệu đặc thù kênh</th>
                      <th className="is-num">SĐT đối soát</th>
                      <th className="is-num v2-ads__col-decision">Giá / SĐT</th>
                      <th className="is-num v2-ads__col-decision">DS cần ({targetCirPct}%)</th>
                      <th className="is-num">Thao tác &amp; AI</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.channels.map((ch) => {
                      const isConnected = ch.status === 'connected';
                      const sharePctNum = totalChannelSpend > 0 && ch.spend > 0
                        ? (ch.spend / totalChannelSpend) * 100
                        : 0;
                      const sharePctLabel = formatChannelSharePct(ch.spend, totalChannelSpend);
                      const chSpendVnd = vndMultiplier !== null ? ch.spend * vndMultiplier : null;
                      const chRequiredRev = chSpendVnd !== null && chSpendVnd > 0
                        ? Math.round(chSpendVnd / (targetCirPct / 100))
                        : null;

                      const providerAccounts = overview.accounts.filter((a) => a.provider === ch.provider);
                      const enabledAccCount = providerAccounts.length > 0
                        ? providerAccounts.filter((a) => a.enabled).length
                        : ch.adAccountsCount;
                      const providerCampaigns = overview.campaigns.filter((c) => c.provider === ch.provider);
                      const spendingCampCount = providerCampaigns.length > 0
                        ? providerCampaigns.filter(isSpendingCampaign).length
                        : ch.activeCampaignsCount;

                      // Single Source of Truth for Facebook SĐT & per-channel Cost/Phone:
                      // - Single-channel (only FB reports leads): matches KPI tile 2 1:1.
                      // - Multi-channel (another channel also reports leads): each row shows
                      //   strictly its own attributed leads; workspace-wide unattributed CRM leads
                      //   are disclosed once below the matrix instead of subtracted per row.
                      const isFb = ch.provider === 'facebook_ads';
                      const fbPageAttributedLeads = overview.pages
                        .filter((p) => p.spend > 0 || p.messagingConversations > 0)
                        .reduce((sum, p) => sum + p.crmPhoneLeads, 0);
                      const fbAttributedLeads = !otherChannelsHaveLeads
                        ? summary.attributedLeads
                        : (overview.pages.length > 0 ? fbPageAttributedLeads : (ch.crmPhoneLeads ?? 0));
                      const fbUnattributedLeads = !otherChannelsHaveLeads
                        ? summary.unattributedLeads
                        : 0;
                      const rowLeads = isConnected
                        ? (isFb ? fbAttributedLeads : ch.crmPhoneLeads)
                        : null;
                      const rowUnattributed = isConnected && isFb ? fbUnattributedLeads : 0;
                      const rowCppVnd = isConnected
                        ? (isFb
                          ? (chSpendVnd !== null && chSpendVnd > 0 && rowLeads !== null && rowLeads > 0 ? Math.round(chSpendVnd / rowLeads) : null)
                          : (vndMultiplier !== null && ch.costPerPhoneLead !== null ? Math.round(ch.costPerPhoneLead * vndMultiplier) : null))
                        : null;
                      const rowCppTone =
                        !isConnected || overallInsufficient || attributionIncomplete || rowCppVnd === null
                          ? ''
                          : rowCppVnd <= phoneCir.goodCostPerPhoneCapVnd
                            ? 'v2-ads__text-good'
                            : rowCppVnd <= phoneCir.failCostPerPhoneCapVnd
                              ? 'v2-ads__text-warn'
                              : 'v2-ads__text-danger';

                      return (
                        <tr key={ch.provider} className={isConnected ? undefined : 'is-ready-channel'}>
                          <td>
                            <div className="v2-ads__matrix-channel">
                              <span
                                className={`v2-ads__status-dot ${isConnected ? 'is-connected' : 'is-standby'}`}
                                aria-hidden="true"
                              />
                              <div>
                                <strong>{CHANNEL_DISPLAY_LABEL[ch.provider] ?? ch.label}</strong>
                                <span className="v2-ads__cell-sub">
                                  {isConnected
                                    ? `${enabledAccCount} TKQC bật · ${spendingCampCount} CD có chi`
                                    : ch.status === 'error'
                                      ? 'Lỗi đồng bộ token / API'
                                      : 'Sẵn sàng kết nối chỉ đọc'}
                                </span>
                              </div>
                            </div>
                          </td>
                          <td className="is-num">
                            <strong className="v2-ads__cell-main">
                              {isConnected ? formatCurrency(ch.spend, reportingCurrency) : '-'}
                            </strong>
                            {isConnected && totalChannelSpend > 0 && (
                              <div className="v2-ads__share-wrap">
                                <span className="v2-ads__cell-sub">{sharePctLabel}</span>
                                <span className="v2-ads__share-bar" aria-hidden="true">
                                  <span style={{ width: `${clampPct(sharePctNum)}%` }} />
                                </span>
                              </div>
                            )}
                          </td>
                          <td>
                            {isConnected ? (
                              <span className="v2-ads__matrix-signal">
                                {ch.impressions.toLocaleString('vi-VN')} · {ch.clicks.toLocaleString('vi-VN')} click · {ch.ctr.toFixed(2)}%
                              </span>
                            ) : (
                              <span className="v2-ads__cell-sub">-</span>
                            )}
                          </td>
                          <td>
                            <span className="v2-ads__matrix-signal">
                              {describeChannelPrimarySignal(ch, reportingCurrency, formatMetricCost)}
                            </span>
                          </td>
                          <td className="is-num">
                            <strong className="v2-ads__cell-main">
                              {rowLeads !== null ? `${rowLeads.toLocaleString('vi-VN')} SĐT` : '-'}
                            </strong>
                            {rowUnattributed > 0 && (
                              <span className="v2-ads__cell-sub">+{rowUnattributed.toLocaleString('vi-VN')} chưa gắn</span>
                            )}
                          </td>
                          <td className="is-num v2-ads__col-decision">
                            <strong className={rowCppTone}>
                              {rowCppVnd !== null ? formatMetricCost(rowCppVnd, 'VND') : '-'}
                            </strong>
                          </td>
                          <td className="is-num v2-ads__col-decision">
                            {chRequiredRev !== null ? formatCurrency(chRequiredRev, 'VND') : '-'}
                          </td>
                          <td className="is-num">
                            <div className="v2-ads__row-actions">
                              {!isConnected && canManage && onConnectProvider && (
                                <button
                                  type="button"
                                  className="v2-button v2-button--primary v2-ads__btn v2-ads__btn--xs"
                                  disabled={connectingProvider === ch.provider}
                                  aria-label={`Kết nối ${CHANNEL_DISPLAY_LABEL[ch.provider]}`}
                                  onClick={() => onConnectProvider(ch.provider)}
                                >
                                  {connectingProvider === ch.provider ? 'Đang mở...' : 'Kết nối'}
                                </button>
                              )}
                              <button
                                type="button"
                                className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                                aria-label={isConnected ? `Mở báo cáo ${ch.label}` : `Xem cấu trúc ${ch.label}`}
                                onClick={() => onSelectPlatform(ch.provider)}
                              >
                                {isConnected ? 'Mở báo cáo' : 'Xem cấu trúc'}
                              </button>
                              {isConnected && canAnalyze && (
                                <button
                                  type="button"
                                  className="v2-button v2-button--primary v2-ads__btn v2-ads__btn--xs"
                                  disabled={analyzingAi}
                                  aria-label={`AI tối ưu kênh ${CHANNEL_DISPLAY_LABEL[ch.provider]}`}
                                  onClick={() => {
                                    void handleSubmitPrompt(
                                      ch.provider === 'facebook_ads'
                                        ? `Phân tích chuyên sâu kênh ${CHANNEL_DISPLAY_LABEL[ch.provider]} kỳ ${dateLabel}, chỉ rõ chiến dịch cần cắt giảm, chiến dịch nên scale +15% và nút thắt chuyển đổi SĐT.`
                                        : `Phân tích chuyên sâu kênh ${CHANNEL_DISPLAY_LABEL[ch.provider]} kỳ ${dateLabel}, đánh giá CTR/CPC, đo lường chuyển đổi thực và 3 bước tối ưu bản nháp an toàn.`,
                                    );
                                  }}
                                >
                                  <SparkIcon className="v2-ads__btn-icon" />
                                  AI kênh
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {otherChannelsHaveLeads && summary.unattributedLeads > 0 && (
                <p className="v2-ads__matrix-footnote">
                  +{summary.unattributedLeads.toLocaleString('vi-VN')} SĐT CRM toàn workspace chưa gắn kênh Ads (không cộng dồn vào từng kênh riêng lẻ).
                </p>
              )}
            </section>
          )}
        </>
      ) : (
        /* ========================================================================
           MODE B: SINGLE-CHANNEL DRILL-DOWN (Preserves proven FB Ads Hero;
           adapts cleanly to Clicks/CTR/CPC Hero for connected Google/TikTok)
           ======================================================================== */
        <>
          <div className="v2-ads__ai-cards-2col">
            <section className="v2-ads__panel v2-ads__ai-hero-card" aria-label="Hiệu suất kênh và mốc chi phí Marketing">
              <div className="v2-ads__ai-card-head">
                <span className="v2-ads__kpi-label">
                  {platform === 'facebook_ads'
                    ? 'Tỷ lệ ra SĐT (Chỉ số chính Facebook Ads)'
                    : `Hiệu suất phân phối (${activeChannelHeading})`}
                </span>
                <span className={`v2-ads__pill ${overallMeta.tone !== 'neutral' ? `v2-ads__pill--${overallMeta.tone}` : ''}`}>
                  {overallMeta.label}
                </span>
              </div>

              {platform === 'facebook_ads' ? (
                <>
                  <div className="v2-ads__ai-hero-main">
                    <strong className="v2-ads__ai-hero-num">
                      {captureActual !== null ? `${captureActual.toFixed(1)}%` : '-'}
                    </strong>
                    <span className="v2-ads__ai-hero-meta">
                      {summary.attributedLeads.toLocaleString('vi-VN')} SĐT đối soát / {msgs.toLocaleString('vi-VN')} tin nhắn Ads
                    </span>
                  </div>

                  <div className="v2-ads__ai-hero-stats">
                    <div>
                      <small>Giá / SĐT</small>
                      <strong>{formatMetricCost(phoneCir.actualCostPerPhoneVnd, 'VND')}</strong>
                    </div>
                    <div>
                      <small>Chi tiêu Ads</small>
                      <strong>{formatCurrency(overview.blended.spend, reportingCurrency)}</strong>
                    </div>
                    <div>
                      <small>DS cần (mốc {targetCirPct}%)</small>
                      <strong>
                        {phoneCir.requiredRevenueAtTargetCirVnd !== null
                          ? formatCurrency(phoneCir.requiredRevenueAtTargetCirVnd, 'VND')
                          : '-'}
                      </strong>
                    </div>
                  </div>
                </>
              ) : showYouTubeHero && googleAgg ? (
                <>
                  <div className="v2-ads__ai-hero-main">
                    <strong className="v2-ads__ai-hero-num">
                      {googleAgg.videoViewRatePct !== null
                        ? `${googleAgg.videoViewRatePct.toFixed(1)}%`
                        : googleAgg.totalVideoViews.toLocaleString('vi-VN')}
                    </strong>
                    <span className="v2-ads__ai-hero-meta">
                      View Rate · {googleAgg.totalVideoViews.toLocaleString('vi-VN')} lượt xem TrueView / {overview.blended.impressions.toLocaleString('vi-VN')} hiển thị
                    </span>
                  </div>

                  <div className="v2-ads__ai-hero-stats">
                    <div>
                      <small>CPV trung bình</small>
                      <strong>{formatMetricCost(googleAgg.averageCpv, reportingCurrency)}</strong>
                    </div>
                    <div>
                      <small>Chi tiêu Ads</small>
                      <strong>{formatCurrency(overview.blended.spend, reportingCurrency)}</strong>
                    </div>
                    <div>
                      <small>Clicks · CTR</small>
                      <strong>
                        {overview.blended.clicks.toLocaleString('vi-VN')} · {overview.blended.ctr.toFixed(2)}%
                      </strong>
                    </div>
                  </div>
                </>
              ) : showGoogleSearchHero && googleAgg ? (
                <>
                  <div className="v2-ads__ai-hero-main">
                    <strong className="v2-ads__ai-hero-num">
                      {googleAgg.totalConversions.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} <small>CV</small>
                    </strong>
                    <span className="v2-ads__ai-hero-meta">
                      CPA {formatMetricCost(googleAgg.cpa, reportingCurrency)} · {overview.blended.clicks.toLocaleString('vi-VN')} click · CTR {overview.blended.ctr.toFixed(2)}%
                    </span>
                  </div>

                  <div className="v2-ads__ai-hero-stats">
                    <div>
                      <small>{googleAgg.searchIS.impressionShare !== null ? 'Search IS' : 'CPC trung bình'}</small>
                      <strong>
                        {googleAgg.searchIS.impressionShare !== null
                          ? `${googleAgg.searchIS.impressionShare.toFixed(1)}%`
                          : formatMetricCost(overview.blended.cpc > 0 ? overview.blended.cpc : null, reportingCurrency)}
                      </strong>
                    </div>
                    <div>
                      <small>Chi tiêu Ads</small>
                      <strong>{formatCurrency(overview.blended.spend, reportingCurrency)}</strong>
                    </div>
                    <div>
                      <small>DS cần (mốc {targetCirPct}%)</small>
                      <strong>
                        {phoneCir.requiredRevenueAtTargetCirVnd !== null
                          ? formatCurrency(phoneCir.requiredRevenueAtTargetCirVnd, 'VND')
                          : '-'}
                      </strong>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="v2-ads__ai-hero-main">
                    <strong className="v2-ads__ai-hero-num">
                      {overview.blended.ctr.toFixed(2)}%
                    </strong>
                    <span className="v2-ads__ai-hero-meta">
                      CTR · {overview.blended.clicks.toLocaleString('vi-VN')} click / {overview.blended.impressions.toLocaleString('vi-VN')} hiển thị
                    </span>
                  </div>

                  <div className="v2-ads__ai-hero-stats">
                    <div>
                      <small>CPC trung bình</small>
                      <strong>
                        {formatMetricCost(overview.blended.cpc > 0 ? overview.blended.cpc : null, reportingCurrency)}
                      </strong>
                    </div>
                    <div>
                      <small>Chi tiêu Ads</small>
                      <strong>{formatCurrency(overview.blended.spend, reportingCurrency)}</strong>
                    </div>
                    <div>
                      <small>DS cần (mốc {targetCirPct}%)</small>
                      <strong>
                        {phoneCir.requiredRevenueAtTargetCirVnd !== null
                          ? formatCurrency(phoneCir.requiredRevenueAtTargetCirVnd, 'VND')
                          : '-'}
                      </strong>
                    </div>
                  </div>
                </>
              )}

              {summary.economics.orderSource === 'pancake_pos' && (
                <div className="v2-ads__pos-strip" aria-label="Tóm tắt doanh thu và Blended POAS toàn shop từ Pancake POS">
                  <span className="v2-ads__pill v2-ads__pill--good">Pancake POS (Toàn shop)</span>
                  <span>
                    <strong>{summary.economics.confirmedOrdersUsed}</strong> xác nhận /{' '}
                    <strong>{summary.economics.deliveredOrdersUsed}</strong> đã giao
                  </span>
                  {summary.economics.mer !== null && (
                    <span>
                      MER <strong>{summary.economics.mer.toFixed(2)}x</strong>
                    </span>
                  )}
                  {summary.economics.blendedPoas !== null && (
                    <span>
                      Blended POAS <strong>{summary.economics.blendedPoas.toFixed(2)}x</strong>
                    </span>
                  )}
                  {overviewIsFiltered && (
                    <span className="v2-ads__pill">Đang bật bộ lọc</span>
                  )}
                  {summary.economics.dataCoverageStatus === 'partial' && (
                    <span className="v2-ads__pill">Chưa chín COD</span>
                  )}
                </div>
              )}

              {platform === 'facebook_ads' && summary.unattributedLeads > 0 && (
                <button
                  type="button"
                  className="v2-ads__ai-blindspot-link"
                  onClick={() => onGoToCampaigns('unmapped')}
                >
                  <StatusIcon className="v2-ads__chip-icon" />
                  +{summary.unattributedLeads.toLocaleString('vi-VN')} SĐT CRM chưa gắn Ads · Bấm để đối soát Page
                </button>
              )}
            </section>

            <section className="v2-ads__panel v2-ads__ai-goals-card" aria-label="Tiến độ mục tiêu KPI">
              <div className="v2-ads__ai-card-head">
                <span className="v2-ads__kpi-label">
                  {isNonMetaPlatform
                    ? `Hồ sơ & Đo lường (${activeChannelHeading})`
                    : `Mục tiêu KPI (Mốc MKT ${targetCirPct}%)`}
                </span>
                <button
                  type="button"
                  className="v2-button v2-button--ghost v2-ads__reset-btn"
                  onClick={onGoToGoals}
                >
                  <SettingsIcon className="v2-ads__btn-icon" />
                  Chỉnh sửa
                </button>
              </div>
              {isNonMetaPlatform ? renderNonMetaGoalsPanel() : renderGoalsProgressRows()}
            </section>
          </div>

          {renderLiveAiPanel(`AI đang phân tích dữ liệu ${activeChannelHeading} & đề xuất bản nháp tối ưu...`)}

          <AdsDailyTrendChart
            key={chartMode}
            daily={overview.daily}
            currency={reportingCurrency}
            mode={chartMode}
            title={platform === 'youtube_ads' && googleSubView !== 'all'
              ? (hasExactDailySplit
                  ? `Xu hướng ${activeChannelHeading} theo ngày (${dateLabel})`
                  : `Xu hướng toàn tài khoản Google Ads theo ngày (${dateLabel} · chưa tách theo loại chiến dịch)`)
              : isNonMetaPlatform
                ? `Xu hướng ${activeChannelHeading} theo ngày (${dateLabel})`
                : `Xu hướng ${CHANNEL_DISPLAY_LABEL[platform]} & SĐT CRM theo ngày (${dateLabel})`}
            showClicksToggle={platform !== 'facebook_ads'}
            hasUnattributedLeads={summary.unattributedLeads > 0}
            canAnalyze={canAnalyze}
            analyzingAi={analyzingAi}
            formatCurrency={formatCurrency}
            formatMetricCost={formatMetricCost}
            formatCompactCurrency={formatCompactCurrency}
            onAiAnalyzeTrend={(focusDate) => {
              void handleSubmitPrompt(
                isNonMetaPlatform
                  ? (focusDate
                      ? `Phân tích biến động chi tiêu, clicks và CTR của ${activeChannelHeading} quanh ngày ${focusDate} và đề xuất tối ưu bản nháp.`
                      : `Phân tích xu hướng chi tiêu, clicks và hiệu suất ${activeChannelHeading} theo ngày trong kỳ hiện tại.`)
                  : (focusDate
                      ? `Phân tích biến động chi tiêu, tin nhắn và SĐT ${CHANNEL_DISPLAY_LABEL[platform]} quanh ngày ${focusDate} và đề xuất tối ưu chiến dịch bản nháp.`
                      : `Phân tích xu hướng chi tiêu, tin nhắn và hiệu suất ${CHANNEL_DISPLAY_LABEL[platform]} theo ngày trong kỳ hiện tại.`),
              );
            }}
          />
        </>
      )}

      {/* ========================================================================
          TIER 4 (SHARED): TOP LIVE CAMPAIGNS WITH 1-CLICK DIRECT AI INTERVENTION
          ======================================================================== */}
      {topCampaigns.length > 0 && (
        <section className="v2-ads__panel v2-ads__top-campaigns" aria-label="Top chiến dịch quảng cáo nổi bật">
          <div className="v2-ads__panel-head">
            <div>
              <h3 className="v2-ads__panel-title">
                {platform === 'all'
                  ? `Top chiến dịch đa kênh (${topCampaigns.length}/${overview.campaigns.length})`
                  : `Top chiến dịch ${activeChannelHeading} (${topCampaigns.length}/${overview.campaigns.length})`}
              </h3>
              <p className="v2-ads__panel-hint">
                Ưu tiên xếp camp vượt KPI lên đầu, kế tiếp theo mức chi tiêu. Bấm Tối ưu AI để AI chẩn đoán và soạn bản nháp xử lý trực tiếp từng chiến dịch.
              </p>
            </div>
            <div className="v2-ads__header-actions">
              {canAnalyze && redCampaignIds.length > 0 && (
                <button
                  type="button"
                  className="v2-button v2-button--primary v2-ads__btn v2-ads__btn--xs"
                  disabled={analyzingAi}
                  onClick={() => onOpenDrawerForCampaigns(redCampaignIds)}
                >
                  <SparkIcon className="v2-ads__btn-icon" />
                  AI xử lý {redCampaignIds.length} camp Đỏ
                </button>
              )}
              <button
                type="button"
                className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                onClick={() => onGoToCampaigns('all')}
              >
                <TrendUpIcon className="v2-ads__btn-icon" />
                Xem tất cả ({overview.campaigns.length})
              </button>
            </div>
          </div>

          <div className="v2-ads__table-wrap">
            <table className="v2-ads__table v2-ads__top-camp-table">
              <thead>
                <tr>
                  <th>Chiến dịch</th>
                  <th className="is-num">Chi tiêu</th>
                  <th className="is-num">
                    {showYouTubeHero
                      ? 'Lượt xem / Click'
                      : showGoogleSearchHero
                        ? 'Click / CV'
                        : isNonMetaPlatform
                          ? 'Click / Hiển thị'
                          : 'Tin / Click'}
                  </th>
                  <th className="is-num">
                    {showYouTubeHero
                      ? 'CPV · View Rate'
                      : showGoogleSearchHero
                        ? 'CPC · CPA / IS%'
                        : isNonMetaPlatform
                          ? 'CPC · CTR'
                          : 'Giá/Tin · CTR · TS'}
                  </th>
                  <th>Trạng thái KPI</th>
                  <th className="is-num">Can thiệp AI</th>
                </tr>
              </thead>
              <tbody>
                {topCampaigns.map((camp) => {
                  const evalItem = summary.evaluationsById[camp.id];
                  const kpiMeta = evalItem ? ADS_KPI_STATUS_META[evalItem.status] : ADS_KPI_STATUS_META.insufficient_data;
                  const googleTypeTag = camp.provider === 'youtube_ads'
                    ? GOOGLE_ADS_CHANNEL_TYPE_LABELS[resolveGoogleChannelType(camp)]
                    : null;
                  const allowQuickMutate = Boolean(
                    canManage
                    && onQuickCampaignAction
                    && !isGoogleAdsMutationLocked(camp.provider),
                  );
                  return (
                    <tr key={camp.id}>
                      <td>
                        <strong className="v2-ads__cell-main">{camp.name}</strong>
                        <span className="v2-ads__cell-sub">
                          {googleTypeTag ?? CHANNEL_SHORT_LABEL[camp.provider]} · {camp.adAccountName}
                          {camp.provider === 'facebook_ads'
                            ? (camp.pageName ? ` · ${camp.pageName}` : ' · Chưa gắn Page')
                            : ''}
                        </span>
                      </td>
                      <td className="is-num">
                        <strong>{formatCurrency(camp.spend, reportingCurrency)}</strong>
                      </td>
                      <td className="is-num">
                        {camp.provider === 'facebook_ads' ? (
                          <>
                            <strong className="v2-ads__cell-main">
                              {camp.messagingConversations.toLocaleString('vi-VN')} tin
                            </strong>
                            <span className="v2-ads__cell-sub">{camp.clicks.toLocaleString('vi-VN')} click</span>
                          </>
                        ) : isYouTubeVideoCampaign(camp) && (camp.videoTrueViewViews ?? 0) > 0 ? (
                          <>
                            <strong className="v2-ads__cell-main">
                              {camp.videoTrueViewViews!.toLocaleString('vi-VN')} lượt xem
                            </strong>
                            <span className="v2-ads__cell-sub">{camp.clicks.toLocaleString('vi-VN')} click</span>
                          </>
                        ) : camp.provider === 'youtube_ads' && (camp.conversions ?? 0) > 0 ? (
                          <>
                            <strong className="v2-ads__cell-main">
                              {camp.clicks.toLocaleString('vi-VN')} click
                            </strong>
                            <span className="v2-ads__cell-sub">
                              {camp.conversions!.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} CV
                            </span>
                          </>
                        ) : (
                          <>
                            <strong className="v2-ads__cell-main">
                              {camp.clicks.toLocaleString('vi-VN')} click
                            </strong>
                            <span className="v2-ads__cell-sub">{camp.impressions.toLocaleString('vi-VN')} hiển thị</span>
                          </>
                        )}
                      </td>
                      <td className="is-num">
                        <span className="v2-ads__matrix-signal">
                          {camp.provider === 'facebook_ads'
                            ? `${formatMetricCost(camp.costPerMessagingConversation, reportingCurrency)} · ${camp.ctr.toFixed(2)}% · TS ${camp.frequency.toFixed(2)}`
                            : isYouTubeVideoCampaign(camp) && (camp.videoTrueViewViews ?? 0) > 0
                              ? `CPV ${formatMetricCost(camp.averageCpv ?? null, reportingCurrency)} · VR ${camp.videoTrueViewViewRate !== null && camp.videoTrueViewViewRate !== undefined ? `${camp.videoTrueViewViewRate.toFixed(1)}%` : '-'}`
                              : camp.provider === 'youtube_ads' && ((camp.conversions ?? 0) > 0 || (camp.searchImpressionShare !== null && camp.searchImpressionShare !== undefined))
                                ? `CPC ${formatMetricCost(camp.cpc > 0 ? camp.cpc : null, reportingCurrency)}${(camp.conversions ?? 0) > 0 ? ` · CPA ${formatMetricCost(camp.costPerConversion ?? null, reportingCurrency)}` : ''}${camp.searchImpressionShare !== null && camp.searchImpressionShare !== undefined ? ` · IS ${camp.searchImpressionShare.toFixed(0)}%` : ''}`
                                : `CPC ${formatMetricCost(camp.cpc > 0 ? camp.cpc : null, reportingCurrency)} · ${camp.ctr.toFixed(2)}%`}
                        </span>
                      </td>
                      <td>
                        <span className={`v2-ads__pill ${kpiMeta.tone !== 'neutral' ? `v2-ads__pill--${kpiMeta.tone}` : ''}`}>
                          {kpiMeta.label}
                        </span>
                      </td>
                      <td className="is-num">
                        <div className="v2-ads__row-actions">
                          {allowQuickMutate && (() => {
                            const upper = camp.status.trim().toUpperCase();
                            const isActive = upper === 'ACTIVE' || upper === 'ENABLED';
                            const isPaused = upper === 'PAUSED' || upper === 'DISABLE' || upper === 'DISABLED';
                            return (
                              <>
                                {(isActive || isPaused) && (
                                  <button
                                    type="button"
                                    className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                                    aria-label={isActive ? `Tạm dừng ${camp.name}` : `Bật lại ${camp.name}`}
                                    onClick={() => onQuickCampaignAction(camp, isActive ? 'pause_campaign' : 'enable_campaign')}
                                  >
                                    {isActive ? 'Tạm dừng' : 'Bật lại'}
                                  </button>
                                )}
                                {camp.dailyBudget !== null && camp.dailyBudget > 0 && (
                                  <button
                                    type="button"
                                    className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                                    aria-label={`Sửa ngân sách ${camp.name}`}
                                    onClick={() => onQuickCampaignAction(camp, 'update_daily_budget')}
                                  >
                                    Sửa NS
                                  </button>
                                )}
                              </>
                            );
                          })()}
                          <button
                            type="button"
                            className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                            disabled={!canAnalyze || analyzingAi}
                            aria-label={`AI tối ưu chiến dịch ${camp.name}`}
                            onClick={() => onOpenDrawerForCampaigns([camp.id])}
                          >
                            <SparkIcon className="v2-ads__btn-icon" />
                            Tối ưu AI
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* ========================================================================
          TIER 5: DIRECT AI COPILOT COMMAND DECK & PRIORITIZED ACTION QUEUE
          ======================================================================== */}
      <section className="v2-ads__panel v2-ads__ai-inbox" aria-label="Trung tâm can thiệp AI và đề xuất tối ưu">
        <div className="v2-ads__panel-head">
          <div>
            <h3 className="v2-ads__panel-title">
              <SparkIcon className="v2-ads__btn-icon" />{' '}
              Trung tâm Can thiệp AI ({activeCards.length} đề xuất cần xử lý)
            </h3>
            <p className="v2-ads__panel-hint">
              {isGoogleAdsMutationLocked(platform)
                ? `AI chẩn đoán theo ${channelSkills.length} skill SHA-256 dành riêng cho Google & YouTube ở chế độ chỉ đọc an toàn (Pha 0, chưa bật chỉnh trực tiếp chiến dịch).`
                : canManage
                  ? `AI chẩn đoán theo ${channelSkills.length} skill SHA-256${platform === 'all' ? ' (tự chọn đúng kênh khi phân tích)' : ''} và đề xuất chỉnh ngân sách / tạm dừng an toàn (+30% tối đa/24h). Thay đổi chỉ áp dụng thật sau khi bạn bấm Duyệt & Áp dụng.`
                  : `AI chẩn đoán theo ${channelSkills.length} skill SHA-256 ở chế độ chỉ xem. Chỉ Chủ workspace hoặc Quản trị mới có quyền áp dụng thay đổi lên chiến dịch.`}
            </p>
          </div>
          <div className="v2-ads__header-actions">
            <button
              type="button"
              className="v2-ads__meta-chip v2-ads__pill-btn"
              aria-expanded={showSkillsPopover}
              onClick={() => setShowSkillsPopover((v) => !v)}
            >
              <CostIcon className="v2-ads__chip-icon" />
              {channelSkills.length} skill SHA-256
            </button>
            <button
              type="button"
              className="v2-button v2-button--ghost v2-ads__reset-btn"
              onClick={() => onGoToCampaigns(summary.counts.not_met > 0 ? 'kpi_not_met' : 'all')}
            >
              <TrendUpIcon className="v2-ads__btn-icon" />
              Xem bảng chiến dịch
            </button>
          </div>
        </div>

        {showSkillsPopover && channelSkills.length > 0 && (
          <div className="v2-ads__skills-bar v2-ads__skills-bar--compact">
            {channelSkills.map((s) => (
              <span key={s.id} className="v2-ads__skill-chip" title={s.description}>
                <strong>{s.id}</strong>
                <small>v{s.version} · {s.sha256Short}</small>
              </span>
            ))}
          </div>
        )}

        <div className="v2-ads__inline-prompt v2-ads__inline-prompt--top">
          <form
            className="v2-ads__inline-prompt-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSubmitPrompt();
            }}
          >
            <input
              type="text"
              className="v2-ads__inline-prompt-input"
              aria-label="Ra lệnh AI tối ưu quảng cáo bằng 1 câu"
              placeholder={channelProfile.inputPlaceholder}
              disabled={!canAnalyze || analyzingAi}
              value={promptInput}
              onChange={(e) => setPromptInput(e.currentTarget.value)}
            />
            <button
              type="submit"
              className="v2-button v2-button--primary v2-ads__btn"
              disabled={!canAnalyze || analyzingAi || !promptInput.trim()}
            >
              <SparkIcon className="v2-ads__btn-icon" />
              {analyzingAi ? 'Đang chạy...' : 'Chạy AI'}
            </button>
          </form>

          <div className="v2-ads__prompt-chips">
            {channelPrompts.map((item) => (
              <button
                key={item.id}
                type="button"
                className="v2-ads__filter-chip"
                disabled={analyzingAi || !canAnalyze}
                onClick={() => { void handleSubmitPrompt(item.prompt); }}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="v2-ads__ai-inbox-head">
          <div
            className="v2-project-tabs v2-ads__segment-tabs"
            role="tablist"
            aria-label="Bộ lọc hộp đề xuất AI"
            onKeyDown={(e) => {
              const order: InboxTab[] = ['active', 'saved', 'dismissed'];
              const idx = order.indexOf(inboxTab);
              if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                e.preventDefault();
                const next = e.key === 'ArrowRight'
                  ? order[(idx + 1) % order.length]
                  : order[(idx - 1 + order.length) % order.length];
                setInboxTab(next);
                document.getElementById(`v2-ads-inbox-tab-${next}`)?.focus();
              }
            }}
          >
            <button
              id="v2-ads-inbox-tab-active"
              type="button"
              role="tab"
              tabIndex={inboxTab === 'active' ? 0 : -1}
              aria-selected={inboxTab === 'active'}
              aria-controls="v2-ads-inbox-panel"
              className={`v2-tab${inboxTab === 'active' ? ' is-active' : ''}`}
              onClick={() => setInboxTab('active')}
            >
              Cần xử lý ({activeCards.length})
            </button>
            <button
              id="v2-ads-inbox-tab-saved"
              type="button"
              role="tab"
              tabIndex={inboxTab === 'saved' ? 0 : -1}
              aria-selected={inboxTab === 'saved'}
              aria-controls="v2-ads-inbox-panel"
              className={`v2-tab${inboxTab === 'saved' ? ' is-active' : ''}`}
              onClick={() => setInboxTab('saved')}
            >
              Đã lưu ({savedCards.length})
            </button>
            <button
              id="v2-ads-inbox-tab-dismissed"
              type="button"
              role="tab"
              tabIndex={inboxTab === 'dismissed' ? 0 : -1}
              aria-selected={inboxTab === 'dismissed'}
              aria-controls="v2-ads-inbox-panel"
              className={`v2-tab${inboxTab === 'dismissed' ? ' is-active' : ''}`}
              onClick={() => setInboxTab('dismissed')}
            >
              Đã ẩn ({dismissedCards.length})
            </button>
          </div>
        </div>

        <div
          id="v2-ads-inbox-panel"
          role="tabpanel"
          aria-labelledby={`v2-ads-inbox-tab-${inboxTab}`}
        >
          {visibleCards.length === 0 ? (
            <div className="v2-ads__empty-inline">
              {inboxTab === 'active'
                ? 'Không có đề xuất tồn đọng. Bạn có thể ra lệnh AI ở trên hoặc bấm Tối ưu AI ngay trên từng chiến dịch.'
                : inboxTab === 'saved'
                  ? 'Chưa có bài học nào được lưu trong phiên này.'
                  : 'Chưa có đề xuất nào bị ẩn.'}
            </div>
          ) : (
            <div className="v2-ads__action-queue">
              {visibleCards.map((card) => {
                const prio = PRIORITY_META[card.priority];
                const isSaved = savedLessonIds.has(card.id);
                const isDismissed = dismissedIds.has(card.id);
                const proposal = card.executableAction ?? null;
                const needsWriteScope = Boolean(
                  proposal && canMutateByProvider?.[proposal.provider] !== true,
                );
                const proposalSummary = proposal
                  ? (proposal.action === 'pause_campaign'
                    ? 'Đề xuất: Tạm dừng'
                    : proposal.action === 'enable_campaign'
                      ? 'Đề xuất: Bật lại'
                      : `Đề xuất: NS ngày ${proposal.deltaPct !== null && proposal.deltaPct !== undefined ? `${proposal.deltaPct > 0 ? `+${proposal.deltaPct}` : proposal.deltaPct}%` : ''}`)
                  : null;
                return (
                  <article key={card.id} className="v2-ads__queue-row">
                    <div className="v2-ads__queue-main">
                      <div className="v2-ads__queue-title-line">
                        <span className={`v2-ads__pill v2-ads__pill--${prio.tone}`}>{prio.label}</span>
                        <strong>{card.title}</strong>
                        {card.targetCampaignName && (
                          <span className="v2-ads__pill">{card.targetCampaignName}</span>
                        )}
                        <span className="v2-ads__draft-tag">
                          {proposalSummary ?? 'Chỉ bản nháp'}
                        </span>
                      </div>
                      <p className="v2-ads__queue-obs">{card.observation}</p>
                      <p className="v2-ads__queue-rec">
                        <strong>Gợi ý:</strong> {card.proposedChange}
                      </p>
                    </div>

                    <div className="v2-ads__queue-actions">
                      {proposal && canManage && onExecuteProposal && !isGoogleAdsMutationLocked(proposal.provider) && (
                        needsWriteScope && onConnectProvider ? (
                          <button
                            type="button"
                            className="v2-button v2-button--primary v2-ads__reset-btn"
                            onClick={() => onConnectProvider(proposal.provider)}
                          >
                            Cấp quyền sửa ({CHANNEL_SHORT_LABEL[proposal.provider]})
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="v2-button v2-button--primary v2-ads__reset-btn"
                            onClick={() => onExecuteProposal(proposal)}
                          >
                            <SparkIcon className="v2-ads__btn-icon" />
                            Duyệt &amp; Áp dụng
                          </button>
                        )
                      )}
                      <button
                        type="button"
                        className={`v2-button ${proposal && canManage && onExecuteProposal ? 'v2-button--ghost' : 'v2-button--primary'} v2-ads__reset-btn`}
                        disabled={analyzingAi}
                        onClick={() => onOpenDrawerForCampaigns(card.targetCampaignId ? [card.targetCampaignId] : [])}
                      >
                        <SparkIcon className="v2-ads__btn-icon" />
                        Chi tiết AI
                      </button>
                      {canAnalyze && (
                        <button
                          type="button"
                          className="v2-button v2-button--ghost v2-ads__reset-btn"
                          disabled={savingLessonId === card.id || isSaved}
                          onClick={() => { void onSaveLesson(card); }}
                        >
                          {isSaved ? 'Đã lưu' : savingLessonId === card.id ? 'Đang lưu...' : 'Lưu'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="v2-button v2-button--ghost v2-ads__reset-btn"
                        onClick={() => toggleDismiss(card.id)}
                      >
                        {isDismissed ? 'Khôi phục' : 'Ẩn'}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {recentAudits.length > 0 && (
        <section className="v2-ads__panel v2-ads__audit-panel" aria-label="Lịch sử áp dụng AI và hoàn tác">
          <div className="v2-ads__panel-head">
            <div>
              <h3 className="v2-ads__panel-title">Lịch sử áp dụng AI &amp; Hoàn tác ({recentAudits.length})</h3>
              <p className="v2-ads__panel-hint">
                Nhật ký bất biến mọi thao tác duyệt chỉnh chiến dịch. Hỗ trợ Hoàn tác 1 chạm trong 24 giờ.
              </p>
            </div>
          </div>
          <div className="v2-ads__audit-list">
            {(() => {
              // Block duplicate Undo whenever a revert is already succeeded, pending, or unknown
              const blockedRevertIds = new Set(
                recentAudits
                  .filter(
                    (a) =>
                      (a.status === 'succeeded' || a.status === 'pending' || a.status === 'unknown')
                      && a.revertsAuditId,
                  )
                  .map((a) => a.revertsAuditId!),
              );
              const succeededRevertIds = new Set(
                recentAudits
                  .filter((a) => a.status === 'succeeded' && a.revertsAuditId)
                  .map((a) => a.revertsAuditId!),
              );
              return recentAudits.slice(0, 8).map((audit) => {
                const cur = audit.currency ?? 'VND';
                const actionText =
                  audit.action === 'pause_campaign'
                    ? 'Tạm dừng'
                    : audit.action === 'enable_campaign'
                      ? 'Bật lại'
                      : 'Chỉnh NS ngày';
                const valueDiff =
                  audit.action === 'update_daily_budget'
                    ? `${typeof audit.previousValue.dailyBudget === 'number' ? formatCurrency(audit.previousValue.dailyBudget, cur) : '-'} -> ${typeof audit.newValue.dailyBudget === 'number' ? formatCurrency(audit.newValue.dailyBudget, cur) : '-'}`
                    : `${audit.previousValue.status ?? '-'} -> ${audit.newValue.status ?? '-'}`;
                const statusTone =
                  audit.status === 'succeeded'
                    ? 'good'
                    : audit.status === 'failed'
                      ? 'danger'
                      : 'warn';
                const statusLabel =
                  audit.status === 'succeeded'
                    ? 'Đã áp dụng'
                    : audit.status === 'failed'
                      ? 'Thất bại'
                      : audit.status === 'unknown'
                        ? 'Cần đối chiếu'
                        : 'Đang xử lý';
                const within24h = Number.isFinite(Date.parse(audit.createdAt))
                  && (Date.now() - Date.parse(audit.createdAt) <= 24 * 60 * 60_000);
                const alreadyReverted = succeededRevertIds.has(audit.id);
                const revertInFlightOrUncertain = !alreadyReverted && blockedRevertIds.has(audit.id);
                const hasBudgetPrior = audit.action !== 'update_daily_budget'
                  || (typeof audit.previousValue.dailyBudget === 'number' && audit.previousValue.dailyBudget > 0);
                // Hide Undo if the live campaign already equals audit.previousValue
                const liveCamp = overview.campaigns.find(
                  (c) => c.provider === audit.provider && c.adAccountId === audit.accountId && c.id === audit.campaignId,
                );
                const liveAlreadyAtPrior = (() => {
                  if (!liveCamp) return false;
                  if (audit.action === 'update_daily_budget') {
                    return (
                      typeof liveCamp.dailyBudget === 'number'
                      && typeof audit.previousValue.dailyBudget === 'number'
                      && Math.abs(liveCamp.dailyBudget - audit.previousValue.dailyBudget) < 0.01
                    );
                  }
                  const priorStatus = audit.previousValue.status?.toUpperCase();
                  const liveStatus = liveCamp.status.trim().toUpperCase();
                  if (priorStatus === 'ACTIVE') return liveStatus === 'ACTIVE' || liveStatus === 'ENABLED';
                  if (priorStatus === 'PAUSED') return liveStatus === 'PAUSED' || liveStatus === 'DISABLE' || liveStatus === 'DISABLED';
                  return false;
                })();
                const canUndo = Boolean(
                  canManage
                  && onUndoAudit
                  && !isGoogleAdsMutationLocked(audit.provider)
                  && audit.status === 'succeeded'
                  && within24h
                  && !alreadyReverted
                  && !revertInFlightOrUncertain
                  && !audit.revertsAuditId
                  && hasBudgetPrior
                  && !liveAlreadyAtPrior,
                );
                return (
                  <div key={audit.id} className="v2-ads__audit-row">
                    <div className="v2-ads__audit-main">
                      <div className="v2-ads__queue-title-line">
                        <span className={`v2-ads__pill v2-ads__pill--${statusTone}`}>{statusLabel}</span>
                        <span className="v2-ads__pill">{CHANNEL_SHORT_LABEL[audit.provider]}</span>
                        <strong>{audit.campaignName}</strong>
                        <span className="v2-ads__draft-tag">{actionText}: {valueDiff}</span>
                        {audit.revertsAuditId && <span className="v2-ads__pill">Hoàn tác</span>}
                        {alreadyReverted && <span className="v2-ads__pill">Đã hoàn tác</span>}
                        {revertInFlightOrUncertain && <span className="v2-ads__pill v2-ads__pill--warn">Đang hoàn tác</span>}
                      </div>
                      <p className="v2-ads__queue-obs">
                        {audit.reason} · {new Date(audit.createdAt).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })}
                      </p>
                    </div>
                    {canUndo && (
                      <button
                        type="button"
                        className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                        onClick={() => onUndoAudit!(audit)}
                      >
                        Hoàn tác
                      </button>
                    )}
                  </div>
                );
              });
            })()}
          </div>
        </section>
      )}
    </div>
  );
}
