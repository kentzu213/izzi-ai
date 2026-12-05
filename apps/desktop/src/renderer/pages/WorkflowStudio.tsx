/**
 * WorkflowStudioPage — Phase 3a + 3b Visual Multi-Model Workflow Studio (@xyflow/react v12).
 *
 * Architecture:
 *  - All mutable editor/execution state, live-run locks, save/import epoch guards, retired-runId
 *    stream ordering, and async IPC flows live inside the exported `WorkflowStudioStore` so
 *    `WorkflowStudioPage` and automated stateful tests execute the exact same production controller.
 *  - Dual source handles (`true`/`false` on `condition_router`, `approved`/`rejected` on
 *    `human_approval`), React Flow Delete/Backspace sync (preserving `measured`/`dragging` while
 *    keeping selection strictly aligned with `selectedNodeId`), keyboard-accessible edge creation
 *    & removal, complete 7-node Inspector derived from `CANONICAL_AGENT_ROLE_IDS` and
 *    `DEFAULT_CONNECTOR_CAPABILITIES`, and locked main-process safety controls.
 *
 * @module renderer/pages/WorkflowStudio
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  Handle,
  Position,
  useNodesState,
  useEdgesState,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type NodeProps,
  type OnNodeDrag,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import '../styles/workflow-studio.css';
import {
  CANONICAL_AGENT_ROLE_IDS,
  getAgentRoleContract,
} from '../../shared/agent-role-contracts';
import {
  BUILT_IN_WORKFLOW_TEMPLATES,
  DEFAULT_CONNECTOR_CAPABILITIES,
  WORKFLOW_CONDITION_OPS,
  WORKFLOW_NODE_KINDS,
  WORKFLOW_SENSITIVITIES,
  WORKFLOW_TASK_TIERS,
  WORKFLOW_TRIGGER_MODES,
  hasWorkflowCycle,
  isPortConnectionCompatible,
  parseAndValidateWorkflowJson,
  serializeWorkflowJson,
  validateWorkflowDefinition,
  type AgentStepNodeConfig,
  type ConditionRouterNodeConfig,
  type ConnectorActionNodeConfig,
  type HumanApprovalNodeConfig,
  type MyGraphRecallNodeConfig,
  type SocratesGateNodeConfig,
  type TriggerNodeConfig,
  type WorkflowConditionOp,
  type WorkflowConnectorActionKind,
  type WorkflowDefinition,
  type WorkflowEdgeBranch,
  type WorkflowEdgeDefinition,
  type WorkflowExecutionResult,
  type WorkflowNodeDefinition,
  type WorkflowNodeKind,
  type WorkflowNodeTraceRecord,
  type WorkflowSensitivity,
  type WorkflowTaskTier,
  type WorkflowTriggerMode,
} from '../../shared/workflow-types';

export interface SavedWorkflowListItem {
  id: string;
  version: number;
  graphDigest: string;
  definition: WorkflowDefinition;
}

export interface WorkflowStudioIpcBridge {
  listSaved?: () => Promise<unknown>;
  save: (definition: WorkflowDefinition) => Promise<{
    ok: boolean;
    saved?: { id: string; version: number; graphDigest: string; definition: WorkflowDefinition };
    revokedGrantsCount?: number;
    strippedHostToolsCount?: number;
    errors?: string[];
  }>;
  importJson?: (rawJson: string) => Promise<{
    ok: boolean;
    saved?: { id: string; version: number; graphDigest: string; definition: WorkflowDefinition };
    revokedGrantsCount?: number;
    strippedHostToolsCount?: number;
    errors?: string[];
  }>;
  run: (input: {
    workflowId: string;
    businessKey?: string;
    triggerPayload?: Record<string, unknown>;
  }) => Promise<{ ok: boolean; result?: WorkflowExecutionResult; error?: string }>;
  resolveApproval: (input: {
    runId: string;
    nodeId: string;
    expectedGraphDigest: string;
    expectedArtifactDigest: string;
    approved: boolean;
    reviewerNote?: string;
  }) => Promise<{ ok: boolean; result?: WorkflowExecutionResult; error?: string }>;
  cancelRun: (runId: string, reason?: string) => Promise<{ ok: boolean; result?: WorkflowExecutionResult; error?: string }>;
  onRunProgress?: (listener: (snapshot: WorkflowExecutionResult) => void) => () => void;
}

const CANONICAL_CONNECTOR_IDS: readonly string[] = Object.freeze(
  Object.keys(DEFAULT_CONNECTOR_CAPABILITIES),
);

const NODE_KIND_LABELS: Readonly<Record<WorkflowNodeKind, string>> = Object.freeze({
  trigger: 'Trigger',
  mygraph_recall: 'MyGraph Recall',
  agent_step: 'Agent Step',
  socrates_gate: 'Verification Gate',
  condition_router: 'Condition Router',
  human_approval: 'Human Approval',
  connector_action: 'Connector Action',
});

const MODEL_SOURCE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  managed: 'Izzi Managed',
  custom: 'Custom Endpoint',
  local: 'Local',
  izzi_server: 'Izzi Server',
  byok: 'BYOK',
  custom_endpoint: 'Custom Endpoint',
});

const TERMINAL_RUN_STATUSES = new Set<WorkflowExecutionResult['status']>([
  'completed',
  'failed',
  'cancelled',
  'in_doubt',
]);

/** Pure helper: true while a workflow run is active or awaiting approval (locks graph switching & concurrent runs). */
export function isStudioLockedForLiveRun(
  isRunning: boolean,
  status: WorkflowExecutionResult['status'] | undefined,
): boolean {
  return isRunning || status === 'running' || status === 'awaiting_approval';
}

/**
 * Pure helper: strict ordering, retired-runId & scope guard for streamed `workflow:runProgress` snapshots (G2 R3 P2-A/B).
 */
export function shouldAcceptRunProgress(
  current: WorkflowExecutionResult | null,
  activeWorkflowId: string,
  activeRunId: string | null,
  incoming: WorkflowExecutionResult | null | undefined,
  retiredRunIds: ReadonlySet<string> = new Set(),
): boolean {
  if (!incoming || typeof incoming.runId !== 'string' || !incoming.runId) return false;
  if (incoming.workflowId !== activeWorkflowId) return false;
  if (retiredRunIds.has(incoming.runId) && incoming.runId !== activeRunId) return false;
  if (activeRunId && incoming.runId !== activeRunId) return false;
  if (
    current &&
    current.runId === incoming.runId &&
    TERMINAL_RUN_STATUSES.has(current.status) &&
    !TERMINAL_RUN_STATUSES.has(incoming.status)
  ) {
    return false;
  }
  return true;
}

/** Pure helper: fail-safe branch handle resolution for new canvas connections (unknown falls back to safe branch). */
export function resolveSourceHandleForConnection(
  sourceKind: WorkflowNodeKind,
  requestedHandle: string | null | undefined,
): WorkflowEdgeBranch {
  if (sourceKind === 'condition_router') {
    return requestedHandle === 'true' ? 'true' : 'false';
  }
  if (sourceKind === 'human_approval') {
    return requestedHandle === 'approved' ? 'approved' : 'rejected';
  }
  return 'default';
}

/** Pure helper: preserve explicit branch `sourceHandle` on canvas (unknown/missing defaults to fail-safe branch). */
export function resolveEdgeSourceHandle(
  edge: Pick<WorkflowEdgeDefinition, 'sourceHandle'>,
  sourceKind: WorkflowNodeKind | undefined,
): WorkflowEdgeBranch {
  if (sourceKind === 'condition_router') {
    return edge.sourceHandle === 'true' ? 'true' : 'false';
  }
  if (sourceKind === 'human_approval') {
    return edge.sourceHandle === 'approved' ? 'approved' : 'rejected';
  }
  return 'default';
}

/** Pure helper: deterministically parse ConditionRouter `expectedValue` from Inspector input. */
export function parseConditionExpectedValue(raw: string): string | number | boolean | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

/** Pure helper: apply React Flow node removals cleanly to `WorkflowDefinition`. */
export function applyCanvasNodeRemovals(
  prev: WorkflowDefinition,
  removedNodeIds: ReadonlySet<string>,
): WorkflowDefinition {
  if (removedNodeIds.size === 0) return prev;
  return {
    ...prev,
    nodes: prev.nodes.filter((n) => !removedNodeIds.has(n.id)),
    edges: prev.edges.filter((e) => !removedNodeIds.has(e.source) && !removedNodeIds.has(e.target)),
  };
}

/** Pure helper: apply React Flow edge removals cleanly to `WorkflowDefinition`. */
export function applyCanvasEdgeRemovals(
  prev: WorkflowDefinition,
  removedEdgeIds: ReadonlySet<string>,
): WorkflowDefinition {
  if (removedEdgeIds.size === 0) return prev;
  return {
    ...prev,
    edges: prev.edges.filter((e) => !removedEdgeIds.has(e.id)),
  };
}

/** Pure helper: true iff canonical role permits `hostToolsEnabled: true` (`write_file`/`run_command`). */
export function canRoleEnableHostTools(roleId: string): boolean {
  const role = getAgentRoleContract(roleId);
  if (!role || role.maxPermissionMode === 'chat') return false;
  return role.allowedHostTools.includes('write_file') || role.allowedHostTools.includes('run_command');
}

/** Defensive shape filter for `workflow:listSaved` IPC results. */
export function normalizeSavedWorkflowList(raw: unknown): SavedWorkflowListItem[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedWorkflowListItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<SavedWorkflowListItem>;
    if (
      typeof rec.id === 'string' &&
      rec.id.trim() &&
      typeof rec.version === 'number' &&
      typeof rec.graphDigest === 'string' &&
      rec.definition &&
      typeof rec.definition === 'object' &&
      Array.isArray(rec.definition.nodes)
    ) {
      out.push(rec as SavedWorkflowListItem);
    }
  }
  return out;
}

function parseOptionalNonNegInt(raw: string, maxVal: number): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined;
  return Math.min(maxVal, parsed);
}

function parseOptionalPositiveInt(raw: string, maxVal: number): number | undefined {
  const parsed = parseOptionalNonNegInt(raw, maxVal);
  if (parsed === undefined || parsed < 1) return undefined;
  return parsed;
}

export interface StudioNodeData extends Record<string, unknown> {
  wfNode: WorkflowNodeDefinition;
  trace?: WorkflowNodeTraceRecord;
  selectedNodeId: string | null;
}

export type StudioRfNode = Node<StudioNodeData, 'studio'>;

/**
 * Pure helper: merge updated workflow/trace state into existing React Flow nodes while keeping
 * React Flow's `selected` strictly synchronized with `selectedNodeId` (G2 R3 P2-C), preserving
 * `measured` and in-flight drag position, and resetting stale cached measurements on workflow switch.
 */
export function mergeStudioFlowNodes(
  prevNodes: readonly StudioRfNode[],
  wfNodes: readonly WorkflowNodeDefinition[],
  traceByNode: ReadonlyMap<string, WorkflowNodeTraceRecord>,
  selectedNodeId: string | null,
  resetPrevious = false,
): StudioRfNode[] {
  const prevById = resetPrevious
    ? new Map<string, StudioRfNode>()
    : new Map<string, StudioRfNode>(prevNodes.map((n) => [n.id, n]));
  return wfNodes.map((wfNode) => {
    const prev = prevById.get(wfNode.id);
    return {
      ...(prev ?? {}),
      id: wfNode.id,
      type: 'studio' as const,
      position: prev?.dragging ? prev.position : wfNode.position,
      selected: wfNode.id === selectedNodeId,
      data: {
        wfNode,
        trace: traceByNode.get(wfNode.id),
        selectedNodeId,
      },
    };
  });
}

/** Pure helper: merge updated workflow/trace state into existing React Flow edges preserving `selected`. */
export function mergeStudioFlowEdges(
  prevEdges: readonly Edge[],
  wfEdges: readonly WorkflowEdgeDefinition[],
  nodeKindById: ReadonlyMap<string, WorkflowNodeKind>,
  traceByNode: ReadonlyMap<string, WorkflowNodeTraceRecord>,
  resetPrevious = false,
): Edge[] {
  const prevById = resetPrevious
    ? new Map<string, Edge>()
    : new Map<string, Edge>(prevEdges.map((e) => [e.id, e]));
  return wfEdges.map((e) => {
    const prev = prevById.get(e.id);
    const resolvedHandle = resolveEdgeSourceHandle(e, nodeKindById.get(e.source));
    return {
      ...(prev ?? {}),
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: resolvedHandle,
      targetHandle: 'input',
      selected: prev ? Boolean(prev.selected) : false,
      label: resolvedHandle !== 'default' ? resolvedHandle : undefined,
      animated: traceByNode.get(e.target)?.status === 'running',
    };
  });
}

function createDefaultNode(kind: WorkflowNodeKind, existingNodes: readonly WorkflowNodeDefinition[]): WorkflowNodeDefinition {
  const existingIds = new Set(existingNodes.map((n) => n.id));
  let seq = existingNodes.length + 1;
  let id = `${kind.replace(/_/g, '-')}-${seq}`;
  while (existingIds.has(id)) {
    seq += 1;
    id = `${kind.replace(/_/g, '-')}-${seq}`;
  }
  const position = { x: 120 + (seq % 5) * 230, y: 120 + Math.floor(seq / 5) * 140 };
  switch (kind) {
    case 'trigger':
      return { id, kind, label: 'Khởi chạy thủ công', position, config: { mode: 'manual' } as TriggerNodeConfig };
    case 'mygraph_recall':
      return {
        id,
        kind,
        label: 'Truy xuất MyGraph',
        position,
        config: { queryTemplate: 'Ngữ cảnh liên quan', limit: 5, sensitivity: 'internal' } as MyGraphRecallNodeConfig,
      };
    case 'agent_step':
      return {
        id,
        kind,
        label: 'Bước Agent mới',
        position,
        config: {
          roleId: 'grower',
          tier: 'T1',
          promptTemplate: 'Phân tích dữ liệu và lập bản nháp có bằng chứng.',
          sensitivity: 'internal',
          hostToolsEnabled: false,
        } as AgentStepNodeConfig,
      };
    case 'socrates_gate':
      return {
        id,
        kind,
        label: 'Cổng kiểm chứng đối kháng',
        position,
        config: {
          tier: 'T2',
          sensitivity: 'internal',
          maxSendBackRounds: 2,
          downstreamRequiresHumanApproval: true,
        } as SocratesGateNodeConfig,
      };
    case 'condition_router':
      return {
        id,
        kind,
        label: 'Rẽ nhánh điều kiện',
        position,
        config: { jsonPath: '$.metrics.score', operator: 'gte', expectedValue: 80 } as ConditionRouterNodeConfig,
      };
    case 'human_approval':
      return {
        id,
        kind,
        label: 'Chủ doanh nghiệp duyệt',
        position,
        config: {
          title: 'Xác nhận phê duyệt bước hành động',
          instructions: 'Kiểm tra kỹ đầu ra trước khi cho phép connector chạy.',
          requireNativeConfirmation: true,
          maxItems: 1,
        } as HumanApprovalNodeConfig,
      };
    case 'connector_action':
      return {
        id,
        kind,
        label: 'Connector Sandbox Draft',
        position,
        config: {
          connector: 'social_draft_sandbox',
          action: 'social_draft_sandbox',
          supportsIdempotencyKey: true,
          captureToMyGraph: true,
          estimatedItems: 1,
        } as ConnectorActionNodeConfig,
      };
  }
}

export interface WorkflowStudioSnapshot {
  workflow: WorkflowDefinition;
  savedWorkflows: SavedWorkflowListItem[];
  savedLoadError: string | null;
  selectedNodeId: string | null;
  runResult: WorkflowExecutionResult | null;
  activeRunId: string | null;
  isRunning: boolean;
  cancelling: boolean;
  dirtySinceSave: boolean;
  pendingSwitchTarget: { def: WorkflowDefinition; label: string } | null;
  statusMessage: string | null;
  errorMessage: string | null;
  busy: boolean;
  jsonModalText: string | null;
}

/**
 * Production stateful controller powering `WorkflowStudioPage` (exported for direct end-to-end
 * stateful testing of Kill Switch, live-run locks, pending-switch cancellation, edit-epoch races,
 * retired-runId stream filtering, and Delete/edge mutations without mocking away business logic).
 */
export class WorkflowStudioStore {
  private state: WorkflowStudioSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly retiredRunIds = new Set<string>();
  private savedSeq = 0;
  private editEpoch = 0;
  private unsubscribeProgress: (() => void) | null = null;

  constructor(private readonly getApi: () => WorkflowStudioIpcBridge | undefined) {
    const initial = structuredClone(BUILT_IN_WORKFLOW_TEMPLATES[0]!);
    this.state = {
      workflow: initial,
      savedWorkflows: [],
      savedLoadError: null,
      selectedNodeId: initial.nodes[0]?.id ?? null,
      runResult: null,
      activeRunId: null,
      isRunning: false,
      cancelling: false,
      dirtySinceSave: false,
      pendingSwitchTarget: null,
      statusMessage: null,
      errorMessage: null,
      busy: false,
      jsonModalText: null,
    };
  }

  getState(): WorkflowStudioSnapshot {
    return this.state;
  }

  hasLiveRun(): boolean {
    return isStudioLockedForLiveRun(this.state.isRunning, this.state.runResult?.status);
  }

  getEditEpoch(): number {
    return this.editEpoch;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(patch: Partial<WorkflowStudioSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  /** Attach live `onRunProgress` subscription and initial `listSaved` fetch. Returns cleanup fn. */
  mount(): () => void {
    void this.refreshSavedWorkflows();
    const api = this.getApi();
    if (api?.onRunProgress) {
      this.unsubscribeProgress = api.onRunProgress((snapshot) => {
        this.handleRunProgressSnapshot(snapshot);
      });
    }
    return () => {
      this.unsubscribeProgress?.();
      this.unsubscribeProgress = null;
    };
  }

  /** Eager synchronous progress handler immune to React 18 render batching & retired run hijacking (G2 R3 P2-A/B). */
  handleRunProgressSnapshot(snapshot: WorkflowExecutionResult): boolean {
    if (
      !shouldAcceptRunProgress(
        this.state.runResult,
        this.state.workflow.id,
        this.state.activeRunId,
        snapshot,
        this.retiredRunIds,
      )
    ) {
      return false;
    }
    const nextActiveRunId = this.state.activeRunId ?? snapshot.runId;
    if (TERMINAL_RUN_STATUSES.has(snapshot.status)) {
      this.retiredRunIds.add(snapshot.runId);
    }
    this.setState({
      activeRunId: nextActiveRunId,
      runResult: snapshot,
    });
    return true;
  }

  private applyAuthoritativeRunResult(result: WorkflowExecutionResult): void {
    if (result.workflowId !== this.state.workflow.id) return;
    // G2 R3 P2: Reject late authoritative replies (e.g. deferred cancelRun) for already-retired or non-active runs!
    if (this.state.activeRunId && this.state.activeRunId !== result.runId) {
      return;
    }
    if (
      this.retiredRunIds.has(result.runId) &&
      this.state.activeRunId !== result.runId &&
      this.state.runResult?.runId !== result.runId
    ) {
      return;
    }
    if (
      this.state.runResult &&
      this.state.runResult.runId === result.runId &&
      TERMINAL_RUN_STATUSES.has(this.state.runResult.status) &&
      !TERMINAL_RUN_STATUSES.has(result.status)
    ) {
      return;
    }
    if (TERMINAL_RUN_STATUSES.has(result.status)) {
      this.retiredRunIds.add(result.runId);
    }
    this.setState({
      activeRunId: result.runId,
      runResult: result,
    });
  }

  mutateWorkflow(updater: (prev: WorkflowDefinition) => WorkflowDefinition): boolean {
    if (this.hasLiveRun()) return false;
    this.editEpoch += 1;
    this.setState({
      workflow: updater(this.state.workflow),
      dirtySinceSave: true,
      pendingSwitchTarget: null,
    });
    return true;
  }

  setSelectedNodeId(nodeId: string | null): void {
    this.setState({ selectedNodeId: nodeId });
  }

  async refreshSavedWorkflows(): Promise<void> {
    const api = this.getApi();
    if (!api?.listSaved) return;
    const seq = ++this.savedSeq;
    try {
      const list = await api.listSaved();
      if (seq !== this.savedSeq) return;
      this.setState({
        savedWorkflows: normalizeSavedWorkflowList(list),
        savedLoadError: null,
      });
    } catch (err) {
      if (seq !== this.savedSeq) return;
      this.setState({
        savedLoadError: err instanceof Error ? err.message : 'Không tải được danh sách workflow đã lưu',
      });
    }
  }

  requestLoadWorkflow(def: WorkflowDefinition, label: string): boolean {
    if (this.hasLiveRun()) {
      this.setState({
        errorMessage: 'Không thể đổi workflow trong khi đang chạy hoặc đang chờ phê duyệt — hãy hoàn tất hoặc nhấn Kill Switch trước.',
      });
      return false;
    }
    if (this.state.dirtySinceSave) {
      this.setState({ pendingSwitchTarget: { def, label } });
      return false;
    }
    return this.commitLoadWorkflow(def, label);
  }

  commitPendingSwitch(): boolean {
    const target = this.state.pendingSwitchTarget;
    if (!target) return false;
    return this.commitLoadWorkflow(target.def, target.label);
  }

  cancelPendingSwitch(): void {
    this.setState({ pendingSwitchTarget: null });
  }

  commitLoadWorkflow(def: WorkflowDefinition, label: string): boolean {
    // G2 R3 P1-A: Hard live-run guard prevents pending-switch banner from stranding active runs/Kill Switch!
    if (this.hasLiveRun()) {
      this.setState({
        pendingSwitchTarget: null,
        errorMessage: 'Không thể chuyển workflow khi lượt chạy đang hoạt động — hãy duyệt hoặc nhấn Kill Switch trước.',
      });
      return false;
    }
    if (this.state.activeRunId) this.retiredRunIds.add(this.state.activeRunId);
    if (this.state.runResult?.runId) this.retiredRunIds.add(this.state.runResult.runId);
    this.editEpoch += 1;
    const cloned = structuredClone(def);
    this.setState({
      workflow: cloned,
      selectedNodeId: cloned.nodes[0]?.id ?? null,
      runResult: null,
      activeRunId: null,
      dirtySinceSave: false,
      pendingSwitchTarget: null,
      errorMessage: null,
      statusMessage: label,
    });
    return true;
  }

  cloneAsCustom(): boolean {
    if (this.hasLiveRun()) return false;
    if (this.state.activeRunId) this.retiredRunIds.add(this.state.activeRunId);
    if (this.state.runResult?.runId) this.retiredRunIds.add(this.state.runResult.runId);
    const existingIds = new Set([
      this.state.workflow.id,
      ...this.state.savedWorkflows.map((s) => s.id),
    ]);
    let nextId = '';
    do {
      const uuid =
        typeof globalThis.crypto?.randomUUID === 'function'
          ? globalThis.crypto.randomUUID()
          : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      nextId = `wf-custom-${uuid}`;
    } while (existingIds.has(nextId));
    const cloned: WorkflowDefinition = {
      ...structuredClone(this.state.workflow),
      id: nextId,
      name: `${this.state.workflow.name} (Bản sao)`,
      version: 1,
    };
    this.editEpoch += 1;
    this.setState({
      workflow: cloned,
      selectedNodeId: cloned.nodes[0]?.id ?? null,
      runResult: null,
      activeRunId: null,
      dirtySinceSave: true,
      pendingSwitchTarget: null,
      errorMessage: null,
      statusMessage: `Đã tạo bản sao tùy chỉnh "${cloned.id}" — nhấn Lưu đồ thị để lưu vào danh sách.`,
    });
    return true;
  }

  addNode(kind: WorkflowNodeKind): WorkflowNodeDefinition | null {
    if (this.hasLiveRun()) return null;
    const nextNode = createDefaultNode(kind, this.state.workflow.nodes);
    this.editEpoch += 1;
    this.setState({
      workflow: {
        ...this.state.workflow,
        nodes: [...this.state.workflow.nodes, nextNode],
      },
      selectedNodeId: nextNode.id,
      dirtySinceSave: true,
      pendingSwitchTarget: null,
      statusMessage: 'Đã thêm node mới — lưu lại để cấp digest mới (mọi duyệt cũ sẽ tự vô hiệu).',
    });
    return nextNode;
  }

  removeNodesByIds(removedIds: ReadonlySet<string>): boolean {
    if (this.hasLiveRun() || removedIds.size === 0) return false;
    this.editEpoch += 1;
    const nextSelected =
      this.state.selectedNodeId && removedIds.has(this.state.selectedNodeId)
        ? null
        : this.state.selectedNodeId;
    this.setState({
      workflow: applyCanvasNodeRemovals(this.state.workflow, removedIds),
      selectedNodeId: nextSelected,
      dirtySinceSave: true,
      pendingSwitchTarget: null,
      statusMessage: `Đã xóa ${removedIds.size} node khỏi sơ đồ — lưu lại để cấp digest mới.`,
    });
    return true;
  }

  removeEdgesByIds(removedIds: ReadonlySet<string>): boolean {
    if (this.hasLiveRun() || removedIds.size === 0) return false;
    this.editEpoch += 1;
    this.setState({
      workflow: applyCanvasEdgeRemovals(this.state.workflow, removedIds),
      dirtySinceSave: true,
      pendingSwitchTarget: null,
      statusMessage: `Đã gỡ ${removedIds.size} kết nối — lưu lại để cấp digest mới.`,
    });
    return true;
  }

  connectNodes(
    sourceId: string,
    targetId: string,
    requestedHandle: string | null | undefined,
  ): WorkflowEdgeDefinition | null {
    if (this.hasLiveRun() || !sourceId || !targetId || sourceId === targetId) return null;
    const wf = this.state.workflow;
    const src = wf.nodes.find((n) => n.id === sourceId);
    const dst = wf.nodes.find((n) => n.id === targetId);
    if (!src || !dst || !isPortConnectionCompatible(src.kind, dst.kind)) {
      this.setState({
        errorMessage: `Không thể nối cổng ${src?.kind ?? '?'} → ${dst?.kind ?? '?'} (sai kiểu cổng).`,
      });
      return null;
    }
    const sourceHandle = resolveSourceHandleForConnection(src.kind, requestedHandle);
    const duplicate = wf.edges.some(
      (e) =>
        e.source === src.id &&
        e.target === dst.id &&
        resolveEdgeSourceHandle(e, src.kind) === sourceHandle,
    );
    if (duplicate) {
      this.setState({ errorMessage: `Kết nối ${src.id} (${sourceHandle}) → ${dst.id} đã tồn tại.` });
      return null;
    }
    const existingEdgeIds = new Set(wf.edges.map((e) => e.id));
    let edgeSeq = wf.edges.length + 1;
    let newEdgeId = `edge-${src.id}-${dst.id}-${sourceHandle}-${edgeSeq}`;
    while (existingEdgeIds.has(newEdgeId)) {
      edgeSeq += 1;
      newEdgeId = `edge-${src.id}-${dst.id}-${sourceHandle}-${edgeSeq}`;
    }
    const newEdge: WorkflowEdgeDefinition = { id: newEdgeId, source: src.id, target: dst.id, sourceHandle };
    const candidate: WorkflowDefinition = { ...wf, edges: [...wf.edges, newEdge] };
    if (hasWorkflowCycle(candidate)) {
      this.setState({ errorMessage: 'Bị chặn: không cho phép tạo vòng lặp (DAG bắt buộc).' });
      return null;
    }
    this.editEpoch += 1;
    this.setState({
      workflow: candidate,
      dirtySinceSave: true,
      pendingSwitchTarget: null,
      errorMessage: null,
      statusMessage: `Đã nối ${src.id}${sourceHandle !== 'default' ? `[${sourceHandle}]` : ''} → ${dst.id}.`,
    });
    return newEdge;
  }

  async saveWorkflow(): Promise<boolean> {
    if (this.hasLiveRun()) {
      this.setState({ errorMessage: 'Không thể lưu thay đổi đồ thị khi lượt chạy đang hoạt động.' });
      return false;
    }
    const validation = validateWorkflowDefinition(this.state.workflow);
    if (!validation.ok) {
      this.setState({ errorMessage: validation.errors.join(' | ') });
      return false;
    }
    const api = this.getApi();
    if (!api) {
      this.setState({
        dirtySinceSave: false,
        pendingSwitchTarget: null,
        errorMessage: null,
        statusMessage: 'Đã kiểm tra hợp lệ ở chế độ xem trước (không có IPC Electron).',
      });
      return true;
    }
    const epochAtStart = this.editEpoch;
    const defToSave = this.state.workflow;
    this.setState({ busy: true, errorMessage: null });
    try {
      const res = await api.save(defToSave);
      if (!res.ok) {
        this.setState({ errorMessage: (res.errors ?? ['Lưu workflow thất bại']).join(' | ') });
        return false;
      }
      const strippedNote =
        res.strippedHostToolsCount && res.strippedHostToolsCount > 0
          ? `, tự tắt hostTools trên ${res.strippedHostToolsCount} bước`
          : '';
      const statusMsg = `Đã lưu v${res.saved?.version ?? defToSave.version} (digest ${res.saved?.graphDigest?.slice(0, 12) ?? ''}…${res.revokedGrantsCount ? `, đã thu hồi ${res.revokedGrantsCount} quyền duyệt cũ` : ''}${strippedNote}).`;
      // G2 R2 P2-1: Never overwrite edits made while save IPC was in flight!
      if (this.editEpoch === epochAtStart) {
        this.setState({
          workflow: res.saved?.definition ?? this.state.workflow,
          dirtySinceSave: false,
          pendingSwitchTarget: null,
          statusMessage: statusMsg,
        });
      } else {
        this.setState({ statusMessage: `${statusMsg} (còn thay đổi mới chưa lưu).` });
      }
      void this.refreshSavedWorkflows();
      return true;
    } catch (err) {
      this.setState({ errorMessage: err instanceof Error ? err.message : 'Lỗi IPC khi lưu workflow' });
      return false;
    } finally {
      this.setState({ busy: false });
    }
  }

  async runWorkflow(): Promise<boolean> {
    if (this.hasLiveRun() || this.state.cancelling || this.state.busy) return false;
    const validation = validateWorkflowDefinition(this.state.workflow);
    if (!validation.ok) {
      this.setState({ errorMessage: validation.errors.join(' | ') });
      return false;
    }
    const api = this.getApi();
    if (!api) {
      this.setState({ errorMessage: 'Chạy thực thi yêu cầu môi trường ứng dụng desktop Electron.' });
      return false;
    }
    // Clear any pending dirty-switch banner BEFORE auto-save & run start (G2 R3 P1-A)!
    this.setState({ pendingSwitchTarget: null });
    if (this.state.dirtySinceSave) {
      const epochBeforeSave = this.editEpoch;
      const saved = await this.saveWorkflow();
      if (!saved) return false;
      // G2 R3 P3-1: Abort launch if the user edited the graph while auto-save was in flight!
      if (this.editEpoch !== epochBeforeSave || this.state.dirtySinceSave) {
        this.setState({
          errorMessage: 'Đồ thị vừa thay đổi trong lúc tự lưu — vui lòng lưu lại rồi nhấn Chạy Workflow.',
        });
        return false;
      }
    }
    const startedWorkflowId = this.state.workflow.id;
    // Retire any prior runId so late snapshots from dead runs can NEVER hijack the new run's Kill Switch (G2 R3 P2-B)!
    if (this.state.activeRunId) this.retiredRunIds.add(this.state.activeRunId);
    if (this.state.runResult?.runId) this.retiredRunIds.add(this.state.runResult.runId);
    this.setState({
      activeRunId: null,
      runResult: null,
      pendingSwitchTarget: null,
      busy: true,
      isRunning: true,
      errorMessage: null,
      statusMessage: 'Đang khởi chạy workflow — nút Kill Switch sẽ kích hoạt ngay khi nhận runId.',
    });
    try {
      const res = await api.run({ workflowId: startedWorkflowId, triggerPayload: { source: 'workflow-studio-ui' } });
      if (this.state.workflow.id !== startedWorkflowId) return false;
      if (!res.ok || !res.result) {
        this.setState({
          statusMessage: null,
          errorMessage: res.error ?? 'Thực thi workflow thất bại',
        });
        return false;
      }
      this.applyAuthoritativeRunResult(res.result);
      this.setState({
        statusMessage:
          res.result.status === 'awaiting_approval'
            ? 'Workflow đang tạm dừng tại cổng Human Approval — nhấn Duyệt để mở hộp thoại xác nhận gốc.'
            : `Kết thúc run ${res.result.runId} (${res.result.status}).`,
      });
      return true;
    } catch (err) {
      this.setState({
        statusMessage: null,
        errorMessage: err instanceof Error ? err.message : 'Lỗi IPC khi chạy workflow',
      });
      return false;
    } finally {
      this.setState({ isRunning: false, busy: false });
    }
  }

  async resolveApproval(approved: boolean): Promise<boolean> {
    const pending = this.state.runResult?.pendingApproval;
    const targetRunId = this.state.runResult?.runId;
    if (!pending || !targetRunId) return false;
    const api = this.getApi();
    if (!api) return false;
    this.setState({
      activeRunId: targetRunId,
      busy: true,
      isRunning: approved,
      errorMessage: null,
    });
    try {
      const res = await api.resolveApproval({
        runId: targetRunId,
        nodeId: pending.nodeId,
        expectedGraphDigest: pending.graphDigest,
        expectedArtifactDigest: pending.artifactDigest,
        approved,
      });
      if (!res.ok || !res.result) {
        this.setState({
          statusMessage: null,
          errorMessage: res.error ?? 'Xử lý duyệt thất bại',
        });
        return false;
      }
      this.applyAuthoritativeRunResult(res.result);
      this.setState({
        statusMessage: `Đã ${approved ? 'phê duyệt' : 'từ chối'} — trạng thái mới: ${res.result.status}.`,
      });
      return true;
    } catch (err) {
      this.setState({
        statusMessage: null,
        errorMessage: err instanceof Error ? err.message : 'Lỗi IPC khi xử lý phê duyệt',
      });
      return false;
    } finally {
      this.setState({ isRunning: false, busy: false });
    }
  }

  async cancelRun(): Promise<boolean> {
    if (this.state.cancelling) return false;
    const targetRunId = this.state.activeRunId ?? this.state.runResult?.runId;
    if (!targetRunId) return false;
    const api = this.getApi();
    if (!api) return false;
    this.setState({ cancelling: true, errorMessage: null });
    try {
      const res = await api.cancelRun(targetRunId, 'founder_kill_switch');
      if (!res.ok) {
        this.setState({ errorMessage: res.error ?? 'Không thể kích hoạt Kill Switch' });
        return false;
      }
      if (res.result) {
        this.applyAuthoritativeRunResult(res.result);
      } else {
        this.retiredRunIds.add(targetRunId);
      }
      if (this.state.activeRunId === targetRunId || this.state.runResult?.runId === targetRunId) {
        this.setState({
          statusMessage: 'Đã kích hoạt Kill Switch dừng khẩn cấp workflow và gửi tín hiệu hủy tác vụ đang chạy.',
        });
      }
      return true;
    } catch (err) {
      this.setState({ errorMessage: err instanceof Error ? err.message : 'Lỗi IPC khi kích hoạt Kill Switch' });
      return false;
    } finally {
      this.setState({ cancelling: false });
    }
  }

  openExportModal(): void {
    if (this.hasLiveRun()) return;
    try {
      this.setState({
        jsonModalText: serializeWorkflowJson(this.state.workflow),
        errorMessage: null,
      });
    } catch (err) {
      this.setState({ errorMessage: err instanceof Error ? err.message : String(err) });
    }
  }

  setJsonModalText(text: string | null): void {
    this.setState({ jsonModalText: text });
  }

  async importJson(): Promise<boolean> {
    const raw = this.state.jsonModalText;
    if (raw === null || this.hasLiveRun()) return false;
    const parsed = parseAndValidateWorkflowJson(raw);
    if (!parsed.ok) {
      this.setState({ errorMessage: parsed.errors.join(' | ') });
      return false;
    }
    const api = this.getApi();
    if (api?.importJson) {
      const epochAtStart = this.editEpoch;
      this.setState({ busy: true, errorMessage: null });
      try {
        const res = await api.importJson(raw);
        if (!res.ok || !res.saved?.definition) {
          this.setState({ errorMessage: (res.errors ?? ['Nhập JSON thất bại ở main process']).join(' | ') });
          return false;
        }
        const stripped = res.strippedHostToolsCount ?? parsed.strippedHostToolsCount;
        const msg = `Đã nhập & lưu "${res.saved.definition.name}" v${res.saved.version}${stripped > 0 ? ` (đã tự động tắt hostToolsEnabled trên ${stripped} bước Agent để bảo vệ an toàn)` : ''}.`;
        if (this.editEpoch === epochAtStart) {
          if (this.state.activeRunId) this.retiredRunIds.add(this.state.activeRunId);
          if (this.state.runResult?.runId) this.retiredRunIds.add(this.state.runResult.runId);
          this.setState({
            workflow: res.saved.definition,
            selectedNodeId: res.saved.definition.nodes[0]?.id ?? null,
            runResult: null,
            activeRunId: null,
            dirtySinceSave: false,
            pendingSwitchTarget: null,
            jsonModalText: null,
            statusMessage: msg,
          });
        } else {
          this.setState({ statusMessage: msg });
        }
        void this.refreshSavedWorkflows();
        return true;
      } catch (err) {
        this.setState({ errorMessage: err instanceof Error ? err.message : 'Lỗi IPC khi nhập JSON workflow' });
        return false;
      } finally {
        this.setState({ busy: false });
      }
    }
    this.editEpoch += 1;
    if (this.state.activeRunId) this.retiredRunIds.add(this.state.activeRunId);
    if (this.state.runResult?.runId) this.retiredRunIds.add(this.state.runResult.runId);
    this.setState({
      workflow: parsed.workflow,
      selectedNodeId: parsed.workflow.nodes[0]?.id ?? null,
      runResult: null,
      activeRunId: null,
      dirtySinceSave: true,
      pendingSwitchTarget: null,
      jsonModalText: null,
      errorMessage: null,
      statusMessage: `Đã nhập hợp lệ "${parsed.workflow.name}"${parsed.strippedHostToolsCount > 0 ? ` (đã tự động tắt hostToolsEnabled trên ${parsed.strippedHostToolsCount} bước Agent)` : ''}.`,
    });
    return true;
  }
}

function formatMicroUsd(microUsd: number): string {
  return `$${(microUsd / 1_000_000).toFixed(4)}`;
}

function StudioFlowNode({ data }: NodeProps<StudioRfNode>) {
  const wfNode = data.wfNode;
  const trace = data.trace;
  const isSelected = data.selectedNodeId === wfNode.id;
  const status = trace?.status ?? 'pending';
  const traceModelLabel = trace?.model
    ? `${trace.model}${trace.family ? ` (${trace.family})` : ''}${trace.modelSource ? ` · ${MODEL_SOURCE_LABELS[trace.modelSource] ?? trace.modelSource}` : ''}`
    : wfNode.kind === 'agent_step'
      ? (wfNode.config as AgentStepNodeConfig).roleId
      : wfNode.id;

  return (
    <div
      className={`wf-node wf-node--${status} ${isSelected ? 'wf-node--selected' : ''}`}
      role="group"
      aria-label={`${NODE_KIND_LABELS[wfNode.kind]}: ${wfNode.label}`}
    >
      {wfNode.kind !== 'trigger' && (
        <Handle type="target" position={Position.Left} id="input" aria-label={`Cổng vào của ${wfNode.label}`} />
      )}
      <div className="wf-node__top">
        <span className="wf-node__kind">{NODE_KIND_LABELS[wfNode.kind]}</span>
        <span className="wf-node__status">{status}</span>
      </div>
      <div className="wf-node__label">{wfNode.label}</div>

      {wfNode.kind === 'condition_router' && (
        <div className="wf-node__branches">
          <span className="wf-node__branch-tag--positive">true →</span>
          <span className="wf-node__branch-tag--negative">false →</span>
        </div>
      )}
      {wfNode.kind === 'human_approval' && (
        <div className="wf-node__branches">
          <span className="wf-node__branch-tag--positive">approved →</span>
          <span className="wf-node__branch-tag--negative">rejected →</span>
        </div>
      )}

      <div className="wf-node__footer">
        <span>{traceModelLabel}</span>
        <span>{formatMicroUsd(trace?.microUsd ?? 0)}</span>
      </div>

      {wfNode.kind === 'condition_router' ? (
        <>
          <Handle
            type="source"
            position={Position.Right}
            id="true"
            aria-label={`Nhánh true từ ${wfNode.label}`}
            className="wf-handle--top wf-handle--positive"
          />
          <Handle
            type="source"
            position={Position.Right}
            id="false"
            aria-label={`Nhánh false từ ${wfNode.label}`}
            className="wf-handle--bottom wf-handle--negative"
          />
        </>
      ) : wfNode.kind === 'human_approval' ? (
        <>
          <Handle
            type="source"
            position={Position.Right}
            id="approved"
            aria-label={`Nhánh approved từ ${wfNode.label}`}
            className="wf-handle--top wf-handle--positive"
          />
          <Handle
            type="source"
            position={Position.Right}
            id="rejected"
            aria-label={`Nhánh rejected từ ${wfNode.label}`}
            className="wf-handle--bottom wf-handle--negative"
          />
        </>
      ) : (
        <Handle type="source" position={Position.Right} id="default" aria-label={`Cổng ra của ${wfNode.label}`} />
      )}
    </div>
  );
}

const studioNodeTypes = { studio: StudioFlowNode };

export function WorkflowStudioPage() {
  const storeRef = useRef<WorkflowStudioStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = new WorkflowStudioStore(() =>
      typeof window !== 'undefined' ? window.electronAPI?.workflows : undefined,
    );
  }
  const store = storeRef.current;
  const [snap, setSnap] = useState<WorkflowStudioSnapshot>(() => store.getState());
  const [connectTargetId, setConnectTargetId] = useState('');
  const [connectBranch, setConnectBranch] = useState<WorkflowEdgeBranch>('default');

  useEffect(() => {
    const unsubState = store.subscribe(() => setSnap(store.getState()));
    const unsubMount = store.mount();
    return () => {
      unsubMount();
      unsubState();
    };
  }, [store]);

  const {
    workflow,
    savedWorkflows,
    savedLoadError,
    selectedNodeId,
    runResult,
    activeRunId,
    isRunning,
    cancelling,
    dirtySinceSave,
    pendingSwitchTarget,
    statusMessage,
    errorMessage,
    busy,
    jsonModalText,
  } = snap;

  const hasLiveRun = isStudioLockedForLiveRun(isRunning, runResult?.status);

  const traceByNode = useMemo(() => {
    const map = new Map<string, WorkflowNodeTraceRecord>();
    for (const t of runResult?.nodeTraces ?? []) {
      map.set(t.nodeId, t);
    }
    return map;
  }, [runResult]);

  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<StudioRfNode>([]);
  const [rfEdges, setRfEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const prevWorkflowIdRef = useRef(workflow.id);

  useEffect(() => {
    const resetPrevious = prevWorkflowIdRef.current !== workflow.id;
    prevWorkflowIdRef.current = workflow.id;
    const nodeKindById = new Map<string, WorkflowNodeKind>(workflow.nodes.map((n) => [n.id, n.kind]));
    setRfNodes((prevNodes) =>
      mergeStudioFlowNodes(prevNodes, workflow.nodes, traceByNode, selectedNodeId, resetPrevious),
    );
    setRfEdges((prevEdges) =>
      mergeStudioFlowEdges(prevEdges, workflow.edges, nodeKindById, traceByNode, resetPrevious),
    );
  }, [workflow, traceByNode, selectedNodeId, setRfNodes, setRfEdges]);

  const handleNodesChange = useCallback(
    (changes: NodeChange<StudioRfNode>[]) => {
      const removedIds = new Set<string>();
      for (const ch of changes) {
        if (ch.type === 'remove') removedIds.add(ch.id);
      }
      if (removedIds.size > 0 && !store.removeNodesByIds(removedIds)) return;
      onNodesChange(changes);
    },
    [onNodesChange, store],
  );

  const handleEdgesChange = useCallback(
    (changes: EdgeChange<Edge>[]) => {
      const removedIds = new Set<string>();
      for (const ch of changes) {
        if (ch.type === 'remove') removedIds.add(ch.id);
      }
      if (removedIds.size > 0 && !store.removeEdgesByIds(removedIds)) return;
      onEdgesChange(changes);
    },
    [onEdgesChange, store],
  );

  const validation = useMemo(() => validateWorkflowDefinition(workflow), [workflow]);

  const selectedNode = useMemo(
    () => workflow.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [workflow.nodes, selectedNodeId],
  );

  const selectedNodeEdges = useMemo(() => {
    if (!selectedNodeId) return [];
    return workflow.edges.filter((e) => e.source === selectedNodeId || e.target === selectedNodeId);
  }, [workflow.edges, selectedNodeId]);

  const compatibleTargetNodes = useMemo(() => {
    if (!selectedNode) return [];
    return workflow.nodes.filter(
      (n) => n.id !== selectedNode.id && isPortConnectionCompatible(selectedNode.kind, n.kind),
    );
  }, [selectedNode, workflow.nodes]);

  const selectedKind = selectedNode?.kind;
  const compatibleTargetIdsKey = compatibleTargetNodes.map((n) => n.id).join('|');

  useEffect(() => {
    if (!selectedNodeId || !selectedKind) {
      setConnectTargetId('');
      setConnectBranch('default');
      return;
    }
    setConnectTargetId((prev) =>
      compatibleTargetNodes.some((n) => n.id === prev) ? prev : (compatibleTargetNodes[0]?.id ?? ''),
    );
    setConnectBranch((prev) => {
      if (selectedKind === 'condition_router') return prev === 'false' ? 'false' : 'true';
      if (selectedKind === 'human_approval') return prev === 'rejected' ? 'rejected' : 'approved';
      return 'default';
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedNodeId, selectedKind, compatibleTargetIdsKey]);

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (!connection.source || !connection.target) return;
      store.connectNodes(connection.source, connection.target, connection.sourceHandle);
    },
    [store],
  );

  const handleNodeDragStop: OnNodeDrag<StudioRfNode> = useCallback(
    (_evt, primaryNode, draggedNodes) => {
      const moved = draggedNodes && draggedNodes.length > 0 ? draggedNodes : [primaryNode];
      const movedPositions = new Map(moved.map((n) => [n.id, n.position]));
      store.mutateWorkflow((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => {
          const pos = movedPositions.get(n.id);
          return pos ? { ...n, position: pos } : n;
        }),
      }));
    },
    [store],
  );

  const updateSelectedNode = useCallback(
    (updater: (node: WorkflowNodeDefinition) => WorkflowNodeDefinition) => {
      if (!selectedNodeId) return;
      store.mutateWorkflow((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === selectedNodeId ? updater(n) : n)),
      }));
    },
    [selectedNodeId, store],
  );

  const liveRunId = activeRunId ?? runResult?.runId ?? null;
  const canShowKillSwitch = hasLiveRun;

  return (
    <section className="wf-studio" aria-label="Workflow Studio">
      <header className="wf-studio__header">
        <div className="wf-studio__title-group">
          <span className="wf-studio__eyebrow">Phase 3a/3b · Executable Multi-Model Harness</span>
          <h1 className="wf-studio__title">
            <span className="wf-studio__sr-only">Workflow Studio</span>
            <input
              type="text"
              className="wf-studio__title-input"
              aria-label="Tên workflow"
              value={workflow.name}
              maxLength={120}
              disabled={hasLiveRun}
              onChange={(e) => store.mutateWorkflow((prev) => ({ ...prev, name: e.target.value }))}
            />
          </h1>
          <div className="wf-studio__meta">
            <span>Phòng ban:</span>
            <input
              type="text"
              className="wf-studio__dept-input"
              aria-label="Phòng ban workflow"
              value={workflow.department}
              maxLength={64}
              disabled={hasLiveRun}
              onChange={(e) => store.mutateWorkflow((prev) => ({ ...prev, department: e.target.value }))}
            />
            <span>·</span>
            <span>ID: {workflow.id}</span>
            <span>·</span>
            <span>Nodes: {workflow.nodes.length}/50</span>
            <span>·</span>
            <span>Chi phí run: {formatMicroUsd(runResult?.totalMicroUsd ?? 0)}</span>
            {runResult?.tainted && <span>· TAINTED</span>}
          </div>
        </div>
        <div className="wf-studio__actions">
          <button type="button" className="wf-studio__btn" onClick={() => store.cloneAsCustom()} disabled={busy || hasLiveRun}>
            Nhân bản
          </button>
          <button type="button" className="wf-studio__btn" onClick={() => store.openExportModal()} disabled={busy || hasLiveRun}>
            JSON Import / Export
          </button>
          <button
            type="button"
            className="wf-studio__btn"
            onClick={() => void store.saveWorkflow()}
            disabled={busy || hasLiveRun}
          >
            Lưu đồ thị
          </button>
          <button
            type="button"
            className="wf-studio__btn wf-studio__btn--primary"
            onClick={() => void store.runWorkflow()}
            disabled={busy || cancelling || hasLiveRun || !validation.ok}
          >
            {isRunning ? 'Đang chạy…' : 'Chạy Workflow'}
          </button>
          {canShowKillSwitch && (
            <button
              type="button"
              className="wf-studio__btn wf-studio__btn--danger"
              onClick={() => void store.cancelRun()}
              disabled={cancelling || !liveRunId}
            >
              {cancelling ? 'Đang dừng…' : !liveRunId ? 'Đang khởi tạo…' : 'Kill Switch'}
            </button>
          )}
        </div>
      </header>

      {hasLiveRun && runResult?.status === 'awaiting_approval' && (
        <div className="wf-studio__banner wf-studio__banner--warn" role="status">
          <span>Đồ thị đang khóa chỉnh sửa/chuyển đổi trong lúc chờ phê duyệt — hãy Duyệt, Từ chối hoặc nhấn Kill Switch.</span>
        </div>
      )}

      {pendingSwitchTarget && !hasLiveRun && (
        <div className="wf-studio__banner wf-studio__banner--warn" role="alert">
          <span>Đồ thị hiện tại có thay đổi chưa lưu. Bạn có chắc muốn bỏ thay đổi để mở “{pendingSwitchTarget.def.name}”?</span>
          <div className="wf-studio__actions">
            <button
              type="button"
              className="wf-studio__btn wf-studio__btn--danger"
              disabled={hasLiveRun}
              onClick={() => store.commitPendingSwitch()}
            >
              Bỏ thay đổi &amp; Mở
            </button>
            <button
              type="button"
              className="wf-studio__btn"
              onClick={() => store.cancelPendingSwitch()}
            >
              Giữ nguyên
            </button>
          </div>
        </div>
      )}

      {dirtySinceSave && !pendingSwitchTarget && (
        <div className="wf-studio__banner wf-studio__banner--warn" role="status">
          <span>Đồ thị đã thay đổi — khi lưu sẽ tạo RFC 8785 Graph Digest mới và tự động vô hiệu hóa các phê duyệt cũ.</span>
        </div>
      )}

      {!validation.ok && (
        <div className="wf-studio__banner wf-studio__banner--error" role="alert">
          <span>Lỗi kiểm tra đồ thị: {validation.errors.join(' · ')}</span>
        </div>
      )}

      {errorMessage && (
        <div className="wf-studio__banner wf-studio__banner--error" role="alert">
          <span>{errorMessage}</span>
        </div>
      )}

      {savedLoadError && (
        <div className="wf-studio__banner wf-studio__banner--error" role="alert">
          <span>Lỗi tải danh sách workflow đã lưu: {savedLoadError}</span>
        </div>
      )}

      {statusMessage && (
        <div className="wf-studio__banner" role="status">
          <span>{statusMessage}</span>
        </div>
      )}

      {runResult?.pendingApproval && (
        <section className="wf-studio__banner wf-studio__banner--approval" aria-label="Cổng phê duyệt">
          <div>
            <strong>Chờ chủ doanh nghiệp duyệt: {runResult.pendingApproval.title}</strong>
            <div className="wf-studio__mono">
              Graph: {runResult.pendingApproval.graphDigest.slice(0, 14)}… | Artifact: {runResult.pendingApproval.artifactDigest.slice(0, 14)}…
            </div>
          </div>
          <div className="wf-studio__actions">
            <button
              type="button"
              className="wf-studio__btn wf-studio__btn--success"
              onClick={() => void store.resolveApproval(true)}
              disabled={busy}
            >
              Mở xác nhận gốc &amp; Duyệt
            </button>
            <button
              type="button"
              className="wf-studio__btn wf-studio__btn--danger"
              onClick={() => void store.resolveApproval(false)}
              disabled={busy}
            >
              Từ chối
            </button>
          </div>
        </section>
      )}

      {jsonModalText !== null && (
        <section className="wf-studio__panel" aria-label="Trình nhập xuất JSON Workflow">
          <h2 className="wf-studio__section-title">Import / Export JSON (Kiểm duyệt schema nghiêm ngặt · tự tắt hostTools)</h2>
          <textarea
            className="wf-studio__textarea wf-studio__mono"
            rows={8}
            value={jsonModalText}
            onChange={(e) => store.setJsonModalText(e.target.value)}
            aria-label="Nội dung JSON Workflow"
          />
          <div className="wf-studio__actions">
            <button
              type="button"
              className="wf-studio__btn wf-studio__btn--primary"
              onClick={() => void store.importJson()}
              disabled={busy || hasLiveRun}
            >
              Áp dụng JSON đã kiểm duyệt
            </button>
            <button type="button" className="wf-studio__btn" onClick={() => store.setJsonModalText(null)} disabled={busy}>
              Đóng
            </button>
          </div>
        </section>
      )}

      <div className="wf-studio__workspace">
        <aside className="wf-studio__panel" aria-label="Mẫu, workflow đã lưu và bảng node">
          <div className="wf-studio__section-head">
            <h2 className="wf-studio__section-title">Workflow đã lưu ({savedWorkflows.length})</h2>
            <button
              type="button"
              className="wf-studio__mini-btn"
              onClick={() => void store.refreshSavedWorkflows()}
              disabled={busy}
            >
              Làm mới
            </button>
          </div>
          <div className="wf-studio__template-list">
            {savedWorkflows.length === 0 ? (
              <span className="wf-studio__template-dept">Chưa có workflow đã lưu trong SQLite.</span>
            ) : (
              savedWorkflows.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={hasLiveRun}
                  className={`wf-studio__template-card ${workflow.id === item.id ? 'wf-studio__template-card--active' : ''}`}
                  onClick={() =>
                    store.requestLoadWorkflow(
                      item.definition,
                      `Đã mở workflow đã lưu "${item.definition.name}" (v${item.version}).`,
                    )
                  }
                >
                  <span className="wf-studio__template-name">{item.definition.name}</span>
                  <span className="wf-studio__template-dept wf-studio__mono">
                    {item.definition.department} · v{item.version} · {item.graphDigest.slice(0, 8)}
                  </span>
                </button>
              ))
            )}
          </div>

          <h2 className="wf-studio__section-title">4 Mẫu Công ty 1 Người</h2>
          <div className="wf-studio__template-list">
            {BUILT_IN_WORKFLOW_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                disabled={hasLiveRun}
                className={`wf-studio__template-card ${workflow.id === tpl.id ? 'wf-studio__template-card--active' : ''}`}
                onClick={() => store.requestLoadWorkflow(tpl, `Đã nạp mẫu "${tpl.name}".`)}
              >
                <span className="wf-studio__template-name">{tpl.name}</span>
                <span className="wf-studio__template-dept">{tpl.department} · {tpl.nodes.length} nodes</span>
              </button>
            ))}
          </div>

          <h2 className="wf-studio__section-title">Thêm 7 Safe Nodes</h2>
          <div className="wf-studio__palette-list">
            {WORKFLOW_NODE_KINDS.map((kind) => (
              <button
                key={kind}
                type="button"
                disabled={hasLiveRun}
                className="wf-studio__palette-btn"
                onClick={() => store.addNode(kind)}
              >
                <span className="wf-studio__template-name">+ {NODE_KIND_LABELS[kind]}</span>
              </button>
            ))}
          </div>
        </aside>

        <section className="wf-studio__canvas" aria-label="Sơ đồ kéo thả Workflow">
          <ReactFlow
            nodes={rfNodes}
            edges={rfEdges}
            nodeTypes={studioNodeTypes}
            onNodesChange={handleNodesChange}
            onEdgesChange={handleEdgesChange}
            onConnect={handleConnect}
            onNodeClick={(_e, node) => store.setSelectedNodeId(node.id)}
            onNodeDragStop={handleNodeDragStop}
            nodesDraggable={!hasLiveRun}
            nodesConnectable={!hasLiveRun}
            deleteKeyCode={hasLiveRun ? null : ['Backspace', 'Delete']}
            fitView
          >
            <Background />
            <Controls />
            <MiniMap />
          </ReactFlow>
        </section>

        <aside className="wf-studio__panel" aria-label="Inspector và nhật ký chạy">
          <h2 className="wf-studio__section-title">Node Inspector</h2>
          {selectedNode ? (
            <>
              <div className="wf-studio__field">
                <label htmlFor="wf-node-label">Nhãn bước ({NODE_KIND_LABELS[selectedNode.kind]})</label>
                <input
                  id="wf-node-label"
                  className="wf-studio__input"
                  value={selectedNode.label}
                  maxLength={100}
                  disabled={hasLiveRun}
                  onChange={(e) =>
                    updateSelectedNode((n) => ({ ...n, label: e.target.value }))
                  }
                />
              </div>

              {selectedNode.kind === 'trigger' && (() => {
                const cfg = selectedNode.config as TriggerNodeConfig;
                return (
                  <>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-trig-mode">Chế độ kích hoạt</label>
                      <select
                        id="wf-trig-mode"
                        className="wf-studio__select"
                        value={cfg.mode}
                        disabled={hasLiveRun}
                        onChange={(e) => {
                          const mode = e.target.value as WorkflowTriggerMode;
                          updateSelectedNode((n) => ({
                            ...n,
                            config: {
                              mode,
                              ...(mode === 'event' ? { eventTopic: (n.config as TriggerNodeConfig).eventTopic ?? 'crm.lead_received' } : {}),
                              ...(mode === 'schedule' ? { scheduleCron: (n.config as TriggerNodeConfig).scheduleCron ?? '0 8 * * *' } : {}),
                              ...(mode === 'hmac_webhook' ? { webhookPath: (n.config as TriggerNodeConfig).webhookPath ?? '/hooks/izzi' } : {}),
                            } as TriggerNodeConfig,
                          }));
                        }}
                      >
                        {WORKFLOW_TRIGGER_MODES.map((m) => (
                          <option key={m} value={m}>{m}</option>
                        ))}
                      </select>
                    </div>
                    {cfg.mode === 'event' && (
                      <div className="wf-studio__field">
                        <label htmlFor="wf-trig-topic">Chủ đề Event Bus</label>
                        <input
                          id="wf-trig-topic"
                          className="wf-studio__input wf-studio__mono"
                          value={cfg.eventTopic ?? ''}
                          maxLength={200}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: { ...(n.config as TriggerNodeConfig), eventTopic: e.target.value || undefined },
                            }))
                          }
                        />
                      </div>
                    )}
                    {cfg.mode === 'schedule' && (
                      <div className="wf-studio__field">
                        <label htmlFor="wf-trig-cron">Biểu thức lịch (Cron)</label>
                        <input
                          id="wf-trig-cron"
                          className="wf-studio__input wf-studio__mono"
                          value={cfg.scheduleCron ?? ''}
                          maxLength={100}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: { ...(n.config as TriggerNodeConfig), scheduleCron: e.target.value || undefined },
                            }))
                          }
                        />
                      </div>
                    )}
                    {cfg.mode === 'hmac_webhook' && (
                      <div className="wf-studio__field">
                        <label htmlFor="wf-trig-webhook">Đường dẫn HMAC Webhook</label>
                        <input
                          id="wf-trig-webhook"
                          className="wf-studio__input wf-studio__mono"
                          value={cfg.webhookPath ?? ''}
                          maxLength={200}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: { ...(n.config as TriggerNodeConfig), webhookPath: e.target.value || undefined },
                            }))
                          }
                        />
                      </div>
                    )}
                  </>
                );
              })()}

              {selectedNode.kind === 'mygraph_recall' && (() => {
                const cfg = selectedNode.config as MyGraphRecallNodeConfig;
                return (
                  <>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-recall-query">Mẫu truy vấn MyGraph</label>
                      <textarea
                        id="wf-recall-query"
                        className="wf-studio__textarea"
                        value={cfg.queryTemplate}
                        maxLength={500}
                        disabled={hasLiveRun}
                        onChange={(e) =>
                          updateSelectedNode((n) => ({
                            ...n,
                            config: { ...(n.config as MyGraphRecallNodeConfig), queryTemplate: e.target.value },
                          }))
                        }
                      />
                    </div>
                    <div className="wf-studio__field-grid">
                      <div className="wf-studio__field">
                        <label htmlFor="wf-recall-limit">Số mục tối đa (1..20)</label>
                        <input
                          id="wf-recall-limit"
                          type="number"
                          min={1}
                          max={20}
                          className="wf-studio__input"
                          value={cfg.limit}
                          disabled={hasLiveRun}
                          onChange={(e) => {
                            const parsed = parseOptionalPositiveInt(e.target.value, 20);
                            if (parsed === undefined) return;
                            updateSelectedNode((n) => ({
                              ...n,
                              config: { ...(n.config as MyGraphRecallNodeConfig), limit: parsed },
                            }));
                          }}
                        />
                      </div>
                      <div className="wf-studio__field">
                        <label htmlFor="wf-recall-sens">Độ nhạy</label>
                        <select
                          id="wf-recall-sens"
                          className="wf-studio__select"
                          value={cfg.sensitivity}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: {
                                ...(n.config as MyGraphRecallNodeConfig),
                                sensitivity: e.target.value as WorkflowSensitivity,
                              },
                            }))
                          }
                        >
                          {WORKFLOW_SENSITIVITIES.map((s) => (
                            <option key={s} value={s}>{s}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </>
                );
              })()}

              {selectedNode.kind === 'agent_step' && (() => {
                const cfg = selectedNode.config as AgentStepNodeConfig;
                const isKnownRole = CANONICAL_AGENT_ROLE_IDS.includes(cfg.roleId);
                return (
                  <>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-agent-role">Vai trò chuẩn (AgentRoleRegistry)</label>
                      <select
                        id="wf-agent-role"
                        className="wf-studio__select"
                        value={cfg.roleId}
                        disabled={hasLiveRun}
                        onChange={(e) => {
                          const nextRole = e.target.value;
                          updateSelectedNode((n) => ({
                            ...n,
                            config: {
                              ...(n.config as AgentStepNodeConfig),
                              roleId: nextRole,
                              hostToolsEnabled: false,
                            },
                          }));
                        }}
                      >
                        {!isKnownRole && (
                          <option value={cfg.roleId}>{cfg.roleId} (không chuẩn)</option>
                        )}
                        {CANONICAL_AGENT_ROLE_IDS.map((roleId) => {
                          const contract = getAgentRoleContract(roleId);
                          return (
                            <option key={roleId} value={roleId}>
                              {roleId}{contract ? ` (${contract.department})` : ''}
                            </option>
                          );
                        })}
                      </select>
                    </div>
                    <div className="wf-studio__field-grid">
                      <div className="wf-studio__field">
                        <label htmlFor="wf-agent-tier">Cấp độ (Tier)</label>
                        <select
                          id="wf-agent-tier"
                          className="wf-studio__select"
                          value={cfg.tier}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: { ...(n.config as AgentStepNodeConfig), tier: e.target.value as WorkflowTaskTier },
                            }))
                          }
                        >
                          {WORKFLOW_TASK_TIERS.map((t) => (
                            <option key={t} value={t}>{t}</option>
                          ))}
                        </select>
                      </div>
                      <div className="wf-studio__field">
                        <label htmlFor="wf-agent-sens">Phân loại dữ liệu</label>
                        <select
                          id="wf-agent-sens"
                          className="wf-studio__select"
                          value={cfg.sensitivity}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: {
                                ...(n.config as AgentStepNodeConfig),
                                sensitivity: e.target.value as WorkflowSensitivity,
                              },
                            }))
                          }
                        >
                          {WORKFLOW_SENSITIVITIES.map((s) => (
                            <option key={s} value={s}>{s}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="wf-studio__field-grid">
                      <div className="wf-studio__field">
                        <label htmlFor="wf-agent-est-in">Ước tính Input Tokens</label>
                        <input
                          id="wf-agent-est-in"
                          type="number"
                          min={1}
                          max={200000}
                          className="wf-studio__input"
                          placeholder="2000"
                          value={cfg.estimatedInputTokens ?? ''}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: {
                                ...(n.config as AgentStepNodeConfig),
                                estimatedInputTokens: parseOptionalPositiveInt(e.target.value, 200_000),
                              },
                            }))
                          }
                        />
                      </div>
                      <div className="wf-studio__field">
                        <label htmlFor="wf-agent-est-out">Ước tính Output Tokens</label>
                        <input
                          id="wf-agent-est-out"
                          type="number"
                          min={1}
                          max={32000}
                          className="wf-studio__input"
                          placeholder="1000"
                          value={cfg.estimatedOutputTokens ?? ''}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: {
                                ...(n.config as AgentStepNodeConfig),
                                estimatedOutputTokens: parseOptionalPositiveInt(e.target.value, 32_000),
                              },
                            }))
                          }
                        />
                      </div>
                    </div>
                    <label className="wf-studio__checkbox-row" htmlFor="wf-agent-host-tools">
                      <input
                        id="wf-agent-host-tools"
                        type="checkbox"
                        checked={false}
                        disabled
                        readOnly
                      />
                      <span>Host Tools luôn bị khóa tắt ở main process khi chạy workflow</span>
                    </label>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-agent-prompt">Chỉ dẫn nhiệm vụ</label>
                      <textarea
                        id="wf-agent-prompt"
                        className="wf-studio__textarea"
                        value={cfg.promptTemplate}
                        maxLength={2000}
                        disabled={hasLiveRun}
                        onChange={(e) =>
                          updateSelectedNode((n) => ({
                            ...n,
                            config: { ...(n.config as AgentStepNodeConfig), promptTemplate: e.target.value },
                          }))
                        }
                      />
                    </div>
                  </>
                );
              })()}

              {selectedNode.kind === 'socrates_gate' && (() => {
                const cfg = selectedNode.config as SocratesGateNodeConfig;
                return (
                  <>
                    <div className="wf-studio__field-grid">
                      <div className="wf-studio__field">
                        <label htmlFor="wf-soc-tier">Cấp kiểm chứng</label>
                        <select
                          id="wf-soc-tier"
                          className="wf-studio__select"
                          value={cfg.tier}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: { ...(n.config as SocratesGateNodeConfig), tier: e.target.value as WorkflowTaskTier },
                            }))
                          }
                        >
                          {WORKFLOW_TASK_TIERS.map((t) => (
                            <option key={t} value={t}>{t}</option>
                          ))}
                        </select>
                      </div>
                      <div className="wf-studio__field">
                        <label htmlFor="wf-soc-sens">Độ nhạy</label>
                        <select
                          id="wf-soc-sens"
                          className="wf-studio__select"
                          value={cfg.sensitivity}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: {
                                ...(n.config as SocratesGateNodeConfig),
                                sensitivity: e.target.value as WorkflowSensitivity,
                              },
                            }))
                          }
                        >
                          {WORKFLOW_SENSITIVITIES.map((s) => (
                            <option key={s} value={s}>{s}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-soc-rounds">Vòng phản biện tối đa (0..2)</label>
                      <input
                        id="wf-soc-rounds"
                        type="number"
                        min={0}
                        max={2}
                        className="wf-studio__input"
                        value={cfg.maxSendBackRounds}
                        disabled={hasLiveRun}
                        onChange={(e) => {
                          const rounds = parseOptionalNonNegInt(e.target.value, 2);
                          if (rounds === undefined) return;
                          updateSelectedNode((n) => ({
                            ...n,
                            config: { ...(n.config as SocratesGateNodeConfig), maxSendBackRounds: rounds },
                          }));
                        }}
                      />
                    </div>
                    <label className="wf-studio__checkbox-row" htmlFor="wf-soc-downstream">
                      <input
                        id="wf-soc-downstream"
                        type="checkbox"
                        checked={cfg.downstreamRequiresHumanApproval}
                        disabled={hasLiveRun}
                        onChange={(e) =>
                          updateSelectedNode((n) => ({
                            ...n,
                            config: {
                              ...(n.config as SocratesGateNodeConfig),
                              downstreamRequiresHumanApproval: e.target.checked,
                            },
                          }))
                        }
                      />
                      <span>Bắt buộc cổng duyệt chủ doanh nghiệp ở bước sau</span>
                    </label>
                  </>
                );
              })()}

              {selectedNode.kind === 'condition_router' && (() => {
                const cfg = selectedNode.config as ConditionRouterNodeConfig;
                return (
                  <>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-cond-path">JSONPath tất định (không eval)</label>
                      <input
                        id="wf-cond-path"
                        className="wf-studio__input wf-studio__mono"
                        value={cfg.jsonPath}
                        disabled={hasLiveRun}
                        onChange={(e) =>
                          updateSelectedNode((n) => ({
                            ...n,
                            config: { ...(n.config as ConditionRouterNodeConfig), jsonPath: e.target.value },
                          }))
                        }
                      />
                    </div>
                    <div className="wf-studio__field-grid">
                      <div className="wf-studio__field">
                        <label htmlFor="wf-cond-op">Toán tử</label>
                        <select
                          id="wf-cond-op"
                          className="wf-studio__select wf-studio__mono"
                          value={cfg.operator}
                          disabled={hasLiveRun}
                          onChange={(e) => {
                            const nextOp = e.target.value as WorkflowConditionOp;
                            updateSelectedNode((n) => ({
                              ...n,
                              config: {
                                ...(n.config as ConditionRouterNodeConfig),
                                operator: nextOp,
                                ...(nextOp === 'exists' ? { expectedValue: undefined } : {}),
                              },
                            }));
                          }}
                        >
                          {WORKFLOW_CONDITION_OPS.map((op) => (
                            <option key={op} value={op}>{op}</option>
                          ))}
                        </select>
                      </div>
                      {cfg.operator !== 'exists' && (
                        <div className="wf-studio__field">
                          <label htmlFor="wf-cond-val">Giá trị so sánh</label>
                          <input
                            id="wf-cond-val"
                            className="wf-studio__input wf-studio__mono"
                            value={cfg.expectedValue === undefined ? '' : String(cfg.expectedValue)}
                            disabled={hasLiveRun}
                            onChange={(e) =>
                              updateSelectedNode((n) => ({
                                ...n,
                                config: {
                                  ...(n.config as ConditionRouterNodeConfig),
                                  expectedValue: parseConditionExpectedValue(e.target.value),
                                },
                              }))
                            }
                          />
                        </div>
                      )}
                    </div>
                  </>
                );
              })()}

              {selectedNode.kind === 'human_approval' && (() => {
                const cfg = selectedNode.config as HumanApprovalNodeConfig;
                return (
                  <>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-appr-title">Tiêu đề hộp thoại xác nhận gốc</label>
                      <input
                        id="wf-appr-title"
                        className="wf-studio__input"
                        value={cfg.title}
                        maxLength={140}
                        disabled={hasLiveRun}
                        onChange={(e) =>
                          updateSelectedNode((n) => ({
                            ...n,
                            config: { ...(n.config as HumanApprovalNodeConfig), title: e.target.value },
                          }))
                        }
                      />
                    </div>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-appr-inst">Hướng dẫn kiểm duyệt</label>
                      <textarea
                        id="wf-appr-inst"
                        className="wf-studio__textarea"
                        value={cfg.instructions}
                        maxLength={600}
                        disabled={hasLiveRun}
                        onChange={(e) =>
                          updateSelectedNode((n) => ({
                            ...n,
                            config: { ...(n.config as HumanApprovalNodeConfig), instructions: e.target.value },
                          }))
                        }
                      />
                    </div>
                    <div className="wf-studio__field-grid">
                      <div className="wf-studio__field">
                        <label htmlFor="wf-appr-spend">Trần chi tiêu (VND)</label>
                        <input
                          id="wf-appr-spend"
                          type="number"
                          min={0}
                          className="wf-studio__input"
                          value={cfg.maxSpendVnd ?? ''}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: {
                                ...(n.config as HumanApprovalNodeConfig),
                                maxSpendVnd: parseOptionalNonNegInt(e.target.value, 100_000_000_000),
                              },
                            }))
                          }
                        />
                      </div>
                      <div className="wf-studio__field">
                        <label htmlFor="wf-appr-items">Trần số mục</label>
                        <input
                          id="wf-appr-items"
                          type="number"
                          min={0}
                          max={10000}
                          className="wf-studio__input"
                          value={cfg.maxItems ?? ''}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: {
                                ...(n.config as HumanApprovalNodeConfig),
                                maxItems: parseOptionalNonNegInt(e.target.value, 10_000),
                              },
                            }))
                          }
                        />
                      </div>
                    </div>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-appr-recip">Trần người nhận</label>
                      <input
                        id="wf-appr-recip"
                        type="number"
                        min={0}
                        max={10000}
                        className="wf-studio__input"
                        value={cfg.maxRecipients ?? ''}
                        disabled={hasLiveRun}
                        onChange={(e) =>
                          updateSelectedNode((n) => ({
                            ...n,
                            config: {
                              ...(n.config as HumanApprovalNodeConfig),
                              maxRecipients: parseOptionalNonNegInt(e.target.value, 10_000),
                            },
                          }))
                        }
                      />
                    </div>
                    <label className="wf-studio__checkbox-row" htmlFor="wf-appr-native">
                      <input
                        id="wf-appr-native"
                        type="checkbox"
                        checked
                        disabled
                        readOnly
                      />
                      <span>Bắt buộc hộp thoại xác nhận gốc ở main process (khóa an toàn)</span>
                    </label>
                  </>
                );
              })()}

              {selectedNode.kind === 'connector_action' && (() => {
                const cfg = selectedNode.config as ConnectorActionNodeConfig;
                const spec = DEFAULT_CONNECTOR_CAPABILITIES[cfg.connector];
                const allowedActions: readonly WorkflowConnectorActionKind[] = spec
                  ? spec.allowedActions
                  : [cfg.action];
                const effectiveIdempotency = Boolean(spec?.supportsIdempotencyKey);
                return (
                  <>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-conn-id">Connector đã kiểm chứng</label>
                      <select
                        id="wf-conn-id"
                        className="wf-studio__select wf-studio__mono"
                        value={cfg.connector}
                        disabled={hasLiveRun}
                        onChange={(e) => {
                          const nextConn = e.target.value;
                          const nextSpec = DEFAULT_CONNECTOR_CAPABILITIES[nextConn];
                          const nextAction = nextSpec?.allowedActions[0] ?? cfg.action;
                          updateSelectedNode((n) => {
                            const prevCfg = n.config as ConnectorActionNodeConfig;
                            const nextCfg: ConnectorActionNodeConfig = {
                              ...prevCfg,
                              connector: nextConn,
                              action: nextAction,
                              supportsIdempotencyKey: nextSpec ? nextSpec.supportsIdempotencyKey : false,
                            };
                            if (!nextSpec?.allowEndpointUrl) {
                              delete nextCfg.endpointUrl;
                            }
                            return { ...n, config: nextCfg };
                          });
                        }}
                      >
                        {!CANONICAL_CONNECTOR_IDS.includes(cfg.connector) && (
                          <option value={cfg.connector}>{cfg.connector} (không chuẩn)</option>
                        )}
                        {CANONICAL_CONNECTOR_IDS.map((c) => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                      </select>
                    </div>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-conn-action">Hành động được phép</label>
                      <select
                        id="wf-conn-action"
                        className="wf-studio__select wf-studio__mono"
                        value={cfg.action}
                        disabled={hasLiveRun}
                        onChange={(e) => {
                          const nextAction = e.target.value as WorkflowConnectorActionKind;
                          updateSelectedNode((n) => ({
                            ...n,
                            config: { ...(n.config as ConnectorActionNodeConfig), action: nextAction },
                          }));
                        }}
                      >
                        {!allowedActions.includes(cfg.action) && (
                          <option value={cfg.action}>{cfg.action} (không chuẩn)</option>
                        )}
                        {allowedActions.map((act) => (
                          <option key={act} value={act}>{act}</option>
                        ))}
                      </select>
                    </div>
                    {spec?.allowEndpointUrl && (
                      <div className="wf-studio__field">
                        <label htmlFor="wf-conn-url">HTTPS Endpoint (qua DNS-Pinning SSRF Guard)</label>
                        <input
                          id="wf-conn-url"
                          type="url"
                          className="wf-studio__input wf-studio__mono"
                          placeholder="https://hooks.example.com/..."
                          value={cfg.endpointUrl ?? ''}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: {
                                ...(n.config as ConnectorActionNodeConfig),
                                endpointUrl: e.target.value.trim() || undefined,
                              },
                            }))
                          }
                        />
                      </div>
                    )}
                    <div className="wf-studio__template-dept wf-studio__mono">
                      Idempotency (chính sách main): {effectiveIdempotency ? 'Có' : 'KHÔNG (lỗi giữa chừng vào in_doubt)'}
                    </div>
                    <div className="wf-studio__field-grid">
                      <div className="wf-studio__field">
                        <label htmlFor="wf-conn-items">Ước tính số mục</label>
                        <input
                          id="wf-conn-items"
                          type="number"
                          min={0}
                          max={10000}
                          className="wf-studio__input"
                          value={cfg.estimatedItems ?? ''}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: {
                                ...(n.config as ConnectorActionNodeConfig),
                                estimatedItems: parseOptionalNonNegInt(e.target.value, 10_000),
                              },
                            }))
                          }
                        />
                      </div>
                      <div className="wf-studio__field">
                        <label htmlFor="wf-conn-spend">Ước tính chi (VND)</label>
                        <input
                          id="wf-conn-spend"
                          type="number"
                          min={0}
                          className="wf-studio__input"
                          value={cfg.estimatedSpendVnd ?? ''}
                          disabled={hasLiveRun}
                          onChange={(e) =>
                            updateSelectedNode((n) => ({
                              ...n,
                              config: {
                                ...(n.config as ConnectorActionNodeConfig),
                                estimatedSpendVnd: parseOptionalNonNegInt(e.target.value, 100_000_000_000),
                              },
                            }))
                          }
                        />
                      </div>
                    </div>
                    <label className="wf-studio__checkbox-row" htmlFor="wf-conn-capture">
                      <input
                        id="wf-conn-capture"
                        type="checkbox"
                        checked={cfg.captureToMyGraph}
                        disabled={hasLiveRun}
                        onChange={(e) =>
                          updateSelectedNode((n) => ({
                            ...n,
                            config: { ...(n.config as ConnectorActionNodeConfig), captureToMyGraph: e.target.checked },
                          }))
                        }
                      />
                      <span>Ghi biên nhận vào MyGraph sau khi commit</span>
                    </label>
                  </>
                );
              })()}

              {compatibleTargetNodes.length > 0 && (
                <div className="wf-studio__field">
                  <label htmlFor="wf-connect-target">Thêm kết nối (bàn phím)</label>
                  {(selectedNode.kind === 'condition_router' || selectedNode.kind === 'human_approval') && (
                    <select
                      id="wf-connect-branch"
                      aria-label="Chọn nhánh kết nối"
                      className="wf-studio__select wf-studio__mono"
                      value={connectBranch}
                      disabled={hasLiveRun}
                      onChange={(e) => setConnectBranch(e.target.value as WorkflowEdgeBranch)}
                    >
                      {selectedNode.kind === 'condition_router' ? (
                        <>
                          <option value="true">nhánh true</option>
                          <option value="false">nhánh false</option>
                        </>
                      ) : (
                        <>
                          <option value="approved">nhánh approved</option>
                          <option value="rejected">nhánh rejected</option>
                        </>
                      )}
                    </select>
                  )}
                  <div className="wf-studio__connect-row">
                    <select
                      id="wf-connect-target"
                      className="wf-studio__select wf-studio__mono"
                      value={connectTargetId}
                      disabled={hasLiveRun}
                      onChange={(e) => setConnectTargetId(e.target.value)}
                    >
                      {compatibleTargetNodes.map((target) => (
                        <option key={target.id} value={target.id}>
                          {target.label} ({target.id})
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="wf-studio__mini-btn"
                      disabled={hasLiveRun || !connectTargetId}
                      onClick={() => store.connectNodes(selectedNode.id, connectTargetId, connectBranch)}
                    >
                      Nối
                    </button>
                  </div>
                </div>
              )}

              {selectedNodeEdges.length > 0 && (
                <div className="wf-studio__field">
                  <div className="wf-studio__field-label">Kết nối của node ({selectedNodeEdges.length})</div>
                  <div className="wf-studio__edge-list">
                    {selectedNodeEdges.map((edge) => {
                      const srcNode = workflow.nodes.find((n) => n.id === edge.source);
                      const resolvedBranch = resolveEdgeSourceHandle(edge, srcNode?.kind);
                      return (
                        <div key={edge.id} className="wf-studio__edge-row">
                          <span className="wf-studio__mono">
                            {edge.source}
                            {resolvedBranch !== 'default' ? `[${resolvedBranch}]` : ''} → {edge.target}
                          </span>
                          <button
                            type="button"
                            className="wf-studio__mini-btn wf-studio__mini-btn--danger"
                            aria-label={`Gỡ kết nối ${edge.source}${resolvedBranch !== 'default' ? ` [${resolvedBranch}]` : ''} tới ${edge.target}`}
                            disabled={hasLiveRun}
                            onClick={() => store.removeEdgesByIds(new Set([edge.id]))}
                          >
                            Gỡ
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <button
                type="button"
                className="wf-studio__btn wf-studio__btn--danger"
                disabled={hasLiveRun}
                onClick={() => {
                  if (selectedNodeId) store.removeNodesByIds(new Set([selectedNodeId]));
                }}
              >
                Xóa node đang chọn
              </button>
            </>
          ) : (
            <p className="wf-studio__template-dept">Chọn một node trên sơ đồ để chỉnh tham số.</p>
          )}

          <h2 className="wf-studio__section-title">Trace thực thi &amp; Chi phí</h2>
          <div className="wf-studio__trace-list" role="log" aria-live="polite">
            {(runResult?.nodeTraces ?? []).length === 0 ? (
              <span className="wf-studio__template-dept">Nhấn “Chạy Workflow” để xem trace trực tiếp từng node.</span>
            ) : (
              runResult!.nodeTraces.map((tr) => (
                <div key={tr.nodeId} className="wf-studio__trace-row">
                  <strong>
                    {tr.label} ({tr.status})
                    {tr.branchTaken ? ` · [${tr.branchTaken}]` : ''}
                  </strong>
                  <span className="wf-studio__mono">
                    {tr.model ? tr.model : NODE_KIND_LABELS[tr.kind]}
                    {tr.family ? ` [${tr.family}]` : ''}
                    {tr.modelSource ? ` · ${MODEL_SOURCE_LABELS[tr.modelSource] ?? tr.modelSource}` : ''}
                    {' · '}
                    {formatMicroUsd(tr.microUsd)} · {tr.sensitivity}
                    {tr.tainted ? ' · TAINTED' : ''}
                  </span>
                  {tr.receiptDigest && (
                    <span className="wf-studio__mono">Receipt: {tr.receiptDigest.slice(0, 14)}…</span>
                  )}
                  {tr.error && <span>Lỗi: {tr.error}</span>}
                </div>
              ))
            )}
          </div>
        </aside>
      </div>
    </section>
  );
}
