import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ADS_PRESET_LABELS,
  computeAdsUnitEconomics,
  getDefaultAdsOptimizerConfig,
  resolveManualOrdersDatePreset,
  validateAdsOptimizerConfig,
  type AdsKpiPresetId,
  type AdsWorkspaceOptimizerConfig,
} from '../../shared/marketing-ads-optimizer';
import {
  ADS_DATE_PRESET_LABELS,
  type AdsDatePreset,
  type AdsOverviewPayload,
} from '../../shared/marketing-ads-types';
import { CloseIcon, CostIcon, SettingsIcon } from '../components/AppIcons';

export interface AdsKpiConfigModalProps {
  open: boolean;
  canManage: boolean;
  saving: boolean;
  activeDatePreset: AdsDatePreset;
  config: AdsWorkspaceOptimizerConfig;
  overview: AdsOverviewPayload | null;
  onClose: () => void;
  onSave: (nextConfig: AdsWorkspaceOptimizerConfig) => Promise<boolean | void>;
}

function numOrZero(raw: string): number {
  const cleaned = raw.replace(/[^\d.-]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function nullableInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed.replace(/[^\d]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : null;
}

export function AdsKpiConfigModal({
  open,
  canManage,
  saving,
  activeDatePreset,
  config,
  overview,
  onClose,
  onSave,
}: AdsKpiConfigModalProps) {
  const [draft, setDraft] = useState<AdsWorkspaceOptimizerConfig>(config);
  const [localError, setLocalError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef<boolean>(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setDraft(config);
      setLocalError(null);
      window.setTimeout(() => closeBtnRef.current?.focus(), 0);
    } else if (!open && wasOpenRef.current) {
      returnFocusRef.current?.focus();
      returnFocusRef.current = null;
    }
    wasOpenRef.current = open;
  }, [config, open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
        return;
      }
      if (event.key === 'Tab' && modalRef.current) {
        const focusables = modalRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !modalRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !modalRef.current.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  const previewEconomics = useMemo(() => {
    const sampleOverview = overview ?? {
      datePreset: 'last_7d' as const,
      blended: {
        spend: 1_000_000,
        impressions: 0,
        clicks: 0,
        reach: 0,
        ctr: 0,
        cpc: 0,
        cpm: 0,
        messagingConversations: 0,
        costPerMessagingConversation: null,
        crmPhoneLeads: 0,
        costPerPhoneLead: null,
        phoneCaptureRate: null,
        crmDeposits: 0,
        costPerDeposit: null,
      },
    };
    return computeAdsUnitEconomics(sampleOverview, draft.economics);
  }, [draft.economics, overview]);

  if (!open) return null;

  const applyPreset = (presetId: AdsKpiPresetId) => {
    const preset = getDefaultAdsOptimizerConfig(presetId);
    setDraft((prev) => ({
      ...preset,
      economics: {
        ...preset.economics,
        targetMarketingCostPct: prev.economics.targetMarketingCostPct,
        phoneCloseRatePct: prev.economics.phoneCloseRatePct,
        useCirPhoneCap: prev.economics.useCirPhoneCap,
        manualConfirmedOrders: prev.economics.manualConfirmedOrders,
        manualDeliveredOrders: prev.economics.manualDeliveredOrders,
        manualShopTotalRevenueVnd: prev.economics.manualShopTotalRevenueVnd,
      },
    }));
    setLocalError(null);
  };

  const handleSubmit = async () => {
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
      setLocalError('Thông số không hợp lệ. Kiểm tra mẫu chi tiêu >= 10.000 đ, tần suất cảnh báo <= tần suất nguy hiểm và đơn giao <= đơn chốt.');
      return;
    }
    setLocalError(null);
    await onSave(validated);
  };

  return (
    <div
      className="v2-ads__modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="v2-ads-kpi-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={modalRef} className="v2-ads__modal v2-ads__modal--wide">
        <div className="v2-ads__modal-head">
          <div>
            <h3 id="v2-ads-kpi-modal-title">
              <SettingsIcon className="v2-ads__btn-icon" /> Cấu hình KPI 3 mức &amp; Hồ sơ Giá vốn (POAS / ROAS)
            </h3>
            <p className="v2-ads__subtitle">
              Thiết lập ngưỡng Chưa đạt / Đạt / Tốt và cấu trúc chi phí bán hàng (số đơn nhập tay gắn chặt với kỳ: {ADS_DATE_PRESET_LABELS[activeDatePreset]}).
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="v2-button v2-button--ghost v2-ads__modal-close"
            aria-label="Đóng cấu hình KPI"
            onClick={onClose}
          >
            <CloseIcon className="v2-ads__btn-icon" />
            Đóng
          </button>
        </div>

        <div className="v2-ads__config-body">
          <section className="v2-ads__config-section">
            <h4 className="v2-ads__config-heading">1. Chọn mẫu KPI theo mô hình kinh doanh</h4>
            <div className="v2-ads__preset-grid" role="group" aria-label="Mẫu KPI gợi ý">
              {(Object.keys(ADS_PRESET_LABELS) as AdsKpiPresetId[]).map((presetId) => {
                const info = ADS_PRESET_LABELS[presetId];
                const active = draft.presetId === presetId;
                return (
                  <button
                    key={presetId}
                    type="button"
                    className={`v2-ads__preset-card${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    disabled={!canManage}
                    onClick={() => applyPreset(presetId)}
                  >
                    <strong>{info.label}</strong>
                    <span>{info.hint}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <div className="v2-ads__config-columns">
            <section className="v2-ads__config-section">
              <h4 className="v2-ads__config-heading">2. Ngưỡng KPI mục tiêu &amp; Mẫu tối thiểu</h4>
              <div className="v2-ads__form-grid">
                <label className="v2-ads__field">
                  <span>Giá / Tin mục tiêu (VND)</span>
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

                <label className="v2-ads__field">
                  <span>Giá / SĐT mục tiêu (VND)</span>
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
                  <span>POAS mục tiêu Scale (x)</span>
                  <input
                    type="number"
                    min={1.0}
                    max={20}
                    step={0.1}
                    disabled={!canManage}
                    value={draft.kpi.targetPoas}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      kpi: { ...p.kpi, targetPoas: numOrZero(e.currentTarget.value) },
                    }))}
                  />
                </label>

                <label className="v2-ads__field">
                  <span>Tần suất cảnh báo mỏi</span>
                  <input
                    type="number"
                    min={1.1}
                    max={15}
                    step={0.1}
                    disabled={!canManage}
                    value={draft.kpi.maxFrequencyWarn}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      kpi: { ...p.kpi, maxFrequencyWarn: numOrZero(e.currentTarget.value) },
                    }))}
                  />
                </label>

                <label className="v2-ads__field">
                  <span>Tần suất nguy hiểm (Đỏ)</span>
                  <input
                    type="number"
                    min={1.2}
                    max={20}
                    step={0.1}
                    disabled={!canManage}
                    value={draft.kpi.maxFrequencyDanger}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      kpi: { ...p.kpi, maxFrequencyDanger: numOrZero(e.currentTarget.value) },
                    }))}
                  />
                </label>

                <label className="v2-ads__field">
                  <span>Chi tiêu mẫu tối thiểu (VND)</span>
                  <input
                    type="number"
                    min={0}
                    step={50000}
                    disabled={!canManage}
                    value={draft.kpi.minSpendSampleVnd}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      kpi: { ...p.kpi, minSpendSampleVnd: numOrZero(e.currentTarget.value) },
                    }))}
                  />
                </label>

                <label className="v2-ads__field">
                  <span>Số tin mẫu tối thiểu</span>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    disabled={!canManage}
                    value={draft.kpi.minMessagesSample}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      kpi: { ...p.kpi, minMessagesSample: numOrZero(e.currentTarget.value) },
                    }))}
                  />
                </label>
              </div>
            </section>

            <section className="v2-ads__config-section">
              <h4 className="v2-ads__config-heading">3. Giá vốn, COD &amp; Lợi nhuận (Unit Economics)</h4>
              <div className="v2-ads__form-grid">
                <label className="v2-ads__field">
                  <span>Biên lợi nhuận gộp (%)</span>
                  <input
                    type="number"
                    min={5}
                    max={95}
                    step={1}
                    disabled={!canManage}
                    value={draft.economics.grossMarginPct}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      economics: { ...p.economics, grossMarginPct: numOrZero(e.currentTarget.value) },
                    }))}
                  />
                </label>

                <label className="v2-ads__field">
                  <span>Giá trị đơn trung bình AOV (VND)</span>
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
                  <span>Phí Ship + COD / đơn (VND)</span>
                  <input
                    type="number"
                    min={0}
                    step={5000}
                    disabled={!canManage}
                    value={draft.economics.shippingAndCodFeePerOrderVnd}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      economics: { ...p.economics, shippingAndCodFeePerOrderVnd: numOrZero(e.currentTarget.value) },
                    }))}
                  />
                </label>

                <label className="v2-ads__field">
                  <span>Tỷ lệ hủy / hoàn COD (%)</span>
                  <input
                    type="number"
                    min={0}
                    max={80}
                    step={1}
                    disabled={!canManage}
                    value={draft.economics.returnRatePct}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      economics: { ...p.economics, returnRatePct: numOrZero(e.currentTarget.value) },
                    }))}
                  />
                </label>

                <label className="v2-ads__field">
                  <span>Hoa hồng Sale (%)</span>
                  <input
                    type="number"
                    min={0}
                    max={50}
                    step={0.5}
                    disabled={!canManage}
                    value={draft.economics.salesCommissionPct}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      economics: { ...p.economics, salesCommissionPct: numOrZero(e.currentTarget.value) },
                    }))}
                  />
                </label>

                <label className="v2-ads__field">
                  <span>Độ trễ chín đơn COD (ngày)</span>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    step={1}
                    disabled={!canManage}
                    value={draft.economics.codMaturityDays}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      economics: { ...p.economics, codMaturityDays: numOrZero(e.currentTarget.value) },
                    }))}
                  />
                </label>

                <label className="v2-ads__field">
                  <span>Đơn chốt trong kỳ (tùy chọn)</span>
                  <input
                    type="number"
                    min={0}
                    placeholder="Bỏ trống nếu chưa có"
                    disabled={!canManage}
                    value={draft.economics.manualConfirmedOrders ?? ''}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      economics: { ...p.economics, manualConfirmedOrders: nullableInt(e.currentTarget.value) },
                    }))}
                  />
                </label>

                <label className="v2-ads__field">
                  <span>Đơn giao thành công (tùy chọn)</span>
                  <input
                    type="number"
                    min={0}
                    placeholder="Tự ước tính theo % hoàn"
                    disabled={!canManage}
                    value={draft.economics.manualDeliveredOrders ?? ''}
                    onChange={(e) => setDraft((p) => ({
                      ...p,
                      economics: { ...p.economics, manualDeliveredOrders: nullableInt(e.currentTarget.value) },
                    }))}
                  />
                </label>
              </div>
            </section>
          </div>

          <div className="v2-ads__econ-preview">
            <CostIcon className="v2-ads__btn-icon" />
            <div>
              <strong>
                Biên lãi ròng trước Ads: {previewEconomics.netContributionMarginPct !== null ? `${previewEconomics.netContributionMarginPct}%` : '-'}
                {' · '}
                Break-Even ROAS hòa vốn: {previewEconomics.breakEvenRoas !== null ? `${previewEconomics.breakEvenRoas}x` : 'Không khả thi'}
              </strong>
              <span>
                Bất kỳ chiến dịch nào có Net ROAS thấp hơn mức hòa vốn (POAS &lt; 1,0x) đang gây lỗ dòng tiền thực.
              </span>
            </div>
          </div>

          {localError && (
            <div className="cmr-alert cmr-alert--error" role="alert">{localError}</div>
          )}
        </div>

        <div className="v2-ads__modal-actions">
          <span className="v2-ads__sync-meta">
            {canManage ? 'Lưu theo workspace hiện tại (không chứa dữ liệu PII).' : 'Vai trò hiện tại chỉ được xem cấu hình.'}
          </span>
          <div className="v2-ads__header-actions">
            <button type="button" className="v2-button v2-button--ghost" onClick={onClose}>
              Huỷ
            </button>
            {canManage && (
              <button
                type="button"
                className="v2-button v2-button--primary"
                disabled={saving}
                onClick={() => { void handleSubmit(); }}
              >
                {saving ? 'Đang lưu...' : 'Lưu KPI & Giá vốn'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
