import React, { useEffect, useRef, useState } from 'react';
import {
  MANAGEMENT_LEDGER_COMPLIANCE_NOTICE,
  type FounderCommandCenterSnapshot,
  type FounderInDoubtGrantItem,
} from '../../shared/finance-types';
import type { WorkflowPendingApprovalSummary } from '../../shared/workflow-types';
import '../styles/founder-command-center.css';

interface DashboardPageProps {
  user: any;
  onRefresh?: () => void;
  onOpenClawQuickInstall?: () => void;
  onBuyApi?: () => void;
  onGoChat?: () => void;
  onGoWorkflows?: () => void;
  onGoFinance?: () => void;
}

function formatVnd(amount: number): string {
  return `${Math.trunc(amount).toLocaleString('vi-VN')} ₫`;
}

export function DashboardPage({
  user,
  onRefresh,
  onOpenClawQuickInstall,
  onBuyApi,
  onGoChat,
  onGoWorkflows,
  onGoFinance,
}: DashboardPageProps) {
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'success' | 'error'>('idle');
  const [extensionCount, setExtensionCount] = useState(0);
  const [lastSynced, setLastSynced] = useState<string | null>(null);
  const [commandSnapshot, setCommandSnapshot] = useState<FounderCommandCenterSnapshot | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [actionStatus, setActionStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [reconcileMarkers, setReconcileMarkers] = useState<Record<string, string>>({});
  const loadSeqRef = useRef(0);

  const setItemBusy = (key: string, value: boolean) => {
    setBusyIds((prev) => {
      if (value) return { ...prev, [key]: true };
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  useEffect(() => {
    void loadData();
  }, []);

  async function loadData() {
    const seq = ++loadSeqRef.current;
    try {
      if (!window.electronAPI) {
        return;
      }

      const [extensions, status] = await Promise.all([
        window.electronAPI.extensions.list().catch(() => []),
        window.electronAPI.sync.status().catch(() => null),
      ]);
      if (seq !== loadSeqRef.current) return;

      setExtensionCount(Array.isArray(extensions) ? extensions.length : 0);
      setLastSynced(status?.lastSynced || null);

      if (window.electronAPI.finance?.commandCenterSnapshot) {
        try {
          const snapshotRes = await window.electronAPI.finance.commandCenterSnapshot();
          if (seq !== loadSeqRef.current) return;
          if (snapshotRes && snapshotRes.ok && snapshotRes.snapshot) {
            setCommandSnapshot(snapshotRes.snapshot);
            setSnapshotError(null);
          } else {
            setCommandSnapshot(null);
            setSnapshotError(snapshotRes?.error || 'Không tải được dữ liệu Founder Command Center.');
          }
        } catch (err) {
          if (seq !== loadSeqRef.current) return;
          setCommandSnapshot(null);
          setSnapshotError(err instanceof Error ? err.message : 'Lỗi kết nối IPC Founder Command Center.');
        }
      } else {
        setCommandSnapshot(null);
        setSnapshotError('Kênh dữ liệu Founder Command Center chưa sẵn sàng.');
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setExtensionCount(0);
      setCommandSnapshot(null);
      setSnapshotError(err instanceof Error ? err.message : 'Không tải được dữ liệu tổng quan.');
    }
  }

  async function handleSync() {
    setSyncStatus('syncing');

    try {
      if (window.electronAPI) {
        const result = await window.electronAPI.sync.start();
        setSyncStatus(result.status === 'error' ? 'error' : 'success');
        setLastSynced(result.lastSynced || null);
        onRefresh?.();
        await loadData();
      } else {
        setSyncStatus('error');
      }
    } catch {
      setSyncStatus('error');
    }
  }

  async function handleResolvePendingApproval(item: WorkflowPendingApprovalSummary, approved: boolean) {
    const wfApi = window.electronAPI?.workflows;
    if (!wfApi) {
      setActionStatus({ kind: 'error', text: 'Kênh IPC phê duyệt workflow chưa sẵn sàng.' });
      return;
    }
    const busyKey = `appr:${item.runId}:${item.nodeId}`;
    setItemBusy(busyKey, true);
    setActionStatus(null);
    try {
      const res = await wfApi.resolveApproval({
        runId: item.runId,
        nodeId: item.nodeId,
        expectedGraphDigest: item.expectedGraphDigest,
        expectedArtifactDigest: item.expectedArtifactDigest,
        approved,
        reviewerNote: approved ? 'founder_command_center_approved' : 'founder_command_center_denied',
      });
      if (!res.ok) {
        setActionStatus({ kind: 'error', text: res.error || 'Không xử lý được yêu cầu phê duyệt.' });
      } else {
        setActionStatus({
          kind: 'ok',
          text: approved
            ? `Đã phê duyệt "${item.title}" — trạng thái lượt chạy: ${res.result?.status ?? 'đã cập nhật'}.`
            : `Đã từ chối yêu cầu "${item.title}".`,
        });
        await loadData();
      }
    } catch (err) {
      setActionStatus({ kind: 'error', text: err instanceof Error ? err.message : 'Lỗi khi xử lý phê duyệt.' });
    } finally {
      setItemBusy(busyKey, false);
    }
  }

  async function handleCancelStaleRun(item: WorkflowPendingApprovalSummary) {
    const wfApi = window.electronAPI?.workflows;
    if (!wfApi) {
      setActionStatus({ kind: 'error', text: 'Kênh IPC hủy lượt chạy workflow chưa sẵn sàng.' });
      return;
    }
    const busyKey = `cancel:${item.runId}`;
    setItemBusy(busyKey, true);
    setActionStatus(null);
    try {
      const res = await wfApi.cancelRun(item.runId, 'cancelled_stale_graph_from_command_center');
      if (!res.ok) {
        setActionStatus({ kind: 'error', text: res.error || 'Không hủy được lượt chạy.' });
      } else {
        setActionStatus({ kind: 'ok', text: `Đã hủy lượt chạy cũ ${item.runId} của "${item.workflowName}".` });
        await loadData();
      }
    } catch (err) {
      setActionStatus({ kind: 'error', text: err instanceof Error ? err.message : 'Lỗi khi hủy lượt chạy.' });
    } finally {
      setItemBusy(busyKey, false);
    }
  }

  async function handleReconcileInDoubt(
    grant: FounderInDoubtGrantItem,
    outcome: 'confirmed_applied' | 'confirmed_not_applied',
  ) {
    const wfApi = window.electronAPI?.workflows;
    if (!wfApi) {
      setActionStatus({ kind: 'error', text: 'Kênh IPC đối chiếu in_doubt chưa sẵn sàng.' });
      return;
    }
    const marker = (reconcileMarkers[grant.grantId] ?? '').trim();
    if (!marker) {
      setActionStatus({
        kind: 'error',
        text: `Cần nhập mã đối chiếu thực tế cho grant ${grant.grantId.slice(0, 14)} trước khi xác nhận.`,
      });
      return;
    }
    const busyKey = `rec:${grant.grantId}`;
    setItemBusy(busyKey, true);
    setActionStatus(null);
    try {
      const res = await wfApi.reconcileInDoubt({
        grantId: grant.grantId,
        outcome,
        reconciliationMarker: marker,
      });
      if (!res.ok) {
        setActionStatus({ kind: 'error', text: res.error || 'Không đối chiếu được grant in_doubt.' });
      } else {
        setActionStatus({
          kind: 'ok',
          text:
            outcome === 'confirmed_applied'
              ? `Đã đối chiếu grant ${grant.grantId.slice(0, 14)} là ĐÃ CHẠY ngoài hệ thống (trạng thái lượt chạy: ${res.runResult?.status ?? 'committed'}).`
              : `Đã đối chiếu grant ${grant.grantId.slice(0, 14)} là CHƯA CHẠY (đã hoàn hạn mức 24h).`,
        });
        setReconcileMarkers((prev) => {
          const next = { ...prev };
          delete next[grant.grantId];
          return next;
        });
        await loadData();
      }
    } catch (err) {
      setActionStatus({ kind: 'error', text: err instanceof Error ? err.message : 'Lỗi khi đối chiếu in_doubt.' });
    } finally {
      setItemBusy(busyKey, false);
    }
  }

  const stats = [
    { label: 'Balance', value: user?.balance !== undefined ? `$${Number(user.balance).toFixed(2)}` : '$0.00' },
    { label: 'Plan', value: user?.plan || 'free' },
    { label: 'Active keys', value: String(user?.activeKeys || 0) },
    { label: 'Installed extensions', value: String(extensionCount) },
  ];

  const ue = commandSnapshot?.unitEconomics;
  const pendingApprovals = commandSnapshot?.pendingApprovals ?? [];
  const inDoubtGrants = commandSnapshot?.inDoubtGrants ?? [];
  const totalAlerts =
    (commandSnapshot?.pendingApprovalCount ?? 0) +
    (commandSnapshot?.inDoubtGrantCount ?? 0) +
    (commandSnapshot?.pendingReconciliationDraftCount ?? 0);

  // Explicit 3-state honesty for SHA-256 ledger integrity (NEVER fails open to "Hợp lệ" when snapshot is missing/failed!).
  const integrityLabel = !commandSnapshot
    ? snapshotError
      ? 'Lỗi tải kiểm tra'
      : 'Chưa kiểm tra được'
    : commandSnapshot.ledgerIntegrityOk
      ? 'Hợp lệ'
      : 'Cảnh báo lệch toàn vẹn';
  const integrityBroken = commandSnapshot !== null && commandSnapshot.ledgerIntegrityOk === false;

  return (
    <section aria-label="Founder Command Center">
      <div className="page-header">
        <div className="page-header__eyebrow">Founder Command Center · One-Person Company OS</div>
        <h1 className="page-header__title">Tổng Quan Điều Hành CEO</h1>
        <p className="page-header__subtitle">
          Một màn hình duy nhất theo dõi dòng tiền &amp; lợi nhuận thực (VND), hàng chờ duyệt, chi phí AI/Ads và sự kiện liên phòng ban Zero-PII.
        </p>
      </div>

      {snapshotError && (
        <div className="fcc-banner fcc-banner--error" role="alert">
          <span>Không tải được dữ liệu điều hành: {snapshotError}</span>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void loadData()}>
            Thử tải lại
          </button>
        </div>
      )}

      {actionStatus && (
        <div
          className={`fcc-banner ${actionStatus.kind === 'error' ? 'fcc-banner--error' : 'fcc-banner--ok'}`}
          role={actionStatus.kind === 'error' ? 'alert' : 'status'}
        >
          <span>{actionStatus.text}</span>
        </div>
      )}

      <section className="fcc-grid" aria-label="Chỉ số điều hành CEO">
        <article className="fcc-kpi">
          <span className="fcc-kpi__label">Lợi nhuận ròng kỳ này (Net Profit)</span>
          <strong className="fcc-kpi__value">{commandSnapshot ? formatVnd(ue?.netProfitVnd ?? 0) : '—'}</strong>
          <span className="fcc-kpi__meta">
            {commandSnapshot
              ? `Doanh thu: ${formatVnd(ue?.deliveredRevenueVnd ?? 0)} · Tiền mặt/NH: ${formatVnd(ue?.cashBankBalanceVnd ?? 0)}`
              : 'Chưa tải được số liệu dòng tiền'}
          </span>
        </article>
        <article className="fcc-kpi">
          <span className="fcc-kpi__label">Chi phí AI Ops &amp; Quảng cáo</span>
          <strong className="fcc-kpi__value">
            {commandSnapshot ? formatVnd((ue?.aiOpsSpendVnd ?? 0) + (ue?.adsSpendVnd ?? 0)) : '—'}
          </strong>
          <span className="fcc-kpi__meta">
            {commandSnapshot
              ? `AI: $${((ue?.aiOpsSpendMicroUsd ?? 0) / 1_000_000).toFixed(4)} · Ads CIR: ${(ue?.cirPct ?? 0).toFixed(1)}%`
              : 'Chưa tải được số liệu AI/Ads'}
          </span>
        </article>
        <article className={`fcc-kpi ${totalAlerts > 0 ? 'fcc-kpi--alert' : ''}`}>
          <span className="fcc-kpi__label">Hàng chờ duyệt &amp; Cảnh báo</span>
          <strong className="fcc-kpi__value">{commandSnapshot ? `${totalAlerts} mục cần xem` : '—'}</strong>
          <span className="fcc-kpi__meta">
            {commandSnapshot
              ? `ActionGate: ${commandSnapshot.pendingApprovalCount} duyệt · ${commandSnapshot.inDoubtGrantCount} in_doubt · ${commandSnapshot.pendingReconciliationDraftCount} sao kê`
              : 'Chưa tải được trạng thái hàng chờ'}
          </span>
        </article>
        <article className={`fcc-kpi ${integrityBroken ? 'fcc-kpi--danger' : ''}`}>
          <span className="fcc-kpi__label">Workflow Studio &amp; Toàn vẹn Sổ</span>
          <strong className="fcc-kpi__value">
            {commandSnapshot ? `${commandSnapshot.savedWorkflowCount} workflow` : '—'}
          </strong>
          <span className="fcc-kpi__meta">Sổ quản trị SHA-256: {integrityLabel}</span>
        </article>
      </section>

      <section className="card glass-card section-gap" aria-label="Hàng chờ phê duyệt và đối chiếu in_doubt">
        <div className="card__header">
          <h2 className="card__title">Hàng chờ Phê duyệt &amp; Đối chiếu in_doubt</h2>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void loadData()}>
            Làm mới
          </button>
        </div>
        {!commandSnapshot ? (
          <p className="card__body-copy">
            Chưa tải được dữ liệu hàng chờ — không thể xác nhận là trống. Hãy bấm &quot;Làm mới&quot; hoặc kiểm tra kết nối ứng dụng.
          </p>
        ) : pendingApprovals.length === 0 && inDoubtGrants.length === 0 && commandSnapshot.pendingReconciliationDraftCount === 0 ? (
          <p className="card__body-copy">
            Không có yêu cầu phê duyệt workflow hay giao dịch in_doubt nào đang chờ chủ doanh nghiệp xử lý.
          </p>
        ) : (
          <div className="fcc-inbox-list">
            {pendingApprovals.map((item) => {
              const busyKey = `appr:${item.runId}:${item.nodeId}`;
              const isBusy = Boolean(busyIds[busyKey] || busyIds[`cancel:${item.runId}`]);
              return (
                <article key={`${item.runId}:${item.nodeId}`} className="fcc-inbox-item">
                  <div className="fcc-inbox-item__top">
                    <span className="fcc-inbox-item__title">
                      [{item.department}] {item.workflowName} — {item.title}
                    </span>
                    <span className="fcc-inbox-item__meta">
                      {item.nodeKind} · {item.sensitivity}
                      {item.tainted ? ' · tainted' : ''} · {new Date(item.pausedAt).toLocaleString('vi-VN')}
                    </span>
                  </div>
                  {item.instructions && <div className="fcc-inbox-item__meta">{item.instructions}</div>}
                  <div className="fcc-inbox-item__preview">Xem trước (đã lọc PII): {item.artifactPreview}</div>
                  {item.graphStale ? (
                    <div className="fcc-inbox-item__actions">
                      <span className="fcc-inbox-item__meta">
                        Quy trình đã bị sửa sau khi tạm dừng — phê duyệt này đã hết hiệu lực.
                      </span>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        onClick={() => void handleCancelStaleRun(item)}
                        disabled={isBusy}
                      >
                        Hủy lượt chạy cũ
                      </button>
                    </div>
                  ) : (
                    <div className="fcc-inbox-item__actions">
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        onClick={() => void handleResolvePendingApproval(item, true)}
                        disabled={isBusy}
                      >
                        Phê duyệt
                      </button>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        onClick={() => void handleResolvePendingApproval(item, false)}
                        disabled={isBusy}
                      >
                        Từ chối
                      </button>
                    </div>
                  )}
                </article>
              );
            })}

            {inDoubtGrants.map((grant) => {
              const isBusy = Boolean(busyIds[`rec:${grant.grantId}`]);
              const inputId = `fcc-reconcile-marker-${grant.grantId}`;
              return (
                <article key={grant.grantId} className="fcc-inbox-item fcc-inbox-item--warn">
                  <div className="fcc-inbox-item__top">
                    <span className="fcc-inbox-item__title">
                      Cần đối chiếu in_doubt: {grant.connector}:{grant.action}
                    </span>
                    <span className="fcc-inbox-item__meta">
                      Grant {grant.grantId.slice(0, 14)} · Đích: {grant.destinationOrigin ?? '(Sandbox cục bộ)'} · Hạn mức:{' '}
                      {formatVnd(grant.maxSpendVnd)}
                    </span>
                  </div>
                  {grant.lastError && <div className="fcc-inbox-item__preview">Lỗi ghi nhận: {grant.lastError}</div>}
                  <div className="fcc-inbox-item__meta">
                    Mỗi thao tác đối chiếu sẽ mở hộp thoại xác nhận hệ điều hành trong main process trước khi ghi nhận.
                  </div>
                  <div className="fcc-inbox-item__actions">
                    <label className="fcc-label" htmlFor={inputId}>
                      Mã đối chiếu:
                    </label>
                    <input
                      id={inputId}
                      className="fcc-input"
                      type="text"
                      placeholder="VD: đã kiểm tra webhook log #1234"
                      value={reconcileMarkers[grant.grantId] ?? ''}
                      onChange={(e) =>
                        setReconcileMarkers((prev) => ({ ...prev, [grant.grantId]: e.target.value }))
                      }
                    />
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      onClick={() => void handleReconcileInDoubt(grant, 'confirmed_applied')}
                      disabled={isBusy}
                    >
                      Xác nhận đã chạy
                    </button>
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => void handleReconcileInDoubt(grant, 'confirmed_not_applied')}
                      disabled={isBusy}
                    >
                      Xác nhận chưa chạy
                    </button>
                  </div>
                </article>
              );
            })}

            {commandSnapshot.pendingReconciliationDraftCount > 0 && (
              <div className="fcc-inbox-item">
                <div className="fcc-inbox-item__top">
                  <span className="fcc-inbox-item__title">
                    {commandSnapshot.pendingReconciliationDraftCount} bản nháp đối chiếu sao kê ngân hàng chờ xác nhận
                  </span>
                  {onGoFinance && (
                    <button type="button" className="btn btn--secondary btn--sm" onClick={onGoFinance}>
                      Mở Sổ Quản Trị
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      <div className="card glass-card section-gap">
        <div className="card__header">
          <h2 className="card__title">Trung tâm điều phối tác vụ</h2>
        </div>
        <p className="card__body-copy">
          Chuyển nhanh sang Chat Orchestrator, kéo thả quy trình đa model tại Workflow Studio hoặc đối chiếu dòng tiền tại Sổ Quản Trị.
        </p>
        <div className="action-row">
          <button type="button" className="btn btn--primary" onClick={onGoChat}>
            Mở Chat
          </button>
          {onGoWorkflows && (
            <button type="button" className="btn btn--secondary" onClick={onGoWorkflows}>
              Workflow Studio
            </button>
          )}
          {onGoFinance && (
            <button type="button" className="btn btn--secondary" onClick={onGoFinance}>
              Sổ Quản Trị
            </button>
          )}
          <button type="button" className="btn btn--secondary" onClick={handleSync} disabled={syncStatus === 'syncing'}>
            {syncStatus === 'syncing' ? 'Đang đồng bộ...' : 'Đồng bộ ngay'}
          </button>
        </div>
        {syncStatus === 'error' && (
          <div className="fcc-banner fcc-banner--error" role="alert">
            <span>Đồng bộ thất bại — vui lòng kiểm tra kết nối và thử lại.</span>
          </div>
        )}
        {syncStatus === 'success' && (
          <div className="fcc-banner fcc-banner--ok" role="status">
            <span>Đồng bộ dữ liệu thành công.</span>
          </div>
        )}
        {lastSynced && (
          <div className="meta-caption">
            Lần đồng bộ cuối: {new Date(lastSynced).toLocaleString('vi-VN')}
          </div>
        )}
        <p className="fcc-compliance-note">{commandSnapshot?.complianceNotice ?? MANAGEMENT_LEDGER_COMPLIANCE_NOTICE}</p>
      </div>

      <div className="card glass-card section-gap">
        <div className="card__header">
          <h2 className="card__title">Sự kiện liên phòng ban (Zero-PII Event Bus)</h2>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void loadData()}>
            Làm mới
          </button>
        </div>
        {!commandSnapshot ? (
          <p className="card__body-copy">
            Chưa tải được dòng sự kiện liên phòng ban.
          </p>
        ) : commandSnapshot.recentEvents.length > 0 ? (
          <div className="fcc-events-list">
            {commandSnapshot.recentEvents.slice(0, 8).map((evt) => (
              <div key={evt.id} className="fcc-event-row">
                <span className="fcc-event-topic">{evt.topic}</span>
                <span>Phòng ban: {evt.department}</span>
                <span>{new Date(evt.createdAt).toLocaleString('vi-VN')}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="card__body-copy">
            Chưa có sự kiện liên phòng ban mới. Khi chốt đơn CRM, đối chiếu sao kê hoặc phát hiện bất thường Ads, tín hiệu chuẩn hóa Zero-PII sẽ hiện tại đây.
          </p>
        )}
      </div>

      <div className="stats-grid">
        {stats.map((stat) => (
          <div key={stat.label} className="stat-card glass-card animate-in">
            <div className="stat-card__value">{stat.value}</div>
            <div className="stat-card__label">{stat.label}</div>
          </div>
        ))}
      </div>

      <div className="card glass-card section-gap">
        <div className="card__header">
          <h2 className="card__title">Core actions</h2>
        </div>
        <div className="quick-action-grid">
          <QuickAction
            title="Mở / cài OpenClaw"
            description="Mở nhanh local OpenClaw nếu đã có sẵn, hoặc mở docs cài đặt."
            onClick={onOpenClawQuickInstall}
          />
          <QuickAction
            title="Mua API trên IzziAPI"
            description="Đi tới pricing của IzziAPI để mua gói hoặc nạp thêm balance."
            onClick={onBuyApi}
          />
          <QuickAction
            title="Web dashboard"
            description="Mở dashboard OpenClaw Gateway trên trình duyệt (local)."
            onClick={() => window.electronAPI?.shell.openExternal('http://127.0.0.1:18789/')}
          />
          <QuickAction
            title="Docs"
            description="Mở tài liệu OpenClaw và IzziAPI khi cần tham khảo nhanh."
            onClick={() => window.electronAPI?.shell.openExternal('https://docs.openclaw.ai')}
          />
        </div>
      </div>
    </section>
  );
}

function QuickAction({
  title,
  description,
  onClick,
}: {
  title: string;
  description: string;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      className="quick-action-card"
      onClick={onClick}
    >
      <div className="quick-action-card__title">{title}</div>
      <div className="quick-action-card__description">{description}</div>
    </button>
  );
}
