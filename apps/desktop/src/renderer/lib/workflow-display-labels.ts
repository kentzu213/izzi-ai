/**
 * Display labels for Workflow Studio. The workflow engine keeps its stored ids and codes
 * (role id `socrates`, node kind `socrates_gate`, reason codes such as `socrates_unavailable`);
 * the user sees the local verification gate as "Cổng kiểm định", not as the Socrates agent,
 * which runs only on izzi servers.
 */

const ROLE_LABELS: ReadonlyMap<string, string> = new Map([
  ['socrates', 'Cổng kiểm định (chỉ đọc)'],
]);

export function workflowRoleLabel(roleId: string): string {
  return ROLE_LABELS.get(roleId) ?? roleId;
}

/** A node id is shown as stored, except the gate's `socrates-gate-N` ids. */
export function workflowNodeIdLabel(nodeId: string): string {
  return nodeId.replace(/socrates/gi, 'review');
}

/** Graph validation/import errors name the gate by its stored kind; show its display name. */
export function workflowValidationErrorLabel(error: string): string {
  return error.replace(/\bSocratesGate\b|\bsocrates_gate\b/g, 'Verification Gate');
}

function unbrand(code: string): string {
  return code.replace(/socrates_/gi, 'review_gate_').replace(/socrates/gi, 'review gate');
}

export function workflowTraceErrorLabel(error: string): string {
  if (error === 'socrates_unavailable') return 'Cổng kiểm định chưa sẵn sàng — chờ duyệt thủ công';
  if (error === 'socrates_approved_awaiting_mandatory_human_gate') return 'Cổng kiểm định đạt — chờ duyệt thủ công';
  if (error === 'socrates_approved') return 'Cổng kiểm định đạt';
  const sendBack = /^socrates_send_back_round_(\d+)$/.exec(error);
  if (sendBack) return `Cổng kiểm định yêu cầu sửa lại (vòng ${sendBack[1]})`;
  const escalated = /^socrates_escalated:(.*)$/s.exec(error);
  if (escalated) return `Cổng kiểm định chuyển chủ doanh nghiệp quyết định (${unbrand(escalated[1])})`;
  return unbrand(error);
}
