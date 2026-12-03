import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_MARKETING_DEEP_REVIEW_QUESTION_MAX,
  parseCustomerMarketingDeepReviewInput,
} from './customer-marketing-deep-review';

describe('parseCustomerMarketingDeepReviewInput', () => {
  it('accepts only a question and trims it', () => {
    expect(parseCustomerMarketingDeepReviewInput({ question: '  Có nên tăng giá gói Pro?\n' }))
      .toEqual({ question: 'Có nên tăng giá gói Pro?' });
  });

  it('keeps line breaks and tabs inside the question', () => {
    expect(parseCustomerMarketingDeepReviewInput({ question: 'Bối cảnh:\n\t- A\n\t- B' }))
      .toEqual({ question: 'Bối cảnh:\n\t- A\n\t- B' });
  });

  it('turns form feeds and vertical tabs into line breaks and drops other control characters', () => {
    expect(parseCustomerMarketingDeepReviewInput({ question: 'Một\u000bHai\u000cBa\u0000\u0085 bốn' }))
      .toEqual({ question: 'Một\nHai\nBa bốn' });
  });

  it('accepts a question at the backend limit', () => {
    const question = 'a'.repeat(CUSTOMER_MARKETING_DEEP_REVIEW_QUESTION_MAX);
    expect(parseCustomerMarketingDeepReviewInput({ question })).toEqual({ question });
  });

  it.each([
    ['empty question', { question: '   ' }],
    ['too long', { question: 'a'.repeat(CUSTOMER_MARKETING_DEEP_REVIEW_QUESTION_MAX + 1) }],
    ['non-string question', { question: 42 }],
    ['only control characters', { question: '\u0000\u0001' }],
    ['renderer request id', { question: 'q', requestId: '11111111-1111-4111-8111-111111111111' }],
    ['renderer workspace id', { question: 'q', workspaceId: '11111111-1111-4111-8111-111111111111' }],
    ['renderer prompt', { question: 'q', systemPrompt: 'Bạn là ...' }],
    ['renderer mode', { question: 'q', mode: 'M4' }],
    ['array', ['q']],
    ['string', 'q'],
    ['null', null],
  ])('rejects %s', (_case, value) => {
    expect(parseCustomerMarketingDeepReviewInput(value)).toBeNull();
  });
});
