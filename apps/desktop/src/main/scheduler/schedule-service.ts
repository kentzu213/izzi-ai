/**
 * Scheduled Sessions — the side-effecting service (spec: scheduled-sessions).
 *
 * Split of responsibility: every rule that decides *what* to do lives in schedule-planner.ts and is
 * unit-tested; this file only performs effects (OS scheduler, child processes, database, opening a
 * browser profile) using those decisions.
 *
 * Safety notes:
 * - Commands come from built-in playbooks the user selected; nothing is assembled from free-form
 *   text (R5.1). Steps are spawned with an argument array, never through a shell.
 * - Nothing here reads, stores or logs credentials (R5.2). Browser profiles are opened, never
 *   automated or scraped.
 */
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseManager, ScheduledSessionRow, ScheduledSessionRunRow } from '../db/database.js';
import { validateWorkingDir } from '../agent/agent-permissions.js';
import {
  BUILTIN_PLAYBOOKS,
  findPlaybook,
} from './playbook-templates.js';
import {
  DEFAULT_MACHINE_POLICY,
  playbookProfiles,
  type MachinePolicy,
  type Playbook,
  type PlaybookStep,
  type RunStatus,
  type RunStepResult,
  type ScheduleRecurrence,
  type ScheduledSession,
  type SessionDiagnosis,
  type SessionRun,
} from './playbook-types.js';
import {
  buildCreateFromXmlCommand,
  buildDeleteTaskCommand,
  buildTaskXml,
  buildToggleTaskCommand,
  clampOutput,
  diagnoseSessionIssue,
  describeRecurrence,
  isProfileSessionStale,
  machinePolicyOrDefaults,
  normalizeTimeOfDay,
} from './schedule-planner.js';

export interface CreateSessionInput {
  name: string;
  playbookId: string;
  /** Folder that holds the pipeline scripts the playbook runs. */
  workingDir: string;
  timeOfDay: string;
  recurrence: ScheduleRecurrence;
  machinePolicy?: Partial<MachinePolicy>;
}

export interface ScheduleSummary extends ScheduledSession {
  workingDir: string;
  playbookName: string;
  recurrenceLabel: string;
  lastRun: SessionRun | null;
  /** Present when the last failure looks like a login/session problem (R4.2). */
  attention: SessionDiagnosis | null;
}

export interface ProfileHealth {
  profileDir: string;
  exists: boolean;
  /** Session data untouched for a long time → advise a re-login before the next run (R4.4). */
  mayHaveExpired: boolean;
  lastActivityAt: string | null;
}

interface RunHandle {
  runId: string;
  child: ReturnType<typeof spawn> | null;
}

export type InternalPlaybookStepHandler = (
  step: PlaybookStep,
  context: { sessionId: string; runId: string },
) => Promise<{ exitCode: number; output: string }>;

export interface ScheduleSlotClaimer {
  claimScheduleSlot(
    sessionId: string,
    scheduledSlot: string,
    runId: string,
    nowMs?: number,
  ): { claimed: boolean; existingRunId?: string };
  acquireActiveSessionLock?: (
    sessionId: string,
    runId: string,
    staleAfterMs?: number,
    nowMs?: number,
  ) => { acquired: boolean; existingRunId?: string };
  releaseActiveSessionLock?: (sessionId: string, runId: string) => void;
}

const JS_DAY_TO_WEEKDAY = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;

/**
 * Pure deterministic calculation of the latest scheduled occurrence `<= now` (P1-8).
 *
 * Example: a daily `23:30` session missed on Day D whose OS catch-up fires at `00:10`
 * on Day D+1 resolves to `D@23:30` (NOT `D+1@23:30`), so the real `D+1@23:30` run
 * later that night is NEVER silently skipped as a duplicate!
 */
export function computeLatestScheduledSlot(
  timeOfDay: string | null | undefined,
  recurrence: ScheduleRecurrence | null | undefined,
  now = new Date(),
): string {
  const normalized = typeof timeOfDay === 'string' ? normalizeTimeOfDay(timeOfDay) : null;
  if (!normalized) {
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const min = String(now.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}@${hh}:${min}`;
  }
  const [targetHour, targetMin] = normalized.split(':').map((v) => Number.parseInt(v, 10));
  const allowedDays =
    recurrence && recurrence.kind === 'weekly' && Array.isArray(recurrence.days) && recurrence.days.length > 0
      ? new Set(recurrence.days)
      : null;

  for (let offsetDays = 0; offsetDays <= 7; offsetDays += 1) {
    const candidate = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - offsetDays,
      targetHour,
      targetMin,
      0,
      0,
    );
    if (candidate.getTime() > now.getTime()) continue;
    const weekday = JS_DAY_TO_WEEKDAY[candidate.getDay()];
    if (allowedDays && !allowedDays.has(weekday)) continue;
    const yyyy = candidate.getFullYear();
    const mm = String(candidate.getMonth() + 1).padStart(2, '0');
    const dd = String(candidate.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}@${normalized}`;
  }

  // Fallback if recurrence had an empty weekday list: yesterday at normalized time.
  const fallback = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, targetHour, targetMin, 0, 0);
  const yyyy = fallback.getFullYear();
  const mm = String(fallback.getMonth() + 1).padStart(2, '0');
  const dd = String(fallback.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}@${normalized}`;
}

export class ScheduleService {
  private active = new Map<string, RunHandle>();
  private readonly slotClaimer?: ScheduleSlotClaimer;
  private readonly internalHandlers = new Map<string, InternalPlaybookStepHandler>();

  constructor(private readonly db: DatabaseManager, slotClaimer?: ScheduleSlotClaimer) {
    this.slotClaimer = slotClaimer;
  }

  /** Register an in-process handler for declarative `internal: true` playbooks (`command === 'izzi:internal'`). */
  registerInternalHandler(actionId: string, handler: InternalPlaybookStepHandler): void {
    const key = actionId.trim();
    if (!key) return;
    this.internalHandlers.set(key, handler);
  }

  private isInternalPlaybook(playbook: Playbook): boolean {
    return (
      playbook.internal === true
      && playbook.steps.length > 0
      && playbook.steps.every((step) => step.command === 'izzi:internal')
    );
  }

  listPlaybooks(): Playbook[] {
    return BUILTIN_PLAYBOOKS;
  }

  list(): ScheduleSummary[] {
    return this.db.listScheduledSessions().map((row) => this.toSummary(row));
  }

  create(input: CreateSessionInput): { ok: true; session: ScheduleSummary } | { ok: false; error: string } {
    const playbook = findPlaybook(input.playbookId);
    if (!playbook) return { ok: false, error: `Không tìm thấy playbook "${input.playbookId}"` };
    if (!normalizeTimeOfDay(input.timeOfDay)) return { ok: false, error: `Giờ không hợp lệ: ${input.timeOfDay}` };
    const isInternal = this.isInternalPlaybook(playbook);
    let realWorkingDir = '';
    if (!isInternal) {
      if (!input.workingDir.trim() || !existsSync(input.workingDir)) {
        return { ok: false, error: 'Thư mục pipeline không tồn tại' };
      }
      const verifiedWorkingDir = this.verifyRuntimeWorkingDir(input.workingDir);
      if (!verifiedWorkingDir.ok) {
        return { ok: false, error: verifiedWorkingDir.error };
      }
      realWorkingDir = verifiedWorkingDir.realDir;
    }
    if (!input.name.trim()) return { ok: false, error: 'Chưa đặt tên phiên' };

    const now = new Date().toISOString();
    const id = randomUUID();
    const policy = machinePolicyOrDefaults(input.machinePolicy);

    const row: ScheduledSessionRow = {
      id,
      name: input.name.trim(),
      playbook_id: playbook.id,
      working_dir: realWorkingDir,
      time_of_day: normalizeTimeOfDay(input.timeOfDay)!,
      recurrence: JSON.stringify(input.recurrence),
      machine_policy: JSON.stringify(policy),
      enabled: 1,
      created_at: now,
      updated_at: now,
    };

    const registered = this.registerWithOsScheduler(row);
    if (!registered.ok) return { ok: false, error: registered.error };

    this.db.upsertScheduledSession(row);
    return { ok: true, session: this.toSummary(row) };
  }

  setEnabled(id: string, enabled: boolean): { ok: boolean; error?: string } {
    const row = this.db.getScheduledSession(id);
    if (!row) return { ok: false, error: 'Không tìm thấy phiên' };
    const cmd = buildToggleTaskCommand(id, enabled);
    const result = this.runSchtasks(cmd.args);
    if (!result.ok) return { ok: false, error: result.error };
    this.db.setScheduledSessionEnabled(id, enabled, new Date().toISOString());
    return { ok: true };
  }

  remove(id: string): { ok: boolean; error?: string } {
    // Delete the OS registration first so a failure never leaves an orphan trigger (R1.4).
    const result = this.runSchtasks(buildDeleteTaskCommand(id).args);
    if (!result.ok && !/cannot find|không tìm thấy/i.test(result.error)) {
      return { ok: false, error: result.error };
    }
    this.db.deleteScheduledSession(id);
    return { ok: true };
  }

  runs(sessionId: string, limit = 20): SessionRun[] {
    return this.db.listScheduledSessionRuns(sessionId, limit).map((row) => this.toRun(row));
  }

  /**
   * Compute the exact latest scheduled occurrence `<= now` (`YYYY-MM-DD@HH:MM`) for a session
   * so midnight-crossing `catchUpMissed` wakeups claim the missed occurrence and never steal the next day's run (P1-8).
   */
  computeScheduledSlotForSession(sessionId: string, now = new Date()): string {
    const row = this.db.getScheduledSession(sessionId);
    if (!row) return computeLatestScheduledSlot(null, null, now);
    let recurrence: ScheduleRecurrence | null = null;
    try {
      recurrence = row.recurrence ? (JSON.parse(row.recurrence) as ScheduleRecurrence) : { kind: 'daily' };
    } catch {
      recurrence = { kind: 'daily' };
    }
    return computeLatestScheduledSlot(row.time_of_day, recurrence, now);
  }

  /**
   * Runs a schedule's playbook now, step by step. Refuses to start when a run of the same schedule
   * is still active, so a slow run cannot overlap itself and publish twice (R2.5).
   */
  async runNow(
    sessionId: string,
    opts?: { scheduledSlot?: string },
  ): Promise<{ ok: boolean; runId?: string; skippedDuplicateSlot?: boolean; error?: string }> {
    const row = this.db.getScheduledSession(sessionId);
    if (!row) return { ok: false, error: 'Không tìm thấy phiên' };
    if (this.active.has(sessionId) || this.db.hasRunningScheduledSessionRun(sessionId)) {
      return { ok: false, error: 'Phiên này đang chạy — không chạy chồng để tránh đăng trùng' };
    }
    const playbook = findPlaybook(row.playbook_id);
    if (!playbook) return { ok: false, error: `Playbook "${row.playbook_id}" không còn tồn tại` };

    const isInternal = this.isInternalPlaybook(playbook);
    let canonicalBaseDir = '';
    if (!isInternal) {
      const verifiedWorkingDir = this.verifyRuntimeWorkingDir(row.working_dir);
      if (!verifiedWorkingDir.ok) {
        return { ok: false, error: verifiedWorkingDir.error };
      }
      canonicalBaseDir = verifiedWorkingDir.realDir;
    }

    const runId = randomUUID();

    // Atomic cross-process active-run overlap lock (P2 #8): prevents manual & scheduled races!
    if (this.slotClaimer?.acquireActiveSessionLock) {
      const lock = this.slotClaimer.acquireActiveSessionLock(sessionId, runId);
      if (!lock.acquired) {
        return {
          ok: false,
          error: `Phiên này đang chạy đồng thời (run ${lock.existingRunId ?? 'khác'}) — không chạy chồng để tránh đăng trùng`,
        };
      }
    }

    // Atomic once-per-slot claim lock `(sessionId, scheduledSlot)` in WorkDb (Claude R2 P2 #3):
    // prevents duplicate publish when OS scheduler triggers `catchUpMissed` or after app restart!
    if (opts?.scheduledSlot && this.slotClaimer) {
      const claim = this.slotClaimer.claimScheduleSlot(sessionId, opts.scheduledSlot, runId);
      if (!claim.claimed) {
        this.slotClaimer.releaseActiveSessionLock?.(sessionId, runId);
        return {
          ok: false,
          skippedDuplicateSlot: true,
          runId: claim.existingRunId,
          error: `Khe giờ "${opts.scheduledSlot}" đã được thực thi (run ${claim.existingRunId ?? 'trước đó'}) — chặn chạy trùng`,
        };
      }
    }

    const startedAt = new Date().toISOString();
    const runRow: ScheduledSessionRunRow = {
      id: runId,
      session_id: sessionId,
      status: 'running',
      started_at: startedAt,
      ended_at: null,
      failed_step_id: null,
      steps: '[]',
      diagnosis: null,
    };
    try {
      this.db.insertScheduledSessionRun(runRow);
    } catch (err) {
      this.slotClaimer?.releaseActiveSessionLock?.(sessionId, runId);
      throw err;
    }
    this.active.set(sessionId, { runId, child: null });

    const steps: RunStepResult[] = [];
    let failedStepId: string | null = null;
    let diagnosis: SessionDiagnosis | null = null;
    let unexpectedError: string | null = null;

    try {
      for (const step of playbook.steps) {
        if (isInternal) {
          const stepStarted = new Date().toISOString();
          const actionId = typeof step.args[0] === 'string' ? step.args[0].trim() : '';
          const handler = step.command === 'izzi:internal' && actionId
            ? this.internalHandlers.get(actionId)
            : undefined;
          if (!handler) {
            steps.push({
              stepId: step.id,
              label: step.label,
              exitCode: 1,
              startedAt: stepStarted,
              endedAt: new Date().toISOString(),
              output: clampOutput(`[chưa đăng ký tác vụ nội bộ "${actionId || step.id}"]`),
            });
            failedStepId = step.id;
            break;
          }
          const timeoutMs = step.timeoutMs ?? playbook.defaultTimeoutMs;
          const exec = await this.runInternalStep(handler, step, { sessionId, runId }, timeoutMs);
          steps.push({
            stepId: step.id,
            label: step.label,
            exitCode: exec.exitCode,
            startedAt: stepStarted,
            endedAt: new Date().toISOString(),
            output: clampOutput(exec.output),
          });
          if (exec.exitCode !== 0 && !step.continueOnError) {
            failedStepId = step.id;
            break;
          }
          continue;
        }

        const verifiedCwd = this.verifyRuntimeStepCwd(canonicalBaseDir, step.cwd);
        if (!verifiedCwd.ok) {
          steps.push({
            stepId: step.id,
            label: step.label,
            exitCode: 1,
            startedAt: new Date().toISOString(),
            endedAt: new Date().toISOString(),
            output: `[từ chối bảo mật: ${verifiedCwd.error}]`,
          });
          failedStepId = step.id;
          break;
        }
        const cwd = verifiedCwd.realCwd;
        const stepStarted = new Date().toISOString();
        const exec = await this.spawnStep({
          sessionId,
          command: step.command,
          args: step.args,
          cwd,
          timeoutMs: step.timeoutMs ?? playbook.defaultTimeoutMs,
        });
        const result: RunStepResult = {
          stepId: step.id,
          label: step.label,
          exitCode: exec.exitCode,
          startedAt: stepStarted,
          endedAt: new Date().toISOString(),
          output: clampOutput(exec.output),
        };
        steps.push(result);

        if (exec.exitCode !== 0) {
          // A step's declared profile is what the user must go fix, when the failure is a session
          // problem rather than a code problem (R4.1/R4.3).
          diagnosis = diagnoseSessionIssue(
            exec.output,
            step.requiresProfiles?.length
              ? path.resolve(canonicalBaseDir, step.requiresProfiles[0])
              : undefined,
          );
          if (!step.continueOnError) {
            failedStepId = step.id;
            break;
          }
        }
      }
    } catch (err) {
      unexpectedError = err instanceof Error ? err.message : String(err);
      failedStepId = failedStepId ?? 'runtime_error';
      steps.push({
        stepId: 'runtime_error',
        label: 'Runtime error',
        exitCode: 1,
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        output: clampOutput(`[lỗi thực thi: ${unexpectedError}]`),
      });
    } finally {
      this.active.delete(sessionId);
      this.slotClaimer?.releaseActiveSessionLock?.(sessionId, runId);
      const status: RunStatus = failedStepId || unexpectedError ? 'failed' : 'success';
      this.db.updateScheduledSessionRun({
        ...runRow,
        status,
        ended_at: new Date().toISOString(),
        failed_step_id: failedStepId,
        steps: JSON.stringify(steps),
        diagnosis: diagnosis ? JSON.stringify(diagnosis) : null,
      });
    }

    const finalOk = !failedStepId && !unexpectedError;
    return {
      ok: finalOk,
      runId,
      error: finalOk ? undefined : unexpectedError ? `Lỗi thực thi: ${unexpectedError}` : 'Một bước thất bại',
    };
  }

  /** Health of every browser profile the schedules depend on (R4.4). */
  profileHealth(): ProfileHealth[] {
    const seen = new Map<string, ProfileHealth>();
    const now = Date.now();
    for (const row of this.db.listScheduledSessions()) {
      const playbook = findPlaybook(row.playbook_id);
      if (!playbook || this.isInternalPlaybook(playbook)) continue;
      for (const relative of playbookProfiles(playbook)) {
        const dir = path.resolve(row.working_dir, relative);
        if (seen.has(dir)) continue;
        const exists = existsSync(dir);
        const lastWriteMs = exists ? this.profileActivityMs(dir) : 0;
        seen.set(dir, {
          profileDir: dir,
          exists,
          mayHaveExpired: !exists || isProfileSessionStale(lastWriteMs, now),
          lastActivityAt: lastWriteMs ? new Date(lastWriteMs).toISOString() : null,
        });
      }
    }
    return [...seen.values()];
  }

  /**
   * Opens a browser on that profile so the human can log in (R4.3).
   * The app only launches the browser; it never types credentials and never stores them.
   *
   * Security (P2-7): validates `url` is strictly `https://` (blocks Chrome flag injection
   * such as `--gpu-launcher=...` or `file://`), and restricts `profileDir` to canonical
   * profile paths registered in `profileHealth()`.
   */
  openProfileForLogin(profileDir: string, url = 'https://www.facebook.com/'): { ok: boolean; error?: string } {
    if (typeof url !== 'string' || url.trim().startsWith('-')) {
      return { ok: false, error: 'URL đăng nhập không hợp lệ' };
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url.trim());
    } catch {
      return { ok: false, error: 'URL đăng nhập không đúng định dạng' };
    }
    if (parsedUrl.protocol !== 'https:') {
      return { ok: false, error: 'Chỉ chấp nhận URL https:// để mở trình duyệt đăng nhập' };
    }

    if (typeof profileDir !== 'string' || !profileDir.trim() || !existsSync(profileDir)) {
      return { ok: false, error: 'Không tìm thấy thư mục profile' };
    }
    const resolveReal = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
    let realTarget: string;
    try {
      realTarget = resolveReal(profileDir.trim());
    } catch {
      return { ok: false, error: 'Không xác thực được thư mục profile' };
    }
    const cmpTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
    const allowedProfiles = new Set<string>();
    for (const item of this.profileHealth()) {
      if (!item.exists) continue;
      try {
        const realKnown = resolveReal(item.profileDir);
        allowedProfiles.add(process.platform === 'win32' ? realKnown.toLowerCase() : realKnown);
      } catch {
        /* ignore broken entries */
      }
    }
    if (!allowedProfiles.has(cmpTarget)) {
      return { ok: false, error: 'Thư mục profile không thuộc các phiên đặt lịch đã đăng ký' };
    }

    const chrome = this.findChrome();
    if (!chrome) return { ok: false, error: 'Không tìm thấy Chrome trên máy' };
    try {
      const child = spawn(chrome, [`--user-data-dir=${realTarget}`, '--', parsedUrl.toString()], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // ── internals ──

  /** Re-verify workingDir canonically via fs.realpathSync.native + validateWorkingDir (closes R3 P2-4). */
  private verifyRuntimeWorkingDir(rawDir: string): { ok: true; realDir: string } | { ok: false; error: string } {
    const lexical = validateWorkingDir(rawDir);
    if (!lexical.ok) {
      return { ok: false, error: `Thư mục pipeline không hợp lệ (${lexical.reason})` };
    }
    const resolveReal = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
    let realDir: string;
    try {
      realDir = resolveReal(lexical.normalized);
    } catch {
      return { ok: false, error: 'Thư mục pipeline không tồn tại' };
    }
    const canonical = validateWorkingDir(realDir);
    if (!canonical.ok) {
      return { ok: false, error: `Thư mục pipeline không hợp lệ sau khi chuẩn hóa (${canonical.reason})` };
    }
    return { ok: true, realDir: canonical.normalized };
  }

  /** Ensure step.cwd resolves canonically inside canonicalBaseDir before spawn. */
  private verifyRuntimeStepCwd(
    canonicalBaseDir: string,
    stepCwd: string | undefined,
  ): { ok: true; realCwd: string } | { ok: false; error: string } {
    if (!stepCwd || !stepCwd.trim()) return { ok: true, realCwd: canonicalBaseDir };
    const candidate = path.resolve(canonicalBaseDir, stepCwd.trim());
    const resolveReal = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
    let realCwd: string;
    try {
      realCwd = resolveReal(candidate);
    } catch {
      return { ok: false, error: 'step cwd không tồn tại' };
    }
    const cmpBase = process.platform === 'win32' ? canonicalBaseDir.toLowerCase() : canonicalBaseDir;
    const cmpCwd = process.platform === 'win32' ? realCwd.toLowerCase() : realCwd;
    const prefix = cmpBase.endsWith(path.sep) ? cmpBase : cmpBase + path.sep;
    if (cmpCwd !== cmpBase && !cmpCwd.startsWith(prefix)) {
      return { ok: false, error: 'step cwd vượt ra ngoài thư mục pipeline cho phép' };
    }
    return { ok: true, realCwd };
  }

  private toSummary(row: ScheduledSessionRow): ScheduleSummary {
    const playbook = findPlaybook(row.playbook_id);
    const recurrence = this.parseJson<ScheduleRecurrence>(row.recurrence, { kind: 'daily' });
    const runs = this.db.listScheduledSessionRuns(row.id, 1);
    const lastRun = runs.length ? this.toRun(runs[0]) : null;
    return {
      id: row.id,
      name: row.name,
      playbookId: row.playbook_id,
      workingDir: row.working_dir,
      playbookName: playbook?.name ?? row.playbook_id,
      timeOfDay: row.time_of_day,
      recurrence,
      recurrenceLabel: describeRecurrence(recurrence, row.time_of_day),
      machinePolicy: this.parseJson<MachinePolicy>(row.machine_policy, DEFAULT_MACHINE_POLICY),
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastRun,
      attention: lastRun?.diagnosis ?? null,
    };
  }

  private toRun(row: ScheduledSessionRunRow): SessionRun {
    return {
      id: row.id,
      sessionId: row.session_id,
      status: row.status as RunStatus,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      failedStepId: row.failed_step_id,
      steps: this.parseJson<RunStepResult[]>(row.steps, []),
      diagnosis: row.diagnosis ? this.parseJson<SessionDiagnosis | null>(row.diagnosis, null) : null,
    };
  }

  private parseJson<T>(raw: string | null, fallback: T): T {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  /**
   * Registers the trigger with the OS scheduler. The task launches this app with
   * `--run-session=<id>`, which is handled in main and runs the playbook headlessly.
   */
  private registerWithOsScheduler(row: ScheduledSessionRow): { ok: true } | { ok: false; error: string } {
    const recurrence = this.parseJson<ScheduleRecurrence>(row.recurrence, { kind: 'daily' });
    const machinePolicy = this.parseJson<MachinePolicy>(row.machine_policy, DEFAULT_MACHINE_POLICY);

    // Registered from an XML definition: the battery / wake / catch-up settings that decide whether
    // a run happens at all cannot be expressed with the CLI flags, and a schedule that is silently
    // skipped is the failure this feature exists to prevent (R5.3).
    const built = buildTaskXml({
      timeOfDay: row.time_of_day,
      recurrence,
      runner: process.execPath,
      runnerArgs: [`--run-session=${row.id}`],
      machinePolicy,
      description: `Izzi: ${row.name}`,
    });
    if ('error' in built) return { ok: false, error: built.error };

    const xmlPath = path.join(tmpdir(), `izzi-session-${row.id}.xml`);
    try {
      // The scheduler expects UTF-16 for a task definition, matching the XML declaration.
      writeFileSync(xmlPath, built.xml, 'utf16le');
      const created = this.runSchtasks(buildCreateFromXmlCommand(row.id, xmlPath).args);
      if (!created.ok) return { ok: false, error: created.error };
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      try {
        rmSync(xmlPath, { force: true });
      } catch {
        // best-effort cleanup of the temporary definition
      }
    }
  }

  private runSchtasks(args: string[]): { ok: true } | { ok: false; error: string } {
    try {
      execFileSync('schtasks', args, { encoding: 'utf8', windowsHide: true });
      return { ok: true };
    } catch (error) {
      const message =
        error instanceof Error
          ? `${error.message}`.split('\n').slice(0, 2).join(' ')
          : String(error);
      return { ok: false, error: message };
    }
  }

  private async runInternalStep(
    handler: InternalPlaybookStepHandler,
    step: PlaybookStep,
    context: { sessionId: string; runId: string },
    timeoutMs: number,
  ): Promise<{ exitCode: number; output: string }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        handler(step, context),
        new Promise<{ exitCode: number; output: string }>((resolve) => {
          timer = setTimeout(() => {
            resolve({ exitCode: 124, output: `[hết thời gian chờ tác vụ nội bộ sau ${Math.round(timeoutMs / 1000)}s]` });
          }, timeoutMs);
        }),
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { exitCode: 1, output: `[lỗi tác vụ nội bộ: ${msg}]` };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private spawnStep(params: {
    sessionId: string;
    command: string;
    args: string[];
    cwd: string;
    timeoutMs: number;
  }): Promise<{ exitCode: number | null; output: string }> {
    return new Promise((resolve) => {
      let output = '';
      let settled = false;
      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        resolve({ exitCode, output });
      };

      // shell:false — arguments stay an array, so a path or argument can never be reinterpreted
      // as a command (R5.1).
      const child = spawn(params.command, params.args, {
        cwd: params.cwd,
        shell: false,
        windowsHide: true,
      });
      const handle = this.active.get(params.sessionId);
      if (handle) handle.child = child;

      const timer = setTimeout(() => {
        output += `\n[timeout ${params.timeoutMs}ms — đã dừng bước này]`;
        child.kill();
      }, params.timeoutMs);

      child.stdout?.on('data', (chunk) => {
        output += String(chunk);
      });
      child.stderr?.on('data', (chunk) => {
        output += String(chunk);
      });
      child.on('error', (error) => {
        output += `\n[không chạy được: ${error.message}]`;
        clearTimeout(timer);
        finish(null);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        finish(code);
      });
    });
  }

  /** Most recent write inside the profile folder's session-bearing files. */
  private profileActivityMs(dir: string): number {
    const candidates = [
      path.join(dir, 'Default', 'Network', 'Cookies'),
      path.join(dir, 'Default', 'Cookies'),
      path.join(dir, 'Default', 'Preferences'),
      dir,
    ];
    let newest = 0;
    for (const file of candidates) {
      try {
        if (!existsSync(file)) continue;
        const mtime = statSync(file).mtimeMs;
        if (mtime > newest) newest = mtime;
      } catch {
        // unreadable entry — ignore, the advisory falls back to "may have expired"
      }
    }
    return newest;
  }

  private findChrome(): string | null {
    const candidates = [
      path.join(process.env['PROGRAMFILES'] ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
      path.join(
        process.env['PROGRAMFILES(X86)'] ?? 'C:/Program Files (x86)',
        'Google/Chrome/Application/chrome.exe',
      ),
      path.join(process.env['LOCALAPPDATA'] ?? '', 'Google/Chrome/Application/chrome.exe'),
    ];
    return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
  }
}

/**
 * Headless entry point used by the OS-scheduled task: `<app> --run-session=<id>`.
 * Returns true when the process handled a scheduled run and should exit.
 */
export async function handleScheduledRunArgv(
  argv: string[],
  service: ScheduleService,
): Promise<boolean> {
  const flag = argv.find((arg) => arg.startsWith('--run-session='));
  if (!flag) return false;
  const sessionId = flag.slice('--run-session='.length).trim();
  if (!sessionId) return false;
  const slotFlag = argv.find((arg) => arg.startsWith('--scheduled-slot='));
  const explicitSlot = slotFlag ? slotFlag.slice('--scheduled-slot='.length).trim() : '';
  const scheduledSlot = explicitSlot || service.computeScheduledSlotForSession(sessionId);
  const result = await service.runNow(sessionId, { scheduledSlot });
  if (!result.ok && !result.skippedDuplicateSlot) {
    // Non-zero exit lets the OS scheduler's "last result" reflect real failures (R3.1/R3.2);
    // idempotent duplicate-slot skips exit cleanly without retrying.
    process.exitCode = 1;
  }
  return true;
}
