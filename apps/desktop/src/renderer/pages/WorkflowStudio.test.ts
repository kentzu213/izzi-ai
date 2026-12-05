import React from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_WORKFLOW_TEMPLATES,
  WORKFLOW_SCHEMA_VERSION,
  type WorkflowDefinition,
} from '../../shared/workflow-types';
import {
  WorkflowStudioPage,
  applyCanvasEdgeRemovals,
  applyCanvasNodeRemovals,
  canRoleEnableHostTools,
  parseConditionExpectedValue,
  resolveEdgeSourceHandle,
  resolveSourceHandleForConnection,
} from './WorkflowStudio';

describe('WorkflowStudioPage (Phase 3a/3b UI smoke, a11y & bundle hygiene)', () => {
  it('renders Workflow Studio landmarks, saved selector, 4 One-Person Company templates, 7 safe node palette buttons, and zero forbidden persona text', () => {
    const html = renderToStaticMarkup(React.createElement(WorkflowStudioPage));

    expect(html).toContain('aria-label="Workflow Studio"');
    expect(html).toContain('Workflow đã lưu');
    expect(html).toContain('JSON Import / Export');
    expect(html).toContain('Lưu đồ thị');
    expect(html).toContain('Chạy Workflow');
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

  it('keeps responsive breakpoint and CSS token styling inside workflow-studio.css without hardcoded hex/rgb inline colors', () => {
    const css = readFileSync(fileURLToPath(new URL('../styles/workflow-studio.css', import.meta.url)), 'utf8');
    expect(css).toContain('@media (max-width: 1023px)');
    expect(css).toContain('var(--');

    const tsx = readFileSync(fileURLToPath(new URL('./WorkflowStudio.tsx', import.meta.url)), 'utf8');
    expect(tsx).not.toMatch(/style=\{\{[^}]*(#[0-9a-fA-F]{3,8}|rgba?\()/);
  });

  it('honors dual source handles for condition_router (true/false) and human_approval (approved/rejected)', () => {
    expect(resolveSourceHandleForConnection('condition_router', 'false')).toBe('false');
    expect(resolveSourceHandleForConnection('condition_router', 'true')).toBe('true');
    expect(resolveSourceHandleForConnection('condition_router', null)).toBe('true');

    expect(resolveSourceHandleForConnection('human_approval', 'rejected')).toBe('rejected');
    expect(resolveSourceHandleForConnection('human_approval', 'approved')).toBe('approved');
    expect(resolveSourceHandleForConnection('human_approval', undefined)).toBe('approved');

    expect(resolveSourceHandleForConnection('agent_step', 'false')).toBe('default');
    expect(resolveSourceHandleForConnection('trigger', 'rejected')).toBe('default');

    expect(resolveEdgeSourceHandle({ sourceHandle: 'false' }, 'condition_router')).toBe('false');
    expect(resolveEdgeSourceHandle({ sourceHandle: 'rejected' }, 'human_approval')).toBe('rejected');
    expect(resolveEdgeSourceHandle({ sourceHandle: 'default' }, 'agent_step')).toBe('default');
  });

  it('syncs React Flow Delete/Backspace node and edge removals cleanly back to WorkflowDefinition', () => {
    const base: WorkflowDefinition = structuredClone(BUILT_IN_WORKFLOW_TEMPLATES[0]!);
    const middleNode = base.nodes[1]!;
    const afterNodeRemove = applyCanvasNodeRemovals(base, new Set([middleNode.id]));

    expect(afterNodeRemove.nodes.some((n) => n.id === middleNode.id)).toBe(false);
    expect(afterNodeRemove.edges.some((e) => e.source === middleNode.id || e.target === middleNode.id)).toBe(false);
    expect(afterNodeRemove.nodes.length).toBe(base.nodes.length - 1);

    const firstEdge = base.edges[0]!;
    const afterEdgeRemove = applyCanvasEdgeRemovals(base, new Set([firstEdge.id]));
    expect(afterEdgeRemove.edges.some((e) => e.id === firstEdge.id)).toBe(false);
    expect(afterEdgeRemove.edges.length).toBe(base.edges.length - 1);
  });

  it('parses ConditionRouter expectedValue deterministically and gates hostToolsEnabled against AgentRoleRegistry', () => {
    expect(parseConditionExpectedValue('')).toBeUndefined();
    expect(parseConditionExpectedValue('   ')).toBeUndefined();
    expect(parseConditionExpectedValue('true')).toBe(true);
    expect(parseConditionExpectedValue('false')).toBe(false);
    expect(parseConditionExpectedValue('80')).toBe(80);
    expect(parseConditionExpectedValue('-12.5')).toBe(-12.5);
    expect(parseConditionExpectedValue('hot_lead')).toBe('hot_lead');

    expect(canRoleEnableHostTools('builder')).toBe(true);
    expect(canRoleEnableHostTools('designer')).toBe(true);
    expect(canRoleEnableHostTools('saler')).toBe(false);
    expect(canRoleEnableHostTools('accountant')).toBe(false);
    expect(canRoleEnableHostTools('socrates')).toBe(false);
    expect(canRoleEnableHostTools('hermes')).toBe(false);
    expect(canRoleEnableHostTools('nonexistent-role')).toBe(false);
    expect(WORKFLOW_SCHEMA_VERSION).toBe(1);
  });
});
