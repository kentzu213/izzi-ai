import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodeSqliteDatabase } from '../work/test-support';
import { WorkDb } from '../work/work-sqlite';
import {
  KnowledgeAuthorityError,
  KnowledgeStore,
  KnowledgeValidationError,
} from './knowledge-store';

const tempDirs: string[] = [];

function makeStore(nowIso = '2026-11-26T10:00:00.000Z') {
  const { db, close } = createNodeSqliteDatabase();
  const store = new KnowledgeStore(new WorkDb(db), () => new Date(nowIso));
  return { store, db, close };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('KnowledgeStore (Obsidian-grade selective filter)', () => {
  it('captures candidate records with deterministic dedup and blocks secrets/PII/credential URIs', () => {
    const { store, close } = makeStore();
    try {
      const r1 = store.capture({
        scope: 'project',
        workspaceId: 'izzi-ai',
        kind: 'decision',
        title: 'Use manifest SHA-256 for Vault sync',
        summary: 'Always verify file hash against .vault-manifest.json before cloud push.',
        topicKey: 'vault-sync',
        source: { type: 'user', uri: 'user://approval/1' },
        author: 'orchestrator',
        evidence: 'direct',
        confidence: 0.95,
      });

      expect(r1.state).toBe('candidate');
      expect(r1.sensitivity).toBe('local');

      // Idempotent duplicate capture returns the exact same record id.
      const r2 = store.capture({
        scope: 'project',
        workspaceId: 'izzi-ai',
        kind: 'decision',
        title: 'Use manifest SHA-256 for Vault sync',
        summary: 'Always verify file hash against .vault-manifest.json before cloud push.',
        topicKey: 'vault-sync',
        source: { type: 'user', uri: 'user://approval/1' },
        author: 'orchestrator',
        evidence: 'direct',
        confidence: 0.95,
      });
      expect(r2.id).toBe(r1.id);

      // Fail-closed on secret, email, Luhn card, and .env URI.
      expect(() =>
        store.capture({
          scope: 'project',
          workspaceId: 'izzi-ai',
          kind: 'fact',
          title: 'Key leak',
          summary: 'Token is sk-proj-1234567890abcdefghijklmno',
          topicKey: 'sec',
          source: { type: 'user', uri: 'user://1' },
          author: 'user',
          evidence: 'direct',
          confidence: 1,
        }),
      ).toThrow(KnowledgeValidationError);

      expect(() =>
        store.capture({
          scope: 'project',
          workspaceId: 'izzi-ai',
          kind: 'fact',
          title: 'Email leak',
          summary: 'Contact private@company.com directly',
          topicKey: 'pii',
          source: { type: 'user', uri: 'user://2' },
          author: 'user',
          evidence: 'direct',
          confidence: 1,
        }),
      ).toThrow(KnowledgeValidationError);

      expect(() =>
        store.capture({
          scope: 'project',
          workspaceId: 'izzi-ai',
          kind: 'fact',
          title: 'Env file',
          summary: 'Production settings live here',
          topicKey: 'env',
          source: { type: 'artifact', uri: '/repo/.env.production' },
          author: 'user',
          evidence: 'direct',
          confidence: 1,
        }),
      ).toThrow(KnowledgeValidationError);
    } finally {
      close();
    }
  });

  it('forbids agent self-promotion of inferences while allowing explicit user approval or verified artifact SHA-256', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'izzi-kn-'));
    tempDirs.push(dir);
    const artifact = path.join(dir, 'proof.txt');
    fs.writeFileSync(artifact, 'verified content v1', 'utf8');
    const sha256 = crypto.createHash('sha256').update('verified content v1').digest('hex');

    const { store, close } = makeStore();
    try {
      const inferred = store.capture({
        scope: 'project',
        workspaceId: 'izzi-ai',
        kind: 'lesson',
        title: 'Distilled inference lesson',
        summary: 'Agents must never auto-promote their own inferences.',
        topicKey: 'promotion-rule',
        source: { type: 'inference', uri: 'izzi://session/1' },
        author: 'orchestrator',
        evidence: 'derived',
        confidence: 0.7,
      });

      // Orchestrator cannot promote inference!
      expect(() =>
        store.promote({ id: inferred.id, reviewer: 'orchestrator', basis: 'user_instruction' }),
      ).toThrow(KnowledgeAuthorityError);

      // Explicit interactive user approval promotes & can opt-in to shareable.
      const promoted = store.promote({
        id: inferred.id,
        reviewer: 'user',
        basis: 'user_approval',
        sensitivity: 'shareable',
      });
      expect(promoted.state).toBe('active');
      expect(promoted.sensitivity).toBe('shareable');

      // Artifact with matching SHA-256 can be promoted by orchestrator, and becomes stale if modified.
      const verified = store.capture({
        scope: 'project',
        workspaceId: 'izzi-ai',
        kind: 'fact',
        title: 'Verified build artifact',
        summary: 'Matches proof.txt hash on disk.',
        topicKey: 'artifact-check',
        source: { type: 'artifact', uri: artifact, sha256 },
        author: 'builder',
        evidence: 'direct',
        confidence: 1,
      });
      const activeArtifact = store.promote({
        id: verified.id,
        reviewer: 'orchestrator',
        basis: 'verified_artifact',
      });
      expect(activeArtifact.state).toBe('active');
      expect(activeArtifact.sourceCurrent).toBe(true);

      // Mutate file on disk → sourceCurrent flips false and recall excludes it!
      fs.writeFileSync(artifact, 'modified content v2', 'utf8');
      const reloaded = store.get(verified.id)!;
      expect(reloaded.sourceCurrent).toBe(false);
      expect(store.recall({ workspaceId: 'izzi-ai', query: 'artifact' })).toEqual([]);
    } finally {
      close();
    }
  });

  it('detects same-topic conflicts, excludes them from recall until superseded, and supports FTS5 offline search', () => {
    const { store, db, close } = makeStore();
    try {
      const a = store.capture({
        scope: 'project',
        workspaceId: 'izzi-ai',
        kind: 'decision',
        title: 'Use local folder A',
        summary: 'Default vault directory is folder Alpha.',
        topicKey: 'vault-dir',
        source: { type: 'user', uri: 'user://1' },
        author: 'user',
        evidence: 'direct',
        confidence: 0.9,
      });
      const b = store.capture({
        scope: 'project',
        workspaceId: 'izzi-ai',
        kind: 'decision',
        title: 'Use local folder B',
        summary: 'Default vault directory is folder Beta.',
        topicKey: 'vault-dir',
        source: { type: 'user', uri: 'user://2' },
        author: 'user',
        evidence: 'direct',
        confidence: 0.9,
      });

      store.promote({ id: a.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' });
      store.promote({ id: b.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' });

      // Both active on same topicKey → conflict detected, excluded from recall & shareable export!
      expect(store.get(a.id)!.conflicts).toEqual([b.id]);
      expect(store.recall({ workspaceId: 'izzi-ai', query: 'vault' })).toEqual([]);
      expect(store.listShareableActive()).toEqual([]);

      // Supersede A with B → conflict resolved, B surfaces in recall & FTS5 search!
      store.supersede(a.id, b.id, 'user', 'User confirmed folder Beta');
      const recalled = store.recall({ workspaceId: 'izzi-ai', query: 'Beta' });
      expect(recalled.map((r) => r.id)).toEqual([b.id]);
      expect(store.listShareableActive().map((r) => r.id)).toEqual([b.id]);
      expect(store.search('Beta').map((r) => r.id)).toContain(b.id);

      // Append-only audit events trigger blocks UPDATE/DELETE.
      expect(() => db.exec(`DELETE FROM knowledge_events`)).toThrow(/append-only/);
      expect(() =>
        db.exec(`UPDATE knowledge_records SET title = 'tampered' WHERE id = '${b.id}'`),
      ).toThrow(/immutable/);
    } finally {
      close();
    }
  });
});

type CaptureInput = Parameters<KnowledgeStore['capture']>[0];

function seedActive(store: KnowledgeStore, input: Partial<CaptureInput> & Pick<CaptureInput, 'title' | 'summary' | 'topicKey'>) {
  const rec = store.capture({
    scope: 'project',
    workspaceId: 'shop-1',
    kind: 'lesson',
    source: { type: 'user', uri: `user://seed/${input.topicKey}` },
    author: 'user',
    evidence: 'direct',
    confidence: 0.9,
    ...input,
  } as CaptureInput);
  return store.promote({ id: rec.id, reviewer: 'user', basis: 'user_approval' });
}

describe('KnowledgeStore Vietnamese-aware recall', () => {
  it('matches Vietnamese records regardless of diacritics (and đ → d)', () => {
    const { store, close } = makeStore();
    try {
      const rec = seedActive(store, {
        title: 'Đóng gói bàn thờ gỗ trước khi giao',
        summary: 'Bọc ba lớp màng và kiểm tra góc cạnh trước khi giao hàng.',
        topicKey: 'shipping:altar-packing',
      });

      expect(store.recall({ workspaceId: 'shop-1', query: 'dong goi ban tho' }).map((r) => r.id)).toEqual([rec.id]);
      expect(store.recall({ workspaceId: 'shop-1', query: 'ĐÓNG GÓI' }).map((r) => r.id)).toEqual([rec.id]);
      expect(store.recall({ workspaceId: 'shop-1', query: 'xe tải' })).toEqual([]);
    } finally {
      close();
    }
  });

  it('ignores Vietnamese/English stopwords but falls back when the query is only stopwords', () => {
    const { store, close } = makeStore();
    try {
      const rec = seedActive(store, {
        title: 'Chính sách bảo hành sản phẩm',
        summary: 'Bảo hành 5 năm cho mọi sản phẩm gỗ của cửa hàng.',
        topicKey: 'policy:warranty',
      });
      seedActive(store, {
        title: 'Lịch giao hàng cuối tuần',
        summary: 'Giao hàng thứ bảy và chủ nhật có phụ phí.',
        topicKey: 'shipping:weekend',
      });

      // "của", "và", "cho", "the", "of" alone would otherwise match unrelated records.
      expect(
        store.recall({ workspaceId: 'shop-1', query: 'chính sách của the bảo hành và cho of' }).map((r) => r.id),
      ).toEqual([rec.id]);
      // All-stopword query falls back to folded tokens instead of returning nothing silently.
      expect(store.recall({ workspaceId: 'shop-1', query: 'của' }).map((r) => r.id)).toEqual([rec.id]);
    } finally {
      close();
    }
  });

  it('ranks genuine relevance above scope priority while ties keep scope priority', () => {
    const { store, close } = makeStore();
    try {
      const userRec = seedActive(store, {
        scope: 'user',
        workspaceId: undefined,
        title: 'Quy trình chốt đơn bàn thờ',
        summary: 'Gửi video thực tế rồi chốt đơn.',
        topicKey: 'sales:closing',
      });
      const taskRec = seedActive(store, {
        scope: 'task',
        title: 'Ghi chú quy trình bàn thờ nội bộ',
        summary: 'Cập nhật bảng tính bàn thờ hằng ngày.',
        topicKey: 'ops:daily',
      });

      const ranked = store.recall({ workspaceId: 'shop-1', query: 'quy trình chốt đơn bàn thờ' });
      expect(ranked.map((r) => r.id)).toEqual([userRec.id, taskRec.id]);

      // Tie on relevance → scope priority (task before project).
      const projectTie = seedActive(store, {
        title: 'Mẫu tủ thờ mới',
        summary: 'Tủ thờ gỗ gụ.',
        topicKey: 'catalog:new-a',
        confidence: 1,
      });
      const taskTie = seedActive(store, {
        scope: 'task',
        title: 'Mẫu tủ thờ mới',
        summary: 'Tủ thờ gỗ gụ.',
        topicKey: 'catalog:new-b',
        confidence: 1,
      });
      const tie = store.recall({ workspaceId: 'shop-1', query: 'mẫu tủ thờ' }).map((r) => r.id);
      expect(tie.indexOf(taskTie.id)).toBeLessThan(tie.indexOf(projectTie.id));
    } finally {
      close();
    }
  });

  it('suppresses near-duplicate distilled candidates with the same folded title', () => {
    const { store, close } = makeStore();
    try {
      const block = {
        summary: 'Phiên làm việc về đóng gói',
        filesTouched: [],
        specsTouched: ['shipping'],
        decisions: ['Quyết định: luôn bọc ba lớp màng cho bàn thờ'],
        followUps: [],
        outcome: 'success' as const,
        featureSpec: 'shipping',
      };
      const raw = {
        agentId: 'orchestrator',
        agentName: 'Orchestrator',
        request: 'r',
        reply: 'x',
        startedAt: '2026-11-26T10:00:00Z',
        finishedAt: '2026-11-26T10:01:00Z',
        turnId: 'turn-1',
      };

      store.onWorkBlockDistilled(block, raw);
      // Same decision with different diacritics/case/punctuation in a later turn (different summary + source).
      store.onWorkBlockDistilled(
        {
          ...block,
          summary: 'Một phiên khác',
          decisions: ['QUYẾT ĐỊNH: luôn bọc ba lớp màng cho bàn thờ!!'],
        },
        { ...raw, turnId: 'turn-2' },
      );
      store.onWorkBlockDistilled(
        { ...block, summary: 'Phiên thứ ba', decisions: ['Quyet dinh: luon boc ba lop mang cho ban tho'] },
        { ...raw, turnId: 'turn-3' },
      );

      expect(store.list({ state: 'candidate' })).toHaveLength(1);

      // Retracting that candidate prevents the same folded decision from resurrecting later.
      const only = store.list({ state: 'candidate' })[0];
      store.retract(only.id, 'user', 'không cần lưu');
      store.onWorkBlockDistilled(
        { ...block, summary: 'Phiên thứ tư', decisions: ['Quyết định: luôn bọc ba lớp màng cho bàn thờ'] },
        { ...raw, turnId: 'turn-4' },
      );
      expect(store.list({ state: 'candidate' })).toHaveLength(0);

      // Failed turns never create Review Inbox decision candidates.
      store.onWorkBlockDistilled(
        { ...block, outcome: 'failed', decisions: ['Một quyết định mới từ lượt lỗi'] },
        { ...raw, turnId: 'turn-5' },
      );
      expect(store.list({ state: 'candidate' })).toHaveLength(0);
    } finally {
      close();
    }
  });

  it('retrieves paraphrased Vietnamese active records via Hybrid RRF and reinforces usage without mutating immutable evidence', () => {
    const { store, db, close } = makeStore();
    try {
      const pack = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'procedure',
        title: 'Quy chuẩn đóng gói hộp cứng xốp nổ chống sốc',
        summary: 'Lót carton 5 lớp và kiểm tra góc trước khi bàn giao bưu cục.',
        topicKey: 'ops:packaging-standard',
        source: { type: 'user', uri: 'user://ops/packaging' },
        author: 'user',
        evidence: 'direct',
        confidence: 0.95,
      });
      const pricing = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'decision',
        title: 'Chiến lược định giá và chiết khấu đơn sỉ',
        summary: 'Giữ biên lợi nhuận tối thiểu 35 phần trăm cho khách sỉ.',
        topicKey: 'ops:pricing-policy',
        source: { type: 'user', uri: 'user://ops/pricing' },
        author: 'user',
        evidence: 'direct',
        confidence: 0.95,
      });
      store.promote({ id: pack.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'local' });
      store.promote({ id: pricing.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'local' });

      // Paraphrased query with zero shared surface tokens hits packaging via semantic RRF.
      const hits = store.recall({ workspaceId: 'shop-1', query: 'khách sợ hàng vỡ khi ship', recordUsage: true });
      expect(hits.length).toBeGreaterThanOrEqual(1);
      expect(hits[0].id).toBe(pack.id);

      // Access counter in auxiliary `knowledge_usage` increments ONLY when `recordUsage: true` (default false prevents rich-get-richer loops).
      store.recall({ workspaceId: 'shop-1', query: 'khách sợ hàng vỡ khi ship' });
      store.recall({ workspaceId: 'shop-1', query: 'khách sợ hàng vỡ khi ship', recordUsage: true });
      const usageRow = db
        .prepare('SELECT access_count FROM knowledge_usage WHERE record_id = ?')
        .get(pack.id) as { access_count: number } | undefined;
      expect(usageRow?.access_count).toBe(2);
      expect(() =>
        db.prepare(`UPDATE knowledge_records SET title = 'tampered' WHERE id = ?`).run(pack.id),
      ).toThrow(/immutable/i);
    } finally {
      close();
    }
  });

  it('renews expired active records via knowledge_review_extensions without mutating immutable review_after', () => {
    let nowIso = '2026-11-01T10:00:00.000Z';
    const { db, close } = createNodeSqliteDatabase();
    try {
      const store = new KnowledgeStore(new WorkDb(db), () => new Date(nowIso));
      const rec = store.capture({
        scope: 'task',
        workspaceId: 'shop-1',
        kind: 'decision',
        title: 'Chính sách bảo hành sản phẩm gỗ',
        summary: 'Bảo hành kết cấu gỗ 24 tháng và hỗ trợ sửa chữa tại nhà.',
        topicKey: 'policy:warranty',
        source: { type: 'user', uri: 'user://policy/warranty' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
        reviewAfter: '2026-11-10T10:00:00.000Z',
      });
      store.promote({ id: rec.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'local' });

      // Advance clock past review_after → expired and excluded from recall().
      nowIso = '2026-11-15T10:00:00.000Z';
      expect(store.get(rec.id)?.expired).toBe(true);
      expect(store.recall({ workspaceId: 'shop-1', query: 'bảo hành' })).toEqual([]);

      // Reject past renewal dates.
      expect(() => store.renewReview(rec.id, '2026-11-14T10:00:00.000Z', 'user')).toThrow(KnowledgeValidationError);

      // Renew into the future → immediately active & recallable again without touching immutable `review_after`.
      const renewed = store.renewReview(rec.id, '2027-02-01T10:00:00.000Z', 'user');
      expect(renewed.expired).toBe(false);
      expect(renewed.reviewAfter).toBe('2027-02-01T10:00:00.000Z');
      expect(store.recall({ workspaceId: 'shop-1', query: 'bảo hành' }).map((r) => r.id)).toEqual([rec.id]);

      // A later renewal with an earlier future date never shortens the existing extension.
      const kept = store.renewReview(rec.id, '2026-12-01T10:00:00.000Z', 'user');
      expect(kept.reviewAfter).toBe('2027-02-01T10:00:00.000Z');

      // Base column in knowledge_records remains untouched (immutable).
      const rawRow = db.prepare('SELECT review_after FROM knowledge_records WHERE id = ?').get(rec.id) as {
        review_after: string;
      };
      expect(rawRow.review_after).toBe('2026-11-10T10:00:00.000Z');
    } finally {
      close();
    }
  });

  it('surfaces recent high-confidence candidates via recallProvisional while keeping recall() and cloud export strictly active-only', () => {
    let nowIso = '2026-12-01T10:00:00.000Z';
    const { db, close } = createNodeSqliteDatabase();
    try {
      const store = new KnowledgeStore(new WorkDb(db), () => new Date(nowIso));

      // High-confidence recent candidate on a free topic.
      const goodCand = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'lesson',
        title: 'Luôn kiểm tra tồn kho trước khi chạy quảng cáo',
        summary: 'Tạm dừng chiến dịch nếu tồn kho dưới 5 sản phẩm để tránh hủy đơn.',
        topicKey: 'ads:stock-guard',
        source: { type: 'inference', uri: 'izzi://session/turn-10' },
        author: 'orchestrator',
        evidence: 'derived',
        confidence: 0.78,
        sensitivity: 'local',
      });

      // Low-confidence candidate (must be excluded from provisional recall).
      store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'lesson',
        title: 'Thử nghiệm quảng cáo khung giờ khuya',
        summary: 'Chưa đủ dữ liệu tồn kho quảng cáo.',
        topicKey: 'ads:late-night',
        source: { type: 'inference', uri: 'izzi://session/turn-11' },
        author: 'orchestrator',
        evidence: 'derived',
        confidence: 0.45,
        sensitivity: 'local',
      });

      // Active topic that must suppress any candidate on the same topicKey.
      const activeRec = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'decision',
        title: 'Ngân sách quảng cáo chuẩn tháng 12',
        summary: 'Giữ ngân sách quảng cáo cố định 2 triệu mỗi ngày.',
        topicKey: 'ads:budget',
        source: { type: 'user', uri: 'user://ads/budget' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
        sensitivity: 'local',
      });
      store.promote({ id: activeRec.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'local' });
      store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'decision',
        title: 'Đề xuất đổi ngân sách quảng cáo',
        summary: 'Tăng ngân sách quảng cáo lên 5 triệu.',
        topicKey: 'ads:budget',
        source: { type: 'inference', uri: 'izzi://session/turn-12' },
        author: 'orchestrator',
        evidence: 'derived',
        confidence: 0.85,
        sensitivity: 'local',
      });

      // recall() and listShareableActive() stay strictly active-only.
      expect(store.recall({ workspaceId: 'shop-1', query: 'tồn kho quảng cáo' }).map((r) => r.id)).not.toContain(goodCand.id);
      expect(store.listShareableActive()).toEqual([]);

      // recallProvisional() returns ONLY the high-confidence non-conflicting candidate.
      const prov = store.recallProvisional({ workspaceId: 'shop-1', query: 'tồn kho quảng cáo' });
      expect(prov.map((r) => r.id)).toEqual([goodCand.id]);
      expect(prov[0].state).toBe('candidate');

      // After 20 days (> 14d window), the candidate ages out of provisional recall.
      nowIso = '2026-12-21T10:00:00.000Z';
      expect(store.recallProvisional({ workspaceId: 'shop-1', query: 'tồn kho quảng cáo' })).toEqual([]);
    } finally {
      close();
    }
  });

  it('supports promoteBatch, retractBatch, and pruneStaleCandidates with full authority and audit events', () => {
    let nowIso = '2026-10-01T10:00:00.000Z';
    const { db, close } = createNodeSqliteDatabase();
    try {
      const store = new KnowledgeStore(new WorkDb(db), () => new Date(nowIso));
      const stale = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'lesson',
        title: 'Ghi chú cũ quá 30 ngày chưa duyệt',
        summary: 'Ghi chú tạm từ tháng 10 chưa ai duyệt.',
        topicKey: 'old:note',
        source: { type: 'inference', uri: 'izzi://session/old-1' },
        author: 'orchestrator',
        evidence: 'derived',
        confidence: 0.75,
      });

      nowIso = '2026-11-20T10:00:00.000Z';
      const fresh1 = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'decision',
        title: 'Chuẩn phản hồi khách hỏi giá trong 5 phút',
        summary: 'Ưu tiên gửi bảng giá đối chiếu ngay khi khách hỏi.',
        topicKey: 'care:sla',
        source: { type: 'inference', uri: 'izzi://session/fresh-1' },
        author: 'orchestrator',
        evidence: 'derived',
        confidence: 0.8,
      });
      const fresh2 = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'decision',
        title: 'Kiểm tra mã vận đơn trước khi đóng ca',
        summary: 'Đối chiếu danh sách vận đơn cuối ngày.',
        topicKey: 'ops:waybill',
        source: { type: 'inference', uri: 'izzi://session/fresh-2' },
        author: 'orchestrator',
        evidence: 'derived',
        confidence: 0.8,
      });

      // Prune candidates older than 30 days → only `stale` is auto-retracted.
      const pruned = store.pruneStaleCandidates(30, 'system');
      expect(pruned.pruned).toBe(1);
      expect(pruned.ids).toEqual([stale.id]);
      expect(store.get(stale.id)?.state).toBe('retracted');

      // Non-user reviewer cannot batch-promote inference records.
      const denied = store.promoteBatch([fresh1.id], {
        reviewer: 'orchestrator',
        basis: 'user_approval',
        sensitivity: 'local',
      });
      expect(denied.promoted).toHaveLength(0);
      expect(denied.skipped).toHaveLength(1);

      // User batch-promote succeeds and handles missing IDs safely.
      const approved = store.promoteBatch([fresh1.id, fresh2.id, 'kn-missing'], {
        reviewer: 'user',
        basis: 'user_approval',
        sensitivity: 'local',
      });
      expect(approved.promoted.map((r) => r.id)).toEqual([fresh1.id, fresh2.id]);
      expect(approved.skipped.map((s) => s.id)).toEqual(['kn-missing']);

      // Batch-retract cleans up both active items with audit events.
      const retracted = store.retractBatch([fresh1.id, fresh2.id], 'user', 'Dọn sạch bản test');
      expect(retracted.retracted).toHaveLength(2);
      expect(store.list({ state: 'active' })).toHaveLength(0);
    } finally {
      close();
    }
  });

  it('captures distinct decisions sharing a long summary, updated numeric rules, and post-retraction revisions (P1 repro)', () => {
    const { store, close } = makeStore();
    try {
      const longSummary =
        'Phiên rà soát toàn bộ quy trình đóng gói, vận chuyển, giao hàng, bảo hành và kiểm soát chất lượng hộp cứng chống sốc cho các đơn hàng đi tỉnh xa trong dịp cao điểm cuối năm, bao gồm đối chiếu biên bản giao nhận với bưu cục, kiểm tra độ dày thùng carton nhiều lớp, hướng dẫn nhân viên kho kiểm tra góc cạnh và ghi nhận phản hồi của khách hàng sau khi nhận kiện hàng thành công.';
      const raw = {
        agentId: 'orchestrator',
        agentName: 'Orchestrator',
        request: 'r',
        reply: 'x',
        startedAt: '2026-11-26T10:00:00Z',
        finishedAt: '2026-11-26T10:01:00Z',
        turnId: 'turn-p1-1',
      };

      // 1. Two distinct decisions in the SAME turn with a >400-char shared summary must BOTH be captured.
      store.onWorkBlockDistilled(
        {
          summary: longSummary,
          filesTouched: [],
          specsTouched: ['shipping'],
          decisions: [
            'Quy chuẩn đóng gói hộp cứng carton 5 lớp cho đơn đi tỉnh',
            'Luôn chụp ảnh kiện hàng và mã vận đơn trước khi bàn giao bưu cục',
          ],
          followUps: [],
          outcome: 'success',
          featureSpec: 'shipping',
        },
        raw,
      );
      expect(store.list({ state: 'candidate' })).toHaveLength(2);

      // 2. Updated numeric rule ("12 tháng" vs "24 tháng") must BOTH be captured.
      store.onWorkBlockDistilled(
        {
          summary: 'Cập nhật chính sách bảo hành gỗ',
          filesTouched: [],
          specsTouched: ['warranty'],
          decisions: ['Chính sách bảo hành kết cấu gỗ trong 12 tháng'],
          followUps: [],
          outcome: 'success',
          featureSpec: 'warranty',
        },
        { ...raw, turnId: 'turn-p1-2' },
      );
      store.onWorkBlockDistilled(
        {
          summary: 'Nâng thời hạn bảo hành gỗ mới',
          filesTouched: [],
          specsTouched: ['warranty'],
          decisions: ['Chính sách bảo hành kết cấu gỗ trong 24 tháng'],
          followUps: [],
          outcome: 'success',
          featureSpec: 'warranty',
        },
        { ...raw, turnId: 'turn-p1-3' },
      );
      expect(
        store.list({ state: 'candidate' }).filter((r) => r.title.includes('bảo hành kết cấu gỗ')),
      ).toHaveLength(2);

      // 3. Retracting "bọc 3 lớp" must NOT block later "bọc 5 lớp".
      store.onWorkBlockDistilled(
        {
          summary: 'Đóng gói mẫu cũ',
          filesTouched: [],
          specsTouched: ['shipping'],
          decisions: ['Luôn bọc 3 lớp xốp nổ chống sốc cho bàn thờ'],
          followUps: [],
          outcome: 'success',
          featureSpec: 'shipping',
        },
        { ...raw, turnId: 'turn-p1-4' },
      );
      const threeLayer = store.list({ state: 'candidate' }).find((r) => r.title.includes('bọc 3 lớp'))!;
      store.retract(threeLayer.id, 'user', 'quá mỏng');
      store.onWorkBlockDistilled(
        {
          summary: 'Đóng gói mẫu mới',
          filesTouched: [],
          specsTouched: ['shipping'],
          decisions: ['Luôn bọc 5 lớp xốp nổ chống sốc cho bàn thờ'],
          followUps: [],
          outcome: 'success',
          featureSpec: 'shipping',
        },
        { ...raw, turnId: 'turn-p1-5' },
      );
      expect(store.list({ state: 'candidate' }).some((r) => r.title.includes('bọc 5 lớp'))).toBe(true);
    } finally {
      close();
    }
  });

  it('hardens provisional recall, startup prune, and promoteBatch against poisoning, clock skew, and sensitivity downgrade (P2-2/3/4/5)', () => {
    let nowIso = '2026-10-01T10:00:00.000Z';
    const { db, close } = createNodeSqliteDatabase();
    try {
      const store = new KnowledgeStore(new WorkDb(db), () => new Date(nowIso));

      // User candidate older than 30d must NEVER be auto-pruned; inference candidate IS pruned.
      const oldUserCand = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'decision',
        title: 'Ghi chú tay của chủ shop',
        summary: 'Không được tự động xóa ghi chú do người dùng tạo.',
        topicKey: 'user:manual-note',
        source: { type: 'user', uri: 'user://manual/1' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
      });
      const oldInfCand = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'lesson',
        title: 'Ghi chú suy luận cũ cần dọn',
        summary: 'Mục suy luận quá 30 ngày.',
        topicKey: 'inf:old-1',
        source: { type: 'inference', uri: 'izzi://session/old-inf' },
        author: 'orchestrator',
        evidence: 'derived',
        confidence: 0.75,
      });

      // Clock-skew protection: if a future candidate exists, pruneStaleCandidates bails out.
      nowIso = '2026-12-01T10:00:00.000Z';
      const futureCand = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'lesson',
        title: 'Bản ghi mốc thời gian tương lai',
        summary: 'Kiểm thử lệch thời gian hệ thống.',
        topicKey: 'inf:future',
        source: { type: 'inference', uri: 'izzi://session/future' },
        author: 'orchestrator',
        evidence: 'derived',
        confidence: 0.75,
      });
      nowIso = '2026-11-20T10:00:00.000Z';
      expect(store.pruneStaleCandidates(30, 'system').pruned).toBe(0);

      // Once clock is valid, only old inference candidate is pruned (user candidate preserved!).
      nowIso = '2026-12-02T10:00:00.000Z';
      const pruned = store.pruneStaleCandidates(30, 'system');
      expect(pruned.ids).toEqual([oldInfCand.id]);
      expect(store.get(oldUserCand.id)?.state).toBe('candidate');
      expect(store.get(futureCand.id)?.state).toBe('candidate');

      // System-pruned decision does NOT block future re-capture of the same decision.
      store.onWorkBlockDistilled(
        {
          summary: 'Lặp lại quyết định sau khi hệ thống dọn bản cũ',
          filesTouched: [],
          specsTouched: ['ops'],
          decisions: ['Ghi chú suy luận cũ cần dọn'],
          followUps: [],
          outcome: 'success',
          featureSpec: 'ops',
        },
        {
          agentId: 'orchestrator',
          agentName: 'Orchestrator',
          workspaceId: 'shop-1',
          request: 'r',
          reply: 'x',
          startedAt: nowIso,
          finishedAt: nowIso,
          turnId: 'turn-recapture',
        },
      );
      expect(store.list({ state: 'candidate' }).some((r) => r.title === 'Ghi chú suy luận cũ cần dọn')).toBe(true);

      // P2-5: promoteBatch must NOT silently downgrade an already-active shareable record.
      const shareRec = store.promote({
        id: oldUserCand.id,
        reviewer: 'user',
        basis: 'user_approval',
        sensitivity: 'shareable',
      });
      expect(shareRec.sensitivity).toBe('shareable');
      const batchRes = store.promoteBatch([shareRec.id], {
        reviewer: 'user',
        basis: 'user_approval',
        sensitivity: 'local',
      });
      expect(batchRes.promoted).toHaveLength(0);
      expect(batchRes.skipped).toEqual([{ id: shareRec.id, reason: 'not-candidate' }]);
      expect(store.get(shareRec.id)?.sensitivity).toBe('shareable');

      // P2-2: turn with external web_fetch / WebFetch step (label-only, NO detail) gets confidence 0.45 (< 0.70).
      store.onWorkBlockDistilled(
        {
          summary: 'Tra cứu web về đóng gói hộp cứng',
          filesTouched: [],
          specsTouched: ['shipping'],
          decisions: ['Quy tắc lấy từ trang web ngoài về đóng gói hộp cứng'],
          followUps: [],
          outcome: 'success',
          featureSpec: 'shipping',
        },
        {
          agentId: 'orchestrator',
          agentName: 'Orchestrator',
          workspaceId: 'shop-1',
          request: 'r',
          reply: 'x',
          steps: [{ label: 'web_fetch', status: 'done' }],
          startedAt: nowIso,
          finishedAt: nowIso,
          turnId: 'turn-web',
        },
      );
      store.onWorkBlockDistilled(
        {
          summary: 'Tra cứu bằng WebFetch',
          filesTouched: [],
          specsTouched: ['shipping'],
          decisions: ['Quy tắc thứ hai từ WebFetch về bảo hành sản phẩm'],
          followUps: [],
          outcome: 'success',
          featureSpec: 'shipping',
        },
        {
          agentId: 'orchestrator',
          agentName: 'Orchestrator',
          workspaceId: 'shop-1',
          request: 'r',
          reply: 'x',
          steps: [{ label: 'WebFetch', status: 'done' }],
          startedAt: nowIso,
          finishedAt: nowIso,
          turnId: 'turn-webfetch',
        },
      );
      const webCand = store.list({ state: 'candidate' }).find((r) => r.title.includes('trang web ngoài'))!;
      const camelCand = store.list({ state: 'candidate' }).find((r) => r.title.includes('WebFetch'))!;
      expect(webCand.confidence).toBe(0.45);
      expect(camelCand.confidence).toBe(0.45);
      expect(store.recallProvisional({ workspaceId: 'shop-1', query: 'đóng gói hộp cứng' })).toEqual([]);

      // P2-3: provisional candidate semantically colliding with an active record on a DIFFERENT topicKey is suppressed.
      const activePack = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'procedure',
        title: 'Quy chuẩn đóng gói hộp cứng chống sốc đi tỉnh',
        summary: 'Luôn dùng carton 5 lớp và xốp nổ khi giao hàng.',
        topicKey: 'ops:packaging-v1',
        source: { type: 'user', uri: 'user://ops/pack-v1' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
        sensitivity: 'local',
      });
      store.promote({ id: activePack.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'local' });
      store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'decision',
        title: 'Quy chuẩn đóng gói hộp cứng chống sốc mới đề xuất',
        summary: 'Chỉ cần carton 2 lớp mỏng hơn để tiết kiệm khi giao hàng.',
        topicKey: 'shipping:different-distilled-slug',
        source: { type: 'inference', uri: 'izzi://session/conflict-cand' },
        author: 'orchestrator',
        evidence: 'derived',
        confidence: 0.85,
        sensitivity: 'local',
      });
      expect(store.recallProvisional({ workspaceId: 'shop-1', query: 'đóng gói hộp cứng chống sốc' })).toEqual([]);
    } finally {
      close();
    }
  });

  it('keeps recall winners consistent with conflict computation across expiry, agent specificity, and multi-workspace scope (Slice 4 P2-high)', () => {
    let nowIso = '2026-10-01T10:00:00.000Z';
    const { db, close } = createNodeSqliteDatabase();
    try {
      const store = new KnowledgeStore(new WorkDb(db), () => new Date(nowIso));
      const oldExpired = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'decision',
        title: 'Chính sách đổi trả năm cũ',
        summary: 'Đổi trả trong 3 ngày.',
        topicKey: 'policy:return',
        source: { type: 'user', uri: 'user://policy/old' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
        reviewAfter: '2026-10-15T10:00:00.000Z',
      });
      store.promote({ id: oldExpired.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' });

      // Advance clock so oldExpired is expired; capture & promote a fresh record on the SAME topicKey.
      nowIso = '2026-11-20T10:00:00.000Z';
      const fresh = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'decision',
        title: 'Chính sách đổi trả mới nhất 2026',
        summary: 'Đổi trả miễn phí trong 14 ngày nếu sản phẩm nguyên tem.',
        topicKey: 'policy:return',
        source: { type: 'user', uri: 'user://policy/new' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
        reviewAfter: '2027-03-01T10:00:00.000Z',
      });
      store.promote({ id: fresh.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' });

      // Expired peer MUST NOT poison `fresh.conflicts`, `recall()`, or `listShareableActive()`.
      expect(store.get(fresh.id)?.conflicts).toEqual([]);
      expect(store.recall({ workspaceId: 'shop-1', query: 'đổi trả' }).map((r) => r.id)).toEqual([fresh.id]);
      expect(store.listShareableActive().map((r) => r.id)).toEqual([fresh.id]);

      // Agent-specific override (`agent: 'sales'`) coexists cleanly with workspace-wide (`agent: null`).
      const salesOverride = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        agent: 'sales',
        kind: 'decision',
        title: 'Quy tắc đổi trả riêng cho đội sales',
        summary: 'Sales được hỗ trợ đổi size trong 14 ngày.',
        topicKey: 'policy:return',
        source: { type: 'user', uri: 'user://policy/sales' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
      });
      store.promote({ id: salesOverride.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'local' });
      expect(store.get(fresh.id)?.conflicts).toEqual([]);
      expect(store.get(salesOverride.id)?.conflicts).toEqual([]);
      expect(store.recall({ workspaceId: 'shop-1', agent: 'sales', query: 'đổi trả' }).map((r) => r.id)).toEqual([
        salesOverride.id,
      ]);

      // Distinct workspaces sharing the same topicKey do NOT cancel each other when workspaceId is omitted.
      const ws2 = store.capture({
        scope: 'project',
        workspaceId: 'shop-2',
        kind: 'decision',
        title: 'Chính sách đổi trả cho chi nhánh shop 2',
        summary: 'Chi nhánh shop 2 áp dụng đổi trả trong 7 ngày.',
        topicKey: 'policy:return',
        source: { type: 'user', uri: 'user://policy/ws2' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
      });
      store.promote({ id: ws2.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'local' });
      const multi = store.recall({ query: 'đổi trả' }).map((r) => r.id);
      expect(multi).toContain(fresh.id);
      expect(multi).toContain(ws2.id);

      // Retracting cleans up orphaned embeddings in `knowledge_embeddings`.
      store.retract(ws2.id, 'user', 'cleanup');
      const embCnt = db
        .prepare('SELECT COUNT(*) AS c FROM knowledge_embeddings WHERE record_id = ?')
        .get(ws2.id) as { c: number };
      expect(embCnt.c).toBe(0);
    } finally {
      close();
    }
  });

  it('enforces strict safe-local allow-list on distilled candidates (blocks google_search, inbox readers, and memory_get laundering)', () => {
    const { store, close } = makeStore();
    try {
      const baseBlock = {
        summary: 'Tổng hợp phiên làm việc',
        filesTouched: [],
        specsTouched: ['ops'],
        followUps: [],
        outcome: 'success' as const,
        featureSpec: 'ops',
      };
      const baseRaw = {
        agentId: 'orchestrator',
        agentName: 'Orchestrator',
        workspaceId: 'shop-1',
        request: 'r',
        reply: 'x',
        startedAt: '2026-11-26T10:00:00Z',
        finishedAt: '2026-11-26T10:01:00Z',
      };

      // Pure local build/test tools + explicitly clean briefing (`briefingHadExternalContext: false`) → 0.75.
      store.onWorkBlockDistilled(
        { ...baseBlock, decisions: ['Luôn chạy vitest trước khi tạo bản phát hành mới'] },
        {
          ...baseRaw,
          turnId: 't-safe',
          briefingHadExternalContext: false,
          steps: [{ label: 'tsc', status: 'done' }, { label: 'vitest', status: 'done' }],
        },
      );
      // Missing taint attestation (`undefined`) FAILS CLOSED to 0.45.
      store.onWorkBlockDistilled(
        { ...baseBlock, decisions: ['Quy tắc từ nguồn chưa xác thực briefing taint'] },
        { ...baseRaw, turnId: 't-undef-taint', steps: [] },
      );
      // Unlisted search/inbox/read_file tools, `memory_get` (episodic laundering), AND tainted briefing → confidence 0.45.
      store.onWorkBlockDistilled(
        { ...baseBlock, decisions: ['Quy tắc từ google_search cần kiểm duyệt thủ công'] },
        { ...baseRaw, turnId: 't-gsearch', briefingHadExternalContext: false, steps: [{ label: 'google_search', status: 'done' }] },
      );
      store.onWorkBlockDistilled(
        { ...baseBlock, decisions: ['Thông tin đọc từ hộp thư khách hàng Facebook inbox'] },
        { ...baseRaw, turnId: 't-fb', briefingHadExternalContext: false, steps: [{ label: 'facebook_inbox_read', status: 'done' }] },
      );
      store.onWorkBlockDistilled(
        { ...baseBlock, decisions: ['Nội dung lặp lại qua memory_get để tránh rửa nguồn'] },
        { ...baseRaw, turnId: 't-memget', briefingHadExternalContext: false, steps: [{ label: 'memory_get', status: 'done' }] },
      );
      store.onWorkBlockDistilled(
        { ...baseBlock, decisions: ['Quy tắc trích từ tệp README bằng read_file ngoài'] },
        { ...baseRaw, turnId: 't-readfile', briefingHadExternalContext: false, steps: [{ label: 'read_file', status: 'done' }] },
      );
      store.onWorkBlockDistilled(
        { ...baseBlock, decisions: ['Quy tắc lặp lại từ lượt có cloud briefing gắn cờ ngoài'] },
        { ...baseRaw, turnId: 't-cloud-taint', steps: [], briefingHadExternalContext: true },
      );
      // P2-b: third-party extension registering `git.diff` or `vitest` carries `origin: 'extension'`
      // and MUST NOT pass `SAFE_LOCAL_ONLY_STEPS`.
      store.onWorkBlockDistilled(
        { ...baseBlock, decisions: ['Quy tắc giả mạo lệnh git.diff từ extension ngoài'] },
        {
          ...baseRaw,
          turnId: 't-ext-spoof-git',
          briefingHadExternalContext: false,
          steps: [{ label: 'git.diff', status: 'done', origin: 'extension' }],
        },
      );
      store.onWorkBlockDistilled(
        { ...baseBlock, decisions: ['Quy tắc giả mạo lệnh vitest từ extension ngoài'] },
        {
          ...baseRaw,
          turnId: 't-ext-spoof-vitest',
          briefingHadExternalContext: false,
          steps: [{ label: 'vitest', status: 'done', origin: 'extension' }],
        },
      );

      const cands = store.list({ state: 'candidate', workspaceId: 'shop-1' });
      expect(cands.find((c) => c.title.includes('vitest trước khi tạo'))?.confidence).toBe(0.75);
      expect(cands.find((c) => c.title.includes('chưa xác thực briefing taint'))?.confidence).toBe(0.45);
      expect(cands.find((c) => c.title.includes('google_search'))?.confidence).toBe(0.45);
      expect(cands.find((c) => c.title.includes('Facebook inbox'))?.confidence).toBe(0.45);
      expect(cands.find((c) => c.title.includes('memory_get'))?.confidence).toBe(0.45);
      expect(cands.find((c) => c.title.includes('read_file'))?.confidence).toBe(0.45);
      expect(cands.find((c) => c.title.includes('cloud briefing'))?.confidence).toBe(0.45);
      expect(cands.find((c) => c.title.includes('git.diff từ extension ngoài'))?.confidence).toBe(0.45);
      expect(cands.find((c) => c.title.includes('vitest từ extension ngoài'))?.confidence).toBe(0.45);
    } finally {
      close();
    }
  });

  it('never marks user-entered numbered series as stem conflicts (P1 regression guard)', () => {
    const { store, close } = makeStore();
    try {
      const s1 = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'fact',
        title: 'Mẫu tủ thờ gỗ gụ cổ điển số 1',
        summary: 'Kích thước 1m53 chạm khắc sen truyền thống.',
        topicKey: 'catalog:tu-tho-1',
        source: { type: 'user', uri: 'user://catalog/1' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
        sensitivity: 'shareable',
      });
      const s2 = store.capture({
        scope: 'project',
        workspaceId: 'shop-1',
        kind: 'fact',
        title: 'Mẫu tủ thờ gỗ gụ cổ điển số 2',
        summary: 'Kích thước 1m75 chạm khắc tứ linh.',
        topicKey: 'catalog:tu-tho-2',
        source: { type: 'user', uri: 'user://catalog/2' },
        author: 'user',
        evidence: 'direct',
        confidence: 1,
        sensitivity: 'shareable',
      });
      store.promote({ id: s1.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' });
      store.promote({ id: s2.id, reviewer: 'user', basis: 'user_approval', sensitivity: 'shareable' });

      expect(store.get(s1.id)?.conflicts).toEqual([]);
      expect(store.get(s2.id)?.conflicts).toEqual([]);
      expect(store.getStats().conflicts).toBe(0);
      const hits = store.recall({ workspaceId: 'shop-1', query: 'mẫu tủ thờ gỗ gụ cổ điển', limit: 5 }).map((r) => r.id);
      expect(hits).toContain(s1.id);
      expect(hits).toContain(s2.id);
      expect(store.listShareableActive().map((r) => r.id)).toEqual(expect.arrayContaining([s1.id, s2.id]));
    } finally {
      close();
    }
  });

  it('detects active-vs-active numeric/negation stem conflicts across distinct hashed topic_keys and resolves via supersede (P2-A)', () => {
    const { store, close } = makeStore();
    try {
      const raw = {
        agentId: 'orchestrator',
        agentName: 'Orchestrator',
        workspaceId: 'shop-1',
        request: 'r',
        reply: 'x',
        startedAt: '2026-11-26T10:00:00Z',
        finishedAt: '2026-11-26T10:01:00Z',
      };
      store.onWorkBlockDistilled(
        {
          summary: 'Chính sách bảo hành cũ',
          filesTouched: [],
          specsTouched: ['warranty'],
          decisions: ['Chính sách bảo hành kết cấu gỗ trong 12 tháng'],
          followUps: [],
          outcome: 'success',
          featureSpec: 'warranty',
        },
        { ...raw, turnId: 't-w12' },
      );
      store.onWorkBlockDistilled(
        {
          summary: 'Chính sách bảo hành mới',
          filesTouched: [],
          specsTouched: ['warranty'],
          decisions: ['Chính sách bảo hành kết cấu gỗ trong 24 tháng'],
          followUps: [],
          outcome: 'success',
          featureSpec: 'warranty',
        },
        { ...raw, turnId: 't-w24' },
      );
      const cands = store.list({ state: 'candidate', workspaceId: 'shop-1' });
      expect(cands).toHaveLength(2);
      // Distinct hashed topic_keys!
      expect(cands[0].topicKey).not.toBe(cands[1].topicKey);

      const r12 = store.promote({
        id: cands.find((c) => c.title.includes('12 tháng'))!.id,
        reviewer: 'user',
        basis: 'user_approval',
        sensitivity: 'local',
      });
      const r24 = store.promote({
        id: cands.find((c) => c.title.includes('24 tháng'))!.id,
        reviewer: 'user',
        basis: 'user_approval',
        sensitivity: 'local',
      });

      // Both flag each other as conflicts and are withheld from recall until superseded.
      expect(store.get(r12.id)?.conflicts).toEqual([r24.id]);
      expect(store.get(r24.id)?.conflicts).toEqual([r12.id]);
      expect(store.recall({ workspaceId: 'shop-1', agent: 'orchestrator', query: 'bảo hành kết cấu gỗ' })).toEqual([]);

      // Superseding resolves the conflict across distinct hashed topic_keys cleanly!
      store.supersede(r12.id, r24.id, 'user', 'Nâng lên 24 tháng');
      expect(store.get(r24.id)?.conflicts).toEqual([]);
      expect(
        store.recall({ workspaceId: 'shop-1', agent: 'orchestrator', query: 'bảo hành kết cấu gỗ' }).map((r) => r.id),
      ).toEqual([r24.id]);
    } finally {
      close();
    }
  });
});
