/**
 * DepartmentEventBus — Zero-PII Cross-Department Event Bus on `WorkDb` (Phase 4).
 *
 * Security & privacy invariants (fail-closed):
 *  - Every published event MUST belong to the strict `DEPARTMENT_EVENT_TOPICS` enum.
 *  - Strict per-topic payload key ALLOWLIST (unknown keys are rejected fail-closed!).
 *  - Recursive PII key denylist (`phone`, `customerName`, `staffNote`, `note`, `email`,
 *    `address`, `cccd`, `fullName`, `messages`, `transcript`, secrets) + prototype-pollution key rejection
 *    + depth > 6 fail-closed!
 *  - String value scanner rejects inline Vietnamese phone numbers, email addresses,
 *    12-digit CCCD IDs, and API secrets (`containsSensitiveMaterial`).
 *  - Persists every clean event in append-only `department_events` table with RFC 8785
 *    `payload_digest` and dispatches to registered in-process department subscribers.
 *
 * @module main/work/department-event-bus
 */
import { randomUUID } from 'node:crypto';
import {
  DEPARTMENT_EVENT_TOPICS,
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

const INLINE_VN_PHONE_RE = /(?<![\d.])(?:\+?84[\s.-]?|0)[35789](?:[\s.-]?\d){8}(?!\d)/;
const INLINE_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const INLINE_VN_CCCD_RE = /(?<!\d)\d{12}(?!\d)/;
const SAFE_SHORT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/;
const MAX_PAYLOAD_DEPTH = 6;

export class ZeroPiiEventValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZeroPiiEventValidationError';
  }
}

function scanZeroPiiDeep(val: unknown, depth: number): string | null {
  if (depth > MAX_PAYLOAD_DEPTH) {
    return 'Event payload vượt giới hạn độ sâu lồng nhau';
  }
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') {
    if (val.length > 240) return 'Chuỗi trong sự kiện liên phòng ban vượt quá 240 ký tự';
    if (INLINE_VN_PHONE_RE.test(val)) return 'Phát hiện số điện thoại (PII) trong nội dung sự kiện';
    if (INLINE_EMAIL_RE.test(val)) return 'Phát hiện địa chỉ email (PII) trong nội dung sự kiện';
    if (INLINE_VN_CCCD_RE.test(val)) return 'Phát hiện mã định danh 12 số (PII) trong nội dung sự kiện';
    if (containsSensitiveMaterial(val)) return 'Phát hiện bí mật hoặc PII bị cấm trong nội dung sự kiện';
    return null;
  }
  if (typeof val === 'number') {
    return Number.isFinite(val) ? null : 'Giá trị số không hữu hạn trong sự kiện';
  }
  if (typeof val === 'boolean') return null;
  if (Array.isArray(val)) {
    return 'Sự kiện liên phòng ban chỉ chấp nhận trường phẳng chuẩn hóa (không chứa mảng tự do)';
  }
  if (typeof val === 'object') {
    for (const key of Object.getOwnPropertyNames(val)) {
      const norm = key.toLowerCase().replace(/[_-]/g, '');
      if (FORBIDDEN_PII_KEYS_NORM.has(norm) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return `Trường PII/nhạy cảm bị chặn tại Event Bus: "${key}"`;
      }
      const err = scanZeroPiiDeep((val as Record<string, unknown>)[key], depth + 1);
      if (err) return err;
    }
    return null;
  }
  return 'Kiểu dữ liệu không hợp lệ trong sự kiện';
}

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** Validate topic + strict key allowlist + Zero-PII boundary + typed field checks (fail-closed). */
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
  const proto = Object.getPrototypeOf(payload);
  if (proto !== Object.prototype && proto !== null) {
    throw new ZeroPiiEventValidationError('Payload sự kiện phải là plain JSON object');
  }

  // 1. Recursive Zero-PII & secret scan FIRST
  const piiErr = scanZeroPiiDeep(payload, 0);
  if (piiErr) {
    throw new ZeroPiiEventValidationError(piiErr);
  }

  // 2. Strict per-topic key allowlist (rejects ANY unlisted key!)
  const rec = payload as Record<string, unknown>;
  const allowed = ALLOWED_KEYS_BY_TOPIC[topic];
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) {
      throw new ZeroPiiEventValidationError(`Trường "${key}" không thuộc schema allowlist của topic "${topic}"`);
    }
  }

  // 3. Per-topic strict field validation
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
      if (!isNonNegativeSafeInt(rec.observedRatioBp)) {
        throw new ZeroPiiEventValidationError('ads.anomaly_detected: observedRatioBp phải là số nguyên không âm');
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
    if (Object.prototype.hasOwnProperty.call(rec, key) && rec[key] !== undefined) {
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

  /** Validate Zero-PII contract, persist in append-only WorkDb log, and notify subscribers. */
  publish<T extends DepartmentEventTopic>(
    topic: T,
    payload: DepartmentEventPayloadMap[T],
  ): DepartmentEventEnvelope<T> {
    const cleanPayload = validateZeroPiiDepartmentEvent(topic, payload);
    const id = `evt-${randomUUID()}`;
    const createdAt = new Date(this.nowMs()).toISOString();
    const payloadDigest = sha256CanonicalJson(cleanPayload);
    const department = String((cleanPayload as { department: string }).department);

    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO department_events (id, topic, department, payload_json, payload_digest, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        topic,
        department,
        JSON.stringify(cleanPayload),
        payloadDigest,
        createdAt,
      );
    });

    const envelope: DepartmentEventEnvelope<T> = {
      id,
      topic,
      department,
      payload: cleanPayload,
      payloadDigest,
      createdAt,
    };

    const topicListeners = this.listeners.get(topic);
    if (topicListeners) {
      for (const fn of topicListeners) {
        try {
          fn(envelope);
        } catch {
          // Subscriber errors never roll back persisted cross-department audit event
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
