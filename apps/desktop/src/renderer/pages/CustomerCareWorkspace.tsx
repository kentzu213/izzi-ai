import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type {
  CustomerCareAssistInput,
  CustomerCareAssistResult,
  CustomerCareBackfillStatusResult,
  CustomerCareFact,
  CustomerCareFacebookActionResult,
  CustomerCareFacebookChoicesEvent,
  CustomerCareFacebookConnectResult,
  CustomerCareFacebookSelectInput,
  CustomerCareMutationResult,
  CustomerCareSetup,
  CustomerCareSnapshot,
} from '../../shared/customer-care-types';
import { CUSTOMER_CARE_PUBLIC_ERRORS } from '../../shared/customer-care-errors';
import {
  CustomerCareFacebookPagePanel,
  facebookErrorMessage,
  pageStatusLabel,
  type CustomerCareConfirmPageOptions,
} from './CustomerCareFacebookPage';
import { CustomerCareLeadsPanel } from './CustomerCareLeadsPanel';
import { CustomerCareAutoReplyPanel } from './CustomerCareAutoReplyPanel';
import { autoReplyScriptNotice } from './customer-care-auto-reply-flow';
import {
  CARE_BACKFILL_POLL_MS,
  CRM_BACKFILL_UPDATED_EVENT,
  INITIAL_PAGE_FLOW,
  backfillPollStep,
  isSaveDisabled,
  pageFlowOnActionResult,
  pageFlowOnChoices,
  pageFlowOnConnectResult,
  pageFlowOnFailure,
  pageFlowOnStart,
  pageFlowOnWaitTimeout,
  savePayload,
  type CarePageFlowState,
  type CarePageFlowStep,
} from './customer-care-page-flow';
import '../styles/customer-care.css';
import {
  deleteSnapshotCache,
  readSnapshotCache,
  setCustomerCareWorkspaceIdentity,
  writeSnapshotCache,
} from './customer-care-snapshot-cache';

export { setCustomerCareWorkspaceIdentity, readSnapshotCache, writeSnapshotCache, deleteSnapshotCache };

type CustomerCareApi = {
  getSnapshot: () => Promise<CustomerCareSnapshot>;
  saveSetup: (input: CustomerCareSetup) => Promise<CustomerCareMutationResult>;
  assist: (input: CustomerCareAssistInput) => Promise<CustomerCareAssistResult>;
  connectFacebookPage: () => Promise<CustomerCareFacebookConnectResult>;
  selectFacebookPage: (input: CustomerCareFacebookSelectInput) => Promise<CustomerCareFacebookActionResult>;
  getBackfillStatus?: () => Promise<CustomerCareBackfillStatusResult>;
  disconnectFacebookPage: () => Promise<CustomerCareFacebookActionResult>;
  takeFacebookPageChoices: () => Promise<CustomerCareFacebookChoicesEvent | null>;
  onFacebookPageChoices: (listener: (event: CustomerCareFacebookChoicesEvent) => void) => () => void;
};

type FactTopic = CustomerCareFact['topic'];

const PAGE_SELECTED_NOTICE = 'Đã kết nối Page Facebook. Hãy bấm “Lưu thiết lập” để dùng Page này cho Chăm sóc khách hàng.';
const PAGE_DISCONNECTED_NOTICE = 'Đã ngắt kết nối Page Facebook. Chăm sóc khách hàng vẫn ở chế độ thử.';

const FACT_TOPICS: Array<{ value: FactTopic; label: string }> = [
  { value: 'catalog', label: 'Sản phẩm' },
  { value: 'price', label: 'Giá' },
  { value: 'quality', label: 'Chất lượng' },
  { value: 'policy', label: 'Chính sách' },
  { value: 'contact', label: 'Liên hệ' },
];

const EMPTY_SETUP: CustomerCareSetup = {
  merchantName: '',
  pageId: '',
  pageName: '',
  handoffTarget: '',
  facts: [],
};

function getCustomerCareApi(): CustomerCareApi | null {
  const electronApi = window.electronAPI as typeof window.electronAPI & {
    customerCare?: CustomerCareApi;
  };
  return electronApi.customerCare ?? null;
}

function notifyCrmBackfillUpdated(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(CRM_BACKFILL_UPDATED_EVENT));
  }
}

export function publicError(reason: unknown, fallback: string): string {
  const rawMessage = reason instanceof Error ? reason.message : '';
  // IPC wraps the service's fixed strings ("Error invoking remote method ...: Error: <text>").
  const known = CUSTOMER_CARE_PUBLIC_ERRORS.find((text) => rawMessage.includes(text));
  if (known) return known;
  const message = rawMessage.toLowerCase();
  if (message.includes('auth') || message.includes('identity') || message.includes('workspace')) {
    return 'Phiên làm việc không còn hợp lệ. Hãy đăng nhập lại hoặc chọn lại workspace.';
  }
  if (message.includes('encrypt') || message.includes('crypto') || message.includes('secure storage')) {
    return 'Kho lưu trữ bảo mật chưa sẵn sàng. Cấu hình chưa được lưu.';
  }
  return fallback;
}

function newFact(): CustomerCareFact {
  return {
    id: `fact-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    topic: 'catalog',
    text: '',
    source: '',
    approvedAt: '',
  };
}

function inputDate(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

function isoDate(value: string): string {
  return value ? new Date(`${value}T00:00:00.000Z`).toISOString() : '';
}

export function parseCustomerCareTranscript(value: string): CustomerCareAssistInput['messages'] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const customer = line.match(/^(?:khách(?: hàng)?|customer)\s*:\s*(.+)$/i);
      if (customer) return { role: 'customer' as const, text: customer[1].trim() };
      const sale = line.match(/^(?:sale|nhân viên|tư vấn)\s*:\s*(.+)$/i);
      if (sale) return { role: 'sale' as const, text: sale[1].trim() };
      return { role: 'customer' as const, text: line };
    });
}

export function CustomerCareWorkspace({ scopeKey, onOpenCrm }: { scopeKey: string; onOpenCrm?: () => void }) {
  const [snapshot, setSnapshot] = useState<CustomerCareSnapshot | null>(null);
  const [setup, setSetup] = useState<CustomerCareSetup>(EMPTY_SETUP);
  const [setupOpen, setSetupOpen] = useState(false);
  const [assistOpen, setAssistOpen] = useState(false);
  const [transcript, setTranscript] = useState('');
  // True once "Soạn trả lời" put a real customer message in the transcript; drafts then say so.
  const [transcriptFromLead, setTranscriptFromLead] = useState(false);
  const transcriptRef = useRef<HTMLTextAreaElement>(null);
  const [permission, setPermission] = useState<CustomerCareAssistInput['contactPermission']>('unknown');
  const [request, setRequest] = useState<CustomerCareAssistInput['request']>('reply');
  const [result, setResult] = useState<CustomerCareAssistResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [assisting, setAssisting] = useState(false);
  const [notice, setNotice] = useState('');
  const [noticeTone, setNoticeTone] = useState<'success' | 'warning'>('success');
  const [error, setError] = useState('');
  const [pageFlow, setPageFlow] = useState<CarePageFlowState>(INITIAL_PAGE_FLOW);
  // Phase C: whether the izzi server answers Page customers by itself (reported by the panel).
  const [autoReplyOn, setAutoReplyOn] = useState(false);
  const [autoReplyRefresh, setAutoReplyRefresh] = useState(0);
  const [leadsRefresh, setLeadsRefresh] = useState(0);
  // Mirrors pageFlow and snapshot so async callbacks and the IPC listener always transition from the latest state.
  const pageFlowRef = useRef<CarePageFlowState>(INITIAL_PAGE_FLOW);
  const snapshotRef = useRef<CustomerCareSnapshot | null>(null);
  const setupDirtyRef = useRef(false);
  const lastPolledLeadsRef = useRef(0);
  const operationRef = useRef(0);
  const shadowSafe = snapshot?.mode === 'shadow' && snapshot.outboundEnabled === false;

  const mutateSetup = useCallback(
    (updater: CustomerCareSetup | ((current: CustomerCareSetup) => CustomerCareSetup)) => {
      setupDirtyRef.current = true;
      setSetup(updater);
    },
    [],
  );

  const showSuccessNotice = useCallback((text: string) => {
    setNoticeTone('success');
    setNotice(text);
  }, []);

  const loadSnapshot = useCallback(async () => {
    const operation = ++operationRef.current;
    const api = getCustomerCareApi();
    setupDirtyRef.current = false;
    const cached = readSnapshotCache(scopeKey);
    const hasCached = Boolean(cached && cached.workspaceId === scopeKey);
    if (hasCached && cached) {
      snapshotRef.current = cached;
      setSnapshot(cached);
      setSetup(cached.setup ?? EMPTY_SETUP);
      const cachedNoFacts = (cached.setup?.facts.length ?? 0) === 0;
      setSetupOpen(cachedNoFacts);
      setAssistOpen(cachedNoFacts);
      setLoading(false);
    } else {
      setLoading(true);
      snapshotRef.current = null;
      setSnapshot(null);
      setSetup(EMPTY_SETUP);
    }
    setSaving(false);
    setAssisting(false);
    setResult(null);
    showSuccessNotice('');
    setError('');
    pageFlowRef.current = INITIAL_PAGE_FLOW;
    setPageFlow(INITIAL_PAGE_FLOW);
    if (!api) {
      deleteSnapshotCache(scopeKey);
      snapshotRef.current = null;
      setSnapshot(null);
      setSetup(EMPTY_SETUP);
      setError('Chăm sóc khách hàng cần chạy trong Izzi AI Desktop.');
      setLoading(false);
      return;
    }
    try {
      const next = await api.getSnapshot();
      if (operation !== operationRef.current) return;
      if (next.workspaceId !== scopeKey) {
        deleteSnapshotCache(scopeKey);
        snapshotRef.current = null;
        setSnapshot(null);
        setSetup(EMPTY_SETUP);
        setError('Phạm vi chăm sóc khách hàng không khớp workspace hiện tại. Hãy tải lại workspace.');
        return;
      }
      writeSnapshotCache(scopeKey, next);
      snapshotRef.current = next;
      setSnapshot(next);
      if (!setupDirtyRef.current) {
        setSetup(next.setup ?? EMPTY_SETUP);
      }
      if (!hasCached) {
        const hasNoFacts = (next.setup?.facts.length ?? 0) === 0;
        setSetupOpen(hasNoFacts);
        setAssistOpen(hasNoFacts);
      }
      const nextConnectedPageId = next.pageConnection.state === 'connected' ? next.pageConnection.pageId : null;
      if (
        nextConnectedPageId
        && pageFlowRef.current.choices
        && pageFlowRef.current.selectedPageId === ''
        && pageFlowRef.current.choices.pages.some(
          (page) => page.eligible && page.pageId === nextConnectedPageId,
        )
      ) {
        const nextFlow = { ...pageFlowRef.current, selectedPageId: nextConnectedPageId };
        pageFlowRef.current = nextFlow;
        setPageFlow(nextFlow);
      }
    } catch (reason) {
      if (operation === operationRef.current) {
        deleteSnapshotCache(scopeKey);
        snapshotRef.current = null;
        setSnapshot(null);
        setSetup(EMPTY_SETUP);
        setError(publicError(reason, 'Không tải được cấu hình chăm sóc khách hàng.'));
      }
    } finally {
      if (operation === operationRef.current) setLoading(false);
    }
  }, [scopeKey, showSuccessNotice]);

  useEffect(() => {
    void loadSnapshot();
    return () => {
      operationRef.current += 1;
    };
  }, [loadSnapshot]);

  // A real customer message never carries over into another workspace's draft panel.
  const transcriptScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (transcriptScopeRef.current === scopeKey) return;
    transcriptScopeRef.current = scopeKey;
    if (transcriptFromLead) {
      setTranscript('');
      setTranscriptFromLead(false);
    }
  }, [scopeKey, transcriptFromLead]);

  const applyPageStep = useCallback((step: CarePageFlowStep) => {
    pageFlowRef.current = step.flow;
    setPageFlow(step.flow);
    if (step.error !== undefined) setError(step.error);
    if (step.notice !== undefined) {
      setNoticeTone(step.noticeTone ?? 'success');
      setNotice(step.notice);
    }
    if (step.snapshot) {
      writeSnapshotCache(step.snapshot.workspaceId, step.snapshot);
      snapshotRef.current = step.snapshot;
      setSnapshot(step.snapshot);
    }
  }, []);

  // Facebook Login finishes in the system browser. Main buffers the outcome (Page list, never tokens):
  // take it on mount, and take it on every live push too, so one outcome is shown exactly once.
  useEffect(() => {
    const api = getCustomerCareApi();
    if (!api?.takeFacebookPageChoices) return undefined;
    let active = true;
    const take = () => {
      api.takeFacebookPageChoices().then(
        (event) => {
          if (!active) return;
          const conn = snapshotRef.current?.pageConnection;
          const connectedPageId = conn?.state === 'connected' ? conn.pageId : null;
          applyPageStep(pageFlowOnChoices(pageFlowRef.current, event, connectedPageId));
        },
        () => { /* Nothing could be taken; the next live push or mount takes the buffer again. */ },
      );
    };
    take();
    const unsubscribe = api.onFacebookPageChoices?.(take);
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [scopeKey, applyPageStep]);

  // Without an outcome in time, the wait for Facebook ends with the expired message.
  useEffect(() => {
    const waitingUntil = pageFlow.waitingUntil;
    if (waitingUntil === null) return undefined;
    const timer = setTimeout(
      () => applyPageStep(pageFlowOnWaitTimeout(pageFlowRef.current, Date.now())),
      Math.max(0, waitingUntil - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [pageFlow.waitingUntil, applyPageStep]);

  const backfillRunning = snapshot?.backfillJob?.status === 'running';
  useEffect(() => {
    if (!backfillRunning) {
      lastPolledLeadsRef.current = 0;
      return undefined;
    }
    const api = getCustomerCareApi();
    if (!api?.getBackfillStatus) return undefined;
    lastPolledLeadsRef.current = snapshotRef.current?.backfillJob?.leadsImported ?? 0;
    let active = true;
    let inFlight = false;
    const poll = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const res = await api.getBackfillStatus!();
        if (!active) return;
        if (!res.ok) {
          if (res.error === 'auth' || res.error === 'forbidden' || res.error === 'access_changed') {
            deleteSnapshotCache(scopeKey);
            const current = snapshotRef.current;
            if (current) {
              const { backfillJob: _cleared, ...clean } = current;
              snapshotRef.current = clean;
              setSnapshot(clean);
            }
            setError(facebookErrorMessage(res.error, res.reason));
          }
          return;
        }
        if (res.workspaceId !== scopeKey || !snapshotRef.current) return;
        if (res.job.leadsImported > lastPolledLeadsRef.current) {
          lastPolledLeadsRef.current = res.job.leadsImported;
          setLeadsRefresh((value) => value + 1);
          notifyCrmBackfillUpdated();
        }
        const step = backfillPollStep(snapshotRef.current, res.job);
        applyPageStep(step);
        if (step.completed) {
          lastPolledLeadsRef.current = 0;
          setLeadsRefresh((value) => value + 1);
          notifyCrmBackfillUpdated();
        }
      } catch {
        // Transient IPC/network hiccups during 2.5s polling wait for the next tick cleanly.
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => { void poll(); }, CARE_BACKFILL_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [backfillRunning, scopeKey, applyPageStep]);

  const failPageAction = (operation: number, reason: unknown) => {
    if (operation !== operationRef.current) return;
    applyPageStep(pageFlowOnFailure(pageFlowRef.current, publicError(reason, facebookErrorMessage('unavailable'))));
  };

  const connectPage = async () => {
    const api = getCustomerCareApi();
    if (!api) return;
    const operation = ++operationRef.current;
    applyPageStep(pageFlowOnStart(pageFlowRef.current));
    try {
      const response = await api.connectFacebookPage();
      if (operation === operationRef.current) {
        applyPageStep(pageFlowOnConnectResult(pageFlowRef.current, response, Date.now()));
      }
    } catch (reason) {
      failPageAction(operation, reason);
    }
  };

  const confirmPage = async (options?: CustomerCareConfirmPageOptions) => {
    const api = getCustomerCareApi();
    const { choices, selectedPageId } = pageFlowRef.current;
    const importOnly = options?.importOnly === true;
    const targetPageId = importOnly && snapshot?.pageConnection.state === 'connected'
      ? snapshot.pageConnection.pageId
      : (options?.pageId || selectedPageId);
    if (!api || !choices || !targetPageId) return;
    if (importOnly && (!options?.backfillPageIds || options.backfillPageIds.length === 0)) return;
    const operation = ++operationRef.current;
    applyPageStep(pageFlowOnStart(pageFlowRef.current, true));
    try {
      const response = await api.selectFacebookPage({
        choiceId: choices.choiceId,
        pageId: targetPageId,
        ...(options?.backfillPageIds?.length ? { backfillPageIds: options.backfillPageIds } : {}),
        ...(importOnly ? { importOnly: true } : {}),
      });
      if (operation === operationRef.current) {
        applyPageStep(pageFlowOnActionResult(
          pageFlowRef.current,
          response,
          scopeKey,
          importOnly ? '' : PAGE_SELECTED_NOTICE,
        ));
        if (response.ok && response.backfill && response.backfillJob?.status !== 'running') {
          setLeadsRefresh((value) => value + 1);
          notifyCrmBackfillUpdated();
        }
      }
    } catch (reason) {
      failPageAction(operation, reason);
    }
  };

  const backfillCurrentPage = async () => {
    const api = getCustomerCareApi();
    if (!api || snapshot?.pageConnection.state !== 'connected') return;
    const boundPageId = snapshot.pageConnection.pageId;
    const operation = ++operationRef.current;
    applyPageStep(pageFlowOnStart(pageFlowRef.current));
    try {
      const response = await api.selectFacebookPage({
        pageId: boundPageId,
        backfillCurrent: true,
      });
      if (operation === operationRef.current) {
        applyPageStep(pageFlowOnActionResult(pageFlowRef.current, response, scopeKey, ''));
        if (response.ok && response.backfill && response.backfillJob?.status !== 'running') {
          setLeadsRefresh((value) => value + 1);
          notifyCrmBackfillUpdated();
        }
      }
    } catch (reason) {
      failPageAction(operation, reason);
    }
  };

  const disconnectPage = async () => {
    const api = getCustomerCareApi();
    if (!api) return;
    const operation = ++operationRef.current;
    applyPageStep(pageFlowOnStart(pageFlowRef.current));
    try {
      const response = await api.disconnectFacebookPage();
      if (operation === operationRef.current) {
        if (response.ok) deleteSnapshotCache(scopeKey);
        applyPageStep(pageFlowOnActionResult(pageFlowRef.current, response, scopeKey, PAGE_DISCONNECTED_NOTICE));
      }
    } catch (reason) {
      failPageAction(operation, reason);
    }
  };

  const updateFact = (id: string, patch: Partial<CustomerCareFact>) => {
    mutateSetup((current) => ({
      ...current,
      facts: current.facts.map((fact) => (fact.id === id ? { ...fact, ...patch } : fact)),
    }));
  };

  const saveSetup = async (event: FormEvent) => {
    event.preventDefault();
    const api = getCustomerCareApi();
    if (!api) {
      setError('Không tìm thấy kết nối chăm sóc khách hàng trong phiên này.');
      return;
    }
    const operation = ++operationRef.current;
    setSaving(true);
    showSuccessNotice('');
    setError('');
    try {
      const response = await api.saveSetup(savePayload(setup, snapshot));
      if (operation !== operationRef.current) return;
      if (!response.ok) {
        setError(response.error || 'Cấu hình chưa được lưu.');
        return;
      }
      if (response.snapshot) {
        writeSnapshotCache(response.snapshot.workspaceId, response.snapshot);
        snapshotRef.current = response.snapshot;
        setSnapshot(response.snapshot);
        setSetup(response.snapshot.setup ?? setup);
      }
      setupDirtyRef.current = false;
      const scriptNotice = autoReplyScriptNotice(response.autoReplyScript);
      if (scriptNotice?.kind === 'error') setError(scriptNotice.text);
      showSuccessNotice(scriptNotice?.kind === 'success'
        ? `Đã lưu cấu hình bảo mật cho workspace hiện tại. ${scriptNotice.text}`
        : 'Đã lưu cấu hình bảo mật cho workspace hiện tại.');
      if (response.autoReplyScript) setAutoReplyRefresh((value) => value + 1);
    } catch (reason) {
      if (operation === operationRef.current) {
        setError(publicError(reason, 'Không lưu được cấu hình. Dữ liệu trước đó vẫn được giữ lại.'));
      }
    } finally {
      if (operation === operationRef.current) setSaving(false);
    }
  };

  const assist = async (event: FormEvent) => {
    event.preventDefault();
    const api = getCustomerCareApi();
    if (!api) {
      setError('Không tìm thấy kết nối chăm sóc khách hàng trong phiên này.');
      return;
    }
    const messages = parseCustomerCareTranscript(transcript);
    if (messages.length === 0) {
      setError('Hãy nhập ít nhất một dòng hội thoại tổng hợp để thử bản nháp.');
      return;
    }
    const operation = ++operationRef.current;
    setAssisting(true);
    setResult(null);
    showSuccessNotice('');
    setError('');
    try {
      const response = await api.assist({
        messages,
        contactPermission: permission,
        request,
        synthetic: !transcriptFromLead,
      });
      if (operation !== operationRef.current) return;
      setResult(response);
      if (response.status === 'error') setError(response.error || 'Không tạo được bản nháp.');
    } catch (reason) {
      if (operation === operationRef.current) {
        setError(publicError(reason, 'Không tạo được bản nháp chăm sóc khách hàng.'));
      }
    } finally {
      if (operation === operationRef.current) setAssisting(false);
    }
  };

  // "Soạn trả lời nháp": only fills the draft input. The operator still presses "Tạo bản nháp"; nothing is sent.
  const composeFromLead = useCallback((leadTranscript: string) => {
    setTranscript(leadTranscript);
    setTranscriptFromLead(true);
    setResult(null);
    setError('');
    setAssistOpen(true);
    showSuccessNotice('Đã đưa tin gần nhất của khách vào khung soạn nháp. Bản nháp không được gửi cho khách.');
    requestAnimationFrame(() => {
      const field = transcriptRef.current;
      field?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      field?.focus({ preventScroll: true });
    });
  }, [showSuccessNotice]);

  const pageNames = useMemo<Readonly<Record<string, string>>>(() => {
    const map: Record<string, string> = {};
    if (snapshot?.pageConnection.state === 'connected' && snapshot.pageConnection.pageName) {
      map[snapshot.pageConnection.pageId] = snapshot.pageConnection.pageName;
    }
    for (const page of snapshot?.crmPages ?? []) {
      if (page.pageName) map[page.pageId] = page.pageName;
    }
    if (snapshot?.pageConnection.state === 'connected') {
      for (const page of snapshot.pageConnection.crmPages ?? []) {
        if (page.pageName && !map[page.pageId]) map[page.pageId] = page.pageName;
      }
    }
    return map;
  }, [snapshot]);

  const copyDraft = async () => {
    if (!result || result.status !== 'draft' || !result.text) return;
    try {
      await navigator.clipboard.writeText(result.text);
      showSuccessNotice('Đã sao chép bản nháp. Izzi chưa gửi tin nhắn nào.');
    } catch {
      setError('Không sao chép được. Bạn vẫn có thể chọn và sao chép nội dung thủ công.');
    }
  };

  return (
    <section className="ccw" aria-labelledby="ccw-title">
      <header className="ccw__header">
        <div>
          <span className="cmr-eyebrow">{autoReplyOn ? 'AI Customer Care · Tự động trả lời' : 'AI Customer Care · Shadow'}</span>
          <h2 id="ccw-title">Chăm sóc khách hàng</h2>
          <p>
            {autoReplyOn
              ? 'izzi đang tự trả lời khách nhắn Page bằng thông tin đã duyệt, tới khi khách để lại số. Bản nháp bên dưới không gửi tin.'
              : 'Tạo bản nháp từ tri thức đã duyệt. Không gửi tin, không gọi điện và không tự chuyển khách.'}
          </p>
        </div>
        {autoReplyOn ? (
          <span className="ccw__mode" aria-label="Đang tự động trả lời khách nhắn Page">Tự trả lời · Bật</span>
        ) : (
          <span className="ccw__mode" aria-label="Chế độ shadow, gửi tin đã tắt">Shadow · Gửi tắt</span>
        )}
      </header>

      {error && <div className="cmr-alert cmr-alert--error" role="alert">{error}</div>}
      {notice && (
        <div
          className={noticeTone === 'warning' ? 'cmr-alert cmr-alert--warning' : 'cmr-alert cmr-alert--success'}
          role={noticeTone === 'warning' ? 'alert' : 'status'}
        >
          {notice}
        </div>
      )}

      {loading && !snapshot ? (
        <div className="ccw__loading" role="status">Đang tải cấu hình theo workspace…</div>
      ) : (
        <>
          <div className="ccw__status-grid" aria-label="Trạng thái sẵn sàng">
            <article>
              <span>Phạm vi</span>
              <strong>{snapshot?.workspaceId || 'Không khả dụng'}</strong>
            </article>
            <article>
              <span>Lưu trữ bảo mật</span>
              <strong>{snapshot?.encryptedStorageAvailable ? 'Sẵn sàng' : 'Chưa sẵn sàng'}</strong>
            </article>
            <article>
              <span>Tự trả lời tin Page</span>
              <strong>{autoReplyOn ? 'Bật' : 'Tắt'}</strong>
            </article>
            <article>
              <span>Kết nối Page</span>
              <strong>{pageStatusLabel(snapshot?.pageConnection)}</strong>
            </article>
          </div>

          {snapshot?.modeReasons.length ? (
            <ul className="ccw__mode-reasons" aria-label="Lý do đang ở chế độ thử">
              {snapshot.modeReasons.map((reason) => <li key={reason}>{reason}</li>)}
            </ul>
          ) : null}

          {snapshot?.blockers.length ? (
            <div className="ccw__blockers">
              <strong>Chưa sẵn sàng</strong>
              <ul>{snapshot.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}</ul>
            </div>
          ) : null}
          {snapshot && !shadowSafe && (
            <div className="ccw__blockers" role="alert">
              <strong>Trạng thái an toàn không hợp lệ. Lưu cấu hình và tạo bản nháp đã bị khóa.</strong>
            </div>
          )}

          {snapshot && (
            <CustomerCareFacebookPagePanel
              connection={snapshot.pageConnection}
              canManage={snapshot.canManagePage}
              busy={pageFlow.busy || saving || assisting}
              waitingForFacebook={pageFlow.waitingUntil !== null}
              choices={pageFlow.choices}
              selectedPageId={pageFlow.selectedPageId}
              backfillJob={snapshot.backfillJob ?? null}
              onConnect={() => { void connectPage(); }}
              onDisconnect={() => { void disconnectPage(); }}
              onSelectPage={(pageId) => applyPageStep({ flow: { ...pageFlowRef.current, selectedPageId: pageId } })}
              onConfirmPage={(options) => { void confirmPage(options); }}
              onCancelChoices={() => applyPageStep({ flow: { ...pageFlowRef.current, choices: null, selectedPageId: '' } })}
              onBackfillCurrent={() => { void backfillCurrentPage(); }}
            />
          )}
        </>
      )}

      {(loading || snapshot?.pageConnection.state === 'connected' || (snapshot?.crmPages?.length ?? 0) > 0) && (
        <>
          {(loading || snapshot?.pageConnection.state === 'connected') && (
            <CustomerCareAutoReplyPanel
              key={`auto-${scopeKey}`}
              scopeKey={scopeKey}
              refreshKey={autoReplyRefresh}
              onEnabledChange={setAutoReplyOn}
            />
          )}
          <CustomerCareLeadsPanel
            key={`${scopeKey}-${leadsRefresh}`}
            scopeKey={scopeKey}
            onCompose={composeFromLead}
            onOpenCrm={onOpenCrm}
            pageNames={pageNames}
          />
        </>
      )}

      {(!loading || snapshot) && (
        <>
          <details
            className="ccw__details"
            open={setupOpen}
            onToggle={(event) => setSetupOpen(event.currentTarget.open)}
          >
            <summary className="ccw__details-summary">
              <span>Thiết lập người bán &amp; Tri thức đã duyệt</span>
              <small>{setup.facts.length > 0 ? `${setup.facts.length} thông tin đã duyệt` : 'Chưa có thông tin — mở để thiết lập'}</small>
            </summary>
            <form className="ccw__section ccw__section--nested" onSubmit={saveSetup}>
            <div className="ccw__section-heading">
              <div>
                <span className="cmr-eyebrow">Thiết lập người bán</span>
                <h3>Danh tính và bàn giao</h3>
              </div>
              <button
                type="button"
                className="cmr-button"
                onClick={() => mutateSetup((current) => ({ ...current, merchantName: 'Đồ Đồng Hoàng Hưng' }))}
              >
                Thiết lập mẫu Hoàng Hưng
              </button>
            </div>
            <p className="ccw__hint">Nút mẫu chỉ điền tên người bán. Page được lấy từ kết nối Page Facebook đã xác minh khi bạn lưu thiết lập.</p>
            <div className="ccw__fields">
              <label>
                <span>Tên người bán</span>
                <input value={setup.merchantName} onChange={(event) => mutateSetup({ ...setup, merchantName: event.currentTarget.value })} />
              </label>
              <label>
                <span>Đích bàn giao cho Sale</span>
                <input value={setup.handoffTarget} onChange={(event) => mutateSetup({ ...setup, handoffTarget: event.currentTarget.value })} placeholder="Ví dụ: Nhóm Sale miền Bắc" />
              </label>
            </div>

            <div className="ccw__facts-heading">
              <div>
                <h3>Tri thức đã duyệt</h3>
                <p>Mỗi thông tin cần nguồn và một thao tác phê duyệt rõ ràng.</p>
              </div>
              <button type="button" className="cmr-button" onClick={() => mutateSetup((current) => ({ ...current, facts: [...current.facts, newFact()] }))}>
                Thêm thông tin
              </button>
            </div>

            {setup.facts.length === 0 ? (
              <div className="ccw__empty">Chưa có thông tin đã duyệt. Agent sẽ hỏi lại hoặc đề nghị bàn giao thay vì tự bịa giá hay chất lượng.</div>
            ) : (
              <div className="ccw__facts">
                {setup.facts.map((fact, index) => (
                  <fieldset key={fact.id} className="ccw__fact">
                    <legend>Thông tin {index + 1}</legend>
                    <label>
                      <span>Chủ đề</span>
                      <select value={fact.topic} onChange={(event) => updateFact(fact.id, { topic: event.currentTarget.value as FactTopic })}>
                        {FACT_TOPICS.map((topic) => <option key={topic.value} value={topic.value}>{topic.label}</option>)}
                      </select>
                    </label>
                    <label className="ccw__fact-text">
                      <span>Nội dung chính xác</span>
                      <textarea value={fact.text} onChange={(event) => updateFact(fact.id, { text: event.currentTarget.value })} rows={3} />
                    </label>
                    <label>
                      <span>Nguồn kiểm chứng</span>
                      <input value={fact.source} onChange={(event) => updateFact(fact.id, { source: event.currentTarget.value })} placeholder="Tài liệu, URL hoặc người chịu trách nhiệm" />
                    </label>
                    <label>
                      <span>Ngày duyệt</span>
                      <input type="date" value={inputDate(fact.approvedAt)} onChange={(event) => updateFact(fact.id, { approvedAt: isoDate(event.currentTarget.value) })} />
                    </label>
                    <label>
                      <span>Hết hiệu lực (không bắt buộc)</span>
                      <input type="date" value={inputDate(fact.expiresAt)} onChange={(event) => updateFact(fact.id, { expiresAt: event.currentTarget.value ? isoDate(event.currentTarget.value) : undefined })} />
                    </label>
                    <div className="ccw__fact-actions">
                      <button type="button" className="cmr-button" onClick={() => updateFact(fact.id, { approvedAt: new Date().toISOString() })}>Phê duyệt hôm nay</button>
                      <button type="button" className="cmr-text-button" onClick={() => mutateSetup((current) => ({ ...current, facts: current.facts.filter((item) => item.id !== fact.id) }))}>Xóa</button>
                    </div>
                  </fieldset>
                ))}
              </div>
            )}
            <div className="ccw__actions">
              <button type="submit" className="cmr-button cmr-button--primary" disabled={isSaveDisabled({
                saving,
                assisting,
                pageBusy: pageFlow.busy,
                encryptedStorageAvailable: snapshot?.encryptedStorageAvailable === true,
                shadowSafe,
              })}>
                {saving ? 'Đang lưu…' : 'Lưu thiết lập'}
              </button>
            </div>
          </form>
          </details>

          <details
            className="ccw__details"
            open={assistOpen}
            onToggle={(event) => setAssistOpen(event.currentTarget.open)}
          >
            <summary className="ccw__details-summary">
              <span>Phòng thử tổng hợp · Tạo bản nháp cho Sale</span>
              <small>{transcriptFromLead ? 'Đang có tin khách trong khung soạn' : 'Thu gọn · Bấm để mở phòng thử'}</small>
            </summary>
          <form className="ccw__section ccw__section--nested" onSubmit={assist}>
            <div className="ccw__section-heading">
              <div>
                <span className="cmr-eyebrow">Phòng thử tổng hợp</span>
                <h3>Tạo bản nháp cho Sale</h3>
              </div>
              <span className="ccw__synthetic">
                {transcriptFromLead ? 'Tin thật của khách · Chỉ soạn nháp, không gửi' : 'Synthetic · Không dùng dữ liệu khách thật'}
              </span>
            </div>
            <label className="ccw__transcript">
              <span>Hội thoại, mỗi lượt một dòng</span>
              <textarea
                ref={transcriptRef}
                value={transcript}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setTranscript(value);
                  // Real customer text stays marked as real until the field is cleared.
                  if (!value.trim()) setTranscriptFromLead(false);
                }}
                rows={7}
                placeholder={'Khách: Giá bộ này bao nhiêu?\nSale: Anh/chị đang quan tâm kích thước nào ạ?'}
              />
              <small>Dùng tiền tố “Khách:” hoặc “Sale:”. Dòng không có tiền tố được coi là lời khách.</small>
            </label>
            <div className="ccw__fields ccw__fields--assist">
              <label>
                <span>Quyền liên hệ do người vận hành chọn</span>
                <select value={permission} onChange={(event) => setPermission(event.currentTarget.value as CustomerCareAssistInput['contactPermission'])}>
                  <option value="unknown">Chưa rõ quyền</option>
                  <option value="zalo_only">Chỉ Zalo</option>
                  <option value="call_allowed">Chỉ gọi điện</option>
                  <option value="declined">Khách từ chối liên hệ</option>
                </select>
              </label>
              <label>
                <span>Loại hỗ trợ</span>
                <select value={request} onChange={(event) => setRequest(event.currentTarget.value as CustomerCareAssistInput['request'])}>
                  <option value="reply">Trả lời yêu cầu</option>
                  <option value="price_objection">Xử lý phản đối giá</option>
                  <option value="handoff">Soạn bàn giao Sale</option>
                </select>
              </label>
            </div>
            <div className="ccw__actions">
              <button type="submit" className="cmr-button cmr-button--primary" disabled={assisting || saving || pageFlow.busy || !shadowSafe}>
                {assisting ? 'Đang tạo bản nháp…' : 'Tạo bản nháp'}
              </button>
            </div>
          </form>

          {result && (
            <section className="ccw__result" aria-live="polite" aria-labelledby="ccw-result-title">
              <div className="ccw__section-heading">
                <div>
                  <span className="cmr-eyebrow">Kết quả · {result.engine === 'model' ? 'Bộ chọn tri thức' : 'Luật an toàn'}</span>
                  <h3 id="ccw-result-title">Bản nháp chưa gửi</h3>
                </div>
                {/* Drafts from a real lead are copied by hand into Pancake; izzi itself never sends them. */}
                {result.status === 'draft' && result.text && !result.externalActionPerformed && (
                  <button type="button" className="cmr-button" onClick={() => { void copyDraft(); }}>Sao chép bản nháp</button>
                )}
              </div>
              <div className="ccw__draft">{result.text || result.error || 'Không có nội dung an toàn để đề xuất.'}</div>
              <dl className="ccw__result-grid">
                <div><dt>Phát hiện liên hệ</dt><dd>{result.contactDetected ? 'Có' : 'Không'}</dd></div>
                <div><dt>Được phép gọi</dt><dd>{result.callAllowed ? 'Có' : 'Không'}</dd></div>
                <div><dt>Được phép Zalo</dt><dd>{result.zaloAllowed ? 'Có' : 'Không'}</dd></div>
                <div><dt>Đã gửi/gọi/chuyển khách</dt><dd>{result.externalActionPerformed ? 'Có' : 'Không'}</dd></div>
                <div><dt>Dữ liệu tổng hợp</dt><dd>{result.synthetic ? 'Có' : 'Không'}</dd></div>
                <div><dt>Bước tiếp theo</dt><dd>{result.nextAction}</dd></div>
              </dl>
              <div className="ccw__evidence">
                <strong>Thông tin được dùng</strong>
                <p>{result.factIds.length ? result.factIds.join(', ') : 'Không dùng thông tin đã duyệt nào.'}</p>
                <strong>Câu hỏi còn thiếu</strong>
                {result.unresolvedQuestions.length ? (
                  <ul>{result.unresolvedQuestions.map((question) => <li key={question}>{question}</li>)}</ul>
                ) : <p>Không còn câu hỏi được ghi nhận.</p>}
              </div>
            </section>
          )}
          </details>
        </>
      )}
    </section>
  );
}
