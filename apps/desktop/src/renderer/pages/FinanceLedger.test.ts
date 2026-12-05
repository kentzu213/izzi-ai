import React from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MANAGEMENT_LEDGER_COMPLIANCE_NOTICE } from '../../shared/finance-types';
import { DashboardPage } from './Dashboard';
import { FinanceLedgerPage } from './FinanceLedger';

describe('Phase 4 — FinanceLedgerPage & Founder Command Center UI hygiene & compliance', () => {
  it('renders FinanceLedgerPage landmarks, compliance disclaimer, zero transfer/payment buttons, and zero Socrates persona strings', () => {
    const html = renderToStaticMarkup(React.createElement(FinanceLedgerPage));

    expect(html).toContain('aria-label="Sổ Quản Trị Dòng Tiền"');
    // WCAG 2.1: Page mounts inside AppShell's <main>; must NOT render a nested <main> landmark!
    expect(html).not.toContain('<main');
    expect(html).toContain('aria-label="Mã đơn hàng kỳ vọng"');
    expect(html).toContain('aria-label="Số tiền đơn kỳ vọng (VND)"');
    expect(html).toContain('aria-label="Mã SKU đơn kỳ vọng"');
    expect(html).toContain('Sổ Quản Trị Dòng Tiền');
    expect(html).toContain(MANAGEMENT_LEDGER_COMPLIANCE_NOTICE.replace(/&/g, '&amp;'));
    expect(html).toContain('Ghi Bút Toán Kép (Append-Only)');
    expect(html).toContain('Đối Chiếu Sao Kê CSV / VietQR (Chỉ đọc)');
    expect(html).toContain('Kiểm tra chuỗi SHA-256');
    expect(html).toContain('Dòng Sự Kiện Liên Phòng Ban (Zero-PII Event Bus)');

    // ZERO fake prefilled demo candidate values in expected-order form (G1)
    expect(html).not.toContain('value="DH-1024"');
    expect(html).not.toContain('value="1500000"');
    expect(html).not.toContain('value="GIFT-SET-A"');
    // G1 P2-2 & P2-4: unloaded overview shows em-dash (never fake "0 ₫"), and FX source defaults to owner_manual (never fabricated bank feed)
    expect(html).not.toContain('0 ₫');
    expect(html).not.toContain('value="vietcombank_sell"');
    expect(html).toContain('value="owner_manual"');
    expect(html).toContain('Chưa tải được số liệu doanh thu');

    // ZERO payment / transfer CTA buttons
    expect(html).not.toContain('Chuyển tiền ngay');
    expect(html).not.toContain('Thanh toán tự động');

    // Bundle hygiene: ZERO Socrates prompt strings
    expect(html).not.toContain('Bạn là Socrates');
    expect(html).not.toContain('kiểm chứng bằng cách ĐẶT CÂU HỎI');
  });

  it('renders upgraded DashboardPage as Founder Command Center with CEO KPIs, event bus card, and quick links', () => {
    const html = renderToStaticMarkup(
      React.createElement(DashboardPage, {
        user: { name: 'Founder', plan: 'pro', balance: 42.5, activeKeys: 2 },
        onGoChat: () => undefined,
        onGoWorkflows: () => undefined,
        onGoFinance: () => undefined,
      }),
    );

    expect(html).toContain('aria-label="Founder Command Center"');
    expect(html).toContain('aria-label="Hàng chờ phê duyệt và đối chiếu in_doubt"');
    expect(html).toContain('Tổng Quan Điều Hành CEO');
    expect(html).toContain('Lợi nhuận ròng kỳ này (Net Profit)');
    expect(html).toContain('Chi phí AI Ops &amp; Quảng cáo');
    expect(html).toContain('Hàng chờ duyệt &amp; Cảnh báo');
    expect(html).toContain('Workflow Studio');
    expect(html).toContain('Sổ Quản Trị');
    expect(html).toContain('Sự kiện liên phòng ban (Zero-PII Event Bus)');
    // G1 P1-1 & P2-1 honesty: when snapshot is unloaded/null, NEVER fail open to "Hợp lệ",
    // NEVER claim "Không có yêu cầu phê duyệt", NEVER render fake "0 duyệt" or "$0.0000", and ZERO fake static activity!
    expect(html).toContain('Sổ quản trị SHA-256: Chưa kiểm tra được');
    expect(html).toContain('Chưa tải được dữ liệu hàng chờ');
    expect(html).not.toContain('Sổ quản trị SHA-256: Hợp lệ');
    expect(html).not.toContain('Không có yêu cầu phê duyệt workflow');
    expect(html).not.toContain('0 duyệt');
    expect(html).not.toContain('$0.0000');
    expect(html).not.toContain('Marketplace data đã được đồng bộ');
    expect(html).not.toContain('5 phút trước');
    expect(html).not.toContain('Bạn là Socrates');
  });

  it('uses CSS custom properties & responsive breakpoints with zero inline hex/rgb literals in TSX', () => {
    const flCss = readFileSync(fileURLToPath(new URL('../styles/finance-ledger.css', import.meta.url)), 'utf8');
    const fccCss = readFileSync(fileURLToPath(new URL('../styles/founder-command-center.css', import.meta.url)), 'utf8');
    expect(flCss).toContain('@media (max-width: 1023px)');
    expect(flCss).toContain('var(--');
    expect(fccCss).toContain('@media (max-width: 1023px)');
    expect(fccCss).toContain('var(--');

    const flTsx = readFileSync(fileURLToPath(new URL('./FinanceLedger.tsx', import.meta.url)), 'utf8');
    const wfTsx = readFileSync(fileURLToPath(new URL('./WorkflowStudio.tsx', import.meta.url)), 'utf8');
    const dashTsx = readFileSync(fileURLToPath(new URL('./Dashboard.tsx', import.meta.url)), 'utf8');
    expect(flTsx).not.toMatch(/style=\{\{[^}]*(#[0-9a-fA-F]{3,8}|rgba?\()/);
    expect(dashTsx).not.toMatch(/style=\{\{[^}]*(#[0-9a-fA-F]{3,8}|rgba?\()/);
    // G1 FinanceLedger: handleConfirmDraft preserves draft.productSku (never leaks candidateSku from form!) & debounces loadAll
    const confirmFnStart = flTsx.indexOf('async function handleConfirmDraft(');
    const confirmFnEnd = flTsx.indexOf('async function handleVerifyIntegrity(');
    expect(confirmFnStart).toBeGreaterThan(-1);
    expect(confirmFnEnd).toBeGreaterThan(confirmFnStart);
    const confirmFnBody = flTsx.slice(confirmFnStart, confirmFnEnd);
    expect(confirmFnBody).toContain('draft.productSku');
    expect(confirmFnBody).not.toContain('candidateSku');
    expect(flTsx).toContain('<th>SKU</th>');
    expect(flTsx).toContain('window.setTimeout');
    expect(flTsx).toContain('window.clearTimeout');
    // WCAG 2.1 landmark & accessible-name invariants across FinanceLedger & WorkflowStudio:
    expect(wfTsx).not.toContain('<main');
    expect(flTsx).toContain('role="group"');
    expect(flTsx).toContain('aria-labelledby="fl-expected-order-group"');
    expect(flTsx).toContain('id="fl-expected-order-group"');
    expect(flTsx).toContain('htmlFor="fl-reversal-reason-input"');
    expect(flTsx).toContain('id="fl-reversal-reason-input"');
    expect(flTsx).toContain('id="fl-reversal-reason-label"');
    expect(flTsx).toContain('Lý do đảo bút toán {reversingEntryId}:');
    // R7f P3-B: Slice the entire <input ... /> element so arrow `>` inside onChange cannot truncate the check.
    const revInputIdx = flTsx.indexOf('id="fl-reversal-reason-input"');
    expect(revInputIdx).toBeGreaterThan(-1);
    const revInputEl = flTsx.slice(flTsx.lastIndexOf('<input', revInputIdx), flTsx.indexOf('/>', revInputIdx));
    expect(revInputEl).not.toContain('aria-label');
  });
});
