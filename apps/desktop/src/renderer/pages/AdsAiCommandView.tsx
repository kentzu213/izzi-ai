import { useMemo, useState } from 'react';
import {
  ADS_KPI_STATUS_META,
  ADS_ONE_CLICK_PROMPTS,
  type AdsDraftActionCard,
  type AdsOptimizationAnalysisResult,
  type AdsOptimizerSkillSummary,
  type AdsWatchSchedulerSnapshot,
  type AdsWorkspaceOptimizerConfig,
  diagnoseAdsSnapshot,
} from '../../shared/marketing-ads-optimizer';
import {
  ADS_DATE_PRESET_LABELS,
  type AdsOverviewPayload,
  type AdsProvider,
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

export interface AdsAiCommandViewProps {
  overview: AdsOverviewPayload | null;
  config: AdsWorkspaceOptimizerConfig;
  watchSnapshot?: AdsWatchSchedulerSnapshot | null;
  platform: AdsProvider | 'all';
  vndMultiplier: number | null;
  reportingCurrency: string;
  canAnalyze: boolean;
  skills: AdsOptimizerSkillSummary[];
  analyzingAi: boolean;
  analysisResult: AdsOptimizationAnalysisResult | null;
  analysisError: string | null;
  savingLessonId: string | null;
  savedLessonIds: ReadonlySet<string>;
  formatCurrency: (amount: number, currency: string) => string;
  formatMetricCost: (amount: number | null, currency: string) => string;
  onSelectPlatform: (next: AdsProvider | 'all') => void;
  onRunInlinePrompt: (prompt: string) => Promise<boolean>;
  onOpenDrawerForCampaigns: (campaignIds: string[]) => void;
  onOpenDrawerFullAnalysis: () => void;
  onSaveLesson: (card: AdsDraftActionCard) => Promise<void>;
  onGoToGoals: () => void;
  onGoToCampaigns: (filter?: 'all' | 'kpi_not_met' | 'unmapped') => void;
  onClearAnalysis: () => void;
}

const CHANNEL_DISPLAY_LABEL: Readonly<Record<AdsProvider, string>> = {
  facebook_ads: 'Facebook Ads',
  youtube_ads: 'Google & YouTube Ads',
  tiktok_ads: 'TikTok Ads',
};

function describeChannelPrimarySignal(
  ch: UnifiedChannelRollup,
  reportingCurrency: string,
  formatMetricCost: (amount: number | null, currency: string) => string,
): string {
  if (ch.status !== 'connected') {
    if (ch.provider === 'youtube_ads') return 'Clicks · CPC · View YouTube';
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

function clampPct(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(100, Math.max(4, Math.round(value)));
}

export function AdsAiCommandView({
  overview,
  config,
  watchSnapshot = null,
  platform,
  vndMultiplier,
  reportingCurrency,
  canAnalyze,
  skills,
  analyzingAi,
  analysisResult,
  analysisError,
  savingLessonId,
  savedLessonIds,
  formatCurrency,
  formatMetricCost,
  onSelectPlatform,
  onRunInlinePrompt,
  onOpenDrawerForCampaigns,
  onOpenDrawerFullAnalysis,
  onSaveLesson,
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
          <h3>Chưa có dữ liệu quảng cáo để AI phân tích</h3>
          <p>Kết nối Facebook Ads hoặc chọn lại khoảng thời gian để xem tóm tắt Tỷ lệ ra SĐT và đề xuất tối ưu.</p>
        </div>
      </section>
    );
  }

  const overallMeta = ADS_KPI_STATUS_META[phoneCir.overallStatus];
  const dateLabel = ADS_DATE_PRESET_LABELS[overview.datePreset];
  const msgs = overview.blended.messagingConversations ?? 0;

  const overallInsufficient = phoneCir.overallStatus === 'insufficient_data';

  // Goal bar 1: Phone capture rate (neutralized when Socrates attribution/sample gate marks account insufficient_data)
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

  // Goal bar 2: Cost per Phone vs unified fail threshold (neutralized when account is insufficient_data)
  const cppActual = phoneCir.actualCostPerPhoneVnd;
  const cppCap = phoneCir.effectiveCostPerPhoneCapVnd;
  const cppFail = phoneCir.failCostPerPhoneCapVnd;
  const cppFill = cppActual !== null && cppCap > 0
    ? clampPct((cppActual / cppCap) * 100)
    : 0;
  const cppTone =
    overallInsufficient || cppActual === null
      ? 'neutral'
      : cppActual <= phoneCir.goodCostPerPhoneCapVnd
        ? 'good'
        : cppActual <= cppFail
          ? 'warn'
          : 'danger';

  // Goal bar 3: Estimated MKT Cost % (when Cách B configured) OR campaign KPI pass ratio
  const totalEvalCamps = summary.counts.good + summary.counts.met + summary.counts.not_met;
  const passingCamps = summary.counts.good + summary.counts.met;
  const hasEstimatedCir = phoneCir.estimatedMarketingCostPct !== null;
  const thirdBarFill = hasEstimatedCir
    ? clampPct((phoneCir.estimatedMarketingCostPct! / phoneCir.targetMarketingCostPct) * 100)
    : (totalEvalCamps > 0 ? clampPct((passingCamps / totalEvalCamps) * 100) : 0);
  const thirdBarTone = hasEstimatedCir
    ? (overallInsufficient
      ? 'neutral'
      : phoneCir.estimatedMarketingCostPct! <= phoneCir.targetMarketingCostPct * 0.75
        ? 'good'
        : phoneCir.estimatedMarketingCostPct! <= phoneCir.targetMarketingCostPct
          ? 'warn'
          : 'danger')
    : (totalEvalCamps === 0
      ? 'neutral'
      : summary.counts.not_met === 0
        ? 'good'
        : passingCamps >= summary.counts.not_met
          ? 'warn'
          : 'danger');

  return (
    <div className="v2-ads__ai-home">
      {/* Row 1: Madgicx-style Greeting & Primary AI CTA */}
      <div className="v2-ads__ai-greeting">
        <div>
          <h3 className="v2-ads__ai-greeting-title">
            {activeCards.length > 0
              ? `Hôm nay có ${activeCards.length} việc AI đề xuất cho bạn`
              : 'Tài khoản đang ổn định, chưa có đề xuất khẩn'}
          </h3>
          <p className="v2-ads__ai-greeting-sub">
            Kỳ {dateLabel} · Chi {formatCurrency(overview.blended.spend, reportingCurrency)} ·{' '}
            {summary.attributedLeads.toLocaleString('vi-VN')} SĐT đối soát
            {captureActual !== null ? ` (${captureActual.toFixed(1)}%)` : ''}
            {phoneCir.requiredRevenueAtTargetCirVnd !== null
              ? ` · Doanh số cần mốc ${phoneCir.targetMarketingCostPct}%: ${formatCurrency(phoneCir.requiredRevenueAtTargetCirVnd, 'VND')}`
              : ''}
          </p>
        </div>
        <div className="v2-ads__header-actions">
          <button
            type="button"
            className="v2-button v2-button--primary v2-ads__btn"
            disabled={!canAnalyze || analyzingAi}
            onClick={() => { void handleSubmitPrompt(ADS_ONE_CLICK_PROMPTS[0].prompt); }}
          >
            <SparkIcon className="v2-ads__btn-icon" />
            {analyzingAi ? 'AI đang phân tích...' : 'Phân tích AI ngay'}
          </button>
        </div>
      </div>

      {/* Watchdog Alert Strip (shown when latest background scan reported red alerts) */}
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

      {/* Row 2: Clean 2-Card Top Grid (Left: Phone Hero + 15% CIR, Right: 3 Horizontal Goal Bars) */}
      <div className="v2-ads__ai-cards-2col">
        <section className="v2-ads__panel v2-ads__ai-hero-card" aria-label="Hiệu suất SĐT và mốc chi phí Marketing">
          <div className="v2-ads__ai-card-head">
            <span className="v2-ads__kpi-label">Tỷ lệ ra SĐT (Chỉ số chính)</span>
            <span className={`v2-ads__pill ${overallMeta.tone !== 'neutral' ? `v2-ads__pill--${overallMeta.tone}` : ''}`}>
              {overallMeta.label}
            </span>
          </div>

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
              <small>DS cần (mốc {phoneCir.targetMarketingCostPct}%)</small>
              <strong>
                {phoneCir.requiredRevenueAtTargetCirVnd !== null
                  ? formatCurrency(phoneCir.requiredRevenueAtTargetCirVnd, 'VND')
                  : '-'}
              </strong>
            </div>
          </div>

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
              {summary.economics.dataCoverageStatus === 'partial' && (
                <span className="v2-ads__pill">
                  {platform !== 'all' || overview.accountId !== null || overview.pageId !== null
                    ? 'Đang bật bộ lọc'
                    : 'Chưa chín COD'}
                </span>
              )}
            </div>
          )}

          {summary.unattributedLeads > 0 && (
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
              Mục tiêu KPI (Mốc MKT {phoneCir.targetMarketingCostPct}%)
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
                  Giá / SĐT {phoneCir.capSource === 'cir_formula' ? `(Trần ${phoneCir.targetMarketingCostPct}%)` : '(Mục tiêu)'}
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
                  ? `Công thức Cách B: AOV ${formatCurrency(phoneCir.avgOrderValueVnd, 'VND')} x Chốt ${phoneCir.phoneCloseRatePct}% x ${phoneCir.targetMarketingCostPct}%`
                  : 'Chưa nhập AOV & % chốt SĐT · Bấm Chỉnh sửa để tự tính trần 15%'}
              </span>
            </div>

            <div className="v2-ads__goal-row">
              <div className="v2-ads__goal-meta">
                <span>
                  {hasEstimatedCir
                    ? `% Chi phí MKT ước tính (từ SĐT)`
                    : 'Chiến dịch đạt KPI'}
                </span>
                <strong>
                  {hasEstimatedCir
                    ? (
                      <>
                        {phoneCir.estimatedMarketingCostPct!.toFixed(1)}%
                        <small> / &le; {phoneCir.targetMarketingCostPct}%</small>
                      </>
                    )
                    : (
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
        </section>
      </div>

      {/* Row 2B: Omnichannel Comparison Matrix (ONLY on "Tất cả kênh"; FB Ads view stays 100% pure) */}
      {platform === 'all' && overview.channels.length > 0 && (() => {
        const totalChannelSpend = overview.channels.reduce((sum, ch) => sum + Math.max(0, ch.spend || 0), 0);
        const targetCirPct = Math.max(1, Math.min(80, phoneCir.targetMarketingCostPct || 15));
        const attributionIncomplete = (summary.unattributedRatioPct ?? 0) >= 40;
        const connectedCount = overview.channels.filter((ch) => ch.status === 'connected').length;

        return (
          <section className="v2-ads__panel v2-ads__channel-matrix" aria-label="So sánh hiệu suất đa kênh quảng cáo">
            <div className="v2-ads__panel-head">
              <div>
                <h3 className="v2-ads__panel-title">Ma trận so sánh đa kênh ({connectedCount}/{overview.channels.length} kênh đang nối)</h3>
                <p className="v2-ads__panel-hint">
                  Bấm vào từng kênh để mở báo cáo chuyên sâu theo chỉ số đặc thù. SĐT/Lead tổng hợp neo theo CRM thực (không cộng trùng chuyển đổi tự báo cáo).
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
                    <th>Tín hiệu đặc thù kênh</th>
                    <th className="is-num">SĐT CRM</th>
                    <th className="is-num v2-ads__col-decision">Giá / SĐT</th>
                    <th className="is-num v2-ads__col-decision">DS cần ({targetCirPct}%)</th>
                    <th className="is-num">Góc nhìn sâu</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.channels.map((ch) => {
                    const isConnected = ch.status === 'connected';
                    const sharePct = totalChannelSpend > 0 && ch.spend > 0
                      ? Math.round((ch.spend / totalChannelSpend) * 100)
                      : 0;
                    const chSpendVnd = vndMultiplier !== null ? ch.spend * vndMultiplier : null;
                    const chRequiredRev = chSpendVnd !== null && chSpendVnd > 0
                      ? Math.round(chSpendVnd / (targetCirPct / 100))
                      : null;
                    const chCppVnd = vndMultiplier !== null && ch.costPerPhoneLead !== null
                      ? ch.costPerPhoneLead * vndMultiplier
                      : null;
                    const chCppTone =
                      !isConnected || overallInsufficient || attributionIncomplete || chCppVnd === null
                        ? ''
                        : chCppVnd <= phoneCir.goodCostPerPhoneCapVnd
                          ? 'v2-ads__text-good'
                          : chCppVnd <= phoneCir.failCostPerPhoneCapVnd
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
                                  ? `${ch.adAccountsCount} TKQC · ${ch.activeCampaignsCount} CD chạy`
                                  : 'Chưa cấu hình OAuth máy chủ'}
                              </span>
                            </div>
                          </div>
                        </td>
                        <td className="is-num">
                          <strong>{isConnected ? formatCurrency(ch.spend, reportingCurrency) : '-'}</strong>
                          {isConnected && totalChannelSpend > 0 && (
                            <div className="v2-ads__share-wrap">
                              <span className="v2-ads__cell-sub">{sharePct}%</span>
                              <span className="v2-ads__share-bar" aria-hidden="true">
                                <span style={{ width: `${clampPct(sharePct)}%` }} />
                              </span>
                            </div>
                          )}
                        </td>
                        <td>
                          <span className="v2-ads__matrix-signal">
                            {describeChannelPrimarySignal(ch, reportingCurrency, formatMetricCost)}
                          </span>
                        </td>
                        <td className="is-num">
                          <strong>
                            {isConnected && ch.crmPhoneLeads !== null
                              ? `${ch.crmPhoneLeads.toLocaleString('vi-VN')} SĐT`
                              : '-'}
                          </strong>
                        </td>
                        <td className="is-num v2-ads__col-decision">
                          <strong className={chCppTone}>
                            {isConnected ? formatMetricCost(ch.costPerPhoneLead, reportingCurrency) : '-'}
                          </strong>
                        </td>
                        <td className="is-num v2-ads__col-decision">
                          {chRequiredRev !== null ? formatCurrency(chRequiredRev, 'VND') : '-'}
                        </td>
                        <td className="is-num">
                          <button
                            type="button"
                            className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                            aria-label={isConnected ? `Mở báo cáo ${ch.label}` : `Xem cấu trúc ${ch.label}`}
                            onClick={() => onSelectPlatform(ch.provider)}
                          >
                            {isConnected ? 'Mở báo cáo' : 'Xem cấu trúc'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        );
      })()}

      {/* Row 3: Madgicx Action Queue + AdScale Inline 1-Prompt */}
      <section className="v2-ads__panel v2-ads__ai-inbox" aria-label="Danh sách việc AI đề xuất">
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

          <div className="v2-ads__header-actions">
            <button
              type="button"
              className="v2-ads__meta-chip v2-ads__pill-btn"
              aria-expanded={showSkillsPopover}
              onClick={() => setShowSkillsPopover((v) => !v)}
            >
              <CostIcon className="v2-ads__chip-icon" />
              {skills.length} skill SHA-256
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

        {showSkillsPopover && skills.length > 0 && (
          <div className="v2-ads__skills-bar v2-ads__skills-bar--compact">
            {skills.map((s) => (
              <span key={s.id} className="v2-ads__skill-chip" title={s.description}>
                <strong>{s.id}</strong>
                <small>v{s.version} · {s.sha256Short}</small>
              </span>
            ))}
          </div>
        )}

        <div
          id="v2-ads-inbox-panel"
          role="tabpanel"
          aria-labelledby={`v2-ads-inbox-tab-${inboxTab}`}
        >
        {visibleCards.length === 0 ? (
          <div className="v2-ads__empty-inline">
            {inboxTab === 'active'
              ? 'Không có đề xuất tồn đọng. Bạn có thể hỏi AI bên dưới hoặc mở tab Chiến dịch & Page để xem chi tiết.'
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
              return (
                <article key={card.id} className="v2-ads__queue-row">
                  <div className="v2-ads__queue-main">
                    <div className="v2-ads__queue-title-line">
                      <span className={`v2-ads__pill v2-ads__pill--${prio.tone}`}>{prio.label}</span>
                      <strong>{card.title}</strong>
                      {card.targetCampaignName && (
                        <span className="v2-ads__pill">{card.targetCampaignName}</span>
                      )}
                      <span className="v2-ads__draft-tag">Chỉ bản nháp</span>
                    </div>
                    <p className="v2-ads__queue-obs">{card.observation}</p>
                    <p className="v2-ads__queue-rec">
                      <strong>Gợi ý:</strong> {card.proposedChange}
                    </p>
                  </div>

                  <div className="v2-ads__queue-actions">
                    <button
                      type="button"
                      className="v2-button v2-button--primary v2-ads__reset-btn"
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

        {/* Inline AI Answer Card (when triggered from 1-Prompt bar) */}
        {analysisError && (
          <div className="cmr-alert cmr-alert--error v2-ads__banner" role="alert">
            <span>{analysisError}</span>
          </div>
        )}

        {analysisResult && (
          <div className="v2-ads__inline-synthesis" role="region" aria-label="Kết quả phân tích AI">
            <div className="v2-ads__inline-synthesis-head">
              <strong>
                <SparkIcon className="v2-ads__btn-icon" />
                Kết luận AI ({analysisResult.scopeLabel})
              </strong>
              <div className="v2-ads__header-actions">
                <button
                  type="button"
                  className="v2-button v2-button--ghost v2-ads__reset-btn"
                  onClick={onOpenDrawerFullAnalysis}
                >
                  Mở đầy đủ 5 tầng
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
        )}

        {/* AdScale-style 1-Prompt Bar pinned at bottom of inbox */}
        <div className="v2-ads__inline-prompt">
          <div className="v2-ads__prompt-chips">
            {ADS_ONE_CLICK_PROMPTS.map((item) => (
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
              aria-label="Hỏi AI tối ưu quảng cáo bằng 1 câu lệnh"
              placeholder="Hỏi AI tối ưu chiến dịch, tỷ lệ ra SĐT hoặc mốc chi phí MKT 15%..."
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
              {analyzingAi ? 'Đang chạy...' : 'Hỏi AI'}
            </button>
          </form>
        </div>
      </section>
    </div>
  );
}
