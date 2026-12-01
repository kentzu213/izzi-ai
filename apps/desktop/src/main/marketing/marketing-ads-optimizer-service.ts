/**
 * Main-process Read-Only / Draft-First Ads Optimizer Service.
 *
 * Bridges:
 * - SHA-256 commit-pinned bundled Ads Optimizer Skills (`marketing-ads-skills.ts`)
 * - Pure deterministic KPI 3-tier / Unit Economics (POAS/ROAS/MER) / 5-Layer Diagnostic Engine
 * - Workspace KPI & Unit Economics config persisted locally in `DatabaseManager` settings
 * - Zero-PII gate (`secret-pii-gate.ts`) before any LLM synthesis or KnowledgeStore capture
 * - Graceful deterministic fallback on offline / timeout / HTTP 402 quota errors
 *
 * Security & Authority:
 * - Strictly read-only & `--draft` only; never executes Meta Ads write mutations.
 * - Derives workspace + role strictly from live `resolveAuthority()` & `currentIdentityId()`.
 * - Never writes customer PII or access tokens into logs, prompts, or SQLite knowledge.
 *
 * @module main/marketing/marketing-ads-optimizer-service
 */
import type {
  CustomerCareAuthority,
  CustomerCareAuthorityLookup,
  CustomerCareRole,
} from '../../shared/customer-care-types';
import {
  ADS_DATE_PRESETS,
  ADS_PROVIDERS,
  type AdsDatePreset,
  type AdsHealthStatus,
  type AdsOverviewPayload,
  type AdsPageBreakdown,
  type AdsProvider,
  type UnifiedAdCampaign,
} from '../../shared/marketing-ads-types';
import {
  ADS_SCHEDULE_TEMPLATE_PREVIEWS,
  buildAdsOptimizerLlmPrompt,
  diagnoseAdsSnapshot,
  getDefaultAdsOptimizerConfig,
  validateAdsOptimizerConfig,
  type AdsOptimizationAnalysisResult,
  type AdsOptimizerConfigResult,
  type AdsOptimizerFailure,
  type AdsOptimizerSkillSummary,
  type AdsWorkspaceOptimizerConfig,
} from '../../shared/marketing-ads-optimizer';
import { containsSensitiveMaterial, redactSensitiveText } from '../../shared/secret-pii-gate';
import type { KnowledgeStore } from '../knowledge/knowledge-store';
import {
  AGENT_PROFILE_FALLBACK_MODEL,
  AGENT_PROFILE_MODEL,
  type AgentProfileChat,
} from '../agents/memory/agent-profile-service';
import {
  buildAdsSkillsReferenceBlock,
  loadAdsOptimizerSkills,
  selectAdsOptimizerSkills,
  toPublicAdsSkillSummary,
  type AdsOptimizerKnowledgeSkill,
} from './marketing-ads-skills';

const READ_ROLES: ReadonlySet<CustomerCareRole> = new Set(['owner', 'manager', 'editor', 'reviewer', 'viewer']);
const ANALYZE_ROLES: ReadonlySet<CustomerCareRole> = new Set(['owner', 'manager', 'editor']);
const CONFIG_MANAGE_ROLES: ReadonlySet<CustomerCareRole> = new Set(['owner', 'manager']);
const CAMPAIGN_ID_PATTERN = /^[0-9]{5,30}$/;
const CALL_TIMEOUT_MS = 45_000;
const QUOTA_RE = /\b402\b|insufficient|quota/i;

export interface AdsOptimizerSettingsStore {
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
}

export interface MarketingAdsOptimizerServiceOptions {
  resolveAuthority: () => Promise<CustomerCareAuthorityLookup>;
  currentIdentityId: () => string | null;
  settingsStore: AdsOptimizerSettingsStore;
  skillsRoot: string;
  knowledgeStore: Pick<KnowledgeStore, 'capture'>;
  chat: AgentProfileChat;
  onKnowledgeMutated?: () => void;
  now?: () => number;
}

export interface SaveAdsLessonInput {
  title: string;
  summary: string;
  topicKey?: string;
  kind?: 'lesson' | 'procedure' | 'pitfall';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function configStorageKey(workspaceId: string): string {
  return `ads_optimizer_config:${workspaceId}`;
}

const VALID_HEALTH = new Set<AdsHealthStatus>(['good', 'high_frequency', 'high_cost', 'paused', 'learning']);

function finiteNonNeg(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function finiteNullableNonNeg(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function clampStr(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function sanitizeOverviewForOptimizer(raw: unknown, expectedWorkspaceId: string): AdsOverviewPayload | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.workspaceId !== expectedWorkspaceId) return null;
  if (typeof raw.datePreset !== 'string' || !(ADS_DATE_PRESETS as readonly string[]).includes(raw.datePreset)) {
    return null;
  }
  if (!isPlainRecord(raw.blended) || !Array.isArray(raw.campaigns) || !Array.isArray(raw.pages)) {
    return null;
  }
  if (raw.campaigns.length > 500 || raw.pages.length > 200) return null;

  const b = raw.blended;
  const reportingCurrency = typeof raw.reportingCurrency === 'string' && /^[A-Z]{3}$/.test(raw.reportingCurrency.trim().toUpperCase())
    ? raw.reportingCurrency.trim().toUpperCase()
    : 'VND';
  let fxRates: Record<string, number> | undefined;
  if (isPlainRecord(raw.fxRates)) {
    const cleanFx: Record<string, number> = {};
    for (const [code, rate] of Object.entries(raw.fxRates).slice(0, 16)) {
      if (/^[A-Z]{3}$/.test(code) && typeof rate === 'number' && Number.isFinite(rate) && rate > 0 && rate <= 1_000_000) {
        cleanFx[code] = rate;
      }
    }
    if (Object.keys(cleanFx).length > 0) fxRates = cleanFx;
  }

  const pages: AdsPageBreakdown[] = [];
  for (const item of raw.pages) {
    if (!isPlainRecord(item)) continue;
    const pid = clampStr(item.pageId, 64);
    if (!pid) continue;
    pages.push({
      pageId: pid,
      pageName: typeof item.pageName === 'string' && item.pageName.trim() ? item.pageName.trim().slice(0, 120) : null,
      spend: finiteNonNeg(item.spend),
      impressions: finiteNonNeg(item.impressions),
      clicks: finiteNonNeg(item.clicks),
      messagingConversations: finiteNonNeg(item.messagingConversations),
      costPerMessagingConversation: finiteNullableNonNeg(item.costPerMessagingConversation),
      crmPhoneLeads: finiteNonNeg(item.crmPhoneLeads),
      costPerPhoneLead: finiteNullableNonNeg(item.costPerPhoneLead),
      phoneCaptureRate: finiteNullableNonNeg(item.phoneCaptureRate),
      crmDeposits: finiteNonNeg(item.crmDeposits),
      costPerDeposit: finiteNullableNonNeg(item.costPerDeposit),
      campaignsCount: finiteNonNeg(item.campaignsCount),
    });
  }

  const campaigns: UnifiedAdCampaign[] = [];
  for (const item of raw.campaigns) {
    if (!isPlainRecord(item)) continue;
    const id = clampStr(item.id, 40);
    if (!CAMPAIGN_ID_PATTERN.test(id)) continue;
    const provider: AdsProvider = typeof item.provider === 'string' && (ADS_PROVIDERS as readonly string[]).includes(item.provider)
      ? (item.provider as AdsProvider)
      : 'facebook_ads';
    const health: AdsHealthStatus = typeof item.health === 'string' && VALID_HEALTH.has(item.health as AdsHealthStatus)
      ? (item.health as AdsHealthStatus)
      : 'good';
    campaigns.push({
      id,
      adAccountId: clampStr(item.adAccountId, 64),
      adAccountName: clampStr(item.adAccountName, 120),
      provider,
      name: clampStr(item.name, 160),
      status: clampStr(item.status, 32),
      effectiveStatus: clampStr(item.effectiveStatus, 32),
      objective: typeof item.objective === 'string' ? item.objective.trim().slice(0, 64) : null,
      dailyBudget: finiteNullableNonNeg(item.dailyBudget),
      lifetimeBudget: finiteNullableNonNeg(item.lifetimeBudget),
      pageId: typeof item.pageId === 'string' && item.pageId.trim() ? item.pageId.trim().slice(0, 64) : null,
      pageName: typeof item.pageName === 'string' && item.pageName.trim() ? item.pageName.trim().slice(0, 120) : null,
      currency: typeof item.currency === 'string' ? item.currency.trim().toUpperCase().slice(0, 6) : undefined,
      spend: finiteNonNeg(item.spend),
      impressions: finiteNonNeg(item.impressions),
      clicks: finiteNonNeg(item.clicks),
      reach: finiteNonNeg(item.reach),
      ctr: finiteNonNeg(item.ctr),
      cpc: finiteNonNeg(item.cpc),
      cpm: finiteNonNeg(item.cpm),
      frequency: finiteNonNeg(item.frequency),
      messagingConversations: finiteNonNeg(item.messagingConversations),
      costPerMessagingConversation: finiteNullableNonNeg(item.costPerMessagingConversation),
      health,
      healthReasons: [],
    });
  }

  return {
    workspaceId: expectedWorkspaceId,
    datePreset: raw.datePreset as AdsDatePreset,
    platform: raw.platform === 'all' || (typeof raw.platform === 'string' && (ADS_PROVIDERS as readonly string[]).includes(raw.platform))
      ? (raw.platform as AdsProvider | 'all')
      : 'all',
    accountId: typeof raw.accountId === 'string' ? raw.accountId.slice(0, 64) : null,
    pageId: typeof raw.pageId === 'string' ? raw.pageId.slice(0, 64) : null,
    reportingCurrency,
    fxRates,
    hasMixedCurrencies: Boolean(raw.hasMixedCurrencies),
    syncedAt: typeof raw.syncedAt === 'string' ? raw.syncedAt.slice(0, 64) : '',
    cached: Boolean(raw.cached),
    connectedProviders: ['facebook_ads'],
    blended: {
      spend: finiteNonNeg(b.spend),
      impressions: finiteNonNeg(b.impressions),
      clicks: finiteNonNeg(b.clicks),
      reach: finiteNonNeg(b.reach),
      ctr: finiteNonNeg(b.ctr),
      cpc: finiteNonNeg(b.cpc),
      cpm: finiteNonNeg(b.cpm),
      messagingConversations: finiteNonNeg(b.messagingConversations),
      costPerMessagingConversation: finiteNullableNonNeg(b.costPerMessagingConversation),
      crmPhoneLeads: finiteNonNeg(b.crmPhoneLeads),
      costPerPhoneLead: finiteNullableNonNeg(b.costPerPhoneLead),
      phoneCaptureRate: finiteNullableNonNeg(b.phoneCaptureRate),
      attributedCrmPhoneLeads: b.attributedCrmPhoneLeads !== undefined ? finiteNonNeg(b.attributedCrmPhoneLeads) : undefined,
      unattributedCrmPhoneLeads: b.unattributedCrmPhoneLeads !== undefined ? finiteNonNeg(b.unattributedCrmPhoneLeads) : undefined,
      attributedCostPerPhoneLead: b.attributedCostPerPhoneLead !== undefined ? finiteNullableNonNeg(b.attributedCostPerPhoneLead) : undefined,
      attributedPhoneCaptureRate: b.attributedPhoneCaptureRate !== undefined ? finiteNullableNonNeg(b.attributedPhoneCaptureRate) : undefined,
      crmDeposits: finiteNonNeg(b.crmDeposits),
      costPerDeposit: finiteNullableNonNeg(b.costPerDeposit),
    },
    channels: [],
    accounts: [],
    pages,
    campaigns,
    daily: [],
  };
}

export class MarketingAdsOptimizerService {
  private readonly now: () => number;
  private readonly skills: readonly AdsOptimizerKnowledgeSkill[];

  constructor(private readonly options: MarketingAdsOptimizerServiceOptions) {
    this.now = options.now ?? Date.now;
    this.skills = loadAdsOptimizerSkills(options.skillsRoot);
  }

  private async gate(
    allowedRoles: ReadonlySet<CustomerCareRole>,
  ): Promise<{ ok: true; authority: CustomerCareAuthority } | AdsOptimizerFailure> {
    let authority: CustomerCareAuthorityLookup;
    try {
      authority = await this.options.resolveAuthority();
    } catch {
      return { ok: false, error: 'unavailable', message: 'Không kiểm tra được quyền workspace. Thử lại sau.' };
    }
    if (authority === 'unavailable') {
      return { ok: false, error: 'unavailable', message: 'Không kết nối được máy chủ quyền workspace.' };
    }
    if (!authority) {
      return { ok: false, error: 'auth', message: 'Vui lòng đăng nhập để dùng Trợ lý Tối ưu Quảng cáo.' };
    }
    const currentId = this.options.currentIdentityId();
    if (!currentId || authority.identityId !== currentId) {
      return { ok: false, error: 'auth', message: 'Phiên đăng nhập vừa thay đổi. Vui lòng thử lại.' };
    }
    if (!allowedRoles.has(authority.role)) {
      return { ok: false, error: 'forbidden', message: 'Vai trò hiện tại không có quyền thực hiện thao tác này.' };
    }
    return { ok: true, authority };
  }

  private readWorkspaceConfig(workspaceId: string): AdsWorkspaceOptimizerConfig {
    const raw = this.options.settingsStore.getSetting(configStorageKey(workspaceId));
    if (!raw) return getDefaultAdsOptimizerConfig('messenger_lead_vn');
    try {
      const parsed = JSON.parse(raw) as unknown;
      return validateAdsOptimizerConfig(parsed) ?? getDefaultAdsOptimizerConfig('messenger_lead_vn');
    } catch {
      return getDefaultAdsOptimizerConfig('messenger_lead_vn');
    }
  }

  async getConfig(): Promise<AdsOptimizerConfigResult | AdsOptimizerFailure> {
    const g = await this.gate(READ_ROLES);
    if (!g.ok) return g;
    return { ok: true, config: this.readWorkspaceConfig(g.authority.workspaceId) };
  }

  async saveConfig(input: unknown): Promise<AdsOptimizerConfigResult | AdsOptimizerFailure> {
    const g = await this.gate(CONFIG_MANAGE_ROLES);
    if (!g.ok) return g;
    const validated = validateAdsOptimizerConfig(input);
    if (!validated) {
      return {
        ok: false,
        error: 'invalid_input',
        message: 'Thông số KPI hoặc Giá vốn không hợp lệ (kiểm tra phạm vi số và số đơn giao <= số đơn chốt).',
      };
    }
    const stamped: AdsWorkspaceOptimizerConfig = {
      ...validated,
      updatedAt: new Date(this.now()).toISOString(),
    };
    try {
      this.options.settingsStore.setSetting(configStorageKey(g.authority.workspaceId), JSON.stringify(stamped));
      return { ok: true, config: stamped };
    } catch {
      return { ok: false, error: 'unavailable', message: 'Không lưu được cấu hình KPI & Giá vốn. Vui lòng thử lại.' };
    }
  }

  async listSkills(): Promise<{ ok: true; skills: AdsOptimizerSkillSummary[] } | AdsOptimizerFailure> {
    const g = await this.gate(READ_ROLES);
    if (!g.ok) return g;
    return {
      ok: true,
      skills: this.skills.map(toPublicAdsSkillSummary),
    };
  }

  async analyzeWithPrompt(input: unknown): Promise<AdsOptimizationAnalysisResult | AdsOptimizerFailure> {
    const g = await this.gate(ANALYZE_ROLES);
    if (!g.ok) return g;
    if (!isPlainRecord(input)) {
      return { ok: false, error: 'invalid_input', message: 'Thiếu dữ liệu phân tích quảng cáo.' };
    }

    const rawPrompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (rawPrompt.length < 2 || rawPrompt.length > 1_000) {
      return { ok: false, error: 'invalid_input', message: 'Prompt cần từ 2 đến 1.000 ký tự.' };
    }
    if (containsSensitiveMaterial(rawPrompt)) {
      return {
        ok: false,
        error: 'pii_blocked',
        message: 'Bị chặn: không nhập SĐT, email, số thẻ hay access token vào prompt phân tích Ads.',
      };
    }

    const overview = sanitizeOverviewForOptimizer(input.overview, g.authority.workspaceId);
    if (!overview) {
      return { ok: false, error: 'invalid_input', message: 'Dữ liệu báo cáo Ads không hợp lệ, quá giới hạn hoặc sai workspace.' };
    }

    const rawSelected = Array.isArray(input.selectedCampaignIds) ? input.selectedCampaignIds : [];
    if (rawSelected.length > 100) {
      return { ok: false, error: 'invalid_input', message: 'Chỉ được chọn tối đa 100 chiến dịch mỗi lần phân tích.' };
    }
    const selectedCampaignIds: string[] = [];
    for (const id of rawSelected) {
      if (typeof id !== 'string' || !CAMPAIGN_ID_PATTERN.test(id)) {
        return { ok: false, error: 'invalid_input', message: 'Mã chiến dịch không hợp lệ.' };
      }
      if (!selectedCampaignIds.includes(id)) selectedCampaignIds.push(id);
    }

    const config = input.config !== undefined
      ? (validateAdsOptimizerConfig(input.config) ?? this.readWorkspaceConfig(g.authority.workspaceId))
      : this.readWorkspaceConfig(g.authority.workspaceId);

    const safePrompt = redactSensitiveText(rawPrompt).text;
    const deterministic = diagnoseAdsSnapshot(overview, selectedCampaignIds, config);
    const triggeredLayers = deterministic.findings
      .filter((f) => f.state === 'fail' || f.state === 'unknown')
      .map((f) => f.layer);
    const selectedSkills = selectAdsOptimizerSkills(this.skills, safePrompt, triggeredLayers, 3);
    const skillsRef = buildAdsSkillsReferenceBlock(selectedSkills);

    const selectedSet = new Set(selectedCampaignIds);
    const selectedCampaigns = selectedSet.size > 0
      ? overview.campaigns.filter((c) => selectedSet.has(c.id))
      : overview.campaigns.filter((c) => c.spend > 0 || c.messagingConversations > 0);

    const llmPrompt = buildAdsOptimizerLlmPrompt({
      userPrompt: safePrompt,
      scopeLabel: deterministic.scopeLabel,
      overview,
      selectedCampaigns,
      accountSummary: deterministic.accountSummary,
      findings: deterministic.findings,
      draftActions: deterministic.draftActions,
      skillsReferenceBlock: skillsRef,
    });

    // Redact any incidental sensitive pattern from campaign/page names before external model call.
    const cleanUserMessage = redactSensitiveText(llmPrompt.userMessage).text;

    let aiSynthesis: string | null = null;
    let fallbackUsed = false;
    let fallbackReason: string | null = null;

    const models = [AGENT_PROFILE_MODEL, AGENT_PROFILE_FALLBACK_MODEL];
    for (const model of models) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
      try {
        const res = await this.options.chat(
          {
            systemPrompt: llmPrompt.systemPrompt,
            message: cleanUserMessage,
            model,
            enableTools: false,
            maxTokens: model === AGENT_PROFILE_MODEL ? 2_400 : 1_200,
          },
          controller.signal,
        );
        if (res.error) {
          if (QUOTA_RE.test(res.error)) {
            fallbackUsed = true;
            fallbackReason = 'Hết hạn mức AI (402) - hiển thị chẩn đoán tất định 5 tầng.';
            break;
          }
          fallbackReason = 'Mô hình AI tạm gián đoạn - hiển thị chẩn đoán tất định 5 tầng.';
          continue;
        }
        const reply = (res.reply ?? '').trim();
        if (reply.length >= 20) {
          aiSynthesis = redactSensitiveText(reply).text.replace(/\u2014/g, '-');
          fallbackUsed = false;
          fallbackReason = null;
          break;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (QUOTA_RE.test(msg)) {
          fallbackUsed = true;
          fallbackReason = 'Hết hạn mức AI (402) - hiển thị chẩn đoán tất định 5 tầng.';
          break;
        }
        fallbackReason = 'Mô hình AI tạm gián đoạn - hiển thị chẩn đoán tất định 5 tầng.';
      } finally {
        clearTimeout(timer);
      }
    }

    // Re-verify authority & identity AFTER async AI calls to prevent cross-workspace or post-logout leakage.
    const afterGate = await this.gate(ANALYZE_ROLES);
    if (
      !afterGate.ok
      || afterGate.authority.identityId !== g.authority.identityId
      || afterGate.authority.workspaceId !== g.authority.workspaceId
    ) {
      return {
        ok: false,
        error: 'auth',
        message: 'Phiên đăng nhập hoặc workspace vừa thay đổi trong lúc phân tích. Vui lòng thử lại.',
      };
    }

    if (!aiSynthesis) {
      fallbackUsed = true;
      fallbackReason = fallbackReason ?? 'Chạy ở chế độ chẩn đoán tất định (offline/fallback).';
    }

    return {
      ok: true,
      generatedAt: new Date(this.now()).toISOString(),
      mode: 'read_only_draft',
      scopeLabel: deterministic.scopeLabel,
      selectedCampaignIds,
      accountSummary: deterministic.accountSummary,
      findings: deterministic.findings,
      draftActions: deterministic.draftActions,
      skillsUsed: selectedSkills.map(toPublicAdsSkillSummary),
      scheduleTemplates: [...ADS_SCHEDULE_TEMPLATE_PREVIEWS],
      aiSynthesis,
      fallbackUsed,
      fallbackReason,
    };
  }

  async saveLesson(input: unknown): Promise<{ ok: true; recordId: string } | AdsOptimizerFailure> {
    const g = await this.gate(ANALYZE_ROLES);
    if (!g.ok) return g;
    if (!isPlainRecord(input)) {
      return { ok: false, error: 'invalid_input', message: 'Dữ liệu bài học tối ưu không hợp lệ.' };
    }
    const raw = input as Partial<SaveAdsLessonInput>;
    const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
    const rawSummary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
    if (rawTitle.length < 4 || rawSummary.length < 8) {
      return { ok: false, error: 'invalid_input', message: 'Tiêu đề và nội dung bài học quá ngắn.' };
    }
    if (containsSensitiveMaterial({ title: rawTitle, summary: rawSummary })) {
      return {
        ok: false,
        error: 'pii_blocked',
        message: 'Bị chặn: bài học tối ưu Ads không được chứa SĐT, email, link Zalo, số thẻ hay access token.',
      };
    }

    const kind = raw.kind === 'procedure' || raw.kind === 'pitfall' ? raw.kind : 'lesson';
    const cleanTitle = redactSensitiveText(rawTitle).text.slice(0, 150);
    const cleanSummary = redactSensitiveText(rawSummary).text.slice(0, 1_100);
    const slug = (typeof raw.topicKey === 'string' && raw.topicKey.trim()
      ? raw.topicKey.trim()
      : cleanTitle)
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9:-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80);
    const topicKey = slug.startsWith('ads-') ? slug : `ads-lesson:${slug || 'general'}`;

    try {
      const record = this.options.knowledgeStore.capture({
        scope: 'project',
        workspaceId: g.authority.workspaceId,
        kind,
        title: cleanTitle,
        summary: cleanSummary,
        topicKey,
        source: { type: 'user', uri: `user://ads-optimizer/${new Date(this.now()).toISOString().slice(0, 10)}` },
        author: 'ads-optimizer',
        evidence: 'derived',
        confidence: 0.7,
        sensitivity: 'local',
      });
      this.options.onKnowledgeMutated?.();
      return { ok: true, recordId: record.id };
    } catch {
      return {
        ok: false,
        error: 'unavailable',
        message: 'Không lưu được bài học tối ưu Ads. Vui lòng thử lại sau.',
      };
    }
  }
}
