import { afterEach, describe, expect, it } from 'vitest';
import { createNodeSqliteDatabase } from '../work/test-support';
import { WorkDb } from '../work/work-sqlite';
import {
  EpisodicStore,
  MAX_DETAIL_CHARS,
  MAX_OBSERVATIONS,
  MAX_TITLE_CHARS,
  PRUNE_TRIGGER,
} from './episodic-store';

const NOW = '2026-12-02T10:00:00.000Z';
const closers: Array<() => void> = [];

function makeStore(nowIso = NOW) {
  const { db: driver, close } = createNodeSqliteDatabase();
  closers.push(close);
  const db = new WorkDb(driver);
  return { store: new EpisodicStore(db, () => new Date(nowIso)), db };
}

/** A non-trivial turn with no tool steps → exactly one `turn` observation. */
function recordPlainTurn(store: EpisodicStore, label: string, workspaceId?: string) {
  return store.recordTurn({
    agentId: 'sales-agent',
    workspaceId,
    request: `Phân tích báo cáo doanh thu tuần ${label}`,
    reply: `Đã tổng hợp số liệu doanh thu tuần ${label} và gửi bảng tóm tắt cho chủ shop.`,
  });
}

afterEach(() => {
  while (closers.length > 0) closers.pop()!();
});

describe('EpisodicStore — recording', () => {
  it('skips trivial smalltalk turns', () => {
    // Arrange
    const { store } = makeStore();

    // Act
    const out = store.recordTurn({ agentId: 'sales-agent', request: 'ok', reply: 'Dạ vâng.' });

    // Assert
    expect(out).toEqual([]);
    expect(store.count()).toBe(0);
  });

  it('skips turns without an agent id (fail-closed)', () => {
    const { store } = makeStore();
    const out = store.recordTurn({
      agentId: '   ',
      request: 'Lập kế hoạch đăng bài cho tuần sau',
      reply: 'Đã lập kế hoạch 5 bài đăng cho tuần sau.',
    });
    expect(out).toEqual([]);
    expect(store.count()).toBe(0);
  });

  it('records one turn plus tool and error observations with sequential seq and obs- ids', () => {
    // Arrange
    const { store, db } = makeStore();

    // Act
    const out = store.recordTurn({
      turnId: 'turn-1',
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      agentId: 'ops-agent',
      request: 'Kiểm tra tồn kho và cập nhật file báo cáo',
      reply: 'Đã đọc file tồn kho, lệnh xuất báo cáo bị lỗi.',
      steps: [
        { label: 'read_file', status: 'done', detail: 'đọc apps/inventory.csv' },
        { label: 'run_command', status: 'error', detail: 'exit code 1: permission denied' },
      ],
    });

    // Assert
    expect(out.map((o) => o.kind)).toEqual(['turn', 'tool', 'error']);
    expect(out.map((o) => o.seq)).toEqual([1, 2, 3]);
    expect(out.map((o) => o.outcome)).toEqual(['partial', 'success', 'failed']);
    for (const obs of out) {
      expect(obs.id).toMatch(/^obs-[0-9a-f-]{12}$/);
      expect(obs).toMatchObject({
        turnId: 'turn-1',
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        agentId: 'ops-agent',
        createdAt: NOW,
      });
    }
    expect(out[0].title).toBe('Kiểm tra tồn kho và cập nhật file báo cáo');
    expect(out[0].detail).toContain('Yêu cầu:');
    expect(out[0].detail).toContain('Trả lời:');
    expect(out[1]).toMatchObject({ title: 'read_file', detail: 'đọc apps/inventory.csv' });
    expect(out[2]).toMatchObject({ title: 'run_command', detail: 'exit code 1: permission denied' });
    expect(store.count()).toBe(3);
    expect(db.get<{ c: number }>('SELECT COUNT(*) AS c FROM agent_observations_fts')?.c).toBe(3);

    // A second turn continues the monotonic sequence.
    const next = recordPlainTurn(store, '48');
    expect(next[0].seq).toBe(4);
  });

  it('honors an explicit outcome and derives failed when every step errored', () => {
    const { store } = makeStore();
    const explicit = store.recordTurn({
      agentId: 'a1',
      request: 'Đăng bài quảng cáo lên fanpage',
      reply: 'Người dùng huỷ giữa chừng nên dừng lại.',
      outcome: 'abandoned',
    });
    expect(explicit[0].outcome).toBe('abandoned');

    const failed = store.recordTurn({
      agentId: 'a1',
      request: 'Đăng bài quảng cáo lên fanpage',
      reply: 'Không đăng được.',
      steps: [{ label: 'fb_post', status: 'error' }],
    });
    expect(failed[0].outcome).toBe('failed');
    expect(failed[1]).toMatchObject({ kind: 'error', detail: 'status: error', outcome: 'failed' });
  });

  it('caps tool observations at 12 per turn', () => {
    const { store } = makeStore();
    const steps = Array.from({ length: 20 }, (_, i) => ({ label: `step_${i}`, status: 'done' }));
    const out = store.recordTurn({ agentId: 'a1', request: 'Chạy pipeline', reply: 'Xong.', steps });
    expect(out).toHaveLength(13);
    expect(out.filter((o) => o.kind === 'tool')).toHaveLength(12);
  });

  it('caps title at 160 and detail at 800 characters', () => {
    const { store } = makeStore();
    const long = 'Phân tích chiến dịch quảng cáo dài '.repeat(200);
    const out = store.recordTurn({
      agentId: 'a1',
      request: long,
      reply: long,
      steps: [{ label: long, status: 'done', detail: long }],
    });
    for (const obs of out) {
      expect(obs.title.length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
      expect(obs.detail.length).toBeLessThanOrEqual(MAX_DETAIL_CHARS);
    }
  });

  it('redacts secrets and PII before anything reaches SQLite or FTS', () => {
    // Arrange
    const { store, db } = makeStore();
    const secrets = [
      'sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N',
      'khach.hang@example.com',
      '0912345678',
      'zalo.me/0987654321',
      '4111 1111 1111 1111',
    ];

    // Act
    store.recordTurn({
      agentId: 'care-agent',
      request: `Gửi tin cho khách khach.hang@example.com, SĐT 0912345678, zalo.me/0987654321`,
      reply: `Đã dùng key sk-proj-abcdefghijklmnopqrstuvwxyz123456 và thẻ 4111 1111 1111 1111`,
      steps: [
        {
          label: 'http_call',
          status: 'done',
          detail: 'Authorization eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N',
        },
      ],
    });

    // Assert
    const stored = JSON.stringify([
      db.all('SELECT title, detail FROM agent_observations'),
      db.all('SELECT title, detail FROM agent_observations_fts'),
    ]);
    for (const secret of secrets) expect(stored).not.toContain(secret);
    expect(stored).toContain('«redacted»');
  });
});

describe('EpisodicStore — search', () => {
  it('matches Vietnamese text with or without diacritics (dong goi → Đóng gói)', () => {
    // Arrange
    const { store } = makeStore();
    store.recordTurn({
      agentId: 'ops-agent',
      request: 'Đóng gói đơn hàng Tết cho khách sỉ',
      reply: 'Đã đóng gói 40 hộp quà và in phiếu giao hàng.',
    });
    recordPlainTurn(store, '47');

    // Act
    const folded = store.search('dong goi');
    const accented = store.search('đóng gói');
    const none = store.search('xyzzy khongton');

    // Assert
    expect(folded).toHaveLength(1);
    expect(folded[0].title).toBe('Đóng gói đơn hàng Tết cho khách sỉ');
    expect(accented.map((o) => o.id)).toEqual(folded.map((o) => o.id));
    expect(none).toEqual([]);
    expect(store.search('   ')).toEqual([]);
  });

  it('finds tool and error observations via FTS and folded matching', () => {
    const { store } = makeStore();
    store.recordTurn({
      agentId: 'ops-agent',
      request: 'Đồng bộ đơn Pancake',
      reply: 'Đồng bộ thất bại.',
      steps: [{ label: 'pancake_sync', status: 'error', detail: 'Lỗi xác thực khi đồng bộ đơn' }],
    });
    const errors = store.search('xac thuc', { kind: 'error' });
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe('error');
    expect(store.search('pancake_sync').some((o) => o.kind === 'error')).toBe(true);
    expect(store.search('dong bo', { kind: 'bogus' })).toEqual([]);
  });

  it('respects workspace (incl. NULL-workspace rows), agent filters and the limit clamp', () => {
    const { store } = makeStore();
    recordPlainTurn(store, 'A', 'ws-1');
    recordPlainTurn(store, 'B', 'ws-2');
    recordPlainTurn(store, 'C'); // no workspace → visible everywhere
    store.recordTurn({
      agentId: 'other-agent',
      workspaceId: 'ws-1',
      request: 'Phân tích doanh thu kênh TikTok',
      reply: 'Đã phân tích doanh thu kênh TikTok tuần này.',
    });

    const ws1 = store.search('doanh thu', { workspaceId: 'ws-1' });
    expect(ws1.map((o) => o.workspaceId).sort()).toEqual([null, 'ws-1', 'ws-1'].sort());

    const agentOnly = store.search('doanh thu', { workspaceId: 'ws-1', agentId: 'other-agent' });
    expect(agentOnly).toHaveLength(1);
    expect(agentOnly[0].agentId).toBe('other-agent');

    expect(store.search('doanh thu', { limit: 1 })).toHaveLength(1);
    expect(store.search('doanh thu', { limit: 0 })).toHaveLength(1);
    expect(store.search('doanh thu', { limit: 999 })).toHaveLength(4);
  });

  it('ranks title matches above detail-only matches', () => {
    const { store } = makeStore();
    store.recordTurn({
      agentId: 'a1',
      request: 'Viết bài đăng về khuyến mãi',
      reply: 'Bài viết có nhắc tới chính sách giao hàng miễn phí.',
    });
    store.recordTurn({
      agentId: 'a1',
      request: 'Cập nhật chính sách giao hàng',
      reply: 'Đã cập nhật trang chính sách.',
    });
    const hits = store.search('giao hang');
    expect(hits[0].title).toBe('Cập nhật chính sách giao hàng');
    expect(hits).toHaveLength(2);
  });

  it('retrieves paraphrased Vietnamese observations via semantic concept fallback even with zero lexical overlap', () => {
    const { store } = makeStore();
    store.recordTurn({
      agentId: 'ops-agent',
      request: 'Quy chuẩn đóng gói hộp cứng xốp nổ chống sốc',
      reply: 'Đã lưu hướng dẫn lót carton 5 lớp cho bưu cục.',
    });
    store.recordTurn({
      agentId: 'ops-agent',
      request: 'Lên lịch bảo trì máy chủ SQLite',
      reply: 'Chạy vacuum vào chủ nhật định kỳ.',
    });

    const semanticHits = store.search('khách sợ hàng vỡ khi ship');
    expect(semanticHits).toHaveLength(1);
    expect(semanticHits[0].title).toContain('đóng gói hộp cứng');
    expect(store.search('công thức nấu phở bò')).toEqual([]);
    // Diacritic-safe NFC concept check: "nhé" != "nhẹ", and "Trả lời:" template must NOT trigger "lỗi" (errors).
    expect(store.search('giúp mình nhé')).toEqual([]);
    expect(store.search('sửa lỗi')).toEqual([]);
  });

  it('bounds semantic fallback scanning to the 200 most recent observations (P2-7)', () => {
    const { store, db } = makeStore();
    // Seed 1 old packaging observation at seq=1, then 205 unrelated observations (seq 2..206).
    const oldTurn = store.recordTurn({
      agentId: 'ops-agent',
      request: 'Quy chuẩn đóng gói hộp cứng xốp nổ chống sốc',
      reply: 'Đã lưu hướng dẫn lót carton 5 lớp cho bưu cục.',
    })[0];
    db.transaction(() => {
      for (let seq = 2; seq <= 206; seq += 1) {
        const id = `obs-pad-${seq}`;
        db.run(
          `INSERT INTO agent_observations(id, seq, turn_id, session_id, workspace_id, agent_id, kind, title, detail, outcome, created_at)
           VALUES (?, ?, NULL, NULL, NULL, 'ops-agent', 'turn', ?, 'Ghi chú nhật ký vận hành định kỳ', 'success', ?)`,
          id,
          seq,
          `Nhật ký ca ${seq}`,
          NOW,
        );
        db.run(
          `INSERT INTO agent_observations_fts(obs_id, title, detail, agent_id, kind) VALUES (?, ?, 'Ghi chú nhật ký vận hành định kỳ', 'ops-agent', 'turn')`,
          id,
          `Nhật ký ca ${seq}`,
        );
      }
    });

    // Old seq=1 row sits outside the 200-row semantic window and has zero lexical overlap with query.
    expect(store.search('khách sợ hàng vỡ khi ship').map((o) => o.id)).not.toContain(oldTurn.id);

    // A fresh packaging turn inside the recent-200 window IS retrieved semantically.
    const freshTurn = store.recordTurn({
      agentId: 'ops-agent',
      request: 'Quy chuẩn đóng gói hộp cứng xốp nổ chống sốc bản mới',
      reply: 'Lót carton 5 lớp chắc chắn.',
    })[0];
    expect(store.search('khách sợ hàng vỡ khi ship').map((o) => o.id)).toContain(freshTurn.id);
  });

  it('deduplicates identical turns within 24h, persists vectors at write time, and supports deleteById', () => {
    const { store, db } = makeStore();
    const first = store.recordTurn({
      agentId: 'ops-agent',
      workspaceId: 'ws-1',
      request: 'Kiểm tra lịch giao hàng khu vực miền Bắc',
      reply: 'Đã xác nhận tất cả kiện hàng gửi bưu cục trước 16h.',
    });
    const dup = store.recordTurn({
      agentId: 'ops-agent',
      workspaceId: 'ws-1',
      request: 'Kiểm tra lịch giao hàng khu vực miền Bắc',
      reply: 'Đã xác nhận tất cả kiện hàng gửi bưu cục trước 16h.',
    });
    expect(dup[0].id).toBe(first[0].id);
    expect(store.count()).toBe(1);

    const embRow = db
      .prepare('SELECT COUNT(*) AS c FROM agent_observation_embeddings WHERE obs_id = ?')
      .get(first[0].id) as { c: number };
    expect(embRow.c).toBe(1);

    expect(store.deleteById(first[0].id)).toBe(true);
    expect(store.count()).toBe(0);
    expect(store.search('bưu cục')).toEqual([]);
  });
});

describe('EpisodicStore — recent / timeline / getByIds', () => {
  it('returns recent observations newest first with workspace scoping', () => {
    const { store } = makeStore();
    recordPlainTurn(store, '1', 'ws-1');
    recordPlainTurn(store, '2', 'ws-2');
    recordPlainTurn(store, '3', 'ws-1');
    expect(store.recent().map((o) => o.seq)).toEqual([3, 2, 1]);
    expect(store.recent({ workspaceId: 'ws-1' }).map((o) => o.seq)).toEqual([3, 1]);
    expect(store.recent({ limit: 1 }).map((o) => o.seq)).toEqual([3]);
  });

  it('returns a chronological window around the anchor with clamped spans', () => {
    // Arrange
    const { store } = makeStore();
    const ids = Array.from({ length: 30 }, (_, i) => recordPlainTurn(store, String(i + 1))[0].id);
    const anchor = ids[14]; // seq 15

    // Act + Assert
    expect(store.timeline(anchor, { before: 1, after: 1 }).map((o) => o.seq)).toEqual([14, 15, 16]);
    expect(store.timeline(anchor).map((o) => o.seq)).toEqual([12, 13, 14, 15, 16, 17, 18]);
    expect(store.timeline(anchor, { before: 0, after: 0 }).map((o) => o.seq)).toEqual([15]);
    const clamped = store.timeline(anchor, { before: 99, after: 99 });
    expect(clamped[0].seq).toBe(5);
    expect(clamped[clamped.length - 1].seq).toBe(25);
    expect(store.timeline(ids[0], { before: 3, after: 2 }).map((o) => o.seq)).toEqual([1, 2, 3]);
    expect(store.timeline('obs-missing')).toEqual([]);
  });

  it('refuses a timeline anchored in another workspace and skips foreign rows', () => {
    const { store } = makeStore();
    const a = recordPlainTurn(store, '1', 'ws-1')[0];
    recordPlainTurn(store, '2', 'ws-2');
    const c = recordPlainTurn(store, '3', 'ws-1')[0];
    expect(store.timeline(a.id, { workspaceId: 'ws-2' })).toEqual([]);
    expect(store.timeline(a.id, { workspaceId: 'ws-1', after: 1 }).map((o) => o.id)).toEqual([a.id, c.id]);
  });

  it('getByIds preserves requested order, skips unknown ids and caps at 20', () => {
    const { store } = makeStore();
    const ids = Array.from({ length: 25 }, (_, i) => recordPlainTurn(store, String(i))[0].id);
    const picked = store.getByIds([ids[3], 'obs-nope', ids[1], ids[3]]);
    expect(picked.map((o) => o.id)).toEqual([ids[3], ids[1]]);
    expect(store.getByIds(ids)).toHaveLength(20);
    expect(store.getByIds([])).toEqual([]);
  });

  it('redacts PII crossing the 600-char request boundary and skips self-referential memory_* tool steps', () => {
    const { store } = makeStore();
    const prefix = 'a'.repeat(590);
    const rows = store.recordTurn({
      agentId: 'socrates',
      request: `${prefix} nguyenvana@gmail.com trailing`,
      reply: 'Đã hoàn tất kiểm tra đơn hàng và xác nhận quy chuẩn đóng gói.',
      steps: [
        { label: 'memory_search', status: 'done' },
        { label: 'read_file', status: 'done', detail: 'ok' },
      ],
    });
    expect(rows).toHaveLength(2); // turn + read_file (memory_search skipped)
    expect(rows[0].detail).not.toContain('nguyenvana');
    expect(rows[0].detail).not.toContain('gmail.com');
  });
});

describe('EpisodicStore — bounded retention', () => {
  it(`prunes oldest rows and FTS entries down to ${MAX_OBSERVATIONS} once over ${PRUNE_TRIGGER}`, () => {
    // Arrange: seed exactly PRUNE_TRIGGER rows directly (seq 1..5200).
    const { store, db } = makeStore();
    db.transaction(() => {
      for (let seq = 1; seq <= PRUNE_TRIGGER; seq += 1) {
        const id = `obs-seed-${seq}`;
        db.run(
          `INSERT INTO agent_observations(id, seq, turn_id, session_id, workspace_id, agent_id, kind, title, detail, outcome, created_at)
           VALUES (?, ?, NULL, NULL, NULL, 'seed', 'turn', ?, 'seed detail', 'success', ?)`,
          id,
          seq,
          `seed ${seq}`,
          NOW,
        );
        db.run(
          `INSERT INTO agent_observations_fts(obs_id, title, detail, agent_id, kind) VALUES (?, ?, 'seed detail', 'seed', 'turn')`,
          id,
          `seed ${seq}`,
        );
      }
    });
    expect(store.count()).toBe(PRUNE_TRIGGER);

    // Act: one more turn pushes the table over the trigger.
    const added = recordPlainTurn(store, 'new');

    // Assert
    expect(added[0].seq).toBe(PRUNE_TRIGGER + 1);
    expect(store.count()).toBe(MAX_OBSERVATIONS);
    expect(db.get<{ c: number }>('SELECT COUNT(*) AS c FROM agent_observations_fts')?.c).toBe(MAX_OBSERVATIONS);
    const minSeq = db.get<{ m: number }>('SELECT MIN(seq) AS m FROM agent_observations')?.m;
    expect(minSeq).toBe(PRUNE_TRIGGER + 1 - MAX_OBSERVATIONS + 1);
    expect(store.getByIds(['obs-seed-1'])).toEqual([]);
    expect(store.getByIds([added[0].id])).toHaveLength(1);
    const orphanFts = db.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM agent_observations_fts
       WHERE obs_id NOT IN (SELECT id FROM agent_observations)`,
    );
    expect(orphanFts?.c).toBe(0);
  });

  it('does not prune at or below the trigger', () => {
    const { store } = makeStore();
    for (let i = 0; i < 5; i += 1) recordPlainTurn(store, String(i));
    expect(store.count()).toBe(5);
  });
});
