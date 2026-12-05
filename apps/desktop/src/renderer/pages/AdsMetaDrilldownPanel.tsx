import { useMemo, useState } from 'react';
import {
  ADS_DATE_PRESET_LABELS,
  type AdsDatePreset,
  type AdsHealthStatus,
  type MetaAdRow,
  type MetaAdSetRow,
  type MetaAdSetsPayload,
  type MetaAdsPayload,
} from '../../shared/marketing-ads-types';
import { RefreshIcon, SparkIcon, StatusIcon, TrendUpIcon } from '../components/AppIcons';

export type AdsMetaDrilldownTab = 'adsets' | 'ads';

export interface AdsMetaDrilldownPanelProps {
  view: AdsMetaDrilldownTab;
  datePreset: AdsDatePreset;
  reportingCurrency: string;
  loading: boolean;
  error: string | null;
  adSets: MetaAdSetsPayload | null;
  ads: MetaAdsPayload | null;
  campaignFilterId: string | null;
  campaignFilterLabel: string | null;
  adSetFilterId: string | null;
  adSetFilterLabel: string | null;
  canAnalyze: boolean;
  analyzingAi: boolean;
  formatCurrency: (amount: number, currency?: string) => string;
  formatMetricCost: (amount: number | null, currency?: string) => string;
  onRefresh: () => void;
  onClearDrilldownFilter: () => void;
  onSelectAdSetForAds: (adSet: MetaAdSetRow) => void;
  onAskAi: (prompt: string, campaignIds?: string[]) => void;
}

const HEALTH_META: Record<AdsHealthStatus, { label: string; tone: 'good' | 'warn' | 'danger' | 'neutral' }> = {
  good: { label: 'Ổn định', tone: 'good' },
  high_cost: { label: 'Giá cao', tone: 'danger' },
  high_frequency: { label: 'Tần suất cao', tone: 'warn' },
  learning: { label: 'Đang học máy', tone: 'neutral' },
  paused: { label: 'Tạm dừng', tone: 'neutral' },
};

type HealthFilter = 'all' | 'spending' | 'issue' | 'active';

export function buildMetaDrilldownAiPrompt(
  view: AdsMetaDrilldownTab,
  rows: readonly (MetaAdSetRow | MetaAdRow)[],
  dateLabel: string,
): string {
  const top = rows.slice(0, 5);
  if (view === 'adsets') {
    const lines = (top as MetaAdSetRow[]).map(
      (r, idx) =>
        `${idx + 1}. AdSet "${r.name}" (${r.targetingSummary ?? 'chưa rõ target'}, ${r.optimizationGoal ?? 'N/A'}): chi ${Math.round(r.spend).toLocaleString('vi-VN')} đ, ${r.messagingConversations} tin nhắn, tần suất ${r.frequency.toFixed(2)}, trạng thái ${r.health}.`,
    );
    return `Phân tích hiệu suất Nhóm quảng cáo Meta (${dateLabel}) và đề xuất 3 bước tối ưu ngân sách/target ưu tiên nhất (chỉ đề xuất bản nháp, không tự sửa):\n${lines.join('\n')}`;
  }
  const lines = (top as MetaAdRow[]).map(
    (r, idx) =>
      `${idx + 1}. Mẫu "${r.name}" (${r.objectType ?? 'CREATIVE'}, CTA ${r.callToActionType ?? 'N/A'}): chi ${Math.round(r.spend).toLocaleString('vi-VN')} đ, CTR ${r.ctr.toFixed(2)}%, ${r.messagingConversations} tin nhắn, tần suất ${r.frequency.toFixed(2)}, sức khỏe ${r.health}.`,
  );
  return `Phân tích hiệu suất Mẫu quảng cáo & Creative Meta (${dateLabel}), chỉ ra mẫu bão hòa/creative fatigue và gợi ý 3 hướng hook mới cần test:\n${lines.join('\n')}`;
}

export function AdsMetaDrilldownPanel({
  view,
  datePreset,
  reportingCurrency,
  loading,
  error,
  adSets,
  ads,
  campaignFilterId,
  campaignFilterLabel,
  adSetFilterId,
  adSetFilterLabel,
  canAnalyze,
  analyzingAi,
  formatCurrency,
  formatMetricCost,
  onRefresh,
  onClearDrilldownFilter,
  onSelectAdSetForAds,
  onAskAi,
}: AdsMetaDrilldownPanelProps) {
  const [healthFilter, setHealthFilter] = useState<HealthFilter>('all');
  const [query, setQuery] = useState('');

  const dateLabel = ADS_DATE_PRESET_LABELS[datePreset];
  const needle = query.trim().toLowerCase();

  const filteredAdSets = useMemo<MetaAdSetRow[]>(() => {
    const list = adSets?.rows ?? [];
    return list.filter((row) => {
      if (healthFilter === 'spending' && row.spend <= 0) return false;
      if (healthFilter === 'active' && row.effectiveStatus.toUpperCase() !== 'ACTIVE') return false;
      if (healthFilter === 'issue' && row.health !== 'high_frequency' && row.health !== 'high_cost') return false;
      if (needle) {
        const hay = `${row.name} ${row.campaignName ?? ''} ${row.targetingSummary ?? ''} ${row.optimizationGoal ?? ''}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [adSets?.rows, healthFilter, needle]);

  const filteredAds = useMemo<MetaAdRow[]>(() => {
    const list = ads?.rows ?? [];
    return list.filter((row) => {
      if (healthFilter === 'spending' && row.spend <= 0) return false;
      if (healthFilter === 'active' && row.effectiveStatus.toUpperCase() !== 'ACTIVE') return false;
      if (healthFilter === 'issue' && row.health !== 'high_frequency' && row.health !== 'high_cost') return false;
      if (needle) {
        const hay = `${row.name} ${row.creativeTitle ?? ''} ${row.creativeBody ?? ''} ${row.adSetName ?? ''} ${row.campaignName ?? ''}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [ads?.rows, healthFilter, needle]);

  const activePayload = view === 'adsets' ? adSets : ads;
  const activeSummary = activePayload?.summary;
  const currentRows = view === 'adsets' ? filteredAdSets : filteredAds;
  const hasScopedFilter = Boolean(campaignFilterId || adSetFilterId);

  return (
    <section
      className="v2-ads__panel"
      aria-label={view === 'adsets' ? 'Chi tiết Nhóm quảng cáo Meta (Ad Sets)' : 'Chi tiết Mẫu quảng cáo & Creative Meta'}
    >
      <div className="v2-ads__panel-head">
        <div>
          <h3 className="v2-ads__panel-title">
            {view === 'adsets'
              ? `Nhóm quảng cáo Meta (Ad Sets) · ${dateLabel}`
              : `Mẫu quảng cáo & Creative Meta · ${dateLabel}`}
          </h3>
          <p className="v2-ads__panel-hint">
            Chế độ chỉ đọc an toàn: đối chiếu target, tần suất, CTR, tin nhắn và nội dung creative theo từng nhóm/mẫu để phát hiện bão hòa sớm.
          </p>
        </div>

        <div className="v2-ads__actions">
          {activePayload?.syncedAt && (
            <span className="v2-ads__sync-meta">
              {activePayload.cached ? 'Cache 5p · ' : 'Trực tiếp · '}
              {new Date(activePayload.syncedAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
          <button
            type="button"
            className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshIcon className="v2-ads__btn-icon" />
            {loading ? 'Đang tải...' : 'Làm mới'}
          </button>
          {canAnalyze && currentRows.length > 0 && (
            <button
              type="button"
              className="v2-button v2-button--primary v2-ads__btn v2-ads__btn--xs"
              disabled={analyzingAi}
              onClick={() => {
                const cids = Array.from(new Set(currentRows.slice(0, 5).map((r) => r.campaignId)));
                onAskAi(buildMetaDrilldownAiPrompt(view, currentRows, dateLabel), cids);
              }}
            >
              <SparkIcon className="v2-ads__btn-icon" />
              Hỏi AI tối ưu
            </button>
          )}
        </div>
      </div>

      {hasScopedFilter && (
        <div className="v2-ads__table-toolbar" style={{ marginBottom: 10 }}>
          <span className="v2-ads__meta-chip is-active">
            <StatusIcon className="v2-ads__chip-icon" />
            Đang lọc: {adSetFilterLabel ? `Nhóm "${adSetFilterLabel}"` : `Chiến dịch "${campaignFilterLabel ?? campaignFilterId}"`}
          </span>
          <button
            type="button"
            className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
            onClick={onClearDrilldownFilter}
          >
            Xem toàn bộ tài khoản Meta
          </button>
        </div>
      )}

      {error && (
        <div className="cmr-alert cmr-alert--error v2-ads__banner" role="alert">
          <span>{error}</span>
        </div>
      )}

      {activeSummary && (
        <div className="v2-ads__kpi-strip" style={{ marginBottom: 12 }}>
          <div className="v2-ads__kpi-card">
            <span className="v2-ads__kpi-label">{view === 'adsets' ? 'Tổng Nhóm QC' : 'Tổng Mẫu QC'}</span>
            <strong className="v2-ads__kpi-val">{activeSummary.totalCount}</strong>
            <span className="v2-ads__kpi-sub">{activeSummary.activeCount} đang chạy · {activeSummary.spendingCount} có chi tiêu</span>
          </div>
          <div className="v2-ads__kpi-card">
            <span className="v2-ads__kpi-label">Tổng chi tiêu</span>
            <strong className="v2-ads__kpi-val">{formatCurrency(activeSummary.totalSpendVnd, reportingCurrency)}</strong>
            <span className="v2-ads__kpi-sub">Quy đổi {reportingCurrency}</span>
          </div>
          <div className="v2-ads__kpi-card">
            <span className="v2-ads__kpi-label">Hội thoại tin nhắn</span>
            <strong className="v2-ads__kpi-val">{activeSummary.totalMessagingConversations.toLocaleString('vi-VN')}</strong>
            <span className="v2-ads__kpi-sub">
              {activeSummary.totalMessagingConversations > 0
                ? `TB ${formatCurrency(activeSummary.totalSpendVnd / activeSummary.totalMessagingConversations, reportingCurrency)}/tin`
                : 'Chưa ghi nhận tin nhắn'}
            </span>
          </div>
          <div className="v2-ads__kpi-card">
            <span className="v2-ads__kpi-label">Cần chú ý (Bão hòa / Giá cao)</span>
            <strong className="v2-ads__kpi-val">{activeSummary.highFrequencyCount + activeSummary.highCostCount}</strong>
            <span className="v2-ads__kpi-sub">
              {activeSummary.highFrequencyCount} tần suất cao · {activeSummary.highCostCount} giá cao
            </span>
          </div>
        </div>
      )}

      <div className="v2-ads__table-toolbar">
        <div className="v2-project-tabs v2-ads__segment-tabs" role="group" aria-label="Lọc trạng thái drill-down Meta">
          {(
            [
              ['all', 'Tất cả'],
              ['spending', 'Có chi tiêu'],
              ['issue', 'Cần chú ý'],
              ['active', 'Đang chạy'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`v2-tab${healthFilter === key ? ' is-active' : ''}`}
              aria-pressed={healthFilter === key}
              onClick={() => setHealthFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          type="search"
          className="v2-ads__search-input"
          aria-label={view === 'adsets' ? 'Tìm tên nhóm quảng cáo hoặc chiến dịch' : 'Tìm tên mẫu quảng cáo hoặc nội dung creative'}
          placeholder={view === 'adsets' ? 'Tìm nhóm QC, target, chiến dịch...' : 'Tìm mẫu QC, tiêu đề, nội dung...'}
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
        />
      </div>

      {loading && !activePayload ? (
        <div className="v2-ads__empty" role="status" aria-busy="true">
          Đang tải dữ liệu Meta Graph API v22.0...
        </div>
      ) : currentRows.length === 0 ? (
        <div className="v2-ads__empty">
          {view === 'adsets'
            ? 'Không có Nhóm quảng cáo Meta nào khớp bộ lọc hiện tại.'
            : 'Không có Mẫu quảng cáo / Creative Meta nào khớp bộ lọc hiện tại.'}
        </div>
      ) : view === 'adsets' ? (
        <div className="v2-ads__table-wrap">
          <table className="v2-ads__table">
            <thead>
              <tr>
                <th>Nhóm quảng cáo (Ad Set)</th>
                <th>Target &amp; Mục tiêu</th>
                <th>Ngân sách/ngày</th>
                <th>Chi tiêu</th>
                <th>Tin nhắn / Giá tin</th>
                <th>CTR / Tần suất</th>
                <th>Sức khỏe</th>
                <th>Chi tiết</th>
              </tr>
            </thead>
            <tbody>
              {filteredAdSets.map((row) => {
                const badge = HEALTH_META[row.health] ?? HEALTH_META.good;
                return (
                  <tr key={row.id}>
                    <td>
                      <div className="v2-ads__camp-name">{row.name}</div>
                      <div className="v2-ads__sync-meta">
                        {row.campaignName ?? row.campaignId} · {row.effectiveStatus}
                      </div>
                    </td>
                    <td>
                      <div>{row.targetingSummary ?? 'Chưa rõ đối tượng'}</div>
                      <div className="v2-ads__sync-meta">
                        {[row.optimizationGoal, row.destinationType].filter(Boolean).join(' · ') || 'Chuẩn'}
                      </div>
                    </td>
                    <td>
                      {row.dailyBudget !== null
                        ? formatCurrency(row.dailyBudget, row.currency)
                        : row.lifetimeBudget !== null
                          ? `Trọn đời ${formatCurrency(row.lifetimeBudget, row.currency)}`
                          : 'CBO (theo camp)'}
                    </td>
                    <td>
                      <strong>{formatCurrency(row.spend, reportingCurrency)}</strong>
                      {row.currency !== reportingCurrency && row.originalSpend > 0 && (
                        <div className="v2-ads__sync-meta">{formatCurrency(row.originalSpend, row.currency)}</div>
                      )}
                    </td>
                    <td>
                      <strong>{row.messagingConversations.toLocaleString('vi-VN')}</strong>
                      <div className="v2-ads__sync-meta">
                        {formatMetricCost(row.costPerMessagingConversation, reportingCurrency)}
                      </div>
                    </td>
                    <td>
                      <div>CTR {row.ctr.toFixed(2)}%</div>
                      <div className="v2-ads__sync-meta">Tần suất {row.frequency.toFixed(2)}</div>
                    </td>
                    <td>
                      <span className={`v2-ads__health-badge is-${badge.tone}`}>{badge.label}</span>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                        onClick={() => onSelectAdSetForAds(row)}
                      >
                        <TrendUpIcon className="v2-ads__btn-icon" />
                        Xem mẫu QC
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="v2-ads__table-wrap">
          <table className="v2-ads__table">
            <thead>
              <tr>
                <th>Mẫu quảng cáo &amp; Creative</th>
                <th>Nội dung hiển thị (đã lọc PII)</th>
                <th>Chi tiêu</th>
                <th>Hiển thị / CTR</th>
                <th>Tin nhắn / Giá tin</th>
                <th>Tần suất</th>
                <th>Sức khỏe</th>
              </tr>
            </thead>
            <tbody>
              {filteredAds.map((row) => {
                const badge = HEALTH_META[row.health] ?? HEALTH_META.good;
                return (
                  <tr key={row.id}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        {row.thumbnailUrl ? (
                          <img
                            src={row.thumbnailUrl}
                            alt={row.name}
                            width={48}
                            height={48}
                            loading="lazy"
                            referrerPolicy="no-referrer"
                            style={{ width: 48, height: 48, objectFit: 'cover', borderRadius: 6, flexShrink: 0 }}
                          />
                        ) : (
                          <div
                            aria-hidden="true"
                            style={{
                              width: 48,
                              height: 48,
                              borderRadius: 6,
                              flexShrink: 0,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              background: 'var(--bg-subtle, rgba(128,128,128,0.12))',
                              fontSize: 11,
                            }}
                          >
                            {row.objectType === 'VIDEO' ? 'VID' : 'IMG'}
                          </div>
                        )}
                        <div>
                          <div className="v2-ads__camp-name">{row.name}</div>
                          <div className="v2-ads__sync-meta">
                            {row.adSetName ?? row.adSetId} · {row.effectiveStatus}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td>
                      {row.creativeTitle && <div style={{ fontWeight: 600 }}>{row.creativeTitle}</div>}
                      <div className="v2-ads__sync-meta">
                        {row.creativeBody ?? 'Không có mô tả văn bản'}
                      </div>
                      {(row.objectType || row.callToActionType) && (
                        <div className="v2-ads__sync-meta">
                          {[row.objectType, row.callToActionType].filter(Boolean).join(' · ')}
                        </div>
                      )}
                    </td>
                    <td>
                      <strong>{formatCurrency(row.spend, reportingCurrency)}</strong>
                      {row.currency !== reportingCurrency && row.originalSpend > 0 && (
                        <div className="v2-ads__sync-meta">{formatCurrency(row.originalSpend, row.currency)}</div>
                      )}
                    </td>
                    <td>
                      <div>{row.impressions.toLocaleString('vi-VN')} imp</div>
                      <div className="v2-ads__sync-meta">CTR {row.ctr.toFixed(2)}% · {row.clicks.toLocaleString('vi-VN')} click</div>
                    </td>
                    <td>
                      <strong>{row.messagingConversations.toLocaleString('vi-VN')}</strong>
                      <div className="v2-ads__sync-meta">
                        {formatMetricCost(row.costPerMessagingConversation, reportingCurrency)}
                      </div>
                    </td>
                    <td>{row.frequency.toFixed(2)}</td>
                    <td>
                      <span className={`v2-ads__health-badge is-${badge.tone}`}>{badge.label}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
