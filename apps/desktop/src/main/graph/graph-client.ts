/**
 * GraphClient — the HTTP layer for the desktop Knowledge/Graph + Context/Memory
 * surfaces. Lives in the Electron MAIN process; the JWT never leaves main.
 *
 * Reuses the existing auth/session machinery (`AuthManager.getAccessToken()`)
 * and the same base URL + Bearer-header style as `SyncEngine`. Every call hits
 * the shared backend `/api/aibase/*` at https://api.izziapi.com — the single
 * source of truth shared with the web app. No new backend endpoint is created.
 *
 * Security (security-baseline A/B/C):
 *  - The token is read only here, sent only in the `Authorization: Bearer`
 *    header over HTTPS, and NEVER logged, cached, or returned across IPC.
 *  - Auth fails closed: a null token or HTTP 401 rejects the operation with no
 *    anonymous retry (reads → `[]`, writes → `{ error }`).
 *  - Diagnostics record only a short op type / status / message — never the
 *    token, never node content tied to a user's identity.
 *  - Backend JSON is read through pure own-property mappers (no prototype-chain).
 *
 * @module main/graph/graph-client
 * @see Requirements 1.1, 1.4, 1.5, 2.1–2.6, 6.1, 6.2, 6.4, 8.1, 9.1, 9.2, 9.4, 9.5
 */

import type { AuthManager } from '../auth/auth-manager';
import type { DatabaseManager } from '../db/database';
import { randomUUID } from 'crypto';
import {
  userNodeToModel,
  userLinkToModel,
  modelToCreatePayload,
  modelToPatchPayload,
  memoryNodeToItem,
} from '../../shared/graph-mapper';
import type {
  GraphNode,
  GraphLink,
  GraphReadResult,
  MemoryItemDTO,
  GraphCommunity,
  GraphSearchHit,
  ImportUrlResult,
  ExtractDocumentResult,
  SynthesizeTopicResult,
} from '../../shared/graph-types';
import { buildUniverseSeed, parseNodeDetail, type UniverseNodeDetail } from '../../shared/universe-adapter';
import {
  isValidProcedureId,
  parseCloudCurateResult,
  parseCloudGraphHealth,
  parseProcedureListPayload,
  parseSessionMemoryNode,
  parseUnifiedRecallPayload,
  sanitizeMemoryPartitionTag,
  sanitizeSessionPayload,
  type CaptureSessionResult,
  type CloudCurateResult,
  type CloudHealthResult,
  type ProcedureListResult,
  type SessionMemoryNodeView,
  type SessionMemoryWriteInput,
  type UnifiedRecallResult,
} from '../../shared/memory-loop-types';
import { IZZI_API_BASE, IZZI_WEB_BASE } from '../config/public-config';

/** Create input accepted by `createNode` — the writable node fields + a title. */
export type NodeCreateInput = Partial<GraphNode> & { title: string };

/**
 * Options for write methods (Phase 2). `queueOnOffline` (default true for IPC
 * calls) enqueues the op to the offline queue on a network failure. The flush
 * orchestrator passes `false` so a still-offline flush does NOT re-enqueue.
 */
export interface WriteOptions {
  queueOnOffline?: boolean;
}

/** Outcome of the sync loop's conditional node-list read (`listNodesIfChanged`). */
export type ConditionalNodeList =
  | { status: 'changed'; nodes: GraphNode[]; etag: string | null }
  | { status: 'unchanged' }
  | { status: 'failed' };

/** A minimal structural view of a fetch `Response` (avoids DOM-lib coupling in main). */
interface JsonResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

/** Read an own-property array from an unknown response object (no prototype-chain). */
function ownArray(raw: unknown, key: string): unknown[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const obj = raw as Record<string, unknown>;
  if (!Object.hasOwn(obj, key)) return [];
  const value = obj[key];
  return Array.isArray(value) ? value : [];
}

/** Read an own-property value from an unknown response object (no prototype-chain). */
function ownValue(raw: unknown, key: string): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/** A short, token-free description of a thrown error for diagnostics. */
function shortError(err: unknown): string {
  if (err instanceof Error) {
    const text = err.message || err.name || 'error';
    return text.slice(0, 200);
  }
  return 'error';
}

export class GraphClient {
  /** Guards the once-per-process record of a missing memory collection. */
  private memoryRouteReported = false;
  /** In-flight dedupe lock for `deleteProcedure` keyed by normalized procedureId. */
  private readonly pendingProcedureDeletes = new Map<string, Promise<{ ok: boolean; error?: string }>>();

  constructor(
    private readonly auth: AuthManager,
    private readonly db: DatabaseManager,
  ) {}

  // ── Reads ──────────────────────────────────────────────────────────────

  /** Status-preserving reads for Graph View; legacy list methods stay compatible. */
  readNodes(): Promise<GraphReadResult<GraphNode>> {
    return this.readGraphCollection('nodes', userNodeToModel);
  }

  readLinks(): Promise<GraphReadResult<GraphLink>> {
    return this.readGraphCollection('links', userLinkToModel);
  }

  private async readGraphCollection<T>(
    collection: 'nodes' | 'links',
    mapper: (raw: unknown) => T | null,
  ): Promise<GraphReadResult<T>> {
    try {
      const token = await this.auth.getAccessToken();
      if (!token) return { data: null, error: 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.', status: 401 };
      const response = await fetch(`${IZZI_API_BASE}/api/aibase/${collection}`, {
        headers: this.authHeaders(token),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        this.logFailure(`graph.read.${collection}`, response.status);
        return {
          data: null,
          error: response.status === 401
            ? 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.'
            : 'Không tải được graph. Hãy thử lại.',
          status: response.status,
        };
      }
      const payload: unknown = await response.json();
      if (!Array.isArray(ownValue(payload, collection))) {
        return { data: null, error: 'Dữ liệu graph không hợp lệ. Hãy thử lại.', status: 502 };
      }
      return {
        data: ownArray(payload, collection).map(mapper).filter((item): item is T => item !== null),
        error: null,
        status: response.status,
      };
    } catch {
      // Neither exception text nor response bodies cross IPC or enter diagnostics.
      this.logFailure(`graph.read.${collection}`, undefined, 'unavailable');
      return { data: null, error: 'Không kết nối được graph. Kiểm tra mạng rồi thử lại.', status: 0 };
    }
  }

  /** GET /api/aibase/nodes → GraphNode[] (empty on no-auth / error; Req 1.1, 1.4, 1.5). */
  async listNodes(): Promise<GraphNode[]> {
    const token = await this.auth.getAccessToken();
    if (token == null) return []; // Req 1.4 — no backend call without a token

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/nodes`, {
        headers: this.authHeaders(token),
      });
      if (res.status === 401) return []; // Req 9.5 — fail-closed, no anonymous retry
      if (!res.ok) {
        this.logFailure('graph.listNodes', res.status);
        return []; // Req 1.5
      }
      const data = await res.json();
      return ownArray(data, 'nodes')
        .map(userNodeToModel)
        .filter((node): node is GraphNode => node !== null);
    } catch (err) {
      this.logFailure('graph.listNodes', undefined, shortError(err));
      return []; // Req 1.5 — never throw to the renderer
    }
  }

  /**
   * GET /api/aibase/nodes with If-None-Match, for the 5-minute sync. The backend
   * answers 304 when the list has not changed since `etag`, so an idle graph is
   * not downloaded again. Fails closed like `listNodes`; never throws.
   */
  async listNodesIfChanged(etag: string | null): Promise<ConditionalNodeList> {
    const token = await this.auth.getAccessToken();
    if (token == null) return { status: 'failed' };

    const headers = etag
      ? { ...this.authHeaders(token), 'If-None-Match': etag }
      : this.authHeaders(token);
    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/nodes`, { headers });
      if (res.status === 304) return { status: 'unchanged' };
      if (res.status === 401) return { status: 'failed' };
      if (!res.ok) {
        this.logFailure('graph.listNodes', res.status);
        return { status: 'failed' };
      }
      const data = await res.json();
      const nodes = ownArray(data, 'nodes')
        .map(userNodeToModel)
        .filter((node): node is GraphNode => node !== null);
      return { status: 'changed', nodes, etag: res.headers.get('etag') };
    } catch (err) {
      this.logFailure('graph.listNodes', undefined, shortError(err));
      return { status: 'failed' };
    }
  }

  /** GET /api/aibase/links → GraphLink[] (empty on no-auth / error). */
  async listLinks(): Promise<GraphLink[]> {
    const token = await this.auth.getAccessToken();
    if (token == null) return [];

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/links`, {
        headers: this.authHeaders(token),
      });
      if (res.status === 401) return [];
      if (!res.ok) {
        this.logFailure('graph.listLinks', res.status);
        return [];
      }
      const data = await res.json();
      return ownArray(data, 'links')
        .map(userLinkToModel)
        .filter((link): link is GraphLink => link !== null);
    } catch (err) {
      this.logFailure('graph.listLinks', undefined, shortError(err));
      return [];
    }
  }

  /** GET /api/aibase/memory/list?limit=N → MemoryItemDTO[] (empty on no-auth / error; Req 8.1). */
  async listMemory(limit?: number): Promise<MemoryItemDTO[]> {
    const token = await this.auth.getAccessToken();
    if (token == null) return [];

    const query =
      typeof limit === 'number' && Number.isFinite(limit)
        ? `?limit=${encodeURIComponent(String(Math.trunc(limit)))}`
        : '';

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/memory/list${query}`, {
        headers: this.authHeaders(token),
      });
      if (res.status === 401) return [];
      if (!res.ok) {
        // A 404 here means the authenticated caller has no memory collection yet; the
        // route itself exists. Log it once so the backend gap stays visible without
        // filling diagnostics with one error per refresh.
        if (res.status !== 404 || !this.memoryRouteReported) {
          if (res.status === 404) this.memoryRouteReported = true;
          this.logFailure('memory.list', res.status);
        }
        return [];
      }
      const data = await res.json();
      return ownArray(data, 'nodes')
        .map(memoryNodeToItem)
        .filter((item): item is MemoryItemDTO => item !== null);
    } catch (err) {
      this.logFailure('memory.list', undefined, shortError(err));
      return [];
    }
  }

  /**
   * POST /api/aibase/memory/session — persist a structured, redacted work block
   * into the owner's L4–L5 second-brain loop (`kb_memory_nodes`, `kind='session'`).
   * Fail-closed on no-auth / 401; enqueues into offline_queue on network error.
   */
  async captureMemorySession(
    input: SessionMemoryWriteInput,
    options: WriteOptions = {},
  ): Promise<CaptureSessionResult> {
    const clean = sanitizeSessionPayload(input);
    if (!clean.summary) {
      return { status: 'skipped', error: 'summary is required' };
    }

    const token = await this.auth.getAccessToken();
    if (token == null) {
      return { status: 'unauthorized', error: 'unauthorized' };
    }

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/memory/session`, {
        method: 'POST',
        headers: this.authHeaders(token),
        body: JSON.stringify(clean),
      });
      if (res.status === 401) {
        return { status: 'unauthorized', error: 'unauthorized' };
      }
      if (res.status === 429) {
        const message = await this.readBackendError(res);
        this.logFailure('memory.captureSession', res.status);
        return { status: 'quota_exceeded', error: message };
      }
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('memory.captureSession', res.status);
        return { status: 'error', error: message };
      }
      const data = await res.json();
      const status = ownValue(data, 'status');
      const nodeId = ownValue(data, 'nodeId');
      if (status === 'disabled') {
        return { status: 'disabled' };
      }
      if (status === 'written' && typeof nodeId === 'string' && nodeId.length > 0) {
        return { status: 'written', nodeId };
      }
      return { status: 'error', error: 'Invalid response' };
    } catch (err) {
      this.logFailure('memory.captureSession', undefined, shortError(err));
      if (options.queueOnOffline !== false && typeof this.db.enqueueOp === 'function') {
        this.db.enqueueOp({
          opType: 'create',
          target: 'memory_session',
          localId: `memsess-${randomUUID()}`,
          payload: clean as unknown as Record<string, unknown>,
          createdAt: new Date().toISOString(),
        });
        return { status: 'queued' };
      }
      return { status: 'error', error: 'network error' };
    }
  }

  /**
   * GET /api/aibase/memory/recall — unified L5 recall across episodic sessions,
   * L4 consolidated insights, and L5 learned procedures. Gracefully falls back
   * to `/api/aibase/memory/list` on HTTP 404 (older backend), and bounds latency
   * with a short timeout so recall never stalls chat.
   */
  async recallMemory(opts?: {
    queryText?: string;
    featureSpec?: string;
    agentId?: string;
    department?: string;
    limit?: number;
    timeoutMs?: number;
  }): Promise<UnifiedRecallResult> {
    const empty = (status: UnifiedRecallResult['status']): UnifiedRecallResult => ({
      status,
      sessions: [],
      insights: [],
      procedures: [],
    });

    const token = await this.auth.getAccessToken();
    if (token == null) return empty('unauthorized');

    const params = new URLSearchParams();
    if (opts?.queryText && opts.queryText.trim()) params.set('queryText', opts.queryText.trim().slice(0, 300));
    if (opts?.featureSpec && opts.featureSpec.trim()) params.set('featureSpec', opts.featureSpec.trim().slice(0, 80));
    const safeAgentId = sanitizeMemoryPartitionTag(opts?.agentId);
    const safeDept = sanitizeMemoryPartitionTag(opts?.department);
    if (safeAgentId) params.set('agentId', safeAgentId);
    if (safeDept) params.set('department', safeDept);
    const lim =
      typeof opts?.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
        ? Math.min(Math.trunc(opts.limit), 50)
        : 10;
    params.set('limit', String(lim));

    const controller = new AbortController();
    const timeoutMs = Math.max(500, Math.trunc(opts?.timeoutMs ?? 2500));
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/memory/recall?${params.toString()}`, {
        headers: this.authHeaders(token),
        signal: controller.signal,
      });
      if (res.status === 401) return empty('unauthorized');

      if (res.status === 404) {
        const listParams = new URLSearchParams({ limit: String(lim) });
        if (safeAgentId) listParams.set('agentId', safeAgentId);
        if (safeDept) listParams.set('department', safeDept);
        const listRes = await fetch(`${IZZI_API_BASE}/api/aibase/memory/list?${listParams.toString()}`, {
          headers: this.authHeaders(token),
          signal: controller.signal,
        });
        if (listRes.status === 401) return empty('unauthorized');
        if (!listRes.ok) {
          this.logFailure('memory.recall.fallback', listRes.status);
          return empty('error');
        }
        const listData = await listRes.json();
        const sessions = ownArray(listData, 'nodes')
          .map(parseSessionMemoryNode)
          .filter((n): n is SessionMemoryNodeView => n !== null);
        return {
          status: sessions.length > 0 ? 'fallback' : 'empty',
          sessions,
          insights: [],
          procedures: [],
        };
      }

      if (!res.ok) {
        this.logFailure('memory.recall', res.status);
        return empty('error');
      }

      const data = await res.json();
      return parseUnifiedRecallPayload(data);
    } catch (err) {
      this.logFailure('memory.recall', undefined, shortError(err));
      return empty('error');
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * DELETE /api/aibase/memory/session/:id — owner-scoped deletion of a captured
   * session memory node. Enforces `session--` prefix before any network call.
   */
  async deleteMemorySession(nodeId: string): Promise<{ ok: boolean; error?: string }> {
    const id = typeof nodeId === 'string' ? nodeId.trim() : '';
    if (!id.startsWith('session--') || id.length > 128) {
      return { ok: false, error: 'Invalid memory node id' };
    }

    const token = await this.auth.getAccessToken();
    if (token == null) return { ok: false, error: 'unauthorized' };

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/memory/session/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: this.authHeaders(token),
      });
      if (res.status === 401) return { ok: false, error: 'unauthorized' };
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('memory.deleteSession', res.status);
        return { ok: false, error: message };
      }
      return { ok: true };
    } catch (err) {
      this.logFailure('memory.deleteSession', undefined, shortError(err));
      return { ok: false, error: 'network error' };
    }
  }

  /**
   * POST /api/aibase/procedures/procedure/:id/run — close the L5 procedural feedback loop
   * by reporting whether an injected procedure succeeded or failed on a substantive turn.
   * Strict allowlist validation before any network call; fail-closed & best-effort
   * (intentionally not offline-queued so stale feedback is not replayed days later).
   */
  async recordProcedureRun(
    procedureId: string,
    outcome: 'success' | 'failure',
  ): Promise<{ ok: boolean; error?: string }> {
    const id = typeof procedureId === 'string' ? procedureId.trim() : '';
    if (!isValidProcedureId(id)) {
      return { ok: false, error: 'Invalid procedure id' };
    }
    if (outcome !== 'success' && outcome !== 'failure') {
      return { ok: false, error: 'Invalid outcome' };
    }

    const token = await this.auth.getAccessToken();
    if (token == null) return { ok: false, error: 'unauthorized' };

    try {
      const res = await fetch(
        `${IZZI_API_BASE}/api/aibase/procedures/procedure/${encodeURIComponent(id)}/run`,
        {
          method: 'POST',
          headers: this.authHeaders(token),
          body: JSON.stringify({ outcome }),
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (res.status === 401) return { ok: false, error: 'unauthorized' };
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('procedures.recordRun', res.status);
        return { ok: false, error: message };
      }
      return { ok: true };
    } catch (err) {
      this.logFailure('procedures.recordRun', undefined, shortError(err));
      return { ok: false, error: 'network error' };
    }
  }

  /** GET /api/aibase/procedures/list — owner-scoped L5 learned procedures list. */
  async listProcedures(limit?: number): Promise<ProcedureListResult> {
    const token = await this.auth.getAccessToken();
    if (token == null) return { status: 'unauthorized', procedures: [] };

    const lim =
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0
        ? Math.min(Math.trunc(limit), 100)
        : 40;
    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/procedures/list?limit=${lim}`, {
        headers: this.authHeaders(token),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.status === 401) return { status: 'unauthorized', procedures: [] };
      if (res.status === 429) {
        return {
          status: 'rate_limited',
          procedures: [],
          error: 'Tạm giới hạn tần suất tải quy trình L5, thử lại sau ít phút.',
        };
      }
      if (!res.ok) {
        this.logFailure('procedures.list', res.status);
        return { status: 'error', procedures: [], error: await this.readBackendError(res) };
      }
      return parseProcedureListPayload(await res.json());
    } catch (err) {
      this.logFailure('procedures.list', undefined, shortError(err));
      return { status: 'error', procedures: [], error: 'network error' };
    }
  }

  /** DELETE /api/aibase/procedures/procedure/:id — owner-scoped, per-id serialized delete of one L5 procedure. */
  async deleteProcedure(procedureId: string): Promise<{ ok: boolean; error?: string }> {
    const id = typeof procedureId === 'string' ? procedureId.trim() : '';
    if (!isValidProcedureId(id)) {
      return { ok: false, error: 'Invalid procedure id' };
    }

    const existing = this.pendingProcedureDeletes.get(id);
    if (existing) return existing;

    const task = (async (): Promise<{ ok: boolean; error?: string }> => {
      try {
        const token = await this.auth.getAccessToken();
        if (token == null) return { ok: false, error: 'unauthorized' };

        const res = await fetch(
          `${IZZI_API_BASE}/api/aibase/procedures/procedure/${encodeURIComponent(id)}`,
          {
            method: 'DELETE',
            headers: this.authHeaders(token),
            signal: AbortSignal.timeout(8_000),
          },
        );
        if (res.status === 401) return { ok: false, error: 'unauthorized' };
        if (res.status === 404) return { ok: true }; // idempotent: already deleted elsewhere
        if (res.status === 429) {
          return { ok: false, error: 'Tạm giới hạn tần suất xóa quy trình (429), thử lại sau ít phút.' };
        }
        if (!res.ok) {
          const message = await this.readBackendError(res);
          this.logFailure('procedures.delete', res.status);
          return { ok: false, error: message };
        }
        return { ok: true };
      } catch (err) {
        this.logFailure('procedures.delete', undefined, shortError(err));
        return { ok: false, error: 'network error' };
      }
    })().finally(() => {
      this.pendingProcedureDeletes.delete(id);
    });

    this.pendingProcedureDeletes.set(id, task);
    return task;
  }

  /** GET /api/aibase/memory/health — L6 read-only Cloud MyGraph health audit. */
  async getMemoryHealth(): Promise<CloudHealthResult> {
    const token = await this.auth.getAccessToken();
    if (token == null) return { status: 'unauthorized' };

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/memory/health`, {
        headers: this.authHeaders(token),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.status === 401) return { status: 'unauthorized' };
      if (res.status === 429) return { status: 'rate_limited', error: 'Quá nhiều yêu cầu kiểm tra liên tiếp.' };
      if (!res.ok) {
        this.logFailure('memory.health', res.status);
        return { status: 'error', error: await this.readBackendError(res) };
      }
      const data = await res.json();
      const status = ownValue(data, 'status');
      if (status === 'disabled') return { status: 'disabled' };
      const health = parseCloudGraphHealth(ownValue(data, 'health'));
      if (!health) return { status: 'error', error: 'Invalid health payload' };
      return { status: 'ok', health };
    } catch (err) {
      this.logFailure('memory.health', undefined, shortError(err));
      return { status: 'error', error: 'network error' };
    }
  }

  /** POST /api/aibase/memory/curate — L6 on-demand non-destructive Cloud curation. */
  async curateMemory(): Promise<CloudCurateResult> {
    const empty = (status: CloudCurateResult['status'], error?: string): CloudCurateResult => ({
      status,
      duplicateInsightsSuperseded: 0,
      duplicateProceduresSuperseded: 0,
      danglingProceduresClosed: 0,
      ...(error ? { error } : {}),
    });

    const token = await this.auth.getAccessToken();
    if (token == null) return empty('unauthorized', 'unauthorized');

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/memory/curate`, {
        method: 'POST',
        headers: this.authHeaders(token),
        signal: AbortSignal.timeout(12_000),
      });
      if (res.status === 401) return empty('unauthorized', 'unauthorized');
      if (res.status === 429) return empty('rate_limited', 'Quá nhiều yêu cầu tối ưu liên tiếp, thử lại sau ít phút.');
      if (!res.ok) {
        this.logFailure('memory.curate', res.status);
        return empty('error', await this.readBackendError(res));
      }
      return parseCloudCurateResult(await res.json());
    } catch (err) {
      this.logFailure('memory.curate', undefined, shortError(err));
      return empty('error', 'network error');
    }
  }

  /**
   * GET /api/dochub/graph (PUBLIC, guest-safe — NO token) on the web app host.
   * Returns the SHARED community knowledge universe adapted to read-only seed
   * `GraphNode[]` + `GraphLink[]` for the workspace overlay. The response is
   * untrusted → parsed/validated/capped by the pure `buildUniverseSeed`. Returns
   * an empty graph on any failure; never throws.
   */
  async fetchUniverse(): Promise<{ nodes: GraphNode[]; links: GraphLink[] }> {
    try {
      const res = await fetch(`${IZZI_WEB_BASE}/api/dochub/graph`);
      if (!res.ok) {
        this.logFailure('graph.universe', res.status);
        return { nodes: [], links: [] };
      }
      const data = await res.json();
      return buildUniverseSeed(data);
    } catch (err) {
      this.logFailure('graph.universe', undefined, shortError(err));
      return { nodes: [], links: [] };
    }
  }

  // ── Writes ─────────────────────────────────────────────────────────────
  /**
   * GET /api/dochub/graph/nodes/:id (PUBLIC, guest-safe — NO token) on the web
   * app host. Returns the real detail (content/url/access) of a community/article
   * node so the workspace can show it. Returns null on 404 (scaffold topic/child
   * nodes have no detail) or any failure; never throws.
   */
  async fetchNodeDetail(id: string): Promise<UniverseNodeDetail | null> {
    if (typeof id !== 'string' || id.length === 0) return null;
    try {
      const res = await fetch(`${IZZI_WEB_BASE}/api/dochub/graph/nodes/${encodeURIComponent(id)}`);
      if (!res.ok) return null; // 404 for structural nodes — expected, not logged as error
      const data = await res.json();
      return parseNodeDetail(data);
    } catch (err) {
      this.logFailure('graph.nodeDetail', undefined, shortError(err));
      return null;
    }
  }

  /**
   * POST /api/aibase/nodes. Guards an empty/whitespace title BEFORE any network
   * call (Req 2.2). Returns the created GraphNode (mapped from `{ node }`) or
   * `{ error }` (fail-closed on no-auth / 401, pass-through on backend rejection).
   */
  async createNode(
    input: NodeCreateInput,
    options: WriteOptions = {},
  ): Promise<GraphNode | { error: string }> {
    const title = typeof input?.title === 'string' ? input.title.trim() : '';
    if (title.length === 0) {
      return { error: 'Title is required' }; // Req 2.2 — no backend call
    }

    const token = await this.auth.getAccessToken();
    if (token == null) {
      return { error: 'unauthorized' }; // Req 9.5 — fail-closed, no backend call
    }

    const payload = modelToCreatePayload({ ...input, title });
    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/nodes`, {
        method: 'POST',
        headers: this.authHeaders(token),
        body: JSON.stringify(payload),
      });
      if (res.status === 401) return { error: 'unauthorized' }; // Req 9.5 — no retry
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('graph.createNode', res.status);
        return { error: message }; // Req 2.6 — pass backend rejection through
      }
      const data = await res.json();
      const node = userNodeToModel(ownValue(data, 'node'));
      return node ?? { error: 'Invalid response' };
    } catch (err) {
      // Network failure → offline. Queue the create for later flush (Req 4.1).
      this.logFailure('graph.createNode', undefined, shortError(err));
      if (options.queueOnOffline !== false) {
        this.db.enqueueOp({
          opType: 'create',
          target: 'node',
          localId: `local-${randomUUID()}`,
          payload: payload as unknown as Record<string, unknown>,
          createdAt: new Date().toISOString(),
        });
      }
      return { error: 'network error' };
    }
  }

  /**
   * PATCH /api/aibase/nodes/:id with the patch whitelist only (Req 2.3). The
   * backend confirms with `{ ok: true }` (it does not echo the node), so success
   * is reported as `{ ok: true }`; the renderer store re-reads the source of
   * truth via `refresh()`.
   */
  async updateNode(
    id: string,
    patch: Partial<GraphNode> & { isPublic?: boolean },
    options: WriteOptions = {},
  ): Promise<{ ok: true } | { error: string }> {
    const token = await this.auth.getAccessToken();
    if (token == null) {
      return { error: 'unauthorized' }; // Req 9.5 — fail-closed, no backend call
    }

    const payload = modelToPatchPayload(patch);
    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/nodes/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: this.authHeaders(token),
        body: JSON.stringify(payload),
      });
      if (res.status === 401) return { error: 'unauthorized' }; // Req 9.5 — no retry
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('graph.updateNode', res.status);
        return { error: message }; // Req 2.6 — pass backend rejection through
      }
      return { ok: true };
    } catch (err) {
      // Network failure → offline. Queue the update; capture the last-seen
      // updatedAt as the LWW base so flush can defer to a newer backend edit (Req 4.1, 4.5).
      this.logFailure('graph.updateNode', undefined, shortError(err));
      if (options.queueOnOffline !== false) {
        this.db.enqueueOp({
          opType: 'update',
          target: 'node',
          backendId: id,
          baseUpdatedAt: this.cachedUpdatedAt(id),
          payload: payload as unknown as Record<string, unknown>,
          createdAt: new Date().toISOString(),
        });
      }
      return { error: 'network error' };
    }
  }

  /** DELETE /api/aibase/nodes/:id. Returns `{ ok }`, fail-closed on no-auth / 401. */
  async removeNode(
    id: string,
    options: WriteOptions = {},
  ): Promise<{ ok: boolean; error?: string }> {
    const token = await this.auth.getAccessToken();
    if (token == null) {
      return { ok: false, error: 'unauthorized' }; // Req 9.5 — fail-closed, no backend call
    }

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/nodes/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: this.authHeaders(token),
      });
      if (res.status === 401) return { ok: false, error: 'unauthorized' }; // Req 9.5 — no retry
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('graph.removeNode', res.status);
        return { ok: false, error: message }; // Req 2.6 — pass backend rejection through
      }
      return { ok: true };
    } catch (err) {
      // Network failure → offline. Queue the delete for later flush (Req 4.1).
      this.logFailure('graph.removeNode', undefined, shortError(err));
      if (options.queueOnOffline !== false) {
        this.db.enqueueOp({
          opType: 'delete',
          target: 'node',
          backendId: id,
          payload: {},
          createdAt: new Date().toISOString(),
        });
      }
      return { ok: false, error: 'network error' };
    }
  }

  // ── Links ──────────────────────────────────────────────────────────────

  /**
   * POST /api/aibase/links — create an edge between two nodes that both belong
   * to the user. Returns the GraphLink or `{ error }` (fail-closed on no-auth /
   * 401; pass-through on backend rejection, e.g. 403 not-owned, 409 duplicate).
   * The target node must already exist on the backend (so branch = create node
   * first → then link).
   */
  async createLink(
    sourceId: string,
    targetId: string,
    label?: string,
    color?: string,
  ): Promise<GraphLink | { error: string }> {
    if (!sourceId || !targetId) return { error: 'sourceId and targetId required' };

    const token = await this.auth.getAccessToken();
    if (token == null) return { error: 'unauthorized' };

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/links`, {
        method: 'POST',
        headers: this.authHeaders(token),
        body: JSON.stringify({ sourceId, targetId, label, color }),
      });
      if (res.status === 401) return { error: 'unauthorized' };
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('graph.createLink', res.status);
        return { error: message };
      }
      const data = await res.json();
      const linkId = ownValue(ownValue(data, 'link'), 'id');
      const id = typeof linkId === 'string' ? linkId : `link-${sourceId}-${targetId}`;
      const link: GraphLink = { id, sourceId, targetId };
      if (typeof label === 'string') link.label = label;
      if (typeof color === 'string') link.color = color;
      return link;
    } catch (err) {
      this.logFailure('graph.createLink', undefined, shortError(err));
      return { error: 'network error' };
    }
  }

  /** DELETE /api/aibase/links/:id. Returns `{ ok }`, fail-closed on no-auth / 401. */
  async removeLink(id: string): Promise<{ ok: boolean; error?: string }> {
    const token = await this.auth.getAccessToken();
    if (token == null) return { ok: false, error: 'unauthorized' };

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/links/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: this.authHeaders(token),
      });
      if (res.status === 401) return { ok: false, error: 'unauthorized' };
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('graph.removeLink', res.status);
        return { ok: false, error: message };
      }
      return { ok: true };
    } catch (err) {
      this.logFailure('graph.removeLink', undefined, shortError(err));
      return { ok: false, error: 'network error' };
    }
  }

  /**
   * PATCH /api/aibase/links/:id — update an edge's label/color. Returns the
   * updated GraphLink or `{ error }` (fail-closed on no-auth / 401; pass-through
   * on backend rejection). Parity with the web link-label editor.
   */
  async updateLink(
    id: string,
    patch: { label?: string; color?: string },
  ): Promise<GraphLink | { error: string }> {
    if (!id) return { error: 'id required' };

    const token = await this.auth.getAccessToken();
    if (token == null) return { error: 'unauthorized' };

    const body: { label?: string; color?: string } = {};
    if (typeof patch?.label === 'string') body.label = patch.label;
    if (typeof patch?.color === 'string') body.color = patch.color;

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/links/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: this.authHeaders(token),
        body: JSON.stringify(body),
      });
      if (res.status === 401) return { error: 'unauthorized' };
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('graph.updateLink', res.status);
        return { error: message };
      }
      const data = await res.json();
      const link = ownValue(data, 'link');
      const sourceId = ownValue(link, 'sourceId');
      const targetId = ownValue(link, 'targetId');
      const out: GraphLink = {
        id,
        sourceId: typeof sourceId === 'string' ? sourceId : '',
        targetId: typeof targetId === 'string' ? targetId : '',
      };
      const lbl = ownValue(link, 'label');
      const clr = ownValue(link, 'color');
      if (typeof lbl === 'string') out.label = lbl;
      else if (typeof body.label === 'string') out.label = body.label;
      if (typeof clr === 'string') out.color = clr;
      else if (typeof body.color === 'string') out.color = body.color;
      return out;
    } catch (err) {
      this.logFailure('graph.updateLink', undefined, shortError(err));
      return { error: 'network error' };
    }
  }

  // ── Discovery / knowledge-universe ops (parity with web /aibase/graph) ───

  /**
   * GET /api/aibase/search?q=&limit= → SearchHit[] (own-property `results`).
   * Authenticated user search over their own nodes. Empty on no-auth / error.
   */
  async searchNodes(query: string, limit = 10): Promise<GraphSearchHit[]> {
    const q = typeof query === 'string' ? query.trim() : '';
    if (q.length === 0) return [];

    const token = await this.auth.getAccessToken();
    if (token == null) return [];

    const lim = Number.isFinite(limit) ? Math.trunc(limit) : 10;
    try {
      const res = await fetch(
        `${IZZI_API_BASE}/api/aibase/search?q=${encodeURIComponent(q)}&limit=${encodeURIComponent(String(lim))}`,
        { headers: this.authHeaders(token) },
      );
      if (res.status === 401) return [];
      if (!res.ok) {
        this.logFailure('graph.search', res.status);
        return [];
      }
      const data = await res.json();
      return ownArray(data, 'results').filter(
        (hit): hit is GraphSearchHit => hit !== null && typeof hit === 'object',
      );
    } catch (err) {
      this.logFailure('graph.search', undefined, shortError(err));
      return [];
    }
  }

  /** GET /api/aibase/communities → GraphCommunity[] (own-property `communities`). */
  async fetchCommunities(): Promise<GraphCommunity[]> {
    const token = await this.auth.getAccessToken();
    if (token == null) return [];

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/communities`, {
        headers: this.authHeaders(token),
      });
      if (res.status === 401) return [];
      if (!res.ok) {
        this.logFailure('graph.communities', res.status);
        return [];
      }
      const data = await res.json();
      return ownArray(data, 'communities').filter(
        (c): c is GraphCommunity => c !== null && typeof c === 'object',
      );
    } catch (err) {
      this.logFailure('graph.communities', undefined, shortError(err));
      return [];
    }
  }

  /**
   * POST /api/aibase/import-url → metadata for a single URL (own-property map).
   * Returns `{ error }` fail-closed on no-auth / 401, pass-through on rejection.
   */
  async importUrl(url: string): Promise<ImportUrlResult | { error: string }> {
    const target = typeof url === 'string' ? url.trim() : '';
    if (target.length === 0) return { error: 'URL is required' };

    const token = await this.auth.getAccessToken();
    if (token == null) return { error: 'unauthorized' };

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/import-url`, {
        method: 'POST',
        headers: this.authHeaders(token),
        body: JSON.stringify({ url: target }),
      });
      if (res.status === 401) return { error: 'unauthorized' };
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('graph.importUrl', res.status);
        return { error: message };
      }
      const data = await res.json();
      return {
        title: String(ownValue(data, 'title') ?? ''),
        description: String(ownValue(data, 'description') ?? ''),
        nodeType: String(ownValue(data, 'nodeType') ?? 'link'),
        url: String(ownValue(data, 'url') ?? target),
        metadata: (ownValue(data, 'metadata') as Record<string, unknown>) ?? {},
      };
    } catch (err) {
      this.logFailure('graph.importUrl', undefined, shortError(err));
      return { error: 'network error' };
    }
  }

  /**
   * POST /api/aibase/extract-document → preview of nodes/links to confirm.
   * Returns `{ error }` fail-closed on no-auth / 401, pass-through on rejection.
   */
  async extractDocument(
    input: { url?: string; text?: string },
  ): Promise<ExtractDocumentResult | { error: string }> {
    const token = await this.auth.getAccessToken();
    if (token == null) return { error: 'unauthorized' };

    const body: { url?: string; text?: string } = {};
    if (typeof input?.url === 'string' && input.url.trim()) body.url = input.url.trim();
    if (typeof input?.text === 'string' && input.text.trim()) body.text = input.text.trim();
    if (!body.url && !body.text) return { error: 'url or text is required' };

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/extract-document`, {
        method: 'POST',
        headers: this.authHeaders(token),
        body: JSON.stringify(body),
      });
      if (res.status === 401) return { error: 'unauthorized' };
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('graph.extractDocument', res.status);
        return { error: message };
      }
      const data = await res.json();
      return {
        nodes: ownArray(data, 'nodes'),
        links: ownArray(data, 'links'),
        title: String(ownValue(data, 'title') ?? ''),
        isDuplicate: ownValue(data, 'isDuplicate') === true,
        warning: typeof ownValue(data, 'warning') === 'string' ? (ownValue(data, 'warning') as string) : undefined,
        crossLinks: ownArray(data, 'crossLinks'),
      };
    } catch (err) {
      this.logFailure('graph.extractDocument', undefined, shortError(err));
      return { error: 'network error' };
    }
  }

  /**
   * POST /api/aibase/graph/synthesize → build a milestone learning-map into the
   * user's graph (can take ~10-30s). Returns `{ error }` fail-closed on no-auth /
   * 401, pass-through on rejection.
   */
  async synthesizeTopic(
    input: { topic: string; rootTitle?: string; queries?: string[] },
  ): Promise<SynthesizeTopicResult | { error: string }> {
    const topic = typeof input?.topic === 'string' ? input.topic.trim() : '';
    if (topic.length === 0) return { error: 'topic is required' };

    const token = await this.auth.getAccessToken();
    if (token == null) return { error: 'unauthorized' };

    const payload: { topic: string; rootTitle?: string; queries?: string[] } = { topic };
    if (typeof input.rootTitle === 'string' && input.rootTitle.trim()) payload.rootTitle = input.rootTitle.trim();
    if (Array.isArray(input.queries)) payload.queries = input.queries.filter((q) => typeof q === 'string');

    try {
      const res = await fetch(`${IZZI_API_BASE}/api/aibase/graph/synthesize`, {
        method: 'POST',
        headers: this.authHeaders(token),
        body: JSON.stringify(payload),
      });
      if (res.status === 401) return { error: 'unauthorized' };
      if (!res.ok) {
        const message = await this.readBackendError(res);
        this.logFailure('graph.synthesize', res.status);
        return { error: message };
      }
      const data = await res.json();
      return {
        ok: ownValue(data, 'ok') === true,
        topic: String(ownValue(data, 'topic') ?? topic),
        rootTitle: String(ownValue(data, 'rootTitle') ?? ''),
        milestones: Number(ownValue(data, 'milestones') ?? 0),
        nodesAdded: Number(ownValue(data, 'nodesAdded') ?? 0),
        free: ownValue(data, 'free') === true,
        charged: typeof ownValue(data, 'charged') === 'number' ? (ownValue(data, 'charged') as number) : undefined,
        balance: typeof ownValue(data, 'balance') === 'number' ? (ownValue(data, 'balance') as number) : undefined,
      };
    } catch (err) {
      this.logFailure('graph.synthesize', undefined, shortError(err));
      return { error: 'network error' };
    }
  }

  /**
   * Look up the `updatedAt` of a cached node (populated by the SyncEngine's
   * graph-refresh step) to use as the LWW base. Returns undefined if not cached
   * — flush then treats the local edit optimistically (Req 4.5). Best-effort,
   * never throws.
   */
  private cachedUpdatedAt(id: string): string | undefined {
    try {
      const cached = this.db.getUserData('graph_nodes');
      for (const entry of cached) {
        const list = Array.isArray(entry) ? entry : [];
        for (const node of list) {
          if (
            node !== null &&
            typeof node === 'object' &&
            Object.hasOwn(node, 'id') &&
            node.id === id &&
            Object.hasOwn(node, 'updatedAt') &&
            typeof node.updatedAt === 'string'
          ) {
            return node.updatedAt;
          }
        }
      }
    } catch {
      // best-effort — a missing/odd cache just yields an optimistic flush
    }
    return undefined;
  }

  // ── Internals ──────────────────────────────────────────────────────────

  /** Build request headers. The token lives only here, never crosses IPC (Req 6.4, 7.3, 9.2). */
  private authHeaders(token: string): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
  }

  /** Extract the backend's error message to pass through (Req 2.6); fall back to the status. */
  private async readBackendError(res: JsonResponse): Promise<string> {
    try {
      const data = await res.json();
      const error = ownValue(data, 'error');
      if (typeof error === 'string' && error.length > 0) return error.slice(0, 200);
    } catch {
      // ignore parse errors — fall through to a status-based message
    }
    return `HTTP ${res.status}`;
  }

  /**
   * Record a diagnostic for a failed call. Logs ONLY the op type, HTTP status,
   * and a short message — never the token, never node content with identity
   * (Req 9.2, 9.4). Best-effort: logging never throws.
   */
  private logFailure(type: string, status?: number, message?: string): void {
    const detail = status !== undefined ? `request failed (status ${status})` : message ?? 'request failed';
    try {
      this.db.appendDiagnosticEvent({
        type,
        status: 'error',
        detail,
        meta: status !== undefined ? { status } : undefined,
      });
    } catch {
      // diagnostics are best-effort and must never break the operation
    }
  }
}
