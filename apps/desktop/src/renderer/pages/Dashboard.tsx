import React, { useEffect, useState } from 'react';
import {
  MANAGEMENT_LEDGER_COMPLIANCE_NOTICE,
  type FounderCommandCenterSnapshot,
} from '../../shared/finance-types';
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

interface ActivityItem {
  title: string;
  time: string;
}

const RECENT_ACTIVITY: ActivityItem[] = [
  { title: 'Marketplace data đã được đồng bộ', time: '5 phút trước' },
  { title: 'Kiểm tra cập nhật extensions thành công', time: '1 giờ trước' },
  { title: 'Hồ sơ IzziAPI đã được refresh', time: 'Hôm nay' },
];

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

  useEffect(() => {
    void loadData();
  }, []);

  async function loadData() {
    try {
      if (!window.electronAPI) {
        return;
      }

      const [extensions, status, snapshotRes] = await Promise.all([
        window.electronAPI.extensions.list(),
        window.electronAPI.sync.status(),
        window.electronAPI.finance?.commandCenterSnapshot
          ? window.electronAPI.finance.commandCenterSnapshot().catch(() => null)
          : Promise.resolve(null),
      ]);

      setExtensionCount(Array.isArray(extensions) ? extensions.length : 0);
      setLastSynced(status?.lastSynced || null);
      if (snapshotRes && snapshotRes.ok && snapshotRes.snapshot) {
        setCommandSnapshot(snapshotRes.snapshot);
      }
    } catch {
      setExtensionCount(0);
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
        window.setTimeout(() => setSyncStatus('success'), 400);
      }
    } catch {
      setSyncStatus('error');
    }
  }

  const stats = [
    { label: 'Balance', value: user?.balance !== undefined ? `$${Number(user.balance).toFixed(2)}` : '$0.00' },
    { label: 'Plan', value: user?.plan || 'free' },
    { label: 'Active keys', value: String(user?.activeKeys || 0) },
    { label: 'Installed extensions', value: String(extensionCount) },
  ];

  const ue = commandSnapshot?.unitEconomics;
  const totalAlerts =
    (commandSnapshot?.pendingApprovalCount ?? 0) +
    (commandSnapshot?.inDoubtGrantCount ?? 0) +
    (commandSnapshot?.pendingReconciliationDraftCount ?? 0);

  return (
    <div aria-label="Founder Command Center">
      <div className="page-header">
        <div className="page-header__eyebrow">Founder Command Center · One-Person Company OS</div>
        <h1 className="page-header__title">Tổng Quan Điều Hành CEO</h1>
        <p className="page-header__subtitle">
          Một màn hình duy nhất theo dõi dòng tiền &amp; lợi nhuận thực (VND), hàng chờ duyệt, chi phí AI/Ads và sự kiện liên phòng ban Zero-PII.
        </p>
      </div>

      <section className="fcc-grid" aria-label="Chỉ số điều hành CEO">
        <article className="fcc-kpi">
          <span className="fcc-kpi__label">Lợi nhuận ròng kỳ này (Net Profit)</span>
          <strong className="fcc-kpi__value">{formatVnd(ue?.netProfitVnd ?? 0)}</strong>
          <span className="fcc-kpi__meta">
            Doanh thu: {formatVnd(ue?.deliveredRevenueVnd ?? 0)} · Tiền mặt/NH: {formatVnd(ue?.cashBankBalanceVnd ?? 0)}
          </span>
        </article>
        <article className="fcc-kpi">
          <span className="fcc-kpi__label">Chi phí AI Ops &amp; Quảng cáo</span>
          <strong className="fcc-kpi__value">
            {formatVnd((ue?.aiOpsSpendVnd ?? 0) + (ue?.adsSpendVnd ?? 0))}
          </strong>
          <span className="fcc-kpi__meta">
            AI: ${((ue?.aiOpsSpendMicroUsd ?? 0) / 1_000_000).toFixed(4)} · Ads CIR: {(ue?.cirPct ?? 0).toFixed(1)}%
          </span>
        </article>
        <article className={`fcc-kpi ${totalAlerts > 0 ? 'fcc-kpi--alert' : ''}`}>
          <span className="fcc-kpi__label">Hàng chờ duyệt &amp; Cảnh báo</span>
          <strong className="fcc-kpi__value">{totalAlerts} mục cần xem</strong>
          <span className="fcc-kpi__meta">
            ActionGate: {commandSnapshot?.pendingApprovalCount ?? 0} duyệt · {commandSnapshot?.inDoubtGrantCount ?? 0} in_doubt · {commandSnapshot?.pendingReconciliationDraftCount ?? 0} sao kê
          </span>
        </article>
        <article className="fcc-kpi">
          <span className="fcc-kpi__label">Workflow Studio &amp; Toàn vẹn Sổ</span>
          <strong className="fcc-kpi__value">{commandSnapshot?.savedWorkflowCount ?? 0} workflow</strong>
          <span className="fcc-kpi__meta">
            Sổ quản trị SHA-256: {commandSnapshot?.ledgerIntegrityOk !== false ? 'Hợp lệ' : 'Cần kiểm tra'}
          </span>
        </article>
      </section>

      <div className="card glass-card section-gap">
        <div className="card__header">
          <h3 className="card__title">Trung tâm điều phối tác vụ</h3>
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
        {lastSynced && (
          <div className="meta-caption">
            Lần đồng bộ cuối: {new Date(lastSynced).toLocaleString('vi-VN')}
          </div>
        )}
        <p className="fcc-compliance-note">{commandSnapshot?.complianceNotice ?? MANAGEMENT_LEDGER_COMPLIANCE_NOTICE}</p>
      </div>

      <div className="card glass-card section-gap">
        <div className="card__header">
          <h3 className="card__title">Sự kiện liên phòng ban (Zero-PII Event Bus)</h3>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void loadData()}>
            Làm mới
          </button>
        </div>
        {commandSnapshot && commandSnapshot.recentEvents.length > 0 ? (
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
          <h3 className="card__title">Core actions</h3>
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

      <div className="card glass-card">
        <div className="card__header">
          <h3 className="card__title">Recent activity</h3>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void loadData()}>
            Làm mới
          </button>
        </div>
        <div className="activity-feed">
          {RECENT_ACTIVITY.map((item) => (
            <div key={`${item.title}-${item.time}`} className="activity-feed__item animate-in">
              <div className="activity-feed__content">
                <span className="activity-feed__text">{item.title}</span>
                <span className="activity-feed__time">{item.time}</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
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
