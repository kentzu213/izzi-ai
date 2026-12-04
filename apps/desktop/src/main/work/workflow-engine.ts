/**
 * WorkflowEngine — Executable 7-Node Visual Workflow Engine on `WorkKernel` +
 * `BudgetLedger` + `SocratesVerificationGate` + 2-Phase `UnifiedActionGate` +
 * DNS-Pinning `SsrfGuard` (Phase 3a + 3b).
 *
 * Security & architecture invariants (fail-closed):
 *  - Executes directly on `WorkKernel` (NO 4th orchestration engine!).
 *  - Persists validated `WorkflowDefinition`s in `WorkDb` (`workflow_definitions`);
 *    saving ANY edit computes a new RFC 8785 `graphDigest` and immediately calls
 *    `UnifiedActionGate.revokeStaleWorkflowGrants()` so old approvals can never execute!
 *  - `AgentStep` defaults `hostToolsEnabled: false`, validates canonical `roleId`,
 *    and reserves/settles integer micro-USD via `BudgetLedger`.
 *  - `ConditionRouter` evaluates strictly via deterministic `evaluateSafeCondition`
 *    (ZERO `eval()`, ZERO prototype traversal) and marks unselected branch nodes `skipped`.
 *  - `HumanApproval` pauses the `WorkKernel` step, binding both `graphDigest` and
 *    `artifactDigest`, and requires main-process `UnifiedActionGate.issueSignedGrant()`
 *    (with native owner confirmation) before any downstream `ConnectorAction` may execute.
 *  - `ConnectorAction` executes ONLY via `UnifiedActionGate.executeWithGate()`, uses
 *    `executeSsrfGuardedHttpsRequest()` for any `webhook_post` URL, and propagates `in_doubt`
 *    without auto-retry if a non-idempotent connector fails mid-flight.
 *
 * @module main/work/workflow-engine
 */
import { createHash, randomUUID } from 'node:crypto';
import { getAgentRoleContract } from '../../shared/agent-role-contracts';
import {
  BUILT_IN_WORKFLOW_TEMPLATES,
  WORKFLOW_MAX_STEPS,
  canonicalizeWorkflowForDigest,
  evaluateSafeCondition,
  validateWorkflowDefinition,
  type AgentStepNodeConfig,
  type ConditionRouterNodeConfig,
  type ConnectorActionNodeConfig,
  type HumanApprovalNodeConfig,
  type MyGraphRecallNodeConfig,
  type SocratesGateNodeConfig,
  type WorkflowDefinition,
  type WorkflowEdgeBranch,
  type WorkflowExecutionResult,
  type WorkflowNodeDefinition,
  type WorkflowNodeTraceRecord,
  type WorkflowSensitivity,
} from '../../shared/workflow-types';
import {
  maxDataSensitivity,
  type DataSensitivityClass,
} from '../agent/provider-resolver';
import {
  DEFAULT_HARNESS_MODEL_PROFILES,
  routeHarnessStep,
  type HarnessModelProfile,
  type HarnessRouteDecision,
} from '../agents/harness-router';
import {
  runSocratesVerificationGate,
  SOCRATES_ESTIMATED_OUTPUT_TOKENS,
  type SocratesModelExecutor,
} from '../agents/socrates-gate';
import type { OwnerRoutingPolicy } from '../agents/orchestrator-runtime';
import { sha256CanonicalJson } from '../security/canonical-hash';
import {
  executeSsrfGuardedHttpsRequest,
  type PinnedHttpsRequestOptions,
} from '../security/ssrf-guard';
import { BudgetLedger, type BudgetLimitsPolicy } from './budget-ledger';
import {
  UnifiedActionGate,
  type ActionGateConnectorExecutor,
  type ConnectorExecutionOutcome,
} from './unified-action-gate';
import { WorkKernel } from './work-kernel';
import type { WorkDb } from './work-sqlite';

export interface SavedWorkflowRecord {
  id: string;
  name: string;
  department: string;
  version: number;
  graphDigest: string;
  definition: WorkflowDefinition;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowRecallProvider {
  recall: (input: {
    query: string;
    limit: number;
    sensitivity: DataSensitivityClass;
  }) => Promise<{ items: Array<{ id: string; title: string; snippet: string }>; tainted?: boolean }>;
  capture?: (input: {
    workflowId: string;
    runId: string;
    nodeId: string;
    summary: string;
    tainted: boolean;
    sensitivity: DataSensitivityClass;
  }) => Promise<{ capturedId: string }>;
}

export interface WorkflowAgentExecutorInput {
  runId: string;
  node: WorkflowNodeDefinition;
  config: AgentStepNodeConfig;
  route: HarnessRouteDecision;
  context: Record<string, unknown>;
  tainted: boolean;
  sensitivity: DataSensitivityClass;
  maxOutputTokens: number;
}

export interface WorkflowAgentExecutorResult {
  output: Record<string, unknown>;
  taintedOutput?: boolean;
  outputSensitivity?: DataSensitivityClass;
  actualMicroUsd: number;
  actualInputTokens: number;
  actualOutputTokens: number;
}

export type WorkflowAgentExecutor = (
  input: WorkflowAgentExecutorInput,
) => Promise<WorkflowAgentExecutorResult>;

export interface WorkflowEngineDeps {
  db: WorkDb;
  kernel: WorkKernel;
  ledger: BudgetLedger;
  actionGate: UnifiedActionGate;
  executeAgentNode: WorkflowAgentExecutor;
  executeSocratesReview?: SocratesModelExecutor;
  recallProvider?: WorkflowRecallProvider;
  /** Proved safe connector executors keyed by connector id (e.g. `social_draft_sandbox`, `crm_draft`). */
  connectorExecutors?: Readonly<Record<string, ActionGateConnectorExecutor>>;
  /** Trusted main-process model profiles. */
  trustedProfiles?: readonly HarnessModelProfile[];
  /** Trusted owner routing policy from ProviderSettingsStore. */
  ownerRoutingPolicy?: OwnerRoutingPolicy | (() => OwnerRoutingPolicy);
  /** SSRF guard options (extra blocked ports/hosts, injectable lookup/transport for tests). */
  ssrfOptions?: PinnedHttpsRequestOptions;
  nowMs?: () => number;
}

export interface RunWorkflowInput {
  workflowId: string;
  runId?: string;
  triggerPayload?: Record<string, unknown>;
  triggerTainted?: boolean;
  budgetPolicy?: Partial<BudgetLimitsPolicy>;
}

export interface ApproveWorkflowPauseInput {
  runId: string;
  nodeId: string;
  expectedGraphDigest: string;
  expectedArtifactDigest: string;
  approved: boolean;
  reviewerNote?: string;
}

interface RawSavedWorkflowRow {
  id: string;
  name: string;
  department: string;
  version: number;
  graph_digest: string;
  definition_json: string;
  created_at: string;
  updated_at: string;
}

interface RawWorkflowRunStateRow {
  run_id: string;
  workflow_id: string;
  graph_digest: string;
  definition_json: string;
  context_json: string;
  traces_json: string;
  active_grants_json: string;
  budget_policy_json: string;
  updated_at: string;
}

export function ensureWorkflowEngineSchema(db: WorkDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_definitions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      department TEXT NOT NULL DEFAULT 'executive',
      version INTEGER NOT NULL DEFAULT 1,
      graph_digest TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workflow_run_state (
      run_id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      graph_digest TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      context_json TEXT NOT NULL DEFAULT '{}',
      traces_json TEXT NOT NULL DEFAULT '[]',
      active_grants_json TEXT NOT NULL DEFAULT '{}',
      budget_policy_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );
  `);
}

export function computeWorkflowGraphDigest(def: WorkflowDefinition): string {
  const canonical = canonicalizeWorkflowForDigest(def);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function topologicalOrder(def: WorkflowDefinition): WorkflowNodeDefinition[] {
  const nodeMap = new Map(def.nodes.map((n) => [n.id, n]));
  const inDeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of def.nodes) {
    inDeg.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of def.edges) {
    adj.get(e.source)?.push(e.target);
    inDeg.set(e.target, (inDeg.get(e.target) ?? 0) + 1);
  }
  const q: string[] = [...def.nodes.filter((n) => (inDeg.get(n.id) ?? 0) === 0).map((n) => n.id)].sort();
  const ordered: WorkflowNodeDefinition[] = [];
  while (q.length > 0) {
    const cur = q.shift()!;
    const node = nodeMap.get(cur);
    if (node) ordered.push(node);
    for (const next of adj.get(cur) ?? []) {
      const d = (inDeg.get(next) ?? 1) - 1;
      inDeg.set(next, d);
      if (d === 0) {
        q.push(next);
        q.sort();
      }
    }
  }
  return ordered;
}

function canonicalRoleForWorkflowNode(node: WorkflowNodeDefinition): string {
  if (node.kind === 'agent_step') {
    const cfg = node.config as AgentStepNodeConfig;
    if (getAgentRoleContract(cfg.roleId)) return cfg.roleId;
  }
  if (node.kind === 'socrates_gate') return 'socrates';
  return 'orchestrator';
}

export class WorkflowEngine {
  private readonly nowMs: () => number;

  constructor(private readonly deps: WorkflowEngineDeps) {
    this.nowMs = deps.nowMs ?? Date.now;
    ensureWorkflowEngineSchema(deps.db);
  }

  private resolveOwnerPolicy(): OwnerRoutingPolicy {
    if (!this.deps.ownerRoutingPolicy) {
      return { customEnabled: false, allowSensitiveCustomEndpoint: false };
    }
    const raw =
      typeof this.deps.ownerRoutingPolicy === 'function'
        ? this.deps.ownerRoutingPolicy()
        : this.deps.ownerRoutingPolicy;
    return {
      customEnabled: Boolean(raw?.customEnabled),
      allowSensitiveCustomEndpoint: Boolean(raw?.allowSensitiveCustomEndpoint),
    };
  }

  /** Return all 4 built-in One-Person Company templates with computed RFC 8785 graph digests. */
  listTemplates(): Array<{ template: WorkflowDefinition; graphDigest: string }> {
    return BUILT_IN_WORKFLOW_TEMPLATES.map((template) => ({
      template,
      graphDigest: computeWorkflowGraphDigest(template),
    }));
  }

  /** Persist a validated workflow definition; revokes all stale approvals when `graphDigest` changes (Phase 3b). */
  saveWorkflow(def: WorkflowDefinition): {
    ok: true;
    saved: SavedWorkflowRecord;
    revokedGrantsCount: number;
  } | { ok: false; errors: string[] } {
    const check = validateWorkflowDefinition(def);
    if (!check.ok) return { ok: false, errors: check.errors };

    const graphDigest = computeWorkflowGraphDigest(def);
    const nowIso = new Date(this.nowMs()).toISOString();

    const { saved, revokedGrantsCount } = this.deps.db.transaction(() => {
      const existing = this.deps.db.get<RawSavedWorkflowRow>(
        'SELECT * FROM workflow_definitions WHERE id = ?',
        def.id,
      );
      const createdAt = existing?.created_at ?? nowIso;
      const nextVersion = existing && existing.graph_digest !== graphDigest
        ? Math.max(def.version, existing.version + 1)
        : def.version;
      const storedDef: WorkflowDefinition = { ...def, version: nextVersion };
      const finalDigest = computeWorkflowGraphDigest(storedDef);

      this.deps.db.run(
        `INSERT INTO workflow_definitions (
          id, name, department, version, graph_digest, definition_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          department = excluded.department,
          version = excluded.version,
          graph_digest = excluded.graph_digest,
          definition_json = excluded.definition_json,
          updated_at = excluded.updated_at`,
        storedDef.id,
        storedDef.name.trim(),
        storedDef.department.trim() || 'executive',
        storedDef.version,
        finalDigest,
        JSON.stringify(storedDef),
        createdAt,
        nowIso,
      );

      const revoked = this.deps.actionGate.revokeStaleWorkflowGrants(
        storedDef.id,
        finalDigest,
      );

      const record: SavedWorkflowRecord = {
        id: storedDef.id,
        name: storedDef.name.trim(),
        department: storedDef.department.trim() || 'executive',
        version: storedDef.version,
        graphDigest: finalDigest,
        definition: storedDef,
        createdAt,
        updatedAt: nowIso,
      };
      return { saved: record, revokedGrantsCount: revoked };
    });

    return { ok: true, saved, revokedGrantsCount };
  }

  getWorkflow(workflowId: string): SavedWorkflowRecord | null {
    const row = this.deps.db.get<RawSavedWorkflowRow>(
      'SELECT * FROM workflow_definitions WHERE id = ?',
      workflowId,
    );
    if (row) {
      return {
        id: row.id,
        name: row.name,
        department: row.department,
        version: row.version,
        graphDigest: row.graph_digest,
        definition: JSON.parse(row.definition_json) as WorkflowDefinition,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    }
    const tpl = BUILT_IN_WORKFLOW_TEMPLATES.find((t) => t.id === workflowId);
    if (!tpl) return null;
    const nowIso = new Date(this.nowMs()).toISOString();
    return {
      id: tpl.id,
      name: tpl.name,
      department: tpl.department,
      version: tpl.version,
      graphDigest: computeWorkflowGraphDigest(tpl),
      definition: tpl,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  listSavedWorkflows(): SavedWorkflowRecord[] {
    return this.deps.db
      .all<RawSavedWorkflowRow>('SELECT * FROM workflow_definitions ORDER BY updated_at DESC')
      .map((row) => ({
        id: row.id,
        name: row.name,
        department: row.department,
        version: row.version,
        graphDigest: row.graph_digest,
        definition: JSON.parse(row.definition_json) as WorkflowDefinition,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
  }

  /** Start a new workflow run on `WorkKernel` and execute until completion, pause, or failure. */
  async runWorkflow(input: RunWorkflowInput): Promise<WorkflowExecutionResult> {
    const record = this.getWorkflow(input.workflowId);
    if (!record) {
      throw new Error(`Workflow "${input.workflowId}" not found`);
    }
    const check = validateWorkflowDefinition(record.definition);
    if (!check.ok) {
      throw new Error(`Invalid workflow "${record.id}": ${check.errors.join('; ')}`);
    }

    const def = record.definition;
    const graphDigest = computeWorkflowGraphDigest(def);
    const ordered = topologicalOrder(def);
    const runId = input.runId?.trim() || `wf-run-${randomUUID()}`;
    const now = this.nowMs();

    // Compile validated workflow graph directly onto `WorkKernel` (single execution substrate!).
    const incomingByNode = new Map<string, string[]>();
    for (const n of ordered) incomingByNode.set(n.id, []);
    for (const e of def.edges) {
      incomingByNode.get(e.target)?.push(e.source);
    }

    this.deps.kernel.createRun({
      id: runId,
      kind: 'workflow',
      goal: `${def.name} (${def.id}@v${def.version})`,
      department: def.department || 'executive',
      initiallyTainted: Boolean(input.triggerTainted),
      maxDepth: 2,
      maxParallel: 1,
      maxSteps: Math.min(WORKFLOW_MAX_STEPS, Math.max(ordered.length + 2, 10)),
      steps: ordered.map((node) => ({
        id: node.id,
        roleId: canonicalRoleForWorkflowNode(node),
        kind: node.kind,
        dependsOn: incomingByNode.get(node.id) ?? [],
        maxAttempts: 2,
        input: { label: node.label, kind: node.kind },
      })),
      metadata: { workflowId: def.id, graphDigest },
      nowMs: now,
    });

    const initialContext: Record<string, unknown> = {
      trigger: input.triggerPayload ?? {},
      nodes: {},
    };
    const initialTraces: WorkflowNodeTraceRecord[] = ordered.map((n) => ({
      nodeId: n.id,
      kind: n.kind,
      label: n.label,
      status: 'pending',
      microUsd: 0,
      tainted: Boolean(input.triggerTainted),
      sensitivity: 'general',
    }));

    this.saveRunState({
      runId,
      workflowId: def.id,
      graphDigest,
      definition: def,
      context: initialContext,
      traces: initialTraces,
      activeGrants: {},
      budgetPolicy: input.budgetPolicy ?? {},
    });

    return this.advanceRun(runId);
  }

  /**
   * Resolve a paused `HumanApproval` node:
   *  - Re-validates live workflow `graphDigest` (if edited since pause -> fails closed!).
   *  - Issues a main-process HMAC-signed grant via `UnifiedActionGate.issueSignedGrant()`
   *    (which invokes `confirmWithOwner` native confirmation) for downstream `connector_action` nodes!
   *  - Resumes the `WorkKernel` run cleanly.
   */
  async resolveHumanApproval(input: ApproveWorkflowPauseInput): Promise<WorkflowExecutionResult> {
    const state = this.loadRunState(input.runId);
    if (!state) {
      throw new Error(`Workflow run "${input.runId}" not found`);
    }
    const latestWorkflow = this.getWorkflow(state.workflowId);
    const liveDigest = latestWorkflow
      ? computeWorkflowGraphDigest(latestWorkflow.definition)
      : state.graphDigest;
    if (liveDigest !== state.graphDigest || input.expectedGraphDigest !== state.graphDigest) {
      throw new Error('Workflow graphDigest changed after pause; approval invalidated');
    }

    const step = this.deps.kernel.getSteps(input.runId).find((s) => s.id === input.nodeId);
    if (!step || step.status !== 'awaiting_approval') {
      throw new Error(`Step "${input.nodeId}" is not awaiting approval`);
    }

    if (!input.approved) {
      this.deps.kernel.resolveApprovalPause(input.runId, input.nodeId, {
        approved: false,
        expectedArtifactDigest: input.expectedArtifactDigest,
        reviewerNote: input.reviewerNote ?? 'owner_denied',
        nowMs: this.nowMs(),
      });
      const idx = state.traces.findIndex((t) => t.nodeId === input.nodeId);
      if (idx !== -1) {
        state.traces[idx] = {
          ...state.traces[idx],
          status: 'failed',
          error: input.reviewerNote || 'approval_denied_by_human',
        };
      }
      this.saveRunState(state);
      return this.buildExecutionResult(state, 'failed');
    }

    // Issue main-process signed consume-once grants ONLY when resolving an explicit `human_approval` node
    // (resolving a paused `socrates_gate` NEVER directly mints connector grants!).
    const approvalNode = state.definition.nodes.find((n) => n.id === input.nodeId);
    const approvalCfg = (approvalNode?.config ?? {}) as Partial<HumanApprovalNodeConfig>;
    const downstreamConnectorNodes: WorkflowNodeDefinition[] = [];
    if (approvalNode?.kind === 'human_approval') {
      const nodeById = new Map(state.definition.nodes.map((n) => [n.id, n]));
      const visited = new Set<string>([input.nodeId]);
      const bfsQueue: string[] = [];
      for (const e of state.definition.edges) {
        if (
          e.source === input.nodeId &&
          (e.sourceHandle === undefined || e.sourceHandle === 'default' || e.sourceHandle === 'approved')
        ) {
          bfsQueue.push(e.target);
        }
      }
      while (bfsQueue.length > 0) {
        const targetId = bfsQueue.shift()!;
        if (visited.has(targetId)) continue;
        visited.add(targetId);
        const targetNode = nodeById.get(targetId);
        if (!targetNode || targetNode.kind === 'human_approval') continue;
        if (targetNode.kind === 'connector_action') {
          downstreamConnectorNodes.push(targetNode);
        }
        for (const e of state.definition.edges) {
          if (e.source === targetId) bfsQueue.push(e.target);
        }
      }
    }

    const payloadSnapshot = step.pausedOutput ?? (state.context.lastArtifact as Record<string, unknown>) ?? {};
    const newlyIssuedGrantIds: string[] = [];

    for (const connNode of downstreamConnectorNodes) {
      const cfg = connNode.config as ConnectorActionNodeConfig;
      const grantRes = await this.deps.actionGate.issueSignedGrant({
        workflowId: state.workflowId,
        runId: state.runId,
        stepId: connNode.id,
        connector: cfg.connector,
        action: cfg.action,
        idempotencyKey: `${state.runId}:${connNode.id}`,
        graphDigest: state.graphDigest,
        payload: payloadSnapshot,
        supportsIdempotencyKey: cfg.supportsIdempotencyKey,
        limits: {
          maxSpendVnd: approvalCfg.maxSpendVnd ?? cfg.estimatedSpendVnd ?? 0,
          maxItems: approvalCfg.maxItems ?? cfg.estimatedItems ?? 1,
          maxRecipients: approvalCfg.maxRecipients ?? cfg.estimatedRecipients ?? 0,
        },
        nowMs: this.nowMs(),
      });
      if (!grantRes.ok) {
        // Roll back any grants already issued in this approval round so zero orphaned grants linger!
        for (const issuedId of newlyIssuedGrantIds) {
          this.deps.actionGate.revokeGrant(issuedId, 'partial_approval_denied_rollback');
        }
        for (const prevNode of downstreamConnectorNodes) {
          delete state.activeGrants[prevNode.id];
        }
        // Owner denied native confirmation or kill switch engaged -> deny pause cleanly!
        this.deps.kernel.resolveApprovalPause(input.runId, input.nodeId, {
          approved: false,
          expectedArtifactDigest: input.expectedArtifactDigest,
          reviewerNote: `${grantRes.code}:${grantRes.reason}`,
          nowMs: this.nowMs(),
        });
        const idx = state.traces.findIndex((t) => t.nodeId === input.nodeId);
        if (idx !== -1) {
          state.traces[idx] = { ...state.traces[idx], status: 'failed', error: `${grantRes.code}:${grantRes.reason}` };
        }
        this.saveRunState(state);
        return this.buildExecutionResult(state, 'failed');
      }
      newlyIssuedGrantIds.push(grantRes.grant.grantId);
      state.activeGrants[connNode.id] = {
        grantId: grantRes.grant.grantId,
        payload: payloadSnapshot,
      };
    }

    // Complete the HumanApproval step cleanly in WorkKernel bound to expectedArtifactDigest!
    const completedApproval = this.deps.kernel.resolveApprovalPause(input.runId, input.nodeId, {
      approved: true,
      completeDirectly: true,
      expectedArtifactDigest: input.expectedArtifactDigest,
      approvalId: Object.values(state.activeGrants)[0]?.grantId ?? `appr-${randomUUID()}`,
      reviewerNote: input.reviewerNote ?? 'approved',
      nowMs: this.nowMs(),
    });
    const idx = state.traces.findIndex((t) => t.nodeId === input.nodeId);
    if (idx !== -1) {
      state.traces[idx] = {
        ...state.traces[idx],
        status: 'completed',
        receiptDigest: completedApproval.receiptDigest,
      };
    }
    this.saveRunState(state);
    return this.advanceRun(input.runId);
  }

  /** Operator Kill Switch for a workflow run. */
  cancelWorkflowRun(runId: string, reason = 'cancelled_by_operator'): WorkflowExecutionResult {
    this.deps.kernel.cancelRun(runId, reason, this.nowMs());
    const state = this.loadRunState(runId);
    if (!state) {
      throw new Error(`Workflow run "${runId}" not found`);
    }
    for (const binding of Object.values(state.activeGrants)) {
      this.deps.actionGate.revokeGrant(binding.grantId, `run_cancelled:${reason}`);
    }
    state.traces = state.traces.map((t) =>
      t.status === 'pending' || t.status === 'running' || t.status === 'awaiting_approval'
        ? { ...t, status: 'cancelled', error: reason }
        : t,
    );
    this.saveRunState(state);
    return this.buildExecutionResult(state, 'cancelled');
  }

  getRunResult(runId: string): WorkflowExecutionResult | null {
    const state = this.loadRunState(runId);
    if (!state) return null;
    const run = this.deps.kernel.getRun(runId);
    const hasInDoubt = state.traces.some((t) => t.status === 'in_doubt');
    const status: WorkflowExecutionResult['status'] = hasInDoubt
      ? 'in_doubt'
      : run?.status === 'completed'
        ? 'completed'
        : run?.status === 'awaiting_approval'
          ? 'awaiting_approval'
          : run?.status === 'cancelled'
            ? 'cancelled'
            : 'failed';
    return this.buildExecutionResult(state, status);
  }

  private async advanceRun(runId: string): Promise<WorkflowExecutionResult> {
    const state = this.loadRunState(runId)!;
    const nodeById = new Map(state.definition.nodes.map((n) => [n.id, n]));
    const skippedNodes = new Set<string>(
      state.traces.filter((t) => t.status === 'skipped').map((t) => t.nodeId),
    );
    const startMs = this.nowMs();

    while (true) {
      const liveRun = this.deps.kernel.getRun(runId);
      if (!liveRun) break;
      if (liveRun.status === 'cancelled') {
        return this.buildExecutionResult(state, 'cancelled');
      }
      if (liveRun.status === 'completed' || liveRun.status === 'failed' || liveRun.status === 'blocked') {
        break;
      }

      const claimed = this.deps.kernel.claimNextStep(runId, {
        workerId: 'wf-engine',
        nowMs: this.nowMs(),
      });
      if (!claimed) break;

      const node = nodeById.get(claimed.step.id);
      if (!node) {
        this.deps.kernel.failStep(runId, claimed.step.id, claimed.leaseToken, {
          error: 'missing_workflow_node',
          noRetry: true,
          nowMs: this.nowMs(),
        });
        break;
      }

      const traceIdx = state.traces.findIndex((t) => t.nodeId === node.id);
      const updateTrace = (patch: Partial<WorkflowNodeTraceRecord>) => {
        if (traceIdx !== -1) {
          state.traces[traceIdx] = { ...state.traces[traceIdx], ...patch };
        }
      };

      // Skip nodes belonging to an untaken condition branch cleanly.
      if (skippedNodes.has(node.id)) {
        this.deps.kernel.completeStep(runId, node.id, claimed.leaseToken, {
          output: { skipped: true },
          taintedOutput: claimed.runTainted,
          nowMs: this.nowMs(),
        });
        updateTrace({ status: 'skipped' });
        this.saveRunState(state);
        continue;
      }

      updateTrace({ status: 'running', tainted: claimed.runTainted, sensitivity: claimed.runSensitivity });

      try {
        const outcome = await this.executeNode(state, node, claimed, skippedNodes, startMs, updateTrace);
        this.saveRunState(state);
        if (outcome === 'paused') {
          return this.buildExecutionResult(state, 'awaiting_approval');
        }
        if (outcome === 'in_doubt') {
          return this.buildExecutionResult(state, 'in_doubt');
        }
        if (outcome === 'failed') {
          return this.buildExecutionResult(state, 'failed');
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        try {
          this.deps.kernel.failStep(runId, node.id, claimed.leaseToken, {
            error: msg,
            noRetry: true,
            nowMs: this.nowMs(),
          });
        } catch {
          /* run may already be terminal */
        }
        updateTrace({ status: 'failed', error: msg });
        this.saveRunState(state);
        return this.buildExecutionResult(state, 'failed');
      }
    }

    const finalRun = this.deps.kernel.getRun(runId);
    const hasInDoubt = state.traces.some((t) => t.status === 'in_doubt');
    const finalStatus: WorkflowExecutionResult['status'] = hasInDoubt
      ? 'in_doubt'
      : finalRun?.status === 'completed'
        ? 'completed'
        : finalRun?.status === 'awaiting_approval'
          ? 'awaiting_approval'
          : finalRun?.status === 'cancelled'
            ? 'cancelled'
            : 'failed';
    return this.buildExecutionResult(state, finalStatus);
  }

  private async executeNode(
    state: PersistedWorkflowRunState,
    node: WorkflowNodeDefinition,
    claimed: { step: { id: string; attempts: number }; leaseToken: string; runTainted: boolean; runSensitivity: DataSensitivityClass },
    skippedNodes: Set<string>,
    startMs: number,
    updateTrace: (patch: Partial<WorkflowNodeTraceRecord>) => void,
  ): Promise<'continue' | 'paused' | 'failed' | 'in_doubt'> {
    const runId = state.runId;
    const nodeOutputs = (state.context.nodes as Record<string, unknown>) ?? {};

    switch (node.kind) {
      case 'trigger': {
        const out = { triggeredAt: new Date(this.nowMs()).toISOString(), payload: state.context.trigger ?? {} };
        nodeOutputs[node.id] = out;
        state.context.nodes = nodeOutputs;
        const completed = this.deps.kernel.completeStep(runId, node.id, claimed.leaseToken, {
          output: out,
          taintedOutput: claimed.runTainted,
          nowMs: this.nowMs(),
        });
        updateTrace({ status: 'completed', receiptDigest: completed.receiptDigest });
        return 'continue';
      }

      case 'mygraph_recall': {
        const cfg = node.config as MyGraphRecallNodeConfig;
        const sens = maxDataSensitivity(claimed.runSensitivity, cfg.sensitivity);
        const recalled = this.deps.recallProvider
          ? await this.deps.recallProvider.recall({ query: cfg.queryTemplate, limit: cfg.limit, sensitivity: sens })
          : { items: [], tainted: false };
        const tainted = Boolean(claimed.runTainted || recalled.tainted);
        const out = { query: cfg.queryTemplate, items: recalled.items };
        nodeOutputs[node.id] = out;
        state.context.nodes = nodeOutputs;
        this.deps.kernel.writeBlackboard(
          {
            runId,
            stepId: node.id,
            key: `${node.id}:recall`,
            authorRole: 'orchestrator',
            kind: 'evidence',
            content: out,
            tainted,
            sensitivity: sens,
            sourceLabel: 'mygraph_recall',
          },
          this.nowMs(),
        );
        const completed = this.deps.kernel.completeStep(runId, node.id, claimed.leaseToken, {
          output: out,
          taintedOutput: tainted,
          nowMs: this.nowMs(),
        });
        updateTrace({ status: 'completed', tainted, sensitivity: sens, receiptDigest: completed.receiptDigest });
        return 'continue';
      }

      case 'agent_step': {
        const cfg = node.config as AgentStepNodeConfig;
        const ownerPolicy = this.resolveOwnerPolicy();
        const sens = maxDataSensitivity(claimed.runSensitivity, cfg.sensitivity);
        const estIn = cfg.estimatedInputTokens ?? 2_000;
        const estOut = cfg.estimatedOutputTokens ?? 1_000;
        const routeRes = routeHarnessStep({
          roleId: cfg.roleId,
          tier: cfg.tier,
          sensitivity: sens,
          customEnabled: ownerPolicy.customEnabled,
          allowSensitiveCustomEndpoint: ownerPolicy.allowSensitiveCustomEndpoint,
          estimatedInputTokens: estIn,
          estimatedOutputTokens: estOut,
          profiles: this.deps.trustedProfiles ?? DEFAULT_HARNESS_MODEL_PROFILES,
        });
        if (!routeRes.ok) {
          throw new Error(`${routeRes.code}:${routeRes.reason}`);
        }

        const role = getAgentRoleContract(cfg.roleId)!;
        const now = this.nowMs();
        const reserve = this.deps.ledger.reserve({
          runId,
          stepId: node.id,
          agentId: role.id,
          department: role.department,
          provider: routeRes.route.provider,
          model: routeRes.route.model,
          estimatedMicroUsd: routeRes.route.estimatedMicroUsd,
          estimatedInputTokens: estIn,
          estimatedOutputTokens: estOut,
          currentRunSteps: Math.max(0, (this.deps.kernel.getRun(runId)?.stepCount ?? 1) - 1),
          elapsedWallMs: Math.max(0, now - startMs),
          currentLoops: 0,
          policy: state.budgetPolicy,
          nowMs: now,
        });
        if (!reserve.ok) {
          throw new Error(`budget_denied:${reserve.reason}`);
        }

        let agentRes: WorkflowAgentExecutorResult;
        try {
          agentRes = await this.deps.executeAgentNode({
            runId,
            node,
            config: cfg,
            route: routeRes.route,
            context: state.context,
            tainted: claimed.runTainted,
            sensitivity: sens,
            maxOutputTokens: estOut,
          });
        } catch (e) {
          this.deps.ledger.settle(reserve.reservationId, {
            actualMicroUsd: routeRes.route.estimatedMicroUsd,
            actualInputTokens: estIn,
            actualOutputTokens: estOut,
            expectedRunId: runId,
            nowMs: this.nowMs(),
          });
          throw e;
        }

        this.deps.ledger.settle(reserve.reservationId, {
          actualMicroUsd: agentRes.actualMicroUsd,
          actualInputTokens: agentRes.actualInputTokens,
          actualOutputTokens: agentRes.actualOutputTokens,
          expectedRunId: runId,
          nowMs: this.nowMs(),
        });

        const outTainted = Boolean(claimed.runTainted || agentRes.taintedOutput);
        const outSens = maxDataSensitivity(sens, agentRes.outputSensitivity);
        nodeOutputs[node.id] = agentRes.output;
        state.context.nodes = nodeOutputs;
        state.context.lastArtifact = agentRes.output;
        state.context.lastWorkerRole = role.id;
        state.context.lastWorkerFamily = routeRes.route.family;

        this.deps.kernel.writeBlackboard(
          {
            runId,
            stepId: node.id,
            key: `${node.id}:artifact`,
            authorRole: role.id,
            kind: 'artifact',
            content: agentRes.output,
            tainted: outTainted,
            sensitivity: outSens,
            sourceLabel: `${routeRes.route.provider}:${routeRes.route.model}`,
          },
          this.nowMs(),
        );
        const completed = this.deps.kernel.completeStep(runId, node.id, claimed.leaseToken, {
          output: agentRes.output,
          taintedOutput: outTainted,
          provider: routeRes.route.provider,
          model: routeRes.route.model,
          modelSource: routeRes.route.source,
          nowMs: this.nowMs(),
        });
        updateTrace({
          status: 'completed',
          provider: routeRes.route.provider,
          model: routeRes.route.model,
          microUsd: agentRes.actualMicroUsd,
          tainted: outTainted,
          sensitivity: outSens,
          artifactDigest: sha256CanonicalJson(agentRes.output),
          receiptDigest: completed.receiptDigest,
        });
        return 'continue';
      }

      case 'condition_router': {
        const cfg = node.config as ConditionRouterNodeConfig;
        const evalContext = {
          ...(typeof state.context.trigger === 'object' && state.context.trigger ? (state.context.trigger as Record<string, unknown>) : {}),
          ...(typeof state.context.lastArtifact === 'object' && state.context.lastArtifact ? (state.context.lastArtifact as Record<string, unknown>) : {}),
          nodes: nodeOutputs,
        };
        const matched = evaluateSafeCondition(evalContext, cfg);
        const branchTaken: WorkflowEdgeBranch = matched ? 'true' : 'false';
        const out = { jsonPath: cfg.jsonPath, operator: cfg.operator, matched, branchTaken };
        nodeOutputs[node.id] = out;
        state.context.nodes = nodeOutputs;

        // Diamond-DAG-safe untaken-branch skipping: only mark a downstream node skipped
        // when ALL of its incoming edges are either disabled (untaken branch) or originate
        // from an already-skipped node! Merge nodes reachable from the taken branch stay active.
        const untakenBranch: WorkflowEdgeBranch = matched ? 'false' : 'true';
        const disabledEdgeIds = new Set<string>(
          state.definition.edges
            .filter((e) => e.source === node.id && e.sourceHandle === untakenBranch)
            .map((e) => e.id),
        );
        const incomingByTarget = new Map<string, typeof state.definition.edges>();
        for (const e of state.definition.edges) {
          const list = incomingByTarget.get(e.target) ?? [];
          list.push(e);
          incomingByTarget.set(e.target, list);
        }
        let changed = true;
        while (changed) {
          changed = false;
          for (const [targetId, inEdges] of incomingByTarget.entries()) {
            if (skippedNodes.has(targetId) || inEdges.length === 0) continue;
            const allDead = inEdges.every(
              (e) => disabledEdgeIds.has(e.id) || skippedNodes.has(e.source),
            );
            if (allDead) {
              skippedNodes.add(targetId);
              changed = true;
            }
          }
        }

        const completed = this.deps.kernel.completeStep(runId, node.id, claimed.leaseToken, {
          output: out,
          taintedOutput: claimed.runTainted,
          nowMs: this.nowMs(),
        });
        updateTrace({ status: 'completed', branchTaken, receiptDigest: completed.receiptDigest });
        return 'continue';
      }

      case 'socrates_gate': {
        const cfg = node.config as SocratesGateNodeConfig;
        const ownerPolicy = this.resolveOwnerPolicy();
        const sens = maxDataSensitivity(claimed.runSensitivity, cfg.sensitivity);
        const artifact = (state.context.lastArtifact as Record<string, unknown>) ?? {};

        if (!this.deps.executeSocratesReview) {
          this.deps.kernel.pauseStepForApproval(
            runId,
            node.id,
            claimed.leaseToken,
            'socrates_unavailable',
            this.nowMs(),
            artifact,
          );
          updateTrace({
            status: 'awaiting_approval',
            artifactDigest: sha256CanonicalJson(artifact),
            error: 'socrates_unavailable',
          });
          return 'paused';
        }

        const socRes = await runSocratesVerificationGate(
          async (socParams) => {
            const callNow = this.nowMs();
            const socReserve = this.deps.ledger.reserve({
              runId,
              stepId: node.id,
              agentId: 'socrates',
              department: 'governance',
              provider: socParams.route.provider,
              model: socParams.route.model,
              estimatedMicroUsd: socParams.route.estimatedMicroUsd,
              estimatedInputTokens: socParams.estimatedInputTokens,
              estimatedOutputTokens: SOCRATES_ESTIMATED_OUTPUT_TOKENS,
              currentRunSteps: Math.max(0, (this.deps.kernel.getRun(runId)?.stepCount ?? 1) - 1),
              elapsedWallMs: Math.max(0, callNow - startMs),
              currentLoops: 0,
              policy: state.budgetPolicy,
              nowMs: callNow,
            });
            if (!socReserve.ok) throw new Error(`socrates_budget_denied:${socReserve.reason}`);
            try {
              const out = await this.deps.executeSocratesReview!(socParams);
              this.deps.ledger.settle(socReserve.reservationId, {
                actualMicroUsd: out.actualMicroUsd,
                actualInputTokens: out.actualInputTokens,
                actualOutputTokens: out.actualOutputTokens,
                expectedRunId: runId,
                nowMs: this.nowMs(),
              });
              return out;
            } catch (e) {
              this.deps.ledger.settle(socReserve.reservationId, {
                actualMicroUsd: socParams.route.estimatedMicroUsd,
                actualInputTokens: socParams.estimatedInputTokens,
                actualOutputTokens: SOCRATES_ESTIMATED_OUTPUT_TOKENS,
                expectedRunId: runId,
                nowMs: this.nowMs(),
              });
              throw e;
            }
          },
          {
            goal: state.definition.name,
            tier: cfg.tier,
            sensitivity: sens,
            customEnabled: ownerPolicy.customEnabled,
            allowSensitiveCustomEndpoint: ownerPolicy.allowSensitiveCustomEndpoint,
            workerRole: String(state.context.lastWorkerRole ?? 'orchestrator'),
            workerFamily: (state.context.lastWorkerFamily as 'openai' | 'anthropic' | 'google' | 'unknown') ?? 'unknown',
            workerOutput: artifact,
            tainted: claimed.runTainted,
            currentSendBackRound: 0,
            downstreamRequiresHumanApproval: cfg.downstreamRequiresHumanApproval,
            profiles: this.deps.trustedProfiles ?? DEFAULT_HARNESS_MODEL_PROFILES,
          },
        );

        const verdictOut = {
          verdict: socRes.decision.effectiveVerdict,
          nextAction: socRes.decision.nextAction,
          blockers: socRes.decision.verdict.blockers,
          evidenceChecked: socRes.decision.verdict.evidenceChecked,
          artifactDigest: socRes.decision.verdict.artifactDigest ?? null,
        };
        nodeOutputs[node.id] = verdictOut;
        state.context.nodes = nodeOutputs;

        // If Socrates rejects (`SEND-BACK` or `ESCALATE`), fail closed / pause for founder review!
        if (socRes.decision.effectiveVerdict !== 'APPROVE') {
          this.deps.kernel.pauseStepForApproval(
            runId,
            node.id,
            claimed.leaseToken,
            socRes.decision.reason,
            this.nowMs(),
            artifact,
          );
          updateTrace({
            status: 'awaiting_approval',
            provider: socRes.route?.provider ?? null,
            model: socRes.route?.model ?? null,
            microUsd: socRes.usage.microUsd,
            artifactDigest: socRes.decision.verdict.artifactDigest ?? null,
            error: socRes.decision.reason,
          });
          return 'paused';
        }

        // Socrates approved -> advance cleanly to the downstream static HumanApproval node!
        const completed = this.deps.kernel.completeStep(runId, node.id, claimed.leaseToken, {
          output: verdictOut,
          taintedOutput: claimed.runTainted,
          provider: socRes.route?.provider,
          model: socRes.route?.model,
          nowMs: this.nowMs(),
        });
        updateTrace({
          status: 'completed',
          provider: socRes.route?.provider ?? null,
          model: socRes.route?.model ?? null,
          microUsd: socRes.usage.microUsd,
          artifactDigest: socRes.decision.verdict.artifactDigest ?? null,
          receiptDigest: completed.receiptDigest,
        });
        return 'continue';
      }

      case 'human_approval': {
        const cfg = node.config as HumanApprovalNodeConfig;
        const artifact = (state.context.lastArtifact as Record<string, unknown>) ?? {
          workflowId: state.workflowId,
          trigger: state.context.trigger ?? {},
        };
        const artifactDigest = sha256CanonicalJson(artifact);
        this.deps.kernel.pauseStepForApproval(
          runId,
          node.id,
          claimed.leaseToken,
          cfg.title || 'human_approval_required',
          this.nowMs(),
          artifact,
        );
        updateTrace({
          status: 'awaiting_approval',
          artifactDigest,
        });
        return 'paused';
      }

      case 'connector_action': {
        const cfg = node.config as ConnectorActionNodeConfig;
        const grantBinding = state.activeGrants[node.id];
        if (!grantBinding) {
          throw new Error(`connector_action "${node.id}" missing main-process signed UnifiedActionGate grant`);
        }

        // Re-verify live workflow still exists and graph digest has NOT changed since approval!
        const liveWf = this.getWorkflow(state.workflowId);
        if (!liveWf) {
          throw new Error(`workflow_deleted_after_approval:${state.workflowId}`);
        }
        const liveGraphDigest = computeWorkflowGraphDigest(liveWf.definition);
        const livePayload =
          state.context.lastArtifact &&
          typeof state.context.lastArtifact === 'object' &&
          !Array.isArray(state.context.lastArtifact)
            ? (state.context.lastArtifact as Record<string, unknown>)
            : grantBinding.payload;

        const executor: ActionGateConnectorExecutor = async (ctx) => {
          // If this connector performs an outbound webhook POST, ALWAYS route through DNS-pinning SSRF Guard!
          if (cfg.action === 'webhook_post' || cfg.endpointUrl) {
            if (!cfg.endpointUrl) {
              const e = new Error('webhook_post requires explicit HTTPS endpointUrl');
              (e as { externalEffectUncertain?: boolean }).externalEffectUncertain = false;
              throw e;
            }
            const ssrfRes = await executeSsrfGuardedHttpsRequest(cfg.endpointUrl, {
              ...(this.deps.ssrfOptions ?? {}),
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-izzi-idempotency-key': ctx.idempotencyKey,
              },
              body: JSON.stringify(ctx.payload),
            });
            if (!ssrfRes.ok) {
              const e = new Error(`ssrf_blocked:${ssrfRes.code}:${ssrfRes.reason}`);
              // Pre-flight SSRF blocks (hop 0 before TCP send) have zero remote side effect;
              // redirect-hop blocks / mid-flight failures remain uncertain -> `in_doubt`!
              (e as { externalEffectUncertain?: boolean }).externalEffectUncertain = ssrfRes.requestSent;
              throw e;
            }
            const status = ssrfRes.response.statusCode;
            if (status < 200 || status >= 300) {
              const e = new Error(`webhook_http_error:status_${status}`);
              const clearlyRejectedBeforeApply =
                status === 400 || status === 401 || status === 403 || status === 404 || status === 405 || status === 422;
              (e as { externalEffectUncertain?: boolean }).externalEffectUncertain = !clearlyRejectedBeforeApply;
              throw e;
            }
            return {
              ok: true,
              externalRef: `webhook:${status}:${ssrfRes.response.pinnedIp}`,
              details: { statusCode: status, hops: ssrfRes.response.hops },
            };
          }

          const customExec = this.deps.connectorExecutors?.[cfg.connector];
          if (customExec) {
            return customExec(ctx);
          }

          // Built-in proved safe local sandbox connector (`social_draft_sandbox`, `crm_draft`, `ads_draft`, `ledger_draft`).
          if (
            cfg.connector === 'social_draft_sandbox' ||
            cfg.connector === 'crm_draft' ||
            cfg.connector === 'ads_draft' ||
            cfg.connector === 'ledger_draft'
          ) {
            const outcome: ConnectorExecutionOutcome = {
              ok: true,
              externalRef: `sandbox:${cfg.connector}:${ctx.grant.grantId.slice(0, 12)}`,
              details: { sandboxDraft: true, action: cfg.action },
            };
            return outcome;
          }

          const unsupportedErr = new Error(`Connector executor "${cfg.connector}" not registered`);
          (unsupportedErr as { externalEffectUncertain?: boolean }).externalEffectUncertain = false;
          throw unsupportedErr;
        };

        const gateRes = await this.deps.actionGate.executeWithGate(
          {
            grantId: grantBinding.grantId,
            workflowId: state.workflowId,
            runId,
            stepId: node.id,
            connector: cfg.connector,
            action: cfg.action,
            liveGraphDigest,
            livePayload,
            spendVnd: cfg.estimatedSpendVnd ?? 0,
            items: cfg.estimatedItems ?? 1,
            recipients: cfg.estimatedRecipients ?? 0,
            nowMs: this.nowMs(),
          },
          executor,
        );

        if (!gateRes.ok) {
          if (gateRes.status === 'in_doubt') {
            this.deps.kernel.failStep(runId, node.id, claimed.leaseToken, {
              error: `in_doubt:${gateRes.reason}`,
              noRetry: true,
              nowMs: this.nowMs(),
            });
            updateTrace({
              status: 'in_doubt',
              grantId: gateRes.grantId ?? grantBinding.grantId,
              error: gateRes.reason,
            });
            return 'in_doubt';
          }
          throw new Error(`${gateRes.code}:${gateRes.reason}`);
        }

        // Optional sanitized capture back into MyGraph after confirmed commit.
        let capturedId: string | null = null;
        if (cfg.captureToMyGraph && this.deps.recallProvider?.capture) {
          const cap = await this.deps.recallProvider.capture({
            workflowId: state.workflowId,
            runId,
            nodeId: node.id,
            summary: `Committed ${cfg.connector}/${cfg.action} (${gateRes.externalRef})`,
            tainted: claimed.runTainted,
            sensitivity: claimed.runSensitivity,
          });
          capturedId = cap.capturedId;
        }

        const out = {
          externalRef: gateRes.externalRef,
          grantId: gateRes.grantId,
          receiptDigest: gateRes.receiptDigest,
          capturedId,
        };
        nodeOutputs[node.id] = out;
        state.context.nodes = nodeOutputs;

        this.deps.kernel.completeStep(runId, node.id, claimed.leaseToken, {
          output: out,
          taintedOutput: claimed.runTainted,
          nowMs: this.nowMs(),
        });
        updateTrace({
          status: 'completed',
          grantId: gateRes.grantId,
          receiptDigest: gateRes.receiptDigest,
        });
        return 'continue';
      }
    }
  }

  private saveRunState(state: PersistedWorkflowRunState): void {
    const nowIso = new Date(this.nowMs()).toISOString();
    this.deps.db.run(
      `INSERT INTO workflow_run_state (
        run_id, workflow_id, graph_digest, definition_json, context_json,
        traces_json, active_grants_json, budget_policy_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        context_json = excluded.context_json,
        traces_json = excluded.traces_json,
        active_grants_json = excluded.active_grants_json,
        updated_at = excluded.updated_at`,
      state.runId,
      state.workflowId,
      state.graphDigest,
      JSON.stringify(state.definition),
      JSON.stringify(state.context),
      JSON.stringify(state.traces),
      JSON.stringify(state.activeGrants),
      JSON.stringify(state.budgetPolicy),
      nowIso,
    );
  }

  private loadRunState(runId: string): PersistedWorkflowRunState | null {
    const row = this.deps.db.get<RawWorkflowRunStateRow>(
      'SELECT * FROM workflow_run_state WHERE run_id = ?',
      runId,
    );
    if (!row) return null;
    return {
      runId: row.run_id,
      workflowId: row.workflow_id,
      graphDigest: row.graph_digest,
      definition: JSON.parse(row.definition_json) as WorkflowDefinition,
      context: JSON.parse(row.context_json) as Record<string, unknown>,
      traces: JSON.parse(row.traces_json) as WorkflowNodeTraceRecord[],
      activeGrants: JSON.parse(row.active_grants_json) as Record<string, { grantId: string; payload: Record<string, unknown> }>,
      budgetPolicy: JSON.parse(row.budget_policy_json) as Partial<BudgetLimitsPolicy>,
    };
  }

  private buildExecutionResult(
    state: PersistedWorkflowRunState,
    status: WorkflowExecutionResult['status'],
  ): WorkflowExecutionResult {
    const run = this.deps.kernel.getRun(state.runId);
    const budget = this.deps.ledger.getRunSnapshot(state.runId, this.nowMs());
    const pausedTrace = state.traces.find((t) => t.status === 'awaiting_approval');
    const pausedNode = pausedTrace
      ? state.definition.nodes.find((n) => n.id === pausedTrace.nodeId)
      : undefined;

    return {
      runId: state.runId,
      workflowId: state.workflowId,
      graphDigest: state.graphDigest,
      status,
      totalMicroUsd: budget.netMicroUsd,
      tainted: run?.tainted ?? false,
      sensitivity: (run?.sensitivity ?? 'general') as WorkflowSensitivity,
      nodeTraces: state.traces,
      ...(pausedTrace
        ? {
            pendingApproval: {
              nodeId: pausedTrace.nodeId,
              stepId: pausedTrace.nodeId,
              title:
                pausedNode?.kind === 'human_approval'
                  ? (pausedNode.config as HumanApprovalNodeConfig).title
                  : pausedNode?.label ?? 'Xác nhận phê duyệt',
              artifactDigest: pausedTrace.artifactDigest ?? '',
              graphDigest: state.graphDigest,
            },
          }
        : {}),
    };
  }
}

interface PersistedWorkflowRunState {
  runId: string;
  workflowId: string;
  graphDigest: string;
  definition: WorkflowDefinition;
  context: Record<string, unknown>;
  traces: WorkflowNodeTraceRecord[];
  activeGrants: Record<string, { grantId: string; payload: Record<string, unknown> }>;
  budgetPolicy: Partial<BudgetLimitsPolicy>;
}
