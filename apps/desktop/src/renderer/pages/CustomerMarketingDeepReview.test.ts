import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CustomerCapability } from '../../shared/customer-marketing-types';
import type { CustomerMarketingDeepReviewResult } from '../../shared/customer-marketing-deep-review';
import {
  DeepReviewAnswerView,
  DeepReviewPanel,
  deepReviewCreditsLabel,
  resolveDeepReviewGate,
} from './CustomerMarketingDeepReview';
import { runDeepReviewQuestion, setDeepReviewIdentity } from './customer-marketing-deep-review-store';

const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

function deepReview(overrides: Partial<CustomerCapability> = {}): CustomerCapability {
  return {
    id: 'deep-review',
    name: 'Deep Review',
    description: 'Đặt câu hỏi gốc và chấm bằng chứng trước khi quyết định.',
    category: 'research',
    role: 'Socrates',
    source: 'core',
    status: 'available',
    automationModes: ['copilot'],
    requiredIntegrations: [],
    minimumPlan: 'free',
    permission: 'execute',
    stability: 'preview',
    creditEstimate: { minimum: 0, maximum: 0, unit: 'credits_per_run' },
    inputs: ['decision', 'evidence'],
    outputs: ['verdict', 'open_questions'],
    ...overrides,
  };
}

const OWNER = { plan: 'free', role: 'owner' } as const;
const ANSWER: CustomerMarketingDeepReviewResult = {
  ok: true,
  answer: 'PHÁN QUYẾT: CẦN THÊM THÔNG TIN.',
  creditsCharged: 4,
  creditsInternal: false,
};

describe('Deep Review gate', () => {
  it('is hidden when the workspace catalog does not list deep-review', () => {
    expect(resolveDeepReviewGate([], OWNER)).toEqual({ ready: false });
  });

  it('is shown when the catalog lists it and the role may run it', () => {
    expect(resolveDeepReviewGate([deepReview()], OWNER)).toEqual({ ready: true });
  });

  it.each([
    ['a role without execute permission', [deepReview()], { plan: 'free', role: 'viewer' } as const],
    ['a plan below the minimum', [deepReview({ minimumPlan: 'pro' })], OWNER],
    ['an extension entry with the same id', [deepReview({ source: 'extension', extensionId: 'deep-review' })], OWNER],
  ])('is hidden for %s', (_case, capabilities, workspace) => {
    expect(resolveDeepReviewGate(capabilities, workspace)).toEqual({ ready: false });
  });
});

describe('Deep Review panel', () => {
  it('asks for a question and states how credits work before anything is sent', () => {
    const html = renderToStaticMarkup(createElement(DeepReviewPanel, { scopeKey: 'scope-empty' }));

    expect(html).toContain('Câu hỏi cần thẩm định');
    expect(html).toContain('maxLength="8000"');
    expect(html).toContain('Gửi câu hỏi');
    expect(html).toContain('credit');
  });

  it('shows and announces a stored answer when the panel opens again', async () => {
    setDeepReviewIdentity('user-panel');
    await runDeepReviewQuestion('scope-reopen', 'Câu hỏi', { deepReview: vi.fn(async () => ANSWER) });

    const html = renderToStaticMarkup(createElement(DeepReviewPanel, { scopeKey: 'scope-reopen' }));

    expect(html).toContain('PHÁN QUYẾT: CẦN THÊM THÔNG TIN.');
    expect(html).toContain('Đã có câu trả lời. Đã dùng 4 credit');
  });

  it('shows the answer as plain text with the credits used', () => {
    const html = renderToStaticMarkup(createElement(DeepReviewAnswerView, {
      answer: '<script>alert(1)</script>\nPHÁN QUYẾT: ĐẠT',
      creditsCharged: 4,
      creditsInternal: false,
    }));

    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('PHÁN QUYẾT: ĐẠT');
    expect(html).toContain('Đã dùng 4 credit');
  });

  it.each([
    [4, false, 'Đã dùng 4 credit'],
    [0.25, false, 'Đã dùng 0,25 credit'],
    [0, false, 'Không tính credit'],
    [7, true, 'Không tính credit (tài khoản nội bộ)'],
  ])('labels %s credits (internal %s) as %s', (charged, internal, label) => {
    expect(deepReviewCreditsLabel(charged, internal)).toBe(label);
  });
});

describe('Deep Review wiring', () => {
  const preload = source('../../main/preload.ts');
  const rendererTypes = source('../types/global.d.ts');
  const ipc = source('../../main/customer-marketing/customer-marketing-ipc.ts');
  const room = source('./CustomerMarketingRoom.tsx');
  const panel = source('./CustomerMarketingDeepReview.tsx');
  const store = source('./customer-marketing-deep-review-store.ts');

  it('exposes one question-only bridge across preload, types and IPC', () => {
    expect(preload).toContain("ipcRenderer.invoke('customerMarketing:deepReview', input)");
    expect(preload.match(/customerMarketing:deepReview/g)).toHaveLength(1);
    expect(rendererTypes).toContain('deepReview: (');
    expect(rendererTypes).toContain('CustomerMarketingDeepReviewResult');
    const handler = ipc.slice(ipc.indexOf("ipcMain.handle('customerMarketing:deepReview'"));
    const body = handler.slice(0, handler.indexOf('});'));
    expect(body.indexOf('trusted(event)')).toBeGreaterThan(-1);
    expect(body.indexOf('trusted(event)')).toBeLessThan(body.indexOf('parseCustomerMarketingDeepReviewInput(payload)'));
    expect(body).toContain('Payload Deep Review không hợp lệ');
  });

  it('shows the panel in the default shell only behind the catalog gate', () => {
    expect(room).toContain('const deepReviewGate = resolveDeepReviewGate(snapshot.capabilities, snapshot.workspace);');
    expect(room).toContain('{deepReviewGate.ready && <DeepReviewPanel scopeKey={snapshot.workspace.id} />}');
  });

  it('carries no prompt, skill or agent text and sends only the question', () => {
    expect(store).toContain('api.deepReview({ question })');
    for (const forbidden of ['Bạn là', 'systemPrompt', 'SOUL', 'SKILL', 'socratic', 'Socrates', 'requestId', 'workspaceId']) {
      expect(panel).not.toContain(forbidden);
      expect(store).not.toContain(forbidden);
    }
  });

  it('does not promise an answer within a minute', () => {
    expect(panel).not.toContain('tới 1 phút');
  });
});
