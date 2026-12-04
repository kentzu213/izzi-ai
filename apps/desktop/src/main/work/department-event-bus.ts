/**
 * DepartmentEventBus — Zero-PII Cross-Department Event Bus on `WorkDb` (Phase 4).
 *
 * Security & privacy invariants (fail-closed):
 *  - Every published event MUST belong to the strict `DEPARTMENT_EVENT_TOPICS` enum.
 *  - Single-read property snapshot eliminates getter TOCTOU between validation & persistence.
 *  - Strict per-topic payload key ALLOWLIST (unknown keys are rejected fail-closed!).
 *  - Recursive PII key denylist (`phone`, `customerName`, `staffNote`, `note`, `email`,
 *    `address`, `cccd`, `fullName`, `messages`, `transcript`, secrets) + prototype-pollution
 *    key rejection + depth > 6 fail-closed!
 *  - String value scanner rejects inline Vietnamese mobile/landline phones (incl. `(+84)` & `/`),
 *    email addresses, 9-19 digit CMND/CCCD/bank accounts (`containsInlinePii`), and API secrets
 *    (`containsSensitiveMaterial`).
 *  - Persists every clean event in append-only `department_events` table (with SQLite
 *    `BEFORE UPDATE`/`BEFORE DELETE` triggers) and supports atomic insertion inside an active
 *    caller SQLite transaction (`prepareEnvelope` + `insertEnvelopeInCurrentTx` + `notifyListeners`).
 *
 * @module main/work/department-event-bus
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  DEPARTMENT_EVENT_TOPICS,
  containsInlinePii,
  isValidIsoDate,
  type DepartmentEventEnvelope,
  type DepartmentEventPayloadMap,
  type DepartmentEventTopic,
} from '../../shared/finance-types';
import { containsSensitiveMaterial } from '../../shared/secret-pii-gate';
import { sha256CanonicalJson } from '../security/canonical-hash';
import type { WorkDb } from './work-sqlite';

const VALID_TOPIC_SET = new Set<string>(DEPARTMENT_EVENT_TOPICS);

/** Strict per-topic allowed keys — ANY key outside this set is rejected fail-closed! */
const ALLOWED_KEYS_BY_TOPIC: Readonly<Record<DepartmentEventTopic, ReadonlySet<string>>> = Object.freeze({
  'crm.deal_won': new Set(['dealId', 'productSku', 'grossAmountVnd', 'cogsVnd', 'channel', 'department']),
  'crm.deal_lost': new Set(['dealId', 'lostReasonCode', 'channel', 'department']),
  'ads.anomaly_detected': new Set(['campaignId', 'platform', 'metric', 'observedRatioBp', 'severity', 'department']),
  'ads.spend_synced': new Set([
    'campaignId',
    'platform',
    'spendVnd',
    'periodDate',
    'fxRateVndPerUsd',
    'fxRateSource',
    'department',
  ]),
  'finance.payment_matched': new Set(['bankTxId', 'orderRef', 'matchedAmountVnd', 'entryId', 'department']),
  'workflow.approval_needed': new Set(['runId', 'workflowId', 'nodeId', 'department']),
});

/** Explicit PII / secret / prototype key blocklist (normalized lowercase without _/-). */
const FORBIDDEN_PII_KEYS_NORM = new Set([
  'phone',
  'phonenumber',
  'mobile',
  'tel',
  'sdt',
  'customername',
  'fullname',
  'clientname',
  'buyername',
  'leadname',
  'email',
  'emailaddress',
  'address',
  'shippingaddress',
  'staffnote',
  'note',
  'notes',
  'cccd',
  'cmnd',
  'idnumber',
  'nationalid',
  'taxcode',
  'bankaccountnumber',
  'message',
  'messages',
  'transcript',
  'password',
  'secret',
  'apikey',
  'token',
  '__proto__',
  'constructor',
  'prototype',
]);

const SAFE_SHORT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/;
const INTERNAL_SYSTEM_UUID_RE =
  /^(?:btx|je|run|evt|wf|wf-run)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SYSTEM_UUID_KEYS = new Set(['bankTxId', 'entryId', 'runId']);
const MAX_PAYLOAD_DEPTH = 6;
const OPAQUE_ID_ALPHABET = 'bcdfghjkmnpqrstvwxyz';
const SAFE_PREFIX_RE = /^[a-z][a-z0-9_-]{0,15}$/;

/**
 * Derive a deterministic one-way Zero-PII entity identifier (`<prefix>-<14 consonants>`)
 * from external IDs (e.g. 18-digit Meta campaign IDs, CRM lead UUIDs, POS shop IDs).
 * Guaranteed digit-free suffix so it NEVER leaks raw external IDs or triggers 9-digit PII false positives.
 */
export function opaqueEventEntityId(prefix: string, ...parts: readonly string[]): string {
  const safePrefix = SAFE_PREFIX_RE.test(prefix) ? prefix : 'ent';
  const digest = createHash('sha256').update(`${safePrefix}\0${parts.join('\0')}`, 'utf8').digest();
  let suffix = '';
  for (let i = 0; i < 14; i++) {
    suffix += OPAQUE_ID_ALPHABET[digest[i]! % OPAQUE_ID_ALPHABET.length];
  }
  return `${safePrefix}-${suffix}`;
}

export interface DepartmentEventPublisher {
  publish<T extends DepartmentEventTopic>(
    topic: T,
    payload: DepartmentEventPayloadMap[T],
  ): DepartmentEventEnvelope<T>;
}

export class ZeroPiiEventValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZeroPiiEventValidationError';
  }
}

/** Single-read recursive clone rejecting accessors/getters, arrays, non-plain prototypes, and depth > MAX_PAYLOAD_DEPTH. */
function snapshotValueOnce(val: unknown, depth: number): unknown {
  if (depth > MAX_PAYLOAD_DEPTH) {
    throw new ZeroPiiEventValidationError('Event payload vượt giới hạn độ sâu lồng nhau');
  }
  if (val === null || val === undefined || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
  if (Array.isArray(val)) {
    throw new ZeroPiiEventValidationError('Sự kiện liên phòng ban chỉ chấp nhận trường phẳng chuẩn hóa (không chứa mảng tự do)');
  }
  if (typeof val !== 'object') {
    throw new ZeroPiiEventValidationError('Kiểu dữ liệu không hợp lệ trong sự kiện');
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) {
    throw new ZeroPiiEventValidationError('Payload sự kiện phải là plain JSON object');
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(val)) {
    const norm = key.toLowerCase().replace(/[_-]/g, '');
    if (FORBIDDEN_PII_KEYS_NORM.has(norm) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new ZeroPiiEventValidationError(`Trường PII/nhạy cảm bị chặn tại Event Bus: "${key}"`);
    }
    const desc = Object.getOwnPropertyDescriptor(val, key);
    if (!desc || !('value' in desc)) {
      throw new ZeroPiiEventValidationError(`Không chấp nhận accessor/getter property "${key}" trong Event Bus`);
    }
    out[key] = snapshotValueOnce(desc.value, depth + 1);
  }
  return out;
}

function scanZeroPiiDeep(val: unknown, depth: number, fieldName?: string): string | null {
  if (depth > MAX_PAYLOAD_DEPTH) {
    return 'Event payload vượt giới hạn độ sâu lồng nhau';
  }
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') {
    if (val.length > 240) return 'Chuỗi trong sự kiện liên phòng ban vượt quá 240 ký tự';
    // System-generated CSPRNG UUIDv4 identifiers (`btx-<uuid>`, `je-<uuid>`, `run-<uuid>`)
    // are opaque internal keys and can randomly contain decimal runs inside their hex groups.
    if (fieldName && SYSTEM_UUID_KEYS.has(fieldName) && INTERNAL_SYSTEM_UUID_RE.test(val)) {
      return null;
    }
    if (containsInlinePii(val)) return 'Phát hiện PII (SĐT/email/mã định danh hoặc số tài khoản) trong nội dung sự kiện';
    if (containsSensitiveMaterial(val)) return 'Phát hiện bí mật hoặc PII bị cấm trong nội dung sự kiện';
    return null;
  }
  if (typeof val === 'number') {
    return Number.isFinite(val) ? null : 'Giá trị số không hữu hạn trong sự kiện';
  }
  if (typeof val === 'boolean') return null;
  if (typeof val === 'object') {
    for (const key of Object.getOwnPropertyNames(val)) {
      const err = scanZeroPiiDeep((val as Record<string, unknown>)[key], depth + 1, key);
      if (err) return err;
    }
    return null;
  }
  return 'Kiểu dữ liệu không hợp lệ trong sự kiện';
}

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** Validate topic + single-read snapshot + strict key allowlist + Zero-PII boundary + typed field checks (fail-closed). */
export function validateZeroPiiDepartmentEvent<T extends DepartmentEventTopic>(
  topic: T,
  payload: unknown,
): DepartmentEventPayloadMap[T] {
  if (typeof topic !== 'string' || !VALID_TOPIC_SET.has(topic)) {
    throw new ZeroPiiEventValidationError(`Topic sự kiện không hợp lệ: "${String(topic)}"`);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ZeroPiiEventValidationError('Payload sự kiện phải là đối tượng phẳng');
  }

  // 1. Single-read immutable snapshot (rejects getters/accessors, arrays, prototype keys, PII keys, depth > 6)
  const rec = snapshotValueOnce(payload, 0) as Record<string, unknown>;

  // 2. Deep Zero-PII & secret value scan on the frozen snapshot
  const piiErr = scanZeroPiiDeep(rec, 0);
  if (piiErr) {
    throw new ZeroPiiEventValidationError(piiErr);
  }

  // 3. Strict per-topic key allowlist (rejects ANY unlisted key!)
  const allowed = ALLOWED_KEYS_BY_TOPIC[topic];
  for (const key of Object.getOwnPropertyNames(rec)) {
    if (!allowed.has(key)) {
      throw new ZeroPiiEventValidationError(`Trường "${key}" không thuộc schema allowlist của topic "${topic}"`);
    }
  }

  // 4. Per-topic strict field validation
  switch (topic) {
    case 'crm.deal_won': {
      if (typeof rec.dealId !== 'string' || !SAFE_SHORT_ID_RE.test(rec.dealId)) {
        throw new ZeroPiiEventValidationError('crm.deal_won: dealId không hợp lệ');
      }
      if (!isNonNegativeSafeInt(rec.grossAmountVnd) || rec.grossAmountVnd <= 0) {
        throw new ZeroPiiEventValidationError('crm.deal_won: grossAmountVnd phải là số nguyên dương');
      }
      if (rec.cogsVnd !== undefined && !isNonNegativeSafeInt(rec.cogsVnd)) {
        throw new ZeroPiiEventValidationError('crm.deal_won: cogsVnd phải là số nguyên không âm');
      }
      if (rec.productSku !== undefined && (typeof rec.productSku !== 'string' || !SAFE_SHORT_ID_RE.test(rec.productSku))) {
        throw new ZeroPiiEventValidationError('crm.deal_won: productSku không hợp lệ');
      }
      if (typeof rec.channel !== 'string' || !SAFE_SHORT_ID_RE.test(rec.channel)) {
        throw new ZeroPiiEventValidationError('crm.deal_won: channel không hợp lệ');
      }
      if (rec.department !== 'sales') {
        throw new ZeroPiiEventValidationError('crm.deal_won: department phải là "sales"');
      }
      break;
    }
    case 'crm.deal_lost': {
      if (typeof rec.dealId !== 'string' || !SAFE_SHORT_ID_RE.test(rec.dealId)) {
        throw new ZeroPiiEventValidationError('crm.deal_lost: dealId không hợp lệ');
      }
      if (typeof rec.lostReasonCode !== 'string' || !SAFE_SHORT_ID_RE.test(rec.lostReasonCode)) {
        throw new ZeroPiiEventValidationError('crm.deal_lost: lostReasonCode không hợp lệ');
      }
      if (typeof rec.channel !== 'string' || !SAFE_SHORT_ID_RE.test(rec.channel)) {
        throw new ZeroPiiEventValidationError('crm.deal_lost: channel không hợp lệ');
      }
      if (rec.department !== 'sales') {
        throw new ZeroPiiEventValidationError('crm.deal_lost: department phải là "sales"');
      }
      break;
    }
    case 'ads.anomaly_detected': {
      if (typeof rec.campaignId !== 'string' || !SAFE_SHORT_ID_RE.test(rec.campaignId)) {
        throw new ZeroPiiEventValidationError('ads.anomaly_detected: campaignId không hợp lệ');
      }
      if (typeof rec.platform !== 'string' || !SAFE_SHORT_ID_RE.test(rec.platform)) {
        throw new ZeroPiiEventValidationError('ads.anomaly_detected: platform không hợp lệ');
      }
      if (typeof rec.metric !== 'string' || !SAFE_SHORT_ID_RE.test(rec.metric)) {
        throw new ZeroPiiEventValidationError('ads.anomaly_detected: metric không hợp lệ');
      }
      if (!isNonNegativeSafeInt(rec.observedRatioBp) || rec.observedRatioBp > 10_000) {
        throw new ZeroPiiEventValidationError('ads.anomaly_detected: observedRatioBp phải nằm trong 0..10000');
      }
      if (rec.severity !== 'warn' && rec.severity !== 'critical') {
        throw new ZeroPiiEventValidationError('ads.anomaly_detected: severity phải là warn|critical');
      }
      if (rec.department !== 'growth') {
        throw new ZeroPiiEventValidationError('ads.anomaly_detected: department phải là "growth"');
      }
      break;
    }
    case 'ads.spend_synced': {
      if (typeof rec.campaignId !== 'string' || !SAFE_SHORT_ID_RE.test(rec.campaignId)) {
        throw new ZeroPiiEventValidationError('ads.spend_synced: campaignId không hợp lệ');
      }
      if (typeof rec.platform !== 'string' || !SAFE_SHORT_ID_RE.test(rec.platform)) {
        throw new ZeroPiiEventValidationError('ads.spend_synced: platform không hợp lệ');
      }
      if (!isNonNegativeSafeInt(rec.spendVnd)) {
        throw new ZeroPiiEventValidationError('ads.spend_synced: spendVnd phải là số nguyên không âm');
      }
      if (typeof rec.periodDate !== 'string' || !isValidIsoDate(rec.periodDate)) {
        throw new ZeroPiiEventValidationError('ads.spend_synced: periodDate phải đúng YYYY-MM-DD');
      }
      if (
        rec.fxRateVndPerUsd !== undefined &&
        (!isNonNegativeSafeInt(rec.fxRateVndPerUsd) || rec.fxRateVndPerUsd < 1_000 || rec.fxRateVndPerUsd > 1_000_000)
      ) {
        throw new ZeroPiiEventValidationError('ads.spend_synced: fxRateVndPerUsd phải nằm trong 1.000..1.000.000');
      }
      if (
        rec.fxRateSource !== undefined &&
        (typeof rec.fxRateSource !== 'string' || !SAFE_SHORT_ID_RE.test(rec.fxRateSource))
      ) {
        throw new ZeroPiiEventValidationError('ads.spend_synced: fxRateSource không hợp lệ');
      }
      if (rec.department !== 'growth') {
        throw new ZeroPiiEventValidationError('ads.spend_synced: department phải là "growth"');
      }
      break;
    }
    case 'finance.payment_matched': {
      if (
        typeof rec.bankTxId !== 'string' ||
        !SAFE_SHORT_ID_RE.test(rec.bankTxId) ||
        typeof rec.orderRef !== 'string' ||
        !SAFE_SHORT_ID_RE.test(rec.orderRef) ||
        typeof rec.entryId !== 'string' ||
        !SAFE_SHORT_ID_RE.test(rec.entryId)
      ) {
        throw new ZeroPiiEventValidationError('finance.payment_matched: mã tham chiếu không hợp lệ');
      }
      if (!isNonNegativeSafeInt(rec.matchedAmountVnd) || rec.matchedAmountVnd <= 0) {
        throw new ZeroPiiEventValidationError('finance.payment_matched: matchedAmountVnd phải là số nguyên dương');
      }
      if (rec.department !== 'finance') {
        throw new ZeroPiiEventValidationError('finance.payment_matched: department phải là "finance"');
      }
      break;
    }
    case 'workflow.approval_needed': {
      if (
        typeof rec.runId !== 'string' ||
        !SAFE_SHORT_ID_RE.test(rec.runId) ||
        typeof rec.workflowId !== 'string' ||
        !SAFE_SHORT_ID_RE.test(rec.workflowId) ||
        typeof rec.nodeId !== 'string' ||
        !SAFE_SHORT_ID_RE.test(rec.nodeId) ||
        typeof rec.department !== 'string' ||
        !SAFE_SHORT_ID_RE.test(rec.department)
      ) {
        throw new ZeroPiiEventValidationError('workflow.approval_needed: tham số không hợp lệ');
      }
      break;
    }
  }

  const sanitized: Record<string, unknown> = {};
  for (const key of allowed) {
    if (rec[key] !== undefined) {
      sanitized[key] = rec[key];
    }
  }
  return sanitized as DepartmentEventPayloadMap[T];
}

export function ensureDepartmentEventBusSchema(db: WorkDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS department_events (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      department TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_department_events_created
      ON department_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_department_events_topic
      ON department_events(topic, created_at DESC);

    CREATE TRIGGER IF NOT EXISTS trg_department_events_no_update
    BEFORE UPDATE ON department_events
    BEGIN
      SELECT RAISE(ABORT, 'department_events is append-only');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_department_events_no_delete
    BEFORE DELETE ON department_events
    BEGIN
      SELECT RAISE(ABORT, 'department_events is append-only');
    END;
  `);
}

interface RawDepartmentEventRow {
  id: string;
  topic: DepartmentEventTopic;
  department: string;
  payload_json: string;
  payload_digest: string;
  created_at: string;
}

export type DepartmentEventListener<T extends DepartmentEventTopic = DepartmentEventTopic> = (
  event: DepartmentEventEnvelope<T>,
) => void;

export class DepartmentEventBus {
  private readonly listeners = new Map<string, Set<DepartmentEventListener>>();
  private readonly nowMs: () => number;

  constructor(
    private readonly db: WorkDb,
    options?: { nowMs?: () => number },
  ) {
    this.nowMs = options?.nowMs ?? Date.now;
    ensureDepartmentEventBusSchema(db);
  }

  /** Verify caller shares the exact same WorkDb handle before atomic in-transaction event inserts. */
  usesSameDb(otherDb: WorkDb): boolean {
    return this.db === otherDb;
  }

  subscribe<T extends DepartmentEventTopic>(
    topic: T | '*',
    listener: DepartmentEventListener<T>,
  ): () => void {
    const key = String(topic);
    let bucket = this.listeners.get(key);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(key, bucket);
    }
    bucket.add(listener as DepartmentEventListener);
    return () => {
      bucket?.delete(listener as DepartmentEventListener);
    };
  }

  /** Validate Zero-PII payload and build a signed envelope without touching SQLite yet. */
  prepareEnvelope<T extends DepartmentEventTopic>(
    topic: T,
    payload: DepartmentEventPayloadMap[T],
  ): DepartmentEventEnvelope<T> {
    const cleanPayload = validateZeroPiiDepartmentEvent(topic, payload);
    const id = `evt-${randomUUID()}`;
    const createdAt = new Date(this.nowMs()).toISOString();
    const payloadDigest = sha256CanonicalJson(cleanPayload);
    const department = String((cleanPayload as { department: string }).department);
    return {
      id,
      topic,
      department,
      payload: cleanPayload,
      payloadDigest,
      createdAt,
    };
  }

  /** Insert a validated envelope inside the caller's active `WorkDb.transaction()` (atomic outbox!). */
  insertEnvelopeInCurrentTx<T extends DepartmentEventTopic>(envelope: DepartmentEventEnvelope<T>): void {
    this.db.run(
      `INSERT INTO department_events (id, topic, department, payload_json, payload_digest, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      envelope.id,
      envelope.topic,
      envelope.department,
      JSON.stringify(envelope.payload),
      envelope.payloadDigest,
      envelope.createdAt,
    );
  }

  /** Dispatch to registered in-process subscribers after transaction commit (never throws). */
  notifyListeners<T extends DepartmentEventTopic>(envelope: DepartmentEventEnvelope<T>): void {
    const topicListeners = this.listeners.get(envelope.topic);
    if (topicListeners) {
      for (const fn of topicListeners) {
        try {
          fn(envelope);
        } catch {
          // Subscriber errors never propagate back to committed producer
        }
      }
    }
    const wildcard = this.listeners.get('*');
    if (wildcard) {
      for (const fn of wildcard) {
        try {
          fn(envelope);
        } catch {
          // Isolated subscriber boundary
        }
      }
    }
  }

  /** Validate Zero-PII contract, persist in append-only WorkDb log, and notify subscribers. */
  publish<T extends DepartmentEventTopic>(
    topic: T,
    payload: DepartmentEventPayloadMap[T],
  ): DepartmentEventEnvelope<T> {
    const envelope = this.prepareEnvelope(topic, payload);
    this.db.transaction(() => {
      this.insertEnvelopeInCurrentTx(envelope);
    });
    this.notifyListeners(envelope);
    return envelope;
  }

  listRecent(limit = 30, topic?: DepartmentEventTopic): DepartmentEventEnvelope[] {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 200);
    if (topic !== undefined && !VALID_TOPIC_SET.has(topic)) {
      return [];
    }
    const rows = topic
      ? this.db.all<RawDepartmentEventRow>(
          'SELECT * FROM department_events WHERE topic = ? ORDER BY created_at DESC LIMIT ?',
          topic,
          safeLimit,
        )
      : this.db.all<RawDepartmentEventRow>(
          'SELECT * FROM department_events ORDER BY created_at DESC LIMIT ?',
          safeLimit,
        );
    return rows.map((r) => ({
      id: r.id,
      topic: r.topic,
      department: r.department,
      payload: JSON.parse(r.payload_json),
      payloadDigest: r.payload_digest,
      createdAt: r.created_at,
    }));
  }
}
