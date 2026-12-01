import { useEffect, useMemo, useRef, useState } from 'react';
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
  onSaveConfig: (nextConfig: AdsWorkspaceOptimizerConfig) => Promise<boolean | void>;
  onOpenAdvancedModal: () => void;
}

function numOrZero(raw: string): number {
  const cleaned = raw.replace(/[^\d.-]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function parseNullableDecimal(raw: string): number | null {
  const trimmed = raw.trim().replace(',', '.');
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : Number.NaN;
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
  const [closeRateText, setCloseRateText] = useState<string>(
    config.economics.phoneCloseRatePct !== null ? String(config.economics.phoneCloseRatePct) : '',
  );
  const [cirText, setCirText] = useState<string>(String(config.economics.targetMarketingCostPct));
  const [dirty, setDirty] = useState<boolean>(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const configSigRef = useRef<string>(JSON.stringify(config));

  useEffect(() => {
    const nextSig = JSON.stringify(config);
    if (nextSig === configSigRef.current) return;
    configSigRef.current = nextSig;
    if (dirty) {
      if (config.updatedAt === draft.updatedAt) return;
      // Preserve unsaved Goals fields while merging non-Goals updates (e.g. COGS/POAS saved in Advanced modal)
      setDraft((prev) => ({
        ...config,
        kpi: {
          ...config.kpi,
          targetPhoneCaptureRatePct: prev.kpi.targetPhoneCaptureRatePct,
          targetCostPerMessageVnd: prev.kpi.targetCostPerMessageVnd,
          targetCostPerPhoneLeadVnd: prev.kpi.targetCostPerPhoneLeadVnd,
        },
        economics: {
          ...config.economics,
          avgOrderValueVnd: prev.economics.avgOrderValueVnd,
          phoneCloseRatePct: prev.economics.phoneCloseRatePct,
          targetMarketingCostPct: prev.economics.targetMarketingCostPct,
          useCirPhoneCap: prev.economics.useCirPhoneCap,
        },
      }));
      return;
    }
    setDraft(config);
    setCloseRateText(config.economics.phoneCloseRatePct !== null ? String(config.economics.phoneCloseRatePct) : '');
    setCirText(String(config.economics.targetMarketingCostPct));
    setDirty(false);
    setLocalError(null);
  }, [config, dirty, draft.updatedAt]);

  const parsedCir = useMemo(() => parseNullableDecimal(cirText), [cirText]);
  const parsedCloseRate = useMemo(() => parseNullableDecimal(closeRateText), [closeRateText]);
  const cirValid = parsedCir !== null && Number.isFinite(parsedCir) && parsedCir >= 1 && parsedCir <= 80;
  const closeRateValid =
    parsedCloseRate === null || (Number.isFinite(parsedCloseRate) && parsedCloseRate >= 0.5 && parsedCloseRate <= 100);

  const previewConfig = useMemo<AdsWorkspaceOptimizerConfig>(() => ({
    ...draft,
    economics: {
      ...draft.economics,
      targetMarketingCostPct: cirValid ? parsedCir! : Number.NaN,
      phoneCloseRatePct: closeRateValid ? parsedCloseRate : null,
    },
  }), [cirValid, closeRateValid, draft, parsedCir, parsedCloseRate]);

  const liveCap = useMemo(() => resolveEffectiveCostPerPhoneCap(previewConfig), [previewConfig]);

  const applyQuickTemplate = (aov: number, closePct: number, cirPct: number, capturePct: number) => {
    setDraft((prev) => ({
      ...prev,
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
    setCloseRateText(String(closePct));
    setCirText(String(cirPct));
    setDirty(true);
    setLocalError(null);
  };

  const handleSave = async () => {
    if (!cirValid) {
      setLocalError('Mốc chi phí Marketing (%) phải nằm trong khoảng 1 đến 80.');
      return;
    }
    if (!closeRateValid) {
      setLocalError('Tỷ lệ chốt đơn từ SĐT (%) phải để trống hoặc nằm trong khoảng 0,5 đến 100.');
      return;
    }
    const resolvedPreset = resolveManualOrdersDatePreset(
      config.economics,
      draft.economics,
      activeDatePreset,
    );
    const candidate: AdsWorkspaceOptimizerConfig = {
      ...draft,
      economics: {
        ...draft.economics,
        targetMarketingCostPct: parsedCir!,
        phoneCloseRatePct: parsedCloseRate,
        manualOrdersDatePreset: resolvedPreset,
      },
    };
    const validated = validateAdsOptimizerConfig(candidate);
    if (!validated) {
      setLocalError('Thông số chưa hợp lệ. Kiểm tra AOV >= 0, % chốt SĐT từ 0,5 đến 100, mốc MKT từ 1% đến 80%.');
      return;
    }
    setLocalError(null);
    const saved = await onSaveConfig(validated);
    if (saved !== false) {
      setDirty(false);
    }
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
            title="Điền nháp AOV (dùng chung cho mục tiêu & POAS), % chốt SĐT và mốc MKT 15% (bấm Lưu để áp dụng)"
            disabled={!canManage}
            onClick={() => applyQuickTemplate(5_000_000, 20, 15, 22)}
          >
            Mẫu Xưởng Đồng / Nội thất (Đơn 5tr · Chốt 20% · MKT 15%)
          </button>
          <button
            type="button"
            className="v2-ads__filter-chip"
            title="Điền nháp AOV (dùng chung cho mục tiêu & POAS), % chốt SĐT và mốc MKT 15% (bấm Lưu để áp dụng)"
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
              onChange={(e) => {
                setDirty(true);
                setDraft((p) => ({
                  ...p,
                  economics: { ...p.economics, avgOrderValueVnd: numOrZero(e.currentTarget.value) },
                }));
              }}
            />
          </label>

          <label className="v2-ads__field">
            <span>2. Tỷ lệ chốt đơn từ SĐT (%)</span>
            <input
              type="text"
              inputMode="decimal"
              placeholder="Ví dụ: 20 hoặc 0.8"
              disabled={!canManage}
              value={closeRateText}
              onChange={(e) => {
                setDirty(true);
                setCloseRateText(e.currentTarget.value);
              }}
            />
          </label>

          <label className="v2-ads__field">
            <span>3. Mốc chi phí Marketing (%)</span>
            <input
              type="text"
              inputMode="decimal"
              placeholder="Ví dụ: 15"
              disabled={!canManage}
              value={cirText}
              onChange={(e) => {
                setDirty(true);
                setCirText(e.currentTarget.value);
              }}
            />
          </label>
        </div>

        {/* Polar-style live formula result */}
        <div className="v2-ads__cir-result" role="region" aria-label="Kết quả tính trần Giá trên SĐT">
          <div className="v2-ads__cir-formula">
            <CostIcon className="v2-ads__chip-icon" />
            <span>
              Trần Giá/SĐT = AOV ({fmtVnd(draft.economics.avgOrderValueVnd)}) x Chốt SĐT (
              {closeRateValid && parsedCloseRate !== null ? `${parsedCloseRate}%` : '?'}) x MKT (
              {cirValid ? `${parsedCir}%` : '?'})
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
              <small>
                {liveCap.capSource === 'cir_formula' && cirValid
                  ? `Trần Giá / SĐT (Đạt <= ${parsedCir}%)`
                  : 'Ngưỡng Giá / SĐT hiện hành'}
              </small>
              <strong>{cirValid ? fmtVnd(liveCap.effectiveCostPerPhoneCapVnd) : '-'}</strong>
            </div>
            <div>
              <small>Ngưỡng Tốt để Scale (&le; 70%)</small>
              <strong>{cirValid ? fmtVnd(liveCap.goodCostPerPhoneCapVnd) : '-'}</strong>
            </div>
          </div>

          <label className="v2-ads__cir-toggle">
            <input
              type="checkbox"
              disabled={!canManage}
              checked={draft.economics.useCirPhoneCap}
              onChange={(e) => {
                setDirty(true);
                setDraft((p) => ({
                  ...p,
                  economics: { ...p.economics, useCirPhoneCap: e.currentTarget.checked },
                }));
              }}
            />
            <span>
              Tự động áp dụng Trần Giá/SĐT từ công thức MKT {cirValid ? `${parsedCir}%` : 'mục tiêu'} để chấm đèn KPI
            </span>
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
              onChange={(e) => {
                setDirty(true);
                setDraft((p) => ({
                  ...p,
                  kpi: { ...p.kpi, targetPhoneCaptureRatePct: numOrZero(e.currentTarget.value) },
                }));
              }}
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
              onChange={(e) => {
                setDirty(true);
                setDraft((p) => ({
                  ...p,
                  kpi: { ...p.kpi, targetCostPerMessageVnd: numOrZero(e.currentTarget.value) },
                }));
              }}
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
                onChange={(e) => {
                  setDirty(true);
                  setDraft((p) => ({
                    ...p,
                    kpi: { ...p.kpi, targetCostPerPhoneLeadVnd: numOrZero(e.currentTarget.value) },
                  }));
                }}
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
              {saving ? 'Đang lưu...' : dirty ? 'Lưu mục tiêu KPI*' : 'Lưu mục tiêu KPI'}
            </button>
          ) : (
            <span className="v2-ads__sync-meta">Chỉ Quản trị viên (owner/manager) mới được lưu mục tiêu KPI.</span>
          )}
        </div>
      </section>

      {/* Right: Birch-style 1-Sentence Rule Card + Honest Read-Only Schedule Preview */}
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
              <strong>Giá / SĐT</strong> &gt; <strong>{cirValid ? fmtVnd(liveCap.failCostPerPhoneCapVnd) : '?'}</strong>
              {' '}HOẶC <strong>Tỷ lệ ra SĐT</strong> &lt;{' '}
              <strong>{Number((draft.kpi.targetPhoneCaptureRatePct * 0.8).toFixed(1))}%</strong>
              {' '}(80% mục tiêu {draft.kpi.targetPhoneCaptureRatePct}%)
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

        <div className="v2-ads__birch-schedule" aria-label="Các mẫu lịch theo dõi dự kiến Pha 2">
          {ADS_SCHEDULE_TEMPLATE_PREVIEWS.map((tpl) => (
            <article key={tpl.id} className="v2-ads__birch-radio">
              <div>
                <div className="v2-ads__birch-radio-top">
                  <strong>{tpl.name}</strong>
                  <span className="v2-ads__pill">{tpl.cadenceLabel}</span>
                </div>
                <p>{tpl.description}</p>
              </div>
            </article>
          ))}
        </div>

        <p className="v2-ads__panel-hint">
          Ghi chú: Ở Pha 1 các lịch trên là bản xem trước chỉ đọc. Tính năng bật/tắt chạy lịch tự động nền và đồng bộ doanh thu/giá vốn từ Pancake POS sẽ được kích hoạt ở Pha 2.
        </p>
      </section>
    </div>
  );
}
