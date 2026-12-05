import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  CustomerCareCrmAssignee,
  CustomerCareCrmProfileInput,
  CustomerCareCrmRow,
  CustomerCareCrmSalerMember,
} from '../../shared/customer-care-types';
import {
  buildCustomerPortrait,
  buildLifecyclePlan,
  buildSalerPlaybook,
  crmAdsExportBlock,
  selectMetaAudience,
  summarizeAdsAudiences,
  type CrmAdsBucket,
  type CrmAdsExportBlock,
  type CrmAdsIdentityState,
  type CrmEnterpriseProduct,
  type CrmLifecycleCategory,
  type CrmLifecycleItem,
  type CrmMetaAudienceTarget,
  type CrmSalerPriorityBand,
} from '../../shared/customer-crm-enterprise';
import {
  CRM_CARE_STEP_META,
  CRM_SALER_COLOR_PALETTE,
  applyCareStepTransition,
  resolveEffectiveCareStep,
} from '../../shared/customer-crm-saler-routing';
import { buildDailySalesTriage } from '../../shared/care-daily-triage';
import {
  shownObjectionCodes,
  type SalesCoachFeedbackInput,
  type SalesCoachOutput,
  type SalesCoachResult,
  type SalesScriptChannel,
} from '../../shared/sales-script-guard';
import { formatLeadPhone, leadDisplayName } from './customer-care-leads-flow';
import {
  CRM_CONFLICT_MESSAGE,
  PAGE_RENDER_STEP,
  crmAssigneeLabel,
  crmCallTodayCount,
  crmDue,
  crmRowReadOnly,
  crmStageLabel,
  effectiveCrmRenderLimit,
  formatCrmDay,
  formatCrmDue,
  profileFromRow,
  resolveCrmRowSaler,
  type CrmRowEdit,
} from './customer-crm-flow';
import type { CrmAdsExportOutcome } from './customer-crm-ads-export';
import type { CrmDisplay } from './customer-crm-graph';

// ---------------------------------------------------------------------------
// Shared display helpers
// ---------------------------------------------------------------------------

const PRIORITY_META: Readonly<Record<CrmSalerPriorityBand, { label: string; tone: 'hot' | 'warm' | 'normal' | 'closed' }>> = {
  hot: { label: 'Ưu tiên nóng', tone: 'hot' },
  warm: { label: 'Ấm', tone: 'warm' },
  normal: { label: 'Thường', tone: 'normal' },
  closed: { label: 'Không gọi', tone: 'closed' },
};

const ADS_EXPORT_OPTIONS: ReadonlyArray<{ value: CrmMetaAudienceTarget; label: string }> = [
  { value: 'all', label: 'Tất cả đủ điều kiện' },
  { value: 'high_intent', label: 'Khách ấm chưa chốt (high_intent)' },
  { value: 'vip_lookalike', label: 'VIP Lookalike 1%–3% (vip_lookalike)' },
  { value: 'reengage_lost', label: 'Winback · Đánh thức khách cũ (reengage_lost)' },
  { value: 'P1', label: 'P1 · Gia chủ nhà mới / Sắm chính' },
  { value: 'P2', label: 'P2 · Gia đình truyền thống / Lễ Tết' },
  { value: 'P3', label: 'P3 · Khách mua Quà biếu / Tri ân' },
  { value: 'P4', label: 'P4 · Khách khảo giá / Ngân sách' },
];

const BUCKET_TITLES: Readonly<Record<CrmAdsBucket, { title: string; subtitle: string }>> = {
  high_intent: {
    title: 'Khách ấm chưa chốt (high_intent)',
    subtitle: 'Retargeting bám đuổi chốt đơn bằng video thực tế & chứng thực chất lượng',
  },
  vip_lookalike: {
    title: 'Hạt giống khách đã cọc / đã mua (vip_lookalike)',
    subtitle: 'Tạo Lookalike 1%–3% tìm khách mới đồng gu & loại trừ khỏi phễu lạnh',
  },
  reengage_lost: {
    title: 'Đánh thức khách cũ (reengage_lost)',
    subtitle: 'Chiến dịch ưu đãi đợt xưởng & nhắc mua sắm dịp Lễ / Tết',
  },
  suppressed: {
    title: 'Tệp loại trừ bắt buộc (suppressed)',
    subtitle: 'Chống lãng phí ngân sách & tuân thủ nghiêm quyền từ chối liên hệ',
  },
};

const TRUNCATED_NOTE = ' Chỉ gồm 5.000 khách mới nhất.';

export interface CrmRenderPaginationProps {
  renderedCount: number;
  totalCount: number;
  step?: number;
  onShowMore: () => void;
  onShowAll: () => void;
}

export function CrmRenderPagination({
  renderedCount,
  totalCount,
  step = PAGE_RENDER_STEP,
  onShowMore,
  onShowAll,
}: CrmRenderPaginationProps) {
  if (totalCount <= step || renderedCount >= totalCount) return null;
  return (
    <div className="v2-crm__render-pager" role="navigation" aria-label="Phân trang hiển thị khách hàng">
      <span className="v2-crm__meta" role="status" aria-live="polite">
        {`Đang hiển thị ${renderedCount} / ${totalCount} khách hàng`}
      </span>
      <div className="v2-crm__buttons">
        <button
          type="button"
          className="v2-button v2-button--ghost"
          onClick={onShowMore}
        >
          {`Hiện thêm ${step} khách`}
        </button>
        <button
          type="button"
          className="v2-button v2-button--ghost"
          onClick={onShowAll}
        >
          Hiện tất cả
        </button>
      </div>
    </div>
  );
}

const ADS_EXPORT_BLOCK_NOTES: Readonly<Record<CrmAdsExportBlock, string>> = {
  identity_off:
    'Xuất tệp Ads đang khoá: AI hồ sơ khách chưa bật cho dự án này, nên chưa có khách nào bấm "Đồng ý" qua izzi.',
  identity_unavailable:
    'Xuất tệp Ads tạm khoá: AI hồ sơ khách chưa tải được nên chưa kiểm tra được khách nào đã đồng ý. Bấm "Làm mới" rồi thử lại.',
};

// ---------------------------------------------------------------------------
// 1. Enterprise CRM KPI Strip
// ---------------------------------------------------------------------------

export interface CrmEnterpriseKpiStripProps {
  rows: readonly CustomerCareCrmRow[];
  /** Canonical server-saved rows for Ads consent counts (defaults to `rows`). */
  savedRows?: readonly CustomerCareCrmRow[];
  products: readonly CrmEnterpriseProduct[];
  nowMs: number;
  /** Distinct Facebook Page source count across CRM leads. */
  pageCount?: number;
  /** The list answer's identity state: the Ads count follows the export gate. */
  identityState: CrmAdsIdentityState;
  display: CrmDisplay;
  onSelectDisplay: (display: CrmDisplay) => void;
}

export function CrmEnterpriseKpiStrip({
  rows,
  savedRows,
  products,
  nowMs,
  pageCount,
  identityState,
  display,
  onSelectDisplay,
}: CrmEnterpriseKpiStripProps) {
  const stats = useMemo(() => {
    const todayCount = crmCallTodayCount(rows, nowMs);
    const liveAds = summarizeAdsAudiences(rows, identityState);
    const persistedRows = savedRows ?? rows;
    const persistedAds = savedRows ? summarizeAdsAudiences(savedRows, identityState) : liveAds;
    const classifiedCount =
      liveAds.byPersona.P1.count + liveAds.byPersona.P2.count + liveAds.byPersona.P3.count + liveAds.byPersona.P4.count;
    const lifecycle = buildLifecyclePlan(rows, products, nowMs, { identityEnabled: identityState.identityEnabled });
    const overdueLifecycle = lifecycle.filter((item) => item.isOverdue).length;
    return {
      total: rows.length,
      todayCount,
      classifiedCount,
      byPersona: liveAds.byPersona,
      consentedAds: selectMetaAudience(persistedRows, 'all', identityState).phones.length,
      warmLeads: persistedAds.buckets.high_intent.count,
      lifecycleTotal: lifecycle.length,
      overdueLifecycle,
    };
  }, [rows, savedRows, products, nowMs, identityState]);

  return (
    <div className="v2-crm-kpis" role="region" aria-label="Chỉ số tổng quan Enterprise CRM">
      <button
        type="button"
        className={`v2-crm-kpi${display === 'table' ? ' is-active' : ''}`}
        aria-pressed={display === 'table'}
        onClick={() => onSelectDisplay('table')}
      >
        <span className="v2-crm-kpi__label">Tổng khách</span>
        <strong className="v2-crm-kpi__value">{stats.total}</strong>
        <span className="v2-crm-kpi__sub">
          {pageCount && pageCount > 0 ? `${pageCount} Page nguồn` : 'Hồ sơ SĐT trong dự án'}
        </span>
      </button>

      <button
        type="button"
        className={`v2-crm-kpi${display === 'saler' ? ' is-active' : ''}${stats.todayCount > 0 ? ' is-alert' : ''}`}
        aria-pressed={display === 'saler'}
        onClick={() => onSelectDisplay('saler')}
      >
        <span className="v2-crm-kpi__label">Cần gọi hôm nay</span>
        <strong className="v2-crm-kpi__value">{stats.todayCount}</strong>
        <span className="v2-crm-kpi__sub">Ưu tiên kịch bản Saler</span>
      </button>

      <button
        type="button"
        className={`v2-crm-kpi${display === 'graph' ? ' is-active' : ''}`}
        aria-pressed={display === 'graph'}
        onClick={() => onSelectDisplay('graph')}
      >
        <span className="v2-crm-kpi__label">Chân dung P1–P4</span>
        <strong className="v2-crm-kpi__value">{stats.classifiedCount}</strong>
        <span className="v2-crm-kpi__sub">
          {`P1:${stats.byPersona.P1.count} · P2:${stats.byPersona.P2.count} · P3:${stats.byPersona.P3.count} · P4:${stats.byPersona.P4.count}`}
        </span>
      </button>

      <button
        type="button"
        className={`v2-crm-kpi${display === 'ads' ? ' is-active' : ''}`}
        aria-pressed={display === 'ads'}
        onClick={() => onSelectDisplay('ads')}
      >
        <span className="v2-crm-kpi__label">Đủ điều kiện Ads</span>
        <strong className="v2-crm-kpi__value">{stats.consentedAds}</strong>
        <span className="v2-crm-kpi__sub">{`Đã đồng ý · ${stats.warmLeads} khách ấm`}</span>
      </button>

      <button
        type="button"
        className={`v2-crm-kpi${display === 'lifecycle' ? ' is-active' : ''}${stats.overdueLifecycle > 0 ? ' is-alert' : ''}`}
        aria-pressed={display === 'lifecycle'}
        onClick={() => onSelectDisplay('lifecycle')}
      >
        <span className="v2-crm-kpi__label">Lịch Hậu mãi / Remarketing</span>
        <strong className="v2-crm-kpi__value">{stats.overdueLifecycle > 0 ? stats.overdueLifecycle : stats.lifecycleTotal}</strong>
        <span className="v2-crm-kpi__sub">
          {stats.overdueLifecycle > 0
            ? `${stats.overdueLifecycle} đến hạn / quá hạn (${stats.lifecycleTotal} mốc)`
            : `${stats.lifecycleTotal} mốc chăm sóc dự kiến`}
        </span>
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. Enterprise View 1 — Saler Workspace ("Phục vụ Saler")
// ---------------------------------------------------------------------------

export interface CrmSalesCoachHandlers {
  generateScript: (input: {
    row: CustomerCareCrmRow;
    products: readonly CrmEnterpriseProduct[];
    identityEnabled: boolean;
  }) => Promise<SalesCoachResult>;
  saveLesson: (input: {
    title: string;
    summary: string;
    kind?: 'lesson' | 'procedure' | 'pitfall';
  }) => Promise<{ ok: true; recordId: string } | { ok: false; error: string }>;
  distillFromCrm: (input: {
    rows: readonly CustomerCareCrmRow[];
    products: readonly CrmEnterpriseProduct[];
    identityEnabled: boolean;
  }) => Promise<{ ok: true; queuedCount: number } | { ok: false; error: string }>;
  recordFeedback?: (input: SalesCoachFeedbackInput) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Wait for background full-CRM pagination (or retry partial load) before triage/distillation (R2 fix). */
  ensureAllLoaded?: () => Promise<readonly CustomerCareCrmRow[]>;
}

export interface CrmSalerWorkspaceProps {
  rows: readonly CustomerCareCrmRow[];
  products: readonly CrmEnterpriseProduct[];
  assignees: readonly CustomerCareCrmAssignee[];
  salers?: readonly CustomerCareCrmSalerMember[];
  savingIds: ReadonlySet<string>;
  edits?: Readonly<Record<string, CrmRowEdit>>;
  nowMs: number;
  /** The list answer's identityEnabled: unless true, the order layer (products, occasion, timeline) is guessed from the chat. */
  identityEnabled: boolean | null;
  streamingMore?: boolean;
  partialLoad?: boolean;
  resolvePageLabel?: (pageId: string) => string;
  filterResetKey?: string;
  onChangeProfile: (row: CustomerCareCrmRow, nextProfile: CustomerCareCrmProfileInput) => void;
  onCopyText: (text: string, successMessage: string) => void;
  onOpenProfile: (leadId: string) => void;
  salesCoachHandlers?: CrmSalesCoachHandlers;
}

type SalerBandFilter = 'all' | 'hot' | 'warm' | 'normal';

export function CrmSalerWorkspace({
  rows,
  products,
  assignees,
  salers = [],
  savingIds,
  edits,
  nowMs,
  identityEnabled,
  streamingMore = false,
  partialLoad = false,
  resolvePageLabel,
  filterResetKey = '',
  onChangeProfile,
  onCopyText,
  onOpenProfile,
  salesCoachHandlers,
}: CrmSalerWorkspaceProps) {
  const [bandFilter, setBandFilter] = useState<SalerBandFilter>('all');
  const [showTriage, setShowTriage] = useState(false);
  const [ensuringPages, setEnsuringPages] = useState(false);
  const [distillNotice, setDistillNotice] = useState<string | null>(null);
  const [distilling, setDistilling] = useState(false);
  const [coachByLead, setCoachByLead] = useState<Record<string, SalesCoachOutput>>({});
  const [coachBusyLead, setCoachBusyLead] = useState<string | null>(null);
  const [coachErrorByLead, setCoachErrorByLead] = useState<Record<string, string>>({});
  const [coachChannelByLead, setCoachChannelByLead] = useState<Record<string, SalesScriptChannel>>({});
  const [lessonNoticeByLead, setLessonNoticeByLead] = useState<Record<string, string>>({});
  const [feedbackByLead, setFeedbackByLead] = useState<Record<string, 'effective' | 'needs_edit'>>({});
  const [batchPrep, setBatchPrep] = useState<{ running: boolean; done: number; total: number; summary: string | null }>({
    running: false,
    done: 0,
    total: 0,
    summary: null,
  });
  const batchCancelRef = useRef(false);

  useEffect(() => () => {
    batchCancelRef.current = true;
  }, []);

  const dailyTriage = useMemo(
    () => (showTriage
      ? buildDailySalesTriage(rows, { products, salers, identityEnabled: identityEnabled ?? undefined, nowMs })
      : null),
    [showTriage, rows, products, salers, identityEnabled, nowMs],
  );

  async function handleToggleTriage() {
    if (showTriage) {
      setShowTriage(false);
      return;
    }
    if ((streamingMore || partialLoad) && salesCoachHandlers?.ensureAllLoaded) {
      setEnsuringPages(true);
      try {
        await salesCoachHandlers.ensureAllLoaded();
      } finally {
        setEnsuringPages(false);
      }
    }
    setShowTriage(true);
  }

  async function handleBatchPrepTop10() {
    if (!dailyTriage || !salesCoachHandlers?.generateScript) return;
    if (batchPrep.running) {
      batchCancelRef.current = true;
      return;
    }
    const byLead = new Map(rows.map((r) => [r.leadId, r]));
    const orderedIds = [
      ...dailyTriage.urgent.map((e) => e.leadId),
      ...dailyTriage.followup.map((e) => e.leadId),
    ];
    const targets: CustomerCareCrmRow[] = [];
    for (const id of orderedIds) {
      if (targets.length >= 10) break;
      if (coachByLead[id]) continue;
      const candidate = byLead.get(id);
      if (
        candidate
        && !crmRowReadOnly(candidate)
        && candidate.profile.stage !== 'do_not_contact'
        && !candidate.identity?.consent?.noMarketing
        && !candidate.identity?.consent?.eraseRequestedAt
      ) {
        targets.push(candidate);
      }
    }
    if (targets.length === 0) {
      setBatchPrep({
        running: false,
        done: 0,
        total: 0,
        summary: 'Top khách nóng đã có sẵn kịch bản AI trong phiên này (chờ Saler duyệt & sao chép).',
      });
      return;
    }

    batchCancelRef.current = false;
    setBatchPrep({ running: true, done: 0, total: targets.length, summary: null });
    let succeeded = 0;
    let failed = 0;
    for (let i = 0; i < targets.length; i += 1) {
      if (batchCancelRef.current) break;
      const target = targets[i]!;
      setCoachBusyLead(target.leadId);
      try {
        const res = await salesCoachHandlers.generateScript({
          row: target,
          products,
          identityEnabled: identityEnabled === true,
        });
        if (res.ok) {
          succeeded += 1;
          setCoachByLead((prev) => ({ ...prev, [target.leadId]: res.data }));
        } else {
          failed += 1;
          setCoachErrorByLead((prev) => ({ ...prev, [target.leadId]: res.message }));
        }
      } catch {
        failed += 1;
      } finally {
        setCoachBusyLead((cur) => (cur === target.leadId ? null : cur));
      }
      setBatchPrep({ running: true, done: i + 1, total: targets.length, summary: null });
    }
    const stopped = batchCancelRef.current;
    setBatchPrep({
      running: false,
      done: succeeded + failed,
      total: targets.length,
      summary: stopped
        ? `Đã dừng soạn sẵn (${succeeded}/${targets.length} kịch bản hoàn tất — chỉ lưu nháp để Saler tự duyệt, không tự gửi).`
        : `Đã soạn sẵn ${succeeded}/${targets.length} kịch bản khách nóng${failed > 0 ? ` (${failed} lỗi)` : ''} — chờ Saler duyệt & sao chép (không tự gửi).`,
    });
  }

  async function handleRecordCoachFeedback(
    row: CustomerCareCrmRow,
    coach: SalesCoachOutput,
    channel: SalesScriptChannel,
    outcome: 'applied' | 'effective' | 'needs_edit',
  ) {
    if (!salesCoachHandlers?.recordFeedback) return;
    try {
      const res = await salesCoachHandlers.recordFeedback({
        channel,
        outcome,
        stage: row.profile.stage,
        objectionCodes: shownObjectionCodes(row),
        usedKnowledgeIds: coach.usedKnowledgeIds,
        dedupKey: `${row.leadId}:${channel}:${outcome}`,
      });
      if (res.ok && (outcome === 'effective' || outcome === 'needs_edit')) {
        setFeedbackByLead((prev) => ({ ...prev, [row.leadId]: outcome }));
        setLessonNoticeByLead((prev) => ({
          ...prev,
          [row.leadId]: outcome === 'effective'
            ? 'Đã ghi nhận phản hồi ẩn danh: Kịch bản hiệu quả (0% PII).'
            : 'Đã ghi nhận phản hồi ẩn danh: Cần tinh chỉnh kịch bản (0% PII).',
        }));
      }
    } catch {
      // Best-effort anonymized telemetry; never disrupt Saler workflow.
    }
  }

  async function handleGenerateAiScript(row: CustomerCareCrmRow) {
    if (!salesCoachHandlers?.generateScript) {
      setCoachErrorByLead((prev) => ({ ...prev, [row.leadId]: 'Tính năng AI Kịch bản Sale chưa sẵn sàng.' }));
      return;
    }
    setCoachBusyLead(row.leadId);
    setCoachErrorByLead((prev) => {
      const next = { ...prev };
      delete next[row.leadId];
      return next;
    });
    try {
      const res = await salesCoachHandlers.generateScript({
        row,
        products,
        identityEnabled: identityEnabled === true,
      });
      if (res.ok) {
        setCoachByLead((prev) => ({ ...prev, [row.leadId]: res.data }));
      } else {
        setCoachErrorByLead((prev) => ({ ...prev, [row.leadId]: res.message }));
      }
    } catch {
      setCoachErrorByLead((prev) => ({ ...prev, [row.leadId]: 'Không tạo được kịch bản AI lúc này. Thử lại sau.' }));
    } finally {
      setCoachBusyLead((cur) => (cur === row.leadId ? null : cur));
    }
  }

  async function handleSaveLessonToVault(row: CustomerCareCrmRow, coach: SalesCoachOutput) {
    if (!salesCoachHandlers?.saveLesson) {
      setLessonNoticeByLead((prev) => ({ ...prev, [row.leadId]: 'Tính năng lưu kinh nghiệm chưa sẵn sàng.' }));
      return;
    }
    try {
      const res = await salesCoachHandlers.saveLesson({
        title: `Kinh nghiệm xử lý: ${coach.buyerDiagnosis.slice(0, 90)}`,
        summary: `${coach.objectionStrategy} · Bước tiếp: ${coach.nextBestAction}`,
        kind: 'lesson',
      });
      setLessonNoticeByLead((prev) => ({
        ...prev,
        [row.leadId]: res.ok
          ? 'Đã đưa kinh nghiệm sạch (0% PII) vào Hộp duyệt (Vault & Lọc).'
          : res.error,
      }));
    } catch {
      setLessonNoticeByLead((prev) => ({
        ...prev,
        [row.leadId]: 'Không lưu được kinh nghiệm lúc này. Thử lại sau.',
      }));
    }
  }

  async function handleDistillCohortLessons() {
    if (!salesCoachHandlers?.distillFromCrm) {
      setDistillNotice('Tính năng chưng cất kinh nghiệm chưa sẵn sàng.');
      return;
    }
    setDistilling(true);
    setDistillNotice(null);
    try {
      let targetRows: readonly CustomerCareCrmRow[] = rows;
      if ((streamingMore || partialLoad) && salesCoachHandlers.ensureAllLoaded) {
        setDistillNotice('Đang nạp đủ toàn bộ trang khách CRM trước khi chưng cất…');
        const full = await salesCoachHandlers.ensureAllLoaded();
        if (full.length === 0 && rows.length > 0) {
          setDistillNotice('Workspace vừa thay đổi trong lúc nạp danh sách — vui lòng thử lại.');
          return;
        }
        if (full.length >= rows.length) targetRows = full;
      }
      const res = await salesCoachHandlers.distillFromCrm({
        rows: targetRows,
        products,
        identityEnabled: identityEnabled === true,
      });
      if (!res.ok) {
        setDistillNotice(res.error);
      } else if (res.queuedCount === 0) {
        setDistillNotice(`Đã quét ${targetRows.length} khách — chưa có cụm mẫu nào đạt ngưỡng >= 3 hồ sơ mới để chưng cất vào Hộp duyệt.`);
      } else {
        setDistillNotice(`Đã quét ${targetRows.length} khách & chưng cất ${res.queuedCount} kinh nghiệm bán hàng (0% PII) vào Hộp duyệt (Vault & Lọc).`);
      }
    } catch {
      setDistillNotice('Không chưng cất được kinh nghiệm lúc này.');
    } finally {
      setDistilling(false);
    }
  }
  const pagerKey = `${filterResetKey}\n${bandFilter}`;
  const [pager, setPager] = useState<{ key: string; limit: number }>(() => ({
    key: pagerKey,
    limit: PAGE_RENDER_STEP,
  }));
  const renderLimit = pager.key === pagerKey ? pager.limit : PAGE_RENDER_STEP;

  const items = useMemo(() => {
    const built = rows.map((row) => {
      const portrait = buildCustomerPortrait(row, products, nowMs, { identityEnabled });
      const playbook = buildSalerPlaybook(row, portrait, products, nowMs);
      const due = crmDue(row.profile, nowMs);
      return { row, playbook, due };
    });

    return built.sort((a, b) => (
      b.playbook.priorityScore - a.playbook.priorityScore
      || (a.due === 'overdue' ? -1 : 0) - (b.due === 'overdue' ? -1 : 0)
      || Date.parse(b.row.phoneCapturedAt) - Date.parse(a.row.phoneCapturedAt)
    ));
  }, [rows, products, nowMs, identityEnabled]);

  const counts = useMemo(() => ({
    all: items.length,
    hot: items.filter((item) => item.playbook.priorityBand === 'hot').length,
    warm: items.filter((item) => item.playbook.priorityBand === 'warm').length,
    normal: items.filter((item) => item.playbook.priorityBand === 'normal').length,
  }), [items]);

  const visibleItems = useMemo(
    () => (bandFilter === 'all' ? items : items.filter((item) => item.playbook.priorityBand === bandFilter)),
    [items, bandFilter],
  );
  const effectiveLimit = effectiveCrmRenderLimit(visibleItems.length, renderLimit);
  const renderedItems = useMemo(
    () => visibleItems.slice(0, effectiveLimit),
    [visibleItems, effectiveLimit],
  );

  return (
    <div className="v2-crm-workspace" role="region" aria-label="Phân hệ Phục vụ Saler">
      <div className="v2-crm-workspace__bar">
        <div className="v2-project-tabs" role="group" aria-label="Lọc mức ưu tiên gọi điện">
          <button
            type="button"
            className={`v2-tab${bandFilter === 'all' ? ' is-active' : ''}`}
            aria-pressed={bandFilter === 'all'}
            onClick={() => setBandFilter('all')}
          >
            {`Tất cả (${counts.all})`}
          </button>
          <button
            type="button"
            className={`v2-tab${bandFilter === 'hot' ? ' is-active' : ''}`}
            aria-pressed={bandFilter === 'hot'}
            onClick={() => setBandFilter('hot')}
          >
            {`Ưu tiên nóng (${counts.hot})`}
          </button>
          <button
            type="button"
            className={`v2-tab${bandFilter === 'warm' ? ' is-active' : ''}`}
            aria-pressed={bandFilter === 'warm'}
            onClick={() => setBandFilter('warm')}
          >
            {`Ấm (${counts.warm})`}
          </button>
          <button
            type="button"
            className={`v2-tab${bandFilter === 'normal' ? ' is-active' : ''}`}
            aria-pressed={bandFilter === 'normal'}
            onClick={() => setBandFilter('normal')}
          >
            {`Thường (${counts.normal})`}
          </button>
        </div>
        <div className="v2-crm__buttons">
          <button
            type="button"
            className={`v2-button ${showTriage ? 'v2-button--primary' : 'v2-button--ghost'}`}
            disabled={ensuringPages}
            onClick={() => void handleToggleTriage()}
          >
            {ensuringPages
              ? 'Đang nạp đủ trang…'
              : showTriage
                ? 'Ẩn lịch việc hôm nay'
                : '📋 Lập việc Sale hôm nay'}
          </button>
          <button
            type="button"
            className="v2-button v2-button--ghost"
            disabled={distilling || ensuringPages || rows.length === 0}
            onClick={() => void handleDistillCohortLessons()}
          >
            {distilling ? 'Đang chưng cất…' : '🧠 Chưng cất kinh nghiệm vào Vault'}
          </button>
        </div>
      </div>

      {distillNotice && (
        <p className="v2-crm__meta" role="status" style={{ margin: '0 0 8px' }}>
          {distillNotice}
        </p>
      )}

      {dailyTriage && (
        <section
          className="v2-crm-saler-card"
          aria-label="Kế hoạch công việc Sale hôm nay"
          style={{ marginBottom: 12 }}
        >
          <header className="v2-crm-saler-card__header">
            <div className="v2-crm-saler-card__who">
              <strong>{`Kế hoạch Sale hôm nay · ${dailyTriage.totalActiveLeads} khách hoạt động`}</strong>
              <span className="v2-crm-chip">
                {streamingMore
                  ? `Đang nạp thêm (${rows.length}+)…`
                  : partialLoad
                    ? `Quét tạm ${rows.length} khách (mạng gián đoạn)`
                    : `Đã quét đủ ${rows.length} khách`}
              </span>
              <span className="v2-crm-priority is-hot">{`Gọi ngay: ${dailyTriage.urgentCount}`}</span>
              <span className="v2-crm-priority is-warm">{`Bám đuổi: ${dailyTriage.followupCount}`}</span>
              <span className="v2-crm-priority is-normal">{`Hậu mãi/Remarketing: ${dailyTriage.lifecycleCount}`}</span>
            </div>
            <div className="v2-crm__buttons">
              {salesCoachHandlers?.generateScript && (
                <button
                  type="button"
                  className={`v2-button ${batchPrep.running ? 'v2-button--primary' : 'v2-button--ghost'}`}
                  disabled={dailyTriage.urgentCount + dailyTriage.followupCount === 0}
                  onClick={() => void handleBatchPrepTop10()}
                >
                  {batchPrep.running
                    ? `⏹ Dừng soạn (${batchPrep.done}/${batchPrep.total})`
                    : '⚡ Soạn sẵn Top 10 khách nóng'}
                </button>
              )}
              <button
                type="button"
                className="v2-button v2-button--ghost"
                onClick={() => onCopyText(dailyTriage.markdownSummary, 'Đã sao chép kế hoạch Sale hôm nay (0% PII).')}
              >
                Sao chép tóm tắt
              </button>
            </div>
          </header>
          {batchPrep.summary && (
            <p className="v2-crm__meta" role="status" style={{ margin: '4px 0 6px' }}>
              {batchPrep.summary}
            </p>
          )}
          {dailyTriage.bySaler.length > 0 && (
            <div className="v2-crm-saler-card__block">
              <span className="v2-field__label">Phân bổ theo Saler</span>
              <ul className="v2-crm-saler-card__questions">
                {dailyTriage.bySaler.slice(0, 8).map((w) => (
                  <li key={w.salerId ?? 'unassigned'}>
                    {`${w.salerName}: ${w.urgent} gấp · ${w.followup} bám đuổi · ${w.lifecycle} hậu mãi (tổng ${w.total})`}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {visibleItems.length === 0 ? (
        <div className="v2-empty">
          <p>Không có khách nào thuộc nhóm mức ưu tiên đang chọn.</p>
        </div>
      ) : (
        <>
          <div className="v2-crm-saler-list">
            {renderedItems.map(({ row, playbook, due }) => {
            const name = leadDisplayName(row);
            const priority = PRIORITY_META[playbook.priorityBand];
            const readOnly = crmRowReadOnly(row);
            const profile = profileFromRow(row);

            return (
              <article key={row.leadId} className="v2-crm-saler-card" aria-label={`Kịch bản Saler cho ${name}`}>
                <header className="v2-crm-saler-card__header">
                  <div className="v2-crm-saler-card__who">
                    <span className={`v2-crm-priority is-${priority.tone}`}>
                      {`${priority.label} · ${playbook.priorityScore}đ`}
                    </span>
                    <h3 className="v2-crm-saler-card__name">{name}</h3>
                    {resolvePageLabel && <span className="v2-crm__page-tag">{resolvePageLabel(row.pageId)}</span>}
                    {row.zaloMentioned && <span className="v2-badge">Có nhắc Zalo</span>}
                    <span className="v2-crm__phone">{formatLeadPhone(row.phone)}</span>
                    <button
                      type="button"
                      className="v2-button v2-button--ghost"
                      aria-label={`Sao chép số của ${name}`}
                      onClick={() => onCopyText(row.phone, `Đã sao chép số của ${name}.`)}
                    >
                      Sao chép số
                    </button>
                  </div>
                  <div className="v2-crm-saler-card__meta">
                    {(() => {
                      const stepMeta = CRM_CARE_STEP_META[resolveEffectiveCareStep(row)];
                      const saler = resolveCrmRowSaler(salers, row.profile);
                      const pal = saler ? CRM_SALER_COLOR_PALETTE[saler.color] : null;
                      return (
                        <>
                          <span
                            className="v2-crm-step-badge"
                            style={{ background: stepMeta.bg, borderColor: stepMeta.border, color: stepMeta.text }}
                          >
                            {stepMeta.label}
                          </span>
                          <span className="v2-crm-chip">{crmStageLabel(row.profile.stage)}</span>
                          {saler && pal ? (
                            <span
                              className="v2-crm-saler-chip"
                              style={{ background: pal.bg, borderColor: pal.border, color: pal.text }}
                            >
                              {saler.name}
                            </span>
                          ) : (
                            <span className="v2-crm__meta">{crmAssigneeLabel(assignees, row.profile.ownerUserId)}</span>
                          )}
                        </>
                      );
                    })()}
                    {savingIds.has(row.leadId) && <span className="v2-crm__meta">Đang lưu…</span>}
                  </div>
                </header>

                <div className="v2-crm-saler-card__script">
                  <div className="v2-crm-saler-card__script-head">
                    <span className="v2-field__label">Kịch bản mở lời gọi điện / Zalo</span>
                    {playbook.canContact && (
                      <div className="v2-crm__buttons">
                        <button
                          type="button"
                          className="v2-button v2-button--ghost"
                          disabled={coachBusyLead === row.leadId}
                          onClick={() => void handleGenerateAiScript(row)}
                        >
                          {coachBusyLead === row.leadId ? 'Đang soạn AI…' : '✨ AI Kịch bản Sale (Vault + Facts)'}
                        </button>
                        <button
                          type="button"
                          className="v2-button v2-button--ghost"
                          onClick={() => onCopyText(playbook.opener, `Đã sao chép kịch bản mở lời cho ${name}.`)}
                        >
                          Sao chép kịch bản
                        </button>
                      </div>
                    )}
                  </div>
                  <p className="v2-crm-saler-card__opener">{playbook.opener}</p>
                </div>

                {coachErrorByLead[row.leadId] && (
                  <p className="v2-crm__error" role="alert">{coachErrorByLead[row.leadId]}</p>
                )}

                {playbook.canContact && (() => {
                  const coach = coachByLead[row.leadId];
                  if (!coach) return null;
                  const ch: SalesScriptChannel = coachChannelByLead[row.leadId] ?? 'zalo';
                  const activeScript = coach.scripts[ch];
                  return (
                    <div className="v2-crm-saler-card__block" role="region" aria-label={`AI Sales Coach cho ${name}`}>
                      <div className="v2-crm-saler-card__script-head">
                        <span className="v2-field__label">
                          {`AI Sales Coach (${coach.source === 'ai' ? 'AI + Vault + Facts' : 'Bản dự phòng offline'})`}
                        </span>
                        <span className="v2-badge">
                          {coach.factGuardPassed
                            ? '✓ Khớp Shop Facts'
                            : `⚠ Đã chặn ${coach.guardFindings.length} cam kết ngoài Facts`}
                        </span>
                      </div>
                      <p className="v2-crm-saler-card__hint">
                        <strong>Đọc vị:</strong> {coach.buyerDiagnosis}
                      </p>
                      {coach.evidenceQuotes.length > 0 && (
                        <p className="v2-crm__meta">
                          {`Bằng chứng: "${coach.evidenceQuotes.join('" · "')}"`}
                        </p>
                      )}
                      {coach.usedKnowledgeTitles.length > 0 && (
                        <p className="v2-crm__meta">
                          {`Đã áp dụng kinh nghiệm Vault: ${coach.usedKnowledgeTitles.join(' · ')}`}
                        </p>
                      )}
                      <div className="v2-project-tabs" role="group" aria-label="Chọn kênh kịch bản AI" style={{ margin: '6px 0' }}>
                        {(['zalo', 'call', 'messenger'] as const).map((channelKey) => (
                          <button
                            key={channelKey}
                            type="button"
                            className={`v2-tab${ch === channelKey ? ' is-active' : ''}`}
                            aria-pressed={ch === channelKey}
                            onClick={() => setCoachChannelByLead((prev) => ({ ...prev, [row.leadId]: channelKey }))}
                          >
                            {channelKey === 'zalo' ? 'Zalo' : channelKey === 'call' ? 'Gọi điện' : 'Messenger'}
                          </button>
                        ))}
                      </div>
                      <p className="v2-crm-saler-card__opener">{activeScript}</p>
                      <p className="v2-crm__meta">{`Xử lý rào cản: ${coach.objectionStrategy}`}</p>
                      <div className="v2-crm__buttons" style={{ marginTop: 6 }}>
                        <button
                          type="button"
                          className="v2-button v2-button--ghost"
                          onClick={() => {
                            onCopyText(activeScript, `Đã sao chép kịch bản ${ch.toUpperCase()} cho ${name}.`);
                            void handleRecordCoachFeedback(row, coach, ch, 'applied');
                          }}
                        >
                          Sao chép kịch bản AI
                        </button>
                        {salesCoachHandlers?.recordFeedback && (
                          <>
                            <button
                              type="button"
                              className={`v2-button ${feedbackByLead[row.leadId] === 'effective' ? 'v2-button--primary' : 'v2-button--ghost'}`}
                              disabled={feedbackByLead[row.leadId] === 'effective'}
                              onClick={() => void handleRecordCoachFeedback(row, coach, ch, 'effective')}
                            >
                              {feedbackByLead[row.leadId] === 'effective' ? '✓ Đã ghi hiệu quả' : '✓ Hiệu quả'}
                            </button>
                            <button
                              type="button"
                              className={`v2-button ${feedbackByLead[row.leadId] === 'needs_edit' ? 'v2-button--primary' : 'v2-button--ghost'}`}
                              disabled={feedbackByLead[row.leadId] === 'needs_edit'}
                              onClick={() => void handleRecordCoachFeedback(row, coach, ch, 'needs_edit')}
                            >
                              {feedbackByLead[row.leadId] === 'needs_edit' ? '✎ Đã ghi cần sửa' : '✎ Cần sửa'}
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="v2-button v2-button--ghost"
                          onClick={() => void handleSaveLessonToVault(row, coach)}
                        >
                          + Lưu kinh nghiệm vào Hộp duyệt
                        </button>
                      </div>
                      {lessonNoticeByLead[row.leadId] && (
                        <p className="v2-crm__meta" role="status">{lessonNoticeByLead[row.leadId]}</p>
                      )}
                    </div>
                  );
                })()}

                {playbook.discoveryQuestions.length > 0 && (
                  <div className="v2-crm-saler-card__block">
                    <span className="v2-field__label">Câu hỏi khai thác phần còn thiếu</span>
                    <ul className="v2-crm-saler-card__questions">
                      {playbook.discoveryQuestions.map((question, idx) => (
                        <li key={idx}>{question}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="v2-crm-saler-card__block">
                  <span className="v2-field__label">Gợi ý xử lý từ chối & chốt đơn</span>
                  <p className="v2-crm-saler-card__hint">{playbook.objectionHint}</p>
                  <details className="v2-crm-disclosure">
                    <summary>{`Checklist chốt đơn (${playbook.closingChecklist.length} bước)`}</summary>
                    <ul className="v2-crm-saler-card__questions">
                      {playbook.closingChecklist.map((step, idx) => (
                        <li key={idx}>{step}</li>
                      ))}
                    </ul>
                  </details>
                </div>

                <footer className="v2-crm-saler-card__footer">
                  <div className="v2-crm-saler-card__next">
                    {(due === 'overdue' || due === 'today') && (
                      <span className={`v2-crm__due is-${due}`}>{due === 'overdue' ? 'Quá hạn' : 'Hôm nay'}</span>
                    )}
                    <span className="v2-crm__meta">
                      {row.profile.nextStep
                        ? `Hiện tại: ${row.profile.nextStep}${row.profile.nextStepDueAt ? ` (${formatCrmDue(row.profile.nextStepDueAt)})` : ''}`
                        : `Đề xuất: ${playbook.suggestedNextStep}`}
                    </span>
                  </div>
                  <div className="v2-crm__buttons">
                    {!readOnly && playbook.canContact && (
                      <>
                        <button
                          type="button"
                          className="v2-button v2-button--ghost"
                          onClick={() => onChangeProfile(row, applyCareStepTransition(profile, 'step2_called', nowMs))}
                        >
                          Đã gọi
                        </button>
                        <button
                          type="button"
                          className="v2-button v2-button--ghost"
                          onClick={() => onChangeProfile(row, applyCareStepTransition(profile, 'step3_zalo', nowMs))}
                        >
                          Đã KB Zalo
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="v2-button v2-button--primary"
                      disabled={readOnly || !playbook.canContact}
                      onClick={() => onChangeProfile(row, applyLifecycleNextStep(profile, playbook))}
                    >
                      Áp dụng việc tiếp theo
                    </button>
                    <button
                      type="button"
                      className="v2-button v2-button--ghost"
                      onClick={() => onOpenProfile(row.leadId)}
                    >
                      Mở hồ sơ
                    </button>
                  </div>
                </footer>

                {edits?.[row.leadId]?.rejected ? (
                  <div className="v2-crm__conflict" role="alert">
                    <p>
                      <strong>{edits[row.leadId]!.error || CRM_CONFLICT_MESSAGE}</strong>{' '}
                      Bấm &ldquo;Mở hồ sơ&rdquo; để xem và xử lý xung đột trên Bảng.
                    </p>
                  </div>
                ) : edits?.[row.leadId]?.error ? (
                  <p className="v2-crm__error" role="alert">{edits[row.leadId]!.error}</p>
                ) : null}
              </article>
            );
          })}
          </div>
          <CrmRenderPagination
            renderedCount={renderedItems.length}
            totalCount={visibleItems.length}
            onShowMore={() => setPager((current) => ({
              key: pagerKey,
              limit: (current.key === pagerKey ? current.limit : PAGE_RENDER_STEP) + PAGE_RENDER_STEP,
            }))}
            onShowAll={() => setPager({ key: pagerKey, limit: visibleItems.length })}
          />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. Enterprise View 2 — Ads Workspace ("Phục vụ Ads")
// ---------------------------------------------------------------------------

export interface CrmAdsWorkspaceProps {
  rows: readonly CustomerCareCrmRow[];
  /** The list answer's identity state: the export fails closed without a readable, enabled identity. */
  identityState: CrmAdsIdentityState;
  /** Unsaved drafts by lead: the preview withholds a customer a draft would (e.g. "Không liên hệ" not saved yet). */
  drafts: Readonly<Record<string, CustomerCareCrmProfileInput>>;
  /** Builds the file from a fresh full read with identity, never from the rows on screen. */
  onExport: (target: CrmMetaAudienceTarget) => Promise<CrmAdsExportOutcome>;
  onNotify: (kind: 'notice' | 'error', message: string) => void;
}

const ORDERED_ADS_BUCKETS: readonly CrmAdsBucket[] = [
  'high_intent',
  'vip_lookalike',
  'reengage_lost',
  'suppressed',
];

export function CrmAdsWorkspace({
  rows,
  identityState,
  drafts,
  onExport,
  onNotify,
}: CrmAdsWorkspaceProps) {
  const [exportTarget, setExportTarget] = useState<CrmMetaAudienceTarget>('all');
  const [exporting, setExporting] = useState(false);

  const summary = useMemo(
    () => summarizeAdsAudiences(rows, identityState),
    [rows, identityState],
  );

  // The preview runs the same selection as the export on the rows on screen; the export itself reads them again.
  const preview = useMemo(
    () => selectMetaAudience(rows, exportTarget, identityState, drafts),
    [rows, exportTarget, identityState, drafts],
  );
  const exportBlock = crmAdsExportBlock(identityState);

  /** The fresh export's file, or null after saying why there is none. */
  const freshCsv = async (emptyMessage: string) => {
    const outcome = await onExport(exportTarget);
    if (!outcome.ok) {
      onNotify('error', outcome.message);
      return null;
    }
    const { result } = outcome;
    if (result.blockedReason !== null) {
      onNotify('error', ADS_EXPORT_BLOCK_NOTES[result.blockedReason]);
      return null;
    }
    if (result.includedCount === 0) {
      onNotify('error', emptyMessage);
      return null;
    }
    return { result, truncated: outcome.truncated };
  };

  const handleCopyCsv = async () => {
    setExporting(true);
    try {
      const fresh = await freshCsv('Chưa có khách nào đủ điều kiện (đã đồng ý nhận tin) trong tệp này để xuất CSV.');
      if (fresh === null) return;
      const { result } = fresh;
      await navigator.clipboard.writeText(result.csv);
      onNotify(
        'notice',
        `Đã sao chép CSV SHA-256 (${result.includedCount} mã băm ẩn danh, loại trừ ${result.excludedNoConsent + result.excludedSuppressed} hồ sơ bảo vệ quyền riêng tư).${fresh.truncated ? TRUNCATED_NOTE : ''}`,
      );
    } catch {
      onNotify('error', 'Không sao chép được CSV SHA-256. Hãy thử tải file trực tiếp.');
    } finally {
      setExporting(false);
    }
  };

  const handleDownloadCsv = async () => {
    setExporting(true);
    try {
      const fresh = await freshCsv('Chưa có khách nào đủ điều kiện (đã đồng ý nhận tin) trong tệp này để tải CSV.');
      if (fresh === null) return;
      const { result } = fresh;
      const blob = new Blob([result.csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `izzi-meta-audience-${exportTarget.toLowerCase()}-sha256.csv`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      onNotify(
        'notice',
        `Đã tải file CSV SHA-256 (${result.includedCount} khách đủ điều kiện, 0% dữ liệu cá nhân thô).${fresh.truncated ? TRUNCATED_NOTE : ''}`,
      );
    } catch {
      onNotify('error', 'Không tải được file CSV SHA-256.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="v2-crm-workspace" role="region" aria-label="Phân hệ Phục vụ Ads">
      <div className="v2-crm-ads-buckets" aria-label="4 tệp chiến dịch quảng cáo">
        {ORDERED_ADS_BUCKETS.map((bucketKey) => {
          const bucket = summary.buckets[bucketKey];
          const meta = BUCKET_TITLES[bucketKey];
          const angle = bucket.adAngles[0];
          const isSuppressed = bucketKey === 'suppressed';
          return (
            <section
              key={bucketKey}
              className={`v2-crm-ads-card${isSuppressed ? ' is-suppressed' : ''}`}
              aria-label={meta.title}
            >
              <header className="v2-crm-ads-card__head">
                <div>
                  <h3 className="v2-crm-ads-card__title">{meta.title}</h3>
                  <p className="v2-crm__meta">{meta.subtitle}</p>
                </div>
                <strong className="v2-crm-ads-card__count">{bucket.count}</strong>
              </header>

              <div className="v2-crm-ads-card__stats">
                {isSuppressed ? (
                  <span className="v2-crm-chip is-danger">Khóa xuất 100% (Bảo vệ ngân sách & quyền từ chối)</span>
                ) : (
                  <span className="v2-crm-chip is-granted">
                    {`${bucket.consentedCount}/${bucket.count} khách đã đồng ý nhận tin`}
                  </span>
                )}
              </div>

              {angle && (
                <div className="v2-crm-ads-card__angle">
                  <p className="v2-crm-ads-card__headline">{angle.headline}</p>
                  <p className="v2-crm__meta">{angle.hook}</p>
                  <p className="v2-crm__meta"><strong>Định dạng:</strong> {angle.recommendedFormat}</p>
                </div>
              )}

              {!isSuppressed && (
                <div className="v2-crm-ads-card__actions">
                  <button
                    type="button"
                    className={`v2-button v2-button--ghost${exportTarget === bucketKey ? ' is-selected' : ''}`}
                    onClick={() => setExportTarget(bucketKey)}
                  >
                    {exportTarget === bucketKey ? 'Đang chọn xuất CSV' : 'Chọn tệp xuất CSV'}
                  </button>
                </div>
              )}
            </section>
          );
        })}
      </div>

      <section className="v2-crm-ads-personas" aria-labelledby="v2-crm-ads-personas-title">
        <div className="v2-crm-ads-personas__head">
          <h3 id="v2-crm-ads-personas-title" className="v2-crm-section-title">
            Phân cụm Chân dung P1 – P4 & Góc nội dung quảng cáo (Ad Angles)
          </h3>
          {summary.unclassifiedCount > 0 && (
            <span className="v2-crm__meta">
              {`Còn ${summary.unclassifiedCount} khách chưa có nhóm P1–P4 (chỉ xếp nhóm khi khách đã đồng ý)`}
            </span>
          )}
        </div>

        <div className="v2-crm__table-wrap">
          <table className="v2-crm__table v2-crm-ads-table">
            <thead>
              <tr>
                <th scope="col">Chân dung</th>
                <th scope="col">Quy mô tệp</th>
                <th scope="col">Tiêu đề quảng cáo gợi ý</th>
                <th scope="col">Hook sáng tạo & Định dạng</th>
              </tr>
            </thead>
            <tbody>
              {(['P1', 'P2', 'P3', 'P4'] as const).map((personaKey) => {
                const item = summary.byPersona[personaKey];
                const angle = item.adAngles[0];
                return (
                  <tr key={personaKey}>
                    <td>
                      <strong>{item.label}</strong>
                    </td>
                    <td>
                      <div className="v2-crm-ads-table__counts">
                        <span>{`${item.count} khách`}</span>
                        <span className="v2-crm__meta">{`${item.consentedCount} đủ điều kiện Ads`}</span>
                      </div>
                    </td>
                    <td>{angle?.headline ?? '—'}</td>
                    <td>
                      <p className="v2-crm-ads-table__hook">{angle?.hook ?? '—'}</p>
                      {angle && <span className="v2-crm__meta">{`Định dạng: ${angle.recommendedFormat}`}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="v2-crm-ads-export" aria-labelledby="v2-crm-ads-export-title">
        <div className="v2-crm-ads-export__head">
          <div>
            <h3 id="v2-crm-ads-export-title" className="v2-crm-section-title">
              Xuất tệp Custom Audience mã hóa SHA-256 chuẩn Meta
            </h3>
            <p className="v2-crm__meta">
              Chỉ băm một chiều SHA-256 số 84… của khách đã bấm &ldquo;Đồng ý&rdquo; (máy chủ ghi nhận), không từ chối nhận tin và không yêu cầu xoá. Tệp chỉ có cột phone: không tên, tuổi, gia đình hay chân dung. Khi xuất, izzi đọc lại toàn bộ danh sách để kiểm tra đồng ý mới nhất.
            </p>
          </div>
        </div>

        {exportBlock !== null && (
          <p className="v2-crm__hint" role="status">{ADS_EXPORT_BLOCK_NOTES[exportBlock]}</p>
        )}

        <div className="v2-crm-ads-export__controls">
          <label className="v2-field v2-crm-ads-export__picker" htmlFor="v2-crm-ads-export-target">
            <span className="v2-field__label">Chọn tệp đối tượng xuất</span>
            <select
              id="v2-crm-ads-export-target"
              className="v2-field__select"
              value={exportTarget}
              onChange={(event) => setExportTarget(event.currentTarget.value as CrmMetaAudienceTarget)}
            >
              {ADS_EXPORT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </label>

          <div className="v2-crm-ads-export__summary" role="status" aria-live="polite">
            <span className="v2-crm-chip is-granted">
              {`Đủ điều kiện xuất: ${preview.phones.length} khách`}
            </span>
            <span className="v2-crm-chip">
              {`Loại bảo vệ quyền riêng tư: ${preview.excludedNoConsent} chưa đồng ý · ${preview.excludedSuppressed} đã chặn`}
            </span>
          </div>

          <div className="v2-crm__buttons">
            <button
              type="button"
              className="v2-button v2-button--ghost"
              disabled={exporting || preview.phones.length === 0}
              onClick={() => { void handleCopyCsv(); }}
            >
              Sao chép CSV SHA-256
            </button>
            <button
              type="button"
              className="v2-button v2-button--primary"
              disabled={exporting || preview.phones.length === 0}
              onClick={() => { void handleDownloadCsv(); }}
            >
              Tải file CSV SHA-256
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5. Enterprise View 3 — Post-Sale & Remarketing ("Hậu bán & Remarketing")
// ---------------------------------------------------------------------------

/**
 * Applies a Lifecycle / Remarketing next step to a row's profile.
 * If the customer was in `stage === 'lost'`, reopens `stage: 'consulting'` and clears `lostReason` so the
 * scheduled follow-up returns to "Cần gọi hôm nay" (`crmDue`).
 */
export function applyLifecycleNextStep(
  profile: CustomerCareCrmProfileInput,
  item: Pick<CrmLifecycleItem, 'suggestedNextStep' | 'suggestedDueIso'>,
): CustomerCareCrmProfileInput {
  const reopen = profile.stage === 'lost';
  return {
    ...profile,
    stage: reopen ? 'consulting' : profile.stage,
    lostReason: reopen ? null : profile.lostReason,
    nextStep: item.suggestedNextStep,
    nextStepDueAt: item.suggestedDueIso,
  };
}

export interface CrmLifecycleWorkspaceProps {
  rows: readonly CustomerCareCrmRow[];
  products: readonly CrmEnterpriseProduct[];
  nowMs: number;
  /** The list answer's identityEnabled: unless true, the order layer (products, occasion, timeline) is guessed from the chat. */
  identityEnabled: boolean | null;
  resolvePageLabel?: (pageId: string) => string;
  filterResetKey?: string;
  onChangeProfile: (row: CustomerCareCrmRow, nextProfile: CustomerCareCrmProfileInput) => void;
  onCopyText: (text: string, successMessage: string) => void;
  onOpenProfile: (leadId: string) => void;
}

type LifecycleFilter = 'all' | CrmLifecycleCategory;

export function CrmLifecycleWorkspace({
  rows,
  products,
  nowMs,
  identityEnabled,
  resolvePageLabel,
  filterResetKey = '',
  onChangeProfile,
  onCopyText,
  onOpenProfile,
}: CrmLifecycleWorkspaceProps) {
  const [categoryFilter, setCategoryFilter] = useState<LifecycleFilter>('all');
  const pagerKey = `${filterResetKey}\n${categoryFilter}`;
  const [pager, setPager] = useState<{ key: string; limit: number }>(() => ({
    key: pagerKey,
    limit: PAGE_RENDER_STEP,
  }));
  const renderLimit = pager.key === pagerKey ? pager.limit : PAGE_RENDER_STEP;

  const rowMap = useMemo(() => new Map(rows.map((r) => [r.leadId, r])), [rows]);

  const allItems = useMemo(() => {
    const raw = buildLifecyclePlan(rows, products, nowMs, { identityEnabled });
    return [...raw].sort((a, b) => (
      Number(b.isOverdue) - Number(a.isOverdue)
      || a.dueDay.localeCompare(b.dueDay)
    ));
  }, [rows, products, nowMs, identityEnabled]);

  const counts = useMemo(() => ({
    all: allItems.length,
    postSale: allItems.filter((item) => item.category === 'post_sale').length,
    remarketing: allItems.filter((item) => item.category === 'remarketing').length,
  }), [allItems]);

  const visibleItems = useMemo(
    () => (categoryFilter === 'all' ? allItems : allItems.filter((item) => item.category === categoryFilter)),
    [allItems, categoryFilter],
  );
  const effectiveLimit = effectiveCrmRenderLimit(visibleItems.length, renderLimit);
  const renderedItems = useMemo(
    () => visibleItems.slice(0, effectiveLimit),
    [visibleItems, effectiveLimit],
  );

  return (
    <div className="v2-crm-workspace" role="region" aria-label="Phân hệ Hậu bán và Remarketing">
      <div className="v2-crm-workspace__bar">
        <div className="v2-project-tabs" role="group" aria-label="Bộ lọc chăm sóc vòng đời">
          <button
            type="button"
            className={`v2-tab${categoryFilter === 'all' ? ' is-active' : ''}`}
            aria-pressed={categoryFilter === 'all'}
            onClick={() => setCategoryFilter('all')}
          >
            {`Tất cả (${counts.all})`}
          </button>
          <button
            type="button"
            className={`v2-tab${categoryFilter === 'post_sale' ? ' is-active' : ''}`}
            aria-pressed={categoryFilter === 'post_sale'}
            onClick={() => setCategoryFilter('post_sale')}
          >
            {`Chăm sóc sau bán (N+1, N+7, N+30) (${counts.postSale})`}
          </button>
          <button
            type="button"
            className={`v2-tab${categoryFilter === 'remarketing' ? ' is-active' : ''}`}
            aria-pressed={categoryFilter === 'remarketing'}
            onClick={() => setCategoryFilter('remarketing')}
          >
            {`Remarketing khách chưa chốt (${counts.remarketing})`}
          </button>
        </div>
        <span className="v2-crm__meta">
          Kiểm tra tự động khung 24h Messenger · Tự loại trừ khách từ chối liên hệ
        </span>
      </div>

      {visibleItems.length === 0 ? (
        <div className="v2-empty">
          <p>Chưa có lịch chăm sóc hậu bán hoặc remarketing nào trong nhóm đang chọn.</p>
        </div>
      ) : (
        <>
          <div className="v2-crm-lifecycle-list">
            {renderedItems.map((item, idx) => {
            const row = rowMap.get(item.leadId);
            if (!row) return null;
            const name = leadDisplayName(row);
            const readOnly = crmRowReadOnly(row);
            const profile = profileFromRow(row);
            const safeMessenger = item.channel === 'messenger_24h';

            return (
              <article
                key={`${item.leadId}-${item.category}-${item.dueDay}-${idx}`}
                className="v2-crm-lifecycle-card"
                aria-label={`${name} · ${item.milestoneLabel}`}
              >
                <header className="v2-crm-lifecycle-card__head">
                  <div className="v2-crm-lifecycle-card__who">
                    <h3 className="v2-crm-lifecycle-card__name">{name}</h3>
                    {resolvePageLabel && <span className="v2-crm__page-tag">{resolvePageLabel(row.pageId)}</span>}
                    <span className="v2-crm-chip">{crmStageLabel(row.profile.stage)}</span>
                    <span className="v2-crm__phone">{formatLeadPhone(row.phone)}</span>
                    <button
                      type="button"
                      className="v2-button v2-button--ghost"
                      aria-label={`Sao chép số của ${name}`}
                      onClick={() => onCopyText(row.phone, `Đã sao chép số của ${name}.`)}
                    >
                      Sao chép số
                    </button>
                  </div>

                  <div className="v2-crm-lifecycle-card__badges">
                    {item.isOverdue && <span className="v2-crm__due is-overdue">Quá hạn</span>}
                    <span className="v2-crm-chip">{`Hạn: ${formatCrmDay(item.dueDay)}`}</span>
                    <span
                      className={`v2-crm-channel ${safeMessenger ? 'is-safe-24h' : 'is-outside-24h'}`}
                      title={item.channelLabel}
                    >
                      {safeMessenger ? 'Trong cửa sổ 24h Messenger' : 'Zalo / Gọi điện (ngoài 24h)'}
                    </span>
                  </div>
                </header>

                <p className="v2-crm-lifecycle-card__milestone">{item.milestoneLabel}</p>
                <p className="v2-crm__meta">{item.channelLabel}</p>

                <div className="v2-crm-lifecycle-card__template">
                  <div className="v2-crm-saler-card__script-head">
                    <span className="v2-field__label">Mẫu tin nhắn gợi ý</span>
                    <button
                      type="button"
                      className="v2-button v2-button--ghost"
                      onClick={() => onCopyText(item.messageTemplate, `Đã sao chép mẫu tin nhắn cho ${name}.`)}
                    >
                      Sao chép tin nhắn
                    </button>
                  </div>
                  <p className="v2-crm-saler-card__opener">{item.messageTemplate}</p>
                </div>

                <footer className="v2-crm-lifecycle-card__footer">
                  <span className="v2-crm__meta">{`Gợi ý việc tiếp theo: ${item.suggestedNextStep}`}</span>
                  <div className="v2-crm__buttons">
                    <button
                      type="button"
                      className="v2-button v2-button--primary"
                      disabled={readOnly}
                      onClick={() => onChangeProfile(row, applyLifecycleNextStep(profile, item))}
                    >
                      Đặt thành việc tiếp theo
                    </button>
                    <button
                      type="button"
                      className="v2-button v2-button--ghost"
                      onClick={() => onOpenProfile(row.leadId)}
                    >
                      Mở hồ sơ
                    </button>
                  </div>
                </footer>
              </article>
            );
          })}
          </div>
          <CrmRenderPagination
            renderedCount={renderedItems.length}
            totalCount={visibleItems.length}
            onShowMore={() => setPager((current) => ({
              key: pagerKey,
              limit: (current.key === pagerKey ? current.limit : PAGE_RENDER_STEP) + PAGE_RENDER_STEP,
            }))}
            onShowAll={() => setPager({ key: pagerKey, limit: visibleItems.length })}
          />
        </>
      )}
    </div>
  );
}
