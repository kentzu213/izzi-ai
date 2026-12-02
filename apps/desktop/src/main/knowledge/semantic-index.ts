/**
 * SemanticIndex — Local-first Vietnamese + English Hybrid Semantic Vector Engine
 * & Reciprocal Rank Fusion (RRF) for `KnowledgeStore` and `EpisodicStore`.
 *
 * Architecture:
 *  - Tier A (always-on, 0ms, 100% offline, zero native deps): deterministic
 *    256-dim L2-normalized Float32 vector combining:
 *      1. Bilingual Vietnamese/English semantic concept clusters (bridges
 *         paraphrased queries with zero exact token overlap, e.g.
 *         "khách sợ hàng vỡ khi ship" ↔ "Quy chuẩn đóng gói hộp cứng xốp nổ chống sốc").
 *      2. Vietnamese diacritic-folded word unigrams + bigrams.
 *      3. Character 3-grams for morphological/typo resilience.
 *  - Tier B (optional online upgrade): cached neural embeddings stored in
 *    `knowledge_embeddings` (`WorkDb` SQLite BLOB), keyed by content SHA-256 so
 *    unchanged records are never re-embedded. Automatically falls back to Tier A
 *    whenever offline or unconfigured.
 *  - Security: never embeds raw secrets/PII; callers pass redacted/gated text only.
 *
 * @module main/knowledge/semantic-index
 */

import * as crypto from 'node:crypto';
import type { WorkDb } from '../work/work-sqlite';
import { foldRecallText, recallFoldedTokens, recallQueryTokens } from '../../shared/memory-loop-types';

export const LOCAL_VECTOR_DIM = 256;
export const LOCAL_VECTOR_MODEL = 'local-concept-v2';
/** Minimum cosine similarity for a purely semantic (zero lexical overlap) match. */
export const MIN_SEMANTIC_COSINE = 0.28;
/** RRF smoothing constant (standard Cormack et al. k = 60). */
export const RRF_K = 60;
const CONCEPT_SUBSPACE_DIM = 64;
const LEXICAL_SUBSPACE_START = CONCEPT_SUBSPACE_DIM;
const LEXICAL_SUBSPACE_LEN = LOCAL_VECTOR_DIM - CONCEPT_SUBSPACE_DIM;
const CONCEPT_WEIGHT = Math.sqrt(0.62);
const LEXICAL_WEIGHT = Math.sqrt(0.38);

/**
 * Curated bilingual (Vietnamese diacritic-folded + English) semantic concept clusters.
 * Phrases/terms within the same cluster project onto shared concept axes so paraphrased
 * domain queries retrieve relevant knowledge even with zero shared surface words.
 */
const CONCEPT_CLUSTERS: ReadonlyArray<readonly string[]> = [
  // Packaging, fragile handling, shipping & logistics
  [
    'dong goi', 'hop cung', 'xop no', 'chong soc', 'vo hang', 'be vo', 'hang de vo', 'vo',
    'van chuyen', 'giao hang', 'ship', 'van don', 'buu cuc', 'carton', 'thung', 'boc hang',
    'packaging', 'fragile', 'bubble wrap', 'shipping', 'delivery', 'logistics', 'parcel',
  ],
  // Pricing, discount, margin & quoting
  [
    'gia', 'bang gia', 'dinh gia', 'bao gia', 'chiet khau', 'uu dai', 'giam gia', 'khuyen mai',
    'loi nhuan', 'bien loi nhuan', 'gia von', 'cogs', 'chi phi', 'voucher', 'combo',
    'price', 'pricing', 'discount', 'margin', 'quote', 'cost', 'profit', 'promotion',
  ],
  // Customer care, CRM, lead follow-up & closing
  [
    'khach', 'khach hang', 'tu van', 'cham soc', 'chot don', 'lead', 'crm', 'inbox', 'tin nhan',
    'phan hoi', 'ho tro', 'khieu nai', 'tu choi', 'chuyen doi', 'ban hang', 'saler',
    'customer', 'care', 'support', 'sales', 'closing', 'conversion', 'follow up',
  ],
  // Marketing, paid ads, ROAS & audience targeting
  [
    'quang cao', 'ads', 'facebook', 'meta', 'tiktok', 'chien dich', 'roas', 'cpm', 'ctr', 'cpc',
    'ngan sach', 'tiep thi', 'marketing', 'campaign', 'budget', 'targeting', 'pixel', 'funnel',
  ],
  // Content, video, script, voice & copywriting
  [
    'noi dung', 'content', 'kich ban', 'video', 'bai viet', 'livestream', 'voice', 'giong doc',
    'tts', 'long tieng', 'hook', 'caption', 'tieu de', 'seo', 'copywriting', 'script',
  ],
  // Auth, security, credentials & PII protection
  [
    'bao mat', 'bi mat', 'mat khau', 'dang nhap', 'quyen', 'xac thuc', 'token', 'jwt', 'api key',
    'secret', 'pii', 'auth', 'oauth', 'security', 'permission', 'redact', 'leak', 'lo thong tin',
  ],
  // Obsidian vault, MyGraph, wikilinks & 2-way sync
  [
    'dong bo', 'sync', 'vault', 'obsidian', 'mygraph', 'do thi', 'wikilink', 'markdown',
    'manifest', 'xung dot', 'conflict', 'offline', 'local-first', 'graph', 'ghi chu', 'note',
  ],
  // Memory, recall, context, insights & procedures
  [
    'bo nho', 'tri thuc', 'truy hoi', 'ngu canh', 'bai hoc', 'quy trinh', 'duyet', 'hop duyet',
    'memory', 'recall', 'knowledge', 'context', 'insight', 'procedure', 'episodic', 'semantic', 'fts5',
  ],
  // Database, SQLite, PostgreSQL, Supabase & migrations
  [
    'co so du lieu', 'sqlite', 'postgres', 'postgresql', 'supabase', 'database', 'schema',
    'migration', 'index', 'wal', 'query', 'sql', 'table', 'trigger', 'transaction',
  ],
  // Build, TypeScript, test, CI/CD & release
  [
    'kiem thu', 'test', 'vitest', 'build', 'tsc', 'typescript', 'vite', 'release', 'deploy',
    'ci', 'github', 'installer', 'updater', 'beta', 'rollback', 'dong goi app', 'phat hanh',
  ],
  // Errors, bugs, debugging & incident recovery
  [
    'loi', 'su co', 'khac phuc', 'sua loi', 'crash', 'timeout', 'retry', 'debug', 'error',
    'bug', 'incident', 'fix', 'fallback', 'fail-closed', 'hong', 'that bai',
  ],
  // Performance, caching, latency & egress optimization
  [
    'hieu nang', 'toc do', 'cache', 'etag', 'egress', 'toi uu', 'cham', 'lag', 'latency',
    'performance', 'optimize', 'lru', 'ttl', 'nhanh', 'nhe', 'bang thong',
  ],
  // Billing, payment, quota, credits & plans
  [
    'thanh toan', 'nap tien', 'goi cuoc', 'han muc', 'so du', 'hoa don', 'chuyen khoan', 'vietqr',
    'billing', 'quota', 'payment', 'credit', 'plan', 'balance', 'subscription', 'invoice',
  ],
  // UI, UX, design, layout, visual & accessibility
  [
    'giao dien', 'thiet ke', 'mau sac', 'bo cuc', 'nut', 'modal', 'drawer', 'mobile', 'desktop',
    'ui', 'ux', 'design', 'css', 'layout', 'theme', 'responsive', 'accessibility', 'canvas',
  ],
  // AI Agents, tools, prompts, routing & orchestration
  [
    'agent', 'cong cu', 'tool', 'hermes', 'socrates', 'orchestrator', 'prompt', 'llm', 'model',
    'streaming', 'routing', 'smartrouter', 'claude', 'codex', 'gemini', 'mcp',
  ],
  // Warranty, returns, refunds & store policies
  [
    'bao hanh', 'doi tra', 'hoan tien', 'chinh sach', 'quy dinh', 'cam ket', 'boi thuong',
    'warranty', 'refund', 'return', 'policy', 'terms', 'guarantee',
  ],
  // Inventory, warehouse, SKU & order management
  [
    'ton kho', 'kho hang', 'nhap hang', 'don hang', 'ma san pham', 'sku', 'pos', 'pancake',
    'inventory', 'stock', 'order', 'warehouse', 'san pham', 'product',
  ],
  // Scheduling, cron, background automation & tray
  [
    'lich', 'hen gio', 'tu dong', 'dinh ky', 'cron', 'schedule', 'automation', 'watchdog',
    'background', 'tray', 'chay ngam', 'tu dong hoa',
  ],
];

/** Deterministic 32-bit FNV-1a hash (fast, pure, zero external deps). */
function fnv1a(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Add a weighted feature onto two signed hash buckets within `[offset, offset + len)`. */
function projectFeatureInSlice(
  vec: Float32Array,
  offset: number,
  len: number,
  key: string,
  weight: number,
): void {
  const h1 = fnv1a(key, 0x811c9dc5);
  const h2 = fnv1a(key, 0x9e3779b1);
  const idx1 = offset + (h1 % len);
  const idx2 = offset + (h2 % len);
  const sign1 = (h1 & 0x80000000) === 0 ? 1 : -1;
  const sign2 = (h2 & 0x80000000) === 0 ? 1 : -1;
  vec[idx1] += sign1 * weight;
  vec[idx2] += sign2 * (weight * 0.5);
}

/** Normalize a contiguous slice `[start, end)` to unit L2 length and scale by `scale`. Returns true if non-zero. */
function normalizeSlice(vec: Float32Array, start: number, end: number, scale: number): boolean {
  let sumSq = 0;
  for (let i = start; i < end; i += 1) {
    sumSq += vec[i] * vec[i];
  }
  if (sumSq <= 1e-12) return false;
  const factor = scale / Math.sqrt(sumSq);
  for (let i = start; i < end; i += 1) {
    vec[i] *= factor;
  }
  return true;
}

/** Normalize a Float32Array to unit L2 length (in-place). Returns the same array. */
export function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    sumSq += vec[i] * vec[i];
  }
  if (sumSq <= 1e-12) return vec;
  const invNorm = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < vec.length; i += 1) {
    vec[i] *= invNorm;
  }
  return vec;
}

/**
 * Build a deterministic 256-dim L2-normalized semantic vector for Vietnamese/English text.
 * Uses two independently normalized orthogonal subspaces:
 *  - `[0..63]`  : orthogonal bilingual concept clusters (invariant to document length, zero cross-cluster collision).
 *  - `[64..255]`: hashed Vietnamese/English unigrams, bigrams, and character 3-grams.
 * Pure, <0.2ms per call, 100% offline.
 */
export function buildLocalConceptVector(raw: string): Float32Array {
  const vec = new Float32Array(LOCAL_VECTOR_DIM);
  const folded = foldRecallText(String(raw ?? '')).replace(/[^a-z0-9\s_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!folded) return vec;

  const padded = ` ${folded} `;
  const tokens = recallQueryTokens(folded);
  const fallbackTokens = tokens.length > 0 ? tokens : recallFoldedTokens(folded);

  // 1. Orthogonal bilingual concept subspace [0..63] (captures paraphrases with zero shared words).
  let hasConcept = false;
  for (let cid = 0; cid < CONCEPT_CLUSTERS.length && cid < CONCEPT_SUBSPACE_DIM; cid += 1) {
    const terms = CONCEPT_CLUSTERS[cid];
    let hits = 0;
    for (const term of terms) {
      if (term.includes(' ')) {
        if (padded.includes(` ${term} `)) hits += 2;
      } else if (padded.includes(` ${term} `)) {
        hits += 1;
      }
    }
    if (hits > 0) {
      hasConcept = true;
      vec[cid] = 1 + 0.45 * Math.log1p(Math.min(hits, 8));
    }
  }

  // 2. Lexical unigrams + character 3-grams + bigrams in [64..255].
  for (const tok of fallbackTokens.slice(0, 64)) {
    projectFeatureInSlice(vec, LEXICAL_SUBSPACE_START, LEXICAL_SUBSPACE_LEN, `tok:${tok}`, 1.25);
    if (tok.length >= 4 && tok.length <= 24) {
      for (let i = 0; i <= tok.length - 3; i += 1) {
        projectFeatureInSlice(vec, LEXICAL_SUBSPACE_START, LEXICAL_SUBSPACE_LEN, `tri:${tok.slice(i, i + 3)}`, 0.25);
      }
    }
  }
  for (let i = 0; i + 1 < fallbackTokens.length && i < 48; i += 1) {
    projectFeatureInSlice(
      vec,
      LEXICAL_SUBSPACE_START,
      LEXICAL_SUBSPACE_LEN,
      `bi:${fallbackTokens[i]}_${fallbackTokens[i + 1]}`,
      1.5,
    );
  }

  // Normalize each subspace independently so long documents never dilute concept signals.
  if (hasConcept) {
    const hasLex = normalizeSlice(vec, LEXICAL_SUBSPACE_START, LOCAL_VECTOR_DIM, LEXICAL_WEIGHT);
    normalizeSlice(vec, 0, CONCEPT_SUBSPACE_DIM, hasLex ? CONCEPT_WEIGHT : 1);
  } else {
    normalizeSlice(vec, LEXICAL_SUBSPACE_START, LOCAL_VECTOR_DIM, 1);
  }

  return vec;
}

/** Cosine similarity between two unit-normalized Float32Arrays (clamped to [-1, 1]). */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
  }
  return Math.max(-1, Math.min(1, dot));
}

function encodeVector(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength).slice();
}

function decodeVector(blob: Uint8Array | Buffer | ArrayBuffer | null | undefined, dim: number): Float32Array | null {
  if (!blob || dim <= 0) return null;
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  if (bytes.byteLength !== dim * 4) return null;
  // Copy into an aligned buffer so Float32Array view never throws on unaligned offsets.
  const aligned = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(aligned).set(bytes);
  return new Float32Array(aligned);
}

function contentSha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Reciprocal Rank Fusion (RRF) over lexical and semantic candidate rankings.
 * Returns a map of `id -> fusedScore` (higher is better).
 */
export function computeRrfScores(
  lexicalRankedIds: readonly string[],
  semanticRankedIds: readonly string[],
  weights: { lexical?: number; semantic?: number; k?: number } = {},
): Map<string, number> {
  const wLex = weights.lexical ?? 0.58;
  const wSem = weights.semantic ?? 0.42;
  const k = weights.k ?? RRF_K;
  const out = new Map<string, number>();

  for (let i = 0; i < lexicalRankedIds.length; i += 1) {
    const id = lexicalRankedIds[i];
    out.set(id, (out.get(id) ?? 0) + wLex / (k + i + 1));
  }
  for (let i = 0; i < semanticRankedIds.length; i += 1) {
    const id = semanticRankedIds[i];
    out.set(id, (out.get(id) ?? 0) + wSem / (k + i + 1));
  }
  return out;
}

/** Initialize the SQLite embeddings table (idempotent, compatible with better-sqlite3 & node:sqlite). */
export function ensureSemanticIndexSchema(db: WorkDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_embeddings (
      record_id TEXT NOT NULL,
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector_blob BLOB NOT NULL,
      content_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (record_id, model)
    );

    CREATE INDEX IF NOT EXISTS idx_knowledge_embeddings_model
      ON knowledge_embeddings(model);
  `);
}

interface EmbeddingRow {
  record_id: string;
  model: string;
  dim: number;
  vector_blob: Uint8Array;
  content_hash: string;
}

export class SemanticIndex {
  constructor(
    private readonly db: WorkDb,
    private readonly nowFn: () => Date = () => new Date(),
  ) {
    ensureSemanticIndexSchema(this.db);
  }

  /** Synchronously upsert the offline `local-concept-v1` vector for a record (skips if hash unchanged). */
  upsertLocal(recordId: string, text: string): Float32Array {
    const hash = contentSha256(text);
    const existing = this.db.get<EmbeddingRow>(
      `SELECT record_id, model, dim, vector_blob, content_hash
       FROM knowledge_embeddings
       WHERE record_id = ? AND model = ?`,
      recordId,
      LOCAL_VECTOR_MODEL,
    );
    if (existing && existing.content_hash === hash) {
      const decoded = decodeVector(existing.vector_blob, existing.dim);
      if (decoded) return decoded;
    }

    const vec = buildLocalConceptVector(text);
    this.db.run(
      `INSERT INTO knowledge_embeddings(record_id, model, dim, vector_blob, content_hash, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(record_id, model) DO UPDATE SET
         dim = excluded.dim,
         vector_blob = excluded.vector_blob,
         content_hash = excluded.content_hash,
         updated_at = excluded.updated_at`,
      recordId,
      LOCAL_VECTOR_MODEL,
      vec.length,
      encodeVector(vec),
      hash,
      this.nowFn().toISOString(),
    );
    return vec;
  }

  /** Optional online upgrade: persist a precomputed neural embedding vector (e.g. text-embedding-3-small). */
  upsertExternal(recordId: string, model: string, rawVector: readonly number[], text: string): boolean {
    if (!model || model === LOCAL_VECTOR_MODEL || !Array.isArray(rawVector) || rawVector.length < 16 || rawVector.length > 4096) {
      return false;
    }
    const vec = new Float32Array(rawVector.length);
    let sumSq = 0;
    for (let i = 0; i < rawVector.length; i += 1) {
      const v = rawVector[i];
      if (typeof v !== 'number' || !Number.isFinite(v)) return false;
      vec[i] = v;
      sumSq += v * v;
    }
    if (sumSq <= 1e-12) return false;
    l2Normalize(vec);
    this.db.run(
      `INSERT INTO knowledge_embeddings(record_id, model, dim, vector_blob, content_hash, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(record_id, model) DO UPDATE SET
         dim = excluded.dim,
         vector_blob = excluded.vector_blob,
         content_hash = excluded.content_hash,
         updated_at = excluded.updated_at`,
      recordId,
      model,
      vec.length,
      encodeVector(vec),
      contentSha256(text),
      this.nowFn().toISOString(),
    );
    return true;
  }

  /**
   * Score a candidate set of records against `query` using cached vectors (auto-backfilling
   * any unindexed candidate via `local-concept-v1` without overwriting neural embeddings).
   * Returns matches with `cosine >= minCosine` sorted descending by cosine similarity.
   */
  rankCandidates(
    query: string,
    candidates: ReadonlyArray<{ id: string; text: string }>,
    opts: { minCosine?: number; queryVector?: { model: string; vector: Float32Array } } = {},
  ): Array<{ id: string; cosine: number }> {
    if (candidates.length === 0) return [];
    const minCosine = opts.minCosine ?? MIN_SEMANTIC_COSINE;
    const localQueryVec = buildLocalConceptVector(query);
    const hasLocalSignal = localQueryVec.some((v) => v !== 0);
    let normalizedExtQuery: Float32Array | null = null;
    if (opts.queryVector && opts.queryVector.model && opts.queryVector.vector.length >= 16) {
      const copy = new Float32Array(opts.queryVector.vector);
      let sumSq = 0;
      for (let i = 0; i < copy.length; i += 1) sumSq += copy[i] * copy[i];
      if (sumSq > 1e-12) {
        normalizedExtQuery = l2Normalize(copy);
      }
    }
    if (!hasLocalSignal && !normalizedExtQuery) return [];

    const localById = new Map<string, { vec: Float32Array; hash: string }>();
    const extById = new Map<string, { vec: Float32Array; hash: string }>();
    const rows = normalizedExtQuery
      ? this.db.all<EmbeddingRow>(
          `SELECT record_id, model, dim, vector_blob, content_hash
           FROM knowledge_embeddings
           WHERE model IN (?, ?)`,
          LOCAL_VECTOR_MODEL,
          opts.queryVector!.model,
        )
      : this.db.all<EmbeddingRow>(
          `SELECT record_id, model, dim, vector_blob, content_hash
           FROM knowledge_embeddings
           WHERE model = ?`,
          LOCAL_VECTOR_MODEL,
        );
    for (const row of rows) {
      const vec = decodeVector(row.vector_blob, row.dim);
      if (!vec) continue;
      if (row.model === LOCAL_VECTOR_MODEL) localById.set(row.record_id, { vec, hash: row.content_hash });
      else if (normalizedExtQuery && row.model === opts.queryVector!.model) {
        extById.set(row.record_id, { vec, hash: row.content_hash });
      }
    }

    const hits: Array<{ id: string; cosine: number }> = [];
    for (const c of candidates) {
      let cosine = 0;
      const textHash = contentSha256(c.text);
      const extEntry = extById.get(c.id);
      if (
        normalizedExtQuery &&
        extEntry &&
        extEntry.hash === textHash &&
        extEntry.vec.length === normalizedExtQuery.length
      ) {
        cosine = cosineSimilarity(normalizedExtQuery, extEntry.vec);
      } else if (hasLocalSignal) {
        const localEntry = localById.get(c.id);
        const recVec =
          localEntry && localEntry.hash === textHash
            ? localEntry.vec
            : this.upsertLocal(c.id, c.text);
        cosine = cosineSimilarity(localQueryVec, recVec);
      }
      if (cosine >= minCosine) {
        hits.push({ id: c.id, cosine });
      }
    }

    hits.sort((a, b) => b.cosine - a.cosine || a.id.localeCompare(b.id));
    return hits;
  }

  /** Find whether any existing text in `candidates` is a near-duplicate (`cosine >= threshold`). */
  findNearDuplicate(
    text: string,
    candidates: ReadonlyArray<{ id: string; text: string }>,
    threshold = 0.9,
  ): { id: string; cosine: number } | null {
    const ranked = this.rankCandidates(text, candidates, { minCosine: threshold });
    return ranked[0] ?? null;
  }
}
