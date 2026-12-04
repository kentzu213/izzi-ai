import { useEffect, useRef, useState } from 'react';
import {
  ADS_MAX_BUDGET_INCREASE_PCT,
  ADS_MAX_BUDGET_INCREASE_RATIO,
  ADS_PROVIDER_LABELS,
  ADS_ZERO_DECIMAL_CURRENCIES,
  isGoogleAdsMutationLocked,
  maxAllowedAdsDailyBudget,
  quantizeAdsBudgetAmount,
  type AdsCampaignMutationAction,
  type AdsProvider,
  type MarketingAdsExecuteActionInput,
} from '../../shared/marketing-ads-types';
import { CloseIcon, SparkIcon, StatusIcon } from '../components/AppIcons';

export interface AdsCampaignExecuteDraft {
  provider: AdsProvider;
  accountId: string;
  campaignId: string;
  campaignName: string;
  action: AdsCampaignMutationAction;
  /** Native currency of the campaign's ad account; null fails closed for budget edits. */
  currency: string | null;
  currentStatus: 'ACTIVE' | 'PAUSED';
  currentDailyBudget: number | null;
  /** Oldest pre-mutation budget in the rolling 24h window for cumulative +30% cap display. */
  baseline24hBudget?: number | null;
  suggestedDailyBudget?: number | null;
  defaultReason: string;
  revertsAuditId?: string | null;
  idempotencyKey: string;
  sourceLabel: string;
  canMutateProvider: boolean;
}

export interface AdsCampaignExecuteModalProps {
  open: boolean;
  draft: AdsCampaignExecuteDraft | null;
  submitting: boolean;
  error: string | null;
  formatCurrency: (amount: number, currency: string) => string;
  onClose: () => void;
  onReconnectProvider?: (provider: AdsProvider) => void;
  onConfirm: (payload: MarketingAdsExecuteActionInput) => Promise<void>;
}

function initialBudgetTextForDraft(draft: AdsCampaignExecuteDraft | null): string {
  if (!draft || draft.action !== 'update_daily_budget' || !draft.currency) return '';
  const initial = draft.suggestedDailyBudget ?? draft.currentDailyBudget ?? 0;
  return initial > 0 ? String(quantizeAdsBudgetAmount(initial, draft.currency)) : '';
}

function providerScopeNotice(provider: AdsProvider): { title: string; body: string; cta: string } {
  if (provider === 'facebook_ads') {
    return {
      title: 'Cần cấp thêm quyền chỉnh sửa Meta (ads_management)',
      body: 'Phiên Facebook Ads hiện tại chỉ có quyền đọc (ads_read). Bấm nút bên dưới để kết nối lại và cấp quyền ads_management trước khi áp dụng thay đổi thật.',
      cta: 'Cấp quyền sửa (Meta)',
    };
  }
  if (isGoogleAdsMutationLocked(provider)) {
    return {
      title: 'Google & YouTube Ads đang ở chế độ Chỉ đọc an toàn (Pha 0)',
      body: 'Quyền chỉnh sửa trực tiếp chiến dịch Google & YouTube Ads đang tạm khóa ở Pha 0 cho tới khi hoàn tất đo lường Conversion & Video v26 và cơ chế hoàn tác Pha 2.',
      cta: '',
    };
  }
  if (provider === 'youtube_ads') {
    return {
      title: 'Cần kết nối lại Google & YouTube Ads để bật quyền chỉnh sửa',
      body: 'Phiên Google Ads hiện tại chưa xác nhận quyền chỉnh sửa chiến dịch. Hãy kết nối lại Google & YouTube Ads rồi thử lại.',
      cta: 'Kết nối lại Google Ads',
    };
  }
  return {
    title: 'Cần cấp quyền chỉnh sửa chiến dịch TikTok Ads',
    body: 'Phiên TikTok Ads hiện tại chưa có quyền Create and update campaigns hoặc phiên đang chờ xác thực lại. Hãy kết nối lại TikTok Ads sau khi ứng dụng được cấp quyền sửa.',
    cta: 'Kết nối lại TikTok Ads',
  };
}

function actionHeading(action: AdsCampaignMutationAction, isUndo: boolean): string {
  if (isUndo) return 'Xác nhận hoàn tác thay đổi chiến dịch';
  if (action === 'pause_campaign') return 'Xác nhận tạm dừng chiến dịch';
  if (action === 'enable_campaign') return 'Xác nhận bật lại chiến dịch';
  return 'Xác nhận chỉnh ngân sách ngày';
}

export function AdsCampaignExecuteModal({
  open,
  draft,
  submitting,
  error,
  formatCurrency,
  onClose,
  onReconnectProvider,
  onConfirm,
}: AdsCampaignExecuteModalProps) {
  const [draftDailyAmount, setDraftDailyAmount] = useState<string>(() => initialBudgetTextForDraft(draft));
  const [reasonText, setReasonText] = useState<string>(() => draft?.defaultReason ?? '');
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const submittingRef = useRef<boolean>(false);
  const draftIdentity = draft
    ? `${draft.provider}:${draft.accountId}:${draft.campaignId}:${draft.action}:${draft.revertsAuditId ?? ''}:${draft.currentDailyBudget ?? ''}:${draft.suggestedDailyBudget ?? ''}:${draft.currency ?? ''}`
    : '';
  const prevDraftIdentityRef = useRef<string>('');

  useEffect(() => {
    if (!open || !draft) {
      prevDraftIdentityRef.current = '';
      submittingRef.current = false;
      return;
    }
    if (prevDraftIdentityRef.current !== draftIdentity) {
      prevDraftIdentityRef.current = draftIdentity;
      setReasonText(draft.defaultReason);
      setDraftDailyAmount(initialBudgetTextForDraft(draft));
      window.setTimeout(() => closeBtnRef.current?.focus(), 0);
    }
  }, [draft, draftIdentity, open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open, submitting]);

  if (!open || !draft) return null;

  const isUndo = Boolean(draft.revertsAuditId);
  const isBudgetAction = draft.action === 'update_daily_budget';
  const normalizedCurrency = draft.currency ? draft.currency.trim().toUpperCase() : '';
  const currencyUnknown = isBudgetAction && !normalizedCurrency;
  const currentBudget = draft.currentDailyBudget;
  const effective24hBase =
    currentBudget !== null && currentBudget > 0
      ? (draft.baseline24hBudget !== null && draft.baseline24hBudget !== undefined && draft.baseline24hBudget > 0
        ? Math.min(currentBudget, draft.baseline24hBudget)
        : currentBudget)
      : null;
  const maxAllowedBudget = effective24hBase !== null && normalizedCurrency
    ? maxAllowedAdsDailyBudget(effective24hBase, normalizedCurrency)
    : null;
  const hasPrior24hIncrease =
    currentBudget !== null && effective24hBase !== null && effective24hBase < currentBudget - 0.0001;
  const parsedBudget = Number.parseFloat(draftDailyAmount.replace(/,/g, '').trim());
  const budgetValidNumber = Number.isFinite(parsedBudget) && parsedBudget > 0;
  const quantizedBudget = budgetValidNumber && normalizedCurrency
    ? quantizeAdsBudgetAmount(parsedBudget, normalizedCurrency)
    : null;
  const deltaPct = isBudgetAction && currentBudget && currentBudget > 0 && quantizedBudget !== null
    ? Math.round(((quantizedBudget - currentBudget) / currentBudget) * 1000) / 10
    : null;
  const budgetUnchanged = isBudgetAction && currentBudget !== null && quantizedBudget !== null
    && Math.abs(quantizedBudget - currentBudget) < 0.01;
  const budgetOverCap = isBudgetAction && !isUndo && effective24hBase !== null && effective24hBase > 0
    && quantizedBudget !== null && quantizedBudget > effective24hBase * ADS_MAX_BUDGET_INCREASE_RATIO + 0.0001;
  const budgetUnavailable = isBudgetAction && (currencyUnknown || currentBudget === null || currentBudget <= 0);
  const cleanReason = reasonText.replace(/\s+/g, ' ').trim();
  const reasonValid = cleanReason.length >= 4 && cleanReason.length <= 300;
  const isGooglePhase0Locked = isGoogleAdsMutationLocked(draft.provider);
  const needsProviderWriteScope = isGooglePhase0Locked || !draft.canMutateProvider;
  const scopeNotice = needsProviderWriteScope ? providerScopeNotice(draft.provider) : null;

  const canSubmit =
    !submitting
    && !needsProviderWriteScope
    && reasonValid
    && (!isBudgetAction || (!budgetUnavailable && quantizedBudget !== null && !budgetUnchanged && !budgetOverCap));

  const applyBudgetPreset = (multiplier: number) => {
    if (!currentBudget || currentBudget <= 0 || !normalizedCurrency || isUndo) return;
    const nextValue = multiplier >= ADS_MAX_BUDGET_INCREASE_RATIO
      ? maxAllowedAdsDailyBudget(effective24hBase ?? currentBudget, normalizedCurrency)
      : quantizeAdsBudgetAmount(currentBudget * multiplier, normalizedCurrency);
    setDraftDailyAmount(String(nextValue));
  };

  const handleSubmit = async () => {
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    try {
      const payload: MarketingAdsExecuteActionInput = {
        provider: draft.provider,
        accountId: draft.accountId,
        campaignId: draft.campaignId,
        action: draft.action,
        confirm: true,
        idempotencyKey: draft.idempotencyKey,
        reason: cleanReason,
        ...(isBudgetAction
          ? {
              expectedCurrentDailyBudget: currentBudget!,
              nextDailyBudget: quantizedBudget!,
            }
          : {
              expectedCurrentStatus: draft.currentStatus,
            }),
        ...(draft.revertsAuditId ? { revertsAuditId: draft.revertsAuditId } : {}),
      };
      await onConfirm(payload);
    } finally {
      submittingRef.current = false;
    }
  };

  return (
    <div
      className="v2-ads__modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="v2-ads-exec-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="v2-ads__modal v2-ads__exec-modal">
        <div className="v2-ads__modal-head">
          <div>
            <div className="v2-ads__title-row">
              <h3 id="v2-ads-exec-modal-title">
                <SparkIcon className="v2-ads__btn-icon" /> {actionHeading(draft.action, isUndo)}
              </h3>
              <span className="v2-ads__pill">{draft.sourceLabel}</span>
            </div>
            <p className="v2-ads__subtitle">
              {ADS_PROVIDER_LABELS[draft.provider]} · {draft.campaignName}
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="v2-button v2-button--ghost v2-ads__modal-close"
            disabled={submitting}
            onClick={onClose}
          >
            <CloseIcon className="v2-ads__btn-icon" />
            Đóng
          </button>
        </div>

        {scopeNotice && (
          <div className="cmr-alert cmr-alert--warning v2-ads__exec-alert" role="alert">
            <div>
              <strong>{scopeNotice.title}</strong>
              <p>{scopeNotice.body}</p>
            </div>
            {onReconnectProvider && !isGooglePhase0Locked && scopeNotice.cta && (
              <button
                type="button"
                className="v2-button v2-button--primary v2-ads__btn v2-ads__btn--xs"
                onClick={() => onReconnectProvider(draft.provider)}
              >
                {scopeNotice.cta}
              </button>
            )}
          </div>
        )}

        {/* Before -> After Diff Preview */}
        <div className="v2-ads__exec-diff" aria-label="So sánh trước và sau khi áp dụng">
          <div className="v2-ads__exec-box">
            <span className="v2-ads__kpi-label">Hiện tại (Trước)</span>
            <strong>
              {isBudgetAction
                ? (currentBudget !== null && currentBudget > 0 && normalizedCurrency
                  ? `${formatCurrency(currentBudget, normalizedCurrency)} / ngày`
                  : currencyUnknown
                    ? 'Chưa xác định tiền tệ gốc của TKQC'
                    : 'Không có ngân sách ngày cấp chiến dịch')
                : (draft.currentStatus === 'ACTIVE' ? 'Đang chạy (ACTIVE)' : 'Tạm dừng (PAUSED)')}
            </strong>
          </div>
          <span className="v2-ads__exec-arrow" aria-hidden="true">-&gt;</span>
          <div className="v2-ads__exec-box is-target">
            <span className="v2-ads__kpi-label">Sau khi áp dụng (Thật)</span>
            <strong>
              {isBudgetAction
                ? (quantizedBudget !== null && normalizedCurrency
                  ? `${formatCurrency(quantizedBudget, normalizedCurrency)} / ngày`
                  : currencyUnknown
                    ? 'Đã khóa (thiếu tiền tệ gốc)'
                    : 'Nhập mức ngân sách mới')
                : (draft.action === 'pause_campaign' ? 'Tạm dừng (PAUSED)' : 'Đang chạy (ACTIVE)')}
            </strong>
            {isBudgetAction && deltaPct !== null && (
              <span
                className={`v2-ads__pill ${
                  budgetOverCap
                    ? 'v2-ads__pill--danger'
                    : deltaPct > 0
                      ? 'v2-ads__pill--warn'
                      : 'v2-ads__pill--good'
                }`}
              >
                {deltaPct > 0 ? `+${deltaPct}%` : `${deltaPct}%`}
              </span>
            )}
          </div>
        </div>

        {isBudgetAction && (
          <div className="v2-ads__exec-field">
            <label htmlFor="v2-ads-exec-budget">
              <span>
                Ngân sách ngày mới ({normalizedCurrency || 'Chưa rõ tiền tệ'})
                {maxAllowedBudget !== null && normalizedCurrency && !isUndo
                  ? ` · Trần +${ADS_MAX_BUDGET_INCREASE_PCT}% (24h${hasPrior24hIncrease ? ', cộng dồn' : ''}): ${formatCurrency(maxAllowedBudget, normalizedCurrency)}`
                  : ''}
              </span>
              <input
                id="v2-ads-exec-budget"
                type="number"
                min={ADS_ZERO_DECIMAL_CURRENCIES.has(normalizedCurrency) ? '1' : '0.01'}
                step={ADS_ZERO_DECIMAL_CURRENCIES.has(normalizedCurrency) ? '1000' : '0.5'}
                disabled={submitting || budgetUnavailable || isUndo}
                value={draftDailyAmount}
                onChange={(e) => setDraftDailyAmount(e.currentTarget.value)}
              />
            </label>
            {!isUndo && !budgetUnavailable && (
              <div className="v2-ads__exec-presets">
                <button type="button" className="v2-ads__filter-chip" onClick={() => applyBudgetPreset(0.8)}>
                  -20%
                </button>
                <button type="button" className="v2-ads__filter-chip" onClick={() => applyBudgetPreset(0.9)}>
                  -10%
                </button>
                <button type="button" className="v2-ads__filter-chip" onClick={() => applyBudgetPreset(1.15)}>
                  +15% (Khuyên dùng)
                </button>
                <button type="button" className="v2-ads__filter-chip" onClick={() => applyBudgetPreset(1.3)}>
                  +30% (Trần)
                </button>
              </div>
            )}
            {isUndo && (
              <p className="v2-ads__sync-meta">
                Chế độ Hoàn tác trong 24h: khôi phục đúng mức ngân sách gốc đã lưu trong nhật ký kiểm toán.
              </p>
            )}
            {currencyUnknown && (
              <p className="v2-ads__exec-warn" role="alert">
                Không xác định được tiền tệ gốc của tài khoản quảng cáo nên hệ thống tạm khóa chỉnh ngân sách để tránh sai đơn vị tiền tệ.
              </p>
            )}
            {!currencyUnknown && budgetUnavailable && (
              <p className="v2-ads__exec-warn">
                Chiến dịch này không dùng ngân sách ngày cấp chiến dịch (ABO hoặc ngân sách trọn đời) nên không sửa ngân sách trực tiếp tại đây.
              </p>
            )}
            {budgetOverCap && (
              <p className="v2-ads__exec-warn" role="alert">
                Vượt trần bảo vệ +{ADS_MAX_BUDGET_INCREASE_PCT}% cộng dồn trong 24 giờ. Hãy giảm về tối đa {maxAllowedBudget && normalizedCurrency ? formatCurrency(maxAllowedBudget, normalizedCurrency) : ''}.
              </p>
            )}
            {budgetUnchanged && (
              <p className="v2-ads__exec-warn">
                Ngân sách mới phải khác ngân sách hiện tại.
              </p>
            )}
          </div>
        )}

        <div className="v2-ads__exec-field">
          <label htmlFor="v2-ads-exec-reason">
            <span>Lý do áp dụng (lưu nhật ký kiểm toán, tối thiểu 4 ký tự)</span>
            <input
              id="v2-ads-exec-reason"
              type="text"
              maxLength={300}
              disabled={submitting}
              value={reasonText}
              onChange={(e) => setReasonText(e.currentTarget.value)}
            />
          </label>
        </div>

        <div className="v2-ads__exec-guard-note">
          <StatusIcon className="v2-ads__chip-icon" />
          <span>
            Chế độ duyệt an toàn: thay đổi sẽ gửi trực tiếp lên {ADS_PROVIDER_LABELS[draft.provider]} sau khi bạn bấm Xác nhận. Tuyệt đối không xóa chiến dịch, tự động chặn tăng quá +{ADS_MAX_BUDGET_INCREASE_PCT}% trong 24h và có nút Hoàn tác 1 chạm.
          </span>
        </div>

        {error && (
          <div className="cmr-alert cmr-alert--error v2-ads__banner" role="alert">
            <span>{error}</span>
          </div>
        )}

        <div className="v2-ads__modal-actions">
          <button
            type="button"
            className="v2-button v2-button--ghost"
            disabled={submitting}
            onClick={onClose}
          >
            Huỷ
          </button>
          <button
            type="button"
            className="v2-button v2-button--primary"
            disabled={!canSubmit}
            onClick={() => { void handleSubmit(); }}
          >
            <SparkIcon className="v2-ads__btn-icon" />
            {submitting ? 'Đang áp dụng thật...' : (isUndo ? 'Xác nhận hoàn tác thật' : 'Xác nhận áp dụng thật')}
          </button>
        </div>
      </div>
    </div>
  );
}
