/**
 * Agent permission mode & Enforcement Kernel authorization (Phase 1).
 *
 *  - 'chat'       : no tools. Plain chat (reads images, answers). The safe default;
 *                   preserves the pre-agent behavior for existing users.
 *  - 'agent'      : tools ON. Safe tools (read/list) run automatically; RISKY tools
 *                   (run_command, write_file, network egress) require an explicit
 *                   consume-once approval receipt.
 *  - 'agent-full' : tools ON, untainted calls run automatically. Explicit opt-in only.
 *                   When a run is TAINTED (untrusted external/memory/file data entered),
 *                   RISKY tools STILL require fresh approval — even in 'agent-full'.
 *
 * Enforcement Kernel invariants (fail-closed):
 *  - Unknown roleId -> deny.
 *  - Effective mode = min(capturedMode, currentMode, role.maxPermissionMode, nodeMaxMode):
 *    prevents mid-run escalation AND enforces immediate mid-run revocation.
 *  - Approval receipts are minted solely by an authoritative main-process ledger,
 *    bound to `(runId, roleId, tool, sha256(RFC8785(args)))`, expire strictly, and
 *    are atomically consumed once.
 *  - Working directory rejects drive/filesystem roots, user home directory, OS
 *    system directories, UNC/device/extended paths, and secret home directories.
 *
 * @module main/agent/agent-permissions
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseManager } from '../db/database';
import { sha256CanonicalJson } from '../security/canonical-hash';
import {
  canAgentUseHostTool,
  getAgentRoleContract,
  normalizeAgentRoleId,
} from '../../shared/agent-role-contracts';
import type { ToolRisk } from './agent-tools';

export type PermissionMode = 'chat' | 'agent' | 'agent-full';

export const PERMISSION_MODES: readonly PermissionMode[] = ['chat', 'agent', 'agent-full'];

const MODE_KEY = 'agent_permission_mode';
const WORKING_DIR_KEY = 'agent_working_dir';

const PERMISSION_MODE_RANK: Readonly<Record<PermissionMode, number>> = Object.freeze({
  chat: 0,
  agent: 1,
  'agent-full': 2,
});

const DEFAULT_RECEIPT_TTL_MS = 60_000;
const MAX_CONSUMED_RECEIPT_HISTORY = 2_048;

const RISKY_TOOL_PATTERNS = [/^web_fetch$/i, /^http_request$/i, /^browser_/i];

export function isPermissionMode(v: unknown): v is PermissionMode {
  return v === 'chat' || v === 'agent' || v === 'agent-full';
}

/** True when tools should be advertised to the model (i.e. any agent mode). */
export function toolsEnabled(mode: PermissionMode): boolean {
  return mode === 'agent' || mode === 'agent-full';
}

/**
 * Return the strictest (lowest-privilege) mode among all inputs.
 * Empty input fails closed to `'chat'`.
 */
export function minPermissionMode(...modes: PermissionMode[]): PermissionMode {
  if (modes.length === 0) return 'chat';
  let strictest: PermissionMode = 'agent-full';
  for (const mode of modes) {
    if (!isPermissionMode(mode)) return 'chat';
    if (PERMISSION_MODE_RANK[mode] < PERMISSION_MODE_RANK[strictest]) {
      strictest = mode;
    }
  }
  return strictest;
}

export interface ResolveEffectiveModeInput {
  /** Mode captured when the run/turn started (prevents mid-run escalation). */
  capturedMode: PermissionMode;
  /** Live persisted mode right now (enforces immediate mid-run revocation). */
  currentMode: PermissionMode;
  /** Role ceiling from canonical AgentRoleRegistry. */
  roleMaxMode: PermissionMode;
  /** Optional workflow/node ceiling (Phase 2/3). */
  nodeMaxMode?: PermissionMode;
}

/**
 * Resolve effective execution mode:
 * `min(capturedMode, currentMode, roleMaxMode, nodeMaxMode)`.
 */
export function resolveEffectiveMode(input: ResolveEffectiveModeInput): PermissionMode {
  return minPermissionMode(
    input.capturedMode,
    input.currentMode,
    input.roleMaxMode,
    input.nodeMaxMode ?? 'agent-full',
  );
}

/**
 * Whether a tool call of the given risk needs an explicit user approval before it
 * runs. 'agent-full' never asks when untainted; 'agent' asks for risky actions;
 * 'chat' fails closed. For full role + taint + receipt enforcement use
 * `authorizeToolCall`.
 */
export function needsApproval(mode: PermissionMode, risk: ToolRisk, tainted = false): boolean {
  if (mode === 'chat') return true; // 'chat' — should not run tools; fail closed.
  if (risk === 'risky' && tainted) return true; // Sticky taint always requires approval.
  if (mode === 'agent-full') return false;
  if (mode === 'agent') return risk === 'risky';
  return true;
}

function classifyFallbackRisk(tool: string): ToolRisk {
  if (tool === 'read_file' || tool === 'list_dir') return 'safe';
  if (RISKY_TOOL_PATTERNS.some((re) => re.test(tool))) return 'risky';
  return 'risky';
}

export interface ApprovalReceipt {
  readonly receiptId: string;
  readonly runId: string;
  readonly roleId: string;
  readonly tool: string;
  readonly argsDigest: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface IssueApprovalReceiptInput {
  runId: string;
  roleId: string;
  tool: string;
  args: Record<string, unknown>;
  ttlMs?: number;
  nowMs?: number;
}

export interface ExpectedApprovalBinding {
  runId: string;
  roleId: string;
  tool: string;
  argsDigest: string;
}

export type ApprovalReceiptCheckResult =
  | { ok: true; receipt: ApprovalReceipt }
  | { ok: false; reason: string };

/**
 * Main-process authoritative consume-once approval receipt ledger.
 * Receipts cannot be fabricated outside the ledger and cannot be replayed
 * across calls or tampered arguments.
 */
export class ApprovalReceiptLedger {
  private readonly live = new Map<string, ApprovalReceipt>();
  private readonly consumed = new Set<string>();

  issue(input: IssueApprovalReceiptInput): ApprovalReceipt {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs =
      typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? Math.min(input.ttlMs, 10 * 60_000)
        : DEFAULT_RECEIPT_TTL_MS;
    const roleId = normalizeAgentRoleId(input.roleId);
    const argsDigest = sha256CanonicalJson(input.args ?? {});
    const receipt: ApprovalReceipt = Object.freeze({
      receiptId: randomUUID(),
      runId: input.runId,
      roleId,
      tool: input.tool,
      argsDigest,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    });
    this.pruneExpired(nowMs);
    this.live.set(receipt.receiptId, receipt);
    return receipt;
  }

  verify(
    receiptId: string,
    expected: ExpectedApprovalBinding,
    nowMs = Date.now(),
  ): ApprovalReceiptCheckResult {
    return this.check(receiptId, expected, nowMs, false);
  }

  consume(
    receiptId: string,
    expected: ExpectedApprovalBinding,
    nowMs = Date.now(),
  ): ApprovalReceiptCheckResult {
    return this.check(receiptId, expected, nowMs, true);
  }

  private check(
    receiptId: string,
    expected: ExpectedApprovalBinding,
    nowMs: number,
    shouldConsume: boolean,
  ): ApprovalReceiptCheckResult {
    if (typeof receiptId !== 'string' || !receiptId) {
      return { ok: false, reason: 'missing_receipt_id' };
    }
    if (this.consumed.has(receiptId)) {
      return { ok: false, reason: 'already_consumed' };
    }
    const receipt = this.live.get(receiptId);
    if (!receipt) {
      return { ok: false, reason: 'unknown_receipt' };
    }
    if (!Number.isFinite(nowMs) || nowMs >= receipt.expiresAtMs) {
      this.live.delete(receiptId);
      this.markConsumed(receiptId);
      return { ok: false, reason: 'expired' };
    }
    const expectedRole = normalizeAgentRoleId(expected.roleId);
    if (
      receipt.runId !== expected.runId ||
      receipt.roleId !== expectedRole ||
      receipt.tool !== expected.tool ||
      receipt.argsDigest !== expected.argsDigest
    ) {
      if (shouldConsume) {
        // Fail-closed anti-tamper: invalidate receipt if presented with mismatched binding.
        this.live.delete(receiptId);
        this.markConsumed(receiptId);
      }
      if (receipt.argsDigest !== expected.argsDigest) {
        return { ok: false, reason: 'args_mismatch' };
      }
      return { ok: false, reason: 'binding_mismatch' };
    }
    if (shouldConsume) {
      this.live.delete(receiptId);
      this.markConsumed(receiptId);
    }
    return { ok: true, receipt };
  }

  private markConsumed(receiptId: string): void {
    this.consumed.add(receiptId);
    if (this.consumed.size > MAX_CONSUMED_RECEIPT_HISTORY) {
      const oldest = this.consumed.values().next().value;
      if (oldest !== undefined) this.consumed.delete(oldest);
    }
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, receipt] of this.live) {
      if (nowMs >= receipt.expiresAtMs) {
        this.live.delete(id);
      }
    }
  }
}

export interface ToolAuthorizationInput {
  roleId: string;
  capturedMode: PermissionMode;
  currentMode: PermissionMode;
  nodeMaxMode?: PermissionMode;
  tool: string;
  args: Record<string, unknown> | null | undefined;
  runId: string;
  tainted: boolean;
  /** Optional classifier override for non-host extra tools. */
  riskOverride?: ToolRisk;
  /**
   * When true (default — mandatory for host tools), `tool` MUST be listed in
   * `role.allowedHostTools`. Set false only for pre-validated non-host extra tools.
   */
  requireHostRoleAllowlist?: boolean;
  approvalReceiptId?: string;
  receiptLedger?: ApprovalReceiptLedger;
  /** When true, atomically consumes the receipt on approval (used by executor). */
  consumeReceipt?: boolean;
  nowMs?: number;
}

export interface ToolAuthorizationResult {
  decision: 'allow' | 'ask' | 'deny';
  reason: string;
  risk: ToolRisk;
  effectiveMode: PermissionMode;
  argsDigest: string;
}

/**
 * Central Enforcement Kernel decision point.
 * Evaluates role contract, live mode ceiling, sticky taint, and consume-once
 * approval receipts fail-closed.
 */
export function authorizeToolCall(input: ToolAuthorizationInput): ToolAuthorizationResult {
  const risk: ToolRisk = input.riskOverride ?? classifyFallbackRisk(input.tool);
  const role = getAgentRoleContract(input.roleId);
  if (!role) {
    return {
      decision: 'deny',
      reason: 'unknown_role',
      risk,
      effectiveMode: 'chat',
      argsDigest: '',
    };
  }

  const effectiveMode = resolveEffectiveMode({
    capturedMode: input.capturedMode,
    currentMode: input.currentMode,
    roleMaxMode: role.maxPermissionMode,
    nodeMaxMode: input.nodeMaxMode,
  });

  let argsDigest: string;
  try {
    const normalizedArgs =
      input.args && typeof input.args === 'object' && !Array.isArray(input.args) ? input.args : {};
    argsDigest = sha256CanonicalJson(normalizedArgs);
  } catch {
    return {
      decision: 'deny',
      reason: 'invalid_args',
      risk,
      effectiveMode,
      argsDigest: '',
    };
  }

  if (effectiveMode === 'chat') {
    return {
      decision: 'deny',
      reason: 'mode_chat_disallows_tools',
      risk,
      effectiveMode,
      argsDigest,
    };
  }

  if (input.requireHostRoleAllowlist !== false && !canAgentUseHostTool(role.id, input.tool)) {
    return {
      decision: 'deny',
      reason: 'tool_not_allowed_for_role',
      risk,
      effectiveMode,
      argsDigest,
    };
  }

  if (risk === 'safe') {
    return {
      decision: 'allow',
      reason: 'allowed_safe_tool',
      risk,
      effectiveMode,
      argsDigest,
    };
  }

  // Risky tool: untainted agent-full may proceed without a fresh receipt.
  if (!input.tainted && effectiveMode === 'agent-full') {
    return {
      decision: 'allow',
      reason: 'allowed_unprompted_full_untainted',
      risk,
      effectiveMode,
      argsDigest,
    };
  }

  // Otherwise (tainted OR effectiveMode === 'agent'), a valid consume-once receipt is mandatory.
  if (!input.approvalReceiptId || !input.receiptLedger) {
    return {
      decision: 'ask',
      reason: input.tainted ? 'tainted_risky_requires_approval' : 'risky_requires_approval',
      risk,
      effectiveMode,
      argsDigest,
    };
  }

  const binding: ExpectedApprovalBinding = {
    runId: input.runId,
    roleId: role.id,
    tool: input.tool,
    argsDigest,
  };
  const check = input.consumeReceipt
    ? input.receiptLedger.consume(input.approvalReceiptId, binding, input.nowMs)
    : input.receiptLedger.verify(input.approvalReceiptId, binding, input.nowMs);

  if (!check.ok) {
    return {
      decision: 'deny',
      reason: `receipt_invalid:${check.reason}`,
      risk,
      effectiveMode,
      argsDigest,
    };
  }

  return {
    decision: 'allow',
    reason: 'approved_by_receipt',
    risk,
    effectiveMode,
    argsDigest,
  };
}

// ── Working directory validation (reject drive roots, user home, system/secret roots) ──

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_UNC_OR_DEVICE_RE = /^(?:\\\\|\/\/)/;
const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;

function normalizePathForCompare(p: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(p);
  const parsedRoot = path.parse(resolved).root;
  const trimmed =
    resolved.length > parsedRoot.length ? resolved.replace(/[\\/]+$/, '') : resolved;
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isSameOrSubpath(
  candidate: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normCandidate = normalizePathForCompare(candidate, platform);
  const normRoot = normalizePathForCompare(root, platform);
  if (normCandidate === normRoot) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
  return normCandidate.startsWith(prefix);
}

const SENSITIVE_HOME_SUBDIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.codex',
  '.claude',
  '.gemini',
  '.config',
];

const FORBIDDEN_POSIX_ROOTS = ['/etc', '/usr', '/bin', '/sbin', '/System', '/Library', '/var', '/proc', '/sys', '/dev'];

export type WorkingDirValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; reason: string };

/**
 * Validate a candidate agent working directory.
 * Rejects drive/filesystem roots (`C:\`, `/`), user home (`os.homedir()`),
 * OS system roots, `%APPDATA%`/`%LOCALAPPDATA%` roots, secret home subdirs,
 * and UNC/device/extended paths.
 */
export function validateWorkingDir(
  dir: string,
  opts?: { homeDir?: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv },
): WorkingDirValidationResult {
  if (typeof dir !== 'string') return { ok: false, reason: 'not_a_string' };
  const trimmed = dir.trim();
  if (!trimmed) return { ok: false, reason: 'empty_working_dir' };
  if (CONTROL_CHAR_RE.test(trimmed)) return { ok: false, reason: 'control_chars_denied' };
  if (WINDOWS_UNC_OR_DEVICE_RE.test(trimmed)) return { ok: false, reason: 'unc_or_device_path_denied' };
  if (WINDOWS_DRIVE_RELATIVE_RE.test(trimmed)) return { ok: false, reason: 'drive_relative_path_denied' };

  // Check ADS (any colon outside a valid Windows drive prefix like "C:\")
  const afterDrive = /^[A-Za-z]:[\\/]/.test(trimmed) ? trimmed.slice(3) : trimmed;
  if (afterDrive.includes(':')) return { ok: false, reason: 'ads_path_denied' };

  const platform = opts?.platform ?? process.platform;
  if (!path.isAbsolute(trimmed)) return { ok: false, reason: 'relative_working_dir_denied' };

  const resolved = path.resolve(trimmed);
  const parsed = path.parse(resolved);
  if (normalizePathForCompare(resolved, platform) === normalizePathForCompare(parsed.root, platform)) {
    return { ok: false, reason: 'drive_or_fs_root_denied' };
  }

  const homeDir = opts?.homeDir ?? os.homedir();
  if (homeDir && normalizePathForCompare(resolved, platform) === normalizePathForCompare(homeDir, platform)) {
    return { ok: false, reason: 'user_home_dir_denied' };
  }

  const env = opts?.env ?? process.env;
  if (platform === 'win32') {
    const driveRoot = parsed.root || 'C:\\';
    const winForbiddenExactOrSub = [
      path.join(driveRoot, 'Windows'),
      path.join(driveRoot, 'Program Files'),
      path.join(driveRoot, 'Program Files (x86)'),
      path.join(driveRoot, 'ProgramData'),
    ];
    for (const forbidden of winForbiddenExactOrSub) {
      if (isSameOrSubpath(resolved, forbidden, platform)) {
        return { ok: false, reason: 'system_dir_denied' };
      }
    }
    const appDataDirs = [env.APPDATA, env.LOCALAPPDATA].filter(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    );
    for (const appDir of appDataDirs) {
      if (normalizePathForCompare(resolved, platform) === normalizePathForCompare(appDir, platform)) {
        return { ok: false, reason: 'appdata_root_denied' };
      }
    }
  } else {
    for (const forbidden of FORBIDDEN_POSIX_ROOTS) {
      if (isSameOrSubpath(resolved, forbidden, platform)) {
        // Allow macOS /var/folders/... temp workspace paths, block /var root and system subdirs.
        if (forbidden === '/var' && /^\/(?:private\/)?var\/folders\//.test(resolved)) {
          continue;
        }
        return { ok: false, reason: 'system_dir_denied' };
      }
    }
  }

  if (homeDir) {
    for (const sub of SENSITIVE_HOME_SUBDIRS) {
      if (isSameOrSubpath(resolved, path.join(homeDir, sub), platform)) {
        return { ok: false, reason: 'sensitive_home_subdir_denied' };
      }
    }
  }

  return { ok: true, normalized: resolved };
}

/** Persisted permission-mode store, backed by the settings table. */
export class AgentPermissionStore {
  constructor(private readonly db: DatabaseManager) {}

  getMode(): PermissionMode {
    const raw = this.db.getSetting(MODE_KEY);
    return isPermissionMode(raw) ? raw : 'chat';
  }

  setMode(mode: PermissionMode): void {
    if (!isPermissionMode(mode)) return;
    this.db.setSetting(MODE_KEY, mode);
  }

  /**
   * The agent's working directory (default cwd + base for relative paths).
   * Returns '' if unset or if a legacy stored path fails validation (fail-closed).
   */
  getWorkingDir(): string {
    const raw = this.db.getSetting(WORKING_DIR_KEY);
    if (typeof raw !== 'string' || !raw.trim()) return '';
    const check = validateWorkingDir(raw);
    return check.ok ? check.normalized : '';
  }

  /**
   * Persist a validated working directory, or clear it when given `''`.
   * Rejects drive roots, user home directory, and system/secret directories
   * without mutating the stored value.
   */
  setWorkingDir(dir: string): boolean {
    if (typeof dir !== 'string') return false;
    if (dir.trim() === '') {
      this.db.setSetting(WORKING_DIR_KEY, '');
      return true;
    }
    const check = validateWorkingDir(dir);
    if (!check.ok) return false;
    this.db.setSetting(WORKING_DIR_KEY, check.normalized);
    return true;
  }
}
