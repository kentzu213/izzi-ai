/**
 * Care CRM S2 client over IzziAPI `GET /crm` and `POST /crm/profile`, under the Care Facebook router, plus the
 * Care CRM S3 identity routes `POST /crm/identity` and `POST /crm/identity/refresh`.
 *
 * Mirrors `CareFacebookClient`: the Supabase access token is read inside main and referenced only in the
 * Authorization header; the origin comes from `resolveNativeMarketingBaseUrl` (reviewed https only). Every
 * answer is rebuilt from an exact allowlist. It keeps its own request method because a 409
 * `profile_conflict` must hand back the current row, which the shared failure mapping drops. Answers are
 * returned to the caller only: never stored, and never logged beyond a route label and a status.
 *
 * @module main/customer-care/care-crm-client
 */
import {
  resolveNativeMarketingBaseUrl,
  type NativeMarketingClientOptions,
  type NativeMarketingTokenProvider,
} from '../marketing/native-marketing-client';
import type {
  CustomerCareCrmBulkAssignInput,
  CustomerCareCrmBulkAssignUpdatedItem,
  CustomerCareCrmIdentityActionInput,
  CustomerCareCrmProfileInput,
  CustomerCareCrmSalerRoutingConfig,
  CustomerCareCrmSaveInput,
  CustomerCareCrmSearchInput,
  CustomerCareCrmTeamSaveInput,
} from '../../shared/customer-care-types';
import {
  CARE_FACEBOOK_ROOT,
  careFacebookFailure,
  isCareFacebookChoiceId,
  isCareLeadsCursor,
  type CareFacebookFailure,
  type CareFacebookResult,
} from './care-facebook-client';
import {
  CARE_CRM_BULK_ASSIGN_CHUNK,
  CARE_CRM_REQUEST_PAGE_SIZE,
  parseCareCrmBulkAssignBody,
  parseCareCrmConflictBody,
  parseCareCrmListBody,
  parseCareCrmSaveBody,
  parseCareCrmSearchBody,
  parseCareCrmSearchInput,
  parseCareCrmTeamConflictBody,
  parseCareCrmTeamSaveBody,
  parseRetryAfterSeconds,
  type CareCrmBulkAssignOutcome,
  type CareCrmGateway,
  type CareCrmListOptions,
  type CareCrmPage,
  type CareCrmSaveOutcome,
  type CareCrmSearchPage,
  type CareCrmTeamSaveOutcome,
} from './care-crm';
import {
  CARE_CRM_IDENTITY_REFRESH_TIMEOUT_MS,
  careCrmIdentityFailure,
  careCrmIdentityRequestBody,
  parseCareCrmIdentityActionBody,
  parseCareCrmIdentityConflictBody,
  parseCareCrmIdentityRefreshBody,
  parseCareCrmRefreshTooSoonBody,
  type CareCrmIdentityOutcome,
  type CareCrmRefreshOutcome,
} from './care-crm-identity';

const INVALID_REQUEST: CareFacebookFailure = { ok: false, error: 'rejected', reason: 'invalid_request' };
const INVALID_RESPONSE: CareFacebookFailure = { ok: false, error: 'invalid-response' };
/** Over the shared Care budget (30 a minute per user): the screen skips its next refresh instead of retrying. */
const RATE_LIMITED: CareFacebookFailure = { ok: false, error: 'unavailable', reason: 'rate_limited' };
const OWNER_NOT_ELIGIBLE: CareFacebookFailure = { ok: false, error: 'rejected', reason: 'owner_not_eligible' };
const FORBIDDEN_STATUS = 403;
const CONFLICT_STATUS = 409;
const RATE_LIMIT_STATUS = 429;
/** Answers to `GET /crm?include=identity` that reading again without it would not change: no retry. */
const NO_RETRY_STATUSES = [401, 403, 404];
/**
 * After the identity read failed and the read without it worked, lists are read without it this long: a broken identity read (e.g. a backend
 * deployed before its migration) then costs one extra request every 5 minutes, not one per page, against the shared
 * 30-a-minute Care budget.
 */
const IDENTITY_BACKOFF_MS = 5 * 60_000;

type CrmResponse = { ok: true; status: number; body: unknown; retryAfterSec?: number } | CareFacebookFailure;

/**
 * `raw`: every answer with a status comes back to the caller (an unreadable error body as null), which maps it
 * itself; the identity routes read 409 and 429 by `reason`. `timeoutMs` overrides the client's timeout.
 */
interface RequestOptions {
  raw?: boolean;
  timeoutMs?: number;
}

const DEFAULT_SALER_ROUTING: CustomerCareCrmSalerRoutingConfig = {
  mode: 'by_page',
  protectZaloAndWon: true,
};

/** The 11 legacy editable keys only: fallback when an older server rejects the 14-key profile. */
function editableProfile11(profile: CustomerCareCrmProfileInput): CustomerCareCrmProfileInput {
  return {
    stage: profile.stage,
    ownerUserId: profile.ownerUserId,
    addressForm: profile.addressForm,
    occasion: profile.occasion,
    neededBy: profile.neededBy,
    productFactIds: [...profile.productFactIds],
    nextStep: profile.nextStep,
    nextStepDueAt: profile.nextStepDueAt,
    lostReason: profile.lostReason,
    purchasedAt: profile.purchasedAt,
    note: profile.note,
  };
}

/** The 14 editable keys including Saler routing & 3-step care state. */
function editableProfile14(profile: CustomerCareCrmProfileInput): CustomerCareCrmProfileInput {
  return {
    ...editableProfile11(profile),
    salerId: profile.salerId ?? null,
    careStep: profile.careStep ?? null,
    callTries: profile.callTries ?? 0,
  };
}

function rejectReasonOf(body: unknown): unknown {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>).reason
    : undefined;
}

export interface CareCrmClientOptions extends NativeMarketingClientOptions {
  /** Short-lived RAM-only coalescing TTL for identical `listCrm` pages (default 0 ms). */
  listCacheMs?: number;
}

export class CareCrmClient implements CareCrmGateway {
  private readonly baseUrl: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly listCacheMs: number;
  /** RAM-only concurrent in-flight deduplication and short-TTL page cache (never written to disk). */
  private readonly inFlightList = new Map<string, Promise<CareFacebookResult<CareCrmPage>>>();
  private readonly listCache = new Map<string, { at: number; result: CareFacebookResult<CareCrmPage> }>();
  /**
   * The identity read is paused for this account and workspace (`scope`) until `until`: set when it failed and the
   * read without it worked. Another scope starts afresh.
   */
  private identityBackoff: { scope: string; until: number } | null = null;
  /**
   * When a backend supports `include=identity` but rejects `include=identity,pages` with `invalid_request`, skip
   * asking for `pages` for 5 minutes (or until `retryIdentity` / scope change) so multi-page loads do not burn 400s.
   */
  private pagesBackoff: { scope: string; until: number } | null = null;
  /**
   * When an older backend rejects `limit=200` with `invalid_request`, skip sending `limit=200` for 5 minutes
   * (or until `retryIdentity` / scope change) so subsequent pages use the server's default page size cleanly.
   */
  private limitBackoff: { scope: string; until: number } | null = null;
  /**
   * When an older backend rejects `include=...,salers` with `invalid_request`, skip asking for `salers`
   * for 5 minutes (or until `retryIdentity` / scope change) and default empty salers/config.
   */
  private salersBackoff: { scope: string; until: number } | null = null;
  /**
   * When an older backend rejects `include=...,objections` with `invalid_request`, skip asking for `objections`
   * for 5 minutes (or until `retryIdentity` / scope change) so older servers work with zero regressions.
   */
  private objectionsBackoff: { scope: string; until: number } | null = null;
  /**
   * When an older backend rejects `?include=objections` on POST `/crm/identity` or `/crm/identity/refresh`
   * with `400/422 invalid_request`, cache per-workspace backoff for 5 minutes so privacy/compliance actions
   * (`withdraw_consent`, `clear_erase_request`) never regress on version skew.
   */
  private postObjectionsBackoff: { workspaceId: string; until: number } | null = null;

  constructor(
    private readonly auth: NativeMarketingTokenProvider,
    options: CareCrmClientOptions = {},
  ) {
    this.baseUrl = resolveNativeMarketingBaseUrl(options.baseUrl, options.allowLoopback);
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.listCacheMs = Math.max(0, options.listCacheMs ?? 0);
  }

  private invalidateListCache(): void {
    this.listCache.clear();
  }

  /**
   * GET /crm — one page of rows, newest phone first; `cursor` is the previous page's opaque `nextCursor`.
   * Asks for `include=identity,pages,salers` & `limit=200`, falling back gracefully on older servers.
   */
  async listCrm(workspaceId: string, cursor: string | null, options: CareCrmListOptions = {}): Promise<CareFacebookResult<CareCrmPage>> {
    if (!isCareFacebookChoiceId(workspaceId) || (cursor !== null && !isCareLeadsCursor(cursor))) return INVALID_REQUEST;
    const scope = options.scope ?? workspaceId;
    const key = `${scope}\0${workspaceId}\0${cursor ?? ''}`;
    const now = Date.now();
    if (options.retryIdentity === true) {
      this.invalidateListCache();
    } else if (this.listCacheMs > 0) {
      const hit = this.listCache.get(key);
      if (hit && now - hit.at < this.listCacheMs) {
        return hit.result;
      }
      if (hit) this.listCache.delete(key);
    }

    const pending = this.inFlightList.get(key);
    if (pending) return pending;

    const run = this.fetchListCrmPage(workspaceId, cursor, options).then((res) => {
      if (this.listCacheMs > 0 && res.ok) {
        if (this.listCache.size >= 120) this.listCache.clear();
        this.listCache.set(key, { at: Date.now(), result: res });
      }
      return res;
    }).finally(() => {
      if (this.inFlightList.get(key) === run) {
        this.inFlightList.delete(key);
      }
    });
    this.inFlightList.set(key, run);
    return run;
  }

  private async fetchListCrmPage(
    workspaceId: string,
    cursor: string | null,
    options: CareCrmListOptions = {},
  ): Promise<CareFacebookResult<CareCrmPage>> {
    const path = `/crm?workspaceId=${encodeURIComponent(workspaceId)}`;
    const query = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
    const scope = options.scope ?? workspaceId;
    // A workspace or account switch starts afresh.
    if (this.identityBackoff !== null && this.identityBackoff.scope !== scope) this.identityBackoff = null;
    if (this.pagesBackoff !== null && this.pagesBackoff.scope !== scope) this.pagesBackoff = null;
    if (this.limitBackoff !== null && this.limitBackoff.scope !== scope) this.limitBackoff = null;
    if (this.salersBackoff !== null && this.salersBackoff.scope !== scope) this.salersBackoff = null;
    if (this.objectionsBackoff !== null && this.objectionsBackoff.scope !== scope) this.objectionsBackoff = null;
    const now = Date.now();
    const paused = this.identityBackoff !== null && now < this.identityBackoff.until && options.retryIdentity !== true;
    const skipPages = this.pagesBackoff !== null && now < this.pagesBackoff.until && options.retryIdentity !== true;
    const skipLimit = this.limitBackoff !== null && now < this.limitBackoff.until && options.retryIdentity !== true;
    const skipSalers = this.salersBackoff !== null && now < this.salersBackoff.until && options.retryIdentity !== true;
    const skipObjections = this.objectionsBackoff !== null && now < this.objectionsBackoff.until && options.retryIdentity !== true;
    let identityFailed = false;
    let limitRejected = false;
    let salersRejected = false;
    let objectionsRejected = false;
    if (!paused) {
      let usePages = !skipPages;
      let useSalers = !skipSalers;
      let useLimit = !skipLimit;
      let useObjections = !skipObjections;
      let pagesRejected = false;
      const buildIncludePath = (withPages: boolean, withSalers: boolean, withLimit: boolean, withObj = useObjections) => {
        const parts = ['identity'];
        if (withObj) parts.push('objections');
        if (withPages) parts.push('pages');
        if (withSalers) parts.push('salers');
        return `${path}&include=${parts.join(',')}${withLimit ? `&limit=${CARE_CRM_REQUEST_PAGE_SIZE}` : ''}${query}`;
      };
      const isInvalidRequest = (res: CrmResponse) =>
        res.ok && (res.status === 400 || res.status === 422) && rejectReasonOf(res.body) === 'invalid_request';

      let result = await this.request(
        'crm',
        buildIncludePath(usePages, useSalers, useLimit, useObjections),
        {},
        { raw: true },
      );
      if (!result.ok) return result;
      if (useObjections && isInvalidRequest(result)) {
        useObjections = false;
        objectionsRejected = true;
        result = await this.request('crm', buildIncludePath(usePages, useSalers, useLimit, false), {}, { raw: true });
        if (!result.ok) return result;
      }
      if (useSalers && isInvalidRequest(result)) {
        useSalers = false;
        salersRejected = true;
        result = await this.request('crm', buildIncludePath(usePages, false, useLimit, useObjections), {}, { raw: true });
        if (!result.ok) return result;
      }
      if (useLimit && isInvalidRequest(result)) {
        useLimit = false;
        limitRejected = true;
        result = await this.request('crm', buildIncludePath(usePages, useSalers, false, useObjections), {}, { raw: true });
        if (!result.ok) return result;
      }
      if (usePages && isInvalidRequest(result)) {
        usePages = false;
        pagesRejected = true;
        result = await this.request('crm', buildIncludePath(false, useSalers, useLimit, useObjections), {}, { raw: true });
        if (!result.ok) return result;
      }
      if (result.status >= 200 && result.status < 300) {
        const parsed = parseCareCrmListBody(result.body, workspaceId);
        if (!parsed) return INVALID_RESPONSE;
        const backoffUntil = Date.now() + IDENTITY_BACKOFF_MS;
        this.identityBackoff = null;
        this.objectionsBackoff = objectionsRejected
          ? { scope, until: backoffUntil }
          : (!skipObjections ? null : this.objectionsBackoff);
        this.limitBackoff = limitRejected
          ? { scope, until: backoffUntil }
          : (!skipLimit ? null : this.limitBackoff);
        this.salersBackoff = salersRejected
          ? { scope, until: backoffUntil }
          : (!skipSalers ? null : this.salersBackoff);
        this.pagesBackoff = pagesRejected
          ? { scope, until: backoffUntil }
          : (!skipPages ? null : this.pagesBackoff);
        const page: CareCrmPage = !useSalers
          ? {
            ...parsed,
            salers: parsed.salers ?? [],
            salerRouting: parsed.salerRouting ?? { ...DEFAULT_SALER_ROUTING },
            salerTeamRevision: parsed.salerTeamRevision ?? 0,
          }
          : parsed;
        return { ok: true, value: page };
      }
      if (result.status === RATE_LIMIT_STATUS) return RATE_LIMITED;
      if (NO_RETRY_STATUSES.includes(result.status)) return careFacebookFailure(result.status, result.body);
      // The identity read failed: the CRM is read once more without it.
      identityFailed = true;
    }
    let result: CrmResponse;
    if (!identityFailed && !skipLimit) {
      const rawLimit = await this.request('crm', `${path}&limit=${CARE_CRM_REQUEST_PAGE_SIZE}${query}`, {}, { raw: true });
      if (!rawLimit.ok) return rawLimit;
      if ((rawLimit.status === 400 || rawLimit.status === 422) && rejectReasonOf(rawLimit.body) === 'invalid_request') {
        limitRejected = true;
        result = await this.request('crm', `${path}${query}`);
      } else if (rawLimit.status === RATE_LIMIT_STATUS) {
        return RATE_LIMITED;
      } else if (rawLimit.status >= 200 && rawLimit.status < 300) {
        result = rawLimit;
      } else {
        return careFacebookFailure(rawLimit.status, rawLimit.body);
      }
    } else {
      result = await this.request('crm', `${path}${query}`);
    }
    if (!result.ok) return result;
    if (result.status === CONFLICT_STATUS) return INVALID_RESPONSE;
    const page = parseCareCrmListBody(result.body, workspaceId);
    if (!page) return INVALID_RESPONSE;
    const backoffUntil = Date.now() + IDENTITY_BACKOFF_MS;
    if (limitRejected) this.limitBackoff = { scope, until: backoffUntil };
    if (salersRejected) this.salersBackoff = { scope, until: backoffUntil };
    // Only a failure the read without identity got past pauses the identity read; any other failure is retried next time.
    if (identityFailed) this.identityBackoff = { scope, until: backoffUntil };
    return {
      ok: true,
      value: {
        ...page,
        ...(skipSalers || salersRejected
          ? {
            salers: page.salers ?? [],
            salerRouting: page.salerRouting ?? { ...DEFAULT_SALER_ROUTING },
            salerTeamRevision: page.salerTeamRevision ?? 0,
          }
          : {}),
        identityUnavailable: true,
      },
    };
  }

  /** Bounded server-side encrypted search (`GET /crm/search`); never logs the query string. */
  async searchCrm(
    workspaceId: string,
    input: CustomerCareCrmSearchInput,
  ): Promise<CareFacebookResult<CareCrmSearchPage>> {
    const parsedInput = parseCareCrmSearchInput(input);
    if (!isCareFacebookChoiceId(workspaceId) || !parsedInput) return INVALID_REQUEST;
    const params = new URLSearchParams({ workspaceId, q: parsedInput.q });
    if (parsedInput.pageId !== undefined) params.set('pageId', parsedInput.pageId);
    if (parsedInput.stage !== undefined) params.set('stage', parsedInput.stage);
    if (parsedInput.limit !== undefined) params.set('limit', String(parsedInput.limit));
    const res = await this.request('crm/search', '/crm/search?' + params.toString(), {}, { raw: true });
    if (!res.ok) return res;
    if (res.status === 404 || res.status === 405) return { ok: false, error: 'unsupported' };
    if (res.status === RATE_LIMIT_STATUS) {
      return res.retryAfterSec !== undefined ? { ...RATE_LIMITED, retryAfterSec: res.retryAfterSec } : RATE_LIMITED;
    }
    if (res.status === FORBIDDEN_STATUS && rejectReasonOf(res.body) === 'owner_not_eligible') return OWNER_NOT_ELIGIBLE;
    if (res.status < 200 || res.status >= 300) return careFacebookFailure(res.status, res.body);
    const page = parseCareCrmSearchBody(res.body, workspaceId);
    return page ? { ok: true, value: page } : INVALID_RESPONSE;
  }

  /**
   * POST /crm/profile — a full replace of the editable fields (14 keys, auto-falling back to 11 keys on
   * an older server returning `400 invalid_request`), guarded by `expectedUpdatedAt`.
   */
  async saveCrmProfile(
    workspaceId: string,
    input: CustomerCareCrmSaveInput,
  ): Promise<CareFacebookResult<CareCrmSaveOutcome>> {
    if (!isCareFacebookChoiceId(workspaceId) || !isCareFacebookChoiceId(input.leadId)) return INVALID_REQUEST;
    const { leadId } = input;
    const postProfile = (profile: CustomerCareCrmProfileInput) => this.request('crm-profile', '/crm/profile', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId,
        leadId,
        expectedUpdatedAt: input.expectedUpdatedAt,
        profile,
      }),
    });
    let result = await postProfile(editableProfile14(input.profile));
    if (!result.ok && result.error === 'rejected' && result.reason === 'invalid_request') {
      result = await postProfile(editableProfile11(input.profile));
    }
    if (!result.ok) return result;
    this.invalidateListCache();
    if (result.status === CONFLICT_STATUS) {
      const current = parseCareCrmConflictBody(result.body, workspaceId, leadId);
      return current ? { ok: true, value: { kind: 'conflict', leadId, profile: current } } : INVALID_RESPONSE;
    }
    // Committed: a row that came back without its phone and messages is still a success.
    const saved = parseCareCrmSaveBody(result.body, workspaceId, leadId);
    return saved ? { ok: true, value: { kind: 'saved', leadId, profile: saved } } : INVALID_RESPONSE;
  }

  /** POST /crm/team — save Saler roster & auto-routing defaults (`409 team_conflict` handled gracefully). */
  async saveTeam(
    workspaceId: string,
    input: CustomerCareCrmTeamSaveInput,
  ): Promise<CareFacebookResult<CareCrmTeamSaveOutcome>> {
    if (!isCareFacebookChoiceId(workspaceId)) return INVALID_REQUEST;
    const result = await this.request('crm-team', '/crm/team', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId,
        expectedRevision: input.expectedRevision,
        salers: input.salers,
        routing: input.routing,
      }),
    });
    if (!result.ok) return result;
    this.invalidateListCache();
    if (result.status === CONFLICT_STATUS) {
      const conflict = parseCareCrmTeamConflictBody(result.body, workspaceId);
      return conflict ? { ok: true, value: { kind: 'conflict', ...conflict } } : INVALID_RESPONSE;
    }
    const saved = parseCareCrmTeamSaveBody(result.body, workspaceId);
    return saved ? { ok: true, value: { kind: 'saved', ...saved } } : INVALID_RESPONSE;
  }

  /**
   * POST /crm/bulk-assign — assigns Salers in sequential chunks of `<= 500` items and merges outcomes.
   */
  async bulkAssign(
    workspaceId: string,
    input: CustomerCareCrmBulkAssignInput,
  ): Promise<CareFacebookResult<CareCrmBulkAssignOutcome>> {
    if (!isCareFacebookChoiceId(workspaceId) || input.assignments.length === 0) return INVALID_REQUEST;
    let assignedCount = 0;
    let conflictCount = 0;
    let skippedCount = 0;
    const updated: CustomerCareCrmBulkAssignUpdatedItem[] = [];
    for (let offset = 0; offset < input.assignments.length; offset += CARE_CRM_BULK_ASSIGN_CHUNK) {
      const chunk = input.assignments.slice(offset, offset + CARE_CRM_BULK_ASSIGN_CHUNK);
      const result = await this.request('crm-bulk-assign', '/crm/bulk-assign', {
        method: 'POST',
        body: JSON.stringify({ workspaceId, assignments: chunk }),
      });
      if (!result.ok) return result;
      if (result.status === CONFLICT_STATUS) return INVALID_RESPONSE;
      const parsed = parseCareCrmBulkAssignBody(result.body, workspaceId);
      if (!parsed) return INVALID_RESPONSE;
      assignedCount += parsed.assignedCount;
      conflictCount += parsed.conflictCount;
      skippedCount += parsed.skippedCount;
      updated.push(...parsed.updated);
    }
    this.invalidateListCache();
    return {
      ok: true,
      value: { assignedCount, conflictCount, skippedCount, updated },
    };
  }

  private async postIdentityWithObjectionsFallback(
    label: string,
    basePath: string,
    workspaceId: string,
    body: unknown,
    timeoutMs?: number,
  ): Promise<CrmResponse> {
    const now = Date.now();
    const skipObjections = Boolean(
      this.postObjectionsBackoff
      && this.postObjectionsBackoff.workspaceId === workspaceId
      && this.postObjectionsBackoff.until > now,
    );
    const reqInit: RequestInit = { method: 'POST', body: JSON.stringify(body) };
    const reqOpts: RequestOptions = timeoutMs !== undefined ? { raw: true, timeoutMs } : { raw: true };

    if (skipObjections) {
      return this.request(label, basePath, reqInit, reqOpts);
    }

    const first = await this.request(label, `${basePath}?include=objections`, reqInit, reqOpts);
    if (!first.ok) return first;
    if ((first.status === 400 || first.status === 422) && rejectReasonOf(first.body) === 'invalid_request') {
      const retry = await this.request(label, basePath, reqInit, reqOpts);
      if (retry.ok && retry.status >= 200 && retry.status < 300) {
        this.postObjectionsBackoff = { workspaceId, until: Date.now() + IDENTITY_BACKOFF_MS };
      }
      return retry;
    }
    return first;
  }

  /**
   * POST /crm/identity — Care CRM S3 confirm, correct, reject, ask_consent or withdraw_consent. The caller has
   * already parsed `input`. A 409 `identity_conflict` returns the current identity; nothing was written.
   */
  async identityAction(
    workspaceId: string,
    input: CustomerCareCrmIdentityActionInput,
  ): Promise<CareFacebookResult<CareCrmIdentityOutcome>> {
    if (!isCareFacebookChoiceId(workspaceId) || !isCareFacebookChoiceId(input.leadId)) return INVALID_REQUEST;
    const { leadId } = input;
    const result = await this.postIdentityWithObjectionsFallback(
      'crm-identity',
      '/crm/identity',
      workspaceId,
      careCrmIdentityRequestBody(workspaceId, input),
    );
    if (!result.ok) return result;
    this.invalidateListCache();
    if (result.status >= 200 && result.status < 300) {
      const identity = parseCareCrmIdentityActionBody(result.body, workspaceId, leadId);
      return identity ? { ok: true, value: { kind: 'applied', leadId, identity } } : INVALID_RESPONSE;
    }
    if (result.status === CONFLICT_STATUS && rejectReasonOf(result.body) === 'identity_conflict') {
      const identity = parseCareCrmIdentityConflictBody(result.body, workspaceId, leadId);
      return identity ? { ok: true, value: { kind: 'conflict', leadId, identity } } : INVALID_RESPONSE;
    }
    return careCrmIdentityFailure(result.status, result.body);
  }

  /**
   * POST /crm/identity/refresh — one identity run now. The server runs the model synchronously (about 30 s at
   * most), so this waits up to 45 s. A 429 `refresh_too_soon` carries when the next run may start.
   */
  async refreshIdentity(workspaceId: string, leadId: string): Promise<CareFacebookResult<CareCrmRefreshOutcome>> {
    if (!isCareFacebookChoiceId(workspaceId) || !isCareFacebookChoiceId(leadId)) return INVALID_REQUEST;
    const result = await this.postIdentityWithObjectionsFallback(
      'crm-identity-refresh',
      '/crm/identity/refresh',
      workspaceId,
      { workspaceId, leadId },
      Math.max(this.timeoutMs, CARE_CRM_IDENTITY_REFRESH_TIMEOUT_MS),
    );
    if (!result.ok) return result;
    this.invalidateListCache();
    if (result.status >= 200 && result.status < 300) {
      const refreshed = parseCareCrmIdentityRefreshBody(result.body, workspaceId, leadId);
      return refreshed ? { ok: true, value: { kind: 'refreshed', leadId, ...refreshed } } : INVALID_RESPONSE;
    }
    if (result.status === RATE_LIMIT_STATUS && rejectReasonOf(result.body) === 'refresh_too_soon') {
      const retryAfterSec = parseCareCrmRefreshTooSoonBody(result.body);
      return retryAfterSec === null ? INVALID_RESPONSE : { ok: true, value: { kind: 'too_soon', leadId, retryAfterSec } };
    }
    return careCrmIdentityFailure(result.status, result.body);
  }

  /**
   * One authed request. The token is attached here and nowhere else. A 2xx or a 409 hands back the parsed
   * body for the caller's allowlist; any other status is reduced to a bounded failure, unless `raw`.
   */
  private async request(label: string, path: string, init: RequestInit = {}, options: RequestOptions = {}): Promise<CrmResponse> {
    if (!this.baseUrl) return { ok: false, error: 'not_configured' };
    const token = await this.auth.getAccessToken().catch(() => null);
    if (!token) return { ok: false, error: 'auth' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${CARE_FACEBOOK_ROOT}${path}`, {
        ...init,
        redirect: 'error',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      let body: unknown = null;
      let readable = true;
      try {
        body = await response.json();
      } catch {
        readable = false;
      }
      if (!response.ok) logFailure(label, response.status);
      const retryAfterSec = response.status === RATE_LIMIT_STATUS
        ? (parseRetryAfterSeconds(response.headers?.get?.('retry-after')) ?? undefined)
        : undefined;
      if (options.raw) {
        if (response.ok) return readable ? { ok: true, status: response.status, body } : INVALID_RESPONSE;
        return {
          ok: true,
          status: response.status,
          body: readable ? body : null,
          ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
        };
      }
      // Read by status, so a 429 without `reason: "rate_limited"` is still the rate limit.
      if (response.status === RATE_LIMIT_STATUS) {
        return retryAfterSec !== undefined ? { ...RATE_LIMITED, retryAfterSec } : RATE_LIMITED;
      }
      // A chosen owner who left is a field to fix, not lost access (a viewer's 403 stays `forbidden`).
      if (response.status === FORBIDDEN_STATUS && rejectReasonOf(body) === 'owner_not_eligible') return OWNER_NOT_ELIGIBLE;
      // Failures are read by status and `reason`; the server's English `error` text is never used.
      if (!response.ok && response.status !== CONFLICT_STATUS) return careFacebookFailure(response.status, body);
      return readable ? { ok: true, status: response.status, body } : INVALID_RESPONSE;
    } catch {
      logFailure(label);
      return { ok: false, error: 'unavailable' };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Route label + status only — never the token, the workspace, the body or the server's message. */
function logFailure(label: string, status?: number): void {
  try {
    console.warn(`[CareCrmClient] ${label}: ${status === undefined ? 'unavailable' : `status ${status}`}`);
  } catch {
    // Diagnostics must never turn a fail-closed response into a main crash.
  }
}
