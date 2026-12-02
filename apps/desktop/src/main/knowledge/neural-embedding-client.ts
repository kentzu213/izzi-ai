/**
 * NeuralEmbeddingClient — Optional Tier B Online / Local-Loopback Neural Embedding Caller
 * for `KnowledgeStore` + `SemanticIndex`.
 *
 * Architecture & Security (security-baseline A/B/C/D):
 *  - Strictly OPT-IN (`memory.neuralEmbeddingsEnabled === 'true'`) so remote
 *    `POST https://api.izziapi.com/v1/embeddings` NEVER bills user credits unexpectedly.
 *  - Privacy boundary: remote `izzi` calls ONLY backfill `sensitivity = 'shareable'` records
 *    by default; `sensitivity = 'local'` records stay strictly on-device unless
 *    `includeLocal` is explicitly enabled OR a local loopback endpoint (e.g. Ollama on
 *    `http://127.0.0.1:11434/v1/embeddings`) is configured.
 *  - SSRF allow-list: ONLY `https://api.izziapi.com/v1/embeddings` OR strict loopback
 *    (`127.0.0.1` / `localhost` / `[::1]`, no URL credentials). Any other host is rejected.
 *  - Secret & PII gate: queries carrying raw secrets (`containsSensitiveMaterial` / `scanForSecrets`)
 *    fail closed (`null`, zero egress); records carrying sensitive material are skipped;
 *    PII is deterministically redacted before any outbound call.
 *  - Reliability: bounded timeouts (2s query / 8s batch), 128-entry LRU query cache (15m TTL),
 *    single-flight backfill lock, and circuit breaker on 401/402/403/429/5xx/network errors
 *    so Desktop always degrades seamlessly to offline Tier A (`local-concept-v4`).
 *
 * @module main/knowledge/neural-embedding-client
 */

import * as crypto from 'node:crypto';
import { buildIzziRequestHeaders, isOfficialIzziApiUrl } from '../agent/izzi-request-headers';
import { scanForSecrets } from '../../shared/live-secrets';
import { containsSensitiveMaterial, redactSensitiveText } from '../../shared/secret-pii-gate';
import type {
  KnowledgeSensitivity,
  NeuralEmbeddingStatus,
  NeuralEmbeddingSyncResult,
} from '../../shared/knowledge-types';
import { LOCAL_VECTOR_MODEL, MIN_NEURAL_COSINE } from './semantic-index';

export const DEFAULT_NEURAL_EMBEDDING_URL = 'https://api.izziapi.com/v1/embeddings';
export const DEFAULT_NEURAL_EMBEDDING_MODEL = 'text-embedding-3-small';

const QUERY_TIMEOUT_MS = 2_000;
const BATCH_TIMEOUT_MS = 8_000;
const MAX_INPUT_CHARS = 2_000;
const MAX_BATCH_SIZE = 24;
const QUERY_CACHE_MAX = 128;
const QUERY_CACHE_TTL_MS = 15 * 60 * 1000;
const AUTH_COOLDOWN_MS = 10 * 60 * 1000;
const TRANSIENT_BASE_COOLDOWN_MS = 60 * 1000;
const TRANSIENT_MAX_COOLDOWN_MS = 10 * 60 * 1000;
const MIN_VECTOR_DIM = 16;
const MAX_VECTOR_DIM = 4096;

export interface NeuralEmbeddingAuth {
  ensureDesktopApiKey?: () => Promise<string | null>;
  getApiKey?: () => string | null;
}

export interface NeuralEmbeddingStoreSurface {
  listRecordsNeedingEmbedding(
    model: string,
    opts?: { includeLocal?: boolean; limit?: number },
  ): Array<{ id: string; text: string; sensitivity: KnowledgeSensitivity }>;
  setExternalEmbedding(recordId: string, model: string, vector: readonly number[]): boolean;
  getEmbeddingCoverage(
    model: string,
    opts?: { includeLocal?: boolean },
  ): { activeEligible: number; embeddedCount: number; model: string };
}

export interface NeuralEmbeddingClientOptions {
  /** Strictly opt-in toggle (`memory.neuralEmbeddingsEnabled === 'true'`). */
  enabled: () => boolean;
  /** Allow remote backfill of `sensitivity: 'local'` records (default false). */
  includeLocal?: () => boolean;
  /** Optional custom endpoint override (ONLY official Izzi API or strict loopback). */
  endpoint?: () => string | undefined;
  /** Optional model override (default `text-embedding-3-small`). */
  model?: () => string | undefined;
  /** Injectable fetch for deterministic unit tests. */
  fetchFn?: typeof fetch;
  /** Injectable clock for deterministic cache/circuit-breaker tests. */
  nowFn?: () => number;
  /** Optional query deadline override in ms (defaults to 2000ms; bounded 20..5000ms). */
  queryTimeoutMs?: number;
}

export interface ResolvedEmbeddingEndpoint {
  url: string;
  kind: 'izzi' | 'local';
}

export interface NeuralQueryVector {
  model: string;
  vector: Float32Array;
  minCosine: number;
}

/**
 * Validate and classify an embeddings endpoint URL fail-closed.
 * Permits ONLY `https://api.izziapi.com/v1/embeddings` OR strict loopback (`127.0.0.1` / `localhost` / `[::1]`)
 * with no embedded credentials (`user:pass@`). Any other URL returns `null`.
 */
export function resolveEmbeddingEndpoint(raw?: string | null): ResolvedEmbeddingEndpoint | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { url: DEFAULT_NEURAL_EMBEDDING_URL, kind: 'izzi' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'api.izziapi.com' && parsed.pathname === '/v1/embeddings') {
    return { url: DEFAULT_NEURAL_EMBEDDING_URL, kind: 'izzi' };
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    const host = parsed.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') {
      return { url: parsed.toString(), kind: 'local' };
    }
  }
  return null;
}

function l2NormalizeFloat32(raw: readonly number[]): Float32Array | null {
  if (!Array.isArray(raw) || raw.length < MIN_VECTOR_DIM || raw.length > MAX_VECTOR_DIM) {
    return null;
  }
  const vec = new Float32Array(raw.length);
  let sumSq = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    vec[i] = v;
    sumSq += v * v;
  }
  if (sumSq <= 1e-12) return null;
  const invNorm = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < vec.length; i += 1) vec[i] *= invNorm;
  return vec;
}

function sanitizeModelName(raw?: string | null): string {
  const value = (raw ?? '').trim();
  if (!value || value === LOCAL_VECTOR_MODEL || !/^[A-Za-z0-9._:/-]{2,80}$/.test(value)) {
    return DEFAULT_NEURAL_EMBEDDING_MODEL;
  }
  return value;
}

interface CacheEntry {
  vector: Float32Array;
  expiresAt: number;
}

export class NeuralEmbeddingClient {
  private readonly queryCache = new Map<string, CacheEntry>();
  private circuitOpenUntil = 0;
  private consecutiveFailures = 0;
  private inFlightBackfill: Promise<NeuralEmbeddingSyncResult> | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;

  constructor(
    private readonly auth: NeuralEmbeddingAuth | null,
    private readonly store: NeuralEmbeddingStoreSurface,
    private readonly options: NeuralEmbeddingClientOptions,
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  isEnabled(): boolean {
    try {
      return this.options.enabled() === true && this.getResolvedEndpoint() !== null;
    } catch {
      return false;
    }
  }

  getActiveModel(): string {
    try {
      return sanitizeModelName(this.options.model?.());
    } catch {
      return DEFAULT_NEURAL_EMBEDDING_MODEL;
    }
  }

  /** Stable cache namespace combining endpoint + model so switching endpoints never mixes vector spaces. */
  getCacheNamespace(): string {
    const resolved = this.getResolvedEndpoint();
    if (!resolved) return '';
    return `${resolved.kind}:${resolved.url}:${this.getActiveModel()}`;
  }

  private getResolvedEndpoint(): ResolvedEmbeddingEndpoint | null {
    try {
      return resolveEmbeddingEndpoint(this.options.endpoint?.());
    } catch {
      return null;
    }
  }

  private isIncludeLocalAllowed(endpoint: ResolvedEmbeddingEndpoint): boolean {
    // Local loopback never leaves the workstation, so local records are safe to embed.
    if (endpoint.kind === 'local') return true;
    try {
      return this.options.includeLocal?.() === true;
    } catch {
      return false;
    }
  }

  isCircuitOpen(): boolean {
    return this.nowFn() < this.circuitOpenUntil;
  }

  /** Clear cached query vectors & reset circuit breaker (called when settings change). */
  reset(): void {
    this.queryCache.clear();
    this.circuitOpenUntil = 0;
    this.consecutiveFailures = 0;
  }

  getStatus(): NeuralEmbeddingStatus {
    const resolved = this.getResolvedEndpoint();
    const model = this.getActiveModel();
    const endpointKind: NeuralEmbeddingStatus['endpointKind'] = resolved ? resolved.kind : 'invalid';
    const includeLocal = resolved ? this.isIncludeLocalAllowed(resolved) : false;
    const coverage = this.store.getEmbeddingCoverage(model, { includeLocal });
    return {
      enabled: this.isEnabled(),
      includeLocal,
      model,
      endpointKind,
      activeEligible: coverage.activeEligible,
      embeddedCount: coverage.embeddedCount,
      circuitOpen: this.isCircuitOpen(),
    };
  }

  private async resolveIzziKey(url: string): Promise<string | null> {
    const envKey = process.env.OPENAI_API_KEY?.trim();
    if (envKey && envKey.startsWith('izzi-')) return envKey;
    if (!isOfficialIzziApiUrl(url) || !this.auth) return null;
    if (typeof this.auth.ensureDesktopApiKey === 'function') {
      try {
        const key = await this.auth.ensureDesktopApiKey();
        if (typeof key === 'string' && key.trim().length > 0) return key.trim();
      } catch {
        // Fall through to profile key; never log credential errors.
      }
    }
    if (typeof this.auth.getApiKey === 'function') {
      const key = this.auth.getApiKey();
      if (typeof key === 'string' && key.trim().length > 0) return key.trim();
    }
    return null;
  }

  private tripCircuit(kind: 'auth' | 'transient'): void {
    const now = this.nowFn();
    this.consecutiveFailures += 1;
    if (kind === 'auth') {
      this.circuitOpenUntil = now + AUTH_COOLDOWN_MS;
      return;
    }
    const backoff = Math.min(
      TRANSIENT_MAX_COOLDOWN_MS,
      TRANSIENT_BASE_COOLDOWN_MS * Math.pow(2, Math.min(4, this.consecutiveFailures - 1)),
    );
    this.circuitOpenUntil = now + backoff;
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
  }

  private async requestEmbeddings(
    inputs: readonly string[],
    timeoutMs: number,
  ): Promise<{ model: string; vectors: Float32Array[] } | null> {
    if (inputs.length === 0 || inputs.length > MAX_BATCH_SIZE) return null;
    if (!this.isEnabled() || this.isCircuitOpen()) return null;

    const endpoint = this.getResolvedEndpoint();
    if (!endpoint) return null;
    const model = this.getActiveModel();

    // Enforce a hard full-call deadline covering key resolution (which may hit Supabase),
    // fetch, and JSON parsing so a hung key mint or slow server can never stall chat turns (F-3).
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    const tripOnce = (kind: 'auth' | 'transient') => {
      if (settled) return;
      settled = true;
      this.tripCircuit(kind);
    };
    const deadlinePromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve('timeout');
      }, timeoutMs);
    });

    const workPromise = (async (): Promise<{ model: string; vectors: Float32Array[] } | null> => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (endpoint.kind === 'izzi') {
        const key = await this.resolveIzziKey(endpoint.url);
        if (!key) {
          tripOnce('transient');
          return null;
        }
        headers.Authorization = `Bearer ${key}`;
        Object.assign(headers, buildIzziRequestHeaders(endpoint.url));
      }

      const res = await this.fetchFn(endpoint.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, input: inputs }),
        redirect: 'error',
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 402 || res.status === 403) {
          tripOnce('auth');
        } else {
          tripOnce('transient');
        }
        return null;
      }
      const parsed = (await res.json()) as {
        data?: Array<{ index?: unknown; embedding?: unknown }>;
      };
      const items = parsed?.data;
      if (!Array.isArray(items) || items.length !== inputs.length) {
        tripOnce('transient');
        return null;
      }
      const vectors = new Array<Float32Array | null>(inputs.length).fill(null);
      for (const item of items) {
        if (!item || typeof item !== 'object') {
          tripOnce('transient');
          return null;
        }
        const idx = typeof item.index === 'number' && Number.isInteger(item.index) ? item.index : -1;
        if (idx < 0 || idx >= inputs.length || vectors[idx] !== null) {
          tripOnce('transient');
          return null;
        }
        const vec = l2NormalizeFloat32(item.embedding as number[]);
        if (!vec) {
          tripOnce('transient');
          return null;
        }
        vectors[idx] = vec;
      }
      if (vectors.some((v) => v === null)) {
        tripOnce('transient');
        return null;
      }
      if (!settled) {
        settled = true;
        this.recordSuccess();
      }
      return { model, vectors: vectors as Float32Array[] };
    })().catch(() => {
      tripOnce('transient');
      return null;
    });

    try {
      const outcome = await Promise.race([workPromise, deadlinePromise]);
      if (outcome === 'timeout') {
        tripOnce('transient');
        return null;
      }
      return outcome;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * Embed a single search/briefing query (with LRU cache checked BEFORE circuit state,
   * fail-closed secret gate, and hard 2s full-call deadline). Returns `null` cleanly whenever
   * disabled, offline, secret-bearing, or circuit-open so callers fall back to Tier A.
   */
  async embedQuery(rawQuery: string): Promise<NeuralQueryVector | null> {
    if (!this.isEnabled()) return null;
    const trimmed = String(rawQuery ?? '').trim();
    if (trimmed.length < 2) return null;

    // Fail-closed: NEVER transmit raw credentials/secrets to any embeddings endpoint.
    if (scanForSecrets(trimmed).length > 0) return null;
    const redacted = redactSensitiveText(trimmed).text.slice(0, MAX_INPUT_CHARS).trim();
    if (redacted.length < 2 || containsSensitiveMaterial(redacted)) return null;

    const endpoint = this.getResolvedEndpoint();
    if (!endpoint) return null;
    const model = this.getActiveModel();
    const digest = crypto.createHash('sha256').update(redacted, 'utf8').digest('hex');
    const cacheKey = `${endpoint.url}\0${model}\0${digest}`;
    const now = this.nowFn();
    const cached = this.queryCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      // Refresh LRU recency — still usable even while circuit is open!
      this.queryCache.delete(cacheKey);
      this.queryCache.set(cacheKey, cached);
      return { model, vector: cached.vector, minCosine: MIN_NEURAL_COSINE };
    }
    if (cached) this.queryCache.delete(cacheKey);

    if (this.isCircuitOpen()) return null;

    const queryTimeout =
      typeof this.options.queryTimeoutMs === 'number' && Number.isFinite(this.options.queryTimeoutMs)
        ? Math.max(20, Math.min(5_000, Math.trunc(this.options.queryTimeoutMs)))
        : QUERY_TIMEOUT_MS;
    const res = await this.requestEmbeddings([redacted], queryTimeout);
    if (!res || res.vectors.length !== 1) return null;

    const vector = res.vectors[0];
    while (this.queryCache.size >= QUERY_CACHE_MAX) {
      const oldest = this.queryCache.keys().next().value;
      if (oldest === undefined) break;
      this.queryCache.delete(oldest);
    }
    this.queryCache.set(cacheKey, { vector, expiresAt: now + QUERY_CACHE_TTL_MS });
    return { model: res.model, vector, minCosine: MIN_NEURAL_COSINE };
  }

  /**
   * Non-blocking single-flight background backfill of active eligible knowledge records
   * missing a current Tier B embedding for the active model.
   */
  async backfillActiveRecords(opts: { limit?: number } = {}): Promise<NeuralEmbeddingSyncResult> {
    if (this.inFlightBackfill) return this.inFlightBackfill;
    const run = this.doBackfillActiveRecords(opts).finally(() => {
      this.inFlightBackfill = null;
    });
    this.inFlightBackfill = run;
    return run;
  }

  private async doBackfillActiveRecords(
    opts: { limit?: number },
  ): Promise<NeuralEmbeddingSyncResult> {
    const model = this.getActiveModel();
    if (!this.isEnabled()) {
      return {
        ok: true,
        model,
        attempted: 0,
        embedded: 0,
        skippedSensitive: 0,
        failed: 0,
        disabled: true,
      };
    }
    if (this.isCircuitOpen()) {
      return {
        ok: false,
        model,
        attempted: 0,
        embedded: 0,
        skippedSensitive: 0,
        failed: 0,
        circuitOpen: true,
        error: 'circuit-open',
      };
    }
    const endpoint = this.getResolvedEndpoint();
    if (!endpoint) {
      return {
        ok: false,
        model,
        attempted: 0,
        embedded: 0,
        skippedSensitive: 0,
        failed: 0,
        error: 'invalid-endpoint',
      };
    }

    const includeLocal = this.isIncludeLocalAllowed(endpoint);
    const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? MAX_BATCH_SIZE), MAX_BATCH_SIZE));
    const candidates = this.store.listRecordsNeedingEmbedding(model, { includeLocal, limit });
    if (candidates.length === 0) {
      return { ok: true, model, attempted: 0, embedded: 0, skippedSensitive: 0, failed: 0 };
    }

    const safeItems: Array<{ id: string; text: string }> = [];
    let skippedSensitive = 0;
    for (const item of candidates) {
      // Defense in depth: re-enforce sensitivity & secret gates before any outbound batch.
      if (endpoint.kind === 'izzi' && !includeLocal && item.sensitivity !== 'shareable') {
        skippedSensitive += 1;
        continue;
      }
      if (containsSensitiveMaterial(item.text)) {
        skippedSensitive += 1;
        continue;
      }
      const clean = redactSensitiveText(item.text).text.slice(0, MAX_INPUT_CHARS).trim();
      if (clean.length < 2 || containsSensitiveMaterial(clean)) {
        skippedSensitive += 1;
        continue;
      }
      safeItems.push({ id: item.id, text: clean });
    }

    if (safeItems.length === 0) {
      return { ok: true, model, attempted: 0, embedded: 0, skippedSensitive, failed: 0 };
    }

    const res = await this.requestEmbeddings(
      safeItems.map((s) => s.text),
      BATCH_TIMEOUT_MS,
    );
    if (!res) {
      return {
        ok: false,
        model,
        attempted: safeItems.length,
        embedded: 0,
        skippedSensitive,
        failed: safeItems.length,
        circuitOpen: this.isCircuitOpen(),
        error: 'embedding-request-failed',
      };
    }

    let embedded = 0;
    let failed = 0;
    for (let i = 0; i < safeItems.length; i += 1) {
      const ok = this.store.setExternalEmbedding(
        safeItems[i].id,
        res.model,
        Array.from(res.vectors[i]),
      );
      if (ok) embedded += 1;
      else failed += 1;
    }

    return {
      ok: failed === 0,
      model: res.model,
      attempted: safeItems.length,
      embedded,
      skippedSensitive,
      failed,
    };
  }
}
