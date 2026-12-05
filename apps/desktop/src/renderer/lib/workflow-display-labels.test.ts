import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  workflowNodeIdLabel,
  workflowRoleLabel,
  workflowTraceErrorLabel,
  workflowValidationErrorLabel,
} from './workflow-display-labels';
import { BUILT_IN_WORKFLOW_TEMPLATES } from '../../shared/workflow-types';

describe('workflow role labels', () => {
  it('shows the read-only reviewer role without the Socrates brand', () => {
    expect(workflowRoleLabel('socrates')).toBe('Cổng kiểm định (chỉ đọc)');
  });

  it('keeps other role ids as they are', () => {
    expect(workflowRoleLabel('grower')).toBe('grower');
    expect(workflowRoleLabel('orchestrator')).toBe('orchestrator');
  });
});

describe('workflow trace error labels', () => {
  it.each([
    ['socrates_unavailable', 'Cổng kiểm định chưa sẵn sàng — chờ duyệt thủ công'],
    ['socrates_approved_awaiting_mandatory_human_gate', 'Cổng kiểm định đạt — chờ duyệt thủ công'],
    ['socrates_send_back_round_2', 'Cổng kiểm định yêu cầu sửa lại (vòng 2)'],
    ['socrates_escalated:approve_without_evidence', 'Cổng kiểm định chuyển chủ doanh nghiệp quyết định (approve_without_evidence)'],
    ['socrates_escalated:socrates_invalid_output', 'Cổng kiểm định chuyển chủ doanh nghiệp quyết định (review_gate_invalid_output)'],
    ['socrates_budget_denied:over_cap', 'review_gate_budget_denied:over_cap'],
    ['max_sendback_rounds_exceeded', 'max_sendback_rounds_exceeded'],
    ['connector_failed', 'connector_failed'],
  ])('shows %s as %s', (error, label) => {
    expect(workflowTraceErrorLabel(error)).toBe(label);
  });

  it('never shows the Socrates name for any gate code', () => {
    for (const code of ['socrates_unavailable', 'socrates_model_error:x', 'Socrates failed']) {
      expect(workflowTraceErrorLabel(code)).not.toMatch(/socrates/i);
    }
  });
});

describe('Workflow Studio uses the display labels', () => {
  const studio = readFileSync(fileURLToPath(new URL('../pages/WorkflowStudio.tsx', import.meta.url)), 'utf8');

  it('labels role options, node footers and trace errors through the helpers', () => {
    expect(studio).toContain('<option key={r} value={r}>{workflowRoleLabel(r)}</option>');
    expect(studio).toContain('workflowRoleLabel((wfNode.config as AgentStepNodeConfig).roleId)');
    expect(studio).toContain('{tr.error && <span>Lỗi: {workflowTraceErrorLabel(tr.error)}</span>}');
  });

  it('keeps the stored role id and node kind unchanged', () => {
    expect(studio).toContain("'socrates',");
    expect(studio).toContain("socrates_gate: 'Verification Gate'");
  });
});

describe('gate node ids, validation errors and templates', () => {
  it('shows a gate node id without the Socrates brand', () => {
    expect(workflowNodeIdLabel('socrates-gate-3')).toBe('review-gate-3');
    expect(workflowNodeIdLabel('trigger-1')).toBe('trigger-1');
  });

  it('shows gate validation errors as Verification Gate', () => {
    expect(workflowValidationErrorLabel('SocratesGate node \'g1\' has invalid tier'))
      .toBe('Verification Gate node \'g1\' has invalid tier');
    expect(workflowValidationErrorLabel('Edge e1: socrates_gate cannot connect to trigger'))
      .toBe('Edge e1: Verification Gate cannot connect to trigger');
    expect(workflowValidationErrorLabel('Edge e1 invalid')).toBe('Edge e1 invalid');
  });

  it('built-in templates do not present the local gate as Socrates', () => {
    for (const template of BUILT_IN_WORKFLOW_TEMPLATES) {
      expect(template.name).not.toMatch(/socrates/i);
      expect(template.description ?? '').not.toMatch(/socrates/i);
      for (const node of template.nodes) expect(node.label).not.toMatch(/socrates/i);
    }
  });

  it('Workflow Studio routes ids, connect errors and validation errors through the labels', () => {
    const studio = readFileSync(fileURLToPath(new URL('../pages/WorkflowStudio.tsx', import.meta.url)), 'utf8');
    expect(studio).toContain('workflowNodeIdLabel(wfNode.id)');
    expect(studio).toContain('NODE_KIND_LABELS[src.kind]');
    expect(studio).not.toMatch(/\.errors\.join\(/);
    expect(studio).toContain('.map(workflowValidationErrorLabel)');
  });
});
