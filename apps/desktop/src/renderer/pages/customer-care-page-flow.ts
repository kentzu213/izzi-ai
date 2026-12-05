/**
 * Pure wiring decisions for the Care Facebook Page flow. `CustomerCareWorkspace` keeps only the React
 * state and the IPC calls; every transition (picker shown, waiting, timeout, retry, save payload) lives
 * here so it can be tested without a DOM.
 */
import type {
  CustomerCareBackfillJobSnapshot,
  CustomerCareBackfillSkipReason,
  CustomerCareBackfillSummary,
  CustomerCareCrmPageErrorReason,
  CustomerCareCrmSyncedPage,
  CustomerCareFacebookActionResult,
  CustomerCareFacebookChoicesEvent,
  CustomerCareFacebookConnectResult,
  CustomerCarePageConnection,
  CustomerCareSetup,
  CustomerCareSnapshot,
} from '../../shared/customer-care-types';
import { facebookErrorMessage, setupForSave, type CustomerCareFacebookPageChoices } from './CustomerCareFacebookPage';

/** How long the screen waits for Facebook Login before reporting the attempt as expired. */
export const CARE_FACEBOOK_WAIT_MS = 15 * 60_000;
/** Poll interval while an async 90-day Messenger backfill job is running on the server. */
export const CARE_BACKFILL_POLL_MS = 2_500;
/** Dispatched on `window` whenever backfill imports leads or completes, so `CustomerCrmPanel` refreshes immediately. */
export const CRM_BACKFILL_UPDATED_EVENT = 'izzi:crm-backfill-updated';

const SCOPE_MISMATCH = 'Phạm vi chăm sóc khách hàng không khớp workspace hiện tại. Hãy tải lại workspace.';
const BROWSER_OPENED =
  "Đã mở Facebook trong trình duyệt. Quan trọng trên cửa sổ Facebook: Đừng bấm ngay 'Tiếp tục dưới tên...' — hãy bấm 'Chỉnh sửa cài đặt trước đó' (hoặc 'Chỉnh sửa quyền truy cập') rồi tích chọn thêm các Page cần lấy data (như Xưởng tranh đồng Đại Long, Đồ đồng Đại Long) trước khi bấm Tiếp tục.";

export const BACKFILL_SKIP_REASON_LABELS: Record<CustomerCareBackfillSkipReason, string> = {
  permission_missing: 'chưa được tích cấp quyền Tin nhắn trên Facebook',
  token_invalid: 'phiên quyền hết hạn, cần kết nối lại',
  bound_elsewhere: 'đang gắn ở dự án khác',
  provider_error: 'lỗi tạm thời từ Facebook',
};

export interface CarePageFlowState {
  busy: boolean;
  /** Epoch ms after which the wait for Facebook is reported as expired; null when not waiting. */
  waitingUntil: number | null;
  choices: CustomerCareFacebookPageChoices | null;
  selectedPageId: string;
}

/** One transition: the next flow plus optional updates to the screen's shared alerts and snapshot. */
export interface CarePageFlowStep {
  flow: CarePageFlowState;
  /** `''` clears the alert; undefined leaves it as is. */
  error?: string;
  notice?: string;
  noticeTone?: 'success' | 'warning';
  snapshot?: CustomerCareSnapshot;
}

export const INITIAL_PAGE_FLOW: CarePageFlowState = { busy: false, waitingUntil: null, choices: null, selectedPageId: '' };

/** A Facebook Login outcome, pushed live or taken from main's buffer. `null` (nothing buffered) changes nothing. */
export function pageFlowOnChoices(
  flow: CarePageFlowState,
  event: CustomerCareFacebookChoicesEvent | null,
  connectedPageId?: string | null,
): CarePageFlowStep {
  if (!event) return { flow };
  if (!event.ok) {
    return {
      flow: { ...flow, waitingUntil: null, choices: null, selectedPageId: '' },
      error: facebookErrorMessage(event.error, event.reason),
      notice: '',
    };
  }
  const eligible = event.pages.filter((page) => page.eligible);
  const selectedPageId = connectedPageId && eligible.some((page) => page.pageId === connectedPageId)
    ? connectedPageId
    : (eligible.length === 1 ? eligible[0].pageId : '');
  return {
    flow: {
      ...flow,
      waitingUntil: null,
      choices: {
        choiceId: event.choiceId,
        expiresAt: event.expiresAt,
        pages: event.pages,
        missingScopes: event.missingScopes,
      },
      selectedPageId,
    },
    error: '',
    notice: '',
  };
}

/** Connect and disconnect start from a clean slate; select keeps the picker until its result is known. */
export function pageFlowOnStart(flow: CarePageFlowState, keepChoices = false): CarePageFlowStep {
  return {
    flow: keepChoices ? { ...flow, busy: true } : { ...INITIAL_PAGE_FLOW, busy: true },
    error: '',
    notice: '',
  };
}

export function pageFlowOnConnectResult(
  flow: CarePageFlowState,
  response: CustomerCareFacebookConnectResult,
  now: number,
): CarePageFlowStep {
  if (!response.ok) {
    return { flow: { ...flow, busy: false, waitingUntil: null }, error: facebookErrorMessage(response.error, response.reason) };
  }
  return { flow: { ...flow, busy: false, waitingUntil: now + CARE_FACEBOOK_WAIT_MS }, notice: BROWSER_OPENED };
}

export function pageFlowOnWaitTimeout(flow: CarePageFlowState, now: number): CarePageFlowStep {
  if (flow.waitingUntil === null || now < flow.waitingUntil) return { flow };
  return { flow: { ...flow, waitingUntil: null }, error: facebookErrorMessage('expired'), notice: '' };
}

export function formatBackfillSummaryNotice(backfill: CustomerCareBackfillSummary): string {
  const base = `Đã đồng bộ ${backfill.pagesProcessed} Page (quét ${backfill.conversationsScanned} hội thoại): cập nhật ${backfill.leadsImported} khách có SĐT, ${backfill.namesSealed} tên khách hàng vào CRM.`;
  const skipped = backfill.skippedPages ?? [];
  if (skipped.length === 0) return base;
  const details = skipped
    .map((page) => {
      const name = page.pageName?.trim() ? page.pageName.trim() : `Page ${page.pageId}`;
      return `${name} (${BACKFILL_SKIP_REASON_LABELS[page.reason]})`;
    })
    .join('; ');
  const actionHint = skipped.some((page) => page.reason === 'permission_missing')
    ? " Hãy bấm 'Kết nối lại / Thêm Page CRM' → chọn 'Chỉnh sửa cài đặt trước đó' trên Facebook để tích cấp quyền cho các Page này."
    : '';
  return `${base} Cảnh báo — có ${skipped.length} Page bị bỏ qua chưa đồng bộ được: ${details}.${actionHint}`;
}

export function formatBackfillProgressText(job: CustomerCareBackfillJobSnapshot): string {
  const totalPages = Math.max(1, job.pagesTotal);
  const currentPage = Math.min(totalPages, job.pagesProcessed + 1);
  return `Đang quét lịch sử 90 ngày (Page ${currentPage}/${totalPages}): đã quét ${job.conversationsScanned} hội thoại · trích xuất ${job.leadsImported} khách có SĐT...`;
}

export function formatBackfillFailedMessage(job: CustomerCareBackfillJobSnapshot): string {
  if (job.leadsImported > 0) {
    return `Quá trình quét lịch sử 90 ngày tạm gián đoạn sau khi đã trích xuất ${job.leadsImported} khách có SĐT (${job.conversationsScanned} hội thoại). Dữ liệu đã lưu trong CRM — hãy bấm Đồng bộ lại để quét tiếp phần còn lại.`;
  }
  return 'Quá trình quét lịch sử 90 ngày chưa hoàn tất do lỗi tạm thời từ Facebook hoặc kết nối mạng. Hãy thử bấm Đồng bộ lại sau ít phút.';
}

export function backfillPollStep(
  snapshot: CustomerCareSnapshot,
  job: CustomerCareBackfillJobSnapshot,
): CarePageFlowStep & { completed: boolean } {
  if (job.status === 'running') {
    return {
      flow: INITIAL_PAGE_FLOW,
      snapshot: { ...snapshot, backfillJob: job },
      completed: false,
    };
  }
  const { backfillJob: _done, ...cleanSnapshot } = snapshot;
  if (job.status === 'completed') {
    const hasSkipped = job.skippedPages.length > 0;
    return {
      flow: INITIAL_PAGE_FLOW,
      snapshot: cleanSnapshot,
      notice: formatBackfillSummaryNotice(job),
      noticeTone: hasSkipped ? 'warning' : 'success',
      error: '',
      completed: true,
    };
  }
  if (job.status === 'failed') {
    const skippedNotice = job.skippedPages.length > 0 ? formatBackfillSummaryNotice(job) : undefined;
    return {
      flow: INITIAL_PAGE_FLOW,
      snapshot: cleanSnapshot,
      error: formatBackfillFailedMessage(job),
      ...(skippedNotice ? { notice: skippedNotice, noticeTone: 'warning' as const } : {}),
      completed: true,
    };
  }
  return {
    flow: INITIAL_PAGE_FLOW,
    snapshot: cleanSnapshot,
    completed: true,
  };
}

/**
 * Select, multi-Page backfill or disconnect result. Success applies the snapshot (only for the workspace on screen)
 * and closes the picker; `unavailable` keeps the Page list so the same choice can be retried; anything else drops it.
 * When `backfillJob.status === 'running'`, closes the picker immediately and attaches `backfillJob` so live polling starts.
 */
export function pageFlowOnActionResult(
  flow: CarePageFlowState,
  response: CustomerCareFacebookActionResult,
  scopeKey: string,
  success: string,
): CarePageFlowStep {
  if (!response.ok) {
    const error = facebookErrorMessage(response.error, response.reason);
    return response.error === 'unavailable'
      ? { flow: { ...flow, busy: false }, error }
      : { flow: { ...INITIAL_PAGE_FLOW, waitingUntil: flow.waitingUntil }, error };
  }
  if (response.snapshot.workspaceId !== scopeKey) return { flow: INITIAL_PAGE_FLOW, error: SCOPE_MISMATCH };
  const job = response.backfillJob ?? response.snapshot.backfillJob;
  if (job?.status === 'running') {
    return {
      flow: INITIAL_PAGE_FLOW,
      snapshot: { ...response.snapshot, backfillJob: job },
      error: '',
      notice: success,
    };
  }
  const { backfillJob: _cleared, ...cleanSnapshot } = response.snapshot;
  if (job?.status === 'failed') {
    return {
      flow: INITIAL_PAGE_FLOW,
      snapshot: cleanSnapshot,
      error: formatBackfillFailedMessage(job),
      ...(success ? { notice: success } : {}),
    };
  }
  const effectiveBackfill = job?.status === 'completed' ? job : response.backfill;
  const hasSkipped = (effectiveBackfill?.skippedPages?.length ?? 0) > 0;
  const backfillText = effectiveBackfill ? formatBackfillSummaryNotice(effectiveBackfill) : '';
  const notice = backfillText
    ? (success ? `${success} ${backfillText}` : backfillText)
    : success;
  return {
    flow: INITIAL_PAGE_FLOW,
    snapshot: cleanSnapshot,
    notice,
    ...(hasSkipped ? { noticeTone: 'warning' as const } : {}),
  };
}

/** A thrown IPC call is treated as transient: the Page list stays so the operator can retry. */
export function pageFlowOnFailure(flow: CarePageFlowState, message: string): CarePageFlowStep {
  return { flow: { ...flow, busy: false }, error: message };
}

/** The setup sent on save: Page ID and name always come from the verified connection. */
export function savePayload(setup: CustomerCareSetup, snapshot: CustomerCareSnapshot | null): CustomerCareSetup {
  return setupForSave(setup, snapshot?.pageConnection);
}

export interface ConnectedPageHealthIssue {
  pageId: string;
  pageName: string | null;
  role: 'primary' | 'crm';
  missingScopes: string[];
  errorReason: CustomerCareCrmPageErrorReason | null;
}

export interface ConnectedPagesHealthSummary {
  totalPages: number;
  healthyCount: number;
  unknownCount: number;
  unhealthyPages: ConnectedPageHealthIssue[];
  badgeText: string;
}

export function formatPageHealthReason(issue: ConnectedPageHealthIssue): string {
  if (issue.missingScopes.length > 0) return `thiếu quyền ${issue.missingScopes.join(', ')}`;
  if (issue.errorReason === 'permission_missing') return 'thiếu quyền Tin nhắn (pages_messaging)';
  if (issue.errorReason === 'token_app_mismatch' || issue.errorReason === 'token_page_mismatch') {
    return 'quyền truy cập không khớp Page hoặc ứng dụng';
  }
  return 'phiên quyền Facebook đã hết hạn hoặc bị thu hồi';
}

export function isCrmPageUnhealthy(page: CustomerCareCrmSyncedPage): boolean {
  return page.status === 'needs_reauth'
    || (page.missingScopes?.length ?? 0) > 0
    || (page.errorReason !== undefined && page.errorReason !== null);
}

/** Summarizes overall Page health across primary + secondary CRM-synced Pages (`3/3 Page khoẻ`, degraded, or unchecked). */
export function summarizeConnectedPagesHealth(connection: CustomerCarePageConnection): ConnectedPagesHealthSummary {
  if (connection.state !== 'connected') {
    return { totalPages: 0, healthyCount: 0, unknownCount: 0, unhealthyPages: [], badgeText: '' };
  }
  const seen = new Set<string>([connection.pageId]);
  const crmPages: CustomerCareCrmSyncedPage[] = [];
  for (const page of connection.crmPages ?? []) {
    if (seen.has(page.pageId)) continue;
    seen.add(page.pageId);
    crmPages.push(page);
  }
  let healthyCount = 0;
  let unknownCount = 0;
  const unhealthyPages: ConnectedPageHealthIssue[] = [];
  if (connection.status === 'needs_reauth' || connection.missingScopes.length > 0) {
    unhealthyPages.push({
      pageId: connection.pageId,
      pageName: connection.pageName,
      role: 'primary',
      missingScopes: [...connection.missingScopes],
      errorReason: connection.missingScopes.length > 0 ? 'permission_missing' : 'token_invalid',
    });
  } else {
    healthyCount += 1;
  }
  for (const page of crmPages) {
    const missing = page.missingScopes ?? [];
    if (isCrmPageUnhealthy(page)) {
      unhealthyPages.push({
        pageId: page.pageId,
        pageName: page.pageName,
        role: 'crm',
        missingScopes: [...missing],
        errorReason: page.errorReason ?? (missing.length > 0 ? 'permission_missing' : 'token_invalid'),
      });
    } else if (page.status === 'active') {
      healthyCount += 1;
    } else {
      unknownCount += 1;
    }
  }
  const totalPages = 1 + crmPages.length;
  const parts = [`${healthyCount}/${totalPages} Page khoẻ`];
  if (unhealthyPages.length > 0) parts.push(`${unhealthyPages.length} Page cần kết nối lại`);
  if (unknownCount > 0) parts.push(`${unknownCount} Page chưa kiểm tra`);
  return { totalPages, healthyCount, unknownCount, unhealthyPages, badgeText: parts.join(' · ') };
}

export function isSaveDisabled(input: {
  saving: boolean;
  assisting: boolean;
  pageBusy: boolean;
  encryptedStorageAvailable: boolean;
  shadowSafe: boolean;
}): boolean {
  return input.saving || input.assisting || input.pageBusy || !input.encryptedStorageAvailable || !input.shadowSafe;
}
