import { createHash } from 'node:crypto';
import { IZZI_API_BASE } from '../config/public-config';
import type {
  CustomerAssignableRole,
  CustomerAudienceProfile,
  CustomerAutomationMode,
  CustomerBrandProfile,
  CustomerBusinessProfile,
  CustomerCapability,
  CustomerCapabilityCategory,
  CustomerCapabilityPermission,
  CustomerCapabilityStability,
  CustomerChannel,
  CustomerMarketingAnalyticsReport,
  CustomerMarketingAnalyticsWindow,
  CustomerMarketingBridgeHealth,
  CustomerMarketingPlan,
  CustomerMarketingBridgeStatus,
  CustomerMarketingCalendarInput,
  CustomerMarketingResource,
  CustomerMarketingResourceArchiveInput,
  CustomerMarketingResourceAuditAction,
  CustomerMarketingResourceAuditInput,
  CustomerMarketingResourceAuditKind,
  CustomerMarketingResourceAuditReceiptV1,
  CustomerMarketingResourceCreateInput,
  CustomerMarketingResourceKind,
  CustomerMarketingResourceLifecycleStatus,
  CustomerMarketingResourceReviewInput,
  CustomerMarketingResourceUpdateInput,
  CustomerObjective,
  CustomerOnboardingProfile,
  CustomerRole,
  CustomerWorkspaceMemberStatus,
  CustomerWorkspaceSyncStatus,
} from '../../shared/customer-marketing-types';
import {
  normalizeCustomerMarketingDeepReviewQuestion,
  type CustomerMarketingDeepReviewAnswer,
  type CustomerMarketingDeepReviewFailure,
  type CustomerMarketingDeepReviewFailureReason,
} from '../../shared/customer-marketing-deep-review';

export interface RemoteMarketingQuota {
  creditsLimit: number;
  creditsUsed: number;
}

export interface RemoteMarketingWorkspace {
  id: string;
  name: string;
  role: CustomerRole;
  plan: string;
  quota: RemoteMarketingQuota | null;
}

export interface RemoteMarketingMember {
  userId: string;
  email: string;
  role: CustomerRole;
  status: CustomerWorkspaceMemberStatus;
  joinedAt: string;
  updatedAt: string;
}

export interface RemoteMarketingProfile extends CustomerOnboardingProfile {
  workspaceId: string;
  revision: number;
}

export type CustomerMarketingProfileStatus =
  | CustomerWorkspaceSyncStatus
  | 'forbidden'
  | 'not_found'
  | 'conflict';

export interface CustomerMarketingProfileState {
  status: CustomerMarketingProfileStatus;
  profile: RemoteMarketingProfile | null;
}

export interface CustomerMarketingCapabilityCatalogState {
  status: CustomerWorkspaceSyncStatus | 'forbidden' | 'not_found';
  revision: number | null;
  capabilities: CustomerCapability[];
}

export interface CustomerMarketingProfileUpdateInput {
  workspaceId: string;
  expectedRevision: number;
  profile: CustomerOnboardingProfile;
}

export interface CustomerMarketingMembersState {
  status: CustomerWorkspaceSyncStatus | 'forbidden';
  members: RemoteMarketingMember[];
}

export interface CustomerMarketingMemberUpdateState {
  status: CustomerWorkspaceSyncStatus | 'forbidden' | 'not_found';
  member: RemoteMarketingMember | null;
}

export interface CustomerMarketingWorkspaceState {
  status: CustomerWorkspaceSyncStatus;
  workspace: RemoteMarketingWorkspace | null;
  /** Set only when the lookup failed because the service was unreachable (timeout, network, 5xx). */
  transient?: true;
}

export interface EnsureCustomerMarketingWorkspaceInput {
  preferredWorkspaceId?: string;
  name: string;
  operatingMode: 'copilot' | 'semi_autonomous' | 'guarded_autonomous';
}

export type CustomerMarketingQuotaMetric =
  | 'credits'
  | 'agent_runs'
  | 'automation_runs'
  | 'content_items';

export interface CustomerMarketingQuotaReservationInput {
  workspaceId: string;
  capabilityId: string;
  metric: CustomerMarketingQuotaMetric;
  units: number;
  idempotencyKey: string;
  metadata?: Record<string, unknown>;
}

export interface CustomerMarketingMemberRoleUpdateInput {
  workspaceId: string;
  memberUserId: string;
  role: CustomerAssignableRole;
}

export interface RemoteMarketingInvitation {
  id: string;
  email: string;
  role: CustomerAssignableRole;
  expiresAt: string;
  createdAt: string;
}

export interface CustomerMarketingInvitationCreateInput {
  workspaceId: string;
  email: string;
  role: CustomerAssignableRole;
  idempotencyKey: string;
}

export interface RemoteMarketingWorkflowStep {
  ordinal: number;
  stepKey: 'brief' | 'strategy' | 'content_drafts' | 'brand_guardian' | 'customer_approval';
  capabilityId: 'ai-marketing-director' | 'strategy-planning' | 'content-studio' | 'brand-guardian' | 'approval-center';
  status: 'pending' | 'running' | 'completed' | 'awaiting_approval' | 'approved' | 'rejected' | 'failed';
  startedAt: string | null;
  completedAt: string | null;
}

export interface RemoteMarketingWorkflowArtifact {
  artifactRole: 'campaign' | 'daily_content';
  dayIndex: number;
  resource: {
    id: string;
    workspaceId: string;
    kind: 'campaign' | 'content';
    status: 'draft' | 'in_review' | 'approved' | 'rejected' | 'archived';
    revision: number;
    title: string;
    scheduledAt: string | null;
  };
}

/**
 * Whether the seven daily bodies have actually been authored by a model yet.
 *
 * The backend owns every transition; this is read-only state for rendering. It is
 * not the same thing as `status`: a run reaches `awaiting_customer_approval` only
 * once this is `complete`, so this is what separates "still being written" from
 * "waiting on the customer".
 */
export type RemoteSevenDayGenerationState =
  | 'pending' | 'reserved' | 'generating' | 'complete' | 'failed';

export interface RemoteMarketingWorkflowRun {
  id: string;
  workspaceId: string;
  workflowKey: 'seven_day_content_v1';
  status: 'queued' | 'running' | 'awaiting_customer_approval' | 'approved' | 'rejected' | 'failed';
  revision: number;
  objective: string;
  channels: CustomerChannel[];
  startsOn: string;
  planSnapshot: 'free' | 'starter' | 'pro' | 'max' | 'ultra';
  currentStep: number;
  /**
   * `null` means the server did not report it - an older backend, not a run that
   * happens to be pending. Callers must keep the two apart: defaulting an absent
   * value to 'pending' would invite a client to offer "generate" on a run that is
   * already complete.
   */
  contentGenerationState: RemoteSevenDayGenerationState | null;
  steps: RemoteMarketingWorkflowStep[];
  artifacts: RemoteMarketingWorkflowArtifact[];
  approval: { status: 'pending' | 'approved' | 'rejected'; requestedAt: string; decidedAt: string | null } | null;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerMarketingWorkflowStartInput {
  workspaceId: string;
  objective: string;
  channels: CustomerChannel[];
  startsOn: string;
  idempotencyKey: string;
}

export interface CustomerMarketingWorkflowResumeInput {
  workspaceId: string;
  runId: string;
  expectedRevision: number;
}

export interface CustomerMarketingWorkflowReviewInput {
  workspaceId: string;
  runId: string;
  decision: 'approve' | 'reject';
  expectedRevision: number;
}

export interface CustomerMarketingWorkflowState {
  status: CustomerMarketingBridgeStatus;
  run: RemoteMarketingWorkflowRun | null;
  duplicate?: boolean;
}

export type CustomerMarketingInvitationCreateState =
  | { status: 'created'; invitation: RemoteMarketingInvitation; inviteToken: string }
  | {
    status: 'local' | 'forbidden' | 'conflict' | 'unavailable';
    invitation: null;
    inviteToken: null;
  };

export type CustomerMarketingInvitationAcceptanceState =
  | { status: 'accepted'; workspaceId: string; role: CustomerRole }
  | {
    status: 'local' | 'forbidden' | 'not_found' | 'conflict' | 'quota_exceeded' | 'unavailable';
    workspaceId: null;
    role: null;
  };

export type CustomerMarketingQuotaReservation =
  | { status: 'local'; quota: null }
  | { status: 'reserved'; duplicate: boolean; quota: RemoteMarketingQuota }
  | { status: 'quota_exceeded' | 'forbidden' | 'plan_required' | 'unavailable'; quota: null };

export interface CustomerMarketingResourceListState {
  status: CustomerMarketingBridgeStatus;
  resources: CustomerMarketingResource[];
}

export interface CustomerMarketingAnalyticsState {
  status: CustomerMarketingBridgeStatus;
  report: CustomerMarketingAnalyticsReport | null;
}

export interface CustomerMarketingResourceState {
  status: CustomerMarketingBridgeStatus;
  resource: CustomerMarketingResource | null;
  duplicate?: boolean;
}

export interface CustomerMarketingResourceArchiveState {
  status: CustomerMarketingBridgeStatus;
  deleted: boolean;
}

export interface CustomerMarketingResourceAuditState {
  status: CustomerMarketingBridgeStatus;
  receipts: CustomerMarketingResourceAuditReceiptV1[];
}

export interface CustomerMarketingAssetContentUploadInput {
  workspaceId: string;
  resourceId: string;
  mimeType: string;
  sizeBytes: number;
  checksum: string;
  body: ReadableStream<Uint8Array>;
}

export interface CustomerMarketingAssetContentUploadState {
  status: CustomerMarketingBridgeStatus;
  outcome: 'uploaded' | 'replayed' | null;
  reconciliationRequired: boolean;
  reason?: string;
}

export interface RemoteCustomerMarketingLegacyImportReceipt {
  receiptId: string;
  workspaceId: string;
  manifestDigest: string;
  status: 'applied';
  duplicate: boolean;
  schemaVersion: 'izzi-auto-post-migration.v1';
  mapperVersion: string;
  counts: {
    campaigns: number;
    content: number;
    accountReconnectTasks: number;
    mediaReuploadTasks: number;
    scheduleReconnectTasks: number;
    recordReviewTasks: number;
  };
  occurredAt: string;
  receiptDigest: string;
}

export interface CustomerMarketingLegacyImportGatewayInput {
  workspaceId: string;
  manifestDigest: string;
  bytes: Uint8Array;
}

export interface CustomerMarketingLegacyImportPostState {
  status: CustomerMarketingBridgeStatus;
  receipt: RemoteCustomerMarketingLegacyImportReceipt | null;
  reconciliationRequired: boolean;
}

export interface CustomerMarketingLegacyImportReceiptState {
  status: CustomerMarketingBridgeStatus;
  receipt: RemoteCustomerMarketingLegacyImportReceipt | null;
}

export interface CustomerMarketingResourceGatewayCreateInput {
  workspaceId: string;
  idempotencyKey: string;
  resource: CustomerMarketingResourceCreateInput;
}

export type CustomerMarketingResourceGatewayUpdateInput = CustomerMarketingResourceUpdateInput & {
  workspaceId: string;
};

export type CustomerMarketingResourceGatewayReviewInput = CustomerMarketingResourceReviewInput & {
  workspaceId: string;
};

export type CustomerMarketingResourceGatewayArchiveInput = CustomerMarketingResourceArchiveInput & {
  workspaceId: string;
};

export interface CustomerMarketingWorkspaceGateway {
  getBridgeHealth?(): CustomerMarketingBridgeHealth;
  getCurrent(preferredWorkspaceId?: string): Promise<CustomerMarketingWorkspaceState>;
  ensureWorkspace(input: EnsureCustomerMarketingWorkspaceInput): Promise<CustomerMarketingWorkspaceState>;
  getCapabilities(workspaceId: string): Promise<CustomerMarketingCapabilityCatalogState>;
  getProfile(workspaceId: string): Promise<CustomerMarketingProfileState>;
  updateProfile(input: CustomerMarketingProfileUpdateInput): Promise<CustomerMarketingProfileState>;
  reserveQuota(input: CustomerMarketingQuotaReservationInput): Promise<CustomerMarketingQuotaReservation>;
  listMembers(workspaceId: string): Promise<CustomerMarketingMembersState>;
  updateMemberRole(input: CustomerMarketingMemberRoleUpdateInput): Promise<CustomerMarketingMemberUpdateState>;
  createInvitation(input: CustomerMarketingInvitationCreateInput): Promise<CustomerMarketingInvitationCreateState>;
  acceptInvitation(inviteToken: string): Promise<CustomerMarketingInvitationAcceptanceState>;
  listMarketingResources(workspaceId: string, kind: CustomerMarketingResourceKind): Promise<CustomerMarketingResourceListState>;
  listMarketingCalendar(workspaceId: string, input?: CustomerMarketingCalendarInput): Promise<CustomerMarketingResourceListState>;
  getMarketingAnalytics(workspaceId: string, input: CustomerMarketingAnalyticsWindow): Promise<CustomerMarketingAnalyticsState>;
  getMarketingResource(workspaceId: string, kind: CustomerMarketingResourceKind, resourceId: string): Promise<CustomerMarketingResourceState>;
  createMarketingResource(input: CustomerMarketingResourceGatewayCreateInput): Promise<CustomerMarketingResourceState>;
  uploadMarketingAssetContent?(
    input: CustomerMarketingAssetContentUploadInput,
  ): Promise<CustomerMarketingAssetContentUploadState>;
  importLegacyAutoPost?(
    input: CustomerMarketingLegacyImportGatewayInput,
  ): Promise<CustomerMarketingLegacyImportPostState>;
  getLegacyAutoPostImportReceipt?(
    workspaceId: string,
    manifestDigest: string,
  ): Promise<CustomerMarketingLegacyImportReceiptState>;
  updateMarketingResource(input: CustomerMarketingResourceGatewayUpdateInput): Promise<CustomerMarketingResourceState>;
  reviewMarketingResource(input: CustomerMarketingResourceGatewayReviewInput): Promise<CustomerMarketingResourceState>;
  archiveMarketingResource(input: CustomerMarketingResourceGatewayArchiveInput): Promise<CustomerMarketingResourceArchiveState>;
  listMarketingResourceAudit?(
    workspaceId: string,
    kind: CustomerMarketingResourceAuditKind,
    resourceId: string,
  ): Promise<CustomerMarketingResourceAuditState>;
  startSevenDayWorkflow?(input: CustomerMarketingWorkflowStartInput): Promise<CustomerMarketingWorkflowState>;
  getSevenDayWorkflow?(workspaceId: string, runId: string): Promise<CustomerMarketingWorkflowState>;
  resumeSevenDayWorkflow?(input: CustomerMarketingWorkflowResumeInput): Promise<CustomerMarketingWorkflowState>;
  reviewSevenDayWorkflow?(input: CustomerMarketingWorkflowReviewInput): Promise<CustomerMarketingWorkflowState>;
  deepReview?(input: CustomerMarketingDeepReviewGatewayInput): Promise<CustomerMarketingDeepReviewGatewayResult>;
}

export interface CustomerMarketingDeepReviewGatewayInput {
  workspaceId: string;
  /** Single-use idempotency key; a new one for every question. */
  requestId: string;
  question: string;
}

export type CustomerMarketingDeepReviewGatewayResult =
  | CustomerMarketingDeepReviewAnswer
  | Omit<CustomerMarketingDeepReviewFailure, 'error'>;

interface AuthTokenProvider {
  getAccessToken(): Promise<string | null>;
  /** True when no token is available only because the auth server could not be reached. */
  isSessionRefreshUnavailable?(): boolean;
}

interface ClientOptions {
  baseUrl?: string;
  enabled?: boolean;
  timeoutMs?: number;
  assetUploadTimeoutMs?: number;
  /** A deep-review answer can take about 2 minutes on the server; the default request timeout is 6 s. */
  deepReviewTimeoutMs?: number;
  /** Optional RAM-only TTL (ms) & in-flight coalescing for workspace/profile/capability reads. Default 0 (off). */
  currentCacheMs?: number;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VIDEO_CONTENT_TYPE_PATTERN = /^video\/[a-z0-9.+-]+$/;
const MAX_MARKETING_ASSET_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_LEGACY_IMPORT_BODY_BYTES = 8 * 1024 * 1024;
const MAX_LEGACY_IMPORT_RESPONSE_BYTES = 32 * 1024;
const MAX_DEEP_REVIEW_RESPONSE_BYTES = 256 * 1024;
const DEEP_REVIEW_DIAGNOSTIC_PATH = '/api/marketing/workspaces/:workspaceId/deep-review';
const MAX_LEGACY_IMPORT_RECEIPT_COUNT = 70_000;
const LEGACY_IMPORT_SCHEMA_VERSION = 'izzi-auto-post-migration.v1';
const LEGACY_IMPORT_RECEIPT_DIGEST_PREFIX = 'native-marketing-legacy-import-receipt:v1';
const MARKETING_ASSET_UPLOAD_BLOCK_REASONS = new Set([
  'invalid_request',
  'feature_disabled',
  'dependency_unavailable',
  'workspace_forbidden',
  'asset_not_found',
  'asset_not_writable',
  'metadata_mismatch',
  'resource_changed',
  'checksum_mismatch',
  'storage_rejected',
  'storage_conflict',
  'storage_state_uncertain',
  'cleanup_required',
]);
const REVIEWED_MARKETING_API_ORIGINS = new Set([
  'https://api.izziapi.com',
  'https://marketing-staging.izziapi.com',
]);
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;
const ROLES = new Set<CustomerRole>(['owner', 'manager', 'editor', 'reviewer', 'viewer']);
const ASSIGNABLE_ROLES = new Set<CustomerAssignableRole>(['manager', 'editor', 'reviewer', 'viewer']);
const MEMBER_STATUSES = new Set<CustomerWorkspaceMemberStatus>(['active', 'suspended']);
const INVITATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,256}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OBJECTIVES = new Set<CustomerObjective>([
  'brand_awareness', 'engagement', 'traffic', 'leads', 'revenue', 'launch', 'community',
]);
const CHANNELS = new Set<CustomerChannel>([
  'facebook', 'tiktok', 'instagram', 'youtube', 'website', 'email',
  'crm', 'ads', 'telegram', 'x', 'seo',
]);
const AUTOMATION_MODES = new Set<CustomerAutomationMode>([
  'copilot', 'semi_autonomous', 'guardrailed_autonomous',
]);
const CAPABILITY_CATEGORIES = new Set<CustomerCapabilityCategory>([
  'strategy', 'content', 'social', 'creative', 'analytics', 'automation', 'research', 'customer_support',
]);
const CAPABILITY_PERMISSIONS = new Set<CustomerCapabilityPermission>([
  'view', 'edit', 'execute', 'approve', 'manage',
]);
const CAPABILITY_STABILITIES = new Set<CustomerCapabilityStability>([
  'stable', 'beta', 'preview',
]);
const MARKETING_PLANS = new Set<CustomerMarketingPlan>([
  'free', 'starter', 'pro', 'max', 'ultra',
]);
const WORKFLOW_STEP_KEYS = new Set<RemoteMarketingWorkflowStep['stepKey']>([
  'brief', 'strategy', 'content_drafts', 'brand_guardian', 'customer_approval',
]);
const WORKFLOW_CAPABILITY_IDS = new Set<RemoteMarketingWorkflowStep['capabilityId']>([
  'ai-marketing-director', 'strategy-planning', 'content-studio', 'brand-guardian', 'approval-center',
]);
const WORKFLOW_STEP_STATUSES = new Set<RemoteMarketingWorkflowStep['status']>([
  'pending', 'running', 'completed', 'awaiting_approval', 'approved', 'rejected', 'failed',
]);
const WORKFLOW_STATUSES = new Set<RemoteMarketingWorkflowRun['status']>([
  'queued', 'running', 'awaiting_customer_approval', 'approved', 'rejected', 'failed',
]);
const GENERATION_STATES = new Set<RemoteSevenDayGenerationState>([
  'pending', 'reserved', 'generating', 'complete', 'failed',
]);
// Advertised on seven-day workflow requests so the backend includes
// contentGenerationState. A backend that predates the field ignores the header;
// a backend that postdates it withholds the field unless we send this, which is
// what lets an OLD client keep receiving the legacy key set. Must match the
// backend token in marketingWorkflows.ts.
const CLIENT_CAPABILITIES_HEADER = 'X-Izzi-Client-Capabilities';
const SEVEN_DAY_GENERATION_CAPABILITY = 'seven-day-generation-state';
const WORKFLOW_RESOURCE_KINDS = new Set<RemoteMarketingWorkflowArtifact['resource']['kind']>(['campaign', 'content']);
const WORKFLOW_RESOURCE_STATUSES = new Set<RemoteMarketingWorkflowArtifact['resource']['status']>([
  'draft', 'in_review', 'approved', 'rejected', 'archived',
]);
const CAPABILITY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CAPABILITY_EXTENSION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,159}$/;
const CAPABILITY_RESPONSE_FIELDS = new Set<string>([
  'workspaceId', 'revision', 'capabilities',
]);
const CAPABILITY_PUBLIC_FIELDS = new Set<string>([
  'id', 'name', 'description', 'category', 'role', 'source', 'automationModes',
  'requiredIntegrations', 'minimumPlan', 'permission', 'stability',
  'creditEstimate', 'inputs', 'outputs', 'extensionId',
  // Backend release metadata (since backend 07d9f8c); validated, not exposed to the renderer.
  'status', 'metering',
]);
const CAPABILITY_RELEASE_STATUSES = new Set<string>(['live', 'coming_next']);
const CAPABILITY_CREDIT_FIELDS = new Set<string>(['minimum', 'maximum', 'unit']);
const MARKETING_RESOURCE_KINDS = new Set<CustomerMarketingResourceKind>([
  'campaign', 'content', 'asset', 'knowledge',
]);
const MARKETING_RESOURCE_STATUSES = new Set<CustomerMarketingResource['status']>([
  'draft', 'in_review', 'approved', 'rejected', 'archived',
]);
const MARKETING_RESOURCE_COLLECTIONS: Record<CustomerMarketingResourceKind, string> = {
  campaign: 'campaigns',
  content: 'content',
  asset: 'assets',
  knowledge: 'knowledge',
};
const MARKETING_CHANNEL_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MARKETING_MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const MARKETING_CHECKSUM_PATTERN = /^[0-9a-f]{32,128}$/i;
const MARKETING_IDEMPOTENCY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PRIVATE_MARKETING_KEYS = new Set([
  'workspaceid', 'actorid', 'actoruserid', 'idempotencykey', 'storagepath',
  'storagenamespace', 'namespace', 'token', 'accesstoken', 'refreshtoken',
  'proto', 'prototype', 'constructor',
]);
const MARKETING_RESOURCE_FIELDS: Record<CustomerMarketingResourceKind, readonly string[]> = {
  campaign: ['title', 'metadata', 'description', 'objective', 'startsAt', 'endsAt'],
  content: ['title', 'metadata', 'body', 'channel', 'scheduledAt', 'campaignId'],
  asset: ['title', 'metadata', 'mimeType', 'sizeBytes', 'altText', 'checksum'],
  knowledge: ['title', 'metadata', 'body', 'sourceUrl'],
};
const MARKETING_RESOURCE_BASE_FIELDS = [
  'id', 'workspaceId', 'kind', 'status', 'revision', 'title', 'metadata', 'createdAt', 'updatedAt',
] as const;
const MARKETING_AUDIT_KINDS = new Set<CustomerMarketingResourceAuditKind>(['campaign', 'content']);
const MARKETING_AUDIT_ACTIONS = new Set<string>([
  'resource.review.submitted', 'resource.review.approved', 'resource.review.rejected',
] as const);
const MARKETING_AUDIT_RECEIPT_FIELDS = [
  'id', 'workspace_id', 'resource_id', 'post_id', 'action', 'detail', 'receipt_hash', 'occurred_at',
] as const;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const MAX_MARKETING_AUDIT_RECEIPTS = 200;
const MAX_MARKETING_ANALYTICS_WINDOW_MS = 366 * 24 * 60 * 60 * 1_000;
const MARKETING_ANALYTICS_OMITTED_METRICS = [
  'impressions', 'reach', 'clicks', 'conversions', 'revenue',
] as const;

const PROFILE_TEXT_LIMITS = {
  business: { name: 120, industry: 120, website: 240, offer: 600, region: 120 },
  brand: { logoUrl: 500, primaryColor: 24, accentColor: 24, font: 80, tone: 160, guidelines: 800 },
  audience: { segments: 400, needs: 500, painPoints: 500, behaviors: 500, market: 160 },
} as const;

function ownValue(raw: unknown, key: string): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const object = raw as Record<string, unknown>;
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

function ownObject(raw: unknown, key: string): Record<string, unknown> | null {
  const value = ownValue(raw, key);
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function ownArray(raw: unknown, key: string): unknown[] {
  const value = ownValue(raw, key);
  return Array.isArray(value) ? value : [];
}

function textValue(raw: unknown, key: string): string {
  const value = ownValue(raw, key);
  return typeof value === 'string' ? value : '';
}

function hasOnlyOwnKeys(raw: unknown, allowed: ReadonlySet<string>): boolean {
  return raw !== null
    && typeof raw === 'object'
    && !Array.isArray(raw)
    && Object.keys(raw).every((key) => allowed.has(key));
}

function recordValue(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : null;
}

function exactRecord(raw: unknown, keys: readonly string[]): Record<string, unknown> | null {
  const record = recordValue(raw);
  if (!record) return null;
  const ownKeys = Object.keys(record);
  return ownKeys.length === keys.length
    && ownKeys.every((key) => keys.includes(key))
    && keys.every((key) => Object.hasOwn(record, key))
    ? record
    : null;
}

/**
 * Like `exactRecord`, but tolerates a named set of keys the server may or may not
 * send yet. Unknown keys are still rejected, so the strict posture that keeps
 * unexpected fields out of the renderer is unchanged.
 *
 * This exists because `exactRecord` compares key *counts*: a purely additive
 * server field turns every payload into `null`, which reads to the client as "no
 * run" rather than "newer server". A field that is genuinely optional during a
 * rollout has to be expressible without loosening the check for everything else.
 */
function exactRecordWithOptional(
  raw: unknown,
  required: readonly string[],
  optional: readonly string[],
): Record<string, unknown> | null {
  const record = recordValue(raw);
  if (!record) return null;
  const ownKeys = Object.keys(record);
  return ownKeys.every((key) => required.includes(key) || optional.includes(key))
    && required.every((key) => Object.hasOwn(record, key))
    ? record
    : null;
}

function subsetRecord(raw: unknown, keys: readonly string[]): Record<string, unknown> | null {
  const record = recordValue(raw);
  const ownKeys = record ? Object.keys(record) : [];
  return record && ownKeys.length > 0 && ownKeys.every((key) => keys.includes(key)) ? record : null;
}

function validIso(value: unknown): value is string {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && !Number.isNaN(Date.parse(value));
}

function validUtcIso(value: unknown): value is string {
  return validIso(value) && value.endsWith('Z');
}

async function boundedLegacyImportJson(
  response: Response,
  maxBytes = MAX_LEGACY_IMPORT_RESPONSE_BYTES,
): Promise<unknown | null> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const normalized = contentLength.trim();
    if (!/^(?:0|[1-9]\d*)$/.test(normalized)
      || !Number.isSafeInteger(Number(normalized))
      || Number(normalized) > maxBytes) {
      try { await response.body?.cancel(); } catch { /* Best-effort response cleanup. */ }
      return null;
    }
  }

  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel(); } catch { /* Best-effort response cleanup. */ }
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8')) as unknown;
  } catch {
    return null;
  } finally {
    try { reader.releaseLock(); } catch { /* Reader may already be released by the runtime. */ }
  }
}

function validLegacyImportReceiptCount(value: unknown): value is number {
  return Number.isSafeInteger(value)
    && (value as number) >= 0
    && (value as number) <= MAX_LEGACY_IMPORT_RECEIPT_COUNT;
}

function legacyImportReceiptDigest(receipt: RemoteCustomerMarketingLegacyImportReceipt): string {
  return createHash('sha256').update([
    LEGACY_IMPORT_RECEIPT_DIGEST_PREFIX,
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
}

function parseLegacyImportReceiptEnvelope(
  value: unknown,
  expectedWorkspaceId: string,
  expectedManifestDigest: string,
): RemoteCustomerMarketingLegacyImportReceipt | null {
  const envelope = exactRecord(value, ['workspaceId', 'manifestDigest', 'receipt']);
  if (
    !envelope
    || envelope.workspaceId !== expectedWorkspaceId
    || envelope.manifestDigest !== expectedManifestDigest
  ) return null;
  const receipt = exactRecord(envelope.receipt, [
    'receiptId',
    'workspaceId',
    'manifestDigest',
    'status',
    'duplicate',
    'schemaVersion',
    'mapperVersion',
    'counts',
    'occurredAt',
    'receiptDigest',
  ]);
  const counts = receipt ? exactRecord(receipt.counts, [
    'campaigns',
    'content',
    'accountReconnectTasks',
    'mediaReuploadTasks',
    'scheduleReconnectTasks',
    'recordReviewTasks',
  ]) : null;
  if (
    !receipt
    || !counts
    || typeof receipt.receiptId !== 'string'
    || !UUID_PATTERN.test(receipt.receiptId)
    || receipt.workspaceId !== expectedWorkspaceId
    || receipt.manifestDigest !== expectedManifestDigest
    || receipt.status !== 'applied'
    || typeof receipt.duplicate !== 'boolean'
    || receipt.schemaVersion !== LEGACY_IMPORT_SCHEMA_VERSION
    || typeof receipt.mapperVersion !== 'string'
    || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(receipt.mapperVersion)
    || !validUtcIso(receipt.occurredAt)
    || typeof receipt.receiptDigest !== 'string'
    || !SHA256_PATTERN.test(receipt.receiptDigest)
    || !Object.values(counts).every(validLegacyImportReceiptCount)
  ) return null;

  const parsed: RemoteCustomerMarketingLegacyImportReceipt = {
    receiptId: receipt.receiptId,
    workspaceId: expectedWorkspaceId,
    manifestDigest: expectedManifestDigest,
    status: 'applied',
    duplicate: receipt.duplicate,
    schemaVersion: LEGACY_IMPORT_SCHEMA_VERSION,
    mapperVersion: receipt.mapperVersion,
    counts: counts as unknown as RemoteCustomerMarketingLegacyImportReceipt['counts'],
    occurredAt: receipt.occurredAt,
    receiptDigest: receipt.receiptDigest,
  };
  return parsed.receiptDigest === legacyImportReceiptDigest(parsed) ? parsed : null;
}

function validNullableText(value: unknown, maxLength: number): value is string | null {
  return value === null || (typeof value === 'string' && value.length <= maxLength);
}

function validNullableIso(value: unknown): value is string | null {
  return value === null || validIso(value);
}

function validHttpUrl(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== 'string') return false;
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizedPrivateKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

function parseMarketingMetadata(value: unknown): Record<string, string | number | boolean | null> | null {
  const metadata = recordValue(value);
  if (!metadata || Object.keys(metadata).length > 30) return null;
  const parsed: Array<[string, string | number | boolean | null]> = [];
  for (const [key, item] of Object.entries(metadata)) {
    if (PRIVATE_MARKETING_KEYS.has(normalizedPrivateKey(key))) return null;
    if (item !== null && typeof item !== 'string' && typeof item !== 'boolean'
      && !(typeof item === 'number' && Number.isFinite(item))) return null;
    parsed.push([key, item as string | number | boolean | null]);
  }
  return Object.fromEntries(parsed);
}

function validMarketingField(kind: CustomerMarketingResourceKind, key: string, value: unknown): boolean {
  if (key === 'title') return typeof value === 'string' && value.length >= 1 && value.length <= 160;
  if (key === 'metadata') return parseMarketingMetadata(value) !== null;
  if (kind === 'campaign') {
    if (key === 'description') return validNullableText(value, 4_000);
    if (key === 'objective') return validNullableText(value, 240);
    if (key === 'startsAt' || key === 'endsAt') return validNullableIso(value);
  }
  if (kind === 'content') {
    if (key === 'body') return typeof value === 'string' && value.length <= 32_000;
    if (key === 'channel') return typeof value === 'string' && MARKETING_CHANNEL_PATTERN.test(value);
    if (key === 'scheduledAt') return validNullableIso(value);
    if (key === 'campaignId') return value === null || (typeof value === 'string' && UUID_PATTERN.test(value));
  }
  if (kind === 'asset') {
    if (key === 'mimeType') return typeof value === 'string' && MARKETING_MIME_PATTERN.test(value);
    if (key === 'sizeBytes') return Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= 50 * 1024 * 1024;
    if (key === 'altText') return validNullableText(value, 1_000);
    if (key === 'checksum') return value === null || (typeof value === 'string' && MARKETING_CHECKSUM_PATTERN.test(value));
  }
  if (kind === 'knowledge') {
    if (key === 'body') return typeof value === 'string' && value.length <= 64_000;
    if (key === 'sourceUrl') return validHttpUrl(value);
  }
  return false;
}

function cloneMarketingFields(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [
    key,
    key === 'metadata' ? parseMarketingMetadata(value) : value,
  ]));
}

export function parseMarketingResourceKind(value: unknown): CustomerMarketingResourceKind | null {
  return typeof value === 'string' && MARKETING_RESOURCE_KINDS.has(value as CustomerMarketingResourceKind)
    ? value as CustomerMarketingResourceKind
    : null;
}

export function parseMarketingResourceCreateInput(value: unknown): CustomerMarketingResourceCreateInput | null {
  const record = recordValue(value);
  const kind = record ? parseMarketingResourceKind(record.kind) : null;
  if (!kind) return null;
  const fields = MARKETING_RESOURCE_FIELDS[kind];
  const exact = exactRecord(record, ['kind', ...fields]);
  if (!exact || fields.some((key) => !validMarketingField(kind, key, exact[key]))) return null;
  return { kind, ...cloneMarketingFields(Object.fromEntries(fields.map((key) => [key, exact[key]]))) } as CustomerMarketingResourceCreateInput;
}

export function parseMarketingResourceUpdateInput(value: unknown): CustomerMarketingResourceUpdateInput | null {
  const record = exactRecord(value, ['kind', 'resourceId', 'expectedRevision', 'patch']);
  const kind = record ? parseMarketingResourceKind(record.kind) : null;
  if (!record || !kind || typeof record.resourceId !== 'string' || !UUID_PATTERN.test(record.resourceId)
    || !Number.isSafeInteger(record.expectedRevision) || Number(record.expectedRevision) < 0) return null;
  const patch = subsetRecord(record.patch, MARKETING_RESOURCE_FIELDS[kind]);
  if (!patch || Object.entries(patch).some(([key, item]) => !validMarketingField(kind, key, item))) return null;
  return {
    kind,
    resourceId: record.resourceId,
    expectedRevision: record.expectedRevision,
    patch: cloneMarketingFields(patch),
  } as CustomerMarketingResourceUpdateInput;
}

export function parseMarketingResourceReviewInput(value: unknown): CustomerMarketingResourceReviewInput | null {
  const record = exactRecord(value, ['kind', 'resourceId', 'action', 'expectedRevision']);
  if (!record || (record.kind !== 'campaign' && record.kind !== 'content')
    || typeof record.resourceId !== 'string' || !UUID_PATTERN.test(record.resourceId)
    || (record.action !== 'submit' && record.action !== 'approve' && record.action !== 'reject')
    || !Number.isSafeInteger(record.expectedRevision) || Number(record.expectedRevision) < 0) return null;
  return record as unknown as CustomerMarketingResourceReviewInput;
}

export function parseMarketingResourceArchiveInput(value: unknown): CustomerMarketingResourceArchiveInput | null {
  const record = exactRecord(value, ['kind', 'resourceId', 'expectedRevision']);
  const kind = record ? parseMarketingResourceKind(record.kind) : null;
  if (!record || !kind || typeof record.resourceId !== 'string' || !UUID_PATTERN.test(record.resourceId)
    || !Number.isSafeInteger(record.expectedRevision) || Number(record.expectedRevision) < 0) return null;
  return { kind, resourceId: record.resourceId, expectedRevision: Number(record.expectedRevision) };
}

export function parseMarketingCalendarInput(value: unknown): CustomerMarketingCalendarInput | null {
  const record = exactRecord(value, ['from', 'to']);
  if (!record || !validIso(record.from) || !validIso(record.to)
    || Date.parse(record.from) > Date.parse(record.to)) return null;
  return { from: record.from, to: record.to };
}

export function parseMarketingAnalyticsWindow(value: unknown): CustomerMarketingAnalyticsWindow | null {
  const record = exactRecord(value, ['from', 'to']);
  if (!record || !validUtcIso(record.from) || !validUtcIso(record.to)) return null;
  const from = Date.parse(record.from);
  const to = Date.parse(record.to);
  if (from > to || to - from > MAX_MARKETING_ANALYTICS_WINDOW_MS) return null;
  return { from: record.from, to: record.to };
}

function validAnalyticsCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseAnalyticsKindCounts(value: unknown): CustomerMarketingAnalyticsReport['activity']['byKind'] | null {
  const record = exactRecord(value, ['campaign', 'content', 'asset', 'knowledge']);
  if (!record || !validAnalyticsCount(record.campaign) || !validAnalyticsCount(record.content)
    || !validAnalyticsCount(record.asset) || !validAnalyticsCount(record.knowledge)) return null;
  return {
    campaign: record.campaign,
    content: record.content,
    asset: record.asset,
    knowledge: record.knowledge,
  };
}

function parseAnalyticsStatusCounts(value: unknown): CustomerMarketingAnalyticsReport['activity']['byStatus'] | null {
  const record = exactRecord(value, ['draft', 'inReview', 'approved', 'rejected', 'archived']);
  if (!record || !validAnalyticsCount(record.draft) || !validAnalyticsCount(record.inReview)
    || !validAnalyticsCount(record.approved) || !validAnalyticsCount(record.rejected)
    || !validAnalyticsCount(record.archived)) return null;
  return {
    draft: record.draft,
    inReview: record.inReview,
    approved: record.approved,
    rejected: record.rejected,
    archived: record.archived,
  };
}

function countTotal(counts: object): number {
  return Object.values(counts).reduce((total, count) => total + count, 0);
}

function parseMarketingAnalyticsEnvelope(
  value: unknown,
  expectedWorkspaceId: string,
  expectedWindow: CustomerMarketingAnalyticsWindow,
): CustomerMarketingAnalyticsReport | null {
  const envelope = exactRecord(value, ['workspaceId', 'report']);
  const report = envelope ? exactRecord(envelope.report, [
    'source', 'generatedAt', 'window', 'inventory', 'activity', 'schedule', 'attribution', 'dataAvailability',
  ]) : null;
  if (!envelope || envelope.workspaceId !== expectedWorkspaceId || !report
    || report.source !== 'marketing_resources' || !validUtcIso(report.generatedAt)) return null;

  const window = exactRecord(report.window, ['from', 'to', 'timeZone', 'activityBasis', 'scheduleBasis']);
  if (!window || window.from !== expectedWindow.from || window.to !== expectedWindow.to
    || window.timeZone !== 'UTC' || window.activityBasis !== 'resource_updated_at'
    || window.scheduleBasis !== 'content_scheduled_at') return null;

  const inventory = exactRecord(report.inventory, ['total', 'campaigns', 'content', 'assets', 'knowledge']);
  if (!inventory || !validAnalyticsCount(inventory.total) || !validAnalyticsCount(inventory.campaigns)
    || !validAnalyticsCount(inventory.content) || !validAnalyticsCount(inventory.assets)
    || !validAnalyticsCount(inventory.knowledge)
    || inventory.total !== inventory.campaigns + inventory.content + inventory.assets + inventory.knowledge) return null;

  const activity = exactRecord(report.activity, ['updatedInWindow', 'byKind', 'byStatus']);
  const activityByKind = activity ? parseAnalyticsKindCounts(activity.byKind) : null;
  const activityByStatus = activity ? parseAnalyticsStatusCounts(activity.byStatus) : null;
  if (!activity || !validAnalyticsCount(activity.updatedInWindow) || !activityByKind || !activityByStatus
    || activity.updatedInWindow !== countTotal(activityByKind)
    || activity.updatedInWindow !== countTotal(activityByStatus)
    || activity.updatedInWindow > inventory.total) return null;

  const schedule = exactRecord(report.schedule, ['contentScheduledInWindow', 'byChannel', 'byStatus']);
  const scheduleByStatus = schedule ? parseAnalyticsStatusCounts(schedule.byStatus) : null;
  if (!schedule || !validAnalyticsCount(schedule.contentScheduledInWindow)
    || !Array.isArray(schedule.byChannel) || schedule.byChannel.length > 64 || !scheduleByStatus) return null;
  const channels = new Set<string>();
  const byChannel: CustomerMarketingAnalyticsReport['schedule']['byChannel'] = [];
  for (const item of schedule.byChannel) {
    const row = exactRecord(item, ['channel', 'count']);
    if (!row || typeof row.channel !== 'string' || !MARKETING_CHANNEL_PATTERN.test(row.channel)
      || !validAnalyticsCount(row.count) || channels.has(row.channel)) return null;
    channels.add(row.channel);
    byChannel.push({ channel: row.channel, count: row.count });
  }
  if (schedule.contentScheduledInWindow !== byChannel.reduce((total, item) => total + item.count, 0)
    || schedule.contentScheduledInWindow !== countTotal(scheduleByStatus)
    || schedule.contentScheduledInWindow > inventory.content) return null;

  const attribution = exactRecord(report.attribution, [
    'model', 'basis', 'contentConsidered', 'attributedContent', 'unattributedContent',
    'unresolvedCampaignLinks', 'campaigns',
  ]);
  if (!attribution || attribution.model !== 'direct_campaign_id' || attribution.basis !== 'content_updated_at'
    || !validAnalyticsCount(attribution.contentConsidered) || !validAnalyticsCount(attribution.attributedContent)
    || !validAnalyticsCount(attribution.unattributedContent) || !validAnalyticsCount(attribution.unresolvedCampaignLinks)
    || !Array.isArray(attribution.campaigns) || attribution.campaigns.length > 5_000
    || attribution.contentConsidered !== attribution.attributedContent + attribution.unattributedContent + attribution.unresolvedCampaignLinks
    || attribution.contentConsidered !== activityByKind.content) return null;
  const campaignIds = new Set<string>();
  const campaigns: CustomerMarketingAnalyticsReport['attribution']['campaigns'] = [];
  for (const item of attribution.campaigns) {
    const row = exactRecord(item, ['campaignId', 'title', 'contentCount', 'scheduledContentCount']);
    if (!row || typeof row.campaignId !== 'string' || !UUID_PATTERN.test(row.campaignId)
      || campaignIds.has(row.campaignId) || typeof row.title !== 'string' || row.title.length < 1 || row.title.length > 160
      || !validAnalyticsCount(row.contentCount) || !validAnalyticsCount(row.scheduledContentCount)
      || row.scheduledContentCount > row.contentCount) return null;
    campaignIds.add(row.campaignId);
    campaigns.push({
      campaignId: row.campaignId,
      title: row.title,
      contentCount: row.contentCount,
      scheduledContentCount: row.scheduledContentCount,
    });
  }
  if (campaigns.reduce((total, item) => total + item.contentCount, 0) !== attribution.attributedContent
    || campaigns.reduce((total, item) => total + item.scheduledContentCount, 0) > schedule.contentScheduledInWindow) return null;

  const dataAvailability = exactRecord(report.dataAvailability, ['performanceMetrics']);
  const performanceMetrics = dataAvailability
    ? exactRecord(dataAvailability.performanceMetrics, ['status', 'reason', 'omittedMetrics'])
    : null;
  if (!performanceMetrics || performanceMetrics.status !== 'unavailable'
    || typeof performanceMetrics.reason !== 'string' || performanceMetrics.reason.length < 1
    || performanceMetrics.reason.length > 500 || !Array.isArray(performanceMetrics.omittedMetrics)
    || performanceMetrics.omittedMetrics.length !== MARKETING_ANALYTICS_OMITTED_METRICS.length
    || performanceMetrics.omittedMetrics.some((metric, index) => metric !== MARKETING_ANALYTICS_OMITTED_METRICS[index])) return null;

  return {
    source: 'marketing_resources',
    generatedAt: report.generatedAt,
    window: {
      from: expectedWindow.from,
      to: expectedWindow.to,
      timeZone: 'UTC',
      activityBasis: 'resource_updated_at',
      scheduleBasis: 'content_scheduled_at',
    },
    inventory: {
      total: inventory.total,
      campaigns: inventory.campaigns,
      content: inventory.content,
      assets: inventory.assets,
      knowledge: inventory.knowledge,
    },
    activity: { updatedInWindow: activity.updatedInWindow, byKind: activityByKind, byStatus: activityByStatus },
    schedule: { contentScheduledInWindow: schedule.contentScheduledInWindow, byChannel, byStatus: scheduleByStatus },
    attribution: {
      model: 'direct_campaign_id',
      basis: 'content_updated_at',
      contentConsidered: attribution.contentConsidered,
      attributedContent: attribution.attributedContent,
      unattributedContent: attribution.unattributedContent,
      unresolvedCampaignLinks: attribution.unresolvedCampaignLinks,
      campaigns,
    },
    dataAvailability: {
      performanceMetrics: {
        status: 'unavailable',
        reason: performanceMetrics.reason,
        omittedMetrics: [...MARKETING_ANALYTICS_OMITTED_METRICS],
      },
    },
  };
}

function auditAction(value: unknown): CustomerMarketingResourceAuditAction | null {
  if (typeof value !== 'string' || !MARKETING_AUDIT_ACTIONS.has(value)) return null;
  if (value === 'resource.review.submitted') return 'submitted';
  if (value === 'resource.review.approved') return 'approved';
  if (value === 'resource.review.rejected') return 'rejected';
  return null;
}

function parseMarketingAuditReceipt(
  value: unknown,
  expectedWorkspaceId: string,
  expectedKind: CustomerMarketingResourceAuditKind,
  expectedResourceId: string,
): CustomerMarketingResourceAuditReceiptV1 | null {
  const receipt = exactRecord(value, MARKETING_AUDIT_RECEIPT_FIELDS);
  const detail = receipt ? exactRecord(receipt.detail, [
    'fromRevision', 'fromStatus', 'kind', 'reviewAction', 'toRevision', 'toStatus',
  ]) : null;
  const action = receipt ? auditAction(receipt.action) : null;
  const reviewAction = action === 'submitted' ? 'submit' : action === 'approved' ? 'approve' : 'reject';
  if (!receipt || !detail || !action
    || typeof receipt.id !== 'string' || !UUID_PATTERN.test(receipt.id)
    || receipt.workspace_id !== expectedWorkspaceId
    || receipt.resource_id !== expectedResourceId
    || receipt.post_id !== null
    || detail.kind !== expectedKind
    || detail.reviewAction !== reviewAction
    || (detail.fromStatus !== null
      && !MARKETING_RESOURCE_STATUSES.has(detail.fromStatus as CustomerMarketingResourceLifecycleStatus))
    || !MARKETING_RESOURCE_STATUSES.has(detail.toStatus as CustomerMarketingResourceLifecycleStatus)
    || !Number.isSafeInteger(detail.fromRevision) || Number(detail.fromRevision) < 0
    || !Number.isSafeInteger(detail.toRevision) || Number(detail.toRevision) < 0
    || typeof receipt.receipt_hash !== 'string' || !SHA256_HEX_PATTERN.test(receipt.receipt_hash)
    || !validIso(receipt.occurred_at)) return null;

  return {
    id: receipt.id,
    resourceId: expectedResourceId,
    kind: expectedKind,
    action,
    fromStatus: detail.fromStatus as CustomerMarketingResourceLifecycleStatus | null,
    toStatus: detail.toStatus as CustomerMarketingResourceLifecycleStatus,
    revision: detail.toRevision as number,
    reviewerHash: null,
    detail: null,
    occurredAt: receipt.occurred_at,
    receiptDigest: receipt.receipt_hash,
  };
}

function parseMarketingAuditEnvelope(
  value: unknown,
  expectedWorkspaceId: string,
  expectedKind: CustomerMarketingResourceAuditKind,
  expectedResourceId: string,
): CustomerMarketingResourceAuditReceiptV1[] | null {
  const envelope = exactRecord(value, ['success', 'workspaceId', 'resourceId', 'receipts']);
  if (!envelope || envelope.success !== true || envelope.workspaceId !== expectedWorkspaceId || envelope.resourceId !== expectedResourceId
    || !Array.isArray(envelope.receipts) || envelope.receipts.length > MAX_MARKETING_AUDIT_RECEIPTS) return null;
  const receipts = envelope.receipts.map((item) => parseMarketingAuditReceipt(
    item,
    expectedWorkspaceId,
    expectedKind,
    expectedResourceId,
  ));
  if (receipts.some((receipt) => receipt === null)) return null;
  const parsed = receipts as CustomerMarketingResourceAuditReceiptV1[];
  return new Set(parsed.map((receipt) => receipt.id)).size === parsed.length ? parsed : null;
}

export function parseMarketingResourceAuditInput(value: unknown): CustomerMarketingResourceAuditInput | null {
  const record = exactRecord(value, ['kind', 'resourceId']);
  if (!record || !MARKETING_AUDIT_KINDS.has(record.kind as CustomerMarketingResourceAuditKind)
    || typeof record.resourceId !== 'string' || !UUID_PATTERN.test(record.resourceId)) return null;
  return { kind: record.kind as CustomerMarketingResourceAuditKind, resourceId: record.resourceId };
}

function parseMarketingResource(
  value: unknown,
  expectedWorkspaceId: string,
  expectedKind?: CustomerMarketingResourceKind,
  expectedResourceId?: string,
): CustomerMarketingResource | null {
  const candidate = recordValue(value);
  const kind = candidate ? parseMarketingResourceKind(candidate.kind) : null;
  if (!candidate || !kind || (expectedKind && kind !== expectedKind)) return null;
  const resource = exactRecord(candidate, [...MARKETING_RESOURCE_BASE_FIELDS, ...MARKETING_RESOURCE_FIELDS[kind].slice(2)]);
  if (!resource || resource.workspaceId !== expectedWorkspaceId || (expectedResourceId && resource.id !== expectedResourceId)
    || typeof resource.id !== 'string' || !UUID_PATTERN.test(resource.id)
    || !MARKETING_RESOURCE_STATUSES.has(resource.status as CustomerMarketingResource['status'])
    || !Number.isSafeInteger(resource.revision) || Number(resource.revision) < 0
    || !validMarketingField(kind, 'title', resource.title)
    || parseMarketingMetadata(resource.metadata) === null
    || !validIso(resource.createdAt) || !validIso(resource.updatedAt)
    || MARKETING_RESOURCE_FIELDS[kind].slice(2).some((key) => !validMarketingField(kind, key, resource[key]))) return null;
  return {
    ...resource,
    kind,
    metadata: parseMarketingMetadata(resource.metadata),
  } as CustomerMarketingResource;
}

function parseMarketingListEnvelope(
  value: unknown,
  expectedWorkspaceId: string,
  expectedKind?: CustomerMarketingResourceKind,
): CustomerMarketingResource[] | null {
  const envelope = exactRecord(value, ['workspaceId', 'resources']);
  if (!envelope || envelope.workspaceId !== expectedWorkspaceId || !Array.isArray(envelope.resources)) return null;
  const resources = envelope.resources.map((resource) => parseMarketingResource(
    resource,
    expectedWorkspaceId,
    expectedKind,
  ));
  return resources.some((resource) => resource === null) ? null : resources as CustomerMarketingResource[];
}

function parseSevenDayWorkflowRun(value: unknown, expectedWorkspaceId: string): RemoteMarketingWorkflowRun | null {
  const run = exactRecordWithOptional(value, [
    'id', 'workspaceId', 'workflowKey', 'status', 'revision', 'objective', 'channels', 'startsOn',
    'planSnapshot', 'currentStep', 'steps', 'artifacts', 'approval', 'createdAt', 'updatedAt',
  ], ['contentGenerationState']);
  if (!run || run.workspaceId !== expectedWorkspaceId
    || typeof run.id !== 'string' || !UUID_PATTERN.test(run.id)
    || run.workflowKey !== 'seven_day_content_v1'
    || !WORKFLOW_STATUSES.has(run.status as RemoteMarketingWorkflowRun['status'])
    || !Number.isSafeInteger(run.revision) || Number(run.revision) < 0
    || typeof run.objective !== 'string' || run.objective.length < 1 || run.objective.length > 500
    || !Array.isArray(run.channels) || run.channels.length < 1 || run.channels.length > 7
    || run.channels.some((channel) => !CHANNELS.has(channel as CustomerChannel))
    || typeof run.startsOn !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/.test(run.startsOn)
    || Number.isNaN(Date.parse(`${run.startsOn}T00:00:00Z`))
    || !MARKETING_PLANS.has(run.planSnapshot as CustomerMarketingPlan)
    || !Number.isInteger(run.currentStep) || Number(run.currentStep) < 0 || Number(run.currentStep) > 4
    // Absent is allowed during rollout; present must be a state we understand. An
    // unrecognised value is rejected rather than passed through, so a future
    // server state is never rendered as if the client knew what it meant.
    || (Object.hasOwn(run, 'contentGenerationState')
      && !GENERATION_STATES.has(run.contentGenerationState as RemoteSevenDayGenerationState))
    || !Array.isArray(run.steps) || run.steps.length !== 5
    || !Array.isArray(run.artifacts) || run.artifacts.length > 8
    || (run.approval !== null && recordValue(run.approval) === null)
    || !validIso(run.createdAt) || !validIso(run.updatedAt)) return null;

  const steps = run.steps.map((value): RemoteMarketingWorkflowStep | null => {
    const step = exactRecord(value, ['ordinal', 'stepKey', 'capabilityId', 'status', 'startedAt', 'completedAt']);
    if (!step || !Number.isInteger(step.ordinal) || Number(step.ordinal) < 1 || Number(step.ordinal) > 5
      || !WORKFLOW_STEP_KEYS.has(step.stepKey as RemoteMarketingWorkflowStep['stepKey'])
      || !WORKFLOW_CAPABILITY_IDS.has(step.capabilityId as RemoteMarketingWorkflowStep['capabilityId'])
      || !WORKFLOW_STEP_STATUSES.has(step.status as RemoteMarketingWorkflowStep['status'])
      || (step.startedAt !== null && !validIso(step.startedAt))
      || (step.completedAt !== null && !validIso(step.completedAt))) return null;
    return {
      ordinal: step.ordinal as number,
      stepKey: step.stepKey as RemoteMarketingWorkflowStep['stepKey'],
      capabilityId: step.capabilityId as RemoteMarketingWorkflowStep['capabilityId'],
      status: step.status as RemoteMarketingWorkflowStep['status'],
      startedAt: step.startedAt as string | null,
      completedAt: step.completedAt as string | null,
    };
  });
  if (steps.some((step) => step === null)) return null;

  const artifacts = run.artifacts.map((value): RemoteMarketingWorkflowArtifact | null => {
    const artifact = exactRecord(value, ['artifactRole', 'dayIndex', 'resource']);
    const resource = artifact ? exactRecord(artifact.resource, [
      'id', 'workspaceId', 'kind', 'status', 'revision', 'title', 'scheduledAt',
    ]) : null;
    if (!artifact || !resource || (artifact.artifactRole !== 'campaign' && artifact.artifactRole !== 'daily_content')
      || !Number.isInteger(artifact.dayIndex) || Number(artifact.dayIndex) < 0 || Number(artifact.dayIndex) > 7
      || typeof resource.id !== 'string' || !UUID_PATTERN.test(resource.id)
      || resource.workspaceId !== expectedWorkspaceId
      || !WORKFLOW_RESOURCE_KINDS.has(resource.kind as RemoteMarketingWorkflowArtifact['resource']['kind'])
      || !WORKFLOW_RESOURCE_STATUSES.has(resource.status as RemoteMarketingWorkflowArtifact['resource']['status'])
      || !Number.isSafeInteger(resource.revision) || Number(resource.revision) < 0
      || typeof resource.title !== 'string' || resource.title.length < 1 || resource.title.length > 160
      || (resource.scheduledAt !== null && !validIso(resource.scheduledAt))) return null;
    return {
      artifactRole: artifact.artifactRole as RemoteMarketingWorkflowArtifact['artifactRole'],
      dayIndex: artifact.dayIndex as number,
      resource: {
        id: resource.id as string,
        workspaceId: resource.workspaceId as string,
        kind: resource.kind as RemoteMarketingWorkflowArtifact['resource']['kind'],
        status: resource.status as RemoteMarketingWorkflowArtifact['resource']['status'],
        revision: resource.revision as number,
        title: resource.title as string,
        scheduledAt: resource.scheduledAt as string | null,
      },
    };
  });
  if (artifacts.some((artifact) => artifact === null)) return null;

  let approval: RemoteMarketingWorkflowRun['approval'] = null;
  if (run.approval !== null) {
    const candidate = exactRecord(run.approval, ['status', 'requestedAt', 'decidedAt']);
    if (!candidate || !['pending', 'approved', 'rejected'].includes(String(candidate.status))
      || !validIso(candidate.requestedAt)
      || (candidate.decidedAt !== null && !validIso(candidate.decidedAt))) return null;
    approval = candidate as RemoteMarketingWorkflowRun['approval'];
  }

  return {
    id: run.id as string,
    workspaceId: run.workspaceId as string,
    workflowKey: 'seven_day_content_v1',
    status: run.status as RemoteMarketingWorkflowRun['status'],
    revision: run.revision as number,
    objective: run.objective as string,
    channels: run.channels as CustomerChannel[],
    startsOn: run.startsOn as string,
    planSnapshot: run.planSnapshot as RemoteMarketingWorkflowRun['planSnapshot'],
    currentStep: run.currentStep as number,
    // Explicitly null when the server did not send it, never a guessed 'pending'.
    contentGenerationState: Object.hasOwn(run, 'contentGenerationState')
      ? run.contentGenerationState as RemoteSevenDayGenerationState
      : null,
    steps: steps as RemoteMarketingWorkflowStep[],
    artifacts: artifacts as RemoteMarketingWorkflowArtifact[],
    approval,
    createdAt: run.createdAt as string,
    updatedAt: run.updatedAt as string,
  };
}

function parseSevenDayWorkflowEnvelope(
  value: unknown,
  expectedWorkspaceId: string,
  expectedKeys: readonly string[],
): CustomerMarketingWorkflowState {
  const envelope = exactRecord(value, expectedKeys);
  const run = envelope ? parseSevenDayWorkflowRun(envelope.run, expectedWorkspaceId) : null;
  if (!envelope || envelope.workspaceId !== expectedWorkspaceId || !run
    || (expectedKeys.includes('duplicate') && typeof envelope.duplicate !== 'boolean')) {
    return { status: 'unavailable', run: null };
  }
  return {
    status: 'synced',
    run,
    ...(expectedKeys.includes('duplicate') ? { duplicate: envelope.duplicate as boolean } : {}),
  };
}

function parseMarketingResourceEnvelope(
  value: unknown,
  keys: readonly string[],
  expectedWorkspaceId: string,
  expectedKind: CustomerMarketingResourceKind,
  expectedResourceId?: string,
): { resource: CustomerMarketingResource; duplicate?: boolean } | null {
  const envelope = exactRecord(value, keys);
  if (!envelope || envelope.workspaceId !== expectedWorkspaceId) return null;
  const resource = parseMarketingResource(envelope.resource, expectedWorkspaceId, expectedKind, expectedResourceId);
  if (!resource) return null;
  if (keys.includes('duplicate') && typeof envelope.duplicate !== 'boolean') return null;
  return { resource, ...(keys.includes('duplicate') ? { duplicate: envelope.duplicate as boolean } : {}) };
}

function marketingFailureStatus(status?: number): Exclude<CustomerMarketingBridgeStatus, 'synced' | 'local'> {
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'quota_exceeded';
  return 'unavailable';
}

function marketingAssetUploadFailureStatus(
  status?: number,
): Exclude<CustomerMarketingBridgeStatus, 'synced' | 'local'> {
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'quota_exceeded';
  return 'unavailable';
}

function numberValue(raw: unknown, key: string): number {
  const value = ownValue(raw, key);
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseQuota(raw: unknown): RemoteMarketingQuota | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    creditsLimit: numberValue(raw, 'credits_limit'),
    creditsUsed: numberValue(raw, 'credits_used'),
  };
}

function parseEnvelope(raw: unknown): RemoteMarketingWorkspace | null {
  const workspace = ownObject(raw, 'workspace');
  const membership = ownObject(raw, 'membership');
  if (!workspace || !membership) return null;

  const id = textValue(workspace, 'id');
  const name = textValue(workspace, 'name');
  const roleValue = textValue(membership, 'role') as CustomerRole;
  if (!UUID_PATTERN.test(id) || !name || !ROLES.has(roleValue)) return null;

  const quotaRaw = ownObject(raw, 'quota');
  return {
    id,
    name,
    role: roleValue,
    plan: textValue(workspace, 'plan') || 'free',
    quota: parseQuota(quotaRaw),
  };
}

function parseMember(raw: unknown): RemoteMarketingMember | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const userId = textValue(raw, 'userId');
  const email = textValue(raw, 'email');
  const role = textValue(raw, 'role') as CustomerRole;
  const status = textValue(raw, 'status') as CustomerWorkspaceMemberStatus;
  const joinedAt = textValue(raw, 'joinedAt');
  const updatedAt = textValue(raw, 'updatedAt');
  if (
    !UUID_PATTERN.test(userId)
    || !email
    || email.length > 320
    || !ROLES.has(role)
    || !MEMBER_STATUSES.has(status)
    || !joinedAt
    || !updatedAt
  ) return null;
  return { userId, email, role, status, joinedAt, updatedAt };
}

function isIsoDate(value: string): boolean {
  return value.length > 0 && !Number.isNaN(Date.parse(value));
}

function capabilityText(raw: unknown, key: string, maxLength: number): string | null {
  const value = ownValue(raw, key);
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && value.trim() === value
    ? value
    : null;
}

function parseCapability(raw: unknown): CustomerCapability | null {
  if (!hasOnlyOwnKeys(raw, CAPABILITY_PUBLIC_FIELDS)) return null;
  const id = capabilityText(raw, 'id', 64);
  const name = capabilityText(raw, 'name', 160);
  const description = capabilityText(raw, 'description', 1_000);
  const category = textValue(raw, 'category') as CustomerCapabilityCategory;
  const role = capabilityText(raw, 'role', 160);
  const source = textValue(raw, 'source') as CustomerCapability['source'];
  const minimumPlan = textValue(raw, 'minimumPlan') as CustomerMarketingPlan;
  const permission = textValue(raw, 'permission') as CustomerCapabilityPermission;
  const stability = textValue(raw, 'stability') as CustomerCapabilityStability;
  const rawExtensionId = ownValue(raw, 'extensionId');
  const extensionId = typeof rawExtensionId === 'string' ? rawExtensionId : '';
  const releaseStatus = ownValue(raw, 'status');
  const metering = ownValue(raw, 'metering');
  const automationModes = parseProfileEnumList(
    ownValue(raw, 'automationModes'),
    AUTOMATION_MODES,
    AUTOMATION_MODES.size,
  );
  const requiredIntegrations = parseProfileStringList(
    ownValue(raw, 'requiredIntegrations'),
    20,
    120,
  );
  const inputs = parseProfileStringList(ownValue(raw, 'inputs'), 30, 160);
  const outputs = parseProfileStringList(ownValue(raw, 'outputs'), 30, 160);
  const creditEstimate = ownObject(raw, 'creditEstimate');
  if (!creditEstimate || !hasOnlyOwnKeys(creditEstimate, CAPABILITY_CREDIT_FIELDS)) return null;
  const minimum = creditEstimate ? ownValue(creditEstimate, 'minimum') : null;
  const maximum = creditEstimate ? ownValue(creditEstimate, 'maximum') : null;
  const unit = creditEstimate ? textValue(creditEstimate, 'unit') : '';
  if (
    !id
    || !CAPABILITY_ID_PATTERN.test(id)
    || !name
    || !description
    || !CAPABILITY_CATEGORIES.has(category)
    || !role
    || (source !== 'core' && source !== 'extension')
    || !MARKETING_PLANS.has(minimumPlan)
    || !CAPABILITY_PERMISSIONS.has(permission)
    || !CAPABILITY_STABILITIES.has(stability)
    || !automationModes
    || !requiredIntegrations
    || requiredIntegrations.some((item) => item.trim() !== item)
    || !inputs
    || !outputs
    || inputs.some((item) => item.trim() !== item)
    || outputs.some((item) => item.trim() !== item)
    || typeof minimum !== 'number'
    || !Number.isFinite(minimum)
    || minimum < 0
    || typeof maximum !== 'number'
    || !Number.isFinite(maximum)
    || maximum < minimum
    || maximum > 1_000_000
    || unit !== 'credits_per_run'
    || (source === 'extension' && !CAPABILITY_EXTENSION_ID_PATTERN.test(extensionId))
    || (source === 'core' && rawExtensionId !== undefined)
    || (releaseStatus !== undefined
      && (typeof releaseStatus !== 'string' || !CAPABILITY_RELEASE_STATUSES.has(releaseStatus)))
    || (metering !== undefined && metering !== 'tokens')
  ) return null;
  return {
    id,
    name,
    description,
    category,
    role,
    source,
    status: 'available',
    automationModes,
    requiredIntegrations,
    minimumPlan,
    permission,
    stability,
    creditEstimate: { minimum, maximum, unit },
    inputs,
    outputs,
    ...(source === 'extension' ? { extensionId } : {}),
  };
}

function parseCapabilityCatalog(
  raw: unknown,
  expectedWorkspaceId: string,
): { revision: number; capabilities: CustomerCapability[] } | null {
  if (!hasOnlyOwnKeys(raw, CAPABILITY_RESPONSE_FIELDS)) return null;
  if (textValue(raw, 'workspaceId') !== expectedWorkspaceId) return null;
  const revision = ownValue(raw, 'revision');
  const rawCapabilities = ownValue(raw, 'capabilities');
  if (
    typeof revision !== 'number'
    || !Number.isSafeInteger(revision)
    || revision <= 0
    || !Array.isArray(rawCapabilities)
  ) return null;
  if (rawCapabilities.length > 200) return null;
  const capabilities = rawCapabilities.map(parseCapability);
  if (capabilities.some((capability) => capability === null)) return null;
  const parsed = capabilities as CustomerCapability[];
  if (new Set(parsed.map((capability) => capability.id)).size !== parsed.length) return null;
  return { revision, capabilities: parsed };
}

function parseInvitation(
  raw: unknown,
  expectedEmail: string,
  expectedRole: CustomerAssignableRole,
): RemoteMarketingInvitation | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = textValue(raw, 'id');
  const email = textValue(raw, 'email');
  const role = textValue(raw, 'role') as CustomerAssignableRole;
  const expiresAt = textValue(raw, 'expires_at');
  const createdAt = textValue(raw, 'created_at');
  if (
    !UUID_PATTERN.test(id)
    || email !== expectedEmail
    || role !== expectedRole
    || !ASSIGNABLE_ROLES.has(role)
    || !isIsoDate(expiresAt)
    || !isIsoDate(createdAt)
  ) return null;
  return { id, email, role, expiresAt, createdAt };
}
function parseProfileText(
  raw: Record<string, unknown>,
  key: string,
  maxLength: number,
): string | null {
  const value = ownValue(raw, key);
  if (value === undefined) return null;
  return typeof value === 'string' && value.length <= maxLength ? value : null;
}

function parseProfileTextFields<T extends Record<string, number>>(
  raw: Record<string, unknown>,
  limits: T,
): { [K in keyof T]: string } | null {
  const parsed: Record<string, string> = {};
  for (const [key, maxLength] of Object.entries(limits)) {
    const value = parseProfileText(raw, key, maxLength);
    if (value === null) return null;
    parsed[key] = value;
  }
  return parsed as { [K in keyof T]: string };
}

function parseProfileStringList(
  value: unknown,
  maxItems: number,
  itemMaxLength: number,
): string[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const parsed = value.filter((item): item is string => (
    typeof item === 'string'
    && item.length >= 1
    && item.length <= itemMaxLength
  ));
  if (parsed.length !== value.length || new Set(parsed).size !== parsed.length) return null;
  return [...parsed];
}

function isEmptyOrHttpUrl(value: string): boolean {
  if (value === '') return true;
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function parseProfileEnumList<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  maxItems: number,
): T[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const parsed = value.filter((item): item is T => typeof item === 'string' && allowed.has(item as T));
  if (parsed.length !== value.length || new Set(parsed).size !== parsed.length) return null;
  return parsed;
}

function parseProfileEnvelope(raw: unknown, expectedWorkspaceId: string): RemoteMarketingProfile | null {
  if (textValue(raw, 'workspaceId') !== expectedWorkspaceId) return null;
  const profile = ownObject(raw, 'profile');
  const businessRaw = profile ? ownObject(profile, 'business') : null;
  const brandRaw = profile ? ownObject(profile, 'brand') : null;
  const audienceRaw = profile ? ownObject(profile, 'audience') : null;
  if (!profile || !businessRaw || !brandRaw || !audienceRaw) return null;

  const businessText = parseProfileTextFields(businessRaw, PROFILE_TEXT_LIMITS.business);
  const brandText = parseProfileTextFields(brandRaw, PROFILE_TEXT_LIMITS.brand);
  const audienceText = parseProfileTextFields(audienceRaw, PROFILE_TEXT_LIMITS.audience);
  const wordsToUse = parseProfileStringList(ownValue(brandRaw, 'wordsToUse'), 12, 160);
  const wordsToAvoid = parseProfileStringList(ownValue(brandRaw, 'wordsToAvoid'), 12, 160);
  const objectives = parseProfileEnumList(ownValue(profile, 'objectives'), OBJECTIVES, OBJECTIVES.size);
  const channels = parseProfileEnumList(ownValue(profile, 'channels'), CHANNELS, CHANNELS.size);
  const resources = parseProfileStringList(ownValue(profile, 'resources'), 20, 240);
  const completedStepsValue = ownValue(profile, 'completedSteps');
  const completedSteps = Array.isArray(completedStepsValue)
    && completedStepsValue.length <= 7
    && completedStepsValue.every((step) => Number.isInteger(step) && step >= 1 && step <= 7)
    && new Set(completedStepsValue).size === completedStepsValue.length
    ? [...completedStepsValue] as number[]
    : null;
  const rawAutomationMode = textValue(profile, 'automationMode');
  const automationMode = rawAutomationMode === 'guarded_autonomous'
    ? 'guardrailed_autonomous'
    : rawAutomationMode as CustomerAutomationMode;
  const completed = ownValue(profile, 'completed');
  const revision = ownValue(profile, 'revision');
  const updatedAt = textValue(profile, 'updatedAt');
  const derivedCompleted = completedSteps?.length === 7;

  if (
    !businessText
    || !brandText
    || !audienceText
    || !wordsToUse
    || !wordsToAvoid
    || !objectives
    || !channels
    || !resources
    || !completedSteps
    || !isEmptyOrHttpUrl(businessText.website)
    || !isEmptyOrHttpUrl(brandText.logoUrl)
    || !HEX_COLOR_PATTERN.test(brandText.primaryColor)
    || !HEX_COLOR_PATTERN.test(brandText.accentColor)
    || !AUTOMATION_MODES.has(automationMode)
    || typeof completed !== 'boolean'
    || completed !== derivedCompleted
    || typeof revision !== 'number'
    || !Number.isSafeInteger(revision)
    || revision < 0
    || !updatedAt
    || Number.isNaN(Date.parse(updatedAt))
  ) return null;

  return {
    workspaceId: expectedWorkspaceId,
    business: businessText as unknown as CustomerBusinessProfile,
    brand: {
      ...brandText,
      wordsToUse,
      wordsToAvoid,
    } as CustomerBrandProfile,
    audience: audienceText as unknown as CustomerAudienceProfile,
    objectives,
    channels,
    resources,
    automationMode,
    completedSteps,
    completed,
    revision,
    updatedAt,
  };
}

/**
 * Known deep-review failures. All but billing_unavailable are decided before any charge.
 * The backend sends the same billing_unavailable response before any hold (quote, FX, owner
 * lookup) and when posting the charge fails after the answer, so it cannot say whether credit
 * was used; the service words it neutrally (check the balance) instead of "may have been charged".
 */
function deepReviewRejection(status: number, code: string): CustomerMarketingDeepReviewFailureReason | null {
  if (status === 400) return 'bad_request';
  if (status === 401) return 'auth_required';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 402 && code === 'insufficient_credits') return 'insufficient_credits';
  if (status === 409) return 'duplicate_request';
  if (status === 429) return 'rate_limited';
  if (status === 502 && code === 'answer_withheld') return 'answer_withheld';
  if (status === 503 && (code === 'agent_unavailable' || code === 'billing_unavailable')) return code;
  return null;
}

function deepReviewCreditDetails(error: unknown): { requiredCredits?: number; availableCredits?: number } {
  const details: { requiredCredits?: number; availableCredits?: number } = {};
  for (const key of ['requiredCredits', 'availableCredits'] as const) {
    const value = ownValue(error, key);
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) details[key] = value;
  }
  return details;
}

function parseDeepReviewAnswer(payload: unknown): CustomerMarketingDeepReviewAnswer | null {
  const answer = ownValue(payload, 'answer');
  const credits = ownObject(payload, 'credits');
  const charged = credits ? ownValue(credits, 'charged') : undefined;
  const internal = credits ? ownValue(credits, 'internal') : undefined;
  if (
    typeof answer !== 'string'
    || !answer.trim()
    || typeof charged !== 'number'
    || !Number.isFinite(charged)
    || charged < 0
    || typeof internal !== 'boolean'
  ) return null;
  return { ok: true, answer, creditsCharged: charged, creditsInternal: internal };
}

export class CustomerMarketingWorkspaceClient implements CustomerMarketingWorkspaceGateway {
  private readonly baseUrl: string;
  private readonly enabled: boolean;
  private readonly configurationValid: boolean;
  private readonly timeoutMs: number;
  private readonly assetUploadTimeoutMs: number;
  private readonly deepReviewTimeoutMs: number;
  private readonly currentCacheMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private bridgeHealth: CustomerMarketingBridgeHealth;
  private cachedTokenHash: string | null = null;
  private readonly currentCache = new Map<string, { at: number; value: CustomerMarketingWorkspaceState }>();
  private readonly inFlightCurrent = new Map<string, Promise<CustomerMarketingWorkspaceState>>();
  private readonly capabilitiesCache = new Map<string, { at: number; value: CustomerMarketingCapabilityCatalogState }>();
  private readonly inFlightCapabilities = new Map<string, Promise<CustomerMarketingCapabilityCatalogState>>();
  private readonly profileCache = new Map<string, { at: number; value: CustomerMarketingProfileState }>();
  private readonly inFlightProfile = new Map<string, Promise<CustomerMarketingProfileState>>();

  constructor(
    private readonly auth: AuthTokenProvider,
    options: ClientOptions = {},
  ) {
    const env = options.env ?? process.env;
    const configuredUrl = env.STARIZZI_CUSTOMER_MARKETING_API_URL?.trim().replace(/\/$/, '');
    this.baseUrl = (options.baseUrl ?? configuredUrl ?? IZZI_API_BASE).replace(/\/$/, '');
    // Opt-out rather than opt-in: the flag was never set in any build, so the reviewed
    // production origin above could never be reached. `false` remains an explicit kill
    // switch; the reviewed-origin check below still guards every request.
    const enabledFlag = env.STARIZZI_CUSTOMER_MARKETING_API_ENABLED?.trim().toLowerCase();
    this.enabled = options.enabled ?? enabledFlag !== 'false';
    this.configurationValid = options.baseUrl !== undefined
      || options.enabled !== undefined
      || REVIEWED_MARKETING_API_ORIGINS.has(configuredUrl ?? IZZI_API_BASE);
    this.timeoutMs = options.timeoutMs ?? 6_000;
    this.assetUploadTimeoutMs = options.assetUploadTimeoutMs ?? 120_000;
    // Above the server's worst case: gateway answer 120 s + gateway metadata 5 s + credit ledger.
    this.deepReviewTimeoutMs = options.deepReviewTimeoutMs ?? 180_000;
    this.currentCacheMs = typeof options.currentCacheMs === 'number' && Number.isFinite(options.currentCacheMs) && options.currentCacheMs > 0
      ? Math.floor(options.currentCacheMs)
      : 0;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.bridgeHealth = !this.enabled
      ? 'disabled'
      : this.configurationValid
        ? 'backend_unavailable'
        : 'configuration_required';
  }

  getBridgeHealth(): CustomerMarketingBridgeHealth {
    return this.bridgeHealth;
  }

  invalidateReadCache(): void {
    this.cachedTokenHash = null;
    this.currentCache.clear();
    this.inFlightCurrent.clear();
    this.capabilitiesCache.clear();
    this.inFlightCapabilities.clear();
    this.profileCache.clear();
    this.inFlightProfile.clear();
  }

  private resolveCacheToken(token: string): string {
    const hash = createHash('sha256').update(token).digest('hex');
    if (this.cachedTokenHash !== null && this.cachedTokenHash !== hash) {
      this.invalidateReadCache();
    }
    this.cachedTokenHash = hash;
    return hash;
  }

  private cloneWorkspaceState(state: CustomerMarketingWorkspaceState): CustomerMarketingWorkspaceState {
    if (!state.workspace) return { ...state };
    return {
      ...state,
      workspace: {
        ...state.workspace,
        quota: state.workspace.quota ? { ...state.workspace.quota } : null,
      },
    };
  }

  private cloneCapabilityState(state: CustomerMarketingCapabilityCatalogState): CustomerMarketingCapabilityCatalogState {
    return {
      ...state,
      capabilities: state.capabilities.map((cap) => ({ ...cap })),
    };
  }

  private cloneProfileState(state: CustomerMarketingProfileState): CustomerMarketingProfileState {
    if (!state.profile) return { ...state };
    return {
      ...state,
      profile: structuredClone(state.profile),
    };
  }

  async getCurrent(preferredWorkspaceId?: string): Promise<CustomerMarketingWorkspaceState> {
    if (!this.enabled) return { status: 'local', workspace: null };
    if (!this.configurationValid) return { status: 'unavailable', workspace: null };
    if (this.currentCacheMs <= 0) {
      return this.fetchCurrentUncached(preferredWorkspaceId);
    }

    const token = await this.auth.getAccessToken();
    if (!token) {
      this.invalidateReadCache();
      return this.fetchCurrentUncached(preferredWorkspaceId, null);
    }
    const tokenHash = this.resolveCacheToken(token);
    const cacheKey = `${tokenHash}\u0000${preferredWorkspaceId ?? ''}`;
    const cached = this.currentCache.get(cacheKey);
    if (cached && this.now() - cached.at < this.currentCacheMs) {
      return this.cloneWorkspaceState(cached.value);
    }
    const existing = this.inFlightCurrent.get(cacheKey);
    if (existing) {
      return this.cloneWorkspaceState(await existing);
    }

    const run = this.fetchCurrentUncached(preferredWorkspaceId, token)
      .then((state) => {
        if (state.status === 'synced' && this.cachedTokenHash === tokenHash) {
          if (this.currentCache.size >= 16) this.currentCache.clear();
          this.currentCache.set(cacheKey, { at: this.now(), value: this.cloneWorkspaceState(state) });
        }
        return state;
      })
      .finally(() => {
        if (this.inFlightCurrent.get(cacheKey) === run) {
          this.inFlightCurrent.delete(cacheKey);
        }
      });
    this.inFlightCurrent.set(cacheKey, run);
    return this.cloneWorkspaceState(await run);
  }

  private async fetchCurrentUncached(
    preferredWorkspaceId?: string,
    preResolvedToken?: string | null,
  ): Promise<CustomerMarketingWorkspaceState> {
    const result = await this.request('/api/marketing/workspaces', {}, preResolvedToken);
    if (!result.ok) {
      return result.transient
        ? { status: 'unavailable', workspace: null, transient: true }
        : { status: 'unavailable', workspace: null };
    }

    const workspaces = ownArray(result.body, 'workspaces')
      .map(parseEnvelope)
      .filter((workspace): workspace is RemoteMarketingWorkspace => workspace !== null);
    const preferredWorkspace = preferredWorkspaceId
      ? workspaces.find((item) => item.id === preferredWorkspaceId) ?? null
      : null;
    if (preferredWorkspaceId && UUID_PATTERN.test(preferredWorkspaceId) && !preferredWorkspace) {
      return { status: 'unavailable', workspace: null };
    }
    const workspace = preferredWorkspace ?? workspaces[0] ?? null;
    return { status: 'synced', workspace };
  }

  async ensureWorkspace(input: EnsureCustomerMarketingWorkspaceInput): Promise<CustomerMarketingWorkspaceState> {
    const current = await this.getCurrent(input.preferredWorkspaceId);
    if (current.status !== 'synced' || current.workspace) return current;

    this.invalidateReadCache();
    const result = await this.request('/api/marketing/workspaces', {
      method: 'POST',
      body: JSON.stringify({ name: input.name, operatingMode: input.operatingMode }),
    });
    this.invalidateReadCache();
    if (!result.ok) return { status: 'unavailable', workspace: null };

    const envelope = ownObject(result.body, 'workspace');
    const workspace = envelope ? parseEnvelope(envelope) : null;
    return workspace
      ? { status: 'synced', workspace }
      : { status: 'unavailable', workspace: null };
  }

  async getCapabilities(workspaceId: string): Promise<CustomerMarketingCapabilityCatalogState> {
    if (!this.enabled) return { status: 'local', revision: null, capabilities: [] };
    if (!UUID_PATTERN.test(workspaceId)) {
      return { status: 'unavailable', revision: null, capabilities: [] };
    }
    if (this.currentCacheMs <= 0) {
      return this.fetchCapabilitiesUncached(workspaceId);
    }

    const token = await this.auth.getAccessToken();
    if (!token) {
      this.invalidateReadCache();
      return this.fetchCapabilitiesUncached(workspaceId, null);
    }
    const tokenHash = this.resolveCacheToken(token);
    const cacheKey = `${tokenHash}\u0000${workspaceId}`;
    const cached = this.capabilitiesCache.get(cacheKey);
    if (cached && this.now() - cached.at < this.currentCacheMs) {
      return this.cloneCapabilityState(cached.value);
    }
    const existing = this.inFlightCapabilities.get(cacheKey);
    if (existing) {
      return this.cloneCapabilityState(await existing);
    }

    const run = this.fetchCapabilitiesUncached(workspaceId, token)
      .then((state) => {
        if (state.status === 'synced' && this.cachedTokenHash === tokenHash) {
          if (this.capabilitiesCache.size >= 16) this.capabilitiesCache.clear();
          this.capabilitiesCache.set(cacheKey, { at: this.now(), value: this.cloneCapabilityState(state) });
        }
        return state;
      })
      .finally(() => {
        if (this.inFlightCapabilities.get(cacheKey) === run) {
          this.inFlightCapabilities.delete(cacheKey);
        }
      });
    this.inFlightCapabilities.set(cacheKey, run);
    return this.cloneCapabilityState(await run);
  }

  private async fetchCapabilitiesUncached(
    workspaceId: string,
    preResolvedToken?: string | null,
  ): Promise<CustomerMarketingCapabilityCatalogState> {
    const result = await this.request(`/api/marketing/workspaces/${workspaceId}/capabilities`, {}, preResolvedToken);
    if (!result.ok) {
      if (result.status === 403) return { status: 'forbidden', revision: null, capabilities: [] };
      if (result.status === 404) return { status: 'not_found', revision: null, capabilities: [] };
      return { status: 'unavailable', revision: null, capabilities: [] };
    }
    const catalog = parseCapabilityCatalog(result.body, workspaceId);
    return catalog
      ? { status: 'synced', ...catalog }
      : { status: 'unavailable', revision: null, capabilities: [] };
  }

  async getProfile(workspaceId: string): Promise<CustomerMarketingProfileState> {
    if (!this.enabled) return { status: 'local', profile: null };
    if (!UUID_PATTERN.test(workspaceId)) return { status: 'unavailable', profile: null };
    if (this.currentCacheMs <= 0) {
      return this.fetchProfileUncached(workspaceId);
    }

    const token = await this.auth.getAccessToken();
    if (!token) {
      this.invalidateReadCache();
      return this.fetchProfileUncached(workspaceId, null);
    }
    const tokenHash = this.resolveCacheToken(token);
    const cacheKey = `${tokenHash}\u0000${workspaceId}`;
    const cached = this.profileCache.get(cacheKey);
    if (cached && this.now() - cached.at < this.currentCacheMs) {
      return this.cloneProfileState(cached.value);
    }
    const existing = this.inFlightProfile.get(cacheKey);
    if (existing) {
      return this.cloneProfileState(await existing);
    }

    const run = this.fetchProfileUncached(workspaceId, token)
      .then((state) => {
        if (state.status === 'synced' && this.cachedTokenHash === tokenHash) {
          if (this.profileCache.size >= 16) this.profileCache.clear();
          this.profileCache.set(cacheKey, { at: this.now(), value: this.cloneProfileState(state) });
        }
        return state;
      })
      .finally(() => {
        if (this.inFlightProfile.get(cacheKey) === run) {
          this.inFlightProfile.delete(cacheKey);
        }
      });
    this.inFlightProfile.set(cacheKey, run);
    return this.cloneProfileState(await run);
  }

  private async fetchProfileUncached(
    workspaceId: string,
    preResolvedToken?: string | null,
  ): Promise<CustomerMarketingProfileState> {
    const result = await this.request(`/api/marketing/workspaces/${workspaceId}/profile`, {}, preResolvedToken);
    if (!result.ok) {
      if (result.status === 403) return { status: 'forbidden', profile: null };
      if (result.status === 404) return { status: 'not_found', profile: null };
      return { status: 'unavailable', profile: null };
    }
    const profile = parseProfileEnvelope(result.body, workspaceId);
    return profile
      ? { status: 'synced', profile }
      : { status: 'unavailable', profile: null };
  }

  async updateProfile(
    input: CustomerMarketingProfileUpdateInput,
  ): Promise<CustomerMarketingProfileState> {
    if (!this.enabled) return { status: 'local', profile: null };
    if (
      !UUID_PATTERN.test(input.workspaceId)
      || !Number.isSafeInteger(input.expectedRevision)
      || input.expectedRevision < 0
    ) return { status: 'unavailable', profile: null };

    this.invalidateReadCache();
    const profile = input.profile;
    const result = await this.request(
      `/api/marketing/workspaces/${input.workspaceId}/profile`,
      {
        method: 'PUT',
        body: JSON.stringify({
          expectedRevision: input.expectedRevision,
          business: profile.business,
          brand: profile.brand,
          audience: profile.audience,
          objectives: profile.objectives,
          channels: profile.channels,
          resources: profile.resources,
          automationMode: profile.automationMode === 'guardrailed_autonomous'
            ? 'guarded_autonomous'
            : profile.automationMode,
          completedSteps: profile.completedSteps,
        }),
      },
    );
    this.invalidateReadCache();
    if (!result.ok) {
      if (result.status === 409 && result.code === 'profile_conflict') {
        return { status: 'conflict', profile: null };
      }
      if (result.status === 403) return { status: 'forbidden', profile: null };
      if (result.status === 404) return { status: 'not_found', profile: null };
      return { status: 'unavailable', profile: null };
    }
    const updated = parseProfileEnvelope(result.body, input.workspaceId);
    return updated
      ? { status: 'synced', profile: updated }
      : { status: 'unavailable', profile: null };
  }
  async listMembers(workspaceId: string): Promise<CustomerMarketingMembersState> {
    if (!this.enabled) return { status: 'local', members: [] };
    if (!UUID_PATTERN.test(workspaceId)) return { status: 'unavailable', members: [] };

    const result = await this.request(`/api/marketing/workspaces/${workspaceId}/members`);
    if (!result.ok) {
      return { status: result.status === 403 ? 'forbidden' : 'unavailable', members: [] };
    }
    if (textValue(result.body, 'workspaceId') !== workspaceId) {
      return { status: 'unavailable', members: [] };
    }
    const rawMembers = ownValue(result.body, 'members');
    if (!Array.isArray(rawMembers)) return { status: 'unavailable', members: [] };
    const members = rawMembers.map(parseMember);
    if (members.some((member) => member === null)) return { status: 'unavailable', members: [] };
    return {
      status: 'synced',
      members: members as RemoteMarketingMember[],
    };
  }

  async updateMemberRole(
    input: CustomerMarketingMemberRoleUpdateInput,
  ): Promise<CustomerMarketingMemberUpdateState> {
    if (!this.enabled) return { status: 'local', member: null };
    if (
      !UUID_PATTERN.test(input.workspaceId)
      || !UUID_PATTERN.test(input.memberUserId)
      || !ASSIGNABLE_ROLES.has(input.role)
    ) return { status: 'unavailable', member: null };

    this.invalidateReadCache();
    const result = await this.request(
      `/api/marketing/workspaces/${input.workspaceId}/members/${input.memberUserId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ role: input.role }),
      },
    );
    this.invalidateReadCache();
    if (!result.ok) {
      if (result.status === 403) return { status: 'forbidden', member: null };
      if (result.status === 404) return { status: 'not_found', member: null };
      return { status: 'unavailable', member: null };
    }

    if (textValue(result.body, 'workspaceId') !== input.workspaceId) {
      return { status: 'unavailable', member: null };
    }
    const rawMember = ownObject(result.body, 'member');
    const member = rawMember ? parseMember(rawMember) : null;
    if (!member || member.userId !== input.memberUserId || member.role !== input.role) {
      return { status: 'unavailable', member: null };
    }
    return { status: 'synced', member };
  }

  async createInvitation(
    input: CustomerMarketingInvitationCreateInput,
  ): Promise<CustomerMarketingInvitationCreateState> {
    if (!this.enabled) return { status: 'local', invitation: null, inviteToken: null };
    if (
      !UUID_PATTERN.test(input.workspaceId)
      || typeof input.email !== 'string'
      || input.email.length < 3
      || input.email.length > 320
      || !EMAIL_PATTERN.test(input.email)
      || !ASSIGNABLE_ROLES.has(input.role)
      || !INVITATION_TOKEN_PATTERN.test(input.idempotencyKey)
    ) return { status: 'unavailable', invitation: null, inviteToken: null };

    this.invalidateReadCache();
    const result = await this.request(
      `/api/marketing/workspaces/${input.workspaceId}/invitations`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': input.idempotencyKey },
        body: JSON.stringify({ email: input.email, role: input.role }),
      },
    );
    this.invalidateReadCache();
    if (!result.ok) {
      if (result.status === 403) return { status: 'forbidden', invitation: null, inviteToken: null };
      if (result.status === 409) return { status: 'conflict', invitation: null, inviteToken: null };
      return { status: 'unavailable', invitation: null, inviteToken: null };
    }

    const invitationRaw = ownObject(result.body, 'invitation');
    const invitation = invitationRaw
      ? parseInvitation(invitationRaw, input.email, input.role)
      : null;
    const inviteToken = textValue(result.body, 'inviteToken');
    if (!invitation || !INVITATION_TOKEN_PATTERN.test(inviteToken)) {
      return { status: 'unavailable', invitation: null, inviteToken: null };
    }
    return { status: 'created', invitation, inviteToken };
  }

  async acceptInvitation(inviteToken: string): Promise<CustomerMarketingInvitationAcceptanceState> {
    if (!this.enabled) return { status: 'local', workspaceId: null, role: null };
    if (!INVITATION_TOKEN_PATTERN.test(inviteToken)) {
      return { status: 'unavailable', workspaceId: null, role: null };
    }

    this.invalidateReadCache();
    const result = await this.request('/api/marketing/workspaces/invitations/accept', {
      method: 'POST',
      body: JSON.stringify({ token: inviteToken }),
    });
    this.invalidateReadCache();
    if (!result.ok) {
      if (result.status === 403) return { status: 'forbidden', workspaceId: null, role: null };
      if (result.status === 404) return { status: 'not_found', workspaceId: null, role: null };
      if (result.status === 409) return { status: 'conflict', workspaceId: null, role: null };
      if (result.status === 429) return { status: 'quota_exceeded', workspaceId: null, role: null };
      return { status: 'unavailable', workspaceId: null, role: null };
    }

    const membership = ownObject(result.body, 'membership');
    if (!membership) return { status: 'unavailable', workspaceId: null, role: null };
    const workspaceId = textValue(membership, 'workspace_id');
    const userId = textValue(membership, 'user_id');
    const role = textValue(membership, 'role') as CustomerRole;
    const status = textValue(membership, 'status');
    const joinedAt = textValue(membership, 'joined_at');
    if (
      !UUID_PATTERN.test(workspaceId)
      || !UUID_PATTERN.test(userId)
      || !ROLES.has(role)
      || status !== 'active'
      || !isIsoDate(joinedAt)
    ) return { status: 'unavailable', workspaceId: null, role: null };
    return { status: 'accepted', workspaceId, role };
  }

  async listMarketingResources(
    workspaceId: string,
    kind: CustomerMarketingResourceKind,
  ): Promise<CustomerMarketingResourceListState> {
    if (!this.enabled) return { status: 'local', resources: [] };
    if (!UUID_PATTERN.test(workspaceId) || !MARKETING_RESOURCE_KINDS.has(kind)) {
      return { status: 'unavailable', resources: [] };
    }
    const result = await this.request(
      `/api/marketing/workspaces/${workspaceId}/${MARKETING_RESOURCE_COLLECTIONS[kind]}`,
    );
    if (!result.ok) return { status: marketingFailureStatus(result.status), resources: [] };
    const resources = parseMarketingListEnvelope(result.body, workspaceId, kind);
    return resources
      ? { status: 'synced', resources }
      : { status: 'unavailable', resources: [] };
  }

  async listMarketingCalendar(
    workspaceId: string,
    input?: CustomerMarketingCalendarInput,
  ): Promise<CustomerMarketingResourceListState> {
    if (!this.enabled) return { status: 'local', resources: [] };
    const range = input === undefined ? undefined : parseMarketingCalendarInput(input);
    if (!UUID_PATTERN.test(workspaceId) || input !== undefined && !range) {
      return { status: 'unavailable', resources: [] };
    }
    const query = range
      ? `?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`
      : '';
    const result = await this.request(`/api/marketing/workspaces/${workspaceId}/calendar${query}`);
    if (!result.ok) return { status: marketingFailureStatus(result.status), resources: [] };
    const resources = parseMarketingListEnvelope(result.body, workspaceId);
    return resources
      ? { status: 'synced', resources }
      : { status: 'unavailable', resources: [] };
  }

  async getMarketingAnalytics(
    workspaceId: string,
    input: CustomerMarketingAnalyticsWindow,
  ): Promise<CustomerMarketingAnalyticsState> {
    if (!this.enabled) return { status: 'local', report: null };
    const window = parseMarketingAnalyticsWindow(input);
    if (!UUID_PATTERN.test(workspaceId) || !window) return { status: 'unavailable', report: null };
    const query = `?from=${encodeURIComponent(window.from)}&to=${encodeURIComponent(window.to)}`;
    const result = await this.request(`/api/marketing/workspaces/${workspaceId}/analytics${query}`);
    if (!result.ok) return { status: marketingFailureStatus(result.status), report: null };
    const report = parseMarketingAnalyticsEnvelope(result.body, workspaceId, window);
    return report
      ? { status: 'synced', report }
      : { status: 'unavailable', report: null };
  }

  async getMarketingResource(
    workspaceId: string,
    kind: CustomerMarketingResourceKind,
    resourceId: string,
  ): Promise<CustomerMarketingResourceState> {
    if (!this.enabled) return { status: 'local', resource: null };
    if (!UUID_PATTERN.test(workspaceId) || !MARKETING_RESOURCE_KINDS.has(kind)
      || !UUID_PATTERN.test(resourceId)) return { status: 'unavailable', resource: null };
    const result = await this.request(
      `/api/marketing/workspaces/${workspaceId}/${MARKETING_RESOURCE_COLLECTIONS[kind]}/${resourceId}`,
    );
    if (!result.ok) return { status: marketingFailureStatus(result.status), resource: null };
    const parsed = parseMarketingResourceEnvelope(
      result.body,
      ['workspaceId', 'resource'],
      workspaceId,
      kind,
      resourceId,
    );
    return parsed
      ? { status: 'synced', resource: parsed.resource }
      : { status: 'unavailable', resource: null };
  }

  /**
   * Reads server-owned lifecycle receipts. The route is tenant-scoped by the bearer token,
   * so the response envelope is re-checked against the authoritative workspace id here.
   */
  async listMarketingResourceAudit(
    workspaceId: string,
    kind: CustomerMarketingResourceAuditKind,
    resourceId: string,
  ): Promise<CustomerMarketingResourceAuditState> {
    if (!this.enabled) return { status: 'local', receipts: [] };
    if (!UUID_PATTERN.test(workspaceId) || !MARKETING_AUDIT_KINDS.has(kind)
      || !UUID_PATTERN.test(resourceId)) return { status: 'unavailable', receipts: [] };
    const result = await this.request(
      `/api/marketing/audit?resourceId=${encodeURIComponent(resourceId)}`,
    );
    if (!result.ok) return { status: marketingFailureStatus(result.status), receipts: [] };
    const receipts = parseMarketingAuditEnvelope(result.body, workspaceId, kind, resourceId);
    return receipts
      ? { status: 'synced', receipts }
      : { status: 'unavailable', receipts: [] };
  }

  async importLegacyAutoPost(
    input: CustomerMarketingLegacyImportGatewayInput,
  ): Promise<CustomerMarketingLegacyImportPostState> {
    const failure = (
      status: CustomerMarketingBridgeStatus = 'unavailable',
      reconciliationRequired = false,
    ): CustomerMarketingLegacyImportPostState => ({ status, receipt: null, reconciliationRequired });
    const valid = input != null
      && UUID_PATTERN.test(input.workspaceId)
      && SHA256_PATTERN.test(input.manifestDigest)
      && input.bytes instanceof Uint8Array
      && input.bytes.byteLength > 0
      && input.bytes.byteLength <= MAX_LEGACY_IMPORT_BODY_BYTES
      && createHash('sha256').update(input.bytes).digest('hex') === input.manifestDigest;
    if (!this.enabled) return failure('local');
    if (!valid || !this.configurationValid) return failure();

    let token: string | null = null;
    try {
      token = await this.auth.getAccessToken();
    } catch {
      token = null;
    }
    if (!token || token.length > 8_192) {
      this.bridgeHealth = !token && this.isAuthServerUnavailable() ? 'backend_unavailable' : 'auth_required';
      return failure();
    }

    const requestPath = `/api/marketing/workspaces/${input.workspaceId}/imports/legacy-auto-post`;
    const diagnosticPath = '/api/marketing/workspaces/:workspaceId/imports/legacy-auto-post';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let dispatched = false;
    try {
      const requestInit = {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-Content-SHA256': input.manifestDigest,
          'Idempotency-Key': `legacy-import:${input.manifestDigest}`,
        },
        body: input.bytes,
      } as RequestInit & { cache: 'no-store'; body: Uint8Array };
      dispatched = true;
      const response = await this.fetchImpl(`${this.baseUrl}${requestPath}`, requestInit);
      const payload = await boundedLegacyImportJson(response);
      const receipt = (response.status === 200 || response.status === 201)
        ? parseLegacyImportReceiptEnvelope(payload, input.workspaceId, input.manifestDigest)
        : null;
      if (
        receipt
        && ((response.status === 200 && receipt.duplicate) || (response.status === 201 && !receipt.duplicate))
      ) {
        this.bridgeHealth = 'connected';
        return { status: 'synced', receipt, reconciliationRequired: false };
      }

      if (response.status === 401) this.bridgeHealth = 'auth_required';
      else if (response.status >= 500) this.bridgeHealth = 'backend_unavailable';
      else this.bridgeHealth = 'connected';
      this.logFailure(diagnosticPath, response.status);
      const reconciliationRequired = response.status === 408
        || response.status >= 500
        || (response.status >= 200 && response.status < 300);
      return failure(marketingFailureStatus(response.status), reconciliationRequired);
    } catch {
      this.bridgeHealth = 'backend_unavailable';
      this.logFailure(diagnosticPath);
      return failure('unavailable', dispatched);
    } finally {
      clearTimeout(timer);
    }
  }

  async getLegacyAutoPostImportReceipt(
    workspaceId: string,
    manifestDigest: string,
  ): Promise<CustomerMarketingLegacyImportReceiptState> {
    const failure = (status: CustomerMarketingBridgeStatus = 'unavailable'):
      CustomerMarketingLegacyImportReceiptState => ({ status, receipt: null });
    if (!this.enabled) return failure('local');
    if (
      !this.configurationValid
      || !UUID_PATTERN.test(workspaceId)
      || !SHA256_PATTERN.test(manifestDigest)
    ) return failure();

    let token: string | null = null;
    try {
      token = await this.auth.getAccessToken();
    } catch {
      token = null;
    }
    if (!token || token.length > 8_192) {
      this.bridgeHealth = !token && this.isAuthServerUnavailable() ? 'backend_unavailable' : 'auth_required';
      return failure();
    }

    const requestPath = `/api/marketing/workspaces/${workspaceId}/imports/legacy-auto-post/${manifestDigest}`;
    const diagnosticPath = '/api/marketing/workspaces/:workspaceId/imports/legacy-auto-post/:digest';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const requestInit = {
        method: 'GET',
        redirect: 'error',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      } as RequestInit & { cache: 'no-store' };
      const response = await this.fetchImpl(`${this.baseUrl}${requestPath}`, requestInit);
      const payload = await boundedLegacyImportJson(response);
      if (response.status === 200) {
        const receipt = parseLegacyImportReceiptEnvelope(payload, workspaceId, manifestDigest);
        if (receipt) {
          this.bridgeHealth = 'connected';
          return { status: 'synced', receipt };
        }
      }

      if (response.status === 401) this.bridgeHealth = 'auth_required';
      else if (response.status >= 500) this.bridgeHealth = 'backend_unavailable';
      else this.bridgeHealth = 'connected';
      this.logFailure(diagnosticPath, response.status);
      return failure(marketingFailureStatus(response.status));
    } catch {
      this.bridgeHealth = 'backend_unavailable';
      this.logFailure(diagnosticPath);
      return failure();
    } finally {
      clearTimeout(timer);
    }
  }

  async createMarketingResource(
    input: CustomerMarketingResourceGatewayCreateInput,
  ): Promise<CustomerMarketingResourceState> {
    if (!this.enabled) return { status: 'local', resource: null };
    const resource = parseMarketingResourceCreateInput(input?.resource);
    if (!UUID_PATTERN.test(input?.workspaceId) || !MARKETING_IDEMPOTENCY_PATTERN.test(input?.idempotencyKey)
      || !resource) return { status: 'unavailable', resource: null };
    const { kind, ...body } = resource;
    const result = await this.request(
      `/api/marketing/workspaces/${input.workspaceId}/${MARKETING_RESOURCE_COLLECTIONS[kind]}`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': input.idempotencyKey },
        body: JSON.stringify(body),
      },
    );
    if (!result.ok) return { status: marketingFailureStatus(result.status), resource: null };
    const parsed = parseMarketingResourceEnvelope(
      result.body,
      ['workspaceId', 'resource', 'duplicate'],
      input.workspaceId,
      kind,
    );
    return parsed
      ? { status: 'synced', resource: parsed.resource, duplicate: parsed.duplicate }
      : { status: 'unavailable', resource: null };
  }

  async uploadMarketingAssetContent(
    input: CustomerMarketingAssetContentUploadInput,
  ): Promise<CustomerMarketingAssetContentUploadState> {
    const unavailable = (reconciliationRequired = false): CustomerMarketingAssetContentUploadState => ({
      status: 'unavailable',
      outcome: null,
      reconciliationRequired,
    });
    const valid = input != null
      && UUID_PATTERN.test(input.workspaceId)
      && UUID_PATTERN.test(input.resourceId)
      && VIDEO_CONTENT_TYPE_PATTERN.test(input.mimeType)
      && input.mimeType === input.mimeType.trim().toLowerCase()
      && Number.isSafeInteger(input.sizeBytes)
      && input.sizeBytes > 0
      && input.sizeBytes <= MAX_MARKETING_ASSET_UPLOAD_BYTES
      && SHA256_PATTERN.test(input.checksum)
      && input.body != null
      && typeof input.body.cancel === 'function';
    if (!valid || !this.enabled || !this.configurationValid) {
      try { await input?.body?.cancel(); } catch { /* Best-effort local stream cleanup. */ }
      return !this.enabled
        ? { status: 'local', outcome: null, reconciliationRequired: false }
        : unavailable();
    }

    let token: string | null = null;
    try {
      token = await this.auth.getAccessToken();
    } catch {
      token = null;
    }
    if (!token || token.length > 8_192) {
      this.bridgeHealth = !token && this.isAuthServerUnavailable() ? 'backend_unavailable' : 'auth_required';
      try { await input.body.cancel(); } catch { /* Best-effort local stream cleanup. */ }
      return { status: 'unavailable', outcome: null, reconciliationRequired: false };
    }

    const requestPath = `/api/marketing/assets/${input.workspaceId}/${input.resourceId}/content`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.assetUploadTimeoutMs);
    try {
      const requestInit = {
        method: 'PUT',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': input.mimeType,
          'Content-Length': String(input.sizeBytes),
          'X-Content-SHA256': input.checksum,
        },
        body: input.body,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' };
      const response = await this.fetchImpl(`${this.baseUrl}${requestPath}`, requestInit);
      let payload: Record<string, unknown> | null = null;
      try {
        const text = await response.text();
        if (text.length <= 4_096) {
          const parsed = JSON.parse(text) as unknown;
          if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            payload = parsed as Record<string, unknown>;
          }
        }
      } catch {
        payload = null;
      }

      if (response.ok && payload && (payload.status === 'uploaded' || payload.status === 'replayed')) {
        if (
          payload.workspaceId === input.workspaceId
          && payload.resourceId === input.resourceId
          && payload.checksum === input.checksum
          && payload.sizeBytes === input.sizeBytes
        ) {
          this.bridgeHealth = 'connected';
          return {
            status: 'synced',
            outcome: payload.status,
            reconciliationRequired: false,
          };
        }
      }

      if (!response.ok && payload?.status === 'blocked'
        && typeof payload.reason === 'string'
        && MARKETING_ASSET_UPLOAD_BLOCK_REASONS.has(payload.reason)
        && typeof payload.reconciliationRequired === 'boolean') {
        const status = marketingAssetUploadFailureStatus(response.status);
        this.bridgeHealth = response.status >= 500 ? 'backend_unavailable' : 'connected';
        this.logFailure(requestPath, response.status);
        return {
          status,
          outcome: null,
          reason: payload.reason,
          reconciliationRequired: payload.reconciliationRequired,
        };
      }

      if (response.status === 401) this.bridgeHealth = 'auth_required';
      else if (response.status >= 500) this.bridgeHealth = 'backend_unavailable';
      else this.bridgeHealth = 'connected';
      this.logFailure(requestPath, response.status);
      return {
        status: marketingAssetUploadFailureStatus(response.status),
        outcome: null,
        reconciliationRequired: response.ok || response.status === 409 || response.status >= 500,
      };
    } catch {
      this.bridgeHealth = 'backend_unavailable';
      this.logFailure(requestPath);
      return unavailable(true);
    } finally {
      clearTimeout(timer);
    }
  }

  async updateMarketingResource(
    input: CustomerMarketingResourceGatewayUpdateInput,
  ): Promise<CustomerMarketingResourceState> {
    if (!this.enabled) return { status: 'local', resource: null };
    const parsedInput = parseMarketingResourceUpdateInput({
      kind: input?.kind,
      resourceId: input?.resourceId,
      expectedRevision: input?.expectedRevision,
      patch: input?.patch,
    });
    if (!UUID_PATTERN.test(input?.workspaceId) || !parsedInput) {
      return { status: 'unavailable', resource: null };
    }
    const result = await this.request(
      `/api/marketing/workspaces/${input.workspaceId}/${MARKETING_RESOURCE_COLLECTIONS[parsedInput.kind]}/${parsedInput.resourceId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ expectedRevision: parsedInput.expectedRevision, ...parsedInput.patch }),
      },
    );
    if (!result.ok) return { status: marketingFailureStatus(result.status), resource: null };
    const parsed = parseMarketingResourceEnvelope(
      result.body,
      ['workspaceId', 'resource'],
      input.workspaceId,
      parsedInput.kind,
      parsedInput.resourceId,
    );
    return parsed
      ? { status: 'synced', resource: parsed.resource }
      : { status: 'unavailable', resource: null };
  }

  async reviewMarketingResource(
    input: CustomerMarketingResourceGatewayReviewInput,
  ): Promise<CustomerMarketingResourceState> {
    if (!this.enabled) return { status: 'local', resource: null };
    const parsedInput = parseMarketingResourceReviewInput({
      kind: input?.kind,
      resourceId: input?.resourceId,
      action: input?.action,
      expectedRevision: input?.expectedRevision,
    });
    if (!UUID_PATTERN.test(input?.workspaceId) || !parsedInput) {
      return { status: 'unavailable', resource: null };
    }
    const result = await this.request(
      `/api/marketing/workspaces/${input.workspaceId}/${MARKETING_RESOURCE_COLLECTIONS[parsedInput.kind]}/${parsedInput.resourceId}/review`,
      {
        method: 'POST',
        body: JSON.stringify({
          action: parsedInput.action,
          expectedRevision: parsedInput.expectedRevision,
        }),
      },
    );
    if (!result.ok) return { status: marketingFailureStatus(result.status), resource: null };
    const parsed = parseMarketingResourceEnvelope(
      result.body,
      ['workspaceId', 'resource'],
      input.workspaceId,
      parsedInput.kind,
      parsedInput.resourceId,
    );
    return parsed
      ? { status: 'synced', resource: parsed.resource }
      : { status: 'unavailable', resource: null };
  }

  async archiveMarketingResource(
    input: CustomerMarketingResourceGatewayArchiveInput,
  ): Promise<CustomerMarketingResourceArchiveState> {
    if (!this.enabled) return { status: 'local', deleted: false };
    const parsedInput = parseMarketingResourceArchiveInput({
      kind: input?.kind,
      resourceId: input?.resourceId,
      expectedRevision: input?.expectedRevision,
    });
    if (!UUID_PATTERN.test(input?.workspaceId) || !parsedInput) {
      return { status: 'unavailable', deleted: false };
    }
    const result = await this.request(
      `/api/marketing/workspaces/${input.workspaceId}/${MARKETING_RESOURCE_COLLECTIONS[parsedInput.kind]}/${parsedInput.resourceId}`,
      {
        method: 'DELETE',
        body: JSON.stringify({ expectedRevision: parsedInput.expectedRevision }),
      },
    );
    if (!result.ok) return { status: marketingFailureStatus(result.status), deleted: false };
    const envelope = exactRecord(result.body, ['workspaceId', 'deleted']);
    return envelope?.workspaceId === input.workspaceId && envelope.deleted === true
      ? { status: 'synced', deleted: true }
      : { status: 'unavailable', deleted: false };
  }

  async startSevenDayWorkflow(input: CustomerMarketingWorkflowStartInput): Promise<CustomerMarketingWorkflowState> {
    if (!this.enabled) return { status: 'local', run: null };
    if (!UUID_PATTERN.test(input.workspaceId)
      || typeof input.objective !== 'string' || input.objective.trim().length < 1 || input.objective.length > 500
      || input.channels.length < 1 || input.channels.length > 7
      || input.channels.some((channel) => !CHANNELS.has(channel))
      || new Set(input.channels).size !== input.channels.length
      || !/^\d{4}-\d{2}-\d{2}$/.test(input.startsOn)
      || Number.isNaN(Date.parse(`${input.startsOn}T00:00:00Z`))
      || !/^[A-Za-z0-9._:-]{8,128}$/.test(input.idempotencyKey)) {
      return { status: 'unavailable', run: null };
    }
    const result = await this.request(
      `/api/marketing/workspaces/${input.workspaceId}/workflows/seven-day`,
      {
        method: 'POST',
        headers: {
          'Idempotency-Key': input.idempotencyKey,
          [CLIENT_CAPABILITIES_HEADER]: SEVEN_DAY_GENERATION_CAPABILITY,
        },
        body: JSON.stringify({ objective: input.objective, channels: input.channels, startsOn: input.startsOn }),
      },
    );
    if (!result.ok) return { status: marketingFailureStatus(result.status), run: null };
    return parseSevenDayWorkflowEnvelope(result.body, input.workspaceId, ['workspaceId', 'run', 'duplicate']);
  }

  async getSevenDayWorkflow(workspaceId: string, runId: string): Promise<CustomerMarketingWorkflowState> {
    if (!this.enabled) return { status: 'local', run: null };
    if (!UUID_PATTERN.test(workspaceId) || !UUID_PATTERN.test(runId)) return { status: 'unavailable', run: null };
    const result = await this.request(`/api/marketing/workspaces/${workspaceId}/workflows/${runId}`, {
      headers: { [CLIENT_CAPABILITIES_HEADER]: SEVEN_DAY_GENERATION_CAPABILITY },
    });
    if (!result.ok) return { status: marketingFailureStatus(result.status), run: null };
    return parseSevenDayWorkflowEnvelope(result.body, workspaceId, ['workspaceId', 'run']);
  }

  async resumeSevenDayWorkflow(input: CustomerMarketingWorkflowResumeInput): Promise<CustomerMarketingWorkflowState> {
    if (!this.enabled) return { status: 'local', run: null };
    if (!UUID_PATTERN.test(input.workspaceId) || !UUID_PATTERN.test(input.runId)
      || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      return { status: 'unavailable', run: null };
    }
    const result = await this.request(
      `/api/marketing/workspaces/${input.workspaceId}/workflows/${input.runId}/resume`,
      {
        method: 'POST',
        headers: { [CLIENT_CAPABILITIES_HEADER]: SEVEN_DAY_GENERATION_CAPABILITY },
        body: JSON.stringify({ expectedRevision: input.expectedRevision }),
      },
    );
    if (!result.ok) return { status: marketingFailureStatus(result.status), run: null };
    return parseSevenDayWorkflowEnvelope(result.body, input.workspaceId, ['workspaceId', 'run', 'duplicate']);
  }

  async reviewSevenDayWorkflow(input: CustomerMarketingWorkflowReviewInput): Promise<CustomerMarketingWorkflowState> {
    if (!this.enabled) return { status: 'local', run: null };
    if (!UUID_PATTERN.test(input.workspaceId) || !UUID_PATTERN.test(input.runId)
      || (input.decision !== 'approve' && input.decision !== 'reject')
      || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      return { status: 'unavailable', run: null };
    }
    const result = await this.request(
      `/api/marketing/workspaces/${input.workspaceId}/workflows/${input.runId}/review`,
      {
        method: 'POST',
        headers: { [CLIENT_CAPABILITIES_HEADER]: SEVEN_DAY_GENERATION_CAPABILITY },
        body: JSON.stringify({ decision: input.decision, expectedRevision: input.expectedRevision }),
      },
    );
    if (!result.ok) return { status: marketingFailureStatus(result.status), run: null };
    return parseSevenDayWorkflowEnvelope(result.body, input.workspaceId, ['workspaceId', 'run', 'duplicate']);
  }

  async reserveQuota(input: CustomerMarketingQuotaReservationInput): Promise<CustomerMarketingQuotaReservation> {
    if (!this.enabled) return { status: 'local', quota: null };
    if (
      !UUID_PATTERN.test(input.workspaceId)
      || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.capabilityId)
      || !Number.isFinite(input.units)
      || input.units <= 0
      || !/^[A-Za-z0-9._:-]{8,128}$/.test(input.idempotencyKey)
    ) {
      return { status: 'unavailable', quota: null };
    }

    this.invalidateReadCache();
    const result = await this.request(
      `/api/marketing/workspaces/${input.workspaceId}/quota/reservations`,
      {
        method: 'POST',
        headers: { 'X-Marketing-Capability-Id': input.capabilityId },
        body: JSON.stringify({
          metric: input.metric,
          units: input.units,
          idempotencyKey: input.idempotencyKey,
          metadata: input.metadata ?? {},
        }),
      },
    );
    this.invalidateReadCache();
    if (!result.ok) {
      if (result.status === 429 && result.code === 'quota_exceeded') {
        return { status: 'quota_exceeded', quota: null };
      }
      if (result.status === 403 && result.code === 'plan_required') {
        return { status: 'plan_required', quota: null };
      }
      if (result.status === 403) return { status: 'forbidden', quota: null };
      return { status: 'unavailable', quota: null };
    }

    const reservation = ownObject(result.body, 'reservation');
    const quota = reservation ? parseQuota(ownObject(reservation, 'quota')) : null;
    if (!reservation || !quota) return { status: 'unavailable', quota: null };
    return {
      status: 'reserved',
      duplicate: ownValue(reservation, 'duplicate') === true,
      quota,
    };
  }

  /**
   * One server-side Deep Review. Sends only the request id and the question; never retries,
   * because the server charges per request id and a resend needs a new id (a second charge).
   * A lost or unreadable response is reported as outcomeUnknown: it may have been charged.
   */
  async deepReview(input: CustomerMarketingDeepReviewGatewayInput): Promise<CustomerMarketingDeepReviewGatewayResult> {
    if (!this.enabled) return { ok: false, reason: 'local' };
    const question = normalizeCustomerMarketingDeepReviewQuestion(input?.question);
    if (
      !UUID_PATTERN.test(input?.workspaceId ?? '')
      || !UUID_PATTERN.test(input?.requestId ?? '')
      || question === null
    ) {
      return { ok: false, reason: 'bad_request' };
    }
    if (!this.configurationValid) return { ok: false, reason: 'unavailable' };
    this.invalidateReadCache();

    let token: string | null = null;
    try {
      token = await this.auth.getAccessToken();
    } catch {
      token = null;
    }
    if (!token || token.length > 8_192) {
      if (!token && this.isAuthServerUnavailable()) {
        this.bridgeHealth = 'backend_unavailable';
        return { ok: false, reason: 'unavailable' };
      }
      this.bridgeHealth = 'auth_required';
      return { ok: false, reason: 'auth_required' };
    }

    const unknownOutcome = (status?: number): CustomerMarketingDeepReviewGatewayResult => {
      this.bridgeHealth = 'backend_unavailable';
      this.logFailure(DEEP_REVIEW_DIAGNOSTIC_PATH, status);
      return { ok: false, reason: 'unavailable', outcomeUnknown: true };
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.deepReviewTimeoutMs);
    try {
      const response = await this.fetchImpl(
        `${this.baseUrl}/api/marketing/workspaces/${input.workspaceId}/deep-review`,
        {
          method: 'POST',
          redirect: 'error',
          cache: 'no-store',
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ requestId: input.requestId, question }),
        } as RequestInit & { cache: 'no-store' },
      );
      const payload = await boundedLegacyImportJson(response, MAX_DEEP_REVIEW_RESPONSE_BYTES);
      if (response.ok) {
        const answer = parseDeepReviewAnswer(payload);
        if (!answer) return unknownOutcome(response.status);
        this.bridgeHealth = 'connected';
        return answer;
      }

      const error = ownObject(payload, 'error');
      const reason = deepReviewRejection(response.status, error ? textValue(error, 'code') : '');
      if (reason) {
        this.bridgeHealth = reason === 'auth_required' ? 'auth_required' : 'connected';
        this.logFailure(DEEP_REVIEW_DIAGNOSTIC_PATH, response.status);
        return {
          ok: false,
          reason,
          ...(reason === 'insufficient_credits' ? deepReviewCreditDetails(error) : {}),
        };
      }
      if (response.status === 408 || response.status >= 500) return unknownOutcome(response.status);
      this.bridgeHealth = 'connected';
      this.logFailure(DEEP_REVIEW_DIAGNOSTIC_PATH, response.status);
      return { ok: false, reason: 'unavailable' };
    } catch {
      return unknownOutcome();
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(
    path: string,
    init: RequestInit = {},
    preResolvedToken?: string | null,
  ): Promise<{ ok: true; body: unknown } | { ok: false; status?: number; code?: string; transient?: true }> {
    if (!this.configurationValid) return { ok: false };
    const token = preResolvedToken !== undefined ? preResolvedToken : await this.auth.getAccessToken();
    if (!token) {
      this.invalidateReadCache();
      if (this.isAuthServerUnavailable()) {
        this.bridgeHealth = 'backend_unavailable';
        return { ok: false, transient: true };
      }
      this.bridgeHealth = 'auth_required';
      return { ok: false, status: 401 };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      const tunnelUnavailable = response.status === 530
        && await this.isCloudflareTunnelUnavailable(response.clone());
      let body: unknown = null;
      let isJson = false;
      try {
        body = await response.json();
        isJson = true;
      } catch {
        // Invalid or empty responses fail closed below.
      }
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          this.invalidateReadCache();
        }
        const error = ownObject(body, 'error');
        const code = error ? textValue(error, 'code') || undefined : undefined;
        const routeMissing = response.status === 404 && path === '/api/marketing/workspaces';
        // Our API answers in JSON; an HTML/empty error page comes from a proxy or edge in front of it.
        const transient = !routeMissing && (
          !isJson
          || response.status >= 500
          || response.status === 408
          || (response.status === 429 && code !== 'quota_exceeded')
        );
        if (routeMissing) this.bridgeHealth = 'route_missing';
        else if (tunnelUnavailable) this.bridgeHealth = 'tunnel_unavailable';
        else if (transient) this.bridgeHealth = 'backend_unavailable';
        else if (response.status === 401) this.bridgeHealth = 'auth_required';
        else this.bridgeHealth = 'connected';
        this.logFailure(path, response.status);
        return {
          ok: false,
          status: response.status,
          code,
          ...(transient ? { transient: true as const } : {}),
        };
      }
      if (!isJson) {
        this.bridgeHealth = 'backend_unavailable';
        this.logFailure(path, response.status);
        return { ok: false, status: response.status, transient: true };
      }
      if (body === null) return { ok: false, status: response.status };
      this.bridgeHealth = 'connected';
      return { ok: true, body };
    } catch {
      this.bridgeHealth = 'backend_unavailable';
      this.logFailure(path);
      return { ok: false, transient: true };
    } finally {
      clearTimeout(timer);
    }
  }

  /** A missing token caused by an unreachable auth server is an outage, not a sign-in requirement. */
  private isAuthServerUnavailable(): boolean {
    try {
      return this.auth.isSessionRefreshUnavailable?.() === true;
    } catch {
      return false;
    }
  }

  private async isCloudflareTunnelUnavailable(response: Response): Promise<boolean> {
    try {
      return (await response.clone().text()).includes('1033');
    } catch {
      return false;
    }
  }

  private logFailure(path: string, status?: number): void {
    const detail = status === undefined ? 'unavailable' : `status ${status}`;
    try {
      console.warn(`[CustomerMarketingWorkspaceClient] ${path}: ${detail}`);
    } catch {
      // Diagnostics must never turn a fail-closed bridge response into a main-process crash.
    }
  }
}
