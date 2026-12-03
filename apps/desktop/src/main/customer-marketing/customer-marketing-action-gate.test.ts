import { describe, expect, it } from 'vitest';
import type { CustomerMarketingActionGateRequest } from '../../shared/customer-marketing-action-gate-types';
import type {
  CustomerMarketingWorkflowAuditReceiptV1,
  CustomerMarketingWorkflowManifestV1,
  CustomerMarketingWorkflowRecord,
} from '../../shared/customer-marketing-types';
import {
  CUSTOMER_MARKETING_ACTION_GATE_EXECUTOR_ENABLED,
  computeCanonicalManifestDigest,
  computeCanonicalReceiptDigest,
  evaluateCustomerMarketingActionGate,
  preflightCustomerMarketingActionGateRequest,
  validateCustomerMarketingActionGateApproval,
  type CustomerMarketingActionGateSourceEvidence,
} from './customer-marketing-action-gate';
import { workflowArtifactSha256, workflowAuditReceiptDigest } from './customer-marketing-workflow-store';

const NOW = Date.parse('2026-07-26T01:00:00.000Z');
const SOURCE_DIGEST = 'b'.repeat(64);
const REVIEWER_HASH = 'c'.repeat(64);

function buildManifest(
  target: CustomerMarketingActionGateRequest['target'] = 'social',
  overrides: Partial<CustomerMarketingWorkflowManifestV1> = {},
): CustomerMarketingWorkflowManifestV1 {
  const sourceKind = target === 'crm' ? 'campaign' : 'content';
  return {
    kind: target,
    title: 'Verified local dry-run',
    workspaceHash: 'e'.repeat(64),
    inputRef: {
      id: 'source-1',
      kind: sourceKind,
      revision: 3,
      sha256: SOURCE_DIGEST,
    },
    grant: {
      operations: ['read', 'draft', 'validate'],
      channels: [target],
      limits: { maxItems: 1, maxRecipients: 0, maxSpendVnd: 0 },
      expiresAt: new Date(NOW + 60_000).toISOString(),
      policyRevision: 'cmr-306.v1',
    },
    dryRun: {
      steps: ['validate'],
      outputs: ['manifest'],
      warnings: ['Local only'],
      externalActionPerformed: false,
    },
    nonce: 'nonce-1',
    createdAt: new Date(NOW - 60_000).toISOString(),
    ...overrides,
  };
}

function buildSignedReceipt(
  workflowId: string,
  approvalId: string,
  manifestDigest: string,
  overrides: Partial<Omit<CustomerMarketingWorkflowAuditReceiptV1, 'receiptDigest'>> = {},
): CustomerMarketingWorkflowAuditReceiptV1 {
  const unsigned: Omit<CustomerMarketingWorkflowAuditReceiptV1, 'receiptDigest'> = {
    id: 'receipt-1',
    workflowId,
    approvalId,
    manifestDigest,
    decision: 'approved',
    reviewerHash: REVIEWER_HASH,
    reviewedAt: new Date(NOW - 1_000).toISOString(),
    policyRevision: 'cmr-306.v1',
    externalActionPerformed: false,
    ...overrides,
  };
  return {
    ...unsigned,
    receiptDigest: computeCanonicalReceiptDigest(unsigned),
  };
}

function request(
  overrides: Partial<CustomerMarketingActionGateRequest> = {},
): CustomerMarketingActionGateRequest {
  const target = overrides.target ?? 'social';
  const manifestDigest = overrides.manifestDigest ?? computeCanonicalManifestDigest(buildManifest(target));
  return {
    action: 'publish',
    target,
    workflowId: 'cmr306-social-workflow-1',
    approvalId: 'cmr306-social-workflow-1-approval',
    manifestDigest,
    provider: 'facebook',
    metadata: { itemCount: 1, recipientCount: 0, spendVnd: 0 },
    ...overrides,
  };
}

function workflowFor(
  gateRequest = request(),
  overrides: Partial<CustomerMarketingWorkflowRecord> = {},
): CustomerMarketingWorkflowRecord {
  const manifest = overrides.manifest ?? buildManifest(gateRequest.target);
  const manifestDigest = overrides.manifestDigest ?? computeCanonicalManifestDigest(manifest);
  const workflowId = overrides.workflowId ?? gateRequest.workflowId;
  const approvalId = overrides.approvalId ?? gateRequest.approvalId;
  const receipt =
    'receipt' in overrides
      ? overrides.receipt!
      : buildSignedReceipt(workflowId, approvalId, manifestDigest, {
          policyRevision: manifest.grant.policyRevision,
        });
  return {
    workflowId,
    approvalId,
    manifestDigest,
    status: 'approved',
    manifest,
    receipt,
    ...overrides,
  };
}

function sourceFor(
  workflow: CustomerMarketingWorkflowRecord,
  overrides: Partial<CustomerMarketingActionGateSourceEvidence> = {},
): CustomerMarketingActionGateSourceEvidence {
  return {
    id: workflow.manifest.inputRef.id,
    kind: workflow.manifest.inputRef.kind,
    status: 'approved',
    revision: workflow.manifest.inputRef.revision,
    sha256: workflow.manifest.inputRef.sha256,
    ...overrides,
  };
}

describe('CMR-402 request preflight', () => {
  it.each([
    [request(), null],
    [request({ target: 'seo', provider: 'google' }), null],
    [request({ target: 'social', provider: 'google' }), 'provider_unavailable'],
    [request({ action: 'bulk_email', target: 'social', provider: 'facebook' }), 'provider_unavailable'],
    [request({ action: 'spend', provider: 'telegram', metadata: { itemCount: 0, recipientCount: 0, spendVnd: 1 } }), 'provider_unavailable'],
    [request({ metadata: { itemCount: 0, recipientCount: 0, spendVnd: 0 } }), 'invalid_request'],
    [request({ metadata: { itemCount: Number.NaN, recipientCount: 0, spendVnd: 0 } }), 'invalid_request'],
    [request({ action: 'spend', metadata: { itemCount: 0, recipientCount: 0, spendVnd: Number.NaN } }), 'invalid_request'],
    [request({ action: 'spend', metadata: { itemCount: 0, recipientCount: 0, spendVnd: Number.POSITIVE_INFINITY } }), 'invalid_request'],
    [request({ action: 'spend', metadata: { itemCount: 0, recipientCount: 0, spendVnd: -5 } }), 'invalid_request'],
    [request({ action: 'bulk_email', target: 'email', provider: 'email', metadata: { itemCount: 1, recipientCount: 1.5, spendVnd: 0 } }), 'invalid_request'],
  ] as const)('validates target/provider/action scope and safe integer metrics (%#)', (input, reason) => {
    expect(preflightCustomerMarketingActionGateRequest(input)?.denialReason ?? null).toBe(reason);
  });
});

describe('CMR-402 approval validation (RFC 8785 cryptographic digest verification)', () => {
  it('requires a bound approved workflow and receipt', () => {
    const gateRequest = request();
    expect(validateCustomerMarketingActionGateApproval(gateRequest, null, NOW))
      .toEqual({ allowed: false, executed: false, denialReason: 'approval_required' });
    expect(validateCustomerMarketingActionGateApproval(
      gateRequest,
      workflowFor(gateRequest, { status: 'pending', receipt: null }),
      NOW,
    )?.denialReason).toBe('approval_required');
  });

  it('rejects forged workflow, approval, and manifest bindings', () => {
    const gateRequest = request();
    expect(validateCustomerMarketingActionGateApproval(
      gateRequest,
      workflowFor(gateRequest, { workflowId: 'different-workflow' }),
      NOW,
    )?.denialReason).toBe('approval_invalid');
    expect(validateCustomerMarketingActionGateApproval(
      gateRequest,
      workflowFor(gateRequest, { manifestDigest: 'f'.repeat(64) }),
      NOW,
    )?.denialReason).toBe('manifest_mismatch');
  });

  it('rejects tampered manifest fields even when stored manifestDigest matches request', () => {
    const gateRequest = request();
    const tampered = workflowFor(gateRequest);
    // Mutate manifest AFTER digest was signed
    tampered.manifest = {
      ...tampered.manifest,
      grant: { ...tampered.manifest.grant, limits: { maxItems: 999, maxRecipients: 0, maxSpendVnd: 0 } },
    };
    expect(validateCustomerMarketingActionGateApproval(gateRequest, tampered, NOW)?.denialReason)
      .toBe('manifest_mismatch');
  });

  it('rejects forged or unverified dummy receiptDigest', () => {
    const gateRequest = request();
    const forgedReceipt = workflowFor(gateRequest);
    forgedReceipt.receipt = { ...forgedReceipt.receipt!, receiptDigest: 'd'.repeat(64) };
    expect(validateCustomerMarketingActionGateApproval(gateRequest, forgedReceipt, NOW)?.denialReason)
      .toBe('approval_invalid');
  });

  it('accepts verified legacy cmr-306.v1 JSON.stringify digests while still rejecting tampering', () => {
    const manifest = buildManifest('social');
    const legacyManifestDigest = workflowArtifactSha256(JSON.stringify(manifest));
    const gateRequest = request({ manifestDigest: legacyManifestDigest });
    const unsignedReceipt: Omit<CustomerMarketingWorkflowAuditReceiptV1, 'receiptDigest'> = {
      id: 'receipt-legacy',
      workflowId: gateRequest.workflowId,
      approvalId: gateRequest.approvalId,
      manifestDigest: legacyManifestDigest,
      decision: 'approved',
      reviewerHash: REVIEWER_HASH,
      reviewedAt: new Date(NOW - 1_000).toISOString(),
      policyRevision: 'cmr-306.v1',
      externalActionPerformed: false,
    };
    const workflow: CustomerMarketingWorkflowRecord = {
      workflowId: gateRequest.workflowId,
      approvalId: gateRequest.approvalId,
      manifestDigest: legacyManifestDigest,
      status: 'approved',
      manifest,
      receipt: {
        ...unsignedReceipt,
        receiptDigest: workflowAuditReceiptDigest(unsignedReceipt),
      },
    };
    expect(validateCustomerMarketingActionGateApproval(gateRequest, workflow, NOW)).toBeNull();
  });

  it('rejects invalid named-review evidence and the exact expiry boundary', () => {
    const gateRequest = request();
    const invalidReviewer = workflowFor(gateRequest);
    invalidReviewer.receipt = { ...invalidReviewer.receipt!, reviewerHash: 'named-user-from-renderer' };
    expect(validateCustomerMarketingActionGateApproval(gateRequest, invalidReviewer, NOW)?.denialReason)
      .toBe('approval_invalid');

    const expiredManifest = buildManifest('social', {
      grant: {
        operations: ['read', 'draft', 'validate'],
        channels: ['social'],
        limits: { maxItems: 1, maxRecipients: 0, maxSpendVnd: 0 },
        expiresAt: new Date(NOW).toISOString(),
        policyRevision: 'cmr-306.v1',
      },
    });
    const expiredDigest = computeCanonicalManifestDigest(expiredManifest);
    const expiredReq = request({ manifestDigest: expiredDigest });
    const expired = workflowFor(expiredReq, { manifest: expiredManifest, manifestDigest: expiredDigest });
    expect(validateCustomerMarketingActionGateApproval(expiredReq, expired, NOW)?.denialReason)
      .toBe('approval_invalid');
  });
});

describe('CMR-402 main action gate', () => {
  it.each([
    request(),
    request({
      action: 'spend',
      metadata: { itemCount: 0, recipientCount: 0, spendVnd: 1 },
    }),
    request({
      action: 'bulk_email',
      target: 'email',
      provider: 'email',
      metadata: { itemCount: 1, recipientCount: 1, spendVnd: 0 },
    }),
    request({
      action: 'destructive',
      target: 'crm',
      provider: 'crm',
      metadata: { itemCount: 1, recipientCount: 0, spendVnd: 0 },
    }),
  ])('denies $action under the local-only cmr-306 policy', (gateRequest) => {
    const workflow = workflowFor(gateRequest);
    expect(evaluateCustomerMarketingActionGate({
      request: gateRequest,
      workflow,
      source: sourceFor(workflow),
      nowMs: NOW,
    })).toEqual({ allowed: false, executed: false, denialReason: 'policy_denied' });
  });

  it('rejects negative or NaN grant limits fail-closed (no NaN comparison bypass)', () => {
    const badLimitsManifest = buildManifest('social', {
      grant: {
        operations: ['publish'],
        channels: ['social'],
        limits: { maxItems: -1, maxRecipients: 0, maxSpendVnd: 0 },
        expiresAt: new Date(NOW + 60_000).toISOString(),
        policyRevision: 'cmr-306.v1',
      },
    });
    const digest = computeCanonicalManifestDigest(badLimitsManifest);
    const gateRequest = request({ manifestDigest: digest });
    const workflow = workflowFor(gateRequest, { manifest: badLimitsManifest, manifestDigest: digest });
    expect(evaluateCustomerMarketingActionGate({
      request: gateRequest,
      workflow,
      source: sourceFor(workflow),
      nowMs: NOW,
    })).toEqual({ allowed: false, executed: false, denialReason: 'policy_denied' });
  });

  it.each([
    { status: 'draft' },
    { revision: 4 },
    { sha256: 'f'.repeat(64) },
    { id: 'different-source' },
  ])('rejects changed authoritative source evidence %#', (sourceOverride) => {
    const gateRequest = request();
    const workflow = workflowFor(gateRequest);
    expect(evaluateCustomerMarketingActionGate({
      request: gateRequest,
      workflow,
      source: sourceFor(workflow, sourceOverride),
      nowMs: NOW,
    }).denialReason).toBe('manifest_mismatch');
  });

  it('has no enabled local executor', () => {
    expect(CUSTOMER_MARKETING_ACTION_GATE_EXECUTOR_ENABLED).toBe(false);
  });
});
