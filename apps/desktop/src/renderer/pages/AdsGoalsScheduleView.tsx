import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ADS_SCHEDULE_TEMPLATE_PREVIEWS,
  formatNextAdsScheduleRun,
  getDefaultAdsWatchScheduleRules,
  resolveEffectiveCostPerPhoneCap,
  resolveManualOrdersDatePreset,
  resolvePancakeSnapshotForPreset,
  validateAdsOptimizerConfig,
  type AdsPancakePosConnectionSummary,
  type AdsPancakePosShopOption,
  type AdsScheduleTemplateId,
  type AdsWatchSchedulerSnapshot,
  type AdsWorkspaceOptimizerConfig,
} from '../../shared/marketing-ads-optimizer';
import {
  ADS_DATE_PRESET_LABELS,
  type AdsDatePreset,
  type AdsWatchTelegramSaveInput,
  type AdsWatchTelegramStatus,
} from '../../shared/marketing-ads-types';
import { CostIcon, RefreshIcon, SettingsIcon, SparkIcon, StatusIcon } from '../components/AppIcons';

export interface AdsGoalsScheduleViewProps {
  config: AdsWorkspaceOptimizerConfig;
  activeDatePreset: AdsDatePreset;
  canManage: boolean;
  canSync?: boolean;
  saving: boolean;
  onSaveConfig: (nextConfig: AdsWorkspaceOptimizerConfig) => Promise<boolean | void>;
  onOpenAdvancedModal: () => void;
  pancakeStatus?: AdsPancakePosConnectionSummary | null;
  pancakeBusy?: boolean;
  pancakeError?: string | null;
  pancakeShops?: AdsPancakePosShopOption[];
  onConnectPancake?: (input: { apiKey: string; shopId?: string }) => Promise<boolean>;
  onSyncPancake?: (applyToEconomics: boolean) => Promise<void>;
  onDisconnectPancake?: () => Promise<void>;
  watchSnapshot?: AdsWatchSchedulerSnapshot | null;
  watchBusyId?: AdsScheduleTemplateId | null;
  watchError?: string | null;
  onToggleWatchSchedule?: (
    id: AdsScheduleTemplateId,
    enabled: boolean,
    includeAiSummary?: boolean,
  ) => Promise<void>;
  onRunWatchNow?: (id: AdsScheduleTemplateId) => Promise<void>;
  telegramStatus?: AdsWatchTelegramStatus | null;
  telegramBusy?: boolean;
  telegramError?: string | null;
  onSaveTelegramConfig?: (input: AdsWatchTelegramSaveInput) => Promise<boolean>;
  onTestTelegramAlert?: () => Promise<void>;
  onDisconnectTelegram?: () => Promise<void>;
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

/**
 * 3-way merges an incoming server/modal config update into the user's dirty Goals draft:
 * preserves only fields that changed locally relative to `lastSynced`, while adopting
 * upstream updates (including COGS/POAS/budget changes from Advanced modal) for untouched fields.
 */
export function mergeDirtyGoalsConfig(
  currentDraft: AdsWorkspaceOptimizerConfig,
  lastSynced: AdsWorkspaceOptimizerConfig,
  incoming: AdsWorkspaceOptimizerConfig,
  texts?: { closeRateText: string; cirText: string },
): { merged: AdsWorkspaceOptimizerConfig; refreshCloseRate: boolean; refreshCir: boolean } {
  const baselineCloseText =
    lastSynced.economics.phoneCloseRatePct !== null ? String(lastSynced.economics.phoneCloseRatePct) : '';
  const baselineCirText = String(lastSynced.economics.targetMarketingCostPct);
  const closeRateModified = texts
    ? texts.closeRateText !== baselineCloseText
    : currentDraft.economics.phoneCloseRatePct !== lastSynced.economics.phoneCloseRatePct;
  const cirModified = texts
    ? texts.cirText !== baselineCirText
    : currentDraft.economics.targetMarketingCostPct !== lastSynced.economics.targetMarketingCostPct;

  return {
    merged: {
      ...incoming,
      kpi: {
        ...incoming.kpi,
        targetPhoneCaptureRatePct:
          currentDraft.kpi.targetPhoneCaptureRatePct !== lastSynced.kpi.targetPhoneCaptureRatePct
            ? currentDraft.kpi.targetPhoneCaptureRatePct
            : incoming.kpi.targetPhoneCaptureRatePct,
        targetCostPerMessageVnd:
          currentDraft.kpi.targetCostPerMessageVnd !== lastSynced.kpi.targetCostPerMessageVnd
            ? currentDraft.kpi.targetCostPerMessageVnd
            : incoming.kpi.targetCostPerMessageVnd,
        targetCostPerPhoneLeadVnd:
          currentDraft.kpi.targetCostPerPhoneLeadVnd !== lastSynced.kpi.targetCostPerPhoneLeadVnd
            ? currentDraft.kpi.targetCostPerPhoneLeadVnd
            : incoming.kpi.targetCostPerPhoneLeadVnd,
      },
      economics: {
        ...incoming.economics,
        avgOrderValueVnd:
          currentDraft.economics.avgOrderValueVnd !== lastSynced.economics.avgOrderValueVnd
            ? currentDraft.economics.avgOrderValueVnd
            : incoming.economics.avgOrderValueVnd,
        phoneCloseRatePct: closeRateModified
          ? currentDraft.economics.phoneCloseRatePct
          : incoming.economics.phoneCloseRatePct,
        targetMarketingCostPct: cirModified
          ? currentDraft.economics.targetMarketingCostPct
          : incoming.economics.targetMarketingCostPct,
        useCirPhoneCap:
          currentDraft.economics.useCirPhoneCap !== lastSynced.economics.useCirPhoneCap
            ? currentDraft.economics.useCirPhoneCap
            : incoming.economics.useCirPhoneCap,
      },
    },
    refreshCloseRate: !closeRateModified,
    refreshCir: !cirModified,
  };
}

export function AdsGoalsScheduleView({
  config,
  activeDatePreset,
  canManage,
  canSync = canManage,
  saving,
  onSaveConfig,
  onOpenAdvancedModal,
  pancakeStatus = null,
  pancakeBusy = false,
  pancakeError = null,
  pancakeShops = [],
  onConnectPancake,
  onSyncPancake,
  onDisconnectPancake,
  watchSnapshot = null,
  watchBusyId = null,
  watchError = null,
  onToggleWatchSchedule,
  onRunWatchNow,
  telegramStatus = null,
  telegramBusy = false,
  telegramError = null,
  onSaveTelegramConfig,
  onTestTelegramAlert,
  onDisconnectTelegram,
}: AdsGoalsScheduleViewProps) {
  const [draft, setDraft] = useState<AdsWorkspaceOptimizerConfig>(config);
  const [closeRateText, setCloseRateText] = useState<string>(
    config.economics.phoneCloseRatePct !== null ? String(config.economics.phoneCloseRatePct) : '',
  );
  const [cirText, setCirText] = useState<string>(String(config.economics.targetMarketingCostPct));
  const [dirty, setDirty] = useState<boolean>(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [pancakeApiKey, setPancakeApiKey] = useState<string>('');
  const [pancakeShopId, setPancakeShopId] = useState<string>('');
  const [pancakeFormError, setPancakeFormError] = useState<string | null>(null);
  const [tgBotToken, setTgBotToken] = useState<string>('');
  const [tgChatId, setTgChatId] = useState<string>('');
  const [tgFormError, setTgFormError] = useState<string | null>(null);
  const configSigRef = useRef<string>(JSON.stringify(config));
  const lastSyncedConfigRef = useRef<AdsWorkspaceOptimizerConfig>(config);
  const closeRateTextRef = useRef<string>(closeRateText);
  const cirTextRef = useRef<string>(cirText);
  closeRateTextRef.current = closeRateText;
  cirTextRef.current = cirText;

  useEffect(() => {
    const nextSig = JSON.stringify(config);
    if (nextSig === configSigRef.current) return;
    if (dirty) {
      const baseline = lastSyncedConfigRef.current;
      if (config.updatedAt === baseline.updatedAt && config.updatedAt === draft.updatedAt) {
        return;
      }
      const { merged, refreshCloseRate, refreshCir } = mergeDirtyGoalsConfig(
        draft,
        baseline,
        config,
        { closeRateText: closeRateTextRef.current, cirText: cirTextRef.current },
      );
      configSigRef.current = nextSig;
      lastSyncedConfigRef.current = config;
      setDraft(merged);
      if (refreshCloseRate) {
        setCloseRateText(
          config.economics.phoneCloseRatePct !== null ? String(config.economics.phoneCloseRatePct) : '',
        );
      }
      if (refreshCir) {
        setCirText(String(config.economics.targetMarketingCostPct));
      }
      return;
    }
    configSigRef.current = nextSig;
    lastSyncedConfigRef.current = config;
    setDraft(config);
    setCloseRateText(config.economics.phoneCloseRatePct !== null ? String(config.economics.phoneCloseRatePct) : '');
    setCirText(String(config.economics.targetMarketingCostPct));
    setDirty(false);
    setLocalError(null);
  }, [config, dirty, draft]);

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
      schemaVersion: draft.schemaVersion,
      presetId: draft.presetId,
      kpi: draft.kpi,
      economics: {
        ...draft.economics,
        targetMarketingCostPct: parsedCir!,
        phoneCloseRatePct: parsedCloseRate,
        manualOrdersDatePreset: resolvedPreset,
      },
      updatedAt: draft.updatedAt,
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

  const watchRules = useMemo(
    () => watchSnapshot?.rules ?? getDefaultAdsWatchScheduleRules(),
    [watchSnapshot?.rules],
  );
  const enabledWatchCount = useMemo(
    () => watchRules.filter((r) => r.enabled).length,
    [watchRules],
  );
  const recentWatchRuns = watchSnapshot?.recentRuns ?? [];
  const activePresetLabel = ADS_DATE_PRESET_LABELS[activeDatePreset];
  const pancakeSnapshot =
    resolvePancakeSnapshotForPreset(config, activeDatePreset)
    ?? pancakeStatus?.lastSnapshot
    ?? config.pancakeSync
    ?? null;
  const pancakeMatchesWindow = Boolean(pancakeSnapshot && pancakeSnapshot.datePreset === activeDatePreset);

  const handlePancakeConnect = async () => {
    if (!onConnectPancake || !canManage || pancakeBusy) return;
    const key = pancakeApiKey.trim();
    if (key.length < 10) {
      setPancakeFormError('Vui lòng dán API Key Pancake POS hợp lệ (tối thiểu 10 ký tự).');
      return;
    }
    setPancakeFormError(null);
    const connected = await onConnectPancake({
      apiKey: key,
      shopId: pancakeShopId.trim() || undefined,
    });
    if (connected) {
      setPancakeApiKey('');
      setPancakeShopId('');
    }
  };

  return (
    <div className="v2-ads__goals-grid">
      <div className="v2-ads__goals-col">
      {/* Left Top: Cách B Formula - AOV x Close Rate x MKT % -> Allowed Cost/Phone */}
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

      {/* Left Bottom: Pancake POS Read-Only Sync (Real Orders, Revenue, COGS & COD Return Rate) */}
      <section className="v2-ads__panel v2-ads__goals-panel" aria-label="Đồng bộ Pancake POS chỉ đọc">
        <div className="v2-ads__panel-head">
          <div>
            <h3 className="v2-ads__panel-title">Đồng bộ Pancake POS (Chỉ đọc)</h3>
            <p className="v2-ads__panel-hint">
              Lấy doanh thu thực, đơn giao thành công, tỷ lệ hoàn COD và giá vốn từ pos.pages.fm (không lưu SĐT/PII khách hàng).
            </p>
          </div>
          <span className={`v2-ads__pill ${pancakeStatus?.connected ? 'v2-ads__pill--good' : ''}`}>
            {pancakeStatus?.connected ? 'Đã kết nối' : 'Chưa kết nối'}
          </span>
        </div>

        {(pancakeFormError || pancakeError || pancakeStatus?.lastSyncError) && (
          <div className="cmr-alert cmr-alert--error v2-ads__banner" role="alert">
            <span>{pancakeFormError || pancakeError || pancakeStatus?.lastSyncError}</span>
          </div>
        )}

        {pancakeStatus?.connected ? (
          <div className="v2-ads__pancake-connected">
            <div className="v2-ads__pancake-meta">
              <strong>{pancakeStatus.shopName || `Shop #${pancakeStatus.shopId}`}</strong>
              <span className="v2-ads__sync-meta">
                ID: {pancakeStatus.shopId} · Kho mã hóa OS ({pancakeStatus.vaultState === 'ready' ? 'an toàn' : 'đang khóa'})
                {pancakeStatus.lastSyncedAt
                  ? ` · Đồng bộ ${new Date(pancakeStatus.lastSyncedAt).toLocaleString('vi-VN')}`
                  : ''}
              </span>
            </div>

            {pancakeSnapshot && (
              <div className="v2-ads__pancake-stats">
                <div>
                  <small>Kỳ POS</small>
                  <strong>
                    {ADS_DATE_PRESET_LABELS[pancakeSnapshot.datePreset]}
                    {!pancakeMatchesWindow ? ' (khác kỳ đang xem)' : ''}
                  </strong>
                </div>
                <div>
                  <small>Đơn chốt / Đã giao</small>
                  <strong>{pancakeSnapshot.confirmedOrders} / {pancakeSnapshot.deliveredOrders}</strong>
                </div>
                <div>
                  <small>Doanh thu chốt</small>
                  <strong>{fmtVnd(pancakeSnapshot.grossRevenueVnd)}</strong>
                </div>
                <div>
                  <small>AOV thực</small>
                  <strong>{pancakeSnapshot.avgOrderValueVnd ? fmtVnd(pancakeSnapshot.avgOrderValueVnd) : '-'}</strong>
                </div>
                <div>
                  <small>Tỷ lệ hoàn COD</small>
                  <strong>
                    {pancakeSnapshot.observedReturnRatePct !== null
                      ? `${pancakeSnapshot.observedReturnRatePct}%`
                      : 'Chưa chín đơn'}
                  </strong>
                </div>
                <div>
                  <small>Biên gộp thực</small>
                  <strong>
                    {pancakeSnapshot.observedGrossMarginPct !== null
                      ? `${pancakeSnapshot.observedGrossMarginPct}%`
                      : 'Theo cấu hình'}
                  </strong>
                </div>
              </div>
            )}

            <div className="v2-ads__pancake-actions">
              {canSync && onSyncPancake && (
                <button
                  type="button"
                  className="v2-button v2-button--primary v2-ads__btn v2-ads__btn--xs"
                  disabled={pancakeBusy}
                  onClick={() => { void onSyncPancake(false); }}
                >
                  <RefreshIcon className={`v2-ads__btn-icon${pancakeBusy ? ' is-spinning' : ''}`} />
                  {pancakeBusy ? 'Đang đồng bộ...' : `Đồng bộ kỳ ${activePresetLabel}`}
                </button>
              )}
              {canManage && onSyncPancake && (
                <button
                  type="button"
                  className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                  disabled={pancakeBusy}
                  title="Đồng bộ Pancake POS và cập nhật AOV, tỷ lệ hoàn COD (và biên gộp nếu có giá nhập) vào mục tiêu KPI"
                  onClick={() => { void onSyncPancake(true); }}
                >
                  Áp AOV &amp; Hoàn vào mục tiêu
                </button>
              )}
              {canManage && onDisconnectPancake && (
                <button
                  type="button"
                  className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                  disabled={pancakeBusy}
                  onClick={() => { void onDisconnectPancake(); }}
                >
                  Ngắt kết nối
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="v2-ads__pancake-form">
            <div className="v2-ads__goals-fields">
              <label className="v2-ads__field">
                <span>API Key Pancake POS</span>
                <input
                  type="password"
                  autoComplete="off"
                  placeholder="Dán API Key từ Pancake POS..."
                  disabled={!canManage || pancakeBusy}
                  value={pancakeApiKey}
                  onChange={(e) => {
                    setPancakeApiKey(e.currentTarget.value);
                    setPancakeFormError(null);
                  }}
                />
              </label>

              {pancakeShops.length > 0 ? (
                <label className="v2-ads__field">
                  <span>Chọn Shop Pancake POS</span>
                  <select
                    disabled={!canManage || pancakeBusy}
                    value={pancakeShopId}
                    onChange={(e) => setPancakeShopId(e.currentTarget.value)}
                  >
                    <option value="">-- Chọn shop cần đồng bộ --</option>
                    {pancakeShops.map((shop) => (
                      <option key={shop.id} value={shop.id}>
                        {shop.name} (#{shop.id})
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <label className="v2-ads__field">
                  <span>Shop ID (để trống nếu chỉ có 1 shop)</span>
                  <input
                    type="text"
                    placeholder="VD: 6036602"
                    disabled={!canManage || pancakeBusy}
                    value={pancakeShopId}
                    onChange={(e) => setPancakeShopId(e.currentTarget.value)}
                  />
                </label>
              )}
            </div>

            <div className="v2-ads__pancake-actions">
              {canManage ? (
                <button
                  type="button"
                  className="v2-button v2-button--primary v2-ads__btn v2-ads__btn--xs"
                  disabled={pancakeBusy || !onConnectPancake}
                  onClick={() => { void handlePancakeConnect(); }}
                >
                  {pancakeBusy ? 'Đang kết nối...' : 'Kết nối & Đồng bộ Pancake POS'}
                </button>
              ) : (
                <span className="v2-ads__sync-meta">Chỉ Quản trị viên (owner/manager) mới được kết nối Pancake POS.</span>
              )}
              <span className="v2-ads__sync-meta">
                Lấy key: Pancake POS · Cấu hình · Nâng cao · Kết nối bên thứ 3 · API Key.
              </span>
            </div>
          </div>
        )}
      </section>
      </div>

      {/* Right: Birch-style 1-Sentence Rule Card + Live Background AI Watchdog Schedules */}
      <section className="v2-ads__panel v2-ads__goals-panel" aria-label="Luật cảnh báo và lịch theo dõi">
        <div className="v2-ads__panel-head">
          <div>
            <h3 className="v2-ads__panel-title">Luật cảnh báo &amp; Lịch theo dõi AI tự động</h3>
            <p className="v2-ads__panel-hint">
              Chạy nền chỉ đọc khi Izzi AI đang mở: tự quét KPI, đồng bộ Pancake POS và bắn thông báo khi có camp Đỏ.
            </p>
          </div>
          <span className={`v2-ads__meta-chip${enabledWatchCount > 0 ? ' is-active' : ''}`}>
            <StatusIcon className="v2-ads__chip-icon" />
            {enabledWatchCount > 0 ? `Đang bật ${enabledWatchCount}/3 lịch nền` : 'Chưa bật lịch nền'}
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
              Gắn cờ <strong>Chưa đạt</strong>, chẩn đoán nguyên nhân Ads vs Page và đẩy cảnh báo cùng bản nháp vào <strong>Hôm nay &amp; AI</strong>.
            </span>
          </div>
        </div>

        {watchError && (
          <div className="cmr-alert cmr-alert--error v2-ads__banner" role="alert">
            <span>{watchError}</span>
          </div>
        )}

        <div className="v2-ads__birch-schedule" aria-label="Cấu hình lịch theo dõi tự động chạy nền">
          {ADS_SCHEDULE_TEMPLATE_PREVIEWS.map((tpl) => {
            const rule = watchRules.find((r) => r.id === tpl.id);
            const enabled = rule?.enabled ?? false;
            const includeAi = rule?.includeAiSummary ?? false;
            const isBusy = watchBusyId === tpl.id;
            const nextLabel = rule ? formatNextAdsScheduleRun(rule, new Date()) : 'Đang tắt';
            const latestRun = recentWatchRuns.find((r) => r.scheduleId === tpl.id) ?? null;

            return (
              <article
                key={tpl.id}
                className={`v2-ads__birch-radio${enabled ? ' is-enabled' : ''}`}
              >
                <div className="v2-ads__watch-card">
                  <div className="v2-ads__birch-radio-top">
                    <div className="v2-ads__watch-title-group">
                      <strong>{tpl.name}</strong>
                      <span className="v2-ads__pill">{tpl.cadenceLabel}</span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={enabled}
                      aria-label={`${enabled ? 'Tắt' : 'Bật'} lịch ${tpl.name}`}
                      className={`v2-ads__switch${enabled ? ' is-on' : ''}`}
                      disabled={!canManage || isBusy || !onToggleWatchSchedule}
                      onClick={() => {
                        void onToggleWatchSchedule?.(tpl.id as AdsScheduleTemplateId, !enabled, includeAi);
                      }}
                    >
                      <span className="v2-ads__switch-thumb" />
                    </button>
                  </div>
                  <p>{tpl.description}</p>
                  <div className="v2-ads__watch-controls">
                    <span className="v2-ads__sync-meta">
                      Tiếp theo: <strong>{nextLabel}</strong>
                      {latestRun
                        ? ` · Gần nhất: ${latestRun.status === 'alert' ? `${latestRun.redCampaignsCount} camp Đỏ` : latestRun.status === 'ok' ? 'Ổn định' : 'Lỗi'}`
                        : ''}
                    </span>
                    <div className="v2-ads__watch-actions">
                      <label className="v2-ads__watch-ai-toggle">
                        <input
                          type="checkbox"
                          checked={includeAi}
                          disabled={!canManage || isBusy || !onToggleWatchSchedule}
                          onChange={(e) => {
                            void onToggleWatchSchedule?.(tpl.id as AdsScheduleTemplateId, enabled, e.currentTarget.checked);
                          }}
                        />
                        <span>Kèm AI</span>
                      </label>
                      {canSync && onRunWatchNow && (
                        <button
                          type="button"
                          className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                          disabled={isBusy}
                          onClick={() => { void onRunWatchNow(tpl.id as AdsScheduleTemplateId); }}
                        >
                          <SparkIcon className="v2-ads__btn-icon" />
                          {isBusy ? 'Đang quét...' : 'Chạy ngay'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>

        {recentWatchRuns.length > 0 && (
          <div className="v2-ads__watch-history" aria-label="Lịch sử chạy Watchdog gần nhất">
            <span className="v2-ads__kpi-label">Lịch sử quét gần nhất</span>
            <ul className="v2-ads__watch-history-list">
              {recentWatchRuns.slice(0, 5).map((run) => (
                <li key={run.id} className={`v2-ads__watch-history-item is-${run.status}`}>
                  <div className="v2-ads__watch-history-top">
                    <strong>{run.scheduleName}</strong>
                    <span className="v2-ads__sync-meta">
                      {new Date(run.ranAt).toLocaleString('vi-VN')} · {run.trigger === 'manual' ? 'Chạy tay' : 'Tự động'}
                    </span>
                  </div>
                  <p>{run.headline}</p>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="v2-ads__pancake-form" style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--border-subtle, rgba(128,128,128,0.18))' }} aria-label="Nhận cảnh báo Watchdog qua Telegram">
          <div className="v2-ads__panel-head" style={{ marginBottom: 8 }}>
            <div>
              <h4 className="v2-ads__panel-title" style={{ fontSize: 14 }}>Nhận cảnh báo đỏ qua Telegram (Chỉ đọc)</h4>
              <p className="v2-ads__panel-hint">
                Chỉ gửi tin khi lịch nền phát hiện cảnh báo mới (chống lặp SHA-256 + nghỉ tối thiểu 10 phút). Bot Token mã hóa cục bộ bằng OS safeStorage.
              </p>
            </div>
            <span className={`v2-ads__meta-chip${telegramStatus?.configured && telegramStatus.enabled ? ' is-active' : ''}`}>
              <StatusIcon className="v2-ads__chip-icon" />
              {telegramStatus?.configured
                ? (telegramStatus.enabled ? `Đang bật (${telegramStatus.botUsername ?? 'Bot'})` : 'Đã kết nối (đang tắt)')
                : 'Chưa cấu hình'}
            </span>
          </div>

          {(tgFormError || telegramError || telegramStatus?.lastError) && (
            <div className="cmr-alert cmr-alert--error v2-ads__banner" role="alert">
              <span>{tgFormError ?? telegramError ?? telegramStatus?.lastError}</span>
            </div>
          )}

          {telegramStatus?.configured && (
            <div className="v2-ads__sync-meta" style={{ marginBottom: 8 }}>
              Chat ID: <strong>{telegramStatus.chatIdMasked ?? '****'}</strong>
              {telegramStatus.lastSentAt
                ? ` · Gửi gần nhất: ${new Date(telegramStatus.lastSentAt).toLocaleString('vi-VN')}`
                : ' · Chưa gửi cảnh báo nào'}
            </div>
          )}

          <div className="v2-ads__goals-fields">
            <label className="v2-ads__field">
              <span>{telegramStatus?.configured ? 'Đổi Bot Token (để trống nếu giữ nguyên)' : 'Telegram Bot Token (@BotFather)'}</span>
              <input
                type="password"
                autoComplete="off"
                placeholder="123456789:AAH..."
                disabled={!canManage || telegramBusy}
                value={tgBotToken}
                onChange={(e) => {
                  setTgBotToken(e.currentTarget.value);
                  setTgFormError(null);
                }}
              />
            </label>
            <label className="v2-ads__field">
              <span>Chat ID người nhận hoặc nhóm</span>
              <input
                type="text"
                autoComplete="off"
                placeholder="VD: 123456789 hoặc -1001234567890"
                disabled={!canManage || telegramBusy}
                value={tgChatId}
                onChange={(e) => {
                  setTgChatId(e.currentTarget.value);
                  setTgFormError(null);
                }}
              />
            </label>
          </div>

          <div className="v2-ads__pancake-actions">
            {canManage ? (
              <>
                <button
                  type="button"
                  className="v2-button v2-button--primary v2-ads__btn v2-ads__btn--xs"
                  disabled={telegramBusy || !onSaveTelegramConfig}
                  onClick={() => {
                    const cleanChat = tgChatId.trim();
                    const cleanToken = tgBotToken.trim();
                    if (!cleanChat) {
                      setTgFormError('Vui lòng nhập Chat ID Telegram (số nguyên dương hoặc nhóm -100...).');
                      return;
                    }
                    if (!telegramStatus?.configured && !cleanToken) {
                      setTgFormError('Vui lòng dán Bot Token từ @BotFather để kết nối lần đầu.');
                      return;
                    }
                    setTgFormError(null);
                    void onSaveTelegramConfig?.({
                      ...(cleanToken ? { botToken: cleanToken } : {}),
                      chatId: cleanChat,
                      enabled: true,
                    }).then((ok) => {
                      if (ok) {
                        setTgBotToken('');
                        setTgChatId('');
                      }
                    });
                  }}
                >
                  {telegramBusy ? 'Đang lưu...' : 'Lưu & Bật Telegram'}
                </button>
                {telegramStatus?.configured && onTestTelegramAlert && (
                  <button
                    type="button"
                    className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                    disabled={telegramBusy}
                    onClick={() => { void onTestTelegramAlert(); }}
                  >
                    Gửi thử cảnh báo
                  </button>
                )}
                {telegramStatus?.configured && onDisconnectTelegram && (
                  <button
                    type="button"
                    className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                    disabled={telegramBusy}
                    onClick={() => { void onDisconnectTelegram(); }}
                  >
                    Ngắt Telegram
                  </button>
                )}
              </>
            ) : (
              <span className="v2-ads__sync-meta">Chỉ Quản trị viên (owner/manager) mới được cấu hình cảnh báo Telegram.</span>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
