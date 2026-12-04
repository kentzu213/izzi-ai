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
          spendVnd: 0,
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
            spendVnd: 0,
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
            spendVnd: 0,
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
              spendVnd: 0,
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
          const spendVnd = fx.multiplier !== null ? Math.round((overview.blended.spend || 0) * fx.multiplier) : 0;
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
                  aiSnippet = safeCleanText(aiRes.aiSynthesis, 180);
                }
              } catch {
                // Deterministic report already stands on its own.
              }
            }
          }

          if (aiSnippet) {
            alerts.unshift(`AI: ${aiSnippet}`);
          }

          const headline = hasAlert
            ? safeCleanText(
              `Phát hiện ${redCount} camp Đỏ & ${diag.draftActions.length} đề xuất nháp (Chi ${formatVndShort(spendVnd)}, ${summary.attributedLeads} SĐT).`,
              220,
            )
            : safeCleanText(
              `Ổn định: 0 camp Đỏ (Chi ${formatVndShort(spendVnd)}, ${summary.attributedLeads} SĐT đối soát).`,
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
        spendVnd: 0,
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

    // Re-verify live authority before writing so a logout/workspace switch mid-run never corrupts another tenant.
    const afterAuth = await this.options.resolveAuthority().catch(() => 'unavailable' as const);
    const afterIdentity = this.options.currentIdentityId();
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

    // F6: Emit OS desktop notification only on scheduled alerts whose actionable alert state changed.
    if (trigger === 'scheduled' && run.status === 'alert' && alertStateChanged && this.options.notifyDesktop) {
      try {
        this.options.notifyDesktop(
          `Izzi Ads Watchdog: ${run.redCampaignsCount > 0 ? `${run.redCampaignsCount} camp vượt ngưỡng` : 'Có đề xuất mới'}`,
          run.headline,
        );
      } catch {
        // OS notification errors must never crash scheduler.
      }
    }

    return { ok: true, snapshot: saved, run };
  }
}
