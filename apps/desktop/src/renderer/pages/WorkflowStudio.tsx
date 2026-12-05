/**
 * WorkflowStudioPage — Phase 3a + 3b Visual Multi-Model Workflow Studio (@xyflow/react v12).
 *
 * Capabilities:
 *  - Phase 3a: Visualizer + 4 One-Person Company Templates 1-click runner, live node status
 *    badges, per-node micro-USD cost + model trace, HumanApproval Approve/Deny (invoking
 *    main-process UnifiedActionGate native confirmation), and Operator Kill Switch.
 *  - Phase 3b: Full drag-and-drop visual editor across the 7 typed safe node kinds, typed
 *    port validation (`isPortConnectionCompatible`), live Node Inspector, automatic approval-
 *    invalidation warning on any edit, and schema-validated JSON Import/Export.
 *
 * @module renderer/pages/WorkflowStudio
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  type Node,
  type NodeProps,
  type OnNodeDrag,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import '../styles/workflow-studio.css';
import {
  BUILT_IN_WORKFLOW_TEMPLATES,
  WORKFLOW_NODE_KINDS,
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
  type WorkflowDefinition,
  type WorkflowEdgeBranch,
  type WorkflowExecutionResult,
  type WorkflowNodeDefinition,
  type WorkflowNodeKind,
  type WorkflowNodeTraceRecord,
  type WorkflowSensitivity,
  type WorkflowTaskTier,
} from '../../shared/workflow-types';
import {
  workflowNodeIdLabel,
  workflowRoleLabel,
  workflowTraceErrorLabel,
  workflowValidationErrorLabel,
} from '../lib/workflow-display-labels';

const CANONICAL_ROLE_OPTIONS = [
  'orchestrator',
  'grower',
  'saler',
  'accountant',
  'builder',
  'designer',
  'chief-of-staff',
  'socrates',
  'security-reviewer',
] as const;

const NODE_KIND_LABELS: Readonly<Record<WorkflowNodeKind, string>> = Object.freeze({
  trigger: 'Trigger',
  mygraph_recall: 'MyGraph Recall',
  agent_step: 'Agent Step',
  socrates_gate: 'Verification Gate',
  condition_router: 'Condition Router',
  human_approval: 'Human Approval',
  connector_action: 'Connector Action',
});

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
      <div className="wf-node__footer">
        <span>{trace?.model ?? (wfNode.kind === 'agent_step' ? workflowRoleLabel((wfNode.config as AgentStepNodeConfig).roleId) : workflowNodeIdLabel(wfNode.id))}</span>
        <span>{formatMicroUsd(trace?.microUsd ?? 0)}</span>
      </div>
      <Handle type="source" position={Position.Right} id="default" />
    </div>
  );
}

const studioNodeTypes = { studio: StudioFlowNode };

function createDefaultNode(kind: WorkflowNodeKind, index: number): WorkflowNodeDefinition {
  const id = `${kind.replace('_', '-')}-${index}`;
  const position = { x: 120 + (index % 5) * 230, y: 120 + Math.floor(index / 5) * 140 };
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
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(BUILT_IN_WORKFLOW_TEMPLATES[0].nodes[0]?.id ?? null);
  const [runResult, setRunResult] = useState<WorkflowExecutionResult | null>(null);
  const [dirtySinceSave, setDirtySinceSave] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [jsonModalText, setJsonModalText] = useState<string | null>(null);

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
      workflow.edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: 'default',
        targetHandle: 'input',
        label: e.sourceHandle && e.sourceHandle !== 'default' ? e.sourceHandle : undefined,
        animated: traceByNode.get(e.target)?.status === 'running',
      })),
    );
  }, [workflow, traceByNode, selectedNodeId, setRfNodes, setRfEdges]);

  const validation = useMemo(() => validateWorkflowDefinition(workflow), [workflow]);

  const selectedNode = useMemo(
    () => workflow.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [workflow.nodes, selectedNodeId],
  );

  const loadTemplate = useCallback((tpl: WorkflowDefinition) => {
    setWorkflow(structuredClone(tpl));
    setSelectedNodeId(tpl.nodes[0]?.id ?? null);
    setRunResult(null);
    setDirtySinceSave(false);
    setErrorMessage(null);
    setStatusMessage(`Đã nạp mẫu "${tpl.name}".`);
  }, []);

  const addNodeToCanvas = useCallback((kind: WorkflowNodeKind) => {
    setWorkflow((prev) => {
      const nextNode = createDefaultNode(kind, prev.nodes.length + 1);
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
          `Không thể nối cổng ${src ? NODE_KIND_LABELS[src.kind] : '?'} → ${dst ? NODE_KIND_LABELS[dst.kind] : '?'} (sai kiểu cổng).`,
        );
        return;
      }
      const sourceHandle: WorkflowEdgeBranch =
        src.kind === 'condition_router'
          ? 'true'
          : src.kind === 'human_approval'
            ? 'approved'
            : 'default';
      const newEdgeId = `edge-${src.id}-${dst.id}-${workflow.edges.length + 1}`;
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
      setRfEdges((eds) => addEdge({ ...connection, id: newEdgeId }, eds));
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
    setWorkflow((prev) => ({
      ...prev,
      nodes: prev.nodes.filter((n) => n.id !== selectedNodeId),
      edges: prev.edges.filter((e) => e.source !== selectedNodeId && e.target !== selectedNodeId),
    }));
    setSelectedNodeId(null);
    setDirtySinceSave(true);
  }, [selectedNodeId]);

  const handleSaveWorkflow = useCallback(async () => {
    if (!validation.ok) {
      setErrorMessage(validation.errors.map(workflowValidationErrorLabel).join(' | '));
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
        setErrorMessage((res.errors ?? ['Lưu workflow thất bại']).map(workflowValidationErrorLabel).join(' | '));
        return false;
      }
      if (res.saved?.definition) setWorkflow(res.saved.definition);
      setDirtySinceSave(false);
      setStatusMessage(
        `Đã lưu v${res.saved?.version ?? workflow.version} (digest ${res.saved?.graphDigest?.slice(0, 12) ?? ''}…${res.revokedGrantsCount ? `, đã thu hồi ${res.revokedGrantsCount} quyền duyệt cũ` : ''}).`,
      );
      return true;
    } finally {
      setBusy(false);
    }
  }, [validation, workflow]);

  const handleRunWorkflow = useCallback(async () => {
    if (!validation.ok) {
      setErrorMessage(validation.errors.map(workflowValidationErrorLabel).join(' | '));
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
    setErrorMessage(null);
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
    } finally {
      setBusy(false);
    }
  }, [validation, dirtySinceSave, handleSaveWorkflow, workflow.id]);

  const handleResolveApproval = useCallback(
    async (approved: boolean) => {
      if (!runResult?.pendingApproval) return;
      const api = window.electronAPI?.workflows;
      if (!api) return;
      setBusy(true);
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
      } finally {
        setBusy(false);
      }
    },
    [runResult],
  );

  const handleCancelRun = useCallback(async () => {
    if (!runResult) return;
    const api = window.electronAPI?.workflows;
    if (!api) return;
    setBusy(true);
    try {
      const res = await api.cancelRun(runResult.runId, 'founder_kill_switch');
      if (res.ok && res.result) {
        setRunResult(res.result);
        setStatusMessage('Đã kích hoạt Kill Switch dừng khẩn cấp workflow.');
      }
    } finally {
      setBusy(false);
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

  const handleImportJson = useCallback(() => {
    if (jsonModalText === null) return;
    const parsed = parseAndValidateWorkflowJson(jsonModalText);
    if (!parsed.ok) {
      setErrorMessage(parsed.errors.map(workflowValidationErrorLabel).join(' | '));
      return;
    }
    setWorkflow(parsed.workflow);
    setSelectedNodeId(parsed.workflow.nodes[0]?.id ?? null);
    setDirtySinceSave(true);
    setJsonModalText(null);
    setErrorMessage(null);
    setStatusMessage(`Đã nhập hợp lệ workflow "${parsed.workflow.name}" (chờ lưu để cấp digest mới).`);
  }, [jsonModalText]);

  return (
    <section className="wf-studio" aria-label="Workflow Studio">
      <header className="wf-studio__header">
        <div className="wf-studio__title-group">
          <span className="wf-studio__eyebrow">Phase 3a/3b · Executable Multi-Model Harness</span>
          <h1 className="wf-studio__title">{workflow.name}</h1>
          <div className="wf-studio__meta">
            <span>Phòng ban: {workflow.department}</span>
            <span>·</span>
            <span>Nodes: {workflow.nodes.length}/50</span>
            <span>·</span>
            <span>Chi phí run: {formatMicroUsd(runResult?.totalMicroUsd ?? 0)}</span>
            {runResult?.tainted && <span>· TAINTED</span>}
          </div>
        </div>
        <div className="wf-studio__actions">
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
            Chạy Workflow
          </button>
          {runResult && runResult.status === 'awaiting_approval' && (
            <button
              type="button"
              className="wf-studio__btn wf-studio__btn--danger"
              onClick={() => void handleCancelRun()}
              disabled={busy}
            >
              Kill Switch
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
          <span>Lỗi kiểm tra đồ thị: {validation.errors.map(workflowValidationErrorLabel).join(' · ')}</span>
        </div>
      )}

      {errorMessage && (
        <div className="wf-studio__banner wf-studio__banner--error" role="alert">
          <span>{errorMessage}</span>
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
          <h2 className="wf-studio__section-title">Import / Export JSON (Kiểm duyệt schema nghiêm ngặt)</h2>
          <textarea
            className="wf-studio__textarea wf-studio__mono"
            rows={8}
            value={jsonModalText}
            onChange={(e) => setJsonModalText(e.target.value)}
            aria-label="Nội dung JSON Workflow"
          />
          <div className="wf-studio__actions">
            <button type="button" className="wf-studio__btn wf-studio__btn--primary" onClick={handleImportJson}>
              Áp dụng JSON đã kiểm duyệt
            </button>
            <button type="button" className="wf-studio__btn" onClick={() => setJsonModalText(null)}>
              Đóng
            </button>
          </div>
        </section>
      )}

      <div className="wf-studio__workspace">
        <aside className="wf-studio__panel" aria-label="Mẫu và bảng node">
          <h2 className="wf-studio__section-title">4 Mẫu Công ty 1 Người</h2>
          <div className="wf-studio__template-list">
            {BUILT_IN_WORKFLOW_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className={`wf-studio__template-card ${workflow.id === tpl.id ? 'wf-studio__template-card--active' : ''}`}
                onClick={() => loadTemplate(tpl)}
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
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={handleConnect}
            onNodeClick={(_e, node) => setSelectedNodeId(node.id)}
            onNodeDragStop={handleNodeDragStop}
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
                  onChange={(e) =>
                    updateSelectedNode((n) => ({ ...n, label: e.target.value }))
                  }
                />
              </div>

              {selectedNode.kind === 'agent_step' && (
                <>
                  <div className="wf-studio__field">
                    <label htmlFor="wf-agent-role">Vai trò chuẩn (AgentRoleRegistry)</label>
                    <select
                      id="wf-agent-role"
                      className="wf-studio__select"
                      value={(selectedNode.config as AgentStepNodeConfig).roleId}
                      onChange={(e) =>
                        updateSelectedNode((n) => ({
                          ...n,
                          config: { ...(n.config as AgentStepNodeConfig), roleId: e.target.value },
                        }))
                      }
                    >
                      {CANONICAL_ROLE_OPTIONS.map((r) => (
                        <option key={r} value={r}>{workflowRoleLabel(r)}</option>
                      ))}
                    </select>
                  </div>
                  <div className="wf-studio__field">
                    <label htmlFor="wf-agent-tier">Cấp độ (Tier)</label>
                    <select
                      id="wf-agent-tier"
                      className="wf-studio__select"
                      value={(selectedNode.config as AgentStepNodeConfig).tier}
                      onChange={(e) =>
                        updateSelectedNode((n) => ({
                          ...n,
                          config: { ...(n.config as AgentStepNodeConfig), tier: e.target.value as WorkflowTaskTier },
                        }))
                      }
                    >
                      {(['T0', 'T1', 'T2', 'T3'] as const).map((t) => (
                        <option key={t} value={t}>{t}</option>
                      ))}
                    </select>
                  </div>
                  <div className="wf-studio__field">
                    <label htmlFor="wf-agent-sens">Phân loại dữ liệu</label>
                    <select
                      id="wf-agent-sens"
                      className="wf-studio__select"
                      value={(selectedNode.config as AgentStepNodeConfig).sensitivity}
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
                      <option value="general">general</option>
                      <option value="internal">internal</option>
                      <option value="crm_pii">crm_pii</option>
                      <option value="finance_confidential">finance_confidential</option>
                    </select>
                  </div>
                  <div className="wf-studio__field">
                    <label htmlFor="wf-agent-prompt">Chỉ dẫn nhiệm vụ</label>
                    <textarea
                      id="wf-agent-prompt"
                      className="wf-studio__textarea"
                      value={(selectedNode.config as AgentStepNodeConfig).promptTemplate}
                      onChange={(e) =>
                        updateSelectedNode((n) => ({
                          ...n,
                          config: { ...(n.config as AgentStepNodeConfig), promptTemplate: e.target.value },
                        }))
                      }
                    />
                  </div>
                </>
              )}

              {selectedNode.kind === 'condition_router' && (
                <div className="wf-studio__field">
                  <label htmlFor="wf-cond-path">JSONPath tất định (không eval)</label>
                  <input
                    id="wf-cond-path"
                    className="wf-studio__input wf-studio__mono"
                    value={(selectedNode.config as ConditionRouterNodeConfig).jsonPath}
                    onChange={(e) =>
                      updateSelectedNode((n) => ({
                        ...n,
                        config: { ...(n.config as ConditionRouterNodeConfig), jsonPath: e.target.value },
                      }))
                    }
                  />
                </div>
              )}

              {selectedNode.kind === 'connector_action' && (
                <div className="wf-studio__field">
                  <label htmlFor="wf-conn-id">Connector đã kiểm chứng</label>
                  <input
                    id="wf-conn-id"
                    className="wf-studio__input wf-studio__mono"
                    value={(selectedNode.config as ConnectorActionNodeConfig).connector}
                    onChange={(e) =>
                      updateSelectedNode((n) => ({
                        ...n,
                        config: { ...(n.config as ConnectorActionNodeConfig), connector: e.target.value },
                      }))
                    }
                  />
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
                  <strong>{tr.label} ({tr.status})</strong>
                  <span className="wf-studio__mono">
                    {tr.model ? `${tr.model} · ` : ''}{formatMicroUsd(tr.microUsd)} · {tr.sensitivity}
                  </span>
                  {tr.receiptDigest && (
                    <span className="wf-studio__mono">Receipt: {tr.receiptDigest.slice(0, 14)}…</span>
                  )}
                  {tr.error && <span>Lỗi: {workflowTraceErrorLabel(tr.error)}</span>}
                </div>
              ))
            )}
          </div>
        </aside>
      </div>
    </section>
  );
}
