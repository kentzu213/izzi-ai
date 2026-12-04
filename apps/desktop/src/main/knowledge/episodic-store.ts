/**
 * EpisodicStore — local SQLite L1–L2 episodic observation store (turns, tool
 * steps, errors) backing the 3-step progressive-disclosure memory tools.
 *
 * Uses `WorkDb` so production shares the app's `better-sqlite3` connection while
 * unit tests run the same SQL + FTS5 on Node's built-in `node:sqlite`.
 *
 * Invariants:
 *  - Every `title`/`detail` passes `redactSensitiveText` BEFORE clipping and
 *    again after clipping, so no secret/PII (keys, JWTs, emails, VN phones,
 *    cards, Zalo links) is ever persisted.
 *  - `title <= 160`, `detail <= 800` characters.
 *  - Bounded retention: once rows exceed `PRUNE_TRIGGER`, the oldest rows (and
 *    their FTS entries) are deleted down to `MAX_OBSERVATIONS` in one transaction.
 *  - Search = FTS5 BM25 + Vietnamese diacritic-folded token re-ranking, because
 *    FTS5 `unicode61` keeps `đ` distinct from `d` (`dong goi` must match `Đóng gói`).
 *
 * @module main/knowledge/episodic-store
 */

import * as crypto from 'node:crypto';
import { tableColumns, type WorkDb } from '../work/work-sqlite';
import { redactSensitiveText } from '../../shared/secret-pii-gate';
import {
  isTrivialTurn,
  recallFoldedTokens,
  recallQueryTokens,
  type SessionOutcome,
} from '../../shared/memory-loop-types';
import {
  buildLocalConceptVector,
  cosineSimilarity,
  decodeVector,
  encodeVector,
  LOCAL_VECTOR_DIM,
  LOCAL_VECTOR_MODEL,
} from './semantic-index';

export type EpisodicKind = 'turn' | 'tool' | 'error';

export interface EpisodicObservation {
  id: string;
  seq: number;
  turnId: string | null;
  sessionId: string | null;
  workspaceId: string | null;
  agentId: string;
  kind: EpisodicKind;
  title: string;
  detail: string;
  outcome: SessionOutcome;
  /** True when captured from a turn that recalled tainted local knowledge. */
  tainted?: boolean;
  createdAt: string;
}

export interface RecordTurnInput {
  turnId?: string;
  sessionId?: string;
  workspaceId?: string;
  agentId: string;
  request: string;
  reply: string;
  outcome?: SessionOutcome;
  /** True when the turn recalled tainted local knowledge (prevents 2nd-hop episodic laundering). */
  tainted?: boolean;
  steps?: ReadonlyArray<{ label: string; status: string; detail?: string }>;
}

export const MAX_OBSERVATIONS = 5000;
export const PRUNE_TRIGGER = 5200;
export const MAX_TITLE_CHARS = 160;
export const MAX_DETAIL_CHARS = 800;
export const MAX_TOOL_OBSERVATIONS_PER_TURN = 12;

/** Hard memory ceiling to avoid OOM on multi-MB blobs while still redacting whole turns intact. */
const PRE_REDACT_CAP = 64_000;
const MEMORY_TOOL_LABELS = new Set(['memory_search', 'memory_timeline', 'memory_get']);
const MAX_ID_CHARS = 128;
const MAX_AGENT_CHARS = 64;
const SEARCH_DEFAULT_LIMIT = 8;
const SEARCH_MAX_LIMIT = 30;
const RECENT_DEFAULT_LIMIT = 10;
const RECENT_MAX_LIMIT = 50;
const TIMELINE_DEFAULT_SPAN = 3;
const TIMELINE_MAX_SPAN = 10;
const GET_MAX_IDS = 20;
const FTS_CANDIDATES = 100;
/** Recent rows scanned for diacritic-folded matching (FTS5 cannot fold `đ`). */
const FOLDED_SCAN_WINDOW = 1000;
const FTS_HIT_BONUS = 1.5;

const VALID_KINDS = new Set<string>(['turn', 'tool', 'error']);
const VALID_OUTCOMES = new Set<string>(['success', 'partial', 'failed', 'abandoned']);

interface ObservationRow {
  id: string;
  seq: number;
  turn_id: string | null;
  session_id: string | null;
  workspace_id: string | null;
  agent_id: string;
  kind: EpisodicKind;
  title: string;
  detail: string;
  outcome: SessionOutcome;
  tainted?: number;
  created_at: string;
}

/** Initialize the episodic observation table, indexes, and FTS5 index (idempotent). */
export function ensureEpisodicSchema(db: WorkDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_observations (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      turn_id TEXT,
      session_id TEXT,
      workspace_id TEXT,
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL,
      outcome TEXT NOT NULL,
      tainted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agent_observations_seq
      ON agent_observations(seq DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_observations_scope_seq
      ON agent_observations(workspace_id, agent_id, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_observations_turn
      ON agent_observations(turn_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS agent_observations_fts USING fts5(
      obs_id UNINDEXED,
      title,
      detail,
      agent_id,
      kind
    );

    CREATE TABLE IF NOT EXISTS agent_observation_embeddings (
      obs_id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector_blob BLOB NOT NULL
    );
  `);

  // Additive migration for pre-existing openclaw.db profiles.
  const obsCols = tableColumns(db, 'agent_observations');
  if (!obsCols.has('tainted')) {
    db.exec(`ALTER TABLE agent_observations ADD COLUMN tainted INTEGER NOT NULL DEFAULT 0`);
  }
}

/**
 * Collapse horizontal whitespace and blank lines but KEEP line breaks, so the
 * memory tools can strip role-prefix lines (`system: …`) line by line on read.
 */
function collapse(text: string): string {
  return text
    .split(/\r\n?|\n/)
    .map((line) => line.replace(/[^\S\n]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Redact FULL text → collapse → clip → redact again (clipping never splits a secret/PII token). */
function safeText(raw: unknown, max: number): string {
  const full = String(raw ?? '');
  const bounded = full.length > PRE_REDACT_CAP ? full.slice(0, PRE_REDACT_CAP) : full;
  const first = collapse(redactSensitiveText(bounded).text);
  return redactSensitiveText(clip(first, max)).text;
}

function optionalId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_ID_CHARS) : null;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function firstLine(text: string): string {
  return (
    String(text ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  );
}

function deriveOutcome(steps: ReadonlyArray<{ status: string }>): SessionOutcome {
  const errors = steps.filter((s) => s.status === 'error').length;
  if (steps.length > 0 && errors === steps.length) return 'failed';
  if (errors > 0) return 'partial';
  return 'success';
}

function toObservation(row: ObservationRow): EpisodicObservation {
  return {
    id: row.id,
    seq: Number(row.seq),
    turnId: row.turn_id,
    sessionId: row.session_id,
    workspaceId: row.workspace_id,
    agentId: row.agent_id,
    kind: row.kind,
    title: row.title,
    detail: row.detail,
    outcome: row.outcome,
    tainted: (row.tainted ?? 0) !== 0,
    createdAt: row.created_at,
  };
}

/** Raw (unfolded) FTS tokens: FTS5 `unicode61` lowercases but keeps `đ`, so query as typed. */
function ftsMatchExpression(query: string): string | null {
  const raw = (String(query ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (t) => t.length >= 2,
  );
  const unique = Array.from(new Set(raw)).slice(0, 8);
  if (unique.length === 0) return null;
  return unique.map((t) => `"${t}"*`).join(' OR ');
}

function tokenMatches(tokens: ReadonlySet<string>, queryToken: string): boolean {
  if (tokens.has(queryToken)) return true;
  if (queryToken.length < 3) return false;
  for (const t of tokens) {
    if (t.startsWith(queryToken)) return true;
  }
  return false;
}

/** Strip turn-formatting labels (`Yêu cầu:` / `Trả lời:`) before indexing/scoring so `Trả lời:` never folds into `lỗi`. */
function stripTurnTemplateLabels(text: string): string {
  return String(text ?? '').replace(/^\s*(?:Yêu cầu|Trả lời)\s*:\s*/gmu, '');
}

/** Diacritic-folded overlap score: title 2.0, detail 1.0, agent/kind 0.5 per query token. */
function foldedScore(row: ObservationRow, queryTokens: readonly string[]): number {
  const title = new Set(recallFoldedTokens(row.title));
  const detail = new Set(recallFoldedTokens(stripTurnTemplateLabels(row.detail)));
  const meta = new Set(recallFoldedTokens(`${row.agent_id} ${row.kind}`));
  let score = 0;
  for (const qt of queryTokens) {
    if (tokenMatches(title, qt)) score += 2;
    if (tokenMatches(detail, qt)) score += 1;
    if (tokenMatches(meta, qt)) score += 0.5;
  }
  return score;
}

interface ScopeFilter {
  workspaceId?: string;
  agentId?: string;
  kind?: string;
}

function scopeClauses(filter: ScopeFilter, alias = ''): { sql: string; params: unknown[] } {
  const p = alias ? `${alias}.` : '';
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.workspaceId) {
    clauses.push(`(${p}workspace_id = ? OR ${p}workspace_id IS NULL)`);
    params.push(filter.workspaceId);
  }
  if (filter.agentId) {
    clauses.push(`${p}agent_id = ?`);
    params.push(filter.agentId);
  }
  if (filter.kind) {
    clauses.push(`${p}kind = ?`);
    params.push(filter.kind);
  }
  return { sql: clauses.length > 0 ? clauses.join(' AND ') : '1 = 1', params };
}

export class EpisodicStore {
  constructor(
    private readonly db: WorkDb,
    private readonly nowFn: () => Date = () => new Date(),
  ) {
    ensureEpisodicSchema(this.db);
  }

  /**
   * Record a completed turn as 1 `turn` observation plus up to 12 `tool`/`error`
   * observations. Trivial smalltalk turns (and turns without an agent id) are skipped.
   */
  recordTurn(input: RecordTurnInput): EpisodicObservation[] {
    if (!input || typeof input !== 'object') return [];
    const steps = Array.isArray(input.steps) ? input.steps : [];
    const request = String(input.request ?? '');
    const reply = String(input.reply ?? '');
    if (isTrivialTurn(request, reply, steps)) return [];

    const agentId = typeof input.agentId === 'string' ? input.agentId.trim().slice(0, MAX_AGENT_CHARS) : '';
    if (!agentId) return [];

    const outcome: SessionOutcome =
      typeof input.outcome === 'string' && VALID_OUTCOMES.has(input.outcome)
        ? input.outcome
        : deriveOutcome(steps);
    const turnId = optionalId(input.turnId);
    const sessionId = optionalId(input.sessionId);
    const workspaceId = optionalId(input.workspaceId);
    const createdAt = this.nowFn().toISOString();

    // Redact bounded request/reply BEFORE slicing so boundary cuts can never leave partial PII/secrets.
    const safeRequest = redactSensitiveText(request.length > PRE_REDACT_CAP ? request.slice(0, PRE_REDACT_CAP) : request).text;
    const safeReply = redactSensitiveText(reply.length > PRE_REDACT_CAP ? reply.slice(0, PRE_REDACT_CAP) : reply).text;
    const drafts: Array<{ kind: EpisodicKind; title: string; detail: string; outcome: SessionOutcome }> = [
      {
        kind: 'turn',
        title: safeText(firstLine(safeRequest) || 'Lượt làm việc', MAX_TITLE_CHARS),
        detail: safeText(
          `Yêu cầu: ${safeRequest.slice(0, 600)}\nTrả lời: ${safeReply.slice(0, 1200)}`,
          MAX_DETAIL_CHARS,
        ),
        outcome,
      },
    ];
    for (const step of steps.slice(0, MAX_TOOL_OBSERVATIONS_PER_TURN)) {
      if (!step || typeof step !== 'object') continue;
      const isError = step.status === 'error';
      const label = String(step.label ?? '').trim() || 'tool';
      // Skip self-referential memory lookup steps to prevent episodic feedback noise.
      if (!isError && MEMORY_TOOL_LABELS.has(label)) continue;
      const status = String(step.status ?? '').trim() || 'unknown';
      drafts.push({
        kind: isError ? 'error' : 'tool',
        title: safeText(label, MAX_TITLE_CHARS),
        detail: safeText(step.detail ? step.detail : `status: ${status}`, MAX_DETAIL_CHARS),
        outcome: isError ? 'failed' : 'success',
      });
    }

    // Desktop L1 24h content-fingerprint dedup: skip identical (agent, workspace, title, detail)
    // turn observations captured within the past 24h (including replays of the same turnId),
    // while allowing same-turnId retries with CHANGED content to record normally.
    const turnDraft = drafts[0];
    const dedupCutoffMs = this.nowFn().getTime() - 24 * 60 * 60 * 1000;
    const recentSameScope = this.db.all<ObservationRow>(
      `SELECT * FROM agent_observations
       WHERE kind = 'turn' AND agent_id = ?
         AND ((workspace_id = ?) OR (workspace_id IS NULL AND ? IS NULL))
       ORDER BY seq DESC LIMIT 25`,
      agentId,
      workspaceId,
      workspaceId,
    );
    const tainted = input.tainted === true;
    const dupRow = recentSameScope.find((existing) => {
      const ms = Date.parse(existing.created_at);
      if (!Number.isFinite(ms) || ms < dedupCutoffMs) return false;
      return existing.title === turnDraft.title && existing.detail === turnDraft.detail;
    });
    if (dupRow && (drafts.length === 1 || (turnId !== null && dupRow.turn_id === turnId))) {
      if (tainted) {
        if (dupRow.turn_id !== null) {
          // Escalate the entire turn (turn row + sibling tool/error rows) atomically so
          // sibling tool observations from the same turn never stay untainted on replay.
          this.db.run(
            `UPDATE agent_observations
               SET tainted = 1
             WHERE turn_id = ? AND agent_id = ? AND COALESCE(tainted, 0) = 0`,
            dupRow.turn_id,
            agentId,
          );
        } else if ((dupRow.tainted ?? 0) === 0) {
          this.db.run(`UPDATE agent_observations SET tainted = 1 WHERE id = ?`, dupRow.id);
        }
        return [{ ...toObservation(dupRow), tainted: true }];
      }
      return [toObservation(dupRow)];
    }

    return this.db.transaction(() => {
      const maxRow = this.db.get<{ m: number }>(
        'SELECT COALESCE(MAX(seq), 0) AS m FROM agent_observations',
      );
      let seq = Number(maxRow?.m ?? 0);
      const inserted: EpisodicObservation[] = [];
      for (const draft of drafts) {
        seq += 1;
        const id = `obs-${crypto.randomUUID().slice(0, 12)}`;
        const cleanDetailForIndex = stripTurnTemplateLabels(draft.detail);
        this.db.run(
          `INSERT INTO agent_observations(
             id, seq, turn_id, session_id, workspace_id, agent_id, kind, title, detail, outcome, tainted, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          seq,
          turnId,
          sessionId,
          workspaceId,
          agentId,
          draft.kind,
          draft.title,
          draft.detail,
          draft.outcome,
          tainted ? 1 : 0,
          createdAt,
        );
        this.db.run(
          `INSERT INTO agent_observations_fts(obs_id, title, detail, agent_id, kind) VALUES (?, ?, ?, ?, ?)`,
          id,
          draft.title,
          cleanDetailForIndex,
          agentId,
          draft.kind,
        );
        const obsVec = buildLocalConceptVector(`${draft.title}\n${cleanDetailForIndex}`);
        this.db.run(
          `INSERT OR REPLACE INTO agent_observation_embeddings(obs_id, model, dim, vector_blob)
           VALUES (?, ?, ?, ?)`,
          id,
          LOCAL_VECTOR_MODEL,
          obsVec.length,
          encodeVector(obsVec),
        );
        inserted.push({
          id,
          seq,
          turnId,
          sessionId,
          workspaceId,
          agentId,
          kind: draft.kind,
          title: draft.title,
          detail: draft.detail,
          outcome: draft.outcome,
          tainted,
          createdAt,
        });
      }
      this.pruneIfNeeded();
      return inserted;
    });
  }

  /** Delete oldest rows (and their FTS + embedding entries) down to `MAX_OBSERVATIONS` once over `PRUNE_TRIGGER`. Must be called inside an active transaction. */
  private pruneIfNeeded(): void {
    const total = Number(this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM agent_observations')?.c ?? 0);
    if (total <= PRUNE_TRIGGER) return;
    const cutoff = this.db.get<{ seq: number }>(
      'SELECT seq FROM agent_observations ORDER BY seq DESC LIMIT 1 OFFSET ?',
      MAX_OBSERVATIONS - 1,
    );
    if (!cutoff) return;
    this.db.run(
      `DELETE FROM agent_observations_fts
       WHERE obs_id IN (SELECT id FROM agent_observations WHERE seq < ?)`,
      cutoff.seq,
    );
    this.db.run(
      `DELETE FROM agent_observation_embeddings
       WHERE obs_id IN (SELECT id FROM agent_observations WHERE seq < ?)`,
      cutoff.seq,
    );
    this.db.run('DELETE FROM agent_observations WHERE seq < ?', cutoff.seq);
  }

  /** Permanently forget an observation by id (cleans up main table, FTS5, and cached embedding). */
  deleteById(id: string): boolean {
    if (typeof id !== 'string' || !id.trim()) return false;
    return this.db.transaction(() => {
      const existing = this.db.get<{ id: string }>('SELECT id FROM agent_observations WHERE id = ?', id);
      if (!existing) return false;
      this.db.run('DELETE FROM agent_observations_fts WHERE obs_id = ?', id);
      this.db.run('DELETE FROM agent_observation_embeddings WHERE obs_id = ?', id);
      this.db.run('DELETE FROM agent_observations WHERE id = ?', id);
      return true;
    });
  }

  /**
   * FTS5 BM25 candidates merged with Vietnamese diacritic-folded token matching
   * over the most recent rows; ranked by folded score (+ FTS bonus), then recency.
   */
  search(
    query: string,
    opts: { workspaceId?: string; agentId?: string; kind?: string; limit?: number } = {},
  ): EpisodicObservation[] {
    const limit = clampInt(opts.limit, 1, SEARCH_MAX_LIMIT, SEARCH_DEFAULT_LIMIT);
    const queryTokens = recallQueryTokens(String(query ?? ''));
    if (queryTokens.length === 0) return [];
    if (opts.kind !== undefined && !VALID_KINDS.has(opts.kind)) return [];

    const filter = { workspaceId: opts.workspaceId, agentId: opts.agentId, kind: opts.kind };
    const candidates = new Map<string, { row: ObservationRow; ftsHit: boolean }>();

    const matchExpr = ftsMatchExpression(query);
    if (matchExpr) {
      const scoped = scopeClauses(filter, 'o');
      try {
        const rows = this.db.all<ObservationRow>(
          `SELECT o.* FROM agent_observations_fts f
           JOIN agent_observations o ON o.id = f.obs_id
           WHERE agent_observations_fts MATCH ? AND ${scoped.sql}
           ORDER BY bm25(agent_observations_fts) ASC
           LIMIT ?`,
          matchExpr,
          ...scoped.params,
          FTS_CANDIDATES,
        );
        for (const row of rows) candidates.set(row.id, { row, ftsHit: true });
      } catch {
        // Malformed MATCH input — the folded scan below still answers.
      }
    }

    const scoped = scopeClauses(filter);
    const recentRows = this.db.all<ObservationRow>(
      `SELECT * FROM agent_observations WHERE ${scoped.sql} ORDER BY seq DESC LIMIT ?`,
      ...scoped.params,
      FOLDED_SCAN_WINDOW,
    );
    for (const row of recentRows) {
      if (!candidates.has(row.id)) candidates.set(row.id, { row, ftsHit: false });
    }

    const queryVec = buildLocalConceptVector(query);
    const hasSemanticSignal = queryVec.some((v) => v !== 0);
    // Bound semantic fallback to FTS hits + the 200 most recent rows and load pre-persisted vectors.
    const semanticEligibleIds = new Set<string>(recentRows.slice(0, 200).map((r) => r.id));
    const cachedVecById = new Map<string, Float32Array>();
    if (hasSemanticSignal) {
      const idsToLoad = Array.from(candidates.entries())
        .filter(([id, entry]) => entry.ftsHit || semanticEligibleIds.has(id))
        .map(([id]) => id);
      for (let i = 0; i < idsToLoad.length; i += 400) {
        const chunk = idsToLoad.slice(i, i + 400);
        const placeholders = chunk.map(() => '?').join(', ');
        const vecRows = this.db.all<{ obs_id: string; dim: number; vector_blob: Uint8Array }>(
          `SELECT obs_id, dim, vector_blob FROM agent_observation_embeddings
           WHERE model = ? AND obs_id IN (${placeholders})`,
          LOCAL_VECTOR_MODEL,
          ...chunk,
        );
        for (const vr of vecRows) {
          const decoded = decodeVector(vr.vector_blob, vr.dim);
          if (decoded && decoded.length === LOCAL_VECTOR_DIM) {
            cachedVecById.set(vr.obs_id, decoded);
          }
        }
      }
    }

    return [...candidates.values()]
      .map(({ row, ftsHit }) => {
        const folded = foldedScore(row, queryTokens);
        const sem =
          hasSemanticSignal && (ftsHit || semanticEligibleIds.has(row.id))
            ? cosineSimilarity(
                queryVec,
                cachedVecById.get(row.id) ??
                  buildLocalConceptVector(`${row.title}\n${stripTurnTemplateLabels(row.detail)}`),
              )
            : 0;
        const semHit = sem >= 0.36;
        const semBonus = semHit ? sem * 3.2 : 0;
        return {
          row,
          score: folded + (ftsHit ? FTS_HIT_BONUS : 0) + semBonus,
          folded,
          ftsHit,
          semHit,
        };
      })
      .filter((c) => c.folded > 0 || c.ftsHit || c.semHit)
      .sort((a, b) => b.score - a.score || Number(b.row.seq) - Number(a.row.seq))
      .slice(0, limit)
      .map((c) => toObservation(c.row));
  }

  /** Most recent observations (`seq DESC`). */
  recent(opts: { workspaceId?: string; agentId?: string; limit?: number } = {}): EpisodicObservation[] {
    const limit = clampInt(opts.limit, 1, RECENT_MAX_LIMIT, RECENT_DEFAULT_LIMIT);
    const scoped = scopeClauses({ workspaceId: opts.workspaceId, agentId: opts.agentId });
    return this.db
      .all<ObservationRow>(
        `SELECT * FROM agent_observations WHERE ${scoped.sql} ORDER BY seq DESC LIMIT ?`,
        ...scoped.params,
        limit,
      )
      .map(toObservation);
  }

  /**
   * Chronological window (`seq ASC`) around an anchor: up to `before` rows
   * preceding and `after` rows following it (each clamped 0..10, default 3).
   * Returns `[]` when the anchor is unknown or belongs to another workspace.
   */
  timeline(
    anchorId: string,
    opts: { before?: number; after?: number; workspaceId?: string } = {},
  ): EpisodicObservation[] {
    if (typeof anchorId !== 'string' || anchorId.length === 0) return [];
    const anchor = this.db.get<ObservationRow>('SELECT * FROM agent_observations WHERE id = ?', anchorId);
    if (!anchor) return [];
    if (opts.workspaceId && anchor.workspace_id !== null && anchor.workspace_id !== opts.workspaceId) {
      return [];
    }
    const before = clampInt(opts.before, 0, TIMELINE_MAX_SPAN, TIMELINE_DEFAULT_SPAN);
    const after = clampInt(opts.after, 0, TIMELINE_MAX_SPAN, TIMELINE_DEFAULT_SPAN);
    const scoped = scopeClauses({ workspaceId: opts.workspaceId });

    const prior =
      before > 0
        ? this.db.all<ObservationRow>(
            `SELECT * FROM agent_observations WHERE seq < ? AND ${scoped.sql} ORDER BY seq DESC LIMIT ?`,
            anchor.seq,
            ...scoped.params,
            before,
          )
        : [];
    const following =
      after > 0
        ? this.db.all<ObservationRow>(
            `SELECT * FROM agent_observations WHERE seq > ? AND ${scoped.sql} ORDER BY seq ASC LIMIT ?`,
            anchor.seq,
            ...scoped.params,
            after,
          )
        : [];
    return [...prior.reverse(), anchor, ...following].map(toObservation);
  }

  /** Fetch observations by id (max 20, deduped), preserving the requested order. */
  getByIds(ids: readonly string[]): EpisodicObservation[] {
    if (!Array.isArray(ids)) return [];
    const wanted = Array.from(
      new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0)),
    ).slice(0, GET_MAX_IDS);
    if (wanted.length === 0) return [];
    const placeholders = wanted.map(() => '?').join(', ');
    const rows = this.db.all<ObservationRow>(
      `SELECT * FROM agent_observations WHERE id IN (${placeholders})`,
      ...wanted,
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    return wanted.flatMap((id) => {
      const row = byId.get(id);
      return row ? [toObservation(row)] : [];
    });
  }

  count(): number {
    return Number(this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM agent_observations')?.c ?? 0);
  }
}
