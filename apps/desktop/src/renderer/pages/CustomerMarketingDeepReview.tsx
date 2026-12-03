/**
 * Deep Review: the customer asks one question, izzi's servers run the review and return the
 * answer and the credits used. No prompt or agent text lives in the app; main adds the ids.
 */
import { useId, useState, useSyncExternalStore, type FormEvent } from 'react';
import type { CustomerCapability, CustomerRole } from '../../shared/customer-marketing-types';
import {
  CUSTOMER_MARKETING_DEEP_REVIEW_QUESTION_MAX,
  type CustomerMarketingDeepReviewAnswer,
  type CustomerMarketingDeepReviewInput,
  type CustomerMarketingDeepReviewResult,
} from '../../shared/customer-marketing-deep-review';
import { resolveCustomerCapabilitySurface } from './customer-capability-actions';

const DEEP_REVIEW_ID = 'deep-review';

export interface DeepReviewGate {
  ready: boolean;
}

/** Shown only when the backend catalog lists deep-review and this role and plan may run it. */
export function resolveDeepReviewGate(
  capabilities: readonly CustomerCapability[],
  workspace: { plan: string; role: CustomerRole },
): DeepReviewGate {
  const capability = capabilities.find((item) => item.id === DEEP_REVIEW_ID);
  if (!capability) return { ready: false };
  const surface = resolveCustomerCapabilitySurface(capability, workspace);
  return {
    ready: surface.state === 'surface_ready'
      && surface.action?.capabilityId === DEEP_REVIEW_ID,
  };
}

const CREDIT_FORMAT = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });

export function deepReviewCreditsLabel(creditsCharged: number, creditsInternal: boolean): string {
  if (creditsInternal) return 'Không tính credit (tài khoản nội bộ)';
  if (creditsCharged <= 0) return 'Không tính credit';
  return `Đã dùng ${CREDIT_FORMAT.format(creditsCharged)} credit`;
}

/**
 * Request state per workspace, kept outside the panel: a paid answer that arrives after the
 * panel closed (navigation, snapshot refresh) is still shown when it opens again.
 */
export interface DeepReviewEntry {
  busy: boolean;
  answer: CustomerMarketingDeepReviewAnswer | null;
  message: string;
}

const IDLE_ENTRY: DeepReviewEntry = { busy: false, answer: null, message: '' };
const entries = new Map<string, DeepReviewEntry>();
const listeners = new Set<() => void>();

function setEntry(scopeKey: string, entry: DeepReviewEntry): void {
  entries.set(scopeKey, entry);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function readDeepReviewEntry(scopeKey: string): DeepReviewEntry {
  return entries.get(scopeKey) ?? IDLE_ENTRY;
}

interface DeepReviewBridge {
  deepReview: (input: CustomerMarketingDeepReviewInput) => Promise<CustomerMarketingDeepReviewResult>;
}

/** Sends one question for the workspace; ignored while one is pending (main also refuses). */
export async function runDeepReviewQuestion(
  scopeKey: string,
  question: string,
  api: DeepReviewBridge,
): Promise<void> {
  if (readDeepReviewEntry(scopeKey).busy) return;
  setEntry(scopeKey, { busy: true, answer: null, message: '' });
  try {
    const next = await api.deepReview({ question });
    setEntry(scopeKey, next.ok
      ? { busy: false, answer: next, message: '' }
      : { busy: false, answer: null, message: next.error });
  } catch {
    setEntry(scopeKey, { busy: false, answer: null, message: 'Không thể gửi câu hỏi Deep Review lúc này.' });
  }
}

export function DeepReviewAnswerView({
  answer,
  creditsCharged,
  creditsInternal,
}: Omit<CustomerMarketingDeepReviewAnswer, 'ok'>) {
  return (
    <section className="cmr-panel cmr-workbench-panel" aria-label="Câu trả lời Deep Review">
      <div className="cmr-section-heading">
        <div>
          <span className="cmr-eyebrow">Kết quả</span>
          <h3>Câu trả lời</h3>
        </div>
        <span className="cmr-workbench-note">{deepReviewCreditsLabel(creditsCharged, creditsInternal)}</span>
      </div>
      <p className="cmr-deep-review__answer">{answer}</p>
    </section>
  );
}

export function DeepReviewPanel({ scopeKey }: { scopeKey: string }) {
  const [question, setQuestion] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  const entry = useSyncExternalStore(
    subscribe,
    () => readDeepReviewEntry(scopeKey),
    () => readDeepReviewEntry(scopeKey),
  );
  const questionId = useId();
  const { busy, answer } = entry;
  const message = unavailable ? 'Deep Review chưa sẵn sàng trong phiên này.' : entry.message;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = question.trim();
    if (busy || !text) return;
    const api = window.electronAPI?.customerMarketing;
    if (!api?.deepReview) {
      setUnavailable(true);
      return;
    }
    setUnavailable(false);
    void runDeepReviewQuestion(scopeKey, text, api);
  };

  return (
    <div className="cmr-view-stack">
      <form className="cmr-panel cmr-workbench-panel" onSubmit={submit}>
        <div className="cmr-section-heading">
          <div>
            <span className="cmr-eyebrow">Deep Review</span>
            <h3>Thẩm định một quyết định</h3>
          </div>
        </div>
        <label className="cmr-field" htmlFor={questionId}>
          <span className="cmr-field__label">Câu hỏi cần thẩm định</span>
          <textarea
            id={questionId}
            value={question}
            maxLength={CUSTOMER_MARKETING_DEEP_REVIEW_QUESTION_MAX}
            placeholder="Ví dụ: Có nên tăng giá gói Pro thêm 20% trong quý tới? Bối cảnh và số liệu hiện có…"
            disabled={busy}
            onChange={(event) => setQuestion(event.currentTarget.value)}
          />
        </label>
        <div className="cmr-workbench-form__footer">
          <span className="cmr-workbench-note">
            Câu hỏi được xử lý trên máy chủ izzi và tính credit theo mức xử lý thực tế. Mỗi lần bấm gửi là một yêu cầu mới.
          </span>
          <button type="submit" className="cmr-button cmr-button--primary" disabled={busy || !question.trim()}>
            {busy ? 'Đang thẩm định… (có thể mất 1–2 phút, đừng gửi lại)' : 'Gửi câu hỏi'}
          </button>
        </div>
      </form>
      <div role="status" aria-live="polite" aria-atomic="true" aria-busy={busy}>
        {!busy && message && <p className="cmr-pagespeed-error">{message}</p>}
        {!busy && answer && (
          <p className="cmr-pagespeed-success">
            {`Đã có câu trả lời. ${deepReviewCreditsLabel(answer.creditsCharged, answer.creditsInternal)}`}
          </p>
        )}
      </div>
      {answer && (
        <DeepReviewAnswerView
          answer={answer.answer}
          creditsCharged={answer.creditsCharged}
          creditsInternal={answer.creditsInternal}
        />
      )}
    </div>
  );
}
