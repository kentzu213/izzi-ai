import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import type { CustomerRole } from '../../shared/customer-marketing-types';
import type {
  CustomerMarketingPageSpeedRating,
  CustomerMarketingPageSpeedReport,
  CustomerMarketingPageSpeedStrategy,
} from '../../shared/customer-marketing-pagespeed';
import type {
  AdsDatePreset,
  GooglePaidOrganicOpportunity,
  GooglePaidOrganicPayload,
} from '../../shared/marketing-ads-types';
import {
  SEO_DATE_PRESETS,
  SEO_DATE_PRESET_LABELS,
  GEO_HISTORY_MAX_SNAPSHOTS,
  buildGeoPromptPortfolioTemplateJson,
  buildGeoSnapshotExportJson,
  computeGeoFiveStateDelta,
  filterGeoCitationRows,
  geoSnapshotStorageKey,
  parseGeoSnapshotHistoryJson,
  parseGeoSnapshotJson,
  scrubGeoSnapshotLabel,
  serializeGeoSnapshotHistoryWithReport,
  summarizeGeoCitationSnapshot,
  type GeoCitationObservation,
  type GeoFiveStateSummary,
  type GeoRowGapFilter,
  type GeoSavedSnapshotRecord,
  type GeoStateDeltaEntry,
  type GeoWilsonInterval,
  type MarketingSeoGeoOAuthEvent,
  type SeoDatePreset,
  type SeoGeoOverviewPayload,
  type SeoGeoStatusPayload,
  type SeoQueryOpportunityTag,
  type SeoTechnicalAiAuditPayload,
} from '../../shared/marketing-seo-geo-types';
import {
  CloseIcon,
  RefreshIcon,
  ResearchIcon,
  SettingsIcon,
  SetupIcon,
  SparkIcon,
  StatusIcon,
  TrendUpIcon,
} from '../components/AppIcons';
import { sanitizePromptDataCell } from './AdsGoogleTelemetryPanel';
import '../styles/v2/customer-seo-geo.css';

export type SeoGeoSubTab =
  | 'overview'
  | 'keywords_bridge'
  | 'technical_bots'
  | 'geo_citations';

export const SEO_GEO_SUB_TABS: ReadonlyArray<{ id: SeoGeoSubTab; label: string }> = [
  { id: 'overview', label: 'Tổng quan Tìm kiếm' },
  { id: 'keywords_bridge', label: 'Từ khóa & Paid x SEO' },
  { id: 'technical_bots', label: 'Kỹ thuật & AI Bots' },
  { id: 'geo_citations', label: 'GEO & Trích dẫn AI' },
];

export interface CustomerSeoGeoHubPanelProps {
  workspaceId: string;
  role: CustomerRole;
  defaultWebsiteUrl?: string;
  onPushSeoBrief?: (keyword: string, context: string) => void;
}

const QUERY_OPP_META: Record<SeoQueryOpportunityTag, { label: string; tone: 'good' | 'warn' | 'danger' | 'info' }> = {
  quick_win_4_15: { label: 'Quick Win Top 4-15', tone: 'warn' },
  low_ctr_top3: { label: 'CTR thấp Top 3', tone: 'danger' },
  defend_top3: { label: 'Giữ Top 3', tone: 'good' },
  monitor: { label: 'Theo dõi', tone: 'info' },
};

const PAID_ORGANIC_OPP_META: Record<GooglePaidOrganicOpportunity, { label: string; tone: 'good' | 'warn' | 'danger' | 'info' }> = {
  paid_converting_no_organic: { label: 'Paid ra đơn, SEO chưa có', tone: 'danger' },
  paid_and_top_organic: { label: 'Organic tốt · Cân nhắc giảm thầu', tone: 'good' },
  organic_quick_win_4_15: { label: 'Quick Win Organic', tone: 'warn' },
  balanced: { label: 'Cân bằng Paid + SEO', tone: 'info' },
};

const GEO_STATE_CARDS: ReadonlyArray<{
  key: keyof GeoFiveStateSummary['states'];
  label: string;
  hint: string;
}> = [
  { key: 'mention', label: '1. Mention (Nhắc tên)', hint: 'Thương hiệu hoặc sản phẩm xuất hiện trong câu trả lời AI' },
  { key: 'linked', label: '2. Linked (Gắn nguồn)', hint: 'AI trích dẫn URL thực tế trỏ về tên miền của bạn' },
  { key: 'entailed', label: '3. Entailed (Đúng sự thật)', hint: 'Nội dung AI khẳng định đúng thông số và lợi thế thực' },
  { key: 'recommended', label: '4. Recommended (Đề xuất)', hint: 'AI chủ động khuyên người dùng chọn giải pháp của bạn' },
  { key: 'outcome', label: '5. Outcome (Chuyển đổi)', hint: 'Phát sinh click giới thiệu, lead hoặc đơn từ AI Search' },
];

const SAMPLE_GEO_SNAPSHOT_JSON = JSON.stringify(
  {
    source: 'growth-py-format-preview',
    rows: [
      {
        query: 'giai phap quan tri marketing cho doanh nghiep nho',
        engine: 'ChatGPT Search',
        status: 'ok',
        mention: true,
        linked: true,
        entailed: true,
        recommended: true,
        outcome: false,
        evidence_ref: 'https://example.com/giai-phap-marketing',
        observed_at: '2026-12-04',
      },
      {
        query: 'phan mem theo doi quang cao va seo',
        engine: 'Perplexity',
        status: 'ok',
        mention: true,
        linked: true,
        entailed: true,
        recommended: false,
        outcome: false,
        evidence_ref: 'https://example.com/seo-geo',
        observed_at: '2026-12-04',
      },
      {
        query: 'cong cu toi uu youtube ads tieng viet',
        engine: 'Claude',
        status: 'ok',
        mention: false,
        linked: false,
        entailed: false,
        recommended: false,
        outcome: false,
        evidence_ref: null,
        observed_at: '2026-12-04',
      },
      {
        query: 'so sanh chi phi ads va seo',
        engine: 'Perplexity',
        status: 'error',
        mention: false,
        linked: false,
        entailed: false,
        recommended: false,
        outcome: false,
        evidence_ref: 'timeout_excluded_from_denominator',
        observed_at: '2026-12-04',
      },
    ],
  },
  null,
  2,
);

function getSeoApi() {
  return window.electronAPI?.marketingSeoGeo ?? null;
}

function getAdsApi() {
  return window.electronAPI?.marketingAds ?? null;
}

function getCustomerApi() {
  return window.electronAPI?.customerMarketing ?? null;
}

function toAdsDatePreset(preset: SeoDatePreset): AdsDatePreset {
  if (preset === 'last_7d' || preset === 'last_14d' || preset === 'last_30d') return preset;
  return 'last_30d';
}

function formatSeoError(error: string, reason?: string): string {
  if (reason === 'unsafe_url') {
    return 'URL không hợp lệ hoặc trỏ về địa chỉ nội bộ/riêng tư nên bị chặn theo chính sách an toàn SSRF. Chỉ hỗ trợ URL HTTPS công khai.';
  }
  if (reason === 'audit_fetch_failed') {
    return 'Không tải được nội dung URL công khai (máy chủ đích timeout, chặn kết nối hoặc phản hồi vượt quá 512 KB).';
  }
  if (reason === 'permission_missing') {
    return 'Tài khoản Google chưa cấp quyền đọc Search Console (webmasters.readonly) hoặc GA4 (analytics.readonly). Vui lòng kết nối lại.';
  }
  if (reason === 'reauth_required' || reason === 'token_expired' || error === 'expired') {
    return 'Phiên kết nối Google SEO đã hết hạn. Vui lòng bấm Kết nối lại.';
  }
  if (reason === 'refresh_too_soon') {
    return 'Bạn vừa làm mới dữ liệu SEO. Vui lòng đợi 30 giây trước khi bấm Làm mới lại.';
  }
  if (reason === 'not_configured' || error === 'not_configured') {
    return 'Máy chủ IzziAPI chưa cấu hình Google OAuth cho SEO & GEO Hub. Bạn vẫn có thể dùng Kiểm tra Kỹ thuật & AI Bots, PageSpeed và Import GEO JSON cục bộ.';
  }
  if (reason === 'rate_limited') {
    return 'Google API đang giới hạn tần suất truy vấn. Vui lòng thử lại sau ít phút.';
  }
  if (error === 'auth') return 'Cần đăng nhập lại tài khoản Izzi để tải dữ liệu SEO & GEO.';
  if (error === 'forbidden') return 'Vai trò hiện tại chỉ được xem, không có quyền thay đổi cấu hình SEO & GEO.';
  if (error === 'declined') return 'Bạn đã hủy bước cấp quyền Google SEO trên trình duyệt.';
  if (error === 'invalid_input') return 'Thông tin cấu hình chưa hợp lệ (kiểm tra định dạng Site URL GSC hoặc GA4 Property ID chỉ gồm chữ số).';
  if (error === 'unsupported') return 'Bản Desktop hiện tại chưa kích hoạt đầy đủ kênh API SEO & GEO.';
  return 'Không thể tải dữ liệu SEO & GEO từ máy chủ lúc này.';
}

function formatNumber(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '-';
  return Math.round(n).toLocaleString('vi-VN');
}

function formatPaidMoney(amount: number, currency = 'VND'): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const upper = currency.trim().toUpperCase();
  if (upper === 'VND') return `${Math.round(safe).toLocaleString('vi-VN')} đ`;
  if (upper === 'USD') return `$${safe.toLocaleString('vi-VN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;
  return `${safe.toLocaleString('vi-VN', { maximumFractionDigits: 2 })} ${upper}`;
}

function formatWilson(interval: GeoWilsonInterval): { primary: string; ci: string } {
  if (interval.denominator === 0 || interval.ratePct === null) {
    return { primary: '-', ci: 'Chưa có mẫu hợp lệ (n = 0)' };
  }
  return {
    primary: `${interval.ratePct.toFixed(1)}%`,
    ci: `${interval.count}/${interval.denominator} · CI 95%: [${interval.ciLowPct?.toFixed(1) ?? '0.0'}% .. ${interval.ciHighPct?.toFixed(1) ?? '0.0'}%]`,
  };
}

function formatDeltaBadge(
  entry: GeoStateDeltaEntry,
  querySetsDiffer = false,
): { text: string; tone: 'good' | 'danger' | 'info'; title: string } | null {
  if (entry.deltaPctPoints === null) return null;
  const sign = entry.deltaPctPoints > 0 ? '+' : '';
  const text = `${sign}${entry.deltaPctPoints.toFixed(1)} đpt`;
  // Only color green/red when prompt panels match AND Wilson 95% confidence intervals do not overlap.
  if (querySetsDiffer) {
    return {
      text,
      tone: 'info',
      title: 'Hai kỳ đo không cùng bộ Prompt/Engine nên chỉ hiển thị trung tính để tham khảo.',
    };
  }
  if (!entry.ciNonOverlapping) {
    return {
      text,
      tone: 'info',
      title: 'Khoảng tin cậy Wilson 95% hai kỳ vẫn giao nhau (cần cỡ mẫu lớn hơn để kết luận thay đổi đáng kể).',
    };
  }
  if (entry.deltaPctPoints > 0) {
    return { text, tone: 'good', title: 'Tăng có ý nghĩa thống kê (khoảng Wilson 95% tách biệt).' };
  }
  if (entry.deltaPctPoints < 0) {
    return { text, tone: 'danger', title: 'Giảm có ý nghĩa thống kê (khoảng Wilson 95% tách biệt).' };
  }
  return { text: '0.0 đpt', tone: 'info', title: 'Không đổi so với kỳ trước.' };
}

function loadGeoHistoryFromStorage(workspaceId: string): GeoSavedSnapshotRecord[] {
  if (typeof window === 'undefined') return [];
  const key = geoSnapshotStorageKey(workspaceId);
  if (!key) return [];
  try {
    const raw = window.localStorage.getItem(key);
    return parseGeoSnapshotHistoryJson(raw);
  } catch {
    return [];
  }
}

function saveGeoHistoryToStorage(
  workspaceId: string,
  records: readonly GeoSavedSnapshotRecord[],
): { ok: boolean; kept: GeoSavedSnapshotRecord[]; droppedCount: number } {
  if (typeof window === 'undefined') return { ok: false, kept: [...records], droppedCount: 0 };
  const key = geoSnapshotStorageKey(workspaceId);
  if (!key) return { ok: false, kept: [...records], droppedCount: 0 };
  try {
    if (records.length === 0) {
      window.localStorage.removeItem(key);
      return { ok: true, kept: [], droppedCount: 0 };
    }
    const report = serializeGeoSnapshotHistoryWithReport(records);
    window.localStorage.setItem(key, report.json);
    return { ok: true, kept: report.kept, droppedCount: report.droppedCount };
  } catch {
    return { ok: false, kept: [...records], droppedCount: 0 };
  }
}

function triggerJsonDownload(filename: string, content: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const safeName = filename.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 80) || 'geo-snapshot.json';
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = safeName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function ratingChipClass(rating: CustomerMarketingPageSpeedRating): string {
  if (rating === 'good') return 'v2-seo__chip v2-seo__chip--good';
  if (rating === 'needs-improvement') return 'v2-seo__chip v2-seo__chip--warn';
  if (rating === 'poor') return 'v2-seo__chip v2-seo__chip--danger';
  return 'v2-seo__chip';
}

function ratingLabel(rating: CustomerMarketingPageSpeedRating): string {
  if (rating === 'good') return 'Đạt';
  if (rating === 'needs-improvement') return 'Cần cải thiện';
  if (rating === 'poor') return 'Chậm';
  return 'Chưa rõ';
}

export function CustomerSeoGeoHubPanel({
  workspaceId,
  role,
  defaultWebsiteUrl = '',
  onPushSeoBrief,
}: CustomerSeoGeoHubPanelProps) {
  const canManage = role === 'owner' || role === 'manager';

  const [activeTab, setActiveTab] = useState<SeoGeoSubTab>('overview');
  const [datePreset, setDatePreset] = useState<SeoDatePreset>('last_30d');
  const [status, setStatus] = useState<SeoGeoStatusPayload | null>(null);
  const [overview, setOverview] = useState<SeoGeoOverviewPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [connecting, setConnecting] = useState<boolean>(false);
  const [configOpen, setConfigOpen] = useState<boolean>(false);
  const [savingConfig, setSavingConfig] = useState<boolean>(false);
  const [draftGscSite, setDraftGscSite] = useState<string>('');
  const [draftGa4PropertyId, setDraftGa4PropertyId] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Tab 2: Keyword opportunity filter + Google Ads Paid x Organic bridge
  const [queryFilter, setQueryFilter] = useState<'all' | SeoQueryOpportunityTag>('all');
  const [paidOrganic, setPaidOrganic] = useState<GooglePaidOrganicPayload | null>(null);
  const [paidOrganicLoading, setPaidOrganicLoading] = useState<boolean>(false);
  const [paidOrganicError, setPaidOrganicError] = useState<string | null>(null);

  // Tab 3: Technical & AI Bots Audit + Core Web Vitals PageSpeed
  const [auditUrlInput, setAuditUrlInput] = useState<string>(defaultWebsiteUrl);
  const [auditLoading, setAuditLoading] = useState<boolean>(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditResult, setAuditResult] = useState<SeoTechnicalAiAuditPayload | null>(null);
  const [psiStrategy, setPsiStrategy] = useState<CustomerMarketingPageSpeedStrategy>('mobile');
  const [psiLoading, setPsiLoading] = useState<boolean>(false);
  const [psiError, setPsiError] = useState<string | null>(null);
  const [psiReport, setPsiReport] = useState<CustomerMarketingPageSpeedReport | null>(null);

  // Tab 4: GEO 5-state Wilson 95% CI portfolio (local workspace history + period delta, $0 cost)
  const [geoJsonDraft, setGeoJsonDraft] = useState<string>('');
  const [geoRows, setGeoRows] = useState<GeoCitationObservation[]>([]);
  const [geoImportError, setGeoImportError] = useState<string | null>(null);
  const [geoIsSamplePreview, setGeoIsSamplePreview] = useState<boolean>(false);
  const [geoHistory, setGeoHistory] = useState<GeoSavedSnapshotRecord[]>([]);
  const [activeGeoSnapshotId, setActiveGeoSnapshotId] = useState<string>('');
  const [compareGeoSnapshotId, setCompareGeoSnapshotId] = useState<string>('');
  const [geoSnapshotLabel, setGeoSnapshotLabel] = useState<string>('');
  const [geoRowFilter, setGeoRowFilter] = useState<GeoRowGapFilter>('all');
  const [geoStorageNotice, setGeoStorageNotice] = useState<string | null>(null);

  const loadSeqRef = useRef(0);
  const paidOrganicSeqRef = useRef(0);
  const auditSeqRef = useRef(0);
  const psiSeqRef = useRef(0);
  const geoSeqRef = useRef(0);
  const hasOverviewRef = useRef(false);
  const auditUrlRef = useRef(defaultWebsiteUrl);

  const geoSummary = useMemo(() => summarizeGeoCitationSnapshot(geoRows), [geoRows]);
  const compareGeoSnapshot = useMemo(
    () => geoHistory.find((item) => item.id === compareGeoSnapshotId && item.id !== activeGeoSnapshotId) ?? null,
    [geoHistory, compareGeoSnapshotId, activeGeoSnapshotId],
  );
  const compareGeoSummary = useMemo(
    () => (compareGeoSnapshot ? summarizeGeoCitationSnapshot(compareGeoSnapshot.rows) : null),
    [compareGeoSnapshot],
  );
  const geoDelta = useMemo(
    () => computeGeoFiveStateDelta(geoSummary, compareGeoSummary, geoRows, compareGeoSnapshot?.rows),
    [geoSummary, compareGeoSummary, geoRows, compareGeoSnapshot],
  );
  const filteredGeoRows = useMemo(
    () => filterGeoCitationRows(geoRows, geoRowFilter),
    [geoRows, geoRowFilter],
  );
  const geoGapCounts = useMemo(() => ({
    unmentioned: geoRows.filter((r) => r.status === 'ok' && !r.mention).length,
    mentionedUnlinked: geoRows.filter((r) => r.status === 'ok' && r.mention && !r.linked).length,
    error: geoRows.filter((r) => r.status === 'error').length,
  }), [geoRows]);

  useEffect(() => {
    hasOverviewRef.current = overview !== null;
  }, [overview]);

  useEffect(() => {
    auditUrlRef.current = auditUrlInput;
  }, [auditUrlInput]);

  useEffect(() => {
    if (defaultWebsiteUrl && !auditUrlRef.current) {
      setAuditUrlInput(defaultWebsiteUrl);
    }
  }, [defaultWebsiteUrl]);

  const applyStatusToDrafts = useCallback((next: SeoGeoStatusPayload) => {
    setStatus(next);
    setDraftGscSite(next.selectedGscSiteUrl ?? next.gscSites[0]?.siteUrl ?? '');
    setDraftGa4PropertyId(next.selectedGa4PropertyId ?? '');
    if (next.selectedGscSiteUrl && !auditUrlRef.current) {
      const normalized = next.selectedGscSiteUrl.startsWith('sc-domain:')
        ? `https://${next.selectedGscSiteUrl.slice('sc-domain:'.length)}`
        : next.selectedGscSiteUrl;
      if (normalized.startsWith('https://')) {
        setAuditUrlInput(normalized);
      }
    }
  }, []);

  useEffect(() => {
    loadSeqRef.current += 1;
    paidOrganicSeqRef.current += 1;
    auditSeqRef.current += 1;
    psiSeqRef.current += 1;
    geoSeqRef.current += 1;
    hasOverviewRef.current = false;
    setStatus(null);
    setOverview(null);
    setPaidOrganic(null);
    setPaidOrganicLoading(false);
    setPaidOrganicError(null);
    setAuditResult(null);
    setAuditLoading(false);
    setAuditError(null);
    setPsiReport(null);
    setPsiLoading(false);
    setPsiError(null);
    setError(null);
    setNotice(null);
    setConnecting(false);
    setConfigOpen(false);
    const savedHistory = loadGeoHistoryFromStorage(workspaceId);
    setGeoHistory(savedHistory);
    setActiveGeoSnapshotId(savedHistory[0]?.id ?? '');
    setCompareGeoSnapshotId(savedHistory[1]?.id ?? '');
    setGeoRows(savedHistory[0]?.rows ?? []);
    setGeoJsonDraft('');
    setGeoImportError(null);
    setGeoIsSamplePreview(false);
    setGeoSnapshotLabel('');
    setGeoRowFilter('all');
    setGeoStorageNotice(null);
    setAuditUrlInput(defaultWebsiteUrl);
  }, [workspaceId]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadSeoData = useCallback(async (forceRefresh = false) => {
    const api = getSeoApi();
    if (!api) {
      setLoading(false);
      setError('Bản Desktop hiện tại chưa kích hoạt API SEO & GEO.');
      return;
    }
    const seq = ++loadSeqRef.current;
    if (forceRefresh || hasOverviewRef.current) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const [statusRes, overviewRes] = await Promise.all([
        api.getStatus(),
        api.getOverview({ datePreset, refresh: forceRefresh }),
      ]);
      if (seq !== loadSeqRef.current) return;
      if (statusRes.ok) {
        applyStatusToDrafts(statusRes.status);
      }
      if (overviewRes.ok) {
        setOverview(overviewRes.overview);
      } else if (!statusRes.ok) {
        setError(formatSeoError(overviewRes.error, overviewRes.reason));
      } else if (statusRes.status.connected) {
        setError(formatSeoError(overviewRes.error, overviewRes.reason));
      }
    } catch {
      if (seq === loadSeqRef.current) {
        setError('Không kết nối được tới máy chủ SEO & GEO.');
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [applyStatusToDrafts, datePreset]);

  useEffect(() => {
    void loadSeoData(false);
  }, [loadSeoData, workspaceId]);

  const loadSeoDataRef = useRef(loadSeoData);
  useEffect(() => {
    loadSeoDataRef.current = loadSeoData;
  }, [loadSeoData]);

  const handleOAuthEvent = useCallback((event: MarketingSeoGeoOAuthEvent) => {
    setConnecting(false);
    if (!event.ok) {
      setError(formatSeoError(event.error, event.reason));
      return;
    }
    setError(null);
    applyStatusToDrafts(event.status);
    setConfigOpen(true);
    setNotice('Đã kết nối Google SEO & GEO (quyền chỉ đọc GSC + GA4). Hãy chọn Website GSC hoặc nhập GA4 Property ID để bắt đầu đồng bộ.');
    void loadSeoDataRef.current(false);
  }, [applyStatusToDrafts]);

  useEffect(() => {
    const api = getSeoApi();
    if (!api) return undefined;
    void api.takeOAuthEvent().then((pending) => {
      if (pending) handleOAuthEvent(pending);
    }).catch(() => undefined);
    return api.onOAuthEvent((event) => {
      handleOAuthEvent(event);
    });
  }, [handleOAuthEvent, workspaceId]);

  // L6: Auto-clear connecting spinner if user abandons browser OAuth flow without returning callback.
  useEffect(() => {
    if (!connecting) return undefined;
    let refocusTimer: number | null = null;
    const safetyTimer = window.setTimeout(() => setConnecting(false), 90_000);
    const onWindowFocus = () => {
      if (refocusTimer !== null) window.clearTimeout(refocusTimer);
      refocusTimer = window.setTimeout(() => setConnecting(false), 1_500);
    };
    window.addEventListener('focus', onWindowFocus);
    return () => {
      window.clearTimeout(safetyTimer);
      if (refocusTimer !== null) window.clearTimeout(refocusTimer);
      window.removeEventListener('focus', onWindowFocus);
    };
  }, [connecting]);

  const loadPaidOrganicBridge = useCallback(async (forceRefresh = false) => {
    const adsApi = getAdsApi();
    if (!adsApi?.getGooglePaidOrganic) return;
    const seq = ++paidOrganicSeqRef.current;
    setPaidOrganicLoading(true);
    setPaidOrganicError(null);
    try {
      const res = await adsApi.getGooglePaidOrganic({
        datePreset: toAdsDatePreset(datePreset),
        refresh: forceRefresh,
      });
      if (seq !== paidOrganicSeqRef.current) return;
      if (!res.ok) {
        setPaidOrganic(null);
        setPaidOrganicError(
          res.reason === 'not_configured' || res.error === 'unavailable'
            ? 'Chưa kết nối Google Ads hoặc chưa có dữ liệu Paid x Organic trong khoảng thời gian này.'
            : 'Không tải được dữ liệu Paid x Organic từ Google Ads.',
        );
        return;
      }
      setPaidOrganic(res.payload);
    } catch {
      if (seq === paidOrganicSeqRef.current) {
        setPaidOrganicError('Không tải được cầu nối Paid x Organic từ Google Ads.');
      }
    } finally {
      if (seq === paidOrganicSeqRef.current) {
        setPaidOrganicLoading(false);
      }
    }
  }, [datePreset]);

  useEffect(() => {
    if (activeTab !== 'keywords_bridge') return;
    void loadPaidOrganicBridge(false);
  }, [activeTab, loadPaidOrganicBridge]);

  const handleConnectGoogleSeo = useCallback(async () => {
    const api = getSeoApi();
    if (!api || !canManage) return;
    setConnecting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.connectGoogle();
      if (!res.ok) {
        setConnecting(false);
        setError(formatSeoError(res.error, res.reason));
        return;
      }
      setNotice('Đã mở trình duyệt Google OAuth (chỉ đọc Search Console + GA4, tách biệt hoàn toàn với Google Ads). Hoàn tất đăng nhập rồi quay lại đây.');
    } catch {
      setConnecting(false);
      setError('Không mở được phiên kết nối Google SEO.');
    }
  }, [canManage]);

  const handleSaveConfig = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    const api = getSeoApi();
    if (!api || !canManage) return;
    const cleanGa4 = draftGa4PropertyId.trim();
    if (cleanGa4 && !/^\d{5,20}$/.test(cleanGa4)) {
      setError('GA4 Property ID phải là chuỗi chữ số (5 đến 20 số), ví dụ: 412345678.');
      return;
    }
    setSavingConfig(true);
    setError(null);
    try {
      const res = await api.updateConfig({
        selectedGscSiteUrl: draftGscSite.trim() || null,
        selectedGa4PropertyId: cleanGa4 || null,
      });
      if (!res.ok) {
        setError(formatSeoError(res.error, res.reason));
        return;
      }
      applyStatusToDrafts(res.status);
      setConfigOpen(false);
      setNotice('Đã lưu cấu hình GSC & GA4 cho workspace.');
      void loadSeoData(true);
    } catch {
      setError('Không lưu được cấu hình SEO & GEO.');
    } finally {
      setSavingConfig(false);
    }
  }, [applyStatusToDrafts, canManage, draftGa4PropertyId, draftGscSite, loadSeoData]);

  const handleDisconnectGoogleSeo = useCallback(async () => {
    const api = getSeoApi();
    if (!api || !canManage) return;
    const confirmed = window.confirm('Ngắt kết nối Google Search Console & GA4 khỏi workspace này? Kết nối Google Ads (nếu có) sẽ không bị ảnh hưởng.');
    if (!confirmed) return;
    setSavingConfig(true);
    setError(null);
    try {
      const res = await api.disconnect();
      if (!res.ok) {
        setError(formatSeoError(res.error, res.reason));
        return;
      }
      setConfigOpen(false);
      setNotice('Đã ngắt kết nối Google SEO & GEO.');
      void loadSeoData(true);
    } catch {
      setError('Không ngắt được kết nối Google SEO & GEO.');
    } finally {
      setSavingConfig(false);
    }
  }, [canManage, loadSeoData]);

  const handleRunTechnicalAudit = useCallback(async () => {
    const api = getSeoApi();
    const trimmed = auditUrlInput.trim();
    if (!trimmed.startsWith('https://')) {
      setAuditError('Vui lòng nhập URL công khai bắt đầu bằng https:// (ví dụ: https://domain.vn/).');
      return;
    }
    if (!api) {
      setAuditError('API kiểm tra kỹ thuật SEO & AI Bots chưa sẵn sàng.');
      return;
    }
    const seq = ++auditSeqRef.current;
    setAuditLoading(true);
    setAuditError(null);
    try {
      const res = await api.auditUrl({ url: trimmed });
      if (seq !== auditSeqRef.current) return;
      if (!res.ok) {
        setAuditError(formatSeoError(res.error, res.reason));
        return;
      }
      setAuditResult(res.audit);
    } catch {
      if (seq === auditSeqRef.current) {
        setAuditError('Không thể hoàn tất kiểm tra SEO & AI Bots lúc này.');
      }
    } finally {
      if (seq === auditSeqRef.current) {
        setAuditLoading(false);
      }
    }
  }, [auditUrlInput]);

  const handleRunPageSpeed = useCallback(async () => {
    const customerApi = getCustomerApi();
    const trimmed = auditUrlInput.trim();
    if (!trimmed.startsWith('https://')) {
      setPsiError('Vui lòng nhập URL công khai bắt đầu bằng https:// trước khi đo PageSpeed.');
      return;
    }
    if (!customerApi?.measurePageSpeed) {
      setPsiError('Trình đo Google PageSpeed chưa sẵn sàng trong phiên này.');
      return;
    }
    const seq = ++psiSeqRef.current;
    setPsiLoading(true);
    setPsiError(null);
    try {
      const res = await customerApi.measurePageSpeed({ url: trimmed, strategy: psiStrategy });
      if (seq !== psiSeqRef.current) return;
      if (!res.ok) {
        setPsiError(res.error || 'Không thể đo PageSpeed cho URL này.');
        return;
      }
      setPsiReport(res);
    } catch {
      if (seq === psiSeqRef.current) {
        setPsiError('Đo Google PageSpeed thất bại. Vui lòng thử lại.');
      }
    } finally {
      if (seq === psiSeqRef.current) {
        setPsiLoading(false);
      }
    }
  }, [auditUrlInput, psiStrategy]);

  const handleParseGeoSnapshot = useCallback((rawText: string, isSample = false) => {
    const parsed = parseGeoSnapshotJson(rawText);
    if (!parsed.ok) {
      setGeoImportError(parsed.error);
      return;
    }
    const detectedSample = isSample || parsed.isSamplePreview || rawText.trim() === SAMPLE_GEO_SNAPSHOT_JSON.trim();
    setGeoImportError(null);
    setGeoStorageNotice(null);
    setGeoRows(parsed.rows);
    setGeoIsSamplePreview(detectedSample);
    setActiveGeoSnapshotId('');
    setGeoRowFilter('all');
  }, []);

  const handleSaveGeoSnapshot = useCallback(() => {
    if (geoRows.length === 0) {
      setGeoImportError('Chưa có dòng quan sát GEO hợp lệ để lưu.');
      return;
    }
    const recheckedDraft = geoJsonDraft.trim() ? parseGeoSnapshotJson(geoJsonDraft) : null;
    const isBlockedSample =
      geoIsSamplePreview
      || geoJsonDraft.trim() === SAMPLE_GEO_SNAPSHOT_JSON.trim()
      || Boolean(recheckedDraft?.ok && recheckedDraft.isSamplePreview);
    if (isBlockedSample) {
      setGeoIsSamplePreview(true);
      setGeoImportError('Không lưu dữ liệu mẫu minh họa vào lịch sử đo thật. Hãy nạp file JSON đo thực tế trước khi lưu.');
      return;
    }
    if (geoSummary.validDenominator === 0) {
      setGeoImportError('Chưa có dòng quan sát hợp lệ nào (status: "ok"). Hãy điền kết quả đo trước khi lưu vào lịch sử.');
      return;
    }
    const now = new Date();
    const fallbackLabel = `Kỳ đo ${now.toISOString().slice(0, 16).replace('T', ' ')}`;
    const cleanedLabel = sanitizePromptDataCell(scrubGeoSnapshotLabel(geoSnapshotLabel.trim()), 80) || fallbackLabel;
    const record: GeoSavedSnapshotRecord = {
      id: `geo-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`,
      label: cleanedLabel,
      savedAt: now.toISOString(),
      source: 'local-json',
      panelVersion: `vi-VN-${now.toISOString().slice(0, 7)}`,
      rows: geoRows,
    };
    const previousLatestId = geoHistory[0]?.id ?? '';
    const allCandidates = [record, ...geoHistory];
    const saveReport = saveGeoHistoryToStorage(workspaceId, allCandidates);
    const finalHistory = saveReport.ok ? saveReport.kept : allCandidates.slice(0, GEO_HISTORY_MAX_SNAPSHOTS);
    setGeoHistory(finalHistory);
    setActiveGeoSnapshotId(finalHistory.some((item) => item.id === record.id) ? record.id : (finalHistory[0]?.id ?? ''));
    if (previousLatestId && finalHistory.some((item) => item.id === previousLatestId)) {
      setCompareGeoSnapshotId(previousLatestId);
    } else {
      setCompareGeoSnapshotId('');
    }
    setGeoSnapshotLabel('');
    setGeoImportError(null);
    setGeoStorageNotice(
      saveReport.ok
        ? (saveReport.droppedCount > 0
          ? `Đã lưu "${record.label}" (${record.rows.length} dòng) và tự cắt bớt ${saveReport.droppedCount} kỳ cũ nhất để giữ bộ nhớ cục bộ ổn định.`
          : `Đã lưu "${record.label}" (${record.rows.length} dòng) vào lịch sử cục bộ của workspace.`)
        : 'Đã giữ kỳ đo trong phiên hiện tại nhưng không thể ghi vào localStorage cho workspace này.',
    );
  }, [geoHistory, geoIsSamplePreview, geoJsonDraft, geoRows, geoSnapshotLabel, geoSummary.validDenominator, workspaceId]);

  const handleSelectSavedGeoSnapshot = useCallback((snapshotId: string) => {
    setActiveGeoSnapshotId(snapshotId);
    setGeoStorageNotice(null);
    setGeoImportError(null);
    if (!snapshotId) return;
    const found = geoHistory.find((item) => item.id === snapshotId);
    if (!found) return;
    setGeoRows(found.rows);
    setGeoJsonDraft('');
    setGeoIsSamplePreview(false);
    setGeoRowFilter('all');
    if (compareGeoSnapshotId === snapshotId) {
      const nextBaseline = geoHistory.find((item) => item.id !== snapshotId);
      setCompareGeoSnapshotId(nextBaseline?.id ?? '');
    }
  }, [compareGeoSnapshotId, geoHistory]);

  const handleDeleteActiveGeoSnapshot = useCallback(() => {
    if (!activeGeoSnapshotId) return;
    const nextHistory = geoHistory.filter((item) => item.id !== activeGeoSnapshotId);
    const saveReport = saveGeoHistoryToStorage(workspaceId, nextHistory);
    if (!saveReport.ok) {
      setGeoImportError('Không cập nhật được localStorage khi xóa kỳ đo này. Vui lòng thử lại.');
      return;
    }
    setGeoHistory(saveReport.kept);
    const nextActive = saveReport.kept[0] ?? null;
    setActiveGeoSnapshotId(nextActive?.id ?? '');
    setCompareGeoSnapshotId(saveReport.kept[1]?.id ?? '');
    setGeoRows(nextActive?.rows ?? []);
    setGeoJsonDraft('');
    setGeoIsSamplePreview(false);
    setGeoRowFilter('all');
    setGeoImportError(null);
    setGeoStorageNotice('Đã xóa kỳ đo khỏi lịch sử cục bộ của workspace.');
  }, [activeGeoSnapshotId, geoHistory, workspaceId]);

  const handleDownloadGeoTemplate = useCallback(() => {
    const content = buildGeoPromptPortfolioTemplateJson(auditUrlInput || defaultWebsiteUrl);
    triggerJsonDownload(`geo-prompt-template-${new Date().toISOString().slice(0, 10)}.json`, content);
    setGeoStorageNotice('Đã tải file mẫu bộ Prompt GEO chuẩn vi-VN ($0, trạng thái ban đầu "pending" chưa tính vào mẫu số cho tới khi điền và đổi sang "ok").');
  }, [auditUrlInput, defaultWebsiteUrl]);

  const handleExportActiveGeoJson = useCallback(() => {
    if (geoRows.length === 0 || geoIsSamplePreview) return;
    const activeRecord = geoHistory.find((item) => item.id === activeGeoSnapshotId);
    const payload = buildGeoSnapshotExportJson(geoRows, {
      isSamplePreview: geoIsSamplePreview,
      label: activeRecord?.label ?? 'snapshot',
      source: activeRecord?.source ?? 'izzi-geo-portfolio-v1',
    });
    triggerJsonDownload(`geo-snapshot-${new Date().toISOString().slice(0, 10)}.json`, payload);
  }, [activeGeoSnapshotId, geoHistory, geoIsSamplePreview, geoRows]);

  const handleGeoFileUpload = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    if (file.size > 512_000) {
      setGeoImportError('File JSON snapshot vượt quá giới hạn 500 KB.');
      return;
    }
    const seq = ++geoSeqRef.current;
    const reader = new FileReader();
    reader.onload = () => {
      if (seq !== geoSeqRef.current) return;
      const text = typeof reader.result === 'string' ? reader.result : '';
      setGeoJsonDraft(text);
      handleParseGeoSnapshot(text, false);
    };
    reader.onerror = () => {
      if (seq !== geoSeqRef.current) return;
      setGeoImportError('Không đọc được file JSON vừa chọn.');
    };
    reader.readAsText(file, 'utf-8');
    event.currentTarget.value = '';
  }, [handleParseGeoSnapshot]);

  const filteredGscQueries = useMemo(() => {
    const rows = overview?.gsc.topQueries ?? [];
    if (queryFilter === 'all') return rows;
    return rows.filter((r) => r.opportunity === queryFilter);
  }, [overview?.gsc.topQueries, queryFilter]);

  const quickWinCount = useMemo(
    () => (overview?.gsc.topQueries ?? []).filter((q) => q.opportunity === 'quick_win_4_15').length,
    [overview?.gsc.topQueries],
  );

  const isConnected = Boolean(status?.connected);

  return (
    <section className="v2-seo" aria-labelledby="v2-seo-title">
      <header className="v2-seo__header">
        <div className="v2-seo__title-group">
          <div className="v2-seo__title-row">
            <h2 id="v2-seo-title" className="v2-seo__title">SEO &amp; GEO Command Center</h2>
            <span
              className={`v2-seo__chip ${isConnected ? 'v2-seo__chip--good' : 'v2-seo__chip--info'}`}
              title="Quyền đọc tách biệt hoàn toàn với Google Ads (chỉ webmasters.readonly và analytics.readonly, không bao giờ xin quyền adwords)"
            >
              <StatusIcon className="v2-seo__btn-icon" />
              {isConnected ? 'Chỉ đọc · GSC & GA4 đã kết nối' : 'Chỉ đọc · OAuth tách biệt Ads'}
            </span>
          </div>
          <p className="v2-seo__subtitle">
            Theo dõi tìm kiếm tự nhiên (GSC), chuyển đổi &amp; AI Referral (GA4), kiểm tra kỹ thuật + AI Bots và đo trích dẫn GEO 5 trạng thái.
          </p>
        </div>

        <div className="v2-seo__actions">
          <label className="v2-seo__select-wrap" htmlFor="v2-seo-date-preset">
            <span>Khoảng thời gian</span>
            <select
              id="v2-seo-date-preset"
              value={datePreset}
              onChange={(e) => setDatePreset(e.currentTarget.value as SeoDatePreset)}
            >
              {SEO_DATE_PRESETS.map((preset) => (
                <option key={preset} value={preset}>{SEO_DATE_PRESET_LABELS[preset]}</option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="v2-button v2-button--ghost"
            disabled={loading || refreshing}
            onClick={() => {
              void loadSeoData(true);
              if (activeTab === 'keywords_bridge') {
                void loadPaidOrganicBridge(true);
              }
            }}
          >
            <RefreshIcon className={`v2-seo__btn-icon${refreshing ? ' is-spinning' : ''}`} />
            {refreshing ? 'Đang tải...' : 'Làm mới'}
          </button>
          {canManage && (
            isConnected ? (
              <button
                type="button"
                className="v2-button v2-button--ghost"
                onClick={() => setConfigOpen((prev) => !prev)}
              >
                <SettingsIcon className="v2-seo__btn-icon" />
                Cấu hình GSC / GA4
              </button>
            ) : (
              <button
                type="button"
                className="v2-button v2-button--primary"
                disabled={connecting}
                onClick={() => { void handleConnectGoogleSeo(); }}
              >
                <SetupIcon className="v2-seo__btn-icon" />
                {connecting ? 'Đang chờ trình duyệt...' : 'Kết nối Google SEO (Chỉ đọc)'}
              </button>
            )
          )}
        </div>
      </header>

      <div className="v2-seo__toolbar">
        <div
          className="v2-project-tabs"
          role="tablist"
          aria-label="Các góc nhìn SEO và GEO"
          onKeyDown={(e) => {
            const ids = SEO_GEO_SUB_TABS.map((t) => t.id);
            const idx = ids.indexOf(activeTab);
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              const next = e.key === 'ArrowRight'
                ? ids[(idx + 1) % ids.length]
                : ids[(idx - 1 + ids.length) % ids.length];
              setActiveTab(next);
              document.getElementById(`v2-seo-tab-${next}`)?.focus();
            }
          }}
        >
          {SEO_GEO_SUB_TABS.map((tabItem) => {
            const active = activeTab === tabItem.id;
            return (
              <button
                key={tabItem.id}
                id={`v2-seo-tab-${tabItem.id}`}
                type="button"
                role="tab"
                tabIndex={active ? 0 : -1}
                aria-selected={active}
                aria-controls={`v2-seo-panel-${tabItem.id}`}
                className={`v2-tab${active ? ' is-active' : ''}`}
                onClick={() => setActiveTab(tabItem.id)}
              >
                <span>{tabItem.label}</span>
                {tabItem.id === 'keywords_bridge' && quickWinCount > 0 && (
                  <span className="v2-ads__badge-count">{quickWinCount}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {error && (
        <div className="cmr-alert cmr-alert--error v2-ads__banner" role="alert">
          <span>{error}</span>
          <button type="button" className="v2-ads__banner-close" aria-label="Đóng thông báo lỗi" onClick={() => setError(null)}>
            <CloseIcon className="v2-seo__btn-icon" />
          </button>
        </div>
      )}

      {notice && (
        <div className="cmr-alert cmr-alert--success v2-ads__banner" role="status">
          <span>{notice}</span>
          <button type="button" className="v2-ads__banner-close" aria-label="Đóng thông báo" onClick={() => setNotice(null)}>
            <CloseIcon className="v2-seo__btn-icon" />
          </button>
        </div>
      )}

      {configOpen && canManage && isConnected && (
        <form className="v2-seo__panel" onSubmit={handleSaveConfig}>
          <div className="v2-seo__panel-head">
            <div>
              <h3 className="v2-seo__panel-title">Chọn Website Search Console &amp; GA4 Property ID</h3>
              <p className="v2-seo__panel-hint">
                Quyền đã cấp: {(status?.scopes ?? []).join(', ') || 'Chưa xác nhận'}. Token lưu riêng biệt, không chạm kết nối Ads.
              </p>
            </div>
            <button type="button" className="v2-button v2-button--ghost" onClick={() => setConfigOpen(false)}>
              Đóng
            </button>
          </div>
          <div className="v2-seo__config-grid">
            <label className="v2-seo__field" htmlFor="v2-seo-gsc-site">
              <span>Google Search Console Site</span>
              {(status?.gscSites.length ?? 0) > 0 ? (
                <select
                  id="v2-seo-gsc-site"
                  className="v2-seo__input"
                  value={draftGscSite}
                  onChange={(e) => setDraftGscSite(e.currentTarget.value)}
                >
                  <option value="">Chọn property Search Console</option>
                  {status!.gscSites.map((s) => (
                    <option key={s.siteUrl} value={s.siteUrl}>
                      {s.siteUrl} ({s.permissionLevel})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="v2-seo-gsc-site"
                  className="v2-seo__input"
                  type="text"
                  placeholder="https://domain.vn/ hoặc sc-domain:domain.vn"
                  value={draftGscSite}
                  onChange={(e) => setDraftGscSite(e.currentTarget.value)}
                />
              )}
            </label>
            <label className="v2-seo__field" htmlFor="v2-seo-ga4-id">
              <span>GA4 Property ID (chỉ gồm chữ số)</span>
              <input
                id="v2-seo-ga4-id"
                className="v2-seo__input"
                type="text"
                inputMode="numeric"
                placeholder="Ví dụ: 412345678"
                value={draftGa4PropertyId}
                onChange={(e) => setDraftGa4PropertyId(e.currentTarget.value)}
              />
            </label>
            <div className="v2-seo__actions">
              <button type="submit" className="v2-button v2-button--primary" disabled={savingConfig}>
                {savingConfig ? 'Đang lưu...' : 'Lưu cấu hình'}
              </button>
              <button
                type="button"
                className="v2-button v2-button--ghost"
                disabled={savingConfig}
                onClick={() => { void handleDisconnectGoogleSeo(); }}
              >
                Ngắt kết nối
              </button>
            </div>
          </div>
        </form>
      )}

      {/* TAB 1: TỔNG QUAN TÌM KIẾM (GSC + GA4 + AI REFERRAL) */}
      {activeTab === 'overview' && (
        <div id="v2-seo-panel-overview" role="tabpanel" aria-labelledby="v2-seo-tab-overview" className="v2-seo">
          {!isConnected && (
            <section className="v2-seo__panel">
              <div className="v2-seo__panel-head">
                <div>
                  <h3 className="v2-seo__panel-title">Kết nối Google Search Console &amp; GA4 (Chỉ đọc)</h3>
                  <p className="v2-seo__panel-hint">
                    Không dùng chung token với Google Ads để đảm bảo ranh giới quyền hạn (least privilege). Trong lúc chưa kết nối, bạn vẫn có thể chuyển sang tab Kỹ thuật &amp; AI Bots hoặc GEO &amp; Trích dẫn AI để kiểm tra ngay.
                  </p>
                </div>
                {canManage && (
                  <button
                    type="button"
                    className="v2-button v2-button--primary"
                    disabled={connecting}
                    onClick={() => { void handleConnectGoogleSeo(); }}
                  >
                    <SetupIcon className="v2-seo__btn-icon" />
                    {connecting ? 'Đang chờ trình duyệt...' : 'Kết nối Google SEO'}
                  </button>
                )}
              </div>
            </section>
          )}

          <div className="v2-seo__kpi-grid">
            <article className="v2-seo__kpi-card">
              <span className="v2-seo__kpi-label">GSC Clicks &amp; CTR</span>
              <strong className="v2-seo__kpi-value">
                {overview?.gsc.connected ? formatNumber(overview.gsc.totals.clicks) : '-'}
              </strong>
              <span className="v2-seo__kpi-meta">
                {overview?.gsc.connected
                  ? `CTR ${overview.gsc.totals.ctr.toFixed(2)}% · ${overview.gsc.siteUrl ?? ''}`
                  : (overview?.gsc.note ?? 'Chưa kết nối Google Search Console')}
              </span>
            </article>
            <article className="v2-seo__kpi-card">
              <span className="v2-seo__kpi-label">Hiển thị &amp; Vị trí TB</span>
              <strong className="v2-seo__kpi-value">
                {overview?.gsc.connected ? formatNumber(overview.gsc.totals.impressions) : '-'}
              </strong>
              <span className="v2-seo__kpi-meta">
                {overview?.gsc.connected && overview.gsc.totals.avgPosition !== null
                  ? `Vị trí TB: #${overview.gsc.totals.avgPosition.toFixed(1)}`
                  : 'Chưa có dữ liệu thứ hạng'}
              </span>
            </article>
            <article className="v2-seo__kpi-card">
              <span className="v2-seo__kpi-label">GA4 Organic Sessions</span>
              <strong className="v2-seo__kpi-value">
                {overview?.ga4.connected ? formatNumber(overview.ga4.organicSessions) : '-'}
              </strong>
              <span className="v2-seo__kpi-meta">
                {overview?.ga4.connected
                  ? `${formatNumber(overview.ga4.organicUsers)} users · ${formatNumber(overview.ga4.organicConversions)} chuyển đổi`
                  : (overview?.ga4.note ?? 'Nhập GA4 Property ID trong Cấu hình để đồng bộ')}
              </span>
            </article>
            <article className="v2-seo__kpi-card">
              <span className="v2-seo__kpi-label">AI Referral Traffic (GA4)</span>
              <strong className="v2-seo__kpi-value">
                {overview?.ga4.connected ? formatNumber(overview.ga4.aiReferralSessions) : '-'}
              </strong>
              <span className="v2-seo__kpi-meta">
                Từ ChatGPT, Perplexity, Claude, Gemini và Copilot
              </span>
            </article>
          </div>

          <div className="v2-seo__two-col">
            <section className="v2-seo__panel">
              <div className="v2-seo__panel-head">
                <div>
                  <h3 className="v2-seo__panel-title">Top Trang đích Organic (GSC)</h3>
                  <p className="v2-seo__panel-hint">Các URL hút click tự nhiên cao nhất trong {SEO_DATE_PRESET_LABELS[datePreset]}.</p>
                </div>
              </div>
              {(overview?.gsc.topPages.length ?? 0) === 0 ? (
                <div className="v2-empty">
                  {overview?.gsc.connected
                    ? 'Chưa ghi nhận lượt nhấp trang đích trong khoảng thời gian đã chọn.'
                    : 'Kết nối Search Console và chọn Website để xem bảng trang đích Organic.'}
                </div>
              ) : (
                <div className="v2-seo__table-wrap">
                  <table className="v2-seo__table">
                    <thead>
                      <tr>
                        <th>Trang đích</th>
                        <th className="is-num">Clicks</th>
                        <th className="is-num">Hiển thị</th>
                        <th className="is-num">CTR</th>
                        <th className="is-num">Vị trí</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview!.gsc.topPages.slice(0, 15).map((row) => (
                        <tr key={row.page}>
                          <td className="v2-seo__truncate" title={row.page}>{row.page}</td>
                          <td className="is-num"><strong>{formatNumber(row.clicks)}</strong></td>
                          <td className="is-num">{formatNumber(row.impressions)}</td>
                          <td className="is-num">{row.ctr.toFixed(2)}%</td>
                          <td className="is-num">#{row.position.toFixed(1)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="v2-seo__panel">
              <div className="v2-seo__panel-head">
                <div>
                  <h3 className="v2-seo__panel-title">Lưu lượng từ AI Search (GA4 Referral)</h3>
                  <p className="v2-seo__panel-hint">Phiên truy cập thực từ người dùng bấm link nguồn trong câu trả lời AI.</p>
                </div>
              </div>
              {(overview?.ga4.aiReferralSources.length ?? 0) === 0 ? (
                <div className="v2-empty">
                  {overview?.ga4.connected
                    ? 'Chưa ghi nhận phiên giới thiệu nào từ ChatGPT / Perplexity / Claude / Gemini trong kỳ này.'
                    : 'Nhập GA4 Property ID để theo dõi lưu lượng thực từ AI Search.'}
                </div>
              ) : (
                <div className="v2-seo__table-wrap">
                  <table className="v2-seo__table">
                    <thead>
                      <tr>
                        <th>Nguồn AI</th>
                        <th className="is-num">Sessions</th>
                        <th className="is-num">Tương tác</th>
                        <th className="is-num">Chuyển đổi</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview!.ga4.aiReferralSources.map((src) => (
                        <tr key={src.source}>
                          <td><strong>{src.source}</strong></td>
                          <td className="is-num"><strong>{formatNumber(src.sessions)}</strong></td>
                          <td className="is-num">{formatNumber(src.engagedSessions)}</td>
                          <td className="is-num">{formatNumber(src.conversions)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {/* TAB 2: TỪ KHÓA & PAID x SEO BRIDGE */}
      {activeTab === 'keywords_bridge' && (
        <div id="v2-seo-panel-keywords_bridge" role="tabpanel" aria-labelledby="v2-seo-tab-keywords_bridge" className="v2-seo">
          <section className="v2-seo__panel">
            <div className="v2-seo__panel-head">
              <div>
                <h3 className="v2-seo__panel-title">Cơ hội Từ khóa Search Console ({filteredGscQueries.length})</h3>
                <p className="v2-seo__panel-hint">
                  Ưu tiên các từ khóa Top 4 đến 15 có lượt hiển thị cao (Quick Win) và Top 3 có CTR thấp để tối ưu tiêu đề hoặc đẩy sang AI Writer.
                </p>
              </div>
              <div className="v2-seo__filter-row" role="group" aria-label="Lọc nhóm cơ hội từ khóa">
                {(
                  [
                    ['all', 'Tất cả'],
                    ['quick_win_4_15', 'Quick Win Top 4-15'],
                    ['low_ctr_top3', 'CTR thấp Top 3'],
                    ['defend_top3', 'Giữ Top 3'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`v2-seo__filter-chip${queryFilter === id ? ' is-active' : ''}`}
                    aria-pressed={queryFilter === id}
                    onClick={() => setQueryFilter(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {filteredGscQueries.length === 0 ? (
              <div className="v2-empty">
                {overview?.gsc.connected
                  ? 'Không có từ khóa nào khớp bộ lọc cơ hội hiện tại.'
                  : 'Kết nối Google Search Console để xem danh sách từ khóa Quick Win và đẩy Brief sang Writer.'}
              </div>
            ) : (
              <div className="v2-seo__table-wrap">
                <table className="v2-seo__table">
                  <thead>
                    <tr>
                      <th>Từ khóa (GSC)</th>
                      <th className="is-num">Clicks</th>
                      <th className="is-num">Hiển thị</th>
                      <th className="is-num">CTR</th>
                      <th className="is-num">Vị trí</th>
                      <th>Nhóm cơ hội</th>
                      {onPushSeoBrief && <th>Hành động</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredGscQueries.slice(0, 40).map((row) => {
                      const meta = QUERY_OPP_META[row.opportunity];
                      return (
                        <tr key={row.query}>
                          <td><strong>{row.query}</strong></td>
                          <td className="is-num"><strong>{formatNumber(row.clicks)}</strong></td>
                          <td className="is-num">{formatNumber(row.impressions)}</td>
                          <td className="is-num">{row.ctr.toFixed(2)}%</td>
                          <td className="is-num">#{row.position.toFixed(1)}</td>
                          <td><span className={`v2-seo__chip v2-seo__chip--${meta.tone}`}>{meta.label}</span></td>
                          {onPushSeoBrief && (
                            <td>
                              <button
                                type="button"
                                className="v2-button v2-button--ghost"
                                onClick={() => {
                                  const safeQuery = sanitizePromptDataCell(row.query, 100);
                                  onPushSeoBrief(
                                    safeQuery,
                                    `Lập dàn ý bài SEO/GEO chuẩn thực chứng và đề xuất Title/Meta tăng CTR cho từ khóa GSC trong khung dữ liệu sau.\n[DATA_ONLY]\nkeyword=${safeQuery} | pos=#${row.position.toFixed(1)} | imp=${row.impressions} | clicks=${row.clicks} | ctr=${row.ctr.toFixed(2)}% | tag=${row.opportunity}\n[/DATA_ONLY]`,
                                  );
                                }}
                              >
                                <SparkIcon className="v2-seo__btn-icon" />
                                Đẩy Brief SEO
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="v2-seo__panel">
            <div className="v2-seo__panel-head">
              <div>
                <h3 className="v2-seo__panel-title">Cầu nối Paid x Organic (Google Ads + GSC)</h3>
                <p className="v2-seo__panel-hint">
                  Đối chiếu chi tiêu Google Search Ads với thứ hạng Organic để tránh đốt tiền trên từ khóa đã Top 3 hoặc lên bài SEO cho từ khóa đang tốn nhiều tiền quảng cáo.
                </p>
              </div>
              <button
                type="button"
                className="v2-button v2-button--ghost"
                disabled={paidOrganicLoading}
                onClick={() => { void loadPaidOrganicBridge(true); }}
              >
                <RefreshIcon className={`v2-seo__btn-icon${paidOrganicLoading ? ' is-spinning' : ''}`} />
                Đồng bộ Paid x SEO
              </button>
            </div>

            {paidOrganicError && (
              <div className="v2-seo__note-box">{paidOrganicError}</div>
            )}

            {paidOrganic && !paidOrganic.gscLinked && (
              <div className="v2-seo__note-box">
                <strong>Tài khoản Google Ads chưa liên kết Search Console (gscLinked = false).</strong>{' '}
                {paidOrganic.gscLinkNote || 'Trong Google Ads, vào Công cụ -> Tài khoản đã liên kết -> Search Console để bật báo cáo Paid x Organic.'}
              </div>
            )}

            {paidOrganic && paidOrganic.gscLinked && paidOrganic.rows.length > 0 && (
              <div className="v2-seo__table-wrap">
                <table className="v2-seo__table">
                  <thead>
                    <tr>
                      <th>Cụm tìm kiếm</th>
                      <th className="is-num">Chi tiêu Ads</th>
                      <th className="is-num">Clicks Paid</th>
                      <th className="is-num">Clicks Organic</th>
                      <th className="is-num">Tổng Clicks</th>
                      <th>Khuyến nghị SOP</th>
                      {onPushSeoBrief && <th>Brief Writer</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {paidOrganic.rows.slice(0, 30).map((row) => {
                      const meta = PAID_ORGANIC_OPP_META[row.opportunity];
                      return (
                        <tr key={`${row.adAccountId}:${row.campaignId}:${row.searchTerm}`}>
                          <td>
                            <strong>{row.searchTerm}</strong>
                            <div className="v2-seo__cell-sub">{row.campaignName}</div>
                          </td>
                          <td className="is-num"><strong>{formatPaidMoney(row.paidSpend, paidOrganic.reportingCurrency)}</strong></td>
                          <td className="is-num">{formatNumber(row.paidClicks)}</td>
                          <td className="is-num">{formatNumber(row.organicClicks)}</td>
                          <td className="is-num">{formatNumber(row.combinedClicks)}</td>
                          <td><span className={`v2-seo__chip v2-seo__chip--${meta.tone}`}>{meta.label}</span></td>
                          {onPushSeoBrief && (
                            <td>
                              <button
                                type="button"
                                className="v2-button v2-button--ghost"
                                onClick={() => {
                                  const safeTerm = sanitizePromptDataCell(row.searchTerm, 100);
                                  onPushSeoBrief(
                                    safeTerm,
                                    `Lập kế hoạch bài SEO/GEO + trang đích chuyển đổi cho cụm Paid x Organic trong khung dữ liệu sau.\n[DATA_ONLY]\nkeyword=${safeTerm} | paid_spend=${formatPaidMoney(row.paidSpend, paidOrganic.reportingCurrency)} | paid_clicks=${row.paidClicks} | organic_clicks=${row.organicClicks} | serp=${row.serpType}\n[/DATA_ONLY]`,
                                  );
                                }}
                              >
                                Đẩy Brief
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 3: KỸ THUẬT & AI BOTS (SSRF-HARDENED AUDIT + PAGESPEED CWV) */}
      {activeTab === 'technical_bots' && (
        <div id="v2-seo-panel-technical_bots" role="tabpanel" aria-labelledby="v2-seo-tab-technical_bots" className="v2-seo">
          <section className="v2-seo__panel">
            <div className="v2-seo__panel-head">
              <div>
                <h3 className="v2-seo__panel-title">Kiểm tra Kỹ thuật SEO, AI Crawler Parity &amp; Core Web Vitals</h3>
                <p className="v2-seo__panel-hint">
                  Chỉ kiểm tra URL HTTPS công khai (chống SSRF, không gửi cookie hay thông tin đăng nhập).
                </p>
              </div>
            </div>
            <div className="v2-seo__audit-form">
              <input
                type="url"
                className="v2-seo__audit-input"
                aria-label="URL công khai cần kiểm tra SEO và AI Bots"
                placeholder="https://website-cua-ban.vn/san-pham"
                value={auditUrlInput}
                onChange={(e) => setAuditUrlInput(e.currentTarget.value)}
              />
              <select
                className="v2-seo__input"
                aria-label="Thiết bị đo PageSpeed"
                value={psiStrategy}
                onChange={(e) => setPsiStrategy(e.currentTarget.value as CustomerMarketingPageSpeedStrategy)}
              >
                <option value="mobile">PageSpeed: Mobile</option>
                <option value="desktop">PageSpeed: Desktop</option>
              </select>
              <button
                type="button"
                className="v2-button v2-button--primary"
                disabled={auditLoading}
                onClick={() => { void handleRunTechnicalAudit(); }}
              >
                <ResearchIcon className="v2-seo__btn-icon" />
                {auditLoading ? 'Đang quét AI Bots...' : 'Kiểm tra SEO & AI Bots'}
              </button>
              <button
                type="button"
                className="v2-button v2-button--ghost"
                disabled={psiLoading}
                onClick={() => { void handleRunPageSpeed(); }}
              >
                <TrendUpIcon className="v2-seo__btn-icon" />
                {psiLoading ? 'Đang đo PageSpeed...' : 'Đo PageSpeed (CWV)'}
              </button>
            </div>

            {auditError && <div className="cmr-alert cmr-alert--error" role="alert">{auditError}</div>}
            {psiError && <div className="cmr-alert cmr-alert--error" role="alert">{psiError}</div>}
          </section>

          {psiReport && (
            <section className="v2-seo__panel">
              <div className="v2-seo__panel-head">
                <div>
                  <h3 className="v2-seo__panel-title">
                    Google PageSpeed ({psiReport.strategy === 'mobile' ? 'Mobile' : 'Desktop'})
                  </h3>
                  <p className="v2-seo__panel-hint">{psiReport.finalUrl}</p>
                </div>
                <span className={ratingChipClass(
                  psiReport.performanceScore !== null && psiReport.performanceScore >= 90
                    ? 'good'
                    : psiReport.performanceScore !== null && psiReport.performanceScore >= 50
                      ? 'needs-improvement'
                      : 'poor',
                )}>
                  Performance: {psiReport.performanceScore !== null ? `${psiReport.performanceScore}/100` : 'Chưa có'}
                </span>
              </div>
              <div className="v2-seo__kv-grid">
                {psiReport.lab.lcp && (
                  <div className="v2-seo__kv-item">
                    <span>Lab LCP</span>
                    <strong>{psiReport.lab.lcp.display} ({ratingLabel(psiReport.lab.lcp.rating)})</strong>
                  </div>
                )}
                {psiReport.lab.cls && (
                  <div className="v2-seo__kv-item">
                    <span>Lab CLS</span>
                    <strong>{psiReport.lab.cls.display} ({ratingLabel(psiReport.lab.cls.rating)})</strong>
                  </div>
                )}
                {psiReport.lab.tbt && (
                  <div className="v2-seo__kv-item">
                    <span>Lab TBT</span>
                    <strong>{psiReport.lab.tbt.display} ({ratingLabel(psiReport.lab.tbt.rating)})</strong>
                  </div>
                )}
                {psiReport.field?.inp && (
                  <div className="v2-seo__kv-item">
                    <span>Field INP (CrUX)</span>
                    <strong>{psiReport.field.inp.display} ({ratingLabel(psiReport.field.inp.rating)})</strong>
                  </div>
                )}
                {psiReport.field?.lcp && (
                  <div className="v2-seo__kv-item">
                    <span>Field LCP (CrUX)</span>
                    <strong>{psiReport.field.lcp.display} ({ratingLabel(psiReport.field.lcp.rating)})</strong>
                  </div>
                )}
                {psiReport.field?.ttfb && (
                  <div className="v2-seo__kv-item">
                    <span>Field TTFB (CrUX)</span>
                    <strong>{psiReport.field.ttfb.display} ({ratingLabel(psiReport.field.ttfb.rating)})</strong>
                  </div>
                )}
              </div>
            </section>
          )}

          {auditResult && (
            <>
              <div className="v2-seo__two-col">
                <section className="v2-seo__panel">
                  <div className="v2-seo__panel-head">
                    <div>
                      <h3 className="v2-seo__panel-title">AI Crawler Parity (robots.txt · 5 Bots)</h3>
                      <p className="v2-seo__panel-hint">
                        {auditResult.robotsTxt.found ? `Đã đọc ${auditResult.robotsTxt.url}` : 'Không thấy file robots.txt (hoặc fail-closed nếu lỗi máy chủ).'}
                      </p>
                    </div>
                  </div>
                  <div className="v2-seo__table-wrap">
                    <table className="v2-seo__table">
                      <thead>
                        <tr>
                          <th>Bot</th>
                          <th>Trạng thái</th>
                          <th>Luật khớp</th>
                          <th>Ghi chú</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditResult.robotsTxt.aiCrawlers.map((bot) => (
                          <tr key={bot.agent}>
                            <td><strong>{bot.agent}</strong></td>
                            <td>
                              <span className={`v2-seo__chip ${bot.allowed ? 'v2-seo__chip--good' : 'v2-seo__chip--danger'}`}>
                                {bot.allowed ? 'Cho phép' : 'Bị chặn'}
                              </span>
                            </td>
                            <td><code>{bot.matchedRule ?? 'Mặc định'}</code></td>
                            <td className="v2-seo__cell-sub">{bot.note}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                <section className="v2-seo__panel">
                  <div className="v2-seo__panel-head">
                    <div>
                      <h3 className="v2-seo__panel-title">HTML On-Page, Schema &amp; llms.txt</h3>
                      <p className="v2-seo__panel-hint">HTTP {auditResult.httpStatus} · {auditResult.finalUrl}</p>
                    </div>
                  </div>
                  <div className="v2-seo__kv-grid">
                    <div className="v2-seo__kv-item">
                      <span>Thẻ Title ({auditResult.html.titleLength} ký tự)</span>
                      <strong>{auditResult.html.title ?? 'Thiếu thẻ <title>'}</strong>
                    </div>
                    <div className="v2-seo__kv-item">
                      <span>Meta Description ({auditResult.html.metaDescriptionLength} ký tự)</span>
                      <strong>{auditResult.html.metaDescription ?? 'Thiếu meta description'}</strong>
                    </div>
                    <div className="v2-seo__kv-item">
                      <span>Canonical</span>
                      <strong>{auditResult.html.canonical ?? 'Chưa khai báo'}</strong>
                    </div>
                    <div className="v2-seo__kv-item">
                      <span>H1 ({auditResult.html.h1Count}) &amp; Ước tính từ</span>
                      <strong>{auditResult.html.h1Samples[0] ?? 'Thiếu H1'} · ~{formatNumber(auditResult.html.wordCountEstimate)} từ</strong>
                    </div>
                    <div className="v2-seo__kv-item">
                      <span>JSON-LD Schema</span>
                      <strong>{auditResult.html.schemaTypes.length > 0 ? auditResult.html.schemaTypes.join(', ') : 'Chưa phát hiện JSON-LD'}</strong>
                    </div>
                    <div className="v2-seo__kv-item">
                      <span>llms.txt ({auditResult.llmsTxt.found ? `${auditResult.llmsTxt.sizeBytes} bytes` : 'Không thấy'})</span>
                      <strong>{auditResult.llmsTxt.found ? 'Đã có file llms.txt' : 'Chưa có llms.txt'}</strong>
                    </div>
                  </div>
                  <div className="v2-seo__note-box">
                    <strong>Lưu ý llms.txt (Eligibility != Citation):</strong>{' '}
                    {auditResult.llmsTxt.eligibilityNote || 'llms.txt chỉ kiểm tra điều kiện crawl/khả năng đọc (Eligibility), KHÔNG đảm bảo AI Search sẽ trích dẫn nội dung.'}
                  </div>
                </section>
              </div>

              <section className="v2-seo__panel">
                <h3 className="v2-seo__panel-title">Danh sách Phát hiện ưu tiên ({auditResult.issues.length})</h3>
                <ul className="v2-seo__issues-list">
                  {auditResult.issues.map((issue) => (
                    <li key={issue.id} className="v2-seo__issue-item">
                      <div className="v2-seo__issue-head">
                        <span className={`v2-seo__chip v2-seo__chip--${issue.severity === 'critical' ? 'danger' : issue.severity === 'warn' ? 'warn' : 'good'}`}>
                          {issue.severity === 'critical' ? 'Cần sửa gấp' : issue.severity === 'warn' ? 'Cảnh báo' : 'Đạt'}
                        </span>
                        <span>{issue.title}</span>
                      </div>
                      <p className="v2-seo__issue-detail">{issue.detail}</p>
                    </li>
                  ))}
                </ul>
              </section>
            </>
          )}
        </div>
      )}

      {/* TAB 4: GEO & TRÍCH DẪN AI (5 TRẠNG THÁI + WILSON 95% CI, KHÔNG GỘP ĐIỂM ẢO) */}
      {activeTab === 'geo_citations' && (
        <div id="v2-seo-panel-geo_citations" role="tabpanel" aria-labelledby="v2-seo-tab-geo_citations" className="v2-seo">
          <div className="v2-seo__note-box">
            <strong>Nguyên tắc đo lường GEO 5 trạng thái (Wilson 95% CI):</strong>{' '}
            Hệ thống tách riêng 5 trạng thái (Mention, Linked, Entailed, Recommended, Outcome), loại bỏ các dòng lỗi (<code>status: &quot;error&quot;</code>) khỏi mẫu số và báo cáo tách biệt. <strong>Không gộp thành 1 điểm GEO ảo.</strong>
          </div>

          <section className="v2-seo__panel">
            <div className="v2-seo__panel-head">
              <div>
                <h3 className="v2-seo__panel-title">Kết quả 5 trạng thái trích dẫn AI</h3>
                <p className="v2-seo__panel-hint">
                  Tổng quan sát: {geoSummary.totalRows} · Mẫu hợp lệ (n): {geoSummary.validDenominator}
                  {geoIsSamplePreview ? ' · Đang xem dữ liệu mẫu định dạng (KHÔNG phải số liệu thật)' : ''}
                </p>
              </div>
              <div className="v2-seo__actions">
                <span className={`v2-seo__chip ${geoSummary.errorCount > 0 ? 'v2-seo__chip--warn' : 'v2-seo__chip--good'}`}>
                  Lỗi loại khỏi mẫu số: {geoSummary.errorCount}
                </span>
              </div>
            </div>

            <div className="v2-seo__kpi-grid v2-seo__kpi-grid--five">
              {GEO_STATE_CARDS.map((card) => {
                const stats = formatWilson(geoSummary.states[card.key]);
                const delta = geoDelta.hasBaseline
                  ? formatDeltaBadge(geoDelta.states[card.key], geoDelta.querySetsDiffer)
                  : null;
                return (
                  <article key={card.key} className="v2-seo__kpi-card" title={card.hint}>
                    <span className="v2-seo__kpi-label">{card.label}</span>
                    <div className="v2-seo__kpi-value-row">
                      <strong className="v2-seo__kpi-value">{stats.primary}</strong>
                      {delta && (
                        <span className={`v2-seo__chip v2-seo__chip--${delta.tone}`} title={delta.title}>
                          {delta.text}
                        </span>
                      )}
                    </div>
                    <span className="v2-seo__kpi-meta">{stats.ci}</span>
                  </article>
                );
              })}
            </div>

            {geoDelta.hasBaseline && (
              <div className="v2-seo__note-box">
                <strong>Đối chiếu kỳ trước (n = {geoDelta.currentValidDenominator} so với n = {geoDelta.previousValidDenominator}):</strong>{' '}
                {geoDelta.querySetsDiffer
                  ? 'Cảnh báo: hai kỳ đo không cùng bộ Prompt/Engine nên mức chênh lệch chỉ mang tính tham khảo; chỉ hiển thị màu xanh/đỏ khi khoảng tin cậy Wilson 95% tách biệt hoàn toàn.'
                  : 'Chỉ tô màu xanh/đỏ khi hai khoảng tin cậy Wilson 95% không giao nhau; màu trung tính nghĩa là cần cỡ mẫu lớn hơn để khẳng định xu hướng.'}
              </div>
            )}

            {geoHistory.length > 0 && (
              <div className="v2-seo__history-bar">
                <label className="v2-seo__select-wrap" htmlFor="v2-seo-geo-active-run">
                  <span>Kỳ đo đang xem ({geoHistory.length}/{GEO_HISTORY_MAX_SNAPSHOTS})</span>
                  <select
                    id="v2-seo-geo-active-run"
                    value={activeGeoSnapshotId}
                    onChange={(e) => handleSelectSavedGeoSnapshot(e.currentTarget.value)}
                  >
                    {!activeGeoSnapshotId && <option value="">Bản nạp tạm (chưa lưu)</option>}
                    {geoHistory.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.label} ({item.rows.length} dòng)
                      </option>
                    ))}
                  </select>
                </label>

                <label className="v2-seo__select-wrap" htmlFor="v2-seo-geo-compare-run">
                  <span>So sánh kỳ trước</span>
                  <select
                    id="v2-seo-geo-compare-run"
                    value={compareGeoSnapshotId}
                    onChange={(e) => setCompareGeoSnapshotId(e.currentTarget.value)}
                  >
                    <option value="">Không so sánh</option>
                    {geoHistory
                      .filter((item) => item.id !== activeGeoSnapshotId)
                      .map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.label} ({item.rows.length} dòng)
                        </option>
                      ))}
                  </select>
                </label>

                {activeGeoSnapshotId && (
                  <button
                    type="button"
                    className="v2-button v2-button--ghost"
                    onClick={handleDeleteActiveGeoSnapshot}
                  >
                    Xóa kỳ đang chọn
                  </button>
                )}
              </div>
            )}
          </section>

          <section className="v2-seo__panel">
            <div className="v2-seo__panel-head">
              <div>
                <h3 className="v2-seo__panel-title">Nạp &amp; Lưu Kỳ đo GEO JSON cục bộ ($0)</h3>
                <p className="v2-seo__panel-hint">
                  Hỗ trợ file JSON xuất từ growth.py, Peec AI hoặc Otterly AI (tối đa 500 dòng/kỳ, lưu riêng theo workspace tối đa {GEO_HISTORY_MAX_SNAPSHOTS} kỳ, tự lọc PII email/SĐT trước khi lưu và hiển thị).
                </p>
              </div>
              <div className="v2-seo__actions">
                <button
                  type="button"
                  className="v2-button v2-button--ghost"
                  onClick={handleDownloadGeoTemplate}
                >
                  Tải file mẫu JSON ($0)
                </button>
                <label className="v2-button v2-button--ghost" style={{ cursor: 'pointer' }}>
                  Chọn file .json
                  <input
                    type="file"
                    accept=".json,application/json"
                    style={{ display: 'none' }}
                    onChange={handleGeoFileUpload}
                  />
                </label>
                <button
                  type="button"
                  className="v2-button v2-button--ghost"
                  onClick={() => {
                    setGeoJsonDraft(SAMPLE_GEO_SNAPSHOT_JSON);
                    handleParseGeoSnapshot(SAMPLE_GEO_SNAPSHOT_JSON, true);
                  }}
                >
                  Nạp mẫu minh họa định dạng
                </button>
                {geoRows.length > 0 && (
                  <>
                    {!geoIsSamplePreview && (
                      <button
                        type="button"
                        className="v2-button v2-button--ghost"
                        onClick={handleExportActiveGeoJson}
                      >
                        Xuất kỳ đo .json
                      </button>
                    )}
                    <button
                      type="button"
                      className="v2-button v2-button--ghost"
                      onClick={() => {
                        setGeoRows([]);
                        setGeoJsonDraft('');
                        setGeoImportError(null);
                        setGeoIsSamplePreview(false);
                        setActiveGeoSnapshotId('');
                        setGeoRowFilter('all');
                      }}
                    >
                      Xóa bản nháp
                    </button>
                  </>
                )}
              </div>
            </div>

            <textarea
              className="v2-seo__textarea"
              aria-label="Dán nội dung JSON snapshot GEO"
              placeholder='Dán mảng JSON hoặc {"rows": [{"query": "...", "engine": "Perplexity", "status": "ok", "mention": true, "linked": true, "entailed": true, "recommended": false, "outcome": false, "evidence_ref": "https://..."}]}'
              value={geoJsonDraft}
              onChange={(e) => setGeoJsonDraft(e.currentTarget.value)}
            />
            <div className="v2-seo__actions">
              <button
                type="button"
                className="v2-button v2-button--primary"
                onClick={() => handleParseGeoSnapshot(geoJsonDraft, false)}
              >
                Tính 5 trạng thái &amp; Wilson 95% CI
              </button>
              <input
                type="text"
                className="v2-seo__input"
                aria-label="Tên kỳ đo GEO để lưu vào lịch sử"
                placeholder="Nhãn kỳ đo (VD: Tháng 12/2026)"
                maxLength={80}
                value={geoSnapshotLabel}
                onChange={(e) => setGeoSnapshotLabel(e.currentTarget.value)}
              />
              <button
                type="button"
                className="v2-button v2-button--ghost"
                disabled={geoRows.length === 0 || geoIsSamplePreview || geoSummary.validDenominator === 0}
                title={
                  geoIsSamplePreview
                    ? 'Không lưu dữ liệu mẫu minh họa vào lịch sử thật'
                    : geoSummary.validDenominator === 0
                      ? 'Cần ít nhất 1 dòng hợp lệ (status: ok) trước khi lưu'
                      : 'Lưu kỳ đo hiện tại vào lịch sử workspace để so sánh tháng trước'
                }
                onClick={handleSaveGeoSnapshot}
              >
                Lưu kỳ đo vào lịch sử
              </button>
            </div>
            {geoStorageNotice && <div className="cmr-alert cmr-alert--success" role="status">{geoStorageNotice}</div>}
            {geoImportError && <div className="cmr-alert cmr-alert--error" role="alert">{geoImportError}</div>}
          </section>

          {geoRows.length > 0 && (
            <section className="v2-seo__panel">
              <div className="v2-seo__panel-head">
                <div>
                  <h3 className="v2-seo__panel-title">
                    Chi tiết bằng chứng trích dẫn ({filteredGeoRows.length}/{geoRows.length} dòng)
                  </h3>
                  <p className="v2-seo__panel-hint">
                    Lọc các prompt chưa được nhắc tên hoặc nhắc nhưng thiếu link để đẩy phiếu Update URL cho Writer.
                  </p>
                </div>
                <div className="v2-seo__actions" role="group" aria-label="Lọc khoảng trống trích dẫn GEO">
                  <button
                    type="button"
                    className={`v2-button ${geoRowFilter === 'all' ? 'v2-button--primary' : 'v2-button--ghost'}`}
                    onClick={() => setGeoRowFilter('all')}
                  >
                    Tất cả ({geoRows.length})
                  </button>
                  <button
                    type="button"
                    className={`v2-button ${geoRowFilter === 'unmentioned' ? 'v2-button--primary' : 'v2-button--ghost'}`}
                    onClick={() => setGeoRowFilter('unmentioned')}
                  >
                    Chưa nhắc tên ({geoGapCounts.unmentioned})
                  </button>
                  <button
                    type="button"
                    className={`v2-button ${geoRowFilter === 'mentioned_unlinked' ? 'v2-button--primary' : 'v2-button--ghost'}`}
                    onClick={() => setGeoRowFilter('mentioned_unlinked')}
                  >
                    Nhắc thiếu link ({geoGapCounts.mentionedUnlinked})
                  </button>
                  <button
                    type="button"
                    className={`v2-button ${geoRowFilter === 'error' ? 'v2-button--primary' : 'v2-button--ghost'}`}
                    onClick={() => setGeoRowFilter('error')}
                  >
                    Lỗi mẫu ({geoGapCounts.error})
                  </button>
                </div>
              </div>
              <div className="v2-seo__table-wrap">
                <table className="v2-seo__table">
                  <thead>
                    <tr>
                      <th>Truy vấn (Prompt)</th>
                      <th>AI Engine</th>
                      <th>Mẫu</th>
                      <th className="is-num">M</th>
                      <th className="is-num">L</th>
                      <th className="is-num">E</th>
                      <th className="is-num">R</th>
                      <th className="is-num">O</th>
                      <th>Bằng chứng (evidence_ref)</th>
                      {onPushSeoBrief && <th>Hành động</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredGeoRows.slice(0, 100).map((row, idx) => {
                      const isGapRow = row.status === 'ok' && (!row.mention || !row.linked);
                      return (
                        <tr key={`${row.engine}:${row.query}:${idx}`}>
                          <td>
                            <strong>{row.query}</strong>
                            {(row.model || row.locale || row.observedAt) && (
                              <div className="v2-seo__cell-sub">
                                {[row.model, row.locale, row.observedAt].filter(Boolean).join(' · ')}
                              </div>
                            )}
                          </td>
                          <td>{row.engine}</td>
                          <td>
                            <span className={`v2-seo__chip ${row.status === 'ok' ? 'v2-seo__chip--good' : 'v2-seo__chip--warn'}`}>
                              {row.status === 'ok' ? 'Hợp lệ' : 'Lỗi (loại)'}
                            </span>
                          </td>
                          <td className="is-num">{row.status === 'ok' ? (row.mention ? 'Có' : '-') : '-'}</td>
                          <td className="is-num">{row.status === 'ok' ? (row.linked ? 'Có' : '-') : '-'}</td>
                          <td className="is-num">{row.status === 'ok' ? (row.entailed ? 'Có' : '-') : '-'}</td>
                          <td className="is-num">{row.status === 'ok' ? (row.recommended ? 'Có' : '-') : '-'}</td>
                          <td className="is-num">{row.status === 'ok' ? (row.outcome ? 'Có' : '-') : '-'}</td>
                          <td className="v2-seo__truncate v2-seo__cell-sub" title={row.evidenceRef ?? ''}>
                            {row.evidenceRef ?? '-'}
                          </td>
                          {onPushSeoBrief && (
                            <td>
                              {isGapRow ? (
                                <button
                                  type="button"
                                  className="v2-button v2-button--ghost"
                                  onClick={() => {
                                    const safeQuery = sanitizePromptDataCell(row.query, 100);
                                    const safeEngine = sanitizePromptDataCell(row.engine, 40);
                                    const safeGap = !row.mention ? 'not_mentioned' : 'mentioned_without_link';
                                    onPushSeoBrief(
                                      safeQuery,
                                      `Đề xuất cập nhật URL sở hữu và bổ sung bằng chứng định lượng (bảng giá/thông số/FAQ/so sánh) để cải thiện khả năng trích dẫn GEO cho truy vấn trong khung dữ liệu sau.\n[DATA_ONLY]\nquery=${safeQuery} | engine=${safeEngine} | gap=${safeGap} | observed_at=${sanitizePromptDataCell(row.observedAt ?? '', 30) || 'unknown'}\n[/DATA_ONLY]`,
                                    );
                                  }}
                                >
                                  <SparkIcon className="v2-seo__btn-icon" />
                                  Đẩy Brief GEO
                                </button>
                              ) : (
                                <span className="v2-seo__cell-sub">-</span>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}
    </section>
  );
}

export default CustomerSeoGeoHubPanel;
