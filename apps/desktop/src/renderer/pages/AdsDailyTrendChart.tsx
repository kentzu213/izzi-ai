import { useEffect, useMemo, useRef, useState } from 'react';
import type { AdsDailyPoint, AdsOverviewPayload } from '../../shared/marketing-ads-types';
import { SparkIcon } from '../components/AppIcons';

export type AdsDailyTrendChartMode = 'messenger' | 'performance' | 'google_search' | 'youtube_video';

export interface AdsDailyTrendChartProps {
  daily: AdsOverviewPayload['daily'];
  currency: string;
  title?: string;
  /** 'messenger' for Facebook/Omnichannel CRM flow; 'google_search' for Search/PMax Conversions + Clicks; 'youtube_video' for TrueView Views + Clicks; 'performance' for TikTok/generic Spend + Clicks + Impressions. */
  mode?: AdsDailyTrendChartMode;
  showClicksToggle?: boolean;
  /** True when workspace has unattributed CRM leads so daily crmPhoneLeads reflects total CRM (not Ads-only). */
  hasUnattributedLeads?: boolean;
  canAnalyze?: boolean;
  analyzingAi?: boolean;
  formatCurrency: (amount: number, currency: string) => string;
  formatMetricCost: (amount: number | null, currency: string) => string;
  formatCompactCurrency: (amount: number, currency: string) => string;
  onAiAnalyzeTrend?: (focusDate: string | null) => void;
}

export function resolveChartFocusDate(
  daily: readonly AdsDailyPoint[],
  pinnedDate: string | null,
): string | null {
  if (!pinnedDate) return null;
  return daily.some((pt) => pt.date === pinnedDate) ? pinnedDate : null;
}

export function AdsDailyTrendChart({
  daily,
  currency,
  title,
  mode = 'messenger',
  showClicksToggle = false,
  hasUnattributedLeads = false,
  canAnalyze = false,
  analyzingAi = false,
  formatCurrency,
  formatMetricCost,
  formatCompactCurrency,
  onAiAnalyzeTrend,
}: AdsDailyTrendChartProps) {
  const isMessengerMode = mode === 'messenger';
  const isGoogleSearchMode = mode === 'google_search';
  const isYouTubeMode = mode === 'youtube_video';
  const isPerformanceMode = !isMessengerMode;
  const hasDailyViews = useMemo(
    () => daily.some((d) => (d.videoTrueViewViews ?? 0) > 0),
    [daily],
  );
  const hasDailyConversions = useMemo(
    () => daily.some((d) => (d.conversions ?? 0) > 0),
    [daily],
  );

  const effectiveTitle = title ?? (
    isYouTubeMode
      ? 'Xu hướng Chi tiêu & Lượt xem YouTube theo ngày'
      : isGoogleSearchMode
        ? 'Xu hướng Chi tiêu, Chuyển đổi & Clicks theo ngày'
        : isPerformanceMode
          ? 'Xu hướng Chi tiêu & Clicks theo ngày'
          : 'Xu hướng Chi tiêu & SĐT CRM theo ngày'
  );
  const [showSpend, setShowSpend] = useState(true);
  const [showLeads, setShowLeads] = useState(true);
  const [showMessages, setShowMessages] = useState(false);
  const [showViews, setShowViews] = useState(() => isYouTubeMode && hasDailyViews);
  const [showConversions, setShowConversions] = useState(() => isGoogleSearchMode && hasDailyConversions);
  const [showClicks, setShowClicks] = useState(() => (
    isPerformanceMode
    && !(isYouTubeMode && hasDailyViews)
    && !(isGoogleSearchMode && hasDailyConversions)
  ));
  const [showImpressions, setShowImpressions] = useState(false);

  useEffect(() => {
    if (isMessengerMode) {
      setShowViews(false);
      setShowConversions(false);
      setShowImpressions(false);
      return;
    }
    setShowViews(isYouTubeMode && hasDailyViews);
    setShowConversions(isGoogleSearchMode && hasDailyConversions);
    setShowClicks(
      !(isYouTubeMode && hasDailyViews)
      && !(isGoogleSearchMode && hasDailyConversions),
    );
  }, [hasDailyConversions, hasDailyViews, isGoogleSearchMode, isMessengerMode, isYouTubeMode]);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [pinnedDate, setPinnedDate] = useState<string | null>(null);
  const [rovingIndex, setRovingIndex] = useState<number | null>(null);
  const dayRefs = useRef<Array<SVGGElement | null>>([]);

  const effectiveShowLeads = isMessengerMode && showLeads;
  const effectiveShowMessages = isMessengerMode && showMessages;
  const effectiveShowViews = isYouTubeMode && showViews;
  const effectiveShowConversions = isGoogleSearchMode && showConversions;
  const effectiveShowClicks = isPerformanceMode ? showClicks : (showClicksToggle && showClicks);
  const effectiveShowImpressions = isPerformanceMode && showImpressions;
  const hasRightAxisSeries =
    effectiveShowLeads
    || effectiveShowMessages
    || effectiveShowViews
    || effectiveShowConversions
    || effectiveShowClicks
    || effectiveShowImpressions;
  const leadSeriesLabel = hasUnattributedLeads ? 'Tổng SĐT CRM' : 'SĐT CRM';

  const activePinnedDate = useMemo(
    () => resolveChartFocusDate(daily, pinnedDate),
    [daily, pinnedDate],
  );
  const pinnedIndex = useMemo(
    () => (activePinnedDate ? daily.findIndex((d) => d.date === activePinnedDate) : -1),
    [activePinnedDate, daily],
  );

  const visiblePoint = useMemo(() => {
    if (daily.length === 0) return null;
    if (activeIndex !== null && daily[activeIndex]) return daily[activeIndex];
    if (pinnedIndex >= 0 && daily[pinnedIndex]) return daily[pinnedIndex];
    return daily[daily.length - 1];
  }, [activeIndex, daily, pinnedIndex]);

  const safeRovingIndex = useMemo(() => {
    if (daily.length === 0) return -1;
    if (rovingIndex !== null && rovingIndex >= 0 && rovingIndex < daily.length) return rovingIndex;
    if (pinnedIndex >= 0) return pinnedIndex;
    return daily.length - 1;
  }, [daily.length, pinnedIndex, rovingIndex]);

  const maxSpend = Math.max(1, ...daily.map((d) => d.spend));
  const maxRight = Math.max(
    1,
    ...daily.map((d) =>
      Math.max(
        effectiveShowLeads ? d.crmPhoneLeads : 0,
        effectiveShowMessages ? d.messagingConversations : 0,
        effectiveShowViews ? (d.videoTrueViewViews ?? 0) : 0,
        effectiveShowConversions ? (d.conversions ?? 0) : 0,
        effectiveShowClicks ? d.clicks : 0,
        effectiveShowImpressions ? d.impressions : 0,
      ),
    ),
  );

  const chartWidth = 680;
  const chartHeight = 205;
  const padLeft = 48;
  const padRight = 38;
  const padTop = 14;
  const padBottom = 26;
  const plotW = chartWidth - padLeft - padRight;
  const plotH = chartHeight - padTop - padBottom;
  const groupW = daily.length > 0 ? plotW / daily.length : plotW;
  const gridSteps = [0, 0.25, 0.5, 0.75, 1];
  const visibleCostPerLead =
    isMessengerMode && !hasUnattributedLeads && visiblePoint && visiblePoint.spend > 0 && visiblePoint.crmPhoneLeads > 0
      ? visiblePoint.spend / visiblePoint.crmPhoneLeads
      : null;
  const visibleCostPerMsg =
    isMessengerMode && hasUnattributedLeads && visiblePoint && visiblePoint.spend > 0 && visiblePoint.messagingConversations > 0
      ? visiblePoint.spend / visiblePoint.messagingConversations
      : null;
  const visibleCpc =
    isPerformanceMode && visiblePoint && visiblePoint.spend > 0 && visiblePoint.clicks > 0
      ? visiblePoint.spend / visiblePoint.clicks
      : null;
  const visibleViews = visiblePoint?.videoTrueViewViews ?? 0;
  const visibleCpv =
    isYouTubeMode && visiblePoint && visiblePoint.spend > 0 && visibleViews > 0
      ? visiblePoint.spend / visibleViews
      : null;
  const visibleConversions = visiblePoint?.conversions ?? 0;
  const visibleCpa =
    isGoogleSearchMode && visiblePoint && visiblePoint.spend > 0 && visibleConversions > 0
      ? visiblePoint.spend / visibleConversions
      : null;

  const focusDayAt = (idx: number) => {
    if (idx < 0 || idx >= daily.length) return;
    setRovingIndex(idx);
    setActiveIndex(idx);
    dayRefs.current[idx]?.focus();
  };

  const togglePinDate = (date: string) => {
    setPinnedDate((prev) => (prev === date ? null : date));
  };

  return (
    <section className="v2-ads__panel v2-ads__chart-panel" aria-label={effectiveTitle}>
      <div className="v2-ads__panel-head">
        <div>
          <h3 className="v2-ads__panel-title">{effectiveTitle}</h3>
          {visiblePoint && (
            <p className="v2-ads__chart-readout">
              <strong>{visiblePoint.date.slice(5)}</strong>
              <span>Chi tiêu: {formatCurrency(visiblePoint.spend, currency)}</span>
              {isPerformanceMode ? (
                <>
                  {isYouTubeMode && (hasDailyViews || visibleViews > 0) && (
                    <>
                      <span>Lượt xem TrueView: {visibleViews.toLocaleString('vi-VN')}</span>
                      {visibleCpv !== null && (
                        <span>CPV: {formatMetricCost(visibleCpv, currency)}</span>
                      )}
                    </>
                  )}
                  {isGoogleSearchMode && (hasDailyConversions || visibleConversions > 0) && (
                    <>
                      <span>Chuyển đổi: {visibleConversions.toLocaleString('vi-VN', { maximumFractionDigits: 1 })}</span>
                      {visibleCpa !== null && (
                        <span>CPA: {formatMetricCost(visibleCpa, currency)}</span>
                      )}
                    </>
                  )}
                  <span>Clicks: {visiblePoint.clicks.toLocaleString('vi-VN')}</span>
                  <span>Hiển thị: {visiblePoint.impressions.toLocaleString('vi-VN')}</span>
                  {visibleCpc !== null && (
                    <span>CPC: {formatMetricCost(visibleCpc, currency)}</span>
                  )}
                </>
              ) : (
                <>
                  <span>{leadSeriesLabel}: {visiblePoint.crmPhoneLeads}</span>
                  <span>Tin nhắn: {visiblePoint.messagingConversations}</span>
                  {showClicksToggle && <span>Clicks: {visiblePoint.clicks.toLocaleString('vi-VN')}</span>}
                  {visibleCostPerLead !== null && (
                    <span>Giá/SĐT: {formatMetricCost(visibleCostPerLead, currency)}</span>
                  )}
                  {visibleCostPerMsg !== null && (
                    <span>Giá/Tin: {formatMetricCost(visibleCostPerMsg, currency)}</span>
                  )}
                </>
              )}
              {activePinnedDate && (
                <button
                  type="button"
                  className="v2-ads__chart-unpin"
                  onClick={() => setPinnedDate(null)}
                >
                  Đang ghim {activePinnedDate.slice(5)} · Bỏ ghim
                </button>
              )}
            </p>
          )}
        </div>
        <div className="v2-ads__chart-head-right">
          <div className="v2-ads__series-toggles" role="group" aria-label="Loại số liệu trên biểu đồ">
            <button
              type="button"
              className={`v2-ads__series-pill${showSpend ? ' is-active' : ''}`}
              aria-pressed={showSpend}
              onClick={() => setShowSpend((v) => !v)}
            >
              <i className="v2-ads__swatch v2-ads__swatch--spend" />
              Chi tiêu
            </button>
            {isPerformanceMode ? (
              <>
                {isYouTubeMode && (
                  <button
                    type="button"
                    className={`v2-ads__series-pill${showViews ? ' is-active' : ''}`}
                    aria-pressed={showViews}
                    onClick={() => setShowViews((v) => !v)}
                  >
                    <i className="v2-ads__swatch v2-ads__swatch--leads" />
                    Lượt xem TrueView
                  </button>
                )}
                {isGoogleSearchMode && (
                  <button
                    type="button"
                    className={`v2-ads__series-pill${showConversions ? ' is-active' : ''}`}
                    aria-pressed={showConversions}
                    onClick={() => setShowConversions((v) => !v)}
                  >
                    <i className="v2-ads__swatch v2-ads__swatch--leads" />
                    Chuyển đổi
                  </button>
                )}
                <button
                  type="button"
                  className={`v2-ads__series-pill${showClicks ? ' is-active' : ''}`}
                  aria-pressed={showClicks}
                  onClick={() => setShowClicks((v) => !v)}
                >
                  <i className="v2-ads__swatch v2-ads__swatch--clicks" />
                  Clicks
                </button>
                <button
                  type="button"
                  className={`v2-ads__series-pill${showImpressions ? ' is-active' : ''}`}
                  aria-pressed={showImpressions}
                  onClick={() => setShowImpressions((v) => !v)}
                >
                  <i className="v2-ads__swatch v2-ads__swatch--msgs" />
                  Hiển thị
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className={`v2-ads__series-pill${showLeads ? ' is-active' : ''}`}
                  aria-pressed={showLeads}
                  onClick={() => setShowLeads((v) => !v)}
                >
                  <i className="v2-ads__swatch v2-ads__swatch--leads" />
                  {leadSeriesLabel}
                </button>
                <button
                  type="button"
                  className={`v2-ads__series-pill${showMessages ? ' is-active' : ''}`}
                  aria-pressed={showMessages}
                  onClick={() => setShowMessages((v) => !v)}
                >
                  <i className="v2-ads__swatch v2-ads__swatch--msgs" />
                  Tin nhắn
                </button>
                {showClicksToggle && (
                  <button
                    type="button"
                    className={`v2-ads__series-pill${showClicks ? ' is-active' : ''}`}
                    aria-pressed={showClicks}
                    onClick={() => setShowClicks((v) => !v)}
                  >
                    <i className="v2-ads__swatch v2-ads__swatch--clicks" />
                    Clicks
                  </button>
                )}
              </>
            )}
          </div>
          {onAiAnalyzeTrend && canAnalyze && daily.length > 0 && (
            <button
              type="button"
              className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
              disabled={analyzingAi}
              onClick={() => onAiAnalyzeTrend(activePinnedDate)}
            >
              <SparkIcon className="v2-ads__btn-icon" />
              {activePinnedDate ? `AI đọc ngày ${activePinnedDate.slice(5)}` : 'AI đọc biến động'}
            </button>
          )}
        </div>
      </div>

      {daily.length === 0 ? (
        <div className="v2-ads__empty-inline">Chưa có dữ liệu theo ngày trong khoảng thời gian đã chọn.</div>
      ) : (
        <div className="v2-ads__chart-wrap">
          <svg
            className="v2-ads__chart-svg"
            viewBox={`0 0 ${chartWidth} ${chartHeight}`}
            role="group"
            aria-label={isYouTubeMode
              ? 'Biểu đồ cột đôi Chi tiêu Ads và Lượt xem TrueView YouTube theo ngày. Dùng phím mũi tên để chọn ngày và Enter để ghim.'
              : isGoogleSearchMode
                ? 'Biểu đồ cột đôi Chi tiêu Ads, Chuyển đổi và Clicks Google Ads theo ngày. Dùng phím mũi tên để chọn ngày và Enter để ghim.'
                : isPerformanceMode
                  ? 'Biểu đồ cột đôi Chi tiêu Ads và Clicks theo ngày. Dùng phím mũi tên để chọn ngày và Enter để ghim.'
                  : 'Biểu đồ cột đôi Chi tiêu Ads và SĐT CRM theo ngày. Dùng phím mũi tên để chọn ngày và Enter để ghim.'}
          >
            {gridSteps.map((ratio) => {
              const y = padTop + plotH * (1 - ratio);
              const leftLabel = formatCompactCurrency(maxSpend * ratio, currency);
              const rightLabel = Math.round(maxRight * ratio).toString();
              return (
                <g key={ratio}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={chartWidth - padRight}
                    y2={y}
                    className="v2-ads__gridline"
                  />
                  {ratio > 0 && (
                    <>
                      {showSpend && (
                        <text x={padLeft - 6} y={y + 3} textAnchor="end" className="v2-ads__axis-label">
                          {leftLabel}
                        </text>
                      )}
                      {hasRightAxisSeries && (
                        <text x={chartWidth - padRight + 6} y={y + 3} textAnchor="start" className="v2-ads__axis-label">
                          {rightLabel}
                        </text>
                      )}
                    </>
                  )}
                </g>
              );
            })}

            {daily.map((pt, idx) => {
              const cx = padLeft + groupW * idx + groupW / 2;
              const isPinned = activePinnedDate === pt.date;
              const isSelected = activeIndex === idx || (activeIndex === null && isPinned);
              const barCount =
                (showSpend ? 1 : 0)
                + (effectiveShowLeads ? 1 : 0)
                + (effectiveShowMessages ? 1 : 0)
                + (effectiveShowViews ? 1 : 0)
                + (effectiveShowConversions ? 1 : 0)
                + (effectiveShowClicks ? 1 : 0)
                + (effectiveShowImpressions ? 1 : 0);
              const barW = Math.min(18, Math.max(5, Math.floor((groupW * 0.66) / Math.max(1, barCount))));
              const gap = 3;
              const totalBarsW = barCount * barW + Math.max(0, barCount - 1) * gap;
              let cursorX = cx - totalBarsW / 2;

              const spendH = showSpend ? Math.max(pt.spend > 0 ? 3 : 0, (pt.spend / maxSpend) * plotH) : 0;
              const spendX = cursorX;
              if (showSpend) cursorX += barW + gap;

              const msgH = effectiveShowMessages ? Math.max(pt.messagingConversations > 0 ? 3 : 0, (pt.messagingConversations / maxRight) * plotH) : 0;
              const msgX = cursorX;
              if (effectiveShowMessages) cursorX += barW + gap;

              const impH = effectiveShowImpressions ? Math.max(pt.impressions > 0 ? 3 : 0, (pt.impressions / maxRight) * plotH) : 0;
              const impX = cursorX;
              if (effectiveShowImpressions) cursorX += barW + gap;

              const clickH = effectiveShowClicks ? Math.max(pt.clicks > 0 ? 3 : 0, (pt.clicks / maxRight) * plotH) : 0;
              const clickX = cursorX;
              if (effectiveShowClicks) cursorX += barW + gap;

              const ptViews = pt.videoTrueViewViews ?? 0;
              const viewH = effectiveShowViews ? Math.max(ptViews > 0 ? 3 : 0, (ptViews / maxRight) * plotH) : 0;
              const viewX = cursorX;
              if (effectiveShowViews) cursorX += barW + gap;

              const ptConv = pt.conversions ?? 0;
              const convH = effectiveShowConversions ? Math.max(ptConv > 0 ? 3 : 0, (ptConv / maxRight) * plotH) : 0;
              const convX = cursorX;
              if (effectiveShowConversions) cursorX += barW + gap;

              const leadH = effectiveShowLeads ? Math.max(pt.crmPhoneLeads > 0 ? 3 : 0, (pt.crmPhoneLeads / maxRight) * plotH) : 0;
              const leadX = cursorX;

              const baseY = padTop + plotH;
              const stepSkip = daily.length > 14 ? Math.ceil(daily.length / 10) : 1;
              const showTick = idx % stepSkip === 0 || idx === daily.length - 1;
              const dayAriaLabel = isYouTubeMode
                ? `${pt.date}: Chi tiêu ${formatCurrency(pt.spend, currency)}, Lượt xem ${ptViews}, Clicks ${pt.clicks}, Hiển thị ${pt.impressions}${isPinned ? ' (đang ghim)' : ''}`
                : isGoogleSearchMode
                  ? `${pt.date}: Chi tiêu ${formatCurrency(pt.spend, currency)}, Chuyển đổi ${ptConv}, Clicks ${pt.clicks}, Hiển thị ${pt.impressions}${isPinned ? ' (đang ghim)' : ''}`
                  : isPerformanceMode
                    ? `${pt.date}: Chi tiêu ${formatCurrency(pt.spend, currency)}, Clicks ${pt.clicks}, Hiển thị ${pt.impressions}${isPinned ? ' (đang ghim)' : ''}`
                    : `${pt.date}: Chi tiêu ${formatCurrency(pt.spend, currency)}, ${leadSeriesLabel} ${pt.crmPhoneLeads}, Tin nhắn ${pt.messagingConversations}${effectiveShowClicks ? `, Clicks ${pt.clicks}` : ''}${isPinned ? ' (đang ghim)' : ''}`;

              return (
                <g
                  key={pt.date}
                  ref={(el) => { dayRefs.current[idx] = el; }}
                  className={`v2-ads__chart-day${isSelected ? ' is-selected' : ''}${isPinned ? ' is-pinned' : ''}`}
                  role="button"
                  tabIndex={idx === safeRovingIndex ? 0 : -1}
                  aria-label={dayAriaLabel}
                  aria-pressed={isPinned}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseLeave={() => setActiveIndex(null)}
                  onFocus={() => {
                    setRovingIndex(idx);
                    setActiveIndex(idx);
                  }}
                  onBlur={() => setActiveIndex(null)}
                  onClick={() => {
                    setRovingIndex(idx);
                    togglePinDate(pt.date);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowRight') {
                      e.preventDefault();
                      focusDayAt((idx + 1) % daily.length);
                    } else if (e.key === 'ArrowLeft') {
                      e.preventDefault();
                      focusDayAt((idx - 1 + daily.length) % daily.length);
                    } else if (e.key === 'Home') {
                      e.preventDefault();
                      focusDayAt(0);
                    } else if (e.key === 'End') {
                      e.preventDefault();
                      focusDayAt(daily.length - 1);
                    } else if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      togglePinDate(pt.date);
                    }
                  }}
                >
                  <rect
                    x={padLeft + groupW * idx + 1}
                    y={padTop}
                    width={Math.max(4, groupW - 2)}
                    height={plotH}
                    rx={4}
                    className="v2-ads__day-hit"
                  />
                  {showSpend && (
                    <rect
                      x={spendX}
                      y={baseY - spendH}
                      width={barW}
                      height={spendH}
                      rx={3}
                      className="v2-ads__bar-spend-svg"
                    />
                  )}
                  {effectiveShowMessages && (
                    <rect
                      x={msgX}
                      y={baseY - msgH}
                      width={barW}
                      height={msgH}
                      rx={3}
                      className="v2-ads__bar-msgs-svg"
                    />
                  )}
                  {effectiveShowImpressions && (
                    <rect
                      x={impX}
                      y={baseY - impH}
                      width={barW}
                      height={impH}
                      rx={3}
                      className="v2-ads__bar-msgs-svg"
                    />
                  )}
                  {effectiveShowClicks && (
                    <rect
                      x={clickX}
                      y={baseY - clickH}
                      width={barW}
                      height={clickH}
                      rx={3}
                      className="v2-ads__bar-clicks-svg"
                    />
                  )}
                  {effectiveShowViews && (
                    <rect
                      x={viewX}
                      y={baseY - viewH}
                      width={barW}
                      height={viewH}
                      rx={3}
                      className="v2-ads__bar-leads-svg"
                    />
                  )}
                  {effectiveShowConversions && (
                    <rect
                      x={convX}
                      y={baseY - convH}
                      width={barW}
                      height={convH}
                      rx={3}
                      className="v2-ads__bar-leads-svg"
                    />
                  )}
                  {effectiveShowLeads && (
                    <rect
                      x={leadX}
                      y={baseY - leadH}
                      width={barW}
                      height={leadH}
                      rx={3}
                      className="v2-ads__bar-leads-svg"
                    />
                  )}
                  {showTick && (
                    <text x={cx} y={chartHeight - 6} textAnchor="middle" className="v2-ads__axis-label">
                      {pt.date.slice(5)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </section>
  );
}
