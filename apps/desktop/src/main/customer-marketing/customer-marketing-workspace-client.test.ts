import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  CustomerMarketingWorkspaceClient,
} from './customer-marketing-workspace-client';
import type {
  CustomerMarketingAnalyticsReport,
  CustomerMarketingAnalyticsWindow,
  CustomerMarketingResourceAuditKind,
  CustomerOnboardingProfile,
} from '../../shared/customer-marketing-types';

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_WORKSPACE_ID = '99999999-9999-4999-8999-999999999999';
const MEMBER_ID = '22222222-2222-4222-8222-222222222222';
const INVITATION_ID = '33333333-3333-4333-8333-333333333333';
const WORKFLOW_ID = '66666666-6666-4666-8666-666666666666';
const AUDIT_RESOURCE_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_RESOURCE_ID = '88888888-8888-4888-8888-888888888888';
const AUDIT_RECEIPT_ID = '77777777-7777-4777-8777-777777777777';
const AUDIT_RECEIPT_ID_B = '7a7a7a7a-7b7b-4c7c-8d7d-7e7e7e7e7e7e';
const INVITATION_TOKEN = 'InviteToken_0123456789-abcdef';
const INVITATION_IDEMPOTENCY_KEY = 'A'.repeat(32);
const ANALYTICS_FROM = '2026-07-01T00:00:00.000Z';
const ANALYTICS_TO = '2026-07-31T23:59:59.999Z';
const LEGACY_MANIFEST_BYTES = Buffer.from('{"schema":"izzi-auto-post-migration","version":1}', 'utf8');
const LEGACY_MANIFEST_DIGEST = createHash('sha256').update(LEGACY_MANIFEST_BYTES).digest('hex');
const LEGACY_RECEIPT_ID = '55555555-5555-4555-8555-555555555555';
const FORBIDDEN_CAPABILITY_FIELDS = [
  'internalAction',
  'internalId',
  'systemPrompt',
  'toolName',
  'debugConfig',
  'secret',
  'credential',
  'monitoring',
  'runtimePath',
  'providerConfig',
  'modelConfig',
] as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function envelope() {
  return {
    workspace: {
      id: WORKSPACE_ID,
      name: 'IzziAPI Marketing',
      plan: 'pro',
    },
    membership: {
      role: 'manager',
      status: 'active',
    },
    quota: {
      credits_limit: '80',
      credits_used: 12.5,
    },
  };
}

function capability(overrides: Record<string, unknown> = {}) {
  return {
    id: 'content-studio',
    name: 'Content Studio',
    description: 'Create on-brand campaign content.',
    category: 'content',
    role: 'Content Agent',
    source: 'core',
    automationModes: ['copilot', 'semi_autonomous'],
    requiredIntegrations: ['website'],
    minimumPlan: 'free',
    permission: 'edit',
    stability: 'stable',
    creditEstimate: {
      minimum: 1,
      maximum: 3,
      unit: 'credits_per_run',
    },
    inputs: ['brief', 'brand_profile'],
    outputs: ['draft'],
    ...overrides,
  };
}

function capabilityEnvelope(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: WORKSPACE_ID,
    revision: 1,
    capabilities: [capability()],
    ...overrides,
  };
}

function member(overrides: Record<string, unknown> = {}) {
  return {
    userId: MEMBER_ID,
    email: 'member@example.com',
    role: 'editor',
    status: 'active',
    joinedAt: '2026-07-20T00:00:00.000Z',
    updatedAt: '2026-07-20T00:00:00.000Z',
    ...overrides,
  };
}

function onboardingProfile(overrides: Partial<CustomerOnboardingProfile> = {}): CustomerOnboardingProfile {
  return {
    business: {
      name: 'IzziAPI',
      industry: 'AI APIs',
      website: 'https://izziapi.com',
      offer: 'Unified AI API gateway',
      region: 'Vietnam',
    },
    brand: {
      logoUrl: '',
      primaryColor: '#18c7b5',
      accentColor: '#f0b35b',
      font: 'Inter',
      tone: 'Clear and practical',
      guidelines: 'Use evidence-backed claims.',
      wordsToUse: ['practical'],
      wordsToAvoid: ['guaranteed'],
    },
    audience: {
      segments: 'Developers and AI teams',
      needs: 'Reliable model access',
      painPoints: 'Fragmented providers',
      behaviors: 'Compares APIs before integrating',
      market: 'Vietnam and international',
    },
    objectives: ['leads', 'revenue'],
    channels: ['seo', 'x'],
    resources: ['https://izziapi.com/docs'],
    automationMode: 'guardrailed_autonomous',
    completedSteps: [1, 2, 3, 4, 5, 6, 7],
    completed: true,
    updatedAt: '2026-07-22T00:00:00.000Z',
    ...overrides,
  };
}

function profileEnvelope(overrides: Record<string, unknown> = {}) {
  const profile = onboardingProfile();
  return {
    workspaceId: WORKSPACE_ID,
    profile: {
      ...profile,
      automationMode: 'guarded_autonomous',
      revision: 4,
      ...overrides,
    },
  };
}

function campaignResource(overrides: Record<string, unknown> = {}) {
  return {
    id: '44444444-4444-4444-8444-444444444444',
    workspaceId: WORKSPACE_ID,
    kind: 'campaign',
    status: 'draft',
    revision: 0,
    title: 'Autumn launch',
    metadata: { locale: 'vi', featured: true, score: 1, note: null },
    createdAt: '2026-07-22T01:00:00.000Z',
    updatedAt: '2026-07-22T01:00:00.000Z',
    description: null,
    objective: 'Generate qualified leads',
    startsAt: '2026-08-01T00:00:00.000Z',
    endsAt: null,
    ...overrides,
  };
}

function analyticsReport(overrides: Record<string, unknown> = {}): CustomerMarketingAnalyticsReport {
  return {
    source: 'marketing_resources',
    generatedAt: '2026-08-01T00:00:00.000Z',
    window: {
      from: ANALYTICS_FROM,
      to: ANALYTICS_TO,
      timeZone: 'UTC',
      activityBasis: 'resource_updated_at',
      scheduleBasis: 'content_scheduled_at',
    },
    inventory: { total: 6, campaigns: 1, content: 3, assets: 1, knowledge: 1 },
    activity: {
      updatedInWindow: 5,
      byKind: { campaign: 1, content: 3, asset: 0, knowledge: 1 },
      byStatus: { draft: 2, inReview: 1, approved: 2, rejected: 0, archived: 0 },
    },
    schedule: {
      contentScheduledInWindow: 2,
      byChannel: [{ channel: 'youtube', count: 2 }],
      byStatus: { draft: 0, inReview: 1, approved: 1, rejected: 0, archived: 0 },
    },
    attribution: {
      model: 'direct_campaign_id',
      basis: 'content_updated_at',
      contentConsidered: 3,
      attributedContent: 1,
      unattributedContent: 1,
      unresolvedCampaignLinks: 1,
      campaigns: [{
        campaignId: '55555555-5555-4555-8555-555555555555',
        title: 'Tutorial launch',
        contentCount: 1,
        scheduledContentCount: 1,
      }],
    },
    dataAvailability: {
      performanceMetrics: {
        status: 'unavailable',
        reason: 'No verified external performance source is connected to this workspace report.',
        omittedMetrics: ['impressions', 'reach', 'clicks', 'conversions', 'revenue'],
      },
    },
    ...overrides,
  };
}

function campaignCreateInput() {
  return {
    kind: 'campaign' as const,
    title: 'Autumn launch',
    metadata: { locale: 'vi' },
    description: null,
    objective: 'Generate qualified leads',
    startsAt: '2026-08-01T00:00:00.000Z',
    endsAt: null,
  };
}

function workflowRun(overrides: Record<string, unknown> = {}) {
  return {
    id: WORKFLOW_ID,
    workspaceId: WORKSPACE_ID,
    workflowKey: 'seven_day_content_v1',
    status: 'awaiting_customer_approval',
    revision: 4,
    objective: 'Teach developers to use IzziAPI safely',
    channels: ['website', 'x'],
    startsOn: '2026-08-12',
    planSnapshot: 'starter',
    currentStep: 4,
    steps: [
      { ordinal: 1, stepKey: 'brief', capabilityId: 'ai-marketing-director', status: 'completed', startedAt: '2026-08-11T00:00:00.000Z', completedAt: '2026-08-11T00:01:00.000Z' },
      { ordinal: 2, stepKey: 'strategy', capabilityId: 'strategy-planning', status: 'completed', startedAt: '2026-08-11T00:01:00.000Z', completedAt: '2026-08-11T00:02:00.000Z' },
      { ordinal: 3, stepKey: 'content_drafts', capabilityId: 'content-studio', status: 'completed', startedAt: '2026-08-11T00:02:00.000Z', completedAt: '2026-08-11T00:03:00.000Z' },
      { ordinal: 4, stepKey: 'brand_guardian', capabilityId: 'brand-guardian', status: 'completed', startedAt: '2026-08-11T00:03:00.000Z', completedAt: '2026-08-11T00:04:00.000Z' },
      { ordinal: 5, stepKey: 'customer_approval', capabilityId: 'approval-center', status: 'awaiting_approval', startedAt: '2026-08-11T00:04:00.000Z', completedAt: null },
    ],
    artifacts: [],
    approval: { status: 'pending', requestedAt: '2026-08-11T00:04:00.000Z', decidedAt: null },
    createdAt: '2026-08-11T00:00:00.000Z',
    updatedAt: '2026-08-11T00:04:00.000Z',
    ...overrides,
  };
}

function auditDetail(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'campaign',
    reviewAction: 'approve',
    fromStatus: 'in_review',
    toStatus: 'approved',
    fromRevision: 1,
    toRevision: 2,
    ...overrides,
  };
}

function legacyImportReceipt(overrides: Record<string, unknown> = {}) {
  const receipt = {
    receiptId: LEGACY_RECEIPT_ID,
    workspaceId: WORKSPACE_ID,
    manifestDigest: LEGACY_MANIFEST_DIGEST,
    status: 'applied',
    duplicate: false,
    schemaVersion: 'izzi-auto-post-migration.v1',
    mapperVersion: 'nm-010c.2',
    counts: {
      campaigns: 1,
      content: 2,
      accountReconnectTasks: 3,
      mediaReuploadTasks: 1,
      scheduleReconnectTasks: 1,
      recordReviewTasks: 4,
    },
    occurredAt: '2026-08-24T04:00:00.000Z',
    ...overrides,
  };
  const receiptDigest = createHash('sha256').update([
    'native-marketing-legacy-import-receipt:v1',
    receipt.workspaceId,
    receipt.manifestDigest,
    receipt.status,
    receipt.schemaVersion,
    receipt.mapperVersion,
    receipt.counts.campaigns,
    receipt.counts.content,
    receipt.counts.accountReconnectTasks,
    receipt.counts.mediaReuploadTasks,
    receipt.counts.scheduleReconnectTasks,
    receipt.counts.recordReviewTasks,
    receipt.occurredAt,
  ].join('|')).digest('hex');
  return { ...receipt, receiptDigest };
}

function auditRow(overrides: Record<string, unknown> = {}) {
  return {
    id: AUDIT_RECEIPT_ID,
    workspace_id: WORKSPACE_ID,
    resource_id: AUDIT_RESOURCE_ID,
    post_id: null,
    action: 'resource.review.approved',
    detail: auditDetail(),
    receipt_hash: 'a'.repeat(64),
    occurred_at: '2026-08-20T02:00:00.000Z',
    ...overrides,
  };
}

function auditEnvelope(overrides: Record<string, unknown> = {}) {
  return {
    success: true,
    workspaceId: WORKSPACE_ID,
    resourceId: AUDIT_RESOURCE_ID,
    receipts: [auditRow()],
    ...overrides,
  };
}

describe('CustomerMarketingWorkspaceClient', () => {
  it('keeps request failures fail-closed when the packaged diagnostic stream is unavailable', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {
      const error = new Error('broken pipe') as NodeJS.ErrnoException;
      error.code = 'EPIPE';
      throw error;
    });
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        baseUrl: 'https://api.example.test',
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 404)),
      },
    );

    await expect(client.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null });
    expect(client.getBridgeHealth()).toBe('route_missing');
    expect(warning).toHaveBeenCalledTimes(1);
    warning.mockRestore();
  });

  it('reports why the runtime bridge cannot reach an authoritative workspace', async () => {
    const disabled = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: false, fetchImpl: vi.fn<typeof fetch>() },
    );
    expect(disabled.getBridgeHealth()).toBe('disabled');

    const authRequired = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => null) },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl: vi.fn<typeof fetch>() },
    );
    await authRequired.getCurrent();
    expect(authRequired.getBridgeHealth()).toBe('auth_required');

    const routeMissing = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        baseUrl: 'https://api.example.test',
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 404)),
      },
    );
    await routeMissing.getCurrent();
    expect(routeMissing.getBridgeHealth()).toBe('route_missing');

    const tunnelUnavailable = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        baseUrl: 'https://api.example.test',
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('error code: 1033', { status: 530 })),
      },
    );
    await tunnelUnavailable.getCurrent();
    expect(tunnelUnavailable.getBridgeHealth()).toBe('tunnel_unavailable');

    const reachableButForbidden = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        baseUrl: 'https://api.example.test',
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 403)),
      },
    );
    await reachableButForbidden.getCurrent();
    expect(reachableButForbidden.getBridgeHealth()).toBe('connected');
  });

  it('reports the backend unreachable, not a sign-in requirement, when the token refresh failed transiently', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => null), isSessionRefreshUnavailable: () => true },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null, transient: true });

    expect(client.getBridgeHealth()).toBe('backend_unavailable');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('still requires sign-in when there is no token and the refresh was not transiently unavailable', async () => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => null), isSessionRefreshUnavailable: () => false },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl: vi.fn<typeof fetch>() },
    );

    await expect(client.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null });

    expect(client.getBridgeHealth()).toBe('auth_required');
  });

  it.each([
    ['a timeout or network error', () => Promise.reject(new DOMException('aborted', 'AbortError'))],
    ['a 500 response', () => Promise.resolve(jsonResponse({}, 500))],
    ['a 502 HTML error page', () => Promise.resolve(new Response('<!DOCTYPE html>', { status: 502 }))],
    ['a Cloudflare tunnel 530', () => Promise.resolve(new Response('error code: 1033', { status: 530 }))],
  ])('marks the workspace lookup as transient after %s', async (_label, respond) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl: vi.fn<typeof fetch>(respond) },
    );

    await expect(client.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null, transient: true });
    warning.mockRestore();
  });

  it.each([401, 403, 404])('does not mark a %s workspace lookup as transient', async (status) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        baseUrl: 'https://api.example.test',
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, status)),
      },
    );

    await expect(client.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null });
    warning.mockRestore();
  });

  it.each([
    ['a 408 request timeout', () => Promise.resolve(jsonResponse({}, 408))],
    ['a 429 rate limit', () => Promise.resolve(jsonResponse({ error: { code: 'rate_limited' } }, 429))],
    ['an HTML 401 page from a proxy', () => Promise.resolve(new Response('<!DOCTYPE html>', { status: 401 }))],
    ['an HTML 403 page from a proxy', () => Promise.resolve(new Response('<html>Access denied</html>', { status: 403 }))],
    ['an empty 400 response', () => Promise.resolve(new Response('', { status: 400 }))],
    ['a 200 with an HTML body', () => Promise.resolve(new Response('<html>captive portal</html>', { status: 200 }))],
  ])('reports the backend unavailable, not a sign-in requirement, after %s', async (_label, respond) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl: vi.fn<typeof fetch>(respond) },
    );

    await expect(client.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null, transient: true });

    expect(client.getBridgeHealth()).toBe('backend_unavailable');
    warning.mockRestore();
  });

  it('keeps a JSON quota response as an answer from the backend, not an outage', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        baseUrl: 'https://api.example.test',
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: { code: 'quota_exceeded' } }, 429)),
      },
    );

    await expect(client.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null });

    expect(client.getBridgeHealth()).toBe('connected');
    warning.mockRestore();
  });

  it.each([
    [401, 'auth_required'],
    [403, 'connected'],
    [404, 'route_missing'],
  ] as const)('keeps a JSON %s as a real answer with bridge health %s', async (status, health) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        baseUrl: 'https://api.example.test',
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: { code: 'denied' } }, status)),
      },
    );

    await expect(client.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null });

    expect(client.getBridgeHealth()).toBe(health);
    warning.mockRestore();
  });

  it('accepts only reviewed HTTPS origins from runtime configuration', async () => {
    const auth = { getAccessToken: vi.fn(async () => 'test-token') };

    // Default origin: the reviewed production gateway, so a request is issued.
    const defaultFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ workspaces: [] }));
    const defaultOrigin = new CustomerMarketingWorkspaceClient(auth, {
      env: {},
      fetchImpl: defaultFetch,
    });
    await defaultOrigin.getCurrent();
    expect(defaultOrigin.getBridgeHealth()).toBe('connected');
    expect(defaultFetch).toHaveBeenCalledWith(
      'https://api.izziapi.com/api/marketing/workspaces',
      expect.any(Object),
    );

    // An origin outside the reviewed set fails closed and never reaches the network.
    const rejectedFetch = vi.fn<typeof fetch>();
    const rejected = new CustomerMarketingWorkspaceClient(auth, {
      env: { STARIZZI_CUSTOMER_MARKETING_API_URL: 'https://marketing.not-reviewed.test' },
      fetchImpl: rejectedFetch,
    });
    await expect(rejected.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null });
    expect(rejected.getBridgeHealth()).toBe('configuration_required');
    expect(rejectedFetch).not.toHaveBeenCalled();

    // A plaintext variant of a reviewed host is still not reviewed.
    const insecureFetch = vi.fn<typeof fetch>();
    const insecure = new CustomerMarketingWorkspaceClient(auth, {
      env: { STARIZZI_CUSTOMER_MARKETING_API_URL: 'http://api.izziapi.com' },
      fetchImpl: insecureFetch,
    });
    await expect(insecure.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null });
    expect(insecure.getBridgeHealth()).toBe('configuration_required');
    expect(insecureFetch).not.toHaveBeenCalled();

    // The reviewed staging origin keeps working.
    const acceptedFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ workspaces: [] }));
    const accepted = new CustomerMarketingWorkspaceClient(auth, {
      env: {
        STARIZZI_CUSTOMER_MARKETING_API_ENABLED: 'true',
        STARIZZI_CUSTOMER_MARKETING_API_URL: 'https://marketing-staging.izziapi.com',
      },
      fetchImpl: acceptedFetch,
    });
    await accepted.getCurrent();
    expect(accepted.getBridgeHealth()).toBe('connected');
    expect(acceptedFetch).toHaveBeenCalledWith(
      'https://marketing-staging.izziapi.com/api/marketing/workspaces',
      expect.any(Object),
    );
  });

  it('treats the kill switch as the only way to disable the bridge from the environment', async () => {
    const auth = { getAccessToken: vi.fn(async () => 'test-token') };

    const killedFetch = vi.fn<typeof fetch>();
    const killed = new CustomerMarketingWorkspaceClient(auth, {
      env: { STARIZZI_CUSTOMER_MARKETING_API_ENABLED: 'false' },
      fetchImpl: killedFetch,
    });
    await expect(killed.getCurrent()).resolves.toEqual({ status: 'local', workspace: null });
    expect(killed.getBridgeHealth()).toBe('disabled');
    expect(killedFetch).not.toHaveBeenCalled();

    const liveFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ workspaces: [] }));
    const live = new CustomerMarketingWorkspaceClient(auth, { env: {}, fetchImpl: liveFetch });
    await live.getCurrent();
    expect(live.getBridgeHealth()).toBe('connected');
    expect(liveFetch).toHaveBeenCalledTimes(1);
  });

  it('does not make backend calls unless the customer API is enabled', async () => {
    const auth = { getAccessToken: vi.fn(async () => 'test-token') };
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new CustomerMarketingWorkspaceClient(auth, { enabled: false, fetchImpl });

    await expect(client.getCurrent()).resolves.toEqual({ status: 'local', workspace: null });
    await expect(client.getCapabilities(WORKSPACE_ID)).resolves.toEqual({
      status: 'local',
      revision: null,
      capabilities: [],
    });
    await expect(client.reserveQuota({
      workspaceId: WORKSPACE_ID,
      capabilityId: 'ai-marketing-director',
      metric: 'credits',
      units: 1,
      idempotencyKey: 'director:run-1234',
    })).resolves.toEqual({ status: 'local', quota: null });
    await expect(client.listMembers(WORKSPACE_ID)).resolves.toEqual({ status: 'local', members: [] });
    await expect(client.updateMemberRole({
      workspaceId: WORKSPACE_ID,
      memberUserId: MEMBER_ID,
      role: 'reviewer',
    })).resolves.toEqual({ status: 'local', member: null });
    await expect(client.createInvitation({
      workspaceId: WORKSPACE_ID,
      email: 'new@example.com',
      role: 'viewer',
      idempotencyKey: INVITATION_IDEMPOTENCY_KEY,
    })).resolves.toEqual({ status: 'local', invitation: null, inviteToken: null });
    await expect(client.acceptInvitation(INVITATION_TOKEN)).resolves.toEqual({
      status: 'local',
      workspaceId: null,
      role: null,
    });

    await expect(client.getProfile(WORKSPACE_ID)).resolves.toEqual({ status: 'local', profile: null });
    await expect(client.updateProfile({
      workspaceId: WORKSPACE_ID,
      expectedRevision: 0,
      profile: onboardingProfile(),
    })).resolves.toEqual({ status: 'local', profile: null });
    expect(auth.getAccessToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('lists the authenticated user workspaces and normalizes numeric quota values', async () => {
    const auth = { getAccessToken: vi.fn(async () => 'test-token') };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ workspaces: [envelope()] }));
    const client = new CustomerMarketingWorkspaceClient(auth, {
      enabled: true,
      baseUrl: 'https://api.example.test/',
      fetchImpl,
    });

    await expect(client.getCurrent(WORKSPACE_ID)).resolves.toEqual({
      status: 'synced',
      workspace: {
        id: WORKSPACE_ID,
        name: 'IzziAPI Marketing',
        role: 'manager',
        plan: 'pro',
        quota: { creditsLimit: 80, creditsUsed: 12.5 },
      },
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.example.test/api/marketing/workspaces',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
      }),
    );
  });

  it('fails closed when a persisted workspace is absent instead of selecting another tenant', async () => {
    const otherWorkspace = envelope();
    otherWorkspace.workspace.id = OTHER_WORKSPACE_ID;
    otherWorkspace.workspace.name = 'Other Marketing Workspace';
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ workspaces: [otherWorkspace] }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        baseUrl: 'https://api.example.test',
        fetchImpl,
      },
    );

    await expect(client.getCurrent(WORKSPACE_ID)).resolves.toEqual({
      status: 'unavailable',
      workspace: null,
    });
  });

  it('creates one workspace only when the authenticated account has none', async () => {
    const auth = { getAccessToken: vi.fn(async () => 'test-token') };
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ workspaces: [] }))
      .mockResolvedValueOnce(jsonResponse({ workspace: envelope() }));
    const client = new CustomerMarketingWorkspaceClient(auth, {
      enabled: true,
      baseUrl: 'https://api.example.test',
      fetchImpl,
    });

    const result = await client.ensureWorkspace({
      name: 'IzziAPI Marketing',
      operatingMode: 'guarded_autonomous',
    });

    expect(result.status).toBe('synced');
    expect(result.workspace?.id).toBe(WORKSPACE_ID);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenLastCalledWith(
      'https://api.example.test/api/marketing/workspaces',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ name: 'IzziAPI Marketing', operatingMode: 'guarded_autonomous' }),
      }),
    );
  });

  it('parses the numeric authoritative catalog revision and public capability metadata', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(capabilityEnvelope()));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.getCapabilities(WORKSPACE_ID)).resolves.toEqual({
      status: 'synced',
      revision: 1,
      capabilities: [{
        ...capability(),
        status: 'available',
      }],
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/capabilities`,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
      }),
    );
  });

  it.each(['live', 'coming_next'])(
    'accepts the backend release status %s and token metering without exposing them',
    async (releaseStatus) => {
      const body = capabilityEnvelope({
        capabilities: [capability({ status: releaseStatus, metering: 'tokens' })],
      });
      const client = new CustomerMarketingWorkspaceClient(
        { getAccessToken: vi.fn(async () => 'test-token') },
        { enabled: true, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(body)) },
      );

      await expect(client.getCapabilities(WORKSPACE_ID)).resolves.toEqual({
        status: 'synced',
        revision: 1,
        capabilities: [{ ...capability(), status: 'available' }],
      });
    },
  );

  it.each([
    ['unknown release status', capabilityEnvelope({
      capabilities: [capability({ status: 'internal_only', metering: 'tokens' })],
    })],
    ['local install status from the backend', capabilityEnvelope({
      capabilities: [capability({ status: 'installed', metering: 'tokens' })],
    })],
    ['unknown metering', capabilityEnvelope({
      capabilities: [capability({ status: 'live', metering: 'internal_rate' })],
    })],
    ['non-string metering', capabilityEnvelope({
      capabilities: [capability({ status: 'live', metering: { unit: 'tokens' } })],
    })],
  ])('fails closed for an invalid backend release field: %s', async (_case, body) => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(body)) },
    );

    await expect(client.getCapabilities(WORKSPACE_ID)).resolves.toEqual({
      status: 'unavailable',
      revision: null,
      capabilities: [],
    });
  });

  it.each([
    ['wrong workspace', capabilityEnvelope({ workspaceId: OTHER_WORKSPACE_ID })],
    ['string revision', capabilityEnvelope({ revision: '1' })],
    ['zero revision', capabilityEnvelope({ revision: 0 })],
    ['duplicate ids', capabilityEnvelope({ capabilities: [capability(), capability()] })],
    ['unknown category', capabilityEnvelope({ capabilities: [capability({ category: 'internal' })] })],
    ['extension without extensionId', capabilityEnvelope({
      capabilities: [capability({ id: 'extension-capability', source: 'extension' })],
    })],
    ['core with extensionId', capabilityEnvelope({
      capabilities: [capability({ extensionId: 'ext-content-studio' })],
    })],
    ['unknown envelope metadata', capabilityEnvelope({ debugConfig: 'must-not-reach-renderer' })],
    ['unknown credit metadata', capabilityEnvelope({
      capabilities: [capability({
        creditEstimate: {
          minimum: 1,
          maximum: 3,
          unit: 'credits_per_run',
          internalRate: 'must-not-reach-renderer',
        },
      })],
    })],
    ['extension runtime metadata', capabilityEnvelope({
      capabilities: [capability({
        id: 'extension-content-studio',
        source: 'extension',
        extensionId: 'extension-content-studio',
        runtimePath: 'must-not-reach-renderer',
      })],
    })],
    ...FORBIDDEN_CAPABILITY_FIELDS.map((field) => [
      `forbidden capability field ${field}`,
      capabilityEnvelope({ capabilities: [capability({ [field]: 'must-not-reach-renderer' })] }),
    ] as const),
  ])('fails closed for a malformed capability catalog: %s', async (_case, body) => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(body)) },
    );

    await expect(client.getCapabilities(WORKSPACE_ID)).resolves.toEqual({
      status: 'unavailable',
      revision: null,
      capabilities: [],
    });
  });

  it.each([
    [403, 'forbidden'],
    [404, 'not_found'],
    [500, 'unavailable'],
  ] as const)('maps capability HTTP %i to %s without exposing an unverified catalog', async (status, expected) => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, status)) },
    );

    await expect(client.getCapabilities(WORKSPACE_ID)).resolves.toEqual({
      status: expected,
      revision: null,
      capabilities: [],
    });
  });


  it('reads an authoritative profile and maps the backend guardrail enum', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(profileEnvelope()));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.getProfile(WORKSPACE_ID)).resolves.toEqual({
      status: 'synced',
      profile: {
        workspaceId: WORKSPACE_ID,
        revision: 4,
        ...onboardingProfile(),
      },
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/profile`,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
      }),
    );
  });

  it('puts only the profile contract and maps the Desktop guardrail enum', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(profileEnvelope({
      revision: 5,
      updatedAt: '2026-07-22T01:00:00.000Z',
    })));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );
    const profile = onboardingProfile();

    await expect(client.updateProfile({
      workspaceId: WORKSPACE_ID,
      expectedRevision: 4,
      profile,
    })).resolves.toEqual({
      status: 'synced',
      profile: {
        workspaceId: WORKSPACE_ID,
        ...profile,
        revision: 5,
        updatedAt: '2026-07-22T01:00:00.000Z',
      },
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/profile`,
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          expectedRevision: 4,
          business: profile.business,
          brand: profile.brand,
          audience: profile.audience,
          objectives: profile.objectives,
          channels: profile.channels,
          resources: profile.resources,
          automationMode: 'guarded_autonomous',
          completedSteps: profile.completedSteps,
        }),
      }),
    );
  });

  it('maps revision conflicts without returning backend details', async () => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
          error: { code: 'profile_conflict', message: 'private database detail' },
        }, 409)),
      },
    );

    await expect(client.updateProfile({
      workspaceId: WORKSPACE_ID,
      expectedRevision: 4,
      profile: onboardingProfile(),
    })).resolves.toEqual({ status: 'conflict', profile: null });
  });

  it('does not classify an unrelated HTTP 409 as a profile revision conflict', async () => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
          error: { code: 'conflict', message: 'Another conflict type' },
        }, 409)),
      },
    );

    await expect(client.updateProfile({
      workspaceId: WORKSPACE_ID,
      expectedRevision: 4,
      profile: onboardingProfile(),
    })).resolves.toEqual({ status: 'unavailable', profile: null });
  });

  it('fails closed for cross-workspace or malformed profile responses', async () => {
    const crossWorkspaceClient = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
          ...profileEnvelope(),
          workspaceId: OTHER_WORKSPACE_ID,
        })),
      },
    );
    await expect(crossWorkspaceClient.getProfile(WORKSPACE_ID)).resolves.toEqual({
      status: 'unavailable',
      profile: null,
    });

    const malformedClient = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(profileEnvelope({
          completedSteps: [1, 1, 2, 3, 4, 5, 6],
          completed: true,
        }))),
      },
    );
    await expect(malformedClient.getProfile(WORKSPACE_ID)).resolves.toEqual({
      status: 'unavailable',
      profile: null,
    });
  });

  it('rejects incomplete fields, invalid URLs or colors, and invalid string lists', async () => {
    const base = onboardingProfile();
    const malformedProfiles: Record<string, unknown>[] = [
      {
        business: {
          industry: base.business.industry,
          website: base.business.website,
          offer: base.business.offer,
          region: base.business.region,
        },
      },
      {
        business: { ...base.business, website: 'javascript:alert(1)' },
      },
      {
        brand: { ...base.brand, primaryColor: 'cyan' },
      },
      {
        brand: { ...base.brand, wordsToUse: ['practical', 'practical'] },
      },
      {
        resources: [''],
      },
    ];

    for (const overrides of malformedProfiles) {
      const client = new CustomerMarketingWorkspaceClient(
        { getAccessToken: vi.fn(async () => 'test-token') },
        {
          enabled: true,
          fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(profileEnvelope(overrides))),
        },
      );
      await expect(client.getProfile(WORKSPACE_ID)).resolves.toEqual({
        status: 'unavailable',
        profile: null,
      });
    }
  });
  it('fails closed when authentication or the workspace route is unavailable', async () => {
    const noAuthFetch = vi.fn<typeof fetch>();
    const noAuthClient = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => null) },
      { enabled: true, fetchImpl: noAuthFetch },
    );
    await expect(noAuthClient.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null });
    expect(noAuthFetch).not.toHaveBeenCalled();

    const missingRouteClient = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 404)) },
    );
    await expect(missingRouteClient.getCurrent()).resolves.toEqual({ status: 'unavailable', workspace: null });
  });

  it('lists and updates public member fields through authenticated workspace routes', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({
        workspaceId: WORKSPACE_ID,
        members: [member()],
      }))
      .mockResolvedValueOnce(jsonResponse({
        workspaceId: WORKSPACE_ID,
        member: member({ role: 'reviewer', updatedAt: '2026-07-22T00:00:00.000Z' }),
      }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.listMembers(WORKSPACE_ID)).resolves.toEqual({
      status: 'synced',
      members: [member()],
    });
    await expect(client.updateMemberRole({
      workspaceId: WORKSPACE_ID,
      memberUserId: MEMBER_ID,
      role: 'reviewer',
    })).resolves.toEqual({
      status: 'synced',
      member: member({ role: 'reviewer', updatedAt: '2026-07-22T00:00:00.000Z' }),
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/members`,
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-token' }) }),
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/members/${MEMBER_ID}`,
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ role: 'reviewer' }),
      }),
    );
  });

  it('fails the whole member operation for malformed or cross-workspace responses', async () => {
    const malformedListClient = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
          workspaceId: WORKSPACE_ID,
          members: [member(), member({ userId: '../other-tenant' })],
        })),
      },
    );
    await expect(malformedListClient.listMembers(WORKSPACE_ID)).resolves.toEqual({
      status: 'unavailable',
      members: [],
    });

    const mismatchedListClient = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
          workspaceId: '33333333-3333-4333-8333-333333333333',
          members: [member()],
        })),
      },
    );
    await expect(mismatchedListClient.listMembers(WORKSPACE_ID)).resolves.toEqual({
      status: 'unavailable',
      members: [],
    });

    const mismatchedUpdateClient = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
          workspaceId: '33333333-3333-4333-8333-333333333333',
          member: member({ role: 'reviewer' }),
        })),
      },
    );
    await expect(mismatchedUpdateClient.updateMemberRole({
      workspaceId: WORKSPACE_ID,
      memberUserId: MEMBER_ID,
      role: 'reviewer',
    })).resolves.toEqual({ status: 'unavailable', member: null });

    const staleRoleClient = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
          workspaceId: WORKSPACE_ID,
          member: member({ role: 'editor' }),
        })),
      },
    );
    await expect(staleRoleClient.updateMemberRole({
      workspaceId: WORKSPACE_ID,
      memberUserId: MEMBER_ID,
      role: 'reviewer',
    })).resolves.toEqual({ status: 'unavailable', member: null });
  });

  it('creates and accepts invitations through authenticated routes with strict response parsing', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({
        invitation: {
          id: INVITATION_ID,
          email: 'new@example.com',
          role: 'viewer',
          expires_at: '2026-07-29T00:00:00.000Z',
          created_at: '2026-07-22T00:00:00.000Z',
        },
        inviteToken: INVITATION_TOKEN,
      }, 201))
      .mockResolvedValueOnce(jsonResponse({
        membership: {
          workspace_id: WORKSPACE_ID,
          user_id: MEMBER_ID,
          role: 'viewer',
          status: 'active',
          joined_at: '2026-07-22T00:00:00.000Z',
        },
      }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.createInvitation({
      workspaceId: WORKSPACE_ID,
      email: 'new@example.com',
      role: 'viewer',
      idempotencyKey: INVITATION_IDEMPOTENCY_KEY,
    })).resolves.toEqual({
      status: 'created',
      invitation: {
        id: INVITATION_ID,
        email: 'new@example.com',
        role: 'viewer',
        expiresAt: '2026-07-29T00:00:00.000Z',
        createdAt: '2026-07-22T00:00:00.000Z',
      },
      inviteToken: INVITATION_TOKEN,
    });
    await expect(client.acceptInvitation(INVITATION_TOKEN)).resolves.toEqual({
      status: 'accepted',
      workspaceId: WORKSPACE_ID,
      role: 'viewer',
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/invitations`,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Idempotency-Key': INVITATION_IDEMPOTENCY_KEY,
        }),
        body: JSON.stringify({ email: 'new@example.com', role: 'viewer' }),
      }),
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      'https://api.example.test/api/marketing/workspaces/invitations/accept',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ token: INVITATION_TOKEN }),
      }),
    );
  });

  it('does not classify a missing workspace resource as a missing backend route', async () => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        baseUrl: 'https://api.example.test',
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 404)),
      },
    );

    await expect(client.getProfile(WORKSPACE_ID)).resolves.toEqual({ status: 'not_found', profile: null });
    expect(client.getBridgeHealth()).toBe('connected');
  });

  it('rejects invalid invitation idempotency keys before reading auth or calling the backend', async () => {
    const auth = { getAccessToken: vi.fn(async () => 'test-token') };
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new CustomerMarketingWorkspaceClient(auth, {
      enabled: true,
      baseUrl: 'https://api.example.test',
      fetchImpl,
    });

    await expect(client.createInvitation({
      workspaceId: WORKSPACE_ID,
      email: 'new@example.com',
      role: 'viewer',
      idempotencyKey: 'too-short',
    })).resolves.toEqual({ status: 'unavailable', invitation: null, inviteToken: null });
    expect(auth.getAccessToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails closed for malformed invitation envelopes and never returns a raw token from them', async () => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>()
          .mockResolvedValueOnce(jsonResponse({
            invitation: {
              id: INVITATION_ID,
              email: 'other@example.com',
              role: 'viewer',
              expires_at: '2026-07-29T00:00:00.000Z',
              created_at: '2026-07-22T00:00:00.000Z',
            },
            inviteToken: INVITATION_TOKEN,
          }, 201))
          .mockResolvedValueOnce(jsonResponse({
            membership: {
              workspace_id: '../other-tenant',
              user_id: MEMBER_ID,
              role: 'viewer',
              status: 'active',
              joined_at: '2026-07-22T00:00:00.000Z',
            },
          })),
      },
    );

    const created = await client.createInvitation({
      workspaceId: WORKSPACE_ID,
      email: 'new@example.com',
      role: 'viewer',
      idempotencyKey: INVITATION_IDEMPOTENCY_KEY,
    });
    expect(created).toEqual({ status: 'unavailable', invitation: null, inviteToken: null });
    expect(JSON.stringify(created)).not.toContain(INVITATION_TOKEN);
    await expect(client.acceptInvitation(INVITATION_TOKEN)).resolves.toEqual({
      status: 'unavailable',
      workspaceId: null,
      role: null,
    });
  });

  it.each([
    [403, 'forbidden'],
    [404, 'not_found'],
    [500, 'unavailable'],
  ] as const)('maps member update HTTP %i to %s without exposing backend detail', async (status, expected) => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
          error: { code: expected, message: 'private backend detail' },
        }, status)),
      },
    );

    await expect(client.updateMemberRole({
      workspaceId: WORKSPACE_ID,
      memberUserId: MEMBER_ID,
      role: 'reviewer',
    })).resolves.toEqual({ status: expected, member: null });
  });

  it('reserves workspace quota and normalizes the authoritative quota snapshot', async () => {
    const auth = { getAccessToken: vi.fn(async () => 'test-token') };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      workspaceId: WORKSPACE_ID,
      reservation: {
        duplicate: false,
        quota: { credits_limit: '80', credits_used: 13.5 },
      },
    }));
    const client = new CustomerMarketingWorkspaceClient(auth, {
      enabled: true,
      baseUrl: 'https://api.example.test',
      fetchImpl,
    });

    await expect(client.reserveQuota({
      workspaceId: WORKSPACE_ID,
      capabilityId: 'ai-marketing-director',
      metric: 'credits',
      units: 1,
      idempotencyKey: 'director:run-1234',
      metadata: { action: 'ai_director', runId: 'run-1234' },
    })).resolves.toEqual({
      status: 'reserved',
      duplicate: false,
      quota: { creditsLimit: 80, creditsUsed: 13.5 },
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/quota/reservations`,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'X-Marketing-Capability-Id': 'ai-marketing-director',
        }),
        body: JSON.stringify({
          metric: 'credits',
          units: 1,
          idempotencyKey: 'director:run-1234',
          metadata: { action: 'ai_director', runId: 'run-1234' },
        }),
      }),
    );
  });

  it.each([
    [429, 'quota_exceeded'],
    [403, 'forbidden'],
    [403, 'plan_required'],
    [404, 'unavailable'],
  ] as const)('maps reservation HTTP %i to %s without leaking the server message', async (status, expected) => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
          error: { code: expected, message: 'internal backend detail' },
        }, status)),
      },
    );

    await expect(client.reserveQuota({
      workspaceId: WORKSPACE_ID,
      capabilityId: 'ai-marketing-director',
      metric: 'credits',
      units: 1,
      idempotencyKey: 'director:run-1234',
    })).resolves.toEqual({ status: expected, quota: null });
  });

  it('returns only empty local resource state while the workspace API is disabled', async () => {
    const auth = { getAccessToken: vi.fn(async () => 'test-token') };
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new CustomerMarketingWorkspaceClient(auth, { enabled: false, fetchImpl });

    await expect(client.listMarketingResources(WORKSPACE_ID, 'campaign')).resolves.toEqual({
      status: 'local',
      resources: [],
    });
    await expect(client.listMarketingCalendar(WORKSPACE_ID)).resolves.toEqual({
      status: 'local',
      resources: [],
    });
    await expect(client.getMarketingAnalytics(WORKSPACE_ID, {
      from: ANALYTICS_FROM,
      to: ANALYTICS_TO,
    })).resolves.toEqual({ status: 'local', report: null });
    await expect(client.createMarketingResource({
      workspaceId: WORKSPACE_ID,
      idempotencyKey: '55555555-5555-4555-8555-555555555555',
      resource: campaignCreateInput(),
    })).resolves.toEqual({ status: 'local', resource: null });
    expect(auth.getAccessToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['cross-workspace envelope', { workspaceId: OTHER_WORKSPACE_ID, resources: [campaignResource()] }],
    ['cross-kind resource', { workspaceId: WORKSPACE_ID, resources: [campaignResource({ kind: 'content' })] }],
    ['private resource field', { workspaceId: WORKSPACE_ID, resources: [campaignResource({ storagePath: 'private/path' })] }],
    ['prototype metadata field', {
      workspaceId: WORKSPACE_ID,
      resources: [campaignResource({ metadata: JSON.parse('{"__proto__":"private"}') })],
    }],
    ['private envelope field', { workspaceId: WORKSPACE_ID, resources: [campaignResource()], token: 'private-token' }],
  ])('fails closed for %s in list responses', async (_label, body) => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(body)) },
    );

    await expect(client.listMarketingResources(WORKSPACE_ID, 'campaign')).resolves.toEqual({
      status: 'unavailable',
      resources: [],
    });
  });

  it('accepts PostgreSQL timestamps with microsecond precision', async () => {
    const resource = campaignResource({
      createdAt: '2026-07-22T01:00:00.123456+00:00',
      updatedAt: '2026-07-22T01:00:00.7Z',
    });
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      {
        enabled: true,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
          workspaceId: WORKSPACE_ID,
          resources: [resource],
        })),
      },
    );

    await expect(client.listMarketingResources(WORKSPACE_ID, 'campaign')).resolves.toEqual({
      status: 'synced',
      resources: [resource],
    });
  });

  it('compares calendar ranges by timestamp when ISO offsets differ', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      workspaceId: WORKSPACE_ID,
      resources: [],
    }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl },
    );

    await expect(client.listMarketingCalendar(WORKSPACE_ID, {
      from: '2026-08-01T10:00:00+07:00',
      to: '2026-08-01T04:00:00Z',
    })).resolves.toEqual({ status: 'synced', resources: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('loads a strict analytics report through the authenticated workspace route', async () => {
    const report = analyticsReport();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      workspaceId: WORKSPACE_ID,
      report,
    }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.getMarketingAnalytics(WORKSPACE_ID, {
      from: ANALYTICS_FROM,
      to: ANALYTICS_TO,
    })).resolves.toEqual({ status: 'synced', report });

    expect(fetchImpl).toHaveBeenCalledWith(
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/analytics?from=${encodeURIComponent(ANALYTICS_FROM)}&to=${encodeURIComponent(ANALYTICS_TO)}`,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
      }),
    );
  });

  it.each([
    ['cross-workspace envelope', { workspaceId: OTHER_WORKSPACE_ID, report: analyticsReport() }],
    ['private report field', { workspaceId: WORKSPACE_ID, report: analyticsReport({ token: 'private-token' }) }],
    ['private nested field', {
      workspaceId: WORKSPACE_ID,
      report: analyticsReport({
        inventory: { ...analyticsReport().inventory, storageNamespace: 'private/path' },
      }),
    }],
    ['fabricated performance metric', {
      workspaceId: WORKSPACE_ID,
      report: analyticsReport({
        dataAvailability: {
          performanceMetrics: {
            ...analyticsReport().dataAvailability.performanceMetrics,
            clicks: 120,
          },
        },
      }),
    }],
    ['contradictory inventory total', {
      workspaceId: WORKSPACE_ID,
      report: analyticsReport({ inventory: { ...analyticsReport().inventory, total: 7 } }),
    }],
    ['mismatched report window', {
      workspaceId: WORKSPACE_ID,
      report: analyticsReport({
        window: { ...analyticsReport().window, from: '2026-06-01T00:00:00.000Z' },
      }),
    }],
  ])('fails closed for %s in analytics responses', async (_label, body) => {
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(body)) },
    );

    await expect(client.getMarketingAnalytics(WORKSPACE_ID, {
      from: ANALYTICS_FROM,
      to: ANALYTICS_TO,
    })).resolves.toEqual({ status: 'unavailable', report: null });
  });

  it('rejects non-UTC, overlong, and renderer-extended analytics windows before fetch', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl },
    );
    const invalidWindows: unknown[] = [
      { from: '2026-07-01T07:00:00.000+07:00', to: ANALYTICS_TO },
      { from: '2025-01-01T00:00:00.000Z', to: '2026-01-03T00:00:00.000Z' },
      { from: ANALYTICS_FROM, to: ANALYTICS_TO, workspaceId: OTHER_WORKSPACE_ID },
    ];

    for (const input of invalidWindows) {
      await expect(client.getMarketingAnalytics(
        WORKSPACE_ID,
        input as CustomerMarketingAnalyticsWindow,
      )).resolves.toEqual({ status: 'unavailable', report: null });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends a main-generated idempotency header without putting private fields in the create body', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      workspaceId: WORKSPACE_ID,
      resource: campaignResource(),
      duplicate: true,
    }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.createMarketingResource({
      workspaceId: WORKSPACE_ID,
      idempotencyKey: '55555555-5555-4555-8555-555555555555',
      resource: campaignCreateInput(),
    })).resolves.toEqual({
      status: 'synced',
      resource: campaignResource(),
      duplicate: true,
    });

    const [, init] = fetchImpl.mock.calls[0];
    expect(init?.headers).toMatchObject({
      'Idempotency-Key': '55555555-5555-4555-8555-555555555555',
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      title: 'Autumn launch',
      metadata: { locale: 'vi' },
      description: null,
      objective: 'Generate qualified leads',
      startsAt: '2026-08-01T00:00:00.000Z',
      endsAt: null,
    });
  });

  it('maps revision conflicts and archives only through DELETE with expectedRevision JSON', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: { code: 'revision_conflict' } }, 409))
      .mockResolvedValueOnce(jsonResponse({ workspaceId: WORKSPACE_ID, deleted: true }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl },
    );

    await expect(client.updateMarketingResource({
      workspaceId: WORKSPACE_ID,
      kind: 'campaign',
      resourceId: campaignResource().id,
      expectedRevision: 0,
      patch: { title: 'Autumn launch v2' },
    })).resolves.toEqual({ status: 'conflict', resource: null });
    await expect(client.archiveMarketingResource({
      workspaceId: WORKSPACE_ID,
      kind: 'campaign',
      resourceId: campaignResource().id,
      expectedRevision: 0,
    })).resolves.toEqual({ status: 'synced', deleted: true });

    expect(fetchImpl.mock.calls[1][1]).toMatchObject({
      method: 'DELETE',
      body: JSON.stringify({ expectedRevision: 0 }),
    });
  });

  it('advertises the seven-day generation-state capability on every workflow request', async () => {
    // The backend withholds contentGenerationState unless the client advertises
    // it. If this header is dropped, the new client silently degrades to the
    // legacy guard, so the capability is asserted on all four verbs.
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ workspaceId: WORKSPACE_ID, run: workflowRun(), duplicate: false }),
    );
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await client.startSevenDayWorkflow({
      workspaceId: WORKSPACE_ID, objective: 'Teach developers to use IzziAPI safely',
      channels: ['website', 'x'], startsOn: '2026-08-12', idempotencyKey: 'desktop-workflow-cap',
    });
    await client.getSevenDayWorkflow(WORKSPACE_ID, WORKFLOW_ID);
    await client.resumeSevenDayWorkflow({ workspaceId: WORKSPACE_ID, runId: WORKFLOW_ID, expectedRevision: 3 });
    await client.reviewSevenDayWorkflow({ workspaceId: WORKSPACE_ID, runId: WORKFLOW_ID, decision: 'approve', expectedRevision: 4 });

    expect(fetchImpl).toHaveBeenCalledTimes(4);
    for (const call of fetchImpl.mock.calls) {
      const headers = (call[1]?.headers ?? {}) as Record<string, string>;
      expect(headers['X-Izzi-Client-Capabilities']).toBe('seven-day-generation-state');
    }
  });

  it('reads the backend generation state and keeps an absent one distinguishable from pending', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      // Current backend: sends the field.
      .mockResolvedValueOnce(jsonResponse({
        workspaceId: WORKSPACE_ID,
        run: workflowRun({ contentGenerationState: 'generating' }),
      }))
      // Older backend: omits it. This used to make the whole run unparseable,
      // because the run parser compared key counts, so the client saw "no run"
      // instead of "older server".
      .mockResolvedValueOnce(jsonResponse({ workspaceId: WORKSPACE_ID, run: workflowRun() }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.getSevenDayWorkflow(WORKSPACE_ID, WORKFLOW_ID))
      .resolves.toMatchObject({ status: 'synced', run: { contentGenerationState: 'generating' } });
    // null, never 'pending': offering "generate" on a finished run would be worse
    // than telling the customer the state is unknown.
    await expect(client.getSevenDayWorkflow(WORKSPACE_ID, WORKFLOW_ID))
      .resolves.toMatchObject({ status: 'synced', run: { contentGenerationState: null } });
  });

  it('rejects explicit null, an unknown generation state, and unknown keys', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({
        workspaceId: WORKSPACE_ID,
        run: workflowRun({ contentGenerationState: null }),
      }))
      .mockResolvedValueOnce(jsonResponse({
        workspaceId: WORKSPACE_ID,
        run: workflowRun({ contentGenerationState: 'teleporting' }),
      }))
      // The optional field must not have loosened the strict posture: a key the
      // client was never told about is still refused.
      .mockResolvedValueOnce(jsonResponse({
        workspaceId: WORKSPACE_ID,
        run: workflowRun({ smuggledField: 'nope' }),
      }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    // An unparseable payload surfaces as unavailable with no run, so a state the
    // client cannot interpret is never rendered as if it were understood.
    await expect(client.getSevenDayWorkflow(WORKSPACE_ID, WORKFLOW_ID))
      .resolves.toMatchObject({ status: 'unavailable', run: null });
    await expect(client.getSevenDayWorkflow(WORKSPACE_ID, WORKFLOW_ID))
      .resolves.toMatchObject({ status: 'unavailable', run: null });
    await expect(client.getSevenDayWorkflow(WORKSPACE_ID, WORKFLOW_ID))
      .resolves.toMatchObject({ status: 'unavailable', run: null });
  });

  it('starts, reads, resumes, and reviews the backend-owned seven-day workflow', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ workspaceId: WORKSPACE_ID, run: workflowRun(), duplicate: false }, 201))
      .mockResolvedValueOnce(jsonResponse({ workspaceId: WORKSPACE_ID, run: workflowRun() }))
      .mockResolvedValueOnce(jsonResponse({ workspaceId: WORKSPACE_ID, run: workflowRun(), duplicate: false }))
      .mockResolvedValueOnce(jsonResponse({
        workspaceId: WORKSPACE_ID,
        run: workflowRun({ status: 'approved', revision: 5, approval: { status: 'approved', requestedAt: '2026-08-11T00:04:00.000Z', decidedAt: '2026-08-11T00:05:00.000Z' } }),
        duplicate: false,
      }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.startSevenDayWorkflow({
      workspaceId: WORKSPACE_ID,
      objective: 'Teach developers to use IzziAPI safely',
      channels: ['website', 'x'],
      startsOn: '2026-08-12',
      idempotencyKey: 'desktop-workflow-001',
    })).resolves.toMatchObject({ status: 'synced', run: { id: WORKFLOW_ID }, duplicate: false });
    await expect(client.getSevenDayWorkflow(WORKSPACE_ID, WORKFLOW_ID))
      .resolves.toMatchObject({ status: 'synced', run: { revision: 4 } });
    await expect(client.resumeSevenDayWorkflow({ workspaceId: WORKSPACE_ID, runId: WORKFLOW_ID, expectedRevision: 3 }))
      .resolves.toMatchObject({ status: 'synced', run: { currentStep: 4 }, duplicate: false });
    await expect(client.reviewSevenDayWorkflow({ workspaceId: WORKSPACE_ID, runId: WORKFLOW_ID, decision: 'approve', expectedRevision: 4 }))
      .resolves.toMatchObject({ status: 'synced', run: { status: 'approved', revision: 5 }, duplicate: false });

    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/workflows/seven-day`,
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}`,
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/resume`,
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/review`,
    ]);
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: { 'Idempotency-Key': 'desktop-workflow-001' },
      body: JSON.stringify({
        objective: 'Teach developers to use IzziAPI safely',
        channels: ['website', 'x'],
        startsOn: '2026-08-12',
      }),
    });
    expect(fetchImpl.mock.calls[3][1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ decision: 'approve', expectedRevision: 4 }),
    });
  });

  it('fails closed for mismatched or renderer-extended workflow responses', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ workspaceId: OTHER_WORKSPACE_ID, run: workflowRun(), duplicate: false }))
      .mockResolvedValueOnce(jsonResponse({ workspaceId: WORKSPACE_ID, run: workflowRun({ systemPrompt: 'must-not-enter-desktop' }) }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl },
    );

    await expect(client.startSevenDayWorkflow({
      workspaceId: WORKSPACE_ID,
      objective: 'Teach developers to use IzziAPI safely',
      channels: ['website'],
      startsOn: '2026-08-12',
      idempotencyKey: 'desktop-workflow-002',
    })).resolves.toEqual({ status: 'unavailable', run: null });
    await expect(client.getSevenDayWorkflow(WORKSPACE_ID, WORKFLOW_ID))
      .resolves.toEqual({ status: 'unavailable', run: null });
  });

  it('reads the raw server audit rows through the token-scoped route without a renderer workspace id', async () => {
    const submitted = auditRow({
      id: AUDIT_RECEIPT_ID_B,
      action: 'resource.review.submitted',
      detail: auditDetail({
        reviewAction: 'submit',
        fromStatus: 'draft',
        toStatus: 'in_review',
        fromRevision: 0,
        toRevision: 1,
      }),
      occurred_at: '2026-08-19T02:00:00.000Z',
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      ...auditEnvelope(),
      receipts: [auditRow(), submitted],
    }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.listMarketingResourceAudit(WORKSPACE_ID, 'campaign', AUDIT_RESOURCE_ID))
      .resolves.toEqual({
        status: 'synced',
        receipts: [
          {
            id: AUDIT_RECEIPT_ID,
            resourceId: AUDIT_RESOURCE_ID,
            kind: 'campaign',
            action: 'approved',
            fromStatus: 'in_review',
            toStatus: 'approved',
            revision: 2,
            reviewerHash: null,
            detail: null,
            occurredAt: '2026-08-20T02:00:00.000Z',
            receiptDigest: 'a'.repeat(64),
          },
          {
            id: AUDIT_RECEIPT_ID_B,
            resourceId: AUDIT_RESOURCE_ID,
            kind: 'campaign',
            action: 'submitted',
            fromStatus: 'draft',
            toStatus: 'in_review',
            revision: 1,
            reviewerHash: null,
            detail: null,
            occurredAt: '2026-08-19T02:00:00.000Z',
            receiptDigest: 'a'.repeat(64),
          },
        ],
      });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://api.example.test/api/marketing/audit?resourceId=${AUDIT_RESOURCE_ID}`);
    expect(String(url)).not.toContain(WORKSPACE_ID);
    expect(init?.method ?? 'GET').toBe('GET');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-token' });
  });

  it('fails closed for malformed, forged, extended, or cross-tenant audit payloads', async () => {
    const bodies: unknown[] = [
      { ...auditEnvelope(), workspaceId: OTHER_WORKSPACE_ID },
      auditEnvelope({ resourceId: OTHER_RESOURCE_ID }),
      auditEnvelope({ receipts: [{ ...auditRow(), resource_id: OTHER_RESOURCE_ID }] }),
      auditEnvelope({ receipts: [{ ...auditRow(), workspace_id: OTHER_WORKSPACE_ID }] }),
      auditEnvelope({ receipts: [{ ...auditRow(), post_id: OTHER_RESOURCE_ID }] }),
      auditEnvelope({ receipts: [{ ...auditRow(), id: 'not-a-uuid' }] }),
      auditEnvelope({ receipts: [{ ...auditRow(), action: 'resource.review.deleted' }] }),
      auditEnvelope({ receipts: [{ ...auditRow(), detail: auditDetail({ kind: 'content' }) }] }),
      auditEnvelope({ receipts: [{ ...auditRow(), detail: auditDetail({ toStatus: 'published' }) }] }),
      auditEnvelope({ receipts: [{ ...auditRow(), detail: auditDetail({ fromRevision: -1 }) }] }),
      auditEnvelope({ receipts: [{ ...auditRow(), detail: auditDetail({ toRevision: 1.5 }) }] }),
      auditEnvelope({ receipts: [{ ...auditRow(), detail: auditDetail({ reviewAction: 'reject' }) }] }),
      auditEnvelope({ receipts: [{ ...auditRow(), occurred_at: '2026-08-20' }] }),
      auditEnvelope({ receipts: [{ ...auditRow(), systemPrompt: 'must-not-enter-desktop' }] }),
      auditEnvelope({ receipts: [auditRow(), auditRow()] }),
      auditEnvelope({ receipts: Array.from({ length: 201 }, () => auditRow()) }),
      auditEnvelope({ receipts: {} }),
      { ...auditEnvelope(), token: 'should-not-be-trusted' },
      { receipts: [] },
      null,
    ];

    for (const body of bodies) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(body));
      const client = new CustomerMarketingWorkspaceClient(
        { getAccessToken: vi.fn(async () => 'test-token') },
        { enabled: true, fetchImpl },
      );
      await expect(client.listMarketingResourceAudit(WORKSPACE_ID, 'campaign', AUDIT_RESOURCE_ID))
        .resolves.toEqual({ status: 'unavailable', receipts: [] });
    }
  });

  it('maps audit transport failures onto bridge statuses', async () => {
    for (const [status, expected] of [
      [403, 'forbidden'],
      [404, 'not_found'],
      [409, 'conflict'],
      [429, 'quota_exceeded'],
      [500, 'unavailable'],
    ] as const) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: { code: 'denied' } }, status));
      const client = new CustomerMarketingWorkspaceClient(
        { getAccessToken: vi.fn(async () => 'test-token') },
        { enabled: true, fetchImpl },
      );
      await expect(client.listMarketingResourceAudit(WORKSPACE_ID, 'campaign', AUDIT_RESOURCE_ID))
        .resolves.toEqual({ status: expected, receipts: [] });
    }
  });

  it('never issues an audit request for a disabled bridge or an unvalidated target', async () => {
    const disabledFetch = vi.fn<typeof fetch>();
    const disabledAuth = vi.fn(async () => 'test-token');
    const disabled = new CustomerMarketingWorkspaceClient(
      { getAccessToken: disabledAuth },
      { enabled: false, fetchImpl: disabledFetch },
    );
    await expect(disabled.listMarketingResourceAudit(WORKSPACE_ID, 'campaign', AUDIT_RESOURCE_ID))
      .resolves.toEqual({ status: 'local', receipts: [] });
    expect(disabledFetch).not.toHaveBeenCalled();
    expect(disabledAuth).not.toHaveBeenCalled();

    const fetchImpl = vi.fn<typeof fetch>();
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl },
    );
    const targets: Array<[string, CustomerMarketingResourceAuditKind, string]> = [
      ['not-a-uuid', 'campaign', AUDIT_RESOURCE_ID],
      [WORKSPACE_ID, 'asset' as CustomerMarketingResourceAuditKind, AUDIT_RESOURCE_ID],
      [WORKSPACE_ID, 'campaign', 'not-a-uuid'],
      [WORKSPACE_ID, 'campaign', `${AUDIT_RESOURCE_ID}?workspaceId=${OTHER_WORKSPACE_ID}`],
    ];
    for (const [workspaceId, kind, resourceId] of targets) {
      await expect(client.listMarketingResourceAudit(workspaceId, kind, resourceId))
        .resolves.toEqual({ status: 'unavailable', receipts: [] });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([201, 200])('posts exact legacy manifest bytes and accepts a strict %i receipt', async (status) => {
    const receipt = legacyImportReceipt({ duplicate: status === 200 });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      workspaceId: WORKSPACE_ID,
      manifestDigest: LEGACY_MANIFEST_DIGEST,
      receipt,
    }, status));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.importLegacyAutoPost({
      workspaceId: WORKSPACE_ID,
      manifestDigest: LEGACY_MANIFEST_DIGEST,
      bytes: LEGACY_MANIFEST_BYTES,
    })).resolves.toEqual({
      status: 'synced',
      receipt,
      reconciliationRequired: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/imports/legacy-auto-post`,
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        body: LEGACY_MANIFEST_BYTES,
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
          'X-Content-SHA256': LEGACY_MANIFEST_DIGEST,
          'Idempotency-Key': `legacy-import:${LEGACY_MANIFEST_DIGEST}`,
        },
      }),
    );
  });

  it('marks malformed success and server failure as ambiguous without retrying POST', async () => {
    for (const response of [
      jsonResponse({
        workspaceId: WORKSPACE_ID,
        manifestDigest: LEGACY_MANIFEST_DIGEST,
        receipt: { ...legacyImportReceipt(), secret: 'must-fail-closed' },
      }, 201),
      jsonResponse({ error: { code: 'internal_error' } }, 503),
    ]) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
      const client = new CustomerMarketingWorkspaceClient(
        { getAccessToken: vi.fn(async () => 'test-token') },
        { enabled: true, fetchImpl },
      );

      await expect(client.importLegacyAutoPost({
        workspaceId: WORKSPACE_ID,
        manifestDigest: LEGACY_MANIFEST_DIGEST,
        bytes: LEGACY_MANIFEST_BYTES,
      })).resolves.toEqual({
        status: 'unavailable',
        receipt: null,
        reconciliationRequired: true,
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('cancels an oversized legacy receipt body without buffering or retrying POST', async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(32 * 1024 + 1));
      },
      cancel() {
        canceled = true;
      },
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, {
      status: 201,
      headers: { 'content-type': 'application/json' },
    }));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl },
    );

    await expect(client.importLegacyAutoPost({
      workspaceId: WORKSPACE_ID,
      manifestDigest: LEGACY_MANIFEST_DIGEST,
      bytes: LEGACY_MANIFEST_BYTES,
    })).resolves.toEqual({
      status: 'unavailable',
      receipt: null,
      reconciliationRequired: true,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(canceled).toBe(true);
  });

  it('marks transport loss and timeout as ambiguous without retrying POST', async () => {
    const transportFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error('transport lost'));
    const transportClient = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl: transportFetch },
    );
    await expect(transportClient.importLegacyAutoPost({
      workspaceId: WORKSPACE_ID,
      manifestDigest: LEGACY_MANIFEST_DIGEST,
      bytes: LEGACY_MANIFEST_BYTES,
    })).resolves.toMatchObject({ status: 'unavailable', reconciliationRequired: true });
    expect(transportFetch).toHaveBeenCalledTimes(1);

    const timeoutFetch = vi.fn<typeof fetch>().mockImplementation((_url, init) => (
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      })
    ));
    const timeoutClient = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, timeoutMs: 5, fetchImpl: timeoutFetch },
    );
    await expect(timeoutClient.importLegacyAutoPost({
      workspaceId: WORKSPACE_ID,
      manifestDigest: LEGACY_MANIFEST_DIGEST,
      bytes: LEGACY_MANIFEST_BYTES,
    })).resolves.toMatchObject({ status: 'unavailable', reconciliationRequired: true });
    expect(timeoutFetch).toHaveBeenCalledTimes(1);
  });

  it.each([400, 401, 403, 404, 409, 413, 415, 429])(
    'does not mark deterministic HTTP %i failure as ambiguous',
    async (status) => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: { code: 'rejected' } }, status));
      const client = new CustomerMarketingWorkspaceClient(
        { getAccessToken: vi.fn(async () => 'test-token') },
        { enabled: true, fetchImpl },
      );
      const result = await client.importLegacyAutoPost({
        workspaceId: WORKSPACE_ID,
        manifestDigest: LEGACY_MANIFEST_DIGEST,
        bytes: LEGACY_MANIFEST_BYTES,
      });

      expect(result).toMatchObject({ receipt: null, reconciliationRequired: false });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it('reads one exact bound receipt for reconciliation and maps a missing receipt', async () => {
    const receipt = legacyImportReceipt({ duplicate: true });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({
        workspaceId: WORKSPACE_ID,
        manifestDigest: LEGACY_MANIFEST_DIGEST,
        receipt,
      }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 'not_found' } }, 404));
    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, baseUrl: 'https://api.example.test', fetchImpl },
    );

    await expect(client.getLegacyAutoPostImportReceipt(
      WORKSPACE_ID,
      LEGACY_MANIFEST_DIGEST,
    )).resolves.toEqual({ status: 'synced', receipt });
    await expect(client.getLegacyAutoPostImportReceipt(
      WORKSPACE_ID,
      LEGACY_MANIFEST_DIGEST,
    )).resolves.toEqual({ status: 'not_found', receipt: null });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      `https://api.example.test/api/marketing/workspaces/${WORKSPACE_ID}/imports/legacy-auto-post/${LEGACY_MANIFEST_DIGEST}`,
      expect.objectContaining({ method: 'GET', redirect: 'error', cache: 'no-store' }),
    );
  });

  it('does not dispatch a legacy import with invalid binding, changed bytes, or missing auth', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const invalid = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => 'test-token') },
      { enabled: true, fetchImpl },
    );
    await expect(invalid.importLegacyAutoPost({
      workspaceId: WORKSPACE_ID,
      manifestDigest: LEGACY_MANIFEST_DIGEST,
      bytes: Buffer.from('changed', 'utf8'),
    })).resolves.toEqual({ status: 'unavailable', receipt: null, reconciliationRequired: false });

    const noAuth = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => null) },
      { enabled: true, fetchImpl },
    );
    await expect(noAuth.importLegacyAutoPost({
      workspaceId: WORKSPACE_ID,
      manifestDigest: LEGACY_MANIFEST_DIGEST,
      bytes: LEGACY_MANIFEST_BYTES,
    })).resolves.toEqual({ status: 'unavailable', receipt: null, reconciliationRequired: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('coalesces concurrent getCurrent() calls, serves 15s RAM cache hits, isolates token switches, and invalidates on mutations & 401/403', async () => {
    let clock = 1_000;
    let activeToken: string | null = 'token-user-a';
    let workspacesCalls = 0;
    let releaseFirst!: () => void;

    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      if (target.endsWith('/api/marketing/workspaces') && (!init?.method || init.method === 'GET')) {
        workspacesCalls += 1;
        if (workspacesCalls === 1) {
          await new Promise<void>((r) => { releaseFirst = r; });
        }
        return jsonResponse({
          workspaces: [{
            workspace: {
              id: activeToken === 'token-user-b' ? OTHER_WORKSPACE_ID : WORKSPACE_ID,
              name: activeToken === 'token-user-b' ? 'User B' : 'User A',
              plan: 'pro',
            },
            membership: { role: 'owner', status: 'active' },
            quota: { creditsLimit: 1000, creditsUsed: 10 },
          }],
        });
      }
      if (target.endsWith(`/api/marketing/workspaces/${WORKSPACE_ID}/members/${MEMBER_ID}`) && init?.method === 'PATCH') {
        return jsonResponse({
          workspaceId: WORKSPACE_ID,
          member: {
            user_id: MEMBER_ID,
            email: 'saler@example.com',
            role: 'editor',
            status: 'active',
            joined_at: '2026-07-01T00:00:00.000Z',
            updated_at: '2026-07-02T00:00:00.000Z',
          },
        });
      }
      if (target.endsWith(`/api/marketing/workspaces/${WORKSPACE_ID}/capabilities`)) {
        return jsonResponse({ error: { code: 'forbidden' } }, 403);
      }
      return jsonResponse({}, 404);
    });

    const client = new CustomerMarketingWorkspaceClient(
      { getAccessToken: vi.fn(async () => activeToken) },
      { enabled: true, currentCacheMs: 15_000, fetchImpl, now: () => clock },
    );

    // 1. Concurrent calls coalesce onto 1 HTTP request and clone results against caller mutation.
    const p1 = client.getCurrent();
    const p2 = client.getCurrent();
    const p3 = client.getCurrent();
    await new Promise((r) => setTimeout(r, 5));
    releaseFirst();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(workspacesCalls).toBe(1);
    expect(r1.workspace?.id).toBe(WORKSPACE_ID);
    expect(r2.workspace?.id).toBe(WORKSPACE_ID);
    expect(r3.workspace?.id).toBe(WORKSPACE_ID);
    if (r1.workspace) r1.workspace.name = 'MutatedByCaller';

    // 2. Subsequent call within 15s hits RAM cache without mutating cached copy.
    clock += 10_000;
    const hit = await client.getCurrent();
    expect(workspacesCalls).toBe(1);
    expect(hit.workspace?.name).toBe('User A');

    // 3. TTL expiry (>15s) re-fetches cleanly.
    clock += 6_000;
    await client.getCurrent();
    expect(workspacesCalls).toBe(2);

    // 4. Mutation (updateMemberRole) invalidates cache immediately.
    await client.updateMemberRole({ workspaceId: WORKSPACE_ID, memberUserId: MEMBER_ID, role: 'editor' });
    await client.getCurrent();
    expect(workspacesCalls).toBe(3);

    // 5. 403 on any route clears cache immediately.
    expect((await client.getCapabilities(WORKSPACE_ID)).status).toBe('forbidden');
    await client.getCurrent();
    expect(workspacesCalls).toBe(4);

    // 6. Account/token switch NEVER leaks User A's cached workspace to User B.
    activeToken = 'token-user-b';
    const userB = await client.getCurrent();
    expect(workspacesCalls).toBe(5);
    expect(userB.workspace?.id).toBe(OTHER_WORKSPACE_ID);

    // 7. Signed-out (null token) is never cached and clears prior cache.
    activeToken = null;
    expect((await client.getCurrent()).status).toBe('unavailable');
    activeToken = 'token-user-b';
    await client.getCurrent();
    expect(workspacesCalls).toBe(6);
  });
});
