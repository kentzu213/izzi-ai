import { afterEach, describe, expect, it, vi } from 'vitest';
import { CustomerMarketingWorkspaceClient } from './customer-marketing-workspace-client';

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '6f2c1d3e-8a4b-4c5d-9e6f-0a1b2c3d4e5f';
const QUESTION = 'Có nên tăng giá gói Pro thêm 20%?';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function answerBody(overrides: Record<string, unknown> = {}) {
  return {
    answer: 'PHÁN QUYẾT: CẦN THÊM THÔNG TIN.',
    mode: 'M1',
    agent: { id: 'socrates', version: '1.0.0' },
    credits: { charged: 4, internal: false },
    ...overrides,
  };
}

function client(fetchImpl: typeof fetch, options: { deepReviewTimeoutMs?: number; token?: string | null } = {}) {
  return new CustomerMarketingWorkspaceClient(
    { getAccessToken: vi.fn(async () => (options.token === undefined ? 'test-token' : options.token)) },
    {
      baseUrl: 'https://api.example.test',
      enabled: true,
      fetchImpl,
      ...(options.deepReviewTimeoutMs !== undefined ? { deepReviewTimeoutMs: options.deepReviewTimeoutMs } : {}),
    },
  );
}

const input = { workspaceId: WORKSPACE_ID, requestId: REQUEST_ID, question: QUESTION };

describe('CustomerMarketingWorkspaceClient.deepReview', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends only the question and the request id to the workspace deep-review route', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(answerBody()));

    await expect(client(fetchImpl).deepReview(input)).resolves.toEqual({
      ok: true,
      answer: 'PHÁN QUYẾT: CẦN THÊM THÔNG TIN.',
      creditsCharged: 4,
      creditsInternal: false,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/deep-review`);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    expect(JSON.parse(String(init?.body))).toEqual({ requestId: REQUEST_ID, question: QUESTION });
    expect(Object.keys(init?.headers as Record<string, string>).sort())
      .toEqual(['Authorization', 'Content-Type']);
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer test-token');
  });

  it('ignores answer metadata it does not use and never returns agent or prompt details', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(answerBody({ trace: 'x' })));

    const result = await client(fetchImpl).deepReview(input);

    expect(Object.keys(result).sort()).toEqual(['answer', 'creditsCharged', 'creditsInternal', 'ok']);
  });

  it.each([
    ['bad workspace id', { ...input, workspaceId: 'workspace-a' }],
    ['bad request id', { ...input, requestId: 'not-a-uuid' }],
    ['empty question', { ...input, question: '  ' }],
    ['question over the backend limit', { ...input, question: 'a'.repeat(8_001) }],
  ])('rejects %s before sending anything', async (_case, badInput) => {
    const fetchImpl = vi.fn<typeof fetch>();

    await expect(client(fetchImpl).deepReview(badInput)).resolves.toEqual({ ok: false, reason: 'bad_request' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('stays local when the marketing bridge is disabled', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const disabled = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: false, fetchImpl },
    );

    await expect(disabled.deepReview(input)).resolves.toEqual({ ok: false, reason: 'local' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('asks for sign-in without a token and sends nothing', async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    await expect(client(fetchImpl, { token: null }).deepReview(input))
      .resolves.toEqual({ ok: false, reason: 'auth_required' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [400, { code: 'bad_request' }, { ok: false, reason: 'bad_request' }],
    [401, { code: 'unauthorized' }, { ok: false, reason: 'auth_required' }],
    [403, { code: 'forbidden' }, { ok: false, reason: 'forbidden' }],
    [404, { code: 'not_found' }, { ok: false, reason: 'not_found' }],
    [409, { code: 'duplicate_request' }, { ok: false, reason: 'duplicate_request' }],
    [429, { code: 'rate_limited' }, { ok: false, reason: 'rate_limited' }],
    [502, { code: 'answer_withheld' }, { ok: false, reason: 'answer_withheld' }],
    [503, { code: 'agent_unavailable' }, { ok: false, reason: 'agent_unavailable' }],
    // The backend sends this same response before any hold (quote, FX, owner lookup) and after a
    // failed charge post, so it is reported neutrally rather than as "may have been charged".
    [503, { code: 'billing_unavailable' }, { ok: false, reason: 'billing_unavailable' }],
  ])('maps HTTP %i %o without retrying or leaking the server message', async (status, error, expected) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ error: { ...error, message: 'internal detail must not reach the renderer' } }, status),
    );

    const result = await client(fetchImpl).deepReview(input);

    expect(result).toEqual(expected);
    expect(JSON.stringify(result)).not.toContain('internal detail');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reports the credits needed when the workspace cannot pay', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      error: { code: 'insufficient_credits', message: 'Not enough credits', requiredCredits: 12, availableCredits: 3 },
    }, 402));

    await expect(client(fetchImpl).deepReview(input)).resolves.toEqual({
      ok: false,
      reason: 'insufficient_credits',
      requiredCredits: 12,
      availableCredits: 3,
    });
  });

  it('drops credit details that are not finite non-negative numbers', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      error: { code: 'insufficient_credits', requiredCredits: '12', availableCredits: -1 },
    }, 402));

    await expect(client(fetchImpl).deepReview(input)).resolves.toEqual({
      ok: false,
      reason: 'insufficient_credits',
    });
  });

  it.each([
    ['transport loss', () => vi.fn<typeof fetch>().mockRejectedValue(new Error('socket hang up'))],
    ['an internal server error', () => vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: { code: 'internal_error' } }, 500))],
    ['a proxy error page', () => vi.fn<typeof fetch>().mockResolvedValue(new Response('<html>Bad gateway</html>', { status: 502 }))],
    ['an unreadable success body', () => vi.fn<typeof fetch>().mockResolvedValue(new Response('not json', { status: 200 }))],
    ['a success body without an answer', () => vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(answerBody({ answer: '' })))],
    ['a success body with bad credits', () => vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(answerBody({ credits: { charged: -1, internal: false } })))],
  ])('marks %s as an unknown outcome and never retries', async (_case, makeFetch) => {
    const fetchImpl = makeFetch();

    await expect(client(fetchImpl).deepReview(input)).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
      outcomeUnknown: true,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('uses its own long timeout and treats a timeout as an unknown outcome', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((_url, init) => (
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      })
    ));

    await expect(client(fetchImpl, { deepReviewTimeoutMs: 5 }).deepReview(input)).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
      outcomeUnknown: true,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('waits longer than the server can take for one answer (gateway 120 s plus billing)', async () => {
    vi.useFakeTimers();
    try {
      let resolveFetch!: (response: Response) => void;
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation((_url, init) => new Promise<Response>((resolve, reject) => {
        resolveFetch = resolve;
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }));
      const pending = client(fetchImpl).deepReview(input);
      await vi.advanceTimersByTimeAsync(150_000);
      resolveFetch(jsonResponse(answerBody()));

      await expect(pending).resolves.toMatchObject({ ok: true, creditsCharged: 4 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('never writes the workspace id, question or answer to the log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: { code: 'internal_error' } }, 500));

    await client(fetchImpl).deepReview(input);

    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).toContain('/api/marketing/workspaces/:workspaceId/deep-review');
    expect(logged).not.toContain(WORKSPACE_ID);
    expect(logged).not.toContain(QUESTION);
  });
});
