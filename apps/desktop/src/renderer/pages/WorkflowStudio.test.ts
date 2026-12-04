import React from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILT_IN_WORKFLOW_TEMPLATES } from '../../shared/workflow-types';
import { WorkflowStudioPage } from './WorkflowStudio';

describe('WorkflowStudioPage (Phase 3a/3b UI smoke, a11y & bundle hygiene)', () => {
  it('renders Workflow Studio landmarks, 4 One-Person Company templates, 7 safe node palette buttons, and zero forbidden persona text', () => {
    const html = renderToStaticMarkup(React.createElement(WorkflowStudioPage));

    expect(html).toContain('aria-label="Workflow Studio"');
    expect(html).toContain('JSON Import / Export');
    expect(html).toContain('Lưu đồ thị');
    expect(html).toContain('Chạy Workflow');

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
});
