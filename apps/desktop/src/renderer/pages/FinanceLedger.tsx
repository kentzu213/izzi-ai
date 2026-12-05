import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  LEDGER_ACCOUNT_CODES,
  LEDGER_ACCOUNT_LABELS,
  MANAGEMENT_LEDGER_COMPLIANCE_NOTICE,
  parseStrictVndInteger,
  type BankTransactionRecord,
  type DepartmentEventEnvelope,
  type JournalEntryRecord,
  type LedgerAccountCode,
  type LedgerIntegrityReport,
  type ReconciliationDraftRecord,
  type TrueUnitEconomicsSummary,
} from '../../shared/finance-types';
import '../styles/finance-ledger.css';

function formatVnd(amount: number): string {
  return `${Math.trunc(amount).toLocaleString('vi-VN')} ₫`;
}

function formatMicroUsd(microUsd: number): string {
  return `$${(microUsd / 1_000_000).toFixed(4)}`;
}

function getDefaultWindow(): { fromDate: string; toDate: string } {
  const toDate = new Date().toISOString().slice(0, 10);
  return { fromDate: `${toDate.slice(0, 7)}-01`, toDate };
}

const SAMPLE_VIETQR_CSV = [
  'Ngay,Ma giao dich,Noi dung,So tien',
  `${new Date().toISOString().slice(0, 10)},FT261204001,"VIETQR Thanh toan don DH-1024 khach 0912345678",1500000`,
  `${new Date().toISOString().slice(0, 10)},FT261204002,"Phi quang cao Meta thang 12",-450000`,
].join('\n');

export function FinanceLedgerPage() {
  const defaultWindow = getDefaultWindow();
  const [fromDate, setFromDate] = useState(defaultWindow.fromDate);
  const [toDate, setToDate] = useState(defaultWindow.toDate);
  const [fxRate, setFxRate] = useState('25450');
  const [fxSource, setFxSource] = useState('owner_manual');
  const [fxDate, setFxDate] = useState(defaultWindow.toDate);

  const [overview, setOverview] = useState<TrueUnitEconomicsSummary | null>(null);
  const [entries, setEntries] = useState<JournalEntryRecord[]>([]);
  const [bankTxs, setBankTxs] = useState<BankTransactionRecord[]>([]);
  const [drafts, setDrafts] = useState<ReconciliationDraftRecord[]>([]);
  const [events, setEvents] = useState<DepartmentEventEnvelope[]>([]);
  const [integrity, setIntegrity] = useState<LedgerIntegrityReport | null>(null);

  const [statusMsg, setStatusMsg] = useState<{ kind: 'info' | 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Manual balanced entry form state
  const [entryDate, setEntryDate] = useState(defaultWindow.toDate);
  const [entryDesc, setEntryDesc] = useState('');
  const [debitAccount, setDebitAccount] = useState<LedgerAccountCode>('cash_bank');
  const [creditAccount, setCreditAccount] = useState<LedgerAccountCode>('revenue_sales');
  const [amountVndInput, setAmountVndInput] = useState('');
  const [department, setDepartment] = useState('finance');
  const [productSku, setProductSku] = useState('');

  // Inline reversal state (avoids browser prompt())
  const [reversingEntryId, setReversingEntryId] = useState<string | null>(null);
  const [reversalReason, setReversalReason] = useState('');

  // Bank statement CSV & reconciliation candidate state (empty by default — never prefilled with fake demo orders!)
  const [bankAccount, setBankAccount] = useState('VCB-MAIN');
  const [csvText, setCsvText] = useState('');
  const [candidateOrderRef, setCandidateOrderRef] = useState('');
  const [candidateAmountInput, setCandidateAmountInput] = useState('');
  const [candidateSku, setCandidateSku] = useState('');
  const hasMountedRef = useRef(false);
  const loadSeqRef = useRef(0);

  const loadAll = useCallback(async () => {
    const api = window.electronAPI?.finance;
    if (!api) return;
    const seq = ++loadSeqRef.current;
    setBusy(true);
    try {
      const parsedFx = parseStrictVndInteger(fxRate);
      const fx =
        parsedFx !== null && parsedFx >= 1_000 && parsedFx <= 1_000_000
          ? { fxRateVndPerUsd: parsedFx, fxRateSource: fxSource.trim() || 'owner_manual', fxRateDate: fxDate }
          : undefined;
      if (fxRate.trim() !== '' && !fx) {
        setStatusMsg({
          kind: 'error',
          text: 'Tỷ giá FX không hợp lệ (cần số nguyên 1.000..1.000.000); đang dùng tỷ giá tham chiếu mặc định từ hệ thống.',
        });
      }
      const [ovRes, listEntries, listBank, listDrafts, listEvents, integ] = await Promise.all([
        api.getOverview({ fromDate, toDate, fx }),
        api.listEntries(50),
        api.listBankTransactions(100),
        api.listReconciliationDrafts(),
        api.listEvents({ limit: 25 }),
        api.verifyIntegrity(),
      ]);
      // Discard out-of-order responses from superseded filter edits!
      if (seq !== loadSeqRef.current) return;
      if (ovRes.ok && ovRes.overview) {
        setOverview(ovRes.overview);
      } else {
        setOverview(null);
        setStatusMsg({ kind: 'error', text: ovRes.error || 'Không tải được tổng quan P&L.' });
      }
      setEntries(Array.isArray(listEntries) ? listEntries : []);
      setBankTxs(Array.isArray(listBank) ? listBank : []);
      setDrafts(Array.isArray(listDrafts) ? listDrafts : []);
      setEvents(Array.isArray(listEvents) ? listEvents : []);
      setIntegrity(integ ?? null);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setOverview(null);
      setIntegrity(null);
      setStatusMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Không tải được dữ liệu sổ quản trị' });
    } finally {
      if (seq === loadSeqRef.current) {
        setBusy(false);
      }
    }
  }, [fromDate, toDate, fxRate, fxSource, fxDate]);

  useEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      void loadAll();
      return;
    }
    const timer = window.setTimeout(() => {
      void loadAll();
    }, 300);
    return () => window.clearTimeout(timer);
  }, [loadAll]);

  async function handlePostManualEntry(e: React.FormEvent) {
    e.preventDefault();
    const api = window.electronAPI?.finance;
    if (!api) return;
    const amountVnd = parseStrictVndInteger(amountVndInput);
    if (amountVnd === null || !Number.isSafeInteger(amountVnd) || amountVnd <= 0) {
      setStatusMsg({ kind: 'error', text: 'Số tiền VND phải là số nguyên dương (không nhận số thập phân hoặc ký tự lạ).' });
      return;
    }
    if (debitAccount === creditAccount) {
      setStatusMsg({ kind: 'error', text: 'Tài khoản Nợ và Tài khoản Có nên khác nhau.' });
      return;
    }
    setBusy(true);
    try {
      const res = await api.postEntry({
        entryDate,
        description: entryDesc.trim(),
        sourceType: 'manual',
        lines: [
          {
            accountCode: debitAccount,
            debitVnd: amountVnd,
            creditVnd: 0,
            department: department.trim() || 'finance',
            productSku: productSku.trim() || null,
            memo: entryDesc.trim(),
          },
          {
            accountCode: creditAccount,
            debitVnd: 0,
            creditVnd: amountVnd,
            department: department.trim() || 'finance',
            productSku: productSku.trim() || null,
            memo: entryDesc.trim(),
          },
        ],
      });
      if (!res.ok) {
        setStatusMsg({ kind: 'error', text: res.error || 'Không ghi được bút toán.' });
      } else {
        setStatusMsg({ kind: 'ok', text: `Đã ghi bút toán kép ${res.entry?.id} (cân bằng ${formatVnd(amountVnd)}).` });
        setEntryDesc('');
        setAmountVndInput('');
        await loadAll();
      }
    } catch (err) {
      setStatusMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Lỗi kết nối khi ghi bút toán.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleReverseConfirm() {
    const api = window.electronAPI?.finance;
    if (!api || !reversingEntryId) return;
    setBusy(true);
    try {
      const res = await api.reverseEntry({
        entryId: reversingEntryId,
        reason: reversalReason.trim(),
      });
      if (!res.ok) {
        setStatusMsg({ kind: 'error', text: res.error || 'Không đảo được bút toán.' });
      } else {
        setStatusMsg({ kind: 'ok', text: `Đã tạo bút toán đảo ${res.entry?.id} (chủ doanh nghiệp đã xác nhận).` });
        setReversingEntryId(null);
        setReversalReason('');
        await loadAll();
      }
    } catch (err) {
      setStatusMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Lỗi kết nối khi đảo bút toán.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleImportCsv() {
    const api = window.electronAPI?.finance;
    if (!api) return;
    setBusy(true);
    try {
      const res = await api.importBankCsv({ bankAccount: bankAccount.trim(), rawCsv: csvText });
      if (!res.ok) {
        setStatusMsg({ kind: 'error', text: res.error || 'Lỗi nhập CSV sao kê.' });
      } else {
        setStatusMsg({
          kind: 'ok',
          text: `Nhập sao kê thành công: ${res.importedCount} giao dịch mới, ${res.duplicateCount} trùng lặp, ${res.skippedRows} dòng bỏ qua (đã lọc PII).`,
        });
        await loadAll();
      }
    } catch (err) {
      setStatusMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Lỗi kết nối khi nhập CSV sao kê.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleProposeReconciliation() {
    const api = window.electronAPI?.finance;
    if (!api) return;
    const expectedAmountVnd = parseStrictVndInteger(candidateAmountInput);
    if (!candidateOrderRef.trim() || expectedAmountVnd === null || !Number.isSafeInteger(expectedAmountVnd) || expectedAmountVnd <= 0) {
      setStatusMsg({ kind: 'error', text: 'Cần mã đơn hàng hợp lệ và số tiền VND nguyên dương.' });
      return;
    }
    setBusy(true);
    try {
      const res = await api.proposeReconciliation([
        {
          orderRef: candidateOrderRef.trim(),
          expectedAmountVnd,
          productSku: candidateSku.trim() || null,
        },
      ]);
      if (!res.ok) {
        setStatusMsg({ kind: 'error', text: res.error || 'Không tạo được bản nháp đối chiếu.' });
      } else {
        setStatusMsg({
          kind: 'ok',
          text: `Đã tạo ${res.drafts?.length ?? 0} bản nháp đối chiếu (chờ Chủ doanh nghiệp xác nhận 1 click).`,
        });
        await loadAll();
      }
    } catch (err) {
      setStatusMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Lỗi kết nối khi tạo bản nháp đối chiếu.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmDraft(draft: ReconciliationDraftRecord, approve: boolean) {
    const api = window.electronAPI?.finance;
    if (!api) return;
    setBusy(true);
    try {
      // Preserve the draft's own matched SKU/COGS (NEVER leak whatever is currently typed in the expected-order form!).
      const res = await api.confirmReconciliation({
        draftId: draft.id,
        approve,
        ...(draft.productSku !== undefined ? { productSku: draft.productSku } : {}),
        ...(draft.cogsVnd !== undefined && draft.cogsVnd !== null ? { cogsVnd: draft.cogsVnd } : {}),
      });
      if (!res.ok) {
        setStatusMsg({ kind: 'error', text: res.error || 'Không xử lý được bản nháp đối chiếu.' });
      } else {
        setStatusMsg({
          kind: 'ok',
          text: approve
            ? `Đã xác nhận khớp sao kê & ghi bút toán ${res.entry?.id} (+ phát sự kiện finance.payment_matched).`
            : 'Đã từ chối bản nháp đối chiếu và trả giao dịch về trạng thái chưa khớp.',
        });
        await loadAll();
      }
    } catch (err) {
      setStatusMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Lỗi kết nối khi xác nhận đối chiếu.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyIntegrity() {
    const api = window.electronAPI?.finance;
    if (!api) return;
    setBusy(true);
    try {
      const rep = await api.verifyIntegrity();
      setIntegrity(rep);
      setStatusMsg({
        kind: rep.ok ? 'ok' : 'error',
        text: rep.ok
          ? `Toàn vẹn chuỗi SHA-256 hợp lệ: ${rep.entryCount} bút toán cân bằng Nợ = Có.`
          : `Cảnh báo toàn vẹn sổ! Lệch cân bằng: ${rep.unbalancedEntryIds.length}, đứt chuỗi băm: ${rep.brokenChainEntryIds.length}.`,
      });
    } catch (err) {
      setIntegrity(null);
      setStatusMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Lỗi kiểm tra toàn vẹn sổ SHA-256.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="fl-page" aria-label="Sổ Quản Trị Dòng Tiền">
      <header className="fl-header">
        <div>
          <div className="fl-header__eyebrow">Phase 4 · One-Person Company OS</div>
          <h1 className="fl-header__title">Sổ Quản Trị Dòng Tiền &amp; Lợi Nhuận Thực</h1>
          <p className="fl-header__subtitle">
            Ghi sổ kép bất biến (Append-Only VND) · Đối chiếu sao kê CSV / VietQR · Hợp nhất chi phí AI Ops (micro-USD → VND) &amp; Quảng cáo.
          </p>
        </div>
        <div className="fl-header__actions">
          <button type="button" className="fl-btn" onClick={() => void handleVerifyIntegrity()} disabled={busy}>
            Kiểm tra chuỗi SHA-256
          </button>
          <button type="button" className="fl-btn fl-btn--primary" onClick={() => void loadAll()} disabled={busy}>
            {busy ? 'Đang tải...' : 'Làm mới số liệu'}
          </button>
        </div>
      </header>

      <section className="fl-compliance-banner" role="note" aria-label="Lưu ý tuân thủ pháp lý">
        <strong>Phạm vi nội bộ:</strong> {MANAGEMENT_LEDGER_COMPLIANCE_NOTICE}
      </section>

      {statusMsg && (
        <div
          className={`fl-status-banner ${
            statusMsg.kind === 'error'
              ? 'fl-status-banner--error'
              : statusMsg.kind === 'ok'
                ? 'fl-status-banner--ok'
                : ''
          }`}
          role={statusMsg.kind === 'error' ? 'alert' : 'status'}
        >
          {statusMsg.text}
        </div>
      )}

      <section className="fl-filters" aria-label="Kỳ báo cáo và nguồn tỷ giá FX">
        <label className="fl-field">
          <span className="fl-field__label">Từ ngày</span>
          <input className="fl-input" type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
        </label>
        <label className="fl-field">
          <span className="fl-field__label">Đến ngày</span>
          <input className="fl-input" type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
        </label>
        <label className="fl-field">
          <span className="fl-field__label">Tỷ giá FX (VND / 1 USD)</span>
          <input className="fl-input" type="number" min={1000} max={1000000} value={fxRate} onChange={(e) => setFxRate(e.target.value)} />
        </label>
        <label className="fl-field">
          <span className="fl-field__label">Nguồn tỷ giá FX</span>
          <input className="fl-input" type="text" value={fxSource} onChange={(e) => setFxSource(e.target.value)} />
        </label>
        <label className="fl-field">
          <span className="fl-field__label">Ngày tỷ giá FX</span>
          <input className="fl-input" type="date" value={fxDate} onChange={(e) => setFxDate(e.target.value)} />
        </label>
      </section>

      <section className="fl-kpi-grid" aria-label="Chỉ số P&L và True Unit Economics">
        <article className="fl-kpi-card">
          <span className="fl-kpi-card__label">Doanh thu thực thu</span>
          <strong className="fl-kpi-card__value">{overview ? formatVnd(overview.deliveredRevenueVnd) : '—'}</strong>
          <span className="fl-kpi-card__meta">
            {!overview
              ? 'Chưa tải được số liệu doanh thu'
              : overview.posSnapshotApplied
                ? 'Nguồn: Snapshot Pancake POS (chỉ đọc)'
                : 'Nguồn: Sổ quản trị nội bộ'}
          </span>
        </article>
        <article className="fl-kpi-card">
          <span className="fl-kpi-card__label">Lợi nhuận gộp (Gross Profit)</span>
          <strong className="fl-kpi-card__value">{overview ? formatVnd(overview.grossProfitVnd) : '—'}</strong>
          <span className="fl-kpi-card__meta">
            {overview
              ? `COGS: ${formatVnd(overview.cogsVnd)} · Biên gộp: ${overview.grossMarginPct.toFixed(1)}%`
              : 'Chưa tải được số liệu giá vốn'}
          </span>
        </article>
        <article className="fl-kpi-card">
          <span className="fl-kpi-card__label">Chi phí Ads &amp; AI Ops</span>
          <strong className="fl-kpi-card__value">
            {overview ? formatVnd(overview.adsSpendVnd + overview.aiOpsSpendVnd) : '—'}
          </strong>
          <span className="fl-kpi-card__meta">
            {overview
              ? `Ads: ${formatVnd(overview.adsSpendVnd)} (CIR ${overview.cirPct.toFixed(1)}%) · AI: ${formatMicroUsd(overview.aiOpsSpendMicroUsd)} (${formatVnd(overview.aiOpsSpendVnd)})`
              : 'Chưa tải được chi phí Ads & AI Ops'}
          </span>
        </article>
        <article className="fl-kpi-card fl-kpi-card--highlight">
          <span className="fl-kpi-card__label">Lợi nhuận ròng (Net Profit)</span>
          <strong className="fl-kpi-card__value">{overview ? formatVnd(overview.netProfitVnd) : '—'}</strong>
          <span className="fl-kpi-card__meta">
            {overview
              ? `Biên ròng: ${overview.netMarginPct.toFixed(1)}% · Tiền mặt/NH: ${formatVnd(overview.cashBankBalanceVnd)}`
              : 'Chưa tải được lợi nhuận ròng'}
          </span>
        </article>
      </section>

      <div className="fl-grid-2">
        <section className="fl-panel" aria-label="Ghi bút toán kép thủ công">
          <div className="fl-panel__header">
            <h2 className="fl-panel__title">Ghi Bút Toán Kép (Append-Only)</h2>
            <span className={`fl-badge ${integrity ? (integrity.ok ? 'fl-badge--ok' : 'fl-badge--danger') : ''}`}>
              {integrity ? (integrity.ok ? `Chuỗi SHA-256 hợp lệ (${integrity.entryCount})` : 'Lệch toàn vẹn sổ') : 'Chưa kiểm tra'}
            </span>
          </div>
          <form onSubmit={(e) => void handlePostManualEntry(e)} className="fl-form-grid">
            <label className="fl-field">
              <span className="fl-field__label">Ngày bút toán</span>
              <input className="fl-input" type="date" value={entryDate} onChange={(e) => setEntryDate(e.target.value)} required />
            </label>
            <label className="fl-field">
              <span className="fl-field__label">Số tiền (VND nguyên)</span>
              <input
                className="fl-input"
                type="text"
                placeholder="1500000"
                value={amountVndInput}
                onChange={(e) => setAmountVndInput(e.target.value)}
                required
              />
            </label>
            <label className="fl-field">
              <span className="fl-field__label">Ghi Nợ (Debit)</span>
              <select className="fl-select" value={debitAccount} onChange={(e) => setDebitAccount(e.target.value as LedgerAccountCode)}>
                {LEDGER_ACCOUNT_CODES.map((code) => (
                  <option key={code} value={code}>
                    {LEDGER_ACCOUNT_LABELS[code]}
                  </option>
                ))}
              </select>
            </label>
            <label className="fl-field">
              <span className="fl-field__label">Ghi Có (Credit)</span>
              <select className="fl-select" value={creditAccount} onChange={(e) => setCreditAccount(e.target.value as LedgerAccountCode)}>
                {LEDGER_ACCOUNT_CODES.map((code) => (
                  <option key={code} value={code}>
                    {LEDGER_ACCOUNT_LABELS[code]}
                  </option>
                ))}
              </select>
            </label>
            <label className="fl-field">
              <span className="fl-field__label">Phòng ban</span>
              <input className="fl-input" type="text" value={department} onChange={(e) => setDepartment(e.target.value)} />
            </label>
            <label className="fl-field">
              <span className="fl-field__label">Mã SKU (tùy chọn)</span>
              <input className="fl-input" type="text" placeholder="GIFT-SET-A" value={productSku} onChange={(e) => setProductSku(e.target.value)} />
            </label>
            <label className="fl-field">
              <span className="fl-field__label">Diễn giải bút toán</span>
              <input
                className="fl-input"
                type="text"
                placeholder="Thu tiền đơn hàng / Chi phí vận hành"
                value={entryDesc}
                onChange={(e) => setEntryDesc(e.target.value)}
                required
              />
            </label>
            <div className="fl-row-actions">
              <button type="submit" className="fl-btn fl-btn--primary" disabled={busy}>
                Ghi bút toán cân bằng
              </button>
            </div>
          </form>
        </section>

        <section className="fl-panel" aria-label="Nhập sao kê CSV và VietQR chỉ đọc">
          <div className="fl-panel__header">
            <h2 className="fl-panel__title">Đối Chiếu Sao Kê CSV / VietQR (Chỉ đọc)</h2>
            <button type="button" className="fl-btn" onClick={() => setCsvText(SAMPLE_VIETQR_CSV)}>
              Nạp mẫu CSV
            </button>
          </div>
          <div className="fl-form-grid">
            <label className="fl-field">
              <span className="fl-field__label">Mã tài khoản ngân hàng</span>
              <input className="fl-input" type="text" value={bankAccount} onChange={(e) => setBankAccount(e.target.value)} />
            </label>
            <div className="fl-field" role="group" aria-labelledby="fl-expected-order-group">
              <span id="fl-expected-order-group" className="fl-field__label">Đơn kỳ vọng đối chiếu (Mã · VND · SKU)</span>
              <div className="fl-row-actions">
                <input
                  className="fl-input"
                  type="text"
                  aria-label="Mã đơn hàng kỳ vọng"
                  value={candidateOrderRef}
                  onChange={(e) => setCandidateOrderRef(e.target.value)}
                  placeholder="DH-1024"
                />
                <input
                  className="fl-input"
                  type="text"
                  aria-label="Số tiền đơn kỳ vọng (VND)"
                  value={candidateAmountInput}
                  onChange={(e) => setCandidateAmountInput(e.target.value)}
                  placeholder="1500000"
                />
                <input
                  className="fl-input"
                  type="text"
                  aria-label="Mã SKU đơn kỳ vọng"
                  value={candidateSku}
                  onChange={(e) => setCandidateSku(e.target.value)}
                  placeholder="SKU"
                />
              </div>
            </div>
          </div>
          <label className="fl-field">
            <span className="fl-field__label">Dán nội dung sao kê CSV (tự động lọc SĐT/Email/CCCD)</span>
            <textarea
              className="fl-textarea"
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              placeholder="Ngay,Ma giao dich,Noi dung,So tien"
            />
          </label>
          <div className="fl-row-actions">
            <button type="button" className="fl-btn fl-btn--primary" onClick={() => void handleImportCsv()} disabled={busy || !csvText.trim()}>
              Nhập sao kê CSV (Lọc PII)
            </button>
            <button type="button" className="fl-btn" onClick={() => void handleProposeReconciliation()} disabled={busy}>
              Tạo bản nháp đối chiếu
            </button>
          </div>
        </section>
      </div>

      <section className="fl-panel" aria-label="Hàng chờ xác nhận đối chiếu sao kê">
        <div className="fl-panel__header">
          <h2 className="fl-panel__title">Hàng Chờ Xác Nhận Đối Chiếu ({drafts.filter((d) => d.status === 'draft').length} chờ duyệt)</h2>
          <span className="fl-badge">Sao kê đã nhập: {bankTxs.length}</span>
        </div>
        {drafts.length === 0 ? (
          <p className="fl-empty">Chưa có bản nháp đối chiếu nào. Nhập sao kê CSV và bấm &quot;Tạo bản nháp đối chiếu&quot;.</p>
        ) : (
          <div className="fl-table-wrap">
            <table className="fl-table">
              <thead>
                <tr>
                  <th>Mã đơn</th>
                  <th>SKU</th>
                  <th>Thực nhận</th>
                  <th>Kỳ vọng</th>
                  <th>Phương pháp</th>
                  <th>Trạng thái</th>
                  <th>Hành động</th>
                </tr>
              </thead>
              <tbody>
                {drafts.map((d) => (
                  <tr key={d.id}>
                    <td>{d.orderRef}</td>
                    <td>{d.productSku ?? '—'}</td>
                    <td>{formatVnd(d.actualAmountVnd)}</td>
                    <td>{formatVnd(d.expectedAmountVnd)}</td>
                    <td>
                      {d.matchMethod} ({Math.round(d.confidence * 100)}%)
                    </td>
                    <td>
                      <span className={`fl-badge ${d.status === 'confirmed' ? 'fl-badge--ok' : d.status === 'draft' ? 'fl-badge--warn' : ''}`}>
                        {d.status}
                      </span>
                    </td>
                    <td>
                      {d.status === 'draft' ? (
                        <div className="fl-row-actions">
                          <button type="button" className="fl-btn fl-btn--success" onClick={() => void handleConfirmDraft(d, true)} disabled={busy}>
                            Xác nhận ghi sổ
                          </button>
                          <button type="button" className="fl-btn fl-btn--danger" onClick={() => void handleConfirmDraft(d, false)} disabled={busy}>
                            Từ chối
                          </button>
                        </div>
                      ) : (
                        <span>{d.journalEntryId ?? '—'}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="fl-panel" aria-label="Sổ nhật ký bút toán bất biến">
        <div className="fl-panel__header">
          <h2 className="fl-panel__title">Sổ Nhật Ký Bút Toán Bất Biến ({entries.length})</h2>
        </div>
        {reversingEntryId && (
          <div className="fl-status-banner">
            <div className="fl-row-actions">
              <label id="fl-reversal-reason-label" htmlFor="fl-reversal-reason-input">
                Lý do đảo bút toán {reversingEntryId}:
              </label>
              <input
                id="fl-reversal-reason-input"
                className="fl-input"
                type="text"
                placeholder="Nhập lý do đảo bút toán..."
                value={reversalReason}
                onChange={(e) => setReversalReason(e.target.value)}
              />
              <button
                type="button"
                className="fl-btn fl-btn--danger"
                onClick={() => void handleReverseConfirm()}
                disabled={busy || !reversalReason.trim()}
              >
                Xác nhận đảo bút toán
              </button>
              <button type="button" className="fl-btn" onClick={() => { setReversingEntryId(null); setReversalReason(''); }}>
                Hủy
              </button>
            </div>
          </div>
        )}
        {entries.length === 0 ? (
          <p className="fl-empty">Chưa có bút toán nào trong sổ quản trị.</p>
        ) : (
          <div className="fl-table-wrap">
            <table className="fl-table">
              <thead>
                <tr>
                  <th>Ngày</th>
                  <th>Diễn giải</th>
                  <th>Nguồn</th>
                  <th>Nợ = Có (VND)</th>
                  <th>Hash SHA-256</th>
                  <th>Điều chỉnh</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr key={entry.id}>
                    <td>{entry.entryDate}</td>
                    <td>{entry.description}</td>
                    <td>
                      <span className="fl-badge">{entry.sourceType}</span>
                    </td>
                    <td>{formatVnd(entry.totalDebitVnd)}</td>
                    <td>
                      <code>{entry.entryDigest.slice(0, 12)}…</code>
                    </td>
                    <td>
                      {entry.sourceType !== 'reversal' ? (
                        <button
                          type="button"
                          className="fl-btn"
                          onClick={() => setReversingEntryId(entry.id)}
                          disabled={busy}
                        >
                          Đảo bút toán
                        </button>
                      ) : (
                        <span className="fl-badge">Đã đảo {entry.reversesEntryId?.slice(0, 10)}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="fl-panel" aria-label="Dòng sự kiện liên phòng ban Zero-PII">
        <div className="fl-panel__header">
          <h2 className="fl-panel__title">Dòng Sự Kiện Liên Phòng Ban (Zero-PII Event Bus)</h2>
          <span className="fl-badge">{events.length} sự kiện gần nhất</span>
        </div>
        {events.length === 0 ? (
          <p className="fl-empty">Chưa ghi nhận sự kiện liên phòng ban nào (CRM, Ads, Finance, Workflow).</p>
        ) : (
          <div className="fl-table-wrap">
            <table className="fl-table">
              <thead>
                <tr>
                  <th>Thời gian</th>
                  <th>Topic</th>
                  <th>Phòng ban</th>
                  <th>Digest</th>
                </tr>
              </thead>
              <tbody>
                {events.map((evt) => (
                  <tr key={evt.id}>
                    <td>{new Date(evt.createdAt).toLocaleString('vi-VN')}</td>
                    <td>
                      <code>{evt.topic}</code>
                    </td>
                    <td>{evt.department}</td>
                    <td>
                      <code>{evt.payloadDigest.slice(0, 12)}…</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </section>
  );
}
