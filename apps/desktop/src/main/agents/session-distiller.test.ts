import { describe, it, expect, vi } from 'vitest';
import {
  AgentRecallContextProvider,
  DistilledSessionCapturer,
  type MemoryLoopTransport,
} from './session-distiller';

function makeTransport(overrides: Partial<MemoryLoopTransport> = {}): MemoryLoopTransport {
  return {
    captureMemorySession:
      overrides.captureMemorySession ??
      vi.fn().mockResolvedValue({ status: 'written', nodeId: 'session--abc' }),
    recallMemory:
      overrides.recallMemory ??
      vi.fn().mockResolvedValue({
        status: 'ok',
        sessions: [
          {
            id: 'session--1',
            summary: 'Tối ưu MyGraph sync',
            outcome: 'success',
            specsTouched: ['vault'],
            filesTouched: [],
            decisions: ['Dùng manifest SHA-256'],
            followUps: [],
            createdAt: '2026-11-26T09:00:00Z',
            validFrom: '2026-11-26T09:00:00Z',
            validTo: null,
          },
        ],
        insights: [
          {
            id: 'insight--1',
            summary: 'Không đẩy raw chat lên user_nodes.',
            themes: ['mygraph'],
            sourceSessionIds: ['session--1'],
            createdAt: '2026-11-26T08:00:00Z',
            validFrom: '2026-11-26T08:00:00Z',
            validTo: null,
          },
        ],
        procedures: [
          {
            id: 'procedure--1',
            intent: 'Kiểm thử release desktop',
            steps: ['Run vitest', 'Run tsc'],
            tools: ['vitest'],
            featureSpec: 'vault',
            createdAt: '2026-11-26T10:00:00Z',
            validFrom: '2026-11-26T10:00:00Z',
            validTo: null,
          },
        ],
      }),
  };
}

describe('DistilledSessionCapturer', () => {
  it('skips trivial turns without making any network call', async () => {
    const transport = makeTransport();
    const fallback = { capture: vi.fn() };
    const capturer = new DistilledSessionCapturer(transport, fallback);

    const res = await capturer.capture({
      agentId: 'socrates',
      agentName: 'Socrates',
      request: 'ok',
      reply: 'Dạ vâng',
      startedAt: '2026-11-26T10:00:00Z',
      finishedAt: '2026-11-26T10:00:01Z',
    });

    expect(res.via).toBe('skipped');
    expect(transport.captureMemorySession).not.toHaveBeenCalled();
    expect(fallback.capture).not.toHaveBeenCalled();
  });

  it('sends distilled redacted payload to /api/aibase/memory/session and invokes candidate hooks', async () => {
    const transport = makeTransport();
    const fallback = { capture: vi.fn() };
    const hook = { onWorkBlockDistilled: vi.fn() };
    const capturer = new DistilledSessionCapturer(transport, fallback);
    capturer.addCandidateHook(hook);

    const res = await capturer.capture({
      agentId: 'orchestrator',
      agentName: 'Orchestrator',
      request: 'Hoàn thiện slice 1 trên apps/desktop/src/main/graph/graph-client.ts dùng izzi-0123456789abcdef0123456789abcdef',
      reply: 'Quyết định: nối trực tiếp POST /api/aibase/memory/session và bật bộ lọc PII.',
      startedAt: '2026-11-26T10:00:00Z',
      finishedAt: '2026-11-26T10:01:00Z',
    });

    expect(res.ok).toBe(true);
    expect(res.via).toBe('memory-loop');
    expect(res.nodeId).toBe('session--abc');
    expect(fallback.capture).not.toHaveBeenCalled();
    expect(hook.onWorkBlockDistilled).toHaveBeenCalledTimes(1);

    const sentPayload = (transport.captureMemorySession as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(JSON.stringify(sentPayload)).not.toContain('izzi-0123456789abcdef');
    expect(sentPayload.decisions.length).toBeGreaterThanOrEqual(1);
    expect(sentPayload.specsTouched.length).toBeGreaterThanOrEqual(1);
  });

  it('falls back to legacy graph capturer ONLY when backend memory loop is disabled', async () => {
    const transport = makeTransport({
      captureMemorySession: vi.fn().mockResolvedValue({ status: 'disabled' }),
    });
    const fallback = { capture: vi.fn().mockResolvedValue({ ok: true, nodeId: 'node-1' }) };
    const capturer = new DistilledSessionCapturer(transport, fallback);

    const res = await capturer.capture({
      agentId: 'hermes',
      agentName: 'Hermes',
      request: 'Tạo chiến dịch marketing mới cho tuần sau và rà lại ngân sách',
      reply: 'Quyết định: chia 3 nhóm nội dung và chạy thử A/B trước khi tăng ngân sách.',
      startedAt: '2026-11-26T10:00:00Z',
      finishedAt: '2026-11-26T10:01:00Z',
    });

    expect(res.ok).toBe(true);
    expect(res.via).toBe('graph-fallback');
    expect(fallback.capture).toHaveBeenCalledTimes(1);
  });

  it('does NOT fall back on unauthorized (fail-closed)', async () => {
    const transport = makeTransport({
      captureMemorySession: vi.fn().mockResolvedValue({ status: 'unauthorized', error: 'unauthorized' }),
    });
    const fallback = { capture: vi.fn() };
    const capturer = new DistilledSessionCapturer(transport, fallback);

    const res = await capturer.capture({
      agentId: 'hermes',
      agentName: 'Hermes',
      request: 'Kiểm tra đồng bộ MyGraph khi chưa đăng nhập',
      reply: 'Kết luận: cần đăng nhập trước khi đồng bộ lên cloud.',
      startedAt: '2026-11-26T10:00:00Z',
      finishedAt: '2026-11-26T10:01:00Z',
    });

    expect(res.ok).toBe(false);
    expect(fallback.capture).not.toHaveBeenCalled();
  });

  it('persists substantive turns to local EpisodicStore even when cloud is unauthorized', async () => {
    const transport = makeTransport({
      captureMemorySession: vi.fn().mockResolvedValue({ status: 'unauthorized', error: 'unauthorized' }),
    });
    const recordTurn = vi.fn();
    const capturer = new DistilledSessionCapturer(transport, undefined, () => true, { recordTurn });

    const res = await capturer.capture({
      agentId: 'host-agent',
      agentName: 'Host Agent',
      workspaceId: 'ws-alpha',
      sessionId: 'sess-1',
      turnId: 'turn-42',
      request: 'Kiểm tra nguyên nhân build desktop bị lỗi tsc trên Windows',
      reply: 'Quyết định: sửa import type và chạy lại pnpm build.',
      steps: [{ id: 's1', kind: 'tool', label: 'run_command', status: 'error', detail: 'TS2307' }],
      startedAt: '2026-12-02T10:00:00Z',
      finishedAt: '2026-12-02T10:01:00Z',
    });

    expect(res.ok).toBe(false);
    expect(recordTurn).toHaveBeenCalledTimes(1);
    expect(recordTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'host-agent',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-1',
        turnId: 'turn-42',
      }),
    );
  });
});

describe('AgentRecallContextProvider', () => {
  it('fetches unified L4-L5 recall once per scope within TTL and respects disable toggle', async () => {
    let enabled = true;
    const transport = makeTransport();
    const provider = new AgentRecallContextProvider(transport, () => enabled, 60_000);

    const b1 = await provider.getBriefing({ scopeKey: 's1', queryText: 'mygraph' });
    const b2 = await provider.getBriefing({ scopeKey: 's1', queryText: 'mygraph' });

    expect(b1).toContain('Bài học đúc kết (L4)');
    expect(b1).toContain('Quy trình đã học (L5)');
    expect(b2).toBe(b1);
    expect(transport.recallMemory).toHaveBeenCalledTimes(1);

    enabled = false;
    expect(await provider.getBriefing({ scopeKey: 's2' })).toBe('');
  });

  it('fetches fresh recall when the question changes within the same scope', async () => {
    const transport = makeTransport();
    const provider = new AgentRecallContextProvider(transport, () => true, 60_000);

    await provider.getBriefing({ scopeKey: 's1', queryText: 'đồng bộ MyGraph' });
    // Same meaning after folding/stopwords → cache hit.
    await provider.getBriefing({ scopeKey: 's1', queryText: 'MyGraph và dong bo' });
    expect(transport.recallMemory).toHaveBeenCalledTimes(1);

    await provider.getBriefing({ scopeKey: 's1', queryText: 'giá bàn thờ gỗ' });
    expect(transport.recallMemory).toHaveBeenCalledTimes(2);
    expect((transport.recallMemory as ReturnType<typeof vi.fn>).mock.calls[1][0].queryText).toBe('giá bàn thờ gỗ');
  });

  it('caches an empty recall briefly instead of re-hitting the cloud every turn', async () => {
    vi.useFakeTimers();
    try {
      const recallMemory = vi.fn().mockResolvedValue({ status: 'empty', sessions: [], insights: [], procedures: [] });
      const provider = new AgentRecallContextProvider({ recallMemory }, () => true, 5 * 60_000);

      expect(await provider.getBriefing({ scopeKey: 's1', queryText: 'mygraph' })).toBe('');
      expect(await provider.getBriefing({ scopeKey: 's1', queryText: 'mygraph' })).toBe('');
      expect(recallMemory).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(30_001);
      await provider.getBriefing({ scopeKey: 's1', queryText: 'mygraph' });
      expect(recallMemory).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('redacts secrets and PII from queryText before it reaches transport.recallMemory', async () => {
    const transport = makeTransport();
    const provider = new AgentRecallContextProvider(transport, () => true, 60_000);

    await provider.getBriefing({
      scopeKey: 's1',
      queryText: 'Dùng key sk-proj-1234567890abcdefghijklmno và gửi mail boss@company.com, gọi 0912 345 678',
    });

    const sent = (transport.recallMemory as ReturnType<typeof vi.fn>).mock.calls[0][0].queryText as string;
    expect(sent).not.toContain('sk-proj-1234567890');
    expect(sent).not.toContain('boss@company.com');
    expect(sent).not.toContain('0912 345 678');

    // Same query with different PII shares the redacted cache key (no raw PII stored in cache key).
    await provider.getBriefing({
      scopeKey: 's1',
      queryText: 'Dùng key sk-proj-9999999999zzzzzzzzzzzzzzz và gửi mail other@company.com, gọi 0988 777 666',
    });
    expect(transport.recallMemory).toHaveBeenCalledTimes(1);

    // Distinct maxChars budget fetches/builds cleanly without returning a mismatched-budget entry.
    await provider.getBriefing({
      scopeKey: 's1',
      queryText: 'Dùng key sk-proj-9999999999zzzzzzzzzzzzzzz và gửi mail other@company.com, gọi 0988 777 666',
      maxChars: 800,
    });
    expect(transport.recallMemory).toHaveBeenCalledTimes(2);
  });

  it('invalidate(scopeKey) clears every query-keyed entry for that scope only', async () => {
    const transport = makeTransport();
    const provider = new AgentRecallContextProvider(transport, () => true, 60_000);

    await provider.getBriefing({ scopeKey: 's1', queryText: 'mygraph' });
    await provider.getBriefing({ scopeKey: 's1', queryText: 'release desktop' });
    await provider.getBriefing({ scopeKey: 's2', queryText: 'mygraph' });
    expect(transport.recallMemory).toHaveBeenCalledTimes(3);

    provider.invalidate('s1');
    await provider.getBriefing({ scopeKey: 's1', queryText: 'mygraph' });
    await provider.getBriefing({ scopeKey: 's1', queryText: 'release desktop' });
    await provider.getBriefing({ scopeKey: 's2', queryText: 'mygraph' });
    expect(transport.recallMemory).toHaveBeenCalledTimes(5);

    provider.invalidate();
    await provider.getBriefing({ scopeKey: 's2', queryText: 'mygraph' });
    expect(transport.recallMemory).toHaveBeenCalledTimes(6);
  });

  it('unifies local graph hints + pinned/query-matching agent memories + memory tool hint and uses 30s TTL on unauthorized', async () => {
    vi.useFakeTimers();
    try {
      const recallMemory = vi
        .fn()
        .mockResolvedValue({ status: 'unauthorized', sessions: [], insights: [], procedures: [] });
      const searchLocal = vi.fn(() => [
        {
          id: 'n1',
          title: 'Quy chuẩn đóng gói hộp cứng',
          nodeType: 'note',
          source: 'graph' as const,
          snippet: 'Luôn bọc xốp nổ 2 lớp trước khi dán tem vận đơn.',
          updatedAt: '2026-12-02T09:00:00Z',
        },
        {
          id: 'n-mirror',
          title: 'Bản sao tri thức đã thu hồi',
          nodeType: 'wiki',
          source: 'graph' as const,
          snippet: 'Không được rò qua graph hints.',
          updatedAt: '2026-12-02T09:00:00Z',
        },
      ]);
      const getLocalNode = vi.fn((id: string) =>
        id === 'n-mirror'
          ? { id, title: 'Bản sao tri thức đã thu hồi', nodeType: 'wiki', metadata: { kind: 'selective-knowledge', canonicalId: 'kn-retracted' } }
          : { id, title: 'Quy chuẩn đóng gói hộp cứng', nodeType: 'note' },
      );
      const listAgentMemories = vi.fn(() => [
        { id: 'm1', kind: 'preference', content: 'Luôn trả lời ngắn gọn bằng tiếng Việt', pinned: true, updatedAt: '2026-12-02T09:00:00Z' },
        { id: 'm2', kind: 'fact', content: 'Hộp cứng dùng carton 5 lớp', pinned: false, updatedAt: '2026-12-02T09:00:00Z' },
        { id: 'm3', kind: 'fact', content: 'Lịch nghỉ tết âm lịch', pinned: false, updatedAt: '2026-12-02T09:00:00Z' },
      ]);

      const provider = new AgentRecallContextProvider(
        { recallMemory },
        () => true,
        5 * 60_000,
        undefined,
        {
          graphSearcher: () => ({ searchLocal, getLocalNode }),
          agentMemoryReader: () => ({ listAgentMemories }),
        },
      );

      const briefing = await provider.getBriefing({
        scopeKey: 'host-agent',
        queryText: 'đóng gói hộp cứng',
        hasMemoryTools: true,
      });

      expect(briefing).toContain('Ghi chú liên quan (MyGraph Local)');
      expect(briefing).toContain('Quy chuẩn đóng gói hộp cứng');
      expect(briefing).not.toContain('Bản sao tri thức đã thu hồi');
      expect(briefing).toContain('Ghi chú đã ghim (Agent Memory)');
      expect(briefing).toContain('Luôn trả lời ngắn gọn bằng tiếng Việt');
      expect(briefing).toContain('Hộp cứng dùng carton 5 lớp');
      expect(briefing).not.toContain('Lịch nghỉ tết âm lịch');
      expect(briefing).toContain('memory_search → memory_timeline → memory_get');

      // Unauthorized cloud response must use short 30s degraded TTL, not 5m TTL.
      expect(recallMemory).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(30_001);
      await provider.getBriefing({
        scopeKey: 'host-agent',
        queryText: 'đóng gói hộp cứng',
        hasMemoryTools: true,
      });
      expect(recallMemory).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
