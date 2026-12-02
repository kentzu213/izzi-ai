/**
 * SemanticIndex — Local-first Vietnamese + English Hybrid Semantic Vector Engine
 * & Reciprocal Rank Fusion (RRF) for `KnowledgeStore` and `EpisodicStore`.
 *
 * Architecture:
 *  - Tier A (always-on, <1ms, 100% offline, zero native deps): deterministic
 *    256-dim L2-normalized Float32 vector using two independently normalized
 *    orthogonal subspaces:
 *      1. `[0..63]`  : Orthogonal bilingual Vietnamese/English concept clusters
 *         (46% energy). Ambiguous short Vietnamese words & homographs match
 *         strictly on diacritic-preserved NFC text (`vỡ`, `giá` excluding
 *         `đánh giá`, `lỗi`, `hỏng`, `chậm`, `hộp cứng`, `bảo hành`, `đồ thị`).
 *      2. `[64..255]`: Hashed diacritic-folded unigrams, bigrams & char 3-grams
 *         (54% energy, so genuine lexical matches always beat coarse topic buckets).
 *  - Tier B (optional online upgrade): cached neural embeddings stored in
 *    `knowledge_embeddings` (`WorkDb` SQLite BLOB), keyed by `(record_id, model)`
 *    and validated by content SHA-256. Falls back to Tier A when offline.
 *  - Near-duplicate guard: `isLexicalNearDuplicate()` uses a lexical-only vector
 *    plus exact numeric-token & diacritic-safe negation-polarity matching.
 *
 * @module main/knowledge/semantic-index
 */

import * as crypto from 'node:crypto';
import type { WorkDb } from '../work/work-sqlite';
import { foldRecallText, recallFoldedTokens, recallQueryTokens } from '../../shared/memory-loop-types';

export const LOCAL_VECTOR_DIM = 256;
export const LOCAL_VECTOR_MODEL = 'local-concept-v4';
/** Minimum cosine similarity for a purely semantic (zero lexical overlap) Tier A match. */
export const MIN_SEMANTIC_COSINE = 0.34;
/**
 * Minimum cosine similarity for a Tier B neural embedding match (`text-embedding-3-small`).
 * Calibrated against Izzi backend `sessionEmbedder.ts` (unrelated Vietnamese tail ~0.13–0.26,
 * genuine unseen-domain paraphrases ~0.38–0.75).
 */
export const MIN_NEURAL_COSINE = 0.38;
/** RRF smoothing constant (standard Cormack et al. k = 60). */
export const RRF_K = 60;

const CONCEPT_SUBSPACE_DIM = 64;
const LEXICAL_SUBSPACE_START = CONCEPT_SUBSPACE_DIM;
const LEXICAL_SUBSPACE_LEN = LOCAL_VECTOR_DIM - CONCEPT_SUBSPACE_DIM;
// 46% concept / 54% lexical: sharp enough for zero-overlap paraphrases (0.46 >= 0.34),
// yet guarantees genuine lexical matches outrank coarse same-cluster matches.
const CONCEPT_WEIGHT = Math.sqrt(0.46);
const LEXICAL_WEIGHT = Math.sqrt(0.54);
const SQL_IN_CHUNK_SIZE = 400;

interface ConceptCluster {
  /** Unambiguous multi-word diacritic-folded Vietnamese phrases & specific English terms. */
  readonly folded: readonly string[];
  /** Diacritic-sensitive NFC Vietnamese terms (prevents homograph collisions). */
  readonly nfc?: readonly string[];
  /** Optional negative NFC phrase exclusions (e.g. `đánh giá` must not trigger `giá`). */
  readonly excludeNfc?: readonly string[];
  /** Optional negative folded phrase exclusions (e.g. `danh gia` must not trigger `gia ban`). */
  readonly excludeFolded?: readonly string[];
}

/**
 * Curated bilingual (Vietnamese NFC + unambiguous folded compounds + specific English)
 * semantic concept clusters. Generic umbrella words (`desktop`, `model`, `tool`, `plan`,
 * `test`, `note`, `index`, `query`, `order`, `product`, etc.) are deliberately excluded
 * to prevent coarse topic-bucket false positives.
 */
const CONCEPT_CLUSTERS: readonly ConceptCluster[] = [
  // Packaging, fragile handling, shipping & logistics
  {
    folded: [
      'dong goi', 'xop no', 'chong soc', 'vo hang', 'be vo', 'hang de vo',
      'van chuyen', 'giao hang', 'ship', 'van don', 'buu cuc', 'carton', 'boc hang',
      'packaging', 'fragile', 'bubble wrap', 'shipping', 'delivery', 'logistics', 'parcel',
    ],
    nfc: ['vỡ', 'vỡ hàng', 'bể vỡ', 'dễ vỡ', 'hộp cứng', 'xốp nổ', 'chống sốc'],
  },
  // Pricing, discount, margin & quoting
  {
    folded: [
      'bang gia', 'dinh gia', 'bao gia', 'chiet khau', 'uu dai', 'giam gia', 'khuyen mai',
      'loi nhuan', 'bien loi nhuan', 'gia von', 'cogs', 'chi phi', 'voucher', 'combo', 'gia ban',
      'price', 'pricing', 'discount', 'margin', 'quote', 'profit', 'promotion',
    ],
    nfc: ['giá bán', 'giá vốn', 'báo giá', 'giảm giá', 'bảng giá', 'định giá', 'chiết khấu'],
    excludeNfc: ['đánh giá'],
    excludeFolded: ['danh gia'],
  },
  // Customer care, CRM, lead follow-up & closing
  {
    folded: [
      'khach hang', 'tu van khach', 'cham soc khach', 'chot don', 'lead', 'crm', 'tin nhan khach',
      'khieu nai', 'chuyen doi', 'ban hang', 'saler',
      'customer care', 'sales', 'closing', 'conversion', 'follow up',
    ],
  },
  // Marketing, paid ads, ROAS & audience targeting
  {
    folded: [
      'quang cao', 'ads', 'facebook ads', 'meta ads', 'tiktok ads', 'chien dich', 'roas', 'cpm', 'ctr', 'cpc',
      'ngan sach', 'tiep thi', 'marketing', 'campaign', 'budget', 'targeting', 'pixel', 'funnel',
    ],
  },
  // Content, video, script, voice & copywriting
  {
    folded: [
      'noi dung', 'kich ban', 'video', 'bai viet', 'livestream', 'giong doc',
      'tts', 'long tieng', 'caption', 'copywriting', 'seo', 'storyboard',
    ],
  },
  // Auth, security, credentials & PII protection
  {
    folded: [
      'bao mat', 'bi mat', 'mat khau', 'dang nhap', 'xac thuc', 'jwt', 'api key',
      'secret', 'pii', 'oauth', 'security', 'permission', 'redact', 'leak', 'lo thong tin',
    ],
  },
  // Obsidian vault, MyGraph, wikilinks & 2-way sync
  {
    folded: [
      'dong bo', 'vault', 'obsidian', 'mygraph', 'wikilink', 'markdown',
      'manifest', 'xung dot', 'conflict', 'local-first',
    ],
    nfc: ['đồ thị', 'đồng bộ', 'xung đột'],
  },
  // Memory, recall, context, insights & procedures
  {
    folded: [
      'bo nho', 'tri thuc', 'truy hoi', 'ngu canh', 'bai hoc', 'hop duyet',
      'memory', 'recall', 'knowledge', 'insight', 'procedure', 'episodic', 'semantic', 'fts5',
    ],
  },
  // Database, SQLite, PostgreSQL, Supabase & migrations
  {
    folded: [
      'co so du lieu', 'sqlite', 'postgres', 'postgresql', 'supabase', 'database', 'schema',
      'migration', 'wal', 'sql', 'trigger', 'transaction',
    ],
  },
  // Build, TypeScript, CI/CD & release
  {
    folded: [
      'kiem thu', 'vitest', 'tsc', 'typescript', 'vite', 'release', 'deploy',
      'installer', 'updater', 'rollback', 'dong goi app', 'phat hanh',
    ],
  },
  // Errors, bugs, debugging & incident recovery
  {
    folded: [
      'su co', 'khac phuc', 'sua loi', 'gap loi', 'bao loi', 'crash', 'timeout', 'retry', 'debug',
      'incident', 'fallback', 'fail-closed', 'that bai', 'bi hong',
    ],
    nfc: ['lỗi', 'hỏng', 'sự cố', 'sửa lỗi'],
  },
  // Performance, caching, latency & egress optimization
  {
    folded: [
      'hieu nang', 'toc do', 'cache', 'etag', 'egress', 'toi uu', 'chay cham', 'lag', 'latency',
      'performance', 'optimize', 'lru', 'ttl', 'bang thong',
    ],
    nfc: ['chậm', 'hiệu năng', 'tốc độ', 'tối ưu'],
  },
  // Billing, payment, quota, credits & plans
  {
    folded: [
      'thanh toan', 'nap tien', 'goi cuoc', 'han muc', 'so du', 'hoa don', 'chuyen khoan', 'vietqr',
      'billing', 'quota', 'payment', 'credit', 'balance', 'subscription', 'invoice',
    ],
  },
  // UI, UX, layout, visual & accessibility
  {
    folded: [
      'giao dien', 'thiet ke', 'mau sac', 'bo cuc', 'modal', 'drawer',
      'css', 'layout', 'theme', 'responsive', 'accessibility', 'canvas',
    ],
  },
  // AI Agents, prompts, routing & orchestration
  {
    folded: [
      'hermes', 'socrates', 'orchestrator', 'prompt', 'llm',
      'streaming', 'smartrouter', 'claude', 'codex', 'gemini', 'mcp',
    ],
  },
  // Warranty, returns, refunds & store policies
  {
    folded: [
      'doi tra', 'hoan tien', 'chinh sach', 'quy dinh', 'cam ket', 'boi thuong',
      'warranty', 'refund', 'guarantee',
    ],
    nfc: ['bảo hành', 'đổi trả', 'hoàn tiền', 'chính sách'],
  },
  // Inventory, warehouse, SKU & POS management
  {
    folded: [
      'ton kho', 'kho hang', 'nhap hang', 'don hang', 'ma san pham', 'sku', 'pos', 'pancake',
      'inventory', 'warehouse',
    ],
  },
  // Scheduling, cron, background automation & tray
  {
    folded: [
      'len lich', 'hen gio', 'tu dong', 'dinh ky', 'cron', 'schedule', 'automation', 'watchdog',
      'tray', 'chay ngam', 'tu dong hoa',
    ],
  },
];

/**
 * Diacritic-safe negation detection for Vietnamese (accented + unaccented `khong <word>`)
 * and English: avoids false positives on `cam kết`, `cạnh tranh`, `dùng`, `ăn no`.
 */
const NEGATION_RE =
  /(?:^|[^\p{L}\p{N}])(?:không|chưa|đừng|cấm|tránh|khong(?=\s+[\p{L}\p{N}])|never|not|don't|dont|cannot|can't|avoid|no\s+(?:longer|more|need|allow|use|push|auto|send|share))(?=$|[^\p{L}\p{N}])/iu;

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

/** Normalize NFC lowercase text padded with spaces so Unicode token boundaries stay exact. */
function paddedNfcLower(raw: string): string {
  const cleaned = String(raw ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? ` ${cleaned} ` : '';
}

/**
 * Build a deterministic 256-dim L2-normalized semantic vector for Vietnamese/English text.
 * Uses two independently normalized orthogonal subspaces:
 *  - `[0..63]`  : orthogonal bilingual concept clusters (46% energy, diacritic-safe NFC + folded compounds).
 *  - `[64..255]`: hashed Vietnamese/English unigrams, bigrams, and character 3-grams (54% energy).
 * Pure, <0.2ms per call, 100% offline.
 */
export function buildLocalConceptVector(raw: string): Float32Array {
  const vec = new Float32Array(LOCAL_VECTOR_DIM);
  const rawStr = String(raw ?? '');
  const folded = foldRecallText(rawStr).replace(/[^a-z0-9\s_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!folded) return vec;

  const paddedFolded = ` ${folded} `;
  const paddedNfc = paddedNfcLower(rawStr);
  const tokens = recallQueryTokens(folded);
  const fallbackTokens = tokens.length > 0 ? tokens : recallFoldedTokens(folded);

  // 1. Orthogonal bilingual concept subspace [0..63] (captures paraphrases with zero shared words).
  let hasConcept = false;
  for (let cid = 0; cid < CONCEPT_CLUSTERS.length && cid < CONCEPT_SUBSPACE_DIM; cid += 1) {
    const cluster = CONCEPT_CLUSTERS[cid];
    let foldedText = paddedFolded;
    if (cluster.excludeFolded) {
      for (const ex of cluster.excludeFolded) {
        foldedText = foldedText.split(` ${ex} `).join(' ');
      }
    }
    let nfcText = paddedNfc;
    if (cluster.excludeNfc && nfcText) {
      for (const ex of cluster.excludeNfc) {
        nfcText = nfcText.split(` ${ex} `).join(' ');
      }
    }
    let hits = 0;
    for (const term of cluster.folded) {
      if (foldedText.includes(` ${term} `)) {
        hits += term.includes(' ') ? 2 : 1;
      }
    }
    if (cluster.nfc && nfcText) {
      for (const term of cluster.nfc) {
        if (nfcText.includes(` ${term} `)) {
          hits += term.includes(' ') ? 2 : 1;
        }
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

/**
 * Lexical-only vector (zero concept subspace) for high-precision duplicate detection.
 * Includes ALL folded tokens (including digits/negation) so "12 tháng" vs "24 tháng"
 * or distinct rules in the same concept cluster are never conflated.
 */
export function buildLexicalOnlyVector(raw: string): Float32Array {
  const vec = new Float32Array(LEXICAL_SUBSPACE_LEN);
  const folded = foldRecallText(String(raw ?? '')).replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!folded) return vec;
  const tokens = folded.split(' ').filter((t) => t.length > 0).slice(0, 80);
  for (const tok of tokens) {
    projectFeatureInSlice(vec, 0, LEXICAL_SUBSPACE_LEN, `tok:${tok}`, 1.4);
    if (tok.length >= 4 && tok.length <= 24) {
      for (let i = 0; i <= tok.length - 3; i += 1) {
        projectFeatureInSlice(vec, 0, LEXICAL_SUBSPACE_LEN, `tri:${tok.slice(i, i + 3)}`, 0.2);
      }
    }
  }
  for (let i = 0; i + 1 < tokens.length && i < 64; i += 1) {
    projectFeatureInSlice(vec, 0, LEXICAL_SUBSPACE_LEN, `bi:${tokens[i]}_${tokens[i + 1]}`, 1.6);
  }
  return l2Normalize(vec);
}

function extractNumericSignature(raw: string): string {
  const matches = String(raw ?? '').match(/\d+(?:[.,]\d+)?/g);
  return matches ? matches.map((n) => n.replace(/,/g, '.')).join('|') : '';
}

export function hasNegationCue(raw: string): boolean {
  return NEGATION_RE.test(String(raw ?? '').normalize('NFC'));
}

/**
 * High-precision near-duplicate check for short decision titles:
 * requires lexical-only cosine >= `threshold`, identical numeric tokens,
 * and identical negation polarity.
 */
export function isLexicalNearDuplicate(textA: string, textB: string, threshold = 0.92): boolean {
  if (extractNumericSignature(textA) !== extractNumericSignature(textB)) return false;
  if (hasNegationCue(textA) !== hasNegationCue(textB)) return false;
  const vecA = buildLexicalOnlyVector(textA);
  const vecB = buildLexicalOnlyVector(textB);
  return cosineSimilarity(vecA, vecB) >= threshold;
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

export function encodeVector(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength).slice();
}

export function decodeVector(blob: Uint8Array | Buffer | ArrayBuffer | null | undefined, dim: number): Float32Array | null {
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

const LOCAL_MEM_CACHE_MAX = 4096;

export class SemanticIndex {
  /**
   * Bounded per-instance cache of deterministic `local-concept-v4` vectors keyed by `recordId`
   * and validated by exact `text` equality (avoids 2,000 SHA-256 + SQLite BLOB decodes per recall).
   */
  private readonly localVecCache = new Map<string, { text: string; vec: Float32Array }>();

  constructor(
    private readonly db: WorkDb,
    private readonly nowFn: () => Date = () => new Date(),
  ) {
    ensureSemanticIndexSchema(this.db);
  }

  private rememberLocalVec(recordId: string, text: string, vec: Float32Array): void {
    this.localVecCache.delete(recordId);
    while (this.localVecCache.size >= LOCAL_MEM_CACHE_MAX) {
      const oldest = this.localVecCache.keys().next().value;
      if (oldest === undefined) break;
      this.localVecCache.delete(oldest);
    }
    this.localVecCache.set(recordId, { text, vec });
  }

  /** Synchronously upsert the offline `local-concept-v4` vector for a record (skips if hash unchanged). */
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
    this.localVecCache.delete(recordId);
    return vec;
  }

  /** Delete all stored embeddings for a retracted/superseded record (prevents orphaned BLOB growth). */
  deleteRecord(recordId: string): void {
    this.localVecCache.delete(recordId);
    this.db.run(`DELETE FROM knowledge_embeddings WHERE record_id = ?`, recordId);
  }

  /** Optional online upgrade: persist a precomputed neural embedding vector (e.g. text-embedding-3-small). */
  upsertExternal(recordId: string, model: string, rawVector: readonly number[], text: string): boolean {
    if (
      !model ||
      model === LOCAL_VECTOR_MODEL ||
      !Array.isArray(rawVector) ||
      rawVector.length < 16 ||
      rawVector.length > 4096
    ) {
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

  /** Fetch cached vectors strictly for the requested `ids` (chunked `IN (...)`, bounded read). */
  private loadEmbeddingsForIds(
    ids: readonly string[],
    extModel?: string,
  ): {
    localById: Map<string, { vec: Float32Array; hash: string }>;
    extById: Map<string, { vec: Float32Array; hash: string }>;
  } {
    const localById = new Map<string, { vec: Float32Array; hash: string }>();
    const extById = new Map<string, { vec: Float32Array; hash: string }>();
    const uniqueIds = Array.from(new Set(ids));
    for (let i = 0; i < uniqueIds.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = extModel
        ? this.db.all<EmbeddingRow>(
            `SELECT record_id, model, dim, vector_blob, content_hash
             FROM knowledge_embeddings
             WHERE model IN (?, ?) AND record_id IN (${placeholders})`,
            LOCAL_VECTOR_MODEL,
            extModel,
            ...chunk,
          )
        : this.db.all<EmbeddingRow>(
            `SELECT record_id, model, dim, vector_blob, content_hash
             FROM knowledge_embeddings
             WHERE model = ? AND record_id IN (${placeholders})`,
            LOCAL_VECTOR_MODEL,
            ...chunk,
          );
      for (const row of rows) {
        const vec = decodeVector(row.vector_blob, row.dim);
        if (!vec) continue;
        if (row.model === LOCAL_VECTOR_MODEL) localById.set(row.record_id, { vec, hash: row.content_hash });
        else if (extModel && row.model === extModel) extById.set(row.record_id, { vec, hash: row.content_hash });
      }
    }
    return { localById, extById };
  }

  /**
   * Return candidate ids that do NOT yet have a current (`content_hash` matching) stored
   * embedding for `model` (chunked `IN (...)` bounded read).
   */
  listMissingOrStaleIds(
    model: string,
    candidates: ReadonlyArray<{ id: string; text: string }>,
  ): string[] {
    if (!model || candidates.length === 0) return [];
    const hashById = new Map<string, string>();
    const uniqueIds = Array.from(new Set(candidates.map((c) => c.id)));
    for (let i = 0; i < uniqueIds.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db.all<{ record_id: string; content_hash: string }>(
        `SELECT record_id, content_hash
         FROM knowledge_embeddings
         WHERE model = ? AND record_id IN (${placeholders})`,
        model,
        ...chunk,
      );
      for (const row of rows) hashById.set(row.record_id, row.content_hash);
    }
    const missing: string[] = [];
    for (const c of candidates) {
      if (hashById.get(c.id) !== contentSha256(c.text)) {
        missing.push(c.id);
      }
    }
    return missing;
  }

  /** Count stored embeddings for `model` among the supplied `ids` (chunked `IN (...)`). */
  countEmbeddingsForIds(model: string, ids: readonly string[]): number {
    if (!model || ids.length === 0) return 0;
    let total = 0;
    const uniqueIds = Array.from(new Set(ids));
    for (let i = 0; i < uniqueIds.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const row = this.db.get<{ c: number }>(
        `SELECT COUNT(*) AS c
         FROM knowledge_embeddings
         WHERE model = ? AND record_id IN (${placeholders})`,
        model,
        ...chunk,
      );
      total += Number(row?.c ?? 0);
    }
    return total;
  }

  /**
   * Score a candidate set of records against `query` using cached vectors (preferring Tier B
   * neural embeddings when `queryVector` is supplied and matches `content_hash`, and seamlessly
   * falling back per-record to Tier A `local-concept-v4` without overwriting neural embeddings).
   * Returns matches meeting their respective tier threshold sorted descending by cosine similarity.
   */
  rankCandidates(
    query: string,
    candidates: ReadonlyArray<{ id: string; text: string }>,
    opts: {
      minCosine?: number;
      extMinCosine?: number;
      queryVector?: { model: string; vector: Float32Array };
    } = {},
  ): Array<{ id: string; cosine: number; tier: 'neural' | 'local' }> {
    if (candidates.length === 0) return [];
    const minCosine = opts.minCosine ?? MIN_SEMANTIC_COSINE;
    const extMinCosine = opts.extMinCosine ?? MIN_NEURAL_COSINE;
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

    // Fast path: when scoring purely with Tier A (`!normalizedExtQuery`), only query SQLite
    // for candidates not already cached with exact text equality in `localVecCache`.
    const dbLookupIds = normalizedExtQuery
      ? candidates.map((c) => c.id)
      : candidates
          .filter((c) => {
            const mem = this.localVecCache.get(c.id);
            return !mem || mem.text !== c.text;
          })
          .map((c) => c.id);
    const { localById, extById } =
      dbLookupIds.length > 0
        ? this.loadEmbeddingsForIds(
            dbLookupIds,
            normalizedExtQuery ? opts.queryVector!.model : undefined,
          )
        : {
            localById: new Map<string, { vec: Float32Array; hash: string }>(),
            extById: new Map<string, { vec: Float32Array; hash: string }>(),
          };

    const hits: Array<{ id: string; cosine: number; tier: 'neural' | 'local' }> = [];
    for (const c of candidates) {
      let cosine = 0;
      let tier: 'neural' | 'local' = 'local';
      let threshold = minCosine;
      const extEntry = normalizedExtQuery ? extById.get(c.id) : undefined;
      if (normalizedExtQuery && extEntry && extEntry.vec.length === normalizedExtQuery.length) {
        const textHash = contentSha256(c.text);
        if (extEntry.hash === textHash) {
          cosine = cosineSimilarity(normalizedExtQuery, extEntry.vec);
          tier = 'neural';
          threshold = extMinCosine;
        } else if (hasLocalSignal) {
          const localEntry = localById.get(c.id);
          const recVec =
            localEntry && localEntry.hash === textHash
              ? localEntry.vec
              : this.upsertLocal(c.id, c.text);
          this.rememberLocalVec(c.id, c.text, recVec);
          cosine = cosineSimilarity(localQueryVec, recVec);
        }
      } else if (hasLocalSignal) {
        const mem = this.localVecCache.get(c.id);
        let recVec: Float32Array;
        if (mem && mem.text === c.text) {
          recVec = mem.vec;
        } else {
          const textHash = contentSha256(c.text);
          const localEntry = localById.get(c.id);
          recVec =
            localEntry && localEntry.hash === textHash
              ? localEntry.vec
              : this.upsertLocal(c.id, c.text);
          this.rememberLocalVec(c.id, c.text, recVec);
        }
        cosine = cosineSimilarity(localQueryVec, recVec);
      }
      if (cosine >= threshold) {
        hits.push({ id: c.id, cosine, tier });
      }
    }

    hits.sort((a, b) => b.cosine - a.cosine || a.id.localeCompare(b.id));
    return hits;
  }

  /**
   * Find whether any existing short title in `candidates` is a high-precision
   * lexical near-duplicate (identical numerics & negation polarity, lexical cosine >= threshold).
   */
  findNearDuplicate(
    title: string,
    candidates: ReadonlyArray<{ id: string; text: string }>,
    threshold = 0.92,
  ): { id: string; cosine: number } | null {
    const queryVec = buildLexicalOnlyVector(title);
    if (!queryVec.some((v) => v !== 0)) return null;
    const numSig = extractNumericSignature(title);
    const negCue = hasNegationCue(title);
    let best: { id: string; cosine: number } | null = null;
    for (const c of candidates) {
      if (extractNumericSignature(c.text) !== numSig) continue;
      if (hasNegationCue(c.text) !== negCue) continue;
      const cosine = cosineSimilarity(queryVec, buildLexicalOnlyVector(c.text));
      if (cosine >= threshold && (!best || cosine > best.cosine)) {
        best = { id: c.id, cosine };
      }
    }
    return best;
  }
}
