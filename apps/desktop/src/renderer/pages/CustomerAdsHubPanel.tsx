import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CustomerRole } from '../../shared/customer-marketing-types';
import {
  ADS_DATE_PRESETS,
  ADS_DATE_PRESET_LABELS,
  GOOGLE_ADS_CHANNEL_TYPE_LABELS,
  GOOGLE_ADS_PHASE0_LOCK_REASON,
  isGoogleAdsMutationLocked,
  isYouTubeVideoCampaign,
  quantizeAdsBudgetAmount,
  resolveGoogleChannelType,
  type AdsCampaignActionAuditEntry,
  type AdsCampaignMutationAction,
  type AdsDatePreset,
  type AdsHealthStatus,
  type AdsOverviewPayload,
  type AdsPageBreakdown,
  type AdsProvider,
  type AdsStatusPayload,
  type AdsWatchTelegramSaveInput,
  type AdsWatchTelegramStatus,
  type GoogleAdsSubView,
  type GoogleKeywordsPayload,
  type GooglePaidOrganicPayload,
  type GooglePlacementRow,
  type GooglePlacementsPayload,
  type GoogleSearchTermRow,
  type GoogleSearchTermsPayload,
  type MarketingAdsExecuteActionInput,
  type MetaAdSetRow,
  type MetaAdSetsPayload,
  type MetaAdsPayload,
  type UnifiedAdAccount,
  type UnifiedAdCampaign,
} from '../../shared/marketing-ads-types';
import {
  ADS_KPI_STATUS_META,
  diagnoseAdsSnapshot,
  evaluateAccountKpiSummary,
  getDefaultAdsOptimizerConfig,
  resolveVndMultiplier,
  type AdsCampaignMutationProposal,
  type AdsDraftActionCard,
  type AdsOptimizationAnalysisResult,
  type AdsOptimizerSkillSummary,
  type AdsPancakePosConnectionSummary,
  type AdsPancakePosShopOption,
  type AdsScheduleTemplateId,
  type AdsWatchSchedulerSnapshot,
  type AdsWorkspaceOptimizerConfig,
} from '../../shared/marketing-ads-optimizer';
import {
  CloseIcon,
  CostIcon,
  RefreshIcon,
  ResearchIcon,
  SettingsIcon,
  SetupIcon,
  SparkIcon,
  StatusIcon,
  TrendUpIcon,
} from '../components/AppIcons';
import { AdsAiCommandView, isSpendingCampaign } from './AdsAiCommandView';
import { AdsCampaignExecuteModal, type AdsCampaignExecuteDraft } from './AdsCampaignExecuteModal';
import { AdsDailyTrendChart, type AdsDailyTrendChartMode } from './AdsDailyTrendChart';
import { AdsGoalsScheduleView } from './AdsGoalsScheduleView';
import { AdsGoogleTelemetryPanel, type AdsGoogleTelemetryTab } from './AdsGoogleTelemetryPanel';
import { AdsKpiConfigModal } from './AdsKpiConfigModal';
import { AdsMetaDrilldownPanel, type AdsMetaDrilldownTab } from './AdsMetaDrilldownPanel';
import { AdsOptimizerDrawer } from './AdsOptimizerDrawer';
import '../styles/v2/customer-ads.css';

type AdsSubView =
  | 'ai_home'
  | 'campaigns'
  | 'meta_adsets'
  | 'meta_ads'
  | 'google_search_terms'
  | 'google_keywords'
  | 'youtube_placements'
  | 'google_paid_organic'
  | 'goals';

function resolveGoogleTelemetryTab(subView: AdsSubView): AdsGoogleTelemetryTab | null {
  if (subView === 'google_search_terms') return 'search_terms';
  if (subView === 'google_keywords') return 'keywords';
  if (subView === 'youtube_placements') return 'placements';
  if (subView === 'google_paid_organic') return 'paid_organic';
  return null;
}

function resolveMetaDrilldownTab(subView: AdsSubView): AdsMetaDrilldownTab | null {
  if (subView === 'meta_adsets') return 'adsets';
  if (subView === 'meta_ads') return 'ads';
  return null;
}

export function resolveAdsHubHeadingTitle(
  platform: AdsProvider | 'all',
  googleSubView: GoogleAdsSubView,
  activeSubView: AdsSubView,
): string {
  if (platform === 'facebook_ads') return 'Facebook Ads & Đối soát SĐT CRM';
  if (platform === 'youtube_ads') {
    if (
      activeSubView === 'google_search_terms'
      || activeSubView === 'google_keywords'
      || activeSubView === 'google_paid_organic'
    ) {
      return 'Google Search & PMax · Từ khóa & Chuyển đổi';
    }
    if (activeSubView === 'youtube_placements') {
      return 'YouTube Ads · Hiệu suất Video & Vị trí';
    }
    if (googleSubView === 'youtube_video') return 'YouTube Ads · Hiệu suất Video & Vị trí';
    if (googleSubView === 'search_pmax') return 'Google Search & PMax · Từ khóa & Chuyển đổi';
    return 'Google & YouTube Ads · Search, PMax & Video';
  }
  if (platform === 'tiktok_ads') return 'TikTok Ads · Video ngắn & Chuyển đổi';
  return 'Trung tâm Quảng cáo Đa kênh';
}

export interface CustomerAdsHubPanelProps {
  workspaceId: string;
  role: CustomerRole;
  onOpenSeoGeo?: () => void;
  onPushSeoBrief?: (keyword: string, context: string) => void;
}

export const ADS_HEALTH_META: Record<AdsHealthStatus, { label: string; tone: 'good' | 'warn' | 'danger' | 'neutral' }> = {
  good: { label: 'Ổn định', tone: 'good' },
  high_cost: { label: 'Giá cao', tone: 'danger' },
  high_frequency: { label: 'Tần suất cao', tone: 'warn' },
  learning: { label: 'Đang học máy', tone: 'neutral' },
  paused: { label: 'Tạm dừng', tone: 'neutral' },
};

const CHANNEL_TABS: ReadonlyArray<{ id: AdsProvider | 'all'; label: string }> = [
  { id: 'all', label: 'Tất cả kênh' },
  { id: 'facebook_ads', label: 'Facebook Ads' },
  { id: 'youtube_ads', label: 'Google & YouTube Ads' },
  { id: 'tiktok_ads', label: 'TikTok Ads' },
];

type CampaignSegment = 'spending' | 'active' | 'all';
type CampaignHealthFilter =
  | 'all'
  | 'kpi_not_met'
  | 'kpi_good'
  | 'kpi_insufficient'
  | 'high_cost'
  | 'high_frequency'
  | 'unmapped';
type CampaignSortKey = 'spend' | 'messaging' | 'costPerMsg' | 'ctr' | 'frequency';
type ModalAccountFilter = 'all' | 'enabled' | 'active';

const CAMPAIGN_PAGE_SIZE = 25;

interface PageOption {
  pageId: string;
  pageName: string;
}

export function formatAdsCurrency(amount: number, currency = 'VND'): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const upper = currency.toUpperCase();
  if (upper === 'VND') {
    return `${Math.round(safe).toLocaleString('vi-VN')} đ`;
  }
  if (upper === 'USD') {
    return `$${safe.toLocaleString('vi-VN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;
  }
  return `${safe.toLocaleString('vi-VN', { maximumFractionDigits: 2 })} ${upper}`;
}

export function formatAdsMetricCost(amount: number | null, currency = 'VND'): string {
  if (amount === null || !Number.isFinite(amount)) return '-';
  return formatAdsCurrency(amount, currency);
}

export function formatCompactCurrency(amount: number, currency = 'VND'): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  if (currency.toUpperCase() === 'VND') {
    if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(1).replace('.', ',')}M`;
    if (safe >= 1_000) return `${Math.round(safe / 1_000)}K`;
    return `${Math.round(safe)}`;
  }
  return formatAdsCurrency(safe, currency);
}

export function formatOriginalSpendSummary(
  originalSpendByCurrency: Record<string, number> | undefined,
  reportingCurrency = 'VND',
): string | null {
  if (!originalSpendByCurrency) return null;
  const target = reportingCurrency.toUpperCase();
  const entries = Object.entries(originalSpendByCurrency)
    .filter(([code, val]) => code.toUpperCase() !== target && Number.isFinite(val) && val > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return null;
  return `Gồm ${entries.map(([code, val]) => formatAdsCurrency(val, code)).join(' + ')}`;
}

export function splitActivePages(pages: readonly AdsPageBreakdown[]): {
  active: AdsPageBreakdown[];
  inactive: AdsPageBreakdown[];
} {
  const active: AdsPageBreakdown[] = [];
  const inactive: AdsPageBreakdown[] = [];
  for (const page of pages) {
    if (page.spend > 0 || page.crmPhoneLeads > 0 || page.messagingConversations > 0) {
      active.push(page);
    } else {
      inactive.push(page);
    }
  }
  return { active, inactive };
}

export function formatMetaAccountStatus(accountStatus: number): {
  label: string;
  tone: 'good' | 'warn' | 'danger' | 'neutral';
} {
  switch (accountStatus) {
    case 1:
      return { label: 'Hoạt động', tone: 'good' };
    case 3:
      return { label: 'Nợ cước', tone: 'danger' };
    case 2:
      return { label: 'Vô hiệu hóa', tone: 'danger' };
    case 7:
      return { label: 'Chờ duyệt', tone: 'warn' };
    case 9:
      return { label: 'Gia hạn', tone: 'warn' };
    case 101:
      return { label: 'Đã đóng', tone: 'neutral' };
    default:
      return { label: 'Tạm dừng', tone: 'neutral' };
  }
}

export function formatAdAccountStatus(provider: AdsProvider, accountStatus: number): {
  label: string;
  tone: 'good' | 'warn' | 'danger' | 'neutral';
} {
  if (provider === 'facebook_ads') return formatMetaAccountStatus(accountStatus);
  if (accountStatus === 1) return { label: 'Hoạt động', tone: 'good' };
  if (accountStatus === 2) return { label: 'Tạm dừng / Hạn chế', tone: 'warn' };
  return { label: 'Không hoạt động', tone: 'neutral' };
}

export function formatCampaignEffectiveStatus(effectiveStatus: string): {
  label: string;
  tone: 'good' | 'warn' | 'danger' | 'neutral';
} {
  const normalized = effectiveStatus.trim().toUpperCase();
  switch (normalized) {
    case 'ACTIVE':
      return { label: 'Đang chạy', tone: 'good' };
    case 'WITH_ISSUES':
    case 'DISAPPROVED':
      return { label: 'Có lỗi', tone: 'danger' };
    case 'PENDING_REVIEW':
    case 'IN_PROCESS':
      return { label: 'Chờ duyệt', tone: 'warn' };
    case 'ARCHIVED':
      return { label: 'Lưu trữ', tone: 'neutral' };
    case 'CAMPAIGN_PAUSED':
    case 'PAUSED':
    default:
      return { label: 'Tạm dừng', tone: 'neutral' };
  }
}

export function sortAdAccountsForModal(accounts: readonly UnifiedAdAccount[]): UnifiedAdAccount[] {
  return [...accounts].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    const aActive = a.accountStatus === 1 ? 0 : 1;
    const bActive = b.accountStatus === 1 ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    if (a.amountSpent !== b.amountSpent) return b.amountSpent - a.amountSpent;
    return a.name.localeCompare(b.name, 'vi');
  });
}

function getAdsApi() {
  return window.electronAPI?.marketingAds;
}

function getCareSnapshotApi() {
  return window.electronAPI?.customerCare;
}

function formatClock(iso: string | null | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
}

function formatFxBadge(fxRates: Record<string, number> | undefined, reportingCurrency: string): string | null {
  if (!fxRates) return null;
  const target = reportingCurrency.toUpperCase();
  const entries = Object.entries(fxRates).filter(([code, rate]) => code.toUpperCase() !== target && Number.isFinite(rate) && rate > 0);
  if (entries.length === 0) return null;
  return entries.map(([code, rate]) => `1 ${code} = ${Math.round(rate).toLocaleString('vi-VN')} đ`).join(' · ');
}

const PROVIDER_DISPLAY_LABEL: Record<AdsProvider, string> = {
  facebook_ads: 'Facebook Ads',
  youtube_ads: 'Google & YouTube Ads',
  tiktok_ads: 'TikTok Ads',
};

function formatAdsErrorMessage(error: string, reason?: string, provider?: AdsProvider): string {
  const label = provider ? PROVIDER_DISPLAY_LABEL[provider] : 'Quảng cáo Ads';
  if (reason === 'permission_missing') {
    if (provider === 'youtube_ads') {
      return 'Tài khoản Google chưa cấp quyền truy cập Google Ads (adwords). Vui lòng kết nối lại và đồng ý quyền truy cập.';
    }
    if (provider === 'tiktok_ads') {
      return 'Tài khoản TikTok chưa cấp quyền đọc báo cáo quảng cáo. Vui lòng kết nối lại.';
    }
    return 'Tài khoản Meta chưa cấp quyền đọc quảng cáo (ads_read). Vui lòng kết nối lại.';
  }
  if (reason === 'write_permission_missing') {
    if (provider === 'facebook_ads') {
      return 'Tài khoản Facebook Ads hiện chỉ có quyền đọc (ads_read). Vui lòng kết nối lại để cấp quyền chỉnh sửa (ads_management).';
    }
    if (provider === 'tiktok_ads') {
      return 'Ứng dụng TikTok Ads chưa được duyệt quyền chỉnh sửa chiến dịch (Create and update campaigns) hoặc tài khoản chưa cấp quyền.';
    }
    return `Tài khoản ${label} chưa có quyền chỉnh sửa chiến dịch. Vui lòng kết nối lại.`;
  }
  if (reason === GOOGLE_ADS_PHASE0_LOCK_REASON) {
    return 'Quyền chỉnh ngân sách và bật/tắt chiến dịch Google & YouTube Ads đang tạm khóa an toàn (chỉ cho phép lệnh loại trừ cấp chiến dịch có hoàn tác 1 chạm).';
  }
  if (reason === 'google_exclusions_disabled') {
    return 'Tính năng loại trừ trực tiếp Google & YouTube Ads hiện đang tắt công tắc bảo vệ trên máy chủ IzziAPI.';
  }
  if (reason === 'exclusion_cap_exceeded') {
    return 'Chiến dịch này đã đạt trần bảo vệ tối đa 20 lệnh loại trừ trong 24 giờ qua.';
  }
  if (reason === 'channel_type_unsupported') {
    return 'Loại chiến dịch này không hỗ trợ thao tác loại trừ đã chọn (từ khóa phủ định chỉ áp dụng cho Search; loại vị trí chỉ áp dụng cho YouTube Video).';
  }
  if (reason === 'already_reverted') {
    return 'Lệnh loại trừ này đã được hoàn tác trước đó.';
  }
  if (reason === 'budget_cap_exceeded') {
    return 'Mức tăng ngân sách vượt trần bảo vệ +30% trong 24 giờ cho chiến dịch này.';
  }
  if (reason === 'budget_not_editable') {
    return 'Chiến dịch này không dùng ngân sách ngày cấp chiến dịch (ABO hoặc ngân sách trọn đời) nên không chỉnh trực tiếp tại đây.';
  }
  if (reason === 'shared_budget_unsupported') {
    return 'Chiến dịch Google Ads dùng ngân sách chung (Shared Budget) nên bị chặn chỉnh để tránh ảnh hưởng chiến dịch khác.';
  }
  if (reason === 'state_changed') {
    return 'Trạng thái hoặc ngân sách chiến dịch vừa thay đổi trên nền tảng. Đã làm mới số liệu, vui lòng kiểm tra lại trước khi áp dụng.';
  }
  if (reason === 'action_in_progress') {
    return 'Chiến dịch này đang có một lệnh thay đổi khác đang xử lý. Vui lòng đợi vài giây.';
  }
  if (reason === 'idempotency_conflict') {
    return 'Yêu cầu trùng mã giao dịch với nội dung khác. Hãy đóng và mở lại hộp xác nhận.';
  }
  if (reason === 'campaign_not_found') {
    return `Không tìm thấy chiến dịch trên tài khoản ${label}.`;
  }
  if (reason === 'refresh_too_soon') {
    return 'Bạn vừa làm mới dữ liệu. Vui lòng đợi 30 giây trước khi bấm Làm mới lại.';
  }
  if (reason === 'developer_token_not_approved') {
    return 'Google Ads Developer Token đang ở chế độ Test Account (chỉ đọc được tài khoản thử nghiệm). Cần nâng lên Basic Access trong Google Ads API Center để đọc tài khoản thật.';
  }
  if (reason === 'rate_limited') {
    return `Nền tảng ${label} đang giới hạn tần suất gọi API. Vui lòng thử lại sau ít phút.`;
  }
  if (reason === 'token_expired' || reason === 'reauth_required') {
    return `Phiên kết nối ${label} đã hết hạn, vui lòng kết nối lại.`;
  }
  if (reason === 'provider_timeout' || reason === 'provider_unavailable') {
    return `Nền tảng ${label} đang phản hồi chậm hoặc tạm gián đoạn. Vui lòng thử lại.`;
  }
  if (reason === 'provider_rejected' || reason === 'invalid_code' || reason === 'invalid_state') {
    return `Yêu cầu xác thực ${label} bị từ chối hoặc đã hết hiệu lực. Vui lòng bấm kết nối lại.`;
  }
  if (error === 'not_configured' || reason === 'not_configured') {
    if (provider === 'youtube_ads') {
      return 'Máy chủ IzziAPI chưa bật cấu hình OAuth cho Google & YouTube Ads. Vui lòng liên hệ quản trị viên hệ thống.';
    }
    if (provider === 'tiktok_ads') {
      return 'Máy chủ IzziAPI chưa bật cấu hình OAuth cho TikTok Ads. Vui lòng liên hệ quản trị viên hệ thống.';
    }
    return 'Máy chủ IzziAPI chưa bật cấu hình Meta Ads OAuth.';
  }
  switch (error) {
    case 'auth':
      return 'Cần đăng nhập lại tài khoản để đồng bộ Quảng cáo.';
    case 'forbidden':
      return 'Vai trò hiện tại chỉ được xem số liệu, không có quyền cấu hình TKQC.';
    case 'kill_switch_engaged':
      return 'Công tắc dừng khẩn cấp Marketing (Kill Switch) đang được bật. Mọi thao tác chỉnh sửa chiến dịch Ads tạm thời bị chặn.';
    case 'declined':
      if (reason === 'owner_cancelled') {
        return 'Bạn đã hủy xác nhận thao tác trên hộp thoại hệ thống.';
      }
      if (reason === 'busy') {
        return 'Đang có hộp thoại xác nhận thao tác khác chờ phản hồi. Vui lòng hoàn tất trước khi gửi yêu cầu mới.';
      }
      if (reason === 'confirmation_unavailable') {
        return 'Hộp thoại xác nhận chủ tài khoản ở tiến trình chính chưa sẵn sàng nên thao tác bị chặn để bảo vệ ngân sách.';
      }
      return `Bạn đã đóng hoặc từ chối cấp quyền kết nối ${label}.`;
    case 'expired':
      return `Phiên kết nối ${label} đã hết hạn, vui lòng kết nối lại.`;
    case 'rejected':
      return `Yêu cầu kết nối ${label} không khớp hoặc đã bị từ chối. Vui lòng thử kết nối lại.`;
    case 'unsupported':
      return `Máy chủ hiện tại chưa kích hoạt API kết nối ${label}.`;
    case 'unavailable':
      return 'Chưa kết nối được tới máy chủ Marketing API.';
    default:
      return 'Không tải được dữ liệu Quảng cáo Ads.';
  }
}

export function resolveConfiguredCampaignStatus(rawStatus: string | null | undefined): 'ACTIVE' | 'PAUSED' | null {
  if (typeof rawStatus !== 'string') return null;
  const upper = rawStatus.trim().toUpperCase();
  if (upper === 'ACTIVE' || upper === 'ENABLED') return 'ACTIVE';
  if (upper === 'PAUSED' || upper === 'DISABLE' || upper === 'DISABLED') return 'PAUSED';
  return null;
}

export function resolveAuthoritativeCampaignCurrency(
  camp: Pick<UnifiedAdCampaign, 'provider' | 'adAccountId' | 'currency'>,
  accounts: readonly Pick<UnifiedAdAccount, 'provider' | 'id' | 'currency'>[],
): string | null {
  const direct = typeof camp.currency === 'string' ? camp.currency.trim().toUpperCase() : '';
  if (/^[A-Z]{3}$/.test(direct)) return direct;
  const matched = accounts.find((a) => a.provider === camp.provider && a.id === camp.adAccountId);
  const fromAcc = typeof matched?.currency === 'string' ? matched.currency.trim().toUpperCase() : '';
  return /^[A-Z]{3}$/.test(fromAcc) ? fromAcc : null;
}

export function compute24hBudgetBaseline(
  audits: readonly AdsCampaignActionAuditEntry[],
  provider: AdsProvider,
  accountId: string,
  campaignId: string,
  nowMs: number = Date.now(),
): number | null {
  const cutoff = nowMs - 24 * 60 * 60_000;
  let oldestTs = Infinity;
  let oldestBaseline: number | null = null;
  for (const audit of audits) {
    if (
      audit.provider !== provider
      || audit.accountId !== accountId
      || audit.campaignId !== campaignId
      || audit.action !== 'update_daily_budget'
      || (audit.status !== 'succeeded' && audit.status !== 'unknown')
    ) {
      continue;
    }
    const ts = Date.parse(audit.createdAt);
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    const prevBudget = audit.previousValue.dailyBudget;
    if (typeof prevBudget === 'number' && Number.isFinite(prevBudget) && prevBudget > 0 && ts < oldestTs) {
      oldestTs = ts;
      oldestBaseline = prevBudget;
    }
  }
  return oldestBaseline;
}

export interface ExecuteFailureDisposition {
  ambiguous: boolean;
  shouldRotateKey: boolean;
  shouldCloseModal: boolean;
  shouldRefreshAudits: boolean;
  shouldRefreshOverview: boolean;
  message: string;
}

export function classifyExecuteFailure(
  res: { error: string; reason?: string },
  provider: AdsProvider,
): ExecuteFailureDisposition {
  const ambiguous =
    res.error === 'unavailable'
    || res.error === 'invalid-response'
    || res.error === 'access_changed'
    || res.reason === 'provider_timeout'
    || res.reason === 'provider_unavailable'
    || res.reason === 'action_in_progress';
  if (ambiguous) {
    const base =
      res.reason === 'action_in_progress'
        ? 'Thao tác này đang được xử lý trên máy chủ. Đã tự tải lại nhật ký kiểm toán, hãy kiểm tra kết quả trước khi thử lại.'
        : 'Kết quả áp dụng từ máy chủ chưa rõ ràng (có thể nền tảng quảng cáo đã nhận thay đổi). Đã giữ nguyên khóa chống trùng lặp và tự tải lại nhật ký kiểm toán để bạn đối chiếu.';
    return {
      ambiguous: true,
      shouldRotateKey: false,
      shouldCloseModal: false,
      shouldRefreshAudits: true,
      shouldRefreshOverview: false,
      message: base,
    };
  }
  if (res.error === 'kill_switch_engaged') {
    return {
      ambiguous: false,
      shouldRotateKey: true,
      shouldCloseModal: true,
      shouldRefreshAudits: false,
      shouldRefreshOverview: false,
      message: formatAdsErrorMessage(res.error, res.reason, provider),
    };
  }
  if (res.reason === 'state_changed') {
    return {
      ambiguous: false,
      shouldRotateKey: true,
      shouldCloseModal: true,
      shouldRefreshAudits: true,
      shouldRefreshOverview: true,
      message: formatAdsErrorMessage(res.error, res.reason, provider),
    };
  }
  return {
    ambiguous: false,
    shouldRotateKey: true,
    shouldCloseModal: false,
    shouldRefreshAudits: false,
    shouldRefreshOverview: false,
    message: formatAdsErrorMessage(res.error, res.reason, provider),
  };
}

export interface ExecuteSuccessDisposition {
  kind: 'succeeded' | 'failed' | 'uncertain';
  shouldCloseModal: boolean;
  shouldRotateKey: boolean;
  shouldRefreshOverview: boolean;
  notice: string | null;
  error: string | null;
}

export function classifyExecuteSuccess(
  res: { replayed: boolean; audit: AdsCampaignActionAuditEntry },
  provider: AdsProvider,
  isUndo: boolean,
): ExecuteSuccessDisposition {
  const label = PROVIDER_DISPLAY_LABEL[provider];
  if (res.audit.status === 'succeeded') {
    const replaySuffix = res.replayed ? ' (khớp khóa chống trùng lặp trước đó)' : '';
    return {
      kind: 'succeeded',
      shouldCloseModal: true,
      shouldRotateKey: false,
      shouldRefreshOverview: true,
      notice: isUndo
        ? `Đã hoàn tác thay đổi thật trên ${label} và ghi nhật ký kiểm toán${replaySuffix}.`
        : `Đã áp dụng thay đổi thật trên ${label} (${res.audit.campaignName}) và ghi nhật ký kiểm toán${replaySuffix}.`,
      error: null,
    };
  }
  if (res.audit.status === 'failed') {
    const isStateChanged = res.audit.failureReason === 'state_changed';
    const reasonText = formatAdsErrorMessage('rejected', res.audit.failureReason ?? undefined, provider);
    const replayPrefix = res.replayed ? 'Yêu cầu trước đó đã thất bại: ' : '';
    return {
      kind: 'failed',
      shouldCloseModal: isStateChanged,
      shouldRotateKey: true,
      shouldRefreshOverview: isStateChanged,
      notice: null,
      error: `${replayPrefix}${reasonText}`,
    };
  }
  const stateLabel = res.audit.status === 'pending' ? 'Đang xử lý' : 'Cần đối chiếu';
  return {
    kind: 'uncertain',
    shouldCloseModal: false,
    shouldRotateKey: false,
    shouldRefreshOverview: false,
    notice: null,
    error: `Thao tác trên ${label} (${res.audit.campaignName}) đang ở trạng thái "${stateLabel}"${res.replayed ? ' (trùng khóa cũ)' : ''}. Hãy kiểm tra Nhật ký áp dụng và trình quản lý quảng cáo trước khi thử lại.`,
  };
}

function normalizePageOptions(snapshot: Awaited<ReturnType<NonNullable<ReturnType<typeof getCareSnapshotApi>>['getSnapshot']>> | null, overview: AdsOverviewPayload | null): PageOption[] {
  const byId = new Map<string, string>();
  const conn = snapshot?.pageConnection;
  if (conn && conn.state === 'connected') {
    byId.set(conn.pageId, conn.pageName || `Page ${conn.pageId.slice(-6)}`);
    for (const p of conn.crmPages ?? []) {
      if (!byId.has(p.pageId)) {
        byId.set(p.pageId, p.pageName || `Page ${p.pageId.slice(-6)}`);
      }
    }
  }
  for (const p of snapshot?.crmPages ?? []) {
    if (!byId.has(p.pageId)) {
      byId.set(p.pageId, p.pageName || `Page ${p.pageId.slice(-6)}`);
    }
  }
  for (const p of overview?.pages ?? []) {
    if (!byId.has(p.pageId)) {
      byId.set(p.pageId, p.pageName || `Page ${p.pageId.slice(-6)}`);
    }
  }
  return Array.from(byId.entries())
    .map(([pageId, pageName]) => ({ pageId, pageName }))
    .sort((a, b) => a.pageName.localeCompare(b.pageName, 'vi'));
}

function mergePageOptions(prev: PageOption[], incoming: PageOption[]): PageOption[] {
  const byId = new Map<string, string>();
  const isFallback = (id: string, name: string) => name === `Page ${id.slice(-6)}`;
  for (const item of [...prev, ...incoming]) {
    const existing = byId.get(item.pageId);
    if (!existing || (isFallback(item.pageId, existing) && !isFallback(item.pageId, item.pageName))) {
      byId.set(item.pageId, item.pageName);
    }
  }
  return Array.from(byId.entries())
    .map(([pageId, pageName]) => ({ pageId, pageName }))
    .sort((a, b) => a.pageName.localeCompare(b.pageName, 'vi'));
}

export function shouldClearAdsErrorBeforeLoad(options?: { preserveError?: boolean }): boolean {
  return options?.preserveError !== true;
}

export function resolvePostExecuteRefreshOptions(
  shouldCloseModal: boolean,
  errorMessage?: string | null,
): { suppressCooldownError: true; preserveError: boolean } {
  return {
    suppressCooldownError: true,
    preserveError: Boolean(shouldCloseModal && errorMessage),
  };
}

export function CustomerAdsHubPanel({
  workspaceId,
  role,
  onOpenSeoGeo,
  onPushSeoBrief,
}: CustomerAdsHubPanelProps) {
  const [datePreset, setDatePreset] = useState<AdsDatePreset>('last_7d');
  const [platform, setPlatform] = useState<AdsProvider | 'all'>('all');
  const [accountId, setAccountId] = useState<string>('all');
  const [pageId, setPageId] = useState<string>('all');
  const [status, setStatus] = useState<AdsStatusPayload | null>(null);
  const [overview, setOverview] = useState<AdsOverviewPayload | null>(null);
  const [pageOptions, setPageOptions] = useState<PageOption[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [connectingProvider, setConnectingProvider] = useState<AdsProvider | null>(null);
  const [savingAccounts, setSavingAccounts] = useState<boolean>(false);
  const [savingCampaignId, setSavingCampaignId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState<boolean>(false);
  const [modalProvider, setModalProvider] = useState<AdsProvider>('facebook_ads');
  const [draftAccounts, setDraftAccounts] = useState<UnifiedAdAccount[]>([]);
  const [modalSearch, setModalSearch] = useState<string>('');
  const [modalFilter, setModalFilter] = useState<ModalAccountFilter>('all');

  const [showInactivePages, setShowInactivePages] = useState<boolean>(false);
  const [activeSubView, setActiveSubView] = useState<AdsSubView>('ai_home');
  const [showTechColumns, setShowTechColumns] = useState<boolean>(false);
  const [campaignSegment, setCampaignSegment] = useState<CampaignSegment>('spending');
  const [healthFilter, setHealthFilter] = useState<CampaignHealthFilter>('all');
  const [campaignSearch, setCampaignSearch] = useState<string>('');
  const [sortKey, setSortKey] = useState<CampaignSortKey>('spend');
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc');
  const [campaignPage, setCampaignPage] = useState<number>(1);

  // Phase 1 Ads Optimizer Agent + KPI 3-tier + Unit Economics state (strictly read-only / draft-first).
  const [optimizerConfig, setOptimizerConfig] = useState<AdsWorkspaceOptimizerConfig>(() =>
    getDefaultAdsOptimizerConfig('messenger_lead_vn'),
  );
  const [optimizerSkills, setOptimizerSkills] = useState<AdsOptimizerSkillSummary[]>([]);
  const [kpiModalOpen, setKpiModalOpen] = useState<boolean>(false);
  const [savingKpiConfig, setSavingKpiConfig] = useState<boolean>(false);
  const [selectedCampaignIds, setSelectedCampaignIds] = useState<string[]>([]);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [drawerCampaignIds, setDrawerCampaignIds] = useState<string[]>([]);
  const [analyzingAi, setAnalyzingAi] = useState<boolean>(false);
  const [analysisResult, setAnalysisResult] = useState<AdsOptimizationAnalysisResult | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [savingLessonId, setSavingLessonId] = useState<string | null>(null);
  const [savedLessonIds, setSavedLessonIds] = useState<Set<string>>(() => new Set());
  // Phase 2: Pancake POS read-only sync + Background AI Watchdog scheduler state.
  const [pancakeStatus, setPancakeStatus] = useState<AdsPancakePosConnectionSummary | null>(null);
  const [pancakeShops, setPancakeShops] = useState<AdsPancakePosShopOption[]>([]);
  const [pancakeBusy, setPancakeBusy] = useState<boolean>(false);
  const [pancakeError, setPancakeError] = useState<string | null>(null);
  const [watchSnapshot, setWatchSnapshot] = useState<AdsWatchSchedulerSnapshot | null>(null);
  const [watchBusyId, setWatchBusyId] = useState<AdsScheduleTemplateId | null>(null);
  const [watchError, setWatchError] = useState<string | null>(null);
  const [telegramStatus, setTelegramStatus] = useState<AdsWatchTelegramStatus | null>(null);
  const [telegramBusy, setTelegramBusy] = useState<boolean>(false);
  const [telegramError, setTelegramError] = useState<string | null>(null);
  // Phase 4 (ADS-04) Meta AdSet & Ad/Creative read-only drilldown state.
  const [metaAdSets, setMetaAdSets] = useState<MetaAdSetsPayload | null>(null);
  const [metaAds, setMetaAds] = useState<MetaAdsPayload | null>(null);
  const [metaDrilldownLoading, setMetaDrilldownLoading] = useState<boolean>(false);
  const [metaDrilldownError, setMetaDrilldownError] = useState<string | null>(null);
  const [metaCampaignFilterId, setMetaCampaignFilterId] = useState<string | null>(null);
  const [metaCampaignFilterLabel, setMetaCampaignFilterLabel] = useState<string | null>(null);
  const [metaAdSetFilterId, setMetaAdSetFilterId] = useState<string | null>(null);
  const [metaAdSetFilterLabel, setMetaAdSetFilterLabel] = useState<string | null>(null);
  // Phase 1+2 Google Ads API v26 drilldown telemetry state (Search Terms, Quality Score, YouTube Placements, Paid x Organic).
  const [googleSubView, setGoogleSubView] = useState<GoogleAdsSubView>('all');
  const [googleSearchTerms, setGoogleSearchTerms] = useState<GoogleSearchTermsPayload | null>(null);
  const [googleKeywords, setGoogleKeywords] = useState<GoogleKeywordsPayload | null>(null);
  const [googlePlacements, setGooglePlacements] = useState<GooglePlacementsPayload | null>(null);
  const [googlePaidOrganic, setGooglePaidOrganic] = useState<GooglePaidOrganicPayload | null>(null);
  const [drilldownLoading, setDrilldownLoading] = useState<boolean>(false);
  const [drilldownError, setDrilldownError] = useState<string | null>(null);
  const [actionAudits, setActionAudits] = useState<AdsCampaignActionAuditEntry[]>([]);
  const [execDraft, setExecDraft] = useState<AdsCampaignExecuteDraft | null>(null);
  const [execSubmitting, setExecSubmitting] = useState<boolean>(false);
  const [execError, setExecError] = useState<string | null>(null);

  const seqRef = useRef(0);
  const analysisSeqRef = useRef(0);
  const drilldownSeqRef = useRef(0);
  const metaDrilldownSeqRef = useRef(0);
  const hasOverviewRef = useRef(false);
  const modalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const canManage = role === 'owner' || role === 'manager';
  const canMapCampaignPage = role === 'owner' || role === 'manager' || role === 'editor';
  const canAnalyze = role === 'owner' || role === 'manager' || role === 'editor';

  useEffect(() => {
    hasOverviewRef.current = overview !== null;
  }, [overview]);

  useEffect(() => {
    analysisSeqRef.current += 1;
    drilldownSeqRef.current += 1;
    metaDrilldownSeqRef.current += 1;
    setStatus(null);
    setOverview(null);
    setPageOptions([]);
    setAccountId('all');
    setPageId('all');
    setPlatform('all');
    setGoogleSubView('all');
    setGoogleSearchTerms(null);
    setGoogleKeywords(null);
    setGooglePlacements(null);
    setGooglePaidOrganic(null);
    setDrilldownLoading(false);
    setDrilldownError(null);
    setMetaAdSets(null);
    setMetaAds(null);
    setMetaDrilldownLoading(false);
    setMetaDrilldownError(null);
    setMetaCampaignFilterId(null);
    setMetaCampaignFilterLabel(null);
    setMetaAdSetFilterId(null);
    setMetaAdSetFilterLabel(null);
    setTelegramStatus(null);
    setTelegramBusy(false);
    setTelegramError(null);
    setError(null);
    setNotice(null);
    setConnectingProvider(null);
    setSavingAccounts(false);
    setSavingCampaignId(null);
    setModalOpen(false);
    setKpiModalOpen(false);
    setDrawerOpen(false);
    setAnalyzingAi(false);
    setSelectedCampaignIds([]);
    setDrawerCampaignIds([]);
    setAnalysisResult(null);
    setAnalysisError(null);
    setSavedLessonIds(new Set());
    setOptimizerConfig(getDefaultAdsOptimizerConfig('messenger_lead_vn'));
    setPancakeStatus(null);
    setPancakeShops([]);
    setPancakeBusy(false);
    setPancakeError(null);
    setWatchSnapshot(null);
    setWatchBusyId(null);
    setWatchError(null);
    setActionAudits([]);
    setExecDraft(null);
    setExecSubmitting(false);
    setExecError(null);
    setActiveSubView('ai_home');
    setShowTechColumns(false);
    setShowInactivePages(false);
    setCampaignSegment('spending');
    setHealthFilter('all');
    setCampaignSearch('');
    setCampaignPage(1);
    hasOverviewRef.current = false;
  }, [workspaceId]);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(null), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const loadData = useCallback(async (
    forceRefresh = false,
    options?: { suppressCooldownError?: boolean; preserveError?: boolean },
  ) => {
    const adsApi = getAdsApi();
    if (!adsApi) {
      setLoading(false);
      setError('Bản Desktop hiện tại chưa kích hoạt API Quảng cáo.');
      return;
    }
    const seq = ++seqRef.current;
    const isColdLoad = !forceRefresh && !hasOverviewRef.current;
    if (!isColdLoad) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    if (shouldClearAdsErrorBeforeLoad(options)) {
      setError(null);
    }

    let liveSettled = false;
    const overviewQuery = {
      datePreset,
      platform,
      accountId: accountId === 'all' ? undefined : accountId,
      pageId: pageId === 'all' ? undefined : pageId,
    };
    if (isColdLoad) {
      void adsApi.getOverview({ ...overviewQuery, cacheOnly: true }).then((cachedRes) => {
        if (!cachedRes.ok || liveSettled || seq !== seqRef.current) return;
        setOverview(cachedRes.overview);
        setPageOptions((prev) => mergePageOptions(prev, normalizePageOptions(null, cachedRes.overview)));
        setLoading(false);
        setRefreshing(true);
      }).catch(() => undefined);
    }

    try {
      const [statusRes, overviewRes, snapshotRes, configRes, skillsRes, pancakeRes, watchRes, auditsRes, telegramRes] = await Promise.all([
        adsApi.getStatus(),
        adsApi.getOverview({
          datePreset,
          platform,
          accountId: accountId === 'all' ? undefined : accountId,
          pageId: pageId === 'all' ? undefined : pageId,
          refresh: forceRefresh,
        }),
        getCareSnapshotApi()?.getSnapshot().catch(() => null) ?? Promise.resolve(null),
        adsApi.getOptimizerConfig?.().catch(() => null) ?? Promise.resolve(null),
        adsApi.listOptimizerSkills?.().catch(() => null) ?? Promise.resolve(null),
        adsApi.getPancakePosStatus?.().catch(() => null) ?? Promise.resolve(null),
        adsApi.getWatchSchedules?.().catch(() => null) ?? Promise.resolve(null),
        adsApi.listCampaignActionAudits?.({ limit: 25 }).catch(() => null) ?? Promise.resolve(null),
        adsApi.getWatchTelegramStatus?.().catch(() => null) ?? Promise.resolve(null),
      ]);
      liveSettled = true;
      if (seq !== seqRef.current) return;

      if (statusRes.ok) {
        setStatus(statusRes.status);
      }
      if (configRes && configRes.ok) {
        setOptimizerConfig((prev) =>
          JSON.stringify(prev) === JSON.stringify(configRes.config) ? prev : configRes.config,
        );
      }
      if (skillsRes && skillsRes.ok) {
        setOptimizerSkills(skillsRes.skills);
      }
      if (pancakeRes && pancakeRes.ok) {
        setPancakeStatus(pancakeRes.summary);
      }
      if (watchRes && watchRes.ok) {
        setWatchSnapshot(watchRes.snapshot);
      }
      if (auditsRes && auditsRes.ok) {
        setActionAudits(auditsRes.audits);
      }
      if (telegramRes && telegramRes.ok) {
        setTelegramStatus(telegramRes.status);
      }
      if (overviewRes.ok) {
        setOverview(overviewRes.overview);
        setPageOptions((prev) => mergePageOptions(prev, normalizePageOptions(snapshotRes, overviewRes.overview)));
      } else {
        if (overviewRes.error === 'auth' || overviewRes.error === 'forbidden' || overviewRes.error === 'access_changed') {
          setOverview(null);
        }
        if (!(options?.suppressCooldownError && overviewRes.reason === 'refresh_too_soon')) {
          setError(formatAdsErrorMessage(overviewRes.error, overviewRes.reason));
        }
        setPageOptions((prev) => mergePageOptions(prev, normalizePageOptions(snapshotRes, null)));
      }
    } finally {
      liveSettled = true;
      if (seq === seqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [accountId, datePreset, pageId, platform]);

  const refreshActionAudits = useCallback(async () => {
    const adsApi = getAdsApi();
    if (!adsApi?.listCampaignActionAudits) return;
    const res = await adsApi.listCampaignActionAudits({ limit: 25 }).catch(() => null);
    if (res && res.ok) {
      setActionAudits(res.audits);
    }
  }, []);

  useEffect(() => {
    void loadData(false);
  }, [loadData, workspaceId]);

  const handleOAuthEvent = useCallback((event: {
    ok: boolean;
    workspaceId?: string;
    provider?: AdsProvider;
    error?: string;
    reason?: string;
    adAccounts?: UnifiedAdAccount[];
  }) => {
    const targetProvider: AdsProvider = event.provider ?? 'facebook_ads';
    setConnectingProvider(null);
    if (event.workspaceId && event.workspaceId !== workspaceId) {
      if (event.ok) {
        setNotice(`Đã hoàn tất kết nối ${PROVIDER_DISPLAY_LABEL[targetProvider]} ở workspace trước đó. Chuyển lại workspace tương ứng để chọn TKQC.`);
      }
      return;
    }
    if (!event.ok) {
      setError(formatAdsErrorMessage(event.error ?? 'unavailable', event.reason, targetProvider));
      return;
    }
    setError(null);
    setNotice(
      targetProvider === 'facebook_ads'
        ? 'Đã kết nối Meta Ads (đọc báo cáo + duyệt chỉnh chiến dịch an toàn). Hãy chọn các TKQC muốn theo dõi.'
        : `Đã kết nối ${PROVIDER_DISPLAY_LABEL[targetProvider]} qua IzziAPI. Hãy chọn các TKQC muốn theo dõi.`,
    );
    if (Array.isArray(event.adAccounts)) {
      setModalProvider(targetProvider);
      setDraftAccounts(sortAdAccountsForModal(event.adAccounts));
      setModalSearch('');
      setModalFilter('all');
      setModalOpen(true);
    }
    void loadData(true);
  }, [loadData, workspaceId]);

  useEffect(() => {
    const adsApi = getAdsApi();
    if (!adsApi) return undefined;
    void adsApi.takeOAuthEvent().then((pending) => {
      if (pending) handleOAuthEvent(pending);
    }).catch(() => undefined);
    const unsubOAuth = adsApi.onOAuthEvent((event) => {
      handleOAuthEvent(event);
    });
    const unsubWatch = adsApi.onWatchEvent?.((event) => {
      if (event.workspaceId !== workspaceId) return;
      setWatchSnapshot(event.snapshot);
    });
    return () => {
      unsubOAuth();
      unsubWatch?.();
    };
  }, [handleOAuthEvent, workspaceId]);

  useEffect(() => {
    if (!modalOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setModalOpen(false);
        modalTriggerRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen]);

  const closeModal = useCallback(() => {
    setModalOpen(false);
    modalTriggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!connectingProvider) return undefined;
    let refocusTimer: number | null = null;
    const safetyTimer = window.setTimeout(() => {
      setConnectingProvider(null);
    }, 90_000);
    const onWindowFocus = () => {
      if (refocusTimer !== null) window.clearTimeout(refocusTimer);
      refocusTimer = window.setTimeout(() => {
        setConnectingProvider(null);
      }, 1_500);
    };
    window.addEventListener('focus', onWindowFocus);
    return () => {
      window.clearTimeout(safetyTimer);
      if (refocusTimer !== null) window.clearTimeout(refocusTimer);
      window.removeEventListener('focus', onWindowFocus);
    };
  }, [connectingProvider]);

  const connectProviderAds = useCallback(async (target: AdsProvider) => {
    const adsApi = getAdsApi();
    if (!adsApi || !canManage) return;
    setConnectingProvider(target);
    setError(null);
    setNotice(null);
    try {
      const res =
        target === 'facebook_ads'
          ? await adsApi.connectMetaAds()
          : target === 'youtube_ads'
            ? (adsApi.connectGoogleAds
              ? await adsApi.connectGoogleAds()
              : { ok: false as const, error: 'unsupported' as const })
            : (adsApi.connectTikTokAds
              ? await adsApi.connectTikTokAds()
              : { ok: false as const, error: 'unsupported' as const });
      if (!res.ok) {
        setConnectingProvider(null);
        setError(formatAdsErrorMessage(res.error, res.reason, target));
        return;
      }
      const browserLabel =
        target === 'facebook_ads'
          ? 'Facebook Ads (ads_read + ads_management)'
          : target === 'youtube_ads'
            ? 'Google & YouTube Ads (API v26)'
            : 'TikTok for Business (API v1.3)';
      setNotice(`Đã mở trình duyệt ${browserLabel} để xác thực kết nối Quảng cáo. Hoàn tất trong trình duyệt rồi quay lại đây.`);
    } catch {
      setConnectingProvider(null);
      setError(formatAdsErrorMessage('unavailable', undefined, target));
    }
  }, [canManage]);

  const getProviderAccountsForModal = useCallback((target: AdsProvider): UnifiedAdAccount[] => {
    const fromStatus = status?.providers[target]?.adAccounts;
    if (fromStatus && fromStatus.length > 0) return sortAdAccountsForModal(fromStatus);
    const fromOverview = (overview?.accounts ?? []).filter((a) => a.provider === target);
    return sortAdAccountsForModal(fromOverview);
  }, [overview?.accounts, status]);

  const openManageModal = useCallback((initialProvider?: AdsProvider) => {
    const target: AdsProvider = initialProvider ?? (platform !== 'all' ? platform : 'facebook_ads');
    setModalProvider(target);
    setDraftAccounts(getProviderAccountsForModal(target));
    setModalSearch('');
    setModalFilter('all');
    setModalOpen(true);
  }, [getProviderAccountsForModal, platform]);

  const switchModalProvider = useCallback((target: AdsProvider) => {
    setModalProvider(target);
    setDraftAccounts(getProviderAccountsForModal(target));
    setModalSearch('');
    setModalFilter('all');
  }, [getProviderAccountsForModal]);

  const saveAccountsModal = useCallback(async () => {
    const adsApi = getAdsApi();
    if (!adsApi || !canManage) return;
    setSavingAccounts(true);
    setError(null);
    try {
      const res =
        modalProvider === 'facebook_ads'
          ? await adsApi.saveMetaAccounts({
            accounts: draftAccounts.map((acc) => ({
              id: acc.id,
              enabled: acc.enabled,
              defaultPageId: acc.defaultPageId,
            })),
          })
          : modalProvider === 'youtube_ads'
            ? (adsApi.saveGoogleAccounts
              ? await adsApi.saveGoogleAccounts({
                accounts: draftAccounts.map((acc) => ({ id: acc.id, enabled: acc.enabled })),
              })
              : { ok: false as const, error: 'unsupported' as const })
            : (adsApi.saveTikTokAccounts
              ? await adsApi.saveTikTokAccounts({
                accounts: draftAccounts.map((acc) => ({ id: acc.id, enabled: acc.enabled })),
              })
              : { ok: false as const, error: 'unsupported' as const });
      if (!res.ok) {
        setError(formatAdsErrorMessage(res.error, res.reason, modalProvider));
        return;
      }
      setStatus(res.status);
      setModalOpen(false);
      modalTriggerRef.current?.focus();
      setNotice(`Đã lưu danh sách TKQC ${PROVIDER_DISPLAY_LABEL[modalProvider]}.`);
      void loadData(true);
    } catch {
      setError(formatAdsErrorMessage('unavailable', undefined, modalProvider));
    } finally {
      setSavingAccounts(false);
    }
  }, [canManage, draftAccounts, loadData, modalProvider]);

  const disconnectProvider = useCallback(async (target: AdsProvider) => {
    const adsApi = getAdsApi();
    if (!adsApi || !canManage) return;
    const label = PROVIDER_DISPLAY_LABEL[target];
    const confirmed = window.confirm(`Ngắt kết nối ${label} khỏi workspace này? Số liệu CRM và các kênh còn lại vẫn được giữ nguyên.`);
    if (!confirmed) return;
    setSavingAccounts(true);
    try {
      const res =
        target === 'facebook_ads'
          ? await adsApi.disconnectMetaAds()
          : target === 'youtube_ads'
            ? (adsApi.disconnectGoogleAds
              ? await adsApi.disconnectGoogleAds()
              : { ok: false as const, error: 'unsupported' as const })
            : (adsApi.disconnectTikTokAds
              ? await adsApi.disconnectTikTokAds()
              : { ok: false as const, error: 'unsupported' as const });
      if (!res.ok) {
        setError(formatAdsErrorMessage(res.error, res.reason, target));
        return;
      }
      setModalOpen(false);
      setNotice(`Đã ngắt kết nối ${label}.`);
      void loadData(true);
    } catch {
      setError(formatAdsErrorMessage('unavailable', undefined, target));
    } finally {
      setSavingAccounts(false);
    }
  }, [canManage, loadData]);

  const assignCampaignPage = useCallback(async (campaignId: string, nextPageId: string) => {
    const adsApi = getAdsApi();
    if (!adsApi || !canMapCampaignPage) return;
    setSavingCampaignId(campaignId);
    setError(null);
    try {
      const res = await adsApi.saveMetaAccounts({
        campaignPageMap: { [campaignId]: nextPageId || null },
      });
      if (!res.ok) {
        setError(formatAdsErrorMessage(res.error, res.reason));
        return;
      }
      setStatus(res.status);
      setNotice('Đã cập nhật Page đối soát cho chiến dịch.');
      void loadData(true);
    } catch {
      setError(formatAdsErrorMessage('unavailable'));
    } finally {
      setSavingCampaignId(null);
    }
  }, [canMapCampaignPage, loadData]);

  const invalidateInlineAnalysis = useCallback(() => {
    analysisSeqRef.current += 1;
    setAnalyzingAi(false);
    setAnalysisResult(null);
    setAnalysisError(null);
  }, []);

  const resetAllFilters = useCallback(() => {
    invalidateInlineAnalysis();
    drilldownSeqRef.current += 1;
    metaDrilldownSeqRef.current += 1;
    setPlatform('all');
    setGoogleSubView('all');
    setGoogleSearchTerms(null);
    setGoogleKeywords(null);
    setGooglePlacements(null);
    setGooglePaidOrganic(null);
    setDrilldownLoading(false);
    setDrilldownError(null);
    setMetaAdSets(null);
    setMetaAds(null);
    setMetaDrilldownLoading(false);
    setMetaDrilldownError(null);
    setMetaCampaignFilterId(null);
    setMetaCampaignFilterLabel(null);
    setMetaAdSetFilterId(null);
    setMetaAdSetFilterLabel(null);
    setActiveSubView((prev) => (resolveGoogleTelemetryTab(prev) || resolveMetaDrilldownTab(prev) ? 'ai_home' : prev));
    setDatePreset('last_7d');
    setAccountId('all');
    setPageId('all');
    setCampaignSegment('spending');
    setHealthFilter('all');
    setCampaignSearch('');
    setCampaignPage(1);
  }, [invalidateInlineAnalysis]);

  const metaStatus = status?.providers.facebook_ads;
  const googleStatus = status?.providers.youtube_ads;
  const tiktokStatus = status?.providers.tiktok_ads;
  const isMetaConnected = Boolean(metaStatus?.connected || overview?.connectedProviders.includes('facebook_ads'));
  const isGoogleConnected = Boolean(googleStatus?.connected || overview?.connectedProviders.includes('youtube_ads'));
  const isTikTokConnected = Boolean(tiktokStatus?.connected || overview?.connectedProviders.includes('tiktok_ads'));
  const allAccounts = useMemo(() => {
    if (overview?.accounts && overview.accounts.length > 0) return overview.accounts;
    return [
      ...(metaStatus?.adAccounts ?? []),
      ...(googleStatus?.adAccounts ?? []),
      ...(tiktokStatus?.adAccounts ?? []),
    ];
  }, [googleStatus?.adAccounts, metaStatus?.adAccounts, overview?.accounts, tiktokStatus?.adAccounts]);
  const enabledAccounts = useMemo(() => allAccounts.filter((a) => a.enabled), [allAccounts]);
  const accountOptions = useMemo(() => {
    const scoped = platform === 'all' ? allAccounts : allAccounts.filter((a) => a.provider === platform);
    const scopedEnabled = scoped.filter((a) => a.enabled);
    const pool = scopedEnabled.length > 0 ? scopedEnabled : scoped;
    return [...pool].sort((a, b) => a.name.localeCompare(b.name, 'vi'));
  }, [allAccounts, platform]);

  const accountCurrencyById = useMemo(
    () => new Map<string, string>(allAccounts.map((a) => [a.id, a.currency])),
    [allAccounts],
  );

  const reportingCurrency = overview?.reportingCurrency ?? 'VND';
  const fxBadge = useMemo(
    () => (overview?.hasMixedCurrencies ? formatFxBadge(overview.fxRates, reportingCurrency) : null),
    [overview?.fxRates, overview?.hasMixedCurrencies, reportingCurrency],
  );
  const vndFx = useMemo(
    () => resolveVndMultiplier(reportingCurrency, overview?.fxRates),
    [overview?.fxRates, reportingCurrency],
  );

  const { active: activePages, inactive: inactivePages } = useMemo(
    () => splitActivePages(overview?.pages ?? []),
    [overview?.pages],
  );
  const pageById = useMemo(
    () => new Map<string, AdsPageBreakdown>((overview?.pages ?? []).map((p) => [p.pageId, p])),
    [overview?.pages],
  );

  const saveKpiConfig = useCallback(async (nextConfig: AdsWorkspaceOptimizerConfig): Promise<boolean> => {
    const adsApi = getAdsApi();
    if (!adsApi?.saveOptimizerConfig || !canManage) return false;
    setSavingKpiConfig(true);
    setError(null);
    try {
      const res = await adsApi.saveOptimizerConfig(
        workspaceId ? { ...nextConfig, expectedWorkspaceId: workspaceId } : nextConfig,
      );
      if (!res.ok) {
        setError(res.message);
        return false;
      }
      setOptimizerConfig(res.config);
      setKpiModalOpen(false);
      invalidateInlineAnalysis();
      setNotice('Đã lưu cấu hình KPI 3 mức và Hồ sơ Giá vốn.');
      return true;
    } catch {
      setError('Không lưu được cấu hình KPI & Giá vốn. Thử lại sau.');
      return false;
    } finally {
      setSavingKpiConfig(false);
    }
  }, [canManage, invalidateInlineAnalysis, workspaceId]);

  const connectPancakePos = useCallback(async (input: { apiKey: string; shopId?: string }): Promise<boolean> => {
    const adsApi = getAdsApi();
    if (!adsApi?.connectPancakePos || !canManage) return false;
    setPancakeBusy(true);
    setPancakeError(null);
    try {
      const res = await adsApi.connectPancakePos({
        apiKey: input.apiKey,
        shopId: input.shopId,
        datePreset,
      });
      if (!res.ok) {
        setPancakeError(res.message);
        return false;
      }
      if (res.status === 'select_shop') {
        setPancakeShops(res.shops);
        setNotice(`Tìm thấy ${res.shops.length} shop trên Pancake POS. Hãy chọn shop cần đồng bộ rồi bấm Kết nối lại.`);
        return false;
      }
      setPancakeStatus(res.summary);
      setPancakeShops([]);
      if (res.config) setOptimizerConfig(res.config);
      invalidateInlineAnalysis();
      setNotice(`Đã kết nối Pancake POS (${res.summary.shopName || res.summary.shopId}) ở chế độ chỉ đọc.`);
      void loadData(false);
      return true;
    } catch {
      setPancakeError('Không kết nối được Pancake POS. Vui lòng thử lại.');
      return false;
    } finally {
      setPancakeBusy(false);
    }
  }, [canManage, datePreset, invalidateInlineAnalysis, loadData]);

  const syncPancakePos = useCallback(async (applyToEconomics: boolean): Promise<void> => {
    const adsApi = getAdsApi();
    if (!adsApi?.syncPancakePos || !canAnalyze) return;
    setPancakeBusy(true);
    setPancakeError(null);
    try {
      const res = await adsApi.syncPancakePos({ datePreset, applyToEconomics });
      if (!res.ok) {
        setPancakeError(res.message);
        return;
      }
      setPancakeStatus(res.summary);
      setOptimizerConfig(res.config);
      invalidateInlineAnalysis();
      setNotice(
        applyToEconomics
          ? `Đã đồng bộ ${res.snapshot.confirmedOrders} đơn Pancake POS và cập nhật AOV/hoàn COD vào mục tiêu.`
          : `Đã đồng bộ ${res.snapshot.confirmedOrders} đơn chốt (${res.snapshot.deliveredOrders} đã giao) từ Pancake POS.`,
      );
      void loadData(false);
    } catch {
      setPancakeError('Đồng bộ Pancake POS thất bại. Vui lòng thử lại.');
    } finally {
      setPancakeBusy(false);
    }
  }, [canAnalyze, datePreset, invalidateInlineAnalysis, loadData]);

  const disconnectPancakePos = useCallback(async (): Promise<void> => {
    const adsApi = getAdsApi();
    if (!adsApi?.disconnectPancakePos || !canManage) return;
    const confirmed = window.confirm('Ngắt kết nối Pancake POS và xóa API Key đã mã hóa khỏi máy này?');
    if (!confirmed) return;
    setPancakeBusy(true);
    setPancakeError(null);
    try {
      const res = await adsApi.disconnectPancakePos();
      if (!res.ok) {
        setPancakeError(res.message);
        return;
      }
      setPancakeStatus(res.summary);
      setOptimizerConfig(res.config);
      setPancakeShops([]);
      invalidateInlineAnalysis();
      setNotice('Đã ngắt kết nối Pancake POS và xóa API Key cục bộ.');
    } catch {
      setPancakeError('Không ngắt được kết nối Pancake POS.');
    } finally {
      setPancakeBusy(false);
    }
  }, [canManage, invalidateInlineAnalysis]);

  const toggleWatchSchedule = useCallback(async (
    id: AdsScheduleTemplateId,
    enabled: boolean,
    includeAiSummary?: boolean,
  ): Promise<void> => {
    const adsApi = getAdsApi();
    if (!adsApi?.saveWatchSchedule || !canManage) return;
    setWatchBusyId(id);
    setWatchError(null);
    try {
      const res = await adsApi.saveWatchSchedule({ id, enabled, includeAiSummary });
      if (!res.ok) {
        setWatchError(res.message);
        return;
      }
      setWatchSnapshot(res.snapshot);
      setNotice(enabled ? 'Đã bật lịch theo dõi AI chạy nền.' : 'Đã tắt lịch theo dõi AI.');
    } catch {
      setWatchError('Không lưu được trạng thái lịch theo dõi AI.');
    } finally {
      setWatchBusyId(null);
    }
  }, [canManage]);

  const runWatchScheduleNow = useCallback(async (id: AdsScheduleTemplateId): Promise<void> => {
    const adsApi = getAdsApi();
    if (!adsApi?.runWatchScheduleNow || !canAnalyze) return;
    setWatchBusyId(id);
    setWatchError(null);
    try {
      const res = await adsApi.runWatchScheduleNow({ id, datePreset });
      if (!res.ok) {
        setWatchError(res.message);
        return;
      }
      setWatchSnapshot(res.snapshot);
      setNotice(`Đã quét xong: ${res.run.headline}`);
    } catch {
      setWatchError('Không chạy được kiểm tra quảng cáo ngay lúc này.');
    } finally {
      setWatchBusyId(null);
    }
  }, [canAnalyze, datePreset]);

  const saveWatchTelegramConfig = useCallback(async (input: AdsWatchTelegramSaveInput): Promise<boolean> => {
    const adsApi = getAdsApi();
    if (!adsApi?.saveWatchTelegramConfig || !canManage) return false;
    setTelegramBusy(true);
    setTelegramError(null);
    try {
      const res = await adsApi.saveWatchTelegramConfig(input);
      if (!res.ok) {
        setTelegramError(res.message);
        return false;
      }
      setTelegramStatus(res.status);
      setNotice('Đã lưu và kích hoạt cảnh báo Watchdog qua Telegram.');
      return true;
    } catch {
      setTelegramError('Không lưu được cấu hình cảnh báo Telegram.');
      return false;
    } finally {
      setTelegramBusy(false);
    }
  }, [canManage]);

  const testWatchTelegramAlert = useCallback(async (): Promise<void> => {
    const adsApi = getAdsApi();
    if (!adsApi?.testWatchTelegramAlert || !canManage) return;
    setTelegramBusy(true);
    setTelegramError(null);
    try {
      const res = await adsApi.testWatchTelegramAlert();
      if (!res.ok) {
        setTelegramError(res.message);
        return;
      }
      setTelegramStatus(res.status);
      setNotice('Đã gửi thành công tin nhắn thử nghiệm tới Telegram.');
    } catch {
      setTelegramError('Không gửi được tin nhắn thử nghiệm tới Telegram.');
    } finally {
      setTelegramBusy(false);
    }
  }, [canManage]);

  const disconnectWatchTelegram = useCallback(async (): Promise<void> => {
    const adsApi = getAdsApi();
    if (!adsApi?.disconnectWatchTelegram || !canManage) return;
    const confirmed = window.confirm('Ngắt kết nối cảnh báo Telegram và xóa Bot Token đã mã hóa khỏi máy này?');
    if (!confirmed) return;
    setTelegramBusy(true);
    setTelegramError(null);
    try {
      const res = await adsApi.disconnectWatchTelegram();
      if (!res.ok) {
        setTelegramError(res.message);
        return;
      }
      setTelegramStatus(res.status);
      setNotice('Đã ngắt cảnh báo Telegram Watchdog.');
    } catch {
      setTelegramError('Không ngắt được cấu hình Telegram Watchdog.');
    } finally {
      setTelegramBusy(false);
    }
  }, [canManage]);

  const openOptimizerFor = useCallback((campaignIds: string[]) => {
    analysisSeqRef.current += 1;
    setAnalyzingAi(false);
    setDrawerCampaignIds(campaignIds);
    setAnalysisResult(null);
    setAnalysisError(null);
    setDrawerOpen(true);
  }, []);

  const openDrawerWithCurrentResult = useCallback(() => {
    setDrawerCampaignIds([]);
    setDrawerOpen(true);
  }, []);

  const closeOptimizerDrawer = useCallback(() => {
    analysisSeqRef.current += 1;
    setAnalyzingAi(false);
    setDrawerOpen(false);
  }, []);

  // Scoped overview for Google Search/PMax vs YouTube Video sub-view split (ADR 2026-12-04).
  const googleSubCounts = useMemo(() => {
    if (platform !== 'youtube_ads' || !overview) {
      return { total: 0, searchPmax: 0, video: 0 };
    }
    const video = overview.campaigns.filter(isYouTubeVideoCampaign).length;
    return { total: overview.campaigns.length, searchPmax: overview.campaigns.length - video, video };
  }, [overview, platform]);

  const activeGoogleTelemetryTab = useMemo(
    () => (platform === 'youtube_ads' && isGoogleConnected ? resolveGoogleTelemetryTab(activeSubView) : null),
    [activeSubView, isGoogleConnected, platform],
  );

  const loadGoogleDrilldown = useCallback(async (
    tab: AdsGoogleTelemetryTab,
    forceRefresh = false,
  ) => {
    const adsApi = getAdsApi();
    if (!adsApi || platform !== 'youtube_ads' || !isGoogleConnected) return;
    const reqSeq = ++drilldownSeqRef.current;
    setDrilldownLoading(true);
    setDrilldownError(null);
    const input = {
      datePreset,
      accountId: accountId === 'all' ? undefined : accountId,
      refresh: forceRefresh,
    };
    try {
      if (tab === 'search_terms') {
        if (!adsApi.getGoogleSearchTerms) {
          setDrilldownError('Bản Desktop hiện tại chưa hỗ trợ tải báo cáo Cụm từ tìm kiếm.');
          return;
        }
        const res = await adsApi.getGoogleSearchTerms(input);
        if (reqSeq !== drilldownSeqRef.current) return;
        if (!res.ok) {
          setDrilldownError(formatAdsErrorMessage(res.error, res.reason, 'youtube_ads'));
          return;
        }
        setGoogleSearchTerms(res.payload);
      } else if (tab === 'keywords') {
        if (!adsApi.getGoogleKeywords) {
          setDrilldownError('Bản Desktop hiện tại chưa hỗ trợ tải báo cáo Điểm chất lượng từ khóa.');
          return;
        }
        const res = await adsApi.getGoogleKeywords(input);
        if (reqSeq !== drilldownSeqRef.current) return;
        if (!res.ok) {
          setDrilldownError(formatAdsErrorMessage(res.error, res.reason, 'youtube_ads'));
          return;
        }
        setGoogleKeywords(res.payload);
      } else if (tab === 'paid_organic') {
        if (!adsApi.getGooglePaidOrganic) {
          setDrilldownError('Bản Desktop hiện tại chưa hỗ trợ tải báo cáo Paid x Organic.');
          return;
        }
        const res = await adsApi.getGooglePaidOrganic(input);
        if (reqSeq !== drilldownSeqRef.current) return;
        if (!res.ok) {
          setDrilldownError(formatAdsErrorMessage(res.error, res.reason, 'youtube_ads'));
          return;
        }
        setGooglePaidOrganic(res.payload);
      } else {
        if (!adsApi.getGooglePlacements) {
          setDrilldownError('Bản Desktop hiện tại chưa hỗ trợ tải báo cáo Vị trí hiển thị YouTube.');
          return;
        }
        const res = await adsApi.getGooglePlacements(input);
        if (reqSeq !== drilldownSeqRef.current) return;
        if (!res.ok) {
          setDrilldownError(formatAdsErrorMessage(res.error, res.reason, 'youtube_ads'));
          return;
        }
        setGooglePlacements(res.payload);
      }
    } catch {
      if (reqSeq === drilldownSeqRef.current) {
        setDrilldownError(formatAdsErrorMessage('unavailable', undefined, 'youtube_ads'));
      }
    } finally {
      if (reqSeq === drilldownSeqRef.current) {
        setDrilldownLoading(false);
      }
    }
  }, [accountId, datePreset, isGoogleConnected, platform]);

  // Clear stale drilldown payloads & spinner whenever datePreset, accountId, workspace, or Google connection changes (closes L1).
  useEffect(() => {
    drilldownSeqRef.current += 1;
    setGoogleSearchTerms(null);
    setGoogleKeywords(null);
    setGooglePlacements(null);
    setGooglePaidOrganic(null);
    setDrilldownLoading(false);
    setDrilldownError(null);
  }, [accountId, datePreset, isGoogleConnected, workspaceId]);

  // Lazy-load the active Google Phase 1 read-only drilldown tab on entry / filter change.
  useEffect(() => {
    if (!activeGoogleTelemetryTab) return;
    void loadGoogleDrilldown(activeGoogleTelemetryTab, false);
  }, [activeGoogleTelemetryTab, loadGoogleDrilldown, workspaceId]);

  const activeMetaDrilldownTab = useMemo(
    () => (platform === 'facebook_ads' && isMetaConnected ? resolveMetaDrilldownTab(activeSubView) : null),
    [activeSubView, isMetaConnected, platform],
  );

  const loadMetaDrilldown = useCallback(async (
    tab: AdsMetaDrilldownTab,
    forceRefresh = false,
  ) => {
    const adsApi = getAdsApi();
    if (!adsApi || platform !== 'facebook_ads' || !isMetaConnected) return;
    const reqSeq = ++metaDrilldownSeqRef.current;
    setMetaDrilldownLoading(true);
    setMetaDrilldownError(null);
    const metaAccountId = accountId !== 'all' && accountId.startsWith('act_') ? accountId : undefined;
    try {
      if (tab === 'adsets') {
        if (!adsApi.getMetaAdSets) {
          setMetaDrilldownError('Bản Desktop hiện tại chưa hỗ trợ tải báo cáo Nhóm quảng cáo Meta.');
          return;
        }
        const res = await adsApi.getMetaAdSets({
          datePreset,
          accountId: metaAccountId,
          campaignId: metaCampaignFilterId ?? undefined,
          refresh: forceRefresh,
        });
        if (reqSeq !== metaDrilldownSeqRef.current) return;
        if (!res.ok) {
          setMetaDrilldownError(formatAdsErrorMessage(res.error, res.reason, 'facebook_ads'));
          return;
        }
        setMetaAdSets(res.payload);
      } else {
        if (!adsApi.getMetaAds) {
          setMetaDrilldownError('Bản Desktop hiện tại chưa hỗ trợ tải báo cáo Mẫu quảng cáo Meta.');
          return;
        }
        const res = await adsApi.getMetaAds({
          datePreset,
          accountId: metaAccountId,
          campaignId: metaCampaignFilterId ?? undefined,
          adSetId: metaAdSetFilterId ?? undefined,
          refresh: forceRefresh,
        });
        if (reqSeq !== metaDrilldownSeqRef.current) return;
        if (!res.ok) {
          setMetaDrilldownError(formatAdsErrorMessage(res.error, res.reason, 'facebook_ads'));
          return;
        }
        setMetaAds(res.payload);
      }
    } catch {
      if (reqSeq === metaDrilldownSeqRef.current) {
        setMetaDrilldownError(formatAdsErrorMessage('unavailable', undefined, 'facebook_ads'));
      }
    } finally {
      if (reqSeq === metaDrilldownSeqRef.current) {
        setMetaDrilldownLoading(false);
      }
    }
  }, [accountId, datePreset, isMetaConnected, metaAdSetFilterId, metaCampaignFilterId, platform]);

  useEffect(() => {
    metaDrilldownSeqRef.current += 1;
    setMetaAdSets(null);
    setMetaAds(null);
    setMetaDrilldownLoading(false);
    setMetaDrilldownError(null);
  }, [accountId, datePreset, isMetaConnected, metaAdSetFilterId, metaCampaignFilterId, workspaceId]);

  useEffect(() => {
    if (!activeMetaDrilldownTab) return;
    void loadMetaDrilldown(activeMetaDrilldownTab, false);
  }, [activeMetaDrilldownTab, loadMetaDrilldown, workspaceId]);

  const openMetaCampaignDrilldown = useCallback((camp: UnifiedAdCampaign) => {
    setPlatform('facebook_ads');
    setMetaCampaignFilterId(camp.id);
    setMetaCampaignFilterLabel(camp.name);
    setMetaAdSetFilterId(null);
    setMetaAdSetFilterLabel(null);
    setActiveSubView('meta_adsets');
  }, []);

  const openMetaAdSetAdsDrilldown = useCallback((adSet: MetaAdSetRow) => {
    setPlatform('facebook_ads');
    setMetaCampaignFilterId(adSet.campaignId);
    setMetaCampaignFilterLabel(adSet.campaignName ?? adSet.campaignId);
    setMetaAdSetFilterId(adSet.id);
    setMetaAdSetFilterLabel(adSet.name);
    setActiveSubView('meta_ads');
  }, []);

  const hasExactGoogleDailySplit = useMemo(() => {
    if (platform !== 'youtube_ads' || googleSubView === 'all') return false;
    const splitDaily = overview?.dailyByChannelType?.[googleSubView];
    return Array.isArray(splitDaily) && (splitDaily.length > 0 || (overview?.daily.length ?? 0) === 0);
  }, [googleSubView, overview?.daily.length, overview?.dailyByChannelType, platform]);

  const effectiveOverview = useMemo<AdsOverviewPayload | null>(() => {
    if (!overview) return null;
    if (platform !== 'youtube_ads' || googleSubView === 'all') return overview;
    const scopedCampaigns = overview.campaigns.filter((camp) => (
      googleSubView === 'youtube_video' ? isYouTubeVideoCampaign(camp) : !isYouTubeVideoCampaign(camp)
    ));
    const splitDaily = overview.dailyByChannelType?.[googleSubView];
    const useExactSplit = Array.isArray(splitDaily) && (splitDaily.length > 0 || overview.daily.length === 0);
    const spend = scopedCampaigns.reduce((s, c) => s + c.spend, 0);
    const impressions = scopedCampaigns.reduce((s, c) => s + c.impressions, 0);
    const clicks = scopedCampaigns.reduce((s, c) => s + c.clicks, 0);
    const ctr = impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0;
    const cpc = clicks > 0 ? Number((spend / clicks).toFixed(2)) : 0;
    const cpm = impressions > 0 ? Number(((spend / impressions) * 1000).toFixed(2)) : 0;
    return {
      ...overview,
      campaigns: scopedCampaigns,
      daily: useExactSplit ? splitDaily : overview.daily,
      blended: {
        ...overview.blended,
        spend,
        impressions,
        clicks,
        ctr,
        cpc,
        cpm,
      },
    };
  }, [googleSubView, overview, platform]);

  // Prune campaign selections against `effectiveOverview` so switching Google sub-view
  // never leaves hidden campaign IDs in bulk bars or the AI Drawer (closes F5).
  useEffect(() => {
    if (!effectiveOverview) return;
    const validIds = new Set(effectiveOverview.campaigns.map((c) => c.id));
    setSelectedCampaignIds((prev) => prev.filter((id) => validIds.has(id)));
    setDrawerCampaignIds((prev) => prev.filter((id) => validIds.has(id)));
  }, [effectiveOverview]);

  const runOptimizerPrompt = useCallback(async (prompt: string, campaignIdsOverride?: string[]): Promise<boolean> => {
    const adsApi = getAdsApi();
    const activeOverview = effectiveOverview ?? overview;
    if (!adsApi?.analyzeWithPrompt || !activeOverview || !canAnalyze) return false;
    const reqSeq = ++analysisSeqRef.current;
    const targetIds = campaignIdsOverride !== undefined ? campaignIdsOverride : drawerCampaignIds;
    setAnalyzingAi(true);
    setAnalysisError(null);
    try {
      const res = await adsApi.analyzeWithPrompt({
        prompt,
        selectedCampaignIds: targetIds,
        overview: activeOverview,
        config: optimizerConfig,
      });
      if (reqSeq !== analysisSeqRef.current) return false;
      if (!res.ok) {
        setAnalysisError(res.message);
        return false;
      }
      setAnalysisResult(res);
      return true;
    } catch {
      if (reqSeq === analysisSeqRef.current) {
        setAnalysisError('Không gọi được Trợ lý Tối ưu Quảng cáo. Thử lại sau.');
      }
      return false;
    } finally {
      if (reqSeq === analysisSeqRef.current) {
        setAnalyzingAi(false);
      }
    }
  }, [canAnalyze, drawerCampaignIds, effectiveOverview, optimizerConfig, overview]);

  const saveOptimizerLesson = useCallback(async (card: AdsDraftActionCard) => {
    const adsApi = getAdsApi();
    if (!adsApi?.saveOptimizerLesson || !canAnalyze) return;
    setSavingLessonId(card.id);
    setAnalysisError(null);
    try {
      const res = await adsApi.saveOptimizerLesson({
        title: card.title,
        summary: `Quan sát: ${card.observation} | Nguyên nhân: ${card.diagnosis} | Đề xuất: ${card.proposedChange}`,
        topicKey: `ads-lesson:${card.category}`,
        kind: card.category === 'tracking' ? 'pitfall' : 'lesson',
      });
      if (!res.ok) {
        setAnalysisError(res.message);
        return;
      }
      setSavedLessonIds((prev) => new Set(prev).add(card.id));
      setNotice('Đã lưu bài học tối ưu Ads vào Hộp duyệt tri thức (Zero-PII).');
    } catch {
      setAnalysisError('Không lưu được bài học tối ưu Ads. Thử lại sau.');
    } finally {
      setSavingLessonId(null);
    }
  }, [canAnalyze]);

  const canMutateByProvider = useMemo<Record<AdsProvider, boolean>>(() => {
    const fb = status?.providers.facebook_ads;
    const tt = status?.providers.tiktok_ads;
    // Fail-closed: only trust explicit backend canMutate === true (plus ads_management scope for Meta).
    // Budget & status changes on Google Ads remain locked (`false`); Phase 2 unlocks only campaign-level
    // exclusions & undo gated separately via `canMutateGoogleExclusions`.
    return {
      facebook_ads: Boolean(fb?.connected && fb.status === 'connected' && fb.canMutate === true && fb.scopes.includes('ads_management')),
      youtube_ads: false,
      tiktok_ads: Boolean(tt?.connected && tt.status === 'connected' && tt.canMutate === true),
    };
  }, [status]);

  const canMutateGoogleExclusions = useMemo(() => {
    const gg = status?.providers.youtube_ads;
    return Boolean(
      gg?.connected
      && gg.status === 'connected'
      && gg.canMutateExclusions === true
      && gg.scopes.includes('adwords'),
    );
  }, [status]);

  const makeClientIdempotencyKey = useCallback((): string => {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `ads-${crypto.randomUUID()}`;
      }
    } catch {
      // Fallback below
    }
    const rand = `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
    return `ads-${Date.now().toString(36)}-${rand}`.slice(0, 64);
  }, []);

  const openProposalExecuteModal = useCallback((proposal: AdsCampaignMutationProposal) => {
    if (!canManage) return;
    if (isGoogleAdsMutationLocked(proposal.provider)) {
      setError('Quyền chỉnh sửa trực tiếp Google & YouTube Ads đang tạm khóa an toàn (Pha 0 - Chỉ đọc) cho tới khi hoàn tất đo lường Conversion & Video v26.');
      return;
    }
    // Re-resolve campaign strictly from live overview by (provider, adAccountId, campaignId)
    // so Before->After display values and expected guards never trust unverified proposal fields.
    const liveCamp = overview?.campaigns.find(
      (c) => c.provider === proposal.provider && c.adAccountId === proposal.accountId && c.id === proposal.campaignId,
    );
    if (!liveCamp) {
      setError('Chiến dịch trong đề xuất không còn khớp với dữ liệu hiện tại. Hãy bấm Làm mới rồi thử lại.');
      return;
    }
    const configuredStatus = resolveConfiguredCampaignStatus(liveCamp.status);
    if (proposal.action !== 'update_daily_budget') {
      if (!configuredStatus) {
        setError(`Chiến dịch "${liveCamp.name}" đang ở trạng thái "${liveCamp.status}" nên chưa hỗ trợ bật/tắt trực tiếp.`);
        return;
      }
      if (
        (proposal.action === 'pause_campaign' && configuredStatus !== 'ACTIVE')
        || (proposal.action === 'enable_campaign' && configuredStatus !== 'PAUSED')
      ) {
        setError('Trạng thái chiến dịch đã thay đổi so với đề xuất. Hãy bấm Làm mới rồi kiểm tra lại.');
        return;
      }
    }
    const nativeCurrency = resolveAuthoritativeCampaignCurrency(liveCamp, allAccounts);
    if (proposal.action === 'update_daily_budget' && !nativeCurrency) {
      setError('Không xác định được tiền tệ gốc của tài khoản quảng cáo nên tạm khóa chỉnh ngân sách để tránh sai đơn vị.');
      return;
    }
    const suggestedDailyBudget =
      proposal.action === 'update_daily_budget' && liveCamp.dailyBudget && liveCamp.dailyBudget > 0 && nativeCurrency
        ? (typeof proposal.deltaPct === 'number' && Number.isFinite(proposal.deltaPct)
          ? quantizeAdsBudgetAmount(liveCamp.dailyBudget * (1 + proposal.deltaPct / 100), nativeCurrency)
          : (proposal.suggestedDailyBudget ?? null))
        : null;
    setError(null);
    setExecError(null);
    setExecDraft({
      provider: liveCamp.provider,
      accountId: liveCamp.adAccountId,
      campaignId: liveCamp.id,
      campaignName: liveCamp.name,
      action: proposal.action,
      currency: nativeCurrency,
      currentStatus: configuredStatus ?? 'ACTIVE',
      currentDailyBudget: liveCamp.dailyBudget,
      baseline24hBudget: compute24hBudgetBaseline(actionAudits, liveCamp.provider, liveCamp.adAccountId, liveCamp.id),
      suggestedDailyBudget,
      defaultReason: proposal.defaultReason,
      revertsAuditId: null,
      idempotencyKey: makeClientIdempotencyKey(),
      sourceLabel: 'Đề xuất AI',
      canMutateProvider: canMutateByProvider[liveCamp.provider],
    });
  }, [actionAudits, allAccounts, canManage, canMutateByProvider, makeClientIdempotencyKey, overview?.campaigns]);

  const openQuickCampaignExecuteModal = useCallback((camp: UnifiedAdCampaign, action: AdsCampaignMutationAction) => {
    if (!canManage) return;
    if (isGoogleAdsMutationLocked(camp.provider)) {
      setError('Quyền chỉnh sửa trực tiếp Google & YouTube Ads đang tạm khóa an toàn (Pha 0 - Chỉ đọc) cho tới khi hoàn tất đo lường Conversion & Video v26.');
      return;
    }
    const configuredStatus = resolveConfiguredCampaignStatus(camp.status);
    if (action !== 'update_daily_budget') {
      if (!configuredStatus) {
        setError(`Chiến dịch "${camp.name}" đang ở trạng thái "${camp.status}" nên chưa hỗ trợ bật/tắt trực tiếp.`);
        return;
      }
      if (
        (action === 'pause_campaign' && configuredStatus !== 'ACTIVE')
        || (action === 'enable_campaign' && configuredStatus !== 'PAUSED')
      ) {
        setError('Trạng thái chiến dịch không khớp với thao tác này. Hãy bấm Làm mới để đồng bộ trạng thái thật.');
        return;
      }
    }
    const nativeCurrency = resolveAuthoritativeCampaignCurrency(camp, allAccounts);
    if (action === 'update_daily_budget' && !nativeCurrency) {
      setError('Không xác định được tiền tệ gốc của tài khoản quảng cáo nên tạm khóa chỉnh ngân sách để tránh sai đơn vị.');
      return;
    }
    const defaultReason =
      action === 'pause_campaign'
        ? `Tạm dừng chiến dịch "${camp.name}" theo quyết định quản trị`
        : action === 'enable_campaign'
          ? `Bật lại chiến dịch "${camp.name}" theo quyết định quản trị`
          : `Điều chỉnh ngân sách ngày chiến dịch "${camp.name}"`;
    setError(null);
    setExecError(null);
    setExecDraft({
      provider: camp.provider,
      accountId: camp.adAccountId,
      campaignId: camp.id,
      campaignName: camp.name,
      action,
      currency: nativeCurrency,
      currentStatus: configuredStatus ?? 'ACTIVE',
      currentDailyBudget: camp.dailyBudget,
      baseline24hBudget: compute24hBudgetBaseline(actionAudits, camp.provider, camp.adAccountId, camp.id),
      suggestedDailyBudget: action === 'update_daily_budget' && camp.dailyBudget && camp.dailyBudget > 0 && nativeCurrency
        ? quantizeAdsBudgetAmount(camp.dailyBudget * 1.15, nativeCurrency)
        : null,
      defaultReason,
      revertsAuditId: null,
      idempotencyKey: makeClientIdempotencyKey(),
      sourceLabel: 'Thao tác nhanh',
      canMutateProvider: canMutateByProvider[camp.provider],
    });
  }, [actionAudits, allAccounts, canManage, canMutateByProvider, makeClientIdempotencyKey]);

  const openExcludeKeywordModal = useCallback((row: GoogleSearchTermRow) => {
    if (!canManage) return;
    if (row.channelType !== 'SEARCH') {
      setError('Chỉ chiến dịch Google Search mới hỗ trợ thêm từ khóa phủ định cấp chiến dịch.');
      return;
    }
    setError(null);
    setExecError(null);
    setExecDraft({
      provider: 'youtube_ads',
      accountId: row.adAccountId,
      campaignId: row.campaignId,
      campaignName: row.campaignName,
      action: 'add_campaign_negative_keyword',
      currency: reportingCurrency,
      currentStatus: 'ACTIVE',
      currentDailyBudget: null,
      baseline24hBudget: null,
      suggestedDailyBudget: null,
      keywordText: row.searchTerm,
      matchType: 'EXACT',
      defaultReason: `Loại trừ cụm tìm kiếm lãng phí "${row.searchTerm.slice(0, 60)}" trên chiến dịch Search "${row.campaignName.slice(0, 60)}"`,
      revertsAuditId: null,
      idempotencyKey: makeClientIdempotencyKey(),
      sourceLabel: 'Loại trừ cấp chiến dịch',
      canMutateProvider: canMutateGoogleExclusions,
    });
  }, [canManage, canMutateGoogleExclusions, makeClientIdempotencyKey, reportingCurrency]);

  const openExcludePlacementModal = useCallback((row: GooglePlacementRow) => {
    if (!canManage) return;
    if (row.channelType !== 'VIDEO') {
      setError('Chỉ chiến dịch YouTube Video mới hỗ trợ loại trừ vị trí cấp chiến dịch.');
      return;
    }
    if (
      row.placementType !== 'YOUTUBE_CHANNEL'
      && row.placementType !== 'YOUTUBE_VIDEO'
      && row.placementType !== 'MOBILE_APPLICATION'
    ) {
      setError('Chỉ hỗ trợ loại trừ Kênh YouTube, Video YouTube hoặc Ứng dụng di động ở cấp chiến dịch.');
      return;
    }
    setError(null);
    setExecError(null);
    setExecDraft({
      provider: 'youtube_ads',
      accountId: row.adAccountId,
      campaignId: row.campaignId,
      campaignName: row.campaignName,
      action: 'exclude_youtube_placement',
      currency: reportingCurrency,
      currentStatus: 'ACTIVE',
      currentDailyBudget: null,
      baseline24hBudget: null,
      suggestedDailyBudget: null,
      placement: row.placement,
      placementDisplayName: row.displayName,
      placementType: row.placementType,
      defaultReason: `Loại trừ vị trí YouTube/App "${row.displayName.slice(0, 60)}" khỏi chiến dịch Video "${row.campaignName.slice(0, 60)}"`,
      revertsAuditId: null,
      idempotencyKey: makeClientIdempotencyKey(),
      sourceLabel: 'Loại vị trí cấp chiến dịch',
      canMutateProvider: canMutateGoogleExclusions,
    });
  }, [canManage, canMutateGoogleExclusions, makeClientIdempotencyKey, reportingCurrency]);

  const openUndoAuditModal = useCallback((audit: AdsCampaignActionAuditEntry) => {
    if (!canManage || audit.status !== 'succeeded' || audit.revertsAuditId) return;
    const reverseAction: AdsCampaignMutationAction | null =
      audit.action === 'pause_campaign'
        ? 'enable_campaign'
        : audit.action === 'enable_campaign'
          ? 'pause_campaign'
          : audit.action === 'update_daily_budget'
            ? 'update_daily_budget'
            : audit.action === 'add_campaign_negative_keyword'
              ? 'remove_campaign_negative_keyword'
              : audit.action === 'exclude_youtube_placement'
                ? 'remove_youtube_placement_exclusion'
                : null;
    if (!reverseAction) return;
    if (isGoogleAdsMutationLocked(audit.provider, reverseAction)) {
      setError('Quyền chỉnh ngân sách và trạng thái Google & YouTube Ads đang tạm khóa an toàn.');
      return;
    }
    if (
      reverseAction === 'remove_campaign_negative_keyword'
      || reverseAction === 'remove_youtube_placement_exclusion'
    ) {
      const createdMs = Date.parse(audit.createdAt);
      if (!Number.isFinite(createdMs) || Date.now() - createdMs > 30 * 24 * 60 * 60_000) {
        setError('Lệnh loại trừ này đã vượt quá cửa sổ hoàn tác 30 ngày.');
        return;
      }
      const alreadyRevertedOrPending = actionAudits.some(
        (a) =>
          a.revertsAuditId === audit.id
          && (a.status === 'succeeded' || a.status === 'pending' || a.status === 'unknown'),
      );
      if (alreadyRevertedOrPending) {
        setError('Lệnh loại trừ này đã được hoàn tác hoặc đang chờ đối chiếu.');
        return;
      }
      const criterionResourceName = audit.newValue.criterionResourceName;
      if (!criterionResourceName) {
        setError('Thiếu mã định danh criterionResourceName trong nhật ký để hoàn tác an toàn.');
        return;
      }
      setError(null);
      setExecError(null);
      setExecDraft({
        provider: audit.provider,
        accountId: audit.accountId,
        campaignId: audit.campaignId,
        campaignName: audit.campaignName,
        action: reverseAction,
        currency: audit.currency ?? reportingCurrency,
        currentStatus: 'ACTIVE',
        currentDailyBudget: null,
        baseline24hBudget: null,
        suggestedDailyBudget: null,
        keywordText: audit.newValue.keywordText ?? undefined,
        matchType: audit.newValue.matchType ?? undefined,
        placement: audit.newValue.placement ?? undefined,
        placementType: audit.newValue.placementType ?? undefined,
        defaultReason: `Hoàn tác lệnh loại trừ trước (${audit.reason.slice(0, 120)})`,
        revertsAuditId: audit.id,
        idempotencyKey: makeClientIdempotencyKey(),
        sourceLabel: 'Hoàn tác 1 chạm',
        canMutateProvider: canMutateGoogleExclusions,
      });
      return;
    }
    const liveCamp = overview?.campaigns.find(
      (c) => c.provider === audit.provider && c.adAccountId === audit.accountId && c.id === audit.campaignId,
    );
    const liveConfiguredStatus = liveCamp ? resolveConfiguredCampaignStatus(liveCamp.status) : null;
    if (liveCamp && reverseAction !== 'update_daily_budget' && !liveConfiguredStatus) {
      setError(`Chiến dịch "${liveCamp.name}" đang ở trạng thái "${liveCamp.status}" nên không thể hoàn tác trạng thái lúc này.`);
      return;
    }
    const currentStatus: 'ACTIVE' | 'PAUSED' = liveConfiguredStatus
      ?? (audit.action === 'pause_campaign' ? 'PAUSED' : 'ACTIVE');
    if (
      (reverseAction === 'pause_campaign' && currentStatus !== 'ACTIVE')
      || (reverseAction === 'enable_campaign' && currentStatus !== 'PAUSED')
    ) {
      setError('Chiến dịch hiện đã quay về trạng thái ban đầu hoặc đã thay đổi trên nền tảng quảng cáo.');
      return;
    }
    const nativeCurrency = liveCamp
      ? (resolveAuthoritativeCampaignCurrency(liveCamp, allAccounts) ?? (audit.currency?.trim().toUpperCase() || null))
      : (audit.currency?.trim().toUpperCase() || null);
    const currentDailyBudget =
      typeof liveCamp?.dailyBudget === 'number' && liveCamp.dailyBudget > 0
        ? liveCamp.dailyBudget
        : (typeof audit.newValue.dailyBudget === 'number' ? audit.newValue.dailyBudget : null);
    const priorDailyBudget =
      typeof audit.previousValue.dailyBudget === 'number' && audit.previousValue.dailyBudget > 0
        ? audit.previousValue.dailyBudget
        : null;
    if (reverseAction === 'update_daily_budget' && (priorDailyBudget === null || !nativeCurrency)) {
      setError('Thiếu thông tin tiền tệ gốc hoặc ngân sách cũ nên không thể mở hoàn tác tự động.');
      return;
    }

    setError(null);
    setExecError(null);
    setExecDraft({
      provider: audit.provider,
      accountId: audit.accountId,
      campaignId: audit.campaignId,
      campaignName: liveCamp?.name ?? audit.campaignName,
      action: reverseAction,
      currency: nativeCurrency,
      currentStatus,
      currentDailyBudget,
      baseline24hBudget: compute24hBudgetBaseline(actionAudits, audit.provider, audit.accountId, audit.campaignId),
      suggestedDailyBudget: priorDailyBudget,
      defaultReason: `Hoàn tác thao tác trước (${audit.reason.slice(0, 120)})`,
      revertsAuditId: audit.id,
      idempotencyKey: makeClientIdempotencyKey(),
      sourceLabel: 'Hoàn tác 1 chạm',
      canMutateProvider: canMutateByProvider[audit.provider],
    });
  }, [actionAudits, allAccounts, canManage, canMutateByProvider, canMutateGoogleExclusions, makeClientIdempotencyKey, overview?.campaigns, reportingCurrency]);

  const handleConfirmCampaignExecute = useCallback(async (payload: MarketingAdsExecuteActionInput) => {
    const adsApi = getAdsApi();
    if (!adsApi?.executeCampaignAction || !canManage) {
      setExecError('Bản Desktop hiện tại chưa kích hoạt API áp dụng chiến dịch.');
      return;
    }
    if (isGoogleAdsMutationLocked(payload.provider, payload.action)) {
      setExecDraft(null);
      setExecError(null);
      setError('Quyền chỉnh ngân sách và trạng thái Google & YouTube Ads đang tạm khóa an toàn (chỉ mở lệnh loại trừ cấp chiến dịch).');
      return;
    }
    setExecSubmitting(true);
    setExecError(null);
    try {
      const res = await adsApi.executeCampaignAction(payload);
      if (!res.ok) {
        const disposition = classifyExecuteFailure(res, payload.provider);
        if (disposition.shouldCloseModal) {
          setExecDraft(null);
          setExecError(null);
          setError(disposition.message);
        } else {
          setExecError(disposition.message);
          if (disposition.shouldRotateKey) {
            setExecDraft((prev) => (prev ? { ...prev, idempotencyKey: makeClientIdempotencyKey() } : prev));
          }
        }
        if (disposition.shouldRefreshOverview) {
          void loadData(true, resolvePostExecuteRefreshOptions(disposition.shouldCloseModal, disposition.message));
        } else if (disposition.shouldRefreshAudits) {
          void refreshActionAudits();
        }
        return;
      }

      setActionAudits((prev) => [res.audit, ...prev.filter((a) => a.id !== res.audit.id)].slice(0, 25));
      const outcome = classifyExecuteSuccess(res, payload.provider, Boolean(payload.revertsAuditId));
      if (outcome.shouldCloseModal) {
        setExecDraft(null);
        setExecError(null);
        if (outcome.error) {
          setError(outcome.error);
        }
      } else {
        setExecError(outcome.error);
        if (outcome.shouldRotateKey) {
          setExecDraft((prev) => (prev ? { ...prev, idempotencyKey: makeClientIdempotencyKey() } : prev));
        }
      }
      if (outcome.notice) {
        setNotice(outcome.notice);
      }
      if (outcome.shouldRefreshOverview) {
        void loadData(true, resolvePostExecuteRefreshOptions(outcome.shouldCloseModal, outcome.error));
        if (activeGoogleTelemetryTab) {
          void loadGoogleDrilldown(activeGoogleTelemetryTab, false);
        }
      }
    } catch {
      // Transport exception is ambiguous: keep idempotencyKey and reload audits for reconciliation.
      setExecError(
        'Kết nối gián đoạn khi áp dụng thay đổi. Đã giữ nguyên khóa chống trùng lặp và tự tải lại nhật ký kiểm toán để bạn đối chiếu.',
      );
      void refreshActionAudits();
    } finally {
      setExecSubmitting(false);
    }
  }, [activeGoogleTelemetryTab, canManage, loadData, loadGoogleDrilldown, makeClientIdempotencyKey, refreshActionAudits]);

  const toggleCampaignSelected = useCallback((id: string) => {
    setSelectedCampaignIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }, []);

  const accountKpiSummary = useMemo(
    () => (effectiveOverview ? evaluateAccountKpiSummary(effectiveOverview, optimizerConfig) : null),
    [effectiveOverview, optimizerConfig],
  );
  const aiRecommendationCount = useMemo(
    () => (effectiveOverview ? diagnoseAdsSnapshot(effectiveOverview, [], optimizerConfig).draftActions.length : 0),
    [effectiveOverview, optimizerConfig],
  );

  // Campaign filtering, segmentation & sorting.
  const allCampaigns = useMemo(() => effectiveOverview?.campaigns ?? [], [effectiveOverview?.campaigns]);
  const spendingCampaignsCount = useMemo(
    () => allCampaigns.filter(isSpendingCampaign).length,
    [allCampaigns],
  );
  const activeCampaignsCount = useMemo(
    () => allCampaigns.filter((c) => c.effectiveStatus.toUpperCase() === 'ACTIVE').length,
    [allCampaigns],
  );

  const filteredCampaigns = useMemo(() => {
    const needle = campaignSearch.trim().toLowerCase();
    const list = allCampaigns.filter((camp) => {
      if (campaignSegment === 'spending' && !isSpendingCampaign(camp)) return false;
      if (campaignSegment === 'active' && camp.effectiveStatus.toUpperCase() !== 'ACTIVE') return false;
      const kpiStatus = accountKpiSummary?.evaluationsById[camp.id]?.status;
      if (healthFilter === 'kpi_not_met' && kpiStatus !== 'not_met') return false;
      if (healthFilter === 'kpi_good' && kpiStatus !== 'good') return false;
      if (healthFilter === 'kpi_insufficient' && kpiStatus !== 'insufficient_data') return false;
      if (healthFilter === 'high_cost' && camp.health !== 'high_cost') return false;
      if (healthFilter === 'high_frequency' && camp.health !== 'high_frequency') return false;
      if (healthFilter === 'unmapped' && (camp.provider !== 'facebook_ads' || camp.pageId !== null)) return false;
      if (needle) {
        const hay = `${camp.name} ${camp.adAccountName} ${camp.pageName ?? ''}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });

    const factor = sortDir === 'desc' ? -1 : 1;
    return [...list].sort((a, b) => {
      let aVal = 0;
      let bVal = 0;
      switch (sortKey) {
        case 'spend':
          aVal = a.spend;
          bVal = b.spend;
          break;
        case 'messaging':
          aVal = a.provider === 'facebook_ads' ? a.messagingConversations : a.clicks;
          bVal = b.provider === 'facebook_ads' ? b.messagingConversations : b.clicks;
          break;
        case 'costPerMsg':
          aVal = a.provider === 'facebook_ads'
            ? (a.costPerMessagingConversation ?? (sortDir === 'desc' ? -1 : Number.MAX_SAFE_INTEGER))
            : (a.cpc > 0 ? a.cpc : (sortDir === 'desc' ? -1 : Number.MAX_SAFE_INTEGER));
          bVal = b.provider === 'facebook_ads'
            ? (b.costPerMessagingConversation ?? (sortDir === 'desc' ? -1 : Number.MAX_SAFE_INTEGER))
            : (b.cpc > 0 ? b.cpc : (sortDir === 'desc' ? -1 : Number.MAX_SAFE_INTEGER));
          break;
        case 'ctr':
          aVal = a.ctr;
          bVal = b.ctr;
          break;
        case 'frequency':
          aVal = a.frequency;
          bVal = b.frequency;
          break;
      }
      if (aVal !== bVal) return (aVal - bVal) * factor;
      return a.name.localeCompare(b.name, 'vi');
    });
  }, [accountKpiSummary, allCampaigns, campaignSearch, campaignSegment, healthFilter, sortDir, sortKey]);

  const totalCampaignPages = Math.max(1, Math.ceil(filteredCampaigns.length / CAMPAIGN_PAGE_SIZE));
  const safeCampaignPage = Math.min(campaignPage, totalCampaignPages);
  const pagedCampaigns = useMemo(() => {
    const start = (safeCampaignPage - 1) * CAMPAIGN_PAGE_SIZE;
    return filteredCampaigns.slice(start, start + CAMPAIGN_PAGE_SIZE);
  }, [filteredCampaigns, safeCampaignPage]);

  const campaignTotals = useMemo(() => {
    const spend = filteredCampaigns.reduce((s, c) => s + c.spend, 0);
    const impressions = filteredCampaigns.reduce((s, c) => s + c.impressions, 0);
    const clicks = filteredCampaigns.reduce((s, c) => s + c.clicks, 0);
    const messaging = filteredCampaigns.reduce((s, c) => s + c.messagingConversations, 0);
    const costPerMsg = messaging > 0 ? spend / messaging : null;
    const avgCpc = clicks > 0 ? spend / clicks : null;
    const ctr = impressions > 0 ? (clicks / impressions) * 100 : 0;
    const freqList = filteredCampaigns.filter((c) => c.frequency > 0);
    const avgFreq = freqList.length > 0 ? freqList.reduce((s, c) => s + c.frequency, 0) / freqList.length : 0;
    return { spend, impressions, clicks, avgCpc, messaging, costPerMsg, ctr, avgFreq };
  }, [filteredCampaigns]);

  const toggleSort = useCallback((key: CampaignSortKey) => {
    setCampaignPage(1);
    if (sortKey === key) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir('desc');
    }
  }, [sortKey]);

  const filteredModalAccounts = useMemo(() => {
    const needle = modalSearch.trim().toLowerCase();
    return draftAccounts.filter((acc) => {
      if (modalFilter === 'enabled' && !acc.enabled) return false;
      if (modalFilter === 'active' && acc.accountStatus !== 1) return false;
      if (needle) {
        const hay = `${acc.name} ${acc.id} ${acc.accountId} ${acc.businessName ?? ''}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [draftAccounts, modalFilter, modalSearch]);

  const hasNonDefaultFilters =
    platform !== 'all'
    || googleSubView !== 'all'
    || datePreset !== 'last_7d'
    || accountId !== 'all'
    || pageId !== 'all'
    || campaignSegment !== 'spending'
    || healthFilter !== 'all'
    || campaignSearch.trim() !== '';

  const isFuturePlatformSelected =
    (platform === 'youtube_ads' && !status?.providers.youtube_ads?.connected)
    || (platform === 'tiktok_ads' && !status?.providers.tiktok_ads?.connected);
  const showFutureBlueprint = isFuturePlatformSelected && activeSubView !== 'goals';
  const connectedChannelsCount =
    (isMetaConnected ? 1 : 0)
    + (status?.providers.youtube_ads?.connected ? 1 : 0)
    + (status?.providers.tiktok_ads?.connected ? 1 : 0);

  const targetCirPct = Math.max(1, Math.min(80, optimizerConfig.economics.targetMarketingCostPct || 15));
  const showPageColumn = platform === 'all' || platform === 'facebook_ads';
  const isNonMetaPlatform = platform === 'youtube_ads' || platform === 'tiktok_ads';
  const effectiveHeadingSubView: AdsSubView =
    isFuturePlatformSelected && resolveGoogleTelemetryTab(activeSubView) ? 'ai_home' : activeSubView;
  const hubHeadingTitle = resolveAdsHubHeadingTitle(platform, googleSubView, effectiveHeadingSubView);

  const selectPlatform = useCallback((next: AdsProvider | 'all') => {
    if (next !== platform) {
      invalidateInlineAnalysis();
      setAccountId('all');
      setGoogleSubView('all');
      if (next !== 'youtube_ads') {
        drilldownSeqRef.current += 1;
        setDrilldownLoading(false);
        setDrilldownError(null);
        setActiveSubView((prev) => (resolveGoogleTelemetryTab(prev) ? 'ai_home' : prev));
      }
      if (next !== 'facebook_ads') {
        metaDrilldownSeqRef.current += 1;
        setMetaDrilldownLoading(false);
        setMetaDrilldownError(null);
        setMetaCampaignFilterId(null);
        setMetaCampaignFilterLabel(null);
        setMetaAdSetFilterId(null);
        setMetaAdSetFilterLabel(null);
        setActiveSubView((prev) => (resolveMetaDrilldownTab(prev) ? 'ai_home' : prev));
      }
      if (next !== 'facebook_ads' && next !== 'all' && healthFilter === 'unmapped') {
        setHealthFilter('all');
      }
    }
    setPlatform(next);
    setCampaignPage(1);
    if (next !== 'facebook_ads') {
      setPageId('all');
    }
  }, [healthFilter, invalidateInlineAnalysis, platform]);

  const handleTogglePageFilterRow = useCallback((targetPageId: string) => {
    const nextPage = pageId === targetPageId ? 'all' : targetPageId;
    invalidateInlineAnalysis();
    if (nextPage !== 'all' && platform !== 'facebook_ads') {
      setPlatform('facebook_ads');
      setAccountId('all');
    }
    setPageId(nextPage);
    setCampaignPage(1);
  }, [invalidateInlineAnalysis, pageId, platform]);

  return (
    <section className="v2-ads" aria-labelledby="v2-ads-title">
      {/* Row 1: Compact Single-Line Command Header + Primary 1-Click AI Trigger */}
      <header className="v2-ads__command-bar">
        <div className="v2-ads__command-left">
          <div className="v2-ads__title-row">
            <h2 id="v2-ads-title" className="v2-ads__title">{hubHeadingTitle}</h2>
            <span
              className="v2-ads__meta-chip"
              title={platform === 'youtube_ads' && !canMutateByProvider.youtube_ads
                ? (canMutateGoogleExclusions
                  ? 'Google & YouTube Ads cho phép loại trừ từ khóa/vị trí cấp chiến dịch có hoàn tác 1 chạm (ngân sách và bật/tắt chiến dịch vẫn khóa an toàn)'
                  : 'Google & YouTube Ads đang chạy chế độ Chỉ đọc an toàn (chưa mở công tắc loại trừ cấp chiến dịch)')
                : canManage
                  ? 'AI đề xuất tối ưu, chỉ áp dụng thật sau khi bạn bấm xác nhận (+30% tối đa/24h, không bao giờ xóa chiến dịch)'
                  : 'Vai trò hiện tại chỉ được xem số liệu quảng cáo'}
            >
              <StatusIcon className="v2-ads__chip-icon" />
              {platform === 'youtube_ads' && !canMutateByProvider.youtube_ads
                ? (canMutateGoogleExclusions
                  ? 'Google Ads · Loại trừ cấp CD'
                  : 'Google Ads · Chỉ đọc')
                : canManage
                  ? 'AI đề xuất · Duyệt 1 chạm (+30%)'
                  : 'Chỉ xem'}
            </span>
            {fxBadge && (
              <span className="v2-ads__meta-chip v2-ads__meta-chip--info" title="Tỷ giá quy đổi tài khoản ngoại tệ sang VND">
                <CostIcon className="v2-ads__chip-icon" />
                {fxBadge}
              </span>
            )}
          </div>
        </div>

        <div className="v2-ads__header-actions">
          {overview?.syncedAt && (
            <span className="v2-ads__sync-meta">
              {overview.offlineFallback
                ? `Ngoại tuyến · dữ liệu ${new Date(overview.syncedAt).toLocaleString('vi-VN', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`
                : `Cập nhật ${formatClock(overview.syncedAt)}${overview.cached ? ' (cache)' : ''}`}
            </span>
          )}
          <button
            type="button"
            className="v2-button v2-button--ghost v2-ads__btn"
            disabled={loading || refreshing}
            onClick={() => {
              void loadData(true);
              if (activeGoogleTelemetryTab) {
                void loadGoogleDrilldown(activeGoogleTelemetryTab, true);
              }
            }}
          >
            <RefreshIcon className={`v2-ads__btn-icon${refreshing ? ' is-spinning' : ''}`} />
            {refreshing ? 'Đang tải...' : 'Làm mới'}
          </button>
          {canManage && (
            connectedChannelsCount > 0 ? (
              <button
                ref={modalTriggerRef}
                type="button"
                className="v2-button v2-button--ghost v2-ads__btn"
                onClick={() => openManageModal()}
              >
                <SettingsIcon className="v2-ads__btn-icon" />
                Kênh &amp; TKQC ({enabledAccounts.length}/{allAccounts.length})
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="v2-button v2-button--primary v2-ads__btn"
                  disabled={connectingProvider === 'facebook_ads'}
                  onClick={() => { void connectProviderAds('facebook_ads'); }}
                >
                  <SetupIcon className="v2-ads__btn-icon" />
                  {connectingProvider === 'facebook_ads' ? 'Đang chờ trình duyệt...' : 'Kết nối Facebook Ads'}
                </button>
                <button
                  ref={modalTriggerRef}
                  type="button"
                  className="v2-button v2-button--ghost v2-ads__btn"
                  onClick={() => openManageModal()}
                >
                  <SettingsIcon className="v2-ads__btn-icon" />
                  Kênh &amp; TKQC
                </button>
              </>
            )
          )}
          {canAnalyze && overview && !showFutureBlueprint && (
            <button
              type="button"
              className="v2-button v2-button--primary v2-ads__btn"
              disabled={analyzingAi}
              onClick={() => openOptimizerFor([])}
            >
              <SparkIcon className="v2-ads__btn-icon" />
              {analyzingAi ? 'AI đang phân tích...' : 'Phân tích AI'}
            </button>
          )}
        </div>
      </header>

      {/* Row 2A: Multi-Channel Switcher Bar */}
      <div className="v2-ads__channel-bar">
        <div
          className="v2-ads__channel-pills"
          role="tablist"
          aria-label="Kênh quảng cáo đa nền tảng"
          onKeyDown={(e) => {
            const order: Array<AdsProvider | 'all'> = ['all', 'facebook_ads', 'youtube_ads', 'tiktok_ads'];
            const idx = order.indexOf(platform);
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              const next = e.key === 'ArrowRight'
                ? order[(idx + 1) % order.length]
                : order[(idx - 1 + order.length) % order.length];
              selectPlatform(next);
              document.getElementById(`v2-ads-chtab-${next}`)?.focus();
            }
          }}
        >
          {CHANNEL_TABS.map((item) => {
            const active = platform === item.id;
            const isConnected =
              item.id === 'all'
                ? connectedChannelsCount > 0
                : item.id === 'facebook_ads'
                  ? isMetaConnected
                  : Boolean(status?.providers[item.id]?.connected);
            const providerCount =
              item.id === 'all'
                ? `${connectedChannelsCount}/3 kênh`
                : item.id === 'facebook_ads' && isMetaConnected
                  ? `${enabledAccounts.length} TKQC`
                  : item.id === 'facebook_ads'
                    ? 'Chưa nối'
                    : isConnected
                      ? `${status?.providers[item.id]?.adAccounts.filter((a) => a.enabled).length ?? 0} TKQC`
                      : 'Chưa nối';

            return (
              <button
                key={item.id}
                id={`v2-ads-chtab-${item.id}`}
                type="button"
                role="tab"
                tabIndex={active ? 0 : -1}
                aria-selected={active}
                className={`v2-ads__channel-pill${active ? ' is-active' : ''}${isConnected ? ' is-connected' : ' is-standby'}`}
                onClick={() => selectPlatform(item.id)}
              >
                {item.id !== 'all' && (
                  <span
                    className={`v2-ads__status-dot ${isConnected ? 'is-connected' : 'is-standby'}`}
                    aria-hidden="true"
                  />
                )}
                <span>{item.label}</span>
                <span className="v2-ads__channel-meta">{providerCount}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Row 2B: Data & AI Sub-Views + Contextual Filters (Page shown strictly on Facebook Ads) */}
      <div className="v2-ads__filter-bar">
        <div
          className="v2-project-tabs v2-ads__subview-tabs"
          role="tablist"
          aria-label="Góc nhìn Quảng cáo Ads"
          onKeyDown={(e) => {
            const order: AdsSubView[] =
              platform === 'youtube_ads' && isGoogleConnected
                ? ['ai_home', 'campaigns', 'google_search_terms', 'google_keywords', 'youtube_placements', 'google_paid_organic', 'goals']
                : platform === 'facebook_ads' && isMetaConnected
                  ? ['ai_home', 'campaigns', 'meta_adsets', 'meta_ads', 'goals']
                  : ['ai_home', 'campaigns', 'goals'];
            const idx = order.indexOf(activeSubView);
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              const next = e.key === 'ArrowRight'
                ? order[(idx + 1) % order.length]
                : order[(idx - 1 + order.length) % order.length];
              setActiveSubView(next);
              document.getElementById(`v2-ads-subtab-${next}`)?.focus();
            }
          }}
        >
          <button
            id="v2-ads-subtab-ai_home"
            type="button"
            role="tab"
            tabIndex={activeSubView === 'ai_home' ? 0 : -1}
            aria-selected={activeSubView === 'ai_home'}
            aria-controls={!(loading && !overview) && !showFutureBlueprint && activeSubView === 'ai_home' ? 'v2-ads-subpanel-ai_home' : undefined}
            className={`v2-tab${activeSubView === 'ai_home' ? ' is-active' : ''}`}
            onClick={() => setActiveSubView('ai_home')}
          >
            <SparkIcon className="v2-ads__btn-icon" />
            <span>Tổng quan &amp; AI</span>
            {!showFutureBlueprint && aiRecommendationCount > 0 && (
              <span className="v2-ads__badge-count">{aiRecommendationCount}</span>
            )}
          </button>
          <button
            id="v2-ads-subtab-campaigns"
            type="button"
            role="tab"
            tabIndex={activeSubView === 'campaigns' ? 0 : -1}
            aria-selected={activeSubView === 'campaigns'}
            aria-controls={!(loading && !overview) && !showFutureBlueprint && activeSubView === 'campaigns' ? 'v2-ads-subpanel-campaigns' : undefined}
            className={`v2-tab${activeSubView === 'campaigns' ? ' is-active' : ''}`}
            onClick={() => setActiveSubView('campaigns')}
          >
            <TrendUpIcon className="v2-ads__btn-icon" />
            <span>
              {platform === 'facebook_ads'
                ? `Chiến dịch & Page${spendingCampaignsCount > 0 ? ` (${spendingCampaignsCount})` : ''}`
                : `Chiến dịch & Chi tiết${spendingCampaignsCount > 0 ? ` (${spendingCampaignsCount})` : ''}`}
            </span>
          </button>
          {platform === 'facebook_ads' && isMetaConnected && (
            <>
              <button
                id="v2-ads-subtab-meta_adsets"
                type="button"
                role="tab"
                tabIndex={activeSubView === 'meta_adsets' ? 0 : -1}
                aria-selected={activeSubView === 'meta_adsets'}
                aria-controls={activeSubView === 'meta_adsets' ? 'v2-ads-subpanel-meta_adsets' : undefined}
                className={`v2-tab${activeSubView === 'meta_adsets' ? ' is-active' : ''}`}
                onClick={() => setActiveSubView('meta_adsets')}
              >
                <StatusIcon className="v2-ads__btn-icon" />
                <span>Nhóm quảng cáo</span>
                {(metaAdSets?.summary.totalCount ?? 0) > 0 && (
                  <span className="v2-ads__badge-count">{metaAdSets!.summary.totalCount}</span>
                )}
              </button>
              <button
                id="v2-ads-subtab-meta_ads"
                type="button"
                role="tab"
                tabIndex={activeSubView === 'meta_ads' ? 0 : -1}
                aria-selected={activeSubView === 'meta_ads'}
                aria-controls={activeSubView === 'meta_ads' ? 'v2-ads-subpanel-meta_ads' : undefined}
                className={`v2-tab${activeSubView === 'meta_ads' ? ' is-active' : ''}`}
                onClick={() => setActiveSubView('meta_ads')}
              >
                <ResearchIcon className="v2-ads__btn-icon" />
                <span>Mẫu &amp; Creative</span>
                {(metaAds?.summary.totalCount ?? 0) > 0 && (
                  <span className="v2-ads__badge-count">{metaAds!.summary.totalCount}</span>
                )}
              </button>
            </>
          )}
          {platform === 'youtube_ads' && isGoogleConnected && (
            <>
              <button
                id="v2-ads-subtab-google_search_terms"
                type="button"
                role="tab"
                tabIndex={activeSubView === 'google_search_terms' ? 0 : -1}
                aria-selected={activeSubView === 'google_search_terms'}
                aria-controls={activeSubView === 'google_search_terms' ? 'v2-ads-subpanel-google_search_terms' : undefined}
                className={`v2-tab${activeSubView === 'google_search_terms' ? ' is-active' : ''}`}
                onClick={() => setActiveSubView('google_search_terms')}
              >
                <ResearchIcon className="v2-ads__btn-icon" />
                <span>Cụm tìm kiếm</span>
                {(googleSearchTerms?.summary.negativeIntentTermsCount ?? 0) > 0 && (
                  <span className="v2-ads__badge-count">{googleSearchTerms!.summary.negativeIntentTermsCount}</span>
                )}
              </button>
              <button
                id="v2-ads-subtab-google_keywords"
                type="button"
                role="tab"
                tabIndex={activeSubView === 'google_keywords' ? 0 : -1}
                aria-selected={activeSubView === 'google_keywords'}
                aria-controls={activeSubView === 'google_keywords' ? 'v2-ads-subpanel-google_keywords' : undefined}
                className={`v2-tab${activeSubView === 'google_keywords' ? ' is-active' : ''}`}
                onClick={() => setActiveSubView('google_keywords')}
              >
                <StatusIcon className="v2-ads__btn-icon" />
                <span>Điểm chất lượng</span>
                {(googleKeywords?.summary.lowQualityScoreCount ?? 0) > 0 && (
                  <span className="v2-ads__badge-count">{googleKeywords!.summary.lowQualityScoreCount}</span>
                )}
              </button>
              <button
                id="v2-ads-subtab-youtube_placements"
                type="button"
                role="tab"
                tabIndex={activeSubView === 'youtube_placements' ? 0 : -1}
                aria-selected={activeSubView === 'youtube_placements'}
                aria-controls={activeSubView === 'youtube_placements' ? 'v2-ads-subpanel-youtube_placements' : undefined}
                className={`v2-tab${activeSubView === 'youtube_placements' ? ' is-active' : ''}`}
                onClick={() => setActiveSubView('youtube_placements')}
              >
                <TrendUpIcon className="v2-ads__btn-icon" />
                <span>Vị trí YouTube</span>
                {(googlePlacements?.summary.riskyPlacementsCount ?? 0) > 0 && (
                  <span className="v2-ads__badge-count">{googlePlacements!.summary.riskyPlacementsCount}</span>
                )}
              </button>
              <button
                id="v2-ads-subtab-google_paid_organic"
                type="button"
                role="tab"
                tabIndex={activeSubView === 'google_paid_organic' ? 0 : -1}
                aria-selected={activeSubView === 'google_paid_organic'}
                aria-controls={activeSubView === 'google_paid_organic' ? 'v2-ads-subpanel-google_paid_organic' : undefined}
                className={`v2-tab${activeSubView === 'google_paid_organic' ? ' is-active' : ''}`}
                onClick={() => setActiveSubView('google_paid_organic')}
              >
                <SparkIcon className="v2-ads__btn-icon" />
                <span>Paid x SEO</span>
                {(googlePaidOrganic?.summary.paidConvertingNoOrganicCount ?? 0) > 0 && (
                  <span className="v2-ads__badge-count">{googlePaidOrganic!.summary.paidConvertingNoOrganicCount}</span>
                )}
              </button>
            </>
          )}
          <button
            id="v2-ads-subtab-goals"
            type="button"
            role="tab"
            tabIndex={activeSubView === 'goals' ? 0 : -1}
            aria-selected={activeSubView === 'goals'}
            aria-controls={!(loading && !overview) && activeSubView === 'goals' ? 'v2-ads-subpanel-goals' : undefined}
            className={`v2-tab${activeSubView === 'goals' ? ' is-active' : ''}`}
            onClick={() => setActiveSubView('goals')}
          >
            <CostIcon className="v2-ads__btn-icon" />
            <span>Mục tiêu {targetCirPct}% &amp; Lịch</span>
            {(watchSnapshot?.activeAlertCount ?? 0) > 0 && (
              <span className="v2-ads__badge-count">{watchSnapshot!.activeAlertCount}</span>
            )}
          </button>
        </div>

        <div className="v2-ads__filter-selects">
          <label htmlFor="v2-ads-date">
            <span>Thời gian</span>
            <select
              id="v2-ads-date"
              value={datePreset}
              onChange={(e) => {
                invalidateInlineAnalysis();
                setDatePreset(e.currentTarget.value as AdsDatePreset);
                setCampaignPage(1);
              }}
            >
              {ADS_DATE_PRESETS.map((preset) => (
                <option key={preset} value={preset}>{ADS_DATE_PRESET_LABELS[preset]}</option>
              ))}
            </select>
          </label>

          <label htmlFor="v2-ads-account">
            <span>Tài khoản</span>
            <select
              id="v2-ads-account"
              value={accountId}
              onChange={(e) => {
                invalidateInlineAnalysis();
                setAccountId(e.currentTarget.value);
                setCampaignPage(1);
              }}
            >
              <option value="all">Tất cả TKQC</option>
              {accountOptions.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.name} ({acc.currency})
                </option>
              ))}
            </select>
          </label>

          {platform === 'facebook_ads' && isMetaConnected && (
            <>
              <button
                id="v2-ads-subtab-meta_adsets"
                type="button"
                role="tab"
                tabIndex={activeSubView === 'meta_adsets' ? 0 : -1}
                aria-selected={activeSubView === 'meta_adsets'}
                aria-controls={activeSubView === 'meta_adsets' ? 'v2-ads-subpanel-meta_adsets' : undefined}
                className={`v2-tab${activeSubView === 'meta_adsets' ? ' is-active' : ''}`}
                onClick={() => setActiveSubView('meta_adsets')}
              >
                <StatusIcon className="v2-ads__btn-icon" />
                <span>Nhóm quảng cáo</span>
                {(metaAdSets?.summary.totalCount ?? 0) > 0 && (
                  <span className="v2-ads__badge-count">{metaAdSets!.summary.totalCount}</span>
                )}
              </button>
              <button
                id="v2-ads-subtab-meta_ads"
                type="button"
                role="tab"
                tabIndex={activeSubView === 'meta_ads' ? 0 : -1}
                aria-selected={activeSubView === 'meta_ads'}
                aria-controls={activeSubView === 'meta_ads' ? 'v2-ads-subpanel-meta_ads' : undefined}
                className={`v2-tab${activeSubView === 'meta_ads' ? ' is-active' : ''}`}
                onClick={() => setActiveSubView('meta_ads')}
              >
                <ResearchIcon className="v2-ads__btn-icon" />
                <span>Mẫu &amp; Creative</span>
                {(metaAds?.summary.totalCount ?? 0) > 0 && (
                  <span className="v2-ads__badge-count">{metaAds!.summary.totalCount}</span>
                )}
              </button>
            </>
          )}
          {platform === 'youtube_ads' && isGoogleConnected && (
            <label htmlFor="v2-ads-google-subview">
              <span>Loại Google</span>
              <select
                id="v2-ads-google-subview"
                value={googleSubView}
                onChange={(e) => {
                  invalidateInlineAnalysis();
                  setGoogleSubView(e.currentTarget.value as GoogleAdsSubView);
                  setSelectedCampaignIds([]);
                  setDrawerCampaignIds([]);
                  setCampaignPage(1);
                }}
              >
                <option value="all">Tất cả Google ({googleSubCounts.total})</option>
                <option value="search_pmax">Google Search &amp; PMax ({googleSubCounts.searchPmax})</option>
                <option value="youtube_video">YouTube Video ({googleSubCounts.video})</option>
              </select>
            </label>
          )}

          {platform === 'facebook_ads' && (
            <label htmlFor="v2-ads-page">
              <span>Page</span>
              <select
                id="v2-ads-page"
                value={pageId}
                onChange={(e) => {
                  invalidateInlineAnalysis();
                  setPageId(e.currentTarget.value);
                  setCampaignPage(1);
                }}
              >
                <option value="all">Tất cả Page</option>
                {pageOptions.map((p) => (
                  <option key={p.pageId} value={p.pageId}>{p.pageName}</option>
                ))}
              </select>
            </label>
          )}

          {hasNonDefaultFilters && (
            <button type="button" className="v2-button v2-button--ghost v2-ads__reset-btn" onClick={resetAllFilters}>
              Xóa lọc
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="cmr-alert cmr-alert--error v2-ads__banner" role="alert">
          <span>{error}</span>
          <button type="button" className="v2-ads__banner-close" aria-label="Đóng thông báo lỗi" onClick={() => setError(null)}>
            <CloseIcon className="v2-ads__btn-icon" />
          </button>
        </div>
      )}

      {notice && (
        <div className="cmr-alert cmr-alert--success v2-ads__banner" role="status">
          <span>{notice}</span>
          <button type="button" className="v2-ads__banner-close" aria-label="Đóng thông báo" onClick={() => setNotice(null)}>
            <CloseIcon className="v2-ads__btn-icon" />
          </button>
        </div>
      )}

      {loading && !overview ? (
        <div className="v2-ads__skeleton" role="status" aria-busy="true">
          <div className="v2-ads__skeleton-strip" />
          <div className="v2-ads__skeleton-grid">
            <div className="v2-ads__skeleton-box" />
            <div className="v2-ads__skeleton-box" />
          </div>
          <div className="v2-ads__skeleton-table" />
          <span className="v2-ads__sr-status">Đang tải số liệu Quảng cáo...</span>
        </div>
      ) : showFutureBlueprint ? (
        <section
          className="v2-ads__panel v2-ads__channel-blueprint"
          aria-label={platform === 'youtube_ads' ? 'Cấu trúc Google & YouTube Ads' : 'Cấu trúc TikTok Ads'}
        >
          <div className="v2-ads__future-head">
            <TrendUpIcon className="v2-ads__future-icon" />
            <div>
              <div className="v2-ads__title-row">
                <h3>{platform === 'youtube_ads' ? 'Google & YouTube Ads' : 'TikTok Ads'} · Đồng bộ báo cáo &amp; duyệt chỉnh an toàn</h3>
                <span className="v2-ads__meta-chip">
                  <StatusIcon className="v2-ads__chip-icon" />
                  Đa kênh mốc MKT {targetCirPct}%
                </span>
              </div>
              <p>
                {platform === 'youtube_ads'
                  ? 'Áp dụng chung mốc chi phí Marketing % và nạp sẵn Skill AI ghim SHA-256 riêng cho Google Search, Performance Max và YouTube Ads. Pha 0 chạy ở chế độ chỉ đọc an toàn (AI chỉ chẩn đoán và đề xuất bản nháp, tạm khóa chỉnh trực tiếp chiến dịch cho tới khi hoàn tất đo lường Conversion & Video v26).'
                  : 'Áp dụng chung mốc chi phí Marketing % và nạp sẵn Skill AI ghim SHA-256 riêng cho video ngắn, Hook 3s và Spark Ads trên TikTok. AI chỉ đề xuất phương án tối ưu; mọi thay đổi ngân sách (+30% tối đa/24h) hoặc bật/tắt chiến dịch chỉ thực thi sau khi bạn bấm xác nhận trước/sau (tuyệt đối không xóa chiến dịch).'}
              </p>
            </div>
          </div>

          <div className="v2-ads__blueprint-grid">
            <article className="v2-ads__blueprint-card">
              <span className="v2-ads__kpi-label">1. Xương sống KPI chung (đồng bộ CRM)</span>
              <ul>
                <li>Tổng chi tiêu quy đổi VND và tỷ trọng ngân sách đa kênh</li>
                <li>SĐT / Form / Cuộc gọi đối soát từ CRM (không đếm trùng nền tảng)</li>
                <li>Giá / SĐT đối chiếu Trần MKT {targetCirPct}% và Doanh số cần đạt</li>
              </ul>
            </article>
            <article className="v2-ads__blueprint-card">
              <span className="v2-ads__kpi-label">
                2. Chỉ số đặc thù {platform === 'youtube_ads' ? 'Google & YouTube' : 'TikTok Ads'}
              </span>
              {platform === 'youtube_ads' ? (() => {
                const googleSkill = optimizerSkills.find((s) => s.id === 'google-youtube-ads-audit');
                return (
                  <ul>
                    <li>Clicks, CPC, Search Impression Share và tỷ lệ xem YouTube (CPV)</li>
                    <li>Đối soát theo Landing Page, UTM và Hotline thay cho Facebook Page</li>
                    <li>
                      {googleSkill
                        ? `Skill AI đã nạp (${googleSkill.id} v${googleSkill.version}, SHA-256 ${googleSkill.sha256Short}, Chỉ đọc): lọc Search Terms lãng phí, từ khóa phủ định, PMax Asset và YouTube Hook.`
                        : 'Skill AI chỉ đọc: lọc Search Terms lãng phí, từ khóa phủ định và PMax Asset.'}
                    </li>
                    <li>
                      Chế độ an toàn (Pha 0): kết nối Google Ads API v26 chỉ đọc báo cáo GAQL SELECT, tạm khóa chỉnh trực tiếp chiến dịch để tránh cắt nhầm trước khi có dữ liệu Conversion &amp; Video v26, token mã hóa AES-256-GCM trên máy chủ.
                    </li>
                  </ul>
                );
              })() : (() => {
                const tiktokSkill = optimizerSkills.find((s) => s.id === 'tiktok-ads-audit');
                return (
                  <ul>
                    <li>3s Hook Rate, Hold Rate, CPM và cảnh báo mỏi video sau 3 đến 7 ngày</li>
                    <li>Đối soát theo Lead Form TikTok, UTM và đơn thực từ Pancake POS</li>
                    <li>
                      {tiktokSkill
                        ? `Skill AI đã nạp (${tiktokSkill.id} v${tiktokSkill.version}, SHA-256 ${tiktokSkill.sha256Short}, Chỉ đọc): phát hiện creative tụt hook 3s sớm, Spark Ads và chất lượng Lead Form.`
                        : 'Skill AI chỉ đọc: phát hiện creative tụt hook sớm và gợi ý 3 hook mở đầu mới.'}
                    </li>
                    <li>
                      Chế độ an toàn: kết nối TikTok Marketing API v1.3, đọc báo cáo và hỗ trợ duyệt chỉnh chiến dịch 1 chạm (+30% tối đa/24h, tuyệt đối không xóa) khi ứng dụng được cấp quyền, token mã hóa AES-256-GCM trên máy chủ.
                    </li>
                  </ul>
                );
              })()}
            </article>
          </div>

          <div className="v2-ads__header-actions">
            {canManage && (platform === 'youtube_ads' || platform === 'tiktok_ads') && (
              <button
                type="button"
                className="v2-button v2-button--primary v2-ads__btn"
                disabled={connectingProvider === platform}
                onClick={() => { void connectProviderAds(platform); }}
              >
                <SetupIcon className="v2-ads__btn-icon" />
                {connectingProvider === platform
                  ? 'Đang chờ trình duyệt...'
                  : `Kết nối ${PROVIDER_DISPLAY_LABEL[platform]}`}
              </button>
            )}
            <button type="button" className="v2-button v2-button--ghost v2-ads__btn" onClick={() => selectPlatform('all')}>
              Quay về Ma trận Tất cả kênh
            </button>
            <button type="button" className="v2-button v2-button--ghost v2-ads__btn" onClick={() => selectPlatform('facebook_ads')}>
              Xem báo cáo Facebook Ads
            </button>
            <button type="button" className="v2-button v2-button--ghost v2-ads__btn" onClick={() => setActiveSubView('goals')}>
              Chỉnh mục tiêu {targetCirPct}% dùng chung
            </button>
          </div>
        </section>
      ) : activeSubView === 'ai_home' ? (
        <div id="v2-ads-subpanel-ai_home" role="tabpanel" aria-labelledby="v2-ads-subtab-ai_home">
        <AdsAiCommandView
          overview={effectiveOverview}
          config={optimizerConfig}
          watchSnapshot={watchSnapshot}
          platform={platform}
          googleSubView={googleSubView}
          hasExactDailySplit={hasExactGoogleDailySplit}
          vndMultiplier={vndFx.multiplier}
          reportingCurrency={reportingCurrency}
          canAnalyze={canAnalyze}
          canManage={canManage}
          canMutateByProvider={canMutateByProvider}
          canMutateGoogleExclusions={canMutateGoogleExclusions}
          recentAudits={actionAudits}
          connectingProvider={connectingProvider}
          skills={optimizerSkills}
          analyzingAi={analyzingAi}
          analysisResult={analysisResult}
          analysisError={analysisError}
          savingLessonId={savingLessonId}
          savedLessonIds={savedLessonIds}
          formatCurrency={formatAdsCurrency}
          formatMetricCost={formatAdsMetricCost}
          formatCompactCurrency={formatCompactCurrency}
          onSelectPlatform={selectPlatform}
          onConnectProvider={(target) => { void connectProviderAds(target); }}
          onRunInlinePrompt={(prompt) => runOptimizerPrompt(prompt, [])}
          onOpenDrawerForCampaigns={openOptimizerFor}
          onOpenDrawerFullAnalysis={openDrawerWithCurrentResult}
          onSaveLesson={saveOptimizerLesson}
          onExecuteProposal={openProposalExecuteModal}
          onQuickCampaignAction={openQuickCampaignExecuteModal}
          onUndoAudit={openUndoAuditModal}
          onGoToGoals={() => setActiveSubView('goals')}
          onGoToCampaigns={(nextFilter) => {
            if (nextFilter) setHealthFilter(nextFilter);
            setCampaignPage(1);
            setActiveSubView('campaigns');
          }}
          onClearAnalysis={() => {
            setAnalysisResult(null);
            setAnalysisError(null);
          }}
        />
        </div>
      ) : activeMetaDrilldownTab !== null ? (
        <div
          id={`v2-ads-subpanel-${activeSubView}`}
          role="tabpanel"
          aria-labelledby={`v2-ads-subtab-${activeSubView}`}
        >
          <AdsMetaDrilldownPanel
            view={activeMetaDrilldownTab}
            datePreset={datePreset}
            reportingCurrency={reportingCurrency}
            loading={metaDrilldownLoading}
            error={metaDrilldownError}
            adSets={metaAdSets}
            ads={metaAds}
            campaignFilterId={metaCampaignFilterId}
            campaignFilterLabel={metaCampaignFilterLabel}
            adSetFilterId={metaAdSetFilterId}
            adSetFilterLabel={metaAdSetFilterLabel}
            canAnalyze={canAnalyze}
            analyzingAi={analyzingAi}
            formatCurrency={formatAdsCurrency}
            formatMetricCost={formatAdsMetricCost}
            onRefresh={() => { void loadMetaDrilldown(activeMetaDrilldownTab, true); }}
            onClearDrilldownFilter={() => {
              setMetaCampaignFilterId(null);
              setMetaCampaignFilterLabel(null);
              setMetaAdSetFilterId(null);
              setMetaAdSetFilterLabel(null);
            }}
            onSelectAdSetForAds={openMetaAdSetAdsDrilldown}
            onAskAi={(prompt, campaignIds) => {
              openOptimizerFor(campaignIds ?? []);
              void runOptimizerPrompt(prompt, campaignIds ?? []);
            }}
          />
        </div>
      ) : activeGoogleTelemetryTab !== null ? (
        <div
          id={`v2-ads-subpanel-${activeSubView}`}
          role="tabpanel"
          aria-labelledby={`v2-ads-subtab-${activeSubView}`}
        >
          <AdsGoogleTelemetryPanel
            view={activeGoogleTelemetryTab}
            datePreset={datePreset}
            reportingCurrency={reportingCurrency}
            loading={drilldownLoading}
            error={drilldownError}
            searchTerms={googleSearchTerms}
            keywords={googleKeywords}
            placements={googlePlacements}
            paidOrganic={googlePaidOrganic}
            canAnalyze={canAnalyze}
            canManageExclusions={canManage && canMutateGoogleExclusions}
            analyzingAi={analyzingAi}
            formatCurrency={formatAdsCurrency}
            formatMetricCost={formatAdsMetricCost}
            onRefresh={() => { void loadGoogleDrilldown(activeGoogleTelemetryTab, true); }}
            onAskAi={(prompt, campaignIds) => {
              openOptimizerFor(campaignIds ?? []);
              void runOptimizerPrompt(prompt, campaignIds ?? []);
            }}
            onRequestExcludeKeyword={openExcludeKeywordModal}
            onRequestExcludePlacement={openExcludePlacementModal}
            onOpenSeoGeo={onOpenSeoGeo}
            onPushSeoBrief={onPushSeoBrief}
          />
        </div>
      ) : activeSubView === 'goals' ? (
        <div id="v2-ads-subpanel-goals" role="tabpanel" aria-labelledby="v2-ads-subtab-goals">
        <AdsGoalsScheduleView
          config={optimizerConfig}
          activeDatePreset={datePreset}
          canManage={canManage}
          canSync={canAnalyze}
          saving={savingKpiConfig}
          onSaveConfig={saveKpiConfig}
          onOpenAdvancedModal={() => setKpiModalOpen(true)}
          pancakeStatus={pancakeStatus}
          pancakeBusy={pancakeBusy}
          pancakeError={pancakeError}
          pancakeShops={pancakeShops}
          onConnectPancake={connectPancakePos}
          onSyncPancake={syncPancakePos}
          onDisconnectPancake={disconnectPancakePos}
          watchSnapshot={watchSnapshot}
          watchBusyId={watchBusyId}
          watchError={watchError}
          onToggleWatchSchedule={toggleWatchSchedule}
          onRunWatchNow={runWatchScheduleNow}
          telegramStatus={telegramStatus}
          telegramBusy={telegramBusy}
          telegramError={telegramError}
          onSaveTelegramConfig={saveWatchTelegramConfig}
          onTestTelegramAlert={testWatchTelegramAlert}
          onDisconnectTelegram={disconnectWatchTelegram}
        />
        </div>
      ) : (
        <div id="v2-ads-subpanel-campaigns" role="tabpanel" aria-labelledby="v2-ads-subtab-campaigns" className="v2-ads__ai-home">
          {/* Sub-view 2: TrueProfit-Style Campaigns Table First, then Page Reconciliation & Trend Chart */}
          <section className="v2-ads__panel v2-ads__campaigns-panel" aria-label="Bảng chiến dịch quảng cáo">
            <div className="v2-ads__table-toolbar">
              <div className="v2-ads__table-toolbar-left">
                <div className="v2-project-tabs v2-ads__segment-tabs" role="group" aria-label="Lọc theo trạng thái chi tiêu">
                  <button
                    type="button"
                    className={`v2-tab${campaignSegment === 'spending' ? ' is-active' : ''}`}
                    aria-pressed={campaignSegment === 'spending'}
                    onClick={() => {
                      setCampaignSegment('spending');
                      setCampaignPage(1);
                    }}
                  >
                    Có chi tiêu ({spendingCampaignsCount})
                  </button>
                  <button
                    type="button"
                    className={`v2-tab${campaignSegment === 'active' ? ' is-active' : ''}`}
                    aria-pressed={campaignSegment === 'active'}
                    onClick={() => {
                      setCampaignSegment('active');
                      setCampaignPage(1);
                    }}
                  >
                    Đang chạy ({activeCampaignsCount})
                  </button>
                  <button
                    type="button"
                    className={`v2-tab${campaignSegment === 'all' ? ' is-active' : ''}`}
                    aria-pressed={campaignSegment === 'all'}
                    onClick={() => {
                      setCampaignSegment('all');
                      setCampaignPage(1);
                    }}
                  >
                    Tất cả ({allCampaigns.length})
                  </button>
                </div>

                <div className="v2-ads__health-filters" role="group" aria-label="Lọc nhanh cảnh báo">
                  {(
                    [
                      ['all', 'Tất cả'],
                      ['kpi_not_met', 'Chưa đạt KPI'],
                      ['kpi_good', 'Tốt (Scale)'],
                      ['kpi_insufficient', 'Chưa đủ mẫu'],
                      ['high_cost', 'Giá cao'],
                      ['high_frequency', 'Tần suất cao'],
                      ...(showPageColumn ? ([['unmapped', 'Chưa gán Page']] as const) : []),
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={`v2-ads__filter-chip${healthFilter === id ? ' is-active' : ''}`}
                      aria-pressed={healthFilter === id}
                      onClick={() => {
                        setHealthFilter(id);
                        setCampaignPage(1);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="v2-ads__table-toolbar-right">
                <button
                  type="button"
                  className={`v2-ads__filter-chip${showTechColumns ? ' is-active' : ''}`}
                  aria-pressed={showTechColumns}
                  onClick={() => setShowTechColumns((v) => !v)}
                >
                  {showTechColumns ? 'Ẩn CTR & Tần suất' : 'Hiện CTR & Tần suất'}
                </button>
                <label className="v2-ads__search-box" htmlFor="v2-ads-campaign-search">
                  <ResearchIcon className="v2-ads__search-icon" />
                  <input
                    id="v2-ads-campaign-search"
                    type="search"
                    placeholder="Tìm chiến dịch, TKQC..."
                    value={campaignSearch}
                    onChange={(e) => {
                      setCampaignSearch(e.currentTarget.value);
                      setCampaignPage(1);
                    }}
                  />
                </label>
              </div>
            </div>

            {allCampaigns.length === 0 ? (
              <div className="v2-empty">
                {isMetaConnected
                  ? 'Chưa có chiến dịch nào trong khoảng thời gian đã chọn. Hãy kiểm tra bộ lọc hoặc Quản lý TKQC.'
                  : 'Kết nối Facebook Ads để xem chiến dịch và đối soát SĐT thật từ CRM.'}
              </div>
            ) : filteredCampaigns.length === 0 ? (
              <div className="v2-ads__empty-inline">
                <span>Không có chiến dịch nào khớp bộ lọc hiện tại.</span>
                <button
                  type="button"
                  className="v2-button v2-button--ghost"
                  onClick={() => {
                    setCampaignSegment('all');
                    setHealthFilter('all');
                    setCampaignSearch('');
                  }}
                >
                  Xem tất cả ({allCampaigns.length})
                </button>
              </div>
            ) : (
              <>
                {selectedCampaignIds.length > 0 && (
                  <div className="v2-ads__bulk-bar" role="region" aria-label="Hành động trên chiến dịch đã chọn">
                    <span>Đã chọn <strong>{selectedCampaignIds.length}</strong> chiến dịch</span>
                    <div className="v2-ads__header-actions">
                      <button
                        type="button"
                        className="v2-button v2-button--primary v2-ads__reset-btn"
                        disabled={analyzingAi}
                        onClick={() => openOptimizerFor(selectedCampaignIds)}
                      >
                        <SparkIcon className="v2-ads__btn-icon" />
                        1-Prompt Tối ưu AI ({selectedCampaignIds.length})
                      </button>
                      <button
                        type="button"
                        className="v2-button v2-button--ghost v2-ads__reset-btn"
                        onClick={() => setSelectedCampaignIds([])}
                      >
                        Bỏ chọn
                      </button>
                    </div>
                  </div>
                )}

                <div className="v2-ads__table-wrap">
                  <table className="v2-ads__table">
                    <thead>
                      <tr>
                        <th className="v2-ads__col-check">
                          <input
                            type="checkbox"
                            aria-label="Chọn tất cả chiến dịch trên trang này"
                            checked={pagedCampaigns.length > 0 && pagedCampaigns.every((c) => selectedCampaignIds.includes(c.id))}
                            onChange={(e) => {
                              const checked = e.currentTarget.checked;
                              const ids = pagedCampaigns.map((c) => c.id);
                              setSelectedCampaignIds((prev) => (
                                checked
                                  ? Array.from(new Set([...prev, ...ids]))
                                  : prev.filter((id) => !ids.includes(id))
                              ));
                            }}
                          />
                        </th>
                        <th className="v2-ads__col-sticky">Chiến dịch</th>
                        {showPageColumn && <th>Page đối soát</th>}
                        <th>Trạng thái</th>
                        <th
                          className="is-num is-sortable"
                          aria-sort={sortKey === 'spend' ? (sortDir === 'desc' ? 'descending' : 'ascending') : 'none'}
                        >
                          <button type="button" className="v2-ads__sort-btn" onClick={() => toggleSort('spend')}>
                            Chi tiêu {sortKey === 'spend' ? (sortDir === 'desc' ? '↓' : '↑') : ''}
                          </button>
                        </th>
                        <th
                          className="is-num is-sortable v2-ads__col-decision"
                          aria-sort={sortKey === 'messaging' ? (sortDir === 'desc' ? 'descending' : 'ascending') : 'none'}
                        >
                          <button type="button" className="v2-ads__sort-btn" onClick={() => toggleSort('messaging')}>
                            {isNonMetaPlatform ? 'Click · Hiển thị' : 'Tin · Tỷ lệ SĐT'} {sortKey === 'messaging' ? (sortDir === 'desc' ? '↓' : '↑') : ''}
                          </button>
                        </th>
                        <th
                          className="is-num is-sortable v2-ads__col-decision"
                          aria-sort={sortKey === 'costPerMsg' ? (sortDir === 'desc' ? 'descending' : 'ascending') : 'none'}
                        >
                          <button type="button" className="v2-ads__sort-btn" onClick={() => toggleSort('costPerMsg')}>
                            {isNonMetaPlatform ? 'CPC · CTR' : 'Giá/Tin · Giá/SĐT'} {sortKey === 'costPerMsg' ? (sortDir === 'desc' ? '↓' : '↑') : ''}
                          </button>
                        </th>
                        {showTechColumns && (
                          <>
                            <th
                              className="is-num is-sortable"
                              aria-sort={sortKey === 'ctr' ? (sortDir === 'desc' ? 'descending' : 'ascending') : 'none'}
                            >
                              <button type="button" className="v2-ads__sort-btn" onClick={() => toggleSort('ctr')}>
                                CTR {sortKey === 'ctr' ? (sortDir === 'desc' ? '↓' : '↑') : ''}
                              </button>
                            </th>
                            <th
                              className="is-num is-sortable"
                              aria-sort={sortKey === 'frequency' ? (sortDir === 'desc' ? 'descending' : 'ascending') : 'none'}
                            >
                              <button type="button" className="v2-ads__sort-btn" onClick={() => toggleSort('frequency')}>
                                Tần suất {sortKey === 'frequency' ? (sortDir === 'desc' ? '↓' : '↑') : ''}
                              </button>
                            </th>
                          </>
                        )}
                        <th className="v2-ads__col-decision">KPI ({targetCirPct}%)</th>
                        <th>AI</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pagedCampaigns.map((camp) => {
                        const health = ADS_HEALTH_META[camp.health];
                        const kpiEval = accountKpiSummary?.evaluationsById[camp.id];
                        const kpiMeta = kpiEval ? ADS_KPI_STATUS_META[kpiEval.status] : health;
                        const statusMeta = formatCampaignEffectiveStatus(camp.effectiveStatus);
                        const campOriginCurrency = camp.currency ?? accountCurrencyById.get(camp.adAccountId) ?? reportingCurrency;
                        const isForeignCurrency = campOriginCurrency.toUpperCase() !== reportingCurrency.toUpperCase();
                        const showNativeSpend = isForeignCurrency && (camp.originalSpend ?? 0) > 0;
                        const showNativeCost =
                          isForeignCurrency
                          && camp.originalCostPerMessagingConversation !== undefined
                          && camp.originalCostPerMessagingConversation !== null;
                        const mappedPage = camp.pageId ? pageById.get(camp.pageId) : undefined;
                        const isChecked = selectedCampaignIds.includes(camp.id);

                        return (
                          <tr key={camp.id} className={isChecked ? 'is-selected' : undefined}>
                            <td className="v2-ads__col-check">
                              <input
                                type="checkbox"
                                aria-label={`Chọn chiến dịch ${camp.name}`}
                                checked={isChecked}
                                onChange={() => toggleCampaignSelected(camp.id)}
                              />
                            </td>
                            <td className="v2-ads__col-sticky">
                              <div className="v2-ads__camp-name">
                                <strong title={camp.name}>{camp.name}</strong>
                                <small>
                                  {camp.provider === 'youtube_ads'
                                    ? `${GOOGLE_ADS_CHANNEL_TYPE_LABELS[resolveGoogleChannelType(camp)]} · `
                                    : ''}
                                  {camp.adAccountName} ({campOriginCurrency})
                                  {camp.provider === 'facebook_ads' && (
                                    <>
                                      {' · '}
                                      <button
                                        type="button"
                                        className="v2-ads__inline-link"
                                        style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', textDecoration: 'underline', color: 'inherit', fontSize: 'inherit' }}
                                        onClick={() => openMetaCampaignDrilldown(camp)}
                                      >
                                        Nhóm/Mẫu
                                      </button>
                                    </>
                                  )}
                                </small>
                              </div>
                            </td>
                            {showPageColumn && (
                              <td>
                                {camp.provider === 'facebook_ads' ? (
                                  <select
                                    className="v2-ads__table-select"
                                    aria-label={`Gán Page cho ${camp.name}`}
                                    value={camp.pageId ?? ''}
                                    disabled={!canMapCampaignPage || savingCampaignId === camp.id}
                                    onChange={(e) => { void assignCampaignPage(camp.id, e.currentTarget.value); }}
                                  >
                                    <option value="">Chưa gán Page</option>
                                    {pageOptions.map((p) => (
                                      <option key={p.pageId} value={p.pageId}>{p.pageName}</option>
                                    ))}
                                  </select>
                                ) : (
                                  <span className="v2-ads__cell-sub">Không áp dụng</span>
                                )}
                              </td>
                            )}
                            <td>
                              <span className={`v2-ads__pill v2-ads__pill--${statusMeta.tone}`}>
                                {statusMeta.label}
                              </span>
                            </td>
                            <td className="is-num">
                              <div className="v2-ads__metric-stack">
                                <strong>{formatAdsCurrency(camp.spend, reportingCurrency)}</strong>
                                {showNativeSpend && (
                                  <small>{formatAdsCurrency(camp.originalSpend!, campOriginCurrency)}</small>
                                )}
                              </div>
                            </td>
                            <td className="is-num v2-ads__col-decision">
                              <div className="v2-ads__metric-stack">
                                {camp.provider === 'facebook_ads' ? (
                                  <>
                                    <strong>{camp.messagingConversations.toLocaleString('vi-VN')} tin</strong>
                                    <small>
                                      {mappedPage && mappedPage.phoneCaptureRate !== null
                                        ? `Page ${mappedPage.phoneCaptureRate.toFixed(1)}% SĐT`
                                        : (camp.pageId ? 'Chưa có SĐT' : 'Chưa gán Page')}
                                    </small>
                                  </>
                                ) : (
                                  <>
                                    {isYouTubeVideoCampaign(camp) && (camp.videoTrueViewViews ?? 0) > 0 ? (
                                      <>
                                        <strong>{camp.videoTrueViewViews!.toLocaleString('vi-VN')} lượt xem</strong>
                                        <small>{camp.clicks.toLocaleString('vi-VN')} click · {camp.impressions.toLocaleString('vi-VN')} hiển thị</small>
                                      </>
                                    ) : camp.provider === 'youtube_ads' && (camp.conversions ?? 0) > 0 ? (
                                      <>
                                        <strong>{camp.clicks.toLocaleString('vi-VN')} click</strong>
                                        <small>{camp.conversions!.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} chuyển đổi</small>
                                      </>
                                    ) : (
                                      <>
                                        <strong>{camp.clicks.toLocaleString('vi-VN')} click</strong>
                                        <small>{camp.impressions.toLocaleString('vi-VN')} hiển thị</small>
                                      </>
                                    )}
                                  </>
                                )}
                              </div>
                            </td>
                            <td className="is-num v2-ads__col-decision">
                              <div className="v2-ads__metric-stack">
                                {camp.provider === 'facebook_ads' ? (
                                  <>
                                    <span>{formatAdsMetricCost(camp.costPerMessagingConversation, reportingCurrency)}</span>
                                    {mappedPage && mappedPage.costPerPhoneLead !== null ? (
                                      <small>
                                        SĐT: {formatAdsMetricCost(mappedPage.costPerPhoneLead, reportingCurrency)}
                                      </small>
                                    ) : showNativeCost ? (
                                      <small>{formatAdsMetricCost(camp.originalCostPerMessagingConversation!, campOriginCurrency)}</small>
                                    ) : null}
                                  </>
                                ) : isYouTubeVideoCampaign(camp) && (camp.videoTrueViewViews ?? 0) > 0 ? (
                                  <>
                                    <span>CPV {formatAdsMetricCost(camp.averageCpv ?? null, reportingCurrency)}</span>
                                    <small>
                                      VR {camp.videoTrueViewViewRate !== null && camp.videoTrueViewViewRate !== undefined ? `${camp.videoTrueViewViewRate.toFixed(1)}%` : '-'}
                                      {camp.videoQuartileP100Rate !== null && camp.videoQuartileP100Rate !== undefined ? ` · P100 ${camp.videoQuartileP100Rate.toFixed(0)}%` : ''}
                                    </small>
                                  </>
                                ) : camp.provider === 'youtube_ads' && ((camp.conversions ?? 0) > 0 || (camp.searchImpressionShare !== null && camp.searchImpressionShare !== undefined)) ? (
                                  <>
                                    <span>
                                      {(camp.conversions ?? 0) > 0
                                        ? `CPA ${formatAdsMetricCost(camp.costPerConversion ?? null, reportingCurrency)}`
                                        : `CPC ${formatAdsMetricCost(camp.cpc > 0 ? camp.cpc : null, reportingCurrency)}`}
                                    </span>
                                    <small>
                                      {camp.searchImpressionShare !== null && camp.searchImpressionShare !== undefined
                                        ? `IS ${camp.searchImpressionShare.toFixed(0)}% · CTR ${camp.ctr.toFixed(2)}%`
                                        : `CPC ${formatAdsMetricCost(camp.cpc > 0 ? camp.cpc : null, reportingCurrency)} · CTR ${camp.ctr.toFixed(2)}%`}
                                    </small>
                                  </>
                                ) : (
                                  <>
                                    <span>CPC {formatAdsMetricCost(camp.cpc > 0 ? camp.cpc : null, reportingCurrency)}</span>
                                    <small>CTR {camp.ctr.toFixed(2)}%</small>
                                  </>
                                )}
                              </div>
                            </td>
                            {showTechColumns && (
                              <>
                                <td className="is-num">{camp.ctr.toFixed(2)}%</td>
                                <td className="is-num">{camp.frequency.toFixed(2)}</td>
                              </>
                            )}
                            <td className="v2-ads__col-decision">
                              <span
                                className={`v2-ads__pill ${kpiMeta.tone !== 'neutral' ? `v2-ads__pill--${kpiMeta.tone}` : ''}`}
                                title={kpiEval?.reasons.join(' | ') || health.label}
                              >
                                {kpiMeta.label}
                              </span>
                            </td>
                            <td>
                              <div className="v2-ads__row-actions">
                                {canManage && !isGoogleAdsMutationLocked(camp.provider) && (() => {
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
                                          onClick={() => openQuickCampaignExecuteModal(camp, isActive ? 'pause_campaign' : 'enable_campaign')}
                                        >
                                          {isActive ? 'Tạm dừng' : 'Bật lại'}
                                        </button>
                                      )}
                                      {camp.dailyBudget !== null && camp.dailyBudget > 0 && (
                                        <button
                                          type="button"
                                          className="v2-button v2-button--ghost v2-ads__btn v2-ads__btn--xs"
                                          aria-label={`Sửa ngân sách ${camp.name}`}
                                          onClick={() => openQuickCampaignExecuteModal(camp, 'update_daily_budget')}
                                        >
                                          Sửa NS
                                        </button>
                                      )}
                                    </>
                                  );
                                })()}
                                <button
                                  type="button"
                                  className="v2-button v2-button--ghost v2-ads__row-ai-btn"
                                  disabled={analyzingAi}
                                  onClick={() => openOptimizerFor([camp.id])}
                                >
                                  <SparkIcon className="v2-ads__btn-icon" />
                                  Tối ưu
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td />
                        <td className="v2-ads__col-sticky">
                          <strong>Tổng ({filteredCampaigns.length} chiến dịch)</strong>
                        </td>
                        <td colSpan={showPageColumn ? 2 : 1} />
                        <td className="is-num">
                          <strong>{formatAdsCurrency(campaignTotals.spend, reportingCurrency)}</strong>
                        </td>
                        <td className="is-num v2-ads__col-decision">
                          <strong>
                            {isNonMetaPlatform
                              ? `${campaignTotals.clicks.toLocaleString('vi-VN')} click`
                              : `${campaignTotals.messaging.toLocaleString('vi-VN')} tin`}
                          </strong>
                        </td>
                        <td className="is-num v2-ads__col-decision">
                          <strong>
                            {isNonMetaPlatform
                              ? formatAdsMetricCost(campaignTotals.avgCpc, reportingCurrency)
                              : formatAdsMetricCost(campaignTotals.costPerMsg, reportingCurrency)}
                          </strong>
                        </td>
                        {showTechColumns && (
                          <>
                            <td className="is-num">
                              <strong>{campaignTotals.ctr.toFixed(2)}%</strong>
                            </td>
                            <td className="is-num">
                              <strong>{campaignTotals.avgFreq.toFixed(2)}</strong>
                            </td>
                          </>
                        )}
                        <td colSpan={2} className="v2-ads__col-decision" />
                      </tr>
                    </tfoot>
                  </table>
                </div>

                {totalCampaignPages > 1 && (
                  <div className="v2-ads__pagination">
                    <span>
                      Hiển thị {(safeCampaignPage - 1) * CAMPAIGN_PAGE_SIZE + 1}-
                      {Math.min(safeCampaignPage * CAMPAIGN_PAGE_SIZE, filteredCampaigns.length)} / {filteredCampaigns.length}
                    </span>
                    <div className="v2-ads__header-actions">
                      <button
                        type="button"
                        className="v2-button v2-button--ghost"
                        disabled={safeCampaignPage <= 1}
                        onClick={() => setCampaignPage((p) => Math.max(1, p - 1))}
                      >
                        Trước
                      </button>
                      <span>Trang {safeCampaignPage} / {totalCampaignPages}</span>
                      <button
                        type="button"
                        className="v2-button v2-button--ghost"
                        disabled={safeCampaignPage >= totalCampaignPages}
                        onClick={() => setCampaignPage((p) => Math.min(totalCampaignPages, p + 1))}
                      >
                        Sau
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </section>

          {/* Page Reconciliation (with clamped MKT Required Revenue) + Daily Trend Chart below table */}
          <div className={`v2-ads__analytics-row${showPageColumn ? '' : ' v2-ads__analytics-row--single'}`}>
            {(() => {
              const campaignsChartMode: AdsDailyTrendChartMode = !isNonMetaPlatform
                ? 'messenger'
                : platform === 'youtube_ads'
                  ? (googleSubView === 'youtube_video' ? 'youtube_video' : 'google_search')
                  : 'performance';
              return (
                <AdsDailyTrendChart
                  key={campaignsChartMode}
                  daily={effectiveOverview?.daily ?? []}
                  currency={reportingCurrency}
                  mode={campaignsChartMode}
                  title={platform === 'youtube_ads' && googleSubView !== 'all'
                    ? (hasExactGoogleDailySplit
                        ? `Xu hướng ${googleSubView === 'youtube_video' ? 'YouTube Ads (Video)' : 'Google Search & PMax'} theo ngày (${ADS_DATE_PRESET_LABELS[datePreset]})`
                        : `Xu hướng toàn tài khoản Google Ads theo ngày (${ADS_DATE_PRESET_LABELS[datePreset]} · chưa tách theo loại chiến dịch)`)
                    : undefined}
                  showClicksToggle={platform !== 'facebook_ads'}
                  hasUnattributedLeads={(accountKpiSummary?.unattributedLeads ?? 0) > 0}
                  canAnalyze={canAnalyze}
                  analyzingAi={analyzingAi}
                  formatCurrency={formatAdsCurrency}
                  formatMetricCost={formatAdsMetricCost}
                  formatCompactCurrency={formatCompactCurrency}
                  onAiAnalyzeTrend={(focusDate) => {
                    openOptimizerFor([]);
                    void runOptimizerPrompt(
                      isNonMetaPlatform
                        ? (focusDate
                            ? `Phân tích biến động chi tiêu, clicks và CTR theo ngày (đặc biệt ngày ${focusDate}) và đề xuất điều chỉnh bản nháp.`
                            : 'Phân tích xu hướng chi tiêu, clicks và CTR theo ngày trong kỳ hiện tại và đề xuất tối ưu bản nháp.')
                        : (focusDate
                            ? `Phân tích biến động chi tiêu, tin nhắn và SĐT CRM theo ngày (đặc biệt ngày ${focusDate}) và đề xuất điều chỉnh bản nháp.`
                            : 'Phân tích xu hướng chi tiêu và SĐT CRM theo ngày trong kỳ hiện tại và đề xuất tối ưu bản nháp.'),
                      [],
                    );
                  }}
                />
              );
            })()}

            {showPageColumn && (
              <section className="v2-ads__panel v2-ads__page-panel" aria-label="Đối soát theo từng Page">
                <div className="v2-ads__panel-head">
                  <div>
                    <h3 className="v2-ads__panel-title">
                      Đối soát theo Page ({activePages.length})
                    </h3>
                    <p className="v2-ads__panel-hint">
                      Bấm vào 1 Page để lọc nhanh bảng chiến dịch phía trên (so sánh với trần MKT {targetCirPct}%).
                    </p>
                  </div>
                  {pageId !== 'all' && (
                    <button
                      type="button"
                      className="v2-button v2-button--ghost v2-ads__reset-btn"
                      onClick={() => {
                        invalidateInlineAnalysis();
                        setPageId('all');
                        setCampaignPage(1);
                      }}
                    >
                      Bỏ chọn Page
                    </button>
                  )}
                </div>

                {(overview?.pages.length ?? 0) === 0 ? (
                  <div className="v2-ads__empty-inline">
                    Chưa có dữ liệu theo Page. Hãy gán chiến dịch vào Page ở bảng phía trên để đối soát SĐT thật.
                  </div>
                ) : (
                  <>
                    <div className="v2-ads__page-table-wrap">
                      <table className="v2-ads__page-table">
                        <thead>
                          <tr>
                            <th>Page</th>
                            <th className="is-num">Chi tiêu / DS cần {targetCirPct}%</th>
                            <th className="is-num">Tin · SĐT</th>
                            <th className="is-num">Giá / SĐT</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activePages.map((p) => {
                            const selected = pageId === p.pageId;
                            const displayName = p.pageName || `Page ${p.pageId.slice(-6)}`;
                            const foreignNote = formatOriginalSpendSummary(p.originalSpendByCurrency, reportingCurrency);
                            const noAdsAccount = p.spend === 0 && p.campaignsCount === 0 && p.crmPhoneLeads > 0;
                            const unnamed = !p.pageName;
                            const pageSpendVnd = vndFx.multiplier !== null ? p.spend * vndFx.multiplier : null;
                            const requiredRev = pageSpendVnd !== null && pageSpendVnd > 0
                              ? Math.round(pageSpendVnd / (targetCirPct / 100))
                              : null;
                            const pageCppVnd = vndFx.multiplier !== null && p.costPerPhoneLead !== null
                              ? p.costPerPhoneLead * vndFx.multiplier
                              : null;
                            const capVnd = accountKpiSummary?.phoneCir.effectiveCostPerPhoneCapVnd ?? optimizerConfig.kpi.targetCostPerPhoneLeadVnd;
                            const failCapVnd = accountKpiSummary?.phoneCir.failCostPerPhoneCapVnd ?? Math.round(capVnd * 1.25);
                            const goodCapVnd = accountKpiSummary?.phoneCir.goodCostPerPhoneCapVnd ?? Math.round(capVnd * 0.7);
                            const attributionIncomplete = (accountKpiSummary?.unattributedRatioPct ?? 0) >= 40;
                            const cppClass =
                              attributionIncomplete || pageCppVnd === null
                                ? ''
                                : pageCppVnd <= goodCapVnd
                                  ? 'v2-ads__text-good'
                                  : pageCppVnd <= failCapVnd
                                    ? 'v2-ads__text-warn'
                                    : 'v2-ads__text-danger';

                            return (
                              <tr
                                key={p.pageId}
                                className={selected ? 'is-selected' : undefined}
                                onClick={() => handleTogglePageFilterRow(p.pageId)}
                              >
                                <td>
                                  <div className="v2-ads__page-name-cell">
                                    <button
                                      type="button"
                                      className="v2-ads__page-row-btn"
                                      aria-pressed={selected}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleTogglePageFilterRow(p.pageId);
                                      }}
                                    >
                                      <strong>{displayName}</strong>
                                    </button>
                                    <div className="v2-ads__page-badges">
                                      <span>{p.campaignsCount} CD</span>
                                      {unnamed && <span className="v2-ads__pill v2-ads__pill--warn">Chưa đồng bộ tên</span>}
                                      {noAdsAccount && <span className="v2-ads__pill">Chưa gắn TKQC</span>}
                                    </div>
                                  </div>
                                </td>
                                <td className="is-num">
                                  <div className="v2-ads__metric-stack">
                                    <strong>{formatAdsCurrency(p.spend, reportingCurrency)}</strong>
                                    {requiredRev !== null ? (
                                      <small>DS cần: {formatAdsCurrency(requiredRev, 'VND')}</small>
                                    ) : foreignNote ? (
                                      <small>{foreignNote}</small>
                                    ) : null}
                                  </div>
                                </td>
                                <td className="is-num">
                                  <div className="v2-ads__metric-stack">
                                    <strong>{p.messagingConversations} tin</strong>
                                    <small>
                                      {p.crmPhoneLeads} SĐT
                                      {p.phoneCaptureRate !== null ? ` (${p.phoneCaptureRate.toFixed(1)}%)` : ''}
                                    </small>
                                  </div>
                                </td>
                                <td className="is-num">
                                  <strong className={cppClass}>
                                    {p.spend > 0 ? formatAdsMetricCost(p.costPerPhoneLead, reportingCurrency) : '-'}
                                  </strong>
                                </td>
                              </tr>
                            );
                          })}

                          {showInactivePages && inactivePages.map((p) => {
                            const selected = pageId === p.pageId;
                            const displayName = p.pageName || `Page ${p.pageId.slice(-6)}`;
                            return (
                              <tr
                                key={p.pageId}
                                className={`v2-ads__page-inactive${selected ? ' is-selected' : ''}`}
                                onClick={() => handleTogglePageFilterRow(p.pageId)}
                              >
                                <td>
                                  <div className="v2-ads__page-name-cell">
                                    <button
                                      type="button"
                                      className="v2-ads__page-row-btn"
                                      aria-pressed={selected}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleTogglePageFilterRow(p.pageId);
                                      }}
                                    >
                                      <span>{displayName}</span>
                                    </button>
                                    <div className="v2-ads__page-badges"><span>{p.campaignsCount} CD</span></div>
                                  </div>
                                </td>
                                <td className="is-num">0 đ</td>
                                <td className="is-num">0 tin · 0 SĐT</td>
                                <td className="is-num">-</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {inactivePages.length > 0 && (
                      <button
                        type="button"
                        className="v2-ads__collapse-toggle"
                        aria-expanded={showInactivePages}
                        onClick={() => setShowInactivePages((v) => !v)}
                      >
                        {showInactivePages
                          ? `Ẩn ${inactivePages.length} Page không phát sinh`
                          : `Hiện ${inactivePages.length} Page không phát sinh`}
                      </button>
                    )}
                  </>
                )}
              </section>
            )}
          </div>
        </div>
      )}

      {modalOpen && (() => {
        const modalProviderStatus = status?.providers[modalProvider];
        const isModalProviderConnected =
          modalProvider === 'facebook_ads'
            ? isMetaConnected
            : modalProvider === 'youtube_ads'
              ? isGoogleConnected
              : isTikTokConnected;
        const needsModalReauth = modalProviderStatus?.status === 'needs_reauth';

        return (
        <div
          className="v2-ads__modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="v2-ads-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeModal();
          }}
        >
          <div className="v2-ads__modal">
            <div className="v2-ads__modal-head">
              <div>
                <h3 id="v2-ads-modal-title">Quản lý Kênh &amp; Tài khoản Quảng cáo</h3>
                <p className="v2-ads__subtitle">
                  Kết nối Facebook, Google &amp; YouTube, TikTok Ads, tích chọn TKQC theo dõi và bật quyền duyệt chỉnh 1 chạm (+30% tối đa/24h, không bao giờ tự chạy).
                </p>
              </div>
              <button
                type="button"
                className="v2-button v2-button--ghost v2-ads__modal-close"
                aria-label="Đóng hộp thoại"
                onClick={closeModal}
              >
                <CloseIcon className="v2-ads__btn-icon" />
                Đóng
              </button>
            </div>

            <div className="v2-ads__modal-channels" role="tablist" aria-label="Chọn kênh quản lý TKQC">
              {(['facebook_ads', 'youtube_ads', 'tiktok_ads'] as const).map((prov) => {
                const provConnected =
                  prov === 'facebook_ads'
                    ? isMetaConnected
                    : prov === 'youtube_ads'
                      ? isGoogleConnected
                      : isTikTokConnected;
                const provAccounts = status?.providers[prov]?.adAccounts ?? [];
                const active = modalProvider === prov;
                return (
                  <button
                    key={prov}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`v2-ads__channel-pill${active ? ' is-active' : ''}${provConnected ? ' is-connected' : ' is-standby'}`}
                    onClick={() => switchModalProvider(prov)}
                  >
                    <span
                      className={`v2-ads__status-dot ${provConnected ? 'is-connected' : 'is-standby'}`}
                      aria-hidden="true"
                    />
                    <span>{PROVIDER_DISPLAY_LABEL[prov]}</span>
                    <span className="v2-ads__channel-meta">
                      {provConnected ? `${provAccounts.filter((a) => a.enabled).length}/${provAccounts.length}` : 'Chưa nối'}
                    </span>
                  </button>
                );
              })}
            </div>

            {!isModalProviderConnected || needsModalReauth ? (
              <div className="v2-ads__modal-connect-box">
                <strong>
                  {needsModalReauth
                    ? `Phiên ${PROVIDER_DISPLAY_LABEL[modalProvider]} cần cấp quyền lại`
                    : `${PROVIDER_DISPLAY_LABEL[modalProvider]} chưa kết nối`}
                </strong>
                <p className="v2-ads__subtitle">
                  {modalProvider === 'facebook_ads'
                    ? 'Kết nối Meta Ads với quyền ads_read + ads_management để lấy chi tiêu, đối soát SĐT CRM theo Page và chỉ chỉnh chiến dịch sau khi bạn bấm xác nhận trước/sau (trần +30%/24h, không bao giờ xóa).'
                    : modalProvider === 'youtube_ads'
                      ? 'Kết nối Google & YouTube Ads API v26 ở chế độ chỉ đọc an toàn (Pha 0) để tổng hợp chi tiêu, click, CPC, phân loại Search/PMax/YouTube Video và chạy chẩn đoán AI bản nháp.'
                      : 'Kết nối TikTok Marketing API v1.3 để theo dõi chi tiêu, lượt hiển thị, độ mỏi video và duyệt chỉnh chiến dịch an toàn sau khi bạn bấm xác nhận trước/sau.'}
                </p>
                {canManage && (
                  <button
                    type="button"
                    className="v2-button v2-button--primary v2-ads__btn"
                    disabled={connectingProvider === modalProvider}
                    onClick={() => { void connectProviderAds(modalProvider); }}
                  >
                    <SetupIcon className="v2-ads__btn-icon" />
                    {connectingProvider === modalProvider
                      ? 'Đang chờ trình duyệt...'
                      : `Kết nối ${PROVIDER_DISPLAY_LABEL[modalProvider]}`}
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="v2-ads__modal-controls">
                  <label className="v2-ads__search-box" htmlFor="v2-ads-modal-search">
                    <ResearchIcon className="v2-ads__search-icon" />
                    <input
                      id="v2-ads-modal-search"
                      type="search"
                      placeholder="Tìm tên TKQC, ID, Business..."
                      value={modalSearch}
                      onChange={(e) => setModalSearch(e.currentTarget.value)}
                    />
                  </label>

                  <div className="v2-ads__health-filters" role="group" aria-label="Lọc tài khoản trong hộp thoại">
                    <button
                      type="button"
                      className={`v2-ads__filter-chip${modalFilter === 'all' ? ' is-active' : ''}`}
                      aria-pressed={modalFilter === 'all'}
                      onClick={() => setModalFilter('all')}
                    >
                      Tất cả ({draftAccounts.length})
                    </button>
                    <button
                      type="button"
                      className={`v2-ads__filter-chip${modalFilter === 'enabled' ? ' is-active' : ''}`}
                      aria-pressed={modalFilter === 'enabled'}
                      onClick={() => setModalFilter('enabled')}
                    >
                      Đang bật ({draftAccounts.filter((a) => a.enabled).length})
                    </button>
                    <button
                      type="button"
                      className={`v2-ads__filter-chip${modalFilter === 'active' ? ' is-active' : ''}`}
                      aria-pressed={modalFilter === 'active'}
                      onClick={() => setModalFilter('active')}
                    >
                      Hoạt động ({draftAccounts.filter((a) => a.accountStatus === 1).length})
                    </button>
                  </div>
                </div>

                <ul className="v2-ads__modal-list">
                  {filteredModalAccounts.length === 0 ? (
                    <li className="v2-ads__modal-item v2-ads__modal-item--empty">
                      Không tìm thấy tài khoản quảng cáo phù hợp.
                    </li>
                  ) : (
                    filteredModalAccounts.map((acc) => {
                      const statusInfo = formatAdAccountStatus(acc.provider, acc.accountStatus);
                      return (
                        <li key={acc.id} className={`v2-ads__modal-item${acc.enabled ? ' is-enabled' : ''}`}>
                          <label className="v2-ads__modal-check">
                            <input
                              type="checkbox"
                              checked={acc.enabled}
                              onChange={(e) => {
                                const enabled = e.currentTarget.checked;
                                setDraftAccounts((prev) =>
                                  prev.map((item) => (item.id === acc.id ? { ...item, enabled } : item)),
                                );
                              }}
                            />
                            <div className="v2-ads__modal-acc-info">
                              <div className="v2-ads__modal-acc-title">
                                <strong>{acc.name}</strong>
                                <span className="v2-ads__pill">{acc.currency}</span>
                                <span className={`v2-ads__pill v2-ads__pill--${statusInfo.tone}`}>{statusInfo.label}</span>
                              </div>
                              <small>
                                {acc.id}
                                {acc.businessName ? ` · ${acc.businessName}` : ''}
                                {acc.amountSpent > 0 ? ` · Lũy kế ${formatAdsCurrency(acc.amountSpent, acc.currency)}` : ''}
                              </small>
                            </div>
                          </label>
                          {modalProvider === 'facebook_ads' && (
                            <select
                              className="v2-ads__modal-select"
                              aria-label={`Page mặc định cho ${acc.name}`}
                              value={acc.defaultPageId ?? ''}
                              onChange={(e) => {
                                const defaultPageId = e.currentTarget.value || null;
                                setDraftAccounts((prev) =>
                                  prev.map((item) => (item.id === acc.id ? { ...item, defaultPageId } : item)),
                                );
                              }}
                            >
                              <option value="">Chọn Page mặc định</option>
                              {pageOptions.map((p) => (
                                <option key={p.pageId} value={p.pageId}>{p.pageName}</option>
                              ))}
                            </select>
                          )}
                        </li>
                      );
                    })
                  )}
                </ul>
              </>
            )}

            <div className="v2-ads__modal-actions">
              {isModalProviderConnected && canManage ? (
                <button
                  type="button"
                  className="v2-button v2-button--ghost"
                  disabled={savingAccounts}
                  onClick={() => { void disconnectProvider(modalProvider); }}
                >
                  Ngắt kết nối {PROVIDER_DISPLAY_LABEL[modalProvider]}
                </button>
              ) : <span />}
              <div className="v2-ads__header-actions">
                <button type="button" className="v2-button v2-button--ghost" onClick={closeModal}>
                  Huỷ
                </button>
                {isModalProviderConnected && (
                  <button
                    type="button"
                    className="v2-button v2-button--primary"
                    disabled={savingAccounts || !canManage}
                    onClick={() => { void saveAccountsModal(); }}
                  >
                    {savingAccounts ? 'Đang lưu...' : 'Lưu cấu hình TKQC'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
        );
      })()}
      <AdsKpiConfigModal
        open={kpiModalOpen}
        canManage={canManage}
        saving={savingKpiConfig}
        activeDatePreset={datePreset}
        config={optimizerConfig}
        overview={overview}
        onClose={() => setKpiModalOpen(false)}
        onSave={saveKpiConfig}
      />

      <AdsOptimizerDrawer
        open={drawerOpen}
        suppressEscape={kpiModalOpen || execDraft !== null}
        platform={platform}
        googleSubView={googleSubView}
        canAnalyze={canAnalyze}
        canManage={canManage}
        canMutateByProvider={canMutateByProvider}
        overview={effectiveOverview}
        selectedCampaignIds={drawerCampaignIds}
        config={optimizerConfig}
        skills={optimizerSkills}
        analyzing={analyzingAi}
        analysisResult={analysisResult}
        analysisError={analysisError}
        savingLessonId={savingLessonId}
        savedLessonIds={savedLessonIds}
        onClose={closeOptimizerDrawer}
        onRunPrompt={async (prompt) => { await runOptimizerPrompt(prompt); }}
        onSaveLesson={saveOptimizerLesson}
        onExecuteProposal={openProposalExecuteModal}
        onReconnectProvider={(target) => { void connectProviderAds(target); }}
        onOpenKpiConfig={() => setKpiModalOpen(true)}
      />

      <AdsCampaignExecuteModal
        open={execDraft !== null}
        draft={execDraft}
        submitting={execSubmitting}
        error={execError}
        formatCurrency={formatAdsCurrency}
        onClose={() => {
          if (!execSubmitting) {
            setExecDraft(null);
            setExecError(null);
          }
        }}
        onReconnectProvider={(target) => {
          setExecDraft(null);
          setExecError(null);
          void connectProviderAds(target);
        }}
        onConfirm={handleConfirmCampaignExecute}
      />
    </section>
  );
}

export default CustomerAdsHubPanel;
