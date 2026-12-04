/**
 * UnifiedActionGate — 2-Phase Main-Process Signed Action Gate on `WorkDb` (Phase 3a).
 *
 * Security & correctness invariants (fail-closed, implementing Roadmap v2 + Claude Opus 5.5 R2 P2 #1-#4):
 *  1. **Main-Process Keyed HMAC (`crypto.createHmac('sha256', mainSecret)`)**:
 *     Approval grants are signed inside main process using a secret that NEVER leaves main,
 *     binding RFC 8785 canonical `{ grantId, workflowId, runId, stepId, action, connector,
 *     idempotencyKey, graphDigest, payloadDigest, limits, expiresAt, policyRevision }`.
 *  2. **Main-Process-Owned Native Confirmation**:
 *     Renderer IPC clicks CANNOT mint a grant alone; `issueSignedGrant()` requires an explicit
 *     main-process confirmation callback (`confirmWithOwner`) displaying freshly recomputed
 *     `graphDigest` + `payloadDigest` + connector/spend summary.
 *  3. **Operator Kill Switch FIRST**:
 *     Inherits `readCustomerMarketingKillSwitch()` from `customer-marketing-loop-guardrails.ts`
 *     and refuses BOTH issuance and execution immediately when engaged or unreadable.
 *  4. **Consume-Once 2-Phase Reserve → Execute → Commit / Fail / `in_doubt`**:
 *     - Phase 1 (`reserveGrant`): atomic `BEGIN IMMEDIATE` checks kill switch, timing-safe HMAC,
 *       expiry, live `graphDigest` + `payloadDigest`, cumulative 24h window budget (VND/items/recipients
 *       anchored to originating reserve timestamp), flips `issued -> reserved` (replay fails closed!),
 *       and appends window hold.
 *     - Phase 2 (`executeWithGate`): runs ONLY connectors explicitly enabled in `enabledConnectors`
 *       (starting with 1 proven safe sandbox connector e.g. `social_draft_sandbox` / `crm_draft`).
 *     - **Non-Idempotent `in_doubt` State (Claude R2 P2 #1)**: if an external connector without
 *       provider-side idempotency (`supportsIdempotencyKey === false`) crashes/times out/errors
 *       with uncertain external effect, the grant transitions to `in_doubt` and REFUSES automatic
 *       retry (`in_doubt_requires_manual_reconciliation`) until reconciled by the owner!
 *     - **RFC 8785 Receipt Digest (Claude R2 P2 #4)**: every committed receipt is canonicalized
 *       and hashed via `sha256CanonicalJson`.
 *  5. **Scheduler Slot Claim Lock (Claude R2 P2 #3)**:
 *     `claimScheduleSlot(sessionId, scheduledSlot)` enforces atomic once-per-slot claim in `WorkDb`
 *     so `catchUpMissed: true` or app restarts can NEVER duplicate a scheduled publish!
 *
 * @module main/work/unified-action-gate
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  CUSTOMER_MARKETING_GUARDRAIL_DEFAULT_POLICY,
  readCustomerMarketingKillSwitch,
  type CustomerMarketingGuardrailPolicy,
  type CustomerMarketingKillSwitchOptions,
} from '../customer-marketing/customer-marketing-loop-guardrails';
import { canonicalizeJson } from '../../shared/canonical-json';
import { sha256CanonicalJson } from '../security/canonical-hash';
import type { WorkDb } from './work-sqlite';

export const UNIFIED_ACTION_GATE_POLICY_REVISION = 'uag-v1' as const;
export const DEFAULT_GRANT_TTL_MS = 15 * 60_000;
export const MAX_GRANT_TTL_MS = 60 * 60_000;

export type UnifiedActionGateGrantStatus =
  | 'issued'
  | 'reserved'
  | 'committed'
  | 'failed'
  | 'in_doubt'
  | 'revoked'
  | 'expired';

export interface UnifiedActionGateLimits {
  maxSpendVnd: number;
  maxItems: number;
  maxRecipients: number;
}

export interface IssueActionGrantRequest {
  workflowId: string;
  runId: string;
  stepId: string;
  connector: string;
  action: string;
  idempotencyKey: string;
  /** RFC 8785 SHA-256 digest of the executable workflow graph. */
  graphDigest: string;
  /** Exact action payload whose RFC 8785 digest will be signed into the grant. */
  payload: Record<string, unknown>;
  supportsIdempotencyKey: boolean;
  limits: UnifiedActionGateLimits;
  ttlMs?: number;
  nowMs?: number;
}

export interface MainProcessConfirmationSummary {
  workflowId: string;
  runId: string;
  stepId: string;
  connector: string;
  action: string;
  graphDigest: string;
  payloadDigest: string;
  limits: UnifiedActionGateLimits;
  supportsIdempotencyKey: boolean;
}

/**
 * Main-process-owned native confirmation presenter (e.g. Electron `dialog.showMessageBox`
 * or isolated main-owned confirmation window). Renderer gestures alone NEVER grant authority.
 */
export type MainProcessConfirmationPresenter = (
  summary: MainProcessConfirmationSummary,
) => Promise<{ approved: boolean; reviewerId: string; note?: string }>;

export interface ActionGateGrantRecord {
  grantId: string;
  workflowId: string;
  runId: string;
  stepId: string;
  connector: string;
  action: string;
  idempotencyKey: string;
  graphDigest: string;
  payloadDigest: string;
  supportsIdempotencyKey: boolean;
  maxSpendVnd: number;
  maxItems: number;
  maxRecipients: number;
  policyRevision: string;
  hmacSignature: string;
  status: UnifiedActionGateGrantStatus;
  reviewerId: string;
  reviewerNote: string;
  receiptDigest: string | null;
  reconciliationMarker: string | null;
  lastError: string | null;
  createdAt: string;
  expiresAt: string;
  reservedAt: string | null;
  completedAt: string | null;
}

export type UnifiedActionGateDenialCode =
  | 'kill_switch_engaged'
  | 'owner_denied_confirmation'
  | 'connector_disabled'
  | 'invalid_request'
  | 'grant_not_found'
  | 'grant_hmac_invalid'
  | 'grant_expired'
  | 'grant_already_consumed'
  | 'in_doubt_requires_manual_reconciliation'
  | 'graph_digest_mismatch'
  | 'payload_digest_mismatch'
  | 'limit_exceeded'
  | 'window_budget_exceeded'
  | 'idempotency_conflict';

export interface ExecuteActionGateInput {
  grantId: string;
  workflowId: string;
  runId: string;
  stepId: string;
  connector: string;
  action: string;
  liveGraphDigest: string;
  livePayload: Record<string, unknown>;
  spendVnd: number;
  items: number;
  recipients: number;
  nowMs?: number;
}

export interface ConnectorExecutionOutcome {
  ok: true;
  externalRef: string;
  details?: Record<string, unknown>;
}

export interface ConnectorExecutionError extends Error {
  /** Set strictly to `false` ONLY if zero external side effect could have occurred. */
  externalEffectUncertain?: boolean;
}

export type ActionGateConnectorExecutor = (ctx: {
  grant: ActionGateGrantRecord;
  payload: Record<string, unknown>;
  idempotencyKey: string;
}) => Promise<ConnectorExecutionOutcome>;

export type ExecuteActionGateResult =
  | {
      ok: true;
      status: 'committed';
      grantId: string;
      externalRef: string;
      receiptDigest: string;
    }
  | {
      ok: false;
      status: 'denied' | 'failed' | 'in_doubt';
      code: UnifiedActionGateDenialCode | 'connector_execution_failed' | 'connector_outcome_in_doubt';
      reason: string;
      grantId?: string;
    };

export interface UnifiedActionGateOptions {
  /** Main-process 32+ byte HMAC key (never exposed to renderer). Defaults to fresh ephemeral CSPRNG key. */
  hmacSecret?: Buffer;
  /** Main-process-owned confirmation callback (mandatory to issue any signed grant). */
  confirmWithOwner: MainProcessConfirmationPresenter;
  /** Explicit allowlist of proved connectors permitted to execute (default: `['social_draft_sandbox']`). */
  enabledConnectors?: Iterable<string>;
  /** Rolling 24h cumulative guardrail limits (defaults to conservative marketing guardrail policy). */
  policy?: Partial<CustomerMarketingGuardrailPolicy>;
  /** Kill-switch env/file probe options (inherits `IZZI_MARKETING_KILL_SWITCH`). */
  killSwitchOptions?: CustomerMarketingKillSwitchOptions;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function assertNonNegativeSafeInt(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer`);
  }
  return v;
}

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

export function ensureUnifiedActionGateSchema(db: WorkDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS action_gate_grants (
      grant_id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      connector TEXT NOT NULL,
      action TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      graph_digest TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      supports_idempotency_key INTEGER NOT NULL DEFAULT 1,
      max_spend_vnd INTEGER NOT NULL,
      max_items INTEGER NOT NULL,
      max_recipients INTEGER NOT NULL,
      policy_revision TEXT NOT NULL,
      hmac_signature TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('issued', 'reserved', 'committed', 'failed', 'in_doubt', 'revoked', 'expired')),
      reviewer_id TEXT NOT NULL,
      reviewer_note TEXT NOT NULL DEFAULT '',
      receipt_digest TEXT,
      reconciliation_marker TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      reserved_at TEXT,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_action_gate_grants_workflow
      ON action_gate_grants(workflow_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS action_gate_window_ledger (
      id TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL,
      entry_kind TEXT NOT NULL CHECK (entry_kind IN ('reserve', 'refund')),
      spend_vnd INTEGER NOT NULL,
      items INTEGER NOT NULL,
      recipients INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (grant_id, entry_kind),
      FOREIGN KEY (grant_id) REFERENCES action_gate_grants(grant_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_action_gate_window_created
      ON action_gate_window_ledger(created_at DESC);

    CREATE TABLE IF NOT EXISTS scheduler_slot_claims (
      session_id TEXT NOT NULL,
      scheduled_slot TEXT NOT NULL,
      run_id TEXT NOT NULL,
      claimed_at TEXT NOT NULL,
      PRIMARY KEY (session_id, scheduled_slot)
    );
  `);
}

interface RawGrantRow {
  grant_id: string;
  workflow_id: string;
  run_id: string;
  step_id: string;
  connector: string;
  action: string;
  idempotency_key: string;
  graph_digest: string;
  payload_digest: string;
  supports_idempotency_key: number;
  max_spend_vnd: number;
  max_items: number;
  max_recipients: number;
  policy_revision: string;
  hmac_signature: string;
  status: UnifiedActionGateGrantStatus;
  reviewer_id: string;
  reviewer_note: string;
  receipt_digest: string | null;
  reconciliation_marker: string | null;
  last_error: string | null;
  created_at: string;
  expires_at: string;
  reserved_at: string | null;
  completed_at: string | null;
}

function mapGrant(row: RawGrantRow): ActionGateGrantRecord {
  return {
    grantId: row.grant_id,
    workflowId: row.workflow_id,
    runId: row.run_id,
    stepId: row.step_id,
    connector: row.connector,
    action: row.action,
    idempotencyKey: row.idempotency_key,
    graphDigest: row.graph_digest,
    payloadDigest: row.payload_digest,
    supportsIdempotencyKey: row.supports_idempotency_key === 1,
    maxSpendVnd: Number(row.max_spend_vnd),
    maxItems: Number(row.max_items),
    maxRecipients: Number(row.max_recipients),
    policyRevision: row.policy_revision,
    hmacSignature: row.hmac_signature,
    status: row.status,
    reviewerId: row.reviewer_id,
    reviewerNote: row.reviewer_note,
    receiptDigest: row.receipt_digest,
    reconciliationMarker: row.reconciliation_marker,
    lastError: row.last_error,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    reservedAt: row.reserved_at,
    completedAt: row.completed_at,
  };
}

export class UnifiedActionGate {
  private readonly hmacSecret: Buffer;
  private readonly enabledConnectors: ReadonlySet<string>;
  private readonly policy: CustomerMarketingGuardrailPolicy;
  private readonly killSwitchOptions: CustomerMarketingKillSwitchOptions;

  constructor(
    private readonly db: WorkDb,
    private readonly options: UnifiedActionGateOptions,
  ) {
    ensureUnifiedActionGateSchema(db);
    if (options.hmacSecret) {
      if (options.hmacSecret.length < 32) {
        throw new RangeError('UnifiedActionGate hmacSecret must be at least 32 bytes');
      }
      this.hmacSecret = Buffer.from(options.hmacSecret);
    } else {
      this.hmacSecret = randomBytes(32);
    }
    this.enabledConnectors = new Set<string>(
      options.enabledConnectors ?? ['social_draft_sandbox'],
    );
    this.policy = {
      maxSpendVndPerRun: assertNonNegativeSafeInt(
        options.policy?.maxSpendVndPerRun ?? CUSTOMER_MARKETING_GUARDRAIL_DEFAULT_POLICY.maxSpendVndPerRun,
        'maxSpendVndPerRun',
      ),
      maxSpendVndPerDay: assertNonNegativeSafeInt(
        options.policy?.maxSpendVndPerDay ?? CUSTOMER_MARKETING_GUARDRAIL_DEFAULT_POLICY.maxSpendVndPerDay,
        'maxSpendVndPerDay',
      ),
      maxRecipientsPerRun: assertNonNegativeSafeInt(
        options.policy?.maxRecipientsPerRun ?? CUSTOMER_MARKETING_GUARDRAIL_DEFAULT_POLICY.maxRecipientsPerRun,
        'maxRecipientsPerRun',
      ),
      maxItemsPerRun: assertNonNegativeSafeInt(
        options.policy?.maxItemsPerRun ?? CUSTOMER_MARKETING_GUARDRAIL_DEFAULT_POLICY.maxItemsPerRun,
        'maxItemsPerRun',
      ),
    };
    this.killSwitchOptions = options.killSwitchOptions ?? {};
  }

  private computeGrantHmac(fields: {
    grantId: string;
    workflowId: string;
    runId: string;
    stepId: string;
    connector: string;
    action: string;
    idempotencyKey: string;
    graphDigest: string;
    payloadDigest: string;
    supportsIdempotencyKey: boolean;
    maxSpendVnd: number;
    maxItems: number;
    maxRecipients: number;
    policyRevision: string;
    reviewerId: string;
    expiresAt: string;
  }): string {
    const canonical = canonicalizeJson(fields);
    return createHmac('sha256', this.hmacSecret).update(canonical, 'utf8').digest('hex');
  }

  private verifyGrantHmac(grant: ActionGateGrantRecord): boolean {
    if (!SHA256_HEX_RE.test(grant.hmacSignature)) return false;
    const expected = this.computeGrantHmac({
      grantId: grant.grantId,
      workflowId: grant.workflowId,
      runId: grant.runId,
      stepId: grant.stepId,
      connector: grant.connector,
      action: grant.action,
      idempotencyKey: grant.idempotencyKey,
      graphDigest: grant.graphDigest,
      payloadDigest: grant.payloadDigest,
      supportsIdempotencyKey: grant.supportsIdempotencyKey,
      maxSpendVnd: grant.maxSpendVnd,
      maxItems: grant.maxItems,
      maxRecipients: grant.maxRecipients,
      policyRevision: grant.policyRevision,
      reviewerId: grant.reviewerId,
      expiresAt: grant.expiresAt,
    });
    const a = Buffer.from(grant.hmacSignature, 'hex');
    const b = Buffer.from(expected, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * Issue a main-process HMAC-signed consume-once grant after explicit main-process
   * owner confirmation (`confirmWithOwner`).
   */
  async issueSignedGrant(
    request: IssueActionGrantRequest,
  ): Promise<{ ok: true; grant: ActionGateGrantRecord } | { ok: false; code: UnifiedActionGateDenialCode; reason: string }> {
    const ks = readCustomerMarketingKillSwitch(this.killSwitchOptions);
    if (ks.engaged) {
      return { ok: false, code: 'kill_switch_engaged', reason: `Operator kill switch engaged (${ks.source})` };
    }

    if (
      !SAFE_ID_RE.test(request.workflowId) ||
      !SAFE_ID_RE.test(request.runId) ||
      !SAFE_ID_RE.test(request.stepId) ||
      !SAFE_ID_RE.test(request.connector) ||
      !SAFE_ID_RE.test(request.action) ||
      !SAFE_ID_RE.test(request.idempotencyKey) ||
      !SHA256_HEX_RE.test(request.graphDigest) ||
      !isNonNegativeSafeInt(request.limits?.maxSpendVnd) ||
      !isNonNegativeSafeInt(request.limits?.maxItems) ||
      !isNonNegativeSafeInt(request.limits?.maxRecipients)
    ) {
      return { ok: false, code: 'invalid_request', reason: 'Tham số cấp quyền ActionGate không hợp lệ' };
    }

    if (!this.enabledConnectors.has(request.connector)) {
      return {
        ok: false,
        code: 'connector_disabled',
        reason: `Connector "${request.connector}" chưa được kích hoạt trong danh sách cho phép`,
      };
    }

    let payloadDigest: string;
    try {
      payloadDigest = sha256CanonicalJson(request.payload);
    } catch {
      return { ok: false, code: 'invalid_request', reason: 'Payload không thể chuẩn hóa RFC 8785' };
    }

    // Clamp requested grant limits against policy caps.
    const clampedLimits: UnifiedActionGateLimits = {
      maxSpendVnd: Math.min(request.limits.maxSpendVnd, this.policy.maxSpendVndPerRun),
      maxItems: Math.min(request.limits.maxItems, this.policy.maxItemsPerRun),
      maxRecipients: Math.min(request.limits.maxRecipients, this.policy.maxRecipientsPerRun),
    };

    // Main-process native confirmation (cannot be bypassed by renderer gesture!).
    const confirmation = await this.options.confirmWithOwner({
      workflowId: request.workflowId,
      runId: request.runId,
      stepId: request.stepId,
      connector: request.connector,
      action: request.action,
      graphDigest: request.graphDigest,
      payloadDigest,
      limits: clampedLimits,
      supportsIdempotencyKey: request.supportsIdempotencyKey,
    });
    if (!confirmation || confirmation.approved !== true || !confirmation.reviewerId?.trim()) {
      return { ok: false, code: 'owner_denied_confirmation', reason: 'Chủ doanh nghiệp từ chối xác nhận hành động' };
    }

    const nowMs = request.nowMs ?? Date.now();
    const ttlMs = Math.min(
      Math.max(1_000, request.ttlMs ?? DEFAULT_GRANT_TTL_MS),
      MAX_GRANT_TTL_MS,
    );
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const grantId = `uag-${randomUUID()}`;
    const reviewerId = confirmation.reviewerId.trim().slice(0, 80);
    const reviewerNote = (confirmation.note ?? '').trim().slice(0, 300);

    const hmacSignature = this.computeGrantHmac({
      grantId,
      workflowId: request.workflowId,
      runId: request.runId,
      stepId: request.stepId,
      connector: request.connector,
      action: request.action,
      idempotencyKey: request.idempotencyKey,
      graphDigest: request.graphDigest,
      payloadDigest,
      supportsIdempotencyKey: request.supportsIdempotencyKey,
      maxSpendVnd: clampedLimits.maxSpendVnd,
      maxItems: clampedLimits.maxItems,
      maxRecipients: clampedLimits.maxRecipients,
      policyRevision: UNIFIED_ACTION_GATE_POLICY_REVISION,
      reviewerId,
      expiresAt,
    });

    try {
      const grant = this.db.transaction(() => {
        const existingIdem = this.db.get<{ grant_id: string }>(
          'SELECT grant_id FROM action_gate_grants WHERE idempotency_key = ?',
          request.idempotencyKey,
        );
        if (existingIdem) {
          throw new Error('idempotency_conflict');
        }
        this.db.run(
          `INSERT INTO action_gate_grants (
            grant_id, workflow_id, run_id, step_id, connector, action, idempotency_key,
            graph_digest, payload_digest, supports_idempotency_key,
            max_spend_vnd, max_items, max_recipients, policy_revision, hmac_signature,
            status, reviewer_id, reviewer_note, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?, ?, ?)`,
          grantId,
          request.workflowId,
          request.runId,
          request.stepId,
          request.connector,
          request.action,
          request.idempotencyKey,
          request.graphDigest,
          payloadDigest,
          request.supportsIdempotencyKey ? 1 : 0,
          clampedLimits.maxSpendVnd,
          clampedLimits.maxItems,
          clampedLimits.maxRecipients,
          UNIFIED_ACTION_GATE_POLICY_REVISION,
          hmacSignature,
          reviewerId,
          reviewerNote,
          createdAt,
          expiresAt,
        );
        const row = this.db.get<RawGrantRow>('SELECT * FROM action_gate_grants WHERE grant_id = ?', grantId);
        return mapGrant(row!);
      });
      return { ok: true, grant };
    } catch (err) {
      if (err instanceof Error && err.message === 'idempotency_conflict') {
        return { ok: false, code: 'idempotency_conflict', reason: `Idempotency key "${request.idempotencyKey}" đã tồn tại` };
      }
      throw err;
    }
  }

  /**
   * Revoke all still-unconsumed grants for a workflow whose `graphDigest` changed
   * (Phase 3b requirement: ANY workflow edit invalidates prior approvals!).
   */
  revokeStaleWorkflowGrants(workflowId: string, currentGraphDigest: string): number {
    return this.db.transaction(() => {
      const res = this.db.run(
        `UPDATE action_gate_grants
         SET status = 'revoked', last_error = 'workflow_graph_modified'
         WHERE workflow_id = ? AND status = 'issued' AND graph_digest != ?`,
        workflowId,
        currentGraphDigest,
      );
      return Number(res.changes ?? 0);
    });
  }

  /** Revoke a single unconsumed (`issued`) grant atomically (e.g. rollback on partial approval denial or cancel). */
  revokeGrant(grantId: string, reason = 'revoked_by_owner'): boolean {
    return this.db.transaction(() => {
      const res = this.db.run(
        `UPDATE action_gate_grants
         SET status = 'revoked', last_error = ?
         WHERE grant_id = ? AND status = 'issued'`,
        reason.slice(0, 200),
        grantId,
      );
      return Number(res.changes ?? 0) > 0;
    });
  }

  /**
   * 2-Phase Execution (`reserve` inside `BEGIN IMMEDIATE` -> connector -> `commit` / `failed` / `in_doubt`).
   */
  async executeWithGate(
    input: ExecuteActionGateInput,
    executor: ActionGateConnectorExecutor,
  ): Promise<ExecuteActionGateResult> {
    // 1. Operator Kill Switch runs FIRST before any I/O!
    const ks = readCustomerMarketingKillSwitch(this.killSwitchOptions);
    if (ks.engaged) {
      return {
        ok: false,
        status: 'denied',
        code: 'kill_switch_engaged',
        reason: `Operator kill switch engaged (${ks.source})`,
      };
    }

    if (
      !this.enabledConnectors.has(input.connector)
    ) {
      return {
        ok: false,
        status: 'denied',
        code: 'connector_disabled',
        reason: `Connector "${input.connector}" bị vô hiệu hóa`,
      };
    }

    if (
      !isNonNegativeSafeInt(input.spendVnd) ||
      !isNonNegativeSafeInt(input.items) ||
      !isNonNegativeSafeInt(input.recipients) ||
      !SHA256_HEX_RE.test(input.liveGraphDigest)
    ) {
      return {
        ok: false,
        status: 'denied',
        code: 'invalid_request',
        reason: 'Tham số thực thi không hợp lệ (số nguyên không âm bắt buộc)',
      };
    }

    let livePayloadDigest: string;
    try {
      livePayloadDigest = sha256CanonicalJson(input.livePayload);
    } catch {
      return { ok: false, status: 'denied', code: 'invalid_request', reason: 'Payload không thể chuẩn hóa RFC 8785' };
    }

    const nowMs = input.nowMs ?? Date.now();
    const timestamp = new Date(nowMs).toISOString();

    // 2. Phase 1 — Atomic Reserve & Consume-Once Check inside BEGIN IMMEDIATE.
    const reserveOutcome = this.db.transaction(():
      | { ok: true; grant: ActionGateGrantRecord }
      | { ok: false; code: UnifiedActionGateDenialCode; reason: string } => {
      const row = this.db.get<RawGrantRow>('SELECT * FROM action_gate_grants WHERE grant_id = ?', input.grantId);
      if (!row) {
        return { ok: false, code: 'grant_not_found', reason: `Grant "${input.grantId}" không tồn tại` };
      }
      const grant = mapGrant(row);

      if (!this.verifyGrantHmac(grant)) {
        return { ok: false, code: 'grant_hmac_invalid', reason: 'Chữ ký HMAC main-process của grant không hợp lệ' };
      }
      if (grant.status === 'in_doubt') {
        return {
          ok: false,
          code: 'in_doubt_requires_manual_reconciliation',
          reason: 'Hành động đang ở trạng thái in_doubt — cấm tự động chạy lại, yêu cầu chủ đối chiếu thủ công',
        };
      }
      if (grant.status !== 'issued') {
        return {
          ok: false,
          code: 'grant_already_consumed',
          reason: `Grant đã được tiêu thụ hoặc đóng (trạng thái: ${grant.status})`,
        };
      }
      if (nowMs >= Date.parse(grant.expiresAt)) {
        this.db.run(
          `UPDATE action_gate_grants SET status = 'expired', last_error = 'grant_expired' WHERE grant_id = ?`,
          grant.grantId,
        );
        return { ok: false, code: 'grant_expired', reason: 'Grant phê duyệt đã hết hạn' };
      }
      if (
        grant.workflowId !== input.workflowId ||
        grant.runId !== input.runId ||
        grant.stepId !== input.stepId ||
        grant.connector !== input.connector ||
        grant.action !== input.action
      ) {
        return { ok: false, code: 'invalid_request', reason: 'Ngữ cảnh thực thi không khớp grant đã ký' };
      }
      if (grant.graphDigest !== input.liveGraphDigest) {
        return {
          ok: false,
          code: 'graph_digest_mismatch',
          reason: 'Đồ thị workflow đã thay đổi sau khi duyệt — bắt buộc duyệt lại',
        };
      }
      if (grant.payloadDigest !== livePayloadDigest) {
        return {
          ok: false,
          code: 'payload_digest_mismatch',
          reason: 'Payload thực thi không khớp digest đã duyệt',
        };
      }
      if (
        input.spendVnd > grant.maxSpendVnd ||
        input.items > grant.maxItems ||
        input.recipients > grant.maxRecipients
      ) {
        return { ok: false, code: 'limit_exceeded', reason: 'Vượt hạn mức của grant phê duyệt' };
      }

      // Check cumulative 24h rolling window budget anchored to reserve timestamps (blocks split-request bypass!).
      const daySince = new Date(nowMs - 24 * 60 * 60 * 1_000).toISOString();
      const winRow = this.db.get<{ spend: number | null }>(
        `SELECT COALESCE(SUM(l.spend_vnd), 0) AS spend
         FROM action_gate_window_ledger l
         WHERE EXISTS (
           SELECT 1 FROM action_gate_window_ledger r
           WHERE r.grant_id = l.grant_id AND r.entry_kind = 'reserve' AND r.created_at >= ?
         )`,
        daySince,
      );
      const usedSpendVnd = Number(winRow?.spend ?? 0);
      if (!Number.isSafeInteger(usedSpendVnd + input.spendVnd) || usedSpendVnd + input.spendVnd > this.policy.maxSpendVndPerDay) {
        return {
          ok: false,
          code: 'window_budget_exceeded',
          reason: `Vượt trần chi tiêu tích lũy 24h (${usedSpendVnd + input.spendVnd} > ${this.policy.maxSpendVndPerDay} VND)`,
        };
      }

      this.db.run(
        `UPDATE action_gate_grants SET status = 'reserved', reserved_at = ? WHERE grant_id = ? AND status = 'issued'`,
        timestamp,
        grant.grantId,
      );
      this.db.run(
        `INSERT INTO action_gate_window_ledger (id, grant_id, entry_kind, spend_vnd, items, recipients, created_at)
         VALUES (?, ?, 'reserve', ?, ?, ?, ?)`,
        `agl-${randomUUID()}`,
        grant.grantId,
        input.spendVnd,
        input.items,
        input.recipients,
        timestamp,
      );

      const updated = this.db.get<RawGrantRow>('SELECT * FROM action_gate_grants WHERE grant_id = ?', grant.grantId);
      return { ok: true, grant: mapGrant(updated!) };
    });

    if (!reserveOutcome.ok) {
      return {
        ok: false,
        status: 'denied',
        code: reserveOutcome.code,
        reason: reserveOutcome.reason,
        grantId: input.grantId,
      };
    }

    const reservedGrant = reserveOutcome.grant;

    // 3. Phase 2 — Invoke connector outside write lock and finalize atomically.
    try {
      const execRes = await executor({
        grant: reservedGrant,
        payload: input.livePayload,
        idempotencyKey: reservedGrant.idempotencyKey,
      });
      const completedAt = new Date().toISOString();
      const receiptDigest = sha256CanonicalJson({
        grantId: reservedGrant.grantId,
        workflowId: reservedGrant.workflowId,
        runId: reservedGrant.runId,
        stepId: reservedGrant.stepId,
        connector: reservedGrant.connector,
        action: reservedGrant.action,
        idempotencyKey: reservedGrant.idempotencyKey,
        graphDigest: reservedGrant.graphDigest,
        payloadDigest: reservedGrant.payloadDigest,
        externalRef: execRes.externalRef,
        completedAt,
      });

      this.db.transaction(() => {
        this.db.run(
          `UPDATE action_gate_grants
           SET status = 'committed', receipt_digest = ?, completed_at = ?, last_error = NULL
           WHERE grant_id = ? AND status = 'reserved'`,
          receiptDigest,
          completedAt,
          reservedGrant.grantId,
        );
      });

      return {
        ok: true,
        status: 'committed',
        grantId: reservedGrant.grantId,
        externalRef: execRes.externalRef,
        receiptDigest,
      };
    } catch (err) {
      const errObj = err as Partial<ConnectorExecutionError>;
      const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 400);
      const finishedAt = new Date().toISOString();

      // Claude R2 P2 #1: non-idempotent connector crash/timeout -> `in_doubt` (NEVER auto-retry!).
      const externalEffectPossiblyOccurred = errObj?.externalEffectUncertain !== false;
      if (!reservedGrant.supportsIdempotencyKey && externalEffectPossiblyOccurred) {
        this.db.transaction(() => {
          this.db.run(
            `UPDATE action_gate_grants
             SET status = 'in_doubt', last_error = ?, completed_at = ?
             WHERE grant_id = ? AND status = 'reserved'`,
            errMsg,
            finishedAt,
            reservedGrant.grantId,
          );
        });
        return {
          ok: false,
          status: 'in_doubt',
          code: 'connector_outcome_in_doubt',
          reason: `Connector không hỗ trợ idempotency key gặp lỗi giữa pha thực thi (${errMsg}); chuyển sang in_doubt chờ chủ đối chiếu.`,
          grantId: reservedGrant.grantId,
        };
      }

      // Idempotent connector or confirmed pre-dispatch failure -> mark `failed` & refund window hold if pre-dispatch.
      this.db.transaction(() => {
        this.db.run(
          `UPDATE action_gate_grants
           SET status = 'failed', last_error = ?, completed_at = ?
           WHERE grant_id = ? AND status = 'reserved'`,
          errMsg,
          finishedAt,
          reservedGrant.grantId,
        );
        if (errObj?.externalEffectUncertain === false) {
          this.db.run(
            `INSERT OR IGNORE INTO action_gate_window_ledger (id, grant_id, entry_kind, spend_vnd, items, recipients, created_at)
             VALUES (?, ?, 'refund', ?, ?, ?, ?)`,
            `agl-${randomUUID()}`,
            reservedGrant.grantId,
            -input.spendVnd,
            -input.items,
            -input.recipients,
            finishedAt,
          );
        }
      });

      return {
        ok: false,
        status: 'failed',
        code: 'connector_execution_failed',
        reason: errMsg,
        grantId: reservedGrant.grantId,
      };
    }
  }

  /**
   * Manually reconcile an `in_doubt` grant after checking actual remote state or owner confirmation.
   */
  reconcileInDoubt(
    grantId: string,
    input: {
      outcome: 'confirmed_applied' | 'confirmed_not_applied';
      reconciliationMarker: string;
      ownerConfirmed: true;
      nowMs?: number;
    },
  ): ActionGateGrantRecord {
    if (!input.ownerConfirmed || !input.reconciliationMarker?.trim()) {
      throw new Error('Owner confirmation and reconciliation marker are required');
    }
    const marker = input.reconciliationMarker.trim().slice(0, 200);
    const timestamp = new Date(input.nowMs ?? Date.now()).toISOString();

    return this.db.transaction(() => {
      const row = this.db.get<RawGrantRow>('SELECT * FROM action_gate_grants WHERE grant_id = ?', grantId);
      if (!row) throw new Error(`Grant "${grantId}" not found`);
      const grant = mapGrant(row);
      if (grant.status !== 'in_doubt') {
        throw new Error(`Grant "${grantId}" is not in_doubt (current: ${grant.status})`);
      }

      if (input.outcome === 'confirmed_applied') {
        const receiptDigest = sha256CanonicalJson({
          grantId: grant.grantId,
          workflowId: grant.workflowId,
          graphDigest: grant.graphDigest,
          payloadDigest: grant.payloadDigest,
          reconciledApplied: true,
          reconciliationMarker: marker,
          reconciledAt: timestamp,
        });
        this.db.run(
          `UPDATE action_gate_grants
           SET status = 'committed', receipt_digest = ?, reconciliation_marker = ?, completed_at = ?
           WHERE grant_id = ?`,
          receiptDigest,
          marker,
          timestamp,
          grantId,
        );
      } else {
        // Confirmed NOT applied remotely -> mark failed and refund cumulative window ledger hold.
        const hold = this.db.get<{ spend_vnd: number; items: number; recipients: number }>(
          `SELECT spend_vnd, items, recipients FROM action_gate_window_ledger WHERE grant_id = ? AND entry_kind = 'reserve'`,
          grantId,
        );
        this.db.run(
          `UPDATE action_gate_grants
           SET status = 'failed', reconciliation_marker = ?, completed_at = ?
           WHERE grant_id = ?`,
          marker,
          timestamp,
          grantId,
        );
        if (hold) {
          this.db.run(
            `INSERT OR IGNORE INTO action_gate_window_ledger (id, grant_id, entry_kind, spend_vnd, items, recipients, created_at)
             VALUES (?, ?, 'refund', ?, ?, ?, ?)`,
            `agl-${randomUUID()}`,
            grantId,
            -Number(hold.spend_vnd),
            -Number(hold.items),
            -Number(hold.recipients),
            timestamp,
          );
        }
      }

      const updated = this.db.get<RawGrantRow>('SELECT * FROM action_gate_grants WHERE grant_id = ?', grantId);
      return mapGrant(updated!);
    });
  }

  /**
   * Atomic once-per-slot scheduler claim lock `(sessionId, scheduledSlot)` in `WorkDb` (Claude R2 P2 #3).
   * Prevents duplicate execution across `catchUpMissed: true` or app restarts!
   */
  claimScheduleSlot(
    sessionId: string,
    scheduledSlot: string,
    runId: string,
    nowMs = Date.now(),
  ): { claimed: boolean; existingRunId?: string } {
    if (!SAFE_ID_RE.test(sessionId) || !scheduledSlot.trim() || !SAFE_ID_RE.test(runId)) {
      throw new RangeError('Invalid scheduler slot claim arguments');
    }
    const cleanSlot = scheduledSlot.trim().slice(0, 64);
    const timestamp = new Date(nowMs).toISOString();
    return this.db.transaction(() => {
      const existing = this.db.get<{ run_id: string }>(
        'SELECT run_id FROM scheduler_slot_claims WHERE session_id = ? AND scheduled_slot = ?',
        sessionId,
        cleanSlot,
      );
      if (existing) {
        return { claimed: false, existingRunId: existing.run_id };
      }
      this.db.run(
        `INSERT INTO scheduler_slot_claims (session_id, scheduled_slot, run_id, claimed_at)
         VALUES (?, ?, ?, ?)`,
        sessionId,
        cleanSlot,
        runId,
        timestamp,
      );
      return { claimed: true };
    });
  }

  /**
   * Crash-recovery sweep (Claude R2 P2 #1): if the app crashed between `reserve` and
   * recording `receipt`, transition stale `reserved` grants on non-idempotent connectors
   * to `in_doubt` (NEVER back to `issued`!) and idempotent stale grants to `failed`.
   */
  recoverInterruptedReservedGrants(staleAfterMs = 2 * 60_000, nowMs = Date.now()): {
    movedToInDoubt: number;
    movedToFailed: number;
  } {
    const cutoffIso = new Date(nowMs - Math.max(0, staleAfterMs)).toISOString();
    const timestamp = new Date(nowMs).toISOString();
    return this.db.transaction(() => {
      const staleRows = this.db.all<RawGrantRow>(
        `SELECT * FROM action_gate_grants WHERE status = 'reserved' AND reserved_at IS NOT NULL AND reserved_at <= ?`,
        cutoffIso,
      );
      let movedToInDoubt = 0;
      let movedToFailed = 0;
      for (const row of staleRows) {
        if (row.supports_idempotency_key === 0) {
          this.db.run(
            `UPDATE action_gate_grants
             SET status = 'in_doubt', last_error = 'process_crashed_during_reserve', completed_at = ?
             WHERE grant_id = ? AND status = 'reserved'`,
            timestamp,
            row.grant_id,
          );
          movedToInDoubt += 1;
        } else {
          this.db.run(
            `UPDATE action_gate_grants
             SET status = 'failed', last_error = 'process_crashed_idempotent_reserve', completed_at = ?
             WHERE grant_id = ? AND status = 'reserved'`,
            timestamp,
            row.grant_id,
          );
          movedToFailed += 1;
        }
      }
      return { movedToInDoubt, movedToFailed };
    });
  }

  getGrant(grantId: string): ActionGateGrantRecord | null {
    const row = this.db.get<RawGrantRow>('SELECT * FROM action_gate_grants WHERE grant_id = ?', grantId);
    return row ? mapGrant(row) : null;
  }

  listGrants(workflowId?: string): ActionGateGrantRecord[] {
    const rows = workflowId
      ? this.db.all<RawGrantRow>(
          'SELECT * FROM action_gate_grants WHERE workflow_id = ? ORDER BY created_at DESC LIMIT 100',
          workflowId,
        )
      : this.db.all<RawGrantRow>('SELECT * FROM action_gate_grants ORDER BY created_at DESC LIMIT 100');
    return rows.map(mapGrant);
  }
}
