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
        title: 'Ghi chú quy trình nội bộ',
        summary: 'Cập nhật bảng tính hằng ngày.',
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
});
