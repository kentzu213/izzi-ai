/**
 * Main-process Read-Only Background Ads AI Watchdog Scheduler (Phase 2).
 *
 * Mirrors `MarketingScheduler` lifecycle (`start`, `stop`, single-flight `tick`, `unref` timer):
 * - Evaluates enabled workspace schedules (`ads-pacing-stoploss-3h`, `ads-morning-brief-daily`, `ads-weekly-poas-creative`)
 *   with exact idempotent `lastSlotKey` deduplication.
 * - Strictly READ-ONLY: fetches latest Ads overview (+ optional Pancake POS refresh), runs deterministic 5-layer
 *   diagnosis (`diagnoseAdsSnapshot`), optionally invokes read-only AI synthesis when red alerts fire,
 *   stores redacted Zero-PII run history (capped at 12), pushes `marketingAds:watchEvent` to renderer,
 *   and raises an OS desktop notification on scheduled red alerts.
 *
 * @module main/marketing/marketing-ads-watchdog
 */
import { createHash, randomUUID } from 'node:crypto';
import type {
  CustomerCareAuthority,
  CustomerCareAuthorityLookup,
  CustomerCareRole,
} from '../../shared/customer-care-types';
import {
  ADS_DATE_PRESETS,
  type AdsDatePreset,
  type AdsOverviewPayload,
  type MarketingAdsOverviewResult,
} from '../../shared/marketing-ads-types';
import {
  ADS_SCHEDULE_TEMPLATE_PREVIEWS,
  ADS_WATCH_SCHEDULE_IDS,
  computeDueAdsScheduleSlot,
  diagnoseAdsSnapshot,
  normalizeAdsWatchSchedulerSnapshot,
  resolveVndMultiplier,
  validateAdsWatchSaveScheduleInput,
  type AdsOptimizerFailure,
  type AdsScheduleTemplateId,
  type AdsWatchEvent,
  type AdsWatchRunRecord,
  type AdsWatchScheduleRule,
  type AdsWatchSchedulerSnapshot,
  type AdsWorkspaceOptimizerConfig,
} from '../../shared/marketing-ads-optimizer';
import { redactSensitiveText } from '../../shared/secret-pii-gate';
import { sanitizeOverviewForOptimizer } from './marketing-ads-optimizer-service';
import type { DepartmentEventPayloadMap } from '../../shared/finance-types';
import {
  opaqueEventEntityId,
  type DepartmentEventPublisher,
} from '../work/department-event-bus';

export const ADS_WATCHDOG_TICK_MS = 60_000;
const MAX_RECENT_RUNS = 12;

// F9: Align read authority with `ADS_READ_ROLES` (`owner`/`manager`/`editor`).
const READ_ROLES: ReadonlySet<CustomerCareRole> = new Set(['owner', 'manager', 'editor']);
const RUN_ROLES: ReadonlySet<CustomerCareRole> = new Set(['owner', 'manager', 'editor']);
const MANAGE_ROLES: ReadonlySet<CustomerCareRole> = new Set(['owner', 'manager']);

export interface AdsWatchdogSettingsStore {
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
}

export interface AdsWatchdogServiceOptions {
  resolveAuthority: () => Promise<CustomerCareAuthorityLookup>;
  currentIdentityId: () => string | null;
  settingsStore: AdsWatchdogSettingsStore;
  getOverview: (input: { datePreset: AdsDatePreset; platform: 'all'; refresh?: boolean }) => Promise<MarketingAdsOverviewResult>;
  getOptimizerConfig: () => Promise<{ ok: true; config: AdsWorkspaceOptimizerConfig } | AdsOptimizerFailure>;
  syncPancakePosIfConnected?: (datePreset: AdsDatePreset) => Promise<void>;
  analyzeWithPrompt?: (input: {
    prompt: string;
    selectedCampaignIds: string[];
    overview: AdsOverviewPayload;
    config: AdsWorkspaceOptimizerConfig;
  }) => Promise<{ ok: true; aiSynthesis: string | null } | AdsOptimizerFailure>;
  notifyRenderer?: (event: AdsWatchEvent) => void;
  notifyDesktop?: (title: string, body: string) => void;
  /** Optional opt-in Zero-PII Telegram alert delivery on scheduled alert-state changes (ADS-04). */
  notifyTelegram?: (authority: CustomerCareAuthority, run: AdsWatchRunRecord) => Promise<void>;
  /** Optional Zero-PII Cross-Department Event Bus (Phase 4) for `ads.spend_synced` & `ads.anomaly_detected`. */
  eventBus?: DepartmentEventPublisher;
  now?: () => number;
  log?: (message: string, error?: unknown) => void;
}

export type AdsWatchSnapshotResult =
  | { ok: true; snapshot: AdsWatchSchedulerSnapshot }
  | AdsOptimizerFailure;

export type AdsWatchRunResult =
  | { ok: true; snapshot: AdsWatchSchedulerSnapshot; run: AdsWatchRunRecord }
  | AdsOptimizerFailure;

function storageKey(workspaceId: string): string {
  return `ads_watch_scheduler:v1:${workspaceId}`;
}

function eventWatermarkKey(workspaceId: string): string {
  return `ads_watch_event_watermarks:v1:${workspaceId}`;
}

/** Account business date in Vietnam timezone (UTC+7) so daily high-water marks align with VN ad accounts. */
function localVnBusinessDateIso(ms: number): string {
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  return new Date(safeMs + 7 * 3_600_000).toISOString().slice(0, 10);
}

const MAX_FUTURE_SKEW_MS = 24 * 3_600_000;
const UTC7_ACCOUNT_TIMEZONES = new Set([
  'asia/ho_chi_minh',
  'asia/saigon',
  'asia/bangkok',
  'asia/jakarta',
  'asia/phnom_penh',
  'asia/vientiane',
  'asia/pontianak',
  'etc/gmt-7',
  'utc+7',
  '+07:00',
]);

/** True when any enabled ad account declares an explicit non-UTC+7 timezone (skip VN-midnight spend delta). */
function hasNonUtc7AdAccount(overview: AdsOverviewPayload): boolean {
  if (!Array.isArray(overview.accounts) || overview.accounts.length === 0) return false;
  for (const acct of overview.accounts) {
    if (acct?.enabled === false) continue;
    const tz = typeof acct?.timezoneName === 'string' ? acct.timezoneName.trim().toLowerCase() : '';
    if (tz.length > 0 && !UTC7_ACCOUNT_TIMEZONES.has(tz)) {
      return true;
    }
  }
  return false;
}

interface AdsEventWatermarkState {
  date: string;
  emittedSpendVnd: number;
  emittedAnomalyKeys: string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function scheduleNameFor(id: AdsScheduleTemplateId): string {
  return ADS_SCHEDULE_TEMPLATE_PREVIEWS.find((t) => t.id === id)?.name ?? id;
}

function defaultDatePresetForSchedule(id: AdsScheduleTemplateId): AdsDatePreset {
  switch (id) {
    case 'ads-pacing-stoploss-3h':
      return 'today';
    case 'ads-morning-brief-daily':
      return 'last_7d';
    case 'ads-weekly-poas-creative':
      return 'last_14d';
  }
}

function safeCleanText(text: string, maxLen: number): string {
  return redactSensitiveText(text).text.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function formatVndShort(amount: number): string {
  return `${Math.round(amount).toLocaleString('vi-VN')} đ`;
}

export class AdsWatchdogService {
  private readonly now: () => number;
  private readonly log: (message: string, error?: unknown) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private stopped = false;
  private readonly attemptedSlots = new Set<string>();

  constructor(private readonly options: AdsWatchdogServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => undefined);
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick();
    }, ADS_WATCHDOG_TICK_MS);
    if (typeof this.timer === 'object' && typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async gate(
    allowedRoles: ReadonlySet<CustomerCareRole>,
  ): Promise<{ ok: true; authority: CustomerCareAuthority } | AdsOptimizerFailure> {
    let authority: CustomerCareAuthorityLookup;
    try {
      authority = await this.options.resolveAuthority();
    } catch {
      return { ok: false, error: 'unavailable', message: 'Không kiểm tra được quyền workspace.' };
    }
    if (authority === 'unavailable') {
      return { ok: false, error: 'unavailable', message: 'Không kết nối được máy chủ quyền workspace.' };
    }
    if (!authority) {
      return { ok: false, error: 'auth', message: 'Vui lòng đăng nhập để dùng Lịch theo dõi AI.' };
    }
    const currentId = this.options.currentIdentityId();
    if (!currentId || authority.identityId !== currentId) {
      return { ok: false, error: 'auth', message: 'Phiên đăng nhập vừa thay đổi. Vui lòng thử lại.' };
    }
    if (!allowedRoles.has(authority.role)) {
      return { ok: false, error: 'forbidden', message: 'Vai trò hiện tại không có quyền thao tác lịch theo dõi AI.' };
    }
    return { ok: true, authority };
  }

  private readSnapshot(workspaceId: string): AdsWatchSchedulerSnapshot {
    const raw = this.options.settingsStore.getSetting(storageKey(workspaceId));
    if (!raw) return normalizeAdsWatchSchedulerSnapshot(null);
    try {
      return normalizeAdsWatchSchedulerSnapshot(JSON.parse(raw) as unknown);
    } catch {
      return normalizeAdsWatchSchedulerSnapshot(null);
    }
  }

  private writeSnapshot(workspaceId: string, snapshot: AdsWatchSchedulerSnapshot): AdsWatchSchedulerSnapshot {
    const normalized = normalizeAdsWatchSchedulerSnapshot(snapshot);
    this.options.settingsStore.setSetting(storageKey(workspaceId), JSON.stringify(normalized));
    return normalized;
  }

  private readEventWatermark(
    workspaceId: string,
    businessDate: string,
  ): { state: AdsEventWatermarkState; isOlderDate: boolean } {
    const raw = this.options.settingsStore.getSetting(eventWatermarkKey(workspaceId));
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (
          isPlainRecord(parsed)
          && typeof parsed.date === 'string'
          && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date)
          && typeof parsed.emittedSpendVnd === 'number'
          && Number.isSafeInteger(parsed.emittedSpendVnd)
          && parsed.emittedSpendVnd >= 0
          && Array.isArray(parsed.emittedAnomalyKeys)
        ) {
          const persisted: AdsEventWatermarkState = {
            date: parsed.date,
            emittedSpendVnd: parsed.emittedSpendVnd,
            emittedAnomalyKeys: parsed.emittedAnomalyKeys.filter((k): k is string => typeof k === 'string').slice(-100),
          };
          const maxAllowedDate = localVnBusinessDateIso(this.now() + MAX_FUTURE_SKEW_MS);
          // Corrupt far-future watermark (> 1 day ahead of clock) resets cleanly instead of freezing events forever!
          if (parsed.date > maxAllowedDate) {
            return {
              state: { date: businessDate, emittedSpendVnd: 0, emittedAnomalyKeys: [] },
              isOlderDate: false,
            };
          }
          // Date-monotonic guard: NEVER let an older/cached D-1 snapshot overwrite day D's watermark!
          if (parsed.date > businessDate) {
            return { state: persisted, isOlderDate: true };
          }
          if (parsed.date === businessDate) {
            return { state: persisted, isOlderDate: false };
          }
        }
      } catch {
        // Corrupt watermark falls back cleanly to fresh state for this date.
      }
    }
    return {
      state: { date: businessDate, emittedSpendVnd: 0, emittedAnomalyKeys: [] },
      isOlderDate: false,
    };
  }

  private writeEventWatermark(workspaceId: string, state: AdsEventWatermarkState): void {
    this.options.settingsStore.setSetting(
      eventWatermarkKey(workspaceId),
      JSON.stringify({
        date: state.date,
        emittedSpendVnd: Math.max(0, Math.trunc(state.emittedSpendVnd)),
        emittedAnomalyKeys: state.emittedAnomalyKeys.slice(-100),
      }),
    );
  }

  async getSnapshot(): Promise<AdsWatchSnapshotResult> {
    const g = await this.gate(READ_ROLES);
    if (!g.ok) return g;
    return { ok: true, snapshot: this.readSnapshot(g.authority.workspaceId) };
  }

  async saveSchedule(input: unknown): Promise<AdsWatchSnapshotResult> {
    const g = await this.gate(MANAGE_ROLES);
    if (!g.ok) return g;
    const parsed = validateAdsWatchSaveScheduleInput(input);
    if (!parsed) {
      return { ok: false, error: 'invalid_input', message: 'Thông số lịch theo dõi AI không hợp lệ.' };
    }
    const current = this.readSnapshot(g.authority.workspaceId);
    const rules = current.rules.map((rule) => (
      rule.id === parsed.id
        ? {
          ...rule,
          enabled: parsed.enabled,
          includeAiSummary: parsed.includeAiSummary !== undefined ? parsed.includeAiSummary : rule.includeAiSummary,
        }
        : rule
    ));
    const saved = this.writeSnapshot(g.authority.workspaceId, {
      ...current,
      rules,
    });
    return { ok: true, snapshot: saved };
  }

  async runNow(input: unknown): Promise<AdsWatchRunResult> {
    const g = await this.gate(RUN_ROLES);
    if (!g.ok) return g;
    if (!isPlainRecord(input)) {
      return { ok: false, error: 'invalid_input', message: 'Thiếu mã lịch cần chạy.' };
    }
    const scheduleId = typeof input.id === 'string' && (ADS_WATCH_SCHEDULE_IDS as readonly string[]).includes(input.id)
      ? (input.id as AdsScheduleTemplateId)
      : null;
    if (!scheduleId) {
      return { ok: false, error: 'invalid_input', message: 'Mã lịch theo dõi không hợp lệ.' };
    }
    const requestedPreset = typeof input.datePreset === 'string' && (ADS_DATE_PRESETS as readonly string[]).includes(input.datePreset)
      ? (input.datePreset as AdsDatePreset)
      : defaultDatePresetForSchedule(scheduleId);

    const current = this.readSnapshot(g.authority.workspaceId);
    const rule = current.rules.find((r) => r.id === scheduleId);
    if (!rule) {
      return { ok: false, error: 'invalid_input', message: 'Không tìm thấy lịch theo dõi.' };
    }
    return this.executeRule(g.authority, rule, 'manual', null, requestedPreset);
  }

  /** Single-flight background tick invoked every 60s and on OS resume/unlock. */
  async tick(): Promise<number> {
    if (this.ticking || this.stopped) return 0;
    this.ticking = true;
    let executed = 0;
    try {
      const g = await this.gate(RUN_ROLES);
      if (!g.ok) return 0;
      const nowDate = new Date(this.now());
      const snapshot = this.readSnapshot(g.authority.workspaceId);

      for (const rule of snapshot.rules) {
        if (this.stopped) break;
        const due = computeDueAdsScheduleSlot(rule, nowDate);
        if (!due) continue;
        const attemptKey = `${g.authority.workspaceId}:${rule.id}:${due.slotKey}`;
        if (this.attemptedSlots.has(attemptKey)) continue;
        this.attemptedSlots.add(attemptKey);
        if (this.attemptedSlots.size > 64) {
          const oldest = this.attemptedSlots.values().next().value as string | undefined;
          if (oldest) this.attemptedSlots.delete(oldest);
        }
        const preset = defaultDatePresetForSchedule(rule.id);
        await this.executeRule(g.authority, rule, 'scheduled', due.slotKey, preset);
        executed += 1;
      }
    } catch (error) {
      this.log('Ads watchdog tick failed', error);
    } finally {
      this.ticking = false;
    }
    return executed;
  }

  private async executeRule(
    authority: CustomerCareAuthority,
    rule: AdsWatchScheduleRule,
    trigger: 'scheduled' | 'manual',
    slotKey: string | null,
    datePreset: AdsDatePreset,
  ): Promise<AdsWatchRunResult> {
    const ranAt = new Date(this.now()).toISOString();
    const scheduleName = scheduleNameFor(rule.id);

    // Best-effort refresh of Pancake POS for the same date window when connected.
    if (this.options.syncPancakePosIfConnected) {
      try {
        await this.options.syncPancakePosIfConnected(datePreset);
      } catch {
        // Never block Ads watchdog run on a transient POS failure.
      }
    }

    let run: AdsWatchRunRecord;
    let nextAlertSignature: string | null | undefined = undefined;
    let pendingSpendCandidate: {
      businessDate: string;
      platform: string;
      cumulativeSpendVnd: number;
      fxRateVndPerUsd?: number;
      fxRateSource?: string;
    } | null = null;
    let pendingAnomalyBusinessDate = localVnBusinessDateIso(this.now());
    const pendingAnomalyEvents: Array<DepartmentEventPayloadMap['ads.anomaly_detected']> = [];
    try {
      const overviewRes = await this.options.getOverview({
        datePreset,
        platform: 'all',
        refresh: trigger === 'scheduled',
      });
      if (!overviewRes.ok) {
        run = {
          id: randomUUID(),
          scheduleId: rule.id,
          scheduleName,
          trigger,
          ranAt,
          datePreset,
          status: 'error',
          redCampaignsCount: 0,
          draftActionsCount: 0,
          spendVnd: null,
          phoneLeads: 0,
          costPerPhoneVnd: null,
          headline: `Chưa lấy được dữ liệu quảng cáo (${overviewRes.error}).`,
          topAlerts: [],
          errorMessage: safeCleanText(overviewRes.reason || `Lỗi tải báo cáo Ads (${overviewRes.error}).`, 200),
        };
      } else {
        const cfgRes = await this.options.getOptimizerConfig();
        if (!cfgRes.ok) {
          run = {
            id: randomUUID(),
            scheduleId: rule.id,
            scheduleName,
            trigger,
            ranAt,
            datePreset,
            status: 'error',
            redCampaignsCount: 0,
            draftActionsCount: 0,
            spendVnd: null,
            phoneLeads: 0,
            costPerPhoneVnd: null,
            headline: 'Không đọc được cấu hình KPI workspace.',
            topAlerts: [],
            errorMessage: safeCleanText(cfgRes.message, 200),
          };
        } else if (overviewRes.overview.workspaceId !== authority.workspaceId) {
          run = {
            id: randomUUID(),
            scheduleId: rule.id,
            scheduleName,
            trigger,
            ranAt,
            datePreset,
            status: 'error',
            redCampaignsCount: 0,
            draftActionsCount: 0,
            spendVnd: null,
            phoneLeads: 0,
            costPerPhoneVnd: null,
            headline: 'Bỏ qua chu kỳ quét do workspace vừa chuyển đổi.',
            topAlerts: [],
            errorMessage: 'Dữ liệu quảng cáo trả về không khớp workspace hiện tại.',
          };
        } else {
          // F11: Use the same overview sanitizer as `MarketingAdsOptimizerService` for exact red-count parity.
          const overview = sanitizeOverviewForOptimizer(overviewRes.overview, authority.workspaceId);
          if (!overview) {
            run = {
              id: randomUUID(),
              scheduleId: rule.id,
              scheduleName,
              trigger,
              ranAt,
              datePreset,
              status: 'error',
              redCampaignsCount: 0,
              draftActionsCount: 0,
              spendVnd: null,
              phoneLeads: 0,
              costPerPhoneVnd: null,
              headline: 'Dữ liệu quảng cáo trả về không hợp lệ.',
              topAlerts: [],
              errorMessage: 'Không chuẩn hóa được dữ liệu báo cáo quảng cáo cho workspace hiện tại.',
            };
          } else {
          const config = cfgRes.config;
          const diag = diagnoseAdsSnapshot(overview, [], config, this.now());
          const summary = diag.accountSummary;
          const fx = resolveVndMultiplier(overview.reportingCurrency, overview.fxRates);
          // G6: Keep spendVnd null (never lie "Chi 0 đ") when non-VND reporting currency lacks an FX rate.
          const spendVnd = fx.multiplier !== null ? Math.round((overview.blended.spend || 0) * fx.multiplier) : null;
          const redCampaignIds = Object.values(summary.evaluationsById)
            .filter((ev) => ev.status === 'not_met')
            .map((ev) => ev.campaignId)
            .sort();
          const redCount = summary.counts.not_met;
          // F6: Exclude passive data-gap (`tracking`) drafts from triggering OS alert fatigue.
          const actionableCriticalDrafts = diag.draftActions.filter(
            (a) => a.category !== 'tracking' && (a.priority === 'critical' || a.priority === 'high'),
          );
          const hasAlert = redCount > 0 || actionableCriticalDrafts.length > 0;
          // L2/R2-L2: Hash exact sorted red campaign IDs + actionable draft IDs with SHA-256
          // so different failing campaigns never collide on count OR truncate past 256 chars (>12 campaigns).
          nextAlertSignature = hasAlert
            ? createHash('sha256')
              .update(
                `r=${redCampaignIds.join(',')}|d=${actionableCriticalDrafts.map((a) => a.id).sort().join(',')}`,
                'utf8',
              )
              .digest('hex')
            : null;

          const alerts: string[] = [];
          for (const card of diag.draftActions.slice(0, 3)) {
            alerts.push(safeCleanText(`${card.title}: ${card.observation}`, 180));
          }

          let aiSnippet: string | null = null;
          if (rule.includeAiSummary && hasAlert && this.options.analyzeWithPrompt && !this.stopped) {
            const preAiAuth = await this.options.resolveAuthority().catch(() => 'unavailable' as const);
            const preAiId = this.options.currentIdentityId();
            if (
              preAiAuth
              && preAiAuth !== 'unavailable'
              && preAiAuth.identityId === authority.identityId
              && preAiAuth.workspaceId === authority.workspaceId
              && preAiId === authority.identityId
            ) {
              try {
                const aiRes = await this.options.analyzeWithPrompt({
                  prompt: `Tóm tắt nhanh trong 2 câu cảnh báo đỏ từ lịch "${scheduleName}" và 1 hành động ưu tiên nhất.`,
                  selectedCampaignIds: [],
                  overview,
                  config,
                });
                if (aiRes.ok && aiRes.aiSynthesis) {
                  // R2 INFO #2: Strip leading fallback model banner before compact 180-char watchdog snippet.
                  const bodyOnly = aiRes.aiSynthesis.replace(/^>\s*Lưu ý:[^\n]*\n+/u, '').trim() || aiRes.aiSynthesis;
                  aiSnippet = safeCleanText(bodyOnly, 180);
                }
              } catch {
                // Deterministic report already stands on its own.
              }
            }
          }

          if (aiSnippet) {
            alerts.unshift(`AI: ${aiSnippet}`);
          }

          const spendLabel = spendVnd !== null
            ? `Chi ${formatVndShort(spendVnd)}`
            : fx.currency === 'UNKNOWN'
              ? 'Chi tiêu (chưa rõ đơn vị tiền tệ)'
              : `Chi tiêu (${fx.currency} chưa quy đổi VND)`;
          const headline = hasAlert
            ? safeCleanText(
              `Phát hiện ${redCount} camp Đỏ & ${diag.draftActions.length} đề xuất nháp (${spendLabel}, ${summary.attributedLeads} SĐT).`,
              220,
            )
            : safeCleanText(
              `Ổn định: 0 camp Đỏ (${spendLabel}, ${summary.attributedLeads} SĐT đối soát).`,
              220,
            );

          run = {
            id: randomUUID(),
            scheduleId: rule.id,
            scheduleName,
            trigger,
            ranAt,
            datePreset,
            status: hasAlert ? 'alert' : 'ok',
            redCampaignsCount: redCount,
            draftActionsCount: diag.draftActions.length,
            spendVnd,
            phoneLeads: summary.attributedLeads,
            costPerPhoneVnd: summary.phoneCir.actualCostPerPhoneVnd,
            headline,
            topAlerts: alerts.slice(0, 4),
            errorMessage: null,
          };
          // Prepare strictly Zero-PII cross-department telemetry (published ONLY after post-await authority + stop re-check).
          const nowMs = this.now();
          const syncedMs = Date.parse(overview.syncedAt);
          // Clamp far-future `syncedAt` (> 1 day ahead of clock) so clock skew never poisons the watermark date!
          const clampedSyncedMs =
            Number.isFinite(syncedMs) && syncedMs <= nowMs + MAX_FUTURE_SKEW_MS ? syncedMs : nowMs;
          const businessDate = localVnBusinessDateIso(clampedSyncedMs);
          pendingAnomalyBusinessDate = businessDate;
          const platformToken = overview.connectedProviders.length === 1 ? overview.connectedProviders[0]! : 'blended';
          // Emit `ads.spend_synced` ONLY for fresh `today` snapshots on UTC+7-compatible accounts
          // (never 7d/14d cumulative windows, cached data, or non-UTC+7 ad account day boundaries!).
          if (
            datePreset === 'today'
            && !overview.cached
            && !hasNonUtc7AdAccount(overview)
            && fx.multiplier !== null
            && spendVnd !== null
            && Number.isSafeInteger(spendVnd)
            && spendVnd > 0
          ) {
            const reportingCurrency = (overview.reportingCurrency ?? 'VND').toUpperCase();
            // P2-2: Only stamp `fxRateVndPerUsd` when reportingCurrency is strictly `USD` (never EUR/SGD/etc.!).
            const roundedUsdFx = reportingCurrency === 'USD' ? Math.round(fx.multiplier) : undefined;
            const validUsdFx =
              roundedUsdFx !== undefined
              && Number.isSafeInteger(roundedUsdFx)
              && roundedUsdFx >= 1_000
              && roundedUsdFx <= 1_000_000
                ? roundedUsdFx
                : undefined;
            pendingSpendCandidate = {
              businessDate,
              platform: platformToken,
              cumulativeSpendVnd: spendVnd,
              ...(validUsdFx !== undefined
                ? { fxRateVndPerUsd: validUsdFx, fxRateSource: 'ads-overview-fx' }
                : {}),
            };
          }
          if (hasAlert) {
            const totalEvaluated =
              summary.counts.not_met
              + summary.counts.met
              + summary.counts.good
              + summary.counts.insufficient_data;
            // Clamp strictly to 0..10_000 basis points (0 when no campaigns evaluated — never fabricate!).
            const redRatioBp =
              totalEvaluated > 0
                ? Math.min(10_000, Math.max(0, Math.round((redCount / totalEvaluated) * 10_000)))
                : 0;
            const metricByCategory: Record<string, string> = {
              budget: 'budget_pacing',
              tracking: 'tracking_drop',
              creative: 'creative_fatigue',
              sales_funnel: 'funnel_conversion_drop',
              scale: 'scale_opportunity',
            };
            const alertCards = actionableCriticalDrafts.slice(0, 3);
            if (alertCards.length > 0) {
              for (const card of alertCards) {
                pendingAnomalyEvents.push({
                  campaignId: card.targetCampaignId
                    ? opaqueEventEntityId('camp', authority.workspaceId, card.targetCampaignId)
                    : opaqueEventEntityId('acct', authority.workspaceId),
                  platform: platformToken,
                  metric: metricByCategory[card.category] ?? 'red_campaign_alert',
                  observedRatioBp: redRatioBp,
                  severity: card.priority === 'critical' ? 'critical' : 'warn',
                  department: 'growth',
                });
              }
            } else {
              pendingAnomalyEvents.push({
                campaignId: opaqueEventEntityId('acct', authority.workspaceId),
                platform: platformToken,
                metric: 'red_campaign_alert',
                observedRatioBp: redRatioBp,
                severity: redCount >= 2 ? 'critical' : 'warn',
                department: 'growth',
              });
            }
          }
          }
        }
      }
    } catch {
      run = {
        id: randomUUID(),
        scheduleId: rule.id,
        scheduleName,
        trigger,
        ranAt,
        datePreset,
        status: 'error',
        redCampaignsCount: 0,
        draftActionsCount: 0,
        spendVnd: null,
        phoneLeads: 0,
        costPerPhoneVnd: null,
        headline: 'Kiểm tra tự động gặp lỗi tạm thời.',
        topAlerts: [],
        errorMessage: 'Không hoàn tất được chu kỳ kiểm tra quảng cáo. Sẽ thử lại ở lịch kế tiếp.',
      };
    }

    // Abort cleanly if the scheduler stopped (app quitting) before writing to SQLite or notifying.
    if (this.stopped) {
      return { ok: false, error: 'unavailable', message: 'Lịch theo dõi AI đã dừng.' };
    }

    // Re-verify live authority AND stopped flag after await so stop()/logout/workspace switch never writes or publishes.
    const afterAuth = await this.options.resolveAuthority().catch(() => 'unavailable' as const);
    const afterIdentity = this.options.currentIdentityId();
    if (this.stopped) {
      return { ok: false, error: 'unavailable', message: 'Lịch theo dõi AI đã dừng.' };
    }
    if (
      !afterAuth
      || afterAuth === 'unavailable'
      || afterAuth.identityId !== authority.identityId
      || afterAuth.workspaceId !== authority.workspaceId
      || afterIdentity !== authority.identityId
    ) {
      return { ok: false, error: 'auth', message: 'Phiên đăng nhập hoặc workspace vừa thay đổi.' };
    }

    const latest = this.readSnapshot(authority.workspaceId);
    const prevRule = latest.rules.find((r) => r.id === rule.id);
    const prevAlertSignature = prevRule?.lastAlertSignature ?? null;
    const alertStateChanged =
      run.status === 'alert' && nextAlertSignature !== undefined && nextAlertSignature !== prevAlertSignature;
    // L2: Only update persisted `lastAlertSignature` on scheduled runs so manual `runNow`
    // never suppresses the next scheduled OS desktop notification.
    const updatedRules = latest.rules.map((r) => (
      r.id === rule.id
        ? {
          ...r,
          lastRunAt: ranAt,
          lastSlotKey: slotKey ?? r.lastSlotKey,
          lastAlertSignature: trigger === 'scheduled' && nextAlertSignature !== undefined
            ? nextAlertSignature
            : (r.lastAlertSignature ?? null),
        }
        : r
    ));
    const saved = this.writeSnapshot(authority.workspaceId, {
      rules: updatedRules,
      recentRuns: [run, ...latest.recentRuns].slice(0, MAX_RECENT_RUNS),
      activeAlertCount: 0,
    });

    try {
      this.options.notifyRenderer?.({
        workspaceId: authority.workspaceId,
        snapshot: saved,
        latestRun: run,
      });
    } catch {
      // Closed renderer window must never crash main.
    }

    if (this.options.eventBus && (run.status === 'ok' || run.status === 'alert')) {
      try {
        const wmDate = pendingSpendCandidate?.businessDate ?? pendingAnomalyBusinessDate;
        const { state: wm, isOlderDate } = this.readEventWatermark(authority.workspaceId, wmDate);
        if (!isOlderDate) {
          if (pendingSpendCandidate) {
            const deltaSpendVnd = Math.max(0, pendingSpendCandidate.cumulativeSpendVnd - wm.emittedSpendVnd);
            if (deltaSpendVnd > 0) {
              this.options.eventBus.publish('ads.spend_synced', {
                campaignId: opaqueEventEntityId('acct', authority.workspaceId),
                platform: pendingSpendCandidate.platform,
                spendVnd: deltaSpendVnd,
                periodDate: pendingSpendCandidate.businessDate,
                ...(pendingSpendCandidate.fxRateVndPerUsd !== undefined
                  ? {
                    fxRateVndPerUsd: pendingSpendCandidate.fxRateVndPerUsd,
                    fxRateSource: pendingSpendCandidate.fxRateSource,
                  }
                  : {}),
                department: 'growth',
              });
              wm.emittedSpendVnd = pendingSpendCandidate.cumulativeSpendVnd;
              // Persist watermark immediately after each successful publish so a later anomaly
              // throw can NEVER cause the next run to double-emit spend or earlier anomalies!
              this.writeEventWatermark(authority.workspaceId, wm);
            }
          }

          const seenAnomalies = new Set(wm.emittedAnomalyKeys);
          for (const anomaly of pendingAnomalyEvents) {
            const dedupKey = `${anomaly.campaignId}:${anomaly.metric}:${anomaly.severity}`;
            if (seenAnomalies.has(dedupKey)) continue;
            this.options.eventBus.publish('ads.anomaly_detected', anomaly);
            seenAnomalies.add(dedupKey);
            wm.emittedAnomalyKeys.push(dedupKey);
            this.writeEventWatermark(authority.workspaceId, wm);
          }
        }
      } catch {
        // Zero-PII telemetry errors never crash watchdog.
      }
    }

    // F6 + ADS-04: Emit OS desktop notification & optional Telegram alert ONLY on scheduled alerts whose actionable alert state changed.
    if (trigger === 'scheduled' && run.status === 'alert' && alertStateChanged) {
      if (this.options.notifyDesktop) {
        try {
          this.options.notifyDesktop(
            `Izzi Ads Watchdog: ${run.redCampaignsCount > 0 ? `${run.redCampaignsCount} camp vượt ngưỡng` : 'Có đề xuất mới'}`,
            run.headline,
          );
        } catch {
          // OS notification errors must never crash scheduler.
        }
      }
      // L1 policy: Telegram delivery is intentionally best-effort on alert-state transitions
      // (after persisting `lastAlertSignature`) so a broken/unconfigured Telegram token never
      // causes repeated OS desktop popup spam on every 3h slot; delivery failures surface in
      // `AdsWatchTelegramStatus.lastError` inside the Watchdog UI card.
      if (this.options.notifyTelegram) {
        try {
          await this.options.notifyTelegram(authority, run);
        } catch {
          // Telegram outage must never crash scheduler or affect persisted snapshot.
        }
      }
    }

    return { ok: true, snapshot: saved, run };
  }
}
