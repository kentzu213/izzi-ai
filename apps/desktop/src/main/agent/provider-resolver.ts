import type { ChatProvider } from './chat-provider';
import { CustomOpenAIProvider } from './custom-openai-provider';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { ProviderSettingsStore, validateCustomConfig } from './provider-settings-store';
import { SecretStore } from './secret-store';

export type ModelFamily = 'openai' | 'anthropic' | 'google' | 'xai' | 'local' | 'unknown';

export type DataSensitivityClass = 'general' | 'internal' | 'crm_pii' | 'finance_confidential';

const SENSITIVITY_RANK: Readonly<Record<DataSensitivityClass, number>> = Object.freeze({
  general: 0,
  internal: 1,
  crm_pii: 2,
  finance_confidential: 3,
});

/**
 * Normalize a data sensitivity label.
 * Absent/null defaults to `'general'`; ANY unknown non-empty value fails CLOSED
 * to `'finance_confidential'` (highest sensitivity tier, P3).
 */
export function normalizeDataSensitivity(value: unknown): DataSensitivityClass {
  if (value === undefined || value === null || value === '') {
    return 'general';
  }
  if (
    value === 'general' ||
    value === 'internal' ||
    value === 'crm_pii' ||
    value === 'finance_confidential'
  ) {
    return value;
  }
  return 'finance_confidential';
}

/** Sticky upward lattice join for data sensitivity (general < internal < crm_pii < finance_confidential). */
export function maxDataSensitivity(
  ...levels: ReadonlyArray<DataSensitivityClass | undefined | null>
): DataSensitivityClass {
  let highest: DataSensitivityClass = 'general';
  for (const level of levels) {
    if (!level) continue;
    const normalized = normalizeDataSensitivity(level);
    if (SENSITIVITY_RANK[normalized] > SENSITIVITY_RANK[highest]) {
      highest = normalized;
    }
  }
  return highest;
}

export interface ResolveProviderOptions {
  /** Data sensitivity of the payload. `crm_pii` and `finance_confidential` fail closed without explicit opt-in. */
  sensitivity?: DataSensitivityClass;
  /** Explicit owner opt-in allowing sensitive CRM/finance data to be sent to a custom endpoint. */
  allowSensitiveCustomEndpoint?: boolean;
  /** Optional managed model identifier label for routing trace transparency. */
  managedModel?: string;
}

export type ProviderResolution =
  | {
      ok: true;
      provider: ChatProvider;
      source: 'managed' | 'custom';
      providerId: string;
      model: string;
      family: ModelFamily;
      reason: string;
      fellBackToManaged: boolean;
    }
  | {
      ok: false;
      code: 'sensitive_custom_opt_in_required' | 'sensitive_custom_unavailable_fail_closed';
      source: 'none';
      reason: string;
    };

/** Deterministically classify a model ID into its provider family (used for cross-family Socrates routing). */
export function classifyModelFamily(model: string): ModelFamily {
  const m = (model || '').trim().toLowerCase();
  if (!m) return 'unknown';
  if (/^(?:claude|anthropic\/)/.test(m)) return 'anthropic';
  if (/^(?:gpt-|o1|o3|o4|openai\/|codex)/.test(m)) return 'openai';
  if (/^(?:gemini|google\/)/.test(m)) return 'google';
  if (/^(?:grok|xai\/)/.test(m)) return 'xai';
  if (/^(?:llama|mistral|qwen|deepseek|codellama|ollama\/|local)/.test(m)) return 'local';
  return 'unknown';
}

export function isSensitiveDataClass(sensitivity: DataSensitivityClass | undefined): boolean {
  return sensitivity === 'crm_pii' || sensitivity === 'finance_confidential';
}

/**
 * ProviderResolver — the single place that enforces routing (managed XOR custom)
 * with transparent trace metadata and fail-closed sensitivity protection.
 *
 *  - `resolveWithTrace(opts)`: preferred Phase 2 API returning explicit
 *    `{ provider, source, providerId, model, family, reason, fellBackToManaged }`.
 *    For sensitive data (`crm_pii`, `finance_confidential`), custom endpoints
 *    require explicit opt-in and NEVER silently fall back to managed on invalid
 *    custom config/key.
 *  - `resolve()`: legacy backward-compatible wrapper for general non-sensitive chat.
 */
export class ProviderResolver {
  private settings: ProviderSettingsStore;
  private secrets: SecretStore;
  private managed: ManagedAgentProvider;

  constructor(settings: ProviderSettingsStore, secrets: SecretStore, managed: ManagedAgentProvider) {
    this.settings = settings;
    this.secrets = secrets;
    this.managed = managed;
  }

  resolveWithTrace(opts: ResolveProviderOptions = {}): ProviderResolution {
    const sensitivity = opts.sensitivity ?? 'general';
    const sensitive = isSensitiveDataClass(sensitivity);
    const managedModel = opts.managedModel?.trim() || 'izzi-smart';

    if (!this.settings.isCustomEnabled()) {
      return {
        ok: true,
        provider: this.managed,
        source: 'managed',
        providerId: 'izzi-managed',
        model: managedModel,
        family: classifyModelFamily(managedModel),
        reason: 'custom_disabled_using_managed',
        fellBackToManaged: false,
      };
    }

    // Custom endpoint is enabled.
    if (sensitive && opts.allowSensitiveCustomEndpoint !== true) {
      return {
        ok: false,
        code: 'sensitive_custom_opt_in_required',
        source: 'none',
        reason: `Sensitive payload (${sensitivity}) requires explicit custom-endpoint opt-in before routing.`,
      };
    }

    const config = this.settings.getConfig();
    const validation = validateCustomConfig(config);
    const key = this.secrets.getKey();

    if (!validation.ok || !config || !key) {
      const missingReason = !config
        ? 'custom_config_missing'
        : !validation.ok
          ? `custom_config_invalid:${validation.errors.join(';') || 'unknown'}`
          : 'custom_api_key_missing';

      // Fail closed for sensitive payloads: never silently reroute sensitive data to managed.
      if (sensitive) {
        return {
          ok: false,
          code: 'sensitive_custom_unavailable_fail_closed',
          source: 'none',
          reason: `Sensitive payload (${sensitivity}) refused silent fallback to managed (${missingReason}).`,
        };
      }

      return {
        ok: true,
        provider: this.managed,
        source: 'managed',
        providerId: 'izzi-managed',
        model: managedModel,
        family: classifyModelFamily(managedModel),
        reason: `explicit_fallback_to_managed:${missingReason}`,
        fellBackToManaged: true,
      };
    }

    return {
      ok: true,
      provider: new CustomOpenAIProvider(config, key, (text) => this.secrets.redact(text)),
      source: 'custom',
      providerId: 'custom-openai',
      model: config.selectedModel,
      family: classifyModelFamily(config.selectedModel),
      reason: 'custom_enabled_and_valid',
      fellBackToManaged: false,
    };
  }

  resolve(): ChatProvider {
    const res = this.resolveWithTrace({ sensitivity: 'general' });
    if (!res.ok) {
      // Unreachable for sensitivity='general', kept for exhaustiveness.
      return this.managed;
    }
    return res.provider;
  }
}
