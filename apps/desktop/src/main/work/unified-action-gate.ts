/**
 * UnifiedActionGate — 2-Phase Main-Process Signed Action Gate on `WorkDb` (Phase 3a).
 *
 * Security threat model & invariants (fail-closed):
 *  - Threat model: untrusted imported workflow JSON or a compromised renderer process,
 *    with an honest owner clicking main-process native OS confirmation dialogs.
 *    Local SQLite tampering by an attacker WITHOUT main-process memory/safeStorage access
 *    cannot forge a grant HMAC, and monotonic `action_gate_consumed_log` blocks naive
 *    status-flip replay (`committed -> issued`). Full OS-root compromise with safeStorage
 *    decryption access is outside desktop-app boundary.
 *  1. **Main-Process Keyed HMAC (`crypto.createHmac('sha256', mainSecret)`)**:
 *     Signs RFC 8785 canonical grant fields including `destinationOrigin`, `sensitivity`,
 *     effective `supportsIdempotencyKey`, and payload-verified `limits`. Persisted via
 *     Electron `safeStorage` in production (ephemeral CSPRNG fallback only in tests).
 *  2. **Explicit `(connector, action)` Allowlist & Sensitive Egress Guard (P1-1, P1-7)**:
 *     Sandbox connectors (`social_draft_sandbox`, `crm_draft`, `ads_draft`, `ledger_draft`)
 *     can NEVER invoke `webhook_post`. `supportsIdempotencyKey` comes strictly from the
 *     main-process capability registry (`webhook_post` is ALWAYS forced `false`).
 *     External egress of `crm_pii` / `finance_confidential` is denied unless the destination
 *     host is explicitly on `allowedSensitiveEgressHosts`.
 *  3. **Main-Process Native Confirmation on BOTH Issuance AND `in_doubt` Reconciliation (P1-1, P2 #3)**:
 *     Confirmation summary includes `destinationOrigin` + sanitized `payloadPreview`, and
 *     `reconcileInDoubt` enforces main-process native confirmation inside the gate itself
 *     using verified grant facts and a single-line sanitized reconciliation marker.
 *  4. **Payload-Bound Spend/Items/Recipients + Per-Run & 24h Rolling Windows on ALL 3 Axes (P1-6)**:
 *     Extracts monetary/item/recipient counts directly from the signed payload (never relying
 *     solely on author-declared estimates) and enforces cumulative caps per run AND per 24h
 *     across spend, items, and recipients.
 *  5. **Consume-Once 2-Phase Reserve -> Execute -> Finalize (`changes === 1` + split try) (P2 #1)**:
 *     Asserts `changes === 1` on finalize, splits executor errors from commit DB errors, and
 *     moves non-idempotent uncertain failures strictly to `in_doubt` (never auto-retried).
 *  6. **Race-Free Atomic Scheduler Slot Claim Lock (`INSERT OR IGNORE`) (P2 #8)**:
 *     `claimScheduleSlot(sessionId, scheduledSlot, runId)` uses atomic `INSERT OR IGNORE`
 *     so cross-process races return `{ claimed: false, existingRunId }` cleanly.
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
import { redactSensitiveText } from '../../shared/secret-pii-gate';
import {
  DEFAULT_CONNECTOR_CAPABILITIES,
  type ConnectorCapabilitySpec,
  type WorkflowSensitivity,
} from '../../shared/workflow-types';
import { sha256CanonicalJson } from '../security/canonical-hash';
import { maxDataSensitivity } from '../agent/provider-resolver';
import { tableColumns, type WorkDb } from './work-sqlite';

export const UNIFIED_ACTION_GATE_POLICY_REVISION = 'uag-v2' as const;
export const DEFAULT_GRANT_TTL_MS = 15 * 60_000;
export const MAX_GRANT_TTL_MS = 60 * 60_000;
export const DEFAULT_MAX_ITEMS_PER_DAY = 50;
export const DEFAULT_MAX_RECIPIENTS_PER_DAY = 100;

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

export interface UnifiedActionGatePolicy extends CustomerMarketingGuardrailPolicy {
  maxItemsPerDay: number;
  maxRecipientsPerDay: number;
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
  /** Ignored for registered connectors & webhook_post — capability registry is authoritative (P1-7). */
  supportsIdempotencyKey?: boolean;
  /** Destination HTTPS origin for external network actions (e.g. `https://hooks.example.com`), or null for local sandboxes. */
  destinationOrigin?: string | null;
  /** Effective sticky data sensitivity class for egress checks. */
  sensitivity?: WorkflowSensitivity;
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
  destinationOrigin: string | null;
  sensitivity: WorkflowSensitivity;
  payloadPreview: string;
  graphDigest: string;
  payloadDigest: string;
  limits: UnifiedActionGateLimits;
  supportsIdempotencyKey: boolean;
}

export interface MainProcessReconcileSummary {
  grantId: string;
  workflowId: string;
  connector: string;
  action: string;
  destinationOrigin: string | null;
  maxSpendVnd: number;
  maxItems: number;
  maxRecipients: number;
  lastError: string | null;
  outcome: 'confirmed_applied' | 'confirmed_not_applied';
  reconciliationMarker: string;
}

/**
 * Main-process-owned native confirmation presenter (e.g. Electron `dialog.showMessageBox`).
 * Renderer gestures alone NEVER grant authority.
 */
export type MainProcessConfirmationPresenter = (
  summary: MainProcessConfirmationSummary,
) => Promise<{ approved: boolean; reviewerId: string; note?: string }>;

/**
 * Main-process-owned native confirmation presenter for `in_doubt` manual reconciliation (P2 #3).
 */
export type MainProcessReconcilePresenter = (
  summary: MainProcessReconcileSummary,
) => Promise<boolean>;

export interface ActionGateGrantRecord {
  grantId: string;
  workflowId: string;
  runId: string;
  stepId: string;
  connector: string;
  action: string;
  destinationOrigin: string | null;
  sensitivity: WorkflowSensitivity;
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

/** Renderer-safe DTO omitting main-process `hmacSignature` (P2 #10). */
export type PublicActionGateGrantRecord = Omit<ActionGateGrantRecord, 'hmacSignature'>;

export type UnifiedActionGateDenialCode =
  | 'kill_switch_engaged'
  | 'owner_denied_confirmation'
  | 'connector_disabled'
  | 'connector_action_not_allowed'
  | 'sensitive_egress_blocked'
  | 'invalid_request'
  | 'grant_not_found'
  | 'grant_hmac_invalid'
  | 'grant_expired'
  | 'grant_already_consumed'
  | 'in_doubt_requires_manual_reconciliation'
  | 'graph_digest_mismatch'
  | 'payload_digest_mismatch'
  | 'destination_origin_mismatch'
  | 'limit_exceeded'
  | 'run_budget_exceeded'
  | 'window_budget_exceeded'
  | 'idempotency_conflict'
  | 'finalize_conflict';

export interface ExecuteActionGateInput {
  grantId: string;
  workflowId: string;
  runId: string;
  stepId: string;
  connector: string;
  action: string;
  destinationOrigin?: string | null;
  sensitivity?: WorkflowSensitivity;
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
      code:
        | UnifiedActionGateDenialCode
        | 'connector_execution_failed'
        | 'connector_outcome_in_doubt'
        | 'commit_record_failed';
      reason: string;
      grantId?: string;
    };

export interface UnifiedActionGateOptions {
  /** Main-process 32+ byte HMAC key (never exposed to renderer). Prefer Electron safeStorage persisted key. */
  hmacSecret?: Buffer;
  /** Main-process-owned confirmation callback (mandatory to issue any signed grant). */
  confirmWithOwner: MainProcessConfirmationPresenter;
  /** Main-process-owned confirmation callback for `in_doubt` reconciliation (mandatory inside `reconcileInDoubt`). */
  confirmReconcileWithOwner?: MainProcessReconcilePresenter;
  /**
   * Explicit allowlist of enabled `(connector, action)` pairs formatted as `"<connector>:<action>"`.
   * Defaults to the 4 built-in safe draft sandbox pairs (P1-1, P2 #11).
   */
  enabledConnectorActions?: Iterable<string>;
  /**
   * Convenience allowlist of enabled connector IDs; each ID is expanded strictly via
   * `connectorCapabilities[id].allowedActions` (NEVER grants arbitrary actions to a sandbox connector!).
   */
  enabledConnectors?: Iterable<string>;
  /** Optional additional main-process connector capability definitions (merged onto DEFAULT_CONNECTOR_CAPABILITIES). */
  connectorCapabilities?: Readonly<Record<string, ConnectorCapabilitySpec>>;
  /** Explicit owner allowlist of destination hostnames permitted to receive `crm_pii` / `finance_confidential` egress (P1-1). */
  allowedSensitiveEgressHosts?: Iterable<string>;
  /** Rolling 24h & per-run guardrail limits. */
  policy?: Partial<UnifiedActionGatePolicy>;
  /** Kill-switch env/file probe options (inherits `IZZI_MARKETING_KILL_SWITCH`). */
  killSwitchOptions?: CustomerMarketingKillSwitchOptions;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VALID_SENSITIVITIES = new Set<WorkflowSensitivity>(['general', 'internal', 'crm_pii', 'finance_confidential']);
const SENSITIVE_EGRESS_CLASSES = new Set<WorkflowSensitivity>(['crm_pii', 'finance_confidential']);

const SPEND_PAYLOAD_KEYS_NORM = new Set([
  'spendvnd',
  'amountvnd',
  'amount',
  'budgetvnd',
  'totalvnd',
  'costvnd',
  'spend',
  'budget',
  'dailybudget',
  'price',
  'cost',
  'total',
]);
const ITEM_PAYLOAD_KEYS_NORM = new Set(['items', 'itemcount', 'drafts', 'posts']);
const RECIPIENT_PAYLOAD_KEYS_NORM = new Set(['recipients', 'recipientcount', 'emails', 'to', 'targets']);
const MAX_PAYLOAD_METRIC_DEPTH = 6;
const MAX_PAYLOAD_METRIC_ARRAY_LEN = 100;

function assertNonNegativeSafeInt(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer`);
  }
  return v;
}

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** Sanitize untrusted strings for safe single-line display in native OS dialogs (strips controls + full bidi/invisible spoof chars). */
export function sanitizeSingleLineForDialog(raw: string, maxLen = 200): string {
  return raw
    .replace(/[\r\n\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function buildSanitizedPayloadPreview(payload: Record<string, unknown>): string {
  try {
    return sanitizeSingleLineForDialog(canonicalizeJson(payload), 240);
  } catch {
    return '(không thể xem trước payload)';
  }
}

function normalizeDestinationOrigin(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new RangeError('destinationOrigin must be a string or null');
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new RangeError('destinationOrigin must be a clean https: origin');
  }
  return parsed.origin.toLowerCase();
}

/**
 * Extract cumulative spend, item count, and recipient count directly from a signed payload (P1-6, R2A N1).
 *
 * Fail-closed invariants:
 *  - Sums all matching metric values across the entire payload (never `Math.max`).
 *  - Rejects nesting deeper than `MAX_PAYLOAD_METRIC_DEPTH` (6) and arrays longer than `MAX_PAYLOAD_METRIC_ARRAY_LEN` (100).
 *  - Normalizes keys case-insensitively stripping `_` and `-` (`amount_vnd`, `AmountVnd`, etc.).
 *  - Rejects ANY non-integer / formatted-string (`"1.000.000"`, `"50000000đ"`, `"5e7"`) / boolean / object at metric keys!
 */
export function extractPayloadMetrics(
  payload: unknown,
): { ok: true; spendVnd: number; items: number; recipients: number } | { ok: false; reason: string } {
  let spendVnd = 0;
  let items = 0;
  let recipients = 0;

  const addSafe = (current: number, delta: number, label: string): number | string => {
    const next = current + delta;
    if (!Number.isSafeInteger(next) || next < 0) {
      return `Tràn số nguyên an toàn cho trục ${label}`;
    }
    return next;
  };

  const walk = (val: unknown, depth: number): string | null => {
    if (depth > MAX_PAYLOAD_METRIC_DEPTH) {
      return `Payload vượt quá giới hạn độ sâu lồng nhau (${MAX_PAYLOAD_METRIC_DEPTH})`;
    }
    if (val === null || val === undefined || typeof val !== 'object') return null;
    if (Array.isArray(val)) {
      if (val.length > MAX_PAYLOAD_METRIC_ARRAY_LEN) {
        return `Mảng trong payload vượt quá giới hạn ${MAX_PAYLOAD_METRIC_ARRAY_LEN} phần tử`;
      }
      for (const item of val) {
        const err = walk(item, depth + 1);
        if (err) return err;
      }
      return null;
    }
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const normKey = k.toLowerCase().replace(/[_-]/g, '');
      if (SPEND_PAYLOAD_KEYS_NORM.has(normKey)) {
        if (!isNonNegativeSafeInt(v)) {
          return `Giá trị chi tiêu tại "${k}" phải là số nguyên không âm an toàn (từ chối chuỗi/số thực/đối tượng)`;
        }
        const summed = addSafe(spendVnd, v, 'spendVnd');
        if (typeof summed === 'string') return summed;
        spendVnd = summed;
      } else if (ITEM_PAYLOAD_KEYS_NORM.has(normKey)) {
        if (Array.isArray(v)) {
          if (v.length > MAX_PAYLOAD_METRIC_ARRAY_LEN) {
            return `Mảng mục "${k}" vượt quá giới hạn ${MAX_PAYLOAD_METRIC_ARRAY_LEN} phần tử`;
          }
          const summed = addSafe(items, v.length, 'items');
          if (typeof summed === 'string') return summed;
          items = summed;
        } else if (isNonNegativeSafeInt(v)) {
          const summed = addSafe(items, v, 'items');
          if (typeof summed === 'string') return summed;
          items = summed;
        } else {
          return `Giá trị số mục tại "${k}" phải là số nguyên không âm hoặc mảng`;
        }
      } else if (RECIPIENT_PAYLOAD_KEYS_NORM.has(normKey)) {
        if (Array.isArray(v)) {
          if (v.length > MAX_PAYLOAD_METRIC_ARRAY_LEN) {
            return `Mảng người nhận "${k}" vượt quá giới hạn ${MAX_PAYLOAD_METRIC_ARRAY_LEN} phần tử`;
          }
          const summed = addSafe(recipients, v.length, 'recipients');
          if (typeof summed === 'string') return summed;
          recipients = summed;
        } else if (isNonNegativeSafeInt(v)) {
          const summed = addSafe(recipients, v, 'recipients');
          if (typeof summed === 'string') return summed;
          recipients = summed;
        } else {
          return `Giá trị người nhận tại "${k}" phải là số nguyên không âm hoặc mảng`;
        }
      }
      if (v !== null && typeof v === 'object') {
        const err = walk(v, depth + 1);
        if (err) return err;
      }
    }
    return null;
  };

  const err = walk(payload, 0);
  if (err) return { ok: false, reason: err };
  return { ok: true, spendVnd, items, recipients };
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
      destination_origin TEXT,
      sensitivity TEXT NOT NULL DEFAULT 'general',
      idempotency_key TEXT NOT NULL UNIQUE,
      graph_digest TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      supports_idempotency_key INTEGER NOT NULL DEFAULT 0,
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

    CREATE INDEX IF NOT EXISTS idx_action_gate_grants_run
      ON action_gate_grants(run_id, status);

    CREATE TABLE IF NOT EXISTS action_gate_window_ledger (
      id TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL,
      run_id TEXT NOT NULL DEFAULT '',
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

    CREATE INDEX IF NOT EXISTS idx_action_gate_window_run
      ON action_gate_window_ledger(run_id);

    CREATE TABLE IF NOT EXISTS action_gate_consumed_log (
      grant_id TEXT PRIMARY KEY,
      transition_hmac TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scheduler_slot_claims (
      session_id TEXT NOT NULL,
      scheduled_slot TEXT NOT NULL,
      run_id TEXT NOT NULL,
      claimed_at TEXT NOT NULL,
      PRIMARY KEY (session_id, scheduled_slot)
    );

    CREATE TABLE IF NOT EXISTS scheduler_active_locks (
      session_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      acquired_at TEXT NOT NULL
    );
  `);

  // Non-destructive column upgrades for existing WorkDb files created under uag-v1.
  const grantCols = tableColumns(db, 'action_gate_grants');
  if (!grantCols.has('destination_origin')) {
    db.exec('ALTER TABLE action_gate_grants ADD COLUMN destination_origin TEXT');
  }
  if (!grantCols.has('sensitivity')) {
    db.exec("ALTER TABLE action_gate_grants ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'general'");
  }
  const ledgerCols = tableColumns(db, 'action_gate_window_ledger');
  if (!ledgerCols.has('run_id')) {
    db.exec("ALTER TABLE action_gate_window_ledger ADD COLUMN run_id TEXT NOT NULL DEFAULT ''");
  }
}

interface RawGrantRow {
  grant_id: string;
  workflow_id: string;
  run_id: string;
  step_id: string;
  connector: string;
  action: string;
  destination_origin: string | null;
  sensitivity: WorkflowSensitivity;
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
    destinationOrigin: row.destination_origin ?? null,
    sensitivity: VALID_SENSITIVITIES.has(row.sensitivity) ? row.sensitivity : 'general',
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

export function toPublicGrantRecord(grant: ActionGateGrantRecord): PublicActionGateGrantRecord {
  const { hmacSignature: _redacted, ...rest } = grant;
  void _redacted;
  return {
    ...rest,
    reviewerNote: rest.reviewerNote ? redactSensitiveText(rest.reviewerNote).text : '',
    lastError: rest.lastError ? redactSensitiveText(rest.lastError).text : null,
    reconciliationMarker: rest.reconciliationMarker
      ? redactSensitiveText(rest.reconciliationMarker).text
      : null,
  };
}

const DEFAULT_SAFE_CONNECTOR_ACTIONS = [
  'social_draft_sandbox:social_draft_sandbox',
  'crm_draft:crm_draft',
  'ads_draft:ads_draft',
  'ledger_draft:ledger_draft',
] as const;

export class UnifiedActionGate {
  private readonly hmacSecret: Buffer;
  private readonly capabilities: Readonly<Record<string, ConnectorCapabilitySpec>>;
  private readonly enabledPairs: ReadonlySet<string>;
  private readonly allowedSensitiveEgressHosts: ReadonlySet<string>;
  private readonly policy: UnifiedActionGatePolicy;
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

    const capMap: Record<string, ConnectorCapabilitySpec> = Object.create(null) as Record<
      string,
      ConnectorCapabilitySpec
    >;
    for (const [k, v] of Object.entries(DEFAULT_CONNECTOR_CAPABILITIES)) {
      capMap[k] = v;
    }
    if (options.connectorCapabilities) {
      for (const [k, v] of Object.entries(options.connectorCapabilities)) {
        capMap[k] = v;
      }
    }
    this.capabilities = Object.freeze(capMap);

    const pairSet = new Set<string>();
    if (options.enabledConnectorActions) {
      for (const pair of options.enabledConnectorActions) {
        pairSet.add(pair);
      }
    }
    if (options.enabledConnectors) {
      for (const conn of options.enabledConnectors) {
        const spec = Object.prototype.hasOwnProperty.call(this.capabilities, conn)
          ? this.capabilities[conn]
          : undefined;
        if (spec) {
          for (const act of spec.allowedActions) {
            pairSet.add(`${conn}:${act}`);
          }
        }
      }
    }
    if (!options.enabledConnectorActions && !options.enabledConnectors) {
      for (const pair of DEFAULT_SAFE_CONNECTOR_ACTIONS) {
        pairSet.add(pair);
      }
    }
    this.enabledPairs = pairSet;

    this.allowedSensitiveEgressHosts = new Set<string>(
      [...(options.allowedSensitiveEgressHosts ?? [])].map((h) => h.trim().toLowerCase()).filter(Boolean),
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
      maxItemsPerDay: assertNonNegativeSafeInt(
        options.policy?.maxItemsPerDay ?? DEFAULT_MAX_ITEMS_PER_DAY,
        'maxItemsPerDay',
      ),
      maxRecipientsPerDay: assertNonNegativeSafeInt(
        options.policy?.maxRecipientsPerDay ?? DEFAULT_MAX_RECIPIENTS_PER_DAY,
        'maxRecipientsPerDay',
      ),
    };
    this.killSwitchOptions = options.killSwitchOptions ?? {};
  }

  /** Resolve authoritative main-process capability for `(connector, action)` (P1-1, P1-7, R2B #2). */
  private resolveAuthorizedCapability(
    connector: string,
    action: string,
  ): { ok: true; spec: ConnectorCapabilitySpec; supportsIdempotencyKey: boolean } | { ok: false; code: UnifiedActionGateDenialCode; reason: string } {
    const spec = Object.prototype.hasOwnProperty.call(this.capabilities, connector)
      ? this.capabilities[connector]
      : undefined;
    if (!spec) {
      return {
        ok: false,
        code: 'connector_disabled',
        reason: `Connector "${connector}" không có trong danh mục năng lực main process`,
      };
    }
    if (!spec.allowedActions.includes(action as ConnectorCapabilitySpec['allowedActions'][number])) {
      return {
        ok: false,
        code: 'connector_action_not_allowed',
        reason: `Connector "${connector}" không được phép thực thi hành động "${action}"`,
      };
    }
    if (!this.enabledPairs.has(`${connector}:${action}`)) {
      return {
        ok: false,
        code: 'connector_disabled',
        reason: `Cặp hành động "${connector}:${action}" chưa được kích hoạt trong allowlist`,
      };
    }
    // P1-7: webhook_post is ALWAYS forced non-idempotent regardless of author config.
    const supportsIdempotencyKey = action === 'webhook_post' ? false : spec.supportsIdempotencyKey;
    return { ok: true, spec, supportsIdempotencyKey };
  }

  private checkSensitiveEgress(
    spec: ConnectorCapabilitySpec,
    destinationOrigin: string | null,
    sensitivity: WorkflowSensitivity,
  ): { ok: true } | { ok: false; code: UnifiedActionGateDenialCode; reason: string } {
    if (!spec.isExternalNetwork && destinationOrigin !== null) {
      return {
        ok: false,
        code: 'connector_action_not_allowed',
        reason: `Connector nội bộ "${spec.connector}" cấm truyền destinationOrigin ra mạng ngoài`,
      };
    }
    if (spec.isExternalNetwork && !destinationOrigin) {
      return {
        ok: false,
        code: 'invalid_request',
        reason: `Connector mạng ngoài "${spec.connector}" bắt buộc khai báo destinationOrigin HTTPS`,
      };
    }
    if (spec.isExternalNetwork && destinationOrigin && SENSITIVE_EGRESS_CLASSES.has(sensitivity)) {
      const host = new URL(destinationOrigin).hostname.toLowerCase();
      if (!this.allowedSensitiveEgressHosts.has(host)) {
        return {
          ok: false,
          code: 'sensitive_egress_blocked',
          reason: `Chặn gửi dữ liệu nhạy cảm (${sensitivity}) ra host "${host}" chưa thuộc danh sách allowlist của chủ sở hữu`,
        };
      }
    }
    return { ok: true };
  }

  private computeGrantHmac(fields: {
    grantId: string;
    workflowId: string;
    runId: string;
    stepId: string;
    connector: string;
    action: string;
    destinationOrigin: string | null;
    sensitivity: WorkflowSensitivity;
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

  private computeConsumedHmac(grantId: string, recordedAt: string): string {
    return createHmac('sha256', this.hmacSecret)
      .update(`consumed:${grantId}:${recordedAt}`, 'utf8')
      .digest('hex');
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
      destinationOrigin: grant.destinationOrigin,
      sensitivity: grant.sensitivity,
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

    const capRes = this.resolveAuthorizedCapability(request.connector, request.action);
    if (!capRes.ok) return capRes;

    // R2A N3: Fail closed on omitted sensitivity! External network connectors default to
    // most-restrictive `finance_confidential` (requiring explicit owner egress host allowlist).
    const sensitivity: WorkflowSensitivity =
      request.sensitivity !== undefined
        ? request.sensitivity
        : capRes.spec.isExternalNetwork
          ? 'finance_confidential'
          : 'internal';
    if (!VALID_SENSITIVITIES.has(sensitivity)) {
      return { ok: false, code: 'invalid_request', reason: 'Độ nhạy dữ liệu không hợp lệ' };
    }

    let destinationOrigin: string | null;
    try {
      destinationOrigin = normalizeDestinationOrigin(request.destinationOrigin);
    } catch (err) {
      return { ok: false, code: 'invalid_request', reason: err instanceof Error ? err.message : 'destinationOrigin không hợp lệ' };
    }

    const egressCheck = this.checkSensitiveEgress(capRes.spec, destinationOrigin, sensitivity);
    if (!egressCheck.ok) return egressCheck;

    const extracted = extractPayloadMetrics(request.payload);
    if (!extracted.ok) {
      return { ok: false, code: 'invalid_request', reason: extracted.reason };
    }

    let payloadDigest: string;
    try {
      payloadDigest = sha256CanonicalJson(request.payload);
    } catch {
      return { ok: false, code: 'invalid_request', reason: 'Payload không thể chuẩn hóa RFC 8785' };
    }

    // R2A N2: Requested approval cap is a CEILING (never a floor inflated by payload!).
    const clampedLimits: UnifiedActionGateLimits = {
      maxSpendVnd: Math.min(request.limits.maxSpendVnd, this.policy.maxSpendVndPerRun),
      maxItems: Math.min(request.limits.maxItems, this.policy.maxItemsPerRun),
      maxRecipients: Math.min(request.limits.maxRecipients, this.policy.maxRecipientsPerRun),
    };
    if (
      extracted.spendVnd > clampedLimits.maxSpendVnd ||
      extracted.items > clampedLimits.maxItems ||
      extracted.recipients > clampedLimits.maxRecipients
    ) {
      return {
        ok: false,
        code: 'limit_exceeded',
        reason: `Payload thực tế (${extracted.spendVnd} VND / ${extracted.items} mục / ${extracted.recipients} người nhận) vượt trần phê duyệt (${clampedLimits.maxSpendVnd} VND / ${clampedLimits.maxItems} mục / ${clampedLimits.maxRecipients} người nhận)`,
      };
    }

    // Main-process native confirmation displaying destinationOrigin + payloadPreview + effective limits!
    const confirmation = await this.options.confirmWithOwner({
      workflowId: request.workflowId,
      runId: request.runId,
      stepId: request.stepId,
      connector: request.connector,
      action: request.action,
      destinationOrigin,
      sensitivity,
      payloadPreview: buildSanitizedPayloadPreview(request.payload),
      graphDigest: request.graphDigest,
      payloadDigest,
      limits: clampedLimits,
      supportsIdempotencyKey: capRes.supportsIdempotencyKey,
    });
    const sanitizedReviewerId = confirmation?.reviewerId
      ? sanitizeSingleLineForDialog(confirmation.reviewerId, 80)
      : '';
    if (!confirmation || confirmation.approved !== true || !sanitizedReviewerId) {
      return { ok: false, code: 'owner_denied_confirmation', reason: 'Chủ doanh nghiệp từ chối xác nhận hành động' };
    }

    // Re-check kill switch after blocking on interactive native dialog.
    const ksAfter = readCustomerMarketingKillSwitch(this.killSwitchOptions);
    if (ksAfter.engaged) {
      return { ok: false, code: 'kill_switch_engaged', reason: `Operator kill switch engaged (${ksAfter.source})` };
    }

    const nowMs = request.nowMs ?? Date.now();
    const ttlMs = Math.min(
      Math.max(1_000, request.ttlMs ?? DEFAULT_GRANT_TTL_MS),
      MAX_GRANT_TTL_MS,
    );
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const grantId = `uag-${randomUUID()}`;
    const reviewerId = sanitizedReviewerId;
    const reviewerNote = sanitizeSingleLineForDialog(confirmation.note ?? '', 300);

    const hmacSignature = this.computeGrantHmac({
      grantId,
      workflowId: request.workflowId,
      runId: request.runId,
      stepId: request.stepId,
      connector: request.connector,
      action: request.action,
      destinationOrigin,
      sensitivity,
      idempotencyKey: request.idempotencyKey,
      graphDigest: request.graphDigest,
      payloadDigest,
      supportsIdempotencyKey: capRes.supportsIdempotencyKey,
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
            grant_id, workflow_id, run_id, step_id, connector, action, destination_origin, sensitivity,
            idempotency_key, graph_digest, payload_digest, supports_idempotency_key,
            max_spend_vnd, max_items, max_recipients, policy_revision, hmac_signature,
            status, reviewer_id, reviewer_note, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?, ?, ?)`,
          grantId,
          request.workflowId,
          request.runId,
          request.stepId,
          request.connector,
          request.action,
          destinationOrigin,
          sensitivity,
          request.idempotencyKey,
          request.graphDigest,
          payloadDigest,
          capRes.supportsIdempotencyKey ? 1 : 0,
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
         SET status = 'revoked',
             idempotency_key = idempotency_key || ':revoked:' || grant_id,
             last_error = 'workflow_graph_modified'
         WHERE workflow_id = ? AND status = 'issued' AND graph_digest != ?`,
        workflowId,
        currentGraphDigest,
      );
      return Number(res.changes ?? 0);
    });
  }

  /**
   * Revoke a single unconsumed (`issued`) grant atomically.
   * Frees the unique `idempotency_key` slot ONLY for unconsumed `issued` grants that never executed
   * so rolled-back partial approvals can be cleanly retried with the same `businessKey` (R2B #2).
   */
  revokeGrant(grantId: string, reason = 'revoked_by_owner'): boolean {
    return this.db.transaction(() => {
      const res = this.db.run(
        `UPDATE action_gate_grants
         SET status = 'revoked',
             idempotency_key = idempotency_key || ':revoked:' || grant_id,
             last_error = ?
         WHERE grant_id = ? AND status = 'issued'`,
        sanitizeSingleLineForDialog(reason, 200),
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

    const capRes = this.resolveAuthorizedCapability(input.connector, input.action);
    if (!capRes.ok) {
      return { ok: false, status: 'denied', code: capRes.code, reason: capRes.reason, grantId: input.grantId };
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

    let liveDestinationOrigin: string | null;
    try {
      liveDestinationOrigin = normalizeDestinationOrigin(input.destinationOrigin);
    } catch (err) {
      return {
        ok: false,
        status: 'denied',
        code: 'invalid_request',
        reason: err instanceof Error ? err.message : 'destinationOrigin không hợp lệ',
      };
    }

    const extracted = extractPayloadMetrics(input.livePayload);
    if (!extracted.ok) {
      return { ok: false, status: 'denied', code: 'invalid_request', reason: extracted.reason, grantId: input.grantId };
    }
    const effectiveSpendVnd = Math.max(input.spendVnd, extracted.spendVnd);
    const effectiveItems = Math.max(input.items, extracted.items);
    const effectiveRecipients = Math.max(input.recipients, extracted.recipients);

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

      // Monotonic consumed-log defense against status-flip SQLite tampering (P2 #2).
      const alreadyLogged = this.db.get<{ grant_id: string }>(
        'SELECT grant_id FROM action_gate_consumed_log WHERE grant_id = ?',
        grant.grantId,
      );
      if (grant.status === 'in_doubt') {
        return {
          ok: false,
          code: 'in_doubt_requires_manual_reconciliation',
          reason: 'Hành động đang ở trạng thái in_doubt — cấm tự động chạy lại, yêu cầu chủ đối chiếu thủ công',
        };
      }
      if (grant.status !== 'issued' || alreadyLogged) {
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
      if (grant.destinationOrigin !== liveDestinationOrigin) {
        return {
          ok: false,
          code: 'destination_origin_mismatch',
          reason: 'Origin đích thực thi không khớp origin đã duyệt trong grant',
        };
      }

      // R2A N3 & R2B #8: Always take the MORE restrictive of grant sensitivity and live sensitivity (never downgrade!).
      const liveSens =
        input.sensitivity && VALID_SENSITIVITIES.has(input.sensitivity)
          ? input.sensitivity
          : undefined;
      const effectiveSensitivity = maxDataSensitivity(
        grant.sensitivity,
        liveSens,
      ) as WorkflowSensitivity;
      const egressCheck = this.checkSensitiveEgress(capRes.spec, liveDestinationOrigin, effectiveSensitivity);
      if (!egressCheck.ok) return egressCheck;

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
        effectiveSpendVnd > grant.maxSpendVnd ||
        effectiveItems > grant.maxItems ||
        effectiveRecipients > grant.maxRecipients
      ) {
        return { ok: false, code: 'limit_exceeded', reason: 'Vượt hạn mức của grant phê duyệt (tính theo payload thực tế)' };
      }

      // Per-run cumulative caps across ALL grants in this run_id (P1-6).
      const runRow = this.db.get<{ spend: number | null; items: number | null; recipients: number | null }>(
        `SELECT COALESCE(SUM(spend_vnd), 0) AS spend,
                COALESCE(SUM(items), 0) AS items,
                COALESCE(SUM(recipients), 0) AS recipients
         FROM action_gate_window_ledger
         WHERE run_id = ?`,
        input.runId,
      );
      const runSpend = Number(runRow?.spend ?? 0);
      const runItems = Number(runRow?.items ?? 0);
      const runRecipients = Number(runRow?.recipients ?? 0);
      if (
        !Number.isSafeInteger(runSpend + effectiveSpendVnd) ||
        runSpend + effectiveSpendVnd > this.policy.maxSpendVndPerRun ||
        runItems + effectiveItems > this.policy.maxItemsPerRun ||
        runRecipients + effectiveRecipients > this.policy.maxRecipientsPerRun
      ) {
        return {
          ok: false,
          code: 'run_budget_exceeded',
          reason: `Vượt trần tích lũy trên một lượt chạy (spend=${runSpend + effectiveSpendVnd}/${this.policy.maxSpendVndPerRun}, items=${runItems + effectiveItems}/${this.policy.maxItemsPerRun}, recipients=${runRecipients + effectiveRecipients}/${this.policy.maxRecipientsPerRun})`,
        };
      }

      // Cumulative 24h rolling window across ALL 3 axes anchored to reserve timestamps (P1-6).
      const daySince = new Date(nowMs - 24 * 60 * 60 * 1_000).toISOString();
      const winRow = this.db.get<{ spend: number | null; items: number | null; recipients: number | null }>(
        `SELECT COALESCE(SUM(l.spend_vnd), 0) AS spend,
                COALESCE(SUM(l.items), 0) AS items,
                COALESCE(SUM(l.recipients), 0) AS recipients
         FROM action_gate_window_ledger l
         WHERE EXISTS (
           SELECT 1 FROM action_gate_window_ledger r
           WHERE r.grant_id = l.grant_id AND r.entry_kind = 'reserve' AND r.created_at >= ?
         )`,
        daySince,
      );
      const usedSpendVnd = Number(winRow?.spend ?? 0);
      const usedItems = Number(winRow?.items ?? 0);
      const usedRecipients = Number(winRow?.recipients ?? 0);
      if (
        !Number.isSafeInteger(usedSpendVnd + effectiveSpendVnd) ||
        usedSpendVnd + effectiveSpendVnd > this.policy.maxSpendVndPerDay ||
        usedItems + effectiveItems > this.policy.maxItemsPerDay ||
        usedRecipients + effectiveRecipients > this.policy.maxRecipientsPerDay
      ) {
        return {
          ok: false,
          code: 'window_budget_exceeded',
          reason: `Vượt trần tích lũy 24h (spend=${usedSpendVnd + effectiveSpendVnd}/${this.policy.maxSpendVndPerDay} VND, items=${usedItems + effectiveItems}/${this.policy.maxItemsPerDay}, recipients=${usedRecipients + effectiveRecipients}/${this.policy.maxRecipientsPerDay})`,
        };
      }

      const upd = this.db.run(
        `UPDATE action_gate_grants SET status = 'reserved', reserved_at = ? WHERE grant_id = ? AND status = 'issued'`,
        timestamp,
        grant.grantId,
      );
      if (Number(upd.changes ?? 0) !== 1) {
        return { ok: false, code: 'grant_already_consumed', reason: 'Grant đã bị tiêu thụ đồng thời' };
      }
      this.db.run(
        `INSERT INTO action_gate_consumed_log (grant_id, transition_hmac, recorded_at) VALUES (?, ?, ?)`,
        grant.grantId,
        this.computeConsumedHmac(grant.grantId, timestamp),
        timestamp,
      );
      this.db.run(
        `INSERT INTO action_gate_window_ledger (id, grant_id, run_id, entry_kind, spend_vnd, items, recipients, created_at)
         VALUES (?, ?, ?, 'reserve', ?, ?, ?, ?)`,
        `agl-${randomUUID()}`,
        grant.grantId,
        input.runId,
        effectiveSpendVnd,
        effectiveItems,
        effectiveRecipients,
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

    // 3. Phase 2A — Invoke connector outside write lock (strictly isolated try/catch — P2 #1).
    let execRes: ConnectorExecutionOutcome;
    try {
      execRes = await executor({
        grant: reservedGrant,
        payload: input.livePayload,
        idempotencyKey: reservedGrant.idempotencyKey,
      });
    } catch (err) {
      const errObj = err as Partial<ConnectorExecutionError>;
      const errMsg = sanitizeSingleLineForDialog(err instanceof Error ? err.message : String(err), 400);
      const finishedAt = new Date().toISOString();

      // Non-idempotent connector crash/timeout -> `in_doubt` (NEVER auto-retry!).
      const externalEffectPossiblyOccurred = errObj?.externalEffectUncertain !== false;
      if (!reservedGrant.supportsIdempotencyKey && externalEffectPossiblyOccurred) {
        const moved = this.db.transaction(() => {
          const upd = this.db.run(
            `UPDATE action_gate_grants
             SET status = 'in_doubt', last_error = ?, completed_at = ?
             WHERE grant_id = ? AND status = 'reserved'`,
            errMsg,
            finishedAt,
            reservedGrant.grantId,
          );
          return Number(upd.changes ?? 0);
        });
        return {
          ok: false,
          status: 'in_doubt',
          code: moved === 1 ? 'connector_outcome_in_doubt' : 'finalize_conflict',
          reason:
            moved === 1
              ? `Connector không hỗ trợ idempotency key gặp lỗi giữa pha thực thi (${errMsg}); chuyển sang in_doubt chờ chủ đối chiếu.`
              : `Xung đột trạng thái khi ghi nhận in_doubt cho grant ${reservedGrant.grantId} (có thể đã bị sweep).`,
          grantId: reservedGrant.grantId,
        };
      }

      // Idempotent connector or confirmed pre-dispatch failure -> mark `failed` & refund window hold ONLY if pre-dispatch.
      const moved = this.db.transaction(() => {
        const upd = this.db.run(
          `UPDATE action_gate_grants
           SET status = 'failed', last_error = ?, completed_at = ?
           WHERE grant_id = ? AND status = 'reserved'`,
          errMsg,
          finishedAt,
          reservedGrant.grantId,
        );
        if (Number(upd.changes ?? 0) === 1 && errObj?.externalEffectUncertain === false) {
          this.db.run(
            `INSERT OR IGNORE INTO action_gate_window_ledger (id, grant_id, run_id, entry_kind, spend_vnd, items, recipients, created_at)
             VALUES (?, ?, ?, 'refund', ?, ?, ?, ?)`,
            `agl-${randomUUID()}`,
            reservedGrant.grantId,
            input.runId,
            -effectiveSpendVnd,
            -effectiveItems,
            -effectiveRecipients,
            finishedAt,
          );
        }
        return Number(upd.changes ?? 0);
      });

      return {
        ok: false,
        status: moved === 1 ? 'failed' : 'in_doubt',
        code: moved === 1 ? 'connector_execution_failed' : 'finalize_conflict',
        reason: moved === 1 ? errMsg : `Xung đột trạng thái khi chốt thất bại cho grant ${reservedGrant.grantId}`,
        grantId: reservedGrant.grantId,
      };
    }

    // 4. Phase 2B — Separate commit finalization try/catch asserting `changes === 1` (P2 #1).
    try {
      const completedAt = new Date().toISOString();
      const receiptDigest = sha256CanonicalJson({
        grantId: reservedGrant.grantId,
        workflowId: reservedGrant.workflowId,
        runId: reservedGrant.runId,
        stepId: reservedGrant.stepId,
        connector: reservedGrant.connector,
        action: reservedGrant.action,
        destinationOrigin: reservedGrant.destinationOrigin,
        idempotencyKey: reservedGrant.idempotencyKey,
        graphDigest: reservedGrant.graphDigest,
        payloadDigest: reservedGrant.payloadDigest,
        externalRef: execRes.externalRef,
        completedAt,
      });

      const changes = this.db.transaction(() => {
        const upd = this.db.run(
          `UPDATE action_gate_grants
           SET status = 'committed', receipt_digest = ?, completed_at = ?, last_error = NULL
           WHERE grant_id = ? AND status = 'reserved'`,
          receiptDigest,
          completedAt,
          reservedGrant.grantId,
        );
        return Number(upd.changes ?? 0);
      });

      if (changes !== 1) {
        return {
          ok: false,
          status: 'in_doubt',
          code: 'finalize_conflict',
          reason: `Connector đã thực thi (${execRes.externalRef}) nhưng trạng thái DB của grant ${reservedGrant.grantId} đã bị thay đổi trước khi commit (changes=${changes})`,
          grantId: reservedGrant.grantId,
        };
      }

      return {
        ok: true,
        status: 'committed',
        grantId: reservedGrant.grantId,
        externalRef: execRes.externalRef,
        receiptDigest,
      };
    } catch (commitErr) {
      const msg = sanitizeSingleLineForDialog(
        commitErr instanceof Error ? commitErr.message : String(commitErr),
        300,
      );
      return {
        ok: false,
        status: 'in_doubt',
        code: 'commit_record_failed',
        reason: `Connector đã hoàn tất (${execRes.externalRef}) nhưng lưu biên nhận thất bại: ${msg}`,
        grantId: reservedGrant.grantId,
      };
    }
  }

  /**
   * Manually reconcile an `in_doubt` grant.
   * Enforces main-process native confirmation INSIDE the gate (P2 #3) using real grant facts
   * and a sanitized single-line reconciliation marker AFTER confirming grant is `in_doubt`!
   */
  async reconcileInDoubt(
    grantId: string,
    input: {
      outcome: 'confirmed_applied' | 'confirmed_not_applied';
      reconciliationMarker: string;
      nowMs?: number;
      /** Optional atomic callback invoked inside the SAME SQLite transaction after grant finalization (G1 P2-A). */
      afterGrantUpdatedInTx?: (grant: ActionGateGrantRecord) => void;
    },
  ): Promise<ActionGateGrantRecord> {
    if (!this.options.confirmReconcileWithOwner) {
      throw new Error('Main-process reconciliation presenter is required to reconcile in_doubt grants');
    }
    const cleanMarker = sanitizeSingleLineForDialog(input.reconciliationMarker ?? '', 200);
    if (!cleanMarker) {
      throw new Error('Reconciliation marker is required');
    }

    // Verify existence, valid HMAC, & `in_doubt` status BEFORE showing any native OS dialog!
    const preRow = this.db.get<RawGrantRow>('SELECT * FROM action_gate_grants WHERE grant_id = ?', grantId);
    if (!preRow) throw new Error(`Grant "${grantId}" not found`);
    const preGrant = mapGrant(preRow);
    if (!this.verifyGrantHmac(preGrant)) {
      throw new Error(`Grant "${grantId}" HMAC verification failed; refusing to reconcile tampered grant`);
    }
    if (preGrant.status !== 'in_doubt') {
      throw new Error(`Grant "${grantId}" is not in_doubt (current: ${preGrant.status})`);
    }

    const confirmed = await this.options.confirmReconcileWithOwner({
      grantId: preGrant.grantId,
      workflowId: preGrant.workflowId,
      connector: preGrant.connector,
      action: preGrant.action,
      destinationOrigin: preGrant.destinationOrigin,
      maxSpendVnd: preGrant.maxSpendVnd,
      maxItems: preGrant.maxItems,
      maxRecipients: preGrant.maxRecipients,
      lastError: preGrant.lastError,
      outcome: input.outcome,
      reconciliationMarker: cleanMarker,
    });
    if (!confirmed) {
      throw new Error('Chủ doanh nghiệp từ chối xác nhận đối chiếu in_doubt');
    }

    const timestamp = new Date(input.nowMs ?? Date.now()).toISOString();

    return this.db.transaction(() => {
      const row = this.db.get<RawGrantRow>('SELECT * FROM action_gate_grants WHERE grant_id = ?', grantId);
      if (!row) throw new Error(`Grant "${grantId}" not found`);
      const grant = mapGrant(row);
      if (!this.verifyGrantHmac(grant)) {
        throw new Error(`Grant "${grantId}" HMAC verification failed inside reconcile transaction`);
      }
      if (grant.status !== 'in_doubt') {
        throw new Error(`Grant "${grantId}" is no longer in_doubt (current: ${grant.status})`);
      }

      if (input.outcome === 'confirmed_applied') {
        const receiptDigest = sha256CanonicalJson({
          grantId: grant.grantId,
          workflowId: grant.workflowId,
          graphDigest: grant.graphDigest,
          payloadDigest: grant.payloadDigest,
          reconciledApplied: true,
          reconciliationMarker: cleanMarker,
          reconciledAt: timestamp,
        });
        const upd = this.db.run(
          `UPDATE action_gate_grants
           SET status = 'committed', receipt_digest = ?, reconciliation_marker = ?, completed_at = ?
           WHERE grant_id = ? AND status = 'in_doubt'`,
          receiptDigest,
          cleanMarker,
          timestamp,
          grantId,
        );
        if (Number(upd.changes ?? 0) !== 1) {
          throw new Error(`Concurrent state change while reconciling grant "${grantId}"`);
        }
      } else {
        const hold = this.db.get<{ spend_vnd: number; items: number; recipients: number; run_id: string }>(
          `SELECT spend_vnd, items, recipients, run_id FROM action_gate_window_ledger WHERE grant_id = ? AND entry_kind = 'reserve'`,
          grantId,
        );
        const upd = this.db.run(
          `UPDATE action_gate_grants
           SET status = 'failed', reconciliation_marker = ?, completed_at = ?
           WHERE grant_id = ? AND status = 'in_doubt'`,
          cleanMarker,
          timestamp,
          grantId,
        );
        if (Number(upd.changes ?? 0) !== 1) {
          throw new Error(`Concurrent state change while reconciling grant "${grantId}"`);
        }
        if (hold) {
          this.db.run(
            `INSERT OR IGNORE INTO action_gate_window_ledger (id, grant_id, run_id, entry_kind, spend_vnd, items, recipients, created_at)
             VALUES (?, ?, ?, 'refund', ?, ?, ?, ?)`,
            `agl-${randomUUID()}`,
            grantId,
            hold.run_id || grant.runId,
            -Number(hold.spend_vnd),
            -Number(hold.items),
            -Number(hold.recipients),
            timestamp,
          );
        }
      }

      const updated = this.db.get<RawGrantRow>('SELECT * FROM action_gate_grants WHERE grant_id = ?', grantId);
      const mapped = mapGrant(updated!);
      if (input.afterGrantUpdatedInTx) {
        input.afterGrantUpdatedInTx(mapped);
      }
      return mapped;
    });
  }

  /**
   * Race-free atomic once-per-slot scheduler claim lock `(sessionId, scheduledSlot)` (P2 #8).
   * Uses `INSERT OR IGNORE` + `changes === 1` so concurrent processes never throw a PK violation.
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
      const ins = this.db.run(
        `INSERT OR IGNORE INTO scheduler_slot_claims (session_id, scheduled_slot, run_id, claimed_at)
         VALUES (?, ?, ?, ?)`,
        sessionId,
        cleanSlot,
        runId,
        timestamp,
      );
      if (Number(ins.changes ?? 0) === 1) {
        return { claimed: true };
      }
      const existing = this.db.get<{ run_id: string }>(
        'SELECT run_id FROM scheduler_slot_claims WHERE session_id = ? AND scheduled_slot = ?',
        sessionId,
        cleanSlot,
      );
      return { claimed: false, existingRunId: existing?.run_id };
    });
  }

  /**
   * Atomic cross-process active-run overlap lock per sessionId in WorkDb (P2 #8).
   * Prevents concurrent manual + scheduled runs from racing past `hasRunningScheduledSessionRun`.
   */
  acquireActiveSessionLock(
    sessionId: string,
    runId: string,
    staleAfterMs = 2 * 60 * 60_000,
    nowMs = Date.now(),
  ): { acquired: boolean; existingRunId?: string } {
    if (!SAFE_ID_RE.test(sessionId) || !SAFE_ID_RE.test(runId)) {
      throw new RangeError('Invalid session lock arguments');
    }
    const cutoffIso = new Date(nowMs - Math.max(60_000, staleAfterMs)).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    return this.db.transaction(() => {
      this.db.run(
        'DELETE FROM scheduler_active_locks WHERE session_id = ? AND acquired_at <= ?',
        sessionId,
        cutoffIso,
      );
      const ins = this.db.run(
        'INSERT OR IGNORE INTO scheduler_active_locks (session_id, run_id, acquired_at) VALUES (?, ?, ?)',
        sessionId,
        runId,
        nowIso,
      );
      if (Number(ins.changes ?? 0) === 1) {
        return { acquired: true };
      }
      const existing = this.db.get<{ run_id: string }>(
        'SELECT run_id FROM scheduler_active_locks WHERE session_id = ?',
        sessionId,
      );
      return { acquired: false, existingRunId: existing?.run_id };
    });
  }

  releaseActiveSessionLock(sessionId: string, runId: string): void {
    this.db.transaction(() => {
      this.db.run(
        'DELETE FROM scheduler_active_locks WHERE session_id = ? AND run_id = ?',
        sessionId,
        runId,
      );
    });
  }

  /**
   * Crash-recovery sweep: transitions stale `reserved` grants on non-idempotent connectors
   * to `in_doubt` (NEVER back to `issued`!) and idempotent stale grants to `failed`.
   */
  recoverInterruptedReservedGrants(staleAfterMs = 2 * 60_000, nowMs = Date.now()): {
    movedToInDoubt: number;
    movedToFailed: number;
    inDoubtGrants: Array<{ grantId: string; workflowId: string; runId: string; stepId: string }>;
    failedGrants: Array<{ grantId: string; workflowId: string; runId: string; stepId: string }>;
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
      const inDoubtGrants: Array<{ grantId: string; workflowId: string; runId: string; stepId: string }> = [];
      const failedGrants: Array<{ grantId: string; workflowId: string; runId: string; stepId: string }> = [];
      for (const row of staleRows) {
        if (row.supports_idempotency_key === 0) {
          const upd = this.db.run(
            `UPDATE action_gate_grants
             SET status = 'in_doubt', last_error = 'process_crashed_during_reserve', completed_at = ?
             WHERE grant_id = ? AND status = 'reserved'`,
            timestamp,
            row.grant_id,
          );
          if (Number(upd.changes ?? 0) === 1) {
            movedToInDoubt += 1;
            inDoubtGrants.push({
              grantId: row.grant_id,
              workflowId: row.workflow_id,
              runId: row.run_id,
              stepId: row.step_id,
            });
          }
        } else {
          const upd = this.db.run(
            `UPDATE action_gate_grants
             SET status = 'failed', last_error = 'process_crashed_idempotent_reserve', completed_at = ?
             WHERE grant_id = ? AND status = 'reserved'`,
            timestamp,
            row.grant_id,
          );
          if (Number(upd.changes ?? 0) === 1) {
            movedToFailed += 1;
            failedGrants.push({
              grantId: row.grant_id,
              workflowId: row.workflow_id,
              runId: row.run_id,
              stepId: row.step_id,
            });
            const hold = this.db.get<{ spend_vnd: number; items: number; recipients: number; run_id: string }>(
              `SELECT spend_vnd, items, recipients, run_id FROM action_gate_window_ledger WHERE grant_id = ? AND entry_kind = 'reserve'`,
              row.grant_id,
            );
            if (hold) {
              this.db.run(
                `INSERT OR IGNORE INTO action_gate_window_ledger (id, grant_id, run_id, entry_kind, spend_vnd, items, recipients, created_at)
                 VALUES (?, ?, ?, 'refund', ?, ?, ?, ?)`,
                `agl-${randomUUID()}`,
                row.grant_id,
                hold.run_id || row.run_id,
                -Number(hold.spend_vnd),
                -Number(hold.items),
                -Number(hold.recipients),
                timestamp,
              );
            }
          }
        }
      }
      return { movedToInDoubt, movedToFailed, inDoubtGrants, failedGrants };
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

  /** Indexed run-scoped `in_doubt` existence check (uses `idx_action_gate_grants_run`, never truncated by LIMIT 100). */
  hasInDoubtGrantForRun(runId: string): boolean {
    const row = this.db.get<{ found: number }>(
      `SELECT 1 AS found FROM action_gate_grants WHERE run_id = ? AND status = 'in_doubt' LIMIT 1`,
      runId,
    );
    return row !== null && row !== undefined;
  }

  /** Renderer-safe grant listing with `hmacSignature` stripped (P2 #10). */
  listPublicGrants(workflowId?: string): PublicActionGateGrantRecord[] {
    return this.listGrants(workflowId).map(toPublicGrantRecord);
  }

  /** Dedicated query for `in_doubt` grants (never hidden behind 100 newer committed grants). */
  listInDoubtPublicGrants(limit = 50): PublicActionGateGrantRecord[] {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 200);
    const rows = this.db.all<RawGrantRow>(
      `SELECT * FROM action_gate_grants WHERE status = 'in_doubt' ORDER BY created_at DESC LIMIT ?`,
      safeLimit,
    );
    return rows.map((row) => toPublicGrantRecord(mapGrant(row)));
  }
}
