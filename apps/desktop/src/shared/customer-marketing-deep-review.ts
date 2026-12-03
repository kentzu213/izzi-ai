/**
 * Server-side Deep Review: the desktop sends only the customer's question. The agent, its
 * prompt and the model run on izzi servers (POST /api/marketing/workspaces/:id/deep-review);
 * the main process adds the workspace id and a fresh single-use request id.
 */

export const CUSTOMER_MARKETING_DEEP_REVIEW_QUESTION_MAX = 8_000;

export interface CustomerMarketingDeepReviewInput {
  question: string;
}

export interface CustomerMarketingDeepReviewAnswer {
  ok: true;
  answer: string;
  creditsCharged: number;
  /** True when the workspace's billing account is internal and nothing was charged. */
  creditsInternal: boolean;
}

export type CustomerMarketingDeepReviewFailureReason =
  | 'local'
  | 'bad_request'
  | 'auth_required'
  | 'forbidden'
  | 'not_found'
  | 'insufficient_credits'
  | 'duplicate_request'
  | 'rate_limited'
  | 'answer_withheld'
  | 'agent_unavailable'
  | 'billing_unavailable'
  | 'busy'
  | 'unavailable';

export interface CustomerMarketingDeepReviewFailure {
  ok: false;
  reason: CustomerMarketingDeepReviewFailureReason;
  error: string;
  requiredCredits?: number;
  availableCredits?: number;
  /** The request may have been answered and charged; it must not be resent automatically. */
  outcomeUnknown?: true;
}

export type CustomerMarketingDeepReviewResult =
  | CustomerMarketingDeepReviewAnswer
  | CustomerMarketingDeepReviewFailure;

// Pasted text can carry control characters: vertical tab and form feed become line breaks,
// the rest (except tab, line feed and carriage return) are dropped instead of failing the send.
const PAGE_BREAK_PATTERN = /[\u000b\u000c]/g;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g;

/** Normalized question, or null when no question is left or it is over the backend limit. */
export function normalizeCustomerMarketingDeepReviewQuestion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const question = value.replace(PAGE_BREAK_PATTERN, '\n').replace(CONTROL_CHARACTER_PATTERN, '').trim();
  return question.length >= 1 && question.length <= CUSTOMER_MARKETING_DEEP_REVIEW_QUESTION_MAX
    ? question
    : null;
}

export function parseCustomerMarketingDeepReviewInput(
  value: unknown,
): CustomerMarketingDeepReviewInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'question') return null;
  const question = normalizeCustomerMarketingDeepReviewQuestion((value as { question: unknown }).question);
  return question === null ? null : { question };
}
