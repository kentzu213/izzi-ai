/**
 * WorkflowStudioPage — Phase 3a + 3b Visual Multi-Model Workflow Studio (@xyflow/react v12).
 *
 * Capabilities:
 *  - Phase 3a: Visualizer + 4 One-Person Company Templates + Saved Workflows selector, real-time
 *    streamed node status (`workflow:runProgress`), per-node micro-USD cost + model/family/source
 *    trace, HumanApproval Approve/Deny (invoking main-process UnifiedActionGate native dialog),
 *    and always-active Operator Kill Switch (aborting active LLM/Socrates/webhook calls).
 *  - Phase 3b: Full drag-and-drop visual editor across the 7 typed safe node kinds, dual source
 *    handles (`true`/`false` on `condition_router`, `approved`/`rejected` on `human_approval`),
 *    React Flow Delete/Backspace sync back to workflow state, complete 7-node Inspector derived
 *    from `CANONICAL_AGENT_ROLE_IDS` & `DEFAULT_CONNECTOR_CAPABILITIES`, automatic approval-
 *    invalidation warning on any edit, and schema-validated fail-closed JSON Import/Export.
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

interface SavedWorkflowListItem {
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

/** Pure helper: determine valid outgoing branch handle for a new canvas connection. */
export function resolveSourceHandleForConnection(
  sourceKind: WorkflowNodeKind,
  requestedHandle: string | null | undefined,
): WorkflowEdgeBranch {
  if (sourceKind === 'condition_router') {
    return requestedHandle === 'false' ? 'false' : 'true';
  }
  if (sourceKind === 'human_approval') {
    return requestedHandle === 'rejected' ? 'rejected' : 'approved';
  }
  return 'default';
}

/** Pure helper: preserve explicit edge `sourceHandle` when rendering onto React Flow canvas. */
export function resolveEdgeSourceHandle(
  edge: Pick<WorkflowEdgeDefinition, 'sourceHandle'>,
  sourceKind: WorkflowNodeKind | undefined,
): WorkflowEdgeBranch {
  if (sourceKind === 'condition_router') {
    return edge.sourceHandle === 'false' ? 'false' : 'true';
  }
  if (sourceKind === 'human_approval') {
    return edge.sourceHandle === 'rejected' ? 'rejected' : 'approved';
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

interface StudioNodeData extends Record<string, unknown> {
  wfNode: WorkflowNodeDefinition;
  trace?: WorkflowNodeTraceRecord;
  selectedNodeId: string | null;
}

type StudioRfNode = Node<StudioNodeData, 'studio'>;

function formatMicroUsd(microUsd: number): string {
  return `$${(microUsd / 1_000_000).toFixed(4)}`;
}

function StudioFlowNode({ data }: NodeProps<StudioRfNode>) {
  const wfNode = data.wfNode;
  const trace = data.trace;
  const isSelected = data.selectedNodeId === wfNode.id;
  const status = trace?.status ?? 'pending';
  const traceModelLabel = trace?.model
    ? `${trace.model}${trace.family ? ` (${trace.family})` : ''}`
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
        <Handle type="target" position={Position.Left} id="input" />
      )}
      <div className="wf-node__top">
        <span className="wf-node__kind">{NODE_KIND_LABELS[wfNode.kind]}</span>
        <span className="wf-node__status">{status}</span>
      </div>
      <div className="wf-node__label">{wfNode.label}</div>

      {wfNode.kind === 'condition_router' && (
        <div className="wf-node__branches" aria-hidden="true">
          <span className="wf-node__branch-tag--positive">true →</span>
          <span className="wf-node__branch-tag--negative">false →</span>
        </div>
      )}
      {wfNode.kind === 'human_approval' && (
        <div className="wf-node__branches" aria-hidden="true">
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
            className="wf-handle--top wf-handle--positive"
          />
          <Handle
            type="source"
            position={Position.Right}
            id="false"
            className="wf-handle--bottom wf-handle--negative"
          />
        </>
      ) : wfNode.kind === 'human_approval' ? (
        <>
          <Handle
            type="source"
            position={Position.Right}
            id="approved"
            className="wf-handle--top wf-handle--positive"
          />
          <Handle
            type="source"
            position={Position.Right}
            id="rejected"
            className="wf-handle--bottom wf-handle--negative"
          />
        </>
      ) : (
        <Handle type="source" position={Position.Right} id="default" />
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
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [jsonModalText, setJsonModalText] = useState<string | null>(null);

  const savedSeqRef = useRef(0);
  const activeWorkflowIdRef = useRef(workflow.id);
  activeWorkflowIdRef.current = workflow.id;

  const refreshSavedWorkflows = useCallback(async () => {
    const api = window.electronAPI?.workflows;
    if (!api?.listSaved) return;
    const seq = ++savedSeqRef.current;
    try {
      const list = await api.listSaved();
      if (seq !== savedSeqRef.current) return;
      setSavedWorkflows(Array.isArray(list) ? list : []);
      setSavedLoadError(null);
    } catch (err) {
      if (seq !== savedSeqRef.current) return;
      setSavedLoadError(err instanceof Error ? err.message : 'Không tải được danh sách workflow đã lưu');
    }
  }, []);

  useEffect(() => {
    void refreshSavedWorkflows();
  }, [refreshSavedWorkflows]);

  // Live streaming node status updates from main-process WorkflowEngine (enables active Kill Switch mid-run!).
  useEffect(() => {
    const api = window.electronAPI?.workflows;
    if (!api?.onRunProgress) return;
    return api.onRunProgress((snapshot) => {
      if (!snapshot || typeof snapshot.runId !== 'string') return;
      if (snapshot.workflowId !== activeWorkflowIdRef.current) return;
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
    setRfNodes(
      workflow.nodes.map((wfNode) => ({
        id: wfNode.id,
        type: 'studio',
        position: wfNode.position,
        data: {
          wfNode,
          trace: traceByNode.get(wfNode.id),
          selectedNodeId,
        },
      })),
    );
    setRfEdges(
      workflow.edges.map((e) => {
        const resolvedHandle = resolveEdgeSourceHandle(e, nodeKindById.get(e.source));
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          sourceHandle: resolvedHandle,
          targetHandle: 'input',
          label: resolvedHandle !== 'default' ? resolvedHandle : undefined,
          animated: traceByNode.get(e.target)?.status === 'running',
        };
      }),
    );
  }, [workflow, traceByNode, selectedNodeId, setRfNodes, setRfEdges]);

  const handleNodesChange = useCallback(
    (changes: NodeChange<StudioRfNode>[]) => {
      onNodesChange(changes);
      const removedIds = new Set<string>();
      for (const ch of changes) {
        if (ch.type === 'remove') removedIds.add(ch.id);
      }
      if (removedIds.size > 0) {
        setWorkflow((prev) => applyCanvasNodeRemovals(prev, removedIds));
        setSelectedNodeId((prev) => (prev && removedIds.has(prev) ? null : prev));
        setDirtySinceSave(true);
        setStatusMessage(`Đã xóa ${removedIds.size} node khỏi sơ đồ — lưu lại để cấp digest mới.`);
      }
    },
    [onNodesChange],
  );

  const handleEdgesChange = useCallback(
    (changes: EdgeChange<Edge>[]) => {
      onEdgesChange(changes);
      const removedIds = new Set<string>();
      for (const ch of changes) {
        if (ch.type === 'remove') removedIds.add(ch.id);
      }
      if (removedIds.size > 0) {
        setWorkflow((prev) => applyCanvasEdgeRemovals(prev, removedIds));
        setDirtySinceSave(true);
        setStatusMessage(`Đã gỡ ${removedIds.size} kết nối — lưu lại để cấp digest mới.`);
      }
    },
    [onEdgesChange],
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

  const loadWorkflowDefinition = useCallback((def: WorkflowDefinition, label: string) => {
    setWorkflow(structuredClone(def));
    setSelectedNodeId(def.nodes[0]?.id ?? null);
    setRunResult(null);
    setDirtySinceSave(false);
    setErrorMessage(null);
    setStatusMessage(label);
  }, []);

  const handleCloneAsCustom = useCallback(() => {
    const suffix = Date.now().toString(36).slice(-5);
    const cloned: WorkflowDefinition = {
      ...structuredClone(workflow),
      id: `wf-custom-${suffix}`,
      name: `${workflow.name} (Bản sao)`,
      version: 1,
    };
    setWorkflow(cloned);
    setSelectedNodeId(cloned.nodes[0]?.id ?? null);
    setRunResult(null);
    setDirtySinceSave(true);
    setErrorMessage(null);
    setStatusMessage(`Đã tạo bản sao tùy chỉnh "${cloned.id}" — nhấn Lưu đồ thị để lưu vào danh sách.`);
  }, [workflow]);

  const addNodeToCanvas = useCallback((kind: WorkflowNodeKind) => {
    setWorkflow((prev) => {
      const nextNode = createDefaultNode(kind, prev.nodes);
      setSelectedNodeId(nextNode.id);
      return { ...prev, nodes: [...prev.nodes, nextNode] };
    });
    setDirtySinceSave(true);
    setStatusMessage('Đã thêm node mới — lưu lại để cấp digest mới (mọi duyệt cũ sẽ tự vô hiệu).');
  }, []);

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (!connection.source || !connection.target || connection.source === connection.target) return;
      const src = workflow.nodes.find((n) => n.id === connection.source);
      const dst = workflow.nodes.find((n) => n.id === connection.target);
      if (!src || !dst || !isPortConnectionCompatible(src.kind, dst.kind)) {
        setErrorMessage(
          `Không thể nối cổng ${src?.kind ?? '?'} → ${dst?.kind ?? '?'} (sai kiểu cổng).`,
        );
        return;
      }
      const sourceHandle = resolveSourceHandleForConnection(src.kind, connection.sourceHandle);
      const duplicate = workflow.edges.some(
        (e) =>
          e.source === src.id &&
          e.target === dst.id &&
          resolveEdgeSourceHandle(e, src.kind) === sourceHandle,
      );
      if (duplicate) {
        setErrorMessage(`Kết nối ${src.id} (${sourceHandle}) → ${dst.id} đã tồn tại.`);
        return;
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
        edges: [
          ...workflow.edges,
          { id: newEdgeId, source: src.id, target: dst.id, sourceHandle },
        ],
      };
      const check = validateWorkflowDefinition(candidate);
      const cycleErr = check.errors.find((e) => e.includes('cycle'));
      if (cycleErr) {
        setErrorMessage('Bị chặn: không cho phép tạo vòng lặp (DAG bắt buộc).');
        return;
      }
      setErrorMessage(null);
      setWorkflow(candidate);
      setRfEdges((eds) =>
        addEdge(
          {
            ...connection,
            id: newEdgeId,
            sourceHandle,
            targetHandle: 'input',
            label: sourceHandle !== 'default' ? sourceHandle : undefined,
          },
          eds,
        ),
      );
      setDirtySinceSave(true);
    },
    [workflow, setRfEdges],
  );

  const handleNodeDragStop: OnNodeDrag<StudioRfNode> = useCallback((_evt, node) => {
    setWorkflow((prev) => ({
      ...prev,
      nodes: prev.nodes.map((n) => (n.id === node.id ? { ...n, position: node.position } : n)),
    }));
  }, []);

  const updateSelectedNode = useCallback(
    (updater: (node: WorkflowNodeDefinition) => WorkflowNodeDefinition) => {
      if (!selectedNodeId) return;
      setWorkflow((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === selectedNodeId ? updater(n) : n)),
      }));
      setDirtySinceSave(true);
    },
    [selectedNodeId],
  );

  const removeSelectedNode = useCallback(() => {
    if (!selectedNodeId) return;
    setWorkflow((prev) => applyCanvasNodeRemovals(prev, new Set([selectedNodeId])));
    setSelectedNodeId(null);
    setDirtySinceSave(true);
  }, [selectedNodeId]);

  const removeEdgeById = useCallback((edgeId: string) => {
    setWorkflow((prev) => applyCanvasEdgeRemovals(prev, new Set([edgeId])));
    setDirtySinceSave(true);
  }, []);

  const handleSaveWorkflow = useCallback(async () => {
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
    setBusy(true);
    try {
      const res = await api.save(workflow);
      if (!res.ok) {
        setErrorMessage((res.errors ?? ['Lưu workflow thất bại']).join(' | '));
        return false;
      }
      if (res.saved?.definition) setWorkflow(res.saved.definition);
      setDirtySinceSave(false);
      setStatusMessage(
        `Đã lưu v${res.saved?.version ?? workflow.version} (digest ${res.saved?.graphDigest?.slice(0, 12) ?? ''}…${res.revokedGrantsCount ? `, đã thu hồi ${res.revokedGrantsCount} quyền duyệt cũ` : ''}).`,
      );
      void refreshSavedWorkflows();
      return true;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Lỗi IPC khi lưu workflow');
      return false;
    } finally {
      setBusy(false);
    }
  }, [validation, workflow, refreshSavedWorkflows]);

  const handleRunWorkflow = useCallback(async () => {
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
    setBusy(true);
    setIsRunning(true);
    setErrorMessage(null);
    setStatusMessage('Đang thực thi workflow — có thể nhấn Kill Switch bất cứ lúc nào để dừng ngay.');
    try {
      const res = await api.run({ workflowId: workflow.id, triggerPayload: { source: 'workflow-studio-ui' } });
      if (!res.ok || !res.result) {
        setErrorMessage(res.error ?? 'Thực thi workflow thất bại');
        return;
      }
      setRunResult(res.result);
      setStatusMessage(
        res.result.status === 'awaiting_approval'
          ? 'Workflow đang tạm dừng tại cổng Human Approval — nhấn Duyệt để mở hộp thoại xác nhận gốc.'
          : `Kết thúc run ${res.result.runId} (${res.result.status}).`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Lỗi IPC khi chạy workflow');
    } finally {
      setIsRunning(false);
      setBusy(false);
    }
  }, [validation, dirtySinceSave, handleSaveWorkflow, workflow.id]);

  const handleResolveApproval = useCallback(
    async (approved: boolean) => {
      if (!runResult?.pendingApproval) return;
      const api = window.electronAPI?.workflows;
      if (!api) return;
      setBusy(true);
      setIsRunning(approved);
      setErrorMessage(null);
      try {
        const res = await api.resolveApproval({
          runId: runResult.runId,
          nodeId: runResult.pendingApproval.nodeId,
          expectedGraphDigest: runResult.pendingApproval.graphDigest,
          expectedArtifactDigest: runResult.pendingApproval.artifactDigest,
          approved,
        });
        if (!res.ok || !res.result) {
          setErrorMessage(res.error ?? 'Xử lý duyệt thất bại');
          return;
        }
        setRunResult(res.result);
        setStatusMessage(`Đã ${approved ? 'phê duyệt' : 'từ chối'} — trạng thái mới: ${res.result.status}.`);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Lỗi IPC khi xử lý phê duyệt');
      } finally {
        setIsRunning(false);
        setBusy(false);
      }
    },
    [runResult],
  );

  const handleCancelRun = useCallback(async () => {
    if (!runResult?.runId) return;
    const api = window.electronAPI?.workflows;
    if (!api) return;
    setCancelling(true);
    setErrorMessage(null);
    try {
      const res = await api.cancelRun(runResult.runId, 'founder_kill_switch');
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
    try {
      setJsonModalText(serializeWorkflowJson(workflow));
      setErrorMessage(null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  }, [workflow]);

  const handleImportJson = useCallback(async () => {
    if (jsonModalText === null) return;
    const parsed = parseAndValidateWorkflowJson(jsonModalText);
    if (!parsed.ok) {
      setErrorMessage(parsed.errors.join(' | '));
      return;
    }
    const api = window.electronAPI?.workflows;
    if (api?.importJson) {
      setBusy(true);
      setErrorMessage(null);
      try {
        const res = await api.importJson(jsonModalText);
        if (!res.ok || !res.saved?.definition) {
          setErrorMessage((res.errors ?? ['Nhập JSON thất bại ở main process']).join(' | '));
          return;
        }
        setWorkflow(res.saved.definition);
        setSelectedNodeId(res.saved.definition.nodes[0]?.id ?? null);
        setRunResult(null);
        setDirtySinceSave(false);
        setJsonModalText(null);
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
    setWorkflow(parsed.workflow);
    setSelectedNodeId(parsed.workflow.nodes[0]?.id ?? null);
    setRunResult(null);
    setDirtySinceSave(true);
    setJsonModalText(null);
    setErrorMessage(null);
    setStatusMessage(
      `Đã nhập hợp lệ "${parsed.workflow.name}"${parsed.strippedHostToolsCount > 0 ? ` (đã tự động tắt hostToolsEnabled trên ${parsed.strippedHostToolsCount} bước Agent)` : ''}.`,
    );
  }, [jsonModalText, refreshSavedWorkflows]);

  const canShowKillSwitch = Boolean(
    runResult?.runId &&
      (isRunning || runResult.status === 'running' || runResult.status === 'awaiting_approval'),
  );

  return (
    <section className="wf-studio" aria-label="Workflow Studio">
      <header className="wf-studio__header">
        <div className="wf-studio__title-group">
          <span className="wf-studio__eyebrow">Phase 3a/3b · Executable Multi-Model Harness</span>
          <h1 className="wf-studio__title">
            <input
              type="text"
              className="wf-studio__title-input"
              aria-label="Tên workflow"
              value={workflow.name}
              maxLength={120}
              onChange={(e) => {
                setWorkflow((prev) => ({ ...prev, name: e.target.value }));
                setDirtySinceSave(true);
              }}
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
              onChange={(e) => {
                setWorkflow((prev) => ({ ...prev, department: e.target.value }));
                setDirtySinceSave(true);
              }}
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
          <button type="button" className="wf-studio__btn" onClick={handleCloneAsCustom} disabled={busy}>
            Nhân bản
          </button>
          <button type="button" className="wf-studio__btn" onClick={handleOpenExport} disabled={busy}>
            JSON Import / Export
          </button>
          <button type="button" className="wf-studio__btn" onClick={() => void handleSaveWorkflow()} disabled={busy}>
            Lưu đồ thị
          </button>
          <button
            type="button"
            className="wf-studio__btn wf-studio__btn--primary"
            onClick={() => void handleRunWorkflow()}
            disabled={busy || !validation.ok}
          >
            {isRunning ? 'Đang chạy…' : 'Chạy Workflow'}
          </button>
          {canShowKillSwitch && (
            <button
              type="button"
              className="wf-studio__btn wf-studio__btn--danger"
              onClick={() => void handleCancelRun()}
              disabled={cancelling}
            >
              {cancelling ? 'Đang dừng…' : 'Kill Switch'}
            </button>
          )}
        </div>
      </header>

      {dirtySinceSave && (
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
              Mở xác nhận gốc & Duyệt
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
              disabled={busy}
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
                  className={`wf-studio__template-card ${workflow.id === item.id ? 'wf-studio__template-card--active' : ''}`}
                  onClick={() =>
                    loadWorkflowDefinition(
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
                className={`wf-studio__template-card ${workflow.id === tpl.id ? 'wf-studio__template-card--active' : ''}`}
                onClick={() => loadWorkflowDefinition(tpl, `Đã nạp mẫu "${tpl.name}".`)}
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
            deleteKeyCode={['Backspace', 'Delete']}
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
                          onChange={(e) => {
                            const val = Math.min(20, Math.max(1, Number.parseInt(e.target.value, 10) || 1));
                            updateSelectedNode((n) => ({
                              ...n,
                              config: { ...(n.config as MyGraphRecallNodeConfig), limit: val },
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
                const roleAllowsHostTools = canRoleEnableHostTools(cfg.roleId);
                return (
                  <>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-agent-role">Vai trò chuẩn (AgentRoleRegistry)</label>
                      <select
                        id="wf-agent-role"
                        className="wf-studio__select"
                        value={cfg.roleId}
                        onChange={(e) => {
                          const nextRole = e.target.value;
                          const allows = canRoleEnableHostTools(nextRole);
                          updateSelectedNode((n) => ({
                            ...n,
                            config: {
                              ...(n.config as AgentStepNodeConfig),
                              roleId: nextRole,
                              hostToolsEnabled: allows ? (n.config as AgentStepNodeConfig).hostToolsEnabled : false,
                            },
                          }));
                        }}
                      >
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
                        checked={cfg.hostToolsEnabled}
                        disabled={!roleAllowsHostTools}
                        onChange={(e) =>
                          updateSelectedNode((n) => ({
                            ...n,
                            config: {
                              ...(n.config as AgentStepNodeConfig),
                              hostToolsEnabled: roleAllowsHostTools ? e.target.checked : false,
                            },
                          }))
                        }
                      />
                      <span>
                        Bật Host Tools {roleAllowsHostTools ? '(đầu ra tự gắn nhãn tainted)' : '(bị khóa cho vai trò chỉ đọc)'}
                      </span>
                    </label>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-agent-prompt">Chỉ dẫn nhiệm vụ</label>
                      <textarea
                        id="wf-agent-prompt"
                        className="wf-studio__textarea"
                        value={cfg.promptTemplate}
                        maxLength={2000}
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
                        onChange={(e) => {
                          const rounds = Math.min(2, Math.max(0, Number.parseInt(e.target.value, 10) || 0));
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
                        checked={cfg.requireNativeConfirmation}
                        onChange={(e) =>
                          updateSelectedNode((n) => ({
                            ...n,
                            config: {
                              ...(n.config as HumanApprovalNodeConfig),
                              requireNativeConfirmation: e.target.checked,
                            },
                          }))
                        }
                      />
                      <span>Yêu cầu hộp thoại xác nhận gốc ở main process</span>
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
                return (
                  <>
                    <div className="wf-studio__field">
                      <label htmlFor="wf-conn-id">Connector đã kiểm chứng</label>
                      <select
                        id="wf-conn-id"
                        className="wf-studio__select wf-studio__mono"
                        value={cfg.connector}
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
                          <option value={cfg.connector}>{cfg.connector} (tùy chỉnh)</option>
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
                        onChange={(e) => {
                          const nextAction = e.target.value as WorkflowConnectorActionKind;
                          updateSelectedNode((n) => ({
                            ...n,
                            config: { ...(n.config as ConnectorActionNodeConfig), action: nextAction },
                          }));
                        }}
                      >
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
                          className="wf-studio__input wf-studio__mono"
                          placeholder="https://hooks.example.com/..."
                          value={cfg.endpointUrl ?? ''}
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
                      Idempotency Key: {cfg.supportsIdempotencyKey ? 'Có' : 'KHÔNG (lỗi giữa chừng vào in_doubt)'}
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

              {selectedNodeEdges.length > 0 && (
                <div className="wf-studio__field">
                  <label>Kết nối của node ({selectedNodeEdges.length})</label>
                  <div className="wf-studio__edge-list">
                    {selectedNodeEdges.map((edge) => (
                      <div key={edge.id} className="wf-studio__edge-row">
                        <span className="wf-studio__mono">
                          {edge.source}
                          {edge.sourceHandle && edge.sourceHandle !== 'default' ? `[${edge.sourceHandle}]` : ''} → {edge.target}
                        </span>
                        <button
                          type="button"
                          className="wf-studio__mini-btn wf-studio__mini-btn--danger"
                          onClick={() => removeEdgeById(edge.id)}
                        >
                          Gỡ
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <button type="button" className="wf-studio__btn wf-studio__btn--danger" onClick={removeSelectedNode}>
                Xóa node đang chọn
              </button>
            </>
          ) : (
            <p className="wf-studio__template-dept">Chọn một node trên sơ đồ để chỉnh tham số.</p>
          )}

          <h2 className="wf-studio__section-title">Trace thực thi & Chi phí</h2>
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
                    {tr.model ? `${tr.model}` : 'local'}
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
