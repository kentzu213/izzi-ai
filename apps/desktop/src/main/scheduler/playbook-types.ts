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
  /** Optional semantic step kind; `'publish'` triggers strict R2.2 fail-fast guards. */
  kind?: 'prepare' | 'verify' | 'publish' | 'cleanup';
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
  /** Base working directory for steps that don't set their own. Empty for `internal: true` playbooks. */
  workingDir: string;
  /**
   * When true, steps run exclusively via registered in-process app handlers (`command === 'izzi:internal'`),
   * requiring no external pipeline folder and spawning zero child processes.
   */
  internal?: boolean;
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
const MIXED_UNC_OR_DEVICE_RE = /^[\\/]{2}/;
const WINDOWS_DRIVE_ABS_RE = /^([A-Za-z]):[\\/]/;
const WINDOWS_DRIVE_REL_RE = /^[A-Za-z]:(?![\\/])/;
const WILDCARD_RE = /[?*]/;
const WINDOWS_SHORT_NAME_RE = /~\d+(?:\.[^.]+)?$/i;
const PUBLISH_STEP_RE = /(?:^|[^a-z0-9])(?:publish|post)(?:$|[^a-z0-9])|đăng\s*bài|xuất\s*bản/i;

function isValidTimeoutMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= MAX_PLAYBOOK_TIMEOUT_MS
  );
}

/** Pure cross-platform path parser so validation works identically on Windows & macOS CI. */
function parseNormalizedPath(raw: unknown): { root: string; segments: string[]; caseInsensitive: boolean } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null;
  if (MIXED_UNC_OR_DEVICE_RE.test(trimmed) || WINDOWS_DRIVE_REL_RE.test(trimmed)) return null;
  if (WILDCARD_RE.test(trimmed)) return null;
  // Reject Windows drive-root-relative paths like "\Windows" that look relative lexically
  // but resolve to the drive root (e.g. C:\Windows) at runtime.
  if (trimmed.startsWith('\\')) return null;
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
    if (part !== '..' && /[. ]$/.test(part)) return null;
    if (driveMatch && WINDOWS_SHORT_NAME_RE.test(part)) return null;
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

/** Validate playbook.workingDir purely (must be absolute, non-root, non-system, non-home-parent). */
function isSafePlaybookWorkingDir(workingDir: unknown): boolean {
  const parsed = parseNormalizedPath(workingDir);
  if (!parsed || !parsed.root || parsed.segments.length === 0) return false;
  const first = parsed.segments[0];
  if (parsed.caseInsensitive) {
    if (first === 'windows' || first === 'program files' || first === 'program files (x86)' || first === 'programdata') {
      return false;
    }
    // Reject C:/Users and C:/Users/<user> (must be at least a subdirectory under user or another dir)
    if (first === 'users' && parsed.segments.length <= 2) return false;
  } else {
    if (
      first === 'etc' ||
      first === 'usr' ||
      first === 'bin' ||
      first === 'sbin' ||
      first === 'System' ||
      first === 'Library' ||
      first === 'proc' ||
      first === 'sys' ||
      first === 'dev' ||
      (first === 'private' && (parsed.segments.length === 1 || parsed.segments[1] === 'etc')) ||
      ((first === 'Users' || first === 'home') && parsed.segments.length <= 2)
    ) {
      return false;
    }
  }
  return true;
}

function isStepCwdContainedInWorkingDir(workingDir: string, stepCwd: string): boolean {
  const base = parseNormalizedPath(workingDir);
  const target = parseNormalizedPath(stepCwd);
  if (!base || !target || !base.root) return false;

  // Relative step.cwd resolves against playbook.workingDir.
  if (!target.root) {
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
  if (step.kind === 'publish') return true;
  const id = typeof step.id === 'string' ? step.id : '';
  const label = typeof step.label === 'string' ? step.label : '';
  const command = typeof step.command === 'string' ? step.command : '';
  const argsText = Array.isArray(step.args)
    ? step.args.filter((a): a is string => typeof a === 'string').join(' ')
    : '';
  return (
    PUBLISH_STEP_RE.test(id) ||
    PUBLISH_STEP_RE.test(label) ||
    PUBLISH_STEP_RE.test(command) ||
    PUBLISH_STEP_RE.test(argsText)
  );
}

/**
 * Validates a playbook shape enough to refuse obviously unrunnable or unsafe data (R5.1).
 * Note: this module is pure; the runtime scheduler must ALSO `realpath`-verify `workingDir`
 * and `step.cwd` before spawning processes.
 */
export function validatePlaybook(playbook: Playbook): string[] {
  const problems: string[] = [];
  const id = typeof playbook?.id === 'string' ? playbook.id.trim() : '';
  const name = typeof playbook?.name === 'string' ? playbook.name.trim() : '';
  const workingDir = typeof playbook?.workingDir === 'string' ? playbook.workingDir.trim() : '';
  const steps = Array.isArray(playbook?.steps) ? playbook.steps : [];

  const isInternal = playbook?.internal === true;
  if (!id) problems.push('playbook id is empty');
  if (!name) problems.push('playbook name is empty');
  if (!isInternal) {
    if (!workingDir) problems.push('playbook workingDir is empty');
    else if (!isSafePlaybookWorkingDir(workingDir)) {
      problems.push('playbook workingDir is invalid or points at a root/system/home directory');
    }
  }
  if (!steps.length) problems.push('playbook has no steps');
  if (!isValidTimeoutMs(playbook?.defaultTimeoutMs)) {
    problems.push(`defaultTimeoutMs must be finite, positive, and <= ${MAX_PLAYBOOK_TIMEOUT_MS}ms`);
  }

  // R2.2: identify the last publish step so NO earlier step can set continueOnError=true
  // and allow a downstream publish to fire on top of an incomplete pipeline.
  let lastPublishIndex = -1;
  for (let i = 0; i < steps.length; i += 1) {
    if (isPublishStep(steps[i])) lastPublishIndex = i;
  }

  const seen = new Set<string>();
  for (const [index, step] of steps.entries()) {
    const where = `step ${index + 1}`;
    const stepId = typeof step?.id === 'string' ? step.id.trim() : '';
    const stepCmd = typeof step?.command === 'string' ? step.command.trim() : '';
    if (!stepId) problems.push(`${where}: id is empty`);
    else if (seen.has(stepId)) problems.push(`${where}: duplicate id "${stepId}"`);
    else seen.add(stepId);
    if (!stepCmd) problems.push(`${where}: command is empty`);
    else if (isInternal && stepCmd !== 'izzi:internal') {
      problems.push(`${where}: internal playbook step must use command "izzi:internal"`);
    }
    if (!Array.isArray(step?.args)) problems.push(`${where}: args must be an array`);
    if (step?.timeoutMs !== undefined && !isValidTimeoutMs(step.timeoutMs)) {
      problems.push(`${where}: timeoutMs must be finite, positive, and <= ${MAX_PLAYBOOK_TIMEOUT_MS}ms`);
    }
    if (typeof step?.cwd === 'string' && step.cwd.trim()) {
      if (isInternal || !workingDir || !isStepCwdContainedInWorkingDir(workingDir, step.cwd)) {
        problems.push(`${where}: cwd escapes playbook workingDir`);
      }
    }
    if (step?.continueOnError === true && lastPublishIndex >= 0) {
      if (index === lastPublishIndex || isPublishStep(step)) {
        problems.push(`${where}: publish step cannot set continueOnError=true`);
      } else if (index < lastPublishIndex) {
        problems.push(`${where}: step preceding a publish step cannot set continueOnError=true (R2.2)`);
      }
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
