/**
 * Canonical Agent Role Registry (Phase 1 — Enforcement Kernel).
 *
 * Single authoritative source of truth for every built-in agent role's runtime
 * security boundary: department, allowed host tools, allowed extra-tool groups,
 * permission mode ceiling, and opt-in profile/recall eligibility.
 *
 * Security invariants (fail-closed):
 *  - Unknown agent IDs resolve to `null` (0 host tools, 0 extra tools, mode
 *    capped at `chat`, `readsProfile: false`).
 *  - Role lookup is exact lowercase canonical ID; callers must bind `roleId`
 *    from main-process trusted role config, NEVER from untrusted user/marketplace
 *    display names.
 *  - Profile/MyGraph recall is strictly OPT-IN (`readsProfile: true`).
 *  - Read-only governance/finance/growth/sales roles have ZERO `write_file`,
 *    ZERO `run_command`, and ZERO `autopost` capabilities.
 *
 * @module shared/agent-role-contracts
 */

export type AgentDepartment =
  | 'executive'
  | 'engineering'
  | 'design'
  | 'growth'
  | 'sales'
  | 'finance'
  | 'governance'
  | 'marketing'
  | 'external';

export type AgentPermissionCeiling = 'chat' | 'agent' | 'agent-full';

export type HostToolCapability = 'read_file' | 'list_dir' | 'write_file' | 'run_command';

/** Extra-tool capability groups governed by the role contract. */
export type ExtraToolCapabilityGroup = 'memory' | 'autopost';

export interface AgentRoleContract {
  readonly id: string;
  readonly displayName: string;
  readonly department: AgentDepartment;
  /** Host tools this role may advertise AND execute. Empty = no host tools. */
  readonly allowedHostTools: readonly HostToolCapability[];
  /** Extra-tool groups (memory / autopost) this role may advertise AND execute. */
  readonly allowedExtraToolGroups: readonly ExtraToolCapabilityGroup[];
  /** Upper bound on effective permission mode, enforced regardless of persisted mode. */
  readonly maxPermissionMode: AgentPermissionCeiling;
  /**
   * Opt-in flag controlling whether interactive persona chat / MyGraph recall
   * may read the owner's approved profile. Default false for all new/external roles.
   */
  readonly readsProfile: boolean;
  /**
   * True when the role reads its approved profile strictly via a dedicated,
   * sanitized non-persona suggestion channel (e.g. AI Marketing Director).
   */
  readonly readsProfileViaDedicatedChannel?: boolean;
  /** Sticky taint invariant: tainted runs ALWAYS require fresh approval for risky tools. */
  readonly taintBlocksAutoRisky: true;
}

const READ_ONLY_HOST_TOOLS: readonly HostToolCapability[] = Object.freeze(['read_file', 'list_dir']);
const DESIGN_HOST_TOOLS: readonly HostToolCapability[] = Object.freeze(['read_file', 'list_dir', 'write_file']);
const FULL_ENGINEERING_HOST_TOOLS: readonly HostToolCapability[] = Object.freeze([
  'read_file',
  'list_dir',
  'write_file',
  'run_command',
]);
const NO_HOST_TOOLS: readonly HostToolCapability[] = Object.freeze([]);
const NO_EXTRA_GROUPS: readonly ExtraToolCapabilityGroup[] = Object.freeze([]);
const MEMORY_ONLY_EXTRA: readonly ExtraToolCapabilityGroup[] = Object.freeze(['memory']);
const HOST_AGENT_EXTRA_GROUPS: readonly ExtraToolCapabilityGroup[] = Object.freeze(['memory', 'autopost']);

const CONTRACTS: readonly AgentRoleContract[] = Object.freeze([
  // ── Default Desktop Coding / Ops Host Agent ──
  Object.freeze({
    id: 'host-agent',
    displayName: 'Host Agent',
    department: 'engineering' as const,
    allowedHostTools: FULL_ENGINEERING_HOST_TOOLS,
    allowedExtraToolGroups: HOST_AGENT_EXTRA_GROUPS,
    maxPermissionMode: 'agent-full' as const,
    readsProfile: true,
    taintBlocksAutoRisky: true as const,
  }),

  // ── Core Izzi Native Personas (beta.117 existing profile readers preserved) ──
  Object.freeze({
    id: 'orchestrator',
    displayName: 'Orchestrator',
    department: 'executive' as const,
    allowedHostTools: READ_ONLY_HOST_TOOLS,
    allowedExtraToolGroups: MEMORY_ONLY_EXTRA,
    maxPermissionMode: 'agent' as const,
    readsProfile: true,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'socrates',
    displayName: 'Socrates',
    department: 'governance' as const,
    allowedHostTools: READ_ONLY_HOST_TOOLS,
    allowedExtraToolGroups: MEMORY_ONLY_EXTRA,
    maxPermissionMode: 'agent' as const,
    readsProfile: true,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'builder',
    displayName: 'Builder',
    department: 'engineering' as const,
    allowedHostTools: FULL_ENGINEERING_HOST_TOOLS,
    allowedExtraToolGroups: MEMORY_ONLY_EXTRA,
    maxPermissionMode: 'agent-full' as const,
    readsProfile: true,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'prototyper',
    displayName: 'Prototyper',
    department: 'engineering' as const,
    allowedHostTools: FULL_ENGINEERING_HOST_TOOLS,
    allowedExtraToolGroups: MEMORY_ONLY_EXTRA,
    maxPermissionMode: 'agent' as const,
    readsProfile: true,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'sweeper',
    displayName: 'Sweeper',
    department: 'engineering' as const,
    allowedHostTools: FULL_ENGINEERING_HOST_TOOLS,
    allowedExtraToolGroups: MEMORY_ONLY_EXTRA,
    maxPermissionMode: 'agent' as const,
    readsProfile: true,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'maintainer',
    displayName: 'Maintainer',
    department: 'engineering' as const,
    allowedHostTools: FULL_ENGINEERING_HOST_TOOLS,
    allowedExtraToolGroups: MEMORY_ONLY_EXTRA,
    maxPermissionMode: 'agent' as const,
    readsProfile: true,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'designer',
    displayName: 'Designer',
    department: 'design' as const,
    allowedHostTools: DESIGN_HOST_TOOLS,
    allowedExtraToolGroups: MEMORY_ONLY_EXTRA,
    maxPermissionMode: 'agent' as const,
    readsProfile: true,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'grower',
    displayName: 'Grower',
    department: 'growth' as const,
    allowedHostTools: READ_ONLY_HOST_TOOLS,
    allowedExtraToolGroups: MEMORY_ONLY_EXTRA,
    maxPermissionMode: 'agent' as const,
    readsProfile: true,
    taintBlocksAutoRisky: true as const,
  }),

  // ── New One-Person Company Roles (strict opt-in: readsProfile defaults FALSE) ──
  Object.freeze({
    id: 'saler',
    displayName: 'Saler',
    department: 'sales' as const,
    allowedHostTools: READ_ONLY_HOST_TOOLS,
    allowedExtraToolGroups: NO_EXTRA_GROUPS,
    maxPermissionMode: 'agent' as const,
    readsProfile: false,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'accountant',
    displayName: 'Accountant',
    department: 'finance' as const,
    allowedHostTools: READ_ONLY_HOST_TOOLS,
    allowedExtraToolGroups: NO_EXTRA_GROUPS,
    maxPermissionMode: 'agent' as const,
    readsProfile: false,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'chief-of-staff',
    displayName: 'Chief of Staff',
    department: 'executive' as const,
    allowedHostTools: READ_ONLY_HOST_TOOLS,
    allowedExtraToolGroups: NO_EXTRA_GROUPS,
    maxPermissionMode: 'agent' as const,
    readsProfile: false,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'security-reviewer',
    displayName: 'Security Reviewer',
    department: 'governance' as const,
    allowedHostTools: READ_ONLY_HOST_TOOLS,
    allowedExtraToolGroups: NO_EXTRA_GROUPS,
    maxPermissionMode: 'agent' as const,
    readsProfile: false,
    taintBlocksAutoRisky: true as const,
  }),

  // ── Marketing Subsystem Agents (isolated from persona chat profiles) ──
  Object.freeze({
    id: 'customer-marketing-director',
    displayName: 'AI Marketing Director',
    department: 'marketing' as const,
    allowedHostTools: NO_HOST_TOOLS,
    allowedExtraToolGroups: NO_EXTRA_GROUPS,
    maxPermissionMode: 'chat' as const,
    readsProfile: false,
    readsProfileViaDedicatedChannel: true,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'customer-marketing-content',
    displayName: 'AI Content Agent',
    department: 'marketing' as const,
    allowedHostTools: NO_HOST_TOOLS,
    allowedExtraToolGroups: NO_EXTRA_GROUPS,
    maxPermissionMode: 'chat' as const,
    readsProfile: false,
    taintBlocksAutoRisky: true as const,
  }),

  // ── Third-Party External Container Agents (zero host tools, zero local profile) ──
  Object.freeze({
    id: 'hermes',
    displayName: 'Hermes Agent',
    department: 'external' as const,
    allowedHostTools: NO_HOST_TOOLS,
    allowedExtraToolGroups: NO_EXTRA_GROUPS,
    maxPermissionMode: 'chat' as const,
    readsProfile: false,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'openclaw',
    displayName: 'OpenClaw',
    department: 'external' as const,
    allowedHostTools: NO_HOST_TOOLS,
    allowedExtraToolGroups: NO_EXTRA_GROUPS,
    maxPermissionMode: 'chat' as const,
    readsProfile: false,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'dify',
    displayName: 'Dify',
    department: 'external' as const,
    allowedHostTools: NO_HOST_TOOLS,
    allowedExtraToolGroups: NO_EXTRA_GROUPS,
    maxPermissionMode: 'chat' as const,
    readsProfile: false,
    taintBlocksAutoRisky: true as const,
  }),
  Object.freeze({
    id: 'autogpt',
    displayName: 'AutoGPT',
    department: 'external' as const,
    allowedHostTools: NO_HOST_TOOLS,
    allowedExtraToolGroups: NO_EXTRA_GROUPS,
    maxPermissionMode: 'chat' as const,
    readsProfile: false,
    taintBlocksAutoRisky: true as const,
  }),
]);

export const AGENT_ROLE_REGISTRY: ReadonlyMap<string, AgentRoleContract> = new Map(
  CONTRACTS.map((contract) => [contract.id, contract]),
);

export const CANONICAL_AGENT_ROLE_IDS: readonly string[] = Object.freeze(
  CONTRACTS.map((contract) => contract.id),
);

/** Normalize an untrusted role ID to lowercase trimmed form (empty string if non-string). */
export function normalizeAgentRoleId(id: unknown): string {
  return typeof id === 'string' ? id.trim().toLowerCase() : '';
}

/** Look up a role contract. Fail-closed: unknown IDs return `null`. */
export function getAgentRoleContract(id: unknown): AgentRoleContract | null {
  const normalized = normalizeAgentRoleId(id);
  if (!normalized) return null;
  return AGENT_ROLE_REGISTRY.get(normalized) ?? null;
}

/** True iff `id` is registered in the canonical AgentRoleRegistry. */
export function isCanonicalAgentRoleId(id: unknown): boolean {
  return getAgentRoleContract(id) !== null;
}

/**
 * Strict opt-in check: returns true ONLY when the role is registered AND
 * explicitly marked `readsProfile: true`. Unknown IDs, external containers,
 * public content agents, and new roles default to `false`.
 */
export function canAgentReadPersonaProfile(id: unknown): boolean {
  return getAgentRoleContract(id)?.readsProfile === true;
}

/**
 * Strict opt-in check for dedicated non-persona suggestion channels (Director).
 */
export function canAgentReadDedicatedProfileChannel(id: unknown): boolean {
  return getAgentRoleContract(id)?.readsProfileViaDedicatedChannel === true;
}

/**
 * Strict opt-in check: returns true ONLY when the role is registered AND
 * explicitly permits `tool` in `allowedHostTools`.
 */
export function canAgentUseHostTool(id: unknown, tool: string): boolean {
  const contract = getAgentRoleContract(id);
  if (!contract) return false;
  return (contract.allowedHostTools as readonly string[]).includes(tool);
}

/**
 * Map a known extra tool name to its capability group (`memory` | `autopost`),
 * or `null` if unknown (fail-closed).
 */
export function classifyExtraToolGroup(toolName: string): ExtraToolCapabilityGroup | null {
  if (/^memory_[a-z0-9_]+$/i.test(toolName)) return 'memory';
  if (/^autopost_[a-z0-9_]+$/i.test(toolName)) return 'autopost';
  return null;
}

/**
 * Strict opt-in check: returns true ONLY when `id` is registered AND its
 * `allowedExtraToolGroups` includes the group for `toolName` (or an explicit
 * caller-supplied group override matches `allowedExtraToolGroups`).
 */
export function canAgentUseExtraTool(
  id: unknown,
  toolName: string,
  groupOverride?: ExtraToolCapabilityGroup | null,
): boolean {
  const contract = getAgentRoleContract(id);
  if (!contract) return false;
  const group = groupOverride !== undefined ? groupOverride : classifyExtraToolGroup(toolName);
  if (!group) return false;
  return contract.allowedExtraToolGroups.includes(group);
}

/**
 * Registered roles that explicitly do NOT read their profile at all (excluding
 * Director, which reads via its dedicated suggestion channel). Used for UI notes
 * and backward-compatible assertions.
 */
export const REGISTERED_NON_PROFILE_READER_IDS: readonly string[] = Object.freeze(
  CONTRACTS.filter((c) => !c.readsProfile && !c.readsProfileViaDedicatedChannel).map((c) => c.id),
);
