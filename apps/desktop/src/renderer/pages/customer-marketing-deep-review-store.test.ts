import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomerMarketingDeepReviewResult } from '../../shared/customer-marketing-deep-review';
import {
  readDeepReviewEntry,
  runDeepReviewQuestion,
  setDeepReviewIdentity,
} from './customer-marketing-deep-review-store';

const ANSWER: CustomerMarketingDeepReviewResult = {
  ok: true,
  answer: 'PHÁN QUYẾT: CẦN THÊM THÔNG TIN.',
  creditsCharged: 4,
  creditsInternal: false,
};

function pendingApi() {
  let finish!: (value: CustomerMarketingDeepReviewResult) => void;
  const api = {
    deepReview: vi.fn(() => new Promise<CustomerMarketingDeepReviewResult>((resolve) => { finish = resolve; })),
  };
  return { api, finish: (value: CustomerMarketingDeepReviewResult) => finish(value) };
}

describe('Deep Review request store', () => {
  beforeEach(() => {
    setDeepReviewIdentity(null);
    setDeepReviewIdentity('user-a');
  });

  it('keeps an answer that arrives after the panel closed, for that workspace only', async () => {
    const { api, finish } = pendingApi();

    const pending = runDeepReviewQuestion('ws-1', 'Câu hỏi', api);
    expect(readDeepReviewEntry('ws-1')).toMatchObject({ busy: true });
    finish(ANSWER);
    await pending;

    expect(readDeepReviewEntry('ws-1')).toMatchObject({ busy: false, answer: { creditsCharged: 4 } });
    expect(readDeepReviewEntry('ws-2')).toEqual({ busy: false, answer: null, message: '' });
  });

  it('does not send a second question while one is pending for the workspace', async () => {
    const { api, finish } = pendingApi();

    const first = runDeepReviewQuestion('ws-1', 'Một', api);
    await runDeepReviewQuestion('ws-1', 'Hai', api);
    finish(ANSWER);
    await first;

    expect(api.deepReview).toHaveBeenCalledTimes(1);
    expect(api.deepReview).toHaveBeenCalledWith({ question: 'Một' });
  });

  it.each([
    ['a failed result', async () => ({ ok: false, reason: 'not_found', error: 'Deep Review chưa được mở.' }) as CustomerMarketingDeepReviewResult, 'Deep Review chưa được mở.'],
    ['a rejected bridge call', async () => { throw new Error('ipc'); }, 'Không thể gửi câu hỏi Deep Review lúc này.'],
  ])('shows the message for %s', async (_case, impl, message) => {
    await runDeepReviewQuestion('ws-1', 'Câu hỏi', { deepReview: vi.fn(impl) });

    expect(readDeepReviewEntry('ws-1')).toMatchObject({ busy: false, answer: null, message });
  });

  it('does not show one account the answers of another on the same workspace', async () => {
    await runDeepReviewQuestion('ws-1', 'Câu hỏi', { deepReview: vi.fn(async () => ANSWER) });

    setDeepReviewIdentity('user-b');
    expect(readDeepReviewEntry('ws-1')).toEqual({ busy: false, answer: null, message: '' });

    setDeepReviewIdentity('user-a');
    expect(readDeepReviewEntry('ws-1')).toEqual({ busy: false, answer: null, message: '' });
  });

  it('clears every answer on sign-out and sends nothing while signed out', async () => {
    await runDeepReviewQuestion('ws-1', 'Câu hỏi', { deepReview: vi.fn(async () => ANSWER) });

    setDeepReviewIdentity(null);
    const api = { deepReview: vi.fn(async () => ANSWER) };
    await runDeepReviewQuestion('ws-1', 'Câu hỏi', api);

    expect(readDeepReviewEntry('ws-1')).toEqual({ busy: false, answer: null, message: '' });
    expect(api.deepReview).not.toHaveBeenCalled();
  });

  it('drops an answer that arrives after the account changed', async () => {
    const { api, finish } = pendingApi();
    const pending = runDeepReviewQuestion('ws-1', 'Câu hỏi', api);

    setDeepReviewIdentity('user-b');
    finish(ANSWER);
    await pending;

    expect(readDeepReviewEntry('ws-1')).toEqual({ busy: false, answer: null, message: '' });
    setDeepReviewIdentity('user-a');
    expect(readDeepReviewEntry('ws-1')).toEqual({ busy: false, answer: null, message: '' });
  });

  it('is bound to the signed-in account in both shells', () => {
    const app = readFileSync(fileURLToPath(new URL('../App.tsx', import.meta.url)), 'utf8');
    const effect = app.slice(app.indexOf('setGatewayIdentity(currentUserId)') - 200, app.indexOf('setGatewayIdentity(currentUserId)') + 200);

    expect(effect).toContain('setDeepReviewIdentity(currentUserId);');
    expect(effect).not.toContain('isShellV2');
  });
});
