import { useMemo, useState } from 'react';
import type { AdsOverviewPayload } from '../../shared/marketing-ads-types';
import { SparkIcon } from '../components/AppIcons';

export interface AdsDailyTrendChartProps {
  daily: AdsOverviewPayload['daily'];
  currency: string;
  title?: string;
  showClicksToggle?: boolean;
  canAnalyze?: boolean;
  analyzingAi?: boolean;
  formatCurrency: (amount: number, currency: string) => string;
  formatMetricCost: (amount: number | null, currency: string) => string;
  formatCompactCurrency: (amount: number, currency: string) => string;
  onAiAnalyzeTrend?: (focusDate: string | null) => void;
}

export function AdsDailyTrendChart({
  daily,
  currency,
  title = 'Xu hướng Chi tiêu & SĐT CRM theo ngày',
  showClicksToggle = false,
  canAnalyze = false,
  analyzingAi = false,
  formatCurrency,
  formatMetricCost,
  formatCompactCurrency,
  onAiAnalyzeTrend,
}: AdsDailyTrendChartProps) {
  const [showSpend, setShowSpend] = useState(true);
  const [showLeads, setShowLeads] = useState(true);
  const [showMessages, setShowMessages] = useState(false);
  const [showClicks, setShowClicks] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [pinnedIndex, setPinnedIndex] = useState<number | null>(null);

  const effectiveShowClicks = showClicksToggle && showClicks;

  const visiblePoint = useMemo(() => {
    if (daily.length === 0) return null;
    if (activeIndex !== null && daily[activeIndex]) return daily[activeIndex];
    if (pinnedIndex !== null && daily[pinnedIndex]) return daily[pinnedIndex];
    return daily[daily.length - 1];
  }, [activeIndex, daily, pinnedIndex]);

  const maxSpend = Math.max(1, ...daily.map((d) => d.spend));
  const maxRight = Math.max(
    1,
    ...daily.map((d) =>
      Math.max(
        showLeads ? d.crmPhoneLeads : 0,
        showMessages ? d.messagingConversations : 0,
        effectiveShowClicks ? d.clicks : 0,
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
    visiblePoint && visiblePoint.spend > 0 && visiblePoint.crmPhoneLeads > 0
      ? visiblePoint.spend / visiblePoint.crmPhoneLeads
      : null;

  return (
    <section className="v2-ads__panel v2-ads__chart-panel" aria-label={title}>
      <div className="v2-ads__panel-head">
        <div>
          <h3 className="v2-ads__panel-title">{title}</h3>
          {visiblePoint && (
            <p className="v2-ads__chart-readout">
              <strong>{visiblePoint.date.slice(5)}</strong>
              <span>Chi tiêu: {formatCurrency(visiblePoint.spend, currency)}</span>
              <span>SĐT CRM: {visiblePoint.crmPhoneLeads}</span>
              <span>Tin nhắn: {visiblePoint.messagingConversations}</span>
              {showClicksToggle && <span>Clicks: {visiblePoint.clicks.toLocaleString('vi-VN')}</span>}
              {visibleCostPerLead !== null && (
                <span>Giá/SĐT: {formatMetricCost(visibleCostPerLead, currency)}</span>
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
            <button
              type="button"
              className={`v2-ads__series-pill${showLeads ? ' is-active' : ''}`}
              aria-pressed={showLeads}
              onClick={() => setShowLeads((v) => !v)}
            >
              <i className="v2-ads__swatch v2-ads__swatch--leads" />
              SĐT CRM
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
          </div>
          {onAiAnalyzeTrend && canAnalyze && daily.length > 0 && (
            <button
              type="button"
              className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
              disabled={analyzingAi}
              onClick={() => onAiAnalyzeTrend(visiblePoint?.date ?? null)}
            >
              <SparkIcon className="v2-ads__btn-icon" />
              AI đọc biến động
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
            role="img"
            aria-label="Biểu đồ cột đôi Chi tiêu Ads và SĐT thật CRM theo ngày"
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
                      <text x={padLeft - 6} y={y + 3} textAnchor="end" className="v2-ads__axis-label">
                        {leftLabel}
                      </text>
                      <text x={chartWidth - padRight + 6} y={y + 3} textAnchor="start" className="v2-ads__axis-label">
                        {rightLabel}
                      </text>
                    </>
                  )}
                </g>
              );
            })}

            {daily.map((pt, idx) => {
              const cx = padLeft + groupW * idx + groupW / 2;
              const isSelected = activeIndex === idx || (activeIndex === null && pinnedIndex === idx);
              const barCount =
                (showSpend ? 1 : 0)
                + (showLeads ? 1 : 0)
                + (showMessages ? 1 : 0)
                + (effectiveShowClicks ? 1 : 0);
              const barW = Math.min(18, Math.max(5, Math.floor((groupW * 0.66) / Math.max(1, barCount))));
              const gap = 3;
              const totalBarsW = barCount * barW + Math.max(0, barCount - 1) * gap;
              let cursorX = cx - totalBarsW / 2;

              const spendH = showSpend ? Math.max(pt.spend > 0 ? 3 : 0, (pt.spend / maxSpend) * plotH) : 0;
              const spendX = cursorX;
              if (showSpend) cursorX += barW + gap;

              const msgH = showMessages ? Math.max(pt.messagingConversations > 0 ? 3 : 0, (pt.messagingConversations / maxRight) * plotH) : 0;
              const msgX = cursorX;
              if (showMessages) cursorX += barW + gap;

              const clickH = effectiveShowClicks ? Math.max(pt.clicks > 0 ? 3 : 0, (pt.clicks / maxRight) * plotH) : 0;
              const clickX = cursorX;
              if (effectiveShowClicks) cursorX += barW + gap;

              const leadH = showLeads ? Math.max(pt.crmPhoneLeads > 0 ? 3 : 0, (pt.crmPhoneLeads / maxRight) * plotH) : 0;
              const leadX = cursorX;

              const baseY = padTop + plotH;
              const stepSkip = daily.length > 14 ? Math.ceil(daily.length / 10) : 1;
              const showTick = idx % stepSkip === 0 || idx === daily.length - 1;

              return (
                <g
                  key={pt.date}
                  className={`v2-ads__chart-day${isSelected ? ' is-selected' : ''}`}
                  tabIndex={0}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseLeave={() => setActiveIndex(null)}
                  onFocus={() => setActiveIndex(idx)}
                  onBlur={() => setActiveIndex(null)}
                  onClick={() => setPinnedIndex((prev) => (prev === idx ? null : idx))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setPinnedIndex((prev) => (prev === idx ? null : idx));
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
                  {showMessages && (
                    <rect
                      x={msgX}
                      y={baseY - msgH}
                      width={barW}
                      height={msgH}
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
                  {showLeads && (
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
