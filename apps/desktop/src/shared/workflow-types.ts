/**
 * Visual Workflow Studio & Executable Engine — Shared Typed Safe Schema (Phase 3a + 3b).
 *
 * Security & architecture invariants (fail-closed):
 *  - Exactly 7 typed safe node kinds — ZERO `eval()`, ZERO `new Function()`, ZERO arbitrary JS.
 *  - Hard graph ceiling: `WORKFLOW_MAX_STEPS = 50` nodes, acyclic DAG enforced via Kahn check.
 *  - `AgentStep` defaults `hostToolsEnabled: false` and validates `roleId` strictly against
 *    the canonical `AgentRoleRegistry` (`getAgentRoleContract`).
 *  - Every `ConnectorAction` performing external side effects (`publish`, `spend`, `bulk_email`,
 *    `destructive`, or `webhook_post`) MUST have an upstream `human_approval` ancestor in the DAG.
 *  - Safe deterministic `ConditionRouter` supports ONLY explicit JSONPath dot/index access
 *    (`$.field.sub[0]`) with prototype-chain keys (`__proto__`, `constructor`, `prototype`) blocked.
 *  - `canonicalizeWorkflowForDigest()` produces a deterministic RFC 8785 representation of all
 *    executable semantics so ANY edit invalidates prior `UnifiedActionGate` approvals.
 *
 * @module shared/workflow-types
 */
import { getAgentRoleContract, normalizeAgentRoleId } from './agent-role-contracts';
import { canonicalizeJson } from './canonical-json';

export const WORKFLOW_SCHEMA_VERSION = 1 as const;
export const WORKFLOW_MAX_STEPS = 50;
export const WORKFLOW_MAX_EDGES = 120;
export const WORKFLOW_MAX_JSON_BYTES = 128 * 1024;

export const WORKFLOW_NODE_KINDS = [
  'trigger',
  'mygraph_recall',
  'agent_step',
  'socrates_gate',
  'condition_router',
  'human_approval',
  'connector_action',
] as const;

export type WorkflowNodeKind = (typeof WORKFLOW_NODE_KINDS)[number];

export const WORKFLOW_TRIGGER_MODES = ['manual', 'schedule', 'event', 'hmac_webhook'] as const;
export type WorkflowTriggerMode = (typeof WORKFLOW_TRIGGER_MODES)[number];
export const WORKFLOW_SENSITIVITIES = ['general', 'internal', 'crm_pii', 'finance_confidential'] as const;
export type WorkflowSensitivity = (typeof WORKFLOW_SENSITIVITIES)[number];
export const WORKFLOW_TASK_TIERS = ['T0', 'T1', 'T2', 'T3'] as const;
export type WorkflowTaskTier = (typeof WORKFLOW_TASK_TIERS)[number];
export const WORKFLOW_CONDITION_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'exists'] as const;
export type WorkflowConditionOp = (typeof WORKFLOW_CONDITION_OPS)[number];
export const WORKFLOW_CONNECTOR_ACTIONS = [
  'crm_draft',
  'social_draft_sandbox',
  'ledger_draft',
  'ads_draft',
  'publish',
  'spend',
  'bulk_email',
  'webhook_post',
] as const;
export type WorkflowConnectorActionKind = (typeof WORKFLOW_CONNECTOR_ACTIONS)[number];

export interface TriggerNodeConfig {
  mode: WorkflowTriggerMode;
  eventTopic?: string;
  scheduleCron?: string;
  webhookPath?: string;
}

export interface MyGraphRecallNodeConfig {
  queryTemplate: string;
  limit: number;
  sensitivity: WorkflowSensitivity;
}

export interface AgentStepNodeConfig {
  roleId: string;
  tier: WorkflowTaskTier;
  promptTemplate: string;
  sensitivity: WorkflowSensitivity;
  /** Default false (fail-closed); host tools remain off unless explicitly enabled & permitted by role. */
  hostToolsEnabled: boolean;
  estimatedInputTokens?: number;
  estimatedOutputTokens?: number;
}

export interface SocratesGateNodeConfig {
  tier: WorkflowTaskTier;
  sensitivity: WorkflowSensitivity;
  maxSendBackRounds: number;
  downstreamRequiresHumanApproval: boolean;
}

export interface ConditionRouterNodeConfig {
  /** Safe subset JSONPath e.g. `$.metrics.roas` or `$.lead.score` (no eval, no __proto__). */
  jsonPath: string;
  operator: WorkflowConditionOp;
  expectedValue?: string | number | boolean;
}

export interface HumanApprovalNodeConfig {
  title: string;
  instructions: string;
  requireNativeConfirmation: boolean;
  maxSpendVnd?: number;
  maxItems?: number;
  maxRecipients?: number;
}

export interface ConnectorActionNodeConfig {
  connector: string;
  action: WorkflowConnectorActionKind;
  /** True only for connectors supporting provider-side idempotency keys; false enters `in_doubt` on crash. */
  supportsIdempotencyKey: boolean;
  /** Optional HTTPS webhook URL guarded by DNS-pinning SSRF Guard. */
  endpointUrl?: string;
  captureToMyGraph: boolean;
  estimatedSpendVnd?: number;
  estimatedItems?: number;
  estimatedRecipients?: number;
}

export type WorkflowNodeConfig =
  | TriggerNodeConfig
  | MyGraphRecallNodeConfig
  | AgentStepNodeConfig
  | SocratesGateNodeConfig
  | ConditionRouterNodeConfig
  | HumanApprovalNodeConfig
  | ConnectorActionNodeConfig;

export interface WorkflowNodePosition {
  x: number;
  y: number;
}

export interface WorkflowNodeDefinition {
  id: string;
  kind: WorkflowNodeKind;
  label: string;
  position: WorkflowNodePosition;
  config: WorkflowNodeConfig;
}

export type WorkflowEdgeBranch = 'default' | 'true' | 'false' | 'approved' | 'rejected';

export interface WorkflowEdgeDefinition {
  id: string;
  source: string;
  target: string;
  sourceHandle?: WorkflowEdgeBranch;
  targetHandle?: 'input';
}

export interface WorkflowDefinition {
  schemaVersion: typeof WORKFLOW_SCHEMA_VERSION;
  id: string;
  name: string;
  description: string;
  department: string;
  version: number;
  nodes: WorkflowNodeDefinition[];
  edges: WorkflowEdgeDefinition[];
}

export interface WorkflowValidationResult {
  ok: boolean;
  errors: string[];
}

export type WorkflowNodeRunStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'in_doubt'
  | 'cancelled';

export interface WorkflowNodeTraceRecord {
  nodeId: string;
  kind: WorkflowNodeKind;
  label: string;
  status: WorkflowNodeRunStatus;
  provider?: string | null;
  model?: string | null;
  family?: string | null;
  modelSource?: string | null;
  microUsd: number;
  tainted: boolean;
  sensitivity: WorkflowSensitivity;
  branchTaken?: WorkflowEdgeBranch;
  artifactDigest?: string | null;
  receiptDigest?: string | null;
  grantId?: string | null;
  error?: string | null;
}

export interface WorkflowExecutionResult {
  runId: string;
  workflowId: string;
  /** Run-bound workspace id used for strict progress stream filtering (null when unbound). */
  workspaceId?: string | null;
  graphDigest: string;
  status: 'running' | 'completed' | 'awaiting_approval' | 'failed' | 'cancelled' | 'in_doubt';
  totalMicroUsd: number;
  tainted: boolean;
  sensitivity: WorkflowSensitivity;
  nodeTraces: WorkflowNodeTraceRecord[];
  pendingApproval?: {
    nodeId: string;
    stepId: string;
    title: string;
    artifactDigest: string;
    graphDigest: string;
  };
}

/** Restart-safe pending approval item surfaced to Founder Command Center & Workflow Studio. */
export interface WorkflowPendingApprovalSummary {
  runId: string;
  workflowId: string;
  workflowName: string;
  department: string;
  nodeId: string;
  nodeKind: 'human_approval' | 'socrates_gate';
  title: string;
  instructions: string;
  expectedGraphDigest: string;
  expectedArtifactDigest: string;
  /** True when the saved workflow definition changed after pause (approval must be cancelled/re-run). */
  graphStale: boolean;
  sensitivity: WorkflowSensitivity;
  tainted: boolean;
  workspaceId: string | null;
  /** Secret/PII-redacted bounded single-line preview of the paused artifact. */
  artifactPreview: string;
  pausedAt: string;
}

/** Allowed outgoing target kinds per source node kind (typed port compatibility matrix). */
export const WORKFLOW_PORT_COMPATIBILITY: Readonly<Record<WorkflowNodeKind, readonly WorkflowNodeKind[]>> =
  Object.freeze({
    trigger: ['mygraph_recall', 'agent_step', 'condition_router', 'human_approval'],
    mygraph_recall: ['agent_step', 'condition_router', 'human_approval', 'socrates_gate'],
    agent_step: ['agent_step', 'mygraph_recall', 'socrates_gate', 'condition_router', 'human_approval', 'connector_action'],
    socrates_gate: ['human_approval', 'condition_router', 'agent_step', 'connector_action'],
    condition_router: ['mygraph_recall', 'agent_step', 'socrates_gate', 'human_approval', 'connector_action'],
    human_approval: ['connector_action', 'agent_step', 'condition_router'],
    connector_action: ['mygraph_recall', 'condition_router', 'agent_step'],
  });

const HIGH_IMPACT_CONNECTOR_ACTIONS = new Set<WorkflowConnectorActionKind>([
  'publish',
  'spend',
  'bulk_email',
  'webhook_post',
  'crm_draft',
  'social_draft_sandbox',
  'ledger_draft',
  'ads_draft',
]);

const VALID_NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const VALID_WF_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const VALID_JSON_PATH_RE = /^\$(?:\.[A-Za-z_][A-Za-z0-9_-]*|\[\d{1,3}\]){1,12}$/;
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf']);
const VALID_SENSITIVITIES = new Set<WorkflowSensitivity>(['general', 'internal', 'crm_pii', 'finance_confidential']);
const VALID_TIERS = new Set<WorkflowTaskTier>(['T0', 'T1', 'T2', 'T3']);
const VALID_OPS = new Set<WorkflowConditionOp>(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'exists']);
const VALID_TRIGGER_MODES = new Set<WorkflowTriggerMode>(['manual', 'schedule', 'event', 'hmac_webhook']);
const VALID_CONNECTOR_ACTIONS = new Set<WorkflowConnectorActionKind>([
  'crm_draft',
  'social_draft_sandbox',
  'ledger_draft',
  'ads_draft',
  'publish',
  'spend',
  'bulk_email',
  'webhook_post',
]);
const VALID_BRANCHES = new Set<WorkflowEdgeBranch>(['default', 'true', 'false', 'approved', 'rejected']);

/**
 * Main-process authoritative connector capability descriptor (P1-1, P1-7).
 * Workflow authors CANNOT self-declare `supportsIdempotencyKey: true` for webhooks
 * or abuse a sandbox connector to perform arbitrary outbound `webhook_post` egress!
 */
export interface ConnectorCapabilitySpec {
  readonly connector: string;
  readonly allowedActions: readonly WorkflowConnectorActionKind[];
  readonly supportsIdempotencyKey: boolean;
  readonly allowEndpointUrl: boolean;
  readonly isExternalNetwork: boolean;
}

export const DEDICATED_WEBHOOK_CONNECTOR_ID = 'webhook_outbound' as const;

export const DEFAULT_CONNECTOR_CAPABILITIES: Readonly<Record<string, ConnectorCapabilitySpec>> =
  Object.freeze({
    social_draft_sandbox: Object.freeze({
      connector: 'social_draft_sandbox',
      allowedActions: Object.freeze(['social_draft_sandbox'] as const),
      supportsIdempotencyKey: true,
      allowEndpointUrl: false,
      isExternalNetwork: false,
    }),
    crm_draft: Object.freeze({
      connector: 'crm_draft',
      allowedActions: Object.freeze(['crm_draft'] as const),
      supportsIdempotencyKey: true,
      allowEndpointUrl: false,
      isExternalNetwork: false,
    }),
    ads_draft: Object.freeze({
      connector: 'ads_draft',
      allowedActions: Object.freeze(['ads_draft'] as const),
      supportsIdempotencyKey: true,
      allowEndpointUrl: false,
      isExternalNetwork: false,
    }),
    ledger_draft: Object.freeze({
      connector: 'ledger_draft',
      allowedActions: Object.freeze(['ledger_draft'] as const),
      supportsIdempotencyKey: true,
      allowEndpointUrl: false,
      isExternalNetwork: false,
    }),
    [DEDICATED_WEBHOOK_CONNECTOR_ID]: Object.freeze({
      connector: DEDICATED_WEBHOOK_CONNECTOR_ID,
      allowedActions: Object.freeze(['webhook_post'] as const),
      // P1-7: webhooks are ALWAYS forced non-idempotent so uncertain failures enter `in_doubt`!
      supportsIdempotencyKey: false,
      allowEndpointUrl: true,
      isExternalNetwork: true,
    }),
  });

const ALLOWED_CONFIG_KEYS: Readonly<Record<WorkflowNodeKind, ReadonlySet<string>>> = Object.freeze({
  trigger: new Set(['mode', 'eventTopic', 'scheduleCron', 'webhookPath']),
  mygraph_recall: new Set(['queryTemplate', 'limit', 'sensitivity']),
  agent_step: new Set([
    'roleId',
    'tier',
    'promptTemplate',
    'sensitivity',
    'hostToolsEnabled',
    'estimatedInputTokens',
    'estimatedOutputTokens',
  ]),
  socrates_gate: new Set(['tier', 'sensitivity', 'maxSendBackRounds', 'downstreamRequiresHumanApproval']),
  condition_router: new Set(['jsonPath', 'operator', 'expectedValue']),
  human_approval: new Set([
    'title',
    'instructions',
    'requireNativeConfirmation',
    'maxSpendVnd',
    'maxItems',
    'maxRecipients',
  ]),
  connector_action: new Set([
    'connector',
    'action',
    'endpointUrl',
    'supportsIdempotencyKey',
    'captureToMyGraph',
    'estimatedSpendVnd',
    'estimatedItems',
    'estimatedRecipients',
  ]),
});

const MAX_DECLARED_COUNT = 10_000;
const MAX_DECLARED_SPEND_VND = 100_000_000_000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function isPortConnectionCompatible(
  sourceKind: WorkflowNodeKind,
  targetKind: WorkflowNodeKind,
): boolean {
  if (targetKind === 'trigger') return false;
  return WORKFLOW_PORT_COMPATIBILITY[sourceKind]?.includes(targetKind) ?? false;
}

/**
 * Pure deterministic JSONPath-subset evaluator (ZERO `eval()`, ZERO prototype traversal).
 * Supports strictly `$.a.b[0].c` on plain JSON data objects.
 */
export function resolveSafeJsonPath(data: unknown, jsonPath: string): { found: boolean; value: unknown } {
  if (typeof jsonPath !== 'string' || !VALID_JSON_PATH_RE.test(jsonPath)) {
    return { found: false, value: undefined };
  }
  const tokenRe = /\.([A-Za-z_][A-Za-z0-9_-]*)|\[(\d{1,3})\]/g;
  let cur: unknown = data;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(jsonPath)) !== null) {
    if (cur === null || cur === undefined || typeof cur !== 'object') {
      return { found: false, value: undefined };
    }
    if (match[1] !== undefined) {
      const key = match[1];
      if (FORBIDDEN_PATH_SEGMENTS.has(key) || !Object.prototype.hasOwnProperty.call(cur, key)) {
        return { found: false, value: undefined };
      }
      cur = (cur as Record<string, unknown>)[key];
    } else if (match[2] !== undefined) {
      if (!Array.isArray(cur)) return { found: false, value: undefined };
      const idx = Number.parseInt(match[2], 10);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= cur.length) {
        return { found: false, value: undefined };
      }
      cur = cur[idx];
    }
  }
  return { found: true, value: cur };
}

/** Deterministic evaluation of a `ConditionRouterNodeConfig` (fail-closed to `false`). */
export function evaluateSafeCondition(
  data: unknown,
  config: ConditionRouterNodeConfig,
): boolean {
  const { found, value } = resolveSafeJsonPath(data, config.jsonPath);
  if (config.operator === 'exists') {
    return found && value !== null && value !== undefined;
  }
  if (!found) return false;
  const expected = config.expectedValue;
  switch (config.operator) {
    case 'eq':
      return value === expected;
    case 'neq':
      return value !== expected;
    case 'gt':
      return typeof value === 'number' && typeof expected === 'number' && Number.isFinite(value) && Number.isFinite(expected) && value > expected;
    case 'gte':
      return typeof value === 'number' && typeof expected === 'number' && Number.isFinite(value) && Number.isFinite(expected) && value >= expected;
    case 'lt':
      return typeof value === 'number' && typeof expected === 'number' && Number.isFinite(value) && Number.isFinite(expected) && value < expected;
    case 'lte':
      return typeof value === 'number' && typeof expected === 'number' && Number.isFinite(value) && Number.isFinite(expected) && value <= expected;
    case 'contains':
      if (typeof value === 'string' && typeof expected === 'string') {
        return value.toLowerCase().includes(expected.toLowerCase());
      }
      if (Array.isArray(value)) {
        return value.includes(expected);
      }
      return false;
    default:
      return false;
  }
}

function hasForbiddenKeysDeep(val: unknown, depth = 0): boolean {
  // P2 #7: fail CLOSED past depth 16 instead of returning false!
  if (depth > 16) return true;
  if (val === null || typeof val !== 'object') return false;
  if (Array.isArray(val)) return val.some((item) => hasForbiddenKeysDeep(item, depth + 1));
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
    if (hasForbiddenKeysDeep((val as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

/**
 * Validate a `WorkflowDefinition` fail-closed:
 *  - Schema version, IDs, node cap (`<= 50`), edge cap (`<= 120`), no prototype pollution
 *  - Exactly 1+ `trigger` root, acyclic DAG (Kahn topological sort)
 *  - Typed port compatibility on every edge
 *  - Canonical `roleId` validation via `AgentRoleRegistry` on every `agent_step`
 *  - Every `connector_action` requires an upstream `human_approval` ancestor in the DAG!
 */
export function validateWorkflowDefinition(def: unknown): WorkflowValidationResult {
  const errors: string[] = [];
  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    return { ok: false, errors: ['Workflow definition must be a plain object'] };
  }
  if (hasForbiddenKeysDeep(def)) {
    return { ok: false, errors: ['Workflow definition contains forbidden prototype-pollution keys'] };
  }

  const wf = def as Partial<WorkflowDefinition>;
  if (wf.schemaVersion !== WORKFLOW_SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion "${String(wf.schemaVersion)}" (expected ${WORKFLOW_SCHEMA_VERSION})`);
  }
  if (typeof wf.id !== 'string' || !VALID_WF_ID_RE.test(wf.id)) {
    errors.push('Invalid workflow id');
  }
  if (typeof wf.name !== 'string' || !wf.name.trim() || wf.name.trim().length > 120) {
    errors.push('Workflow name must be 1..120 characters');
  }
  if (typeof wf.department !== 'string' || !wf.department.trim() || wf.department.trim().length > 64) {
    errors.push('Workflow department must be 1..64 characters');
  }
  if (wf.description !== undefined && (typeof wf.description !== 'string' || wf.description.length > 500)) {
    errors.push('Workflow description must be a string <= 500 characters');
  }
  if (typeof wf.version !== 'number' || !Number.isSafeInteger(wf.version) || wf.version < 1) {
    errors.push('Workflow version must be a positive safe integer');
  }
  if (!Array.isArray(wf.nodes) || wf.nodes.length === 0) {
    errors.push('Workflow must declare at least 1 node');
    return { ok: false, errors };
  }
  if (wf.nodes.length > WORKFLOW_MAX_STEPS) {
    errors.push(`Workflow exceeds max node limit (${WORKFLOW_MAX_STEPS})`);
  }
  if (!Array.isArray(wf.edges)) {
    errors.push('Workflow edges must be an array');
    return { ok: false, errors };
  }
  if (wf.edges.length > WORKFLOW_MAX_EDGES) {
    errors.push(`Workflow exceeds max edge limit (${WORKFLOW_MAX_EDGES})`);
  }

  const nodeMap = new Map<string, WorkflowNodeDefinition>();
  let triggerCount = 0;

  for (const node of wf.nodes) {
    if (!node || typeof node !== 'object') {
      errors.push('Invalid node entry');
      continue;
    }
    if (typeof node.id !== 'string' || !VALID_NODE_ID_RE.test(node.id)) {
      errors.push(`Invalid node id "${String(node.id)}"`);
      continue;
    }
    if (nodeMap.has(node.id)) {
      errors.push(`Duplicate node id "${node.id}"`);
      continue;
    }
    if (!WORKFLOW_NODE_KINDS.includes(node.kind)) {
      errors.push(`Unsupported node kind "${String(node.kind)}" on "${node.id}"`);
      continue;
    }
    if (typeof node.label !== 'string' || !node.label.trim() || node.label.trim().length > 100) {
      errors.push(`Node "${node.id}" label must be 1..100 characters`);
    }
    if (
      !node.position ||
      typeof node.position.x !== 'number' ||
      typeof node.position.y !== 'number' ||
      !Number.isFinite(node.position.x) ||
      !Number.isFinite(node.position.y)
    ) {
      errors.push(`Node "${node.id}" position must have finite x,y coordinates`);
    }
    if (!node.config || typeof node.config !== 'object' || Array.isArray(node.config)) {
      errors.push(`Node "${node.id}" config must be an object`);
      continue;
    }
    // P2 #7: reject unknown config properties fail-closed per node kind.
    const allowedKeys = ALLOWED_CONFIG_KEYS[node.kind];
    for (const k of Object.keys(node.config as unknown as Record<string, unknown>)) {
      if (!allowedKeys.has(k)) {
        errors.push(`Node "${node.id}" (${node.kind}) contains unknown config key "${k}"`);
      }
    }

    switch (node.kind) {
      case 'trigger': {
        triggerCount += 1;
        const c = node.config as Partial<TriggerNodeConfig>;
        if (!c.mode || !VALID_TRIGGER_MODES.has(c.mode)) {
          errors.push(`Trigger node "${node.id}" has invalid mode`);
        }
        if (c.eventTopic !== undefined && (typeof c.eventTopic !== 'string' || c.eventTopic.length > 200)) {
          errors.push(`Trigger node "${node.id}" eventTopic must be string <= 200 chars`);
        }
        if (c.scheduleCron !== undefined && (typeof c.scheduleCron !== 'string' || c.scheduleCron.length > 100)) {
          errors.push(`Trigger node "${node.id}" scheduleCron must be string <= 100 chars`);
        }
        if (c.webhookPath !== undefined && (typeof c.webhookPath !== 'string' || c.webhookPath.length > 200)) {
          errors.push(`Trigger node "${node.id}" webhookPath must be string <= 200 chars`);
        }
        break;
      }
      case 'mygraph_recall': {
        const c = node.config as Partial<MyGraphRecallNodeConfig>;
        if (typeof c.queryTemplate !== 'string' || !c.queryTemplate.trim() || c.queryTemplate.length > 500) {
          errors.push(`MyGraphRecall node "${node.id}" queryTemplate must be 1..500 chars`);
        }
        if (typeof c.limit !== 'number' || !Number.isSafeInteger(c.limit) || c.limit < 1 || c.limit > 20) {
          errors.push(`MyGraphRecall node "${node.id}" limit must be integer 1..20`);
        }
        if (!c.sensitivity || !VALID_SENSITIVITIES.has(c.sensitivity)) {
          errors.push(`MyGraphRecall node "${node.id}" has invalid sensitivity`);
        }
        break;
      }
      case 'agent_step': {
        const c = node.config as Partial<AgentStepNodeConfig>;
        const roleContract = typeof c.roleId === 'string' ? getAgentRoleContract(c.roleId) : null;
        if (!roleContract) {
          errors.push(`AgentStep node "${node.id}" references unknown canonical roleId "${String(c.roleId)}"`);
        }
        if (!c.tier || !VALID_TIERS.has(c.tier)) {
          errors.push(`AgentStep node "${node.id}" has invalid tier`);
        }
        if (typeof c.promptTemplate !== 'string' || !c.promptTemplate.trim() || c.promptTemplate.length > 2_000) {
          errors.push(`AgentStep node "${node.id}" promptTemplate must be 1..2000 chars`);
        }
        if (!c.sensitivity || !VALID_SENSITIVITIES.has(c.sensitivity)) {
          errors.push(`AgentStep node "${node.id}" has invalid sensitivity`);
        }
        if (typeof c.hostToolsEnabled !== 'boolean') {
          errors.push(`AgentStep node "${node.id}" must explicitly set boolean hostToolsEnabled (default false)`);
        } else if (
          c.hostToolsEnabled &&
          roleContract &&
          (roleContract.maxPermissionMode === 'chat' ||
            (!roleContract.allowedHostTools.includes('write_file') &&
              !roleContract.allowedHostTools.includes('run_command')))
        ) {
          errors.push(
            `AgentStep node "${node.id}" enables hostToolsEnabled on read-only/chat-only role "${roleContract.id}"`,
          );
        }
        if (
          c.estimatedInputTokens !== undefined &&
          (!Number.isSafeInteger(c.estimatedInputTokens) || c.estimatedInputTokens < 1 || c.estimatedInputTokens > 200_000)
        ) {
          errors.push(`AgentStep node "${node.id}" estimatedInputTokens must be 1..200000`);
        }
        if (
          c.estimatedOutputTokens !== undefined &&
          (!Number.isSafeInteger(c.estimatedOutputTokens) || c.estimatedOutputTokens < 1 || c.estimatedOutputTokens > 32_000)
        ) {
          errors.push(`AgentStep node "${node.id}" estimatedOutputTokens must be 1..32000`);
        }
        break;
      }
      case 'socrates_gate': {
        const c = node.config as Partial<SocratesGateNodeConfig>;
        if (!c.tier || !VALID_TIERS.has(c.tier)) {
          errors.push(`SocratesGate node "${node.id}" has invalid tier`);
        }
        if (!c.sensitivity || !VALID_SENSITIVITIES.has(c.sensitivity)) {
          errors.push(`SocratesGate node "${node.id}" has invalid sensitivity`);
        }
        if (
          typeof c.maxSendBackRounds !== 'number' ||
          !Number.isSafeInteger(c.maxSendBackRounds) ||
          c.maxSendBackRounds < 0 ||
          c.maxSendBackRounds > 2
        ) {
          errors.push(`SocratesGate node "${node.id}" maxSendBackRounds must be integer 0..2`);
        }
        if (typeof c.downstreamRequiresHumanApproval !== 'boolean') {
          errors.push(`SocratesGate node "${node.id}" must declare boolean downstreamRequiresHumanApproval`);
        }
        break;
      }
      case 'condition_router': {
        const c = node.config as Partial<ConditionRouterNodeConfig>;
        if (typeof c.jsonPath !== 'string' || !VALID_JSON_PATH_RE.test(c.jsonPath)) {
          errors.push(`ConditionRouter node "${node.id}" has unsafe or invalid jsonPath "${String(c.jsonPath)}"`);
        } else {
          const segments = c.jsonPath.split('.');
          if (segments.some((seg) => FORBIDDEN_PATH_SEGMENTS.has(seg.replace(/\[\d+\]$/, '')))) {
            errors.push(`ConditionRouter node "${node.id}" jsonPath accesses forbidden prototype property`);
          }
        }
        if (!c.operator || !VALID_OPS.has(c.operator)) {
          errors.push(`ConditionRouter node "${node.id}" has invalid operator`);
        }
        break;
      }
      case 'human_approval': {
        const c = node.config as Partial<HumanApprovalNodeConfig>;
        if (typeof c.title !== 'string' || !c.title.trim() || c.title.length > 140) {
          errors.push(`HumanApproval node "${node.id}" title must be 1..140 chars`);
        }
        if (c.instructions !== undefined && (typeof c.instructions !== 'string' || c.instructions.length > 600)) {
          errors.push(`HumanApproval node "${node.id}" instructions must be <= 600 chars`);
        }
        if (typeof c.requireNativeConfirmation !== 'boolean') {
          errors.push(`HumanApproval node "${node.id}" must set boolean requireNativeConfirmation`);
        }
        if (
          c.maxSpendVnd !== undefined &&
          (!Number.isSafeInteger(c.maxSpendVnd) || c.maxSpendVnd < 0 || c.maxSpendVnd > MAX_DECLARED_SPEND_VND)
        ) {
          errors.push(`HumanApproval node "${node.id}" maxSpendVnd must be non-negative safe integer`);
        }
        if (
          c.maxItems !== undefined &&
          (!Number.isSafeInteger(c.maxItems) || c.maxItems < 0 || c.maxItems > MAX_DECLARED_COUNT)
        ) {
          errors.push(`HumanApproval node "${node.id}" maxItems must be 0..${MAX_DECLARED_COUNT}`);
        }
        if (
          c.maxRecipients !== undefined &&
          (!Number.isSafeInteger(c.maxRecipients) || c.maxRecipients < 0 || c.maxRecipients > MAX_DECLARED_COUNT)
        ) {
          errors.push(`HumanApproval node "${node.id}" maxRecipients must be 0..${MAX_DECLARED_COUNT}`);
        }
        break;
      }
      case 'connector_action': {
        const c = node.config as Partial<ConnectorActionNodeConfig>;
        if (
          typeof c.connector !== 'string' ||
          !VALID_NODE_ID_RE.test(c.connector) ||
          FORBIDDEN_PATH_SEGMENTS.has(c.connector) ||
          c.connector === 'hasOwnProperty'
        ) {
          errors.push(`ConnectorAction node "${node.id}" has invalid connector id`);
        }
        if (!c.action || !VALID_CONNECTOR_ACTIONS.has(c.action)) {
          errors.push(`ConnectorAction node "${node.id}" has invalid action "${String(c.action)}"`);
        }
        if (typeof c.supportsIdempotencyKey !== 'boolean') {
          errors.push(`ConnectorAction node "${node.id}" must declare boolean supportsIdempotencyKey`);
        }
        if (typeof c.captureToMyGraph !== 'boolean') {
          errors.push(`ConnectorAction node "${node.id}" must declare boolean captureToMyGraph`);
        }
        // P1-1 & P1-7: strict (connector, action) pairing + endpointUrl validation at save time!
        if (c.action === 'webhook_post') {
          if (c.connector !== DEDICATED_WEBHOOK_CONNECTOR_ID) {
            errors.push(
              `ConnectorAction node "${node.id}" action "webhook_post" requires dedicated connector "${DEDICATED_WEBHOOK_CONNECTOR_ID}"`,
            );
          }
          if (c.supportsIdempotencyKey !== false) {
            errors.push(`ConnectorAction node "${node.id}" action "webhook_post" must set supportsIdempotencyKey=false`);
          }
          if (typeof c.endpointUrl !== 'string' || !c.endpointUrl.trim() || CONTROL_CHAR_RE.test(c.endpointUrl)) {
            errors.push(`ConnectorAction node "${node.id}" action "webhook_post" requires valid HTTPS endpointUrl`);
          } else {
            try {
              const u = new URL(c.endpointUrl.trim());
              if (u.protocol !== 'https:' || u.username || u.password) {
                errors.push(`ConnectorAction node "${node.id}" endpointUrl must be https: without credentials`);
              }
            } catch {
              errors.push(`ConnectorAction node "${node.id}" endpointUrl is not a valid URL`);
            }
          }
        } else {
          if (c.endpointUrl !== undefined && String(c.endpointUrl).trim() !== '') {
            errors.push(`ConnectorAction node "${node.id}" non-webhook action "${String(c.action)}" MUST NOT set endpointUrl`);
          }
          const knownSpec =
            typeof c.connector === 'string' &&
            Object.prototype.hasOwnProperty.call(DEFAULT_CONNECTOR_CAPABILITIES, c.connector)
              ? DEFAULT_CONNECTOR_CAPABILITIES[c.connector]
              : undefined;
          if (knownSpec && c.action && !knownSpec.allowedActions.includes(c.action)) {
            errors.push(
              `ConnectorAction node "${node.id}" connector "${c.connector}" does not permit action "${c.action}"`,
            );
          }
        }
        if (
          c.estimatedSpendVnd !== undefined &&
          (!Number.isSafeInteger(c.estimatedSpendVnd) || c.estimatedSpendVnd < 0 || c.estimatedSpendVnd > MAX_DECLARED_SPEND_VND)
        ) {
          errors.push(`ConnectorAction node "${node.id}" estimatedSpendVnd must be non-negative safe integer`);
        }
        if (
          c.estimatedItems !== undefined &&
          (!Number.isSafeInteger(c.estimatedItems) || c.estimatedItems < 0 || c.estimatedItems > MAX_DECLARED_COUNT)
        ) {
          errors.push(`ConnectorAction node "${node.id}" estimatedItems must be 0..${MAX_DECLARED_COUNT}`);
        }
        if (
          c.estimatedRecipients !== undefined &&
          (!Number.isSafeInteger(c.estimatedRecipients) || c.estimatedRecipients < 0 || c.estimatedRecipients > MAX_DECLARED_COUNT)
        ) {
          errors.push(`ConnectorAction node "${node.id}" estimatedRecipients must be 0..${MAX_DECLARED_COUNT}`);
        }
        break;
      }
    }

    nodeMap.set(node.id, node);
  }

  if (triggerCount < 1) {
    errors.push('Workflow must include at least 1 trigger node');
  }

  // Validate edges, typed port compatibility, sourceHandle restrictions, DAG acyclicity, and ancestor human_approval requirement.
  const outgoing = new Map<string, Array<{ target: string; sourceHandle: WorkflowEdgeBranch }>>();
  const incoming = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const id of nodeMap.keys()) {
    outgoing.set(id, []);
    incoming.set(id, []);
    inDegree.set(id, 0);
  }

  const seenEdgeIds = new Set<string>();
  const seenEdgePairs = new Set<string>();
  for (const edge of wf.edges) {
    if (!edge || typeof edge !== 'object') {
      errors.push('Invalid edge entry');
      continue;
    }
    if (typeof edge.id !== 'string' || !VALID_NODE_ID_RE.test(edge.id)) {
      errors.push(`Invalid edge id "${String(edge.id)}"`);
      continue;
    }
    if (seenEdgeIds.has(edge.id)) {
      errors.push(`Duplicate edge id "${edge.id}"`);
      continue;
    }
    seenEdgeIds.add(edge.id);

    const src = nodeMap.get(edge.source);
    const dst = nodeMap.get(edge.target);
    if (!src || !dst) {
      errors.push(`Edge "${edge.id}" references missing node (${String(edge.source)} -> ${String(edge.target)})`);
      continue;
    }
    if (edge.source === edge.target) {
      errors.push(`Self-loop edge rejected on node "${edge.source}"`);
      continue;
    }
    const handle: WorkflowEdgeBranch = edge.sourceHandle ?? 'default';
    if (!VALID_BRANCHES.has(handle)) {
      errors.push(`Edge "${edge.id}" has invalid sourceHandle "${String(edge.sourceHandle)}"`);
    } else if (src.kind === 'condition_router' && handle !== 'true' && handle !== 'false' && handle !== 'default') {
      errors.push(`Edge "${edge.id}" from condition_router cannot use sourceHandle "${handle}"`);
    } else if (src.kind === 'human_approval' && handle !== 'approved' && handle !== 'rejected' && handle !== 'default') {
      errors.push(`Edge "${edge.id}" from human_approval cannot use sourceHandle "${handle}"`);
    } else if (src.kind !== 'condition_router' && src.kind !== 'human_approval' && handle !== 'default') {
      errors.push(`Edge "${edge.id}" from ${src.kind} cannot use branch sourceHandle "${handle}"`);
    }
    const pairKey = `${edge.source}->${edge.target}:${handle}`;
    if (seenEdgePairs.has(pairKey)) {
      errors.push(`Duplicate edge connection "${pairKey}"`);
      continue;
    }
    seenEdgePairs.add(pairKey);

    if (!isPortConnectionCompatible(src.kind, dst.kind)) {
      errors.push(`Incompatible port connection: ${src.kind} ("${src.id}") -> ${dst.kind} ("${dst.id}")`);
    }

    outgoing.get(edge.source)!.push({ target: edge.target, sourceHandle: handle });
    incoming.get(edge.target)!.push(edge.source);
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
  }

  // Kahn topological sort to guarantee acyclic DAG.
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited += 1;
    for (const edgeRef of outgoing.get(cur) ?? []) {
      const nextDeg = (inDegree.get(edgeRef.target) ?? 1) - 1;
      inDegree.set(edgeRef.target, nextDeg);
      if (nextDeg === 0) queue.push(edgeRef.target);
    }
  }
  if (visited !== nodeMap.size) {
    errors.push('Workflow graph contains a cycle (DAG required)');
  }

  // Every connector_action node MUST be gated by an approving `human_approval` edge (`approved`/`default`)
  // on ALL paths from every trigger! A `rejected` edge out of `human_approval` does NOT count as gating (R2A N4).
  for (const node of nodeMap.values()) {
    if (node.kind !== 'connector_action') continue;
    const cfg = node.config as ConnectorActionNodeConfig;
    if (!HIGH_IMPACT_CONNECTOR_ACTIONS.has(cfg.action)) continue;
    const reachedWithoutApproval = new Set<string>();
    const bfs: string[] = [];
    for (const n of nodeMap.values()) {
      if (n.kind === 'trigger') {
        reachedWithoutApproval.add(n.id);
        bfs.push(n.id);
      }
    }
    while (bfs.length > 0) {
      const cur = bfs.shift()!;
      const curNode = nodeMap.get(cur);
      for (const edgeRef of outgoing.get(cur) ?? []) {
        // ONLY an approving edge (`approved` or `default`) leaving `human_approval` gates downstream connectors!
        if (
          curNode?.kind === 'human_approval' &&
          (edgeRef.sourceHandle === 'approved' || edgeRef.sourceHandle === 'default')
        ) {
          continue;
        }
        if (!reachedWithoutApproval.has(edgeRef.target)) {
          reachedWithoutApproval.add(edgeRef.target);
          bfs.push(edgeRef.target);
        }
      }
    }
    if (reachedWithoutApproval.has(node.id)) {
      errors.push(
        `ConnectorAction node "${node.id}" (${cfg.action}) MUST be gated by an upstream approving human_approval edge on every execution path`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Deterministic RFC 8785 canonical JSON string covering ALL executable workflow semantics
 * (node kinds, labels, configs, edges, handles, version). Any structural or parameter edit
 * changes the resulting digest and invalidates all prior approvals!
 */
export function canonicalizeWorkflowForDigest(def: WorkflowDefinition): string {
  const normalized = {
    schemaVersion: def.schemaVersion,
    id: def.id,
    name: def.name.trim(),
    department: def.department.trim(),
    version: def.version,
    nodes: [...def.nodes]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((n) => ({
        id: n.id,
        kind: n.kind,
        label: n.label.trim(),
        config: n.config,
      })),
    edges: [...def.edges]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: e.sourceHandle ?? 'default',
        targetHandle: e.targetHandle ?? 'input',
      })),
  };
  return canonicalizeJson(normalized);
}

/** Schema-validated JSON export for Phase 3b Visual Editor. */
export function serializeWorkflowJson(def: WorkflowDefinition): string {
  const check = validateWorkflowDefinition(def);
  if (!check.ok) {
    throw new Error(`Cannot export invalid workflow: ${check.errors.join('; ')}`);
  }
  return JSON.stringify(def, null, 2);
}

/** Pure structural Kahn DAG cycle check (never relies on localized error wording). */
export function hasWorkflowCycle(def: Pick<WorkflowDefinition, 'nodes' | 'edges'>): boolean {
  const nodeIds = new Set(def.nodes.map((n) => n.id));
  const outgoing = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const id of nodeIds) {
    outgoing.set(id, []);
    inDegree.set(id, 0);
  }
  for (const edge of def.edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;
    if (edge.source === edge.target) return true;
    outgoing.get(edge.source)!.push(edge.target);
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
  }
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited += 1;
    for (const next of outgoing.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }
  return visited !== nodeIds.size;
}

/** Normalize canonical agent_step roleIds, optionally strip hostToolsEnabled, and lock requireNativeConfirmation. */
export function sanitizeWorkflowDefinition(
  def: WorkflowDefinition,
  options: { forceDisableHostTools?: boolean; forceRequireNativeConfirmation?: boolean } = {},
): { workflow: WorkflowDefinition; strippedHostToolsCount: number } {
  let strippedHostToolsCount = 0;
  const forceNative = options.forceRequireNativeConfirmation !== false;
  const nodes = def.nodes.map((node) => {
    if (node.kind === 'agent_step') {
      const cfg = node.config as AgentStepNodeConfig;
      const normalizedRoleId = normalizeAgentRoleId(cfg.roleId);
      const shouldStrip = options.forceDisableHostTools === true && cfg.hostToolsEnabled === true;
      if (shouldStrip) strippedHostToolsCount += 1;
      return {
        ...node,
        config: {
          ...cfg,
          roleId: normalizedRoleId,
          hostToolsEnabled: options.forceDisableHostTools ? false : cfg.hostToolsEnabled,
        },
      };
    }
    if (node.kind === 'human_approval' && forceNative) {
      const cfg = node.config as HumanApprovalNodeConfig;
      return {
        ...node,
        config: {
          ...cfg,
          requireNativeConfirmation: true,
        },
      };
    }
    return node;
  });
  return {
    workflow: {
      ...def,
      name: def.name.trim(),
      department: def.department.trim(),
      nodes,
    },
    strippedHostToolsCount,
  };
}

/**
 * Schema-validated JSON import for Phase 3b Visual Editor (fail-closed):
 *  - Enforces fast UTF-16 length guard + exact UTF-8 byte ceiling (`WORKFLOW_MAX_JSON_BYTES`).
 *  - Validates full schema/DAG/port/role/approval invariants BEFORE sanitizing.
 *  - Forces `hostToolsEnabled: false` on every imported `agent_step`, locks `requireNativeConfirmation: true`
 *    on `human_approval`, and normalizes `roleId` to canonical lowercase (G2).
 */
export function parseAndValidateWorkflowJson(
  rawJson: string,
): { ok: true; workflow: WorkflowDefinition; strippedHostToolsCount: number } | { ok: false; errors: string[] } {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return { ok: false, errors: ['JSON trống'] };
  }
  // Fast pre-check before allocating UTF-8 buffer (UTF-8 byte length is always >= UTF-16 code unit length).
  if (rawJson.length > WORKFLOW_MAX_JSON_BYTES) {
    return { ok: false, errors: [`Workflow JSON vượt giới hạn ${WORKFLOW_MAX_JSON_BYTES} bytes`] };
  }
  const utf8Bytes = new TextEncoder().encode(rawJson).length;
  if (utf8Bytes > WORKFLOW_MAX_JSON_BYTES) {
    return { ok: false, errors: [`Workflow JSON vượt giới hạn ${WORKFLOW_MAX_JSON_BYTES} bytes`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return { ok: false, errors: [`JSON không hợp lệ: ${err instanceof Error ? err.message : 'parse error'}`] };
  }
  const validation = validateWorkflowDefinition(parsed);
  if (!validation.ok) {
    return { ok: false, errors: validation.errors };
  }
  const { workflow, strippedHostToolsCount } = sanitizeWorkflowDefinition(parsed as WorkflowDefinition, {
    forceDisableHostTools: true,
    forceRequireNativeConfirmation: true,
  });
  return { ok: true, workflow, strippedHostToolsCount };
}

/**
 * 4 Built-in One-Person Company Workflow Templates (Phase 3a):
 *  1. Lead → Saler → Human Approval → CRM Follow-up Draft
 *  2. Ads Watchdog → Grower → Condition Router → Socrates Gate → Human Approval → Ads Draft
 *  3. Content Brief → Grower/Writer → Socrates Gate → Human Approval → Social Sandbox Draft + MyGraph Capture
 *  4. CRM Deal Won → Accountant Draft → Socrates Gate → Human Approval → Ledger Draft
 */
export const BUILT_IN_WORKFLOW_TEMPLATES: readonly WorkflowDefinition[] = Object.freeze([
  {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id: 'tpl-lead-saler-approval',
    name: 'Lead Inbox → Saler → Duyệt → CRM Nháp',
    description: 'Tiếp nhận lead mới, truy xuất ngữ cảnh MyGraph, Saler soạn kịch bản chăm sóc và chờ chủ duyệt trước khi lưu CRM nháp.',
    department: 'sales',
    version: 1,
    nodes: [
      {
        id: 'trig-lead',
        kind: 'trigger',
        label: 'Lead mới vào Inbox',
        position: { x: 40, y: 120 },
        config: { mode: 'event', eventTopic: 'crm.lead_received' },
      },
      {
        id: 'recall-crm',
        kind: 'mygraph_recall',
        label: 'Tra cứu MyGraph khách hàng',
        position: { x: 280, y: 120 },
        config: { queryTemplate: 'Lịch sử sản phẩm & kịch bản tư vấn cho {{trigger.topic}}', limit: 5, sensitivity: 'crm_pii' },
      },
      {
        id: 'agent-saler',
        kind: 'agent_step',
        label: 'Saler soạn phản hồi',
        position: { x: 540, y: 120 },
        config: {
          roleId: 'saler',
          tier: 'T1',
          promptTemplate: 'Phân loại mức nóng lead và soạn tin nhắn tư vấn ngắn gọn, không bịa giá.',
          sensitivity: 'crm_pii',
          hostToolsEnabled: false,
        },
      },
      {
        id: 'approve-saler',
        kind: 'human_approval',
        label: 'Chủ duyệt phản hồi CRM',
        position: { x: 800, y: 120 },
        config: {
          title: 'Xác nhận nháp phản hồi Lead',
          instructions: 'Kiểm tra giá bán, ưu đãi và tông giọng trước khi lưu nháp CRM.',
          requireNativeConfirmation: true,
          maxItems: 1,
        },
      },
      {
        id: 'conn-crm-draft',
        kind: 'connector_action',
        label: 'Lưu CRM Follow-up Draft',
        position: { x: 1060, y: 120 },
        config: {
          connector: 'crm_draft',
          action: 'crm_draft',
          supportsIdempotencyKey: true,
          captureToMyGraph: true,
          estimatedItems: 1,
        },
      },
    ],
    edges: [
      { id: 'e-lead-1', source: 'trig-lead', target: 'recall-crm' },
      { id: 'e-lead-2', source: 'recall-crm', target: 'agent-saler' },
      { id: 'e-lead-3', source: 'agent-saler', target: 'approve-saler' },
      { id: 'e-lead-4', source: 'approve-saler', target: 'conn-crm-draft', sourceHandle: 'approved' },
    ],
  },
  {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id: 'tpl-ads-watchdog-grower',
    name: 'Ads Watchdog → Grower → Socrates → Duyệt',
    description: 'Phát hiện bất thường chi phí Ads, Grower phân tích 5 tầng nguyên nhân, kiểm tra ngưỡng CPA/ROAS và Socrates phản biện trước khi trình chủ duyệt.',
    department: 'growth',
    version: 1,
    nodes: [
      {
        id: 'trig-ads',
        kind: 'trigger',
        label: 'Cảnh báo Ads Watchdog',
        position: { x: 40, y: 120 },
        config: { mode: 'schedule', scheduleCron: '0 */4 * * *' },
      },
      {
        id: 'recall-ads',
        kind: 'mygraph_recall',
        label: 'Nạp KPI & lịch sử Ads',
        position: { x: 260, y: 120 },
        config: { queryTemplate: 'KPI CIR mục tiêu và nguyên tắc tối ưu chiến dịch', limit: 5, sensitivity: 'internal' },
      },
      {
        id: 'agent-grower',
        kind: 'agent_step',
        label: 'Grower chẩn đoán 5 tầng',
        position: { x: 480, y: 120 },
        config: {
          roleId: 'grower',
          tier: 'T2',
          promptTemplate: 'Phân tích CPA/ROAS/Frequency và đề xuất thẻ điều chỉnh nháp (--draft).',
          sensitivity: 'internal',
          hostToolsEnabled: false,
        },
      },
      {
        id: 'cond-cpa',
        kind: 'condition_router',
        label: 'Kiểm tra vượt ngưỡng CPA',
        position: { x: 700, y: 120 },
        config: { jsonPath: '$.metrics.cpaRatio', operator: 'gt', expectedValue: 1.2 },
      },
      {
        id: 'soc-ads',
        kind: 'socrates_gate',
        label: 'Socrates phản biện đề xuất',
        position: { x: 920, y: 120 },
        config: {
          tier: 'T2',
          sensitivity: 'internal',
          maxSendBackRounds: 2,
          downstreamRequiresHumanApproval: true,
        },
      },
      {
        id: 'approve-ads',
        kind: 'human_approval',
        label: 'Chủ duyệt thẻ Ads nháp',
        position: { x: 1140, y: 120 },
        config: {
          title: 'Duyệt đề xuất tối ưu ngân sách Ads',
          instructions: 'Đối chiếu số liệu thực và rủi ro Learning Phase trước khi lưu thẻ hành động.',
          requireNativeConfirmation: true,
          maxSpendVnd: 500_000,
          maxItems: 5,
        },
      },
      {
        id: 'conn-ads-draft',
        kind: 'connector_action',
        label: 'Tạo Ads Draft Action',
        position: { x: 1360, y: 120 },
        config: {
          connector: 'ads_draft',
          action: 'ads_draft',
          supportsIdempotencyKey: true,
          captureToMyGraph: true,
          estimatedItems: 1,
        },
      },
    ],
    edges: [
      { id: 'e-ads-1', source: 'trig-ads', target: 'recall-ads' },
      { id: 'e-ads-2', source: 'recall-ads', target: 'agent-grower' },
      { id: 'e-ads-3', source: 'agent-grower', target: 'cond-cpa' },
      { id: 'e-ads-4', source: 'cond-cpa', target: 'soc-ads', sourceHandle: 'true' },
      { id: 'e-ads-5', source: 'soc-ads', target: 'approve-ads' },
      { id: 'e-ads-6', source: 'approve-ads', target: 'conn-ads-draft', sourceHandle: 'approved' },
    ],
  },
  {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id: 'tpl-content-writer-socrates',
    name: 'Content Brief → Grower → Socrates → Social Sandbox Draft',
    description: 'Từ brief nội dung, nạp giọng văn thương hiệu từ MyGraph, soạn bài, Socrates kiểm chứng bằng chứng, chờ chủ duyệt rồi xuất bản nháp Sandbox + ghi nhận MyGraph.',
    department: 'marketing',
    version: 1,
    nodes: [
      {
        id: 'trig-content',
        kind: 'trigger',
        label: 'Khởi chạy Content Brief',
        position: { x: 40, y: 120 },
        config: { mode: 'manual' },
      },
      {
        id: 'recall-brand',
        kind: 'mygraph_recall',
        label: 'Nạp Brand Voice từ MyGraph',
        position: { x: 260, y: 120 },
        config: { queryTemplate: 'Brand voice, từ khóa sản phẩm và case study đã duyệt', limit: 6, sensitivity: 'internal' },
      },
      {
        id: 'agent-content',
        kind: 'agent_step',
        label: 'Grower soạn bài bán hàng',
        position: { x: 500, y: 120 },
        config: {
          roleId: 'grower',
          tier: 'T1',
          promptTemplate: 'Viết bài đăng Facebook/Telegram bám sát số liệu thật từ MyGraph, không phóng đại.',
          sensitivity: 'internal',
          hostToolsEnabled: false,
        },
      },
      {
        id: 'soc-content',
        kind: 'socrates_gate',
        label: 'Socrates kiểm chứng nội dung',
        position: { x: 740, y: 120 },
        config: {
          tier: 'T2',
          sensitivity: 'internal',
          maxSendBackRounds: 2,
          downstreamRequiresHumanApproval: true,
        },
      },
      {
        id: 'approve-content',
        kind: 'human_approval',
        label: 'Chủ duyệt bài nháp',
        position: { x: 980, y: 120 },
        config: {
          title: 'Duyệt bài đăng Social Sandbox',
          instructions: 'Đọc kỹ thông điệp & CTA trước khi lưu bản nháp vào Sandbox.',
          requireNativeConfirmation: true,
          maxItems: 1,
        },
      },
      {
        id: 'conn-social-sandbox',
        kind: 'connector_action',
        label: 'Lưu Social Sandbox Draft + MyGraph',
        position: { x: 1220, y: 120 },
        config: {
          connector: 'social_draft_sandbox',
          action: 'social_draft_sandbox',
          supportsIdempotencyKey: true,
          captureToMyGraph: true,
          estimatedItems: 1,
        },
      },
    ],
    edges: [
      { id: 'e-cnt-1', source: 'trig-content', target: 'recall-brand' },
      { id: 'e-cnt-2', source: 'recall-brand', target: 'agent-content' },
      { id: 'e-cnt-3', source: 'agent-content', target: 'soc-content' },
      { id: 'e-cnt-4', source: 'soc-content', target: 'approve-content' },
      { id: 'e-cnt-5', source: 'approve-content', target: 'conn-social-sandbox', sourceHandle: 'approved' },
    ],
  },
  {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id: 'tpl-crm-deal-accountant',
    name: 'Deal CRM Won → Accountant Nháp → Socrates → Duyệt Sổ',
    description: 'Khi chốt đơn CRM, Accountant lập bút toán ghi nhận doanh thu quản trị (số nguyên VND, không chuyển tiền), Socrates đối chiếu rồi chờ chủ duyệt ghi sổ.',
    department: 'finance',
    version: 1,
    nodes: [
      {
        id: 'trig-deal',
        kind: 'trigger',
        label: 'Sự kiện CRM Deal Won',
        position: { x: 40, y: 120 },
        config: { mode: 'event', eventTopic: 'crm.deal_won' },
      },
      {
        id: 'recall-fin',
        kind: 'mygraph_recall',
        label: 'Nạp quy tắc phân loại sổ quản trị',
        position: { x: 260, y: 120 },
        config: { queryTemplate: 'Quy tắc ghi nhận doanh thu & chi phí quản trị VND', limit: 4, sensitivity: 'finance_confidential' },
      },
      {
        id: 'agent-accountant',
        kind: 'agent_step',
        label: 'Accountant lập bút toán nháp',
        position: { x: 500, y: 120 },
        config: {
          roleId: 'accountant',
          tier: 'T2',
          promptTemplate: 'Lập bút toán doanh thu/COGS nháp bằng số nguyên VND cân bằng Nợ = Có, tuyệt đối không tư vấn thuế.',
          sensitivity: 'finance_confidential',
          hostToolsEnabled: false,
        },
      },
      {
        id: 'soc-fin',
        kind: 'socrates_gate',
        label: 'Socrates đối chiếu Nợ/Có',
        position: { x: 740, y: 120 },
        config: {
          tier: 'T2',
          sensitivity: 'finance_confidential',
          maxSendBackRounds: 2,
          downstreamRequiresHumanApproval: true,
        },
      },
      {
        id: 'approve-fin',
        kind: 'human_approval',
        label: 'Chủ duyệt bút toán nháp',
        position: { x: 980, y: 120 },
        config: {
          title: 'Xác nhận bút toán quản trị nội bộ',
          instructions: 'Kiểm tra số tiền nguyên VND & mã đơn trước khi ghi nháp vào Sổ Quản Trị.',
          requireNativeConfirmation: true,
          maxItems: 1,
        },
      },
      {
        id: 'conn-ledger-draft',
        kind: 'connector_action',
        label: 'Lưu Management Ledger Draft',
        position: { x: 1220, y: 120 },
        config: {
          connector: 'ledger_draft',
          action: 'ledger_draft',
          supportsIdempotencyKey: true,
          captureToMyGraph: true,
          estimatedItems: 1,
        },
      },
    ],
    edges: [
      { id: 'e-fin-1', source: 'trig-deal', target: 'recall-fin' },
      { id: 'e-fin-2', source: 'recall-fin', target: 'agent-accountant' },
      { id: 'e-fin-3', source: 'agent-accountant', target: 'soc-fin' },
      { id: 'e-fin-4', source: 'soc-fin', target: 'approve-fin' },
      { id: 'e-fin-5', source: 'approve-fin', target: 'conn-ledger-draft', sourceHandle: 'approved' },
    ],
  },
]);
