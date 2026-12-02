import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNodeSqliteDatabase } from '../work/test-support';
import { WorkDb } from '../work/work-sqlite';
import { KnowledgeStore } from './knowledge-store';
import { EpisodicStore } from './episodic-store';
import {
  DEFAULT_NEURAL_EMBEDDING_MODEL,
  DEFAULT_NEURAL_EMBEDDING_URL,
  NeuralEmbeddingClient,
  resolveEmbeddingEndpoint,
} from './neural-embedding-client';
import { AgentRecallContextProvider } from '../agents/session-distiller';
import { executeMemoryTool } from '../agents/memory-tools';

function unitVec(dim: number, hotIdx: number, secondaryIdx?: number): number[] {
  const arr = new Array<number>(dim).fill(0);
  arr[hotIdx] = 1;
  if (secondaryIdx !== undefined) arr[secondaryIdx] = 0.2;
  return arr;
}

describe('NeuralEmbeddingClient (Tier B Online & Local-Loopback Neural Embeddings)', () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    while (closers.length > 0) closers.pop()?.();
  });

  function createFixture() {
    const { db, close } = createNodeSqliteDatabase();
    closers.push(close);
    const workDb = new WorkDb(db);
    const now = () => new Date('2026-12-02T10:00:00.000Z');
    const store = new KnowledgeStore(workDb, now);
    const episodic = new EpisodicStore(workDb, now);
    return { db, workDb, store, episodic };
  }

  it('enforces strict SSRF allow-list on resolveEmbeddingEndpoint', () => {
    expect(resolveEmbeddingEndpoint(undefined)).toEqual({
      url: DEFAULT_NEURAL_EMBEDDING_URL,
      kind: 'izzi',
    });
    expect(resolveEmbeddingEndpoint('https://api.izziapi.com/v1/embeddings')).toEqual({
      url: DEFAULT_NEURAL_EMBEDDING_URL,
      kind: 'izzi',
    });
    expect(resolveEmbeddingEndpoint('http://127.0.0.1:11434/v1/embeddings')).toEqual({
      url: 'http://127.0.0.1:11434/v1/embeddings',
      kind: 'local',
    });
    expect(resolveEmbeddingEndpoint('http://localhost:8080/v1/embeddings')).toEqual({
      url: 'http://localhost:8080/v1/embeddings',
      kind: 'local',
    });
    expect(resolveEmbeddingEndpoint('http://[::1]:11434/v1/embeddings')).toEqual({
      url: 'http://[::1]:11434/v1/embeddings',
      kind: 'local',
    });

    // Reject arbitrary remote hosts, wrong paths, metadata IPs, URL credentials, non-HTTP schemes.
    expect(resolveEmbeddingEndpoint('https://evil.example/v1/embeddings')).toBeNull();
    expect(resolveEmbeddingEndpoint('http://169.254.169.254/latest/meta-data')).toBeNull();
    expect(resolveEmbeddingEndpoint('https://user:pass@api.izziapi.com/v1/embeddings')).toBeNull();
    expect(resolveEmbeddingEndpoint('https://api.izziapi.com/v1/chat/completions')).toBeNull();
    expect(resolveEmbeddingEndpoint('ftp://127.0.0.1/v1/embeddings')).toBeNull();
  });

  it('stays completely silent when opt-in disabled (zero network calls)', async () => {
    const { store } = createFixture();
    const fetchMock = vi.fn();
    const client = new NeuralEmbeddingClient(
      { getApiKey: () => 'izzi-test-key-00000000000000000000' },
      store,
      { enabled: () => false, fetchFn: fetchMock as unknown as typeof fetch },
    );

    expect(await client.embedQuery('chính sách bảo hành')).toBeNull();
    const sync = await client.backfillActiveRecords();
    expect(sync.disabled).toBe(true);
    expect(sync.attempted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('enforces privacy boundary (shareable-only on remote izzi; local allowed on loopback without auth header)', async () => {
    const { store } = createFixture();
    const localRec = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'decision',
      title: 'Bí quyết khảm trai gỗ gụ nội bộ xưởng',
      summary: 'Chỉ giữ trên máy local không đẩy cloud.',
      topicKey: 'craft:inlay-local',
      source: { type: 'user', uri: 'user://local' },
      author: 'user',
      evidence: 'direct',
      confidence: 1,
      sensitivity: 'local',
    });
    store.promote({ id: localRec.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'local' });

    const shareRec = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'decision',
      title: 'Quy chuẩn sơn thếp vàng lá truyền thống',
      summary: 'Áp dụng lớp sơn ta nền trước khi dán quỳ vàng.',
      topicKey: 'craft:gilding-share',
      source: { type: 'user', uri: 'user://share' },
      author: 'user',
      evidence: 'direct',
      confidence: 1,
      sensitivity: 'shareable',
    });
    store.promote({ id: shareRec.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' });

    const seenBodies: Array<{ url: string; headers: Record<string, string>; input: string[] }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
      seenBodies.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        input: body.input,
      });
      return new Response(
        JSON.stringify({
          data: body.input.map((_, index) => ({ index, embedding: unitVec(32, index) })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    // 1. Remote Izzi default (`includeLocal: false`): ONLY `shareable` leaves the device!
    const remoteClient = new NeuralEmbeddingClient(
      { getApiKey: () => 'izzi-test-key-00000000000000000000' },
      store,
      { enabled: () => true, fetchFn: fetchMock as unknown as typeof fetch },
    );
    const remoteRes = await remoteClient.backfillActiveRecords();
    expect(remoteRes.ok).toBe(true);
    expect(remoteRes.embedded).toBe(1);
    expect(seenBodies).toHaveLength(1);
    expect(seenBodies[0].input).toHaveLength(1);
    expect(seenBodies[0].input[0]).toContain('thếp vàng');
    expect(seenBodies[0].input[0]).not.toContain('khảm trai');
    expect(seenBodies[0].headers.Authorization).toBe('Bearer izzi-test-key-00000000000000000000');

    // 2. Local loopback endpoint (e.g. Ollama): embeds remaining `local` record with NO Authorization header!
    const localClient = new NeuralEmbeddingClient(
      { getApiKey: () => 'izzi-test-key-00000000000000000000' },
      store,
      {
        enabled: () => true,
        endpoint: () => 'http://127.0.0.1:11434/v1/embeddings',
        model: () => 'nomic-embed-text',
        fetchFn: fetchMock as unknown as typeof fetch,
      },
    );
    const localRes = await localClient.backfillActiveRecords();
    expect(localRes.ok).toBe(true);
    expect(localRes.embedded).toBe(2);
    expect(seenBodies[1].url).toBe('http://127.0.0.1:11434/v1/embeddings');
    expect(seenBodies[1].headers.Authorization).toBeUndefined();
  });

  it('blocks raw secrets fail-closed, redacts PII, caches queries (LRU), trips circuit on 402/503, and single-flights backfill', async () => {
    const { store } = createFixture();
    let nowMs = 1_700_000_000_000;
    const rec = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'fact',
      title: 'Quy tắc kiểm tra độ ẩm gỗ trước khi tiện',
      summary: 'Độ ẩm lõi gỗ phải dưới 12% để tránh nứt dăm.',
      topicKey: 'craft:moisture',
      source: { type: 'user', uri: 'user://moisture' },
      author: 'user',
      evidence: 'direct',
      confidence: 1,
      sensitivity: 'shareable',
    });
    store.promote({ id: rec.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' });

    let nextStatus = 200;
    const outboundInputs: string[][] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
      outboundInputs.push(body.input);
      if (nextStatus !== 200) {
        return new Response(JSON.stringify({ error: { message: 'fail' } }), { status: nextStatus });
      }
      return new Response(
        JSON.stringify({
          data: body.input.map((_, index) => ({ index, embedding: unitVec(32, 3) })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const client = new NeuralEmbeddingClient(
      { getApiKey: () => 'izzi-test-key-00000000000000000000' },
      store,
      {
        enabled: () => true,
        fetchFn: fetchMock as unknown as typeof fetch,
        nowFn: () => nowMs,
      },
    );

    // Raw secret in query → fail closed, zero outbound call.
    expect(await client.embedQuery('dùng key sk-proj-abcdefghijklmnopqrstuvwxyz123456')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // PII in query → redacted before outbound call + LRU cached on second call.
    const qv1 = await client.embedQuery('hỏi khách khach@example.com sđt 0912345678 về độ ẩm gỗ');
    expect(qv1).not.toBeNull();
    expect(outboundInputs[0][0]).not.toContain('khach@example.com');
    expect(outboundInputs[0][0]).not.toContain('0912345678');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const qv2 = await client.embedQuery('hỏi khách khach@example.com sđt 0912345678 về độ ẩm gỗ');
    expect(qv2).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1); // LRU hit!

    // Single-flight concurrent backfill makes only 1 HTTP request.
    const [b1, b2] = await Promise.all([
      client.backfillActiveRecords(),
      client.backfillActiveRecords(),
    ]);
    expect(b1.embedded).toBe(1);
    expect(b2.embedded).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Circuit breaker on HTTP 402 (insufficient credits) → 10m cooldown, skips network until elapsed,
    // while STILL serving previously cached query vectors from LRU cache!
    nextStatus = 402;
    expect(await client.embedQuery('câu hỏi mới kích hoạt 402')).toBeNull();
    expect(client.isCircuitOpen()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    expect(await client.embedQuery('câu hỏi khi circuit đang mở')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3); // skipped!
    // Cached query stays usable even while circuit is open.
    expect(await client.embedQuery('hỏi khách khach@example.com sđt 0912345678 về độ ẩm gỗ')).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Advance 11 minutes → circuit closes; one success resets consecutiveFailures,
    // then test HTTP 503 exponential backoff (60s -> 120s).
    nowMs += 11 * 60 * 1000;
    nextStatus = 200;
    expect(client.isCircuitOpen()).toBe(false);
    expect(await client.embedQuery('câu hỏi hồi phục sau 402')).not.toBeNull();

    nextStatus = 503;
    expect(await client.embedQuery('câu hỏi kích hoạt 503 lần một')).toBeNull();
    expect(client.isCircuitOpen()).toBe(true);
    nowMs += 55_000;
    expect(client.isCircuitOpen()).toBe(true);
    nowMs += 10_000; // > 60s
    expect(client.isCircuitOpen()).toBe(false);
    expect(await client.embedQuery('câu hỏi kích hoạt 503 lần hai')).toBeNull();
    expect(client.isCircuitOpen()).toBe(true);
    nowMs += 90_000; // < 120s second backoff
    expect(client.isCircuitOpen()).toBe(true);
    nowMs += 35_000; // > 120s
    nextStatus = 200;
    expect(client.isCircuitOpen()).toBe(false);
    expect(await client.embedQuery('câu hỏi sau khi hết backoff 503')).not.toBeNull();
  });

  it('enforces hard full-call deadline over hung key mint (F-3), sets redirect=error (F-4), trips circuit on invalid 200 body, and reports invalid endpoint cleanly', async () => {
    const { store } = createFixture();
    // 1. F-3: hung `ensureDesktopApiKey` is bounded by `queryTimeoutMs` and trips circuit.
    const hungAuth = {
      ensureDesktopApiKey: () => new Promise<string | null>(() => { /* never resolves */ }),
    };
    const fetchNever = vi.fn();
    const hungClient = new NeuralEmbeddingClient(hungAuth, store, {
      enabled: () => true,
      queryTimeoutMs: 40,
      fetchFn: fetchNever as unknown as typeof fetch,
    });
    const t0 = performance.now();
    expect(await hungClient.embedQuery('kiểm tra timeout mint key')).toBeNull();
    expect(performance.now() - t0).toBeLessThan(400);
    expect(hungClient.isCircuitOpen()).toBe(true);
    expect(fetchNever).not.toHaveBeenCalled();

    // 2. F-4: fetch receives `redirect: 'error'` and redirect throw trips circuit cleanly.
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const redirectFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      throw new TypeError('redirect mode is set to error');
    });
    const redirClient = new NeuralEmbeddingClient(
      { getApiKey: () => 'izzi-test-key-00000000000000000000' },
      store,
      { enabled: () => true, fetchFn: redirectFetch as unknown as typeof fetch },
    );
    expect(await redirClient.embedQuery('kiểm tra chặn redirect 307')).toBeNull();
    expect(seenRedirects).toEqual(['error']);
    expect(redirClient.isCircuitOpen()).toBe(true);

    // 3. Malformed 200 response (NaN / duplicate index) trips transient circuit to prevent re-billing.
    const badBodyFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ data: [{ index: 0, embedding: [Number.NaN, ...new Array(31).fill(1)] }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const badClient = new NeuralEmbeddingClient(
      { getApiKey: () => 'izzi-test-key-00000000000000000000' },
      store,
      { enabled: () => true, fetchFn: badBodyFetch as unknown as typeof fetch },
    );
    expect(await badClient.embedQuery('kiểm tra body lỗi NaN')).toBeNull();
    expect(badClient.isCircuitOpen()).toBe(true);

    // 4. Invalid endpoint reports `endpointKind: 'invalid'` and `enabled: false`.
    const invalidClient = new NeuralEmbeddingClient(null, store, {
      enabled: () => true,
      endpoint: () => 'https://evil.example/v1/embeddings',
    });
    expect(invalidClient.getStatus()).toMatchObject({
      enabled: false,
      endpointKind: 'invalid',
    });
  });

  it('bridges unseen-domain paraphrases end-to-end across KnowledgeStore, AgentRecallContextProvider, and memory_search while rejecting unrelated vectors', async () => {
    const { store, episodic } = createFixture();
    // Brand-new craft domain outside all Tier A `local-concept-v4` clusters AND 0 lexical overlap with query!
    const target = store.capture({
      scope: 'project',
      workspaceId: 'ws-craft',
      kind: 'procedure',
      title: 'Kỹ thuật khảm ốc xà cừ lên mặt gỗ gụ',
      summary: 'Mài vỏ trai mỏng, cắt chi tiết hoa văn rồi gắn bằng sơn ta.',
      topicKey: 'artisan:pearl-inlay',
      source: { type: 'user', uri: 'user://artisan' },
      author: 'user',
      evidence: 'direct',
      confidence: 1,
      sensitivity: 'shareable',
    });
    store.promote({ id: target.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' });

    const novelQuery = 'nghệ nhân ghép mảnh vỏ sò ngũ sắc tạo họa tiết cổ';
    const unrelatedQuery = 'cách ủ phân hữu cơ cho vườn cà chua sân thượng';

    // Prove Tier A alone CANNOT match this unseen domain (0 lexical overlap, 0 concept cluster overlap).
    expect(store.recall({ workspaceId: 'ws-craft', query: novelQuery })).toEqual([]);

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
      const data = body.input.map((text, index) => {
        if (text.includes('khảm ốc') || text.includes('vỏ sò ngũ sắc')) {
          return { index, embedding: unitVec(32, 7, 8) };
        }
        return { index, embedding: unitVec(32, 25) }; // orthogonal (cosine = 0)
      });
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const client = new NeuralEmbeddingClient(
      { getApiKey: () => 'izzi-test-key-00000000000000000000' },
      store,
      { enabled: () => true, fetchFn: fetchMock as unknown as typeof fetch },
    );

    const sync = await client.backfillActiveRecords();
    expect(sync.embedded).toBe(1);
    expect(client.getStatus()).toMatchObject({
      enabled: true,
      model: DEFAULT_NEURAL_EMBEDDING_MODEL,
      activeEligible: 1,
      embeddedCount: 1,
    });

    // 1. Direct KnowledgeStore.recall with Tier B queryVector hits target at rank #1, rejects unrelated!
    const hitVec = await client.embedQuery(novelQuery);
    const missVec = await client.embedQuery(unrelatedQuery);
    expect(store.recall({ workspaceId: 'ws-craft', query: novelQuery, queryVector: hitVec })[0]?.id).toBe(target.id);
    expect(store.recall({ workspaceId: 'ws-craft', query: unrelatedQuery, queryVector: missVec })).toEqual([]);

    // 2. AgentRecallContextProvider uses Tier B in parallel with cloud recall and injects the novel record!
    const provider = new AgentRecallContextProvider(
      {
        recallMemory: vi.fn().mockResolvedValue({
          status: 'ok',
          insights: [],
          procedures: [],
          sessions: [],
        }),
      },
      () => true,
      60_000,
      store,
      { neuralEmbedder: client },
    );
    const meta = await provider.getBriefingWithMeta({
      scopeKey: 'craft-agent',
      workspaceId: 'ws-craft',
      queryText: novelQuery,
    });
    expect(meta.briefing).toContain('Kỹ thuật khảm ốc xà cừ lên mặt gỗ gụ');
    // Canonical local knowledge alone does NOT taint the briefing!
    expect(meta.hadExternalContext).toBe(false);

    // 3. `memory_search` tool also benefits from Tier B!
    const rawTool = await executeMemoryTool(
      { knowledgeStore: store, episodicStore: episodic, neuralEmbedder: client },
      'memory_search',
      { query: novelQuery },
      { workspaceId: 'ws-craft' },
    );
    const parsedTool = JSON.parse(rawTool) as { items: Array<{ id: string }> };
    expect(parsedTool.items.some((item) => item.id === target.id)).toBe(true);
  });
});
