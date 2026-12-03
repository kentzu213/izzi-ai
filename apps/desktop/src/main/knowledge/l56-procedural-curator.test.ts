import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const ipcHandlers = new Map<string, (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: {
    fromWebContents: (sender: { id: number }) => ({ webContents: { id: sender.id } }),
  },
  ipcMain: {
    handle: (channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

import { createNodeSqliteDatabase } from '../work/test-support';
import { WorkDb } from '../work/work-sqlite';
import { KnowledgeStore } from './knowledge-store';
import { registerKnowledgeIpc } from './knowledge-ipc';
import { GraphClient } from '../graph/graph-client';
import { registerGraphIpc } from '../graph/graph-ipc';
import { assembleHybridAgentBriefingWithMeta } from '../agents/hybrid-context-assembler';
import {
  AgentRecallContextProvider,
  DistilledSessionCapturer,
  isProcedureRelevantToTurn,
  type MemoryLoopTransport,
} from '../agents/session-distiller';
import { SessionRecorder } from '../agents/agent-session-recorder';
import { IzziAgent, registerIzziAgentIpc } from '../agents/izzi-agent';
import {
  parseCloudCurateResult,
  parseCloudGraphHealth,
  parseProcedureListPayload,
} from '../../shared/memory-loop-types';
import type { AuthManager } from '../auth/auth-manager';
import type { DatabaseManager } from '../db/database';

function makeEvent(url: string, hasParent = false): IpcMainInvokeEvent {
  return {
    sender: { id: 202, getURL: () => url, send: vi.fn() },
    senderFrame: { url, parent: hasParent ? { url } : null },
  } as unknown as IpcMainInvokeEvent;
}

describe('Desktop L5–L6: Closed-Loop Procedure Feedback, Local L6 Curator & IPC Security', () => {
  const closers: Array<() => void> = [];

  function openTempStore(nowRef: { current: Date }) {
    const { db: driver, close } = createNodeSqliteDatabase();
    closers.push(close);
    const db = new WorkDb(driver);
    const store = new KnowledgeStore(db, () => nowRef.current);
    return { db, store };
  }

  beforeEach(() => {
    ipcHandlers.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    while (closers.length > 0) {
      closers.pop()!();
    }
  });

  it('L5-1: tracks ONLY rendered current proc-- IDs in briefing and preserves them across recall cache hits', async () => {
    const recallPayload = {
      status: 'ok' as const,
      sessions: [],
      insights: [],
      procedures: [
        {
          id: 'proc--deploy-prod',
          intent: 'Triển khai bản cập nhật production an toàn',
          steps: ['Chạy vitest đầy đủ', 'Kiểm tra smoke /health'],
          tools: ['vitest', 'docker'],
          featureSpec: 'ops:deploy',
          stats: { runCount: 4, successCount: 4 },
          createdAt: '2026-12-01T00:00:00.000Z',
          validFrom: '2026-12-01T00:00:00.000Z',
          validTo: null,
        },
        {
          id: 'proc--superseded-old',
          intent: 'Quy trình cũ đã thay thế',
          steps: ['Bước cũ'],
          tools: [],
          featureSpec: 'ops:deploy',
          createdAt: '2026-11-01T00:00:00.000Z',
          validFrom: '2026-11-01T00:00:00.000Z',
          validTo: '2026-12-01T00:00:00.000Z',
        },
      ],
    };

    const meta = assembleHybridAgentBriefingWithMeta({ cloudRecall: recallPayload, maxChars: 2000 });
    expect(meta.injectedProcedureIds).toEqual(['proc--deploy-prod']);
    expect(meta.briefing).toContain('Triển khai bản cập nhật production an toàn');

    const transport: Pick<MemoryLoopTransport, 'recallMemory'> = {
      recallMemory: vi.fn().mockResolvedValue(recallPayload),
    };
    const provider = new AgentRecallContextProvider(transport);

    const first = await provider.getBriefingWithMeta({ scopeKey: 'agent-1', queryText: 'deploy prod' });
    const second = await provider.getBriefingWithMeta({ scopeKey: 'agent-1', queryText: 'deploy prod' });
    expect(first.injectedProcedureIds).toEqual(['proc--deploy-prod']);
    expect(second.injectedProcedureIds).toEqual(['proc--deploy-prod']);
    expect(transport.recallMemory).toHaveBeenCalledTimes(1);
  });

  it('L5-2: DistilledSessionCapturer reports success/failure feedback for substantive turns, caps at 3, skips trivial turns & invalid IDs, and never throws', async () => {
    const recordRun = vi.fn().mockResolvedValue({ ok: true });
    const transport: MemoryLoopTransport = {
      captureMemorySession: vi.fn().mockResolvedValue({ status: 'written', nodeId: 'session--1' }),
      recallMemory: vi.fn().mockResolvedValue({ status: 'empty', sessions: [], insights: [], procedures: [] }),
      recordProcedureRun: recordRun,
    };
    const capturer = new DistilledSessionCapturer(transport);

    // 1. Trivial turn ("ok") skips feedback completely.
    await capturer.capture({
      agentId: 'codex',
      agentName: 'Codex',
      request: 'ok',
      reply: 'Dạ vâng',
      startedAt: '2026-12-02T01:00:00.000Z',
      finishedAt: '2026-12-02T01:00:01.000Z',
      usedProcedureIds: ['proc--deploy-prod'],
    });
    expect(recordRun).not.toHaveBeenCalled();

    // 2. Substantive success turn deduplicates, filters invalid/traversal IDs, and caps at 3.
    await capturer.capture({
      agentId: 'codex',
      agentName: 'Codex',
      request: 'Hãy chạy quy trình triển khai backend và kiểm tra smoke sau khi deploy',
      reply: 'Quyết định: chạy npm test đầy đủ rồi deploy qua docker compose --no-build và xác minh /health.',
      steps: [{ label: 'vitest', status: 'done' }],
      startedAt: '2026-12-02T01:05:00.000Z',
      finishedAt: '2026-12-02T01:05:10.000Z',
      usedProcedureIds: [
        'proc--1',
        'proc--1',
        '../etc/passwd',
        'proc--bad/slash',
        'proc--2',
        'proc--3',
        'proc--4-over-cap',
      ],
    });
    expect(recordRun).toHaveBeenCalledTimes(3);
    expect(recordRun).toHaveBeenNthCalledWith(1, 'proc--1', 'success');
    expect(recordRun).toHaveBeenNthCalledWith(2, 'proc--2', 'success');
    expect(recordRun).toHaveBeenNthCalledWith(3, 'proc--3', 'success');

    // 3. Substantive failed turn reports 'failure' and swallows transport rejection safely.
    recordRun.mockReset().mockRejectedValueOnce(new Error('offline'));
    const failOutcome = await capturer.capture({
      agentId: 'codex',
      agentName: 'Codex',
      request: 'Triển khai bản cập nhật mới lên production server',
      reply: 'Lượt chạy công cụ thất bại: timeout kết nối docker daemon',
      steps: [{ label: 'deploy', status: 'error' }],
      outcome: 'failed',
      startedAt: '2026-12-02T01:10:00.000Z',
      finishedAt: '2026-12-02T01:10:10.000Z',
      usedProcedureIds: ['proc--broken'],
    });
    expect(recordRun).toHaveBeenCalledWith('proc--broken', 'failure');
    expect(failOutcome.ok).toBe(true);
  });

  it('L5-3 (end-to-end): IzziAgent -> registerIzziAgentIpc -> SessionRecorder -> DistilledSessionCapturer closes the L5 feedback loop automatically', async () => {
    const recordRun = vi.fn().mockResolvedValue({ ok: true });
    const recallResult = {
      status: 'ok' as const,
      sessions: [],
      insights: [],
      procedures: [
        {
          id: 'proc--e2e-pack',
          intent: 'Đóng gói hàng dễ vỡ gửi tỉnh',
          steps: ['Quấn 3 lớp xốp nổ', 'Dán tem dễ vỡ'],
          tools: ['packing'],
          featureSpec: 'ops:pack',
          createdAt: '2026-12-01T00:00:00.000Z',
          validFrom: '2026-12-01T00:00:00.000Z',
          validTo: null,
        },
      ],
    };
    const transport: MemoryLoopTransport = {
      captureMemorySession: vi.fn().mockResolvedValue({ status: 'written', nodeId: 'session--e2e' }),
      recallMemory: vi.fn().mockResolvedValue(recallResult),
      recordProcedureRun: recordRun,
    };
    const recallProvider = new AgentRecallContextProvider(transport);
    const capturer = new DistilledSessionCapturer(transport);
    const recorder = new SessionRecorder(
      { capture: vi.fn().mockResolvedValue({ ok: true }) } as never,
      undefined,
      { captureToGraph: () => false, distilledSink: capturer },
    );

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({
          model: 'izzi-smart',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content:
                  'Quyết định: luôn quấn 3 lớp xốp nổ quanh góc sản phẩm và dán nhãn hàng dễ vỡ trước khi bàn giao đơn vị vận chuyển.',
              },
            },
          ],
        }),
      }),
    );

    const fakeAuth = {
      ensureDesktopApiKey: vi.fn().mockResolvedValue('izzi-test-key'),
      getApiKey: vi.fn().mockReturnValue('izzi-test-key'),
    } as unknown as AuthManager;

    const agent = new IzziAgent(fakeAuth, undefined, recallProvider);
    registerIzziAgentIpc(agent, recorder);

    const handler = ipcHandlers.get('izziAgent:chat')!;
    const trustedEvt = makeEvent('http://localhost:5173/index.html');
    const chatRes = (await handler(trustedEvt, {
      systemPrompt: 'Bạn là trợ lý vận hành.',
      message: 'Hướng dẫn quy trình đóng gói hàng dễ vỡ gửi đi tỉnh',
      agentId: 'ops-assistant',
      agentName: 'Ops Assistant',
      turnId: 'turn-l5-e2e',
    })) as { reply: string };

    expect(chatRes.reply).toContain('xốp nổ');
    // Wait for async best-effort SessionRecorder.record() -> DistilledSessionCapturer.capture() flush.
    await new Promise((r) => setTimeout(r, 30));
    expect(recordRun).toHaveBeenCalledWith('proc--e2e-pack', 'success');
  });

  it('L5-4: GraphClient validates proc-- IDs before network, fails closed on 401/no-token, and parses L5/L6 JSON via own-property only', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    let token: string | null = null;
    const auth = { getAccessToken: vi.fn(async () => token) } as unknown as AuthManager;
    const db = { appendDiagnosticEvent: vi.fn() } as unknown as DatabaseManager;
    const client = new GraphClient(auth, db);

    // Invalid procedure IDs fail BEFORE reading token or calling fetch.
    expect(await client.recordProcedureRun('../admin', 'success')).toEqual({
      ok: false,
      error: 'Invalid procedure id',
    });
    expect(await client.recordProcedureRun('proc--a..b', 'success')).toEqual({
      ok: false,
      error: 'Invalid procedure id',
    });
    expect(await client.deleteProcedure('proc--bad/path')).toEqual({
      ok: false,
      error: 'Invalid procedure id',
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Missing token fails closed without calling fetch.
    expect((await client.getMemoryHealth()).status).toBe('unauthorized');
    expect((await client.curateMemory()).status).toBe('unauthorized');
    expect((await client.listProcedures()).status).toBe('unauthorized');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Valid token + 429 on /curate & /health -> rate_limited cleanly.
    token = 'jwt-valid';
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({ error: 'Too many' }) });
    expect((await client.curateMemory()).status).toBe('rate_limited');
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({ error: 'Too many' }) });
    expect((await client.getMemoryHealth()).status).toBe('rate_limited');

    // Pure parsers ignore inherited prototype keys (Object.create) & clamp numbers.
    const inheritedHealth = Object.create({ healthScore: 99, counts: { duplicateCount: 0 } });
    expect(parseCloudGraphHealth(inheritedHealth)).toBeNull();
    const polluted = JSON.parse('{"__proto__":{"healthScore":99},"status":"ok","procedures":[{"id":"proc--1","intent":"Test","steps":[{"description":"Step A"}],"stats":{"runCount":5,"successCount":4}}]}');
    const parsedList = parseProcedureListPayload(polluted);
    expect(parsedList.status).toBe('ok');
    expect(parsedList.procedures[0].stats).toEqual({ runCount: 5, successCount: 4 });
    expect(parseCloudCurateResult({ status: 'disabled' }).status).toBe('disabled');
  });

  it('L5-5 (Round 2): blocks passive-injection inflation, excludes transient infra failures, and invalidates recall cache on Cloud delete/curate', async () => {
    const recordRun = vi.fn().mockResolvedValue({ ok: true });
    const transport: MemoryLoopTransport = {
      captureMemorySession: vi.fn().mockResolvedValue({ status: 'written', nodeId: 'session--r2' }),
      recallMemory: vi.fn().mockResolvedValue({ status: 'empty', sessions: [], insights: [], procedures: [] }),
      recordProcedureRun: recordRun,
    };
    const capturer = new DistilledSessionCapturer(transport);

    // 1. Passive injection with zero relevance overlap and zero tool steps MUST NOT credit procedure.
    await capturer.capture({
      agentId: 'codex',
      agentName: 'Codex',
      request: 'Hãy viết email cảm ơn đối tác sau hội nghị khách hàng cuối năm',
      reply: 'Quyết định: gửi thư cảm ơn kèm tổng hợp hình ảnh sự kiện trong vòng 24 giờ.',
      startedAt: '2026-12-03T01:00:00.000Z',
      finishedAt: '2026-12-03T01:00:05.000Z',
      usedProcedureIds: ['proc--docker-deploy'],
      usedProcedures: [
        { id: 'proc--docker-deploy', intent: 'Triển khai container docker backend production', tools: ['docker', 'vitest'] },
      ],
    });
    expect(recordRun).not.toHaveBeenCalled();

    // 2. Transient infra/network failure (`skipProcedureFeedback: true`) MUST NOT penalize procedure.
    await capturer.capture({
      agentId: 'codex',
      agentName: 'Codex',
      request: 'Triển khai container docker backend production ngay bây giờ',
      reply: 'Lượt chạy công cụ thất bại: network timeout',
      steps: [{ label: 'docker', status: 'error' }],
      outcome: 'failed',
      skipProcedureFeedback: true,
      startedAt: '2026-12-03T01:05:00.000Z',
      finishedAt: '2026-12-03T01:05:05.000Z',
      usedProcedureIds: ['proc--docker-deploy'],
      usedProcedures: [
        { id: 'proc--docker-deploy', intent: 'Triển khai container docker backend production', tools: ['docker'] },
      ],
    });
    expect(recordRun).not.toHaveBeenCalled();

    // 3. memory:deleteProcedure and memory:curateCloud trigger onMemoryMutated (invalidating recall cache).
    const onMemoryMutated = vi.fn();
    const fakeClient = {
      deleteMemorySession: vi.fn().mockResolvedValue({ ok: true }),
      getMemoryHealth: vi.fn().mockResolvedValue({ status: 'ok' }),
      curateMemory: vi.fn().mockResolvedValue({
        status: 'curated',
        duplicateInsightsSuperseded: 1,
        duplicateProceduresSuperseded: 0,
        danglingProceduresClosed: 0,
      }),
      listProcedures: vi.fn().mockResolvedValue({ status: 'ok', procedures: [] }),
      deleteProcedure: vi.fn().mockResolvedValue({ ok: true }),
    } as unknown as GraphClient;
    registerGraphIpc(fakeClient, onMemoryMutated);
    const trustedEvt = makeEvent('http://localhost:5173/index.html');
    await ipcHandlers.get('memory:deleteProcedure')!(trustedEvt, 'proc--docker-deploy');
    await ipcHandlers.get('memory:curateCloud')!(trustedEvt);
    expect(onMemoryMutated).toHaveBeenCalledTimes(2);
  });

  it('L6-1: KnowledgeStore local self-curator prunes stale inference candidates, deduplicates strict duplicates (sparing active/human/semantic traps), cleans orphan aux rows, and is idempotent', () => {
    const nowRef = { current: new Date('2026-10-01T00:00:00.000Z') };
    const { db, store } = openTempStore(nowRef);

    // 1. Capture stale inference candidate (>30d old).
    const staleCand = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'decision',
      title: 'Quyết định cũ chưa duyệt từ tháng mười',
      summary: 'Nội dung cũ chưa được người dùng xác nhận.',
      topicKey: 'ops:stale-old',
      source: { type: 'inference', uri: 'izzi://session/old-1' },
      author: 'codex',
      evidence: 'derived',
      confidence: 0.45,
    });

    // Advance clock by 62 days (to 2026-12-02).
    nowRef.current = new Date('2026-12-02T00:00:00.000Z');

    // 2. Capture active user-approved record (MUST NEVER be touched by curator).
    const activeRec = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'decision',
      title: 'Chính sách bảo hành kết cấu tủ gỗ 12 tháng toàn quốc',
      summary: 'Bảo hành 12 tháng kết cấu gỗ tự nhiên tại hệ thống đại lý.',
      topicKey: 'policy:warranty-12m',
      source: { type: 'user', uri: 'izzi://user/manual' },
      author: 'user',
      evidence: 'direct',
      confidence: 0.95,
    });
    store.promote({ id: activeRec.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'local' });

    // 3. Capture two near-identical inference candidates (one higher confidence, one lower).
    const dupHigh = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'decision',
      title: 'Luôn chạy kiểm thử vitest đầy đủ trước khi đẩy mã lên nhánh chính',
      summary: 'Chạy vitest đầy đủ để bảo đảm không có lỗi hồi quy.',
      topicKey: 'dev:vitest-a',
      source: { type: 'inference', uri: 'izzi://session/s1' },
      author: 'codex',
      evidence: 'derived',
      confidence: 0.75,
    });
    const dupLow = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'decision',
      title: 'Luôn chạy kiểm thử vitest đầy đủ trước khi đẩy mã lên nhánh chính!',
      summary: 'Bản nháp thứ hai trùng tiêu đề.',
      topicKey: 'dev:vitest-b',
      source: { type: 'inference', uri: 'izzi://session/s2' },
      author: 'codex',
      evidence: 'derived',
      confidence: 0.45,
    });

    // 4. Semantic traps that MUST NOT be deduplicated: `dùng` vs `dừng`, `12` vs `24`, word-order flip.
    const trapDung = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'decision',
      title: 'Luôn dùng máy chủ proxy chín router cho mô hình mới',
      summary: 'Dùng proxy chín router.',
      topicKey: 'ops:dung-1',
      source: { type: 'inference', uri: 'izzi://session/t1' },
      author: 'codex',
      evidence: 'derived',
      confidence: 0.45,
    });
    const trapStop = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'decision',
      title: 'Luôn dừng máy chủ proxy chín router cho mô hình mới',
      summary: 'Dừng proxy chín router.',
      topicKey: 'ops:dung-2',
      source: { type: 'inference', uri: 'izzi://session/t2' },
      author: 'codex',
      evidence: 'derived',
      confidence: 0.45,
    });
    const trapNum12 = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'decision',
      title: 'Quy định bảo hành động cơ quạt trần 12 tháng tại xưởng',
      summary: '12 tháng.',
      topicKey: 'ops:num-12',
      source: { type: 'inference', uri: 'izzi://session/n1' },
      author: 'codex',
      evidence: 'derived',
      confidence: 0.45,
    });
    const trapNum24 = store.capture({
      scope: 'project',
      workspaceId: 'ws-1',
      kind: 'decision',
      title: 'Quy định bảo hành động cơ quạt trần 24 tháng tại xưởng',
      summary: '24 tháng.',
      topicKey: 'ops:num-24',
      source: { type: 'inference', uri: 'izzi://session/n2' },
      author: 'codex',
      evidence: 'derived',
      confidence: 0.45,
    });

    // 5. Inject a dead/orphaned FTS row to simulate stale index debris.
    db.run(
      `INSERT INTO knowledge_fts(record_id, title, summary, topic_key, kind) VALUES (?, ?, ?, ?, ?)`,
      'kn-orphan-dead-id',
      'Dead title',
      'Dead summary',
      'dead:topic',
      'fact',
    );

    const before = store.getLocalGraphHealth(30);
    expect(before.staleCandidates).toBe(1);
    expect(before.duplicateCandidates).toBe(1);
    expect(before.orphanAuxRows).toBeGreaterThanOrEqual(1);
    expect(before.healthScore).toBeLessThan(100);

    const curated = store.runLocalCurator({ maxAgeDays: 30 });
    expect(curated.ok).toBe(true);
    expect(curated.stalePruned).toBe(1);
    expect(curated.duplicatesRetracted).toBe(1);
    expect(curated.orphanAuxCleaned).toBeGreaterThanOrEqual(1);
    expect(curated.healthAfter!.healthScore).toBe(100);
    expect(curated.healthAfter!.staleCandidates).toBe(0);
    expect(curated.healthAfter!.duplicateCandidates).toBe(0);
    expect(curated.healthAfter!.orphanAuxRows).toBe(0);

    // Verify exact survivors: activeRec, dupHigh, trapDung, trapStop, trapNum12, trapNum24 are untouched;
    // ONLY staleCand and dupLow were retracted!
    const byId = new Map(store.list({ includeInactive: true }).map((r) => [r.id, r]));
    expect(byId.get(activeRec.id)?.state).toBe('active');
    expect(byId.get(dupHigh.id)?.state).toBe('candidate');
    expect(byId.get(dupLow.id)?.state).toBe('retracted');
    expect(byId.get(staleCand.id)?.state).toBe('retracted');
    expect(byId.get(trapDung.id)?.state).toBe('candidate');
    expect(byId.get(trapStop.id)?.state).toBe('candidate');
    expect(byId.get(trapNum12.id)?.state).toBe('candidate');
    expect(byId.get(trapNum24.id)?.state).toBe('candidate');

    // Second run is a clean idempotent no-op.
    const second = store.runLocalCurator({ maxAgeDays: 30 });
    expect(second.stalePruned).toBe(0);
    expect(second.duplicatesRetracted).toBe(0);
    expect(second.orphanAuxCleaned).toBe(0);
    expect(second.healthAfter!.healthScore).toBe(100);
  });

  it('L6-2: IPC channels knowledge:localHealth/runLocalCurator and memory:cloudHealth/curateCloud/listProcedures/deleteProcedure reject untrusted senders', async () => {
    const nowRef = { current: new Date('2026-12-02T00:00:00.000Z') };
    const { store } = openTempStore(nowRef);
    const onMutated = vi.fn();
    registerKnowledgeIpc(store, onMutated);

    const fakeClient = {
      getMemoryHealth: vi.fn().mockResolvedValue({ status: 'ok', health: { healthScore: 95, counts: {} } }),
      curateMemory: vi.fn().mockResolvedValue({
        status: 'clean',
        duplicateInsightsSuperseded: 0,
        duplicateProceduresSuperseded: 0,
        danglingProceduresClosed: 0,
      }),
      listProcedures: vi.fn().mockResolvedValue({ status: 'ok', procedures: [] }),
      deleteProcedure: vi.fn().mockResolvedValue({ ok: true }),
    } as unknown as GraphClient;
    registerGraphIpc(fakeClient);

    const evilEvt = makeEvent('https://evil.example/exploit.html');
    const trustedEvt = makeEvent('http://localhost:5173/index.html');

    // Untrusted sender rejected across all 6 new L5–L6 IPC channels.
    expect(await ipcHandlers.get('knowledge:localHealth')!(evilEvt)).toBeNull();
    expect(await ipcHandlers.get('knowledge:runLocalCurator')!(evilEvt)).toMatchObject({
      ok: false,
      error: 'untrusted-sender',
    });
    expect(await ipcHandlers.get('memory:cloudHealth')!(evilEvt)).toMatchObject({ status: 'unauthorized' });
    expect(await ipcHandlers.get('memory:curateCloud')!(evilEvt)).toMatchObject({ status: 'unauthorized' });
    expect(await ipcHandlers.get('memory:listProcedures')!(evilEvt)).toMatchObject({ status: 'unauthorized' });
    expect(await ipcHandlers.get('memory:deleteProcedure')!(evilEvt, 'proc--1')).toMatchObject({
      ok: false,
      error: 'untrusted-sender',
    });
    expect(fakeClient.getMemoryHealth).not.toHaveBeenCalled();
    expect(fakeClient.curateMemory).not.toHaveBeenCalled();
    expect(fakeClient.listProcedures).not.toHaveBeenCalled();
    expect(fakeClient.deleteProcedure).not.toHaveBeenCalled();

    // Trusted sender succeeds cleanly.
    const localHealth = (await ipcHandlers.get('knowledge:localHealth')!(trustedEvt)) as { healthScore: number };
    expect(localHealth.healthScore).toBe(100);
    const localCurate = (await ipcHandlers.get('knowledge:runLocalCurator')!(trustedEvt)) as { ok: boolean };
    expect(localCurate.ok).toBe(true);
    // Zero mutations on empty store -> onMutated is NOT triggered.
    expect(onMutated).not.toHaveBeenCalled();

    expect(await ipcHandlers.get('memory:cloudHealth')!(trustedEvt)).toMatchObject({ status: 'ok' });
    expect(await ipcHandlers.get('memory:curateCloud')!(trustedEvt)).toMatchObject({ status: 'clean' });
    expect(await ipcHandlers.get('memory:listProcedures')!(trustedEvt)).toMatchObject({ status: 'ok' });
    expect(await ipcHandlers.get('memory:deleteProcedure')!(trustedEvt, 'proc--1')).toEqual({ ok: true });
  });

  it('L6-3 (Round 2): isolates role-scope candidates across agents, blocks forward clock-skew mass prune, cleans FTS on retract, and fires onMutated when curator mutates', async () => {
    const nowRef = { current: new Date('2026-12-03T00:00:00.000Z') };
    const { store } = openTempStore(nowRef);

    // 1. Cross-agent role-scope candidates with identical titles MUST NOT dedupe each other.
    const roleA = store.capture({
      scope: 'role',
      agent: 'builder',
      kind: 'lesson',
      title: 'Luôn chạy kiểm thử hồi quy trước khi hợp nhất nhánh mới',
      summary: 'Bài học dành riêng cho builder.',
      topicKey: 'role:builder-test',
      source: { type: 'inference', uri: 'izzi://session/r-a' },
      author: 'builder',
      evidence: 'derived',
      confidence: 0.7,
    });
    const roleB = store.capture({
      scope: 'role',
      agent: 'reviewer',
      kind: 'lesson',
      title: 'Luôn chạy kiểm thử hồi quy trước khi hợp nhất nhánh mới',
      summary: 'Bài học dành riêng cho reviewer.',
      topicKey: 'role:reviewer-test',
      source: { type: 'inference', uri: 'izzi://session/r-b' },
      author: 'reviewer',
      evidence: 'derived',
      confidence: 0.6,
    });
    expect(store.getLocalGraphHealth(30).duplicateCandidates).toBe(0);

    // 2. Ordinary user retract immediately removes FTS row -> zero orphanAuxRows inflation!
    store.retract(roleB.id, 'user', 'Not needed');
    expect(store.getLocalGraphHealth(30).orphanAuxRows).toBe(0);

    // 3. Forward clock-skew guard: jumping clock to 2028 (>180d past newest record) refuses mass wipe!
    nowRef.current = new Date('2028-06-01T00:00:00.000Z');
    const skewCurate = store.runLocalCurator({ maxAgeDays: 30 });
    expect(skewCurate.stalePruned).toBe(0);
    const afterSkew = new Map(store.list({ includeInactive: true }).map((r) => [r.id, r]));
    expect(afterSkew.get(roleA.id)?.state).toBe('candidate');

    // 4. Advance normally by 45 days (<180d) and confirm IPC knowledge:runLocalCurator triggers onMutated.
    nowRef.current = new Date('2027-01-17T00:00:00.000Z');
    const onMutated = vi.fn();
    registerKnowledgeIpc(store, onMutated);
    const trustedEvt = makeEvent('http://localhost:5173/index.html');
    const ipcRes = (await ipcHandlers.get('knowledge:runLocalCurator')!(trustedEvt)) as {
      ok: boolean;
      stalePruned: number;
    };
    expect(ipcRes.ok).toBe(true);
    expect(ipcRes.stalePruned).toBe(1);
    expect(onMutated).toHaveBeenCalledTimes(1);
  });

  it('Phase 0b: enforces strict >=3-token VN L5 relevance bar (blocks generic compound collisions & prose tool hits), serializes concurrent deleteProcedure (404 idempotent), handles 429, and forwards agentId', async () => {
    // 1. Long >=4-token Vietnamese intent rejects generic 2-syllable compound collisions
    //    like "quy trình" (only 2 shared tokens) and requires >=3 shared content tokens.
    const proc = {
      id: 'proc--vn-reconcile',
      intent: 'quy trình đối soát công nợ khách hàng',
      tools: ['write_file'],
    };
    // Negative test: "Quy trình tuyển dụng nhân sự" shares "quy"+"trinh" (2 tokens) -> MUST NOT credit!
    expect(
      isProcedureRelevantToTurn(
        proc,
        new Set(['quy', 'trinh', 'tuyen', 'dung', 'nhan', 'su']),
        new Set(),
        false,
      ),
    ).toBe(false);

    // Negative test: generic prose word "file" in chat with an unrelated step MUST NOT trigger tool match!
    expect(
      isProcedureRelevantToTurn(
        proc,
        new Set(['hay', 'kiem', 'tra', 'file', 'nay']),
        new Set(['list_dir']),
        true,
      ),
    ).toBe(false);

    // Positive test: actual executed tool step matching proc.tools DOES credit.
    expect(
      isProcedureRelevantToTurn(
        proc,
        new Set(['cap', 'nhat']),
        new Set(['write', 'file']),
        true,
      ),
    ).toBe(true);

    // Positive test: >=3 shared content tokens on long Vietnamese intent DOES credit.
    expect(
      isProcedureRelevantToTurn(
        proc,
        new Set(['doi', 'soat', 'cong', 'no']),
        new Set(),
        false,
      ),
    ).toBe(true);

    // 2. GraphClient: listProcedures 429 -> rate_limited; concurrent deleteProcedure deduplicates to 1 fetch
    //    and treats HTTP 404 as idempotent ok:true; recallMemory forwards sanitized agentId & department.
    let resolveDelete!: (value: Response) => void;
    const deleteGate = new Promise<Response>((resolve) => {
      resolveDelete = resolve;
    });
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes('/api/aibase/procedures/list')) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'rate limit' }), { status: 429 }));
      }
      if (url.includes('/api/aibase/procedures/procedure/proc--dup') && init?.method === 'DELETE') {
        return deleteGate;
      }
      if (url.includes('/api/aibase/procedures/procedure/proc--gone') && init?.method === 'DELETE') {
        return Promise.resolve(new Response(JSON.stringify({ status: 'not_found' }), { status: 404 }));
      }
      if (url.includes('/api/aibase/memory/recall')) {
        return Promise.resolve(
          new Response(JSON.stringify({ status: 'ok', sessions: [], insights: [], procedures: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const fakeAuth = { getAccessToken: vi.fn().mockResolvedValue('tok-valid') } as never;
    const fakeDb = {} as never;
    const client = new GraphClient(fakeAuth, fakeDb);

    expect(await client.listProcedures(20)).toMatchObject({ status: 'rate_limited', procedures: [] });

    const p1 = client.deleteProcedure('proc--dup');
    const p2 = client.deleteProcedure('proc--dup');
    resolveDelete(new Response(JSON.stringify({ status: 'deleted' }), { status: 200 }));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    const deleteCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes('/procedure/proc--dup'));
    expect(deleteCalls).toHaveLength(1);

    // 404 on delete is idempotent ok:true.
    expect(await client.deleteProcedure('proc--gone')).toEqual({ ok: true });

    await client.recallMemory({ queryText: 'vietqr', agentId: 'Accountant', department: 'Finance' });
    const recallCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/api/aibase/memory/recall'));
    expect(String(recallCall?.[0])).toContain('agentId=accountant');
    expect(String(recallCall?.[0])).toContain('department=finance');

    expect(
      parseCloudCurateResult({
        status: 'curated',
        duplicateInsightsSuperseded: 0,
        duplicateProceduresSuperseded: 0,
        danglingProceduresClosed: 0,
        historyPruned: 7,
      }),
    ).toMatchObject({ status: 'curated', historyPruned: 7 });
  });
});
