import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CustomerCareCrmAssignee,
  CustomerCareCrmBulkAssignInput,
  CustomerCareCrmBulkAssignResult,
  CustomerCareCrmIdentityActionInput,
  CustomerCareCrmIdentityActionResult,
  CustomerCareCrmIdentityRefreshInput,
  CustomerCareCrmIdentityRefreshResult,
  CustomerCareCrmListInput,
  CustomerCareCrmListResult,
  CustomerCareCrmPageSource,
  CustomerCareCrmProfileInput,
  CustomerCareCrmRole,
  CustomerCareCrmRow,
  CustomerCareCrmSalerMember,
  CustomerCareCrmSalerRoutingConfig,
  CustomerCareCrmSaveInput,
  CustomerCareCrmSaveResult,
  CustomerCareCrmSearchInput,
  CustomerCareCrmSearchResult,
  CustomerCareCrmStage,
  CustomerCareCrmTeamSaveInput,
  CustomerCareCrmTeamSaveResult,
  CustomerCareLeadPurgeInput,
  CustomerCareLeadPurgeResult,
  CustomerCareSnapshot,
  CustomerCareSyncRecentResult,
} from '../../shared/customer-care-types';
import { CRM_PERSONA_OPTIONS, type CrmMetaAudienceTarget } from '../../shared/customer-crm-enterprise';
import { shownObjectionCodes } from '../../shared/sales-script-guard';
import {
  CRM_BULK_ASSIGN_CHUNK,
  type CrmAutoDistributionMode,
} from '../../shared/customer-crm-saler-routing';
import { usePanelVisible } from '../lib/panel-visibility';
import { careLeadsErrorMessage, leadDisplayName, purgeLeadConfirmText } from './customer-care-leads-flow';
import { CRM_BACKFILL_UPDATED_EVENT } from './customer-care-page-flow';
import {
  CRM_CONFLICT_MESSAGE,
  CRM_FORBIDDEN_MESSAGE,
  CRM_MAX_PAGES,
  CRM_REFRESH_MS,
  CRM_STAGE_OPTIONS,
  CRM_TEAM_CONFLICT_MESSAGE,
  PAGE_RENDER_STEP,
  crmCallTodayCount,
  crmEditAfterSaved,
  crmEditOnChange,
  crmEditOnConflict,
  crmEditOnDiscard,
  crmEditOnReapply,
  crmFailureView,
  crmFilterRows,
  mergeCrmSearchRows,
  reconcileServerSearchRows,
  crmPage1NeedsFullReload,
  crmPageOptions,
  crmRefreshCooldownLeft,
  crmProductOptions,
  crmProfilesEqual,
  crmReloadAfterSave,
  crmRowReadOnly,
  crmRowsOnBulkAssigned,
  crmRowsOnFirstPage,
  crmRowsOnRefresh,
  crmRowsOnRemove,
  crmRowWithProfile,
  crmRowsOnSaved,
  crmSaveDecision,
  crmSaveFailureView,
  crmSearchOnCooldownTick,
  crmSearchOnFailure,
  crmSearchOnShortQuery,
  crmSearchStatusText,
  crmShowReloadMode,
  crmShouldSkipNextTick,
  crmVisibleRows,
  CrmLoadSequence,
  type CrmServerSearchViewState,
  effectiveCrmRenderLimit,
  loadCrmPages,
  mergeCrmPageSources,
  normalizeCrmProfile,
  profileFromRow,
  resolveCrmPageLabel,
  snapshotPageSources,
  type CrmFilter,
  type CrmLoadedPage,
  type CrmPersonaFilter,
  type CrmProductOption,
  type CrmRowEdit,
} from './customer-crm-flow';
import { crmDraftProfiles, crmFreshAdsExport } from './customer-crm-ads-export';
import { crmOpenProfile, type CrmDisplay } from './customer-crm-graph';
import { crmIdentityActionView, crmIdentityRefreshView, crmRowsWithIdentity, type CrmIdentityOutcomeView } from './customer-crm-identity';
import type { CrmIdentityHandlers } from './CustomerCrmIdentity';
import { CrmSaveQueue } from './customer-crm-save-queue';
import { CustomerCrmDrawer, type CrmDrawerTab } from './CustomerCrmDrawer';
import { CustomerCrmGraphSlot } from './CustomerCrmGraphSlot';
import { CustomerCrmSalerBar } from './CustomerCrmSalerBar';
import type { CrmSalerModalTab } from './CustomerCrmSalerModal';
import {
  CrmAdsWorkspace,
  CrmEnterpriseKpiStrip,
  CrmLifecycleWorkspace,
  CrmRenderPagination,
  CrmSalerWorkspace,
  type CrmSalesCoachHandlers,
} from './CustomerCrmEnterpriseViews';
import { CustomerCrmRow } from './CustomerCrmRow';
import '../styles/v2/customer-crm.css';

const CustomerCrmSalerModal = lazy(() => import('./CustomerCrmSalerModal'));

const DISPLAYS: ReadonlyArray<{ id: CrmDisplay; label: string }> = [
  { id: 'table', label: 'Bảng' },
  { id: 'graph', label: 'Sơ đồ' },
  { id: 'saler', label: 'Saler' },
  { id: 'ads', label: 'Ads' },
  { id: 'lifecycle', label: 'Hậu mãi' },
];

/** "Bảng | Sơ đồ | Saler | Ads | Hậu mãi": unified Enterprise CRM mode switch. */
export function CustomerCrmDisplaySwitch({ display, onChange }: { display: CrmDisplay; onChange: (display: CrmDisplay) => void }) {
  return (
    <div className="v2-project-tabs" role="group" aria-label="Kiểu xem">
      {DISPLAYS.map((item) => (
        <button
          key={item.id}
          type="button"
          className={`v2-tab${display === item.id ? ' is-active' : ''}`}
          aria-pressed={display === item.id}
          onClick={() => onChange(item.id)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

type CrmApi = {
  getSnapshot: () => Promise<CustomerCareSnapshot>;
  listCrm: (input: CustomerCareCrmListInput) => Promise<CustomerCareCrmListResult>;
  searchCrm?: (input: CustomerCareCrmSearchInput) => Promise<CustomerCareCrmSearchResult>;
  saveCrmProfile: (input: CustomerCareCrmSaveInput) => Promise<CustomerCareCrmSaveResult>;
  saveCrmTeam?: (input: CustomerCareCrmTeamSaveInput) => Promise<CustomerCareCrmTeamSaveResult>;
  bulkAssignCrm?: (input: CustomerCareCrmBulkAssignInput) => Promise<CustomerCareCrmBulkAssignResult>;
  /** Absent on an older preload, which hides the purge action. */
  purgeLead?: (input: CustomerCareLeadPurgeInput) => Promise<CustomerCareLeadPurgeResult>;
  /** Care CRM S3; absent on an older preload, which shows the identity without actions. */
  identityAction?: (input: CustomerCareCrmIdentityActionInput) => Promise<CustomerCareCrmIdentityActionResult>;
  refreshIdentity?: (input: CustomerCareCrmIdentityRefreshInput) => Promise<CustomerCareCrmIdentityRefreshResult>;
  /** Delta sync; absent on an older preload. */
  syncRecentLeads?: () => Promise<CustomerCareSyncRecentResult>;
};

type Edits = Readonly<Record<string, CrmRowEdit>>;
type Phase = { state: 'loading' } | { state: 'blocked'; message: string } | { state: 'ready' };

interface CrmMeta {
  role: CustomerCareCrmRole;
  canDelete: boolean;
  assignees: CustomerCareCrmAssignee[];
  pageSources: CustomerCareCrmPageSource[];
  salers: CustomerCareCrmSalerMember[];
  salerRouting: CustomerCareCrmSalerRoutingConfig;
  salerTeamRevision: number;
  truncated: boolean;
  partial: boolean;
  /** Care CRM S3: the AI profile is on for the workspace; null when the server sent no identity. */
  identityEnabled: boolean | null;
  /** Care CRM S3: the identity could not be loaded; the table is shown without it. */
  identityUnavailable: boolean;
  /** Care CRM S3: the exact consent question the server would send; null while asks are off. */
  consentAsk: string | null;
}

export interface CustomerCrmTableSectionProps {
  shown: readonly CustomerCareCrmRow[];
  renderLimit?: number;
  drawerId: string | null;
  edits: Edits;
  savingIds: ReadonlySet<string>;
  purgingId: string | null;
  nowMs: number;
  assignees: readonly CustomerCareCrmAssignee[];
  salers?: readonly CustomerCareCrmSalerMember[];
  products: readonly CrmProductOption[];
  canDelete: boolean;
  identityHandlers: CrmIdentityHandlers | null;
  resolvePageLabel: (pageId: string) => string;
  onChange: (row: CustomerCareCrmRow, profile: CustomerCareCrmProfileInput) => void;
  onToggle: (leadId: string) => void;
  onSave: (leadId: string) => void;
  onCopy: (row: CustomerCareCrmRow) => void;
  onPurge: (row: CustomerCareCrmRow) => void;
  onReapply: (row: CustomerCareCrmRow) => void;
  onDiscard: (row: CustomerCareCrmRow) => void;
  onShowMore: () => void;
  onShowAll: () => void;
}

export function CustomerCrmTableSection({
  shown,
  renderLimit = PAGE_RENDER_STEP,
  drawerId,
  edits,
  savingIds,
  purgingId,
  nowMs,
  assignees,
  salers = NO_SALERS,
  products,
  canDelete,
  identityHandlers,
  resolvePageLabel,
  onChange,
  onToggle,
  onSave,
  onCopy,
  onPurge,
  onReapply,
  onDiscard,
  onShowMore,
  onShowAll,
}: CustomerCrmTableSectionProps) {
  const pinnedIndex = drawerId === null ? -1 : shown.findIndex((item) => item.leadId === drawerId);
  const effectiveLimit = effectiveCrmRenderLimit(shown.length, renderLimit, pinnedIndex);
  const renderedRows = shown.slice(0, effectiveLimit);
  return (
    <div className="v2-crm__table-col">
      <div className="v2-crm__table-wrap">
        <table className="v2-crm__table">
          <caption className="v2-visually-hidden">
            Khách để lại số: quá hạn trước, rồi đến hạn hôm nay, rồi theo giai đoạn.
          </caption>
          <thead>
            <tr>
              <th scope="col">Khách &amp; Page</th>
              <th scope="col">Phân khúc</th>
              <th scope="col">Tiến độ 3 bước</th>
              <th scope="col">Phụ trách</th>
              <th scope="col">Việc tiếp theo</th>
              <th scope="col"><span className="v2-visually-hidden">Trạng thái lưu</span></th>
              <th scope="col"><span className="v2-visually-hidden">Thao tác</span></th>
            </tr>
          </thead>
          <tbody>
            {renderedRows.map((row) => {
              const edit = edits[row.leadId] ?? null;
              return (
                <CustomerCrmRow
                  key={row.leadId}
                  row={row}
                  profile={edit?.draft ?? profileFromRow(row)}
                  edit={edit}
                  saving={savingIds.has(row.leadId)}
                  expanded={false}
                  selected={drawerId === row.leadId}
                  pageLabel={resolvePageLabel(row.pageId)}
                  showSegmentColumn
                  nowMs={nowMs}
                  assignees={[...assignees]}
                  salers={[...salers]}
                  products={[...products]}
                  canDelete={canDelete}
                  purging={purgingId === row.leadId}
                  onChange={(profile) => onChange(row, profile)}
                  onToggle={() => onToggle(row.leadId)}
                  onSave={() => onSave(row.leadId)}
                  onCopy={() => onCopy(row)}
                  onPurge={() => onPurge(row)}
                  onReapply={() => onReapply(row)}
                  onDiscard={() => onDiscard(row)}
                  identityHandlers={identityHandlers}
                />
              );
            })}
          </tbody>
        </table>
      </div>
      <CrmRenderPagination
        renderedCount={renderedRows.length}
        totalCount={shown.length}
        onShowMore={onShowMore}
        onShowAll={onShowAll}
      />
    </div>
  );
}

const GENERIC_LOAD_ERROR = 'Chưa tải được CRM. Thử lại sau ít phút.';
const GENERIC_SAVE_ERROR = 'Chưa lưu được. Thử lại sau ít phút.';
const REFRESH_RESTING_NOTE = 'Vừa tải xong. Có thể làm mới lại sau 15 giây.';
const NO_APP_MESSAGE = 'CRM chỉ chạy trong ứng dụng izzi.';
const NO_ASSIGNEES: CustomerCareCrmAssignee[] = [];
const NO_PAGE_SOURCES: CustomerCareCrmPageSource[] = [];
const NO_SALERS: CustomerCareCrmSalerMember[] = [];
const DEFAULT_SALER_ROUTING: CustomerCareCrmSalerRoutingConfig = { mode: 'by_page', protectZaloAndWon: true };
const INITIAL_FILTER: CrmFilter = {
  view: 'all',
  stage: 'any',
  pageId: 'any',
  persona: 'any',
  salerId: 'any',
  careStep: 'any',
  staleOnly: false,
  query: '',
};

function getCrmApi(): CrmApi | null {
  if (typeof window === 'undefined') return null;
  const api = (window.electronAPI as typeof window.electronAPI & { customerCare?: Partial<CrmApi> }).customerCare;
  if (!api?.getSnapshot || !api.listCrm || !api.saveCrmProfile) return null;
  return api as CrmApi;
}

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden');
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}

function withoutKey(edits: Edits, leadId: string): Edits {
  if (!(leadId in edits)) return edits;
  const { [leadId]: _removed, ...rest } = edits;
  return rest;
}

/**
 * MyGraph → CRM (Compact Enterprise CRM v3 + Care CRM S3 AI Identity):
 * Multi-Page lead attribution, 1-row KPI ribbon, unified command/filter bar, dense table + 420px slide-over drawer,
 * and 5 operational workspaces (Bảng, Sơ đồ, Saler, Ads, Hậu mãi). Rows, phones and notes live only in memory.
 */
export function CustomerCrmPanel() {
  const active = usePanelVisible();
  const documentVisible = useDocumentVisible();
  const [phase, setPhase] = useState<Phase>({ state: 'loading' });
  const [rows, setRows] = useState<CustomerCareCrmRow[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [serverSearchRows, setServerSearchRows] = useState<CustomerCareCrmRow[]>([]);
  const [serverSearchState, setServerSearchState] = useState<CrmServerSearchViewState>({
    status: 'idle',
    scannedCount: 0,
    truncated: false,
    cooldownUntilMs: null,
  });
  const [cooldownNow, setCooldownNow] = useState(() => Date.now());
  const [edits, setEdits] = useState<Edits>({});
  const [meta, setMeta] = useState<CrmMeta | null>(null);
  const [products, setProducts] = useState<CrmProductOption[]>([]);
  const [snapshotPages, setSnapshotPages] = useState<CustomerCareCrmPageSource[]>(NO_PAGE_SOURCES);
  const [savingIds, setSavingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [filter, setFilter] = useState<CrmFilter>(INITIAL_FILTER);
  const [display, setDisplay] = useState<CrmDisplay>('table');
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<CrmDrawerTab>('profile');
  /** The row "Mở hồ sơ" opened: scrolled into view and focused once the table shows it. */
  const [revealId, setRevealId] = useState<string | null>(null);
  const [purgingId, setPurgingId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [streamingMore, setStreamingMore] = useState(false);
  /** "Làm mới" rests for 15 s after a full reload. */
  const [refreshResting, setRefreshResting] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const [showSalerMatrix, setShowSalerMatrix] = useState(false);
  const [mySalerId, setMySalerId] = useState<string | null>(null);
  const [salerModal, setSalerModal] = useState<{
    open: boolean;
    tab: CrmSalerModalTab;
    mode?: CrmAutoDistributionMode;
    rescueSalerId?: string | null;
  }>({ open: false, tab: 'distribute' });
  const [salerModalBusy, setSalerModalBusy] = useState(false);
  const [salerModalError, setSalerModalError] = useState('');

  const mountedRef = useRef(true);
  const displayRef = useRef<CrmDisplay>('table');
  const rowsRef = useRef<CustomerCareCrmRow[]>([]);
  const serverSearchRowsRef = useRef<CustomerCareCrmRow[]>([]);
  const searchSeqRef = useRef(0);
  const editsRef = useRef<Edits>({});
  /** The workspace the rows on screen belong to; null until the first answer. */
  const scopeRef = useRef<string | null>(null);
  /** Rows deleted here: a refresh that started before the delete must not bring them back. */
  const removedRef = useRef<Set<string>>(new Set());
  /** Which list read is current; an identity answer drops the reads in flight (Care CRM S3). */
  const sequenceRef = useRef(new CrmLoadSequence());
  /** When the last every-page load started, so reopening the tab does not reload every page again at once. */
  const lastFullLoadAtRef = useRef<number | null>(null);
  /** Refresh ticks to skip after a 429 or a 503, instead of adding load. */
  const skipTicksRef = useRef(0);
  const queueRef = useRef<CrmSaveQueue | null>(null);
  const loadRef = useRef<(mode: 'full' | 'page1', retryIdentity?: boolean) => Promise<void>>(async () => undefined);
  const restTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runSaveRef = useRef<(leadId: string, mode: 'auto' | 'explicit') => Promise<'done' | 'again'>>(
    async () => 'done',
  );

  const fullLoadPromiseRef = useRef<Promise<void> | null>(null);
  const coachedLeadsRef = useRef<Map<string, 'zalo' | 'call' | 'messenger'>>(new Map());
  const metaPartialRef = useRef(false);
  metaPartialRef.current = Boolean(meta?.partial);

  const selectDisplay = useCallback((next: CrmDisplay) => {
    setDisplay(next);
  }, []);

  const updateRows = useCallback((change: (current: CustomerCareCrmRow[]) => CustomerCareCrmRow[]) => {
    rowsRef.current = change(rowsRef.current);
    setRows(rowsRef.current);
  }, []);

  const updateServerSearchRows = useCallback((change: (current: CustomerCareCrmRow[]) => CustomerCareCrmRow[]) => {
    serverSearchRowsRef.current = change(serverSearchRowsRef.current);
    setServerSearchRows(serverSearchRowsRef.current);
  }, []);

  const findKnownRow = useCallback((leadId: string): CustomerCareCrmRow | undefined => (
    rowsRef.current.find((item) => item.leadId === leadId)
    ?? serverSearchRowsRef.current.find((item) => item.leadId === leadId)
  ), []);

  const updateEdits = useCallback((change: (current: Edits) => Edits) => {
    editsRef.current = change(editsRef.current);
    setEdits(editsRef.current);
  }, []);

  const markSaving = useCallback((leadId: string, saving: boolean) => {
    setSavingIds((current) => {
      const next = new Set(current);
      if (saving) next.add(leadId);
      else next.delete(leadId);
      return next;
    });
  }, []);

  /** Forget every row, phone and note held for display, e.g. after sign-out or a lost role. */
  const dropAll = useCallback((message: string) => {
    for (const leadId of Object.keys(editsRef.current)) queueRef.current?.cancel(leadId);
    scopeRef.current = null;
    setActiveWorkspaceId(null);
    removedRef.current = new Set();
    searchSeqRef.current += 1;
    coachedLeadsRef.current.clear();
    updateRows(() => []);
    updateServerSearchRows(() => []);
    setServerSearchState({ status: 'idle', scannedCount: 0, truncated: false, cooldownUntilMs: null });
    updateEdits(() => ({}));
    setMeta(null);
    setProducts([]);
    setSnapshotPages(NO_PAGE_SOURCES);
    setDrawerId(null);
    setNotice('');
    setError('');
    setPhase({ state: 'blocked', message });
  }, [updateRows, updateServerSearchRows, updateEdits]);

  const removeRow = useCallback((leadId: string) => {
    queueRef.current?.cancel(leadId);
    removedRef.current.add(leadId);
    updateRows((current) => crmRowsOnRemove(current, leadId));
    updateServerSearchRows((current) => crmRowsOnRemove(current, leadId));
    updateEdits((current) => withoutKey(current, leadId));
    setDrawerId((current) => (current === leadId ? null : current));
  }, [updateRows, updateServerSearchRows, updateEdits]);

  const loadProducts = useCallback(async (api: CrmApi, workspaceId: string) => {
    try {
      const snapshot = await api.getSnapshot();
      if (!mountedRef.current || scopeRef.current !== workspaceId) return;
      // Facts and Page metadata saved for another workspace on this machine never leak here.
      if (snapshot.workspaceId === workspaceId) {
        setProducts(crmProductOptions(snapshot.setup?.facts, Date.now()));
        setSnapshotPages(snapshotPageSources(snapshot));
      } else {
        setProducts([]);
        setSnapshotPages(NO_PAGE_SOURCES);
      }
    } catch {
      if (mountedRef.current) {
        setProducts([]);
        setSnapshotPages(NO_PAGE_SOURCES);
      }
    }
  }, []);

  /**
   * `full` reads up to `CRM_MAX_PAGES` pages: when the tab opens, on "Làm mới", after a 409 and after a
   * workspace change. `page1` is the 60 s tick: it reads page 1 only and merges it by `leadId`. `retryIdentity`
   * ("Làm mới", "Thử lại"): main tries the identity read again even while it is paused after a failure.
   */
  const load = useCallback(async (requested: 'full' | 'page1', retryIdentity = false) => {
    const api = getCrmApi();
    if (!api) {
      setPhase({ state: 'blocked', message: NO_APP_MESSAGE });
      return;
    }
    // Nothing is loaded yet, so there is nothing for page 1 to merge into.
    const mode = scopeRef.current === null ? 'full' : requested;
    const seq = sequenceRef.current.start(mode);
    let finishFullWait: (() => void) | undefined;
    let myFullPromise: Promise<void> | null = null;
    if (mode === 'full') {
      myFullPromise = new Promise<void>((resolve) => {
        finishFullWait = resolve;
      });
      fullLoadPromiseRef.current = myFullPromise;
      lastFullLoadAtRef.current = Date.now();
      setRefreshing(true);
      setStreamingMore(false);
      setRefreshResting(true);
      if (restTimerRef.current !== null) clearTimeout(restTimerRef.current);
      restTimerRef.current = setTimeout(() => {
        restTimerRef.current = null;
        if (mountedRef.current) setRefreshResting(false);
      }, crmRefreshCooldownLeft(lastFullLoadAtRef.current, Date.now()));
    }
    let productsFetchedForScope = false;
    const applyLoadedPage = (result: CrmLoadedPage, partialStream: boolean): boolean => {
      if (!mountedRef.current || !sequenceRef.current.isCurrent(seq)) return false;
      setNow(Date.now());
      const switched = scopeRef.current !== result.workspaceId;
      if (switched && scopeRef.current !== null) {
        // Another workspace is active now: nothing from the previous one stays on screen.
        for (const leadId of Object.keys(editsRef.current)) queueRef.current?.cancel(leadId);
        removedRef.current = new Set();
        searchSeqRef.current += 1;
        updateRows(() => []);
        updateServerSearchRows(() => []);
        setServerSearchState({ status: 'idle', scannedCount: 0, truncated: false, cooldownUntilMs: null });
        updateEdits(() => ({}));
        setMeta(null);
        setProducts([]);
        setSnapshotPages(NO_PAGE_SOURCES);
        setDrawerId(null);
        setFilter((current) => ({ ...current, pageId: 'any' }));
        if (mode === 'page1') {
          // Page 1 of another workspace is not enough: read all of it.
          scopeRef.current = null;
          setActiveWorkspaceId(null);
          void loadRef.current('full');
          return false;
        }
      }
      scopeRef.current = result.workspaceId;
      setActiveWorkspaceId((current) => (current === result.workspaceId ? current : result.workspaceId));
      const needsFullAfterPage1 = !partialStream
        && mode === 'page1'
        && crmPage1NeedsFullReload(rowsRef.current, result.rows, result.complete);
      updateRows((current) => (mode === 'full'
        ? (partialStream ? crmRowsOnFirstPage(current, result.rows, false, removedRef.current) : crmRowsOnRefresh(current, result.rows, removedRef.current))
        : crmRowsOnFirstPage(current, result.rows, result.complete, removedRef.current)));
      if (!partialStream) {
        const present = new Set(mergeCrmSearchRows(rowsRef.current, serverSearchRowsRef.current).map((row) => row.leadId));
        for (const leadId of Object.keys(editsRef.current)) {
          if (!present.has(leadId)) queueRef.current?.cancel(leadId);
        }
        updateEdits((current) => Object.fromEntries(Object.entries(current).filter(([leadId]) => present.has(leadId))));
        setDrawerId((current) => (current !== null && present.has(current) ? current : null));
      }
      if (result.partialFailure && crmShouldSkipNextTick(result.partialFailure)) skipTicksRef.current = 1;
      setMeta((current) => ({
        role: result.role,
        canDelete: result.canDelete,
        assignees: result.assignees,
        pageSources: switched
          ? result.pageSources
          : mergeCrmPageSources(
            mode === 'full' && !partialStream && !result.partialFailure
              ? result.pageSources
              : (current?.pageSources ?? NO_PAGE_SOURCES),
            result.pageSources,
          ),
        salers: result.salers,
        salerRouting: result.salerRouting,
        salerTeamRevision: result.salerTeamRevision,
        // Only the completed every-page load knows whether more than 5,000 customers exist.
        truncated: !partialStream && mode === 'full' ? result.truncated : (current?.truncated ?? false),
        partial: !partialStream && mode === 'full' ? Boolean(result.partialFailure) : (current?.partial ?? false),
        identityEnabled: result.identityEnabled,
        identityUnavailable: result.identityUnavailable,
        consentAsk: result.consentAsk?.text ?? null,
      }));
      setPhase({ state: 'ready' });
      setStreamingMore(partialStream);
      setLastSyncedAt(Date.now());
      setError('');
      if ((switched || mode === 'full') && !productsFetchedForScope) {
        productsFetchedForScope = true;
        void loadProducts(api, result.workspaceId);
      }
      if (needsFullAfterPage1 && mountedRef.current) void loadRef.current('full');
      return true;
    };

    try {
      const result = await loadCrmPages((input) => api.listCrm(input), mode === 'full' ? CRM_MAX_PAGES : 1, {
        retryIdentity: retryIdentity && mode === 'full',
        onPage: mode === 'full' ? (partial) => applyLoadedPage(partial, true) : undefined,
      });
      if (!mountedRef.current || !sequenceRef.current.isCurrent(seq)) return;
      if (!result.ok) {
        setNow(Date.now());
        setStreamingMore(false);
        const view = crmFailureView(result);
        if (crmShouldSkipNextTick(result)) skipTicksRef.current = 1;
        if (view.dropRows) dropAll(view.message);
        else if (scopeRef.current === null) setPhase({ state: 'blocked', message: view.message });
        else setError(view.message);
        return;
      }
      applyLoadedPage(result, false);
    } catch {
      if (!mountedRef.current || !sequenceRef.current.isCurrent(seq)) return;
      skipTicksRef.current = 1;
      setStreamingMore(false);
      if (scopeRef.current === null) setPhase({ state: 'blocked', message: GENERIC_LOAD_ERROR });
      else setError(GENERIC_LOAD_ERROR);
    } finally {
      // The spinner belongs to the latest full reload; one dropped and started again keeps it going.
      if (sequenceRef.current.finish(seq) && mountedRef.current) {
        setRefreshing(false);
        setStreamingMore(false);
      }
      if (finishFullWait) {
        finishFullWait();
        if (fullLoadPromiseRef.current === myFullPromise) {
          fullLoadPromiseRef.current = null;
        }
      }
    }
  }, [dropAll, loadProducts, updateEdits, updateRows, updateServerSearchRows]);

  const setRowError = useCallback((leadId: string, message: string) => {
    updateEdits((current) => (current[leadId] ? { ...current, [leadId]: { ...current[leadId], error: message } } : current));
  }, [updateEdits]);

  /** One save for one row; the queue guarantees it is the only one in flight for that row. */
  const runSave = async (leadId: string, mode: 'auto' | 'explicit'): Promise<'done' | 'again'> => {
    const api = getCrmApi();
    const row = findKnownRow(leadId);
    const edit = editsRef.current[leadId];
    if (!api || !row || !edit) return 'done';
    const decision = crmSaveDecision(edit, row, Date.now());
    if (decision.kind === 'skip') {
      if (!edit.rejected) updateEdits((current) => withoutKey(current, leadId));
      return 'done';
    }
    if (decision.kind === 'invalid') {
      setRowError(leadId, decision.message);
      if (displayRef.current !== 'table') setError(`${leadDisplayName(row)}: ${decision.message}`);
      return 'done';
    }
    markSaving(leadId, true);
    try {
      const result = await api.saveCrmProfile(decision.input);
      // Rows and edits are updated even after the panel closed, so a final save on close builds on this one.
      // Only requests (reloads) wait for a mounted panel.
      const reload = crmReloadAfterSave(result);
      if (result.ok || result.error === 'profile_conflict') {
        if (result.workspaceId !== scopeRef.current) return 'done';
        const known = findKnownRow(leadId);
        if (!known) return 'done';
        // The answer carries the stored profile only; the row keeps the phone, messages and times it shows.
        const merged = crmRowWithProfile(known, result.profile);
        updateRows((current) => crmRowsOnSaved(current, merged));
        updateServerSearchRows((current) => crmRowsOnSaved(current, merged));
        if (!result.ok) {
          updateEdits((current) => ({ ...current, [leadId]: crmEditOnConflict(current[leadId], merged) }));
          setDrawerId((current) => current ?? leadId);
          setDrawerTab('profile');
          if (displayRef.current !== 'table') setError(`${leadDisplayName(merged)}: ${CRM_CONFLICT_MESSAGE}`);
          // Someone else is editing: read every page again so other rows they changed show too.
          if (reload && mountedRef.current) void loadRef.current(reload);
          return 'done';
        }
        const next = crmEditAfterSaved(editsRef.current[leadId], merged);
        updateEdits((current) => (next ? { ...current, [leadId]: next } : withoutKey(current, leadId)));
        if (mode === 'explicit') setNotice(`Đã lưu hồ sơ của ${leadDisplayName(merged)}.`);
        // Auto-record anonymized outcome telemetry ONLY when a lead whose script was copied/applied converts to deposit/delivered (0% PII).
        const prevStage = known.profile.stage;
        const nextStage = result.profile.stage;
        if (prevStage !== nextStage && (nextStage === 'deposit' || nextStage === 'delivered')) {
          const appliedChannel = coachedLeadsRef.current.get(leadId);
          if (appliedChannel) {
            coachedLeadsRef.current.delete(leadId);
            void window.electronAPI?.salesCoach?.recordFeedback?.({
              channel: appliedChannel,
              outcome: 'effective',
              stage: nextStage,
              objectionCodes: shownObjectionCodes(known),
              dedupKey: `${leadId}:${appliedChannel}:won`,
            }).catch(() => undefined);
          }
        }
        const pending = next !== null && !crmProfilesEqual(normalizeCrmProfile(next.draft), profileFromRow(merged));
        return pending ? 'again' : 'done';
      }
      if (result.reason === 'lead_not_found') {
        removeRow(leadId);
        setNotice('Khách này không còn trong danh sách.');
        return 'done';
      }
      // A 429 or a 503 is never retried by itself: the row waits for the user, and the next tick is skipped.
      if (crmShouldSkipNextTick(result)) skipTicksRef.current = 1;
      const view = crmSaveFailureView(result);
      if (view.dropRows) {
        dropAll(view.message);
        return 'done';
      }
      // The draft stays and the row stays editable; owner_not_eligible also re-reads page 1 for the assignees.
      setRowError(leadId, view.message);
      if (displayRef.current !== 'table') setError(`${leadDisplayName(row)}: ${view.message}`);
      if (reload && mountedRef.current) void loadRef.current(reload);
      return 'done';
    } catch {
      setRowError(leadId, GENERIC_SAVE_ERROR);
      if (displayRef.current !== 'table') setError(`${leadDisplayName(row)}: ${GENERIC_SAVE_ERROR}`);
      return 'done';
    } finally {
      markSaving(leadId, false);
    }
  };

  /**
   * An identity answer (Care CRM S3): the row takes the identity it returned (a 409 included), a customer who is
   * gone leaves, lost access drops every row, and a server problem rests the next tick. Requests are started by a
   * person only; nothing here polls.
   */
  const applyIdentityOutcome = useCallback((leadId: string, view: CrmIdentityOutcomeView) => {
    if (view.skipTick) skipTicksRef.current = 1;
    if (view.dropRows) {
      dropAll(view.message);
      return;
    }
    if (view.removeRow) {
      removeRow(leadId);
      setNotice(view.message);
      return;
    }
    const { identity } = view;
    if (identity && view.workspaceId === scopeRef.current) {
      // A list read still in flight may predate this answer: it is dropped, so it cannot put the older identity back.
      // A full reload ("Làm mới") caught that way is started again rather than lost.
      const rerunFull = sequenceRef.current.invalidate();
      updateRows((current) => crmRowsWithIdentity(current, leadId, identity));
      if (rerunFull && mountedRef.current) void loadRef.current('full');
    }
    // The customer's consent or the AI switch changed on the server: read page 1 again now, once.
    if (view.reloadList && mountedRef.current) void loadRef.current('page1');
  }, [dropAll, removeRow, updateRows]);

  const identityAct = useCallback(async (input: CustomerCareCrmIdentityActionInput): Promise<CrmIdentityOutcomeView> => {
    const api = getCrmApi();
    if (!api?.identityAction) return crmIdentityActionView(input.action, { ok: false, error: 'unsupported' });
    let view: CrmIdentityOutcomeView;
    try {
      view = crmIdentityActionView(input.action, await api.identityAction(input));
    } catch {
      view = crmIdentityActionView(input.action, { ok: false, error: 'unavailable' });
    }
    applyIdentityOutcome(input.leadId, view);
    return view;
  }, [applyIdentityOutcome]);

  /** "Cập nhật hồ sơ": main waits up to 45 s for the run, so the card shows its spinner that long at most. */
  const identityRefresh = useCallback(async (leadId: string): Promise<CrmIdentityOutcomeView> => {
    const api = getCrmApi();
    if (!api?.refreshIdentity) return crmIdentityRefreshView({ ok: false, error: 'unsupported' });
    let view: CrmIdentityOutcomeView;
    try {
      view = crmIdentityRefreshView(await api.refreshIdentity({ leadId }));
    } catch {
      view = crmIdentityRefreshView({ ok: false, error: 'unavailable' });
    }
    applyIdentityOutcome(leadId, view);
    return view;
  }, [applyIdentityOutcome]);

  const identityEnabled = meta?.identityEnabled ?? null;
  const consentAsk = meta?.consentAsk ?? null;
  const identityHandlers = useMemo<CrmIdentityHandlers | null>(() => {
    const api = getCrmApi();
    if (!api?.identityAction || !api.refreshIdentity) return null;
    return { enabled: identityEnabled, consentAsk, act: identityAct, refresh: identityRefresh };
  }, [identityEnabled, consentAsk, identityAct, identityRefresh]);
  // The Ads export and its counts fail closed on this (Care CRM S3): no export while the AI profile is off or unread.
  const identityUnavailable = meta?.identityUnavailable ?? false;
  const adsIdentityState = useMemo(
    () => ({ identityEnabled, identityUnavailable }),
    [identityEnabled, identityUnavailable],
  );
  // Unsaved drafts can only withhold a customer from the Ads preview and export (an unsaved "Không liên hệ").
  const adsDrafts = useMemo(() => crmDraftProfiles(edits), [edits]);
  // "Xuất CSV" never uses the rows on screen: pages 2–10 keep the identities of the last full load.
  const exportAds = useCallback(async (target: CrmMetaAudienceTarget) => {
    const api = getCrmApi();
    if (!api) return { ok: false as const, message: NO_APP_MESSAGE };
    return crmFreshAdsExport((input) => api.listCrm(input), target, {
      workspaceId: () => scopeRef.current,
      drafts: () => crmDraftProfiles(editsRef.current),
    });
  }, []);

  // The queue calls the latest save, so it always reads the current rows, edits and workspace.
  useEffect(() => {
    displayRef.current = display;
    runSaveRef.current = runSave;
  });

  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => {
    mountedRef.current = true;
    const queue = new CrmSaveQueue((leadId, mode) => runSaveRef.current(leadId, mode));
    queueRef.current = queue;
    return () => {
      mountedRef.current = false;
      // Leaving MyGraph: send what is still waiting, plus one final save for a row changed mid-save.
      queue.close();
      if (queueRef.current === queue) queueRef.current = null;
      // The "Làm mới" rest timer is left to run: it only touches state while mounted, and a development
      // re-mount (StrictMode) must not leave the button resting for good.
    };
  }, []);

  const visible = active && documentVisible;
  const visibleRef = useRef(visible);
  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const onBackfillUpdated = () => {
      lastFullLoadAtRef.current = null;
      if (visibleRef.current) {
        void loadRef.current('full');
      }
    };
    window.addEventListener(CRM_BACKFILL_UPDATED_EVENT, onBackfillUpdated);
    return () => window.removeEventListener(CRM_BACKFILL_UPDATED_EVENT, onBackfillUpdated);
  }, []);
  // Opening the tab reloads every page (at most once per refresh period); while it stays on screen the 60 s
  // tick reads page 1 only. A tick after a 429 or a 503 is skipped.
  useEffect(() => {
    if (!visible) return undefined;
    const reloadMode = crmShowReloadMode(lastFullLoadAtRef.current, Date.now(), rowsRef.current.length > 0);
    if (reloadMode) void load(reloadMode);
    const timer = setInterval(() => {
      if (skipTicksRef.current > 0) {
        skipTicksRef.current -= 1;
        return;
      }
      void load('page1');
    }, CRM_REFRESH_MS);
    return () => clearInterval(timer);
  }, [visible, load]);

  useEffect(() => {
    if (display !== 'table' || revealId === null) return;
    // 'nearest' scrolls only the CRM panel; 'center' would also shift the shell's overflow-hidden frames.
    document.getElementById(`crm-editor-${revealId}`)?.scrollIntoView({ block: 'nearest' });
    (
      document.getElementById(`crm-drawer-stage-${revealId}`)
      ?? document.getElementById(`crm-stage-${revealId}`)
    )?.focus({ preventScroll: true });
    setRevealId(null);
  }, [display, revealId]);

  /** The card's "Mở hồ sơ": back to the table with that customer's slide-over drawer open. */
  const openProfile = (leadId: string) => {
    const next = crmOpenProfile(leadId);
    selectDisplay(next.display);
    setDrawerId(next.expandedId);
    setDrawerTab('profile');
    setRevealId(next.revealId);
  };

  const toggleDrawer = (leadId: string) => {
    setDrawerId((current) => (current === leadId ? null : leadId));
  };

  const change = (row: CustomerCareCrmRow, profile: CustomerCareCrmProfileInput) => {
    // Always resolve against the canonical saved row so baseUpdatedAt and save comparison stay exact.
    const baseRow = findKnownRow(row.leadId) ?? row;
    if (crmRowReadOnly(baseRow)) return;
    updateEdits((current) => ({ ...current, [baseRow.leadId]: crmEditOnChange(current[baseRow.leadId], profile, baseRow) }));
    setNotice('');
    queueRef.current?.changed(baseRow.leadId);
  };

  const reapply = (row: CustomerCareCrmRow) => {
    const edit = editsRef.current[row.leadId];
    if (!edit) return;
    updateEdits((current) => ({ ...current, [row.leadId]: crmEditOnReapply(edit) }));
    queueRef.current?.changed(row.leadId);
  };

  /** Drops only the values the conflict rejected; anything typed since still saves as usual. */
  const discard = (row: CustomerCareCrmRow) => {
    const edit = editsRef.current[row.leadId];
    if (!edit) return;
    const next = crmEditOnDiscard(edit, row);
    updateEdits((current) => (next ? { ...current, [row.leadId]: next } : withoutKey(current, row.leadId)));
  };

  const copyPhone = async (row: CustomerCareCrmRow) => {
    try {
      await navigator.clipboard.writeText(row.phone);
      setError('');
      setNotice(`Đã sao chép số của ${leadDisplayName(row)}.`);
    } catch {
      setError('Không sao chép được. Bạn vẫn có thể chọn và sao chép số thủ công.');
    }
  };

  const copyText = async (text: string, successNotice: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setError('');
      setNotice(successNotice);
    } catch {
      setError('Không sao chép được. Bạn vẫn có thể chọn và sao chép nội dung thủ công.');
    }
  };

  /** The existing B1b purge: owner/manager delete the customer's lead, messages and (by cascade) profile. */
  const purge = async (row: CustomerCareCrmRow) => {
    const api = getCrmApi();
    if (!api?.purgeLead || !meta?.canDelete || purgingId !== null) return;
    if (!window.confirm(purgeLeadConfirmText(row))) return;
    setPurgingId(row.leadId);
    setError('');
    setNotice('');
    try {
      const result = await api.purgeLead({ leadId: row.leadId });
      if (!mountedRef.current) return;
      if (!result.ok) {
        const view = crmFailureView(result);
        if (crmShouldSkipNextTick(result)) skipTicksRef.current = 1;
        if (view.dropRows && result.error !== 'forbidden') dropAll(view.message);
        else setError(careLeadsErrorMessage(result, 'purge'));
        if (result.reason === 'lead_not_found') removeRow(row.leadId);
        return;
      }
      if (result.workspaceId !== scopeRef.current) return;
      removeRow(result.leadId);
      setNotice(`Đã xoá dữ liệu của ${leadDisplayName(row)}.`);
    } catch {
      if (mountedRef.current) setError('Chưa xoá được dữ liệu khách. Thử lại sau ít phút.');
    } finally {
      if (mountedRef.current) setPurgingId(null);
    }
  };

  const kickSyncRecent = useCallback(() => {
    const api = getCrmApi();
    const syncFn = api?.syncRecentLeads;
    if (!syncFn) return;
    void syncFn()
      .then((res) => {
        if (res.ok && res.leadsImported > 0 && mountedRef.current) {
          void loadRef.current('page1');
        }
      })
      .catch(() => undefined);
  }, []);

  const canPurge = Boolean(meta?.canDelete && getCrmApi()?.purgeLead);
  const salers = meta?.salers ?? NO_SALERS;
  const salerRouting = meta?.salerRouting ?? DEFAULT_SALER_ROUTING;
  const salerTeamRevision = meta?.salerTeamRevision ?? 0;
  const canManageSalerTeam = meta?.role === 'owner' || meta?.role === 'manager';

  const handleSaveTeam = useCallback(async (input: CustomerCareCrmTeamSaveInput): Promise<boolean> => {
    const api = getCrmApi();
    if (!api?.saveCrmTeam) {
      setSalerModalError('Máy chủ hoặc phiên bản ứng dụng chưa hỗ trợ lưu Đội Saler.');
      return false;
    }
    setSalerModalBusy(true);
    setSalerModalError('');
    try {
      const result = await api.saveCrmTeam(input);
      if (!mountedRef.current) return false;
      if (!result.ok) {
        if (result.error === 'team_conflict') {
          if (result.workspaceId === scopeRef.current && result.salers && result.routing && result.revision !== undefined) {
            setMeta((current) => (current ? {
              ...current,
              salers: result.salers!,
              salerRouting: result.routing!,
              salerTeamRevision: result.revision!,
            } : current));
          }
          setSalerModalError(CRM_TEAM_CONFLICT_MESSAGE);
          void loadRef.current('full');
          return false;
        }
        const view = crmFailureView(result);
        if (crmShouldSkipNextTick(result)) skipTicksRef.current = 1;
        if (view.dropRows) {
          setSalerModal((c) => ({ ...c, open: false }));
          dropAll(view.message);
        } else {
          setSalerModalError(view.message);
        }
        return false;
      }
      if (result.workspaceId !== scopeRef.current) return false;
      setMeta((current) => (current ? {
        ...current,
        salers: result.salers,
        salerRouting: result.routing,
        salerTeamRevision: result.revision,
      } : current));
      setNotice(`Đã lưu đội Saler (${result.salers.length} nhân viên).`);
      return true;
    } catch {
      if (mountedRef.current) setSalerModalError('Chưa lưu được đội Saler. Thử lại sau ít phút.');
      return false;
    } finally {
      if (mountedRef.current) setSalerModalBusy(false);
    }
  }, [dropAll]);

  const handleBulkAssign = useCallback(async (input: CustomerCareCrmBulkAssignInput): Promise<boolean> => {
    const api = getCrmApi();
    if (!api?.bulkAssignCrm) {
      setSalerModalError('Máy chủ hoặc phiên bản ứng dụng chưa hỗ trợ phân bổ tự động.');
      return false;
    }
    setSalerModalBusy(true);
    setSalerModalError('');
    try {
      const result = await api.bulkAssignCrm(input);
      if (!mountedRef.current) return false;
      if (!result.ok) {
        const view = crmFailureView(result);
        if (crmShouldSkipNextTick(result)) skipTicksRef.current = 1;
        if (view.dropRows) {
          setSalerModal((c) => ({ ...c, open: false }));
          dropAll(view.message);
        } else {
          setSalerModalError(view.message);
          if (input.assignments.length > CRM_BULK_ASSIGN_CHUNK) void loadRef.current('full');
        }
        return false;
      }
      if (result.workspaceId !== scopeRef.current) return false;
      updateRows((current) => crmRowsOnBulkAssigned(current, result.updated));
      updateServerSearchRows((current) => crmRowsOnBulkAssigned(current, result.updated));
      if (result.updated.length > 0) {
        const byLead = new Map(result.updated.map((item) => [item.leadId, item]));
        updateEdits((current) => {
          let changed = false;
          const next: Record<string, CrmRowEdit> = { ...current };
          for (const [leadId, edit] of Object.entries(current)) {
            const patch = byLead.get(leadId);
            if (!patch) continue;
            changed = true;
            next[leadId] = {
              ...edit,
              baseUpdatedAt: patch.updatedAt,
              draft: {
                ...edit.draft,
                salerId: patch.salerId,
                ownerUserId: patch.ownerUserId,
                ...(patch.careStep !== null ? { careStep: patch.careStep } : {}),
              },
            };
          }
          return changed ? next : current;
        });
      }
      setSalerModal((c) => ({ ...c, open: false }));
      setNotice(
        `Đã phân bổ ${result.assignedCount} khách`
        + `${result.conflictCount > 0 ? ` (${result.conflictCount} xung đột)` : ''}`
        + `${result.skippedCount > 0 ? ` · bỏ qua ${result.skippedCount}` : ''}.`,
      );
      if (result.conflictCount > 0) void loadRef.current('full');
      return true;
    } catch {
      if (mountedRef.current) {
        setSalerModalError('Chưa phân bổ được. Thử lại sau ít phút.');
        if (input.assignments.length > CRM_BULK_ASSIGN_CHUNK) void loadRef.current('full');
      }
      return false;
    } finally {
      if (mountedRef.current) setSalerModalBusy(false);
    }
  }, [dropAll, updateEdits, updateRows, updateServerSearchRows]);

  const pageSources = meta?.pageSources ?? NO_PAGE_SOURCES;
  const fallbackPage = snapshotPages[0] ?? null;
  const allPageSources = useMemo(
    () => mergeCrmPageSources(pageSources, snapshotPages),
    [pageSources, snapshotPages],
  );
  const pageOptions = useMemo(
    () => crmPageOptions(rows, allPageSources, fallbackPage),
    [rows, allPageSources, fallbackPage],
  );
  const pageLabelOf = useCallback(
    (pageId: string) => resolveCrmPageLabel(pageId, allPageSources, fallbackPage),
    [allPageSources, fallbackPage],
  );

  const salesCoachHandlers = useMemo<CrmSalesCoachHandlers>(() => ({
    generateScript: async (input) => {
      const coachBridge = typeof window !== 'undefined' ? window.electronAPI?.salesCoach : undefined;
      if (!coachBridge?.generateScript) {
        return { ok: false, error: 'unavailable', message: 'Tính năng AI Kịch bản Sale chưa sẵn sàng.' };
      }
      return coachBridge.generateScript({
        row: input.row,
        products: [...input.products],
        identityEnabled: input.identityEnabled,
      });
    },
    saveLesson: async (input) => {
      const coachBridge = typeof window !== 'undefined' ? window.electronAPI?.salesCoach : undefined;
      if (!coachBridge?.saveLesson) {
        return { ok: false, error: 'Tính năng lưu kinh nghiệm chưa sẵn sàng.' };
      }
      return coachBridge.saveLesson(input);
    },
    distillFromCrm: async (input) => {
      const coachBridge = typeof window !== 'undefined' ? window.electronAPI?.salesCoach : undefined;
      if (!coachBridge?.distillFromCrm) {
        return { ok: false, error: 'Tính năng chưng cất kinh nghiệm chưa sẵn sàng.' };
      }
      const pinnedWorkspaceId = scopeRef.current ?? undefined;
      return coachBridge.distillFromCrm({
        rows: [...input.rows],
        products: [...input.products],
        identityEnabled: input.identityEnabled,
        ...(pinnedWorkspaceId ? { expectedWorkspaceId: pinnedWorkspaceId } : {}),
      });
    },
    recordFeedback: async (input) => {
      const coachBridge = typeof window !== 'undefined' ? window.electronAPI?.salesCoach : undefined;
      if (!coachBridge?.recordFeedback) {
        return { ok: false, error: 'Tính năng phản hồi kịch bản chưa sẵn sàng.' };
      }
      if (input.outcome === 'applied' && typeof input.dedupKey === 'string') {
        const leadPart = input.dedupKey.split(':')[0];
        if (leadPart) coachedLeadsRef.current.set(leadPart, input.channel);
      }
      return coachBridge.recordFeedback(input);
    },
    ensureAllLoaded: async () => {
      const startScope = scopeRef.current;
      if (fullLoadPromiseRef.current) {
        await fullLoadPromiseRef.current;
      } else if (metaPartialRef.current) {
        await loadRef.current('full');
      }
      if (startScope !== null && scopeRef.current !== startScope) {
        return [];
      }
      return rowsRef.current;
    },
  }), []);

  const unassignedCount = useMemo(
    () => rows.filter((row) => (row.profile.salerId ?? null) === null && row.profile.ownerUserId === null).length,
    [rows],
  );

  const mergedRows = useMemo(
    () => mergeCrmSearchRows(rows, serverSearchRows),
    [rows, serverSearchRows],
  );

  const trimmedSearchQuery = (filter.query ?? '').trim();
  const shouldUseServerSearch = Boolean(
    visible
    && activeWorkspaceId !== null
    && trimmedSearchQuery.length >= 2
    && serverSearchState.status !== 'unsupported'
    && (streamingMore || Boolean(meta?.truncated)),
  );

  useEffect(() => {
    const until = serverSearchState.cooldownUntilMs;
    if (until === null) return undefined;
    setCooldownNow(Date.now());
    const interval = setInterval(() => {
      const nowTick = Date.now();
      setCooldownNow(nowTick);
      if (nowTick >= until) {
        clearInterval(interval);
        setServerSearchState((current) => crmSearchOnCooldownTick(current, until, nowTick));
      }
    }, 1_000);
    return () => clearInterval(interval);
  }, [serverSearchState.cooldownUntilMs]);

  useEffect(() => {
    if (trimmedSearchQuery.length < 2) {
      searchSeqRef.current += 1;
      const activeEditedIds = new Set(Object.keys(editsRef.current));
      updateServerSearchRows((current) =>
        reconcileServerSearchRows(current, [], rowsRef.current, activeEditedIds, removedRef.current),
      );
      const nowMs = Date.now();
      setServerSearchState((current) => crmSearchOnShortQuery(current, nowMs));
      return undefined;
    }
    if (!shouldUseServerSearch) {
      searchSeqRef.current += 1;
      setServerSearchState((current) =>
        current.status === 'searching'
          ? {
              ...current,
              status: current.cooldownUntilMs !== null && current.cooldownUntilMs > Date.now() ? 'rate_limited' : 'idle',
            }
          : current,
      );
      return undefined;
    }
    if (serverSearchState.cooldownUntilMs !== null && Date.now() < serverSearchState.cooldownUntilMs) {
      searchSeqRef.current += 1;
      return undefined;
    }
    const api = getCrmApi();
    const expectedWorkspaceId = activeWorkspaceId;
    if (!api?.searchCrm || !expectedWorkspaceId || scopeRef.current !== expectedWorkspaceId) return undefined;

    const seq = ++searchSeqRef.current;
    setServerSearchState((current) => ({ ...current, status: 'searching' }));

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await api.searchCrm!({
            q: trimmedSearchQuery,
            ...(filter.pageId && filter.pageId !== 'any' ? { pageId: filter.pageId } : {}),
            ...(filter.stage !== 'any' ? { stage: filter.stage } : {}),
            limit: 200,
          });
          if (!mountedRef.current || seq !== searchSeqRef.current) return;
          if (!res.ok) {
            if (crmShouldSkipNextTick(res)) skipTicksRef.current = 1;
            const view = crmFailureView(res);
            if (view.dropRows) {
              dropAll(view.message);
              return;
            }
            const nowMs = Date.now();
            if (res.reason === 'rate_limited') setCooldownNow(nowMs);
            setServerSearchState((current) =>
              crmSearchOnFailure(current, res.error, res.reason, nowMs, res.retryAfterSec),
            );
            return;
          }
          if (!scopeRef.current || res.workspaceId !== expectedWorkspaceId || res.workspaceId !== scopeRef.current) {
            return;
          }
          const activeEditedIds = new Set(Object.keys(editsRef.current));
          updateServerSearchRows((current) =>
            reconcileServerSearchRows(current, res.rows, rowsRef.current, activeEditedIds, removedRef.current),
          );
          setServerSearchState({
            status: 'done',
            scannedCount: res.scannedCount,
            truncated: res.truncated,
            cooldownUntilMs: null,
          });
        } catch {
          if (!mountedRef.current || seq !== searchSeqRef.current) return;
          setServerSearchState({ status: 'idle', scannedCount: 0, truncated: false, cooldownUntilMs: null });
        }
      })();
    }, 600);

    return () => clearTimeout(timer);
  }, [
    activeWorkspaceId,
    dropAll,
    filter.pageId,
    filter.stage,
    serverSearchState.cooldownUntilMs,
    shouldUseServerSearch,
    trimmedSearchQuery,
    updateServerSearchRows,
  ]);

  useEffect(() => {
    if (trimmedSearchQuery.length >= 2 || serverSearchRowsRef.current.length === 0) return;
    const activeEditedIds = new Set(Object.keys(edits));
    const pruned = reconcileServerSearchRows(
      serverSearchRowsRef.current,
      [],
      rowsRef.current,
      activeEditedIds,
      removedRef.current,
    );
    if (pruned.length !== serverSearchRowsRef.current.length) {
      updateServerSearchRows(() => pruned);
    }
  }, [edits, trimmedSearchQuery, updateServerSearchRows]);

  const shown = crmVisibleRows(mergedRows, filter, now, drawerId, salers);
  const todayCount = crmCallTodayCount(mergedRows, now);
  const filterResetKey = `${filter.view}\n${filter.stage}\n${filter.pageId ?? 'any'}\n${filter.persona ?? 'any'}\n${filter.salerId ?? 'any'}\n${filter.careStep ?? 'any'}\n${filter.staleOnly ? '1' : '0'}\n${filter.query ?? ''}`;
  const [tablePager, setTablePager] = useState<{ key: string; limit: number }>(() => ({
    key: filterResetKey,
    limit: PAGE_RENDER_STEP,
  }));
  const tableRenderLimit = tablePager.key === filterResetKey ? tablePager.limit : PAGE_RENDER_STEP;

  /**
   * Live rows with unsaved drafts overlaid, so Graph hubs and workspaces react immediately. The identity stays the
   * server's (Care CRM S3): the identity card shows it and its staff actions are sent against its version, so a
   * locally composed identity must never replace it.
   */
  const liveRows = useMemo(
    () => mergedRows.map((row) => {
      const draft = edits[row.leadId]?.draft;
      return draft && !crmRowReadOnly(row)
        ? { ...row, profile: { ...row.profile, ...draft, productFactIds: [...draft.productFactIds] } }
        : row;
    }),
    [mergedRows, edits],
  );

  const stageFilteredLiveRows = useMemo(
    () => crmFilterRows(liveRows, filter, { salers, nowMs: now }),
    [liveRows, filter, salers, now],
  );

  const lifecycleLiveRows = useMemo(
    () => crmFilterRows(liveRows, filter, { ignoreStage: true, salers, nowMs: now }),
    [liveRows, filter, salers, now],
  );

  const troubledRow = useMemo(
    () => mergedRows.find((item) => Boolean(edits[item.leadId]?.rejected || edits[item.leadId]?.error)) ?? null,
    [mergedRows, edits],
  );
  const troubledEdit = troubledRow ? edits[troubledRow.leadId] ?? null : null;

  const drawerRow = useMemo(
    () => (drawerId === null ? null : mergedRows.find((item) => item.leadId === drawerId) ?? null),
    [mergedRows, drawerId],
  );
  const drawerIndex = drawerRow ? shown.findIndex((item) => item.leadId === drawerRow.leadId) : -1;
  const hasPrev = drawerIndex > 0;
  const hasNext = drawerIndex >= 0 && drawerIndex < shown.length - 1;

  const hasActiveFilters = (filter.pageId ?? 'any') !== 'any'
    || filter.stage !== 'any'
    || (filter.persona ?? 'any') !== 'any'
    || (filter.salerId ?? 'any') !== 'any'
    || (filter.careStep ?? 'any') !== 'any'
    || Boolean(filter.staleOnly)
    || (filter.query?.trim() ?? '') !== '';

  return (
    <section className="v2-crm" aria-labelledby="v2-crm-title">
      <header className="v2-crm__header">
        <div className="v2-crm__heading">
          <h2 id="v2-crm-title" className="v2-crm__title">Khách để lại số</h2>
          <p className="v2-crm__lead">
            CRM đa Page &amp; Nhận diện (AI) khi khách đồng ý — Saler, Ads SHA-256, Hậu mãi &amp; MyGraph.
          </p>
        </div>
        {phase.state === 'ready' && (
          <div className="v2-crm__refresh">
            {canManageSalerTeam && (
              <button
                type="button"
                className="v2-button v2-button--primary"
                onClick={() => {
                  setSalerModalError('');
                  setSalerModal({ open: true, tab: 'distribute', mode: salerRouting.mode, rescueSalerId: null });
                }}
              >
                <span>⚡ Phân bổ Saler tự động</span>
                {unassignedCount > 0 && <span className="v2-crm__badge-count">{unassignedCount}</span>}
              </button>
            )}
            <button
              type="button"
              className={`v2-button v2-button--ghost${showSalerMatrix ? ' is-selected' : ''}`}
              aria-pressed={showSalerMatrix}
              onClick={() => setShowSalerMatrix((current) => !current)}
            >
              📊 Bao quát Saler
            </button>
            <span className="v2-crm__meta" aria-live="polite">
              {streamingMore
                ? `● Đang nạp thêm khách (${rows.length}+)…`
                : `● Đồng bộ liên tục${lastSyncedAt !== null ? ` · Cập nhật ${new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit' }).format(lastSyncedAt)}` : ''}`}
            </span>
            {refreshResting && !refreshing && <span className="v2-crm__meta" id="v2-crm-refresh-note">Vừa tải xong</span>}
            <button
              type="button"
              className="v2-button v2-button--ghost"
              disabled={refreshing || refreshResting}
              title={refreshResting && !refreshing ? REFRESH_RESTING_NOTE : undefined}
              aria-describedby={refreshResting && !refreshing ? 'v2-crm-refresh-note' : undefined}
              onClick={() => {
                kickSyncRecent();
                void load('full', true);
              }}
            >
              {refreshing ? 'Đang tải…' : 'Làm mới'}
            </button>
          </div>
        )}
      </header>

      {phase.state === 'loading' && <p className="v2-crm__hint" role="status">Đang tải CRM…</p>}

      {phase.state === 'blocked' && (
        <div className="v2-empty">
          <p role="alert">{phase.message}</p>
          {phase.message !== CRM_FORBIDDEN_MESSAGE && phase.message !== NO_APP_MESSAGE && (
            <button
              type="button"
              className="v2-button"
              disabled={refreshing || refreshResting}
              title={refreshResting && !refreshing ? REFRESH_RESTING_NOTE : undefined}
              onClick={() => { void load('full', true); }}
            >
              Thử lại
            </button>
          )}
        </div>
      )}

      {phase.state === 'ready' && (
        <>
          {error && <p className="v2-crm__error" role="alert">{error}</p>}
          {display !== 'table' && troubledRow && troubledEdit && (
            <div className="v2-crm__conflict" role="alert">
              <p>
                <strong>{`${leadDisplayName(troubledRow)}: ${troubledEdit.error || CRM_CONFLICT_MESSAGE}`}</strong>{' '}
                {troubledEdit.rejected
                  ? 'Có người vừa cập nhật hồ sơ khách này trên máy chủ.'
                  : 'Hồ sơ khách này chưa lưu được.'}
              </p>
              <div className="v2-crm__buttons">
                <button type="button" className="v2-button" onClick={() => openProfile(troubledRow.leadId)}>
                  Mở hồ sơ xử lý trong Bảng
                </button>
              </div>
            </div>
          )}
          {notice && <p className="v2-crm__notice" role="status">{notice}</p>}
          {meta?.identityUnavailable && <p className="v2-crm__hint" role="status">AI hồ sơ khách tạm không tải được.</p>}

          {rows.length > 0 && (
            <CrmEnterpriseKpiStrip
              rows={liveRows}
              savedRows={rows}
              products={products}
              nowMs={now}
              pageCount={pageOptions.length}
              identityState={adsIdentityState}
              display={display}
              onSelectDisplay={selectDisplay}
            />
          )}

          <div className="v2-crm__toolbar" role="search" aria-label="Thanh điều hướng và bộ lọc CRM">
            <div className="v2-crm__views">
              <CustomerCrmDisplaySwitch display={display} onChange={setDisplay} />
              {display === 'table' && (
                <div className="v2-project-tabs" role="group" aria-label="Danh sách">
                  <button
                    type="button"
                    className={`v2-tab${filter.view === 'today' ? ' is-active' : ''}`}
                    aria-pressed={filter.view === 'today'}
                    onClick={() => setFilter((current) => ({ ...current, view: 'today' }))}
                  >
                    {`Hôm nay (${todayCount})`}
                  </button>
                  <button
                    type="button"
                    className={`v2-tab${filter.view === 'all' ? ' is-active' : ''}`}
                    aria-pressed={filter.view === 'all'}
                    onClick={() => setFilter((current) => ({ ...current, view: 'all' }))}
                  >
                    {`Tất cả (${rows.length})`}
                  </button>
                </div>
              )}
            </div>

            {display !== 'ads' && (
              <div className="v2-crm__controls">
                {(display === 'table' || display === 'saler' || display === 'lifecycle') && (
                  <label className="v2-crm__inline-filter v2-crm__inline-filter--search" htmlFor="v2-crm-search">
                    <span className="v2-visually-hidden">Tìm khách theo tên, SĐT hoặc ghi chú</span>
                    <input
                      id="v2-crm-search"
                      type="search"
                      className="v2-field__input"
                      placeholder="Tìm tên, SĐT, ghi chú…"
                      value={filter.query ?? ''}
                      onChange={(event) => {
                        const query = event.currentTarget.value;
                        setFilter((current) => ({ ...current, query }));
                      }}
                    />
                  </label>
                )}

                {(display === 'table' || display === 'saler' || display === 'lifecycle')
                  && trimmedSearchQuery.length >= 2
                  && crmSearchStatusText(serverSearchState, cooldownNow) && (
                    <span style={{ fontSize: '12px', opacity: 0.78, whiteSpace: 'nowrap' }} aria-live="polite">
                      {crmSearchStatusText(serverSearchState, cooldownNow)}
                    </span>
                  )}

                {pageOptions.length > 0 && (
                  <label className="v2-crm__inline-filter" htmlFor="v2-crm-page-filter">
                    <span className="v2-visually-hidden">Nguồn Page</span>
                    <select
                      id="v2-crm-page-filter"
                      className="v2-field__select"
                      value={filter.pageId ?? 'any'}
                      onChange={(event) => {
                        const pageId = event.currentTarget.value;
                        setFilter((current) => ({ ...current, pageId }));
                      }}
                    >
                      <option value="any">{`Tất cả Page (${pageOptions.length})`}</option>
                      {pageOptions.map((opt) => (
                        <option key={opt.pageId} value={opt.pageId}>
                          {`${opt.label} (${opt.count})`}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {(display === 'table' || display === 'graph' || display === 'saler') && (
                  <label className="v2-crm__inline-filter" htmlFor="v2-crm-stage-filter">
                    <span className="v2-visually-hidden">Giai đoạn</span>
                    <select
                      id="v2-crm-stage-filter"
                      className="v2-field__select"
                      value={filter.stage}
                      onChange={(event) => {
                        const stage = event.currentTarget.value as CustomerCareCrmStage | 'any';
                        setFilter((current) => ({ ...current, stage }));
                      }}
                    >
                      <option value="any">Tất cả giai đoạn</option>
                      {CRM_STAGE_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                  </label>
                )}

                {(display === 'table' || display === 'saler' || display === 'lifecycle') && (
                  <label className="v2-crm__inline-filter" htmlFor="v2-crm-persona-filter">
                    <span className="v2-visually-hidden">Chân dung P1 đến P4</span>
                    <select
                      id="v2-crm-persona-filter"
                      className="v2-field__select"
                      value={filter.persona ?? 'any'}
                      onChange={(event) => {
                        const persona = event.currentTarget.value as CrmPersonaFilter;
                        setFilter((current) => ({ ...current, persona }));
                      }}
                    >
                      <option value="any">Mọi chân dung P1–P4</option>
                      {CRM_PERSONA_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{`${opt.value} · ${opt.shortLabel}`}</option>
                      ))}
                      <option value="unclassified">Chưa phân nhóm</option>
                    </select>
                  </label>
                )}

                {hasActiveFilters && (
                  <button
                    type="button"
                    className="v2-button v2-button--ghost"
                    onClick={() => setFilter((current) => ({
                      ...current,
                      stage: 'any',
                      pageId: 'any',
                      persona: 'any',
                      salerId: 'any',
                      careStep: 'any',
                      staleOnly: false,
                      query: '',
                    }))}
                  >
                    Xoá lọc
                  </button>
                )}
              </div>
            )}
          </div>

          {display !== 'ads' && (rows.length > 0 || salers.length > 0 || showSalerMatrix) && (
            <CustomerCrmSalerBar
              rows={liveRows}
              salers={salers}
              filter={filter}
              nowMs={now}
              canManageTeam={canManageSalerTeam}
              showMatrix={showSalerMatrix}
              mySalerId={mySalerId}
              onSelectMySalerId={setMySalerId}
              onChangeFilter={(patch) => setFilter((current) => ({ ...current, ...patch }))}
              onOpenTeamModal={() => {
                setSalerModalError('');
                setSalerModal({ open: true, tab: 'team' });
              }}
              onOpenRescueModal={(rescueSalerId) => {
                setSalerModalError('');
                setSalerModal({ open: true, tab: 'distribute', mode: 'rescue_stale', rescueSalerId });
              }}
            />
          )}

          {rows.length === 0 ? (
            <div className="v2-empty">
              <p>Chưa có khách nào để lại số. Khi khách gửi số điện thoại qua tin nhắn Page, khách sẽ hiện ở đây.</p>
            </div>
          ) : display === 'graph' ? (
            stageFilteredLiveRows.length === 0 ? (
              <div className="v2-empty">
                <p>Không có khách nào khớp bộ lọc.</p>
              </div>
            ) : (
              <CustomerCrmGraphSlot
                rows={stageFilteredLiveRows}
                products={products}
                assignees={meta?.assignees ?? NO_ASSIGNEES}
                nowMs={now}
                onCopy={(row) => { void copyPhone(row); }}
                onOpenProfile={openProfile}
                identityHandlers={identityHandlers}
                canDelete={canPurge}
                onPurge={(row) => { void purge(row); }}
              />
            )
          ) : display === 'saler' ? (
            stageFilteredLiveRows.length === 0 ? (
              <div className="v2-empty">
                <p>Không có khách nào khớp bộ lọc.</p>
              </div>
            ) : (
              <CrmSalerWorkspace
                rows={stageFilteredLiveRows}
                products={products}
                assignees={meta?.assignees ?? NO_ASSIGNEES}
                salers={salers}
                savingIds={savingIds}
                edits={edits}
                nowMs={now}
                identityEnabled={identityEnabled}
                streamingMore={streamingMore}
                partialLoad={Boolean(meta?.partial)}
                resolvePageLabel={pageLabelOf}
                filterResetKey={filterResetKey}
                onChangeProfile={change}
                onCopyText={(text, msg) => { void copyText(text, msg); }}
                onOpenProfile={openProfile}
                salesCoachHandlers={salesCoachHandlers}
              />
            )
          ) : display === 'ads' ? (
            <CrmAdsWorkspace
              rows={rows}
              identityState={adsIdentityState}
              drafts={adsDrafts}
              onExport={exportAds}
              onNotify={(kind, msg) => {
                if (kind === 'error') {
                  setNotice('');
                  setError(msg);
                } else {
                  setError('');
                  setNotice(msg);
                }
              }}
            />
          ) : display === 'lifecycle' ? (
            <CrmLifecycleWorkspace
              rows={lifecycleLiveRows}
              products={products}
              nowMs={now}
              identityEnabled={identityEnabled}
              resolvePageLabel={pageLabelOf}
              filterResetKey={filterResetKey}
              onChangeProfile={change}
              onCopyText={(text, msg) => { void copyText(text, msg); }}
              onOpenProfile={openProfile}
            />
          ) : shown.length === 0 ? (
            <div className="v2-empty">
              <p>{filter.view === 'today' && !hasActiveFilters ? 'Hôm nay chưa có khách cần gọi.' : 'Không có khách nào khớp bộ lọc.'}</p>
            </div>
          ) : (
            <div className={`v2-crm__master-detail${drawerRow ? ' has-drawer' : ''}`}>
              <CustomerCrmTableSection
                shown={shown}
                renderLimit={tableRenderLimit}
                drawerId={drawerId}
                edits={edits}
                savingIds={savingIds}
                purgingId={purgingId}
                nowMs={now}
                assignees={meta?.assignees ?? NO_ASSIGNEES}
                salers={salers}
                products={products}
                canDelete={canPurge}
                identityHandlers={identityHandlers}
                resolvePageLabel={pageLabelOf}
                onChange={change}
                onToggle={toggleDrawer}
                onSave={(leadId) => queueRef.current?.saveNow(leadId)}
                onCopy={(row) => { void copyPhone(row); }}
                onPurge={(row) => { void purge(row); }}
                onReapply={reapply}
                onDiscard={discard}
                onShowMore={() => setTablePager((current) => ({
                  key: filterResetKey,
                  limit: (current.key === filterResetKey ? current.limit : PAGE_RENDER_STEP) + PAGE_RENDER_STEP,
                }))}
                onShowAll={() => setTablePager({ key: filterResetKey, limit: shown.length })}
              />

              {drawerRow && (
                <CustomerCrmDrawer
                  row={drawerRow}
                  profile={edits[drawerRow.leadId]?.draft ?? profileFromRow(drawerRow)}
                  edit={edits[drawerRow.leadId] ?? null}
                  saving={savingIds.has(drawerRow.leadId)}
                  nowMs={now}
                  pageLabel={pageLabelOf(drawerRow.pageId)}
                  assignees={meta?.assignees ?? NO_ASSIGNEES}
                  salers={salers}
                  products={products}
                  canDelete={canPurge}
                  purging={purgingId === drawerRow.leadId}
                  identityHandlers={identityHandlers}
                  identityEnabled={identityEnabled}
                  salesCoachHandlers={salesCoachHandlers}
                  onCopyText={(text, msg) => { void copyText(text, msg); }}
                  tab={drawerTab}
                  onTabChange={setDrawerTab}
                  positionLabel={drawerIndex >= 0 ? `${drawerIndex + 1}/${shown.length}` : undefined}
                  hasPrev={hasPrev}
                  hasNext={hasNext}
                  onPrev={() => {
                    if (hasPrev) setDrawerId(shown[drawerIndex - 1]!.leadId);
                  }}
                  onNext={() => {
                    if (hasNext) setDrawerId(shown[drawerIndex + 1]!.leadId);
                  }}
                  onClose={() => setDrawerId(null)}
                  onChange={(profile) => change(drawerRow, profile)}
                  onSave={() => queueRef.current?.saveNow(drawerRow.leadId)}
                  onCopy={() => { void copyPhone(drawerRow); }}
                  onPurge={() => { void purge(drawerRow); }}
                  onReapply={() => reapply(drawerRow)}
                  onDiscard={() => discard(drawerRow)}
                />
              )}
            </div>
          )}

          {meta?.partial ? (
            <div className="v2-crm__partial-warning" role="status">
              <span>{`Mạng tạm gián đoạn khi tải trang tiếp theo — đang giữ ${rows.length} khách đã tải được.`}</span>
              <button
                type="button"
                className="v2-button v2-button--ghost"
                disabled={refreshing || refreshResting}
                onClick={() => { void load('full'); }}
              >
                Tải lại đủ danh sách
              </button>
            </div>
          ) : meta?.truncated ? (
            <p className="v2-crm__hint">Đang hiện 5.000 khách mới nhất.</p>
          ) : null}

          {salerModal.open && (
            <Suspense fallback={null}>
              <CustomerCrmSalerModal
                open={salerModal.open}
                initialTab={salerModal.tab}
                initialMode={salerModal.mode}
                initialRescueSalerId={salerModal.rescueSalerId}
                rows={liveRows}
                filteredRows={stageFilteredLiveRows}
                salers={salers}
                routing={salerRouting}
                teamRevision={salerTeamRevision}
                pageOptions={pageOptions}
                assignees={meta?.assignees ?? NO_ASSIGNEES}
                nowMs={now}
                busy={salerModalBusy}
                modalError={salerModalError}
                onClose={() => { if (!salerModalBusy) setSalerModal((c) => ({ ...c, open: false })); }}
                onBulkAssign={handleBulkAssign}
                onSaveTeam={handleSaveTeam}
              />
            </Suspense>
          )}
        </>
      )}
    </section>
  );
}
