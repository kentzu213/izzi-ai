/**
 * Deep Review request state, kept outside the panel so a paid answer that arrives after the
 * panel closed (navigation, snapshot refresh) is shown when it opens again.
 *
 * RAM only and scoped to the signed-in account: entries are keyed by user and workspace, an
 * account switch or sign-out clears them all, and an answer that arrives for an account that
 * is no longer signed in is dropped. App binds the account with setDeepReviewIdentity.
 */
import type {
  CustomerMarketingDeepReviewAnswer,
  CustomerMarketingDeepReviewInput,
  CustomerMarketingDeepReviewResult,
} from '../../shared/customer-marketing-deep-review';

export interface DeepReviewEntry {
  busy: boolean;
  answer: CustomerMarketingDeepReviewAnswer | null;
  message: string;
}

interface DeepReviewBridge {
  deepReview: (input: CustomerMarketingDeepReviewInput) => Promise<CustomerMarketingDeepReviewResult>;
}

const IDLE_ENTRY: DeepReviewEntry = { busy: false, answer: null, message: '' };
const entries = new Map<string, DeepReviewEntry>();
const listeners = new Set<() => void>();
let identity: string | null = null;

function notify(): void {
  listeners.forEach((listener) => listener());
}

function entryKey(scopeKey: string): string | null {
  return identity ? `${identity}\u0000${scopeKey}` : null;
}

/** Account switch or sign-out (`null`): drops every answer kept for the previous account. */
export function setDeepReviewIdentity(userId: unknown): void {
  const next = typeof userId === 'string' && userId ? userId : null;
  if (next === identity) return;
  identity = next;
  entries.clear();
  notify();
}

export function subscribeDeepReview(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readDeepReviewEntry(scopeKey: string): DeepReviewEntry {
  const key = entryKey(scopeKey);
  return (key && entries.get(key)) || IDLE_ENTRY;
}

/** Sends one question for the workspace; ignored while signed out or while one is pending. */
export async function runDeepReviewQuestion(
  scopeKey: string,
  question: string,
  api: DeepReviewBridge,
): Promise<void> {
  const key = entryKey(scopeKey);
  if (!key || entries.get(key)?.busy) return;
  const write = (entry: DeepReviewEntry) => {
    // The account changed while the request ran: its answer belongs to nobody signed in now.
    if (entryKey(scopeKey) !== key) return;
    entries.set(key, entry);
    notify();
  };
  write({ busy: true, answer: null, message: '' });
  try {
    const next = await api.deepReview({ question });
    write(next.ok
      ? { busy: false, answer: next, message: '' }
      : { busy: false, answer: null, message: next.error });
  } catch {
    write({ busy: false, answer: null, message: 'Không thể gửi câu hỏi Deep Review lúc này.' });
  }
}
