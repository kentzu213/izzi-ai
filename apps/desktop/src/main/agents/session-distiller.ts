/**
 * SessionDistiller & RecallContextService — closes the desktop L4–L5 memory loop.
 *
 * Replaces raw per-turn `user_nodes` dumping with a clean, gated pipeline:
 *  1. Filters trivial filler turns (`ok`, `thanks`, smalltalk with 0 tool steps).
 *  2. Distills substantive turns into redacted `SessionMemoryWriteInput`
 *     (summary, decisions, followUps, specsTouched, filesTouched, outcome).
 *  3. Writes to `POST /api/aibase/memory/session` (`kb_memory_nodes`, `kind='session'`)
 *     so backend L4 Reflection, L5 Procedural Induction, and Graph Projection run
 *     automatically without duplicate raw-note spam.
 *  4. Only falls back to redacted `AgentSessionCapturer.capture()` when backend
 *     reports `status === 'disabled'`, preserving visibility without double-writes.
 *  5. Optionally emits candidate knowledge records to a local sink (Slice 2).
 *  6. Provides cached, bounded `GET /api/aibase/memory/recall` briefings for
 *     agents at session start so L4 insights + L5 procedures feed back into work.
 *
 * Security (security-baseline A/B/C/D):
 *  - Every outgoing field passes `secret-pii-gate` redaction.
 *  - Best-effort & fail-closed: never throws, never blocks chat turns.
 *  - Recalled memory is strictly formatted as read-only evidence, never authority.
 *
 * @module main/agents/session-distiller
 */

import {
  NO_ACTIVE_WORKSPACE_SCOPE,
  extractWorkBlockFromTurn,
  isValidProcedureId,
  recallFoldedTokens,
  recallQueryTokens,
  type CaptureSessionResult,
  type InjectedProcedureRef,
  type SessionMemoryWriteInput,
  type UnifiedRecallResult,
} from '../../shared/memory-loop-types';
import { redactSensitiveText } from '../../shared/secret-pii-gate';
import type { EpisodicStore } from '../knowledge/episodic-store';
import type { AgentSessionCapturer, AgentSessionInput } from './agent-session-graph';
import {
  assembleHybridAgentBriefingWithMeta,
  type LocalKnowledgeRecallReader,
} from './hybrid-context-assembler';
import type { AgentMemoryReader, GraphSearcher } from './memory-tools';

export interface MemoryLoopTransport {
  captureMemorySession(input: SessionMemoryWriteInput): Promise<CaptureSessionResult>;
  recallMemory(opts?: {
    queryText?: string;
    featureSpec?: string;
    agentId?: string;
    department?: string;
    limit?: number;
    timeoutMs?: number;
  }): Promise<UnifiedRecallResult>;
  recordProcedureRun?(
    procedureId: string,
    outcome: 'success' | 'failure',
  ): Promise<{ ok: boolean; error?: string }>;
}

/**
 * Pure relevance gate for closed-loop L5 procedural feedback:
 *  - Tool match: ONLY against executed `stepTokens` (never chat request/reply text, so saying
 *    generic words like "file" or "search" in prose never falsely credits a tool procedure).
 *  - Intent match requires:
 *      * 1-token intent  → exact token match
 *      * 2..3-token      → >= 2 shared tokens
 *      * >= 4-token      → >= 3 shared tokens (strict bar: eliminates spurious 2-syllable
 *        Vietnamese compound collisions like `quy trình`, `báo cáo`, `khách hàng`).
 */
export function isProcedureRelevantToTurn(
  proc: InjectedProcedureRef,
  turnTokens: ReadonlySet<string>,
  stepTokens: ReadonlySet<string>,
  hasToolSteps: boolean,
): boolean {
  if (!proc || !isValidProcedureId(proc.id)) return false;
  const toolTokens = recallFoldedTokens((proc.tools ?? []).join(' '));
  if (hasToolSteps && toolTokens.length > 0 && toolTokens.some((tok) => stepTokens.has(tok))) {
    return true;
  }
  const intentTokens = recallQueryTokens(proc.intent || '');
  if (intentTokens.length === 0) return false;
  let overlap = 0;
  for (const tok of intentTokens) {
    if (turnTokens.has(tok)) overlap += 1;
  }
  if (intentTokens.length === 1) return overlap >= 1;
  if (intentTokens.length < 4) return overlap >= 2;
  return overlap >= 3;
}

export interface SessionCandidateHook {
  onWorkBlockDistilled(block: SessionMemoryWriteInput, raw: AgentSessionInput): void;
}

export interface DistillCaptureOutcome {
  ok: boolean;
  via: 'memory-loop' | 'graph-fallback' | 'skipped' | 'disabled' | 'failed';
  nodeId?: string;
  reason?: string;
}

/**
 * Drop-in sink compatible with `SessionRecorder`: distills turns into L4–L5
 * structured session memory before falling back to redacted graph notes.
 */
export class DistilledSessionCapturer {
  private candidateHooks: SessionCandidateHook[] = [];

  constructor(
    private readonly transport: MemoryLoopTransport,
    private readonly fallbackGraph?: Pick<AgentSessionCapturer, 'capture'>,
    private readonly isCaptureEnabled: () => boolean = () => true,
    private readonly episodicStore?: Pick<EpisodicStore, 'recordTurn'>,
  ) {}

  addCandidateHook(hook: SessionCandidateHook): void {
    this.candidateHooks.push(hook);
  }

  async capture(input: AgentSessionInput): Promise<DistillCaptureOutcome> {
    try {
      if (!this.isCaptureEnabled()) {
        return { ok: false, via: 'disabled', reason: 'capture-disabled' };
      }

      const workBlock = extractWorkBlockFromTurn({
        agentId: input.agentId,
        agentName: input.agentName,
        request: input.request,
        reply: input.reply,
        steps: input.steps,
        outcomeOverride: input.outcome,
      });

      if (!workBlock) {
        return { ok: true, via: 'skipped', reason: 'trivial-turn' };
      }

      // Persist local L1–L2 episodic observations (100% offline, redacted inside EpisodicStore).
      const turnTainted = Boolean(input.tainted);
      if (this.episodicStore) {
        try {
          this.episodicStore.recordTurn({
            turnId: input.turnId,
            sessionId: input.sessionId,
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            request: input.request,
            reply: input.reply,
            outcome: workBlock.outcome,
            ...(turnTainted ? { tainted: true } : {}),
            steps: input.steps,
          });
        } catch {
          // Never allow local episodic store failures to block capture.
        }
      }

      // Notify local selective knowledge inbox (Slice 2) — always best-effort.
      // When `turnTainted` is true, local hooks tag derived candidates `tainted: true`.
      for (const hook of this.candidateHooks) {
        try {
          hook.onWorkBlockDistilled(workBlock, input);
        } catch {
          // Never allow candidate hook errors to fail capture.
        }
      }

      // Security (taint-across-memory boundary): turns that recalled tainted local knowledge
      // MUST NEVER sync distilled work blocks, procedure feedback, or graph fallback notes to cloud!
      if (turnTainted) {
        return { ok: true, via: 'skipped', reason: 'tainted-local-only' };
      }

      // Closed-loop L5 procedural feedback: report real turn outcome ONLY when:
      //  - Not flagged as an infrastructure/network/abort error (`skipProcedureFeedback !== true`)
      //  - Turn is substantive and ended in `success` or `failed`
      //  - Either rich `usedProcedures` match executed `stepTokens` or meet the strict intent
      //    token-overlap bar (>=3 tokens for >=4-token intents; >=2 for 2..3-token; >=1 for 1-token),
      //    OR legacy `usedProcedureIds` were supplied on a turn that actually executed tool steps.
      if (
        !input.skipProcedureFeedback &&
        typeof this.transport.recordProcedureRun === 'function' &&
        (workBlock.outcome === 'success' || workBlock.outcome === 'failed')
      ) {
        const procOutcome: 'success' | 'failure' = workBlock.outcome === 'failed' ? 'failure' : 'success';
        const stepLabels = (Array.isArray(input.steps) ? input.steps : [])
          .map((s) => (typeof s?.label === 'string' ? s.label : ''))
          .filter(Boolean);
        const reqTokens = recallQueryTokens(input.request || '');
        const repTokens = recallQueryTokens(input.reply || '');
        const stepTokenList = recallFoldedTokens(stepLabels.join(' '));
        const stepTokens = new Set<string>(stepTokenList);
        const turnTokens = new Set<string>([...reqTokens, ...repTokens, ...stepTokenList]);

        let attributedIds: string[] = [];
        if (Array.isArray(input.usedProcedures) && input.usedProcedures.length > 0) {
          attributedIds = input.usedProcedures
            .filter((proc) => isProcedureRelevantToTurn(proc, turnTokens, stepTokens, stepLabels.length > 0))
            .map((proc) => proc.id);
        } else if (
          stepLabels.length > 0 &&
          Array.isArray(input.usedProcedureIds) &&
          input.usedProcedureIds.length > 0
        ) {
          attributedIds = input.usedProcedureIds
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter((id) => isValidProcedureId(id));
        }

        const validIds = Array.from(new Set(attributedIds)).slice(0, 3);
        if (validIds.length > 0) {
          await Promise.allSettled(
            validIds.map((id) => this.transport.recordProcedureRun!(id, procOutcome)),
          );
        }
      }

      const res = await this.transport.captureMemorySession(workBlock);
      if (res.status === 'written' || res.status === 'queued') {
        return { ok: true, via: 'memory-loop', nodeId: res.nodeId };
      }

      // Only fall back to legacy redacted user_nodes capture when the backend
      // memory loop flag is explicitly off. Do NOT fall back on unauthorized/quota.
      if (res.status === 'disabled' && this.fallbackGraph) {
        const fb = await this.fallbackGraph.capture(input);
        return {
          ok: fb.ok,
          via: fb.ok ? 'graph-fallback' : 'failed',
          nodeId: fb.nodeId,
          reason: fb.reason,
        };
      }

      return { ok: false, via: 'failed', reason: res.error ?? res.status };
    } catch {
      return { ok: false, via: 'failed', reason: 'error' };
    }
  }
}

/** Max cached briefings (oldest entry evicted on overflow). */
const RECALL_CACHE_MAX_ENTRIES = 200;
/** Empty/failed briefings are cached briefly so offline/empty accounts don't pay a 2s cloud timeout every turn. */
const EMPTY_BRIEFING_TTL_MS = 30_000;
const QUERY_KEY_MAX_TOKENS = 8;
const QUERY_KEY_MAX_CHARS = 120;

/** Diacritic-folded, stopword-free, deduplicated + sorted leading query tokens. */
function normalizedQueryKey(text: string | undefined): string {
  return recallQueryTokens(text ?? '')
    .slice(0, QUERY_KEY_MAX_TOKENS)
    .sort()
    .join(' ')
    .slice(0, QUERY_KEY_MAX_CHARS);
}

interface RecallCacheEntry {
  scopeKey: string;
  briefing: string;
  hadExternalContext: boolean;
  hadTaintedLocal: boolean;
  injectedProcedureIds: string[];
  injectedProcedures: InjectedProcedureRef[];
  expiresAt: number;
}

export interface NeuralQueryEmbedder {
  isEnabled(): boolean;
  getActiveModel(): string;
  getCacheNamespace?: () => string;
  embedQuery(rawQuery: string): Promise<{ model: string; vector: Float32Array; minCosine?: number } | null>;
}

export interface RecallExtraSources {
  graphSearcher?: () => GraphSearcher | null | undefined;
  agentMemoryReader?: () => AgentMemoryReader | null | undefined;
  /** Optional opt-out switch for local provisional candidate recall (defaults to enabled). */
  provisionalEnabled?: () => boolean;
  /** Optional Tier B neural query embedder (opt-in; degrades cleanly to Tier A offline). */
  neuralEmbedder?: NeuralQueryEmbedder | null;
}

/**
 * Cached, opt-in recall briefing provider for desktop agents (`IzziAgent`,
 * `AgentService`, `HostAgent`, and Docker agents). Caches per (scope, workspace,
 * session, agent, featureSpec, hasMemoryTools, maxChars, query) briefing for
 * `ttlMs` so multi-turn chats don't hit `/recall` on every message, while a
 * different question in the same scope still gets fresh recall.
 */
export class AgentRecallContextProvider {
  private cache = new Map<string, RecallCacheEntry>();
  private lastExternalByScope = new Map<string, boolean>();

  constructor(
    private readonly transport: Pick<MemoryLoopTransport, 'recallMemory'>,
    private readonly isRecallEnabled: () => boolean = () => true,
    private readonly ttlMs = 5 * 60 * 1000,
    private readonly localKnowledge?: LocalKnowledgeRecallReader,
    private readonly extraSources?: RecallExtraSources,
  ) {}

  async getBriefing(opts: {
    scopeKey: string;
    queryText?: string;
    featureSpec?: string;
    workspaceId?: string;
    agentId?: string;
    sessionId?: string;
    hasMemoryTools?: boolean;
    maxChars?: number;
  }): Promise<string> {
    const res = await this.getBriefingWithMeta(opts);
    return res.briefing;
  }

  /**
   * Race-free briefing retrieval returning both the prompt text and whether any
   * non-canonical / external source (cloud insights/procedures/sessions, graph hints,
   * provisional candidates, or pinned memories) contributed to the briefing.
   */
  async getBriefingWithMeta(opts: {
    scopeKey: string;
    queryText?: string;
    featureSpec?: string;
    workspaceId?: string;
    agentId?: string;
    sessionId?: string;
    hasMemoryTools?: boolean;
    maxChars?: number;
  }): Promise<{
    briefing: string;
    hadExternalContext: boolean;
    hadTaintedLocal: boolean;
    injectedProcedureIds: string[];
    injectedProcedures: InjectedProcedureRef[];
  }> {
    if (!this.isRecallEnabled()) {
      return {
        briefing: '',
        hadExternalContext: false,
        hadTaintedLocal: false,
        injectedProcedureIds: [],
        injectedProcedures: [],
      };
    }

    const scopeKey = opts.scopeKey || 'default';
    const maxChars = opts.maxChars ?? 3200;
    const hasMemoryTools = Boolean(opts.hasMemoryTools);
    const provisionalAllowed = this.extraSources?.provisionalEnabled
      ? this.extraSources.provisionalEnabled()
      : true;
    const neuralEmbedder = this.extraSources?.neuralEmbedder ?? null;
    const neuralModelKey = neuralEmbedder?.isEnabled()
      ? (neuralEmbedder.getCacheNamespace?.() || neuralEmbedder.getActiveModel())
      : '';
    // Security: redact secrets & PII upfront so neither in-memory cache keys nor outbound recall params carry raw PII.
    const safeQueryText = opts.queryText ? redactSensitiveText(opts.queryText).text : opts.queryText;
    const key = JSON.stringify([
      scopeKey,
      opts.workspaceId ?? '',
      opts.sessionId ?? '',
      opts.agentId ?? '',
      opts.featureSpec ?? '',
      hasMemoryTools,
      provisionalAllowed,
      neuralModelKey,
      maxChars,
      normalizedQueryKey(safeQueryText),
    ]);
    const now = Date.now();
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > now) {
      // Refresh recency so eviction is true LRU rather than FIFO.
      this.cache.delete(key);
      this.cache.set(key, cached);
      this.lastExternalByScope.set(scopeKey, cached.hadExternalContext);
      return {
        briefing: cached.briefing,
        hadExternalContext: cached.hadExternalContext,
        hadTaintedLocal: cached.hadTaintedLocal,
        injectedProcedureIds: cached.injectedProcedureIds.slice(),
        injectedProcedures: cached.injectedProcedures.map((p) => ({ ...p, tools: p.tools.slice() })),
      };
    }
    if (cached) this.cache.delete(key);

    const effectiveQuery = safeQueryText || opts.featureSpec || '';

    // Run optional Tier B query embedding IN PARALLEL with Cloud L4–L5 recall so Tier B adds
    // zero serial latency when online, and degrades cleanly to Tier A `local-concept-v4` on error.
    const queryVectorPromise =
      neuralModelKey && effectiveQuery && this.localKnowledge
        ? neuralEmbedder!.embedQuery(effectiveQuery).catch(() => null)
        : Promise.resolve(null);
    // Accepted personal-MyGraph design: Cloud L4-L5 recall is account-scoped (cross-project user knowledge)
    // and ALWAYS flags `hadExternalContext = true` whenever any insight, procedure, or session is returned.
    const cloudRecallPromise = this.transport
      .recallMemory({
        queryText: safeQueryText,
        featureSpec: opts.featureSpec,
        agentId: opts.agentId,
        limit: 8,
        timeoutMs: 2000,
      })
      .catch(() => null);

    const [queryVector, cloudRecall] = await Promise.all([queryVectorPromise, cloudRecallPromise]);

    // 1. Local Selective Knowledge (Hybrid RRF + optional Tier B neural cosine, works 100% offline).
    // Only genuine agent briefing recall increments `knowledge_usage` reinforcement counters.
    const localRecords = this.localKnowledge
      ? (() => {
          try {
            return this.localKnowledge.recall({
              workspaceId: opts.workspaceId,
              agent: opts.agentId,
              query: effectiveQuery || undefined,
              limit: 6,
              recordUsage: true,
              ...(queryVector ? { queryVector } : {}),
            });
          } catch {
            return [];
          }
        })()
      : [];

    // 1a. High-confidence local-only provisional candidates (explicitly labeled, never shareable).
    const provisionalRecords =
      provisionalAllowed && this.localKnowledge?.recallProvisional && effectiveQuery
        ? (() => {
            try {
              return this.localKnowledge.recallProvisional!({
                workspaceId: opts.workspaceId,
                agent: opts.agentId,
                query: effectiveQuery,
                limit: 2,
                ...(queryVector ? { queryVector } : {}),
              });
            } catch {
              return [];
            }
          })()
        : [];

    // 1b. Offline Local MyGraph FTS5 hints (skipped when no workspace is active to prevent cross-workspace leaks).
    const isUnscopedWorkspace = opts.workspaceId === NO_ACTIVE_WORKSPACE_SCOPE;
    const graphHints: Array<{ id: string; title: string; snippet: string }> = (() => {
      if (!effectiveQuery || isUnscopedWorkspace) return [];
      try {
        const searcher = this.extraSources?.graphSearcher?.();
        if (!searcher) return [];
        return searcher
          .searchLocal(effectiveQuery, 6, { sources: 'graph' })
          .filter((hit) => {
            if (!hit || hit.source !== 'graph') return false;
            const node = searcher.getLocalNode?.(hit.id);
            const meta = node?.metadata;
            if (
              meta &&
              typeof meta === 'object' &&
              ((Object.hasOwn(meta, 'kind') && meta.kind === 'selective-knowledge') ||
                (Object.hasOwn(meta, 'canonicalId') && typeof meta.canonicalId === 'string' && meta.canonicalId.length > 0))
            ) {
              return false;
            }
            return true;
          })
          .slice(0, 3)
          .map((hit) => ({
            id: hit.id,
            title: hit.title,
            snippet: hit.snippet,
          }));
      } catch {
        return [];
      }
    })();

    // 1c. Pinned + query-relevant `agent_memories` (skipped for unscoped no-workspace turns without a sessionId).
    const pinnedMemories: Array<{ id: string; kind: string; content: string }> = (() => {
      if (isUnscopedWorkspace && !opts.sessionId) return [];
      try {
        const reader = this.extraSources?.agentMemoryReader?.();
        if (!reader) return [];
        const all = reader.listAgentMemories(opts.sessionId);
        if (!all.length) return [];
        const qTokens = effectiveQuery ? recallQueryTokens(effectiveQuery) : [];
        const selected: Array<{ id: string; kind: string; content: string }> = [];
        for (const m of all) {
          if (selected.length >= 3) break;
          const content = (m.content ?? '').trim();
          if (!content) continue;
          if (m.pinned) {
            selected.push({ id: m.id, kind: m.kind, content });
            continue;
          }
          if (qTokens.length > 0) {
            const mTokens = new Set(recallFoldedTokens(content));
            if (qTokens.some((t) => mTokens.has(t))) {
              selected.push({ id: m.id, kind: m.kind, content });
            }
          }
        }
        return selected;
      } catch {
        return [];
      }
    })();

    const { briefing, injectedProcedureIds, injectedProcedures } = assembleHybridAgentBriefingWithMeta({
      localRecords,
      provisionalRecords,
      cloudRecall,
      graphHints,
      pinnedMemories,
      hasMemoryTools,
      maxChars,
    });
    this.cache.delete(key);
    while (this.cache.size >= RECALL_CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    const degradedCloud =
      cloudRecall === null ||
      cloudRecall.status === 'error' ||
      cloudRecall.status === 'unauthorized';
    const degradedNeural = Boolean(neuralModelKey && effectiveQuery && this.localKnowledge && !queryVector);
    const hadTaintedLocal = localRecords.some((r) => r.tainted);
    const hadExternalContext =
      hadTaintedLocal ||
      graphHints.length > 0 ||
      provisionalRecords.length > 0 ||
      pinnedMemories.length > 0 ||
      (cloudRecall !== null &&
        (cloudRecall.insights.length > 0 ||
          cloudRecall.procedures.length > 0 ||
          cloudRecall.sessions.length > 0));
    this.lastExternalByScope.set(scopeKey, hadExternalContext);
    this.cache.set(key, {
      scopeKey,
      briefing,
      hadExternalContext,
      hadTaintedLocal,
      injectedProcedureIds,
      injectedProcedures,
      expiresAt: now + (briefing && !degradedCloud && !degradedNeural ? this.ttlMs : EMPTY_BRIEFING_TTL_MS),
    });
    return {
      briefing,
      hadExternalContext,
      hadTaintedLocal,
      injectedProcedureIds: injectedProcedureIds.slice(),
      injectedProcedures: injectedProcedures.map((p) => ({ ...p, tools: p.tools.slice() })),
    };
  }

  /** Whether the most recent briefing for `scopeKey` carried cloud insights/sessions or graph hints. */
  didScopeReceiveExternalContext(scopeKey: string): boolean {
    return this.lastExternalByScope.get(scopeKey || 'default') === true;
  }

  /** Drop every cached briefing for `scopeKey` (all queries), or the whole cache when omitted. */
  invalidate(scopeKey?: string): void {
    if (!scopeKey) {
      this.cache.clear();
      return;
    }
    for (const [key, entry] of this.cache) {
      if (entry.scopeKey === scopeKey) this.cache.delete(key);
    }
  }
}
