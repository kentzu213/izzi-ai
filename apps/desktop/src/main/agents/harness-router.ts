/**
 * HarnessRouter — Transparent Multi-Model Routing across >= 3 Model Families
 * with Data Sensitivity Controls & Integer micro-USD Cost Estimation (Phase 2).
 *
 * Security & transparency invariants (fail-closed):
 *  - Unknown `roleId` -> fail closed.
 *  - Every routing decision explicitly reports `{ provider, source, model,
 *    family, reason, estimatedMicroUsd, distinctFamilyFromExcluded }`.
 *  - Sensitive payloads (`crm_pii`, `finance_confidential`) NEVER route to a
 *    `custom` third-party endpoint without explicit `allowSensitiveCustomEndpoint: true`,
 *    and NEVER silently fall back if the requested custom lane is unavailable.
 *  - Cross-family selection (`excludeFamily`) prefers a different provider family
 *    for adversarial review (`socrates`) to reduce correlated errors.
 *
 * @module main/agents/harness-router
 */
import { getAgentRoleContract } from '../../shared/agent-role-contracts';
import {
  classifyModelFamily,
  isSensitiveDataClass,
  type DataSensitivityClass,
  type ModelFamily,
} from '../agent/provider-resolver';
import { assertNonNegativeSafeInt } from '../work/budget-ledger';

export type TaskComplexityTier = 'T0' | 'T1' | 'T2' | 'T3';

export interface HarnessModelProfile {
  readonly provider: string;
  readonly source: 'managed' | 'custom' | 'local';
  readonly model: string;
  readonly family: ModelFamily;
  readonly tier: 'fast' | 'flagship';
  /** Integer micro-USD per 1,000,000 input tokens (0 for local/subscription). */
  readonly inputMicroUsdPerMillion: number;
  /** Integer micro-USD per 1,000,000 output tokens (0 for local/subscription). */
  readonly outputMicroUsdPerMillion: number;
  /** Whether this endpoint is currently healthy & available. */
  readonly available: boolean;
}

export const DEFAULT_HARNESS_MODEL_PROFILES: readonly HarnessModelProfile[] = Object.freeze([
  Object.freeze({
    provider: 'izzi-managed',
    source: 'managed' as const,
    model: 'gpt-5.4',
    family: 'openai' as const,
    tier: 'flagship' as const,
    inputMicroUsdPerMillion: 2_500_000,
    outputMicroUsdPerMillion: 10_000_000,
    available: true,
  }),
  Object.freeze({
    provider: 'izzi-managed',
    source: 'managed' as const,
    model: 'claude-4-sonnet',
    family: 'anthropic' as const,
    tier: 'flagship' as const,
    inputMicroUsdPerMillion: 3_000_000,
    outputMicroUsdPerMillion: 15_000_000,
    available: true,
  }),
  Object.freeze({
    provider: 'izzi-managed',
    source: 'managed' as const,
    model: 'gemini-2.5-pro',
    family: 'google' as const,
    tier: 'flagship' as const,
    inputMicroUsdPerMillion: 1_250_000,
    outputMicroUsdPerMillion: 5_000_000,
    available: true,
  }),
  Object.freeze({
    provider: 'izzi-managed',
    source: 'managed' as const,
    model: 'gemini-2.5-flash',
    family: 'google' as const,
    tier: 'fast' as const,
    inputMicroUsdPerMillion: 150_000,
    outputMicroUsdPerMillion: 600_000,
    available: true,
  }),
  Object.freeze({
    provider: 'izzi-managed',
    source: 'managed' as const,
    model: 'claude-4-haiku',
    family: 'anthropic' as const,
    tier: 'fast' as const,
    inputMicroUsdPerMillion: 800_000,
    outputMicroUsdPerMillion: 4_000_000,
    available: true,
  }),
  Object.freeze({
    provider: 'izzi-managed',
    source: 'managed' as const,
    model: 'gpt-5.2',
    family: 'openai' as const,
    tier: 'fast' as const,
    inputMicroUsdPerMillion: 1_000_000,
    outputMicroUsdPerMillion: 4_000_000,
    available: true,
  }),
]);

/** Pure exact BigInt ceiling estimate of step cost in micro-USD (0 for $0 local/subscription profiles). */
export function estimateStepMicroUsd(
  profile: Pick<HarnessModelProfile, 'inputMicroUsdPerMillion' | 'outputMicroUsdPerMillion'>,
  inputTokens: number,
  outputTokens: number,
): number {
  const inp = assertNonNegativeSafeInt(inputTokens, 'inputTokens');
  const outp = assertNonNegativeSafeInt(outputTokens, 'outputTokens');
  const inRate = assertNonNegativeSafeInt(profile.inputMicroUsdPerMillion, 'inputMicroUsdPerMillion');
  const outRate = assertNonNegativeSafeInt(profile.outputMicroUsdPerMillion, 'outputMicroUsdPerMillion');
  const inCost = (BigInt(inp) * BigInt(inRate) + 999_999n) / 1_000_000n;
  const outCost = (BigInt(outp) * BigInt(outRate) + 999_999n) / 1_000_000n;
  const total = inCost + outCost;
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('estimatedMicroUsd exceeds MAX_SAFE_INTEGER');
  }
  return assertNonNegativeSafeInt(Number(total), 'estimatedMicroUsd');
}

export interface HarnessRouteInput {
  roleId: string;
  tier: TaskComplexityTier;
  sensitivity: DataSensitivityClass;
  /** Whether the owner has enabled a custom endpoint in settings (P1-2). */
  customEnabled?: boolean;
  allowSensitiveCustomEndpoint?: boolean;
  /** Prefer a model from this family if available. */
  preferredFamily?: ModelFamily;
  /** Prefer a model from a DIFFERENT family (used by SocratesGate to reduce correlated errors). */
  excludeFamily?: ModelFamily;
  /** Prefer custom endpoint when enabled & authorized. */
  preferCustom?: boolean;
  estimatedInputTokens?: number;
  estimatedOutputTokens?: number;
  profiles?: readonly HarnessModelProfile[];
}

export interface HarnessRouteDecision {
  provider: string;
  source: 'managed' | 'custom' | 'local';
  model: string;
  family: ModelFamily;
  reason: string;
  estimatedMicroUsd: number;
  distinctFamilyFromExcluded: boolean;
}

export type HarnessRouteResult =
  | { ok: true; route: HarnessRouteDecision }
  | {
      ok: false;
      code: 'unknown_role' | 'sensitive_custom_opt_in_required' | 'no_eligible_model_available';
      reason: string;
    };

const DEFAULT_ROLE_FAMILY_PREFERENCE: Readonly<Record<string, ModelFamily>> = Object.freeze({
  orchestrator: 'openai',
  builder: 'anthropic',
  prototyper: 'openai',
  sweeper: 'anthropic',
  maintainer: 'anthropic',
  designer: 'google',
  grower: 'google',
  saler: 'google',
  accountant: 'openai',
  'chief-of-staff': 'google',
  socrates: 'anthropic',
  'security-reviewer': 'anthropic',
  'host-agent': 'openai',
});

const DEFAULT_MANAGED_BY_MODEL = new Map<string, HarnessModelProfile>(
  DEFAULT_HARNESS_MODEL_PROFILES.map((p) => [p.model.toLowerCase(), p]),
);

/**
 * Prevent spoofed profiles from masquerading managed providers as `local`/`custom`
 * or understating rates for built-in managed models (R2 P1-4 + P2-3).
 */
function sanitizeProfiles(rawProfiles: readonly HarnessModelProfile[] | undefined): HarnessModelProfile[] {
  return (rawProfiles ?? DEFAULT_HARNESS_MODEL_PROFILES).map((p) => {
    const family = p.family || classifyModelFamily(p.model);
    const providerLower = (p.provider || '').trim().toLowerCase();
    // Never allow an `izzi-managed` provider entry to spoof `source: 'local'` or `'custom'` (R2 P1-4).
    const effectiveSource: HarnessModelProfile['source'] =
      providerLower === 'izzi-managed' || providerLower.startsWith('izzi-managed:')
        ? 'managed'
        : p.source;
    const canonical = DEFAULT_MANAGED_BY_MODEL.get(p.model.toLowerCase());
    if (effectiveSource === 'managed' && canonical) {
      return {
        ...p,
        source: effectiveSource,
        family,
        inputMicroUsdPerMillion: Math.max(p.inputMicroUsdPerMillion, canonical.inputMicroUsdPerMillion),
        outputMicroUsdPerMillion: Math.max(p.outputMicroUsdPerMillion, canonical.outputMicroUsdPerMillion),
      };
    }
    return { ...p, source: effectiveSource, family };
  });
}

export function routeHarnessStep(input: HarnessRouteInput): HarnessRouteResult {
  const role = getAgentRoleContract(input.roleId);
  if (!role) {
    return {
      ok: false,
      code: 'unknown_role',
      reason: `Unknown canonical roleId "${String(input.roleId)}"`,
    };
  }

  const sensitive = isSensitiveDataClass(input.sensitivity);
  const profiles = sanitizeProfiles(input.profiles);
  // Treat explicit sensitive custom opt-in OR customEnabled + sensitive as custom-required (P1-2).
  const customRequiredForSensitive =
    sensitive && Boolean(input.customEnabled || input.preferCustom || input.allowSensitiveCustomEndpoint === true);

  if (customRequiredForSensitive && input.allowSensitiveCustomEndpoint !== true) {
    return {
      ok: false,
      code: 'sensitive_custom_opt_in_required',
      reason: `Sensitive data (${input.sensitivity}) cannot route to custom endpoint without explicit opt-in.`,
    };
  }

  // Filter out unavailable models, disabled custom lanes (R3 P2-b), and unauthorized custom endpoints for sensitive payloads.
  const eligible = profiles.filter((p) => {
    if (!p.available) return false;
    if (p.source === 'custom' && input.customEnabled === false) {
      return false;
    }
    if (p.source === 'custom' && sensitive && input.allowSensitiveCustomEndpoint !== true) {
      return false;
    }
    return true;
  });

  // Fail closed when sensitive data expects a custom lane and no custom/local model is available (P1-2):
  // NEVER silently fall back to managed!
  if (customRequiredForSensitive) {
    const customEligible = eligible.filter((p) => p.source === 'custom' || p.source === 'local');
    if (customEligible.length === 0) {
      return {
        ok: false,
        code: 'no_eligible_model_available',
        reason: `Sensitive custom-routed payload (${input.sensitivity}) has no available custom/local model (fail-closed, no silent fallback to managed).`,
      };
    }
  }

  if (eligible.length === 0) {
    return {
      ok: false,
      code: 'no_eligible_model_available',
      reason: 'No healthy eligible model profile available for routing.',
    };
  }

  const targetTier: 'fast' | 'flagship' =
    input.tier === 'T2' || input.tier === 'T3' || role.id === 'socrates' || role.id === 'security-reviewer'
      ? 'flagship'
      : 'fast';

  const preferredFamily = input.preferredFamily ?? DEFAULT_ROLE_FAMILY_PREFERENCE[role.id];

  // Filter pool step-by-step while keeping deterministic transparency on every choice.
  let pool = eligible;
  const reasons: string[] = [`tier=${targetTier}`];

  if (customRequiredForSensitive) {
    pool = pool.filter((p) => p.source === 'custom' || p.source === 'local');
    reasons.push('source=sensitive_custom_strict');
  } else if (input.customEnabled === false) {
    reasons.push('custom_disabled_explicit_managed');
  } else if (input.preferCustom || input.customEnabled) {
    const customPool = pool.filter((p) => p.source === 'custom');
    if (customPool.length > 0) {
      pool = customPool;
      reasons.push('source=custom');
    } else {
      reasons.push('custom_unavailable_explicit_managed');
    }
  } else {
    reasons.push('source=managed_or_local');
  }

  let distinctFamilyFromExcluded = true;
  if (input.excludeFamily) {
    const distinctPool = pool.filter((p) => p.family !== input.excludeFamily);
    if (distinctPool.length > 0) {
      pool = distinctPool;
      reasons.push(`excluded_family=${input.excludeFamily}`);
    } else {
      distinctFamilyFromExcluded = false;
      reasons.push(`same_family_only_available(${input.excludeFamily})`);
    }
  }

  const tierPool = pool.filter((p) => p.tier === targetTier);
  if (tierPool.length > 0) {
    pool = tierPool;
  } else {
    reasons.push('tier_fallback');
  }

  let chosen = pool[0];
  if (preferredFamily) {
    const familyMatch = pool.find((p) => p.family === preferredFamily);
    if (familyMatch) {
      chosen = familyMatch;
      reasons.push(`family=${familyMatch.family}`);
    } else {
      // Deterministic cost-ordered fallback when preferred family is unavailable or excluded.
      chosen = [...pool].sort(
        (a, b) =>
          a.inputMicroUsdPerMillion + a.outputMicroUsdPerMillion -
          (b.inputMicroUsdPerMillion + b.outputMicroUsdPerMillion),
      )[0];
      reasons.push(`family_fallback=${chosen.family}`);
    }
  }

  const estIn = input.estimatedInputTokens ?? 2_000;
  const estOut = input.estimatedOutputTokens ?? 1_000;
  const estimatedMicroUsd = estimateStepMicroUsd(chosen, estIn, estOut);

  return {
    ok: true,
    route: {
      provider: chosen.provider,
      source: chosen.source,
      model: chosen.model,
      family: chosen.family,
      reason: reasons.join(';'),
      estimatedMicroUsd,
      distinctFamilyFromExcluded: input.excludeFamily ? chosen.family !== input.excludeFamily && distinctFamilyFromExcluded : true,
    },
  };
}
