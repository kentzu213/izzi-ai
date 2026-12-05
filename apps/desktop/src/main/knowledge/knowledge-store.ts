/**
 * KnowledgeStore — local SQLite canonical knowledge store matching the Obsidian
 * `project-memory` (`memory_store.py`) filter inside Izzi AI App.
 *
 * Uses `WorkDb` (`WorkSqliteDatabase`) so production shares `DatabaseManager`'s
 * single WAL `better-sqlite3` connection while unit tests execute real SQL +
 * triggers + FTS5 on Node's built-in `node:sqlite`.
 *
 * Invariants enforced at the SQL & service boundary:
 *  - Fail-closed secret & PII gate (blocks API keys, JWTs, emails, Luhn cards,
 *    and credential-bearing URIs).
 *  - Evidence immutability trigger on `knowledge_records` + append-only triggers
 *    on `knowledge_events`.
 *  - Deterministic SHA-256 `digest` deduplication.
 *  - Explicit promotion authority: inferences can NEVER be self-promoted by an
 *    agent; only interactive user approval (`reviewer: 'user'`) or matching file
 *    SHA-256 / direct user instruction activates a record.
 *  - Effective recall excludes candidates, superseded/retracted, expired, stale
 *    file-hash, and unresolved same-topic conflicts.
 *
 * @module main/knowledge/knowledge-store
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tableColumns, type WorkDb } from '../work/work-sqlite';
import {
  KNOWLEDGE_EVIDENCE_TYPES,
  KNOWLEDGE_KINDS,
  KNOWLEDGE_RELATION_TYPES,
  KNOWLEDGE_SCOPES,
  KNOWLEDGE_SENSITIVITIES,
  KNOWLEDGE_SOURCE_TYPES,
  type KnowledgeCaptureInput,
  type KnowledgeEvidenceType,
  type KnowledgeKind,
  type KnowledgePromoteInput,
  type KnowledgeRecord,
  type KnowledgeRelation,
  type KnowledgeScope,
  type KnowledgeSensitivity,
  type KnowledgeSourceType,
  type KnowledgeState,
  type KnowledgeStats,
  type LocalCuratorResult,
  type LocalKnowledgeHealthSummary,
} from '../../shared/knowledge-types';
import {
  containsSensitiveMaterial,
  redactSensitiveText,
  validateSourceUri,
} from '../../shared/secret-pii-gate';
import {
  foldRecallText,
  recallFoldedTokens,
  recallQueryTokens,
  type SessionMemoryWriteInput,
} from '../../shared/memory-loop-types';
import type { AgentSessionInput } from '../agents/agent-session-graph';
import type { SessionCandidateHook } from '../agents/session-distiller';
import {
  MIN_NEURAL_COSINE,
  MIN_SEMANTIC_COSINE,
  SemanticIndex,
  computeRrfScores,
  isLexicalNearDuplicate,
} from './semantic-index';

const SCOPE_SET = new Set<string>(KNOWLEDGE_SCOPES);
const KIND_SET = new Set<string>(KNOWLEDGE_KINDS);
const SOURCE_TYPE_SET = new Set<string>(KNOWLEDGE_SOURCE_TYPES);
const EVIDENCE_SET = new Set<string>(KNOWLEDGE_EVIDENCE_TYPES);
const SENSITIVITY_SET = new Set<string>(KNOWLEDGE_SENSITIVITIES);
const RELATION_TYPE_SET = new Set<string>(KNOWLEDGE_RELATION_TYPES);
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_RETRIEVAL_TEXT = 6_000;

const SCOPE_PRIORITY: Record<KnowledgeScope, number> = {
  task: 0,
  project: 1,
  role: 2,
  user: 3,
  'policy-reference': 4,
};

interface KnowledgeRow {
  id: string;
  digest: string;
  scope: KnowledgeScope;
  workspace_id: string | null;
  agent: string | null;
  kind: KnowledgeKind;
  title: string;
  summary: string;
  topic_key: string;
  source_type: KnowledgeSourceType;
  source_uri: string;
  source_sha256: string | null;
  author: string;
  evidence: KnowledgeEvidenceType;
  confidence: number;
  sensitivity: KnowledgeSensitivity;
  tainted?: number;
  review_after: string;
  relations_json: string;
  state: KnowledgeState;
  cloud_node_id: string | null;
  created_at: string;
  updated_at: string;
  promoted_at: string | null;
  reviewer: string | null;
  basis: string | null;
  superseded_by: string | null;
  retracted_by: string | null;
  retracted_reason: string | null;
}

export class KnowledgeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeValidationError';
  }
}

export class KnowledgeAuthorityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeAuthorityError';
  }
}

export class KnowledgeNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeNotFoundError';
  }
}

/** Initialize the canonical knowledge tables, triggers, and FTS5 index (idempotent). */
export function ensureKnowledgeSchema(db: WorkDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_records (
      id TEXT PRIMARY KEY,
      digest TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL,
      workspace_id TEXT,
      agent TEXT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      topic_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_uri TEXT NOT NULL,
      source_sha256 TEXT,
      author TEXT NOT NULL,
      evidence TEXT NOT NULL,
      confidence REAL NOT NULL,
      sensitivity TEXT NOT NULL DEFAULT 'local',
      tainted INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0, 1)),
      review_after TEXT NOT NULL,
      relations_json TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL DEFAULT 'candidate',
      cloud_node_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      promoted_at TEXT,
      reviewer TEXT,
      basis TEXT,
      superseded_by TEXT REFERENCES knowledge_records(id),
      retracted_by TEXT,
      retracted_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS knowledge_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      record_id TEXT REFERENCES knowledge_records(id),
      workspace_id TEXT,
      actor TEXT NOT NULL,
      detail_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_knowledge_partition
      ON knowledge_records(scope, workspace_id, topic_key, agent, state);
    CREATE INDEX IF NOT EXISTS idx_knowledge_state_created
      ON knowledge_records(state, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_knowledge_active_created
      ON knowledge_records(state, created_at DESC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_knowledge_conflict_lookup
      ON knowledge_records(scope, workspace_id, topic_key, state, id);

    CREATE TRIGGER IF NOT EXISTS knowledge_events_no_update
    BEFORE UPDATE ON knowledge_events
    BEGIN SELECT RAISE(ABORT, 'knowledge events are append-only'); END;

    CREATE TRIGGER IF NOT EXISTS knowledge_events_no_delete
    BEFORE DELETE ON knowledge_events
    BEGIN SELECT RAISE(ABORT, 'knowledge events are append-only'); END;

    CREATE TRIGGER IF NOT EXISTS knowledge_evidence_immutable
    BEFORE UPDATE ON knowledge_records
    WHEN OLD.digest IS NOT NEW.digest
      OR OLD.scope IS NOT NEW.scope
      OR OLD.workspace_id IS NOT NEW.workspace_id
      OR OLD.agent IS NOT NEW.agent
      OR OLD.kind IS NOT NEW.kind
      OR OLD.title IS NOT NEW.title
      OR OLD.summary IS NOT NEW.summary
      OR OLD.topic_key IS NOT NEW.topic_key
      OR OLD.source_type IS NOT NEW.source_type
      OR OLD.source_uri IS NOT NEW.source_uri
      OR OLD.source_sha256 IS NOT NEW.source_sha256
      OR OLD.author IS NOT NEW.author
      OR OLD.evidence IS NOT NEW.evidence
      OR OLD.confidence IS NOT NEW.confidence
      OR OLD.review_after IS NOT NEW.review_after
      OR OLD.relations_json IS NOT NEW.relations_json
      OR OLD.created_at IS NOT NEW.created_at
    BEGIN SELECT RAISE(ABORT, 'knowledge record evidence is immutable'); END;

    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
      record_id UNINDEXED,
      title,
      summary,
      topic_key,
      kind
    );

    -- Separate mutable tables for usage reinforcement & review renewals so
    -- knowledge_evidence_immutable on knowledge_records remains 100% intact.
    CREATE TABLE IF NOT EXISTS knowledge_usage (
      record_id TEXT PRIMARY KEY REFERENCES knowledge_records(id),
      access_count INTEGER NOT NULL DEFAULT 0,
      last_accessed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS knowledge_review_extensions (
      record_id TEXT PRIMARY KEY REFERENCES knowledge_records(id),
      extended_review_after TEXT NOT NULL,
      renewed_by TEXT NOT NULL,
      renewed_at TEXT NOT NULL
    );
  `);

  // Additive migration for pre-existing openclaw.db profiles without touching legacy triggers.
  const knowledgeCols = tableColumns(db, 'knowledge_records');
  if (!knowledgeCols.has('tainted')) {
    db.exec(`ALTER TABLE knowledge_records ADD COLUMN tainted INTEGER NOT NULL DEFAULT 0`);
  }
  // Sticky monotonic taint trigger: once tainted (<> 0), neither 0 nor NULL (UPDATE OR REPLACE) can clear it.
  // Re-create safely if older non-monotonic trigger definition exists on an upgraded DB.
  db.exec(`
    DROP TRIGGER IF EXISTS knowledge_taint_immutable;
    CREATE TRIGGER knowledge_taint_immutable
    BEFORE UPDATE ON knowledge_records
    WHEN COALESCE(OLD.tainted, 0) <> 0 AND COALESCE(NEW.tainted, 0) <> 1
    BEGIN SELECT RAISE(ABORT, 'knowledge record taint provenance is immutable'); END;
  `);
}

function requiredText(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== 'string') throw new KnowledgeValidationError(`invalid ${field}`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) {
    throw new KnowledgeValidationError(`invalid ${field}`);
  }
  return trimmed;
}

function parseIsoUtc(value: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new KnowledgeValidationError('invalid ISO timestamp');
  return ms;
}

function resolveLocalFilePath(uri: string): string | null {
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      return null;
    }
  }
  if (path.isAbsolute(uri)) return uri;
  return null;
}

/** Files modified within this window are always re-hashed (covers 2s FAT/exFAT mtime resolution). */
const FILE_HASH_FRESH_WINDOW_MS = 2500;
/** Cross-call file-hash cache lifetime. */
const FILE_HASH_CACHE_TTL_MS = 30_000;
const FILE_HASH_CACHE_MAX = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

const SCOPE_SCORE_MULTIPLIER: Record<KnowledgeScope, number> = {
  task: 1.15,
  project: 1.1,
  role: 1.05,
  user: 1.0,
  'policy-reference': 0.95,
};

interface FileHashCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  expected: string;
  ok: boolean;
  cachedAt: number;
}

/** Normalized folded title used by the candidate near-duplicate guard. */
function normalizedTitleKey(title: string): string {
  return foldRecallText(title).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function matchingFileSha256(filePath: string | null, expected: string | null): boolean {
  if (!filePath || !expected) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    const hash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    return hash.toLowerCase() === expected.toLowerCase();
  } catch {
    return false;
  }
}

function tokenize(text: string): Set<string> {
  const matches = String(text ?? '')
    .toLowerCase()
    .match(/[\p{L}\p{N}_-]+/gu);
  return new Set(matches ?? []);
}

function slugifyTopic(raw: string): string {
  return String(raw ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'general';
}

const BATCH_MAX_IDS = 50;
const PROVISIONAL_MAX_AGE_DAYS = 14;
const PROVISIONAL_MIN_CONFIDENCE = 0.7;
/**
 * Strict allow-list of pure local workspace/code/test tool names whose outputs
 * cannot carry untrusted web, CRM/inbox, or laundered episodic content.
 * Turns with NO steps (direct user↔agent chat) or ONLY steps in this allow-list
 * may emit `confidence: 0.75`; ANY other step (web, browser, MCP, inbox, shell,
 * or `memory_get` to prevent episodic laundering) stays at `0.45` (Review Inbox only).
 */
const SAFE_LOCAL_ONLY_STEPS = new Set([
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'list_dir',
  'list_files',
  'find_files',
  'find_by_name',
  'grep',
  'grep_search',
  'ripgrep',
  'rg',
  'git_status',
  'git_diff',
  'git_log',
  'git_commit',
  'vitest',
  'jest',
  'pytest',
  'tsc',
  'typecheck',
  'build',
  'lint',
  'format',
  'codegraph_context',
  'codegraph_impact',
  'gitnexus_query',
  'gitnexus_impact',
  'gitnexus_context',
  'gitnexus_detect_changes',
]);

/**
 * Vietnamese structural document prefixes & pure prepositions (both NFC and folded forms)
 * that appear across unrelated documents ("hướng dẫn ...", "quy trình ...", "... tại ...")
 * and must not satisfy the multi-word content-coverage gate on their own.
 */
const LOW_SIGNAL_VI_TOKENS = new Set([
  'hướng', 'huong',
  'dẫn', 'dan',
  'quy',
  'trình', 'trinh',
  'tại', 'tai',
  'thế', 'the',
  'mỗi', 'moi',
  'cùng', 'cung',
  'cuối', 'cuoi',
  'tuần', 'tuan',
  'ngày', 'ngay',
  'tháng', 'thang',
  'năm', 'nam',
]);

/**
 * Normalize a distilled `inference` title into a numeric- and negation-stripped stem so
 * contradictory distilled rules on distinct hashed `topic_key`s (e.g. "bọc 3 lớp" vs
 * "bọc 5 lớp", "bảo hành 12 tháng" vs "bảo hành 24 tháng") still surface as active conflicts
 * and can supersede each other cleanly — NEVER applied to user/artifact/test numbered series.
 */
function normalizedConflictStem(title: string): string {
  const withoutNumbers = String(title ?? '')
    .normalize('NFC')
    .replace(/\d+(?:[.,]\d+)?/g, ' ')
    .replace(
      /(?:^|[^\p{L}\p{N}])(?:không|khong(?=\s+[\p{L}\p{N}])|chưa|đừng|cấm|tránh|luôn|never|not|don't|dont|cannot|can't|avoid)(?=$|[^\p{L}\p{N}])/giu,
      ' ',
    );
  const tokens = recallFoldedTokens(withoutNumbers);
  return tokens.length >= 4 ? tokens.join(' ') : '';
}

/**
 * Plausible unaccented Vietnamese syllable pattern (rejects `aa`/`ee`/`ii` so `PII` stays an
 * anchor while preserving unaccented `ưu` syllables like `BUU`, `LUU`, `HUU`, `CUU`, plus
 * `THANH`, `QUY`, `LONG`; `ROAS`, `JWT`, `LRU`, `POS`, `CPM`, `API`, `CRM`, `SQL` remain anchors).
 */
const VI_SYLLABLE_RE =
  /^(?!.*(?:aa|ee|ii))(?:ngh|ng|nh|ch|gh|gi|kh|ph|qu|th|tr|[bcdghklmnpqrstvx])?[aeiouy]+(?:ch|ng|nh|[cmnpt])?$/;

/**
 * Identify true technical/ASCII identifiers (e.g. `sqlite`, `vietqr`, `obsidian`, `roas`,
 * `fts5`, `vitest`, `JWT`, `API`) while rejecting ordinary unaccented Vietnamese syllables
 * like `thanh`, `quy`, `long`, `trong`, `nhanh`, `quang` even when capitalized (F-1).
 */
function isTechnicalAnchor(rawToken: string, ignoreAllCaps = false): boolean {
  if (!/^[a-z0-9_-]+$/i.test(rawToken)) return false;
  if (rawToken.length < 3) return false;
  if (/\d|[_-]/.test(rawToken)) return true;
  const lower = rawToken.toLowerCase();
  if (!ignoreAllCaps && rawToken.length >= 3 && rawToken === rawToken.toUpperCase() && !VI_SYLLABLE_RE.test(lower)) {
    return true;
  }
  if (/[a-z][A-Z]/.test(rawToken)) return true;
  // Non-Vietnamese letters or English/technical consonant clusters.
  if (/[fjzw]/.test(lower)) return true;
  if (/(?:st|sk|sp|sl|fl|pl|pr|br|cr|dr|fr|gr|bl|cl|gl|ck|kt|pt|xt|mp|nd|nt|rd|rk|rt|lt|ld|lf|lk|ft|ct|bs|ds|ts|ks|ps|fs|gs|ws|ys|zs|ql|qr|bs|db|ml)/.test(lower)) {
    return true;
  }
  return lower.length >= 8;
}

function normalizeStepLabel(label: unknown): string {
  return String(label ?? '')
    .trim()
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export class KnowledgeStore implements SessionCandidateHook {
  private readonly fileHashCache = new Map<string, FileHashCacheEntry>();
  private readonly semanticIndex: SemanticIndex;

  constructor(
    private readonly db: WorkDb,
    private readonly nowFn: () => Date = () => new Date(),
  ) {
    ensureKnowledgeSchema(this.db);
    this.semanticIndex = new SemanticIndex(this.db, this.nowFn);
  }

  private getReviewExtensions(): Map<string, string> {
    const out = new Map<string, string>();
    const rows = this.db.all<{ record_id: string; extended_review_after: string }>(
      `SELECT record_id, extended_review_after FROM knowledge_review_extensions`,
    );
    for (const r of rows) out.set(r.record_id, r.extended_review_after);
    return out;
  }

  private getReviewExtensionFor(id: string): string | null {
    const row = this.db.get<{ extended_review_after: string }>(
      `SELECT extended_review_after FROM knowledge_review_extensions WHERE record_id = ?`,
      id,
    );
    return row?.extended_review_after ?? null;
  }

  private effectiveReviewAfterIso(row: KnowledgeRow, extendedIso?: string | null): string {
    if (!extendedIso) return row.review_after;
    const baseMs = Date.parse(row.review_after);
    const extMs = Date.parse(extendedIso);
    if (Number.isFinite(extMs) && (!Number.isFinite(baseMs) || extMs > baseMs)) {
      return extendedIso;
    }
    return row.review_after;
  }

  private getUsageCounts(): Map<string, number> {
    const out = new Map<string, number>();
    const rows = this.db.all<{ record_id: string; access_count: number }>(
      `SELECT record_id, access_count FROM knowledge_usage`,
    );
    for (const r of rows) out.set(r.record_id, Number(r.access_count ?? 0));
    return out;
  }

  /**
   * Best-effort reinforcement counter bump strictly for verified `active` records
   * (and matching `workspaceId` when supplied), preventing orphan usage rows, FK batch rollbacks,
   * or cross-workspace ranking manipulation.
   */
  recordAccess(ids: readonly string[], workspaceId?: string): void {
    const cleanIds = [...new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 128))].slice(0, 50);
    if (cleanIds.length === 0) return;
    const now = this.nowIso();
    try {
      const placeholders = cleanIds.map(() => '?').join(', ');
      const verified = workspaceId
        ? this.db.all<{ id: string }>(
          `SELECT id FROM knowledge_records WHERE id IN (${placeholders}) AND state = 'active' AND workspace_id = ?`,
          ...cleanIds,
          workspaceId,
        )
        : this.db.all<{ id: string }>(
          `SELECT id FROM knowledge_records WHERE id IN (${placeholders}) AND state = 'active'`,
          ...cleanIds,
        );
      if (verified.length === 0) return;
      this.db.transaction(() => {
        for (const row of verified) {
          this.db.run(
            `INSERT INTO knowledge_usage(record_id, access_count, last_accessed_at)
             VALUES (?, 1, ?)
             ON CONFLICT(record_id) DO UPDATE SET
               access_count = access_count + 1,
               last_accessed_at = excluded.last_accessed_at`,
            row.id,
            now,
          );
        }
      });
    } catch {
      // Usage reinforcement is best-effort and must never fail recall.
    }
  }

  /** Optional online neural embedding hook (stores alongside offline local-concept-v4 vector). */
  setExternalEmbedding(recordId: string, model: string, vector: readonly number[]): boolean {
    const row = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', recordId);
    if (!row || row.state !== 'active') return false;
    if (containsSensitiveMaterial({ title: row.title, summary: row.summary })) return false;
    return this.semanticIndex.upsertExternal(recordId, model, vector, `${row.title}\n${row.topic_key}\n${row.summary}`);
  }

  /**
   * List `active`, unexpired, source-current, non-sensitive records missing a current neural
   * embedding for `model`. Defaults strictly to `sensitivity = 'shareable'` so private local
   * knowledge never leaves the workstation unless `includeLocal: true` is explicitly granted
   * (e.g. local loopback Ollama or explicit user opt-in).
   */
  listRecordsNeedingEmbedding(
    model: string,
    opts: { includeLocal?: boolean; limit?: number } = {},
  ): Array<{ id: string; text: string; sensitivity: KnowledgeSensitivity }> {
    if (!model) return [];
    const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 24), 64));
    const includeLocal = opts.includeLocal === true;
    const nowMs = this.nowFn().getTime();
    const memo = new Map<string, boolean>();
    const extensions = this.getReviewExtensions();
    const rows = includeLocal
      ? this.db.all<KnowledgeRow>(
          `SELECT * FROM knowledge_records WHERE state = 'active' ORDER BY updated_at DESC, id ASC`,
        )
      : this.db.all<KnowledgeRow>(
          `SELECT * FROM knowledge_records
           WHERE state = 'active' AND sensitivity = 'shareable'
           ORDER BY updated_at DESC, id ASC`,
        );

    const eligible: Array<{ id: string; text: string; sensitivity: KnowledgeSensitivity }> = [];
    for (const row of rows) {
      if (!this.sourceCurrent(row, memo)) continue;
      const rev = this.effectiveReviewAfterIso(row, extensions.get(row.id) ?? null);
      if (Date.parse(rev) <= nowMs) continue;
      if (containsSensitiveMaterial({ title: row.title, summary: row.summary })) continue;
      eligible.push({
        id: row.id,
        text: `${row.title}\n${row.topic_key}\n${row.summary}`,
        sensitivity: row.sensitivity,
      });
    }
    if (eligible.length === 0) return [];
    const missingSet = new Set(this.semanticIndex.listMissingOrStaleIds(model, eligible));
    const out: Array<{ id: string; text: string; sensitivity: KnowledgeSensitivity }> = [];
    for (const item of eligible) {
      if (!missingSet.has(item.id)) continue;
      out.push(item);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Report honest Tier B embedding coverage across active eligible records for `model`. */
  getEmbeddingCoverage(
    model: string,
    opts: { includeLocal?: boolean } = {},
  ): { activeEligible: number; embeddedCount: number; model: string } {
    if (!model) return { activeEligible: 0, embeddedCount: 0, model: '' };
    const includeLocal = opts.includeLocal === true;
    const nowMs = this.nowFn().getTime();
    const memo = new Map<string, boolean>();
    const extensions = this.getReviewExtensions();
    const rows = includeLocal
      ? this.db.all<KnowledgeRow>(`SELECT * FROM knowledge_records WHERE state = 'active'`)
      : this.db.all<KnowledgeRow>(
          `SELECT * FROM knowledge_records WHERE state = 'active' AND sensitivity = 'shareable'`,
        );
    const eligibleIds: string[] = [];
    for (const row of rows) {
      if (!this.sourceCurrent(row, memo)) continue;
      const rev = this.effectiveReviewAfterIso(row, extensions.get(row.id) ?? null);
      if (Date.parse(rev) <= nowMs) continue;
      if (containsSensitiveMaterial({ title: row.title, summary: row.summary })) continue;
      eligibleIds.push(row.id);
    }
    return {
      activeEligible: eligibleIds.length,
      embeddedCount: this.semanticIndex.countEmbeddingsForIds(model, eligibleIds),
      model,
    };
  }

  private nowIso(): string {
    return this.nowFn().toISOString();
  }

  private insertEvent(
    eventType: string,
    opts: { actor: string; recordId?: string | null; workspaceId?: string | null; detail?: Record<string, unknown> },
  ): void {
    this.db.run(
      `INSERT INTO knowledge_events(event_type, record_id, workspace_id, actor, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      eventType,
      opts.recordId ?? null,
      opts.workspaceId ?? null,
      opts.actor,
      JSON.stringify(opts.detail ?? {}),
      this.nowIso(),
    );
  }

  /**
   * Whether an artifact/test record's file still matches its SHA-256.
   * `memo` (per operation) checks each record at most once; the cross-call
   * stat cache is only trusted for files untouched for > 2.5s (covering 2s
   * FAT/exFAT mtime granularity), so a file mutated just now is always re-hashed.
   */
  private sourceCurrent(row: KnowledgeRow, memo?: Map<string, boolean>): boolean {
    if (row.source_type !== 'artifact' && row.source_type !== 'test') return true;
    const memoHit = memo?.get(row.id);
    if (memoHit !== undefined) return memoHit;
    const ok = this.fileMatchesSha256Cached(resolveLocalFilePath(row.source_uri), row.source_sha256);
    memo?.set(row.id, ok);
    return ok;
  }

  private fileMatchesSha256Cached(filePath: string | null, expected: string | null): boolean {
    if (!filePath || !expected) return false;
    const expectedLower = expected.toLowerCase();
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      this.fileHashCache.delete(filePath);
      return false;
    }
    if (!stat.isFile()) return false;

    const now = Date.now();
    const cached = this.fileHashCache.get(filePath);
    if (
      cached &&
      cached.expected === expectedLower &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.size === stat.size &&
      now - stat.mtimeMs > FILE_HASH_FRESH_WINDOW_MS &&
      now - cached.cachedAt < FILE_HASH_CACHE_TTL_MS
    ) {
      // Refresh recency so eviction is true LRU rather than FIFO.
      this.fileHashCache.delete(filePath);
      this.fileHashCache.set(filePath, cached);
      return cached.ok;
    }

    let ok = false;
    try {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
      ok = hash.toLowerCase() === expectedLower;
    } catch {
      ok = false;
    }
    this.fileHashCache.delete(filePath);
    if (this.fileHashCache.size >= FILE_HASH_CACHE_MAX) {
      const oldest = this.fileHashCache.keys().next().value;
      if (oldest !== undefined) this.fileHashCache.delete(oldest);
    }
    this.fileHashCache.set(filePath, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      expected: expectedLower,
      ok,
      cachedAt: now,
    });
    return ok;
  }

  private conflictsFor(
    row: KnowledgeRow,
    memo?: Map<string, boolean>,
    extensions?: ReadonlyMap<string, string>,
  ): string[] {
    if (row.state !== 'active' || !this.sourceCurrent(row, memo)) return [];
    const nowMs = this.nowFn().getTime();
    const extMap = extensions ?? this.getReviewExtensions();
    const rowReview = this.effectiveReviewAfterIso(row, extMap.get(row.id) ?? null);
    if (Date.parse(rowReview) <= nowMs) return [];

    const rowStem = row.source_type === 'inference' ? normalizedConflictStem(row.title) : '';
    const sql = `SELECT * FROM knowledge_records
      WHERE id <> ? AND state = 'active' AND scope = ?
        AND ((workspace_id = ?) OR (workspace_id IS NULL AND ? IS NULL))
        AND ((agent = ?) OR (agent IS NULL AND ? IS NULL))
      ORDER BY id ASC`;
    const others = this.db.all<KnowledgeRow>(
      sql,
      row.id,
      row.scope,
      row.workspace_id,
      row.workspace_id,
      row.agent,
      row.agent,
    );
    return others
      .filter((other) => {
        if (!this.sourceCurrent(other, memo)) return false;
        const otherReview = this.effectiveReviewAfterIso(other, extMap.get(other.id) ?? null);
        if (Date.parse(otherReview) <= nowMs) return false;
        if (other.topic_key === row.topic_key) return true;
        return (
          row.source_type === 'inference' &&
          other.source_type === 'inference' &&
          rowStem.length > 0 &&
          normalizedConflictStem(other.title) === rowStem
        );
      })
      .map((other) => other.id);
  }

  /** Batch conflict resolution in 1 SQLite query so `list()`/`recall()`/`search()` avoid N+1 scans. */
  private toRecordsBatch(
    rows: readonly KnowledgeRow[],
    memo: Map<string, boolean> = new Map(),
  ): KnowledgeRecord[] {
    if (rows.length === 0) return [];
    const nowMs = this.nowFn().getTime();
    const extensions = this.getReviewExtensions();
    const isLiveActive = (r: KnowledgeRow): boolean => {
      if (r.state !== 'active' || !this.sourceCurrent(r, memo)) return false;
      const rev = this.effectiveReviewAfterIso(r, extensions.get(r.id) ?? null);
      return Date.parse(rev) > nowMs;
    };
    const activeTargets = rows.filter(isLiveActive);
    const conflictIdsById = new Map<string, string[]>();
    if (activeTargets.length > 0) {
      const targetTopics = new Set(activeTargets.map((r) => r.topic_key));
      // Stem conflict detection applies strictly to distilled `inference` records (never user numbered series).
      const targetStemById = new Map<string, string>();
      const targetStems = new Set<string>();
      for (const r of activeTargets) {
        if (r.source_type !== 'inference') continue;
        const s = normalizedConflictStem(r.title);
        if (s) {
          targetStemById.set(r.id, s);
          targetStems.add(s);
        }
      }
      const peers = this.db.all<KnowledgeRow>(
        `SELECT * FROM knowledge_records WHERE state = 'active' ORDER BY id ASC`,
      );
      const topicGroups = new Map<string, string[]>();
      const stemGroups = new Map<string, string[]>();
      for (const peer of peers) {
        if (!isLiveActive(peer)) continue;
        const basePartition = `${peer.scope}\0${peer.workspace_id ?? ''}\0${peer.agent ?? ''}`;
        if (targetTopics.has(peer.topic_key)) {
          const pk = `${basePartition}\0${peer.topic_key}`;
          const list = topicGroups.get(pk);
          if (list) list.push(peer.id);
          else topicGroups.set(pk, [peer.id]);
        }
        if (targetStems.size > 0 && peer.source_type === 'inference') {
          const stem = targetStemById.get(peer.id) ?? normalizedConflictStem(peer.title);
          if (stem && targetStems.has(stem)) {
            const sk = `${basePartition}\0${stem}`;
            const list = stemGroups.get(sk);
            if (list) list.push(peer.id);
            else stemGroups.set(sk, [peer.id]);
          }
        }
      }
      for (const r of activeTargets) {
        const basePartition = `${r.scope}\0${r.workspace_id ?? ''}\0${r.agent ?? ''}`;
        const topicPeers = topicGroups.get(`${basePartition}\0${r.topic_key}`) ?? [];
        const stem = targetStemById.get(r.id) ?? '';
        const stemPeers = stem ? (stemGroups.get(`${basePartition}\0${stem}`) ?? []) : [];
        const merged = new Set<string>();
        for (const id of topicPeers) if (id !== r.id) merged.add(id);
        for (const id of stemPeers) if (id !== r.id) merged.add(id);
        conflictIdsById.set(r.id, Array.from(merged).sort());
      }
    }
    return rows.map((row) =>
      this.toRecord(row, conflictIdsById.get(row.id) ?? [], memo, extensions.get(row.id) ?? null),
    );
  }

  private toRecord(
    row: KnowledgeRow,
    precomputedConflicts?: string[],
    memo: Map<string, boolean> = new Map(),
    precomputedReviewExt?: string | null,
  ): KnowledgeRecord {
    const nowMs = this.nowFn().getTime();
    let relations: KnowledgeRelation[] = [];
    try {
      const parsed = JSON.parse(row.relations_json);
      if (Array.isArray(parsed)) relations = parsed as KnowledgeRelation[];
    } catch {
      relations = [];
    }

    const source: KnowledgeRecord['source'] = {
      type: row.source_type,
      uri: row.source_uri,
      ...(row.source_sha256 ? { sha256: row.source_sha256 } : {}),
    };
    const ext = precomputedReviewExt !== undefined ? precomputedReviewExt : this.getReviewExtensionFor(row.id);
    const effectiveReviewAfter = this.effectiveReviewAfterIso(row, ext);

    return {
      id: row.id,
      digest: row.digest,
      scope: row.scope,
      workspaceId: row.workspace_id,
      agent: row.agent,
      kind: row.kind,
      title: row.title,
      summary: row.summary,
      topicKey: row.topic_key,
      source,
      author: row.author,
      evidence: row.evidence,
      confidence: row.confidence,
      sensitivity: row.sensitivity,
      tainted: (row.tainted ?? 0) !== 0,
      reviewAfter: effectiveReviewAfter,
      relations,
      state: row.state,
      sourceCurrent: this.sourceCurrent(row, memo),
      expired: Date.parse(effectiveReviewAfter) <= nowMs,
      conflicts: precomputedConflicts ?? this.conflictsFor(row, memo),
      cloudNodeId: row.cloud_node_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      promotedAt: row.promoted_at,
      reviewer: row.reviewer,
      basis: row.basis,
      supersededBy: row.superseded_by,
      retractedBy: row.retracted_by,
      retractedReason: row.retracted_reason,
    };
  }

  /**
   * Capture a new atomic knowledge record as a `candidate`.
   * Fail-closed on secrets, PII, credential URIs, or invalid schema fields.
   * Deduplicates idempotently by canonical SHA-256 `digest`.
   */
  capture(input: KnowledgeCaptureInput): KnowledgeRecord {
    if (!input || typeof input !== 'object') {
      throw new KnowledgeValidationError('invalid knowledge payload');
    }
    if (containsSensitiveMaterial(input)) {
      throw new KnowledgeValidationError('payload contains prohibited secret or PII material');
    }

    if (!SCOPE_SET.has(input.scope)) throw new KnowledgeValidationError('invalid scope');
    if (!KIND_SET.has(input.kind)) throw new KnowledgeValidationError('invalid kind');
    if (!EVIDENCE_SET.has(input.evidence)) throw new KnowledgeValidationError('invalid evidence');
    const sensitivity: KnowledgeSensitivity = input.sensitivity ?? 'local';
    if (!SENSITIVITY_SET.has(sensitivity)) throw new KnowledgeValidationError('invalid sensitivity');
    if (input.tainted !== undefined && typeof input.tainted !== 'boolean') {
      throw new KnowledgeValidationError('invalid tainted flag');
    }
    const tainted = input.tainted === true;
    if (tainted && sensitivity === 'shareable') {
      throw new KnowledgeValidationError('cannot capture tainted content as shareable');
    }

    const title = requiredText(input.title, 'title', 160);
    const summary = requiredText(input.summary, 'summary', 1200);
    const topicKey = requiredText(input.topicKey, 'topicKey', 120);
    const author = requiredText(input.author, 'author', 120);

    if (
      typeof input.confidence !== 'number' ||
      !Number.isFinite(input.confidence) ||
      input.confidence < 0 ||
      input.confidence > 1
    ) {
      throw new KnowledgeValidationError('invalid confidence');
    }

    let workspaceId: string | null = input.workspaceId ? String(input.workspaceId).trim() : null;
    let agent: string | null = input.agent ? String(input.agent).trim() : null;
    if (input.scope === 'project' || input.scope === 'task') {
      if (!workspaceId) workspaceId = 'default';
      if (agent !== null && !AGENT_RE.test(agent)) throw new KnowledgeValidationError('invalid agent');
    } else if (input.scope === 'role') {
      if (workspaceId !== null) throw new KnowledgeValidationError('role memory cannot bind a workspace');
      if (!agent || !AGENT_RE.test(agent)) throw new KnowledgeValidationError('invalid agent');
    } else {
      workspaceId = null;
      agent = null;
    }

    if (!input.source || typeof input.source !== 'object') {
      throw new KnowledgeValidationError('invalid source');
    }
    if (!SOURCE_TYPE_SET.has(input.source.type)) {
      throw new KnowledgeValidationError('invalid source type');
    }
    const sourceUri = requiredText(input.source.uri, 'source URI', 2048);
    const uriCheck = validateSourceUri(sourceUri);
    if (!uriCheck.ok) throw new KnowledgeValidationError(uriCheck.reason);

    let sourceSha256: string | null = null;
    if (input.source.sha256 !== undefined && input.source.sha256 !== null) {
      if (typeof input.source.sha256 !== 'string' || !SHA256_RE.test(input.source.sha256)) {
        throw new KnowledgeValidationError('invalid source sha256');
      }
      sourceSha256 = input.source.sha256.toLowerCase();
    }

    const relations: KnowledgeRelation[] = [];
    const seenRel = new Set<string>();
    for (const rel of input.relations ?? []) {
      if (!rel || !RELATION_TYPE_SET.has(rel.type) || typeof rel.target !== 'string' || !rel.target.trim()) {
        throw new KnowledgeValidationError('invalid relation');
      }
      const key = `${rel.type}:${rel.target.trim()}`;
      if (!seenRel.has(key)) {
        seenRel.add(key);
        relations.push({ type: rel.type, target: rel.target.trim() });
      }
    }
    relations.sort((a, b) => a.type.localeCompare(b.type) || a.target.localeCompare(b.target));

    const reviewAfter = input.reviewAfter
      ? new Date(parseIsoUtc(input.reviewAfter)).toISOString()
      : new Date(
          this.nowFn().getTime() + (input.scope === 'task' ? 7 : 90) * 24 * 60 * 60 * 1000,
        ).toISOString();

    // Content-addressed digest WITHOUT `tainted` so a byte-identical clean re-capture NEVER
    // creates an untainted twin of an already-tainted record (sticky taint inheritance!).
    const digestPayload = JSON.stringify({
      scope: input.scope,
      workspaceId,
      agent,
      topicKey,
      source: { type: input.source.type, uri: sourceUri, ...(sourceSha256 ? { sha256: sourceSha256 } : {}) },
      title,
      summary,
    });
    const digest = crypto.createHash('sha256').update(digestPayload).digest('hex');
    const id = `kn-${digest.slice(0, 24)}`;

    return this.db.transaction(() => {
      for (const rel of relations) {
        const exists = this.db.get<{ id: string }>('SELECT id FROM knowledge_records WHERE id = ?', rel.target);
        if (!exists) throw new KnowledgeValidationError('unknown relation target');
      }

      const existing = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE digest = ?', digest);
      if (existing) {
        // Sticky monotonic taint: if an unreviewed clean candidate is re-captured as tainted,
        // escalate it in-place to tainted + local (never downgrade <> 0 -> 0!).
        if (tainted && (existing.tainted ?? 0) === 0 && existing.state === 'candidate') {
          const now = this.nowIso();
          this.db.run(
            `UPDATE knowledge_records SET tainted = 1, sensitivity = 'local', updated_at = ? WHERE id = ?`,
            now,
            existing.id,
          );
          this.insertEvent('taint_escalated', {
            actor: author,
            recordId: existing.id,
            workspaceId: existing.workspace_id,
            detail: { tainted: true, sensitivity: 'local' },
          });
          const escalated = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', existing.id)!;
          return this.toRecord(escalated);
        }
        return this.toRecord(existing);
      }

      const now = this.nowIso();
      this.db.run(
        `INSERT INTO knowledge_records(
          id, digest, scope, workspace_id, agent, kind, title, summary, topic_key,
          source_type, source_uri, source_sha256, author, evidence, confidence,
          sensitivity, tainted, review_after, relations_json, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?)`,
        id,
        digest,
        input.scope,
        workspaceId,
        agent,
        input.kind,
        title,
        summary,
        topicKey,
        input.source.type,
        sourceUri,
        sourceSha256,
        author,
        input.evidence,
        input.confidence,
        sensitivity,
        tainted ? 1 : 0,
        reviewAfter,
        JSON.stringify(relations),
        now,
        now,
      );

      this.db.run(
        `INSERT INTO knowledge_fts(record_id, title, summary, topic_key, kind) VALUES (?, ?, ?, ?, ?)`,
        id,
        title,
        summary,
        topicKey,
        input.kind,
      );

      this.semanticIndex.upsertLocal(id, `${title}\n${topicKey}\n${summary}`);

      this.insertEvent('captured', {
        actor: author,
        recordId: id,
        workspaceId,
        detail: { digest, state: 'candidate', sensitivity, tainted },
      });

      const created = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', id)!;
      return this.toRecord(created);
    });
  }

  /**
   * Promote a `candidate` record to `active`.
   * Agents (`root`/`orchestrator`) cannot self-promote `inference` records; only
   * explicit user approval (`reviewer: 'user'`), verified file SHA-256, or direct
   * user instruction is accepted.
   */
  promote(input: KnowledgePromoteInput): KnowledgeRecord {
    return this.db.transaction(() => {
      const row = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', input.id);
      if (!row) throw new KnowledgeNotFoundError('knowledge record not found');
      if (row.state === 'active') {
        if (input.reviewer === 'user' && input.sensitivity && input.sensitivity !== row.sensitivity) {
          return this.setSensitivityInternal(row, input.sensitivity, 'user');
        }
        return this.toRecord(row);
      }
      if (row.state !== 'candidate') {
        throw new KnowledgeAuthorityError('record is not promotable');
      }

      let authorized = false;
      if (input.basis === 'user_approval') {
        authorized = input.reviewer === 'user';
      } else if (input.basis === 'user_instruction') {
        authorized = row.source_type === 'user' && row.evidence === 'direct';
      } else if (input.basis === 'verified_artifact') {
        authorized =
          (row.source_type === 'artifact' || row.source_type === 'test') &&
          matchingFileSha256(resolveLocalFilePath(row.source_uri), row.source_sha256);
      }

      // Tainted knowledge derived from untrusted external inputs can NEVER be auto-promoted
      // by agents (`root`/`orchestrator`) — explicit human `user_approval` is strictly required.
      if ((row.tainted ?? 0) !== 0 && !(input.reviewer === 'user' && input.basis === 'user_approval')) {
        throw new KnowledgeAuthorityError('tainted knowledge record requires explicit user approval');
      }

      if (!authorized || (input.reviewer !== 'user' && row.source_type === 'inference')) {
        throw new KnowledgeAuthorityError('promotion evidence or authority is insufficient');
      }

      let nextSensitivity: KnowledgeSensitivity = row.sensitivity;
      if (input.reviewer === 'user' && input.sensitivity && SENSITIVITY_SET.has(input.sensitivity)) {
        if (input.sensitivity === 'shareable' && (row.tainted ?? 0) !== 0) {
          throw new KnowledgeValidationError('cannot mark tainted content as shareable');
        }
        if (input.sensitivity === 'shareable' && containsSensitiveMaterial({ t: row.title, s: row.summary })) {
          throw new KnowledgeValidationError('cannot mark sensitive content as shareable');
        }
        nextSensitivity = input.sensitivity;
      }

      const now = this.nowIso();
      this.db.run(
        `UPDATE knowledge_records
         SET state = 'active', sensitivity = ?, updated_at = ?, promoted_at = ?, reviewer = ?, basis = ?
         WHERE id = ?`,
        nextSensitivity,
        now,
        now,
        input.reviewer,
        input.basis,
        row.id,
      );

      this.insertEvent('promoted', {
        actor: input.reviewer,
        recordId: row.id,
        workspaceId: row.workspace_id,
        detail: { basis: input.basis, state: 'active', sensitivity: nextSensitivity },
      });

      const updated = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', row.id)!;
      return this.toRecord(updated);
    });
  }

  private setSensitivityInternal(
    row: KnowledgeRow,
    sensitivity: KnowledgeSensitivity,
    actor: string,
  ): KnowledgeRecord {
    if (sensitivity === 'shareable' && (row.tainted ?? 0) !== 0) {
      throw new KnowledgeValidationError('cannot mark tainted content as shareable');
    }
    if (sensitivity === 'shareable' && containsSensitiveMaterial({ t: row.title, s: row.summary })) {
      throw new KnowledgeValidationError('cannot mark sensitive content as shareable');
    }
    const now = this.nowIso();
    this.db.run(
      `UPDATE knowledge_records SET sensitivity = ?, updated_at = ? WHERE id = ?`,
      sensitivity,
      now,
      row.id,
    );
    this.insertEvent('sensitivity_changed', {
      actor,
      recordId: row.id,
      workspaceId: row.workspace_id,
      detail: { sensitivity },
    });
    const updated = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', row.id)!;
    return this.toRecord(updated);
  }

  /** Supersede an active record with another active record in the same partition. */
  supersede(oldId: string, newId: string, reviewer: string, reason: string): KnowledgeRecord {
    if (oldId === newId) throw new KnowledgeValidationError('records must differ');
    const cleanReason = requiredText(reason, 'reason', 500);

    return this.db.transaction(() => {
      const oldRow = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', oldId);
      const newRow = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', newId);
      if (!oldRow || !newRow) throw new KnowledgeNotFoundError('knowledge record not found');
      if (oldRow.state !== 'active' || newRow.state !== 'active') {
        throw new KnowledgeValidationError('supersession requires active records');
      }
      const bothInference = oldRow.source_type === 'inference' && newRow.source_type === 'inference';
      const oldStem = bothInference ? normalizedConflictStem(oldRow.title) : '';
      const newStem = bothInference ? normalizedConflictStem(newRow.title) : '';
      const sameTopicOrStem =
        oldRow.topic_key === newRow.topic_key || (oldStem.length > 0 && oldStem === newStem);
      const samePartition =
        oldRow.scope === newRow.scope &&
        (oldRow.workspace_id ?? '') === (newRow.workspace_id ?? '') &&
        (oldRow.agent ?? '') === (newRow.agent ?? '') &&
        sameTopicOrStem;
      if (!samePartition) {
        throw new KnowledgeValidationError('records are not in the same partition');
      }

      const now = this.nowIso();
      this.db.run(
        `UPDATE knowledge_records SET state = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`,
        newId,
        now,
        oldId,
      );
      this.semanticIndex.deleteRecord(oldId);
      this.db.run(`DELETE FROM knowledge_usage WHERE record_id = ?`, oldId);
      this.db.run(`DELETE FROM knowledge_review_extensions WHERE record_id = ?`, oldId);
      this.db.run(`DELETE FROM knowledge_fts WHERE record_id = ?`, oldId);
      this.insertEvent('superseded', {
        actor: reviewer,
        recordId: oldId,
        workspaceId: oldRow.workspace_id,
        detail: { newId, reason: cleanReason },
      });

      const updated = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', oldId)!;
      return this.toRecord(updated);
    });
  }

  /** Retract a candidate or active record while preserving audit history. */
  retract(id: string, actor: string, reason: string): KnowledgeRecord {
    const cleanActor = requiredText(actor, 'actor', 120);
    const cleanReason = requiredText(reason, 'reason', 500);

    return this.db.transaction(() => {
      const row = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', id);
      if (!row) throw new KnowledgeNotFoundError('knowledge record not found');
      if (row.state === 'retracted') return this.toRecord(row);
      if (row.state !== 'candidate' && row.state !== 'active') {
        throw new KnowledgeValidationError('record cannot be retracted');
      }

      const now = this.nowIso();
      this.db.run(
        `UPDATE knowledge_records
         SET state = 'retracted', retracted_by = ?, retracted_reason = ?, updated_at = ?
         WHERE id = ?`,
        cleanActor,
        cleanReason,
        now,
        id,
      );
      this.semanticIndex.deleteRecord(id);
      this.db.run(`DELETE FROM knowledge_usage WHERE record_id = ?`, id);
      this.db.run(`DELETE FROM knowledge_review_extensions WHERE record_id = ?`, id);
      this.db.run(`DELETE FROM knowledge_fts WHERE record_id = ?`, id);
      this.insertEvent('retracted', {
        actor: cleanActor,
        recordId: id,
        workspaceId: row.workspace_id,
        detail: { reason: cleanReason },
      });

      const updated = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', id)!;
      return this.toRecord(updated);
    });
  }

  /** Link an active shareable, untainted record to its synced cloud `user_nodes.id`. */
  markCloudSynced(id: string, cloudNodeId: string): void {
    this.db.run(
      `UPDATE knowledge_records
          SET cloud_node_id = ?, updated_at = ?
        WHERE id = ? AND state = 'active' AND sensitivity = 'shareable' AND COALESCE(tainted, 0) = 0`,
      cloudNodeId,
      this.nowIso(),
      id,
    );
  }

  /**
   * Batch-promote multiple `candidate` records inside one transaction, enforcing
   * the exact same authority & secret/PII gates per item. Bounded to 50 IDs.
   * Skips already-active or non-candidate records (`not-candidate`) so stale UI
   * lists can never silently downgrade an active record's sensitivity.
   */
  promoteBatch(
    ids: readonly string[],
    input: Omit<KnowledgePromoteInput, 'id'>,
  ): { promoted: KnowledgeRecord[]; skipped: Array<{ id: string; reason: string }> } {
    const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0))).slice(
      0,
      BATCH_MAX_IDS,
    );
    const promoted: KnowledgeRecord[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    this.db.transaction(() => {
      for (const id of uniqueIds) {
        const current = this.db.get<{ state: KnowledgeState }>(
          'SELECT state FROM knowledge_records WHERE id = ?',
          id,
        );
        if (!current) {
          skipped.push({ id, reason: 'knowledge record not found' });
          continue;
        }
        if (current.state !== 'candidate') {
          skipped.push({ id, reason: 'not-candidate' });
          continue;
        }
        try {
          promoted.push(this.promote({ ...input, id }));
        } catch (err) {
          skipped.push({ id, reason: err instanceof Error ? err.message : 'promote failed' });
        }
      }
    });
    return { promoted, skipped };
  }

  /** Batch-retract multiple candidate or active records inside one transaction. Bounded to 50 IDs. */
  retractBatch(
    ids: readonly string[],
    actor: string,
    reason: string,
  ): { retracted: KnowledgeRecord[]; skipped: Array<{ id: string; reason: string }> } {
    const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0))).slice(
      0,
      BATCH_MAX_IDS,
    );
    const retracted: KnowledgeRecord[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    this.db.transaction(() => {
      for (const id of uniqueIds) {
        try {
          retracted.push(this.retract(id, actor, reason));
        } catch (err) {
          skipped.push({ id, reason: err instanceof Error ? err.message : 'retract failed' });
        }
      }
    });
    return { retracted, skipped };
  }

  /**
   * Auto-retract stale unreviewed `inference` candidates older than `maxAgeDays` (default 30d)
   * with full audit events. Preserves user/artifact/test candidates and bails out safely
   * on backward or forward system clock skew (delegates to `findStaleInferenceCandidateIds`).
   */
  pruneStaleCandidates(maxAgeDays = 30, actor = 'system'): { pruned: number; ids: string[] } {
    const days = Math.max(1, Math.min(365, Math.trunc(maxAgeDays)));
    const staleIds = this.findStaleInferenceCandidateIds(days);

    const prunedIds: string[] = [];
    if (staleIds.length === 0) return { pruned: 0, ids: [] };
    this.db.transaction(() => {
      for (const id of staleIds) {
        try {
          this.retract(id, actor, `Auto-pruned stale inference candidate (> ${days} days unreviewed)`);
          prunedIds.push(id);
        } catch {
          // Skip individual failures safely.
        }
      }
    });
    return { pruned: prunedIds.length, ids: prunedIds };
  }

  /**
   * Renew an active record's `review_after` horizon cleanly via `knowledge_review_extensions`
   * + append-only `knowledge_events` without mutating immutable evidence fields.
   */
  renewReview(id: string, nextReviewAfter: string, actor = 'user'): KnowledgeRecord {
    const cleanActor = requiredText(actor, 'actor', 120);
    const nextMs = parseIsoUtc(nextReviewAfter);
    const nowMs = this.nowFn().getTime();
    if (nextMs <= nowMs) {
      throw new KnowledgeValidationError('nextReviewAfter must be in the future');
    }
    const nextIso = new Date(nextMs).toISOString();

    return this.db.transaction(() => {
      const row = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', id);
      if (!row) throw new KnowledgeNotFoundError('knowledge record not found');
      if (row.state !== 'active') {
        throw new KnowledgeValidationError('only active records can be renewed');
      }
      const now = this.nowIso();
      const existingExt = this.getReviewExtensionFor(id);
      const effectiveNextIso =
        existingExt && Date.parse(existingExt) > nextMs ? existingExt : nextIso;
      this.db.run(
        `INSERT INTO knowledge_review_extensions(record_id, extended_review_after, renewed_by, renewed_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(record_id) DO UPDATE SET
           extended_review_after = excluded.extended_review_after,
           renewed_by = excluded.renewed_by,
           renewed_at = excluded.renewed_at`,
        id,
        effectiveNextIso,
        cleanActor,
        now,
      );
      this.insertEvent('renewed', {
        actor: cleanActor,
        recordId: id,
        workspaceId: row.workspace_id,
        detail: { nextReviewAfter: effectiveNextIso },
      });
      return this.toRecord(row, undefined, new Map(), effectiveNextIso);
    });
  }

  get(id: string): KnowledgeRecord | null {
    const row = this.db.get<KnowledgeRow>('SELECT * FROM knowledge_records WHERE id = ?', id);
    return row ? this.toRecord(row) : null;
  }

  list(filter?: {
    state?: KnowledgeState;
    scope?: KnowledgeScope;
    workspaceId?: string;
    sensitivity?: KnowledgeSensitivity;
    includeInactive?: boolean;
    limit?: number;
  }): KnowledgeRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.state) {
      clauses.push('state = ?');
      params.push(filter.state);
    } else if (!filter?.includeInactive) {
      clauses.push(`state IN ('candidate', 'active')`);
    }

    if (filter?.scope) {
      clauses.push('scope = ?');
      params.push(filter.scope);
    }
    if (filter?.workspaceId) {
      clauses.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter?.sensitivity) {
      clauses.push('sensitivity = ?');
      params.push(filter.sensitivity);
    }

    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    const lim =
      typeof filter?.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0
        ? ` LIMIT ${Math.min(Math.trunc(filter.limit), 500)}`
        : '';

    const rows = this.db.all<KnowledgeRow>(
      `SELECT * FROM knowledge_records${where} ORDER BY created_at DESC, id ASC${lim}`,
      ...params,
    );
    return this.toRecordsBatch(rows);
  }

  /**
   * Effective retrieval: strictly `active`, `sourceCurrent`, unexpired (honoring
   * `knowledge_review_extensions`), and conflict-free on each `topic_key`.
   * When a query is supplied, fuses Vietnamese/English lexical relevance +
   * `SemanticIndex` cosine similarity via Reciprocal Rank Fusion (RRF), reinforced
   * by confidence, recency, scope priority, and `knowledge_usage` access frequency.
   */
  recall(opts: {
    workspaceId?: string;
    agent?: string;
    query?: string;
    limit?: number;
    includeShared?: boolean;
    /** Increment `knowledge_usage` reinforcement counters (default `false`; opt-in for agent briefings only). */
    recordUsage?: boolean;
    /** Optional Tier B neural query vector (`text-embedding-3-small`, etc.) for unseen-domain semantic recall. */
    queryVector?: { model: string; vector: Float32Array; minCosine?: number } | null;
  } = {}): KnowledgeRecord[] {
    const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 5), 20));
    const includeShared = opts.includeShared !== false;
    const nowMs = this.nowFn().getTime();
    const rawQuery = (opts.query ?? '').trim();
    const queryTokens = new Set(recallQueryTokens(rawQuery));
    const memo = new Map<string, boolean>();
    const extensions = this.getReviewExtensions();
    const usageCounts = this.getUsageCounts();

    const activeRows = this.db.all<KnowledgeRow>(
      `SELECT * FROM knowledge_records WHERE state = 'active' ORDER BY created_at DESC, id ASC`,
    );

    const eligible = activeRows.filter((row) => {
      if (!this.sourceCurrent(row, memo)) return false;
      const effectiveReview = this.effectiveReviewAfterIso(row, extensions.get(row.id) ?? null);
      if (Date.parse(effectiveReview) <= nowMs) return false;
      if (row.scope === 'project' || row.scope === 'task') {
        return (
          (!opts.workspaceId || row.workspace_id === opts.workspaceId) &&
          (row.agent === null || (opts.agent !== undefined && row.agent === opts.agent))
        );
      }
      if (!includeShared) return false;
      if (row.scope === 'role') return opts.agent !== undefined && row.agent === opts.agent;
      return row.scope === 'user' || row.scope === 'policy-reference';
    });

    const audiencePriority = (row: KnowledgeRow): number => {
      if (row.scope === 'project' || row.scope === 'task') {
        return opts.agent && row.agent === opts.agent ? 0 : 1;
      }
      return 0;
    };

    // Resolve per (workspace, topic_key): exclude unresolved same-level conflicts without
    // cross-workspace mutual exclusion when `workspaceId` is omitted.
    const byTopic = new Map<string, KnowledgeRow[]>();
    for (const row of eligible) {
      const topicBucket = `${row.workspace_id ?? ''}\0${row.topic_key}`;
      const list = byTopic.get(topicBucket);
      if (list) list.push(row);
      else byTopic.set(topicBucket, [row]);
    }

    const winners: KnowledgeRow[] = [];
    for (const rows of byTopic.values()) {
      const bestScope = Math.min(...rows.map((r) => SCOPE_PRIORITY[r.scope]));
      const scoped = rows.filter((r) => SCOPE_PRIORITY[r.scope] === bestScope);
      const bestAud = Math.min(...scoped.map(audiencePriority));
      const top = scoped.filter((r) => audiencePriority(r) === bestAud);
      if (top.length === 1) winners.push(top[0]);
    }

    // Exclude active-vs-active numeric/negation stem conflicts strictly among distilled
    // `inference` records (never user/artifact/test numbered series; consistent with `conflictsFor`).
    // Compute each inference stem ONCE per recall call to keep N=2,000 inference scale fast.
    const stemCounts = new Map<string, number>();
    const stemKeyById = new Map<string, string>();
    for (const w of winners) {
      if (w.source_type !== 'inference') continue;
      const stem = normalizedConflictStem(w.title);
      if (!stem) continue;
      const sk = `${w.scope}\0${w.workspace_id ?? ''}\0${w.agent ?? ''}\0${stem}`;
      stemKeyById.set(w.id, sk);
      stemCounts.set(sk, (stemCounts.get(sk) ?? 0) + 1);
    }
    const conflictFreeWinners = winners.filter((w) => {
      const sk = stemKeyById.get(w.id);
      return !sk || (stemCounts.get(sk) ?? 0) <= 1;
    });

    let ranked: Array<{ row: KnowledgeRow; score: number }>;
    if (queryTokens.size === 0) {
      // No query: deterministic scope priority → newest.
      ranked = conflictFreeWinners
        .map((row) => ({ row, score: 0 }))
        .sort((a, b) => {
          const pDiff = SCOPE_PRIORITY[a.row.scope] - SCOPE_PRIORITY[b.row.scope];
          if (pDiff !== 0) return pDiff;
          return Date.parse(b.row.created_at) - Date.parse(a.row.created_at);
        });
    } else {
      // Hybrid RRF: Lexical Vietnamese/English ranking + Semantic concept/neural cosine ranking.
      const prepared = this.prepareQuery(queryTokens, rawQuery);
      const lexById = new Map<string, number>();
      const lexEntries: Array<{ id: string; score: number }> = [];
      for (const row of conflictFreeWinners) {
        const ls = this.relevanceScore(row, prepared, nowMs);
        lexById.set(row.id, ls);
        if (ls > 0) lexEntries.push({ id: row.id, score: ls });
      }
      lexEntries.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

      const semHits = this.semanticIndex.rankCandidates(
        rawQuery,
        conflictFreeWinners.map((r) => ({ id: r.id, text: `${r.title}\n${r.topic_key}\n${r.summary}` })),
        {
          minCosine: MIN_SEMANTIC_COSINE,
          extMinCosine: opts.queryVector?.minCosine ?? MIN_NEURAL_COSINE,
          ...(opts.queryVector ? { queryVector: opts.queryVector } : {}),
        },
      );
      const semById = new Map<string, number>(semHits.map((h) => [h.id, h.cosine]));

      const rrfScores = computeRrfScores(
        lexEntries.map((e) => e.id),
        semHits.map((h) => h.id),
      );

      ranked = conflictFreeWinners
        .filter((row) => (lexById.get(row.id) ?? 0) > 0 || semById.has(row.id))
        .map((row) => {
          const lex = lexById.get(row.id) ?? 0;
          const sem = semById.get(row.id) ?? 0;
          const rrf = rrfScores.get(row.id) ?? 0;
          const confidence = Math.max(0, Math.min(1, row.confidence));
          const createdMs = Date.parse(row.created_at);
          const ageDays = Number.isFinite(createdMs) ? Math.max(0, (nowMs - createdMs) / DAY_MS) : 0;
          const accessCount = usageCounts.get(row.id) ?? 0;
          const usageMultiplier = Math.min(1.35, 1 + 0.12 * Math.log1p(accessCount));
          // Combine rank-fused RRF with continuous lexical+semantic signal so exact matches stay sharp.
          const combined =
            (rrf * 100 + lex * 0.35 + sem * 2.0) *
            (0.55 + 0.45 * confidence) *
            (0.85 + 0.15 * Math.exp(-ageDays / 60)) *
            SCOPE_SCORE_MULTIPLIER[row.scope] *
            usageMultiplier;
          return { row, score: combined };
        })
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          const pDiff = SCOPE_PRIORITY[a.row.scope] - SCOPE_PRIORITY[b.row.scope];
          if (pDiff !== 0) return pDiff;
          return Date.parse(b.row.created_at) - Date.parse(a.row.created_at);
        });
    }

    const selectedRows: KnowledgeRow[] = [];
    let chars = 0;
    for (const { row } of ranked) {
      const sz = row.title.length + row.summary.length;
      if (chars + sz > MAX_RETRIEVAL_TEXT) continue;
      selectedRows.push(row);
      chars += sz;
      if (selectedRows.length >= limit) break;
    }
    if (opts.recordUsage === true && queryTokens.size > 0 && selectedRows.length > 0) {
      this.recordAccess(selectedRows.map((r) => r.id));
    }
    return this.toRecordsBatch(selectedRows, memo);
  }

  /**
   * Read-only local provisional recall: surfaces up to `limit` (default 2, max 3)
   * recent high-confidence (`>= 0.70`, `<= 14 days`), non-sensitive, local-only
   * (`sensitivity = 'local'`, `source_type IN ('inference', 'user')`) `candidate` items
   * that match the query and do NOT conflict (by topicKey OR semantic similarity >= 0.62)
   * with any active record in scope. NEVER marks items active, NEVER eligible for cloud push.
   */
  recallProvisional(opts: {
    workspaceId?: string;
    agent?: string;
    query?: string;
    limit?: number;
    queryVector?: { model: string; vector: Float32Array; minCosine?: number } | null;
  } = {}): KnowledgeRecord[] {
    const rawQuery = (opts.query ?? '').trim();
    const queryTokens = new Set(recallQueryTokens(rawQuery));
    if (queryTokens.size === 0) return [];
    const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 2), 3));
    const nowMs = this.nowFn().getTime();
    const maxAgeMs = PROVISIONAL_MAX_AGE_DAYS * DAY_MS;

    const activeRows = opts.workspaceId
      ? this.db.all<KnowledgeRow>(
          `SELECT * FROM knowledge_records
           WHERE state = 'active' AND (workspace_id = ? OR workspace_id IS NULL)`,
          opts.workspaceId,
        )
      : this.db.all<KnowledgeRow>(
          `SELECT * FROM knowledge_records WHERE state = 'active'`,
        );
    const activeTopics = new Set(activeRows.map((r) => r.topic_key));
    const activeDocs = activeRows.map((r) => ({
      id: r.id,
      text: `${r.title}\n${r.topic_key}\n${r.summary}`,
    }));
    const candidates = this.db.all<KnowledgeRow>(
      `SELECT * FROM knowledge_records
       WHERE state = 'candidate' AND sensitivity = 'local' AND source_type IN ('inference', 'user')
         AND COALESCE(tainted, 0) = 0
       ORDER BY created_at DESC, id ASC LIMIT 200`,
    );

    const eligible = candidates.filter((row) => {
      if (row.confidence < PROVISIONAL_MIN_CONFIDENCE) return false;
      if (activeTopics.has(row.topic_key)) return false;
      const createdMs = Date.parse(row.created_at);
      if (!Number.isFinite(createdMs) || nowMs - createdMs > maxAgeMs) return false;
      if (containsSensitiveMaterial({ title: row.title, summary: row.summary })) return false;
      if (row.scope === 'project' || row.scope === 'task') {
        return (
          (!opts.workspaceId || row.workspace_id === opts.workspaceId) &&
          (row.agent === null || (opts.agent !== undefined && row.agent === opts.agent))
        );
      }
      if (row.scope === 'role') return opts.agent !== undefined && row.agent === opts.agent;
      return row.scope === 'user' || row.scope === 'policy-reference';
    });
    if (eligible.length === 0) return [];

    const semHits = this.semanticIndex.rankCandidates(
      rawQuery,
      eligible.map((r) => ({ id: r.id, text: `${r.title}\n${r.topic_key}\n${r.summary}` })),
      {
        minCosine: 0.34,
        extMinCosine: opts.queryVector?.minCosine ?? MIN_NEURAL_COSINE,
        ...(opts.queryVector ? { queryVector: opts.queryVector } : {}),
      },
    );
    const semById = new Map<string, number>(semHits.map((h) => [h.id, h.cosine]));

    const prepared = this.prepareQuery(queryTokens, rawQuery);
    const ordered = eligible
      .map((row) => {
        const lex = this.relevanceScore(row, prepared, nowMs);
        const sem = semById.get(row.id) ?? 0;
        const score = lex > 0 || semById.has(row.id) ? (lex + sem * 2.5) * 0.6 : 0;
        return { row, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || Date.parse(b.row.created_at) - Date.parse(a.row.created_at));

    // Rank by query relevance first, then check semantic active-conflict (>= 0.62 under 46/54 weights) only on top candidates.
    const winners: KnowledgeRow[] = [];
    for (const { row } of ordered) {
      if (activeDocs.length > 0) {
        const conflictHits = this.semanticIndex.rankCandidates(
          `${row.title}\n${row.summary}`,
          activeDocs,
          { minCosine: 0.62 },
        );
        if (conflictHits.length > 0) continue;
      }
      winners.push(row);
      if (winners.length >= limit) break;
    }

    return this.toRecordsBatch(winners);
  }

  /** Precompute query-level NFC/folded tokens and technical anchor flags ONCE per recall call. */
  private prepareQuery(queryTokens: ReadonlySet<string>, rawQuery: string): {
    queryHasDiacritics: boolean;
    denomTokens: number;
    entries: Array<{ token: string; folded: string; lowSignal: boolean; anchor: boolean }>;
  } {
    const rawNfc = rawQuery.normalize('NFC').toLowerCase();
    const queryHasDiacritics = /[^\x00-\x7F]/.test(rawNfc);
    let activeQueryTokens: string[];
    if (queryHasDiacritics) {
      const rawNfcList = (rawNfc.match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2);
      const meaningfulNfc = Array.from(
        new Set(rawNfcList.filter((t) => queryTokens.has(foldRecallText(t)))),
      );
      activeQueryTokens = meaningfulNfc.length > 0 ? meaningfulNfc : Array.from(queryTokens);
      // Strip phrase-level homograph `đánh giá` from matching bare `giá` in pricing records.
      if (rawNfc.includes('đánh giá')) {
        activeQueryTokens = activeQueryTokens.filter((t) => t !== 'giá' && t !== 'đánh');
      }
    } else {
      activeQueryTokens = Array.from(queryTokens);
    }

    // Preserve original casing from `rawQuery` so non-Vietnamese ALL-CAPS acronyms (`ROAS`, `JWT`, `LRU`)
    // are recognized by `isTechnicalAnchor`, while CAPS-LOCK queries and mixed-case Vietnamese
    // syllables (`THANH`, `QUY`) cannot bypass the multi-word coverage gate (F-1).
    const isAllCapsQuery = /[a-z]/i.test(rawQuery) && rawQuery === rawQuery.toUpperCase();
    const rawCaseByLower = new Map<string, string>();
    for (const tok of rawQuery.normalize('NFC').match(/[\p{L}\p{N}_-]+/gu) ?? []) {
      rawCaseByLower.set(tok.toLowerCase(), tok);
    }

    const entries = activeQueryTokens.map((token) => {
      const originalCase = rawCaseByLower.get(token) ?? token;
      return {
        token,
        folded: foldRecallText(token),
        lowSignal: LOW_SIGNAL_VI_TOKENS.has(token),
        anchor: isTechnicalAnchor(originalCase, isAllCapsQuery),
      };
    });

    return {
      queryHasDiacritics,
      denomTokens: Math.max(activeQueryTokens.length, queryTokens.size),
      entries,
    };
  }

  /**
   * Diacritic-aware Vietnamese/English token relevance:
   *  - When the query contains Vietnamese diacritics, requires exact NFC token matching
   *    for accented tokens (preventing homograph noise like `họp`/`hộp`, `quý`/`quy`,
   *    `bò`/`bộ`, `nhân`/`nhận`, `ban`/`bàn`, `đánh giá`/`giá`), while keeping ASCII
   *    queries 100% diacritic-folded for accent-free Vietnamese typing.
   *  - Enforces a minimum coverage gate on long sentences (`>= 4` tokens): a lone
   *    incidental short token match cannot inject an unrelated record.
   */
  private relevanceScore(
    row: KnowledgeRow,
    prepared: {
      queryHasDiacritics: boolean;
      denomTokens: number;
      entries: Array<{ token: string; folded: string; lowSignal: boolean; anchor: boolean }>;
    },
    nowMs: number,
  ): number {
    if (prepared.entries.length === 0) return 0;

    let titleTokens: Set<string>;
    let topicTokens: Set<string>;
    let summaryTokens: Set<string>;

    if (prepared.queryHasDiacritics) {
      const nfcToks = (text: string): Set<string> =>
        new Set(
          (text.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2),
        );
      titleTokens = nfcToks(row.title);
      topicTokens = nfcToks(row.topic_key);
      summaryTokens = nfcToks(row.summary);
      // Also allow ASCII folded topicKey tokens (e.g. `vault-sync`, `sqlite`) to match NFC query tokens.
      for (const ft of recallFoldedTokens(row.topic_key)) topicTokens.add(ft);
    } else {
      titleTokens = new Set(recallFoldedTokens(row.title));
      topicTokens = new Set(recallFoldedTokens(row.topic_key));
      summaryTokens = new Set(recallFoldedTokens(row.summary));
    }

    let raw = 0;
    let matchedCount = 0;
    let contentMatchedCount = 0;
    let hasStrongSingleAnchor = false;
    for (const q of prepared.entries) {
      const inTitle = titleTokens.has(q.token);
      const inTopic = topicTokens.has(q.token) || topicTokens.has(q.folded);
      const inSummary = summaryTokens.has(q.token);
      if (inTitle || inTopic || inSummary) {
        matchedCount += 1;
        if (!q.lowSignal) contentMatchedCount += 1;
        if (inTitle) raw += 2.5;
        if (inTopic) raw += 2.0;
        if (inSummary) raw += 1.0;
        if ((inTitle || inTopic) && q.anchor) {
          hasStrongSingleAnchor = true;
        }
      }
    }
    if (raw === 0) return 0;

    // Minimum lexical coverage gate for multi-word sentences (uses original token count so
    // homograph stripping never lowers the bar, and ignores structural boilerplate words):
    const denomTokens = prepared.denomTokens;
    if (
      !hasStrongSingleAnchor &&
      ((denomTokens >= 4 && (matchedCount < 2 || contentMatchedCount < 1)) ||
        (denomTokens >= 5 && (matchedCount / denomTokens < 0.45 || contentMatchedCount < 2)))
    ) {
      return 0;
    }

    const confidence = Math.max(0, Math.min(1, row.confidence));
    const createdMs = Date.parse(row.created_at);
    const ageDays = Number.isFinite(createdMs) ? Math.max(0, (nowMs - createdMs) / DAY_MS) : 0;
    return (
      raw *
      (0.5 + 0.5 * confidence) *
      (0.85 + 0.15 * Math.exp(-ageDays / 60)) *
      SCOPE_SCORE_MULTIPLIER[row.scope]
    );
  }

  /** Local FTS5 search over active/candidate knowledge records (works 100% offline, with optional tenant scoping). */
  search(
    query: string,
    limit = 20,
    opts?: { workspaceId?: string; activeOnly?: boolean },
  ): KnowledgeRecord[] {
    const terms = Array.from(tokenize(query)).slice(0, 6);
    if (terms.length === 0) return [];
    const matchExpr = terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
    const lim = Math.max(1, Math.min(Math.trunc(limit), 100));
    const stateClause = opts?.activeOnly ? `r.state = 'active'` : `r.state IN ('candidate', 'active')`;
    const params: Array<string | number> = [matchExpr];
    let wsClause = '';
    if (opts?.workspaceId) {
      wsClause = ` AND (r.workspace_id = ? OR r.workspace_id IS NULL)`;
      params.push(opts.workspaceId);
    }
    params.push(lim);

    try {
      const rows = this.db.all<KnowledgeRow>(
        `SELECT r.* FROM knowledge_fts f
         JOIN knowledge_records r ON r.id = f.record_id
         WHERE knowledge_fts MATCH ? AND ${stateClause}${wsClause}
         ORDER BY bm25(knowledge_fts) ASC
         LIMIT ?`,
        ...params,
      );
      return this.toRecordsBatch(rows);
    } catch {
      return [];
    }
  }

  /** Publishable subset eligible for cloud MyGraph sync (exact Obsidian gate + never tainted). */
  listShareableActive(): KnowledgeRecord[] {
    return this.list({ state: 'active', sensitivity: 'shareable' }).filter(
      (r) => r.sourceCurrent && !r.expired && !r.tainted && r.conflicts.length === 0,
    );
  }

  getStats(): KnowledgeStats {
    const all = this.list({ includeInactive: true });
    const eventsRow = this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM knowledge_events');
    return {
      total: all.length,
      candidate: all.filter((r) => r.state === 'candidate').length,
      active: all.filter((r) => r.state === 'active').length,
      shareable: all.filter((r) => r.state === 'active' && r.sensitivity === 'shareable').length,
      conflicts: all.filter((r) => r.state === 'active' && r.conflicts.length > 0).length,
      expired: all.filter((r) => r.state === 'active' && r.expired).length,
      events: Number(eventsRow?.cnt ?? 0),
    };
  }

  /**
   * Find stale unreviewed `inference` candidate IDs older than `maxAgeDays`.
   * Bidirectional clock-skew safety:
   *  - Backward skew: bails out if any candidate timestamp lies >5 minutes in the future.
   *  - Forward skew: bails out if the system clock jumped >180 days past the newest record in the
   *    entire store (prevents a mis-set clock like 2028 from wiping every candidate in one click).
   */
  private findStaleInferenceCandidateIds(maxAgeDays = 30): string[] {
    const days = Math.max(1, Math.min(365, Math.trunc(maxAgeDays)));
    const nowMs = this.nowFn().getTime();
    const cutoffMs = nowMs - days * DAY_MS;
    const candidates = this.db.all<KnowledgeRow>(
      `SELECT * FROM knowledge_records WHERE state = 'candidate' ORDER BY created_at ASC`,
    );
    if (candidates.length === 0) return [];

    // Backward clock-skew guard.
    const futureSkewThreshold = nowMs + 5 * 60 * 1000;
    if (
      candidates.some((row) => {
        const ms = Date.parse(row.created_at);
        return Number.isFinite(ms) && ms > futureSkewThreshold;
      })
    ) {
      return [];
    }

    // Forward clock-skew guard: if the newest record in the store is >180 days behind `nowMs`,
    // treat the clock as potentially jumped forward and skip mass auto-pruning.
    const latestRow = this.db.get<{ latest: string | null }>(
      `SELECT MAX(created_at) AS latest FROM knowledge_records`,
    );
    const latestMs = latestRow?.latest ? Date.parse(latestRow.latest) : Number.NaN;
    if (Number.isFinite(latestMs) && nowMs - latestMs > 180 * DAY_MS) {
      return [];
    }

    return candidates
      .filter((row) => {
        if (row.source_type !== 'inference') return false;
        const createdMs = Date.parse(row.created_at);
        return Number.isFinite(createdMs) && createdMs <= cutoffMs;
      })
      .map((row) => row.id);
  }

  /**
   * Find near-duplicate pending `inference` candidate IDs within the SAME `(workspace_id, scope, kind)`
   * partition. Keeps the higher-confidence / newer candidate and returns the redundant duplicate IDs.
   * Strict semantic safety: requires `isLexicalNearDuplicate(..., 0.92)` + identical NFC polarity/antonym
   * signature (distinguishes `dùng`/`dừng`, `bật`/`tắt`, `trước`/`sau`, `enable`/`disable`, `before`/`after`)
   * + ordered bigram Jaccard >= 0.85. NEVER touches `active` or human-authored candidates.
   */
  private findDuplicateInferenceCandidateIds(): string[] {
    const rows = this.db.all<KnowledgeRow>(
      `SELECT * FROM knowledge_records
       WHERE state = 'candidate' AND source_type = 'inference'
       ORDER BY confidence DESC, created_at DESC, id DESC
       LIMIT 200`,
    );
    if (rows.length < 2) return [];

    const polarityTokens = new Set([
      'không', 'chưa', 'đừng', 'dừng', 'ngừng', 'cấm', 'tránh', 'tắt', 'bật', 'hủy', 'bỏ',
      'dùng', 'trước', 'sau', 'tăng', 'giảm', 'mở', 'đóng', 'thêm', 'xóa', 'giữ',
      'never', 'not', 'dont', 'cannot', 'cant', 'avoid', 'prohibit', 'forbid', 'stop',
      'start', 'disable', 'enable', 'allow', 'deny', 'disallow', 'before', 'after',
      'remove', 'drop', 'add', 'keep', 'always', 'only', 'must',
    ]);
    const cmpAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const nfcTokens = (text: string): string[] =>
      (text.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2);
    const polaritySig = (text: string): string => {
      const cleaned = text
        .normalize('NFC')
        .toLowerCase()
        .replace(/['’]/g, '')
        .replace(/không\s+(?:gian|khí|trung|phận|quân|ảnh|lưu)(?=$|[^\p{L}\p{N}])/gu, ' ');
      const toks = cleaned.match(/[\p{L}\p{N}]+/gu) ?? [];
      const hits = new Set<string>();
      for (let i = 0; i < toks.length; i++) {
        if (polarityTokens.has(toks[i])) hits.add(toks[i]);
        else if (toks[i] === 'khong' && i + 1 < toks.length) hits.add('không');
      }
      return Array.from(hits).sort(cmpAscii).join('|');
    };
    const bigrams = (toks: readonly string[]): Set<string> => {
      const s = new Set<string>();
      for (let i = 0; i + 1 < toks.length; i++) s.add(`${toks[i]}\u0000${toks[i + 1]}`);
      return s;
    };
    const jaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
      if (a.size === 0 || b.size === 0) return 0;
      let hit = 0;
      for (const t of a) if (b.has(t)) hit += 1;
      const union = a.size + b.size - hit;
      return union > 0 ? hit / union : 0;
    };

    const meta = rows.map((row) => {
      const toks = nfcTokens(row.title);
      return {
        row,
        partition: `${row.workspace_id ?? ''}\u0000${row.scope}\u0000${row.agent ?? ''}\u0000${row.kind}`,
        polarity: polaritySig(row.title),
        bigrams: bigrams(toks),
        tokenCount: toks.length,
      };
    });

    const dupes = new Set<string>();
    for (let i = 0; i < meta.length; i++) {
      if (dupes.has(meta[i].row.id) || meta[i].tokenCount < 3) continue;
      for (let j = i + 1; j < meta.length; j++) {
        if (dupes.has(meta[j].row.id) || meta[j].tokenCount < 3) continue;
        if (meta[i].partition !== meta[j].partition) continue;
        if (meta[i].polarity !== meta[j].polarity) continue;
        if (!isLexicalNearDuplicate(meta[i].row.title, meta[j].row.title, 0.92)) continue;
        if (jaccard(meta[i].bigrams, meta[j].bigrams) < 0.85) continue;
        dupes.add(meta[j].row.id);
      }
    }
    return Array.from(dupes);
  }

  /** Count dead/orphaned rows in auxiliary tables referencing missing or inactive records. */
  private countOrphanAuxRows(): number {
    const deadSql = (table: string) =>
      `SELECT COUNT(*) AS cnt FROM ${table}
       WHERE record_id NOT IN (SELECT id FROM knowledge_records WHERE state IN ('candidate', 'active'))`;
    const tables = ['knowledge_embeddings', 'knowledge_usage', 'knowledge_review_extensions', 'knowledge_fts'];
    let total = 0;
    for (const tbl of tables) {
      try {
        const row = this.db.get<{ cnt: number }>(deadSql(tbl));
        total += Number(row?.cnt ?? 0);
      } catch {
        // Optional auxiliary table absent — ignore safely.
      }
    }
    return total;
  }

  /**
   * Strictly read-only L6 Local Knowledge Graph health audit (works 100% offline).
   * Deterministic healthScore in [0, 100]; zero mutations.
   */
  getLocalGraphHealth(maxStaleDays = 30): LocalKnowledgeHealthSummary {
    const stats = this.getStats();
    const staleCandidates = this.findStaleInferenceCandidateIds(maxStaleDays).length;
    const duplicateCandidates = this.findDuplicateInferenceCandidateIds().length;
    const orphanAuxRows = this.countOrphanAuxRows();

    const conflictPenalty = Math.min(30, stats.conflicts * 12);
    const expiredPenalty = Math.min(20, stats.expired * 6);
    const duplicatePenalty = Math.min(20, duplicateCandidates * 5);
    const stalePenalty = Math.min(15, staleCandidates * 3);
    const orphanPenalty = Math.min(15, orphanAuxRows > 0 ? Math.min(15, Math.ceil(orphanAuxRows / 2) * 3) : 0);
    const healthScore = Math.max(
      0,
      Math.min(100, 100 - conflictPenalty - expiredPenalty - duplicatePenalty - stalePenalty - orphanPenalty),
    );

    return {
      healthScore,
      total: stats.total,
      active: stats.active,
      candidate: stats.candidate,
      shareable: stats.shareable,
      conflicts: stats.conflicts,
      expired: stats.expired,
      staleCandidates,
      duplicateCandidates,
      orphanAuxRows,
    };
  }

  /**
   * Idempotent Local L6 Self-Curator (works 100% offline):
   *  1. Auto-retracts stale unreviewed `inference` candidates older than `maxAgeDays` (default 30d).
   *  2. Auto-retracts strict near-duplicate pending `inference` candidates (capped at 50/run).
   *  3. Cleans dead/orphaned rows in `knowledge_embeddings`, `knowledge_usage`,
   *     `knowledge_review_extensions`, and `knowledge_fts` (syncing in-memory vector cache).
   * NEVER deletes `knowledge_records` or `knowledge_events`, NEVER touches `active` records,
   * and NEVER auto-resolves active contradictions.
   */
  runLocalCurator(opts: { maxAgeDays?: number; actor?: string } = {}): LocalCuratorResult {
    const maxAgeDays =
      typeof opts.maxAgeDays === 'number' && Number.isFinite(opts.maxAgeDays)
        ? Math.max(1, Math.min(365, Math.trunc(opts.maxAgeDays)))
        : 30;
    const actor = requiredText(opts.actor || 'system-curator', 'actor', 120);
    const healthBefore = this.getLocalGraphHealth(maxAgeDays);

    const pruneRes = this.pruneStaleCandidates(maxAgeDays, actor);
    const stalePruned = pruneRes.pruned;

    const dupIds = this.findDuplicateInferenceCandidateIds().slice(0, 50);
    let duplicatesRetracted = 0;
    if (dupIds.length > 0) {
      this.db.transaction(() => {
        for (const id of dupIds) {
          try {
            this.retract(id, actor, 'Auto-deduplicated near-identical candidate (L6 local curator)');
            duplicatesRetracted += 1;
          } catch {
            // Skip individual failures safely.
          }
        }
      });
    }

    let orphanAuxCleaned = 0;
    this.db.transaction(() => {
      try {
        const deadEmbCountRow = this.db.get<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM knowledge_embeddings
           WHERE record_id NOT IN (SELECT id FROM knowledge_records WHERE state IN ('candidate', 'active'))`,
        );
        const deadEmbCount = Number(deadEmbCountRow?.cnt ?? 0);
        if (deadEmbCount > 0) {
          const deadEmbeddingRows = this.db.all<{ record_id: string }>(
            `SELECT DISTINCT record_id FROM knowledge_embeddings
             WHERE record_id NOT IN (SELECT id FROM knowledge_records WHERE state IN ('candidate', 'active'))`,
          );
          for (const row of deadEmbeddingRows) {
            this.semanticIndex.deleteRecord(row.record_id);
          }
          orphanAuxCleaned += deadEmbCount;
        }
      } catch {
        // Optional auxiliary table absent — ignore safely (consistent with countOrphanAuxRows).
      }

      const auxTables = ['knowledge_usage', 'knowledge_review_extensions', 'knowledge_fts'];
      for (const tbl of auxTables) {
        try {
          const before = this.db.get<{ cnt: number }>(
            `SELECT COUNT(*) AS cnt FROM ${tbl}
             WHERE record_id NOT IN (SELECT id FROM knowledge_records WHERE state IN ('candidate', 'active'))`,
          );
          const count = Number(before?.cnt ?? 0);
          if (count > 0) {
            this.db.run(
              `DELETE FROM ${tbl}
               WHERE record_id NOT IN (SELECT id FROM knowledge_records WHERE state IN ('candidate', 'active'))`,
            );
            orphanAuxCleaned += count;
          }
        } catch {
          // Optional auxiliary table absent — ignore safely.
        }
      }

      if (stalePruned > 0 || duplicatesRetracted > 0 || orphanAuxCleaned > 0) {
        this.insertEvent('curated', {
          actor,
          recordId: null,
          workspaceId: null,
          detail: { stalePruned, duplicatesRetracted, orphanAuxCleaned },
        });
      }
    });

    const healthAfter = this.getLocalGraphHealth(maxAgeDays);
    return {
      ok: true,
      stalePruned,
      duplicatesRetracted,
      orphanAuxCleaned,
      healthBefore,
      healthAfter,
    };
  }

  /**
   * SessionCandidateHook (Slice 1 → Slice 2 bridge): capture distilled decisions
   * from completed desktop sessions into the Review Inbox as `candidate` items
   * (`sensitivity: 'local'`, never auto-promoted). Best-effort; never throws.
   */
  onWorkBlockDistilled(block: SessionMemoryWriteInput, raw: AgentSessionInput): void {
    // Never turn failed turns into L3 Review Inbox decision candidates.
    if (block.outcome === 'failed') return;
    if (!block.decisions || block.decisions.length === 0) return;
    const topicBase = slugifyTopic(block.featureSpec || block.specsTouched[0] || raw.agentId);
    const workspaceId = raw.workspaceId?.trim() || 'default';
    // Near-duplicate guard:
    //  1. Exact folded-title dedupe over `candidate`, `active`, and USER-retracted rows
    //     (system-pruned rows never permanently block future re-capture).
    //  2. Title-only lexical near-duplicate guard (numeric + negation sensitive) ONLY over
    //     `candidate` and `active` rows so distinct decisions in the same turn, updated rules
    //     ("12 tháng" vs "24 tháng"), or revised rules after retraction are NEVER silently dropped.
    let knownTitles: Set<string>;
    let liveTitles: string[];
    try {
      const rows = this.db.all<{ title: string; state: KnowledgeState; retracted_by: string | null }>(
        `SELECT title, state, retracted_by FROM knowledge_records
         WHERE workspace_id = ?
           AND (
             state IN ('candidate', 'active')
             OR (
               state = 'retracted'
               AND retracted_by = 'user'
               AND (retracted_reason IS NULL OR retracted_reason NOT LIKE 'Auto-pruned stale inference candidate%')
             )
           )
         ORDER BY created_at DESC LIMIT 500`,
        workspaceId,
      );
      knownTitles = new Set(rows.map((r) => normalizedTitleKey(r.title)));
      liveTitles = rows.filter((r) => r.state !== 'retracted').map((r) => r.title);
    } catch {
      return;
    }

    // Security (allow-list + FAIL-CLOSED briefing taint + step origin gate):
    // Only turns whose EVERY tool step is an explicit local CLI check in `SAFE_LOCAL_ONLY_STEPS`
    // (NEVER third-party `extension`, `memory`, or `mcp` tools — prevents `git.diff` spoofing!)
    // AND whose caller explicitly attested `briefingHadExternalContext === false` (no cloud/graph/
    // provisional/pinned briefing AND no unverified renderer `history`) can emit `confidence: 0.75`.
    // Missing (`undefined`) or tainted (`true`) callers fail closed to `0.45` (Review Inbox only).
    const steps = Array.isArray(raw.steps) ? raw.steps : [];
    const allStepsLocallySafe = steps.every((s) => {
      if (!s || typeof s !== 'object') return false;
      if (s.origin === 'extension' || s.origin === 'memory' || s.origin === 'mcp') return false;
      const rawLabel = typeof s.label === 'string' ? s.label.trim() : '';
      if (!rawLabel || /^(?:ext|extension|mcp)[:./]/i.test(rawLabel)) return false;
      const norm = normalizeStepLabel(rawLabel);
      return norm.length > 0 && SAFE_LOCAL_ONLY_STEPS.has(norm);
    });
    const isTaintedTurn = Boolean(raw.tainted);
    const derivedConfidence =
      !isTaintedTurn && block.outcome === 'success' && allStepsLocallySafe && raw.briefingHadExternalContext === false
        ? 0.75
        : 0.45;

    for (const decision of block.decisions.slice(0, 3)) {
      const safeDecision = redactSensitiveText(decision).text.trim();
      if (safeDecision.length < 16) continue;
      // Skip pure tool-execution log lines; keep genuine decisions/lessons.
      if (/^Tool\s+[A-Za-z0-9._-]+$/i.test(safeDecision)) continue;

      const safeSummary = redactSensitiveText(`${block.summary}\n${safeDecision}`).text.slice(0, 1100).trim();
      const title = safeDecision.slice(0, 150).trim();
      const titleKey = normalizedTitleKey(title);
      if (!titleKey || knownTitles.has(titleKey)) continue;
      if (liveTitles.some((existingTitle) => isLexicalNearDuplicate(title, existingTitle, 0.92))) {
        continue;
      }
      // Append 6-char title hash so distinct decisions sharing a long prefix never collide on topic_key.
      const titleHash6 = crypto.createHash('sha256').update(titleKey, 'utf8').digest('hex').slice(0, 6);
      const candidateTopicKey = `${topicBase}:${slugifyTopic(title).slice(0, 36)}-${titleHash6}`;
      try {
        this.capture({
          scope: 'project',
          workspaceId,
          agent: raw.agentId && AGENT_RE.test(raw.agentId) ? raw.agentId : null,
          kind: 'decision',
          title,
          summary: safeSummary,
          topicKey: candidateTopicKey,
          source: {
            type: 'inference',
            uri: `izzi://session/${raw.turnId || raw.finishedAt || 'turn'}`,
          },
          author: raw.agentId || 'desktop-agent',
          evidence: 'derived',
          confidence: derivedConfidence,
          sensitivity: 'local',
          ...(isTaintedTurn ? { tainted: true } : {}),
        });
        knownTitles.add(titleKey);
        liveTitles.push(title);
      } catch {
        // Best-effort — validation rejection (e.g. residual PII) safely skips capture.
      }
    }
  }
}
