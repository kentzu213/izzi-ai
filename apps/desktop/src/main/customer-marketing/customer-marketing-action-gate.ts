import { createHash } from 'node:crypto';
import type {
  CustomerMarketingActionGateRequest,
  CustomerMarketingActionGateResult,
} from '../../shared/customer-marketing-action-gate-types';
import type {
  CustomerMarketingWorkflowAuditReceiptV1,
  CustomerMarketingWorkflowManifestV1,
  CustomerMarketingWorkflowRecord,
  CustomerMarketingWorkflowTarget,
} from '../../shared/customer-marketing-types';
import type { CustomerMarketingIntegrationProvider } from '../../shared/customer-marketing-credential-types';
import { sha256CanonicalJson } from '../security/canonical-hash';
import { workflowAuditReceiptDigest } from './customer-marketing-workflow-store';

export const CUSTOMER_MARKETING_ACTION_GATE_EXECUTOR_ENABLED = false as const;

export interface CustomerMarketingActionGateSourceEvidence {
  id: string;
  kind: 'campaign' | 'content';
  status: string;
  revision: number;
  sha256: string;
}

export interface CustomerMarketingActionGateEvaluationInput {
  request: CustomerMarketingActionGateRequest;
  workflow: CustomerMarketingWorkflowRecord | null;
  source: CustomerMarketingActionGateSourceEvidence | null;
  nowMs?: number;
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

const TARGET_PROVIDERS: Readonly<Record<
  CustomerMarketingWorkflowTarget,
  readonly CustomerMarketingIntegrationProvider[]
>> = Object.freeze({
  social: ['facebook', 'instagram', 'tiktok', 'youtube', 'telegram', 'x'],
  seo: ['google'],
  email: ['email'],
  crm: ['crm'],
});

const SPEND_PROVIDERS = new Set<CustomerMarketingIntegrationProvider>([
  'facebook',
  'instagram',
  'tiktok',
  'youtube',
  'x',
  'google',
]);

const REQUIRED_OPERATION = Object.freeze({
  publish: 'publish',
  spend: 'spend',
  bulk_email: 'bulk',
  destructive: 'integration.write',
} as const);

function denied(
  denialReason: CustomerMarketingActionGateResult['denialReason'],
): CustomerMarketingActionGateResult {
  return { allowed: false, executed: false, denialReason };
}

/** Fail-closed numeric guard: rejects `NaN`, `±Infinity`, floats, negatives, and non-numbers. */
function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Compute the legacy CMR-306.v1 JSON.stringify manifest digest for workflows
 * persisted prior to RFC 8785 canonicalization. Strictly projects the exact
 * CMR-306.v1 key order and verifies no unexpected top-level keys exist.
 *
 * Security dependency: this legacy projection drops unmodeled nested keys and is
 * ONLY safe because `cmr-306.v1` ALWAYS denies in `evaluateCustomerMarketingActionGate`
 * below. Before enabling `CUSTOMER_MARKETING_ACTION_GATE_EXECUTOR_ENABLED` in Phase 3a,
 * approval digests MUST be upgraded from unkeyed SHA-256 consistency hashes to
 * main-process keyed HMACs backed by a consume-once ledger + cumulative budget.
 */
function computeLegacyCmr306ManifestDigest(
  manifest: CustomerMarketingWorkflowManifestV1,
): string | null {
  if (manifest.grant.policyRevision !== 'cmr-306.v1') return null;
  const expectedTopKeys = [
    'kind',
    'title',
    'workspaceHash',
    'inputRef',
    'grant',
    'dryRun',
    'nonce',
    'createdAt',
  ];
  const actualTopKeys = Object.keys(manifest);
  if (
    actualTopKeys.length !== expectedTopKeys.length
    || actualTopKeys.some((k) => !expectedTopKeys.includes(k))
  ) {
    return null;
  }
  const ordered: CustomerMarketingWorkflowManifestV1 = {
    kind: manifest.kind,
    title: manifest.title,
    workspaceHash: manifest.workspaceHash,
    inputRef: {
      id: manifest.inputRef.id,
      kind: manifest.inputRef.kind,
      revision: manifest.inputRef.revision,
      sha256: manifest.inputRef.sha256,
    },
    grant: {
      operations: [...manifest.grant.operations],
      channels: [...manifest.grant.channels],
      limits: {
        maxItems: manifest.grant.limits.maxItems,
        maxRecipients: manifest.grant.limits.maxRecipients,
        maxSpendVnd: manifest.grant.limits.maxSpendVnd,
      },
      expiresAt: manifest.grant.expiresAt,
      policyRevision: manifest.grant.policyRevision,
    },
    dryRun: {
      steps: [...manifest.dryRun.steps],
      outputs: [...manifest.dryRun.outputs],
      warnings: [...manifest.dryRun.warnings],
      externalActionPerformed: manifest.dryRun.externalActionPerformed,
    },
    nonce: manifest.nonce,
    createdAt: manifest.createdAt,
  };
  return createHash('sha256').update(JSON.stringify(ordered), 'utf8').digest('hex');
}

function receiptUnsignedFields(
  receipt: CustomerMarketingWorkflowAuditReceiptV1,
): Omit<CustomerMarketingWorkflowAuditReceiptV1, 'receiptDigest'> {
  return {
    id: receipt.id,
    workflowId: receipt.workflowId,
    approvalId: receipt.approvalId,
    manifestDigest: receipt.manifestDigest,
    decision: receipt.decision,
    reviewerHash: receipt.reviewerHash,
    reviewedAt: receipt.reviewedAt,
    policyRevision: receipt.policyRevision,
    externalActionPerformed: receipt.externalActionPerformed,
  };
}

/** Compute the RFC 8785 canonical SHA-256 digest of a workflow manifest. */
export function computeCanonicalManifestDigest(
  manifest: CustomerMarketingWorkflowManifestV1,
): string {
  return sha256CanonicalJson(manifest);
}

/** Compute the RFC 8785 canonical SHA-256 digest of an audit receipt payload. */
export function computeCanonicalReceiptDigest(
  receipt: Omit<CustomerMarketingWorkflowAuditReceiptV1, 'receiptDigest'>,
): string {
  return sha256CanonicalJson(receipt);
}

export function preflightCustomerMarketingActionGateRequest(
  request: CustomerMarketingActionGateRequest,
): CustomerMarketingActionGateResult | null {
  if (!request || typeof request.target !== 'string' || !Object.hasOwn(TARGET_PROVIDERS, request.target)) {
    return denied('provider_unavailable');
  }
  if (!TARGET_PROVIDERS[request.target].includes(request.provider)) {
    return denied('provider_unavailable');
  }
  if (
    request.action === 'bulk_email'
    && (request.target !== 'email' || request.provider !== 'email')
  ) {
    return denied('provider_unavailable');
  }
  if (
    request.action === 'spend'
    && (request.target !== 'social' && request.target !== 'seo'
      || !SPEND_PROVIDERS.has(request.provider))
  ) {
    return denied('provider_unavailable');
  }
  if (
    request.action === 'publish'
    && request.target !== 'social'
    && request.target !== 'seo'
  ) {
    return denied('provider_unavailable');
  }

  const metadata = request.metadata;
  if (
    !metadata
    || !isNonNegativeSafeInt(metadata.itemCount)
    || !isNonNegativeSafeInt(metadata.recipientCount)
    || !isNonNegativeSafeInt(metadata.spendVnd)
  ) {
    return denied('invalid_request');
  }

  const { itemCount, recipientCount, spendVnd } = metadata;
  if (
    request.action === 'publish' && (itemCount < 1 || recipientCount !== 0 || spendVnd !== 0)
    || request.action === 'spend' && spendVnd < 1
    || request.action === 'bulk_email' && recipientCount < 1
    || request.action === 'destructive' && itemCount < 1
  ) {
    return denied('invalid_request');
  }
  return null;
}

export function validateCustomerMarketingActionGateApproval(
  request: CustomerMarketingActionGateRequest,
  workflow: CustomerMarketingWorkflowRecord | null,
  nowMs = Date.now(),
): CustomerMarketingActionGateResult | null {
  if (!workflow) return denied('approval_required');
  if (
    workflow.workflowId !== request.workflowId
    || workflow.approvalId !== request.approvalId
  ) {
    return denied('approval_invalid');
  }
  if (
    !SHA256_PATTERN.test(request.manifestDigest)
    || workflow.manifestDigest !== request.manifestDigest
  ) {
    return denied('manifest_mismatch');
  }
  if (workflow.status !== 'approved' || !workflow.receipt) {
    return denied('approval_required');
  }

  // Recompute manifest digest from payload (RFC 8785 canonical or verified legacy CMR-306.v1).
  let canonicalManifestDigest: string;
  try {
    canonicalManifestDigest = computeCanonicalManifestDigest(workflow.manifest);
  } catch {
    return denied('manifest_mismatch');
  }
  const legacyManifestDigest = computeLegacyCmr306ManifestDigest(workflow.manifest);
  const manifestMatches =
    workflow.manifestDigest === canonicalManifestDigest
    || (legacyManifestDigest !== null && workflow.manifestDigest === legacyManifestDigest);
  if (!manifestMatches) {
    return denied('manifest_mismatch');
  }

  const receipt = workflow.receipt;
  if (
    receipt.workflowId !== workflow.workflowId
    || receipt.approvalId !== workflow.approvalId
    || receipt.decision !== 'approved'
    || receipt.policyRevision !== workflow.manifest.grant.policyRevision
    || receipt.externalActionPerformed !== false
    || !SHA256_PATTERN.test(receipt.reviewerHash)
    || !SHA256_PATTERN.test(receipt.receiptDigest)
  ) {
    return denied('approval_invalid');
  }
  if (receipt.manifestDigest !== workflow.manifestDigest) {
    return denied('manifest_mismatch');
  }

  // Recompute receipt digest from receipt payload fields (never trust unverified hex strings).
  const unsignedReceipt = receiptUnsignedFields(receipt);
  let canonicalReceiptDigest: string;
  try {
    canonicalReceiptDigest = computeCanonicalReceiptDigest(unsignedReceipt);
  } catch {
    return denied('approval_invalid');
  }
  const legacyReceiptDigest =
    receipt.policyRevision === 'cmr-306.v1'
      ? workflowAuditReceiptDigest(unsignedReceipt)
      : null;
  const receiptMatches =
    receipt.receiptDigest === canonicalReceiptDigest
    || (legacyReceiptDigest !== null && receipt.receiptDigest === legacyReceiptDigest);
  if (!receiptMatches) {
    return denied('approval_invalid');
  }

  const expiresAt = Date.parse(workflow.manifest.grant.expiresAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(expiresAt) || nowMs >= expiresAt) {
    return denied('approval_invalid');
  }
  return null;
}

export function evaluateCustomerMarketingActionGate(
  input: CustomerMarketingActionGateEvaluationInput,
): CustomerMarketingActionGateResult {
  const requestDenial = preflightCustomerMarketingActionGateRequest(input.request);
  if (requestDenial) return requestDenial;

  const approvalDenial = validateCustomerMarketingActionGateApproval(
    input.request,
    input.workflow,
    input.nowMs,
  );
  if (approvalDenial) return approvalDenial;

  const workflow = input.workflow!;
  const source = input.source;
  const manifest = workflow.manifest;
  if (
    !source
    || manifest.kind !== input.request.target
    || source.id !== manifest.inputRef.id
    || source.kind !== manifest.inputRef.kind
    || source.status !== 'approved'
    || source.revision !== manifest.inputRef.revision
    || source.sha256 !== manifest.inputRef.sha256
  ) {
    return denied('manifest_mismatch');
  }

  const grant = manifest.grant;
  if (
    !grant
    || !grant.limits
    || !Array.isArray(grant.channels)
    || !Array.isArray(grant.operations)
    || !Object.hasOwn(REQUIRED_OPERATION, input.request.action)
    || !isNonNegativeSafeInt(grant.limits.maxItems)
    || !isNonNegativeSafeInt(grant.limits.maxRecipients)
    || !isNonNegativeSafeInt(grant.limits.maxSpendVnd)
    || grant.channels.length !== 1
    || grant.channels[0] !== input.request.target
    || input.request.metadata.itemCount > grant.limits.maxItems
    || input.request.metadata.recipientCount > grant.limits.maxRecipients
    || input.request.metadata.spendVnd > grant.limits.maxSpendVnd
    || !(grant.operations as readonly string[]).includes(REQUIRED_OPERATION[input.request.action])
  ) {
    return denied('policy_denied');
  }

  // CMR-306 approvals authorize local dry-runs only. Do not inspect credentials
  // until Phase 3a adds main-process HMAC signatures, consume-once ledger, and
  // cumulative budget tracking under a separately reviewed external-action policy.
  if (grant.policyRevision === 'cmr-306.v1') return denied('policy_denied');

  return denied('current_wave_disabled');
}
