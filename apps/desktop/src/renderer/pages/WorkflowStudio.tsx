/**
 * WorkflowStudioPage — Phase 3a + 3b Visual Multi-Model Workflow Studio (@xyflow/react v12).
 *
 * Capabilities:
 *  - Phase 3a: Visualizer + 4 One-Person Company Templates + Saved Workflows selector, real-time
 *    streamed node status (`workflow:runProgress`) with strict runId/terminal ordering guards,
 *    per-node micro-USD cost + model/family/source trace, HumanApproval Approve/Deny (invoking
 *    main-process UnifiedActionGate native dialog — locked mandatory), and always-active Operator
 *    Kill Switch (aborting active LLM/Socrates/webhook calls without ever cancelling a stale run).
 *  - Phase 3b: Full drag-and-drop visual editor across the 7 typed safe node kinds, dual source
 *    handles (`true`/`false` on `condition_router`, `approved`/`rejected` on `human_approval`),
 *    React Flow Delete/Backspace sync (preserving `selected`/`measured`/`dragging` state),
 *    keyboard-accessible edge creation & removal, complete 7-node Inspector derived from
 *    `CANONICAL_AGENT_ROLE_IDS` & `DEFAULT_CONNECTOR_CAPABILITIES`, live-run editing lock,
 *    unsaved-edit switch guard, and schema-validated fail-closed JSON Import/Export.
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
  addEdge,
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
 * Pure helper: strict ordering & scope guard for streamed `workflow:runProgress` snapshots (G2 R2 P1-1 / P2-3).
 * Rejects snapshots for other workflows, mismatched runIds, or stale non-terminal events after terminal state.
 */
export function shouldAcceptRunProgress(
  current: WorkflowExecutionResult | null,
  activeWorkflowId: string,
  activeRunId: string | null,
  incoming: WorkflowExecutionResult | null | undefined,
): boolean {
  if (!incoming || typeof incoming.runId !== 'string' || !incoming.runId) return false;
  if (incoming.workflowId !== activeWorkflowId) return false;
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
 * Pure helper: merge updated workflow/trace state into existing React Flow nodes while preserving
 * `selected`, `measured`, `dragging`, and active drag position so Delete/Backspace & dragging never reset (G2 R2 P1-3).
 */
export function mergeStudioFlowNodes(
  prevNodes: readonly StudioRfNode[],
  wfNodes: readonly WorkflowNodeDefinition[],
  traceByNode: ReadonlyMap<string, WorkflowNodeTraceRecord>,
  selectedNodeId: string | null,
): StudioRfNode[] {
  const prevById = new Map<string, StudioRfNode>(prevNodes.map((n) => [n.id, n]));
  return wfNodes.map((wfNode) => {
    const prev = prevById.get(wfNode.id);
    return {
      ...(prev ?? {}),
      id: wfNode.id,
      type: 'studio' as const,
      position: prev?.dragging ? prev.position : wfNode.position,
      selected: prev ? Boolean(prev.selected) : selectedNodeId === wfNode.id,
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
): Edge[] {
  const prevById = new Map<string, Edge>(prevEdges.map((e) => [e.id, e]));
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

export function WorkflowStudioPage() {
  const [workflow, setWorkflow] = useState<WorkflowDefinition>(() => structuredClone(BUILT_IN_WORKFLOW_TEMPLATES[0]));
  const [savedWorkflows, setSavedWorkflows] = useState<SavedWorkflowListItem[]>([]);
  const [savedLoadError, setSavedLoadError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(BUILT_IN_WORKFLOW_TEMPLATES[0].nodes[0]?.id ?? null);
  const [runResult, setRunResult] = useState<WorkflowExecutionResult | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [dirtySinceSave, setDirtySinceSave] = useState(false);
  const [pendingSwitchTarget, setPendingSwitchTarget] = useState<{ def: WorkflowDefinition; label: string } | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [jsonModalText, setJsonModalText] = useState<string | null>(null);
  const [connectTargetId, setConnectTargetId] = useState('');
  const [connectBranch, setConnectBranch] = useState<WorkflowEdgeBranch>('default');

  const savedSeqRef = useRef(0);
  const editEpochRef = useRef(0);
  const activeWorkflowIdRef = useRef(workflow.id);
  activeWorkflowIdRef.current = workflow.id;
  const activeRunIdRef = useRef<string | null>(null);
  const runResultRef = useRef<WorkflowExecutionResult | null>(null);
  runResultRef.current = runResult;

  const hasLiveRun = isStudioLockedForLiveRun(isRunning, runResult?.status);

  const mutateWorkflow = useCallback((updater: (prev: WorkflowDefinition) => WorkflowDefinition) => {
    editEpochRef.current += 1;
    setWorkflow(updater);
    setDirtySinceSave(true);
    setPendingSwitchTarget(null);
  }, []);

  const refreshSavedWorkflows = useCallback(async () => {
    const api = window.electronAPI?.workflows;
    if (!api?.listSaved) return;
    const seq = ++savedSeqRef.current;
    try {
      const list = await api.listSaved();
      if (seq !== savedSeqRef.current) return;
      setSavedWorkflows(normalizeSavedWorkflowList(list));
      setSavedLoadError(null);
    } catch (err) {
      if (seq !== savedSeqRef.current) return;
      setSavedLoadError(err instanceof Error ? err.message : 'Không tải được danh sách workflow đã lưu');
    }
  }, []);

  useEffect(() => {
    void refreshSavedWorkflows();
  }, [refreshSavedWorkflows]);

  // Live streaming node status updates from main-process WorkflowEngine (strict workflowId + runId + terminal ordering!).
  useEffect(() => {
    const api = window.electronAPI?.workflows;
    if (!api?.onRunProgress) return;
    return api.onRunProgress((snapshot) => {
      if (
        !shouldAcceptRunProgress(
          runResultRef.current,
          activeWorkflowIdRef.current,
          activeRunIdRef.current,
          snapshot,
        )
      ) {
        return;
      }
      if (!activeRunIdRef.current) {
        activeRunIdRef.current = snapshot.runId;
      }
      setRunResult(snapshot);
    });
  }, []);

  const traceByNode = useMemo(() => {
    const map = new Map<string, WorkflowNodeTraceRecord>();
    for (const t of runResult?.nodeTraces ?? []) {
      map.set(t.nodeId, t);
    }
    return map;
  }, [runResult]);

  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<StudioRfNode>([]);
  const [rfEdges, setRfEdges, onEdgesChange] = useEdgesState<Edge>([]);

  useEffect(() => {
    const nodeKindById = new Map<string, WorkflowNodeKind>(workflow.nodes.map((n) => [n.id, n.kind]));
    setRfNodes((prevNodes) => mergeStudioFlowNodes(prevNodes, workflow.nodes, traceByNode, selectedNodeId));
    setRfEdges((prevEdges) => mergeStudioFlowEdges(prevEdges, workflow.edges, nodeKindById, traceByNode));
  }, [workflow, traceByNode, selectedNodeId, setRfNodes, setRfEdges]);

  const handleNodesChange = useCallback(
    (changes: NodeChange<StudioRfNode>[]) => {
      if (hasLiveRun && changes.some((ch) => ch.type === 'remove')) return;
      onNodesChange(changes);
      const removedIds = new Set<string>();
      for (const ch of changes) {
        if (ch.type === 'remove') removedIds.add(ch.id);
      }
      if (removedIds.size > 0) {
        mutateWorkflow((prev) => applyCanvasNodeRemovals(prev, removedIds));
        setSelectedNodeId((prev) => (prev && removedIds.has(prev) ? null : prev));
        setStatusMessage(`Đã xóa ${removedIds.size} node khỏi sơ đồ — lưu lại để cấp digest mới.`);
      }
    },
    [hasLiveRun, onNodesChange, mutateWorkflow],
  );

  const handleEdgesChange = useCallback(
    (changes: EdgeChange<Edge>[]) => {
      if (hasLiveRun && changes.some((ch) => ch.type === 'remove')) return;
      onEdgesChange(changes);
      const removedIds = new Set<string>();
      for (const ch of changes) {
        if (ch.type === 'remove') removedIds.add(ch.id);
      }
      if (removedIds.size > 0) {
        mutateWorkflow((prev) => applyCanvasEdgeRemovals(prev, removedIds));
        setStatusMessage(`Đã gỡ ${removedIds.size} kết nối — lưu lại để cấp digest mới.`);
      }
    },
    [hasLiveRun, onEdgesChange, mutateWorkflow],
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

  useEffect(() => {
    if (!selectedNode) {
      setConnectTargetId('');
      setConnectBranch('default');
      return;
    }
    setConnectTargetId(compatibleTargetNodes[0]?.id ?? '');
    setConnectBranch(
      selectedNode.kind === 'condition_router'
        ? 'true'
        : selectedNode.kind === 'human_approval'
          ? 'approved'
          : 'default',
    );
  }, [selectedNode, compatibleTargetNodes]);

  const commitLoadWorkflow = useCallback((def: WorkflowDefinition, label: string) => {
    editEpochRef.current += 1;
    activeRunIdRef.current = null;
    setWorkflow(structuredClone(def));
    setSelectedNodeId(def.nodes[0]?.id ?? null);
    setRunResult(null);
    setDirtySinceSave(false);
    setPendingSwitchTarget(null);
    setErrorMessage(null);
    setStatusMessage(label);
  }, []);

  const requestLoadWorkflow = useCallback(
    (def: WorkflowDefinition, label: string) => {
      if (hasLiveRun) {
        setErrorMessage('Không thể đổi workflow trong khi đang chạy hoặc đang chờ phê duyệt — hãy hoàn tất hoặc nhấn Kill Switch trước.');
        return;
      }
      if (dirtySinceSave) {
        setPendingSwitchTarget({ def, label });
        return;
      }
      commitLoadWorkflow(def, label);
    },
    [hasLiveRun, dirtySinceSave, commitLoadWorkflow],
  );

  const handleCloneAsCustom = useCallback(() => {
    if (hasLiveRun) return;
    const rawUuid =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
    const cloned: WorkflowDefinition = {
      ...structuredClone(workflow),
      id: `wf-custom-${rawUuid}`,
      name: `${workflow.name} (Bản sao)`,
      version: 1,
    };
    editEpochRef.current += 1;
    activeRunIdRef.current = null;
    setWorkflow(cloned);
    setSelectedNodeId(cloned.nodes[0]?.id ?? null);
    setRunResult(null);
    setDirtySinceSave(true);
    setPendingSwitchTarget(null);
    setErrorMessage(null);
    setStatusMessage(`Đã tạo bản sao tùy chỉnh "${cloned.id}" — nhấn Lưu đồ thị để lưu vào danh sách.`);
  }, [hasLiveRun, workflow]);

  const addNodeToCanvas = useCallback(
    (kind: WorkflowNodeKind) => {
      if (hasLiveRun) return;
      const nextNode = createDefaultNode(kind, workflow.nodes);
      mutateWorkflow((prev) => ({ ...prev, nodes: [...prev.nodes, nextNode] }));
      setSelectedNodeId(nextNode.id);
      setStatusMessage('Đã thêm node mới — lưu lại để cấp digest mới (mọi duyệt cũ sẽ tự vô hiệu).');
    },
    [hasLiveRun, workflow.nodes, mutateWorkflow],
  );

  const createEdgeBetweenNodes = useCallback(
    (sourceId: string, targetId: string, requestedHandle: string | null | undefined): boolean => {
      if (hasLiveRun) return false;
      if (!sourceId || !targetId || sourceId === targetId) return false;
      const src = workflow.nodes.find((n) => n.id === sourceId);
      const dst = workflow.nodes.find((n) => n.id === targetId);
      if (!src || !dst || !isPortConnectionCompatible(src.kind, dst.kind)) {
        setErrorMessage(`Không thể nối cổng ${src?.kind ?? '?'} → ${dst?.kind ?? '?'} (sai kiểu cổng).`);
        return false;
      }
      const sourceHandle = resolveSourceHandleForConnection(src.kind, requestedHandle);
      const duplicate = workflow.edges.some(
        (e) =>
          e.source === src.id &&
          e.target === dst.id &&
          resolveEdgeSourceHandle(e, src.kind) === sourceHandle,
      );
      if (duplicate) {
        setErrorMessage(`Kết nối ${src.id} (${sourceHandle}) → ${dst.id} đã tồn tại.`);
        return false;
      }
      const existingEdgeIds = new Set(workflow.edges.map((e) => e.id));
      let edgeSeq = workflow.edges.length + 1;
      let newEdgeId = `edge-${src.id}-${dst.id}-${sourceHandle}-${edgeSeq}`;
      while (existingEdgeIds.has(newEdgeId)) {
        edgeSeq += 1;
        newEdgeId = `edge-${src.id}-${dst.id}-${sourceHandle}-${edgeSeq}`;
      }
      const candidate: WorkflowDefinition = {
        ...workflow,
        edges: [...workflow.edges, { id: newEdgeId, source: src.id, target: dst.id, sourceHandle }],
      };
      // Structural DAG cycle check (never relies on localized error strings — G2 R2 P2-6).
      if (hasWorkflowCycle(candidate)) {
        setErrorMessage('Bị chặn: không cho phép tạo vòng lặp (DAG bắt buộc).');
        return false;
      }
      setErrorMessage(null);
      mutateWorkflow(() => candidate);
      setRfEdges((eds) =>
        addEdge(
          {
            source: src.id,
            target: dst.id,
            id: newEdgeId,
            sourceHandle,
            targetHandle: 'input',
            label: sourceHandle !== 'default' ? sourceHandle : undefined,
          },
          eds,
        ),
      );
      setStatusMessage(`Đã nối ${src.id}${sourceHandle !== 'default' ? `[${sourceHandle}]` : ''} → ${dst.id}.`);
      return true;
    },
    [hasLiveRun, workflow, mutateWorkflow, setRfEdges],
  );

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (!connection.source || !connection.target) return;
      createEdgeBetweenNodes(connection.source, connection.target, connection.sourceHandle);
    },
    [createEdgeBetweenNodes],
  );

  const handleNodeDragStop: OnNodeDrag<StudioRfNode> = useCallback(
    (_evt, primaryNode, draggedNodes) => {
      if (hasLiveRun) return;
      const moved = draggedNodes && draggedNodes.length > 0 ? draggedNodes : [primaryNode];
      const movedPositions = new Map(moved.map((n) => [n.id, n.position]));
      mutateWorkflow((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => {
          const pos = movedPositions.get(n.id);
          return pos ? { ...n, position: pos } : n;
        }),
      }));
    },
    [hasLiveRun, mutateWorkflow],
  );

  const updateSelectedNode = useCallback(
    (updater: (node: WorkflowNodeDefinition) => WorkflowNodeDefinition) => {
      if (!selectedNodeId || hasLiveRun) return;
      mutateWorkflow((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === selectedNodeId ? updater(n) : n)),
      }));
    },
    [selectedNodeId, hasLiveRun, mutateWorkflow],
  );

  const removeSelectedNode = useCallback(() => {
    if (!selectedNodeId || hasLiveRun) return;
    const removedId = selectedNodeId;
    mutateWorkflow((prev) => applyCanvasNodeRemovals(prev, new Set([removedId])));
    setSelectedNodeId(null);
    setStatusMessage(`Đã xóa node "${removedId}" — lưu lại để cấp digest mới.`);
  }, [selectedNodeId, hasLiveRun, mutateWorkflow]);

  const removeEdgeById = useCallback(
    (edgeId: string) => {
      if (hasLiveRun) return;
      mutateWorkflow((prev) => applyCanvasEdgeRemovals(prev, new Set([edgeId])));
      setStatusMessage('Đã gỡ kết nối — lưu lại để cấp digest mới.');
    },
    [hasLiveRun, mutateWorkflow],
  );

  const handleSaveWorkflow = useCallback(async () => {
    if (hasLiveRun) {
      setErrorMessage('Không thể lưu thay đổi đồ thị khi lượt chạy đang hoạt động.');
      return false;
    }
    if (!validation.ok) {
      setErrorMessage(validation.errors.join(' | '));
      return false;
    }
    setErrorMessage(null);
    const api = window.electronAPI?.workflows;
    if (!api) {
      setDirtySinceSave(false);
      setStatusMessage('Đã kiểm tra hợp lệ ở chế độ xem trước (không có IPC Electron).');
      return true;
    }
    const epochAtStart = editEpochRef.current;
    setBusy(true);
    try {
      const res = await api.save(workflow);
      if (!res.ok) {
        setErrorMessage((res.errors ?? ['Lưu workflow thất bại']).join(' | '));
        return false;
      }
      // G2 R2 P2-1: Never overwrite newer edits made while save IPC was in flight!
      if (editEpochRef.current === epochAtStart) {
        if (res.saved?.definition) setWorkflow(res.saved.definition);
        setDirtySinceSave(false);
      }
      const strippedNote =
        res.strippedHostToolsCount && res.strippedHostToolsCount > 0
          ? `, tự tắt hostTools trên ${res.strippedHostToolsCount} bước`
          : '';
      setStatusMessage(
        `Đã lưu v${res.saved?.version ?? workflow.version} (digest ${res.saved?.graphDigest?.slice(0, 12) ?? ''}…${res.revokedGrantsCount ? `, đã thu hồi ${res.revokedGrantsCount} quyền duyệt cũ` : ''}${strippedNote}).`,
      );
      void refreshSavedWorkflows();
      return true;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Lỗi IPC khi lưu workflow');
      return false;
    } finally {
      setBusy(false);
    }
  }, [hasLiveRun, validation, workflow, refreshSavedWorkflows]);

  const handleRunWorkflow = useCallback(async () => {
    if (hasLiveRun) return;
    if (!validation.ok) {
      setErrorMessage(validation.errors.join(' | '));
      return;
    }
    const api = window.electronAPI?.workflows;
    if (!api) {
      setErrorMessage('Chạy thực thi yêu cầu môi trường ứng dụng desktop Electron.');
      return;
    }
    if (dirtySinceSave) {
      const saved = await handleSaveWorkflow();
      if (!saved) return;
    }
    const startedWorkflowId = workflow.id;
    // G2 R2 P1-1: Clear previous runResult & activeRunId BEFORE launching new run so Kill Switch NEVER cancels an old run!
    activeRunIdRef.current = null;
    setRunResult(null);
    setBusy(true);
    setIsRunning(true);
    setErrorMessage(null);
    setStatusMessage('Đang khởi chạy workflow — nút Kill Switch sẽ kích hoạt ngay khi nhận runId.');
    try {
      const res = await api.run({ workflowId: startedWorkflowId, triggerPayload: { source: 'workflow-studio-ui' } });
      if (activeWorkflowIdRef.current !== startedWorkflowId) return;
      if (!res.ok || !res.result) {
        setStatusMessage(null);
        setErrorMessage(res.error ?? 'Thực thi workflow thất bại');
        return;
      }
      activeRunIdRef.current = res.result.runId;
      setRunResult(res.result);
      setStatusMessage(
        res.result.status === 'awaiting_approval'
          ? 'Workflow đang tạm dừng tại cổng Human Approval — nhấn Duyệt để mở hộp thoại xác nhận gốc.'
          : `Kết thúc run ${res.result.runId} (${res.result.status}).`,
      );
    } catch (err) {
      setStatusMessage(null);
      setErrorMessage(err instanceof Error ? err.message : 'Lỗi IPC khi chạy workflow');
    } finally {
      setIsRunning(false);
      setBusy(false);
    }
  }, [hasLiveRun, validation, dirtySinceSave, handleSaveWorkflow, workflow.id]);

  const handleResolveApproval = useCallback(
    async (approved: boolean) => {
      if (!runResult?.pendingApproval) return;
      const api = window.electronAPI?.workflows;
      if (!api) return;
      const targetRunId = runResult.runId;
      activeRunIdRef.current = targetRunId;
      setBusy(true);
      setIsRunning(approved);
      setErrorMessage(null);
      try {
        const res = await api.resolveApproval({
          runId: targetRunId,
          nodeId: runResult.pendingApproval.nodeId,
          expectedGraphDigest: runResult.pendingApproval.graphDigest,
          expectedArtifactDigest: runResult.pendingApproval.artifactDigest,
          approved,
        });
        if (!res.ok || !res.result) {
          setStatusMessage(null);
          setErrorMessage(res.error ?? 'Xử lý duyệt thất bại');
          return;
        }
        setRunResult(res.result);
        setStatusMessage(`Đã ${approved ? 'phê duyệt' : 'từ chối'} — trạng thái mới: ${res.result.status}.`);
      } catch (err) {
        setStatusMessage(null);
        setErrorMessage(err instanceof Error ? err.message : 'Lỗi IPC khi xử lý phê duyệt');
      } finally {
        setIsRunning(false);
        setBusy(false);
      }
    },
    [runResult],
  );

  const handleCancelRun = useCallback(async () => {
    const targetRunId = activeRunIdRef.current ?? runResult?.runId;
    if (!targetRunId) return;
    const api = window.electronAPI?.workflows;
    if (!api) return;
    setCancelling(true);
    setErrorMessage(null);
    try {
      const res = await api.cancelRun(targetRunId, 'founder_kill_switch');
      if (!res.ok) {
        setErrorMessage(res.error ?? 'Không thể kích hoạt Kill Switch');
        return;
      }
      if (res.result) {
        setRunResult(res.result);
      }
      setStatusMessage('Đã kích hoạt Kill Switch dừng khẩn cấp workflow và gửi tín hiệu hủy tác vụ đang chạy.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Lỗi IPC khi kích hoạt Kill Switch');
    } finally {
      setCancelling(false);
    }
  }, [runResult]);

  const handleOpenExport = useCallback(() => {
    if (hasLiveRun) return;
    try {
      setJsonModalText(serializeWorkflowJson(workflow));
      setErrorMessage(null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  }, [hasLiveRun, workflow]);

  const handleImportJson = useCallback(async () => {
    if (jsonModalText === null || hasLiveRun) return;
    const parsed = parseAndValidateWorkflowJson(jsonModalText);
    if (!parsed.ok) {
      setErrorMessage(parsed.errors.join(' | '));
      return;
    }
    const api = window.electronAPI?.workflows;
    if (api?.importJson) {
      const epochAtStart = editEpochRef.current;
      setBusy(true);
      setErrorMessage(null);
      try {
        const res = await api.importJson(jsonModalText);
        if (!res.ok || !res.saved?.definition) {
          setErrorMessage((res.errors ?? ['Nhập JSON thất bại ở main process']).join(' | '));
          return;
        }
        if (editEpochRef.current === epochAtStart) {
          activeRunIdRef.current = null;
          setWorkflow(res.saved.definition);
          setSelectedNodeId(res.saved.definition.nodes[0]?.id ?? null);
          setRunResult(null);
          setDirtySinceSave(false);
          setPendingSwitchTarget(null);
          setJsonModalText(null);
        }
        const stripped = res.strippedHostToolsCount ?? parsed.strippedHostToolsCount;
        setStatusMessage(
          `Đã nhập & lưu "${res.saved.definition.name}" v${res.saved.version}${stripped > 0 ? ` (đã tự động tắt hostToolsEnabled trên ${stripped} bước Agent để bảo vệ an toàn)` : ''}.`,
        );
        void refreshSavedWorkflows();
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Lỗi IPC khi nhập JSON workflow');
      } finally {
        setBusy(false);
      }
      return;
    }
    editEpochRef.current += 1;
    activeRunIdRef.current = null;
    setWorkflow(parsed.workflow);
    setSelectedNodeId(parsed.workflow.nodes[0]?.id ?? null);
    setRunResult(null);
    setDirtySinceSave(true);
    setPendingSwitchTarget(null);
    setJsonModalText(null);
    setErrorMessage(null);
    setStatusMessage(
      `Đã nhập hợp lệ "${parsed.workflow.name}"${parsed.strippedHostToolsCount > 0 ? ` (đã tự động tắt hostToolsEnabled trên ${parsed.strippedHostToolsCount} bước Agent)` : ''}.`,
    );
  }, [jsonModalText, hasLiveRun, refreshSavedWorkflows]);

  const liveRunId = activeRunIdRef.current ?? runResult?.runId ?? null;
  const canShowKillSwitch = hasLiveRun;

  return (
    <section className="wf-studio" aria-label="Workflow Studio">
      <header className="wf-studio__header">
        <div className="wf-studio__title-group">
          <span className="wf-studio__eyebrow">Phase 3a/3b · Executable Multi-Model Harness</span>
          <h1 className="wf-studio__title">
            <span className="wf-studio__sr-only">Workflow Studio: {workflow.name || workflow.id}</span>
            <input
              type="text"
              className="wf-studio__title-input"
              aria-label="Tên workflow"
              value={workflow.name}
              maxLength={120}
              disabled={hasLiveRun}
              onChange={(e) => mutateWorkflow((prev) => ({ ...prev, name: e.target.value }))}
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
              onChange={(e) => mutateWorkflow((prev) => ({ ...prev, department: e.target.value }))}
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
          <button type="button" className="wf-studio__btn" onClick={handleCloneAsCustom} disabled={busy || hasLiveRun}>
            Nhân bản
          </button>
          <button type="button" className="wf-studio__btn" onClick={handleOpenExport} disabled={busy || hasLiveRun}>
            JSON Import / Export
          </button>
          <button
            type="button"
            className="wf-studio__btn"
            onClick={() => void handleSaveWorkflow()}
            disabled={busy || hasLiveRun}
          >
            Lưu đồ thị
          </button>
          <button
            type="button"
            className="wf-studio__btn wf-studio__btn--primary"
            onClick={() => void handleRunWorkflow()}
            disabled={busy || hasLiveRun || !validation.ok}
          >
            {isRunning ? 'Đang chạy…' : 'Chạy Workflow'}
          </button>
          {canShowKillSwitch && (
            <button
              type="button"
              className="wf-studio__btn wf-studio__btn--danger"
              onClick={() => void handleCancelRun()}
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

      {pendingSwitchTarget && (
        <div className="wf-studio__banner wf-studio__banner--warn" role="alert">
          <span>Đồ thị hiện tại có thay đổi chưa lưu. Bạn có chắc muốn bỏ thay đổi để mở “{pendingSwitchTarget.def.name}”?</span>
          <div className="wf-studio__actions">
            <button
              type="button"
              className="wf-studio__btn wf-studio__btn--danger"
              onClick={() => commitLoadWorkflow(pendingSwitchTarget.def, pendingSwitchTarget.label)}
            >
              Bỏ thay đổi &amp; Mở
            </button>
            <button
              type="button"
              className="wf-studio__btn"
              onClick={() => setPendingSwitchTarget(null)}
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
              onClick={() => void handleResolveApproval(true)}
              disabled={busy}
            >
              Mở xác nhận gốc &amp; Duyệt
            </button>
            <button
              type="button"
              className="wf-studio__btn wf-studio__btn--danger"
              onClick={() => void handleResolveApproval(false)}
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
            onChange={(e) => setJsonModalText(e.target.value)}
            aria-label="Nội dung JSON Workflow"
          />
          <div className="wf-studio__actions">
            <button
              type="button"
              className="wf-studio__btn wf-studio__btn--primary"
              onClick={() => void handleImportJson()}
              disabled={busy || hasLiveRun}
            >
              Áp dụng JSON đã kiểm duyệt
            </button>
            <button type="button" className="wf-studio__btn" onClick={() => setJsonModalText(null)} disabled={busy}>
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
              onClick={() => void refreshSavedWorkflows()}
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
                    requestLoadWorkflow(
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
                onClick={() => requestLoadWorkflow(tpl, `Đã nạp mẫu "${tpl.name}".`)}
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
                onClick={() => addNodeToCanvas(kind)}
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
            onNodeClick={(_e, node) => setSelectedNodeId(node.id)}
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
                      <span>Host Tools bị khóa tắt ở main process cho mọi workflow lưu từ UI</span>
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
                      onClick={() => createEdgeBetweenNodes(selectedNode.id, connectTargetId, connectBranch)}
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
                            aria-label={`Gỡ kết nối ${edge.source} tới ${edge.target}`}
                            disabled={hasLiveRun}
                            onClick={() => removeEdgeById(edge.id)}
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
                onClick={removeSelectedNode}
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
