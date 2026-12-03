import { describe, expect, it } from 'vitest';
import type { CustomerCapability, CustomerRole } from '../../shared/customer-marketing-types';
import {
  customerCapabilityCardStatus,
  resolveCustomerCapabilitySurface,
} from './customer-capability-actions';

function capability(overrides: Partial<CustomerCapability> = {}): CustomerCapability {
  return {
    id: 'content-studio',
    name: 'Content Studio',
    description: 'Create campaign content.',
    category: 'content',
    role: 'Content Agent',
    source: 'core',
    status: 'available',
    automationModes: ['copilot'],
    requiredIntegrations: [],
    minimumPlan: 'free',
    permission: 'edit',
    stability: 'stable',
    creditEstimate: { minimum: 1, maximum: 3, unit: 'credits_per_run' },
    inputs: ['brief'],
    outputs: ['draft'],
    ...overrides,
  };
}

const OWNER_MAX = { plan: 'max', role: 'owner' } as const;

describe('customer capability action adapter', () => {
  it.each([
    ['ai-marketing-director', 'director', 'Giao mục tiêu'],
    ['strategy-planning', 'director', 'Tạo kế hoạch'],
    ['content-studio', 'content', 'Mở Nội dung & Lịch'],
    ['social-workflows', 'channels', 'Mở Kênh'],
    ['email-workflows', 'channels', 'Mở Kênh'],
    ['crm-workflows', 'channels', 'Mở Kênh'],
    ['approval-center', 'approvals', 'Mở Phê duyệt'],
    ['video-studio', 'video', 'Mở Video Studio'],
  ] as const)('maps %s to its real customer workspace surface', (id, view, label) => {
    expect(resolveCustomerCapabilitySurface(capability({ id }), OWNER_MAX)).toEqual({
      state: 'surface_ready',
      action: { view, label },
    });
  });

  it('opens the real Video Studio setup surface when its runtime is not ready', () => {
    expect(resolveCustomerCapabilitySurface(capability({
      id: 'video-studio',
      status: 'needs_setup',
      minimumPlan: 'pro',
    }), OWNER_MAX)).toEqual({
      state: 'surface_setup',
      action: { view: 'video', label: 'Thiết lập Video Studio' },
    });
  });

  it.each([
    'seo-workspace',
    'creative-studio',
    'analytics-copilot',
    'brand-guardian',
    'automation-builder',
    'deep-review',
  ] as const)(
    'opens %s in its contextual capability workbench',
    (id) => {
      expect(resolveCustomerCapabilitySurface(capability({ id }), OWNER_MAX)).toMatchObject({
        state: 'surface_ready',
        action: {
          view: 'capability',
          capabilityId: id,
        },
      });
    },
  );

  it('retains the workbench id while the capability needs setup', () => {
    expect(resolveCustomerCapabilitySurface(capability({
      id: 'automation-builder',
      status: 'needs_setup',
    }), OWNER_MAX)).toMatchObject({
      state: 'surface_setup',
      action: {
        view: 'capability',
        capabilityId: 'automation-builder',
      },
    });
  });

  it('rejects an extension that spoofs a core capability id', () => {
    expect(resolveCustomerCapabilitySurface(capability({
      id: 'content-studio',
      source: 'extension',
      extensionId: 'content-studio',
    }), OWNER_MAX)).toEqual({ state: 'surface_catalog_only', action: null });
  });

  it('keeps inherited object keys catalog-only', () => {
    expect(resolveCustomerCapabilitySurface(capability({ id: 'constructor' }), OWNER_MAX)).toEqual({
      state: 'surface_catalog_only',
      action: null,
    });
  });

  it('does not expose an action below the minimum plan', () => {
    expect(resolveCustomerCapabilitySurface(capability({
      id: 'video-studio',
      minimumPlan: 'pro',
    }), { plan: 'starter', role: 'owner' })).toEqual({
      state: 'surface_plan_required',
      action: null,
    });
  });

  it('fails closed for an inherited or unknown workspace plan', () => {
    expect(resolveCustomerCapabilitySurface(capability(), {
      plan: 'constructor',
      role: 'owner',
    })).toEqual({
      state: 'surface_plan_required',
      action: null,
    });
  });

  it('does not expose an action when the local role lacks the public permission', () => {
    expect(resolveCustomerCapabilitySurface(capability({
      id: 'approval-center',
      permission: 'approve',
    }), { plan: 'max', role: 'editor' })).toEqual({
      state: 'surface_permission_required',
      action: null,
    });
  });

  it('fails closed for an inherited or unknown workspace role', () => {
    expect(resolveCustomerCapabilitySurface(capability(), {
      plan: 'max',
      role: 'constructor' as CustomerRole,
    })).toEqual({
      state: 'surface_permission_required',
      action: null,
    });
  });
});

describe('customer capability card status', () => {
  it('keeps the capability status when the workspace can open it', () => {
    expect(customerCapabilityCardStatus(capability({ id: 'deep-review', permission: 'execute' }), OWNER_MAX))
      .toBe('available');
  });

  it.each([
    ['no screen of its own', capability({ id: 'voice-studio-local-preview' }), OWNER_MAX, 'surface_catalog_only'],
    ['a plan below the minimum', capability({ id: 'video-studio', minimumPlan: 'pro' }), { plan: 'starter', role: 'owner' }, 'surface_plan_required'],
    ['a role without the permission', capability({ id: 'deep-review', permission: 'execute' }), { plan: 'max', role: 'viewer' }, 'surface_permission_required'],
  ] as const)('does not show a core capability as available with %s', (_case, item, workspace, expected) => {
    expect(customerCapabilityCardStatus(item, workspace)).toBe(expected);
  });

  it('keeps the runtime status of an extension capability', () => {
    expect(customerCapabilityCardStatus(capability({
      id: 'ext-social-poster',
      source: 'extension',
      extensionId: 'ext-social-poster',
      status: 'running',
    }), OWNER_MAX)).toBe('running');
  });
});
