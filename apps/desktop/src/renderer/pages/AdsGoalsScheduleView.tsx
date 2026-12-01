import { useEffect, useMemo, useState } from 'react';
import {
  ADS_SCHEDULE_TEMPLATE_PREVIEWS,
  resolveEffectiveCostPerPhoneCap,
  resolveManualOrdersDatePreset,
  validateAdsOptimizerConfig,
  type AdsWorkspaceOptimizerConfig,
} from '../../shared/marketing-ads-optimizer';
import type { AdsDatePreset } from '../../shared/marketing-ads-types';
import { CostIcon, SettingsIcon, StatusIcon } from '../components/AppIcons';

export interface AdsGoalsScheduleViewProps {
  config: AdsWorkspaceOptimizerConfig;
  activeDatePreset: AdsDatePreset;
  canManage: boolean;
  saving: boolean;
  onSaveConfig: (nextConfig: AdsWorkspaceOptimizerConfig) => Promise<void>;
  onOpenAdvancedModal: () => void;
}

function numOrZero(raw: string): number {
  const cleaned = raw.replace(/[^\d.-]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function nullableFloat(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed.replace(/[^\d.]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function fmtVnd(amount: number): string {
  return `${Math.round(amount).toLocaleString('vi-VN')} đ`;
}

export function AdsGoalsScheduleView({
  config,
  activeDatePreset,
  canManage,
  saving,
  onSaveConfig,
  onOpenAdvancedModal,
}: AdsGoalsScheduleViewProps) {
  const [draft, setDraft] = useState<AdsWorkspaceOptimizerConfig>(config);
  const [selectedScheduleId, setSelectedScheduleId] = useState<string>(
    ADS_SCHEDULE_TEMPLATE_PREVIEWS[1]?.id ?? ADS_SCHEDULE_TEMPLATE_PREVIEWS[0].id,
  );
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(config);
    setLocalError(null);
  }, [config]);

  const liveCap = useMemo(() => resolveEffectiveCostPerPhoneCap(draft), [draft]);

  const applyQuickTemplate = (aov: number, closePct: number, cirPct: number, capturePct: number) => {
    setDraft((prev) => ({
      ...prev,
      presetId: 'messenger_lead_vn',
      kpi: {
        ...prev.kpi,
        targetPhoneCaptureRatePct: capturePct,
      },
      economics: {
        ...prev.economics,
        avgOrderValueVnd: aov,
        phoneCloseRatePct: closePct,
        targetMarketingCostPct: cirPct,
        useCirPhoneCap: true,
      },
    }));
    setLocalError(null);
  };

  const handleSave = async () => {
    const resolvedPreset = resolveManualOrdersDatePreset(
      config.economics,
      draft.economics,
      activeDatePreset,
    );
    const candidate: AdsWorkspaceOptimizerConfig = {
      ...draft,
      economics: {
        ...draft.economics,
        manualOrdersDatePreset: resolvedPreset,
      },
    };
    const validated = validateAdsOptimizerConfig(candidate);
    if (!validated) {
      setLocalError('Thông số chưa hợp lệ. Kiểm tra AOV >= 0, % chốt SĐT từ 0,5 đến 100, mốc MKT từ 1% đến 80%.');
      return;
    }
    setLocalError(null);
    await onSaveConfig(validated);
  };

  return (
    <div className="v2-ads__goals-grid">
      {/* Left: Cách B Formula - AOV x Close Rate x MKT % -> Allowed Cost/Phone */}
      <section className="v2-ads__panel v2-ads__goals-panel" aria-label="Công thức mục tiêu KPI 15% Marketing">
        <div className="v2-ads__panel-head">
          <div>
            <h3 className="v2-ads__panel-title">Công thức Trần Giá / SĐT (Cách B · Mốc MKT %)</h3>
            <p className="v2-ads__panel-hint">
              Nhập 3 số ước lượng theo thực tế bán hàng để hệ thống tự tính ngược Trần Giá/SĐT và tô đèn KPI.
            </p>
          </div>
        </div>

        <div className="v2-ads__template-chips" role="group" aria-label="Mẫu điền nhanh">
          <button
            type="button"
            className="v2-ads__filter-chip"
            disabled={!canManage}
            onClick={() => applyQuickTemplate(5_000_000, 20, 15, 22)}
          >
            Mẫu Xưởng Đồng / Nội thất (Đơn 5tr · Chốt 20% · MKT 15%)
          </button>
          <button
            type="button"
            className="v2-ads__filter-chip"
            disabled={!canManage}
            onClick={() => applyQuickTemplate(1_500_000, 25, 15, 25)}
          >
            Mẫu Bán lẻ Messenger (Đơn 1,5tr · Chốt 25% · MKT 15%)
          </button>
        </div>

        <div className="v2-ads__cir-inputs">
          <label className="v2-ads__field">
            <span>1. Giá trị đơn trung bình - AOV (VND)</span>
            <input
              type="number"
              min={0}
              step={100000}
              disabled={!canManage}
              value={draft.economics.avgOrderValueVnd}
              onChange={(e) => setDraft((p) => ({
                ...p,
                economics: { ...p.economics, avgOrderValueVnd: numOrZero(e.currentTarget.value) },
              }))}
            />
          </label>

          <label className="v2-ads__field">
            <span>2. Tỷ lệ chốt đơn từ SĐT (%)</span>
            <input
              type="number"
              min={0.5}
              max={100}
              step={0.5}
              placeholder="Ví dụ: 20"
              disabled={!canManage}
              value={draft.economics.phoneCloseRatePct ?? ''}
              onChange={(e) => setDraft((p) => ({
                ...p,
                economics: { ...p.economics, phoneCloseRatePct: nullableFloat(e.currentTarget.value) },
              }))}
            />
          </label>

          <label className="v2-ads__field">
            <span>3. Mốc chi phí Marketing (%)</span>
            <input
              type="number"
              min={1}
              max={80}
              step={0.5}
              disabled={!canManage}
              value={draft.economics.targetMarketingCostPct}
              onChange={(e) => setDraft((p) => ({
                ...p,
                economics: { ...p.economics, targetMarketingCostPct: numOrZero(e.currentTarget.value) },
              }))}
            />
          </label>
        </div>

        {/* Polar-style live formula result */}
        <div className="v2-ads__cir-result" role="region" aria-label="Kết quả tính trần Giá trên SĐT">
          <div className="v2-ads__cir-formula">
            <CostIcon className="v2-ads__chip-icon" />
            <span>
              Trần Giá/SĐT = AOV ({fmtVnd(draft.economics.avgOrderValueVnd)}) x Chốt SĐT ({draft.economics.phoneCloseRatePct ?? '?'}%) x MKT ({draft.economics.targetMarketingCostPct}%)
            </span>
          </div>
          <div className="v2-ads__cir-metrics">
            <div>
              <small>Doanh số kỳ vọng / 1 SĐT</small>
              <strong>
                {liveCap.expectedRevenuePerPhoneVnd !== null
                  ? fmtVnd(liveCap.expectedRevenuePerPhoneVnd)
                  : 'Nhập % chốt SĐT'}
              </strong>
            </div>
            <div className="is-highlight">
              <small>Trần Giá / SĐT (Đạt &le; {draft.economics.targetMarketingCostPct}%)</small>
              <strong>{fmtVnd(liveCap.effectiveCostPerPhoneCapVnd)}</strong>
            </div>
            <div>
              <small>Ngưỡng Tốt để Scale (&le; 70%)</small>
              <strong>{fmtVnd(liveCap.goodCostPerPhoneCapVnd)}</strong>
            </div>
          </div>

          <label className="v2-ads__cir-toggle">
            <input
              type="checkbox"
              disabled={!canManage}
              checked={draft.economics.useCirPhoneCap}
              onChange={(e) => setDraft((p) => ({
                ...p,
                economics: { ...p.economics, useCirPhoneCap: e.currentTarget.checked },
              }))}
            />
            <span>Tự động áp dụng Trần Giá/SĐT từ công thức MKT {draft.economics.targetMarketingCostPct}% để chấm đèn KPI</span>
          </label>
        </div>

        <div className="v2-ads__cir-secondary">
          <label className="v2-ads__field">
            <span>Tỷ lệ ra SĐT mục tiêu (%)</span>
            <input
              type="number"
              min={1}
              max={100}
              step={1}
              disabled={!canManage}
              value={draft.kpi.targetPhoneCaptureRatePct}
              onChange={(e) => setDraft((p) => ({
                ...p,
                kpi: { ...p.kpi, targetPhoneCaptureRatePct: numOrZero(e.currentTarget.value) },
              }))}
            />
          </label>

          <label className="v2-ads__field">
            <span>Giá / Tin nhắn mục tiêu (VND)</span>
            <input
              type="number"
              min={1000}
              step={5000}
              disabled={!canManage}
              value={draft.kpi.targetCostPerMessageVnd}
              onChange={(e) => setDraft((p) => ({
                ...p,
                kpi: { ...p.kpi, targetCostPerMessageVnd: numOrZero(e.currentTarget.value) },
              }))}
            />
          </label>

          {(!draft.economics.useCirPhoneCap || liveCap.derivedCostPerPhoneCapVnd === null) && (
            <label className="v2-ads__field">
              <span>Giá / SĐT nhập tay (VND)</span>
              <input
                type="number"
                min={5000}
                step={10000}
                disabled={!canManage}
                value={draft.kpi.targetCostPerPhoneLeadVnd}
                onChange={(e) => setDraft((p) => ({
                  ...p,
                  kpi: { ...p.kpi, targetCostPerPhoneLeadVnd: numOrZero(e.currentTarget.value) },
                }))}
              />
            </label>
          )}
        </div>

        {localError && (
          <div className="cmr-alert cmr-alert--error v2-ads__banner" role="alert">
            <span>{localError}</span>
          </div>
        )}

        <div className="v2-ads__goals-footer">
          <button
            type="button"
            className="v2-button v2-button--ghost v2-ads__btn"
            onClick={onOpenAdvancedModal}
          >
            <SettingsIcon className="v2-ads__btn-icon" />
            Nâng cao: Giá vốn (COGS), Hoàn COD &amp; POAS
          </button>

          {canManage ? (
            <button
              type="button"
              className="v2-button v2-button--primary v2-ads__btn"
              disabled={saving}
              onClick={() => { void handleSave(); }}
            >
              {saving ? 'Đang lưu...' : 'Lưu mục tiêu KPI'}
            </button>
          ) : (
            <span className="v2-ads__sync-meta">Chỉ Quản trị viên (owner/manager) mới được lưu mục tiêu KPI.</span>
          )}
        </div>
      </section>

      {/* Right: Birch-style 1-Sentence Rule Card + 3-Radio Schedule Selector */}
      <section className="v2-ads__panel v2-ads__goals-panel" aria-label="Luật cảnh báo và lịch theo dõi">
        <div className="v2-ads__panel-head">
          <div>
            <h3 className="v2-ads__panel-title">Luật cảnh báo &amp; Lịch theo dõi AI</h3>
            <p className="v2-ads__panel-hint">
              Điều kiện kích hoạt chẩn đoán tự động khi chiến dịch chạm ngưỡng đỏ.
            </p>
          </div>
          <span className="v2-ads__meta-chip">
            <StatusIcon className="v2-ads__chip-icon" />
            Xem trước Pha 1
          </span>
        </div>

        <div className="v2-ads__birch-rule">
          <div className="v2-ads__birch-rule-row">
            <span className="v2-ads__birch-op">NẾU</span>
            <span>
              <strong>Giá / SĐT</strong> &gt; <strong>{fmtVnd(liveCap.effectiveCostPerPhoneCapVnd)}</strong>
              {' '}HOẶC <strong>Tỷ lệ ra SĐT</strong> &lt; <strong>{draft.kpi.targetPhoneCaptureRatePct}%</strong>
            </span>
          </div>
          <div className="v2-ads__birch-rule-row">
            <span className="v2-ads__birch-op is-and">VÀ</span>
            <span>
              Chi tiêu tối thiểu &ge; <strong>{fmtVnd(draft.kpi.minSpendSampleVnd)}</strong> (chống báo động giả camp mới chạy)
            </span>
          </div>
          <div className="v2-ads__birch-rule-row">
            <span className="v2-ads__birch-op is-then">THÌ</span>
            <span>
              Gắn cờ <strong>Chưa đạt</strong>, chẩn đoán nguyên nhân Ads vs Page và đẩy thẻ đề xuất bản nháp vào mục <strong>Hôm nay &amp; AI</strong>.
            </span>
          </div>
        </div>

        <div className="v2-ads__birch-schedule" role="radiogroup" aria-label="Chọn tần suất theo dõi mẫu">
          {ADS_SCHEDULE_TEMPLATE_PREVIEWS.map((tpl) => {
            const active = selectedScheduleId === tpl.id;
            return (
              <label
                key={tpl.id}
                className={`v2-ads__birch-radio${active ? ' is-active' : ''}`}
              >
                <input
                  type="radio"
                  name="ads-schedule-preview"
                  checked={active}
                  onChange={() => setSelectedScheduleId(tpl.id)}
                />
                <div>
                  <div className="v2-ads__birch-radio-top">
                    <strong>{tpl.name}</strong>
                    <span className="v2-ads__pill">{tpl.cadenceLabel}</span>
                  </div>
                  <p>{tpl.description}</p>
                </div>
              </label>
            );
          })}
        </div>

        <p className="v2-ads__panel-hint">
          Ghi chú: Ở Pha 1 hệ thống chỉ hoạt động chế độ đọc và tạo bản nháp an toàn. Chạy lịch tự động nền và đồng bộ doanh thu/giá vốn từ Pancake POS sẽ được kích hoạt ở Pha 2.
        </p>
      </section>
    </div>
  );
}
