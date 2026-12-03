/**
 * Scheduled Sessions — playbook model (Requirement R2, R5.1).
 *
 * A playbook is data, not code: an ordered list of steps, each a concrete command plus the
 * directory it runs in. Keeping it declarative is what makes R5.1 hold — the app runs steps the
 * user picked from a template, it never assembles a shell string out of free-form model output.
 *
 * This module is pure (no fs, no child_process) so the rules can be unit-tested.
 */

/** A single step of a playbook. */
export interface PlaybookStep {
  /** Stable id inside the playbook; used in run records so a failure points at a known step. */
  id: string;
  /** Human label shown in the UI. */
  label: string;
  /** Executable to run. */
  command: string;
  /** Arguments passed as an array — never interpolated into a shell string. */
  args: string[];
  /**
   * Working directory. Relative paths resolve against the playbook's `workingDir`.
   * Kept explicit because the verified pipeline depends on cwd for its config/state files.
   */
  cwd?: string;
  /** Per-step timeout. Omitted → the playbook default. */
  timeoutMs?: number;
  /**
   * When true a non-zero exit does NOT stop the run (R2.3). Default false: a failed step stops
   * the pipeline so later steps cannot publish on top of an incomplete one (R2.2).
   */
  continueOnError?: boolean;
  /**
   * Browser profile directories this step needs an authenticated session in. Used by session
   * health (R4) to tell the user *which* profile to fix.
   */
  requiresProfiles?: string[];
}

/** A named, ordered pipeline the scheduler can run. */
export interface Playbook {
  id: string;
  name: string;
  /** One-line description shown when picking a playbook. */
  summary: string;
  /** Base working directory for steps that don't set their own. */
  workingDir: string;
  steps: PlaybookStep[];
  /** Default per-step timeout when a step does not set one. */
  defaultTimeoutMs: number;
  /**
   * Quality gates this playbook is expected to honour, for display only. The gates themselves live
   * in the pipeline scripts (that is where they can actually block a publish); listing them here
   * tells the user what protection they are getting.
   */
  gates?: string[];
}

/** Recurrence for a scheduled session (R1.1). */
export type ScheduleRecurrence =
  | { kind: 'daily' }
  | { kind: 'weekly'; days: Weekday[] };

export type Weekday = 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN';

export const WEEKDAYS: readonly Weekday[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

/** Machine-state choices (R5.3) — defaults are deliberately the "actually runs" ones. */
export interface MachinePolicy {
  /** Run even when the device is on battery. Default true (skipped runs were a real failure). */
  runOnBattery: boolean;
  /** Wake the machine to run. Default true. */
  wakeToRun: boolean;
  /** Run as soon as possible after a missed start. Default true. */
  catchUpMissed: boolean;
}

export const DEFAULT_MACHINE_POLICY: MachinePolicy = {
  runOnBattery: true,
  wakeToRun: true,
  catchUpMissed: true,
};

/** A schedule as stored by the app. */
export interface ScheduledSession {
  id: string;
  name: string;
  playbookId: string;
  /** 24h local time, "HH:MM". */
  timeOfDay: string;
  recurrence: ScheduleRecurrence;
  machinePolicy: MachinePolicy;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export type RunStatus = 'running' | 'success' | 'failed' | 'refused';

export interface RunStepResult {
  stepId: string;
  label: string;
  exitCode: number | null;
  startedAt: string;
  endedAt: string;
  /** Bounded captured output (R2.4). */
  output: string;
}

export interface SessionRun {
  id: string;
  sessionId: string;
  status: RunStatus;
  startedAt: string;
  endedAt: string | null;
  /** Step that failed, if any (R3.1). */
  failedStepId: string | null;
  steps: RunStepResult[];
  /** Session diagnosis derived from the failing output (R4.1), when applicable. */
  diagnosis?: SessionDiagnosis | null;
}

/** What a human has to do, when a run failed because a login session went bad (R4.1/R4.2). */
export type SessionIssueKind =
  | 'logged_out'
  | 'two_factor_required'
  | 'billing_blocked'
  | 'authorization_refused'
  | 'unknown';

export interface SessionDiagnosis {
  kind: SessionIssueKind;
  /** Profile directory the user should open, when the failing step declared one. */
  profileDir?: string;
  /** Short, plain-language action for the user. */
  action: string;
}

/** Upper bound on per-step and default playbook timeouts (2 hours; covers 45m weekly templates). */
export const MAX_PLAYBOOK_TIMEOUT_MS = 2 * 60 * 60 * 1000;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const UNC_OR_DEVICE_RE = /^(?:\\\\|\/\/)/;
const WINDOWS_DRIVE_ABS_RE = /^([A-Za-z]):[\\/]/;
const WINDOWS_DRIVE_REL_RE = /^[A-Za-z]:(?![\\/])/;
const PUBLISH_STEP_RE = /\b(?:publish|post)\b|đăng\s*bài|xuất\s*bản/i;

function isValidTimeoutMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= MAX_PLAYBOOK_TIMEOUT_MS
  );
}

/** Pure cross-platform path parser so validation works identically on Windows & macOS CI. */
function parseNormalizedPath(raw: string): { root: string; segments: string[]; caseInsensitive: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null;
  if (UNC_OR_DEVICE_RE.test(trimmed) || WINDOWS_DRIVE_REL_RE.test(trimmed)) return null;
  const driveMatch = WINDOWS_DRIVE_ABS_RE.exec(trimmed);
  const afterDrive = driveMatch ? trimmed.slice(3) : trimmed;
  if (afterDrive.includes(':')) return null;

  const isPosixAbs = !driveMatch && trimmed.startsWith('/');
  const root = driveMatch ? `${driveMatch[1].toLowerCase()}:/` : isPosixAbs ? '/' : '';
  const body = driveMatch ? trimmed.slice(3) : isPosixAbs ? trimmed.slice(1) : trimmed;
  const rawParts = body.split(/[\\/]+/).filter(Boolean);
  const segments: string[] = [];
  for (const part of rawParts) {
    if (part === '.') continue;
    if (part === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop();
      } else if (!root) {
        segments.push('..');
      } else {
        // Escaped past root
        return null;
      }
      continue;
    }
    segments.push(driveMatch ? part.toLowerCase() : part);
  }
  return { root, segments, caseInsensitive: Boolean(driveMatch) };
}

function isStepCwdContainedInWorkingDir(workingDir: string, stepCwd: string): boolean {
  const base = parseNormalizedPath(workingDir);
  const target = parseNormalizedPath(stepCwd);
  if (!base || !target) return false;

  // Relative step.cwd resolves against playbook.workingDir.
  if (!target.root) {
    const combined = [...base.segments];
    for (const seg of target.segments) {
      if (seg === '..') {
        if (combined.length <= base.segments.length) return false;
        combined.pop();
      } else {
        combined.push(base.caseInsensitive ? seg.toLowerCase() : seg);
      }
    }
    // Re-check simple escape: if target starts with '..' it already escaped base!
    if (target.segments[0] === '..') return false;
    return true;
  }

  // Absolute step.cwd must share the same root and stay inside base.segments.
  if (target.root !== base.root) return false;
  if (target.segments.length < base.segments.length) return false;
  for (let i = 0; i < base.segments.length; i += 1) {
    if (target.segments[i] !== base.segments[i]) return false;
  }
  return true;
}

function isPublishStep(step: PlaybookStep): boolean {
  return PUBLISH_STEP_RE.test(step.id) || PUBLISH_STEP_RE.test(step.label);
}

/** Validates a playbook shape enough to refuse obviously unrunnable or unsafe data (R5.1). */
export function validatePlaybook(playbook: Playbook): string[] {
  const problems: string[] = [];
  if (!playbook.id.trim()) problems.push('playbook id is empty');
  if (!playbook.name.trim()) problems.push('playbook name is empty');
  if (!playbook.workingDir.trim()) problems.push('playbook workingDir is empty');
  if (!playbook.steps.length) problems.push('playbook has no steps');
  if (!isValidTimeoutMs(playbook.defaultTimeoutMs)) {
    problems.push(`defaultTimeoutMs must be finite, positive, and <= ${MAX_PLAYBOOK_TIMEOUT_MS}ms`);
  }

  const seen = new Set<string>();
  for (const [index, step] of playbook.steps.entries()) {
    const where = `step ${index + 1}`;
    if (!step.id.trim()) problems.push(`${where}: id is empty`);
    else if (seen.has(step.id)) problems.push(`${where}: duplicate id "${step.id}"`);
    else seen.add(step.id);
    if (!step.command.trim()) problems.push(`${where}: command is empty`);
    if (!Array.isArray(step.args)) problems.push(`${where}: args must be an array`);
    if (step.timeoutMs !== undefined && !isValidTimeoutMs(step.timeoutMs)) {
      problems.push(`${where}: timeoutMs must be finite, positive, and <= ${MAX_PLAYBOOK_TIMEOUT_MS}ms`);
    }
    if (typeof step.cwd === 'string' && step.cwd.trim()) {
      if (!playbook.workingDir.trim() || !isStepCwdContainedInWorkingDir(playbook.workingDir, step.cwd)) {
        problems.push(`${where}: cwd escapes playbook workingDir`);
      }
    }
    if (step.continueOnError === true && isPublishStep(step)) {
      problems.push(`${where}: publish step cannot set continueOnError=true`);
    }
  }
  return problems;
}

/** Every profile any step of the playbook needs a live session in (R4.3). */
export function playbookProfiles(playbook: Playbook): string[] {
  const out = new Set<string>();
  for (const step of playbook.steps) {
    for (const profile of step.requiresProfiles ?? []) {
      if (profile.trim()) out.add(profile);
    }
  }
  return [...out];
}
