/**
 * IzziAgent — the chat layer for IZZI-NATIVE persona agents (Socrates,
 * Orchestrator) shown in the Agent Hub. Lives in the Electron MAIN process; the
 * Izzi API key NEVER leaves main and is never logged.
 *
 * Unlike the local Docker agents (OpenClaw/Hermes), these run through the Izzi
 * OpenAI-compatible endpoint (`/v1/chat/completions`) with a persona system
 * prompt — so they "install" instantly (no container) and bill to the signed-in
 * user's Izzi account. Mirrors the GraphAgent key-resolution + call pattern.
 *
 * Security (security-baseline A/B): key resolved from `OPENAI_API_KEY` env or the
 * signed-in user's izzi key (`AuthManager.getApiKey()`), used only in the
 * Authorization header over HTTPS, never logged, never returned across IPC.
 *
 * @module main/agents/izzi-agent
 */
import { createHash, randomUUID } from 'node:crypto';
import { ipcMain } from 'electron';
import type { AuthManager } from '../auth/auth-manager';
import { buildIzziRequestHeaders, isOfficialIzziApiUrl, modelSupportsTools } from '../agent/izzi-request-headers';
import {
  buildExtensionTools,
  executeExtensionTool,
  type ExtensionToolHost,
  type OpenAiTool,
} from './extension-tools';
import {
  MEMORY_TOOLS,
  executeMemoryTool,
  isMemoryTool,
  type MemoryToolDeps,
} from './memory-tools';
import { createStreamCollector, type AgentTurnEvent } from '../../shared/agent-turn-events';
import type { SessionRecorder } from './agent-session-recorder';
import type { AgentRecallContextProvider } from './session-distiller';
import { canAgentReadPersonaProfile } from '../../shared/agent-role-contracts';
import { isTrustedMarketingSender } from '../marketing/marketing-ipc';
import { redactSensitiveText } from '../../shared/secret-pii-gate';
import {
  NO_ACTIVE_WORKSPACE_SCOPE,
  isValidProcedureId,
  type InjectedProcedureRef,
} from '../../shared/memory-loop-types';

const TRANSIENT_INFRA_ERROR_RE =
  /^(?:network|aborted|canceled|cancelled|timeout|timed out|http 5\d\d|http 429|rate[_ -]?limit)/i;

function isTransientInfraError(error: string | undefined): boolean {
  return typeof error === 'string' && TRANSIENT_INFRA_ERROR_RE.test(error.trim());
}

const IZZI_LLM_BASE = 'https://api.izziapi.com/v1';
const MAX_TOOL_ITERATIONS = 20;
/**
 * Output budget for one turn. The previous hardcoded 1200 silently truncated any
 * long-form answer (a plan, a report) mid-sentence and reported it as complete.
 * Callers may raise it up to the ceiling; the gateway still enforces its own limits.
 */
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const MAX_OUTPUT_TOKENS_CEILING = 16000;

/** Clamp a caller-supplied output budget into the supported range. */
export function resolveIzziAgentMaxTokens(requested: unknown): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) {
    return DEFAULT_MAX_OUTPUT_TOKENS;
  }
  const value = Math.trunc(requested);
  if (value < 1) return DEFAULT_MAX_OUTPUT_TOKENS;
  return Math.min(value, MAX_OUTPUT_TOKENS_CEILING);
}

/**
 * Turn a gateway failure into a message the caller can act on. The gateway documents
 * `{ error: { type, message } }`; discarding it left every failure as a bare
 * `http 400` with no way to tell a bad model id from a bad request shape.
 */
export async function readIzziAgentHttpError(res: {
  status: number;
  json: () => Promise<unknown>;
}): Promise<string> {
  try {
    const body = await res.json();
    const error = (body as { error?: unknown } | null)?.error;
    if (typeof error === 'string' && error.trim().length > 0) {
      return `http ${res.status}: ${error.trim().slice(0, 300)}`;
    }
    if (error && typeof error === 'object') {
      const detail = error as { type?: unknown; code?: unknown; message?: unknown };
      const kind = typeof detail.type === 'string'
        ? detail.type
        : typeof detail.code === 'string' ? detail.code : '';
      const message = typeof detail.message === 'string' ? detail.message : '';
      const text = [kind, message].filter((part) => part.length > 0).join(': ');
      if (text.length > 0) return `http ${res.status}: ${text.slice(0, 300)}`;
    }
  } catch {
    // A non-JSON error body carries nothing extra; fall back to the status alone.
  }
  return `http ${res.status}`;
}

/** Canonicalize legacy SmartRouter aliases; preserve explicit model routes. */
export function normalizeIzziAgentModel(model: string | null | undefined): string {
  const value = model?.trim();
  if (!value || value === 'izzi/auto' || value === 'izzi-auto' || value === 'auto') {
    return 'izzi-smart';
  }
  return value.replace(/^izzi\//, '');
}

export interface IzziAgentMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface IzziAgentChatPayload {
  systemPrompt: string;
  message: string;
  history?: IzziAgentMessage[];
  model?: string;
  /** Opt-in: expose installed+running extension commands as tools the agent may call. */
  enableTools?: boolean;
  /** Correlates streamed process events to the renderer's assistant message. */
  turnId?: string;
  /** Identifies the agent for my-graph work-session capture. */
  agentId?: string;
  agentName?: string;
  /** Scopes local knowledge recall to this workspace (project/task records). */
  workspaceId?: string;
  /** Pasted image attachments as data URLs; sent as multimodal `image_url` parts. */
  images?: string[];
  /** Output budget for this turn; clamped to the supported ceiling. */
  maxTokens?: number;
}

export interface IzziAgentChatResult {
  reply: string;
  error?: string;
  execution?: IzziAgentModelExecution;
  /** True when the model stopped because it hit the output budget, not because it finished. */
  truncated?: boolean;
  /** Main-process-only: true when this turn recalled or read tainted local knowledge. */
  tainted?: boolean;
  /** Main-process-only: true when this turn consumed external/graph/extension/history context. */
  externalTaint?: boolean;
}

export interface IzziAgentChatRequestOptions {
  idempotencyKey?: string;
  /** Cancels in-flight gateway requests; an aborted request yields `{ error: 'network' }`. */
  signal?: AbortSignal;
}

export interface IzziAgentModelExecution {
  requestedModel: string;
  servedModel: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedTokens: number;
  };
}

export function rendererSafeIzziAgentChatResult(
  result: IzziAgentChatResult,
): Pick<IzziAgentChatResult, 'reply' | 'error' | 'truncated'> {
  return {
    reply: result.reply,
    ...(result.error ? { error: result.error } : {}),
    ...(result.truncated ? { truncated: true } : {}),
  };
}

const ROLES = new Set(['system', 'user', 'assistant']);
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,128}$/;
const HIGH_REASONING_MODEL = 'gpt-5.6-sol';
/**
 * The gateway answers stream=true on fixed-price routes with a 400, and SmartRouter
 * may pick one after the request is sent, so these stay non-streamed. Every other
 * model streams: the gateway 502s long non-streamed replies before they finish.
 */
const NON_STREAMING_MODELS = new Set([
  'izzi-smart',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'grok-4.5-high',
  'gcli/grok-4.5-high',
]);

function shouldStreamModel(model: string): boolean {
  return !NON_STREAMING_MODELS.has(model) && !model.startsWith('izzi-smart:');
}

type ChatToolCall = { id: string; type?: string; function?: { name?: string; arguments?: string } };
type ChatCompletion = {
  model?: unknown;
  usage?: unknown;
  choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; tool_calls?: ChatToolCall[] } }>;
};
type ChatCompletionChunk = {
  model?: unknown;
  usage?: unknown;
  error?: unknown;
  choices?: Array<{
    finish_reason?: unknown;
    delta?: {
      content?: unknown;
      tool_calls?: Array<{ index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } }>;
    };
  }>;
};

/** Read a chat completion, folding an SSE stream into the non-streamed response shape. */
async function readChatCompletion(res: Response): Promise<ChatCompletion> {
  const contentType = res.headers?.get?.('content-type') ?? '';
  const reader = contentType.includes('text/event-stream') ? res.body?.getReader() : undefined;
  if (!reader) return (await res.json()) as ChatCompletion;

  const decoder = new TextDecoder();
  const toolCalls: ChatToolCall[] = [];
  let content = '';
  let model: unknown;
  let usage: unknown;
  let finishReason: unknown;
  let buffer = '';
  let done = false;

  const applyLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (data === '[DONE]') { done = true; return; }
    if (!data) return;
    const chunk = JSON.parse(data) as ChatCompletionChunk;
    if (chunk.error) throw new Error('stream-error');
    if (typeof chunk.model === 'string') model = chunk.model;
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    if (typeof choice.delta?.content === 'string') content += choice.delta.content;
    for (const part of choice.delta?.tool_calls ?? []) {
      const index = typeof part.index === 'number' ? part.index : toolCalls.length;
      const call = toolCalls[index] ?? { id: '', function: { name: '', arguments: '' } };
      toolCalls[index] = {
        id: typeof part.id === 'string' && part.id ? part.id : call.id,
        type: 'function',
        function: {
          name: (call.function?.name ?? '') + (typeof part.function?.name === 'string' ? part.function.name : ''),
          arguments: (call.function?.arguments ?? '')
            + (typeof part.function?.arguments === 'string' ? part.function.arguments : ''),
        },
      };
    }
  };

  try {
    while (!done) {
      const { done: streamDone, value } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        applyLine(line);
        if (done) break;
      }
    }
    if (!done) applyLine(buffer + decoder.decode());
  } finally {
    reader.releaseLock();
  }

  const calls = toolCalls.filter(Boolean);
  return {
    model,
    usage,
    choices: [{
      finish_reason: finishReason,
      message: { content, ...(calls.length > 0 ? { tool_calls: calls } : {}) },
    }],
  };
}

function nonNegativeInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
}

function parseModelExecution(
  value: unknown,
  requestedModel: string,
): IzziAgentModelExecution | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const response = value as {
    model?: unknown;
    usage?: {
      prompt_tokens?: unknown;
      completion_tokens?: unknown;
      total_tokens?: unknown;
      prompt_tokens_details?: { cached_tokens?: unknown };
    };
  };
  const servedModel = typeof response.model === 'string' ? response.model.trim().slice(0, 160) : '';
  const promptTokens = nonNegativeInteger(response.usage?.prompt_tokens);
  const completionTokens = nonNegativeInteger(response.usage?.completion_tokens);
  const totalTokens = nonNegativeInteger(response.usage?.total_tokens);
  const cachedTokens = nonNegativeInteger(response.usage?.prompt_tokens_details?.cached_tokens) ?? 0;
  if (
    !servedModel
    || promptTokens === null
    || completionTokens === null
    || totalTokens === null
    || totalTokens < 1
    || promptTokens + completionTokens !== totalTokens
    || cachedTokens > promptTokens
  ) return undefined;
  return {
    requestedModel,
    servedModel,
    usage: { promptTokens, completionTokens, totalTokens, cachedTokens },
  };
}

/** True for a base64 data URL that carries an image (the only image form we accept). */
function isDataImage(u: unknown): u is string {
  return typeof u === 'string' && u.startsWith('data:image/');
}

/**
 * Build the OpenAI-compatible `content` for a user turn: a plain string when
 * there are no images, or a content-parts array (text + image_url) when images
 * are attached. Vision-capable Izzi models read the image_url parts.
 */
function buildUserContent(message: string, images: string[]): unknown {
  if (images.length === 0) return message;
  return [
    ...(message ? [{ type: 'text', text: message }] : []),
    ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
  ];
}

function hashCleanHistoryKey(
  scopeKey: string,
  messages: ReadonlyArray<{ role: string; content: string }>,
): string {
  const h = createHash('sha256');
  const feed = (s: string): void => {
    const buf = Buffer.from(s, 'utf8');
    h.update(`${buf.byteLength}:`, 'utf8');
    h.update(buf);
    h.update('\n', 'utf8');
  };
  feed(scopeKey);
  for (const m of messages) {
    feed(m.role);
    feed(m.content.trim());
  }
  return h.digest('hex');
}

export class IzziAgent {
  constructor(
    private readonly auth: AuthManager,
    /** Optional bridge to installed extensions; enables agent tool-calling when present. */
    private readonly toolHost?: ExtensionToolHost,
    /** Optional L4–L5 recall provider injecting bounded read-only memory context. */
    private readonly recallProvider?: AgentRecallContextProvider,
    /** Optional read-only 3-step memory tools (memory_search / timeline / get). */
    private readonly memoryToolDeps?: MemoryToolDeps,
  ) {}

  /** Resolve a credential without ever exposing it outside the main process. */
  private async resolveKey(): Promise<string | null> {
    // The chat endpoint below is pinned to the official IzziAPI gateway, which only
    // accepts `izzi-` keys. A foreign OPENAI_API_KEY left on the host must not shadow
    // the authenticated desktop key, or every turn fails with a bare HTTP 401.
    const envKey = process.env.OPENAI_API_KEY?.trim();
    if (envKey && envKey.startsWith('izzi-')) return envKey;
    const chatUrl = `${IZZI_LLM_BASE}/chat/completions`;
    if (!isOfficialIzziApiUrl(chatUrl)) return null;
    if (typeof this.auth.ensureDesktopApiKey === 'function') {
      try {
        const desktopKey = await this.auth.ensureDesktopApiKey();
        if (typeof desktopKey === 'string' && desktopKey.trim().length > 0) return desktopKey.trim();
      } catch {
        // Fall through to a profile key; never log credential acquisition failures here.
      }
    }
    const userKey = typeof this.auth.getApiKey === 'function' ? this.auth.getApiKey() : null;
    return typeof userKey === 'string' && userKey.trim().length > 0 ? userKey.trim() : null;
  }

  async chat(
    payload: IzziAgentChatPayload,
    onEvent?: (evt: AgentTurnEvent) => void,
    requestOptions: IzziAgentChatRequestOptions = {},
  ): Promise<IzziAgentChatResult> {
    const message = typeof payload?.message === 'string' ? payload.message.trim() : '';
    const images = Array.isArray(payload?.images) ? payload.images.filter(isDataImage) : [];
    if (message.length === 0 && images.length === 0) return { reply: '', error: 'empty' };
    const turnId = typeof payload.turnId === 'string' ? payload.turnId : '';
    const emit = onEvent && turnId ? onEvent : undefined;

    const key = await this.resolveKey();
    if (!key) return { reply: '', error: 'no-key' };

    // Legacy SmartRouter aliases become the gateway's canonical route; explicit ids
    // such as claude-sonnet-4.5 pass through unchanged.
    const model = normalizeIzziAgentModel(payload.model);
    const maxTokens = resolveIzziAgentMaxTokens(payload.maxTokens);

    const baseSystem = typeof payload.systemPrompt === 'string' ? payload.systemPrompt : '';
    let system = baseSystem;
    const history: IzziAgentMessage[] = Array.isArray(payload.history)
      ? payload.history
          .filter(
            (m): m is IzziAgentMessage =>
              m !== null &&
              typeof m === 'object' &&
              ROLES.has((m as IzziAgentMessage).role) &&
              typeof (m as IzziAgentMessage).content === 'string' &&
              (m as IzziAgentMessage).content.trim().length > 0,
          )
          .slice(-10)
      : [];
    // Fail-closed anti-laundering (P2-b + R4b P2-1): renderer-supplied prior `history` has no
    // cryptographic provenance. Bind clean-history verification to the exact SHA-256 digest of
    // (scopeKey + normalized messages) so neither an app restart nor LRU eviction nor an unrelated
    // clean new chat can ever clear local taint on a previously tainted conversation history!
    const hasPriorHistory = history.length > 0;
    const normalizedAgentId = payload.agentId?.trim().toLowerCase() ?? '';
    const effectiveWorkspaceId = payload.workspaceId?.trim() || NO_ACTIVE_WORKSPACE_SCOPE;
    const taintScopeKey = `${normalizedAgentId || 'izzi-agent'}:${effectiveWorkspaceId.toLowerCase()}`;
    const incomingHistoryKey = hasPriorHistory ? hashCleanHistoryKey(taintScopeKey, history) : null;
    let turnTaintedLocal = Boolean(
      hasPriorHistory && (!incomingHistoryKey || !this.knownCleanHistoryDigests.has(incomingHistoryKey)),
    );
    let turnExternalTaint = hasPriorHistory;
    let turnUsedExtensionTool = false;
    if (!turnTaintedLocal && incomingHistoryKey) {
      this.markHistoryDigestClean(incomingHistoryKey);
    }
    // Strict opt-in allowlist (AgentRoleRegistry): only registered interactive personas
    // with `readsProfile: true` receive MyGraph recall (unknown roles, external containers,
    // public content agents, and omitted-agentId internal callers all fail closed).
    const allowRecall = normalizedAgentId.length > 0 && canAgentReadPersonaProfile(normalizedAgentId);
    const canUseMemoryTools = Boolean(
      payload.enableTools && allowRecall && this.memoryToolDeps && modelSupportsTools(model),
    );
    if (this.recallProvider && allowRecall) {
      try {
        const recallOpts = {
          scopeKey: payload.agentId || 'izzi-agent',
          queryText: message,
          agentId: payload.agentId,
          workspaceId: effectiveWorkspaceId,
          ...(canUseMemoryTools ? { hasMemoryTools: true } : {}),
        };
        const recallMeta = this.recallProvider.getBriefingWithMeta
          ? await this.recallProvider.getBriefingWithMeta(recallOpts)
          : {
              briefing: await this.recallProvider.getBriefing(recallOpts),
              hadExternalContext: true,
              hadTaintedLocal: true,
              injectedProcedureIds: [],
              injectedProcedures: [],
            };
        turnExternalTaint = turnExternalTaint || Boolean(recallMeta.hadExternalContext);
        turnTaintedLocal = turnTaintedLocal || Boolean(recallMeta.hadTaintedLocal);
        if (turnId) {
          this.rememberTurnExternalTaint(turnId, turnExternalTaint);
          this.rememberTurnTaintedLocal(turnId, turnTaintedLocal);
          this.rememberTurnInjectedProcedures(
            turnId,
            recallMeta.injectedProcedures ??
              (recallMeta.injectedProcedureIds ?? []).map((id) => ({ id, intent: '', tools: [] })),
          );
        }
        if (recallMeta.briefing) {
          system = baseSystem ? `${baseSystem}\n\n${recallMeta.briefing}` : recallMeta.briefing;
        }
      } catch {
        // Recall is strictly best-effort and must never fail a chat turn.
        turnExternalTaint = true;
        if (turnId) {
          this.rememberTurnExternalTaint(turnId, true);
          this.rememberTurnTaintedLocal(turnId, turnTaintedLocal);
          this.rememberTurnInjectedProcedures(turnId, []);
        }
      }
    } else if (turnId) {
      this.rememberTurnExternalTaint(turnId, turnExternalTaint);
      this.rememberTurnTaintedLocal(turnId, turnTaintedLocal);
      this.rememberTurnInjectedProcedures(turnId, []);
    }
    const requestedIdempotencyKey = requestOptions.idempotencyKey?.trim();
    if (
      requestedIdempotencyKey
      && (payload.enableTools || !IDEMPOTENCY_KEY_PATTERN.test(requestedIdempotencyKey))
    ) return { reply: '', error: 'invalid-request-options' };
    const idempotencyKey = requestedIdempotencyKey || undefined;
    const chatUrl = `${IZZI_LLM_BASE}/chat/completions`;
    // Fixed-price routes are refused without this header; mint one per request.
    const nextIdempotencyKey = (): string | undefined => idempotencyKey
      ?? (isOfficialIzziApiUrl(chatUrl) ? randomUUID() : undefined);

    // Loose message type so tool/assistant-with-tool_calls turns are allowed.
    const reqMessages: Array<Record<string, unknown>> = [
      ...(system ? [{ role: 'system', content: system }] : []),
      ...history,
      { role: 'user', content: buildUserContent(message, images) },
    ];

    // Opt-in tool exposure: combine installed extension tools + read-only memory tools.
    const toolIndex = payload.enableTools && this.toolHost ? buildExtensionTools(this.toolHost) : null;
    const combinedTools: OpenAiTool[] = [
      ...(toolIndex ? toolIndex.tools : []),
      ...(canUseMemoryTools ? MEMORY_TOOLS : []),
    ];
    const tools = combinedTools.length > 0 && modelSupportsTools(model) ? combinedTools : null;

    const streaming = shouldStreamModel(model);

    try {
      for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
        const body: Record<string, unknown> = {
          model,
          messages: reqMessages,
          stream: streaming,
          max_tokens: maxTokens,
        };
        if (streaming) body.stream_options = { include_usage: true };
        if (model === HIGH_REASONING_MODEL) body.reasoning_effort = 'high';
        if (tools) {
          body.tools = tools;
          body.tool_choice = 'auto';
        }
        const res = await fetch(`${IZZI_LLM_BASE}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${key}`,
            ...buildIzziRequestHeaders(chatUrl, nextIdempotencyKey()),
          },
          body: JSON.stringify(body),
          signal: requestOptions.signal,
        });
        if (!res.ok) return { reply: '', error: await readIzziAgentHttpError(res) };
        const data = await readChatCompletion(res);
        const truncated = data?.choices?.[0]?.finish_reason === 'length';
        const msg = data?.choices?.[0]?.message;
        const toolCalls = msg?.tool_calls;

        // No tools available or model returned a final answer → done.
        if (!tools || !Array.isArray(toolCalls) || toolCalls.length === 0) {
          const content = msg?.content;
          if (!turnTaintedLocal && typeof content === 'string' && content.length > 0) {
            const nextHistory = [
              ...history,
              ...(message ? [{ role: 'user', content: message }] : []),
              { role: 'assistant', content },
            ].slice(-10);
            this.markHistoryDigestClean(hashCleanHistoryKey(taintScopeKey, nextHistory));
          }
          const taintFields = {
            ...(turnTaintedLocal ? { tainted: true } : {}),
            ...(turnExternalTaint || turnUsedExtensionTool ? { externalTaint: true } : {}),
          };
          return typeof content === 'string' && content.length > 0
            ? {
              reply: content,
              execution: parseModelExecution(data, model),
              ...taintFields,
              ...(truncated ? { truncated: true } : {}),
            }
            : { reply: '', error: 'empty-response', ...taintFields };
        }

        // Execute each requested tool and feed results back.
        reqMessages.push({ role: 'assistant', content: (msg?.content as string) || '', tool_calls: toolCalls });
        for (const tc of toolCalls) {
          const toolName = tc.function?.name || '';
          const label = toolName.replace(/__/g, '.'); // human-readable command id
          const stepOrigin = isMemoryTool(toolName) ? ('memory' as const) : ('extension' as const);
          const stepId = tc.id || `${toolName}-${Math.random().toString(36).slice(2, 8)}`;
          // Emit a live "tool running" step (Stage 1/3: show the agent's process).
          emit?.({
            turnId,
            kind: 'step',
            step: { id: stepId, kind: 'tool', label, status: 'running', origin: stepOrigin },
          });
          let args: unknown = {};
          try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { args = {}; }
          let resultStr: string;
          let ok = true;
          let errorDetail = 'lỗi';
          try {
            if (isMemoryTool(toolName) && canUseMemoryTools && this.memoryToolDeps) {
              const objArgs = args && typeof args === 'object' && !Array.isArray(args)
                ? (args as Record<string, unknown>)
                : {};
              resultStr = await executeMemoryTool(this.memoryToolDeps, toolName, objArgs, {
                workspaceId: effectiveWorkspaceId,
                agentId: payload.agentId,
                onTaintedRead: () => {
                  turnTaintedLocal = true;
                  if (turnId) this.rememberTurnTaintedLocal(turnId, true);
                },
                onExternalRead: () => {
                  turnExternalTaint = true;
                  if (turnId) this.rememberTurnExternalTaint(turnId, true);
                },
              });
            } else if (toolIndex && this.toolHost) {
              // Extension tools fetch external/remote/CRM data -> tracked via step origin='extension'
              // AND exposed via `externalTaint` on the chat result for workflow callers.
              turnUsedExtensionTool = true;
              const result = await executeExtensionTool(this.toolHost, toolIndex, toolName, args);
              resultStr = JSON.stringify(result ?? null);
            } else {
              throw new Error(`Unknown tool: ${toolName}`);
            }
          } catch (err) {
            ok = false;
            // Concise, redacted detail for both the model and L1/L2 step logs (never raw secrets/PII).
            const redacted = redactSensitiveText(String((err as Error)?.message ?? '')).text.trim().slice(0, 120);
            if (redacted) errorDetail = redacted;
            resultStr = JSON.stringify({ error: errorDetail });
          }
          emit?.({
            turnId,
            kind: 'step',
            step: {
              id: stepId,
              kind: 'tool',
              label,
              status: ok ? 'done' : 'error',
              origin: stepOrigin,
              detail: ok ? undefined : errorDetail,
            },
          });
          reqMessages.push({ role: 'tool', tool_call_id: tc.id, content: resultStr.slice(0, 6000) });
        }
        // loop for the model's next turn
      }
      // Step budget reached: one final answer WITHOUT tools so the user gets a real
      // reply (progress + what's left) instead of an empty error. Resumable next turn.
      try {
        const res = await fetch(`${IZZI_LLM_BASE}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${key}`,
            ...buildIzziRequestHeaders(chatUrl, nextIdempotencyKey()),
          },
          body: JSON.stringify({
            model,
            messages: [
              ...reqMessages,
              {
                role: 'user',
                content:
                  'Bạn đã dùng hết số bước công cụ cho lượt này — DỪNG gọi công cụ. Tổng kết ngắn gọn: đã làm được gì và còn bước nào chưa xong. Nếu chưa hoàn tất, nói rõ để người dùng nhắn "tiếp tục".',
              },
            ],
            stream: false,
            max_tokens: maxTokens,
          }),
          signal: requestOptions.signal,
        });
        if (res.ok) {
          const data = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
          const content = data?.choices?.[0]?.message?.content;
          if (typeof content === 'string' && content.trim().length > 0) {
            return {
              reply: content,
              ...(turnTaintedLocal ? { tainted: true } : {}),
              ...(turnExternalTaint || turnUsedExtensionTool ? { externalTaint: true } : {}),
            };
          }
        }
      } catch {
        /* fall through to a static wrap-up */
      }
      return {
        reply:
          'Mình đã chạy nhiều bước cho tác vụ này nhưng chưa xong trong một lượt. Nhắn "tiếp tục" để mình làm tiếp.',
        ...(turnTaintedLocal ? { tainted: true } : {}),
        ...(turnExternalTaint || turnUsedExtensionTool ? { externalTaint: true } : {}),
      };
    } catch {
      return { reply: '', error: 'network' };
    }
  }

  private turnExternalTaint = new Map<string, boolean>();
  private turnTaintedLocal = new Map<string, boolean>();
  private knownCleanHistoryDigests = new Set<string>();
  private turnInjectedProcedures = new Map<string, InjectedProcedureRef[]>();

  private markHistoryDigestClean(digest: string): void {
    this.knownCleanHistoryDigests.delete(digest);
    if (this.knownCleanHistoryDigests.size >= 256) {
      const oldest = this.knownCleanHistoryDigests.values().next().value;
      if (oldest !== undefined) this.knownCleanHistoryDigests.delete(oldest);
    }
    this.knownCleanHistoryDigests.add(digest);
  }

  private rememberTurnExternalTaint(turnId: string, hadExternal: boolean): void {
    this.turnExternalTaint.delete(turnId);
    if (this.turnExternalTaint.size >= 256) {
      const oldest = this.turnExternalTaint.keys().next().value;
      if (oldest !== undefined) this.turnExternalTaint.delete(oldest);
    }
    this.turnExternalTaint.set(turnId, hadExternal);
  }

  private rememberTurnTaintedLocal(turnId: string, hadTaintedLocal: boolean): void {
    this.turnTaintedLocal.delete(turnId);
    if (this.turnTaintedLocal.size >= 256) {
      const oldest = this.turnTaintedLocal.keys().next().value;
      if (oldest !== undefined) this.turnTaintedLocal.delete(oldest);
    }
    this.turnTaintedLocal.set(turnId, hadTaintedLocal);
  }

  private rememberTurnInjectedProcedures(turnId: string, procedures: readonly InjectedProcedureRef[]): void {
    this.turnInjectedProcedures.delete(turnId);
    const seen = new Set<string>();
    const clean: InjectedProcedureRef[] = [];
    for (const proc of procedures) {
      if (!proc || !isValidProcedureId(proc.id) || seen.has(proc.id)) continue;
      seen.add(proc.id);
      clean.push({
        id: proc.id,
        intent: typeof proc.intent === 'string' ? proc.intent.slice(0, 140) : '',
        tools: Array.isArray(proc.tools) ? proc.tools.filter((t): t is string => typeof t === 'string').slice(0, 8) : [],
      });
      if (clean.length >= 3) break;
    }
    if (clean.length === 0) return;
    if (this.turnInjectedProcedures.size >= 256) {
      const oldest = this.turnInjectedProcedures.keys().next().value;
      if (oldest !== undefined) this.turnInjectedProcedures.delete(oldest);
    }
    this.turnInjectedProcedures.set(turnId, clean);
  }

  /**
   * Race-free per-turn lookup of whether the briefing for `turnId` carried non-canonical/external
   * context (cloud, graph, provisional, pinned). Defaults fail-closed (`true`) if unknown.
   */
  consumeTurnBriefingExternalTaint(turnId: string): boolean {
    if (!turnId || !this.turnExternalTaint.has(turnId)) return true;
    const val = this.turnExternalTaint.get(turnId)!;
    this.turnExternalTaint.delete(turnId);
    return val;
  }

  /**
   * Race-free per-turn lookup of whether `turnId`'s briefing or memory-tool reads carried tainted
   * local knowledge. Defaults fail-closed (`true`) if `turnId` is omitted or unknown.
   */
  consumeTurnBriefingTaintedLocal(turnId: string): boolean {
    if (!turnId || !this.turnTaintedLocal.has(turnId)) return true;
    const val = this.turnTaintedLocal.get(turnId)!;
    this.turnTaintedLocal.delete(turnId);
    return val;
  }

  /** Consume the L5 procedure refs actually rendered into `turnId`'s briefing (for closed-loop feedback). */
  consumeTurnInjectedProcedures(turnId: string): InjectedProcedureRef[] {
    if (!turnId || !this.turnInjectedProcedures.has(turnId)) return [];
    const val = this.turnInjectedProcedures.get(turnId)!;
    this.turnInjectedProcedures.delete(turnId);
    return val;
  }
}

export interface IzziAgentIpcOptions {
  /** Adds what main knows about the persona to its system prompt (S4: the owner's approved profile). */
  augmentSystemPrompt?: (systemPrompt: string, agentId: string | undefined) => string;
}

/** The payload with main's additions to the system prompt; unchanged when there are none or they fail. */
function withMainContext(payload: IzziAgentChatPayload, options: IzziAgentIpcOptions): IzziAgentChatPayload {
  if (!options.augmentSystemPrompt || typeof payload?.systemPrompt !== 'string') return payload;
  try {
    return { ...payload, systemPrompt: options.augmentSystemPrompt(payload.systemPrompt, payload.agentId) };
  } catch {
    return payload;
  }
}

/**
 * Register the `izziAgent:chat` IPC handler. The Izzi key stays inside IzziAgent
 * (main process) and NEVER crosses the bridge — the renderer only receives
 * `{ reply, error }`. Only the app's own window may call: the chat spends the
 * owner's credit and carries their approved profile.
 */
export function registerIzziAgentIpc(agent: IzziAgent, recorder?: SessionRecorder, options: IzziAgentIpcOptions = {}): void {
  ipcMain.handle('izziAgent:chat', async (event, payload: IzziAgentChatPayload) => {
    if (!isTrustedMarketingSender(event)) return { reply: '', error: 'untrusted-sender' };
    const turnId = typeof payload?.turnId === 'string' ? payload.turnId : '';
    const effectiveTurnId = turnId || `internal-${randomUUID()}`;
    const startedAt = new Date().toISOString();
    // Always collect tool steps (including origin='extension' even when turnId is omitted),
    // while forwarding live stream events to the renderer ONLY when the caller supplied a turnId.
    const collector = createStreamCollector((evt) => {
      if (turnId) event.sender.send('agentStream:event', evt);
    });
    // The record keeps the owner's own request; main's additions only go to the model.
    const augmentedPayload = withMainContext(payload, options);
    const chatPayload = turnId ? augmentedPayload : { ...augmentedPayload, turnId: effectiveTurnId };
    const result = await agent.chat(chatPayload, collector.onEvent);

    // Record the finished turn into the unified surfaces (my-graph + Replay tasks).
    const steps = collector.steps();
    const hasReply = typeof result.reply === 'string' && result.reply.length > 0;
    // Consume per-turn recall metadata unconditionally so early-error turns never leak map entries.
    const briefingHadExternalContext =
      typeof agent.consumeTurnBriefingExternalTaint === 'function'
        ? agent.consumeTurnBriefingExternalTaint(effectiveTurnId)
        : undefined;
    const briefingHadTaintedLocal =
      typeof agent.consumeTurnBriefingTaintedLocal === 'function'
        ? agent.consumeTurnBriefingTaintedLocal(effectiveTurnId)
        : false;
    const usedProcedures =
      typeof agent.consumeTurnInjectedProcedures === 'function'
        ? agent.consumeTurnInjectedProcedures(effectiveTurnId)
        : [];
    const usedProcedureIds = usedProcedures.map((p) => p.id);
    // A turn that ran tools but then failed is still worth remembering (L1/L2), with a redacted summary.
    const failedToolRun = !hasReply && steps.length > 0 && typeof result.error === 'string' && result.error.length > 0;
    const skipProcedureFeedback = failedToolRun && isTransientInfraError(result.error);
    if (recorder && payload?.agentId && (hasReply || failedToolRun)) {
      recorder.record({
        agentId: payload.agentId,
        agentName: payload.agentName || payload.agentId,
        model: payload.model,
        request: payload.message,
        reply: hasReply
          ? result.reply
          : `Lượt chạy công cụ thất bại: ${redactSensitiveText(result.error ?? '').text.slice(0, 200)}`,
        steps,
        ...(failedToolRun ? { outcome: 'failed' as const } : {}),
        workspaceId: payload.workspaceId?.trim() || NO_ACTIVE_WORKSPACE_SCOPE,
        ...(briefingHadExternalContext !== undefined ? { briefingHadExternalContext } : {}),
        ...(briefingHadTaintedLocal ? { tainted: true } : {}),
        ...(usedProcedureIds.length > 0 ? { usedProcedureIds, usedProcedures } : {}),
        ...(skipProcedureFeedback ? { skipProcedureFeedback: true } : {}),
        startedAt,
        finishedAt: new Date().toISOString(),
        turnId,
      });
    }
    return rendererSafeIzziAgentChatResult(result);
  });
}
