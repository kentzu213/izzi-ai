import React from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_WORKFLOW_TEMPLATES,
  WORKFLOW_SCHEMA_VERSION,
  hasWorkflowCycle,
  type WorkflowDefinition,
  type WorkflowExecutionResult,
  type WorkflowNodeTraceRecord,
} from '../../shared/workflow-types';
import {
  WorkflowStudioPage,
  applyCanvasEdgeRemovals,
  applyCanvasNodeRemovals,
  canRoleEnableHostTools,
  isStudioLockedForLiveRun,
  mergeStudioFlowEdges,
  mergeStudioFlowNodes,
  normalizeSavedWorkflowList,
  parseConditionExpectedValue,
  resolveEdgeSourceHandle,
  resolveSourceHandleForConnection,
  shouldAcceptRunProgress,
  type StudioRfNode,
} from './WorkflowStudio';

describe('WorkflowStudioPage (Phase 3a/3b UI smoke, stateful guards, a11y & bundle hygiene)', () => {
  it('renders Workflow Studio landmarks, saved selector, 4 One-Person Company templates, 7 safe node palette buttons, keyboard connect form, and zero forbidden persona text', () => {
    const html = renderToStaticMarkup(React.createElement(WorkflowStudioPage));

    expect(html).toContain('aria-label="Workflow Studio"');
    expect(html).toContain('Workflow đã lưu');
    expect(html).toContain('JSON Import / Export');
    expect(html).toContain('Lưu đồ thị');
    expect(html).toContain('Chạy Workflow');
    expect(html).toContain('Thêm kết nối (bàn phím)');
    expect(html).toContain('<h1');

    for (const tpl of BUILT_IN_WORKFLOW_TEMPLATES) {
      expect(html).toContain(tpl.name);
    }

    for (const label of [
      'Trigger',
      'MyGraph Recall',
      'Agent Step',
      'Verification Gate',
      'Condition Router',
      'Human Approval',
      'Connector Action',
    ]) {
      expect(html).toContain(label);
    }

    // Renderer bundle hygiene: zero Socrates persona prompt strings
    expect(html).not.toContain('Bạn là Socrates');
    expect(html).not.toContain('kiểm chứng bằng cách ĐẶT CÂU HỎI');
  });

  it('keeps responsive breakpoint, focus-visible indicators, WCAG contrast tokens, and zero inline hex/rgb styles', () => {
    const css = readFileSync(fileURLToPath(new URL('../styles/workflow-studio.css', import.meta.url)), 'utf8');
    expect(css).toContain('@media (max-width: 1023px)');
    expect(css).toContain('var(--');
    expect(css).toContain(':focus-visible');
    expect(css).toContain('--accent-primary-solid');
    expect(css).toContain('--shadow-node-card');

    const tsx = readFileSync(fileURLToPath(new URL('./WorkflowStudio.tsx', import.meta.url)), 'utf8');
    expect(tsx).not.toMatch(/style=\{\{[^}]*(#[0-9a-fA-F]{3,8}|rgba?\()/);
  });

  it('honors dual source handles and falls back fail-safely to false/rejected when missing or unknown', () => {
    expect(resolveSourceHandleForConnection('condition_router', 'true')).toBe('true');
    expect(resolveSourceHandleForConnection('condition_router', 'false')).toBe('false');
    expect(resolveSourceHandleForConnection('condition_router', null)).toBe('false');

    expect(resolveSourceHandleForConnection('human_approval', 'approved')).toBe('approved');
    expect(resolveSourceHandleForConnection('human_approval', 'rejected')).toBe('rejected');
    expect(resolveSourceHandleForConnection('human_approval', undefined)).toBe('rejected');

    expect(resolveSourceHandleForConnection('agent_step', 'false')).toBe('default');
    expect(resolveSourceHandleForConnection('trigger', 'rejected')).toBe('default');

    expect(resolveEdgeSourceHandle({ sourceHandle: 'true' }, 'condition_router')).toBe('true');
    expect(resolveEdgeSourceHandle({ sourceHandle: 'false' }, 'condition_router')).toBe('false');
    expect(resolveEdgeSourceHandle({ sourceHandle: undefined }, 'condition_router')).toBe('false');
    expect(resolveEdgeSourceHandle({ sourceHandle: 'approved' }, 'human_approval')).toBe('approved');
    expect(resolveEdgeSourceHandle({ sourceHandle: 'rejected' }, 'human_approval')).toBe('rejected');
    expect(resolveEdgeSourceHandle({ sourceHandle: undefined }, 'human_approval')).toBe('rejected');
    expect(resolveEdgeSourceHandle({ sourceHandle: 'default' }, 'agent_step')).toBe('default');
  });

  it('P1-3 stateful canvas merge preserves selected, measured & dragging state across click & streaming trace updates', () => {
    const base = structuredClone(BUILT_IN_WORKFLOW_TEMPLATES[0]!);
    const firstNode = base.nodes[0]!;
    const existingRfNodes: StudioRfNode[] = [
      {
        id: firstNode.id,
        type: 'studio',
        position: { x: 999, y: 888 }, // Mid-drag position
        selected: true,
        dragging: true,
        measured: { width: 210, height: 96 },
        data: { wfNode: firstNode, selectedNodeId: firstNode.id },
      },
    ];
    const traceMap = new Map<string, WorkflowNodeTraceRecord>([
      [
        firstNode.id,
        {
          nodeId: firstNode.id,
          kind: firstNode.kind,
          label: firstNode.label,
          status: 'running',
          microUsd: 0,
          tainted: false,
          sensitivity: 'general',
        },
      ],
    ]);

    const merged = mergeStudioFlowNodes(existingRfNodes, base.nodes, traceMap, firstNode.id);
    const mergedFirst = merged.find((n) => n.id === firstNode.id)!;
    // Selected, measured, dragging & live drag position MUST survive so Delete/Backspace & dragging never reset!
    expect(mergedFirst.selected).toBe(true);
    expect(mergedFirst.dragging).toBe(true);
    expect(mergedFirst.measured).toEqual({ width: 210, height: 96 });
    expect(mergedFirst.position).toEqual({ x: 999, y: 888 });
    expect(mergedFirst.data.trace?.status).toBe('running');

    // Edges preserve `selected` across streaming updates
    const nodeKindById = new Map(base.nodes.map((n) => [n.id, n.kind]));
    const firstEdge = base.edges[0]!;
    const mergedEdges = mergeStudioFlowEdges(
      [{ id: firstEdge.id, source: firstEdge.source, target: firstEdge.target, selected: true }],
      base.edges,
      nodeKindById,
      traceMap,
    );
    expect(mergedEdges.find((e) => e.id === firstEdge.id)?.selected).toBe(true);
  });

  it('P1-1, P1-2, P2-3 & P2-6: enforces live-run lock, strict progress ordering, Delete sync, structural cycle detection, and saved-list validation', () => {
    // Live-run lock during running and awaiting_approval
    expect(isStudioLockedForLiveRun(true, undefined)).toBe(true);
    expect(isStudioLockedForLiveRun(false, 'running')).toBe(true);
    expect(isStudioLockedForLiveRun(false, 'awaiting_approval')).toBe(true);
    expect(isStudioLockedForLiveRun(false, 'completed')).toBe(false);
    expect(isStudioLockedForLiveRun(false, 'cancelled')).toBe(false);
    expect(isStudioLockedForLiveRun(false, 'failed')).toBe(false);

    const makeSnap = (runId: string, wfId: string, status: WorkflowExecutionResult['status']): WorkflowExecutionResult => ({
      runId,
      workflowId: wfId,
      graphDigest: 'dig',
      status,
      totalMicroUsd: 0,
      tainted: false,
      sensitivity: 'general',
      nodeTraces: [],
    });

    // Rejects wrong workflowId, wrong runId, and stale non-terminal snapshot after terminal state!
    expect(shouldAcceptRunProgress(null, 'wf-1', null, makeSnap('run-1', 'wf-2', 'running'))).toBe(false);
    expect(shouldAcceptRunProgress(null, 'wf-1', 'run-2', makeSnap('run-1', 'wf-1', 'running'))).toBe(false);
    expect(shouldAcceptRunProgress(null, 'wf-1', null, makeSnap('run-2', 'wf-1', 'running'))).toBe(true);
    const terminalCancelled = makeSnap('run-2', 'wf-1', 'cancelled');
    expect(shouldAcceptRunProgress(terminalCancelled, 'wf-1', 'run-2', makeSnap('run-2', 'wf-1', 'running'))).toBe(false);
    expect(shouldAcceptRunProgress(terminalCancelled, 'wf-1', 'run-2', makeSnap('run-2', 'wf-1', 'in_doubt'))).toBe(true);

    // Delete/Backspace removal helpers
    const base: WorkflowDefinition = structuredClone(BUILT_IN_WORKFLOW_TEMPLATES[0]!);
    const middleNode = base.nodes[1]!;
    const afterNodeRemove = applyCanvasNodeRemovals(base, new Set([middleNode.id]));
    expect(afterNodeRemove.nodes.some((n) => n.id === middleNode.id)).toBe(false);
    expect(afterNodeRemove.edges.some((e) => e.source === middleNode.id || e.target === middleNode.id)).toBe(false);

    const firstEdge = base.edges[0]!;
    const afterEdgeRemove = applyCanvasEdgeRemovals(base, new Set([firstEdge.id]));
    expect(afterEdgeRemove.edges.some((e) => e.id === firstEdge.id)).toBe(false);

    // Structural cycle detection independent of error strings
    expect(hasWorkflowCycle(base)).toBe(false);
    const cyclic: WorkflowDefinition = {
      ...base,
      edges: [
        ...base.edges,
        { id: 'e-cycle', source: base.nodes[base.nodes.length - 1]!.id, target: base.nodes[1]!.id, sourceHandle: 'default' },
      ],
    };
    expect(hasWorkflowCycle(cyclic)).toBe(true);

    // Defensive saved-list shape check
    expect(normalizeSavedWorkflowList([null, { id: 'bad' }, { id: 'ok', version: 1, graphDigest: 'abc', definition: base }])).toHaveLength(1);

    // Condition parser & role host-tools helper
    expect(parseConditionExpectedValue('')).toBeUndefined();
    expect(parseConditionExpectedValue('true')).toBe(true);
    expect(parseConditionExpectedValue('false')).toBe(false);
    expect(parseConditionExpectedValue('80')).toBe(80);
    expect(parseConditionExpectedValue('-12.5')).toBe(-12.5);
    expect(parseConditionExpectedValue('hot_lead')).toBe('hot_lead');
    expect(canRoleEnableHostTools('builder')).toBe(true);
    expect(canRoleEnableHostTools('saler')).toBe(false);
    expect(WORKFLOW_SCHEMA_VERSION).toBe(1);
  });
});
