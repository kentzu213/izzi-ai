import React from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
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
  WorkflowStudioStore,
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
  type WorkflowStudioIpcBridge,
} from './WorkflowStudio';

function makeRunSnap(
  runId: string,
  workflowId: string,
  status: WorkflowExecutionResult['status'],
): WorkflowExecutionResult {
  return {
    runId,
    workflowId,
    graphDigest: 'dig-1234567890abcdef',
    status,
    totalMicroUsd: 1200,
    tainted: false,
    sensitivity: 'general',
    nodeTraces: [],
    ...(status === 'awaiting_approval'
      ? {
          pendingApproval: {
            nodeId: 'approve-saler',
            stepId: 'approve-saler',
            title: 'Approve',
            artifactDigest: 'art-1234567890abcdef',
            graphDigest: 'dig-1234567890abcdef',
          },
        }
      : {}),
  };
}

describe('WorkflowStudioPage & WorkflowStudioStore (Phase 3a/3b UI smoke, real stateful controller tests, a11y & bundle hygiene)', () => {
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

  it('keeps responsive breakpoint, input/button focus-visible indicators, WCAG contrast tokens, and zero inline hex/rgb styles', () => {
    const css = readFileSync(fileURLToPath(new URL('../styles/workflow-studio.css', import.meta.url)), 'utf8');
    expect(css).toContain('@media (max-width: 1023px)');
    expect(css).toContain('var(--');
    expect(css).toContain('.wf-studio__input:focus-visible');
    expect(css).toContain('--accent-primary-solid');
    expect(css).toContain('--shadow-node-card');

    const tsx = readFileSync(fileURLToPath(new URL('./WorkflowStudio.tsx', import.meta.url)), 'utf8');
    expect(tsx).not.toMatch(/style=\{\{[^}]*(#[0-9a-fA-F]{3,8}|rgba?\()/);
  });

  it('P1-A, P1-1, P1-2, P2-A & P2-B (stateful controller): pendingSwitchTarget cleared & blocked on live run, retired runId cannot hijack Kill Switch, back-to-back terminal/stale snapshots preserve terminal state', async () => {
    let emitProgress!: (snap: WorkflowExecutionResult) => void;
    let resolveRun1!: (v: { ok: boolean; result?: WorkflowExecutionResult }) => void;
    let resolveRun2!: (v: { ok: boolean; result?: WorkflowExecutionResult }) => void;
    let runCallCount = 0;
    const cancelledRunIds: string[] = [];

    const mockApi: WorkflowStudioIpcBridge = {
      listSaved: vi.fn(async () => []),
      save: vi.fn(async (def) => ({
        ok: true,
        saved: { id: def.id, version: def.version + 1, graphDigest: 'dig-saved-123456', definition: def },
      })),
      run: vi.fn(async () => {
        runCallCount += 1;
        return new Promise<{ ok: boolean; result?: WorkflowExecutionResult }>((resolve) => {
          if (runCallCount === 1) resolveRun1 = resolve;
          else resolveRun2 = resolve;
        });
      }),
      resolveApproval: vi.fn(async () => ({ ok: true })),
      cancelRun: vi.fn(async (runId) => {
        cancelledRunIds.push(runId);
        return { ok: true, result: makeRunSnap(runId, BUILT_IN_WORKFLOW_TEMPLATES[0]!.id, 'cancelled') };
      }),
      onRunProgress: (listener) => {
        emitProgress = listener;
        return () => {};
      },
    };

    const store = new WorkflowStudioStore(() => mockApi);
    const cleanup = store.mount();
    const wfId = store.getState().workflow.id;

    // 1. Reproduce exact P1-A bug sequence: edit dirty -> click template (pendingSwitchTarget set) -> start Run!
    expect(store.mutateWorkflow((w) => ({ ...w, name: 'Edited Lead Flow' }))).toBe(true);
    expect(store.getState().dirtySinceSave).toBe(true);
    expect(store.requestLoadWorkflow(BUILT_IN_WORKFLOW_TEMPLATES[1]!, 'Load tpl 2')).toBe(false);
    expect(store.getState().pendingSwitchTarget?.def.id).toBe(BUILT_IN_WORKFLOW_TEMPLATES[1]!.id);

    // Start Run 1 (auto-saves, clears pendingSwitchTarget, enters isRunning with activeRunId=null -> initializing!)
    const run1Promise = store.runWorkflow();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().isRunning).toBe(true);
    expect(store.hasLiveRun()).toBe(true);
    expect(store.getState().pendingSwitchTarget).toBeNull();
    expect(store.getState().activeRunId).toBeNull();
    expect(store.getState().runResult).toBeNull();

    // Even direct commitLoadWorkflow / commitPendingSwitch MUST fail closed while live!
    expect(store.commitLoadWorkflow(BUILT_IN_WORKFLOW_TEMPLATES[1]!, 'Bypass attempt')).toBe(false);
    expect(store.getState().workflow.id).toBe(wfId);

    // Stream arrives for run-1 -> binds activeRunId='run-1' -> Kill Switch cancels 'run-1'!
    expect(store.handleRunProgressSnapshot(makeRunSnap('run-1', wfId, 'running'))).toBe(true);
    expect(store.getState().activeRunId).toBe('run-1');

    // Back-to-back synchronous snapshots BEFORE any React render: terminal 'cancelled' then stale 'running' (P2-A)!
    emitProgress(makeRunSnap('run-1', wfId, 'cancelled'));
    emitProgress(makeRunSnap('run-1', wfId, 'running'));
    expect(store.getState().runResult?.status).toBe('cancelled'); // Terminal survived synchronously!

    resolveRun1({ ok: true, result: makeRunSnap('run-1', wfId, 'cancelled') });
    await run1Promise;
    expect(store.hasLiveRun()).toBe(false);

    // 2. Start Run 2 -> late snapshot from retired 'run-1' MUST BE REJECTED (P2-B)!
    const run2Promise = store.runWorkflow();
    await Promise.resolve();
    expect(store.getState().isRunning).toBe(true);
    expect(store.getState().activeRunId).toBeNull();
    expect(store.getState().runResult).toBeNull();

    emitProgress(makeRunSnap('run-1', wfId, 'running')); // Late zombie event from run-1!
    expect(store.getState().activeRunId).toBeNull(); // Did NOT hijack Kill Switch!

    emitProgress(makeRunSnap('run-2', wfId, 'running')); // Real run-2 arrives!
    expect(store.getState().activeRunId).toBe('run-2');

    await store.cancelRun();
    expect(cancelledRunIds).toEqual(['run-2']); // Cancelled ONLY run-2, never run-1!

    resolveRun2({ ok: true, result: makeRunSnap('run-2', wfId, 'cancelled') });
    await run2Promise;

    // 3. Verify awaiting_approval ALSO locks workflow switching & second concurrent run!
    store.commitLoadWorkflow(BUILT_IN_WORKFLOW_TEMPLATES[0]!, 'Reset clean');
    emitProgress(makeRunSnap('run-3', wfId, 'awaiting_approval'));
    expect(store.hasLiveRun()).toBe(true);
    expect(store.requestLoadWorkflow(BUILT_IN_WORKFLOW_TEMPLATES[1]!, 'Switch during approval')).toBe(false);
    expect(await store.runWorkflow()).toBe(false); // Concurrent Run blocked during awaiting_approval!
    expect(store.addNode('agent_step')).toBeNull(); // Graph mutation blocked during awaiting_approval!

    cleanup();
  });

  it('G2 R3 P2: late deferred cancelRun reply for retired run-1 cannot hijack run-2 Kill Switch or activeRunId', async () => {
    let emitProgress!: (snap: WorkflowExecutionResult) => void;
    let resolveRun1!: (v: { ok: boolean; result?: WorkflowExecutionResult }) => void;
    let resolveRun2!: (v: { ok: boolean; result?: WorkflowExecutionResult }) => void;
    let resolveDeferredCancel1!: (v: { ok: boolean; result?: WorkflowExecutionResult }) => void;
    let runSeq = 0;
    const cancelTargets: string[] = [];

    const mockApi: WorkflowStudioIpcBridge = {
      save: vi.fn(async (def) => ({
        ok: true,
        saved: { id: def.id, version: def.version, graphDigest: 'dig-1', definition: def },
      })),
      run: vi.fn(async () => {
        runSeq += 1;
        return new Promise<{ ok: boolean; result?: WorkflowExecutionResult }>((resolve) => {
          if (runSeq === 1) resolveRun1 = resolve;
          else resolveRun2 = resolve;
        });
      }),
      resolveApproval: vi.fn(async () => ({ ok: true })),
      cancelRun: vi.fn(async (runId) => {
        cancelTargets.push(runId);
        if (runId === 'run-1') {
          return new Promise<{ ok: boolean; result?: WorkflowExecutionResult }>((resolve) => {
            resolveDeferredCancel1 = resolve;
          });
        }
        return { ok: true, result: makeRunSnap(runId, BUILT_IN_WORKFLOW_TEMPLATES[0]!.id, 'cancelled') };
      }),
      onRunProgress: (listener) => {
        emitProgress = listener;
        return () => {};
      },
    };

    const store = new WorkflowStudioStore(() => mockApi);
    const cleanup = store.mount();
    const wfId = store.getState().workflow.id;

    // 1. Start run-1, bind via stream, click Kill Switch (deferred reply), then api.run resolves cancelled first.
    const pRun1 = store.runWorkflow();
    await Promise.resolve();
    emitProgress(makeRunSnap('run-1', wfId, 'running'));
    const pCancel1 = store.cancelRun();
    expect(store.getState().cancelling).toBe(true);

    resolveRun1({ ok: true, result: makeRunSnap('run-1', wfId, 'cancelled') });
    await pRun1;

    // Defense 1: While cancel-1 is still pending, starting run-2 is blocked cleanly by cancelling guard.
    expect(await store.runWorkflow()).toBe(false);

    // Defense 2 (mutation-proof!): Reload same workflow while cancel-1 is STILL deferred (retires run-1, clears activeRunId & runResult).
    // Now resolve the deferred cancel-1 reply -> applyAuthoritativeRunResult MUST reject retired run-1 instead of resurrecting it!
    expect(store.commitLoadWorkflow(BUILT_IN_WORKFLOW_TEMPLATES[0]!, 'Reload while cancel-1 deferred')).toBe(true);
    expect(store.getState().activeRunId).toBeNull();
    expect(store.getState().runResult).toBeNull();

    resolveDeferredCancel1({ ok: true, result: makeRunSnap('run-1', wfId, 'cancelled') });
    await pCancel1;
    expect(store.getState().activeRunId).toBeNull();
    expect(store.getState().runResult).toBeNull();
    expect(store.getState().cancelling).toBe(false);

    // Start run-2 -> late stream from run-1 is rejected, run-2 claims Kill Switch cleanly and cancelRun targets run-2!
    const pRun2 = store.runWorkflow();
    await Promise.resolve();
    expect(store.getState().activeRunId).toBeNull();

    emitProgress(makeRunSnap('run-1', wfId, 'cancelled'));
    expect(store.getState().activeRunId).toBeNull();
    expect(store.handleRunProgressSnapshot(makeRunSnap('run-2', wfId, 'running'))).toBe(true);
    expect(store.getState().activeRunId).toBe('run-2');

    await store.cancelRun();
    expect(cancelTargets).toEqual(['run-1', 'run-2']);

    resolveRun2({ ok: true, result: makeRunSnap('run-2', wfId, 'cancelled') });
    await pRun2;
    cleanup();
  });

  it('P2-1 & P3-1 (stateful controller): mid-save edits are never overwritten and abort auto-save launch cleanly', async () => {
    let resolveSave!: (v: { ok: boolean; saved?: { id: string; version: number; graphDigest: string; definition: WorkflowDefinition } }) => void;
    const runSpy = vi.fn(async () => ({ ok: true }));
    const mockApi: WorkflowStudioIpcBridge = {
      save: vi.fn(
        () =>
          new Promise<{ ok: boolean; saved?: { id: string; version: number; graphDigest: string; definition: WorkflowDefinition } }>((resolve) => {
            resolveSave = resolve;
          }),
      ),
      run: runSpy,
      resolveApproval: vi.fn(async () => ({ ok: true })),
      cancelRun: vi.fn(async () => ({ ok: true })),
    };

    const store = new WorkflowStudioStore(() => mockApi);
    store.mutateWorkflow((w) => ({ ...w, name: 'V1 Name' }));
    const initialDef = structuredClone(store.getState().workflow);

    // Trigger runWorkflow (which auto-saves), then user edits name to 'V2 Newer' while save is in flight!
    const runPromise = store.runWorkflow();
    await Promise.resolve();
    store.mutateWorkflow((w) => ({ ...w, name: 'V2 Newer' }));
    resolveSave({
      ok: true,
      saved: { id: initialDef.id, version: 2, graphDigest: 'dig-v2', definition: initialDef },
    });
    const launched = await runPromise;

    expect(launched).toBe(false);
    expect(runSpy).not.toHaveBeenCalled(); // Never ran stale saved graph!
    expect(store.getState().workflow.name).toBe('V2 Newer'); // Newer edit preserved!
    expect(store.getState().dirtySinceSave).toBe(true);
  });

  it('P1-3 & P2-C: mergeStudioFlowNodes keeps React Flow selection strictly aligned with selectedNodeId, preserves measured/dragging, and resets across workflow switches', () => {
    const base = structuredClone(BUILT_IN_WORKFLOW_TEMPLATES[0]!);
    const firstNode = base.nodes[0]!;
    const secondNode = base.nodes[1]!;
    const existingRfNodes: StudioRfNode[] = [
      {
        id: firstNode.id,
        type: 'studio',
        position: { x: 999, y: 888 },
        selected: true,
        dragging: true,
        measured: { width: 210, height: 96 },
        data: { wfNode: firstNode, selectedNodeId: firstNode.id },
      },
      {
        id: secondNode.id,
        type: 'studio',
        position: secondNode.position,
        selected: false,
        measured: { width: 200, height: 90 },
        data: { wfNode: secondNode, selectedNodeId: firstNode.id },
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

    // Case 1: Streaming trace update while firstNode is selected & dragging -> keeps selected, measured & drag pos!
    const mergedSame = mergeStudioFlowNodes(existingRfNodes, base.nodes, traceMap, firstNode.id, false);
    const mergedFirst = mergedSame.find((n) => n.id === firstNode.id)!;
    expect(mergedFirst.selected).toBe(true);
    expect(mergedFirst.dragging).toBe(true);
    expect(mergedFirst.measured).toEqual({ width: 210, height: 96 });
    expect(mergedFirst.position).toEqual({ x: 999, y: 888 });

    // Case 2 (P2-C): Adding/selecting secondNode unselects firstNode so Delete removes ONLY the active node!
    const mergedSwitchSel = mergeStudioFlowNodes(existingRfNodes, base.nodes, traceMap, secondNode.id, false);
    expect(mergedSwitchSel.find((n) => n.id === firstNode.id)!.selected).toBe(false);
    expect(mergedSwitchSel.find((n) => n.id === secondNode.id)!.selected).toBe(true);

    // Case 3 (P2-C): Switching workflows (`resetPrevious=true`) clears stale `measured` & `dragging`!
    const mergedReset = mergeStudioFlowNodes(existingRfNodes, base.nodes, traceMap, firstNode.id, true);
    expect(mergedReset.find((n) => n.id === firstNode.id)!.measured).toBeUndefined();
    expect(mergedReset.find((n) => n.id === firstNode.id)!.position).toEqual(firstNode.position);

    // Edges preserve `selected` across streaming updates
    const nodeKindById = new Map(base.nodes.map((n) => [n.id, n.kind]));
    const firstEdge = base.edges[0]!;
    const mergedEdges = mergeStudioFlowEdges(
      [{ id: firstEdge.id, source: firstEdge.source, target: firstEdge.target, selected: true }],
      base.edges,
      nodeKindById,
      traceMap,
      false,
    );
    expect(mergedEdges.find((e) => e.id === firstEdge.id)?.selected).toBe(true);
  });

  it('honors dual handles (fail-safe false/rejected), Delete sync, structural cycle check, and pure helper invariants', () => {
    expect(resolveSourceHandleForConnection('condition_router', 'true')).toBe('true');
    expect(resolveSourceHandleForConnection('condition_router', 'false')).toBe('false');
    expect(resolveSourceHandleForConnection('condition_router', null)).toBe('false');
    expect(resolveSourceHandleForConnection('human_approval', 'approved')).toBe('approved');
    expect(resolveSourceHandleForConnection('human_approval', 'rejected')).toBe('rejected');
    expect(resolveSourceHandleForConnection('human_approval', undefined)).toBe('rejected');
    expect(resolveEdgeSourceHandle({ sourceHandle: undefined }, 'condition_router')).toBe('false');
    expect(resolveEdgeSourceHandle({ sourceHandle: undefined }, 'human_approval')).toBe('rejected');

    expect(isStudioLockedForLiveRun(true, undefined)).toBe(true);
    expect(isStudioLockedForLiveRun(false, 'awaiting_approval')).toBe(true);
    expect(isStudioLockedForLiveRun(false, 'completed')).toBe(false);
    expect(shouldAcceptRunProgress(null, 'wf-1', null, makeRunSnap('run-1', 'wf-1', 'running'), new Set(['run-1']))).toBe(false);

    const base: WorkflowDefinition = structuredClone(BUILT_IN_WORKFLOW_TEMPLATES[0]!);
    const middleNode = base.nodes[1]!;
    const afterNodeRemove = applyCanvasNodeRemovals(base, new Set([middleNode.id]));
    expect(afterNodeRemove.nodes.some((n) => n.id === middleNode.id)).toBe(false);
    expect(afterNodeRemove.edges.some((e) => e.source === middleNode.id || e.target === middleNode.id)).toBe(false);

    const firstEdge = base.edges[0]!;
    expect(applyCanvasEdgeRemovals(base, new Set([firstEdge.id])).edges.some((e) => e.id === firstEdge.id)).toBe(false);

    expect(hasWorkflowCycle(base)).toBe(false);
    const cyclic: WorkflowDefinition = {
      ...base,
      edges: [
        ...base.edges,
        { id: 'e-cycle', source: base.nodes[base.nodes.length - 1]!.id, target: base.nodes[1]!.id, sourceHandle: 'default' },
      ],
    };
    expect(hasWorkflowCycle(cyclic)).toBe(true);
    expect(normalizeSavedWorkflowList([null, { id: 'bad' }, { id: 'ok', version: 1, graphDigest: 'abc', definition: base }])).toHaveLength(1);
    expect(parseConditionExpectedValue('80')).toBe(80);
    expect(parseConditionExpectedValue('false')).toBe(false);
    expect(canRoleEnableHostTools('builder')).toBe(true);
    expect(canRoleEnableHostTools('saler')).toBe(false);
    expect(WORKFLOW_SCHEMA_VERSION).toBe(1);
  });
});
