/**
 * Main-process Read-Only SEO & GEO service.
 * Derives workspace + role strictly from live authority (`resolveAuthority`), never renderer input.
 */
import type { CustomerCareAuthority, CustomerCareAuthorityLookup, CustomerCareRole } from '../../shared/customer-care-types';
import {
  SEO_DATE_PRESETS,
  type MarketingSeoGeoAuditResult,
  type MarketingSeoGeoConfigInput,
  type MarketingSeoGeoDisconnectResult,
  type MarketingSeoGeoFailure,
  type MarketingSeoGeoOAuthEvent,
  type MarketingSeoGeoOverviewInput,
  type MarketingSeoGeoOverviewResult,
  type MarketingSeoGeoStatusResult,
  type SeoDatePreset,
} from '../../shared/marketing-seo-geo-types';
import { OAUTH_CODE_PATTERN, OAUTH_STATE_PATTERN } from './native-marketing-client';
import type { MarketingSeoGeoClient, MarketingSeoGeoClientResult } from './marketing-seo-geo-client';

const READ_ROLES: readonly CustomerCareRole[] = ['owner', 'manager', 'editor'];
const MANAGE_ROLES: readonly CustomerCareRole[] = ['owner', 'manager'];
const GA4_ID_PATTERN = /^[0-9]{5,20}$/;

export interface MarketingSeoGeoBeginConnectResult {
  ok: true;
  workspaceId: string;
  identityId: string;
  state: string;
  expiresAt: string;
  authorizeUrl: string;
}

export interface MarketingSeoGeoServiceOptions {
  client: Pick<
    MarketingSeoGeoClient,
    'getStatus' | 'startGoogleConnect' | 'completeGoogleCallback' | 'updateConfig' | 'disconnect' | 'getOverview' | 'auditUrl'
  >;
  resolveAuthority: () => Promise<CustomerCareAuthorityLookup>;
  currentIdentityId: () => string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

const GSC_DOMAIN_PROP_PATTERN = /^sc-domain:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function isValidGscSiteUrlInput(raw: string): boolean {
  if (raw.length < 5 || raw.length > 240) return false;
  if (GSC_DOMAIN_PROP_PATTERN.test(raw)) return true;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function parseConfigInput(raw: unknown): MarketingSeoGeoConfigInput | null {
  if (!isPlainRecord(raw)) return null;
  const allowed = new Set(['selectedGscSiteUrl', 'selectedGa4PropertyId']);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) return null;
  }
  const out: MarketingSeoGeoConfigInput = {};
  if ('selectedGscSiteUrl' in raw) {
    if (raw.selectedGscSiteUrl === null || raw.selectedGscSiteUrl === '') {
      out.selectedGscSiteUrl = null;
    } else if (typeof raw.selectedGscSiteUrl === 'string' && isValidGscSiteUrlInput(raw.selectedGscSiteUrl.trim())) {
      out.selectedGscSiteUrl = raw.selectedGscSiteUrl.trim();
    } else {
      return null;
    }
  }
  if ('selectedGa4PropertyId' in raw) {
    if (raw.selectedGa4PropertyId === null || raw.selectedGa4PropertyId === '') {
      out.selectedGa4PropertyId = null;
    } else if (typeof raw.selectedGa4PropertyId === 'string' && GA4_ID_PATTERN.test(raw.selectedGa4PropertyId.trim())) {
      out.selectedGa4PropertyId = raw.selectedGa4PropertyId.trim();
    } else {
      return null;
    }
  }
  return out;
}

function parseOverviewInput(raw: unknown): MarketingSeoGeoOverviewInput | null {
  if (raw === undefined || raw === null) return {};
  if (!isPlainRecord(raw)) return null;
  const allowed = new Set(['datePreset', 'refresh']);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) return null;
  }
  const out: MarketingSeoGeoOverviewInput = {};
  if (raw.datePreset !== undefined) {
    if (typeof raw.datePreset !== 'string' || !(SEO_DATE_PRESETS as readonly string[]).includes(raw.datePreset)) {
      return null;
    }
    out.datePreset = raw.datePreset as SeoDatePreset;
  }
  if (raw.refresh !== undefined) {
    if (typeof raw.refresh !== 'boolean') return null;
    out.refresh = raw.refresh;
  }
  return out;
}

function parseAuditInput(raw: unknown): string | null {
  if (!isPlainRecord(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 1 || typeof raw.url !== 'string') return null;
  const trimmed = raw.url.trim();
  if (trimmed.length < 10 || trimmed.length > 500) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export class MarketingSeoGeoService {
  constructor(private readonly options: MarketingSeoGeoServiceOptions) {}

  private async gate(roles: readonly CustomerCareRole[]): Promise<{ ok: true; authority: CustomerCareAuthority } | MarketingSeoGeoFailure> {
    let identityId: string | null;
    try {
      identityId = this.options.currentIdentityId();
    } catch {
      return { ok: false, error: 'auth' };
    }
    if (!identityId) return { ok: false, error: 'auth' };

    let lookup: CustomerCareAuthorityLookup;
    try {
      lookup = await this.options.resolveAuthority();
    } catch {
      return { ok: false, error: 'unavailable' };
    }
    if (!lookup) return { ok: false, error: 'forbidden' };
    if (lookup === 'unavailable') return { ok: false, error: 'unavailable' };
    if (lookup.identityId !== identityId) return { ok: false, error: 'access_changed' };
    if (!roles.includes(lookup.role)) return { ok: false, error: 'forbidden' };
    return { ok: true, authority: lookup };
  }

  private async runCall<T>(
    authority: CustomerCareAuthority,
    call: () => Promise<MarketingSeoGeoClientResult<T>>,
  ): Promise<MarketingSeoGeoClientResult<T>> {
    const res = await call();
    let after: CustomerCareAuthorityLookup;
    try {
      after = await this.options.resolveAuthority();
    } catch {
      return { ok: false, error: 'access_changed' };
    }
    if (!after || after === 'unavailable' || after.workspaceId !== authority.workspaceId || after.identityId !== authority.identityId) {
      return { ok: false, error: 'access_changed' };
    }
    return res;
  }

  async getStatus(): Promise<MarketingSeoGeoStatusResult> {
    const g = await this.gate(READ_ROLES);
    if (!g.ok) return g;
    const res = await this.runCall(g.authority, () => this.options.client.getStatus(g.authority.workspaceId));
    return res.ok ? { ok: true, status: res.value } : res;
  }

  async beginGoogleConnect(): Promise<MarketingSeoGeoBeginConnectResult | MarketingSeoGeoFailure> {
    const g = await this.gate(MANAGE_ROLES);
    if (!g.ok) return g;
    const res = await this.runCall(g.authority, () => this.options.client.startGoogleConnect(g.authority.workspaceId));
    if (!res.ok) return res;
    return {
      ok: true,
      workspaceId: g.authority.workspaceId,
      identityId: g.authority.identityId,
      state: res.value.state,
      expiresAt: res.value.expiresAt,
      authorizeUrl: res.value.authorizeUrl,
    };
  }

  async completeGoogleConnect(
    state: string,
    code: string,
    pending: { workspaceId: string; identityId: string },
  ): Promise<MarketingSeoGeoOAuthEvent> {
    if (typeof state !== 'string' || !OAUTH_STATE_PATTERN.test(state) || typeof code !== 'string' || !OAUTH_CODE_PATTERN.test(code)) {
      return { ok: false, error: 'invalid_input' };
    }
    const g = await this.gate(MANAGE_ROLES);
    if (!g.ok) return g;
    if (g.authority.workspaceId !== pending.workspaceId || g.authority.identityId !== pending.identityId) {
      return { ok: false, error: 'access_changed' };
    }
    // Do not mask a completed OAuth state-consuming callback behind a transient post-call authority outage.
    const res = await this.options.client.completeGoogleCallback(g.authority.workspaceId, state, code);
    return res.ok ? { ok: true, status: res.value } : res;
  }

  async updateConfig(input: unknown): Promise<MarketingSeoGeoStatusResult> {
    const parsed = parseConfigInput(input);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(MANAGE_ROLES);
    if (!g.ok) return g;
    const res = await this.options.client.updateConfig(g.authority.workspaceId, parsed);
    return res.ok ? { ok: true, status: res.value } : res;
  }

  async disconnect(): Promise<MarketingSeoGeoDisconnectResult> {
    const g = await this.gate(MANAGE_ROLES);
    if (!g.ok) return g;
    const res = await this.options.client.disconnect(g.authority.workspaceId);
    return res.ok ? { ok: true } : res;
  }

  async getOverview(input?: unknown): Promise<MarketingSeoGeoOverviewResult> {
    const parsed = parseOverviewInput(input);
    if (!parsed) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(READ_ROLES);
    if (!g.ok) return g;
    const res = await this.runCall(g.authority, () => this.options.client.getOverview(g.authority.workspaceId, parsed));
    return res.ok ? { ok: true, overview: res.value } : res;
  }

  async auditUrl(input: unknown): Promise<MarketingSeoGeoAuditResult> {
    const url = parseAuditInput(input);
    if (!url) return { ok: false, error: 'invalid_input' };
    const g = await this.gate(READ_ROLES);
    if (!g.ok) return g;
    const res = await this.runCall(g.authority, () => this.options.client.auditUrl(g.authority.workspaceId, url));
    return res.ok ? { ok: true, audit: res.value } : res;
  }
}
