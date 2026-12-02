import { describe, expect, it, vi } from 'vitest';
import { createNodeSqliteDatabase } from '../work/test-support';
import { WorkDb } from '../work/work-sqlite';
import {
  buildLocalConceptVector,
  computeRrfScores,
  cosineSimilarity,
  isLexicalNearDuplicate,
  LOCAL_VECTOR_DIM,
  LOCAL_VECTOR_MODEL,
  SemanticIndex,
} from './semantic-index';

function makeIndex() {
  const { db, close } = createNodeSqliteDatabase();
  const workDb = new WorkDb(db);
  const index = new SemanticIndex(workDb, () => new Date('2026-12-02T10:00:00.000Z'));
  return { index, workDb, close };
}

describe('SemanticIndex (Local Vietnamese+English Concept Vector & Hybrid RRF)', () => {
  it('retrieves paraphrased Vietnamese records with zero exact lexical overlap and rejects unrelated queries', () => {
    const { index, close } = makeIndex();
    try {
      const candidates = [
        {
          id: 'kn-pack',
          text: 'Quy chuẩn đóng gói hộp cứng xốp nổ chống sốc\npackaging\nLuôn lót carton 5 lớp trước khi gửi bưu cục.',
        },
        {
          id: 'kn-price',
          text: 'Chiến lược định giá và chiết khấu\npricing\nGiữ biên lợi nhuận tối thiểu 35 phần trăm cho đơn sỉ.',
        },
        {
          id: 'kn-db',
          text: 'Cấu hình WAL SQLite cho ứng dụng\ndatabase\nBật journal_mode WAL và kiểm tra index định kỳ.',
        },
      ];

      // Zero shared surface words between query ("khách sợ hàng vỡ khi ship") and target ("đóng gói hộp cứng xốp nổ chống sốc")
      const fragileHits = index.rankCandidates('khách sợ hàng vỡ khi ship', candidates);
      expect(fragileHits.length).toBeGreaterThanOrEqual(1);
      expect(fragileHits[0].id).toBe('kn-pack');

      // Paraphrased pricing query ("tính báo giá ưu đãi giá vốn")
      const priceHits = index.rankCandidates('báo giá ưu đãi và giá vốn', candidates);
      expect(priceHits.length).toBeGreaterThanOrEqual(1);
      expect(priceHits[0].id).toBe('kn-price');

      // Unrelated query returns no spurious hits
      const unrelated = index.rankCandidates('công thức nấu phở bò hà nội', candidates);
      expect(unrelated).toEqual([]);
    } finally {
      close();
    }
  });

  it('persists local-concept-v4 BLOBs in SQLite and coexists cleanly with optional external neural embeddings', () => {
    const { index, workDb, close } = makeIndex();
    try {
      const v1 = index.upsertLocal('rec-1', 'Đồng bộ Obsidian Vault hai chiều');
      expect(v1.length).toBe(LOCAL_VECTOR_DIM);
      expect(cosineSimilarity(v1, buildLocalConceptVector('Đồng bộ Obsidian Vault hai chiều'))).toBeCloseTo(1, 5);

      // Invalid external vectors (wrong model, too short, NaN, all-zero) are rejected fail-closed.
      expect(index.upsertExternal('rec-1', LOCAL_VECTOR_MODEL, new Array(32).fill(1), 'x')).toBe(false);
      expect(index.upsertExternal('rec-1', 'text-embedding-3-small', [1, 2, 3], 'x')).toBe(false);
      expect(index.upsertExternal('rec-1', 'text-embedding-3-small', new Array(32).fill(0), 'x')).toBe(false);
      expect(index.upsertExternal('rec-1', 'text-embedding-3-small', [Number.NaN, ...new Array(31).fill(1)], 'x')).toBe(false);

      // Valid external neural embedding coexists alongside local-concept-v4 under composite PK(record_id, model).
      const extVec1 = Array.from({ length: 32 }, (_, i) => (i === 0 ? 10 : 0.01));
      const extVec2 = Array.from({ length: 32 }, (_, i) => (i === 1 ? 10 : 0.01));
      expect(index.upsertExternal('rec-1', 'text-embedding-3-small', extVec1, 'alpha text')).toBe(true);
      expect(index.upsertExternal('rec-2', 'text-embedding-3-small', extVec2, 'beta text')).toBe(true);

      const stored = workDb.all<{ model: string }>(
        `SELECT model FROM knowledge_embeddings WHERE record_id = 'rec-1' ORDER BY model ASC`,
      );
      expect(stored.map((r) => r.model)).toEqual([LOCAL_VECTOR_MODEL, 'text-embedding-3-small']);

      // Querying with external queryVector (even unnormalized!) ranks rec-2 first via cosine similarity.
      const hits = index.rankCandidates(
        'unrelated words',
        [
          { id: 'rec-1', text: 'alpha text' },
          { id: 'rec-2', text: 'beta text' },
        ],
        {
          minCosine: 0.5,
          queryVector: {
            model: 'text-embedding-3-small',
            vector: new Float32Array(Array.from({ length: 32 }, (_, i) => (i === 1 ? 50 : 0))),
          },
        },
      );
      expect(hits).toHaveLength(1);
      expect(hits[0].id).toBe('rec-2');
      expect(hits[0].cosine).toBeGreaterThan(0.95);
    } finally {
      close();
    }
  });

  it('fuses lexical and semantic ranks via RRF and detects lexical near-duplicates', () => {
    const { index, close } = makeIndex();
    try {
      const rrf = computeRrfScores(['a', 'b', 'c'], ['b', 'a', 'd']);
      expect((rrf.get('a') ?? 0)).toBeGreaterThan(rrf.get('c') ?? 0);
      expect((rrf.get('b') ?? 0)).toBeGreaterThan(rrf.get('d') ?? 0);

      const dup = index.findNearDuplicate(
        'Quy chuẩn đóng gói hộp cứng chống sốc khi giao hàng',
        [
          { id: 'r1', text: 'Quy chuẩn đóng gói hộp cứng chống sốc khi giao hàng!' },
          { id: 'r2', text: 'Báo cáo doanh thu quý 4 theo khu vực' },
        ],
        0.9,
      );
      expect(dup?.id).toBe('r1');
      expect(dup!.cosine).toBeGreaterThan(0.9);

      // Numeric changes and negation flips are NEVER collapsed as near-duplicates.
      expect(isLexicalNearDuplicate('Bảo hành kết cấu gỗ 12 tháng', 'Bảo hành kết cấu gỗ 24 tháng')).toBe(false);
      expect(isLexicalNearDuplicate('Luôn bọc 3 lớp xốp nổ', 'Luôn bọc 5 lớp xốp nổ')).toBe(false);
      expect(isLexicalNearDuplicate('Luôn gửi báo giá công khai', 'Không gửi báo giá công khai')).toBe(false);
    } finally {
      close();
    }
  });

  it('prevents Vietnamese diacritic homograph false positives (nhé/nhẹ, lời/lỗi, tham gia/giá)', () => {
    const { index, close } = makeIndex();
    try {
      const unrelatedDocs = [
        { id: 'd1', text: 'Trả lời khách về lịch tham gia sự kiện mùa thu' },
        { id: 'd2', text: 'Ghi chú chăm sóc cây cảnh buổi sáng' },
      ];
      expect(index.rankCandidates('giúp mình nhé', unrelatedDocs)).toEqual([]);
      expect(index.rankCandidates('sửa lỗi crash', unrelatedDocs)).toEqual([]);
    } finally {
      close();
    }
  });

  it('loads cached embeddings across multiple SQL IN chunks when candidates exceed 400 rows (P2-8)', () => {
    const { index, workDb, close } = makeIndex();
    try {
      const candidates = Array.from({ length: 450 }, (_, i) => ({
        id: `rec-${i}`,
        text:
          i === 449
            ? 'Quy chuẩn đóng gói hộp cứng xốp nổ chống sốc cho kiện hàng đi tỉnh'
            : `Ghi chú nhật ký vận hành nội bộ mã số ${i}`,
      }));
      // Pre-populate embeddings for all 450 rows so rankCandidates hits chunked SQL IN (>400).
      for (const c of candidates) {
        index.upsertLocal(c.id, c.text);
      }
      const runSpy = vi.spyOn(workDb, 'run');
      const allSpy = vi.spyOn(workDb, 'all');
      const hits = index.rankCandidates('khách sợ hàng vỡ khi ship', candidates);
      expect(runSpy).not.toHaveBeenCalled();
      expect(allSpy.mock.calls.map((c) => c.length - 2)).toEqual([400, 50]);
      expect(hits.length).toBeGreaterThanOrEqual(1);
      expect(hits[0].id).toBe('rec-449');
    } finally {
      close();
    }
  });
});
